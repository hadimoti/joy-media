import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  agentIdempotencyStorageKey,
  BrowserAgentIdempotencyStore,
} from '../agent-idempotency-store.js';
import { createExecutionReceipt } from '../execution-receipt.js';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { EditorSession } from '../editor-session.js';
import {
  compileJoyCodeCompoundDraft,
  type JoyCodeCompoundDraft,
} from '../joy-code-compound-compiler.js';
import { JoyCodeCompoundRunner } from '../joy-code-compound-runner.js';
import { PreparedChangeStore, type PreparedChangeAuthority } from './prepared-change-store.js';
import { RecoverableAgentSession } from './recoverable-agent-session.js';

function compileDraft(session: EditorSession): JoyCodeCompoundDraft {
  const result = compileJoyCodeCompoundDraft({
    planId: 'atomic-recovery-plan',
    baseRevision: session.projectRevisionId,
    timeline: session.timelineProject,
    visualProject: session.visualProject,
    registeredAssetIds: [],
    operations: [
      {
        id: 'title',
        dependsOn: [],
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content: 'Must recover without this title',
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
    ],
  });
  if (!result.ok) throw new Error(`Fixture did not compile: ${result.error.code}`);
  return result;
}

function authorityFor(session: EditorSession): PreparedChangeAuthority {
  return {
    projectId: session.timelineProject.id,
    hostRunId: 'atomic-recovery-host-run',
    sessionIdentity: session,
    sessionEpoch: 1,
    revision: session.projectRevisionId,
    policy: DEFAULT_AGENT_POLICY,
  };
}

describe('agent compound atomic recovery', () => {
  it('preserves completed records and receipts when an older store records a failure', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const stale = new BrowserAgentIdempotencyStore(storage, 'project');
    const current = new BrowserAgentIdempotencyStore(storage, 'project');
    current.recordExecution('completed', 'plan', 'step', { success: true });
    const receipt = createExecutionReceipt({
      executionId: 'execution',
      projectId: 'project',
      operationDigest: 'a'.repeat(64),
      baseRevision: 'before',
      resultRevision: 'after',
      writerFence: 1,
      changedEntityIds: ['title'],
      undoEntryId: 'undo',
    });
    const staged = current.stageExecutionReceipt(receipt);
    staged.persist();
    staged.commit();
    stale.recordFailure('other', 'plan', 'step', 'interrupted');
    stale.recordFailure('completed', 'plan', 'step', 'late failure');

    const reopened = new BrowserAgentIdempotencyStore(storage, 'project');
    expect(reopened.hasExecuted('completed')).toBe(true);
    expect(reopened.getRecord('other')?.status).toBe('failed');
    expect(reopened.getExecutionReceipt('execution')).toEqual(receipt);
  });
  it('fails closed and preserves an unparseable compound journal instead of silently accepting unknown state', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const initialTimeline = buildReferenceSpikeProject();
    const journalKey = `joy-media.editor-compound-write.v1:${encodeURIComponent(initialTimeline.id)}`;
    values.set(journalKey, '{definitely not a compound journal');

    expect(() => new EditorSession(storage, initialTimeline, INITIAL_EDITOR_PROJECT)).toThrow(
      expect.objectContaining({ code: 'PERSISTENCE_ATOMIC_JOURNAL_CORRUPT' }),
    );
    expect(values.get(journalKey)).toBe('{definitely not a compound journal');
  });

  it.each([
    {
      name: 'nested malformed project rollback bytes',
      previous: (projectId: string) => [
        projectRollback('joy-media.timeline-project-log.v1', projectId),
        projectRollback(
          'joy-media.visual-object-project-log.v1',
          INITIAL_EDITOR_PROJECT.id,
          '{not-json',
        ),
      ],
    },
    {
      name: 'a semantically unrecoverable project rollback record',
      previous: (projectId: string) => [
        projectRollback(
          'joy-media.timeline-project-log.v1',
          projectId,
          JSON.stringify({ snapshots: [{}], transactions: [] }),
        ),
      ],
    },
    {
      name: 'nested malformed idempotency rollback bytes',
      previous: (projectId: string) => [
        projectRollback('joy-media.timeline-project-log.v1', projectId),
        {
          storageKind: 'agent-idempotency',
          storageKey: agentIdempotencyStorageKey(projectId),
          projectId,
          serialized: '{not-json',
        },
      ],
    },
    {
      name: 'a structurally invalid idempotency record that tolerant reopen would discard',
      previous: (projectId: string) => [
        {
          storageKind: 'agent-idempotency',
          storageKey: agentIdempotencyStorageKey(projectId),
          projectId,
          serialized: JSON.stringify({ version: 2, records: [{}], executionReceipts: [] }),
        },
      ],
    },
    {
      name: 'a cross-project rollback target',
      previous: (projectId: string) => [
        projectRollback('joy-media.timeline-project-log.v1', `${projectId}-other`),
      ],
    },
    {
      name: 'a duplicate rollback target',
      previous: (projectId: string) => [
        projectRollback('joy-media.timeline-project-log.v1', projectId),
        projectRollback('joy-media.timeline-project-log.v1', projectId),
      ],
    },
  ])('does not mutate a project log for $name', ({ previous }) => {
    const values = new Map<string, string>();
    let writes = 0;
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writes += 1;
        values.set(key, value);
      },
      removeItem: (key: string) => values.delete(key),
    };
    const initialTimeline = buildReferenceSpikeProject();
    const journalKey = `joy-media.editor-compound-write.v1:${encodeURIComponent(initialTimeline.id)}`;
    values.set(
      journalKey,
      JSON.stringify({
        version: 2,
        state: 'prepared',
        projectId: initialTimeline.id,
        previous: previous(initialTimeline.id),
      }),
    );

    expect(() => new EditorSession(storage, initialTimeline, INITIAL_EDITOR_PROJECT)).toThrow(
      expect.objectContaining({ code: 'PERSISTENCE_ATOMIC_JOURNAL_CORRUPT' }),
    );
    expect(writes).toBe(0);
    expect(values.get(journalKey)).not.toBeNull();
  });

  it('preflights every current project log before restoring any rollback target', () => {
    const values = new Map<string, string>();
    let writes = 0;
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writes += 1;
        values.set(key, value);
      },
      removeItem: (key: string) => values.delete(key),
    };
    const initialTimeline = buildReferenceSpikeProject();
    const journalKey = `joy-media.editor-compound-write.v1:${encodeURIComponent(initialTimeline.id)}`;
    values.set('joy-media.visual-object-project-log.v1', '{corrupt-current-store');
    values.set(
      journalKey,
      JSON.stringify({
        version: 2,
        state: 'prepared',
        projectId: initialTimeline.id,
        previous: [
          projectRollback('joy-media.timeline-project-log.v1', initialTimeline.id),
          projectRollback('joy-media.visual-object-project-log.v1', INITIAL_EDITOR_PROJECT.id),
        ],
      }),
    );

    expect(() => new EditorSession(storage, initialTimeline, INITIAL_EDITOR_PROJECT)).toThrow(
      expect.objectContaining({ code: 'PERSISTENCE_ATOMIC_JOURNAL_CORRUPT' }),
    );
    expect(writes).toBe(0);
    expect(values.get(journalKey)).not.toBeNull();
  });

  it('requires reopen recovery when the receipt/commit-marker failure cannot roll back immediately', () => {
    const values = new Map<string, string>();
    let writes = 0;
    let rejectFromWrite = Number.POSITIVE_INFINITY;
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writes += 1;
        if (writes >= rejectFromWrite)
          throw new DOMException('Storage unavailable', 'QuotaExceededError');
        values.set(key, value);
      },
      removeItem: (key: string) => values.delete(key),
    };
    const initialTimeline = buildReferenceSpikeProject();
    const session = new EditorSession(storage, initialTimeline, INITIAL_EDITOR_PROJECT);
    const initialRevision = session.projectRevisionId;
    const initialClipCount =
      session.timelineProject.compositions[session.timelineProject.rootCompositionId]!.tracks[0]!
        .clips.length;
    const draft = compileDraft(session);
    const authority = authorityFor(session);
    const preparedChanges = new PreparedChangeStore();
    const view = preparedChanges.prepare(draft, authority);
    const approval = preparedChanges.approve(view.changeSetId, authority);

    // Journal, timeline, document, and raw receipt writes succeed. The
    // commit-marker write then fails, and the threshold also rejects each
    // immediate rollback write. Only a fresh session may resolve the journal.
    rejectFromWrite = writes + 5;
    expect(() =>
      new JoyCodeCompoundRunner().apply(session, preparedChanges, approval, authority),
    ).toThrow('requires reload recovery');

    expect(session.projectRevisionId).toBe(initialRevision);
    expect(session.historyCursorSequence).toBe(0);
    expect(
      session.visualProject.visualObjects['text-clean-title-atomic-recovery-plan-0'],
    ).toBeUndefined();
    expect(
      session.timelineProject.compositions[session.timelineProject.rootCompositionId]!.tracks[0]!
        .clips,
    ).toHaveLength(initialClipCount);
    expect(session.agentIdempotency.getExecutionReceipt(view.executionId)).toBeUndefined();
    expect(values.get(agentIdempotencyStorageKey(session.timelineProject.id))).toContain(
      view.executionId,
    );

    expect(() =>
      new JoyCodeCompoundRunner().apply(session, preparedChanges, approval, authority),
    ).toThrow(expect.objectContaining({ code: 'PERSISTENCE_RECOVERY_REQUIRED' }));

    rejectFromWrite = Number.POSITIVE_INFINITY;
    const reopened = new EditorSession(storage, initialTimeline, INITIAL_EDITOR_PROJECT);
    expect(reopened.projectRevisionId).toBe(initialRevision);
    expect(reopened.historyCursorSequence).toBe(0);
    expect(
      reopened.visualProject.visualObjects['text-clean-title-atomic-recovery-plan-0'],
    ).toBeUndefined();
    expect(
      reopened.timelineProject.compositions[reopened.timelineProject.rootCompositionId]!.tracks[0]!
        .clips,
    ).toHaveLength(initialClipCount);
    expect(reopened.agentIdempotency.getExecutionReceipt(view.executionId)).toBeUndefined();
    expect(values.get(agentIdempotencyStorageKey(reopened.timelineProject.id))).toBeUndefined();
    expect(
      [...values.keys()].some((key) => key.startsWith('joy-media.editor-compound-write.v1:')),
    ).toBe(false);
  });

  it('persists conversation across stop, agent handoff, and resume with zero duplicate edits (OF-031)', async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const runtime = new RecoverableAgentSession(storage, 'proj-of031', 'sess-1', {
      agentId: 'codex',
      slotId: 'workhorse',
      routeKind: 'cli-session',
      modelId: 'gpt-5-codex',
    });

    runtime.startRun({
      runId: 'run-handoff-1',
      prompt: 'Apply three timeline edits safely.',
      baseRevision: 'rev-10',
      steps: [
        { stepId: 'step-1', label: 'First edit', payload: { op: 1 } },
        { stepId: 'step-2', label: 'Second edit', payload: { op: 2 } },
        { stepId: 'step-3', label: 'Third edit', payload: { op: 3 } },
      ],
    });

    const appliedSteps: string[] = [];
    const dispatchSteps: string[] = [];
    const controller = new AbortController();

    const firstAttempt = await runtime.executeOrResumeRun(
      'run-handoff-1',
      {
        async dispatchStep(step, ctx) {
          dispatchSteps.push(`${ctx.agent.agentId}:${step.stepId}`);
          if (step.stepId === 'step-3') {
            controller.abort();
            throw Object.assign(new Error('User paused run before step 3'), { name: 'AbortError' });
          }
          ctx.emitStreamChunk(`Prepared ${step.stepId}; `);
          return { result: step.stepId };
        },
        async applyStep(step) {
          appliedSteps.push(step.stepId);
          return { executionId: `exec-${step.stepId}` };
        },
      },
      { signal: controller.signal, interruptOnDisconnect: true },
    );

    expect(firstAttempt.status).toBe('interrupted');
    expect(appliedSteps).toEqual(['step-1', 'step-2']);

    runtime.handoffToAgent({
      toAgent: {
        agentId: 'claude-code',
        slotId: 'creative',
        routeKind: 'cli-session',
        modelId: 'claude-sonnet-4',
      },
      runId: 'run-handoff-1',
      reason: 'Switch from Codex to Claude Code after two confirmed edits',
    });

    // Reopen in a fresh instance from durable storage after agent switch.
    const resumedRuntime = new RecoverableAgentSession(storage, 'proj-of031', 'sess-1');
    expect(resumedRuntime.state.activeAgent.agentId).toBe('claude-code');
    expect(resumedRuntime.state.conversation[0]?.body).toBe('Apply three timeline edits safely.');
    expect(resumedRuntime.state.handoffHistory).toHaveLength(1);
    expect(resumedRuntime.state.handoffHistory[0]?.preservedStepIds).toEqual(['step-1', 'step-2']);

    const secondAttempt = await resumedRuntime.executeOrResumeRun('run-handoff-1', {
      async dispatchStep(step, ctx) {
        dispatchSteps.push(`${ctx.agent.agentId}:${step.stepId}`);
        ctx.emitStreamChunk(`Completed ${step.stepId}.`);
        return { result: step.stepId };
      },
      async applyStep(step) {
        appliedSteps.push(step.stepId);
        return { executionId: `exec-${step.stepId}` };
      },
    });

    expect(secondAttempt.status).toBe('completed');
    expect(secondAttempt.skippedIdempotentStepIds).toEqual(['step-1', 'step-2']);
    expect(secondAttempt.executedStepIds).toEqual(['step-3']);
    expect(appliedSteps).toEqual(['step-1', 'step-2', 'step-3']);
    expect(dispatchSteps).toEqual([
      'codex:step-1',
      'codex:step-2',
      'codex:step-3',
      'claude-code:step-3',
    ]);
  });

  it('resumes after mid-stream disconnect and restart with partial output preserved and zero duplicate billed dispatches (JOY-14)', async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const session = new RecoverableAgentSession(storage, 'proj-joy14', 'sess-stream', {
      agentId: 'codex',
      slotId: 'workhorse',
      routeKind: 'cli-session',
      modelId: 'gpt-5-codex',
    });

    session.startRun({
      runId: 'run-stream-1',
      prompt: 'Tighten intro and add title.',
      baseRevision: 'rev-1',
      steps: [
        { stepId: 'step-a', label: 'Trim clip', payload: {} },
        { stepId: 'step-b', label: 'Add title', payload: {} },
      ],
    });

    let billedDispatches = 0;
    let timelineCommits = 0;
    const dispatchedStepIds: string[] = [];

    const interruptedResult = await session.executeOrResumeRun(
      'run-stream-1',
      {
        async dispatchStep(step, ctx) {
          billedDispatches += 1;
          dispatchedStepIds.push(step.stepId);
          if (step.stepId === 'step-a') {
            ctx.emitStreamChunk('Trimming intro clip...');
            return { delta: 'trim' };
          }
          // Step b succeeded its remote dispatch, then connection drops during applyStep.
          ctx.emitStreamChunk('Preparing title...');
          return { delta: 'title' };
        },
        async applyStep(step) {
          if (step.stepId === 'step-b') {
            throw Object.assign(new Error('transport disconnected mid-stream'), {
              code: 'TRANSPORT_DISCONNECTED',
              disconnect: true,
              transient: true,
            });
          }
          timelineCommits += 1;
          return { executionId: `exec-${step.stepId}` };
        },
      },
      { interruptOnDisconnect: true },
    );

    expect(interruptedResult).toMatchObject({
      status: 'interrupted',
      partial: true,
      interrupted: true,
    });
    expect(billedDispatches).toBe(2);
    expect(timelineCommits).toBe(1);

    // Simulate full process restart against storage.
    const restarted = new RecoverableAgentSession(storage, 'proj-joy14', 'sess-stream');
    const savedRun = restarted.state.runs['run-stream-1']!;
    expect(savedRun.status).toBe('interrupted');
    expect(savedRun.partial).toBe(true);
    expect(savedRun.interrupted).toBe(true);
    expect(savedRun.partialOutput).toBe('Trimming intro clip...Preparing title...');
    const assistantMsg = restarted.state.conversation.find((m) => m.role === 'assistant');
    expect(assistantMsg).toMatchObject({ partial: true, interrupted: true });

    // Reconnect and resume: step-a must not apply or dispatch again; step-b dispatch must NOT re-bill!
    const resumedResult = await restarted.executeOrResumeRun('run-stream-1', {
      async dispatchStep(step) {
        billedDispatches += 1;
        dispatchedStepIds.push(`re-billed:${step.stepId}`);
        return { delta: 'unexpected' };
      },
      async applyStep(step) {
        timelineCommits += 1;
        return { executionId: `exec-${step.stepId}` };
      },
    });

    expect(resumedResult.status).toBe('completed');
    expect(resumedResult.skippedIdempotentStepIds).toEqual(['step-a']);
    expect(resumedResult.executedStepIds).toEqual(['step-b']);
    expect(billedDispatches).toBe(2);
    expect(timelineCommits).toBe(2);
    expect(dispatchedStepIds).toEqual(['step-a', 'step-b']);
    expect(restarted.state.runs['run-stream-1']?.terminalRecord).toMatchObject({
      runId: 'run-stream-1',
      outcome: 'completed',
      committedStepIds: ['step-a', 'step-b'],
    });
  });

  it('classifies transient vs terminal failures and cancellation with secret-redacted logs and one terminal record (OF-033)', async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const secretA = 'sk-live-secret-0123456789abcdef';
    const secretB = 'Bearer tok-sensitive-xyz987654';
    const session = new RecoverableAgentSession(storage, 'proj-of033', 'sess-retry');

    // 1. Transient failure retried once -> succeeds with single terminal record and redacted logs
    session.startRun({
      runId: 'run-transient',
      prompt: 'Run with transient retry',
      baseRevision: 'rev-1',
      maxRetries: 2,
      steps: [{ stepId: 's1', label: 'Step 1', payload: {} }],
    });
    let transientAttempts = 0;
    const transientRes = await session.executeOrResumeRun(
      'run-transient',
      {
        async dispatchStep() {
          transientAttempts += 1;
          if (transientAttempts === 1) {
            throw Object.assign(
              new Error(`ECONNRESET upstream with ${secretA} and ${secretB}`),
              { code: 'ECONNRESET', transient: true },
            );
          }
          return { ok: true };
        },
        async applyStep() {
          return { executionId: 'exec-t1' };
        },
      },
      { extraSecrets: [secretA, 'tok-sensitive-xyz987654'] },
    );
    expect(transientRes.status).toBe('completed');
    expect(transientRes.retryCount).toBe(1);
    const transientRun = session.state.runs['run-transient']!;
    expect(transientRun.failureClassification).toBe('transient');
    expect(transientRun.terminalRecord?.outcome).toBe('completed');
    const serializedTransient = JSON.stringify(transientRun);
    expect(serializedTransient).not.toContain(secretA);
    expect(serializedTransient).not.toContain('tok-sensitive-xyz987654');
    expect(serializedTransient).toContain('***REDACTED***');

    // Attempting second finalization / cancel must preserve the single terminal record unchanged.
    const afterCancelAttempt = session.cancelRun('run-transient', 'Late cancel');
    expect(afterCancelAttempt.terminalRecord).toEqual(transientRun.terminalRecord);

    // 2. Terminal auth error -> fails immediately with 0 retries and redacted diagnostic
    session.startRun({
      runId: 'run-terminal',
      prompt: 'Run with terminal error',
      baseRevision: 'rev-1',
      maxRetries: 3,
      steps: [{ stepId: 's1', label: 'Step 1', payload: {} }],
    });
    const terminalRes = await session.executeOrResumeRun(
      'run-terminal',
      {
        async dispatchStep() {
          throw Object.assign(
            new Error(`INVALID_KEY rejected key ${secretA}`),
            { code: 'INVALID_KEY', terminal: true },
          );
        },
        async applyStep() {
          return { executionId: 'never' };
        },
      },
      { extraSecrets: [secretA] },
    );
    expect(terminalRes.status).toBe('failed');
    expect(terminalRes.retryCount).toBe(0);
    expect(session.state.runs['run-terminal']?.failureClassification).toBe('terminal');
    expect(session.state.runs['run-terminal']?.terminalRecord?.outcome).toBe('failed');
    expect(JSON.stringify(session.state.runs['run-terminal'])).not.toContain(secretA);

    // 3. Midstream cancellation -> cancelled terminal record
    session.startRun({
      runId: 'run-cancel',
      prompt: 'Cancel midstream',
      baseRevision: 'rev-1',
      steps: [{ stepId: 's1', label: 'Step 1', payload: {} }],
    });
    const abortCtrl = new AbortController();
    const cancelRes = await session.executeOrResumeRun(
      'run-cancel',
      {
        async dispatchStep(_step, ctx) {
          ctx.emitStreamChunk('Starting...');
          abortCtrl.abort();
          throw Object.assign(new Error('Cancelled by operator'), { name: 'AbortError' });
        },
        async applyStep() {
          return { executionId: 'never' };
        },
      },
      { signal: abortCtrl.signal, interruptOnDisconnect: false },
    );
    expect(cancelRes.status).toBe('cancelled');
    expect(cancelRes.partial).toBe(true);
    expect(session.state.runs['run-cancel']?.failureClassification).toBe('cancelled');
    expect(session.state.runs['run-cancel']?.terminalRecord?.outcome).toBe('cancelled');
  });
});

function projectRollback(storageKey: string, projectId: string, serialized?: string) {
  return {
    storageKind: 'project-log',
    storageKey,
    projectId,
    serialized:
      serialized ??
      JSON.stringify({
        snapshots: [],
        transactions: [],
      }),
  };
}
