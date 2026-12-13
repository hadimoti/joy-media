import { describe, expect, it, vi } from 'vitest';
import type { ProjectHeadSaveResult, ProjectHeadWriteRequest } from './project-head-client.js';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { compileJoyCodeCompoundDraft } from './joy-code-compound-compiler.js';
import { JoyCodeCompoundRunner } from './joy-code-compound-runner.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { PreparedChangeStore } from './joy-agent/prepared-change-store.js';
import type { PreparedChangeAuthority } from './joy-agent/prepared-change-store.js';
import { commitApprovedJoyCodeNativeEdit } from './joy-code-native-edit-coordinator.js';

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function setup(settle?: (attached: boolean) => void) {
  const durable = storage();
  const session = new EditorSession(durable, buildReferenceSpikeProject(), INITIAL_EDITOR_PROJECT);
  const authority: PreparedChangeAuthority = {
    projectId: session.timelineProject.id,
    hostRunId: 'coordinator-host-run',
    sessionIdentity: session,
    sessionEpoch: 1,
    revision: session.projectRevisionId,
    policy: DEFAULT_AGENT_POLICY,
  };
  const draft = compileJoyCodeCompoundDraft({
    planId: 'native-coordinator-plan',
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
        content: 'Native committed title',
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
    ],
  });
  if (!draft.ok) throw new Error('fixture did not compile');
  const preparedChanges = new PreparedChangeStore();
  const view = preparedChanges.prepare(draft, authority, settle);
  const approval = preparedChanges.approve(view.changeSetId, authority);
  return {
    durable,
    session,
    authority,
    preparedChanges,
    approval,
    draft,
    runner: new JoyCodeCompoundRunner(),
  };
}

function savedResult(request: ProjectHeadWriteRequest): ProjectHeadSaveResult {
  return {
    kind: 'saved',
    receipt: {
      projectId: request.projectId,
      baseRevision: request.expectedRevision,
      resultingRevision: 'native-result-revision',
    },
  };
}

function nativeBinding(
  sourceId: string,
  nativeId: string,
  bundle: ProjectHeadWriteRequest['bundle'],
) {
  if (sourceId !== bundle.timeline.id || nativeId !== 'catalog-project-key')
    throw new Error('wrong native binding');
}

function options(
  state: ReturnType<typeof setup>,
  overrides: Partial<Parameters<typeof commitApprovedJoyCodeNativeEdit>[0]> = {},
) {
  return {
    ...state,
    nativeProjectId: 'catalog-project-key',
    nativeBaseRevision: 'native-base-revision',
    isCurrent: () => true,
    assertNativeBinding: nativeBinding,
    submit: async (request: ProjectHeadWriteRequest) => savedResult(request),
    confirmCurrentNativeHead: async () => true,
    ...overrides,
  };
}

