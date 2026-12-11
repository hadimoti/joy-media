import { describe, expect, it } from 'vitest';
import { ApprovalEngine, buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  AGENT_POLICY_STORAGE_KEY,
  AgentIdempotencyConflictError,
  AgentRunRevocationGuard,
  approvalPolicyForAgentPolicy,
  bootstrapCleanProfileAgentPolicy,
  bootstrapFreshDesktopAgentPolicy,
  assertModelApplyPolicy,
  clampQualityCheckBudget,
  CLEAN_PROFILE_AGENT_POLICY,
  createAgentAutonomyPolicy,
  DEFAULT_AGENT_POLICY,
  DEFAULT_MAX_COST_PER_RUN_USD,
  DEFAULT_QUALITY_CHECK,
  LEGACY_AGENT_SETTINGS_STORAGE_KEY,
  loadAgentPolicy,
  QUALITY_CHECK_BUDGET_BOUNDS,
  RESTRICTIVE_READ_ONLY_AGENT_POLICY,
  REVIEW_EDITS_AGENT_POLICY,
  revokeActiveAgentRunPolicy,
  saveAgentPolicy,
} from './agent-policy-settings.js';

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    values,
  };
}

describe('AgentPolicyPreferences v2', () => {
  it('seeds only a proven fresh Desktop profile with scoped local edit grants', () => {
    const fresh = storage();
    expect(bootstrapFreshDesktopAgentPolicy(fresh, { claimFreshAgentPolicy: () => true })).toBe(
      true,
    );
    const policy = loadAgentPolicy(fresh);
    expect(policy).toMatchObject({
      executionMode: 'full-auto-limited',
      allowedCapabilities: ['timeline.read', 'timeline.write'],
      maxCostPerRunUsd: 0,
      privacyMode: 'local-only',
      qualityCheck: { neverSendFramesToRemoteModel: true },
    });
    const engine = new ApprovalEngine(approvalPolicyForAgentPolicy(policy));
    const step = {
      id: '1',
      description: 'edit',
      mode: 'command' as const,
      tool: 'trimClip',
      arguments: {},
      dependsOn: [],
      expectedChange: 'edit',
      preconditions: [],
      requiresConfirmation: false,
    };
    const context = buildEditorContext(buildReferenceSpikeProject());
    expect(
      engine.evaluateStep(step, context, { capabilities: ['timeline.write'], isReversible: true })
        .decision,
    ).toBe('auto-approved');
    expect(
      engine.evaluateStep(step, context, { capabilities: ['provider.spend'], isReversible: true })
        .decision,
    ).toBe('blocked');
    expect(
      engine.evaluateStep(step, context, { capabilities: ['filesystem.write'], isReversible: true })
        .decision,
    ).toBe('blocked');
  });
  it.each([AGENT_POLICY_STORAGE_KEY, LEGACY_AGENT_SETTINGS_STORAGE_KEY])(
    'never overwrites preexisting or malformed %s during bootstrap',
    (key) => {
      const store = storage();
      store.setItem(key, '{broken');
      expect(bootstrapFreshDesktopAgentPolicy(store, { claimFreshAgentPolicy: () => true })).toBe(
        false,
      );
      expect(store.getItem(key)).toBe('{broken');
    },
  );
  it('keeps web and failed host/storage claims conservative', () => {
    const store = storage();
    expect(bootstrapFreshDesktopAgentPolicy(store, undefined)).toBe(false);
    expect(bootstrapFreshDesktopAgentPolicy(store, { claimFreshAgentPolicy: () => false })).toBe(
      false,
    );
    expect(store.getItem(AGENT_POLICY_STORAGE_KEY)).toBeNull();
    expect(
      bootstrapFreshDesktopAgentPolicy(
        {
          ...store,
          setItem: () => {
            throw new Error('denied');
          },
        },
        { claimFreshAgentPolicy: () => true },
      ),
    ).toBe(false);
  });
  it.each([AGENT_POLICY_STORAGE_KEY, LEGACY_AGENT_SETTINGS_STORAGE_KEY])(
    'does not turn malformed saved policy %s into fresh authority',
    (key) => {
      const store = storage();
      store.setItem(key, '{');
      const policy = loadAgentPolicy(store);
      expect(policy).toMatchObject({
        executionMode: 'suggest-only',
        allowedCapabilities: [],
        maxCostPerRunUsd: 0,
        privacyMode: 'local-only',
      });
      expect(store.getItem(key)).toBe('{');
      expect(() => assertModelApplyPolicy(policy)).toThrow();
      expect(approvalPolicyForAgentPolicy(policy).blockRemoteUploads).toBe(true);
    },
  );

  it('denies missing grants in a partial saved full-auto policy at the actual approval engine', () => {
    const store = storage();
    store.setItem(AGENT_POLICY_STORAGE_KEY, JSON.stringify({ executionMode: 'full-auto-limited' }));
    const policy = loadAgentPolicy(store);
    expect(policy).toMatchObject({
      allowedCapabilities: [],
      maxCostPerRunUsd: 0,
      privacyMode: 'local-only',
    });
    expect(() => assertModelApplyPolicy(policy)).toThrow();
    const engine = new ApprovalEngine(approvalPolicyForAgentPolicy(policy));
    const decision = engine.evaluateStep(
      {
        id: '1',
        description: 'edit',
        mode: 'command',
        tool: 'trimClip',
        arguments: {},
        dependsOn: [],
        expectedChange: 'edit',
        preconditions: [],
        requiresConfirmation: false,
      },
      buildEditorContext(buildReferenceSpikeProject()),
      { capabilities: ['timeline.write'], isReversible: true },
    );
    expect(decision.decision).toBe('blocked');
    expect(decision.reason).toContain('timeline.write');
  });

  it.each(['null', '[]', '42'])('treats saved non-object policy %s as unreadable', (value) => {
    const store = storage();
    store.setItem(AGENT_POLICY_STORAGE_KEY, value);
    expect(loadAgentPolicy(store)).toMatchObject({
      executionMode: 'suggest-only',
      allowedCapabilities: [],
      privacyMode: 'local-only',
    });
  });

  it.each([
    'suggest-only',
    'preview-and-approve',
    'auto-apply-low-risk',
    'full-auto-limited',
  ] as const)('preserves saved %s and its scoped grants', (executionMode) => {
    const store = storage();
    saveAgentPolicy(store, {
      ...DEFAULT_AGENT_POLICY,
      executionMode,
      allowedCapabilities: ['timeline.read'],
      privacyMode: 'local-only',
      maxCostPerRunUsd: 0,
    });
    expect(loadAgentPolicy(store)).toMatchObject({
      executionMode,
      allowedCapabilities: ['timeline.read'],
      privacyMode: 'local-only',
      maxCostPerRunUsd: 0,
    });
  });
  it('loads safe defaults when no policy exists', () => {
    expect(loadAgentPolicy(storage())).toEqual(DEFAULT_AGENT_POLICY);
  });

  it('keeps the established $10 cost threshold on a fresh install', () => {
    expect(DEFAULT_MAX_COST_PER_RUN_USD).toBe(10);
    expect(DEFAULT_AGENT_POLICY.maxCostPerRunUsd).toBe(10);
    expect(loadAgentPolicy(storage()).maxCostPerRunUsd).toBe(10);
  });

  it('keeps a cost limit the owner saved, whatever it is', () => {
    // A limit that was saved is the owner's own, whatever it is.
    const store = storage();
    saveAgentPolicy(store, { ...DEFAULT_AGENT_POLICY, maxCostPerRunUsd: 10 });

    expect(loadAgentPolicy(store).maxCostPerRunUsd).toBe(10);

    const half = storage();
    saveAgentPolicy(half, { ...DEFAULT_AGENT_POLICY, maxCostPerRunUsd: 0.5 });

    expect(loadAgentPolicy(half).maxCostPerRunUsd).toBe(0.5);
  });

  it('persists policy without any provider connection fields', () => {
    const store = storage();
    saveAgentPolicy(store, DEFAULT_AGENT_POLICY);
    const serialized = store.values.get(AGENT_POLICY_STORAGE_KEY);
    expect(serialized).toBeDefined();
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('baseUrl');
    expect(serialized).not.toContain('modelId');
    expect(serialized).not.toContain('deepSeek');
    expect(store.values.has(LEGACY_AGENT_SETTINGS_STORAGE_KEY)).toBe(false);
  });

  it('migrates only editing policy and removes the complete legacy record', () => {
    const store = storage();
    store.setItem(
      LEGACY_AGENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        activeHost: 'kilocode',
        executionMode: 'suggest-only',
        maxCostPerRunUsd: 2.5,
        privacyMode: 'local-only',
        workerPreference: 'any-approved',
        mediaProvider: 'media-test',
        joyCodeEngine: 'local-deepseek-harness',
        deepSeekHarnessEndpoint: 'https://provider.invalid/v1',
        deepSeekHarnessModel: 'provider/model',
        sentinel: 'do-not-retain',
      }),
    );

    const migrated = loadAgentPolicy(store);

    expect(migrated).toMatchObject({
      version: 2,
      executionMode: 'suggest-only',
      maxCostPerRunUsd: 2.5,
      privacyMode: 'local-only',
      workerPreference: 'browser-worker',
      mediaProvider: 'media-test',
      livePreview: true,
    });
    expect(store.values.has(LEGACY_AGENT_SETTINGS_STORAGE_KEY)).toBe(false);
    expect(store.values.get(AGENT_POLICY_STORAGE_KEY)).not.toContain('provider.invalid');
    expect(store.values.get(AGENT_POLICY_STORAGE_KEY)).not.toContain('sentinel');
    expect(Object.keys(migrated)).not.toContain('activeHost');
    expect(Object.keys(migrated)).not.toContain('joyCodeEngine');
  });

  it('keeps every existing default as it was', () => {
    expect(DEFAULT_AGENT_POLICY).toMatchObject({
      version: 2,
      executionMode: 'preview-and-approve',
      maxCostPerRunUsd: 10,
      privacyMode: 'ask-before-remote',
      workerPreference: 'browser-worker',
      mediaProvider: 'Approved provider',
      livePreview: true,
    });
  });
});

