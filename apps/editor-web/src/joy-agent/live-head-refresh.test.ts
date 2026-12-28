import { describe, expect, it, vi } from 'vitest';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { WorkflowGraphV2 } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { EditorSession } from '../editor-session.js';
import {
  PROJECT_HEAD_BINDING_KEY_PREFIX,
  ProjectHeadLifecycle,
  type ProjectHeadLifecycleClient,
} from '../project-head-lifecycle.js';
import type { ProjectCatalogEntry } from '../project-catalog.js';
import {
  subscribeLiveProjectHeadUpdates,
  type LiveHeadRefreshOutcome,
  type LiveHeadRefreshRequest,
} from './live-head-refresh.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function makeBundle(
  durationUs: number,
  title: string,
  extra?: Pick<ProjectDocumentBundle, 'graph' | 'artifacts'>,
): ProjectDocumentBundle {
  const timeline = buildReferenceSpikeProject();
  const rootId = timeline.rootCompositionId;
  const nextTimeline = {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      [rootId]: {
        ...timeline.compositions[rootId]!,
        durationUs,
      },
    },
  };
  const visual = {
    ...INITIAL_EDITOR_PROJECT,
    title,
  };
  return {
    timeline: nextTimeline,
    visual,
    lookInstances: { id: nextTimeline.id, schemaVersion: 1, instances: {} },
    ...(extra?.graph !== undefined ? { graph: extra.graph } : {}),
    ...(extra?.artifacts !== undefined ? { artifacts: extra.artifacts } : {}),
  };
}