describe('commitApprovedJoyCodeNativeEdit', () => {
  it.each(['saved', 'cancelled', 'pending'] as const)(
    'settles stock by native %s outcome even after view teardown',
    async (kind) => {
      const settle = vi.fn();
      const state = setup(settle);
      let current = true;
      await commitApprovedJoyCodeNativeEdit(
        options(state, {
          isCurrent: () => current,
          submit: async (request) => {
            current = false;
            state.preparedChanges.clear();
            expect(settle).not.toHaveBeenCalled();
            if (kind === 'saved') return savedResult(request);
            if (kind === 'pending') return { kind, reason: 'transport' };
            return { kind };
          },
        }),
      );
      if (kind === 'pending') expect(settle).not.toHaveBeenCalled();
      else expect(settle).toHaveBeenCalledExactlyOnceWith(kind === 'saved');
    },
  );
  it('submits the frozen staged request, then applies and verifies the exact Browser projection', async () => {
    const state = setup();
    const submit = vi.fn(async (request: ProjectHeadWriteRequest) => savedResult(request));
    const onBrowserProjected = vi.fn((revisionId: string) => {
      expect(revisionId).not.toBe(state.authority.revision);
      expect(state.session.projectRevisionId).toBe(revisionId);
    });
    const result = await commitApprovedJoyCodeNativeEdit(
      options(state, { submit, onBrowserProjected }),
    );

    expect(result.kind).toBe('applied');
    expect(onBrowserProjected).toHaveBeenCalledExactlyOnceWith(state.session.projectRevisionId);
    expect(submit).toHaveBeenCalledOnce();
    const request = submit.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      projectId: 'catalog-project-key',
      requestKey: expect.stringMatching(/^execution-/),
      expectedRevision: 'native-base-revision',
      bundle: { timeline: { id: state.session.timelineProject.id } },
    });
    expect(request?.projectId).not.toBe(request?.bundle.timeline.id);
    expect(request?.expectedRevision).not.toBe(state.authority.revision);
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request?.bundle)).toBe(true);
    if (result.kind === 'applied') {
      expect(result.request).toBe(request);
      expect(result.receipt.resultingRevision).toBe('native-result-revision');
      expect(result.browser).toMatchObject({ applied: true, replayed: false });
    }
    expect(
      state.session.visualProject.visualObjects['text-clean-title-native-coordinator-plan-0']?.text,
    ).toBe('Native committed title');
  });

  it('cancels before staging/dispatch when the writer generation is no longer current', async () => {
    const state = setup();
    const before = new Map(state.durable.values);
    const submit = vi.fn(async (request: ProjectHeadWriteRequest) => savedResult(request));
    const result = await commitApprovedJoyCodeNativeEdit(
      options(state, {
        isCurrent: () => false,
        submit,
      }),
    );
    expect(result).toEqual({ kind: 'cancelled', phase: 'before-submit' });
    expect(submit).not.toHaveBeenCalled();
    expect(state.session.projectRevisionId).toBe(state.authority.revision);
    expect(state.durable.values).toEqual(before);
  });

  it('leaves Browser untouched when the native CAS is stale or unresolved', async () => {
    for (const nativeResult of [
      { kind: 'stale', currentRevision: 'newer-native-revision' },
      { kind: 'pending', reason: 'transport' },
      { kind: 'request-conflict' },
    ] satisfies ProjectHeadSaveResult[]) {
      const state = setup();
      const before = new Map(state.durable.values);
      const submit = vi.fn(async () => nativeResult);
      const result = await commitApprovedJoyCodeNativeEdit(options(state, { submit }));
      expect(result).toEqual({ kind: 'not-committed', result: nativeResult });
      expect(state.durable.values).toEqual(before);
      expect(state.session.projectRevisionId).toBe(state.authority.revision);
    }
  });

  it('returns the exact committed receipt as projection-pending when current context is revoked', async () => {
    const state = setup();
    const before = new Map(state.durable.values);
    let checks = 0;
    const result = await commitApprovedJoyCodeNativeEdit(
      options(state, {
        isCurrent: () => ++checks < 3,
      }),
    );
    expect(result).toMatchObject({
      kind: 'projection-pending',
      receipt: {
        projectId: 'catalog-project-key',
        baseRevision: 'native-base-revision',
        resultingRevision: 'native-result-revision',
      },
      reason: 'context-revoked',
    });
    expect(state.durable.values).toEqual(before);
    expect(state.session.projectRevisionId).toBe(state.authority.revision);
  });

  it('does not project a receipt after a read-only check finds that native head advanced again', async () => {
    const state = setup();
    const before = new Map(state.durable.values);
    let currentChecks = 0;
    const result = await commitApprovedJoyCodeNativeEdit(
      options(state, {
        isCurrent: () => {
          currentChecks += 1;
          return true;
        },
        confirmCurrentNativeHead: async (receipt) => {
          expect(receipt.resultingRevision).toBe('native-result-revision');
          return false;
        },
      }),
    );
    expect(result).toMatchObject({ kind: 'projection-pending', reason: 'native-head-changed' });
    expect(result.kind === 'projection-pending' && result.receipt.resultingRevision).toBe(
      'native-result-revision',
    );
    expect(currentChecks).toBeGreaterThanOrEqual(4);
    expect(state.durable.values).toEqual(before);
    expect(state.session.projectRevisionId).toBe(state.authority.revision);
  });

  it('rechecks Browser authority after the awaited native-head confirmation', async () => {
    const state = setup();
    const before = new Map(state.durable.values);
    let current = true;
    const result = await commitApprovedJoyCodeNativeEdit(
      options(state, {
        isCurrent: () => current,
        confirmCurrentNativeHead: async () => {
          await Promise.resolve();
          current = false;
          return true;
        },
      }),
    );
    expect(result).toMatchObject({ kind: 'projection-pending', reason: 'context-revoked' });
    expect(result.kind === 'projection-pending' && result.receipt.resultingRevision).toBe(
      'native-result-revision',
    );
    expect(state.durable.values).toEqual(before);
    expect(state.session.projectRevisionId).toBe(state.authority.revision);
  });

  it('retains the committed receipt when Browser projection fails without retry or rollback', async () => {
    const state = setup();
    const before = new Map(state.durable.values);
    const submit = vi.fn(async (request: ProjectHeadWriteRequest) => savedResult(request));
    const failingRunner = {
      stage: state.runner.stage.bind(state.runner),
      apply: () => {
        throw new Error('Browser write failed');
      },
    } as unknown as JoyCodeCompoundRunner;
    const result = await commitApprovedJoyCodeNativeEdit(
      options(state, {
        runner: failingRunner,
        submit,
      }),
    );
    expect(result).toMatchObject({ kind: 'projection-pending', reason: 'browser-projection' });
    expect(result.kind === 'projection-pending' && result.receipt.resultingRevision).toBe(
      'native-result-revision',
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(state.durable.values).toEqual(before);
    expect(state.session.projectRevisionId).toBe(state.authority.revision);
  });

  it('preserves Browser receipt replay and skips a fresh native dispatch', async () => {
    const state = setup();
    const submit = vi.fn(async (request: ProjectHeadWriteRequest) => savedResult(request));
    const result = await commitApprovedJoyCodeNativeEdit(options(state, { submit }));
    expect(result.kind).toBe('applied');
    const duplicate = await commitApprovedJoyCodeNativeEdit(options(state, { submit }));
    expect(duplicate).toMatchObject({ kind: 'replayed' });
    expect(submit).toHaveBeenCalledOnce();
  });

  it('does not dispatch if catalog-to-source binding validation fails', async () => {
    const state = setup();
    const submit = vi.fn(async (request: ProjectHeadWriteRequest) => savedResult(request));
    const result = await commitApprovedJoyCodeNativeEdit(
      options(state, {
        assertNativeBinding: () => {
          throw new Error('mismatch');
        },
        submit,
      }),
    );
    expect(result).toEqual({ kind: 'rejected', reason: 'native-binding' });
    expect(submit).not.toHaveBeenCalled();
  });
});