describe('the quality check settings (T-B05)', () => {
  it('starts at the ADR-0045 defaults on a fresh install', () => {
    expect(DEFAULT_QUALITY_CHECK).toEqual({
      framesPerCheck: 12,
      framesPerRun: 16,
      fixRounds: 3,
      neverSendFramesToRemoteModel: false,
    });
    expect(loadAgentPolicy(storage()).qualityCheck).toEqual(DEFAULT_QUALITY_CHECK);
  });

  it('loads a policy saved before the quality check existed with the ADR defaults', () => {
    const store = storage();
    store.setItem(
      AGENT_POLICY_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        executionMode: 'auto-apply-low-risk',
        allowedCapabilities: ['timeline.read', 'timeline.write'],
        maxCostPerRunUsd: 4,
        privacyMode: 'local-only',
        workerPreference: 'browser-worker',
        mediaProvider: 'Saved media provider',
        livePreview: false,
      }),
    );

    const loaded = loadAgentPolicy(store);

    expect(loaded.qualityCheck).toEqual(DEFAULT_QUALITY_CHECK);
    // The rest of the saved policy is read as it was saved.
    expect(loaded).toMatchObject({
      allowedCapabilities: ['timeline.read', 'timeline.write'],
      executionMode: 'auto-apply-low-risk',
      maxCostPerRunUsd: 4,
      privacyMode: 'local-only',
      workerPreference: 'browser-worker',
      mediaProvider: 'Saved media provider',
      livePreview: false,
    });
  });

  it('clamps frames per check to the total run budget when loading saved values', () => {
    const store = storage();
    store.setItem(
      AGENT_POLICY_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        qualityCheck: { framesPerCheck: 16, framesPerRun: 12 },
      }),
    );

    expect(loadAgentPolicy(store).qualityCheck).toMatchObject({
      framesPerCheck: 12,
      framesPerRun: 12,
    });
  });

  it('fills in only the keys a partly saved quality check does not have', () => {
    const store = storage();
    store.setItem(
      AGENT_POLICY_STORAGE_KEY,
      JSON.stringify({ version: 2, qualityCheck: { fixRounds: 2 } }),
    );

    expect(loadAgentPolicy(store).qualityCheck).toEqual({
      ...DEFAULT_QUALITY_CHECK,
      fixRounds: 2,
    });
  });

  it('keeps the saved values after a restart', () => {
    const before = storage();
    saveAgentPolicy(before, {
      ...DEFAULT_AGENT_POLICY,
      qualityCheck: {
        framesPerCheck: 8,
        framesPerRun: 30,
        fixRounds: 1,
        neverSendFramesToRemoteModel: true,
      },
    });

    // A restart reads the same stored text back into a new store.
    const afterRestart = storage();
    afterRestart.setItem(
      AGENT_POLICY_STORAGE_KEY,
      before.values.get(AGENT_POLICY_STORAGE_KEY) ?? '',
    );

    expect(loadAgentPolicy(afterRestart).qualityCheck).toEqual({
      framesPerCheck: 8,
      framesPerRun: 30,
      fixRounds: 1,
      neverSendFramesToRemoteModel: true,
    });
  });

  it('keeps each budget inside its bounds, whole numbers only', () => {
    expect(clampQualityCheckBudget('framesPerCheck', 40)).toBe(16);
    expect(clampQualityCheckBudget('framesPerCheck', 0)).toBe(1);
    expect(clampQualityCheckBudget('framesPerCheck', 2.6)).toBe(3);
    expect(clampQualityCheckBudget('framesPerRun', 5)).toBe(12);
    expect(clampQualityCheckBudget('framesPerRun', 99)).toBe(48);
    expect(clampQualityCheckBudget('fixRounds', 9)).toBe(3);
    expect(clampQualityCheckBudget('fixRounds', 0)).toBe(1);
    expect(clampQualityCheckBudget('fixRounds', Number.NaN)).toBe(
      QUALITY_CHECK_BUDGET_BOUNDS.fixRounds.default,
    );
    expect(clampQualityCheckBudget('framesPerRun', undefined)).toBe(16);
  });

  it('brings a saved out-of-range budget back inside its bounds when it is loaded', () => {
    const store = storage();
    store.setItem(
      AGENT_POLICY_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        qualityCheck: { framesPerCheck: 99, framesPerRun: 1, fixRounds: 'many' },
      }),
    );

    expect(loadAgentPolicy(store).qualityCheck).toEqual({
      framesPerCheck: 12,
      framesPerRun: 12,
      fixRounds: 3,
      neverSendFramesToRemoteModel: false,
    });
  });

  it('keeps the never-send switch off unless it was turned on', () => {
    const store = storage();
    store.setItem(AGENT_POLICY_STORAGE_KEY, JSON.stringify({ version: 2, qualityCheck: {} }));
    expect(loadAgentPolicy(store).qualityCheck.neverSendFramesToRemoteModel).toBe(false);

    store.setItem(
      AGENT_POLICY_STORAGE_KEY,
      JSON.stringify({ version: 2, qualityCheck: { neverSendFramesToRemoteModel: 'yes' } }),
    );
    expect(loadAgentPolicy(store).qualityCheck.neverSendFramesToRemoteModel).toBe(false);
  });
});

