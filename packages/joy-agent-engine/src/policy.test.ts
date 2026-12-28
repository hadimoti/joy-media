import { describe, expect, it, vi } from 'vitest';
import {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  DEFAULT_PREVIEW_PERMISSION_POLICY,
  JOY_AGENT_ADAPTER_KINDS,
  JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS,
  JOY_AGENT_PERMISSION_CLASSES,
  JOY_AGENT_POLICY_VERSION,
  STRATA_LOCAL_HARD_MAX_OUTPUT_TOKENS,
  SUGGEST_ONLY_PERMISSION_POLICY,
  JoyAgentApprovalClock,
  JoyAgentPolicyError,
  adapterOutputTokenCeiling,
  assertJoyAgentPermission,
  clampOutputTokensForAdapter,
  classifyPermissionClassByName,
  createJoyAgentBudgetLedger,
  createJoyAgentPermissionPolicy,
  evaluateJoyAgentPermission,
  resolveJoyAgentPolicy,
} from './policy.js';
import { DEFAULT_JOY_AGENT_LIMITS, joyAgentLimitsFromPolicy } from './limits.js';
import {
  JOY_AGENT_ERROR_CODES,
  JOY_AGENT_PROTOCOL_VERSION,
  parseJoyAgentSafeEvent,
} from './contracts.js';
import { classifyJoyAgentError, toSafeJoyAgentError } from './redaction.js';
import {
  JOY_AGENT_TOOL_METADATA,
  ReadConcurrencyGate,
  createJoyAgentTools,
  type JoyAgentToolBridge,
} from './tools.js';
import { ChatCompletionStreamAdapter } from './chat-completion-stream-adapter.js';
import { readDesktopChatStream } from './desktop-stream.js';
import { parseJoyCodeStreamEvent, type JoyCodeStreamEvent } from './joy-code-stream-contract.js';

const streamIdentity = {
  pageId: 'page-1',
  windowGeneration: 'gen-1',
  projectId: 'proj-1',
  sessionId: 'sess-1',
  runId: 'run-1',
  attemptId: 'att-1',
  requestId: 'req-1',
} as const;

function makeBridge(overrides: Partial<JoyAgentToolBridge> = {}): JoyAgentToolBridge {
  return {
    readProjectSummary: async () => ({ project: 'ok' }),
    readSelection: async () => ({ selection: [] }),
    readTimelineWindow: async () => ({ clips: [] }),
    readAssetMetadata: async () => ({ assets: [] }),
    readStyleCatalog: async () => ({ styles: [] }),
    proposeTimelineOperations: async () => ({ accepted: true }),
    proposeDocumentOperations: async () => ({ accepted: true }),
    submitPlan: async () => ({ pendingApproval: true }),
    searchStock: async () => ({ items: [] }),
    importStock: async () => ({ assetId: 'asset-1' }),
    ...overrides,
  };
}

