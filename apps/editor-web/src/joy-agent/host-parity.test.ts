import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  CANONICAL_PARITY_TRACES,
  JOY_PARITY_DOMAINS,
  createJoyAgentBudgetLedger,
  parseJoyParityManifest,
  type CompactClosedContextResult,
} from '@joy-media/joy-agent-engine';
import { runBoundedToolExchange } from './bounded-tool-loop.js';
import { JoyDesktopEngineSwitchAdapter, runDesktopParitySuite } from './host-parity-harness.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);
const MANIFEST_PATH = path.join(
  REPO_ROOT,
  'packages',
  'joy-agent-engine',
  'parity-manifest.v1.json',
);

describe('6B.1-04 & 6B.1-05 Desktop parity harness, compaction integration, and reversible switch', () => {
  it('achieves 11/11 domain parity between Desktop bounded-tool-loop and common engine with zero side effects', async () => {
    const report = await runDesktopParitySuite(CANONICAL_PARITY_TRACES);

    expect(report.host).toBe('desktop');
    expect(report.allDomainsCovered).toBe(true);
    expect(report.domainsCovered).toEqual([...JOY_PARITY_DOMAINS]);
    expect(report.missingDomains).toEqual([]);
    expect(report.mismatchCount).toBe(0);
    expect(report.switchDecision).toBe('ready-for-qualified-switch');
    expect(report.rollbackPlan.dualWriteForbidden).toBe(true);
    expect(report.rollbackPlan.activeAuthoritativeWriter).toBe('current-host');

    for (const cmp of report.comparisons) {
      expect(
        cmp.matched,
        `Domain ${cmp.domain} mismatched: ${JSON.stringify(cmp.mismatches)}`,
      ).toBe(true);
      expect(cmp.baseline.sideEffectsPerformed).toBe(0);
      expect(cmp.candidate.sideEffectsPerformed).toBe(0);
      expect(cmp.baseline.maxConcurrentWrites).toBeLessThanOrEqual(1);
      expect(cmp.candidate.maxConcurrentWrites).toBeLessThanOrEqual(1);
      expect(cmp.baseline.readSnapshotId).toBe(cmp.candidate.readSnapshotId);
    }
  });

  it('keeps reversible host switch blocked until live manifest gates are accepted, and rolls back cleanly to current-host', async () => {
    const report = await runDesktopParitySuite(CANONICAL_PARITY_TRACES);
    const rawManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as unknown;
    const manifest = parseJoyParityManifest(rawManifest);

    const adapter = new JoyDesktopEngineSwitchAdapter();
    expect(adapter.getState().activeWriter).toBe('current-host');
    expect(adapter.getState().dualWriteForbidden).toBe(true);

    // Current published manifest holds liveDesktopGateAccepted/liveCliGateAccepted = false,
    // so host switch stays fail-closed!
    const blocked = adapter.requestSwitchToCommonEngine(report, manifest);
    expect(blocked.switched).toBe(false);
    expect(blocked.activeWriter).toBe('current-host');
    expect(blocked.reasons.length).toBeGreaterThan(0);

    // Once live gates + approval are accepted, switch activates and can immediately roll back.
    const acceptedManifest = parseJoyParityManifest({
      ...manifest,
      observedHostParity: {
        ...manifest.observedHostParity,
        liveDesktopReplay: {
          executed: true,
          evidenceRefs: ['evidence/c109/desktop-parity.json'],
          note: 'Live desktop parity verified.',
        },
        liveCliReplay: {
          executed: true,
          evidenceRefs: ['evidence/c109/cli-parity.json'],
          note: 'Live CLI parity verified.',
        },
      },
      acceptedGates: {
        ...manifest.acceptedGates,
        liveDesktopGateAccepted: true,
        liveCliGateAccepted: true,
        hostSwitchApproved: true,
      },
      blockingLiveGatesFor6B2: [],
    });

    const switched = adapter.requestSwitchToCommonEngine(report, acceptedManifest);
    expect(switched).toEqual({
      switched: true,
      activeWriter: 'common-engine',
      reasons: [],
    });

    const rolledBack = adapter.rollbackToCurrentHost('post-switch-regression-drill');
    expect(rolledBack.activeWriter).toBe('current-host');
    expect(rolledBack.dualWriteForbidden).toBe(true);
    expect(rolledBack.rollbackHistory).toHaveLength(1);
    expect(rolledBack.rollbackHistory[0]?.reason).toBe('post-switch-regression-drill');
  });

  it('compacts closed desktop loop context at >=75% without mutating accepted history or dropping pending approvals and receipts (6B.1-04)', async () => {
    const initialHistory = [
      { role: 'system', content: 'Respect locked audio tracks.' },
      { role: 'user', content: 'A'.repeat(2400) },
      { role: 'assistant', content: 'B'.repeat(2400) },
      { role: 'user', content: 'C'.repeat(2400) },
      { role: 'assistant', content: 'D'.repeat(2400) },
      { role: 'user', content: 'Trim intro while approval appr-77 is pending.' },
    ];
    const snapshotBefore = JSON.stringify(initialHistory);
    const seenRequests: Array<readonly unknown[]> = [];
    const compactionEvents: CompactClosedContextResult[] = [];
    const ledger = createJoyAgentBudgetLedger();

    const outcome = await runBoundedToolExchange(
      initialHistory,
      async (messages) => {
        seenRequests.push(messages);
        return JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Kept pending approval intact.' } }],
          usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 },
        });
      },
      vi.fn(async () => ({ ok: true })),
      {
        ledger,
        compaction: {
          knownContextTokens: 4_000,
          reservedResponseTokens: 1_000, // usable 3,000 -> 75% = 2,250 tokens; initialHistory > 2,400 tokens
          authority: {
            constraints: ['Respect locked audio tracks'],
            activeEntities: ['clip:intro'],
            unresolvedApprovals: [
              { approvalId: 'appr-77', callId: 'call-77', changeSetId: 'cs-77', status: 'pending' },
            ],
            receiptReferences: [{ receiptId: 'rcpt-77', operationCount: 1, changes: ['timeline'] }],
          },
          onCompacted: (res) => compactionEvents.push(res),
        },
      },
    );

    expect(outcome).toEqual({ kind: 'answer', text: 'Kept pending approval intact.' });
    // Original accepted history array was NOT mutated.
    expect(JSON.stringify(initialHistory)).toBe(snapshotBefore);
    expect(compactionEvents).toHaveLength(1);
    expect(compactionEvents[0]?.compacted).toBe(true);
    expect(ledger.snapshot().compactions).toBe(1);

    const outbound = seenRequests[0] as Array<{ role: string; content: string }>;
    expect(outbound.length).toBeLessThan(initialHistory.length);
    const summaryMsg = outbound.find((m) => m.content.includes('[JOY Public Compaction v1]'));
    expect(summaryMsg).toBeDefined();
    expect(summaryMsg?.content).toContain('appr-77(call=call-77,changeSet=cs-77)');
    expect(summaryMsg?.content).toContain('rcpt-77(ops=1,changes=timeline)');
    expect(summaryMsg?.content).toContain('Respect locked audio tracks');
  });

  it('compacts only once across a 4-step tool loop starting >=75% without burning compaction budget or using cumulative spend (6B.1-04)', async () => {
    const initialHistory = [
      { role: 'system', content: 'Respect timeline locks.' },
      { role: 'user', content: 'U1: ' + 'x'.repeat(2400) },
      { role: 'assistant', content: 'A1: ' + 'y'.repeat(2400) },
      { role: 'user', content: 'U2: ' + 'z'.repeat(2400) },
      { role: 'assistant', content: 'A2: ' + 'w'.repeat(2400) },
      { role: 'user', content: 'Inspect context in 4 short steps.' },
    ];
    const snapshotBefore = JSON.stringify(initialHistory);
    const ledger = createJoyAgentBudgetLedger({ policy: { maxCompactions: 3 } });
    const compactedCount = { total: 0 };
    let exchange = 0;

    const outcome = await runBoundedToolExchange(
      initialHistory,
      async () => {
        exchange += 1;
        if (exchange <= 3) {
          return JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `call-step-${exchange}`,
                      type: 'function',
                      function: { name: 'read_project_context', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
            // High cumulative token spend across exchanges must NOT re-trigger compaction
            // when the active outbound projection itself is well below 75%.
            usage: { prompt_tokens: 1500, completion_tokens: 100, total_tokens: 1600 },
          });
        }
        return JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: 'Completed all 4 exchanges cleanly.' } },
          ],
          usage: { prompt_tokens: 1500, completion_tokens: 80, total_tokens: 1580 },
        });
      },
      vi.fn(async () => ({ clips: ['intro'] })),
      {
        ledger,
        compaction: {
          knownContextTokens: 4_000,
          reservedResponseTokens: 1_000, // usable 3,000 -> 75% = 2,250 tokens
          authority: {
            constraints: ['Respect timeline locks'],
            unresolvedApprovals: [
              { approvalId: 'appr-multi', callId: 'call-pending-9', status: 'pending' },
            ],
            receiptReferences: [
              { receiptId: 'rcpt-multi', operationCount: 1, changes: ['timeline'] },
            ],
          },
          onCompacted: (res) => {
            if (res.compacted) compactedCount.total += 1;
          },
        },
      },
    );

    expect(outcome).toEqual({ kind: 'answer', text: 'Completed all 4 exchanges cleanly.' });
    expect(exchange).toBe(4);
    expect(compactedCount.total).toBe(1);
    expect(ledger.snapshot().compactions).toBe(1);
    expect(ledger.snapshot().totalTokens).toBe(6_380); // cumulative > 2,250 yet did NOT falsely re-compact!
    expect(JSON.stringify(initialHistory)).toBe(snapshotBefore);
  });
});