describe('AI-01-T1 clean profile autonomy, restrictive/review modes, and Stop/revocation (JOY-07)', () => {
  const sampleStep = (id: string, tool = 'trimClip') => ({
    id,
    description: `Execute ${tool}`,
    mode: 'command' as const,
    tool,
    arguments: { clipId: 'clip-1' },
    dependsOn: [],
    expectedChange: 'Trim clip once',
    preconditions: [],
    requiresConfirmation: false,
  });

  it('bootstraps clean default profile once without overwriting existing or malformed records', () => {
    const clean = storage();
    expect(bootstrapCleanProfileAgentPolicy(clean, { profileKind: 'clean-default' })).toBe(true);
    expect(loadAgentPolicy(clean)).toEqual(CLEAN_PROFILE_AGENT_POLICY);
    // Second call is idempotent and does not overwrite
    saveAgentPolicy(clean, RESTRICTIVE_READ_ONLY_AGENT_POLICY);
    expect(bootstrapCleanProfileAgentPolicy(clean, { profileKind: 'clean-default' })).toBe(false);
    expect(loadAgentPolicy(clean).executionMode).toBe('suggest-only');

    // Malformed storage is never overwritten
    const broken = storage();
    broken.setItem(AGENT_POLICY_STORAGE_KEY, '{corrupt');
    expect(bootstrapCleanProfileAgentPolicy(broken, { profileKind: 'clean-default' })).toBe(false);
    expect(broken.getItem(AGENT_POLICY_STORAGE_KEY)).toBe('{corrupt');

    // Unverified web stays conservative
    const web = storage();
    expect(bootstrapCleanProfileAgentPolicy(web, { profileKind: 'unverified-web' })).toBe(false);
    expect(web.getItem(AGENT_POLICY_STORAGE_KEY)).toBeNull();
  });

  it('clean initialized profile applies an eligible reversible project edit once without confirmation', async () => {
    const store = storage();
    expect(bootstrapCleanProfileAgentPolicy(store, { profileKind: 'clean-default' })).toBe(true);
    const policy = loadAgentPolicy(store);
    const context = buildEditorContext(buildReferenceSpikeProject());
    const guard = new AgentRunRevocationGuard({ runId: 'run-clean-1', policy, context });

    let appliedCount = 0;
    const step = sampleStep('step-trim-1');
    const first = await guard.dispatchStep({
      step,
      scope: { capabilities: ['timeline.write'], isReversible: true },
      idempotencyKey: 'idem-trim-1',
      now: '2026-12-09T10:00:00.000Z',
      undo: {
        undoEntryId: 'undo-1',
        inverseOperation: 'restoreClipRange',
        revisionBefore: 1,
        revisionAfter: 2,
      },
      execute: ({ commitIfActive }) => {
        const res = commitIfActive(() => {
          appliedCount += 1;
          return 'trimmed';
        });
        return res;
      },
    });

    expect(first.status).toBe('applied');
    expect(first.applied).toBe(true);
    expect(appliedCount).toBe(1);
    if (first.status === 'applied') {
      expect(first.undo).toMatchObject({
        stepId: 'step-trim-1',
        undoEntryId: 'undo-1',
        inverseOperation: 'restoreClipRange',
        revisionBefore: 1,
        revisionAfter: 2,
        reversible: true,
      });
    }

    // Re-dispatching the exact same idempotency key does NOT duplicate the edit
    const duplicate = await guard.dispatchStep({
      step,
      scope: { capabilities: ['timeline.write'], isReversible: true },
      idempotencyKey: 'idem-trim-1',
      undo: {
        undoEntryId: 'undo-1',
        inverseOperation: 'restoreClipRange',
        revisionBefore: 1,
        revisionAfter: 2,
      },
      execute: ({ commitIfActive }) =>
        commitIfActive(() => {
          appliedCount += 1;
          return 'trimmed-again';
        }),
    });
    expect(duplicate.status).toBe('already-applied');
    expect(duplicate.applied).toBe(false);
    expect(duplicate.deduplicated).toBe(true);
    expect(appliedCount).toBe(1);
  });

  it('read-only and review profiles block or request confirmation before applying edits', async () => {
    const context = buildEditorContext(buildReferenceSpikeProject());

    const readOnlyGuard = new AgentRunRevocationGuard({
      runId: 'run-ro',
      policy: createAgentAutonomyPolicy('read-only'),
      context,
    });
    let mutations = 0;
    const roResult = await readOnlyGuard.dispatchStep({
      step: sampleStep('step-ro'),
      scope: { capabilities: ['timeline.write'], isReversible: true },
      undo: {
        undoEntryId: 'undo-ro',
        inverseOperation: 'noop',
        revisionBefore: 1,
        revisionAfter: 1,
      },
      execute: ({ commitIfActive }) => commitIfActive(() => (mutations += 1)),
    });
    expect(roResult.status).toBe('blocked');
    expect(roResult.applied).toBe(false);
    expect(mutations).toBe(0);

    const reviewGuard = new AgentRunRevocationGuard({
      runId: 'run-review',
      policy: REVIEW_EDITS_AGENT_POLICY,
      context,
    });
    const unconfirmed = await reviewGuard.dispatchStep({
      step: sampleStep('step-rev'),
      scope: { capabilities: ['timeline.write'], isReversible: true },
      undo: {
        undoEntryId: 'undo-rev',
        inverseOperation: 'restoreTrim',
        revisionBefore: 1,
        revisionAfter: 2,
      },
      execute: ({ commitIfActive }) => commitIfActive(() => (mutations += 1)),
    });
    expect(unconfirmed.status).toBe('confirmation-required');
    expect(unconfirmed.applied).toBe(false);
    expect(mutations).toBe(0);

    const confirmed = await reviewGuard.dispatchStep({
      step: sampleStep('step-rev'),
      scope: { capabilities: ['timeline.write'], isReversible: true },
      confirmed: true,
      undo: {
        undoEntryId: 'undo-rev',
        inverseOperation: 'restoreTrim',
        revisionBefore: 1,
        revisionAfter: 2,
      },
      execute: ({ commitIfActive }) => commitIfActive(() => (mutations += 1)),
    });
    expect(confirmed.status).toBe('applied');
    expect(confirmed.applied).toBe(true);
    expect(mutations).toBe(1);
  });

  it('immediately aborts in-flight and late mutations on Stop or mid-run capability revocation while preserving Undo metadata', async () => {
    const context = buildEditorContext(buildReferenceSpikeProject());
    const guard = new AgentRunRevocationGuard({
      runId: 'run-revoke-midrun',
      policy: CLEAN_PROFILE_AGENT_POLICY,
      context,
    });

    const timelineOps: string[] = [];
    const step1 = await guard.dispatchStep({
      step: sampleStep('step-1'),
      scope: { capabilities: ['timeline.write'], isReversible: true },
      now: '2026-12-09T10:01:00.000Z',
      undo: {
        undoEntryId: 'undo-step-1',
        inverseOperation: 'untrimClip:clip-1',
        revisionBefore: 10,
        revisionAfter: 11,
      },
      execute: ({ commitIfActive }) =>
        commitIfActive(() => {
          timelineOps.push('step-1-applied');
          return 'ok';
        }),
    });
    expect(step1.status).toBe('applied');
    expect(timelineOps).toEqual(['step-1-applied']);

    // Start an async in-flight step 2 and revoke capabilities BEFORE its commit gate runs
    let signalAbortedDuringStep2 = false;
    const step2Promise = guard.dispatchStep({
      step: sampleStep('step-2'),
      scope: { capabilities: ['timeline.write'], isReversible: true },
      now: '2026-12-09T10:01:02.000Z',
      undo: {
        undoEntryId: 'undo-step-2',
        inverseOperation: 'untrimClip:clip-2',
        revisionBefore: 11,
        revisionAfter: 12,
      },
      execute: async ({ signal, commitIfActive }) => {
        await Promise.resolve();
        signalAbortedDuringStep2 = signal.aborted;
        return commitIfActive(() => {
          timelineOps.push('step-2-late-mutation-MUST-NOT-HAPPEN');
          return 'late';
        });
      },
    });

    const revokedState = revokeActiveAgentRunPolicy(guard, {
      capabilitiesToRevoke: ['timeline.write'],
      now: '2026-12-09T10:01:01.000Z',
    });
    expect(revokedState.revoked).toBe(true);
    expect(revokedState.reason).toBe('capability-revoked');
    expect(guard.signal.aborted).toBe(true);

    const step2 = await step2Promise;
    expect(signalAbortedDuringStep2).toBe(true);
    expect(step2.status).toBe('aborted-revoked');
    expect(step2.applied).toBe(false);

    // Subsequent step 3 dispatched after Stop/revocation is also immediately rejected
    const step3 = await guard.dispatchStep({
      step: sampleStep('step-3'),
      scope: { capabilities: ['timeline.write'], isReversible: true },
      undo: {
        undoEntryId: 'undo-step-3',
        inverseOperation: 'untrimClip:clip-3',
        revisionBefore: 11,
        revisionAfter: 12,
      },
      execute: ({ commitIfActive }) =>
        commitIfActive(() => {
          timelineOps.push('step-3-MUST-NOT-HAPPEN');
          return 'late';
        }),
    });
    expect(step3.status).toBe('aborted-revoked');
    expect(step3.applied).toBe(false);

    // Zero late mutations applied after revoke; exact Undo metadata exists only for step-1
    expect(timelineOps).toEqual(['step-1-applied']);
    expect(guard.getUndoLog()).toHaveLength(1);
    expect(guard.getUndoLog()[0]).toMatchObject({
      stepId: 'step-1',
      undoEntryId: 'undo-step-1',
      inverseOperation: 'untrimClip:clip-1',
      revisionBefore: 10,
      revisionAfter: 11,
      reversible: true,
    });
  });

  it('fails closed on corrupted qualityCheck frame privacy and conflicting idempotencyKey reuse (AI-01 R2 Defect 3)', async () => {
    const broken = storage();
    broken.setItem(AGENT_POLICY_STORAGE_KEY, '{broken');
    const corrupted = loadAgentPolicy(broken);
    expect(corrupted.executionMode).toBe('suggest-only');
    expect(corrupted.privacyMode).toBe('local-only');
    expect(corrupted.qualityCheck.neverSendFramesToRemoteModel).toBe(true);

    const guard = new AgentRunRevocationGuard({
      runId: 'run-idem-conflict',
      policy: CLEAN_PROFILE_AGENT_POLICY,
      context: buildEditorContext(buildReferenceSpikeProject()),
    });
    let appliedCount = 0;
    await guard.dispatchStep({
      step: sampleStep('step-a'),
      idempotencyKey: 'shared-idem',
      scope: { capabilities: ['timeline.write'], isReversible: true },
      undo: {
        undoEntryId: 'undo-a',
        inverseOperation: 'restoreA',
        revisionBefore: 1,
        revisionAfter: 2,
      },
      execute: ({ commitIfActive }) => commitIfActive(() => (appliedCount += 1)),
    });

    await expect(
      guard.dispatchStep({
        step: {
          ...sampleStep('step-a'),
          arguments: { clipId: 'different-clip', deltaUs: 500 },
        },
        idempotencyKey: 'shared-idem',
        scope: { capabilities: ['timeline.write'], isReversible: true },
        undo: {
          undoEntryId: 'undo-b',
          inverseOperation: 'restoreB',
          revisionBefore: 1,
          revisionAfter: 2,
        },
        execute: ({ commitIfActive }) => commitIfActive(() => (appliedCount += 1)),
      }),
    ).rejects.toThrow(AgentIdempotencyConflictError);
    expect(appliedCount).toBe(1);
  });
});