describe('6B.1-03 C01: versioned default vs ceiling policy and adapter ceilings', () => {
  it('exposes policy version 2 with exact unified defaults', () => {
    expect(JOY_AGENT_POLICY_VERSION).toBe(2);
    expect(DEFAULT_JOY_AGENT_POLICY.version).toBe(2);
    expect(DEFAULT_JOY_AGENT_POLICY.maxExchanges).toBe(32);
    expect(DEFAULT_JOY_AGENT_POLICY.maxToolCalls).toBe(64);
    expect(DEFAULT_JOY_AGENT_POLICY.maxConcurrentReads).toBe(2);
    expect(DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse).toBe(16_384);
    expect(DEFAULT_JOY_AGENT_POLICY.activeTimeMs).toBe(300_000);
    expect(DEFAULT_JOY_AGENT_POLICY.idleTimeoutMs).toBe(90_000);
    expect(Object.isFrozen(DEFAULT_JOY_AGENT_POLICY)).toBe(true);
    expect(Object.isFrozen(CEILING_JOY_AGENT_POLICY)).toBe(true);

    expect(DEFAULT_JOY_AGENT_LIMITS.maxSteps).toBe(32);
    expect(DEFAULT_JOY_AGENT_LIMITS.maxToolCalls).toBe(64);
    expect(DEFAULT_JOY_AGENT_LIMITS.maxConcurrentReads).toBe(2);
    expect(DEFAULT_JOY_AGENT_LIMITS.maxOutputTokens).toBe(16_384);
    expect(DEFAULT_JOY_AGENT_LIMITS.wallTimeMs).toBe(300_000);
    expect(DEFAULT_JOY_AGENT_LIMITS.idleTimeoutMs).toBe(90_000);
  });

  it('clamps maxOutputTokensPerResponse by per-adapter ceilings across all 5 adapters', () => {
    expect(JOY_AGENT_ADAPTER_KINDS).toEqual([
      'chat-completions',
      'anthropic-messages',
      'chatgpt-responses',
      'local-loopback',
      'strata-local',
    ]);
    for (const adapter of JOY_AGENT_ADAPTER_KINDS) {
      const ceiling = JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS[adapter];
      expect(clampOutputTokensForAdapter(undefined, adapter)).toBe(
        Math.min(DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse, ceiling),
      );
      expect(clampOutputTokensForAdapter(999_999, adapter)).toBe(ceiling);
      expect(clampOutputTokensForAdapter(512, adapter)).toBe(512);
      const policy = resolveJoyAgentPolicy({ maxOutputTokensPerResponse: 999_999 }, { adapter });
      expect(policy.maxOutputTokensPerResponse).toBe(ceiling);
    }
    expect(
      resolveJoyAgentPolicy(undefined, { adapter: 'anthropic-messages' })
        .maxOutputTokensPerResponse,
    ).toBe(8_192);
    expect(
      resolveJoyAgentPolicy(undefined, { adapter: 'local-loopback' }).maxOutputTokensPerResponse,
    ).toBe(4_096);
    expect(
      resolveJoyAgentPolicy(undefined, { adapter: 'strata-local' }).maxOutputTokensPerResponse,
    ).toBe(16_384);
    expect(STRATA_LOCAL_HARD_MAX_OUTPUT_TOKENS).toBe(32_768);
    expect(adapterOutputTokenCeiling('strata-local')).toBe(16_384);
    expect(adapterOutputTokenCeiling('strata-local', 8_192)).toBe(8_192);
    expect(adapterOutputTokenCeiling('strata-local', 24_576)).toBe(24_576);
    expect(adapterOutputTokenCeiling('strata-local', 131_072)).toBe(32_768);
    expect(clampOutputTokensForAdapter(24_576, 'strata-local', 32_768)).toBe(24_576);
    expect(clampOutputTokensForAdapter(999_999, 'strata-local', 65_536)).toBe(32_768);
    expect(
      resolveJoyAgentPolicy(
        { maxOutputTokensPerResponse: 32_768 },
        { adapter: 'strata-local', modelMaxOutputTokens: 32_768 },
      ).maxOutputTokensPerResponse,
    ).toBe(32_768);
    expect(
      resolveJoyAgentPolicy(
        { maxOutputTokensPerResponse: 32_768 },
        { adapter: 'strata-local', modelMaxOutputTokens: 12_000 },
      ).maxOutputTokensPerResponse,
    ).toBe(12_000);
  });

  it('falls back safely on invalid, negative, fractional, or non-finite values', () => {
    const policy = resolveJoyAgentPolicy({
      maxExchanges: Number.NaN,
      maxToolCalls: -5,
      maxConcurrentReads: 1.5,
      activeTimeMs: Number.POSITIVE_INFINITY,
      idleTimeoutMs: 0,
    });
    expect(policy.maxExchanges).toBe(DEFAULT_JOY_AGENT_POLICY.maxExchanges);
    expect(policy.maxToolCalls).toBe(DEFAULT_JOY_AGENT_POLICY.maxToolCalls);
    expect(policy.maxConcurrentReads).toBe(DEFAULT_JOY_AGENT_POLICY.maxConcurrentReads);
    expect(policy.activeTimeMs).toBe(DEFAULT_JOY_AGENT_POLICY.activeTimeMs);
    expect(policy.idleTimeoutMs).toBe(DEFAULT_JOY_AGENT_POLICY.idleTimeoutMs);
  });
});

