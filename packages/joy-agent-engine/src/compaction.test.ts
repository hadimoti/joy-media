import { describe, expect, it, vi } from 'vitest';
import {
  JOY_COMPACTION_TRIGGER_RATIO,
  analyzeOpenToolCallChains,
  compactClosedContextChains,
  evaluateCompactionThreshold,
  extractPreservedAuthorityFromPublicSession,
  recoverFromExpiredContinuation,
  type JoyContextMessage,
} from './compaction.js';
import { JoyAgentPolicyError, createJoyAgentBudgetLedger } from './policy.js';
import { JOY_CODE_PUBLIC_VERSION, type JoyCodePublicSession } from './parts.js';

function makeClosedConversation(): readonly JoyContextMessage[] {
  return Object.freeze([
    {
      id: 'sys-1',
      role: 'system',
      content: 'Edit safely and respect timeline locks.',
      pinned: true,
    },
    { id: 'u-1', role: 'user', content: 'Inspect the timeline and check intro clip length.' },
    {
      id: 'a-1',
      role: 'assistant',
      content: 'Reading project context.',
      toolCallIds: ['call-read-1'],
    },
    { id: 't-1', role: 'tool', toolCallId: 'call-read-1', content: '{"clips":["intro","body"]}' },
    { id: 'a-2', role: 'assistant', content: 'Intro clip is 12 seconds long.' },
    { id: 'u-2', role: 'user', content: 'Trim intro to 5 seconds and keep audio synced.' },
    {
      id: 'a-3',
      role: 'assistant',
      content: 'Validating trim proposal.',
      toolCallIds: ['call-val-1'],
    },
    { id: 't-2', role: 'tool', toolCallId: 'call-val-1', content: '{"changeSetId":"cs-1"}' },
    { id: 'a-4', role: 'assistant', content: 'Proposal staged for your approval.' },
  ]);
}

