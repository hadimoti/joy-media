import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, SECOND_US } from '@joy-media/test-fixtures';
import type { Composition, SpikeProject } from '@joy-media/project-schema';
import { sha256OfBlob } from './blob-sha256.js';
import type { BrowserAsset } from './control-plane-client.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import type { inspectFolderMediaImport } from './folder-media-preview.js';
import {
  createFolderPublicationPersister,
  createImportProgressCoordinator,
  createLibraryFolderPlacementController,
  createLibraryPlacementFolderAuthority,
  createPendingImportCleanupRegistry,
  findReusableFolderImportedLibraryAsset,
  findReusableUnboundImportedLibraryAsset,
  importLibraryFolderAssetToProject,
  importOwnedLibraryFiles,
  importUnboundAdditionalOriginalToProject,
  IncompleteImportCleanupError,
  selectActiveImportProgress,
  type ConfirmedLibraryFolderPublication,
  type LibraryFolderPlacementHost,
  type LibraryPlacementDestination,
} from './owned-library-import.js';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';
import { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import { ProjectOperationLedger } from './project-operation-ledger.js';
import { applyTimelineMediaPlacement } from './timeline-media-placement.js';
import { audioStateFromProject } from './timeline-presentation.js';

const BADGE_SHA256 = '582224'.padEnd(64, 'a');
const FOLDER_ASSET_ID = `folder-import-${'12345678'.repeat(4)}`;

function makeLibraryBadgeAsset(): BrowserAsset {
  return {
    id: `joylib-${BADGE_SHA256}`,
    projectId: '',
    kind: 'image',
    displayName: '24 Badge.png',
    sha256: BADGE_SHA256,
    bytes: 81_937,
    descriptor: {
      mimeType: 'image/png',
      width: 512,
      height: 512,
    },
    createdAt: 100,
    cloudBacked: false,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('importOwnedLibraryFiles', () => {
  it('imports and places the exact files within one picker batch', async () => {
    const file = new File(['owned'], 'clip.mp4');
    const asset = { id: 'asset' };
    const batch = {
      current: () => true,
      importFile: vi.fn(async () => asset),
      place: vi.fn(),
      cancel: vi.fn(),
      finish: vi.fn(),
    };

    await importOwnedLibraryFiles([file], () => batch);

    expect(batch.importFile).toHaveBeenCalledWith(file, 0);
    expect(batch.place).toHaveBeenCalledWith([asset]);
    expect(batch.finish).toHaveBeenCalledOnce();
    expect(batch.cancel).not.toHaveBeenCalled();
  });

  it('cancels a failed or superseded batch without placing it', async () => {
    const batch = {
      current: () => true,
      importFile: vi.fn(async () => {
        throw new Error('missing');
      }),
      place: vi.fn(),
      cancel: vi.fn(),
      finish: vi.fn(),
    };

    await expect(importOwnedLibraryFiles([new File([], 'clip.mp4')], () => batch)).rejects.toThrow(
      'missing',
    );
    expect(batch.place).not.toHaveBeenCalled();
    expect(batch.cancel).toHaveBeenCalledOnce();
    expect(batch.finish).toHaveBeenCalledOnce();
  });
});

describe('findReusableFolderImportedLibraryAsset', () => {
  it('reuses an available folder-import asset with matching sha256, bytes, and kind', async () => {
    const sourceAsset = makeLibraryBadgeAsset();
    const probeFolderAsset = vi.fn(async () => true);

    const reused = await findReusableFolderImportedLibraryAsset({
      projectId: 'proj-folder',
      projectAssets: {
        [sourceAsset.id]: {
          id: sourceAsset.id,
          kind: 'image',
          displayName: 'Raw joylib should never be reused',
          sha256: sourceAsset.sha256,
          bytes: sourceAsset.bytes,
          descriptor: { mimeType: 'image/png' },
        },
        [FOLDER_ASSET_ID]: {
          id: FOLDER_ASSET_ID,
          kind: 'image',
          displayName: '24 Badge.png',
          sha256: sourceAsset.sha256,
          bytes: sourceAsset.bytes,
          descriptor: { mimeType: 'image/png' },
        },
      },
      sourceAsset,
      probeFolderAsset,
    });

    expect(probeFolderAsset).toHaveBeenCalledTimes(1);
    expect(probeFolderAsset).toHaveBeenCalledWith(
      'proj-folder',
      expect.objectContaining({ id: FOLDER_ASSET_ID }),
    );
    expect(reused).toEqual({
      id: FOLDER_ASSET_ID,
      projectId: 'proj-folder',
      kind: 'image',
      displayName: '24 Badge.png',
      sha256: BADGE_SHA256,
      bytes: 81_937,
      descriptor: {
        mimeType: 'image/png',
        width: 512,
        height: 512,
      },
      createdAt: 100,
      cloudBacked: false,
    });
  });

  it('skips missing or folder-unavailable assets so a fresh folder import runs', async () => {
    const sourceAsset = makeLibraryBadgeAsset();
    const unavailableId = `folder-import-${'abcdef01'.repeat(4)}`;

    const missingResult = await findReusableFolderImportedLibraryAsset({
      projectId: 'proj-folder',
      projectAssets: {
        [FOLDER_ASSET_ID]: {
          id: FOLDER_ASSET_ID,
          kind: 'image',
          displayName: '24 Badge.png',
          sha256: sourceAsset.sha256,
          bytes: sourceAsset.bytes,
          descriptor: { mimeType: 'image/png' },
        },
        [unavailableId]: {
          id: unavailableId,
          kind: 'image',
          displayName: '24 Badge.png',
          sha256: sourceAsset.sha256,
          bytes: sourceAsset.bytes,
          descriptor: { mimeType: 'image/png' },
        },
      },
      sourceAsset,
      missingAssetIds: new Set([FOLDER_ASSET_ID]),
      probeFolderAsset: async () => false,
    });

    expect(missingResult).toBeUndefined();
  });
});

describe('importLibraryFolderAssetToProject', () => {
  it('streams a witnessed primary library item into .joyproj as a folder-import asset', async () => {
    const sourceAsset: BrowserAsset = {
      ...makeLibraryBadgeAsset(),
      descriptor: {
        ...makeLibraryBadgeAsset().descriptor,
        animation: { frameCount: 12, cycleDurationUs: 1_000_000, loopCount: 0, hasAlpha: true },
      },
    };
    const ticketId = `library-${'9'.repeat(32)}`;
    const invoke = vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
      if (
        channel === 'desktop.media.project.folder.import-dropped' &&
        payload?.['action'] === 'prepare-library'
      ) {
        return {
          id: ticketId,
          kind: 'local-file',
          mediaKind: 'image',
          mimeType: 'image/png',
          displayName: '24 Badge.png',
          sourceIndex: 0,
        };
      }
      if (channel === 'desktop.media.project.folder.import-stream') {
        return { kind: 'ready', revision: 'rev-1' };
      }
      if (
        channel === 'desktop.media.project.folder.import-dropped' &&
        payload?.['ticketId'] === ticketId
      ) {
        return {
          id: FOLDER_ASSET_ID,
          kind: 'image',
          displayName: '24 Badge.png',
          sha256: BADGE_SHA256,
          bytes: 81_937,
          descriptor: { mimeType: 'image/png', width: 512, height: 512 },
          deduplicated: false,
          folderRevision: 'rev-1',
        };
      }
      if (channel === 'desktop.media.dropped-files.revoke') {
        return { revoked: 1 };
      }
      return undefined;
    });

    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          'desktop.media.project.folder.preview',
          'desktop.media.project.folder.preview.release',
          'desktop.media.project.folder.import-stream',
          'desktop.media.project.folder.import-dropped',
          'desktop.media.dropped-files.revoke',
        ],
        invoke,
      },
    });

    const result = await importLibraryFolderAssetToProject(
      {
        projectId: 'proj-folder',
        projectTitle: 'Folder Project',
        files: [],
        client: {} as never,
        originalAssetCache: Promise.resolve({} as never),
      },
      {
        projectId: 'proj-folder',
        stillCurrent: () => true,
      },
      { witness: 'primary-witness', asset: sourceAsset },
    );

    expect(result.kind).toBe('imported');
    expect(result.asset.id).toBe(FOLDER_ASSET_ID);
    expect(result.asset.sha256).toBe(BADGE_SHA256);
    expect(result.asset.bytes).toBe(81_937);
    expect(result.asset.descriptor).toEqual({
      mimeType: 'image/png',
      width: 512,
      height: 512,
      animation: { frameCount: 12, cycleDurationUs: 1_000_000, loopCount: 0, hasAlpha: true },
    });
  });
});

function createControllerTestHarness(options?: {
  readonly folderBound?: boolean;
  readonly timeline?: SpikeProject;
}) {
  const storageBacking = new Map<string, string>();
  const storage = {
    getItem: (key: string) => storageBacking.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageBacking.set(key, value);
    },
    removeItem: (key: string) => {
      storageBacking.delete(key);
    },
  };
  const timeline =
    options?.timeline ?? emptySpikeProject({ trackCount: 1, durationUs: 60 * SECOND_US });
  const session = new EditorSession(storage, timeline, {
    ...INITIAL_EDITOR_PROJECT,
    assets: {},
    visualObjects: {},
  });
  let audioState = audioStateFromProject(session.visualProject);
  let ownerCurrent = true;
  let folderBound = options?.folderBound ?? true;
  let epoch = 1;
  let preset = 'edit';
  let viewMode = 'widescreen';
  let rootPlayheadUs = 0;
  let activeDestination: LibraryPlacementDestination = {
    compositionId: session.timelineProject.rootCompositionId,
    instancePath: [],
  };
  const desktopBridge = {};
  const publications: {
    readonly publication: ConfirmedLibraryFolderPublication;
    readonly attached: boolean;
  }[] = [];
  const toasts: { readonly message: string; readonly kind: string }[] = [];
  const progressEvents: string[] = [];

  const baseHost: LibraryFolderPlacementHost = {
    isDesktopHost: () => true,
    getDesktopBridge: () => desktopBridge,
    isOwnerCurrent: () => ownerCurrent,
    isFolderBound: () => folderBound,
    getProjectId: () => 'proj-folder',
    getControlPlaneProject: () => ({
      controlPlaneProjectId: 'proj-folder',
      title: 'Folder Project',
    }),
    getClient: () => ({}) as never,
    getOriginalAssetCache: () => Promise.resolve({} as never),
    getEpoch: () => epoch,
    getWorkspacePreset: () => preset,
    getViewMode: () => viewMode,
    getActiveDestination: () => activeDestination,
    getTimelineProject: () => session.timelineProject,
    getVisualProject: () => session.visualProject,
    getMissingAssetIds: () => undefined,
    getRootPlayheadUs: () => rootPlayheadUs,
    isTrackLocked: () => false,
    dispatchMediaPlacement: (placements, transaction) => {
      audioState = applyTimelineMediaPlacement(session, audioState, transaction, placements);
    },
    persistPublication: (publication, attached = false) => {
      publications.push({ publication, attached });
      return true;
    },
    retainImportFailure: (error) => (error instanceof Error ? error.message : String(error)),
    showToast: (message, kind) => {
      toasts.push({ message, kind });
    },
    onProgressStart: (_controller, fileName) => {
      progressEvents.push(`start:${fileName}`);
    },
    onProgressEnd: () => {
      progressEvents.push('end');
    },
  };

  return {
    session,
    publications,
    toasts,
    progressEvents,
    baseHost,
    setOwnerCurrent: (next: boolean) => {
      ownerCurrent = next;
    },
    setFolderBound: (next: boolean) => {
      folderBound = next;
    },
    setActiveDestination: (next: LibraryPlacementDestination) => {
      activeDestination = next;
    },
    setRootPlayheadUs: (next: number) => {
      rootPlayheadUs = next;
    },
    bumpEpoch: () => {
      epoch += 1;
    },
    setPreset: (next: string) => {
      preset = next;
    },
    setViewMode: (next: string) => {
      viewMode = next;
    },
  };
}