describe('6B.1-03 C02: 64-exchange override and cumulative JoyAgentBudgetLedger', () => {
  it('allows maxExchanges override up to 64 while keeping cumulative ceilings strictly bounded', () => {
    const policy64 = resolveJoyAgentPolicy({
      maxExchanges: 64,
      maxTotalTokens: 9_999_999,
      maxCumulativeBytes: 999_999_999,
      maxCostMicrodollars: 999_999_999,
      maxRetries: 50,
    });
    expect(policy64.maxExchanges).toBe(64);
    expect(policy64.maxTotalTokens).toBe(CEILING_JOY_AGENT_POLICY.maxTotalTokens);
    expect(policy64.maxCumulativeBytes).toBe(CEILING_JOY_AGENT_POLICY.maxCumulativeBytes);
    expect(policy64.maxCostMicrodollars).toBe(CEILING_JOY_AGENT_POLICY.maxCostMicrodollars);
    expect(policy64.maxRetries).toBe(CEILING_JOY_AGENT_POLICY.maxRetries);

    const clamped = resolveJoyAgentPolicy({ maxExchanges: 120 });
    expect(clamped.maxExchanges).toBe(64);
    expect(joyAgentLimitsFromPolicy(clamped).maxSteps).toBe(64);
  });

  it('counts retries, compactions, and subtasks toward cumulative totals and stops at budget exhaustion', () => {
    let clock = 10_000;
    const ledger = createJoyAgentBudgetLedger({
      policy: {
        maxExchanges: 64,
        maxTotalTokens: 1_000,
        maxCumulativeBytes: 10_000,
        maxCostMicrodollars: 500,
        maxRetries: 3,
        maxCompactions: 4,
        maxSubtasks: 8,
      },
      startedAtMs: clock,
      now: () => clock,
    });

    clock += 1_000;
    ledger.recordExchange({
      bytes: 1_000,
      costMicrodollars: 50,
      usage: { accuracy: 'measured', inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    });

    clock += 1_000;
    ledger.recordRetry({
      bytes: 1_500,
      costMicrodollars: 75,
      usage: { accuracy: 'measured', inputTokens: 120, outputTokens: 80, totalTokens: 200 },
    });

    clock += 1_000;
    ledger.recordCompaction({
      bytes: 2_000,
      costMicrodollars: 60,
      usage: { accuracy: 'estimated', inputTokens: 150, outputTokens: 50, totalTokens: 200 },
    });

    clock += 1_000;
    ledger.recordSubtask({
      exchanges: 2,
      toolCalls: 3,
      retries: 1,
      compactions: 1,
      bytes: 2_500,
      costMicrodollars: 100,
      usage: { accuracy: 'measured', inputTokens: 200, outputTokens: 100, totalTokens: 300 },
    });

    const snap = ledger.snapshot();
    expect(snap).toMatchObject({
      policyVersion: 2,
      exchanges: 5, // 1 exchange + 1 retry + 1 compaction + 2 subtask exchanges
      toolCalls: 3,
      retries: 2, // 1 retry + 1 subtask retry
      compactions: 2, // 1 compaction + 1 subtask compaction
      subtasks: 1,
      inputTokens: 570,
      outputTokens: 280,
      totalTokens: 850,
      cumulativeBytes: 7_000,
      costMicrodollars: 285,
      activeTimeMs: 4_000,
      lastProgressAtMs: 14_000,
      usageAccuracy: 'estimated', // mixed measured + estimated degrades honestly to estimated
    });

    // Next exchange pushing totalTokens over 1_000 trips JOY_AGENT_BUDGET_EXHAUSTED even though exchanges < 64
    clock += 500;
    expect(() =>
      ledger.recordExchange({
        usage: { accuracy: 'measured', inputTokens: 150, outputTokens: 50, totalTokens: 200 },
      }),
    ).toThrow(JoyAgentPolicyError);
    try {
      ledger.recordExchange({
        usage: { accuracy: 'measured', inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
    } catch (error) {
      expect(error).toBeInstanceOf(JoyAgentPolicyError);
      expect((error as JoyAgentPolicyError).code).toBe('JOY_AGENT_BUDGET_EXHAUSTED');
    }
  });

  it('enforces maxExchanges up to 64 when cumulative totals stay within limits', () => {
    let clock = 0;
    const ledger = createJoyAgentBudgetLedger({
      policy: { maxExchanges: 64 },
      startedAtMs: clock,
      now: () => clock,
    });
    for (let i = 0; i < 64; i += 1) {
      clock += 100;
      ledger.recordExchange({ bytes: 64 });
    }
    expect(ledger.snapshot().exchanges).toBe(64);
    clock += 100;
    expect(() => ledger.recordExchange({ bytes: 64 })).toThrow('JOY_AGENT_BUDGET_EXHAUSTED');
  });

  it('enforces idle timeout independently and lets recordProgress reset idle without consuming exchanges', () => {
    let clock = 1_000;
    const ledger = createJoyAgentBudgetLedger({
      policy: { activeTimeMs: 300_000, idleTimeoutMs: 90_000 },
      startedAtMs: clock,
      now: () => clock,
    });

    clock += 60_000;
    ledger.recordProgress();
    expect(ledger.snapshot().exchanges).toBe(0);
    expect(ledger.snapshot().activeTimeMs).toBe(60_000);
    expect(ledger.snapshot().lastProgressAtMs).toBe(61_000);

    clock += 60_000;
    ledger.checkTimers(); // 60s since progress < 90s idle timeout, 120s active < 300s

    clock += 90_001;
    expect(() => ledger.checkTimers()).toThrow('JOY_AGENT_IDLE_TIMEOUT');
  });

  it('tracks usageAccuracy honestly and never fabricates zero counts in public usage', () => {
    const ledger = createJoyAgentBudgetLedger({ startedAtMs: 0, now: () => 0 });
    expect(ledger.snapshot().usageAccuracy).toBe('unknown');
    expect(ledger.toPublicUsage()).toEqual({ accuracy: 'unknown' });
    expect(ledger.toPublicUsage()).not.toHaveProperty('totalTokens');

    ledger.recordExchange({
      usage: { accuracy: 'measured', inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    expect(ledger.toPublicUsage()).toEqual({
      accuracy: 'measured',
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });

    // If a subsequent exchange has unknown provider usage, cumulative accuracy degrades to unknown
    ledger.recordExchange({ usage: { accuracy: 'unknown' } });
    expect(ledger.snapshot().usageAccuracy).toBe('unknown');
    expect(ledger.toPublicUsage()).toEqual({ accuracy: 'unknown' });
    expect(ledger.toPublicUsage()).not.toHaveProperty('inputTokens');
  });
});

describe('6B.1-03 C03: expiring approval clock, 5-class permissions, and ReadConcurrencyGate', () => {
  it('pauses activeTimeMs and idleTimeoutMs while awaiting approval and expires on wall clock', () => {
    let clock = 10_000;
    const ledger = createJoyAgentBudgetLedger({
      policy: { activeTimeMs: 30_000, idleTimeoutMs: 10_000, approvalTimeoutMs: 120_000 },
      startedAtMs: clock,
      now: () => clock,
    });

    // Run 5s of active execution
    clock += 5_000;
    ledger.recordExchange({ bytes: 128 });
    expect(ledger.snapshot().activeTimeMs).toBe(5_000);

    // Pause for approval — wait 60s (longer than BOTH idleTimeoutMs 10s and activeTimeMs 30s!)
    const waiting = ledger.beginApprovalWait('approval-1');
    expect(waiting.pending).toBe(true);
    expect(waiting.expiresAtMs).toBe(15_000 + 120_000);

    clock += 60_000;
    ledger.checkTimers(); // still within 120s approval timeout!
    expect(ledger.snapshot().activeTimeMs).toBe(5_000); // active clock paused!
    expect(ledger.snapshot().awaitingApproval).toBe(true);
    expect(ledger.snapshot().approvalRemainingMs).toBe(60_000);

    // Cannot execute model exchanges while approval is pending
    expect(() => ledger.recordExchange()).toThrow('JOY_AGENT_PERMISSION_DENIED');

    // Approve at +60s — active clock resumes with 5_000ms intact
    const resolution = ledger.resolveApprovalWait('approval-1', 'approved');
    expect(resolution).toEqual({ status: 'approved', approvalId: 'approval-1', waitedMs: 60_000 });
    expect(ledger.snapshot().activeTimeMs).toBe(5_000);
    expect(ledger.snapshot().awaitingApproval).toBe(false);

    // Run 5s more active work — total activeTimeMs is 10_000 (not 70_000!)
    clock += 5_000;
    ledger.recordExchange({ bytes: 128 });
    expect(ledger.snapshot().activeTimeMs).toBe(10_000);

    // Second approval expires cleanly on wall clock
    ledger.beginApprovalWait('approval-2', { timeoutMs: 20_000 });
    clock += 20_000;
    expect(ledger.checkApproval().expired).toBe(true);
    expect(() => ledger.checkTimers()).toThrow('JOY_AGENT_APPROVAL_EXPIRED');
    expect(() => ledger.resolveApprovalWait('approval-2', 'approved')).toThrow(
      'JOY_AGENT_APPROVAL_EXPIRED',
    );
  });

  it('supports standalone JoyAgentApprovalClock expiration and denial', () => {
    let clock = 500;
    const approvalClock = new JoyAgentApprovalClock({ defaultTimeoutMs: 5_000, now: () => clock });
    approvalClock.begin('apr-1');
    clock += 2_000;
    expect(approvalClock.check()).toMatchObject({
      pending: true,
      approvalId: 'apr-1',
      remainingMs: 3_000,
      expired: false,
    });
    expect(approvalClock.resolve('apr-1', 'denied')).toEqual({
      status: 'denied',
      approvalId: 'apr-1',
      waitedMs: 2_000,
    });
    expect(approvalClock.isPending()).toBe(false);
  });

  it('keeps Suggest (suggest-only), Preview (preview-and-approve), and all 6 permission classes distinct', () => {
    expect(JOY_AGENT_PERMISSION_CLASSES).toEqual([
      'local-read',
      'local-generation',
      'upload',
      'network',
      'generation',
      'edit',
    ]);

    // Suggest mode allows local-read and always denies edit, remote generation, and local-generation
    expect(evaluateJoyAgentPermission(SUGGEST_ONLY_PERMISSION_POLICY, 'local-read').decision).toBe(
      'allow',
    );
    for (const cls of ['local-generation', 'upload', 'network', 'generation', 'edit'] as const) {
      expect(evaluateJoyAgentPermission(SUGGEST_ONLY_PERMISSION_POLICY, cls)).toMatchObject({
        decision: 'deny',
        code: 'JOY_AGENT_PERMISSION_DENIED',
      });
    }
    // Even if someone passes allowedClasses with edit/generation/local-generation under suggest-only, they stay denied
    const forcedSuggest = createJoyAgentPermissionPolicy({
      executionMode: 'suggest-only',
      allowedClasses: ['local-read', 'local-generation', 'edit', 'generation'],
      approvalRequiredClasses: [],
    });
    expect(evaluateJoyAgentPermission(forcedSuggest, 'edit').decision).toBe('deny');
    expect(evaluateJoyAgentPermission(forcedSuggest, 'generation').decision).toBe('deny');
    expect(evaluateJoyAgentPermission(forcedSuggest, 'local-generation').decision).toBe('deny');

    // Preview mode allows local-read and requires approval for edit, upload, network, generation, local-generation
    expect(
      evaluateJoyAgentPermission(DEFAULT_PREVIEW_PERMISSION_POLICY, 'local-read').decision,
    ).toBe('allow');
    expect(evaluateJoyAgentPermission(DEFAULT_PREVIEW_PERMISSION_POLICY, 'edit')).toMatchObject({
      decision: 'require-approval',
      reason: 'preview-requires-approval',
    });

    // Selective allow-list proves all 6 classes are independently gated
    const networkOnlyPreview = createJoyAgentPermissionPolicy({
      executionMode: 'preview-and-approve',
      allowedClasses: ['local-read', 'network'],
      approvalRequiredClasses: ['local-generation', 'upload', 'generation', 'edit'],
    });
    expect(evaluateJoyAgentPermission(networkOnlyPreview, 'local-read').decision).toBe('allow');
    expect(evaluateJoyAgentPermission(networkOnlyPreview, 'network').decision).toBe('allow');
    expect(evaluateJoyAgentPermission(networkOnlyPreview, 'local-generation').decision).toBe(
      'deny',
    );
    expect(evaluateJoyAgentPermission(networkOnlyPreview, 'upload').decision).toBe('deny');
    expect(evaluateJoyAgentPermission(networkOnlyPreview, 'generation').decision).toBe('deny');
    expect(evaluateJoyAgentPermission(networkOnlyPreview, 'edit').decision).toBe('deny');

    // Local-only privacy blocks remote upload, network, and generation while keeping local-read, local-generation & edit permitted
    const localOnlyPreview = createJoyAgentPermissionPolicy({
      executionMode: 'preview-and-approve',
      allowedClasses: ['local-read', 'local-generation', 'upload', 'network', 'generation', 'edit'],
      privacyMode: 'local-only',
    });
    expect(evaluateJoyAgentPermission(localOnlyPreview, 'local-read').decision).toBe('allow');
    expect(evaluateJoyAgentPermission(localOnlyPreview, 'local-generation').decision).toBe(
      'require-approval',
    );
    expect(evaluateJoyAgentPermission(localOnlyPreview, 'edit').decision).toBe('require-approval');
    for (const remote of ['upload', 'network', 'generation'] as const) {
      expect(evaluateJoyAgentPermission(localOnlyPreview, remote)).toMatchObject({
        decision: 'deny',
        code: 'JOY_AGENT_PERMISSION_DENIED',
        reason: 'local-only-blocks-remote',
      });
    }

    // Local-only with auto-allowed local-generation executes seamlessly with zero remote egress
    const localOnlyAuto = createJoyAgentPermissionPolicy({
      executionMode: 'auto-apply-low-risk',
      allowedClasses: ['local-read', 'local-generation', 'edit'],
      approvalRequiredClasses: ['edit'],
      privacyMode: 'local-only',
    });
    expect(evaluateJoyAgentPermission(localOnlyAuto, 'local-generation').decision).toBe('allow');
    expect(
      evaluateJoyAgentPermission(localOnlyAuto, 'local-generation', { isLanBridge: false })
        .decision,
    ).toBe('allow');
    expect(
      evaluateJoyAgentPermission(localOnlyAuto, 'local-generation', { isLanBridge: true }),
    ).toMatchObject({
      decision: 'deny',
      code: 'JOY_AGENT_PERMISSION_DENIED',
      reason: 'local-only-blocks-lan-generation',
    });
    expect(
      evaluateJoyAgentPermission(localOnlyAuto, 'local-generation', { dataLeavesDevice: true }),
    ).toMatchObject({
      decision: 'deny',
      code: 'JOY_AGENT_PERMISSION_DENIED',
      reason: 'local-only-blocks-lan-generation',
    });

    expect(() => assertJoyAgentPermission(DEFAULT_PREVIEW_PERMISSION_POLICY, 'edit')).toThrow(
      'JOY_AGENT_PERMISSION_DENIED',
    );
    expect(
      assertJoyAgentPermission(DEFAULT_PREVIEW_PERMISSION_POLICY, 'edit', { approved: true })
        .decision,
    ).toBe('require-approval');
  });

  it('annotates every JOY_AGENT_TOOL_METADATA entry with explicit permissionClass and enforces it at tool dispatch', async () => {
    for (const [name, meta] of Object.entries(JOY_AGENT_TOOL_METADATA)) {
      expect(JOY_AGENT_PERMISSION_CLASSES).toContain(meta.permissionClass);
      expect(meta.permissionClass).toBe(classifyPermissionClassByName(name));
    }
    expect(JOY_AGENT_TOOL_METADATA.read_project_summary?.permissionClass).toBe('local-read');
    expect(JOY_AGENT_TOOL_METADATA.stock_search?.permissionClass).toBe('network');
    expect(JOY_AGENT_TOOL_METADATA.stock_import?.permissionClass).toBe('network');
    expect(JOY_AGENT_TOOL_METADATA.propose_timeline_operations?.permissionClass).toBe('edit');
    expect(JOY_AGENT_TOOL_METADATA.submit_plan?.permissionClass).toBe('edit');
    expect(classifyPermissionClassByName('generate_image')).toBe('generation');
    expect(classifyPermissionClassByName('local_visual_generate')).toBe('local-generation');
    expect(classifyPermissionClassByName('local_visual_models')).toBe('local-generation');
    expect(classifyPermissionClassByName('upload_frame')).toBe('upload');

    const proposeSpy = vi.fn(async () => ({ accepted: true }));
    const suggestTools = createJoyAgentTools(
      makeBridge({ proposeTimelineOperations: proposeSpy }),
      DEFAULT_JOY_AGENT_LIMITS,
      { permissionPolicy: SUGGEST_ONLY_PERMISSION_POLICY },
    );
    await expect(
      (suggestTools.read_project_summary as { execute: () => Promise<unknown> }).execute(),
    ).resolves.toEqual({ project: 'ok' });
    await expect(
      (
        suggestTools.propose_timeline_operations as {
          execute: (input: unknown) => Promise<unknown>;
        }
      ).execute({ operations: [] }),
    ).rejects.toThrow('JOY_AGENT_PERMISSION_DENIED');
    await expect(
      (
        suggestTools.stock_search as {
          execute: (input: unknown) => Promise<unknown>;
        }
      ).execute({ query: 'city' }),
    ).rejects.toThrow('JOY_AGENT_PERMISSION_DENIED');
    expect(proposeSpy).not.toHaveBeenCalled();
  });

  it('respects custom maxConcurrent in ReadConcurrencyGate (bug fix for tools.ts:305)', async () => {
    for (const cap of [1, 3]) {
      const gate = new ReadConcurrencyGate(cap);
      expect(gate.limit).toBe(cap);
      let active = 0;
      let peak = 0;
      const runOne = () =>
        gate.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active -= 1;
          return true;
        });
      await Promise.all(Array.from({ length: 6 }, runOne));
      expect(peak).toBe(cap);
    }

    // Verify through createJoyAgentTools with tighter maxConcurrentReads: 1
    let activeReads = 0;
    let peakReads = 0;
    const tools = createJoyAgentTools(
      makeBridge({
        readProjectSummary: async () => {
          activeReads += 1;
          peakReads = Math.max(peakReads, activeReads);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeReads -= 1;
          return { ok: true };
        },
      }),
      { ...DEFAULT_JOY_AGENT_LIMITS, maxConcurrentReads: 1 },
    );
    const execute = (tools.read_project_summary as { execute: () => Promise<unknown> }).execute;
    await Promise.all([execute(), execute(), execute()]);
    expect(peakReads).toBe(1);
  });
});

describe('6B.1-03 Usage honesty and new safe error codes', () => {
  it('registers and classifies new policy/timeout/approval/budget error codes', () => {
    for (const code of [
      'JOY_AGENT_PERMISSION_DENIED',
      'JOY_AGENT_IDLE_TIMEOUT',
      'JOY_AGENT_APPROVAL_EXPIRED',
      'JOY_AGENT_BUDGET_EXHAUSTED',
    ] as const) {
      expect(JOY_AGENT_ERROR_CODES).toContain(code);
      expect(classifyJoyAgentError(new Error(`${code}: detail`))).toBe(code);
    }
    expect(toSafeJoyAgentError(new Error('JOY_AGENT_PERMISSION_DENIED'))).toEqual({
      code: 'JOY_AGENT_PERMISSION_DENIED',
      retryable: false,
    });
    expect(toSafeJoyAgentError(new Error('JOY_AGENT_APPROVAL_EXPIRED'))).toEqual({
      code: 'JOY_AGENT_APPROVAL_EXPIRED',
      retryable: false,
    });
    expect(toSafeJoyAgentError(new Error('JOY_AGENT_BUDGET_EXHAUSTED'))).toEqual({
      code: 'JOY_AGENT_BUDGET_EXHAUSTED',
      retryable: false,
    });
    expect(toSafeJoyAgentError(new Error('JOY_AGENT_IDLE_TIMEOUT'))).toEqual({
      code: 'JOY_AGENT_IDLE_TIMEOUT',
      retryable: true,
    });
  });

  it('rejects fabricated zero tokens on unknown usage in both safe and stream event parsers', () => {
    const safeBase = {
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      runId: 'run-1',
      seq: 0,
      at: '2026-12-16T16:00:00.000Z',
    };
    expect(parseJoyAgentSafeEvent({ ...safeBase, type: 'usage', accuracy: 'unknown' })).toEqual({
      ...safeBase,
      type: 'usage',
      accuracy: 'unknown',
    });
    expect(() =>
      parseJoyAgentSafeEvent({
        ...safeBase,
        type: 'usage',
        accuracy: 'unknown',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }),
    ).toThrow('JOY_AGENT_INVALID_EVENT');

    expect(() =>
      parseJoyCodeStreamEvent({
        version: 1,
        ...streamIdentity,
        seq: 0,
        type: 'usage',
        accuracy: 'unknown',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }),
    ).toThrow('JOY_CODE_INVALID_STREAM_MESSAGE');
  });

  it('emits measured usage when reported on trailing OpenAI stream chunk and unknown without zeros when absent', async () => {
    const encoder = new TextEncoder();
    const measuredStream =
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } })}\n\n` +
      'data: [DONE]\n\n';

    const events: JoyCodeStreamEvent[] = [];
    const adapter = new ChatCompletionStreamAdapter(streamIdentity, (event) => events.push(event));
    adapter.start();
    adapter.push(encoder.encode(measuredStream));
    adapter.end({ validate: (_id, v) => v, permitted: () => true, current: () => true });
    expect(adapter.getUsage()).toEqual({
      accuracy: 'measured',
      inputTokens: 14,
      outputTokens: 6,
      totalTokens: 20,
    });
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      type: 'usage',
      accuracy: 'measured',
      inputTokens: 14,
      outputTokens: 6,
      totalTokens: 20,
    });

    // Verify readDesktopChatStream preserves measured usage and never fabricates zeros when absent
    const makeBody = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(text));
          controller.close();
        },
      });
    const observedMeasured: Array<Extract<JoyCodeStreamEvent, { type: 'usage' }>> = [];
    const measuredReply = JSON.parse(
      await readDesktopChatStream(
        makeBody(measuredStream),
        streamIdentity,
        new Set(),
        new AbortController().signal,
        () => undefined,
        (usage) => observedMeasured.push(usage),
      ),
    );
    expect(measuredReply.usage).toEqual({
      prompt_tokens: 14,
      completion_tokens: 6,
      total_tokens: 20,
    });
    expect(observedMeasured[0]).toMatchObject({
      accuracy: 'measured',
      inputTokens: 14,
      outputTokens: 6,
      totalTokens: 20,
    });

    const absentStream =
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n';
    const observedUnknown: Array<Extract<JoyCodeStreamEvent, { type: 'usage' }>> = [];
    const unknownReply = JSON.parse(
      await readDesktopChatStream(
        makeBody(absentStream),
        streamIdentity,
        new Set(),
        new AbortController().signal,
        () => undefined,
        (usage) => observedUnknown.push(usage),
      ),
    );
    expect(unknownReply).not.toHaveProperty('usage');
    expect(observedUnknown[0]).toMatchObject({ type: 'usage', accuracy: 'unknown' });
    expect(observedUnknown[0]).not.toHaveProperty('inputTokens');
    expect(observedUnknown[0]).not.toHaveProperty('outputTokens');
    expect(observedUnknown[0]).not.toHaveProperty('totalTokens');
  });
});