describe('6B.1-04 bounded public compaction and authority preservation', () => {
  it('triggers at >=75% of known context after reserving response space and never invents a threshold when capacity is unknown', () => {
    expect(JOY_COMPACTION_TRIGGER_RATIO).toBe(0.75);

    // Unknown context capacity NEVER invents a threshold.
    for (const knownContextTokens of [undefined, 0, -100, Number.NaN]) {
      const verdict = evaluateCompactionThreshold({
        knownContextTokens,
        reservedResponseTokens: 4_096,
        currentUsedTokens: 100_000,
      });
      expect(verdict.shouldCompact).toBe(false);
      if (!verdict.shouldCompact) {
        expect(verdict.reason).toBe('unknown-context-capacity');
      }
    }

    // 100,000 known - 16,000 reserved = 84,000 usable -> 75% threshold = 63,000.
    const below = evaluateCompactionThreshold({
      knownContextTokens: 100_000,
      reservedResponseTokens: 16_000,
      currentUsedTokens: 62_999,
    });
    expect(below).toMatchObject({
      shouldCompact: false,
      reason: 'below-threshold',
      usableWindowTokens: 84_000,
      thresholdTokens: 63_000,
    });

    const atThreshold = evaluateCompactionThreshold({
      knownContextTokens: 100_000,
      reservedResponseTokens: 16_000,
      currentUsedTokens: 63_000,
    });
    expect(atThreshold).toMatchObject({
      shouldCompact: true,
      usableWindowTokens: 84_000,
      thresholdTokens: 63_000,
      utilizationRatio: 0.75,
    });
  });

  it('compacts closed chains at >=75% while preserving constraints, active entities, pending approvals, and receipt refs without mutating original history', async () => {
    const original = makeClosedConversation();
    const originalSnapshot = JSON.stringify(original);
    const ledger = createJoyAgentBudgetLedger();

    const result = await compactClosedContextChains({
      messages: original,
      authority: {
        constraints: ['Do not move locked audio track', 'Target 16:9 30fps'],
        activeEntities: ['clip:intro', 'track:v1'],
        unresolvedApprovals: [
          {
            approvalId: 'appr-1',
            callId: 'call-val-1',
            changeSetId: 'cs-1',
            status: 'pending',
            expiresAtMs: 999_999,
          },
        ],
        receiptReferences: [
          {
            receiptId: 'rcpt-101',
            operationCount: 2,
            changes: ['timeline', 'text'],
            baseRevision: 'rev-5',
          },
        ],
      },
      budgetContext: {
        knownContextTokens: 32_000,
        reservedResponseTokens: 8_000,
        currentUsedTokens: 18_000, // exactly 75% of 24,000 usable
      },
      ledger,
    });

    expect(result.compacted).toBe(true);
    // Original accepted provider history is completely untouched.
    expect(JSON.stringify(original)).toBe(originalSnapshot);

    if (result.compacted) {
      expect(result.fabricatedToolResults).toBe(0);
      expect(result.compactedMessageCount).toBeGreaterThan(0);
      // Leading pinned system message preserved verbatim.
      expect(result.messages[0]).toEqual(original[0]);
      // Pending approval call chain (`a-3`/`t-2`/`a-4`) was NOT compacted away!
      expect(result.messages.some((m) => m.id === 'a-3')).toBe(true);
      expect(result.messages.some((m) => m.id === 't-2')).toBe(true);
      // Summary retains constraints, active entities, pending approvals, and receipt refs.
      expect(result.summaryMessage.content).toContain('Do not move locked audio track');
      expect(result.summaryMessage.content).toContain('clip:intro');
      expect(result.summaryMessage.content).toContain('appr-1(call=call-val-1,changeSet=cs-1)');
      expect(result.summaryMessage.content).toContain('rcpt-101(ops=2,changes=timeline+text)');
      expect(result.preservedAuthority.unresolvedApprovals).toHaveLength(1);
      expect(result.preservedAuthority.receiptReferences).toHaveLength(1);
      // Ledger charged compaction count + summary bytes.
      const snap = ledger.snapshot();
      expect(snap.compactions).toBe(1);
      expect(snap.cumulativeBytes).toBe(result.summaryBytes);
    }
  });

  it('never compacts an unresolved call/result chain and never fabricates interrupted tool results', async () => {
    const withUnresolved: readonly JoyContextMessage[] = [
      { id: 'sys-1', role: 'system', content: 'Rules.', pinned: true },
      { id: 'u-1', role: 'user', content: 'Read clip metadata.' },
      {
        id: 'a-open',
        role: 'assistant',
        content: 'Calling read_project_context...',
        toolCallIds: ['call-open-1', 'call-open-2'],
      },
      { id: 't-partial', role: 'tool', toolCallId: 'call-open-1', content: '{"ok":true}' },
      // call-open-2 has NOT returned yet!
    ];

    const openAnalysis = analyzeOpenToolCallChains(withUnresolved);
    expect(openAnalysis.allChainsClosed).toBe(false);
    expect([...openAnalysis.unresolvedCallIds]).toEqual(['call-open-2']);
    expect(openAnalysis.earliestUnresolvedIndex).toBe(2);

    // Closed prefix before `a-open` can be compacted ONLY if there are closed messages before index 2,
    // while `a-open` and `t-partial` remain intact with ZERO fabricated tool results.
    const partialResult = await compactClosedContextChains({
      messages: withUnresolved,
      budgetContext: {
        knownContextTokens: 20_000,
        reservedResponseTokens: 4_000,
        currentUsedTokens: 13_000,
      },
      preserveRecentClosedMessages: 0,
    });
    expect(partialResult.compacted).toBe(true);
    expect(partialResult.fabricatedToolResults).toBe(0);
    expect(partialResult.unresolvedCallIds).toEqual(['call-open-2']);
    expect(partialResult.messages.some((m) => m.id === 'a-open')).toBe(true);
    expect(partialResult.messages.some((m) => m.id === 't-partial')).toBe(true);
    expect(partialResult.messages.some((m) => m.toolCallId === 'call-open-2')).toBe(false);

    // When the very first non-system message is an unresolved chain, compaction refuses safely.
    const onlyUnresolved: readonly JoyContextMessage[] = [
      { id: 'sys-1', role: 'system', content: 'Rules.', pinned: true },
      { id: 'a-open', role: 'assistant', content: 'Calling tool.', toolCallIds: ['call-x'] },
    ];
    const refused = await compactClosedContextChains({
      messages: onlyUnresolved,
      budgetContext: {
        knownContextTokens: 20_000,
        reservedResponseTokens: 4_000,
        currentUsedTokens: 14_000,
      },
      preserveRecentClosedMessages: 0,
    });
    expect(refused.compacted).toBe(false);
    if (!refused.compacted) {
      expect(refused.reason).toBe('unresolved-call-chain');
      expect(refused.messages).toBe(onlyUnresolved);
      expect(refused.fabricatedToolResults).toBe(0);
    }
  });

  it('consumes declared compaction budgets and fails closed when maxCompactions is exhausted', async () => {
    const ledger = createJoyAgentBudgetLedger({ policy: { maxCompactions: 1 } });
    const summarize = vi.fn(() => ({
      text: 'Summarized earlier edits.',
      usage: {
        accuracy: 'measured' as const,
        inputTokens: 400,
        outputTokens: 120,
        totalTokens: 520,
      },
    }));
    const conv = makeClosedConversation();

    const first = await compactClosedContextChains({
      messages: conv,
      budgetContext: {
        knownContextTokens: 16_000,
        reservedResponseTokens: 4_000,
        currentUsedTokens: 10_000,
      },
      ledger,
      summarize,
    });
    expect(first.compacted).toBe(true);
    expect(ledger.snapshot().compactions).toBe(1);
    expect(ledger.snapshot().totalTokens).toBe(520);

    await expect(
      compactClosedContextChains({
        messages: conv,
        budgetContext: {
          knownContextTokens: 16_000,
          reservedResponseTokens: 4_000,
          currentUsedTokens: 10_000,
        },
        ledger,
        summarize,
      }),
    ).rejects.toThrow(JoyAgentPolicyError);
    // Exhausted compaction budget fails closed BEFORE invoking summarizer a second time.
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it('folds a prior compaction summary into the next summary instead of stacking duplicate summaries', async () => {
    const ledger = createJoyAgentBudgetLedger({ policy: { maxCompactions: 4 } });
    const conv = makeClosedConversation();

    const first = await compactClosedContextChains({
      messages: conv,
      budgetContext: {
        knownContextTokens: 16_000,
        reservedResponseTokens: 4_000,
        currentUsedTokens: 10_000,
      },
      ledger,
      preserveRecentClosedMessages: 1,
    });
    expect(first.compacted).toBe(true);
    if (!first.compacted) return;

    const expanded: readonly JoyContextMessage[] = [
      ...first.messages,
      { id: 'u-3', role: 'user', content: 'Add lower-third title.' },
      { id: 'a-5', role: 'assistant', content: 'Staged lower-third title.' },
      { id: 'u-4', role: 'user', content: 'Check audio level.' },
    ];
    const second = await compactClosedContextChains({
      messages: expanded,
      budgetContext: {
        knownContextTokens: 16_000,
        reservedResponseTokens: 4_000,
        currentUsedTokens: 10_000,
      },
      ledger,
      preserveRecentClosedMessages: 1,
    });
    expect(second.compacted).toBe(true);
    if (!second.compacted) return;

    const summaryMessages = second.messages.filter((m) =>
      m.content.includes('[JOY Public Compaction v1]'),
    );
    expect(summaryMessages).toHaveLength(1);
    expect(second.compactedMessageIds).toContain(first.summaryMessage.id);
    expect(ledger.snapshot().compactions).toBe(2);
  });

  it('recovers cleanly from continuation expiry from verified public session state without replaying side effects', () => {
    const session: JoyCodePublicSession = {
      version: JOY_CODE_PUBLIC_VERSION,
      projectId: 'proj-1',
      sessionId: 'sess-1',
      messages: [
        {
          version: JOY_CODE_PUBLIC_VERSION,
          id: 'msg-1',
          role: 'assistant',
          createdAt: '2026-12-17T00:00:00.000Z',
          parts: [
            {
              version: JOY_CODE_PUBLIC_VERSION,
              kind: 'media-reference',
              referenceId: 'clip-intro',
              mediaKind: 'video',
            },
            {
              version: JOY_CODE_PUBLIC_VERSION,
              kind: 'receipt',
              receiptId: 'rcpt-1',
              operationCount: 3,
              changes: ['timeline'],
            },
            {
              version: JOY_CODE_PUBLIC_VERSION,
              kind: 'approval',
              approvalId: 'appr-2',
              callId: 'call-9',
              status: 'pending',
            },
          ],
          attempt: { runId: 'run-1', attemptId: 'att-1', lastSequence: 4, status: 'interrupted' },
        },
      ],
    };

    const extracted = extractPreservedAuthorityFromPublicSession(session, {
      constraints: ['Keep Persian RTL captions aligned'],
    });
    expect(extracted.unresolvedApprovals).toEqual([
      { approvalId: 'appr-2', callId: 'call-9', status: 'pending' },
    ]);
    expect(extracted.receiptReferences).toEqual([
      { receiptId: 'rcpt-1', operationCount: 3, changes: ['timeline'] },
    ]);
    expect(extracted.activeEntities).toContain('video:clip-intro');

    const ledger = createJoyAgentBudgetLedger();
    const recovered = recoverFromExpiredContinuation({
      reason: 'expired',
      session,
      constraints: ['Keep Persian RTL captions aligned'],
      interruptedCallIds: ['call-9'],
      ledger,
    });

    expect(recovered.recovered).toBe(true);
    expect(recovered.cleanContinuationRequired).toBe(true);
    expect(recovered.sideEffectsReplayed).toBe(0);
    expect(recovered.fabricatedToolResults).toBe(0);
    expect(recovered.preservedAuthority.unresolvedApprovals).toHaveLength(1);
    expect(recovered.preservedAuthority.receiptReferences).toHaveLength(1);
    expect(recovered.recoveryMessage.content).toContain('Recovery trigger: expired');
    expect(recovered.recoveryMessage.content).toContain('appr-2');
    expect(recovered.recoveryMessage.content).toContain('rcpt-1');
    expect(recovered.recoveryMessage.content).toContain('Interrupted tool calls');
    expect(ledger.snapshot().compactions).toBe(1);
  });
});