describe('createLibraryFolderPlacementController (Findings #4, #7, #8, #9, #12)', () => {
  it('enforces the destination fence across reuse probes, unbound disposition probes, and surface unmount (#4)', async () => {
    const base = emptySpikeProject({ trackCount: 1, durationUs: 60 * SECOND_US });
    const rootComp = base.compositions[base.rootCompositionId]!;
    const childComp: Composition = {
      ...rootComp,
      id: 'comp-child',
      name: 'Child',
      tracks: [{ ...rootComp.tracks[0]!, id: 'child-v1', clips: [] }],
    };
    const withChild: SpikeProject = {
      ...base,
      compositions: {
        [base.rootCompositionId]: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [
                {
                  id: 'compound-instance-1',
                  kind: 'composition',
                  compositionId: 'comp-child',
                  startUs: 10 * SECOND_US,
                  durationUs: 10 * SECOND_US,
                  childOffsetUs: 0,
                },
              ],
            },
          ],
        },
        'comp-child': childComp,
      },
    };
    const harness = createControllerTestHarness({ timeline: withChild });
    const sourceAsset = makeLibraryBadgeAsset();
    harness.session.replaceVisualProject({
      ...harness.session.visualProject,
      assets: {
        [FOLDER_ASSET_ID]: {
          id: FOLDER_ASSET_ID,
          kind: 'image',
          displayName: '24 Badge.png',
          sha256: sourceAsset.sha256,
          bytes: sourceAsset.bytes,
          descriptor: { mimeType: 'image/png', width: 512, height: 512 },
        },
      },
    });

    let releaseReuseProbe!: (available: boolean) => void;
    let releaseDispositionProbe!: (result: { readonly kind: 'unbound' }) => void;
    let releaseSlowImport!: () => void;
    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      probeFolderAsset: () =>
        new Promise<boolean>((resolve) => {
          releaseReuseProbe = resolve;
        }),
      inspectFolderImport: () =>
        new Promise<{ readonly kind: 'unbound' }>((resolve) => {
          releaseDispositionProbe = resolve;
        }),
      importFolderAsset: () =>
        new Promise((resolve) => {
          releaseSlowImport = () =>
            resolve({
              kind: 'imported',
              asset: { ...sourceAsset, id: FOLDER_ASSET_ID, projectId: 'proj-folder' },
            });
        }),
    });

    // 1) Switch composition while reuse probe is pending -> aborts and refuses placement into childComp
    const reuseFence = controller.captureFence();
    const pendingReuse = controller.resolve(
      { witness: 'primary-witness', asset: sourceAsset },
      { fence: reuseFence },
    );
    await Promise.resolve();
    harness.setActiveDestination({
      compositionId: 'comp-child',
      instancePath: ['compound-instance-1'],
    });
    releaseReuseProbe(true);
    const reuseOutcome = await pendingReuse;
    expect(reuseOutcome).toEqual({ kind: 'aborted' });
    expect(() =>
      controller.placeAtCapturedDestination(
        {
          assetId: FOLDER_ASSET_ID,
          kind: 'image',
          displayName: '24 Badge.png',
          sha256: sourceAsset.sha256,
          bytes: sourceAsset.bytes,
          descriptor: { mimeType: 'image/png' },
        },
        reuseFence,
      ),
    ).toThrow('The import destination changed');
    expect(harness.session.timelineProject.compositions['comp-child']!.tracks[0]!.clips).toEqual(
      [],
    );

    // 2) Switch destination while Desktop binding disposition probe is pending -> aborts (no passthrough leak)
    harness.setFolderBound(false);
    const pendingDisposition = controller.resolve({
      witness: 'primary-witness',
      asset: sourceAsset,
    });
    await Promise.resolve();
    harness.setActiveDestination({
      compositionId: base.rootCompositionId,
      instancePath: [],
    });
    releaseDispositionProbe({ kind: 'unbound' });
    expect(await pendingDisposition).toEqual({ kind: 'aborted' });

    // 3) Closing/unmounting Assets or Monitor mid-import aborts surface signal and leaves no active guard
    harness.setFolderBound(true);
    harness.session.replaceVisualProject({
      ...harness.session.visualProject,
      assets: {},
    });
    const surfaceAbort = new AbortController();
    const pendingSurfaceImport = controller.resolve(
      { witness: 'primary-witness', asset: sourceAsset },
      {
        surfaceGuard: {
          isCurrent: () => !surfaceAbort.signal.aborted,
          signal: surfaceAbort.signal,
        },
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.hasActiveImports()).toBe(true);
    surfaceAbort.abort();
    expect(controller.hasActiveImports()).toBe(false);
    expect(harness.progressEvents).toEqual(['start:24 Badge.png', 'end']);
    releaseSlowImport();
    expect(await pendingSurfaceImport).toEqual({ kind: 'aborted' });
  });

  it('serializes rapid concurrent resolves in a FIFO queue without aborting earlier imports (#7)', async () => {
    const harness = createControllerTestHarness();
    const assetA = makeLibraryBadgeAsset();
    const shaB = '9911aa'.padEnd(64, 'b');
    const assetB: BrowserAsset = {
      ...assetA,
      id: `joylib-${shaB}`,
      displayName: 'Title Card.png',
      sha256: shaB,
      bytes: 40_120,
    };
    const folderIdA = `folder-import-${'a'.repeat(32)}`;
    const folderIdB = `folder-import-${'b'.repeat(32)}`;

    const importCalls: string[] = [];
    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      probeFolderAsset: async (_projectId, record) =>
        record.id === folderIdA || record.id === folderIdB,
      importFolderAsset: async (_options, _target, source) => {
        importCalls.push(source.asset.id);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const assignedId = source.asset.id === assetA.id ? folderIdA : folderIdB;
        return {
          kind: 'imported',
          asset: {
            ...source.asset,
            id: assignedId,
            projectId: 'proj-folder',
          },
        };
      },
    });

    const commitResolution = (source: BrowserAsset) =>
      controller.resolve(
        { witness: 'primary-witness', asset: source },
        {
          commitInQueue: (resolution) => {
            if (resolution.kind !== 'resolved') return;
            controller.placeAtCapturedDestination(
              {
                assetId: resolution.asset.id,
                kind: resolution.asset.kind,
                displayName: resolution.asset.displayName,
                sha256: resolution.asset.sha256,
                bytes: resolution.asset.bytes,
                descriptor: resolution.asset.descriptor,
              },
              resolution.fence!,
            );
            resolution.markAttached?.();
          },
        },
      );

    // Fire A twice + B once concurrently in the exact same synchronous tick:
    const [resA1, resA2, resB] = await Promise.all([
      commitResolution(assetA),
      commitResolution(assetA),
      commitResolution(assetB),
    ]);

    expect(resA1).toMatchObject({
      kind: 'resolved',
      asset: expect.objectContaining({ id: folderIdA }),
    });
    expect(resA2).toMatchObject({
      kind: 'resolved',
      reused: true,
      asset: expect.objectContaining({ id: folderIdA }),
    });
    expect(resB).toMatchObject({
      kind: 'resolved',
      asset: expect.objectContaining({ id: folderIdB }),
    });
    // A imported once and reused on 2nd click; B imported once without aborting A!
    expect(importCalls).toEqual([assetA.id, assetB.id]);

    const placedClips = harness.session.timelineProject.compositions[
      harness.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(placedClips).toHaveLength(3);
    expect(placedClips.map((clip) => ('assetId' in clip ? clip.assetId : undefined))).toEqual([
      folderIdA,
      folderIdA,
      folderIdB,
    ]);
  });

  it('converts root playhead into compound-local time when placing inside a nested composition (#8)', () => {
    const base = emptySpikeProject({ trackCount: 1, durationUs: 60 * SECOND_US });
    const rootComp = base.compositions[base.rootCompositionId]!;
    const childComp: Composition = {
      ...rootComp,
      id: 'comp-nested',
      name: 'Nested Compound',
      tracks: [{ ...rootComp.tracks[0]!, id: 'nested-v1', clips: [] }],
    };
    const withCompound: SpikeProject = {
      ...base,
      compositions: {
        [base.rootCompositionId]: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [
                {
                  id: 'compound-at-30s',
                  kind: 'composition',
                  compositionId: 'comp-nested',
                  startUs: 30 * SECOND_US,
                  durationUs: 20 * SECOND_US,
                  childOffsetUs: 0,
                },
              ],
            },
          ],
        },
        'comp-nested': childComp,
      },
    };
    const harness = createControllerTestHarness({ timeline: withCompound });
    harness.setActiveDestination({
      compositionId: 'comp-nested',
      instancePath: ['compound-at-30s'],
    });
    // Root playhead is 32s -> compound starts at 30s -> local time MUST be 2s (2_000_000 us)!
    harness.setRootPlayheadUs(32 * SECOND_US);

    const controller = createLibraryFolderPlacementController(harness.baseHost);
    const fence = controller.captureFence();
    controller.placeAtCapturedDestination(
      {
        assetId: FOLDER_ASSET_ID,
        kind: 'image',
        displayName: '24 Badge.png',
        sha256: BADGE_SHA256,
        bytes: 81_937,
        descriptor: { mimeType: 'image/png', width: 512, height: 512 },
      },
      fence,
    );

    const nestedClips =
      harness.session.timelineProject.compositions['comp-nested']!.tracks[0]!.clips;
    expect(nestedClips).toHaveLength(1);
    expect(nestedClips[0]!.startUs).toBe(2 * SECOND_US);
  });

  it('freezes insertion playhead time inside captureFence across later scrubs', () => {
    const harness = createControllerTestHarness();
    harness.setRootPlayheadUs(12 * SECOND_US);
    const controller = createLibraryFolderPlacementController(harness.baseHost);
    const fence = controller.captureFence();
    // Moving the playhead during an async download/import must NOT move where the clip lands.
    harness.setRootPlayheadUs(45 * SECOND_US);
    controller.placeAtCapturedDestination(
      {
        assetId: FOLDER_ASSET_ID,
        kind: 'image',
        displayName: '24 Badge.png',
        sha256: BADGE_SHA256,
        bytes: 81_937,
        descriptor: { mimeType: 'image/png', width: 512, height: 512 },
      },
      fence,
    );
    const placedClips =
      harness.session.timelineProject.compositions[
        harness.session.timelineProject.rootCompositionId
      ]!.tracks[0]!.clips;
    expect(placedClips).toHaveLength(1);
    expect(placedClips[0]!.startUs).toBe(12 * SECOND_US);
  });

  it('probes duration from the witnessed Additional original when catalog durationUs is absent (#9) and leaves receipt not-attached if commit throws (#12)', async () => {
    const harness = createControllerTestHarness();
    const additionalVideoSha = '7744cc'.padEnd(64, 'd');
    const additionalVideo: BrowserAsset = {
      id: `joylib-${additionalVideoSha}`,
      projectId: '',
      kind: 'video',
      displayName: 'B-Roll.mp4',
      sha256: additionalVideoSha,
      bytes: 1_048_576,
      descriptor: {
        mimeType: 'video/mp4',
      },
      createdAt: 200,
      cloudBacked: false,
      relativePath: 'video/b-roll.mp4',
    };
    const readWitnessedOriginal = vi.fn(
      async () => new File(['video-bytes'], 'B-Roll.mp4', { type: 'video/mp4' }),
    );
    const describeMediaFile = vi.fn(async () => ({
      mimeType: 'video/mp4',
      durationUs: 12_500_000,
      width: 1920,
      height: 1080,
    }));
    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      readWitnessedOriginal,
      describeMediaFile,
      importFolderAsset: async (_options, _target, enrichedSource) => ({
        kind: 'imported',
        asset: {
          ...enrichedSource.asset,
          id: FOLDER_ASSET_ID,
          projectId: 'proj-folder',
        },
      }),
    });

    await expect(
      controller.resolve(
        { witness: 'additional-root-witness', asset: additionalVideo },
        {
          commitInQueue: () => {
            throw new Error('Simulated persistence failure during timeline placement');
          },
        },
      ),
    ).rejects.toThrow('Simulated persistence failure during timeline placement');

    expect(readWitnessedOriginal).toHaveBeenCalledWith('additional-root-witness', additionalVideo);
    expect(describeMediaFile).toHaveBeenCalledOnce();
    // Publication receipt was persisted as not-attached (attached: false), and NEVER marked attached!
    expect(harness.publications).toHaveLength(1);
    expect(harness.publications[0]!.attached).toBe(false);
    expect(harness.publications[0]!.publication.asset.descriptor.durationUs).toBe(12_500_000);
  });

  it('fails closed on Desktop when inspectFolderImport is unavailable or throws, allowing passthrough only for explicit unbound or non-Desktop hosts (Round 2 #4)', async () => {
    const harness = createControllerTestHarness({ folderBound: false });
    const sourceAsset = makeLibraryBadgeAsset();

    // 1) Desktop 'unavailable' disposition -> fails closed with error toast, zero passthrough
    const unavailableController = createLibraryFolderPlacementController({
      ...harness.baseHost,
      inspectFolderImport: async () => ({ kind: 'unavailable' }),
    });
    const unavailableResult = await unavailableController.resolve({
      witness: 'primary-witness',
      asset: sourceAsset,
    });
    expect(unavailableResult).toEqual({ kind: 'aborted' });
    expect(harness.toasts).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringContaining('Unable to verify project folder binding'),
      }),
    );

    // 2) Desktop IPC probe throws -> fails closed with error toast, zero passthrough
    harness.toasts.length = 0;
    const throwingController = createLibraryFolderPlacementController({
      ...harness.baseHost,
      inspectFolderImport: async () => {
        throw new Error('IPC channel disconnected');
      },
    });
    const thrownResult = await throwingController.resolve({
      witness: 'primary-witness',
      asset: sourceAsset,
    });
    expect(thrownResult).toEqual({ kind: 'aborted' });
    expect(harness.toasts).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringContaining('IPC channel disconnected'),
      }),
    );

    // 3) Desktop explicit 'unbound' -> authorizes passthrough for Primary catalog item
    const unboundController = createLibraryFolderPlacementController({
      ...harness.baseHost,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
    });
    const unboundPrimary = await unboundController.resolve({
      witness: 'primary-witness',
      asset: sourceAsset,
    });
    expect(unboundPrimary).toMatchObject({ kind: 'passthrough' });

    // 4) Non-Desktop web host -> authorizes passthrough for Primary catalog item
    const webController = createLibraryFolderPlacementController({
      ...harness.baseHost,
      isDesktopHost: () => false,
    });
    const webPrimary = await webController.resolve({
      witness: 'primary-witness',
      asset: sourceAsset,
    });
    expect(webPrimary).toMatchObject({ kind: 'passthrough' });
  });

  it.each(['unbound', 'ready', 'unavailable'] as const)(
    'attaches a catalog asset to an unbound native head only when the final disposition is still unbound (%s)',
    async (finalDisposition) => {
      const harness = createControllerTestHarness();
      const sourceAsset = makeLibraryBadgeAsset();
      const inspect = vi
        .fn<typeof inspectFolderMediaImport>()
        .mockResolvedValueOnce({ kind: 'unbound' })
        .mockResolvedValueOnce(
          finalDisposition === 'ready'
            ? { kind: 'ready', revision: 'folder-revision' }
            : { kind: finalDisposition },
        );
      const authority = createLibraryPlacementFolderAuthority('proj-folder', inspect);
      const importFolder = vi.fn();
      const place = vi.fn();
      const controller = createLibraryFolderPlacementController({
        ...harness.baseHost,
        ...authority,
        importFolderAsset: importFolder,
      });
      const result = await controller.resolve({
        witness: 'primary-witness',
        asset: sourceAsset,
      });
      expect(result.kind).toBe('passthrough');
      if (result.kind !== 'passthrough') return;
      const attach = async () => {
        await result.prepareAttachment!();
        place(result.verifiedAsset);
      };
      if (finalDisposition === 'unbound') {
        await attach();
        expect(place).toHaveBeenCalledWith(sourceAsset);
      } else {
        await expect(attach()).rejects.toThrow(
          'The project folder binding changed or is unavailable',
        );
        expect(place).not.toHaveBeenCalled();
      }
      expect(inspect.mock.calls).toEqual([['proj-folder'], ['proj-folder']]);
      expect(importFolder).not.toHaveBeenCalled();
      expect(harness.publications).toHaveLength(0);
    },
  );

  it('retains a verified folder as required and refuses an inspection for another project', async () => {
    const inspect = vi
      .fn<typeof inspectFolderMediaImport>()
      .mockResolvedValueOnce({ kind: 'ready', revision: 'folder-revision' })
      .mockResolvedValueOnce({ kind: 'unbound' });
    const authority = createLibraryPlacementFolderAuthority('proj-folder', inspect);
    await expect(authority.inspectFolderImport('another-project')).resolves.toEqual({
      kind: 'unavailable',
    });
    expect(inspect).not.toHaveBeenCalled();
    await expect(authority.inspectFolderImport('proj-folder')).resolves.toEqual({
      kind: 'ready',
      revision: 'folder-revision',
    });
    expect(authority.isFolderBound()).toBe(true);
    await expect(authority.inspectFolderImport('proj-folder')).resolves.toEqual({
      kind: 'unavailable',
    });
    expect(authority.isFolderBound()).toBe(true);
  });

  it('imports Additional Library originals into control-plane + OPFS in an explicitly unbound Desktop project and aborts on surface unmount (Round 2 #5) + persists real ledger receipts', async () => {
    const ledgerBacking = new Map<string, string>();
    const ledgerStorage = {
      getItem: (key: string) => ledgerBacking.get(key) ?? null,
      setItem: (key: string, value: string) => {
        ledgerBacking.set(key, value);
      },
    };
    const realLedger = new ProjectOperationLedger(ledgerStorage, 'proj-folder');
    const harness = createControllerTestHarness({ folderBound: false });
    const persistToRealLedger = createFolderPublicationPersister({
      operationLedger: realLedger,
      getRevision: () => harness.session.historyCursorSequence,
    });

    const additionalSha = 'abc123'.padEnd(64, 'f');
    const additionalAsset: BrowserAsset = {
      id: `joylib-${additionalSha}`,
      projectId: '',
      kind: 'video',
      displayName: 'Unbound-Additional.mp4',
      sha256: additionalSha,
      bytes: 11,
      descriptor: {
        mimeType: 'video/mp4',
        animation: { frameCount: 24, cycleDurationUs: 1_000_000, loopCount: 0, hasAlpha: false },
      },
      createdAt: 500,
      cloudBacked: false,
    };

    const cachedEntries = new Map<string, Blob>();
    const ensureProject = vi.fn(async () => undefined);
    const registerAsset = vi.fn(async (projectId, reg) => ({
      id: reg.id,
      projectId,
      kind: reg.kind,
      displayName: reg.displayName,
      sha256: reg.sha256,
      bytes: reg.bytes,
      descriptor: reg.descriptor,
      createdAt: 600,
      cloudBacked: false,
    }));
    const uploadAssetOriginal = vi.fn(async (_projectId, asset) => asset as BrowserAsset);
    const readWitnessedOriginal = vi.fn(
      async () => new File(['video-bytes'], 'Unbound-Additional.mp4', { type: 'video/mp4' }),
    );
    const describeMediaFile = vi.fn(async () => ({
      mimeType: 'video/mp4',
      durationUs: 9 * SECOND_US,
      width: 1920,
      height: 1080,
    }));

    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      getClient: () =>
        ({
          ensureProject,
          registerAsset,
          uploadAssetOriginal,
        }) as never,
      getOriginalAssetCache: () =>
        Promise.resolve({
          isAvailable: () => true,
          get: async (assetId: string) => cachedEntries.get(assetId),
          put: async (descriptor: { readonly assetId: string }, file: Blob) => {
            cachedEntries.set(descriptor.assetId, file);
          },
          remove: async (assetId: string) => {
            cachedEntries.delete(assetId);
          },
        } as never),
      persistPublication: persistToRealLedger,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
      readWitnessedOriginal,
      describeMediaFile,
    });

    const resolution = await controller.resolve(
      {
        witness: 'additional-witness',
        asset: additionalAsset,
        isAdditional: true,
      },
      {
        commitInQueue: (resolved) => {
          if (resolved.kind !== 'resolved') return;
          // Before markAttached/commit, non-native fallback stages only in OPFS:
          expect(registerAsset).not.toHaveBeenCalled();
          expect(uploadAssetOriginal).not.toHaveBeenCalled();
          resolved.markAttached?.();
        },
      },
    );
    expect(resolution.kind).toBe('resolved');
    if (resolution.kind !== 'resolved') throw new Error('expected resolved');
    expect(resolution.asset.id).toMatch(/^asset-/u);
    expect(resolution.asset.id).not.toMatch(/^joylib-/u);
    expect(resolution.asset.descriptor).toEqual({
      mimeType: 'video/mp4',
      durationUs: 9 * SECOND_US,
      width: 1920,
      height: 1080,
      animation: { frameCount: 24, cycleDurationUs: 1_000_000, loopCount: 0, hasAlpha: false },
    });
    expect(cachedEntries.has(resolution.asset.id)).toBe(true);
    expect(ensureProject).toHaveBeenCalledWith('proj-folder', 'Folder Project');
    expect(registerAsset).toHaveBeenCalledOnce();
    expect(uploadAssetOriginal).toHaveBeenCalledOnce();

    // Also verify real ProjectOperationLedger leaves receipt in 'review' / 'not-attached' when folder commit throws:
    harness.setFolderBound(true);
    const boundController = createLibraryFolderPlacementController({
      ...harness.baseHost,
      persistPublication: persistToRealLedger,
      importFolderAsset: async () => ({
        kind: 'imported',
        asset: {
          ...makeLibraryBadgeAsset(),
          id: FOLDER_ASSET_ID,
          projectId: 'proj-folder',
        },
      }),
    });
    await expect(
      boundController.resolve(
        { witness: 'primary-witness', asset: makeLibraryBadgeAsset() },
        {
          commitInQueue: () => {
            throw new Error('Placement write threw');
          },
        },
      ),
    ).rejects.toThrow('Placement write threw');

    const ledgerEntry = realLedger.get(`folder-publication:confirmed:${FOLDER_ASSET_ID}`);
    expect(ledgerEntry).toBeDefined();
    expect(ledgerEntry?.status).toBe('review');
    expect(JSON.parse(ledgerEntry!.resultRef!)).toMatchObject({
      kind: 'confirmed',
      attachment: 'not-attached',
    });
  });

  it('stages unbound Additional imports via Desktop project.import.*, rolls back OPFS and registry on cancel or throw without touching Primary library, and reuses committed project assets (Round 3 #5)', async () => {
    const harness = createControllerTestHarness({ folderBound: false });
    const additionalBytes = new TextEncoder().encode('video-bytes');
    const additionalSha = createHash('sha256').update(additionalBytes).digest('hex');
    const additionalAsset: BrowserAsset = {
      id: `joylib-${additionalSha}`,
      projectId: '',
      kind: 'video',
      displayName: 'Transactional-Clip.mp4',
      sha256: additionalSha,
      bytes: additionalBytes.byteLength,
      descriptor: { mimeType: 'video/mp4' },
      createdAt: 700,
      cloudBacked: false,
    };

    const opfsEntries = new Map<string, Blob>();
    const registeredIds = new Set<string>();
    const committedAssetIds = new Set<string>();
    const committedImports = new Set<string>();
    const abortedImports = new Set<string>();
    const importToAssets = new Map<string, Set<string>>();
    const committedImportToAssets = new Map<string, Set<string>>();
    const primaryUploads = vi.fn();

    let blockFinish = false;
    let releaseFinish!: () => void;

    const nativeBridge = {
      channels: [
        'desktop.media.project.import.asset.begin',
        'desktop.media.project.import.asset.chunk',
        'desktop.media.project.import.asset.finish',
        'desktop.media.project.import.commit',
        'desktop.media.project.import.abort',
      ],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.media.asset.upload-original') {
          primaryUploads(payload);
          return {};
        }
        if (channel === 'desktop.media.project.import.asset.begin') {
          if (payload?.['action'] === 'probe-committed') {
            const assetId = String(payload['assetId'] ?? '');
            return { available: committedAssetIds.has(assetId) };
          }
          const importId = String(payload?.['importId'] ?? '');
          const assetId = String(payload?.['id'] ?? '');
          registeredIds.add(assetId);
          const set = importToAssets.get(importId) ?? new Set<string>();
          set.add(assetId);
          importToAssets.set(importId, set);
          return { assetId };
        }
        if (channel === 'desktop.media.project.import.asset.chunk') {
          return { assetId: payload?.['assetId'] };
        }
        if (channel === 'desktop.media.project.import.asset.finish') {
          if (blockFinish) {
            await new Promise<void>((resolve) => {
              releaseFinish = resolve;
            });
          }
          return { assetId: payload?.['assetId'] };
        }
        if (channel === 'desktop.media.project.import.commit') {
          const importId = String(payload?.['importId'] ?? '');
          committedImports.add(importId);
          const assets = importToAssets.get(importId) ?? new Set<string>();
          for (const assetId of assets) {
            committedAssetIds.add(assetId);
          }
          committedImportToAssets.set(importId, new Set(assets));
          importToAssets.delete(importId);
          return { committed: true };
        }
        if (channel === 'desktop.media.project.import.abort') {
          const importId = String(payload?.['importId'] ?? '');
          abortedImports.add(importId);
          if (payload?.['rollbackCommitted'] === true) {
            for (const assetId of committedImportToAssets.get(importId) ?? []) {
              committedAssetIds.delete(assetId);
              registeredIds.delete(assetId);
            }
            committedImportToAssets.delete(importId);
          }
          for (const assetId of importToAssets.get(importId) ?? []) {
            registeredIds.delete(assetId);
          }
          importToAssets.delete(importId);
          return { aborted: true };
        }
        return undefined;
      }),
    };

    const opfsCachePromise = Promise.resolve({
      isAvailable: () => true,
      get: async (assetId: string) => opfsEntries.get(assetId),
      put: async (descriptor: { readonly assetId: string }, file: Blob) => {
        opfsEntries.set(descriptor.assetId, file);
      },
      remove: async (assetId: string) => {
        opfsEntries.delete(assetId);
      },
    } as never);

    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      getDesktopBridge: () => nativeBridge,
      getOriginalAssetCache: () => opfsCachePromise,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
      readWitnessedOriginal: async () =>
        new File(['video-bytes'], 'Transactional-Clip.mp4', { type: 'video/mp4' }),
      describeMediaFile: async () => ({
        mimeType: 'video/mp4',
        durationUs: 6 * SECOND_US,
        width: 1280,
        height: 720,
      }),
    });

    // 1) Cancelling mid-staging aborts project.import and leaves 0 OPFS + 0 registered assets + 0 Primary uploads:
    blockFinish = true;
    const cancelledPromise = controller.resolve(
      { witness: 'additional-witness', asset: additionalAsset, isAdditional: true },
      {
        commitInQueue: (resolved) => {
          if (resolved.kind !== 'resolved') return;
          controller.placeAtCapturedDestination(
            {
              assetId: resolved.asset.id,
              kind: resolved.asset.kind,
              displayName: resolved.asset.displayName,
              sha256: resolved.asset.sha256,
              bytes: resolved.asset.bytes,
              descriptor: resolved.asset.descriptor,
            },
            resolved.fence!,
          );
          resolved.markAttached?.();
        },
      },
    );
    await vi.waitFor(() => {
      expect(registeredIds.size).toBe(1);
    });
    expect(controller.cancelActive()).toBe(true);
    releaseFinish();
    expect(await cancelledPromise).toEqual({ kind: 'aborted' });
    expect(abortedImports.size).toBe(1);
    expect(registeredIds.size).toBe(0);
    expect(opfsEntries.size).toBe(0);
    expect(primaryUploads).not.toHaveBeenCalled();

    // 2) Placement throw inside commitInQueue rolls back both OPFS and staged Desktop registration:
    blockFinish = false;
    await expect(
      controller.resolve(
        { witness: 'additional-witness', asset: additionalAsset, isAdditional: true },
        {
          commitInQueue: () => {
            throw new Error('Placement failed after staging');
          },
        },
      ),
    ).rejects.toThrow('Placement failed after staging');
    expect(abortedImports.size).toBe(2);
    expect(registeredIds.size).toBe(0);
    expect(opfsEntries.size).toBe(0);
    expect(committedImports.size).toBe(0);
    expect(primaryUploads).not.toHaveBeenCalled();

    // 3) Retry succeeds and commits once; subsequent resolve reuses existing project asset with 0 extra imports:
    const placeInQueue = (source: BrowserAsset) =>
      controller.resolve(
        { witness: 'additional-witness', asset: source, isAdditional: true },
        {
          commitInQueue: (resolved) => {
            if (resolved.kind !== 'resolved') return;
            controller.placeAtCapturedDestination(
              {
                assetId: resolved.asset.id,
                kind: resolved.asset.kind,
                displayName: resolved.asset.displayName,
                sha256: resolved.asset.sha256,
                bytes: resolved.asset.bytes,
                descriptor: resolved.asset.descriptor,
              },
              resolved.fence!,
            );
            resolved.markAttached?.();
          },
        },
      );

    const first = await placeInQueue(additionalAsset);
    expect(first.kind).toBe('resolved');
    if (first.kind !== 'resolved') throw new Error('expected resolved');
    expect(committedImports.size).toBe(1);
    expect(registeredIds.size).toBe(1);
    expect(opfsEntries.size).toBe(1);
    expect(primaryUploads).not.toHaveBeenCalled();

    const second = await placeInQueue(additionalAsset);
    expect(second).toMatchObject({
      kind: 'resolved',
      reused: true,
      asset: expect.objectContaining({ id: first.asset.id }),
    });
    expect(committedImports.size).toBe(1);
    expect(registeredIds.size).toBe(1);
    expect(opfsEntries.size).toBe(1);

    const directReused = await findReusableUnboundImportedLibraryAsset({
      projectId: 'proj-folder',
      projectAssets: harness.session.visualProject.assets,
      sourceAsset: additionalAsset,
      originalAssetCache: opfsCachePromise,
    });
    expect(directReused?.id).toBe(first.asset.id);
  });

  it('propagates cancelActive() to an in-progress Primary passthrough commitInQueue fence and carries verifiedAsset on passthrough (Round 3 #6 & #7)', async () => {
    const harness = createControllerTestHarness({ folderBound: false });
    const sourceAsset = makeLibraryBadgeAsset();
    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
    });

    let releasePassthroughWork!: () => void;
    let enteredCommit = false;
    let fenceCurrentBeforeCancel = false;
    let fenceCurrentAfterCancel = true;
    let signalAbortedAfterCancel = false;

    const pending = controller.resolve(
      { witness: 'primary-witness', asset: sourceAsset },
      {
        commitInQueue: async (resolution) => {
          expect(resolution.kind).toBe('passthrough');
          if (resolution.kind !== 'passthrough') return;
          expect(resolution.verifiedAsset).toEqual(sourceAsset);
          enteredCommit = true;
          fenceCurrentBeforeCancel = resolution.fence?.isCurrent() ?? false;
          await new Promise<void>((resolve) => {
            releasePassthroughWork = resolve;
          });
          fenceCurrentAfterCancel = resolution.fence?.isCurrent() ?? true;
          signalAbortedAfterCancel = resolution.fence?.signal?.aborted ?? false;
          if (resolution.fence?.isCurrent()) {
            controller.placeAtCapturedDestination(
              {
                assetId: sourceAsset.id,
                kind: sourceAsset.kind,
                displayName: sourceAsset.displayName,
                sha256: sourceAsset.sha256,
                bytes: sourceAsset.bytes,
                descriptor: sourceAsset.descriptor,
              },
              resolution.fence,
            );
          }
        },
      },
    );

    await vi.waitFor(() => {
      expect(enteredCommit).toBe(true);
    });
    expect(harness.progressEvents).toEqual(['start:24 Badge.png']);
    expect(fenceCurrentBeforeCancel).toBe(true);
    expect(controller.hasActiveImports()).toBe(true);
    expect(controller.cancelActive()).toBe(true);
    expect(controller.hasActiveImports()).toBe(false);
    releasePassthroughWork();
    await pending;

    expect(harness.progressEvents).toEqual(['start:24 Badge.png', 'end']);
    expect(fenceCurrentAfterCancel).toBe(false);
    expect(signalAbortedAfterCancel).toBe(true);
    const rootClips = harness.session.timelineProject.compositions[
      harness.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(rootClips).toEqual([]);
  });

  it('cleans up OPFS and aborts staging when native project.import.commit fails, and refuses to reuse OPFS-only Desktop assets lacking a committed native original (Round 5 #2)', async () => {
    const commitFailBytes = new TextEncoder().encode('123456789012');
    const sha = createHash('sha256').update(commitFailBytes).digest('hex');
    const sourceAsset: BrowserAsset = {
      id: `joylib-${sha}`,
      projectId: '',
      kind: 'video',
      displayName: 'CommitFail.mp4',
      sha256: sha,
      bytes: commitFailBytes.byteLength,
      descriptor: { mimeType: 'video/mp4', durationUs: 4 * SECOND_US },
      createdAt: 900,
      cloudBacked: false,
    };
    const opfsEntries = new Map<string, Blob>();
    const committedNativeIds = new Set<string>();
    const abortedImports: string[] = [];
    let failNextCommit = true;

    const nativeBridge = {
      channels: [
        'desktop.media.project.import.asset.begin',
        'desktop.media.project.import.asset.chunk',
        'desktop.media.project.import.asset.finish',
        'desktop.media.project.import.commit',
        'desktop.media.project.import.abort',
      ],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.media.project.import.asset.begin') {
          if (payload?.['action'] === 'probe-committed') {
            return { available: committedNativeIds.has(String(payload['assetId'] ?? '')) };
          }
          return { assetId: payload?.['id'] };
        }
        if (
          channel === 'desktop.media.project.import.asset.chunk' ||
          channel === 'desktop.media.project.import.asset.finish'
        ) {
          return { assetId: payload?.['assetId'] };
        }
        if (channel === 'desktop.media.project.import.commit') {
          if (failNextCommit) {
            throw new Error('Original could not be stored');
          }
          return { committed: true };
        }
        if (channel === 'desktop.media.project.import.abort') {
          abortedImports.push(String(payload?.['importId'] ?? ''));
          return { aborted: true };
        }
        return undefined;
      }),
    };

    const opfsCachePromise = Promise.resolve({
      isAvailable: () => true,
      get: async (assetId: string) => opfsEntries.get(assetId),
      put: async (descriptor: { readonly assetId: string }, file: Blob) => {
        opfsEntries.set(descriptor.assetId, file);
      },
      remove: async (assetId: string) => {
        opfsEntries.delete(assetId);
      },
    } as never);

    const staged = await importUnboundAdditionalOriginalToProject({
      projectId: 'proj-round5',
      projectTitle: 'Round 5',
      file: new File(['123456789012'], 'CommitFail.mp4', { type: 'video/mp4' }),
      sourceAsset,
      descriptor: sourceAsset.descriptor,
      desktopBridge: nativeBridge,
      client: {
        ensureProject: vi.fn(),
        registerAsset: vi.fn(),
        uploadAssetOriginal: vi.fn(),
      },
      originalAssetCache: opfsCachePromise,
      stillWanted: () => true,
    });
    expect(staged).toBeDefined();
    expect(opfsEntries.size).toBe(1);

    await expect(staged!.commit()).rejects.toThrow('Original could not be stored');
    expect(opfsEntries.size).toBe(0);
    expect(abortedImports).toHaveLength(1);

    // Seed an OPFS-only project asset whose Desktop native original is absent:
    opfsEntries.set('asset-orphan-opfs', new Blob(['123456789012'], { type: 'video/mp4' }));
    const projectAssets = {
      'asset-orphan-opfs': {
        id: 'asset-orphan-opfs',
        kind: 'video' as const,
        displayName: 'CommitFail.mp4',
        sha256: sha,
        bytes: 12,
        descriptor: { mimeType: 'video/mp4', durationUs: 4 * SECOND_US },
      },
    };
    expect(
      await findReusableUnboundImportedLibraryAsset({
        projectId: 'proj-round5',
        projectAssets,
        sourceAsset,
        originalAssetCache: opfsCachePromise,
        isDesktopHost: true,
        desktopBridge: nativeBridge,
      }),
    ).toBeUndefined();

    // Once Desktop confirms the native original is committed, reuse succeeds:
    committedNativeIds.add('asset-orphan-opfs');
    failNextCommit = false;
    expect(
      await findReusableUnboundImportedLibraryAsset({
        projectId: 'proj-round5',
        projectAssets,
        sourceAsset,
        originalAssetCache: opfsCachePromise,
        isDesktopHost: true,
        desktopBridge: nativeBridge,
      }),
    ).toMatchObject({ id: 'asset-orphan-opfs', sha256: sha, bytes: 12 });
  });

  it('hands import progress back from a finishing file import to an active library import without dropping Cancel (Round 5 #5)', () => {
    const snapshots: Array<string | undefined> = [];
    const coordinator = createImportProgressCoordinator((active) => {
      snapshots.push(
        active === undefined
          ? undefined
          : `${active.fileName}:${active.percentage}:${active.cancelling ? 'cancelling' : 'ready'}`,
      );
    });

    const libController = new AbortController();
    const fileController = new AbortController();

    coordinator.startLibraryImport(libController, '24 Badge.png');
    expect(coordinator.getSnapshot()?.fileName).toBe('24 Badge.png');

    // Concurrent file import takes foreground banner while library progress updates in background:
    coordinator.startFileImport(fileController, 'Dropped.mp4', 2);
    coordinator.updateLibraryImport(
      libController,
      { ratio: 0.4, current: 1, total: 1 },
      '24 Badge.png',
    );
    expect(coordinator.getSnapshot()?.fileName).toBe('Dropped.mp4');
    expect(
      selectActiveImportProgress({
        fileProgress: undefined,
        libraryProgress: coordinator.getState().libraryProgress,
      })?.percentage,
    ).toBe(40);

    // File import finishes -> library progress immediately returns to the banner with percentage 40 and ready Cancel:
    coordinator.endFileImport(fileController);
    expect(coordinator.getSnapshot()).toEqual({
      fileName: '24 Badge.png',
      current: 1,
      total: 1,
      percentage: 40,
      cancelling: false,
    });

    // Clicking Cancel now cancels the active library operation:
    const cancelLibrary = vi.fn(() => {
      libController.abort();
      return true;
    });
    expect(coordinator.cancelActiveBanner(cancelLibrary)).toBe(true);
    expect(cancelLibrary).toHaveBeenCalledTimes(1);
    expect(libController.signal.aborted).toBe(true);
    expect(coordinator.getSnapshot()?.cancelling).toBe(true);

    coordinator.endLibraryImport(libController);
    expect(coordinator.getSnapshot()).toBeUndefined();
    expect(snapshots.at(-1)).toBeUndefined();
  });

  it('preserves retryable rollback state when native abort or OPFS removal fails during rollback or cancellation, and carries failures to the caller (Round 6 #3)', async () => {
    const sha = '600603'.padEnd(64, 'c');
    const sourceAsset: BrowserAsset = {
      id: `joylib-${sha}`,
      projectId: '',
      kind: 'video',
      displayName: 'RetryCleanup.mp4',
      sha256: sha,
      bytes: 12,
      descriptor: { mimeType: 'video/mp4', durationUs: 4 * SECOND_US },
      createdAt: 950,
      cloudBacked: false,
    };

    const opfsEntries = new Map<string, Blob>();
    const abortPayloads: Array<Record<string, unknown>> = [];
    let failNativeAbort = true;
    let failOpfsRemove = false;

    const nativeBridge = {
      channels: [
        'desktop.media.project.import.asset.begin',
        'desktop.media.project.import.asset.chunk',
        'desktop.media.project.import.asset.finish',
        'desktop.media.project.import.commit',
        'desktop.media.project.import.abort',
      ],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.media.project.import.asset.begin') {
          if (payload?.['action'] === 'probe-committed') return { available: false };
          return { assetId: payload?.['id'] };
        }
        if (
          channel === 'desktop.media.project.import.asset.chunk' ||
          channel === 'desktop.media.project.import.asset.finish'
        ) {
          return { assetId: payload?.['assetId'] };
        }
        if (channel === 'desktop.media.project.import.commit') {
          return { committed: true };
        }
        if (channel === 'desktop.media.project.import.abort') {
          abortPayloads.push(payload ?? {});
          if (failNativeAbort) {
            return { ok: false, error: 'Project import media cleanup is incomplete' };
          }
          return { ok: true, data: { aborted: true } };
        }
        return undefined;
      }),
    };

    const opfsCachePromise = Promise.resolve({
      isAvailable: () => true,
      get: async (assetId: string) => opfsEntries.get(assetId),
      put: async (descriptor: { readonly assetId: string }, file: Blob) => {
        opfsEntries.set(descriptor.assetId, file);
      },
      remove: async (assetId: string) => {
        if (failOpfsRemove) {
          throw new Error('OPFS entry locked');
        }
        opfsEntries.delete(assetId);
      },
    } as never);

    // 1) Direct staged.rollback({ includeCommitted: true }) surfaces { ok: false } without marking rolled-back, and succeeds on retry:
    const staged = await importUnboundAdditionalOriginalToProject({
      projectId: 'proj-r6',
      projectTitle: 'Round 6',
      file: new File(['123456789012'], 'RetryCleanup.mp4', { type: 'video/mp4' }),
      sourceAsset,
      descriptor: sourceAsset.descriptor,
      desktopBridge: nativeBridge,
      client: {
        ensureProject: vi.fn(),
        registerAsset: vi.fn(),
        uploadAssetOriginal: vi.fn(),
      },
      originalAssetCache: opfsCachePromise,
      stillWanted: () => true,
    });
    expect(staged).toBeDefined();
    await staged!.commit();
    expect(opfsEntries.size).toBe(1);

    failNativeAbort = true;
    failOpfsRemove = true;
    await expect(staged!.rollback({ includeCommitted: true })).rejects.toThrow(
      'Project import media cleanup is incomplete',
    );
    expect(abortPayloads).toHaveLength(1);
    expect(abortPayloads[0]).toMatchObject({ rollbackCommitted: true });
    expect(opfsEntries.size).toBe(1);

    // Second attempt: native abort succeeds while OPFS remove still fails -> native abort is not re-sent on 3rd retry:
    failNativeAbort = false;
    await expect(staged!.rollback()).rejects.toThrow('OPFS entry locked');
    expect(abortPayloads).toHaveLength(2);
    expect(abortPayloads[1]).toMatchObject({ rollbackCommitted: true });
    expect(opfsEntries.size).toBe(1);

    // Third attempt: OPFS remove clears -> rollback completes and subsequent calls become idempotent no-ops:
    failOpfsRemove = false;
    await expect(staged!.rollback()).resolves.toBeUndefined();
    expect(opfsEntries.size).toBe(0);
    await expect(staged!.rollback()).resolves.toBeUndefined();
    expect(abortPayloads).toHaveLength(2);

    // 2) Controller cancellation mid-staging does NOT suppress incomplete native cleanup; it rejects to the caller and retries via retryPendingCleanups():
    const harness = createControllerTestHarness({ folderBound: false });
    let releaseFinish!: () => void;
    let enteredFinish = false;
    failNativeAbort = true;
    abortPayloads.length = 0;

    const gatingBridge = {
      ...nativeBridge,
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.media.project.import.asset.finish') {
          enteredFinish = true;
          await new Promise<void>((resolve) => {
            releaseFinish = resolve;
          });
        }
        return nativeBridge.invoke(channel, payload);
      }),
    };

    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      getDesktopBridge: () => gatingBridge,
      getOriginalAssetCache: () => opfsCachePromise,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
      readWitnessedOriginal: async () =>
        new File(['123456789012'], 'RetryCleanup.mp4', { type: 'video/mp4' }),
      describeMediaFile: async () => ({
        mimeType: 'video/mp4',
        durationUs: 4 * SECOND_US,
        width: 1280,
        height: 720,
      }),
    });

    const cancelledResolve = controller.resolve({
      witness: 'additional-witness',
      asset: sourceAsset,
      isAdditional: true,
    });
    await vi.waitFor(() => {
      expect(enteredFinish).toBe(true);
    });
    expect(controller.cancelActive()).toBe(true);
    releaseFinish();

    await expect(cancelledResolve).rejects.toBeInstanceOf(IncompleteImportCleanupError);
    expect(abortPayloads).toHaveLength(1);

    // Retrying while still blocked rejects; once unblocked, retryPendingCleanups() finishes cleanup:
    await expect(controller.retryPendingCleanups()).rejects.toThrow(
      'Project import media cleanup is incomplete',
    );
    expect(abortPayloads).toHaveLength(2);

    failNativeAbort = false;
    await expect(controller.retryPendingCleanups()).resolves.toBeUndefined();
    expect(abortPayloads).toHaveLength(3);
  });

  it('hands off pending native abort + OPFS cache.remove cleanups across controller destruction on project switch via shared cleanupRegistry (Round 7 #6)', async () => {
    const sourceAsset: BrowserAsset = {
      id: `joylib-${BADGE_SHA256}`,
      projectId: '',
      kind: 'video',
      displayName: 'ProjectSwitchCleanup.mp4',
      sha256: BADGE_SHA256,
      bytes: 12,
      descriptor: {
        mimeType: 'video/mp4',
        durationUs: 4 * SECOND_US,
        width: 1280,
        height: 720,
      },
      createdAt: 42,
      cloudBacked: false,
    };

    let failNativeAbort = true;
    let failOpfsRemove = true;
    const abortPayloads: Record<string, unknown>[] = [];
    let activeFinishRelease: (() => void) | undefined;
    let enteredFinish = false;

    const nativeBridge = {
      channels: [
        'desktop.media.project.import.asset.begin',
        'desktop.media.project.import.asset.chunk',
        'desktop.media.project.import.asset.finish',
        'desktop.media.project.import.commit',
        'desktop.media.project.import.abort',
      ],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.media.project.import.asset.begin') {
          if (payload?.['action'] === 'probe-committed') return { available: false };
          return { assetId: payload?.['id'] };
        }
        if (channel === 'desktop.media.project.import.asset.chunk') {
          return { assetId: payload?.['assetId'] };
        }
        if (channel === 'desktop.media.project.import.asset.finish') {
          enteredFinish = true;
          await new Promise<void>((resolve) => {
            activeFinishRelease = resolve;
          });
          return { assetId: payload?.['assetId'] };
        }
        if (channel === 'desktop.media.project.import.commit') {
          return { committed: true };
        }
        if (channel === 'desktop.media.project.import.abort') {
          abortPayloads.push(payload ?? {});
          if (failNativeAbort) {
            return { ok: false, error: 'Project import media cleanup is incomplete' };
          }
          return { aborted: true };
        }
        return undefined;
      }),
    };

    const opfsEntries = new Map<string, Blob>();
    const opfsCachePromise = Promise.resolve({
      isAvailable: () => true,
      get: async (assetId: string) => opfsEntries.get(assetId),
      put: async (descriptor: { readonly assetId: string }, file: Blob) => {
        opfsEntries.set(descriptor.assetId, file);
      },
      remove: async (assetId: string) => {
        if (failOpfsRemove) {
          throw new Error('OPFS entry locked during project switch');
        }
        opfsEntries.delete(assetId);
      },
    } as never);

    const sharedRegistry = createPendingImportCleanupRegistry();
    const projectAHarness = createControllerTestHarness({ folderBound: false });
    const controllerA = createLibraryFolderPlacementController(
      {
        ...projectAHarness.baseHost,
        getProjectId: () => 'project-a',
        getControlPlaneProject: () => ({
          controlPlaneProjectId: 'project-a',
          title: 'Project A',
        }),
        getDesktopBridge: () => nativeBridge,
        getOriginalAssetCache: () => opfsCachePromise,
        inspectFolderImport: async () => ({ kind: 'unbound' }),
        readWitnessedOriginal: async () =>
          new File(['123456789012'], 'ProjectSwitchCleanup.mp4', { type: 'video/mp4' }),
        describeMediaFile: async () => ({
          mimeType: 'video/mp4',
          durationUs: 4 * SECOND_US,
          width: 1280,
          height: 720,
        }),
      },
      { cleanupRegistry: sharedRegistry },
    );

    // Stage in Project A through OPFS put, then fail commitInQueue while both native abort and OPFS remove fail:
    const failedInProjectA = controllerA.resolve(
      {
        witness: 'additional-witness',
        asset: sourceAsset,
        isAdditional: true,
      },
      {
        commitInQueue: async () => {
          throw new Error('Placement aborted before project switch');
        },
      },
    );
    await vi.waitFor(() => {
      expect(enteredFinish).toBe(true);
    });
    activeFinishRelease?.();

    await expect(failedInProjectA).rejects.toBeInstanceOf(IncompleteImportCleanupError);
    expect(sharedRegistry.size()).toBe(1);
    expect(abortPayloads).toHaveLength(1);
    expect(opfsEntries.size).toBe(1);

    // Unmount Project A's controller and construct Project B's controller sharing sharedRegistry:
    controllerA.invalidate();
    const projectBHarness = createControllerTestHarness({ folderBound: false });
    const controllerB = createLibraryFolderPlacementController(
      {
        ...projectBHarness.baseHost,
        getProjectId: () => 'project-b',
        getControlPlaneProject: () => ({
          controlPlaneProjectId: 'project-b',
          title: 'Project B',
        }),
        getDesktopBridge: () => nativeBridge,
        getOriginalAssetCache: () => opfsCachePromise,
        inspectFolderImport: async () => ({ kind: 'unbound' }),
      },
      { cleanupRegistry: sharedRegistry },
    );

    // Faults clear after switching to Project B -> Project B drains Project A's pending native abort + OPFS remove:
    failNativeAbort = false;
    failOpfsRemove = false;
    await expect(controllerB.retryPendingCleanups()).resolves.toBeUndefined();
    expect(sharedRegistry.size()).toBe(0);
    expect(abortPayloads).toHaveLength(2);
    expect(opfsEntries.size).toBe(0);
  });

  it('rejects an equal-length corrupted OPFS copy during unbound Additional reuse and re-imports verified bytes (Round 8 #5)', async () => {
    const validBytes = new TextEncoder().encode('verified-opfs-additional-bytes');
    const validSha = createHash('sha256').update(validBytes).digest('hex');
    const corruptSameLengthBytes = new Uint8Array(validBytes);
    corruptSameLengthBytes[0] = corruptSameLengthBytes[0]! ^ 0xff;
    expect(corruptSameLengthBytes.byteLength).toBe(validBytes.byteLength);

    const sourceAsset: BrowserAsset = {
      id: `joylib-${validSha}`,
      projectId: '',
      kind: 'video',
      displayName: 'DigestChecked.mp4',
      sha256: validSha,
      bytes: validBytes.byteLength,
      descriptor: { mimeType: 'video/mp4', durationUs: 3 * SECOND_US },
      createdAt: 990,
      cloudBacked: false,
    };

    const opfsEntries = new Map<string, Blob>();
    const committedNativeIds = new Set<string>(['asset-corrupt-opfs-copy']);
    opfsEntries.set(
      'asset-corrupt-opfs-copy',
      new Blob([corruptSameLengthBytes], { type: 'video/mp4' }),
    );

    const nativeBridge = {
      channels: [
        'desktop.media.project.import.asset.begin',
        'desktop.media.project.import.asset.chunk',
        'desktop.media.project.import.asset.finish',
        'desktop.media.project.import.commit',
        'desktop.media.project.import.abort',
      ],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.media.project.import.asset.begin') {
          if (payload?.['action'] === 'probe-committed') {
            return { available: committedNativeIds.has(String(payload['assetId'] ?? '')) };
          }
          const id = String(payload?.['id'] ?? '');
          return { assetId: id };
        }
        if (
          channel === 'desktop.media.project.import.asset.chunk' ||
          channel === 'desktop.media.project.import.asset.finish'
        ) {
          return { assetId: payload?.['assetId'] };
        }
        if (channel === 'desktop.media.project.import.commit') {
          return { committed: true };
        }
        if (channel === 'desktop.media.project.import.abort') {
          return { aborted: true };
        }
        return undefined;
      }),
    };

    const opfsCachePromise = Promise.resolve({
      isAvailable: () => true,
      get: async (assetId: string) => opfsEntries.get(assetId),
      put: async (descriptor: { readonly assetId: string }, file: Blob) => {
        opfsEntries.set(descriptor.assetId, file);
      },
      remove: async (assetId: string) => {
        opfsEntries.delete(assetId);
      },
    } as never);

    const harness = createControllerTestHarness({ folderBound: false });
    harness.session.replaceVisualProject({
      ...harness.session.visualProject,
      assets: {
        'asset-corrupt-opfs-copy': {
          id: 'asset-corrupt-opfs-copy',
          kind: 'video',
          displayName: 'DigestChecked.mp4',
          sha256: validSha,
          bytes: validBytes.byteLength,
          descriptor: { mimeType: 'video/mp4', durationUs: 3 * SECOND_US },
        },
      },
    });

    // Direct helper refuses reuse despite matching byte length + native probe-committed success:
    expect(
      await findReusableUnboundImportedLibraryAsset({
        projectId: 'proj-folder',
        projectAssets: harness.session.visualProject.assets,
        sourceAsset,
        originalAssetCache: opfsCachePromise,
        isDesktopHost: true,
        desktopBridge: nativeBridge,
      }),
    ).toBeUndefined();

    // Controller runs a fresh unbound Additional import and writes digest-verified bytes to OPFS:
    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      getDesktopBridge: () => nativeBridge,
      getOriginalAssetCache: () => opfsCachePromise,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
      readWitnessedOriginal: async () =>
        new File([validBytes], 'DigestChecked.mp4', { type: 'video/mp4' }),
      describeMediaFile: async () => ({
        mimeType: 'video/mp4',
        durationUs: 3 * SECOND_US,
        width: 1280,
        height: 720,
      }),
    });

    const resolution = await controller.resolve(
      { witness: 'additional-witness', asset: sourceAsset, isAdditional: true },
      {
        commitInQueue: async (resolved) => {
          if (resolved.kind !== 'resolved') return;
          await resolved.prepareAttachment?.();
          controller.placeAtCapturedDestination(
            {
              assetId: resolved.asset.id,
              kind: resolved.asset.kind,
              displayName: resolved.asset.displayName,
              sha256: resolved.asset.sha256,
              bytes: resolved.asset.bytes,
              descriptor: resolved.asset.descriptor,
            },
            resolved.fence!,
          );
          resolved.markAttached?.();
        },
      },
    );
    expect(resolution.kind).toBe('resolved');
    if (resolution.kind !== 'resolved') throw new Error('expected resolved');
    expect(resolution.reused).toBeUndefined();
    expect(resolution.asset.id).not.toBe('asset-corrupt-opfs-copy');
    const freshOpfsBlob = opfsEntries.get(resolution.asset.id);
    expect(freshOpfsBlob).toBeDefined();
    expect(await sha256OfBlob(freshOpfsBlob!)).toBe(validSha);
  });

  it('revalidates the Primary root witness on unbound Desktop placement so a Primary root switch fails closed instead of attaching offline joylib-* clips (Round 8 #6)', async () => {
    const primaryBytes = new TextEncoder().encode('primary-root-witnessed-bytes');
    const primarySha = createHash('sha256').update(primaryBytes).digest('hex');
    const primaryAsset: BrowserAsset = {
      id: `joylib-${primarySha}`,
      projectId: 'catalog-global',
      kind: 'image',
      displayName: 'PrimaryHero.png',
      sha256: primarySha,
      bytes: primaryBytes.byteLength,
      descriptor: { mimeType: 'image/png', width: 640, height: 360 },
      createdAt: 1000,
      cloudBacked: false,
    };

    let activePrimaryWitness = 'witness:primary-root-a';
    let activePrimaryAssets: readonly BrowserAsset[] = [primaryAsset];
    let releaseFirstItem!: () => void;
    let enteredFirstItem = false;

    const opfsEntries = new Map<string, Blob>();
    const opfsCachePromise = Promise.resolve({
      isAvailable: () => true,
      get: async (assetId: string) => opfsEntries.get(assetId),
      put: async (descriptor: { readonly assetId: string }, file: Blob) => {
        opfsEntries.set(descriptor.assetId, file);
      },
      remove: async (assetId: string) => {
        opfsEntries.delete(assetId);
      },
    } as never);

    const blockerBytes = new TextEncoder().encode('blocker-bytes');
    const blockerSha = createHash('sha256').update(blockerBytes).digest('hex');
    const blockerAsset: BrowserAsset = {
      ...makeLibraryBadgeAsset(),
      id: `joylib-${blockerSha}`,
      sha256: blockerSha,
      bytes: blockerBytes.byteLength,
    };

    const catalogBridge = {
      channels: ['desktop.asset-library.read-original'],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.asset-library.get-catalog') {
          return {
            libraryRoot:
              activePrimaryWitness === 'witness:primary-root-a' ? 'C:/PrimaryA' : 'D:/PrimaryB',
            libraryWitness: activePrimaryWitness,
            assets: activePrimaryAssets,
          };
        }
        if (channel === 'desktop.asset-library.read-original') {
          if (payload?.['witness'] !== activePrimaryWitness) {
            throw new Error('Library root is unavailable.');
          }
          if (payload?.['assetId'] === blockerAsset.id) {
            return {
              data: blockerBytes,
              sha256: blockerSha,
              kind: 'image',
              mimeType: 'image/png',
            };
          }
          return {
            data: primaryBytes,
            sha256: primarySha,
            kind: 'image',
            mimeType: 'image/png',
          };
        }
        return undefined;
      }),
    };

    const harness = createControllerTestHarness({ folderBound: false });
    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      getDesktopBridge: () => catalogBridge,
      getOriginalAssetCache: () => opfsCachePromise,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
    });

    // Queue a blocking first gesture, then queue both a Timeline drop (toastOnError: true) and an Assets + (toastOnError: false) captured under root A:
    activePrimaryAssets = [blockerAsset, primaryAsset];
    const firstTurn = controller.resolve(
      { witness: 'witness:primary-root-a', asset: blockerAsset },
      {
        commitInQueue: async () => {
          enteredFirstItem = true;
          await new Promise<void>((resolve) => {
            releaseFirstItem = resolve;
          });
        },
      },
    );
    await vi.waitFor(() => {
      expect(enteredFirstItem).toBe(true);
    });

    const queuedDrop = controller.resolve(
      { witness: 'witness:primary-root-a', asset: primaryAsset },
      { toastOnError: true },
    );
    const queuedPlus = controller.resolve(
      { witness: 'witness:primary-root-a', asset: primaryAsset },
      { toastOnError: false },
    );

    // Switch Primary root to root B before the queued gestures execute:
    activePrimaryWitness = 'witness:primary-root-b';
    activePrimaryAssets = [];
    releaseFirstItem();
    await firstTurn;

    expect(await queuedDrop).toEqual({ kind: 'aborted' });
    await expect(queuedPlus).rejects.toThrow(
      'The Media Library changed before PrimaryHero.png could be added; refresh Media and try again.',
    );
    expect(harness.toasts).toContainEqual({
      kind: 'error',
      message:
        'The Media Library changed before PrimaryHero.png could be added; refresh Media and try again.',
    });
    const placedClips = harness.session.timelineProject.compositions[
      harness.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(placedClips).toEqual([]);
  });

  it('verifies > 32 MiB Primary drops via joy-asset:// streaming and re-verifies uncached small Primary drops at prepareAttachment before placement (Round 9 #3 & #4)', async () => {
    // --- Sub-case A: > 32 MiB Primary asset without OPFS copy fails closed when joy-asset:// is unavailable/corrupt, and succeeds when verified ---
    const largeChunk = new Uint8Array(1024 * 1024);
    largeChunk.fill(0x5a);
    const largeChunkCount = 33; // 33 MiB (> 32 MiB MAX_WITNESSED_METADATA_PROBE_BYTES)
    const largeBytesTotal = largeChunk.byteLength * largeChunkCount;
    const largeHash = createHash('sha256');
    for (let i = 0; i < largeChunkCount; i += 1) {
      largeHash.update(largeChunk);
    }
    const largeSha = largeHash.digest('hex');
    const largePrimaryAsset: BrowserAsset = {
      id: `joylib-${largeSha}`,
      projectId: 'catalog-global',
      kind: 'video',
      displayName: 'LargePrimary4K.mp4',
      sha256: largeSha,
      bytes: largeBytesTotal,
      descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000, width: 3840, height: 2160 },
      createdAt: 2000,
      cloudBacked: false,
      relativePath: 'video/LargePrimary4K.mp4',
    };

    const smallBytes = new TextEncoder().encode('round9-small-primary-bytes');
    const smallSha = createHash('sha256').update(smallBytes).digest('hex');
    const smallPrimaryAsset: BrowserAsset = {
      id: `joylib-${smallSha}`,
      projectId: 'catalog-global',
      kind: 'image',
      displayName: 'SmallPrimary.png',
      sha256: smallSha,
      bytes: smallBytes.byteLength,
      descriptor: { mimeType: 'image/png', width: 640, height: 360 },
      createdAt: 2001,
      cloudBacked: false,
      relativePath: 'images/SmallPrimary.png',
    };

    let activeWitness = 'witness:r9-root-a';
    let activeAssets: readonly BrowserAsset[] = [largePrimaryAsset, smallPrimaryAsset];
    let streamMode: '404' | 'corrupt' | 'valid' = '404';
    let failOpfsWrites = false;

    const opfsEntries = new Map<string, Blob>();
    const removeSpy = vi.fn(async (assetId: string) => {
      opfsEntries.delete(assetId);
    });
    const opfsCachePromise = Promise.resolve({
      isAvailable: () => true,
      supportsGuardedWrite: () => true,
      get: async (assetId: string) => opfsEntries.get(assetId),
      put: async (desc: { readonly assetId: string }, file: Blob) => {
        if (failOpfsWrites) throw new Error('QuotaExceededError');
        opfsEntries.set(desc.assetId, file);
      },
      putIfAbsent: async (
        desc: { readonly assetId: string },
        file: Blob,
        opts?: { readonly stillWanted?: () => boolean },
      ) => {
        if (opts?.stillWanted !== undefined && !opts.stillWanted()) return false;
        if (failOpfsWrites) throw new Error('QuotaExceededError');
        if (opfsEntries.has(desc.assetId)) return false;
        opfsEntries.set(desc.assetId, file);
        return true;
      },
      putIfAbsentOrCorrupt: async (
        desc: { readonly assetId: string; readonly bytes: number; readonly sha256: string },
        file: Blob,
        opts?: { readonly stillWanted?: () => boolean },
      ) => {
        if (opts?.stillWanted !== undefined && !opts.stillWanted()) return false;
        if (failOpfsWrites) throw new Error('QuotaExceededError');
        const current = opfsEntries.get(desc.assetId);
        if (
          current !== undefined &&
          current.size === desc.bytes &&
          (await sha256OfBlob(current)) === desc.sha256
        ) {
          return false;
        }
        opfsEntries.set(desc.assetId, file);
        return true;
      },
      putStreamIfAbsentOrCorrupt: async (
        desc: {
          readonly assetId: string;
          readonly bytes: number;
          readonly sha256: string;
          readonly mimeType: string;
        },
        openStream: () => Promise<ReadableStream<Uint8Array>>,
        opts?: { readonly stillWanted?: () => boolean; readonly signal?: AbortSignal },
      ) => {
        const realCache = new OpfsOriginalAssetCache(
          {
            getDirectoryHandle: async () => ({
              getDirectoryHandle: async () => {
                throw new Error('unused');
              },
              getFileHandle: async (name: string, handleOpts?: { readonly create?: boolean }) => {
                const key = name.replace(/\.bin$/u, '');
                if (!opfsEntries.has(key) && !handleOpts?.create) {
                  throw new DOMException('missing', 'NotFoundError');
                }
                return {
                  getFile: async () => {
                    const entry = opfsEntries.get(key);
                    if (entry === undefined) throw new DOMException('missing', 'NotFoundError');
                    return new File([entry], name);
                  },
                  createWritable: async () => {
                    if (failOpfsWrites) throw new Error('QuotaExceededError');
                    const parts: BlobPart[] = [];
                    return {
                      write: async (chunk: Blob | Uint8Array) => {
                        parts.push(chunk instanceof Uint8Array ? new Uint8Array(chunk) : chunk);
                      },
                      close: async () => {
                        opfsEntries.set(key, new Blob(parts, { type: desc.mimeType }));
                      },
                      abort: async () => undefined,
                    };
                  },
                };
              },
              removeEntry: async (name: string) => {
                opfsEntries.delete(name.replace(/\.bin$/u, ''));
              },
            }),
          } as unknown as OpfsDirectoryHandle,
          { request: async (_name, action) => action() },
        );
        return realCache.putStreamIfAbsentOrCorrupt(desc, openStream, opts);
      },
      remove: removeSpy,
    } as never);

    const bridge = {
      channels: ['desktop.asset-library.read-original'],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.asset-library.get-catalog') {
          return {
            libraryRoot: activeWitness === 'witness:r9-root-a' ? 'C:/RootA' : 'D:/RootB',
            libraryWitness: activeWitness,
            assets: activeAssets,
          };
        }
        if (channel === 'desktop.asset-library.read-original') {
          if (payload?.['witness'] !== activeWitness) {
            throw new Error('Library root changed');
          }
          if (payload?.['assetId'] === smallPrimaryAsset.id) {
            return {
              data: smallBytes,
              sha256: smallSha,
              kind: 'image',
              mimeType: 'image/png',
            };
          }
          throw new Error('Oversize original cannot use read-original');
        }
        return undefined;
      }),
    };

    const fetchPrimaryLibraryOriginal = vi.fn(async (url: string) => {
      expect(url).toBe('joy-asset://library/video/LargePrimary4K.mp4');
      if (streamMode === '404') {
        return new Response('Not Found', { status: 404 });
      }
      let emitted = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(streamController) {
          if (emitted >= largeChunkCount) {
            streamController.close();
            return;
          }
          const piece = new Uint8Array(largeChunk);
          if (streamMode === 'corrupt' && emitted === largeChunkCount - 1) {
            piece[0] = piece[0]! ^ 0xff;
          }
          emitted += 1;
          streamController.enqueue(piece);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    });

    const harness = createControllerTestHarness({ folderBound: false });
    const controller = createLibraryFolderPlacementController({
      ...harness.baseHost,
      getDesktopBridge: () => bridge,
      getOriginalAssetCache: () => opfsCachePromise,
      inspectFolderImport: async () => ({ kind: 'unbound' }),
      fetchPrimaryLibraryOriginal,
    });

    // A1) > 32 MiB Primary drop with matching catalog entry and 404 joy-asset:// -> fails closed!
    streamMode = '404';
    expect(
      await controller.resolve(
        { witness: 'witness:r9-root-a', asset: largePrimaryAsset },
        { toastOnError: true },
      ),
    ).toEqual({ kind: 'aborted' });
    expect(fetchPrimaryLibraryOriginal).toHaveBeenCalledTimes(1);

    // A2) > 32 MiB Primary drop with corrupt joy-asset:// stream -> fails closed!
    streamMode = 'corrupt';
    await expect(
      controller.resolve(
        { witness: 'witness:r9-root-a', asset: largePrimaryAsset },
        { toastOnError: false },
      ),
    ).rejects.toThrow(
      'The Media Library changed before LargePrimary4K.mp4 could be added; refresh Media and try again.',
    );
    expect(opfsEntries.has(largePrimaryAsset.id)).toBe(false);

    // A3) > 32 MiB Primary drop with valid joy-asset:// stream -> verifies digest and caches in OPFS:
    streamMode = 'valid';
    const validLargeRes = await controller.resolve(
      { witness: 'witness:r9-root-a', asset: largePrimaryAsset },
      { toastOnError: true },
    );
    expect(validLargeRes.kind).toBe('passthrough');
    expect(opfsEntries.get(largePrimaryAsset.id)?.size).toBe(largeBytesTotal);

    // --- Sub-case B: Small Primary drop where witnessed read succeeds, OPFS cache write fails, and Primary root changes before prepareAttachment() runs ---
    failOpfsWrites = true;
    const uncachedSmallRes = await controller.resolve(
      { witness: 'witness:r9-root-a', asset: smallPrimaryAsset },
      { toastOnError: true },
    );
    expect(uncachedSmallRes.kind).toBe('passthrough');
    if (uncachedSmallRes.kind !== 'passthrough') throw new Error('expected passthrough');
    expect(opfsEntries.has(smallPrimaryAsset.id)).toBe(false);

    // Primary root changes right before Timeline/Monitor commits placement:
    activeWitness = 'witness:r9-root-b';
    activeAssets = [];
    await expect(uncachedSmallRes.prepareAttachment!()).rejects.toThrow(
      'The Media Library changed before SmallPrimary.png could be added; refresh Media and try again.',
    );
    const clipsAfterFailedPrepare = harness.session.timelineProject.compositions[
      harness.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(clipsAfterFailedPrepare).toEqual([]);

    // --- Sub-case C (Round 9 #4): Controller repair never calls cache.remove on an existing entry ---
    activeWitness = 'witness:r9-root-a';
    activeAssets = [smallPrimaryAsset];
    failOpfsWrites = false;
    const corruptSmallBytes = new Uint8Array(smallBytes);
    corruptSmallBytes[0] = corruptSmallBytes[0]! ^ 0xff;
    opfsEntries.set(smallPrimaryAsset.id, new Blob([corruptSmallBytes], { type: 'image/png' }));

    const repairedRes = await controller.resolve(
      { witness: 'witness:r9-root-a', asset: smallPrimaryAsset },
      { toastOnError: true },
    );
    expect(repairedRes.kind).toBe('passthrough');
    expect(removeSpy).not.toHaveBeenCalled();
    expect(await sha256OfBlob(opfsEntries.get(smallPrimaryAsset.id)!)).toBe(smallSha);
  });

  it('streams > 32 MiB Primary drops without full-file Blob buffering or redundant prepareAttachment re-streams, and retries transient settleAttached IPC failures via cleanupRegistry (Round 10 #4 & #7)', async () => {
    // --- Part A (Round 10 #4): 33 MiB Primary drop via controller.resolve(..., { commitInQueue }) constructs 0 33 MiB Blobs and avoids redundant re-streaming ---
    const chunkBytes = 1024 * 1024;
    const chunkCount = 33; // 33 MiB
    const totalBytes = chunkBytes * chunkCount;
    const oneChunk = new Uint8Array(chunkBytes).fill(0x3c);
    const expectedHasher = createHash('sha256');
    for (let i = 0; i < chunkCount; i += 1) {
      expectedHasher.update(oneChunk);
    }
    const largeSha = expectedHasher.digest('hex');
    const largeAsset: BrowserAsset = {
      id: `joylib-${largeSha}`,
      projectId: 'catalog-global',
      kind: 'video',
      displayName: 'CinemaMaster33M.mp4',
      sha256: largeSha,
      bytes: totalBytes,
      descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000, width: 3840, height: 2160 },
      createdAt: 3000,
      cloudBacked: false,
      relativePath: 'video/CinemaMaster33M.mp4',
    };

    let failWritableQuota = false;
    const opfsCommitted = new Map<string, { readonly bytes: number; readonly sha256: string }>();
    const streamingRoot: OpfsDirectoryHandle = {
      getDirectoryHandle: async () => streamingRoot,
      getFileHandle: async (name, opts) => {
        if (!opfsCommitted.has(name) && !opts?.create) {
          throw new DOMException('missing', 'NotFoundError');
        }
        return {
          getFile: async () => {
            throw new DOMException('missing', 'NotFoundError');
          },
          createWritable: async () => {
            if (failWritableQuota) {
              throw new DOMException('Quota exceeded', 'QuotaExceededError');
            }
            const h = createHash('sha256');
            let size = 0;
            return {
              write: async (data: Blob | Uint8Array) => {
                const view =
                  data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
                h.update(view);
                size += view.byteLength;
              },
              close: async () => {
                opfsCommitted.set(name, { bytes: size, sha256: h.digest('hex') });
              },
              abort: async () => undefined,
            };
          },
        };
      },
      removeEntry: async (name) => {
        opfsCommitted.delete(name);
      },
    };
    const realStreamingCache = new OpfsOriginalAssetCache(streamingRoot, {
      request: async (_name, fn) => fn(),
    });

    let totalChunksPulled = 0;
    const fetchCalls: { readonly url: string; readonly range: string | null }[] = [];
    const fetchPrimary = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const range = headers.get('Range');
      fetchCalls.push({ url, range });
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (pulled >= chunkCount) {
            ctrl.close();
            return;
          }
          pulled += 1;
          totalChunksPulled += 1;
          ctrl.enqueue(oneChunk);
        },
      });
      return new Response(stream, { status: range ? 206 : 200 });
    });

    const primaryBridge = {
      channels: ['desktop.asset-library.read-original'],
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'desktop.asset-library.get-catalog') {
          return {
            libraryRoot: 'C:/PrimaryCinema',
            libraryWitness: 'witness:r10-cinema',
            assets: [largeAsset],
          };
        }
        return undefined;
      }),
    };

    const OriginalBlob = globalThis.Blob;
    let maxConstructedBlobBytes = 0;
    const BlobSpy = class extends OriginalBlob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        if (this.size > maxConstructedBlobBytes) {
          maxConstructedBlobBytes = this.size;
        }
      }
    };
    vi.stubGlobal('Blob', BlobSpy);

    try {
      const harness = createControllerTestHarness({ folderBound: false });
      const controller = createLibraryFolderPlacementController({
        ...harness.baseHost,
        getDesktopBridge: () => primaryBridge,
        getOriginalAssetCache: async () => realStreamingCache,
        inspectFolderImport: async () => ({ kind: 'unbound' }),
        fetchPrimaryLibraryOriginal: fetchPrimary,
      });

      // 1) With OPFS writable available: streams 33 chunks once, builds 0 Blobs, and prepareAttachment() inside commitInQueue performs 0 extra network reads:
      const resCached = await controller.resolve(
        { witness: 'witness:r10-cinema', asset: largeAsset },
        {
          toastOnError: true,
          commitInQueue: async (resolved) => {
            expect(resolved.kind).toBe('passthrough');
            await resolved.prepareAttachment?.();
          },
        },
      );
      expect(resCached.kind).toBe('passthrough');
      expect(maxConstructedBlobBytes).toBe(0);
      expect(fetchCalls).toEqual([
        { url: 'joy-asset://library/video/CinemaMaster33M.mp4', range: null },
      ]);
      expect(totalChunksPulled).toBe(chunkCount);
      expect(opfsCommitted.get(`${largeAsset.id}.bin`)).toEqual({
        bytes: totalBytes,
        sha256: largeSha,
      });

      // 2) With OPFS quota failure: streams 33 chunks once to verify, and prepareAttachment() performs ONLY a 1-chunk Range: bytes=0-0 probe (34 chunks total, NOT 66!):
      opfsCommitted.clear();
      failWritableQuota = true;
      fetchCalls.length = 0;
      totalChunksPulled = 0;
      const resUncached = await controller.resolve(
        { witness: 'witness:r10-cinema', asset: largeAsset },
        {
          toastOnError: true,
          commitInQueue: async (resolved) => {
            expect(resolved.kind).toBe('passthrough');
            await resolved.prepareAttachment?.();
          },
        },
      );
      expect(resUncached.kind).toBe('passthrough');
      expect(maxConstructedBlobBytes).toBe(0);
      expect(fetchCalls).toEqual([
        { url: 'joy-asset://library/video/CinemaMaster33M.mp4', range: null },
        { url: 'joy-asset://library/video/CinemaMaster33M.mp4', range: 'bytes=0-0' },
      ]);
      expect(totalChunksPulled).toBeLessThanOrEqual(chunkCount + 2);
    } finally {
      vi.unstubAllGlobals();
    }

    // --- Part B (Round 10 #7): Transient settleAttached IPC { ok: false } registers retry in cleanupRegistry and settles on retryAll() ---
    const addBytes = new TextEncoder().encode('round10-additional-settle-retry-bytes');
    const addSha = createHash('sha256').update(addBytes).digest('hex');
    const additionalAsset: BrowserAsset = {
      id: `joylib-${addSha}`,
      projectId: '',
      kind: 'image',
      displayName: 'SettleRetry.png',
      sha256: addSha,
      bytes: addBytes.byteLength,
      descriptor: { mimeType: 'image/png', width: 320, height: 180 },
      createdAt: 4000,
      cloudBacked: false,
    };

    let failSettleOnce = true;
    const settledImports = new Set<string>();
    const nativeImportBridge = {
      channels: [
        'desktop.media.project.import.asset.begin',
        'desktop.media.project.import.asset.chunk',
        'desktop.media.project.import.asset.finish',
        'desktop.media.project.import.commit',
        'desktop.media.project.import.abort',
      ],
      invoke: vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
        if (channel === 'desktop.media.project.import.asset.begin') {
          if (payload?.['action'] === 'probe-committed') {
            return { ok: true, data: { available: false } };
          }
          return { ok: true, data: { assetId: payload?.['id'] } };
        }
        if (
          channel === 'desktop.media.project.import.asset.chunk' ||
          channel === 'desktop.media.project.import.asset.finish'
        ) {
          return { ok: true, data: { assetId: payload?.['assetId'] } };
        }
        if (channel === 'desktop.media.project.import.commit') {
          const impId = String(payload?.['importId'] ?? '');
          if (payload?.['settleAttached'] === true) {
            if (failSettleOnce) {
              failSettleOnce = false;
              return { ok: false, error: 'Transient IPC settlement timeout' };
            }
            settledImports.add(impId);
            return { ok: true, data: { committed: true, settled: true } };
          }
          return { ok: true, data: { committed: true } };
        }
        if (channel === 'desktop.media.project.import.abort') {
          return { ok: true, data: { aborted: true } };
        }
        return undefined;
      }),
    };

    const cleanupRegistry = createPendingImportCleanupRegistry();
    const settleHarness = createControllerTestHarness({ folderBound: false });
    const settleOpfs = new Map<string, Blob>();
    const settleController = createLibraryFolderPlacementController(
      {
        ...settleHarness.baseHost,
        getDesktopBridge: () => nativeImportBridge,
        getOriginalAssetCache: async () =>
          ({
            isAvailable: () => true,
            supportsGuardedWrite: () => false,
            get: async (id: string) => settleOpfs.get(id),
            put: async (d: { readonly assetId: string }, b: Blob) => {
              settleOpfs.set(d.assetId, b);
            },
            remove: async (id: string) => {
              settleOpfs.delete(id);
            },
          }) as unknown as OpfsOriginalAssetCache,
        inspectFolderImport: async () => ({ kind: 'unbound' }),
        readWitnessedOriginal: async () =>
          new File([addBytes], 'SettleRetry.png', { type: 'image/png' }),
      },
      { cleanupRegistry },
    );

    const resolvedAdditional = await settleController.resolve(
      { witness: 'witness:additional-r10', asset: additionalAsset, isAdditional: true },
      {
        toastOnError: true,
        commitInQueue: async (resolved) => {
          expect(resolved.kind).toBe('resolved');
          if (resolved.kind !== 'resolved') return;
          await resolved.prepareAttachment?.();
          settleController.placeAtCapturedDestination(
            {
              assetId: resolved.asset.id,
              kind: resolved.asset.kind,
              displayName: resolved.asset.displayName,
              sha256: resolved.asset.sha256,
              bytes: resolved.asset.bytes,
              descriptor: resolved.asset.descriptor,
            },
            resolved.fence!,
          );
          resolved.markAttached?.();
        },
      },
    );

    expect(resolvedAdditional.kind).toBe('resolved');
    expect(settledImports.size).toBe(0);
    expect(cleanupRegistry.size()).toBe(1);
    expect(settleHarness.toasts).toContainEqual({
      kind: 'error',
      message: expect.stringContaining('settlement acknowledgement is pending retry'),
    });

    await cleanupRegistry.retryAll({ throwOnFailure: true });
    expect(cleanupRegistry.size()).toBe(0);
    expect(settledImports.size).toBe(1);
  });
});
