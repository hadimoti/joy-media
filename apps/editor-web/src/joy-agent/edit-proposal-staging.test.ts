import { stageJoyAgentPreview } from './stage-preview.js';
import { createHash } from 'node:crypto';
import { isAgentPreviewBundleReady } from '../agent-preview-store.js';
import { describe, expect, it, vi } from 'vitest';
import { createDesktopStockHost, type VerifiedStockAsset } from './desktop-stock-host.js';
import { buildReferenceSpikeProject, emptySpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import { EditorSession } from '../editor-session.js';
import { commitApprovedJoyCodeNativeEdit } from '../joy-code-native-edit-coordinator.js';
import { JoyCodeCompoundRunner } from '../joy-code-compound-runner.js';
import {
  createLibraryFolderPlacementController,
  createPendingImportCleanupRegistry,
} from '../owned-library-import.js';
import type { JoyAgentTarget } from '../agent-presence.js';
import { createAgentPreviewStore } from '../agent-preview-store.js';
import type { HostRpcHandlerContext } from './host-rpc.js';
import { HostRpcDiagnosticError } from './host-rpc.js';
import { PreparedChangeStore, type PreparedChangeAuthority } from './prepared-change-store.js';
import { createJoyAgentRunController } from './run-controller.js';
import {
  createJoyAgentComposerHostLease,
  isJoyAgentComposerHostLeaseCurrent,
} from './composer-host-lease.js';
import { createJoyAgentProposalStagingHandler } from './edit-proposal-staging.js';

const REVISION = 'rev-1';
const RUN_ID = 'run-1';
const EPOCH = 1;

function session(): EditorSession {
  return {
    projectRevisionId: REVISION,
    timelineProject: buildReferenceSpikeProject(),
    visualProject: INITIAL_EDITOR_PROJECT,
  } as unknown as EditorSession;
}

function proposal() {
  return {
    summary: 'Insert a clean title',
    operations: [
      {
        id: 'title',
        dependsOn: [],
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content: 'Hello',
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
    ],
  } as unknown as Parameters<ReturnType<typeof createJoyAgentProposalStagingHandler>>[0];
}

function rpcContext(): HostRpcHandlerContext {
  return {
    run: { runId: RUN_ID, epoch: EPOCH },
    requestId: 'request-1',
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 1_000,
  };
}

function harness(
  overrides: {
    activeModelRunId?: string;
    stock?: Map<string, VerifiedStockAsset>;
    session?: EditorSession;
  } = {},
) {
  const liveSession = overrides.session ?? session();
  if (overrides.stock && !overrides.session)
    Object.assign(liveSession, { timelineProject: emptySpikeProject() });
  const preparedChanges = new PreparedChangeStore();
  const agentPreviewStore = createAgentPreviewStore();
  const proposalTargetsRef = { current: new Map<string, readonly JoyAgentTarget[]>() };
  const controller = createJoyAgentRunController({
    projectId: liveSession.visualProject.id,
    conversationId: `conversation-${liveSession.visualProject.id}`,
  });
  controller.start({
    runId: RUN_ID,
    epoch: EPOCH,
    at: new Date().toISOString(),
    state: 'inspecting',
  });
  const lease = createJoyAgentComposerHostLease(controller, { runId: RUN_ID, epoch: EPOCH });
  const hasHostAuthority = (rpcRun: { runId: string; epoch: number }): boolean =>
    lease.run.runId === rpcRun.runId &&
    lease.run.epoch === rpcRun.epoch &&
    isJoyAgentComposerHostLeaseCurrent(lease);
  const staged: string[] = [];
  const authority = (hostRunId: string): PreparedChangeAuthority => ({
    projectId: liveSession.timelineProject.id,
    hostRunId,
    sessionIdentity: liveSession,
    sessionEpoch: 1,
    revision: liveSession.projectRevisionId,
    policy: DEFAULT_AGENT_POLICY,
  });
  const handler = createJoyAgentProposalStagingHandler({
    runId: RUN_ID,
    baseRevision: liveSession.projectRevisionId,
    contextProjectId: liveSession.visualProject.id,
    capturedSession: liveSession,
    ...(overrides.stock === undefined ? {} : { stockAssets: overrides.stock }),
    latestSessionRef: { current: liveSession },
    hasHostAuthority,
    isRunCurrent: () => (overrides.activeModelRunId ?? RUN_ID) === RUN_ID,
    selectedEntityReference: undefined,
    preparedChanges,
    currentPreparedAuthority: authority,
    agentPreviewStore,
    proposalTargetsRef,
    onStaged: (id) => staged.push(id),
  });
  return {
    handler,
    preparedChanges,
    agentPreviewStore,
    proposalTargetsRef,
    staged,
    liveSession,
    authority,
  };
}

describe('createJoyAgentProposalStagingHandler', () => {
  it('compiles, prepares, stages a preview, and returns opaque identities', async () => {
    const { handler, preparedChanges, agentPreviewStore, proposalTargetsRef, staged } = harness();

    const result = await handler(proposal(), rpcContext());

    expect(result.baseRevision).toBe(REVISION);
    expect(result.operationCount).toBe(1);
    expect(result.changeSetId).toEqual(expect.any(String));
    expect(result.operationDigest).toEqual(expect.any(String));
    expect(staged).toEqual([result.changeSetId]);
    expect(preparedChanges.getView(result.changeSetId)).toBeDefined();
    expect(agentPreviewStore.getBundle()?.runId).toBe(
      preparedChanges.getView(result.changeSetId)?.planId,
    );
    expect([...proposalTargetsRef.current.keys()]).toHaveLength(1);
  });

  it.each([
    'discard',
    'clear',
    'failure',
    'partial',
    'approve',
    'abort',
    'folder-discard',
    'folder-clear',
    'folder-compile',
    'folder-stop',
    'folder-expired',
    'folder-failed-second',
    'folder-cancel-second',
    'folder-local-error',
    'folder-committed-lock',
    'folder-pending',
  ] as const)('settles only referenced stock on %s', async (mode) => {
    const originals = ['a', 'b', 'c'].map((letter, i) => ({
      id: 'joylib-' + createHash('sha256').update(letter.repeat(1024)).digest('hex'),
      sha256: createHash('sha256').update(letter.repeat(1024)).digest('hex'),
      bytes: 1024,
      kind: i < 2 ? ('video' as const) : ('image' as const),
      displayName: 'Street ' + letter,
      descriptor: { mimeType: i < 2 ? 'video/mp4' : 'image/jpeg' },
      projectId: 'library',
      createdAt: 0,
      cloudBacked: false,
    }));
    const targets = originals.map((asset, i) => ({
      ...asset,
      id: 'folder-import-570caa11' + String(i).repeat(24),
    }));
    const downloads = [...originals];
    const tickets = new Map<string, number>();
    const copied: string[] = [];
    const abort = new AbortController();
    let locked = mode === 'folder-local-error' || mode === 'folder-committed-lock';
    const invoke = vi.fn(
      async (
        channel: string,
        payload: { action?: string; assetId?: string; ticketIds?: string[]; ticketId?: string },
      ) => {
        if (channel === 'desktop.asset-library.read-original') {
          const i = originals.findIndex((asset) => asset.id === payload.assetId);
          const original = originals[i]!;
          return {
            sha256: original.sha256,
            kind: original.kind,
            mimeType: original.descriptor.mimeType,
            data: new TextEncoder().encode('abc'[i]!.repeat(1024)),
          };
        }
        if (channel === 'desktop.media.project.folder.import-stream')
          return { kind: 'ready', revision: 'head' };
        if (channel === 'desktop.media.asset.revoke-dropped') {
          for (const id of payload.ticketIds!) tickets.delete(id);
          return;
        }
        if (channel === 'desktop.media.project.folder.import-dropped') {
          if (payload.action === 'discard-stock') {
            if (locked && payload.assetId === targets[0]!.id)
              return { kind: 'unavailable', cleanupWarning: true };
            return { kind: 'discarded' };
          }
          if (payload.action === 'prepare-stock') {
            const index = originals.findIndex((asset) => asset.id === payload.assetId);
            const asset = originals[index]!;
            const id = 'library-' + String(index + 3).repeat(32);
            tickets.set(id, index);
            if (mode === 'folder-stop' && index === 1) abort.abort();
            return {
              kind: 'local-file',
              id,
              folderAssetId: targets[index]!.id,
              expiresAt: Date.now() + 120000,
              displayName: asset.displayName,
              mediaKind: asset.kind,
              mimeType: asset.descriptor.mimeType,
              sourceIndex: 0,
            };
          }
          const target = targets[tickets.get(payload.ticketId!)!]!;
          tickets.delete(payload.ticketId!);
          if (mode === 'folder-failed-second' && copied.length === 1)
            throw new Error('Second ticket expired');
          copied.push(target.id);
          return { ...target, deduplicated: false, folderRevision: 'head' };
        }
        if (channel === 'desktop.stock.download') {
          const asset = downloads.shift()!;
          return {
            ...asset,
            assetId: asset.id,
            width: 1920,
            height: 1080,
            alreadyInLibrary: false,
            attribution: { provider: 'pexels', author: 'Artist' },
          };
        }
        return { assets: originals, libraryWitness: 'host-only-witness' };
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.stock.list-providers',
          'desktop.asset-library.read-original',
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.import-dropped',
        ],
        invoke,
      },
    });
    try {
      const storage = new Map<string, string>();
      const session = new EditorSession(
        {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => {
            storage.set(key, value);
          },
          removeItem: (key) => {
            storage.delete(key);
          },
        },
        emptySpikeProject(),
        INITIAL_EDITOR_PROJECT,
      );
      const stock = new Map<string, VerifiedStockAsset>();
      const { handler, preparedChanges, agentPreviewStore, authority } = harness({
        stock,
        session,
      });
      const markAttached = vi.fn();
      const rollback = vi.fn(async (_id: string) => {});
      const resolve = vi.fn(async ({ asset }: { asset: { id: string } }) => {
        const index = originals.findIndex((item) => item.id === asset.id);
        const target = targets[index]!;
        return {
          kind: 'resolved' as const,
          asset: mode === 'failure' && index === 1 ? { ...target, bytes: 42 } : target,
          prepareAttachment: async () => {
            if (mode === 'abort') abort.abort();
          },
          rollbackAttachment: () => rollback(target.id),
          markAttached: () => markAttached(target.id),
        };
      });
      const folder = mode === 'approve' || mode === 'partial' || mode.startsWith('folder-');
      const publish = vi.fn((id: string, attached: boolean) => {
        if (attached) markAttached(id);
        return true;
      });
      const showToast = vi.fn();
      const cleanupRegistry = createPendingImportCleanupRegistry();
      const folderController = createLibraryFolderPlacementController({
        cleanupRegistry,
        isDesktopHost: () => true,
        getDesktopBridge: () => window.joyDesktop,
        isOwnerCurrent: () => true,
        isFolderBound: () => true,
        getProjectId: () => session.timelineProject.id,
        getControlPlaneProject: () => ({
          controlPlaneProjectId: session.timelineProject.id,
          title: 'Stock test',
        }),
        getClient: () => ({}) as never,
        getOriginalAssetCache: async () => ({}) as never,
        getEpoch: () => 1,
        getWorkspacePreset: () => 'edit',
        getViewMode: () => 'timeline',
        getActiveDestination: () => ({ compositionId: 'root', instancePath: [] }),
        getTimelineProject: () => session.timelineProject,
        getVisualProject: () => session.visualProject,
        getMissingAssetIds: () => undefined,
        getRootPlayheadUs: () => 0,
        isTrackLocked: () => false,
        dispatchMediaPlacement: () => {
          throw new Error('Bypassed approval');
        },
        persistPublication: (publication, attached = false) =>
          publish(publication.asset.id, attached),
        retainImportFailure: () => 'Import failure',
        showToast,
        readWitnessedOriginal: async () => {
          throw new Error('No metadata probe');
        },
      });
      const adapter = createDesktopStockHost({
        placement: {
          assets: stock,
          controller: folder
            ? folderController
            : {
                captureFence: () => ({
                  destination: { compositionId: 'root', instancePath: [] },
                  isCurrent: () => true,
                }),
                resolve,
              },
        },
      });
      for (const [index, asset] of originals.entries()) {
        const result = await adapter.importStock(
          { stockId: 'pexels:' + asset.kind + ':' + index },
          rpcContext(),
        );
        expect(result).toMatchObject({ ok: true, assetId: asset.id });
        expect(JSON.stringify(result)).not.toContain('host-only-witness');
      }
      expect(resolve).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      const count = mode === 'partial' ? 1 : 3;
      const proposal = {
        summary: 'Place stock',
        operations: originals.slice(0, count).map((asset, i) => ({
          id: 'place-' + i,
          kind: 'timeline.insertExistingAsset' as const,
          dependsOn: [],
          assetId: asset.id,
          compositionId: 'root',
          targetTrackId: mode === 'folder-compile' ? 'missing' : 'track-0',
          startUs: i * 2_000_000,
          durationUs: 2_000_000,
        })),
      };
      const pending = handler(proposal, { ...rpcContext(), signal: abort.signal });
      if (mode === 'folder-compile' || mode === 'folder-stop') {
        await expect(pending).rejects.toThrow();
        expect(copied).toEqual([]);
        expect(tickets.size).toBe(0);
        expect(publish).not.toHaveBeenCalled();
        return;
      }
      if (mode === 'failure' || mode === 'abort') {
        await expect(pending).rejects.toThrow();
        expect(rollback).toHaveBeenCalledTimes(mode === 'failure' ? 2 : 1);
        expect(markAttached).not.toHaveBeenCalled();
        return;
      }
      const prepared = await pending;
      expect(copied).toEqual([]);
      expect(publish).not.toHaveBeenCalled();
      if (folder) expect(tickets.size).toBe(count);
      else expect(resolve).toHaveBeenCalledTimes(count);
      expect(agentPreviewStore.getBundle()).toBeDefined();
      if (folder) expect(agentPreviewStore.getState().monitorComparisonAvailable).toBe(false);
      expect(
        preparedChanges.getPreviewDraft(prepared.changeSetId)?.timeline?.commands,
      ).toHaveLength(count);
      expect(markAttached).not.toHaveBeenCalled();
      if (folder) {
        const bundle = agentPreviewStore.getBundle()!;
        expect(agentPreviewStore.stockFrames?.(bundle.version)?.size).toBe(count);
        agentPreviewStore.acknowledgeRender(bundle.runId, bundle.version, 'timeline');
        agentPreviewStore.acknowledgeRender(bundle.runId, bundle.version, 'document');
        expect(isAgentPreviewBundleReady(agentPreviewStore.getBundle())).toBe(false);
        for (const target of targets.slice(0, count))
          agentPreviewStore.acknowledgeStockFrame?.(bundle.version, target.id);
        expect(isAgentPreviewBundleReady(agentPreviewStore.getBundle())).toBe(true);
      }
      if (mode === 'folder-expired') {
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120001);
        try {
          expect(() =>
            preparedChanges.approve(prepared.changeSetId, authority(RUN_ID + '.epoch-' + EPOCH)),
          ).toThrow('EXPIRED');
          expect(tickets.size).toBe(0);
        } finally {
          now.mockRestore();
        }
      }
      if (mode === 'approve' || mode === 'partial' || mode === 'folder-committed-lock') {
        const auth = authority(RUN_ID + '.epoch-' + EPOCH);
        const approved = preparedChanges.approve(prepared.changeSetId, auth);
        const result = await commitApprovedJoyCodeNativeEdit({
          session,
          preparedChanges,
          approval: approved,
          authority: auth,
          runner: new JoyCodeCompoundRunner(),
          nativeProjectId: 'native',
          nativeBaseRevision: 'head',
          isCurrent: () => true,
          assertNativeBinding: () => {},
          confirmCurrentNativeHead: async () => true,
          submit: async (request) => {
            expect(copied).toHaveLength(count);
            return {
              kind: 'saved',
              receipt: {
                projectId: request.projectId,
                baseRevision: request.expectedRevision,
                resultingRevision: 'result',
              },
            };
          },
        });
        expect(result.kind).toBe('applied');
        expect(
          session.timelineProject.compositions.root!.tracks[0]!.clips.map((clip) =>
            'assetId' in clip ? clip.assetId : undefined,
          ),
        ).toEqual(targets.slice(0, count).map((item) => item.id));
        if (mode === 'folder-committed-lock') {
          await vi.waitFor(() => expect(cleanupRegistry.size()).toBe(1));
          expect(showToast).toHaveBeenCalledWith(
            expect.stringContaining('Stock edit saved.'),
            'info',
          );
          await cleanupRegistry.retryAll();
          expect(cleanupRegistry.size()).toBe(1);
          locked = false;
          await cleanupRegistry.retryAll();
          expect(cleanupRegistry.size()).toBe(0);
          expect(session.timelineProject.compositions.root!.tracks[0]!.clips).toHaveLength(count);
        }
        expect(markAttached).toHaveBeenCalledTimes(count);
        expect(publish.mock.calls).toEqual([
          ...targets.slice(0, count).map((target) => [target.id, true]),
        ]);
      }
      if (
        mode === 'folder-pending' ||
        mode === 'folder-failed-second' ||
        mode === 'folder-cancel-second' ||
        mode === 'folder-local-error'
      ) {
        const submit = vi.fn(async () =>
          mode === 'folder-local-error'
            ? ({ kind: 'local-error' } as const)
            : ({ kind: 'pending', reason: 'transport' } as const),
        );
        const auth = authority(RUN_ID + '.epoch-' + EPOCH);
        const approved = preparedChanges.approve(prepared.changeSetId, auth);
        await commitApprovedJoyCodeNativeEdit({
          session,
          preparedChanges,
          approval: approved,
          authority: auth,
          runner: new JoyCodeCompoundRunner(),
          nativeProjectId: 'native',
          nativeBaseRevision: 'head',
          isCurrent: () => mode !== 'folder-cancel-second' || copied.length === 0,
          assertNativeBinding: () => {},
          confirmCurrentNativeHead: async () => false,
          submit,
        });
        const preSubmit = mode === 'folder-failed-second' || mode === 'folder-cancel-second';
        expect(submit).toHaveBeenCalledTimes(preSubmit ? 0 : 1);
        expect(copied).toHaveLength(preSubmit ? 1 : count);
        if (mode === 'folder-pending')
          expect(invoke.mock.calls.filter(([, p]) => p?.action === 'discard-stock')).toHaveLength(
            0,
          );
        if (mode !== 'folder-pending')
          expect(invoke.mock.calls.filter(([, p]) => p?.action === 'discard-stock')).toHaveLength(
            count,
          );
        if (mode === 'folder-local-error') {
          await vi.waitFor(() => expect(cleanupRegistry.size()).toBe(1));
          expect(showToast).toHaveBeenCalledWith(
            expect.stringContaining('retry on the next import'),
            'error',
          );
          await cleanupRegistry.retryAll();
          expect(cleanupRegistry.size()).toBe(1);
          locked = false;
          await cleanupRegistry.retryAll();
          expect(cleanupRegistry.size()).toBe(0);
        }
        expect(publish.mock.calls.every(([, attached]) => !attached)).toBe(true);
      }
      if (mode === 'clear' || mode === 'folder-clear') preparedChanges.clear();
      preparedChanges.revoke(prepared.changeSetId);
      preparedChanges.clear();
      expect(rollback).toHaveBeenCalledTimes(mode === 'discard' || mode === 'clear' ? count : 0);
      expect(tickets.size).toBe(0);
      if (mode === 'folder-clear' || mode === 'folder-discard') {
        expect(copied).toEqual([]);
        expect(publish).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prepares only referenced run-owned stock originals without mutating the session', async () => {
    const ids = ['a', 'b', 'c', 'd'].map((letter) => 'folder-import-' + letter.repeat(32));
    const stock = new Map(
      ids.map((id, index) => [
        id,
        {
          record: {
            id,
            kind: index < 2 ? ('video' as const) : ('image' as const),
            displayName: 'Stock ' + index,
            sha256: String(index).repeat(64),
            bytes: 12000,
            descriptor: { mimeType: index < 2 ? 'video/mp4' : 'image/jpeg' },
          },
        },
      ]),
    );
    const { handler, preparedChanges, liveSession, agentPreviewStore } = harness({ stock });
    const plan = {
      summary: 'Three stock clips',
      operations: ids.slice(0, 3).map((assetId, i) => ({
        id: 'place-' + i,
        kind: 'timeline.insertExistingAsset' as const,
        dependsOn: [],
        assetId,
        compositionId: 'root',
        targetTrackId: 'track-0',
        startUs: i * 2_000_000,
        durationUs: 2_000_000,
      })),
    };
    await expect(harness({ stock: new Map() }).handler(plan, rpcContext())).rejects.toBeInstanceOf(
      HostRpcDiagnosticError,
    );
    const prepared = await handler(plan, rpcContext());
    const draft = preparedChanges.getPreviewDraft(prepared.changeSetId);
    expect(draft?.timeline?.commands).toHaveLength(3);
    expect(draft?.documentChanged).toBe(true);
    for (const id of ids.slice(0, 3)) {
      expect(draft?.document.assets[id]).toEqual(stock.get(id)?.record);
      expect(liveSession.visualProject.assets[id]).toBeUndefined();
    }
    expect(draft?.document.assets[ids[3]!]).toBeUndefined();
    if (!draft) throw new Error('Missing stock draft');
    stageJoyAgentPreview(
      agentPreviewStore,
      liveSession,
      draft,
      new Map([[ids[0]!, new Blob(['frame'])]]),
    );
    expect(agentPreviewStore.getState().document).toBeDefined();
    expect(agentPreviewStore.getState().monitorComparisonAvailable).toBe(false);
    const mixed = await handler(
      {
        ...plan,
        operations: [
          ...plan.operations,
          {
            id: 'title',
            dependsOn: [],
            kind: 'text.insertTemplate' as const,
            templateId: 'clean-title',
            content: 'Title',
            startUs: 0,
            durationUs: 1_000_000,
            placementPreset: 'center' as const,
          },
        ],
      },
      rpcContext(),
    );
    const mixedDraft = preparedChanges.getPreviewDraft(mixed.changeSetId);
    if (!mixedDraft) throw new Error('Missing mixed draft');
    stageJoyAgentPreview(
      agentPreviewStore,
      liveSession,
      mixedDraft,
      new Map([[ids[0]!, new Blob(['frame'])]]),
    );
    expect(agentPreviewStore.getState().monitorComparisonAvailable).toBe(true);
  });

  it('rejects the proposal when the active model run no longer matches', async () => {
    const { handler, preparedChanges, staged } = harness({ activeModelRunId: 'run-2' });

    await expect(handler(proposal(), rpcContext())).rejects.toBeInstanceOf(HostRpcDiagnosticError);
    expect(staged).toEqual([]);
    void preparedChanges;
  });

  it('denies staging in suggest-only mode with JOY_AGENT_PERMISSION_DENIED and zero staged changes', async () => {
    const liveSession = session();
    const preparedChanges = new PreparedChangeStore();
    const agentPreviewStore = createAgentPreviewStore();
    const proposalTargetsRef = { current: new Map<string, readonly JoyAgentTarget[]>() };
    const staged: string[] = [];
    const handler = createJoyAgentProposalStagingHandler({
      runId: RUN_ID,
      baseRevision: liveSession.projectRevisionId,
      contextProjectId: liveSession.visualProject.id,
      capturedSession: liveSession,
      latestSessionRef: { current: liveSession },
      hasHostAuthority: () => true,
      isRunCurrent: () => true,
      selectedEntityReference: undefined,
      preparedChanges,
      currentPreparedAuthority: (hostRunId) => ({
        projectId: liveSession.timelineProject.id,
        hostRunId,
        sessionIdentity: liveSession,
        sessionEpoch: 1,
        revision: liveSession.projectRevisionId,
        policy: { ...DEFAULT_AGENT_POLICY, executionMode: 'suggest-only' },
      }),
      agentPreviewStore,
      proposalTargetsRef,
      onStaged: (id) => staged.push(id),
    });

    await expect(handler(proposal(), rpcContext())).rejects.toMatchObject({
      diagnostic: {
        code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
        retryable: false,
        facts: { compilerCode: 'JOY_AGENT_PERMISSION_DENIED' },
      },
    });
    expect(staged).toEqual([]);
    expect(agentPreviewStore.getBundle()).toBeUndefined();
  });
});