describe('S1-ui: in-place live project head refresh without remounting Editor', () => {
  it('applies live-project-head-updated in-place without calling reopen() and falls back to reopen() only on failure', async () => {
    let listener: ((ev: Record<string, unknown>) => void) | undefined;
    let confirmedRev: string | undefined = 'rev-1';
    const refreshedBundle = makeBundle(24_000_000, 'Live Updated');
    const applied: Array<{ revision: string; bundle: ProjectDocumentBundle }> = [];
    const reopen = vi.fn();
    const refreshLiveMediaResolver = vi.fn();
    const showToast = vi.fn();
    const refreshHeadInPlace = vi.fn<
      (request?: LiveHeadRefreshRequest) => Promise<LiveHeadRefreshOutcome>
    >(async () => ({
      kind: 'updated',
      head: {
        revision: 'rev-2',
        bundle: refreshedBundle,
      },
    }));

    const unsub = subscribeLiveProjectHeadUpdates({
      projectId: 'proj-1',
      onAcpStreamEvent: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      getConfirmedRevision: () => confirmedRev,
      hasUnsavedChanges: () => false,
      getExportStatus: () => undefined,
      readCurrentBundle: () => makeBundle(10_000_000, 'Initial'),
      refreshHeadInPlace,
      applyInPlace: (res) => {
        confirmedRev = res.revision;
        applied.push(res);
      },
      refreshLiveMediaResolver,
      reopen,
      showToast,
    });

    listener?.({
      kind: 'live-project-head-updated',
      projectId: 'proj-1',
      revision: 'rev-2',
      mediaImported: true,
    });
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    expect(refreshHeadInPlace).toHaveBeenCalledTimes(1);
    expect(applied[0]?.revision).toBe('rev-2');
    expect(reopen).not.toHaveBeenCalled();
    expect(refreshLiveMediaResolver).toHaveBeenCalledTimes(1);

    // Duplicate event for already-applied revision is a no-op.
    listener?.({
      kind: 'live-project-head-updated',
      projectId: 'proj-1',
      revision: 'rev-2',
    });
    await Promise.resolve();
    expect(refreshHeadInPlace).toHaveBeenCalledTimes(1);
    expect(reopen).not.toHaveBeenCalled();

    // blocked-local-work shows an info toast and NEVER forces reopen().
    refreshHeadInPlace.mockResolvedValueOnce({ kind: 'blocked-local-work' });
    listener?.({
      kind: 'live-project-head-updated',
      projectId: 'proj-1',
      revision: 'rev-blocked',
    });
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(reopen).not.toHaveBeenCalled();

    // Fallback to reopen() only when in-place refresh explicitly fails.
    refreshHeadInPlace.mockResolvedValueOnce({ kind: 'failed' });
    listener?.({
      kind: 'live-project-head-updated',
      projectId: 'proj-1',
      revision: 'rev-3',
    });
    await vi.waitFor(() => expect(reopen).toHaveBeenCalledTimes(1));

    unsub();
  });

  it('retries cleanly on busy during an active save without triggering reopen() (P1-3b)', async () => {
    let listener: ((ev: Record<string, unknown>) => void) | undefined;
    let confirmedRev: string | undefined = 'rev-1';
    const refreshedBundle = makeBundle(18_000_000, 'After Save');
    const applied: Array<{ revision: string; bundle: ProjectDocumentBundle }> = [];
    const reopen = vi.fn();
    const refreshHeadInPlace = vi
      .fn<(request?: LiveHeadRefreshRequest) => Promise<LiveHeadRefreshOutcome>>()
      .mockResolvedValueOnce({ kind: 'busy' })
      .mockResolvedValueOnce({
        kind: 'updated',
        head: { revision: 'rev-2', bundle: refreshedBundle },
      });

    const unsub = subscribeLiveProjectHeadUpdates({
      projectId: 'proj-busy',
      onAcpStreamEvent: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      getConfirmedRevision: () => confirmedRev,
      hasUnsavedChanges: () => false,
      getExportStatus: () => undefined,
      readCurrentBundle: () => makeBundle(10_000_000, 'Initial'),
      refreshHeadInPlace,
      applyInPlace: (res) => {
        confirmedRev = res.revision;
        applied.push(res);
      },
      refreshLiveMediaResolver: vi.fn(),
      reopen,
      showToast: vi.fn(),
      busyRetryDelayMs: 10,
    });

    listener?.({
      kind: 'live-project-head-updated',
      projectId: 'proj-busy',
      revision: 'rev-2',
    });

    await vi.waitFor(() => expect(applied).toHaveLength(1));
    expect(refreshHeadInPlace).toHaveBeenCalledTimes(2);
    expect(applied[0]?.revision).toBe('rev-2');
    expect(reopen).not.toHaveBeenCalled();
    unsub();
  });

  it('aborts in-place commit without clobbering user work when a local edit arrives mid-await (P1-3c)', async () => {
    const storage = memoryStorage();
    const bundle1 = makeBundle(12_000_000, 'User Original');
    const bundle2 = makeBundle(24_000_000, 'External Live Edit');
    const entry: ProjectCatalogEntry = {
      id: 'proj-toctou',
      title: 'User Original',
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
      timelineProjectId: bundle1.timeline.id,
      visualProjectId: bundle1.visual.id,
    };

    let headRevision = 'rev-1';
    let headBundle = bundle1;
    let releaseSecondGet: (() => void) | undefined;
    let getCalls = 0;
    const client: ProjectHeadLifecycleClient = {
      get: vi.fn(async () => {
        getCalls += 1;
        if (getCalls === 2) {
          await new Promise<void>((resolve) => {
            releaseSecondGet = resolve;
          });
        }
        return {
          kind: 'found' as const,
          projectId: entry.id,
          revision: headRevision,
          bundle: headBundle,
        };
      }),
      saveDetailed: vi.fn(),
      resumePendingWithRequest: vi.fn(async () => ({
        result: { kind: 'nothing-pending' as const },
      })),
    };

    const lifecycle = new ProjectHeadLifecycle({
      client,
      storage,
      policyDigest: 'p1',
      operationDigest: 'o1',
    });
    expect(
      (
        await lifecycle.open(
          entry,
          () => bundle1,
          () => true,
        )
      ).kind,
    ).toBe('bound');
    const witnessBefore = storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`);

    // Live edit lands on disk while user starts editing mid-await!
    headRevision = 'rev-2';
    headBundle = bundle2;
    let hasUnsaved = false;
    let listener: ((ev: Record<string, unknown>) => void) | undefined;
    const applyInPlace = vi.fn();
    const reopen = vi.fn();
    const showToast = vi.fn();

    const unsub = subscribeLiveProjectHeadUpdates({
      projectId: entry.id,
      onAcpStreamEvent: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      getConfirmedRevision: () => 'rev-1',
      hasUnsavedChanges: () => hasUnsaved,
      getExportStatus: () => undefined,
      readCurrentBundle: () => bundle1,
      refreshHeadInPlace: async (req) => {
        const res = await lifecycle.refreshLatestHead(() => true, req?.canCommit);
        if (res.kind === 'blocked-local-work') return { kind: 'blocked-local-work' };
        if (res.kind === 'updated') return { kind: 'updated', head: res };
        if (res.kind === 'unchanged') return { kind: 'unchanged' };
        return { kind: 'failed' };
      },
      applyInPlace,
      refreshLiveMediaResolver: vi.fn(),
      reopen,
      showToast,
    });

    listener?.({
      kind: 'live-project-head-updated',
      projectId: entry.id,
      revision: 'rev-2',
    });
    await vi.waitFor(() => expect(releaseSecondGet).toBeDefined());

    // User makes a local edit BEFORE client.get resolves!
    hasUnsaved = true;
    releaseSecondGet?.();

    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(applyInPlace).not.toHaveBeenCalled();
    expect(reopen).not.toHaveBeenCalled();
    // Witness and lifecycle baseRevision MUST remain bound to rev-1 (not clobbered to rev-2).
    expect(storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`)).toBe(witnessBefore);
    expect(lifecycle.confirmedAssets('rev-2')).toBeUndefined();
    expect(lifecycle.confirmedAssets('rev-1')).toBeDefined();
    unsub();
  });

  it('refreshes ProjectHeadLifecycle in-place, updates the same EditorSession instance, and resets absent optional graph/artifacts (S1-ui, P2-5)', async () => {
    const storage = memoryStorage();
    const initialGraph: WorkflowGraphV2 = {
      schemaVersion: 2,
      nodes: [
        {
          id: 'node-stale-1',
          type: 'analysis.transcribe',
          schemaVersion: 1,
          label: 'Stale node',
          inputs: [{ id: 'in', label: 'Audio', dataType: 'AudioArtifact', required: true }],
          outputs: [{ id: 'out', label: 'Transcript', dataType: 'Transcript', required: true }],
          config: {},
          executionPolicy: { requiredCapabilities: ['timeline.read'], requiresApproval: false },
        },
      ],
      edges: [],
    };
    const initialArtifacts = {
      artifacts: {
        'art-stale-1': {
          id: 'art-stale-1',
          kind: 'transcript' as const,
          schemaVersion: 1,
          revision: 1,
          label: 'Stale transcript',
          binding: { type: 'global' as const },
          createdAt: '2026-12-24T00:00:00.000Z',
          updatedAt: '2026-12-24T00:00:00.000Z',
          contentRef: { type: 'inline' as const, value: '{}' },
          provenance: {
            sourceArtifactIds: [],
            inputHashes: [],
            createdBy: { type: 'human' as const, id: 'user-1' },
          },
        },
      },
      versions: {},
    };
    const bundle1 = makeBundle(12_000_000, 'Take 1', {
      graph: initialGraph,
      artifacts: initialArtifacts,
    });
    // bundle2 omits graph and artifacts -> adoptNativeHeadBundle must clear stale state!
    const bundle2 = makeBundle(24_000_000, 'Take 2');
    const entry: ProjectCatalogEntry = {
      id: 'proj-live-1',
      title: 'Take 1',
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
      timelineProjectId: bundle1.timeline.id,
      visualProjectId: bundle1.visual.id,
    };
    let headRevision = 'rev-1';
    let headBundle = bundle1;
    const client: ProjectHeadLifecycleClient = {
      get: vi.fn(async () => ({
        kind: 'found' as const,
        projectId: entry.id,
        revision: headRevision,
        bundle: headBundle,
      })),
      saveDetailed: vi.fn(),
      resumePendingWithRequest: vi.fn(async () => ({
        result: { kind: 'nothing-pending' as const },
      })),
    };

    const lifecycle = new ProjectHeadLifecycle({
      client,
      storage,
      policyDigest: 'p1',
      operationDigest: 'o1',
    });
    const opened = await lifecycle.open(
      entry,
      () => bundle1,
      () => true,
    );
    expect(opened.kind).toBe('bound');

    const session = new EditorSession(storage, bundle1.timeline, bundle1.visual, {
      graph: initialGraph,
      artifacts: initialArtifacts,
    });
    const sameSessionRef = session;
    expect(session.workflowGraph.nodes).toHaveLength(1);
    expect(Object.keys(session.artifacts.artifacts)).toEqual(['art-stale-1']);

    // Live joy_edit advances native head on disk with no graph/artifacts.
    headRevision = 'rev-2';
    headBundle = bundle2;
    const refreshed = await lifecycle.refreshLatestHead(() => true);
    expect(refreshed.kind).toBe('updated');
    if (refreshed.kind !== 'updated') throw new Error('Expected updated');

    session.adoptNativeHeadBundle(refreshed.bundle);
    expect(session).toBe(sameSessionRef);
    expect(
      session.timelineProject.compositions[session.timelineProject.rootCompositionId]!.durationUs,
    ).toBe(24_000_000);
    expect(session.visualProject.title).toBe('Take 2');
    expect(session.workflowGraph.nodes).toEqual([]);
    expect(session.artifacts.artifacts).toEqual({});
    expect(session.canUndo).toBe(false);
    expect(session.canRedo).toBe(false);
    expect(lifecycle.confirmedAssets('rev-2')).toBeDefined();
  });
});
