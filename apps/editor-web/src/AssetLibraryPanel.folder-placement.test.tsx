// @vitest-environment jsdom
// @vitest-environment-options {"url":"joy-media-app://renderer/"}
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US } from '@joy-media/test-fixtures';
import type { AudioState, CommandTransaction } from '@joy-media/commands';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type Composition,
  type SpikeProject,
} from '@joy-media/project-schema';
import { AssetLibraryPanel } from './AssetLibraryPanel.js';
import type { DroppedImportProgressState } from './DroppedImportProgress.js';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';
import {
  OpfsOriginalAssetCache,
  sha256Hex,
  type OriginalAssetLocks,
} from './opfs-original-asset-cache.js';
import { AudioPanel } from './AudioPanel.js';
import { BrowserControlPlaneClient, type BrowserAsset } from './control-plane-client.js';
import { getDesktopAssetLibraryCatalog } from './desktop-client.js';
import {
  EditorPanelContext,
  type EditorPanelContextValue,
  type GuardedBrowserStorage,
} from './editor-panel-context.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { folderMediaPreview, inspectFolderMediaImport } from './folder-media-preview.js';
import { deriveMissingMedia } from './missing-media.js';
import { MonitorPanel } from './monitor/MonitorPanel.js';
import {
  applyLiveTimelineMediaPlacement,
  commitLiveProjectAudioState,
  createFolderPublicationPersister,
  createImportProgressCoordinator,
  createLibraryFolderPlacementController,
  createPendingImportCleanupRegistry,
  isPlaceableCatalogBrowserAsset,
  LIBRARY_CATALOG_ASSET_ID_PATTERN,
  type ConfirmedLibraryFolderPublication,
  type LibraryFolderPlacementHost,
  type LibraryPlacementDestination,
  type LibraryPlacementResolution,
  type LibraryPlacementSurfaceGuard,
  type PendingImportCleanupRegistry,
} from './owned-library-import.js';
import type { RelinkCache } from './media-relink.js';
import { ProjectOperationLedger } from './project-operation-ledger.js';
import {
  applyTimelineMediaPlacement,
  type TimelineMediaPlacement,
} from './timeline-media-placement.js';
import { ensureClipAudio } from './audio-session.js';
import { audioStateFromProject } from './timeline-presentation.js';
import { TimelinePanel } from './TimelinePanel.js';
import {
  registerEditorPointerDndRoot,
  type EditorPointerDragPayload,
  type EditorPointerDropTarget,
} from './editor-pointer-dnd.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PRIMARY_ROOT = 'C:/Users/Test/joy-media-assets';
const PRIMARY_WITNESS = 'witness:primary-root';
const ADDITIONAL_ROOT = 'D:/Archive/joy-additional-library';
const ADDITIONAL_WITNESS = 'witness:additional-root';

const BADGE_BYTES = 81_937;
const BADGE_RAW_BYTES = new Uint8Array(BADGE_BYTES);
const BADGE_SHA256 = createHash('sha256').update(BADGE_RAW_BYTES).digest('hex');
const PRIMARY_BADGE: BrowserAsset = {
  id: `joylib-${BADGE_SHA256}`,
  projectId: 'catalog-global',
  kind: 'image',
  displayName: '24 Badge',
  sha256: BADGE_SHA256,
  bytes: BADGE_BYTES,
  descriptor: {
    mimeType: 'image/png',
    width: 640,
    height: 360,
  },
  createdAt: 1_700_000_000_000,
  cloudBacked: false,
  relativePath: 'images/24-badge.png',
};

const POSTER_BYTES = 45_120;
const POSTER_RAW_BYTES = new Uint8Array(POSTER_BYTES).fill(0x7f);
const POSTER_SHA256 = createHash('sha256').update(POSTER_RAW_BYTES).digest('hex');
const PRIMARY_POSTER: BrowserAsset = {
  id: `joylib-${POSTER_SHA256}`,
  projectId: 'catalog-global',
  kind: 'image',
  displayName: 'Hero Poster',
  sha256: POSTER_SHA256,
  bytes: POSTER_BYTES,
  descriptor: {
    mimeType: 'image/png',
    width: 1280,
    height: 720,
  },
  createdAt: 1_700_000_000_100,
  cloudBacked: false,
  relativePath: 'images/hero-poster.png',
};

// Real SHA-256 of UTF-8 "abc" (3 bytes), verified by readDesktopLibraryOriginal via WebCrypto.
const ABC_BYTES = new Uint8Array([0x61, 0x62, 0x63]);
const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const ADDITIONAL_VIDEO_NO_DURATION: BrowserAsset = {
  id: `joylib-${ABC_SHA256}`,
  projectId: '',
  kind: 'video',
  displayName: 'B-Roll.mp4',
  sha256: ABC_SHA256,
  bytes: ABC_BYTES.byteLength,
  descriptor: {
    mimeType: 'video/mp4',
  },
  createdAt: 1_700_000_000_200,
  cloudBacked: false,
  relativePath: 'video/b-roll.mp4',
};

const storageBacking = new Map<string, string>();
const storage: GuardedBrowserStorage = {
  getItem: (key: string): string | null => storageBacking.get(key) ?? null,
  setItem: (key: string, value: string): void => {
    storageBacking.set(key, value);
  },
  removeItem: (key: string): void => {
    storageBacking.delete(key);
  },
};

const emptyRelinkCache: RelinkCache = {
  get: async () => undefined,
  put: async () => undefined,
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let restoreBridge: (() => void) | undefined;
let restoreFetch: (() => void) | undefined;
let restorePoints: (() => void) | undefined;
let restoreNavigatorStorage: (() => void) | undefined;
const tempDirs: string[] = [];

class SharedWebLocksFixture implements OriginalAssetLocks {
  private readonly tails = new Map<string, Promise<void>>();

  async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(
      name,
      previous.then(() => held),
    );
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }
}

function installSharedOpfsNavigatorFixture() {
  const files = new Map<string, Blob>();
  const operations: string[] = [];
  let onBeforeClose: ((name: string) => Promise<void>) | undefined;
  const opfsRoot: OpfsDirectoryHandle = {
    getDirectoryHandle: async () => opfsRoot,
    getFileHandle: async (name, options) => {
      operations.push(`${options?.create ? 'create' : 'probe'}:${name}`);
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException('missing', 'NotFoundError');
        files.set(name, new Blob());
      }
      return {
        getFile: async () => {
          const entry = files.get(name);
          if (entry === undefined) throw new DOMException('missing', 'NotFoundError');
          return new File([entry], name);
        },
        createWritable: async () => {
          const stagedChunks: BlobPart[] = [];
          return {
            write: async (data: Blob | Uint8Array) => {
              stagedChunks.push(data instanceof Uint8Array ? new Uint8Array(data) : data);
            },
            close: async () => {
              if (onBeforeClose !== undefined) {
                await onBeforeClose(name);
              }
              files.set(
                name,
                stagedChunks.length === 1 && stagedChunks[0] instanceof Blob
                  ? stagedChunks[0]
                  : new Blob(stagedChunks),
              );
              operations.push(`commit:${name}`);
            },
            abort: async () => {
              operations.push(`abort:${name}`);
            },
          };
        },
      };
    },
    removeEntry: async (name) => {
      operations.push(`remove:${name}`);
      files.delete(name);
    },
  };
  const locks = new SharedWebLocksFixture();
  const priorStorage = Object.getOwnPropertyDescriptor(window.navigator, 'storage');
  const priorLocks = Object.getOwnPropertyDescriptor(window.navigator, 'locks');
  Object.defineProperty(window.navigator, 'storage', {
    value: { getDirectory: async () => opfsRoot },
    configurable: true,
  });
  Object.defineProperty(window.navigator, 'locks', {
    value: locks,
    configurable: true,
  });
  restoreNavigatorStorage = () => {
    if (priorStorage === undefined) Reflect.deleteProperty(window.navigator, 'storage');
    else Object.defineProperty(window.navigator, 'storage', priorStorage);
    if (priorLocks === undefined) Reflect.deleteProperty(window.navigator, 'locks');
    else Object.defineProperty(window.navigator, 'locks', priorLocks);
    restoreNavigatorStorage = undefined;
  };
  return {
    opfsRoot,
    locks,
    files,
    operations,
    createPeerCache: () => new OpfsOriginalAssetCache(opfsRoot, locks),
    setBeforeCloseGate: (fn: ((name: string) => Promise<void>) | undefined) => {
      onBeforeClose = fn;
    },
  };
}

interface DesktopBridgeFixtureOptions {
  readonly primaryAssets?: readonly BrowserAsset[];
  readonly additionalCatalogs?: Readonly<
    Record<string, { readonly witness: string; readonly assets: readonly BrowserAsset[] }>
  >;
  readonly originalBytesByWitness?: Readonly<Record<string, Uint8Array>>;
  readonly folderDisposition?:
    | { readonly kind: 'ready'; readonly revision: string }
    | { readonly kind: 'unbound' | 'unavailable' }
    | (() => Promise<unknown>);
  readonly beforeReadOriginal?: (witness: string, assetId: string) => Promise<void>;
  readonly beforeRegisterAsset?: (payload: Record<string, unknown>) => Promise<void>;
  readonly beforeBeginProjectImportAsset?: (payload: Record<string, unknown>) => Promise<void>;
  readonly beforeFinishProjectImportAsset?: (payload: Record<string, unknown>) => Promise<void>;
  readonly beforeFinalizeImport?: (ticketId: string, asset: BrowserAsset) => Promise<void>;
}

function installFolderProjectDesktopBridge(
  assetsOrOptions: readonly BrowserAsset[] | DesktopBridgeFixtureOptions = [PRIMARY_BADGE],
) {
  const options: DesktopBridgeFixtureOptions = Array.isArray(assetsOrOptions)
    ? { primaryAssets: assetsOrOptions }
    : (assetsOrOptions as DesktopBridgeFixtureOptions);
  const primaryAssets = options.primaryAssets ?? [PRIMARY_BADGE];
  const additionalCatalogs = options.additionalCatalogs ?? {};
  const additionalDirectories = Object.keys(additionalCatalogs);

  const priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  const priorLocation = Object.getOwnPropertyDescriptor(window, 'location');
  Object.defineProperty(window, 'location', {
    value: {
      href: 'joy-media-app://renderer/',
      origin: 'joy-media-app://renderer',
      protocol: 'joy-media-app:',
      host: 'renderer',
      hostname: 'renderer',
      pathname: '/',
      search: '',
      hash: '',
    },
    configurable: true,
  });

  const storedFolderAssets = new Map<
    string,
    { readonly sha256: string; readonly bytes: number; readonly mimeType: string }
  >();
  const registeredAssets = new Map<string, Record<string, unknown>>();
  const stagedProjectImports = new Map<
    string,
    Map<string, { finished: boolean; totalBytes: number }>
  >();
  const committedProjectImportBatches = new Map<string, Set<string>>();
  const committedProjectAssets = new Set<string>();
  const primaryLibraryUploads = new Set<string>();
  const preparedTickets = new Map<string, BrowserAsset>();
  let importCounter = 0;

  const findWitnessedAsset = (witness: unknown, assetId: unknown): BrowserAsset | undefined => {
    if (witness === PRIMARY_WITNESS) {
      return primaryAssets.find((candidate) => candidate.id === assetId);
    }
    for (const catalog of Object.values(additionalCatalogs)) {
      if (catalog.witness === witness) {
        return catalog.assets.find((candidate) => candidate.id === assetId);
      }
    }
    return undefined;
  };

  const invoke = vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
    if (channel === 'desktop.asset-library.get-settings') {
      return { directory: PRIMARY_ROOT, additionalDirectories };
    }
    if (channel === 'desktop.asset-library.get-catalog') {
      const requestedDir = payload?.['directory'];
      if (typeof requestedDir === 'string' && requestedDir !== PRIMARY_ROOT) {
        const extra = additionalCatalogs[requestedDir];
        if (extra === undefined) return undefined;
        return {
          libraryRoot: requestedDir,
          libraryWitness: extra.witness,
          assets: extra.assets,
        };
      }
      return {
        libraryRoot: PRIMARY_ROOT,
        libraryWitness: PRIMARY_WITNESS,
        assets: primaryAssets,
      };
    }
    if (channel === 'desktop.asset-library.read-original') {
      const witness = String(payload?.['witness'] ?? '');
      const assetId = String(payload?.['assetId'] ?? '');
      if (options.beforeReadOriginal !== undefined) {
        await options.beforeReadOriginal(witness, assetId);
      }
      const match = findWitnessedAsset(witness, assetId);
      const rawBytes = options.originalBytesByWitness?.[`${witness}:${assetId}`];
      if (match === undefined || rawBytes === undefined) return undefined;
      return {
        data: rawBytes,
        sha256: match.sha256,
        kind: match.kind,
        mimeType: match.descriptor.mimeType,
      };
    }
    if (channel === 'desktop.media.workers.list') {
      return [];
    }
    if (channel === 'desktop.media.asset.register') {
      if (options.beforeRegisterAsset !== undefined) {
        await options.beforeRegisterAsset(payload ?? {});
      }
      const id = String(payload?.['id'] ?? '');
      registeredAssets.set(id, payload ?? {});
      return { id };
    }
    if (channel === 'desktop.media.asset.upload-original') {
      const assetId = String(payload?.['assetId'] ?? '');
      primaryLibraryUploads.add(assetId);
      return { assetId };
    }
    if (channel === 'desktop.media.project.import.asset.begin') {
      if (payload?.['action'] === 'probe-committed') {
        const assetId = String(payload['assetId'] ?? '');
        const reg = registeredAssets.get(assetId);
        return {
          available:
            committedProjectAssets.has(assetId) &&
            reg !== undefined &&
            reg['sha256'] === payload['sha256'] &&
            reg['bytes'] === payload['bytes'],
        };
      }
      const importId = String(payload?.['importId'] ?? '');
      const id = String(payload?.['id'] ?? '');
      const staged =
        stagedProjectImports.get(importId) ??
        new Map<string, { finished: boolean; totalBytes: number }>();
      staged.set(id, { finished: false, totalBytes: 0 });
      stagedProjectImports.set(importId, staged);
      registeredAssets.set(id, payload ?? {});
      if (options.beforeBeginProjectImportAsset !== undefined) {
        await options.beforeBeginProjectImportAsset(payload ?? {});
      }
      return { assetId: id };
    }
    if (channel === 'desktop.media.project.import.asset.chunk') {
      const importId = String(payload?.['importId'] ?? '');
      const assetId = String(payload?.['assetId'] ?? '');
      const entry = stagedProjectImports.get(importId)?.get(assetId);
      const bytes = payload?.['bytes'];
      if (entry !== undefined && bytes instanceof Uint8Array) {
        entry.totalBytes += bytes.byteLength;
      }
      return { assetId };
    }
    if (channel === 'desktop.media.project.import.asset.finish') {
      const importId = String(payload?.['importId'] ?? '');
      const assetId = String(payload?.['assetId'] ?? '');
      if (options.beforeFinishProjectImportAsset !== undefined) {
        await options.beforeFinishProjectImportAsset(payload ?? {});
      }
      const entry = stagedProjectImports.get(importId)?.get(assetId);
      if (entry !== undefined) {
        entry.finished = true;
      }
      return { assetId };
    }
    if (channel === 'desktop.media.project.import.commit') {
      const importId = String(payload?.['importId'] ?? '');
      const staged = stagedProjectImports.get(importId);
      if (staged !== undefined) {
        committedProjectImportBatches.set(importId, new Set(staged.keys()));
        for (const assetId of staged.keys()) {
          committedProjectAssets.add(assetId);
        }
        stagedProjectImports.delete(importId);
      }
      return { committed: true };
    }
    if (channel === 'desktop.media.project.import.abort') {
      const importId = String(payload?.['importId'] ?? '');
      if (payload?.['rollbackCommitted'] === true) {
        const committedBatch = committedProjectImportBatches.get(importId);
        if (committedBatch !== undefined) {
          for (const assetId of committedBatch) {
            registeredAssets.delete(assetId);
            committedProjectAssets.delete(assetId);
          }
          committedProjectImportBatches.delete(importId);
        }
      }
      const staged = stagedProjectImports.get(importId);
      if (staged !== undefined) {
        for (const assetId of staged.keys()) {
          registeredAssets.delete(assetId);
          committedProjectAssets.delete(assetId);
        }
        stagedProjectImports.delete(importId);
      }
      return { aborted: true };
    }
    if (channel === 'desktop.media.project.folder.import-stream') {
      if (typeof options.folderDisposition === 'function') {
        return await options.folderDisposition();
      }
      return options.folderDisposition ?? { kind: 'ready', revision: 'rev-folder-1' };
    }
    if (
      channel === 'desktop.media.project.folder.import-dropped' &&
      payload?.['action'] === 'prepare-library'
    ) {
      const match = findWitnessedAsset(payload['witness'], payload['assetId']);
      if (match === undefined) return undefined;
      const ticketId = `library-${String(++importCounter).padStart(32, '0')}`;
      preparedTickets.set(ticketId, match);
      return {
        id: ticketId,
        kind: 'local-file',
        mediaKind: match.kind,
        mimeType: match.descriptor.mimeType,
        displayName: match.displayName,
        sourceIndex: 0,
      };
    }
    if (
      channel === 'desktop.media.project.folder.import-dropped' &&
      typeof payload?.['ticketId'] === 'string'
    ) {
      const ticketId = payload['ticketId'];
      const match = preparedTickets.get(ticketId) ?? PRIMARY_BADGE;
      if (options.beforeFinalizeImport !== undefined) {
        await options.beforeFinalizeImport(ticketId, match);
      }
      const suffix = ticketId.slice('library-'.length);
      const id = `folder-import-${suffix}`;
      storedFolderAssets.set(id, {
        sha256: match.sha256,
        bytes: match.bytes,
        mimeType: match.descriptor.mimeType,
      });
      const requestedDescriptor =
        typeof payload['descriptor'] === 'object' && payload['descriptor'] !== null
          ? (payload['descriptor'] as BrowserAsset['descriptor'])
          : undefined;
      return {
        id,
        kind: match.kind,
        displayName: match.displayName,
        sha256: match.sha256,
        bytes: match.bytes,
        descriptor: {
          mimeType: match.descriptor.mimeType,
          ...(requestedDescriptor?.width !== undefined
            ? { width: requestedDescriptor.width }
            : match.descriptor.width === undefined
              ? {}
              : { width: match.descriptor.width }),
          ...(requestedDescriptor?.height !== undefined
            ? { height: requestedDescriptor.height }
            : match.descriptor.height === undefined
              ? {}
              : { height: match.descriptor.height }),
          ...(requestedDescriptor?.durationUs !== undefined
            ? { durationUs: requestedDescriptor.durationUs }
            : match.descriptor.durationUs === undefined
              ? {}
              : { durationUs: match.descriptor.durationUs }),
        },
        deduplicated: false,
        folderRevision: payload['expectedRevision'],
      };
    }
    if (channel === 'desktop.media.project.folder.preview') {
      const assetId = String(payload?.['assetId'] ?? '');
      const stored = storedFolderAssets.get(assetId);
      if (stored === undefined) {
        return {
          kind: 'missing',
          revision: 'rev-folder-1',
          sha256: PRIMARY_BADGE.sha256,
          bytes: PRIMARY_BADGE.bytes,
          mimeType: PRIMARY_BADGE.descriptor.mimeType,
        };
      }
      return {
        kind: 'available',
        sha256: stored.sha256,
        bytes: stored.bytes,
        mimeType: stored.mimeType,
      };
    }
    if (channel === 'desktop.media.dropped-files.revoke') {
      return { revoked: 1 };
    }
    return undefined;
  });

  Object.defineProperty(window, 'joyDesktop', {
    value: {
      channels: [
        'desktop.asset-library.read-original',
        'desktop.media.project.import.asset.begin',
        'desktop.media.project.import.asset.chunk',
        'desktop.media.project.import.asset.finish',
        'desktop.media.project.import.commit',
        'desktop.media.project.import.abort',
        'desktop.media.project.folder.preview',
        'desktop.media.project.folder.preview.release',
        'desktop.media.project.folder.restore-original',
        'desktop.media.project.folder.recovery',
        'desktop.media.project.folder.import-stream',
        'desktop.media.project.folder.import-dropped',
        'desktop.media.dropped-files.revoke',
      ],
      invoke,
    },
    configurable: true,
    writable: true,
  });
  restoreBridge = () => {
    if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
    else Object.defineProperty(window, 'joyDesktop', priorBridge);
    if (priorLocation !== undefined) Object.defineProperty(window, 'location', priorLocation);
    restoreBridge = undefined;
  };
  return {
    invoke,
    storedFolderAssets,
    registeredAssets,
    stagedProjectImports,
    committedProjectAssets,
    primaryLibraryUploads,
    getImportCount: () => importCounter,
  };
}

function createProductionPlacementSetup(options?: {
  readonly timeline?: SpikeProject;
  readonly projectId?: string;
  readonly folderBound?: boolean;
  readonly originalAssetCache?: Promise<OpfsOriginalAssetCache>;
  readonly assets?: typeof INITIAL_EDITOR_PROJECT.assets;
  readonly hostOverrides?: Partial<LibraryFolderPlacementHost>;
}) {
  const projectId = options?.projectId ?? 'project-folder-1';
  const timeline =
    options?.timeline ?? emptySpikeProject({ trackCount: 1, durationUs: 60 * SECOND_US });
  const session = new EditorSession(storage, timeline, {
    ...INITIAL_EDITOR_PROJECT,
    ...(options?.projectId === undefined ? {} : { id: projectId }),
    assets: options?.assets ?? {},
    visualObjects: {},
  });
  const audioStateRef: { current: AudioState } = {
    current: audioStateFromProject(session.visualProject),
  };
  const operationLedger = new ProjectOperationLedger(storage, projectId);
  const persistFolderPublication = createFolderPublicationPersister({
    operationLedger,
    getRevision: () => session.historyCursorSequence,
  });
  const opfsFiles = new Map<string, Blob>();
  const opfsCache = {
    isAvailable: () => true,
    get: async (assetId: string) => opfsFiles.get(assetId),
    put: async (descriptor: { readonly assetId: string }, file: Blob) => {
      opfsFiles.set(descriptor.assetId, file);
    },
    remove: async (assetId: string) => {
      opfsFiles.delete(assetId);
    },
  };
  const effectiveOriginalAssetCache =
    options?.originalAssetCache ?? Promise.resolve(opfsCache as unknown as OpfsOriginalAssetCache);
  const controlPlaneClient = new BrowserControlPlaneClient();
  const publications: {
    readonly publication: ConfirmedLibraryFolderPublication;
    readonly attached: boolean;
  }[] = [];
  const toasts: { readonly message: string; readonly kind: string }[] = [];
  let droppedImportProgress: DroppedImportProgressState | undefined;
  const progressSubscribers = new Set<(next: DroppedImportProgressState | undefined) => void>();
  const setDroppedImportProgress = (next: DroppedImportProgressState | undefined) => {
    droppedImportProgress = next;
    for (const notify of progressSubscribers) {
      notify(droppedImportProgress);
    }
  };
  const progressCoordinator = createImportProgressCoordinator(setDroppedImportProgress);
  let activeDestination: LibraryPlacementDestination = {
    compositionId: session.timelineProject.rootCompositionId,
    instancePath: [],
  };
  let rootPlayheadUs = 0;
  let folderBound = options?.folderBound ?? true;
  let epoch = 1;
  let throwOnPlacement: Error | undefined;

  const dispatchMediaPlacement = (
    placements: readonly TimelineMediaPlacement[],
    transaction: CommandTransaction,
  ) => {
    if (throwOnPlacement !== undefined) {
      throw throwOnPlacement;
    }
    audioStateRef.current = applyTimelineMediaPlacement(
      session,
      audioStateRef.current,
      transaction,
      placements,
    );
  };

  const controller = createLibraryFolderPlacementController({
    isDesktopHost: () => true,
    getDesktopBridge: () => (window as unknown as { joyDesktop?: unknown }).joyDesktop,
    isOwnerCurrent: () => true,
    isFolderBound: () => folderBound,
    getProjectId: () => projectId,
    getControlPlaneProject: () => ({
      controlPlaneProjectId: projectId,
      title: 'Folder Project',
    }),
    getClient: () => controlPlaneClient,
    getOriginalAssetCache: () => effectiveOriginalAssetCache,
    getEpoch: () => epoch,
    getWorkspacePreset: () => 'edit',
    getViewMode: () => 'widescreen',
    getActiveDestination: () => activeDestination,
    getTimelineProject: () => session.timelineProject,
    getVisualProject: () => session.visualProject,
    getMissingAssetIds: () => undefined,
    getRootPlayheadUs: () => rootPlayheadUs,
    isTrackLocked: () => false,
    dispatchMediaPlacement,
    persistPublication: (publication, attached = false) => {
      publications.push({ publication, attached });
      return persistFolderPublication(publication, attached);
    },
    retainImportFailure: (error) => (error instanceof Error ? error.message : String(error)),
    showToast: (message, kind) => {
      toasts.push({ message, kind });
    },
    onProgressStart: (progressController, fileName) => {
      progressCoordinator.startLibraryImport(progressController, fileName);
    },
    onProgressUpdate: (progressController, progress, fileName) => {
      progressCoordinator.updateLibraryImport(progressController, progress, fileName);
    },
    onProgressEnd: (progressController) => {
      progressCoordinator.endLibraryImport(progressController);
    },
    ...options?.hostOverrides,
  });

  const cancelDroppedImport = () => {
    progressCoordinator.cancelActiveBanner(() => controller.cancelActive());
  };

  const resolveHtmlDraggedAsset = async (
    assetId: string,
    surfaceGuard?: LibraryPlacementSurfaceGuard,
    commitInQueue?: (
      resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
    ) => void | Promise<void>,
  ): Promise<LibraryPlacementResolution> => {
    const fence = controller.captureFence(undefined, surfaceGuard);
    if (!fence.isCurrent()) return { kind: 'aborted' };
    const existing = session.visualProject.assets[assetId];
    if (
      existing !== undefined &&
      (existing.kind === 'video' || existing.kind === 'audio' || existing.kind === 'image') &&
      !LIBRARY_CATALOG_ASSET_ID_PATTERN.test(assetId)
    ) {
      const reused: Extract<LibraryPlacementResolution, { kind: 'resolved' }> = {
        kind: 'resolved',
        asset: {
          id: existing.id,
          projectId,
          kind: existing.kind,
          displayName: existing.displayName,
          sha256: existing.sha256 ?? '',
          bytes: existing.bytes ?? 0,
          descriptor: existing.descriptor ?? { mimeType: 'application/octet-stream' },
          createdAt: 0,
          cloudBacked: false,
        },
        reused: true,
        fence,
        markAttached: () => undefined,
      };
      await commitInQueue?.(reused);
      return reused;
    }
    const catalog = await getDesktopAssetLibraryCatalog();
    if (!fence.isCurrent()) return { kind: 'aborted' };
    const match = catalog.assets.find(
      (candidate): candidate is BrowserAsset =>
        isPlaceableCatalogBrowserAsset(candidate) && candidate.id === assetId,
    );
    if (match === undefined || !catalog.libraryWitness) {
      if (folderBound || LIBRARY_CATALOG_ASSET_ID_PATTERN.test(assetId)) {
        toasts.push({
          message:
            'Unable to verify the asset library item. Refresh the Assets panel and try again.',
          kind: 'error',
        });
        return { kind: 'aborted' };
      }
      const disposition = await inspectFolderMediaImport(projectId).catch(() => ({
        kind: 'unavailable' as const,
      }));
      if (!fence.isCurrent()) return { kind: 'aborted' };
      if (disposition.kind !== 'unbound') {
        toasts.push({
          message: 'Unable to verify project folder binding; refresh the project and try again.',
          kind: 'error',
        });
        return { kind: 'aborted' };
      }
      const passthrough: Extract<LibraryPlacementResolution, { kind: 'passthrough' }> = {
        kind: 'passthrough',
        fence,
      };
      await commitInQueue?.(passthrough);
      return passthrough;
    }
    return controller.resolve(
      { witness: catalog.libraryWitness, asset: match },
      {
        toastOnError: true,
        fence,
        ...(commitInQueue === undefined ? {} : { commitInQueue }),
      },
    );
  };

  return {
    projectId,
    session,
    audioStateRef,
    operationLedger,
    opfsCache,
    opfsFiles,
    controller,
    publications,
    toasts,
    dispatchMediaPlacement,
    resolveHtmlDraggedAsset,
    setActiveDestination: (next: LibraryPlacementDestination) => {
      activeDestination = next;
    },
    getActiveDestination: () => activeDestination,
    setRootPlayheadUs: (next: number) => {
      rootPlayheadUs = next;
    },
    setFolderBound: (next: boolean) => {
      folderBound = next;
    },
    bumpEpoch: () => {
      epoch += 1;
      controller.invalidate();
    },
    setThrowOnPlacement: (next: Error | undefined) => {
      throwOnPlacement = next;
    },
    getDroppedImportProgress: () => droppedImportProgress,
    subscribeDroppedImportProgress: (
      listener: (next: DroppedImportProgressState | undefined) => void,
    ) => {
      progressSubscribers.add(listener);
      return () => {
        progressSubscribers.delete(listener);
      };
    },
    cancelDroppedImport,
    startFileImport: progressCoordinator.startFileImport,
    updateFileImport: progressCoordinator.updateFileImport,
    endFileImport: progressCoordinator.endFileImport,
  };
}

function ProductionAssetLibraryHarness({
  setup,
  folderProjectBound,
  onAddToTimeline,
}: {
  readonly setup: ReturnType<typeof createProductionPlacementSetup>;
  readonly folderProjectBound: boolean;
  readonly onAddToTimeline: NonNullable<Parameters<typeof AssetLibraryPanel>[0]['onAddToTimeline']>;
}) {
  const [progress, setProgress] = useState<DroppedImportProgressState | undefined>(() =>
    setup.getDroppedImportProgress(),
  );
  useEffect(() => setup.subscribeDroppedImportProgress(setProgress), [setup]);
  return (
    <AssetLibraryPanel
      projectId="project-folder-1"
      storage={storage}
      folderProjectBound={folderProjectBound}
      {...(progress === undefined ? {} : { droppedImportProgress: progress })}
      onCancelDroppedImport={() => setup.cancelDroppedImport()}
      onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
        setup.controller.resolve(source, {
          toastOnError: false,
          ...(commitInQueue === undefined ? {} : { commitInQueue }),
          ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
        })
      }
      onAddToTimeline={onAddToTimeline}
    />
  );
}

function makeMinimalMonitorContext(
  session: EditorSession,
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void,
): EditorPanelContextValue {
  const noop = () => undefined;
  return {
    storage,
    state: { selectedIds: [], playheadUs: 0, playing: false },
    missingAssetIds: new Set(),
    confirmedMissingAssetIds: new Set(),
    missingReviewRequested: false,
    missingReviewTargetAssetId: undefined,
    onMissingReviewRequestHandled: noop,
    previewVideoFrame: undefined,
    clipFrameCache: new Map(),
    clipFrameTick: 0,
    timelineProject: session.timelineProject,
    visualProject: session.visualProject,
    audioState: audioStateFromProject(session.visualProject),
    controlPlaneProject: {
      visualProjectId: session.visualProject.id,
      controlPlaneProjectId: 'project-folder-1',
      ownerKey: 'local',
      title: 'Folder Project',
      createdAt: 0,
    },
    controlPlaneReady: true,
    loadProjectAssetBlob: async () => undefined,
    stickerTick: 0,
    togglePlayback: noop,
    seek: noop,
    dispatchProject: noop,
    session,
    bumpProjectRevision: noop,
    showToast,
    selectClips: noop,
    toggleSelection: noop,
    clearSelection: noop,
  } as unknown as EditorPanelContextValue;
}

async function flushAsync(turns = 8, macroCycles = 3): Promise<void> {
  for (let cycle = 0; cycle < macroCycles; cycle++) {
    for (let i = 0; i < turns; i++) {
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function pointerEvent(
  type: string,
  clientX: number,
  clientY: number,
  modifiers: { readonly altKey?: boolean; readonly ctrlKey?: boolean } = {},
): PointerEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0,
    altKey: modifiers.altKey ?? false,
    ctrlKey: modifiers.ctrlKey ?? false,
  });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  return event as unknown as PointerEvent;
}

function htmlAssetDropEvent(payload: Record<string, unknown>, clientX = 200): Event {
  const raw = JSON.stringify(payload);
  const event = new MouseEvent('drop', {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY: 20,
  });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types: ['application/x-joy-media-asset'],
      files: [],
      dropEffect: 'copy',
      getData: (type: string) => (type === 'application/x-joy-media-asset' ? raw : ''),
    },
  });
  return event;
}

describe('AssetLibraryPanel folder-bound .joyproj placement & drag-and-drop', () => {
  beforeEach(() => {
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('File', NodeFile);
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const priorFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('No control-plane derivatives in desktop fixture.');
    }) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = priorFetch;
      restoreFetch = undefined;
    };
  });

  afterEach(async () => {
    if (root !== undefined) await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    restorePoints?.();
    restorePoints = undefined;
    restoreBridge?.();
    restoreFetch?.();
    restoreNavigatorStorage?.();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    storageBacking.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('imports a primary Asset Library item into .joyproj on + click, handles rapid concurrent clicks (#7), and reuses verified originals with zero missing media', async () => {
    const bridge = installFolderProjectDesktopBridge([PRIMARY_BADGE, PRIMARY_POSTER]);
    const setup = createProductionPlacementSetup();
    const addToTimeline = vi.fn(
      (
        asset: {
          readonly assetId: string;
          readonly kind: 'image' | 'video' | 'audio';
          readonly displayName: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly descriptor: BrowserAsset['descriptor'];
        },
        fence = setup.controller.captureFence(),
      ) => {
        setup.controller.placeAtCapturedDestination(asset, fence);
      },
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AssetLibraryPanel
          projectId="project-folder-1"
          storage={storage}
          folderProjectBound={true}
          onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
            setup.controller.resolve(source, {
              toastOnError: false,
              ...(commitInQueue === undefined ? {} : { commitInQueue }),
              ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
            })
          }
          onAddToTimeline={addToTimeline}
        />,
      );
      await flushAsync();
    });

    const badgeButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    const posterButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add Hero Poster to timeline"]',
    )!;
    expect(badgeButton).not.toBeNull();
    expect(posterButton).not.toBeNull();

    // A second click of one physical double-click must not enqueue another placement.
    await act(async () =>
      badgeButton.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }),
      ),
    );
    expect(addToTimeline).not.toHaveBeenCalled();
    // Distinct activations still enqueue separately and reuse the verified import.
    await act(async () => {
      badgeButton.click();
      badgeButton.click();
      badgeButton
        .closest('li')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        );
      posterButton.click();
      await flushAsync(14);
    });

    expect(addToTimeline).toHaveBeenCalledTimes(4);
    // 24 Badge imported once (clicks 2 & 3 reused it!) and Hero Poster imported once without aborting 24 Badge!
    expect(bridge.getImportCount()).toBe(2);
    expect(setup.publications.filter((entry) => entry.attached)).toHaveLength(2);

    const badgeFolderId = `folder-import-${'0'.repeat(31)}1`;
    const posterFolderId = `folder-import-${'0'.repeat(31)}2`;

    const placedClips = setup.session.timelineProject.compositions[
      setup.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(placedClips).toHaveLength(4);
    expect(placedClips.map((clip) => ('assetId' in clip ? clip.assetId : undefined))).toEqual([
      badgeFolderId,
      badgeFolderId,
      badgeFolderId,
      posterFolderId,
    ]);

    expect(Object.keys(setup.session.visualProject.assets).sort()).toEqual([
      badgeFolderId,
      posterFolderId,
    ]);
    const missing = await deriveMissingMedia(
      setup.session.visualProject.assets,
      emptyRelinkCache,
      undefined,
      {
        folderProbe: async (record, claims) => {
          const preview = await folderMediaPreview('project-folder-1', record, claims, 'probe');
          return preview.kind === 'stream'
            ? 'unavailable'
            : preview.kind === 'missing'
              ? preview
              : preview.kind;
        },
      },
    );
    expect(missing).toEqual([]);
  });

  it('resolves dragged primary library cards onto TimelinePanel (track drop, Ctrl insert, Alt replace) and Monitor drop surface via production controller', async () => {
    installFolderProjectDesktopBridge();
    const base = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const rootComp = base.compositions[base.rootCompositionId]!;
    const initialTrackId = rootComp.tracks[0]!.id;
    const projectWithExistingClip: SpikeProject = {
      ...base,
      compositions: {
        [base.rootCompositionId]: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [makeVideoClip('existing-clip', 0, 2 * SECOND_US, { assetId: 'old-asset' })],
            },
          ],
        },
      },
    };
    const setup = createProductionPlacementSetup({ timeline: projectWithExistingClip });
    const folderId = `folder-import-${'0'.repeat(31)}1`;

    const placementsLog: {
      readonly placements: readonly TimelineMediaPlacement[];
      readonly transaction: CommandTransaction;
    }[] = [];
    const monitorDrops: {
      readonly assetId: string;
      readonly witness: string | undefined;
    }[] = [];

    container = document.createElement('div');
    document.body.append(container);
    const monitorSurface = document.createElement('div');
    monitorSurface.dataset.editorPointerDndRoot = '';
    monitorSurface.dataset.editorPointerDndTarget = 'monitor';
    container.append(monitorSurface);
    const unregisterMonitor = registerEditorPointerDndRoot(monitorSurface, {
      onMove: () => undefined,
      onDrop: (payload: EditorPointerDragPayload, target: EditorPointerDropTarget) => {
        if (target.kind === 'monitor' && payload.kind === 'media') {
          monitorDrops.push({
            assetId: payload.asset.assetId,
            witness: payload.librarySource?.witness,
          });
        }
      },
    });

    const host = document.createElement('div');
    container.append(host);
    root = createRoot(host);
    const noop = vi.fn();
    const renderPanels = () =>
      root?.render(
        <div>
          <AssetLibraryPanel
            projectId="project-folder-1"
            storage={storage}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
              setup.controller.resolve(source, {
                toastOnError: false,
                ...(commitInQueue === undefined ? {} : { commitInQueue }),
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onAddToTimeline={noop}
          />
          <TimelinePanel
            project={setup.session.timelineProject}
            visualProject={setup.session.visualProject}
            playheadUs={0}
            playing={false}
            selectedIds={[]}
            viewport={{ originUs: 0, pixelsPerSecond: 50 }}
            onViewportChange={noop}
            autoFit={false}
            onAutoFitChange={noop}
            onTogglePlayback={noop}
            onSeek={noop}
            onToggleSelection={noop}
            onClearSelection={noop}
            onDispatch={noop}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={(source, surfaceGuard) =>
              setup.controller.resolve(source, {
                toastOnError: true,
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onMediaPlacement={(placements, transaction) => {
              placementsLog.push({ placements, transaction });
              setup.dispatchMediaPlacement(placements, transaction);
              renderPanels();
            }}
          />
        </div>,
      );

    await act(async () => {
      renderPanels();
      await flushAsync();
    });

    const card = host.querySelector<HTMLElement>('.asset-card')!;
    const getTrackEl = () =>
      host.querySelector<HTMLElement>(
        `[data-editor-pointer-dnd-target="timeline-track"][data-track-id="${initialTrackId}"]`,
      )!;
    const getClipEl = () =>
      host.querySelector<HTMLElement>(
        '[data-editor-pointer-dnd-target="timeline-clip"][data-clip-id="existing-clip"]',
      )!;

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1000,
      top: 0,
      bottom: 60,
      width: 1000,
      height: 60,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    let dropHitElements: Element[] = [getTrackEl()];
    const priorElementsFromPoint = document.elementsFromPoint;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementsFromPoint = () => dropHitElements;
    document.elementFromPoint = () => dropHitElements[0] ?? null;
    restorePoints = () => {
      document.elementsFromPoint = priorElementsFromPoint;
      document.elementFromPoint = priorElementFromPoint;
      unregisterMonitor();
    };

    // 1) Normal track drop at x=250 (5s at 50px/s)
    dropHitElements = [getTrackEl()];
    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 250, 30));
      document.dispatchEvent(pointerEvent('pointerup', 250, 30));
      await flushAsync();
    });

    expect(placementsLog).toHaveLength(1);
    expect(placementsLog[0]!.placements[0]!.asset).toMatchObject({
      id: folderId,
      kind: 'image',
      displayName: '24 Badge',
      sha256: BADGE_SHA256,
      bytes: BADGE_BYTES,
    });
    expect(setup.publications).toEqual([
      { publication: expect.objectContaining({ kind: 'confirmed' }), attached: false },
      { publication: expect.objectContaining({ kind: 'confirmed' }), attached: true },
    ]);

    // 2) Ctrl+Drop insert onto existing-clip (reuses folderId)
    dropHitElements = [getClipEl(), getTrackEl()];
    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 40, 30, { ctrlKey: true }));
      document.dispatchEvent(pointerEvent('pointerup', 40, 30, { ctrlKey: true }));
      await flushAsync();
    });

    expect(placementsLog).toHaveLength(2);
    expect(placementsLog[1]!.placements[0]!.asset.id).toBe(folderId);

    // 3) Alt+Drop clip replace onto existing-clip (which shifted to 5s after Ctrl+Insert)
    dropHitElements = [getClipEl(), getTrackEl()];
    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 40, 30, { altKey: true }));
      document.dispatchEvent(pointerEvent('pointerup', 40, 30, { altKey: true }));
      await flushAsync();
    });

    expect(placementsLog).toHaveLength(3);
    expect(placementsLog[2]!.placements[0]!).toMatchObject({
      clipId: 'existing-clip',
      asset: expect.objectContaining({
        id: folderId,
        sha256: BADGE_SHA256,
        bytes: BADGE_BYTES,
      }),
    });

    // 4) Drag onto Monitor drop target carries witnessed librarySource
    dropHitElements = [monitorSurface];
    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 120, 120));
      document.dispatchEvent(pointerEvent('pointerup', 120, 120));
      await flushAsync();
    });

    expect(monitorDrops).toEqual([
      {
        assetId: PRIMARY_BADGE.id,
        witness: PRIMARY_WITNESS,
      },
    ]);
  });

  it('keeps unbound / passthrough mode direct without rewriting the asset id', async () => {
    installFolderProjectDesktopBridge();
    const priorFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(BADGE_RAW_BYTES, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    ) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = priorFetch;
      restoreFetch = undefined;
    };
    const onAddToTimeline = vi.fn();
    const passthroughResolver = vi.fn(async (): Promise<LibraryPlacementResolution> => ({
      kind: 'passthrough',
    }));

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AssetLibraryPanel
          projectId="catalog-global"
          storage={storage}
          folderProjectBound={false}
          onResolveLibraryAssetForPlacement={passthroughResolver}
          onAddToTimeline={onAddToTimeline}
        />,
      );
      await flushAsync();
    });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    await act(async () => {
      addButton.click();
      await flushAsync();
    });

    expect(passthroughResolver).toHaveBeenCalledOnce();
    expect(onAddToTimeline).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: PRIMARY_BADGE.id,
        sha256: BADGE_SHA256,
        bytes: BADGE_BYTES,
      }),
      undefined,
    );
  });

  it('rejects incompatible track drops upfront without invoking folder library import', async () => {
    const audioAsset: BrowserAsset = {
      ...PRIMARY_BADGE,
      kind: 'audio',
      displayName: 'Stinger.wav',
      descriptor: { mimeType: 'audio/wav', durationUs: 2 * SECOND_US },
    };
    installFolderProjectDesktopBridge([audioAsset]);
    const onResolveLibraryAssetForPlacement = vi.fn(
      async (): Promise<LibraryPlacementResolution> => ({ kind: 'aborted' }),
    );
    const base = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const initialTrackId = base.compositions[base.rootCompositionId]!.tracks[0]!.id;
    const noop = vi.fn();
    const showToast = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <div>
          <AssetLibraryPanel
            projectId="project-folder-1"
            storage={storage}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={onResolveLibraryAssetForPlacement}
            onAddToTimeline={noop}
          />
          <TimelinePanel
            project={base}
            playheadUs={0}
            playing={false}
            selectedIds={[]}
            viewport={{ originUs: 0, pixelsPerSecond: 50 }}
            onViewportChange={noop}
            autoFit={false}
            onAutoFitChange={noop}
            onTogglePlayback={noop}
            onSeek={noop}
            onToggleSelection={noop}
            onClearSelection={noop}
            onDispatch={noop}
            showToast={showToast}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={onResolveLibraryAssetForPlacement}
          />
        </div>,
      );
      await flushAsync();
    });

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="audio"]')?.click();
      await flushAsync();
    });
    const card = container.querySelector<HTMLElement>('.asset-card')!;
    const videoTrackEl = container.querySelector<HTMLElement>(
      `[data-editor-pointer-dnd-target="timeline-track"][data-track-id="${initialTrackId}"]`,
    )!;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => videoTrackEl;
    restorePoints = () => {
      document.elementFromPoint = priorElementFromPoint;
    };

    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 150, 30));
      document.dispatchEvent(pointerEvent('pointerup', 150, 30));
      await flushAsync();
    });

    expect(onResolveLibraryAssetForPlacement).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('Audio media must be dropped on a compatible'),
      'info',
    );
  });

  it('preserves live AudioPanel mixer edits made through the production audioStateRef wrapper while an async Timeline drop import is in flight (#5)', async () => {
    let releaseImport!: () => void;
    installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE],
      beforeFinalizeImport: () =>
        new Promise<void>((resolve) => {
          releaseImport = resolve;
        }),
    });

    const base = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const rootComp = base.compositions[base.rootCompositionId]!;
    const trackId = rootComp.tracks[0]!.id;
    const withExisting: SpikeProject = {
      ...base,
      compositions: {
        [base.rootCompositionId]: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [makeVideoClip('existing-clip', 0, 2 * SECOND_US, { assetId: 'seed-asset' })],
            },
          ],
        },
      },
    };
    const session = new EditorSession(storage, withExisting, {
      ...INITIAL_EDITOR_PROJECT,
      assets: {},
      visualObjects: {},
    });
    const initialAudio = ensureClipAudio(audioStateFromProject(session.visualProject), [
      'existing-clip',
    ]);
    let latestAudioRefSnapshot: AudioState = initialAudio;
    const noop = vi.fn();

    function LiveAudioPlacementHarness() {
      const [audioState, setAudioStateRaw] = useState<AudioState>(initialAudio);
      const [, setRevision] = useState(0);
      const audioStateRef = useRef<AudioState>(audioState);
      audioStateRef.current = audioState;
      latestAudioRefSnapshot = audioStateRef.current;

      const setAudioState = useCallback((next: AudioState) => {
        commitLiveProjectAudioState(session, audioStateRef, next);
        latestAudioRefSnapshot = audioStateRef.current;
        setAudioStateRaw(next);
        setRevision((r) => r + 1);
      }, []);

      const dispatchMediaPlacement = useCallback(
        (placements: readonly TimelineMediaPlacement[], transaction: CommandTransaction) => {
          const nextAudio = applyLiveTimelineMediaPlacement(
            session,
            audioStateRef,
            transaction,
            placements,
          );
          latestAudioRefSnapshot = audioStateRef.current;
          setAudioStateRaw(nextAudio);
          setRevision((r) => r + 1);
        },
        [],
      );

      const controllerRef = useRef<ReturnType<
        typeof createLibraryFolderPlacementController
      > | null>(null);
      if (controllerRef.current === null) {
        controllerRef.current = createLibraryFolderPlacementController({
          isDesktopHost: () => true,
          getDesktopBridge: () => (window as unknown as { joyDesktop?: unknown }).joyDesktop,
          isOwnerCurrent: () => true,
          isFolderBound: () => true,
          getProjectId: () => 'project-folder-1',
          getControlPlaneProject: () => ({
            controlPlaneProjectId: 'project-folder-1',
            title: 'Folder Project',
          }),
          getClient: () => new BrowserControlPlaneClient(),
          getOriginalAssetCache: () => Promise.resolve({} as never),
          getEpoch: () => 1,
          getWorkspacePreset: () => 'edit',
          getViewMode: () => 'widescreen',
          getActiveDestination: () => ({
            compositionId: session.timelineProject.rootCompositionId,
            instancePath: [],
          }),
          getTimelineProject: () => session.timelineProject,
          getVisualProject: () => session.visualProject,
          getMissingAssetIds: () => undefined,
          getRootPlayheadUs: () => 0,
          isTrackLocked: () => false,
          dispatchMediaPlacement: (placements, transaction) =>
            dispatchMediaPlacement(placements, transaction),
          persistPublication: () => true,
          retainImportFailure: (error) => (error instanceof Error ? error.message : String(error)),
          showToast: noop,
        });
      }
      const controller = controllerRef.current;

      return (
        <div>
          <AudioPanel
            clipIds={['existing-clip']}
            trackRows={[
              {
                compositionId: base.rootCompositionId,
                trackId,
                label: 'Voice',
                available: true,
              },
            ]}
            audioState={audioState}
            onAudioChange={(next) => setAudioState(next)}
          />
          <AssetLibraryPanel
            projectId="project-folder-1"
            storage={storage}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
              controller.resolve(source, {
                toastOnError: false,
                ...(commitInQueue === undefined ? {} : { commitInQueue }),
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onAddToTimeline={noop}
          />
          <TimelinePanel
            project={session.timelineProject}
            visualProject={session.visualProject}
            playheadUs={0}
            playing={false}
            selectedIds={[]}
            viewport={{ originUs: 0, pixelsPerSecond: 50 }}
            onViewportChange={noop}
            autoFit={false}
            onAutoFitChange={noop}
            onTogglePlayback={noop}
            onSeek={noop}
            onToggleSelection={noop}
            onClearSelection={noop}
            onDispatch={noop}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={(source, surfaceGuard) =>
              controller.resolve(source, {
                toastOnError: true,
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onMediaPlacement={dispatchMediaPlacement}
          />
        </div>
      );
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<LiveAudioPlacementHarness />);
      await flushAsync();
    });

    const card = container.querySelector<HTMLElement>('.asset-card')!;
    const trackEl = container.querySelector<HTMLElement>(
      `[data-editor-pointer-dnd-target="timeline-track"][data-track-id="${trackId}"]`,
    )!;
    vi.spyOn(trackEl, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1000,
      top: 0,
      bottom: 60,
      width: 1000,
      height: 60,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const priorElementsFromPoint = document.elementsFromPoint;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementsFromPoint = () => [trackEl];
    document.elementFromPoint = () => trackEl;
    restorePoints = () => {
      document.elementsFromPoint = priorElementsFromPoint;
      document.elementFromPoint = priorElementFromPoint;
    };

    // Start the async drop at x=300 (6s):
    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 300, 30));
      document.dispatchEvent(pointerEvent('pointerup', 300, 30));
      await flushAsync();
    });

    // While the import is still pending, drive the real AudioPanel Mix UI directly!
    await act(async () => {
      const mixTabBtn = Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Mix',
      )!;
      expect(mixTabBtn).toBeDefined();
      mixTabBtn.click();
      await flushAsync();
    });
    await act(async () => {
      const muteTrackBtn = container!.querySelector<HTMLButtonElement>(
        '[aria-label="Mute Voice track"]',
      )!;
      expect(muteTrackBtn).not.toBeNull();
      muteTrackBtn.click();
      await flushAsync();
    });

    // Finish the in-flight drop:
    await act(async () => {
      releaseImport();
      await flushAsync();
    });

    // Both the dropped clip AND the live AudioPanel mixer edits survive in audioStateRef & visualProject!
    const clips = session.timelineProject.compositions[base.rootCompositionId]!.tracks[0]!.clips;
    expect(clips).toHaveLength(2);
    expect(latestAudioRefSnapshot.buses).toContainEqual(
      expect.objectContaining({
        mute: true,
        track: { compositionId: base.rootCompositionId, trackId },
      }),
    );
    expect(session.visualProject.audio?.buses).toContainEqual(
      expect.objectContaining({
        mute: true,
        track: { compositionId: base.rootCompositionId, trackId },
      }),
    );
  });

  it('keeps Additional cards non-draggable, handles duplicate SHA256 across roots (#6), probes witnessed Additional video duration (#9), and places at compound-local time (#8)', async () => {
    installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE],
      additionalCatalogs: {
        [ADDITIONAL_ROOT]: {
          witness: ADDITIONAL_WITNESS,
          // Duplicate PRIMARY_BADGE content ID in Additional root + Additional-only video lacking durationUs:
          assets: [PRIMARY_BADGE, ADDITIONAL_VIDEO_NO_DURATION],
        },
      },
      originalBytesByWitness: {
        [`${ADDITIONAL_WITNESS}:${ADDITIONAL_VIDEO_NO_DURATION.id}`]: ABC_BYTES,
      },
    });

    const base = emptySpikeProject({ trackCount: 1, durationUs: 60 * SECOND_US });
    const rootComp = base.compositions[base.rootCompositionId]!;
    const childComp: Composition = {
      ...rootComp,
      id: 'comp-nested-30s',
      name: 'Nested 30s',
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
                  id: 'compound-30s',
                  kind: 'composition',
                  compositionId: 'comp-nested-30s',
                  startUs: 30 * SECOND_US,
                  durationUs: 25 * SECOND_US,
                  childOffsetUs: 0,
                },
              ],
            },
          ],
        },
        'comp-nested-30s': childComp,
      },
    };

    const describeMediaFile = vi.fn(async () => ({
      mimeType: 'video/mp4',
      durationUs: 11 * SECOND_US,
      width: 1920,
      height: 1080,
    }));
    const setup = createProductionPlacementSetup({
      timeline: withCompound,
      hostOverrides: { describeMediaFile },
    });
    // Drill into compound starting at 30s with root playhead at 32s -> local playhead is 2s!
    setup.setActiveDestination({
      compositionId: 'comp-nested-30s',
      instancePath: ['compound-30s'],
    });
    setup.setRootPlayheadUs(32 * SECOND_US);

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const noop = vi.fn();
    await act(async () => {
      root?.render(
        <div>
          <AssetLibraryPanel
            projectId="project-folder-1"
            storage={storage}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
              setup.controller.resolve(source, {
                toastOnError: false,
                ...(commitInQueue === undefined ? {} : { commitInQueue }),
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onAddToTimeline={(asset, fence) =>
              setup.controller.placeAtCapturedDestination(
                asset,
                fence ?? setup.controller.captureFence(),
              )
            }
          />
          <TimelinePanel
            project={setup.session.timelineProject}
            activeCompositionId="comp-nested-30s"
            activeInstancePath={['compound-30s']}
            playheadUs={2 * SECOND_US}
            playing={false}
            selectedIds={[]}
            viewport={{ originUs: 0, pixelsPerSecond: 50 }}
            onViewportChange={noop}
            autoFit={false}
            onAutoFitChange={noop}
            onTogglePlayback={noop}
            onSeek={noop}
            onToggleSelection={noop}
            onClearSelection={noop}
            onDispatch={noop}
            folderProjectBound={false}
            onMediaPlacement={(placements, transaction) =>
              setup.dispatchMediaPlacement(placements, transaction)
            }
          />
        </div>,
      );
      await flushAsync();
    });

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flushAsync();
    });
    const cards = Array.from(container.querySelectorAll<HTMLElement>('.asset-card'));
    const additionalVideoCard = cards.find((el) => el.textContent?.includes('B-Roll.mp4'))!;
    expect(additionalVideoCard).toBeDefined();

    const nestedTrackEl = container.querySelector<HTMLElement>(
      '[data-editor-pointer-dnd-target="timeline-track"][data-track-id="nested-v1"]',
    )!;
    const priorElementsFromPoint = document.elementsFromPoint;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementsFromPoint = () => [nestedTrackEl];
    document.elementFromPoint = () => nestedTrackEl;
    restorePoints = () => {
      document.elementsFromPoint = priorElementsFromPoint;
      document.elementFromPoint = priorElementFromPoint;
    };

    // 1) Dragging an Additional card starts NO drag and places NO offline clip (#6):
    await act(async () => {
      additionalVideoCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 200, 30));
      document.dispatchEvent(pointerEvent('pointerup', 200, 30));
      await flushAsync();
    });
    expect(
      setup.session.timelineProject.compositions['comp-nested-30s']!.tracks[0]!.clips,
    ).toHaveLength(0);

    // 2) Primary + click succeeds even when Additional root has a duplicate joylib-<BADGE_SHA256> (#6):
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')?.click();
      await flushAsync();
    });
    const primaryBadgeAddBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    expect(primaryBadgeAddBtn).not.toBeNull();
    await act(async () => {
      primaryBadgeAddBtn.click();
      await flushAsync();
    });
    await vi.waitFor(
      async () => {
        await act(async () => {
          await flushAsync(4, 1);
        });
        expect(
          setup.session.timelineProject.compositions['comp-nested-30s']!.tracks.flatMap(
            (track) => track.clips,
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );

    // 3) Additional + click on B-Roll.mp4 probes real 11s duration via witness (#9) & places at local 2s (#8):
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flushAsync();
    });
    const additionalVideoAddBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Add B-Roll.mp4 from ${ADDITIONAL_ROOT} to timeline"]`,
    )!;
    expect(additionalVideoAddBtn).not.toBeNull();
    await act(async () => {
      additionalVideoAddBtn.click();
      await flushAsync();
    });
    await vi.waitFor(
      async () => {
        await act(async () => {
          await flushAsync(4, 1);
        });
        expect(describeMediaFile).toHaveBeenCalledOnce();
        expect(
          setup.session.timelineProject.compositions['comp-nested-30s']!.tracks.flatMap(
            (track) => track.clips,
          ),
        ).toHaveLength(2);
      },
      { timeout: 5_000 },
    );

    const nestedClips = setup.session.timelineProject.compositions[
      'comp-nested-30s'
    ]!.tracks.flatMap((track) => track.clips);
    expect(nestedClips).toHaveLength(2);
    for (const clip of nestedClips) {
      expect(clip.startUs).toBe(2 * SECOND_US);
      expect('assetId' in clip ? clip.assetId : '').toMatch(/^folder-import-/u);
    }
    const videoClip = nestedClips.find((clip) => clip.durationUs === 11 * SECOND_US);
    expect(videoClip).toBeDefined();
  });

  it('aborts delayed Alt+Replace and Ctrl+Insert drops cleanly without falling through or marking attached when target clip moves or is deleted (#10)', async () => {
    let releaseImport!: () => void;
    installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE, PRIMARY_POSTER],
      beforeFinalizeImport: () =>
        new Promise<void>((resolve) => {
          releaseImport = resolve;
        }),
    });

    const base = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const rootComp = base.compositions[base.rootCompositionId]!;
    const trackId = rootComp.tracks[0]!.id;
    const initialTimeline: SpikeProject = {
      ...base,
      compositions: {
        [base.rootCompositionId]: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [makeVideoClip('target-clip', 0, 3 * SECOND_US, { assetId: 'orig-asset' })],
            },
          ],
        },
      },
    };

    const setup = createProductionPlacementSetup({ timeline: initialTimeline });
    const showToast = vi.fn();
    const noop = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderWithTimeline = (project: SpikeProject) =>
      root?.render(
        <div>
          <AssetLibraryPanel
            projectId="project-folder-1"
            storage={storage}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
              setup.controller.resolve(source, {
                toastOnError: false,
                ...(commitInQueue === undefined ? {} : { commitInQueue }),
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onAddToTimeline={noop}
          />
          <TimelinePanel
            project={project}
            visualProject={setup.session.visualProject}
            playheadUs={0}
            playing={false}
            selectedIds={[]}
            viewport={{ originUs: 0, pixelsPerSecond: 50 }}
            onViewportChange={noop}
            autoFit={false}
            onAutoFitChange={noop}
            onTogglePlayback={noop}
            onSeek={noop}
            onToggleSelection={noop}
            onClearSelection={noop}
            onDispatch={noop}
            showToast={showToast}
            folderProjectBound={true}
            onResolveLibraryAssetForPlacement={(source, surfaceGuard) =>
              setup.controller.resolve(source, {
                toastOnError: true,
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onMediaPlacement={(placements, transaction) =>
              setup.dispatchMediaPlacement(placements, transaction)
            }
          />
        </div>,
      );

    await act(async () => {
      renderWithTimeline(initialTimeline);
      await flushAsync();
    });

    const cards = container.querySelectorAll<HTMLElement>('.asset-card');
    const badgeCard = cards[0]!;
    const posterCard = cards[1]!;
    const getTrackEl = () =>
      container!.querySelector<HTMLElement>(
        `[data-editor-pointer-dnd-target="timeline-track"][data-track-id="${trackId}"]`,
      )!;
    const getClipEl = () =>
      container!.querySelector<HTMLElement>(
        '[data-editor-pointer-dnd-target="timeline-clip"][data-clip-id="target-clip"]',
      )!;

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1000,
      top: 0,
      bottom: 60,
      width: 1000,
      height: 60,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    let dropHitElements: Element[] = [getClipEl(), getTrackEl()];
    const priorElementsFromPoint = document.elementsFromPoint;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementsFromPoint = () => dropHitElements;
    document.elementFromPoint = () => dropHitElements[0] ?? null;
    restorePoints = () => {
      document.elementsFromPoint = priorElementsFromPoint;
      document.elementFromPoint = priorElementFromPoint;
    };

    // 1) Delayed Alt+Replace: target-clip moves from 0s -> 6s while import is pending
    await act(async () => {
      badgeCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 30, 30, { altKey: true }));
      document.dispatchEvent(pointerEvent('pointerup', 30, 30, { altKey: true }));
      await flushAsync();
    });

    const movedTimeline: SpikeProject = {
      ...base,
      compositions: {
        [base.rootCompositionId]: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [
                makeVideoClip('target-clip', 6 * SECOND_US, 3 * SECOND_US, {
                  assetId: 'orig-asset',
                }),
              ],
            },
          ],
        },
      },
    };
    await act(async () => {
      renderWithTimeline(movedTimeline);
      await flushAsync();
    });
    await act(async () => {
      releaseImport();
      await flushAsync();
    });

    expect(showToast).toHaveBeenCalledWith(
      'The target clip changed before media replacement could finish.',
      'info',
    );
    // Zero edits applied to session, and receipt remains not-attached!
    expect(
      setup.session.timelineProject.compositions[base.rootCompositionId]!.tracks[0]!.clips,
    ).toEqual([makeVideoClip('target-clip', 0, 3 * SECOND_US, { assetId: 'orig-asset' })]);
    expect(setup.publications.every((entry) => entry.attached === false)).toBe(true);

    // 2) Delayed Ctrl+Insert: target-clip is deleted while import is pending
    dropHitElements = [getClipEl(), getTrackEl()];
    await act(async () => {
      posterCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 30, 30, { ctrlKey: true }));
      document.dispatchEvent(pointerEvent('pointerup', 30, 30, { ctrlKey: true }));
      await flushAsync();
    });

    const deletedTimeline: SpikeProject = {
      ...base,
      compositions: {
        [base.rootCompositionId]: {
          ...rootComp,
          tracks: [{ ...rootComp.tracks[0]!, clips: [] }],
        },
      },
    };
    await act(async () => {
      renderWithTimeline(deletedTimeline);
      await flushAsync();
    });
    await act(async () => {
      releaseImport();
      await flushAsync();
    });

    expect(showToast).toHaveBeenCalledWith(
      'The target clip changed before media insertion could finish.',
      'info',
    );
    expect(setup.publications.every((entry) => entry.attached === false)).toBe(true);
  });

  it('verifies HTML5 application/x-joy-media-asset drops on TimelineEmptyState, runway, and track lane and fails closed when unverified (#11)', async () => {
    installFolderProjectDesktopBridge([PRIMARY_BADGE]);
    const emptyBase = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const setup = createProductionPlacementSetup({ timeline: emptyBase });
    const showToast = vi.fn();
    const noop = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderTimeline = (lockedTracks = false) => {
      const rootComp = setup.session.timelineProject.compositions[emptyBase.rootCompositionId]!;
      const projectForView: SpikeProject = lockedTracks
        ? {
            ...setup.session.timelineProject,
            compositions: {
              [emptyBase.rootCompositionId]: {
                ...rootComp,
                tracks: rootComp.tracks.map((track) => ({ ...track, locked: true })),
              },
            },
          }
        : setup.session.timelineProject;
      root?.render(
        <TimelinePanel
          project={projectForView}
          visualProject={setup.session.visualProject}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 50 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
          showToast={showToast}
          folderProjectBound={true}
          onResolveHtmlDraggedAssetForPlacement={setup.resolveHtmlDraggedAsset}
          onMediaPlacement={(placements, transaction) => {
            setup.dispatchMediaPlacement(placements, transaction);
            renderTimeline(lockedTracks);
          }}
        />,
      );
    };

    await act(async () => {
      renderTimeline(false);
      await flushAsync();
    });

    // Empty timeline renders no empty-state prompt strip; drops go directly onto lanes/runways.
    expect(container.querySelector<HTMLElement>('.timeline-empty-state')).toBeNull();

    // 1) Unknown / unverified joylib-* on track lane fails closed with 0 offline clips:
    const trackLane = container.querySelector<HTMLElement>('.timeline-track .timeline-lane')!;
    expect(trackLane).not.toBeNull();
    vi.spyOn(trackLane, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1000,
      top: 0,
      bottom: 60,
      width: 1000,
      height: 60,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    await act(async () => {
      trackLane.dispatchEvent(
        htmlAssetDropEvent({
          assetId: `joylib-${'f'.repeat(64)}`,
          kind: 'image',
          displayName: 'Unverified.png',
        }),
      );
      await flushAsync();
    });
    expect(
      setup.toasts.some((entry) => entry.message.includes('Unable to verify the asset library')),
    ).toBe(true);
    expect(
      setup.session.timelineProject.compositions[emptyBase.rootCompositionId]!.tracks[0]!.clips,
    ).toHaveLength(0);

    // 2) Verified Primary joylib-* on track lane imports into .joyproj as folder-import-*:
    const folderId = `folder-import-${'0'.repeat(31)}1`;
    await act(async () => {
      trackLane.dispatchEvent(
        htmlAssetDropEvent(
          {
            assetId: PRIMARY_BADGE.id,
            kind: 'image',
            displayName: PRIMARY_BADGE.displayName,
          },
          0,
        ),
      );
      await flushAsync();
    });

    const afterFirstClips =
      setup.session.timelineProject.compositions[emptyBase.rootCompositionId]!.tracks[0]!.clips;
    expect(afterFirstClips).toHaveLength(1);
    expect('assetId' in afterFirstClips[0]! ? afterFirstClips[0]!.assetId : undefined).toBe(
      folderId,
    );

    // 3) Second HTML5 drop on track lane reuses verified folder-import-*:
    await act(async () => {
      trackLane.dispatchEvent(
        htmlAssetDropEvent(
          {
            assetId: PRIMARY_BADGE.id,
            kind: 'image',
            displayName: PRIMARY_BADGE.displayName,
          },
          400,
        ),
      );
      await flushAsync();
    });
    expect(
      setup.session.timelineProject.compositions[emptyBase.rootCompositionId]!.tracks[0]!.clips,
    ).toHaveLength(2);

    // 4) HTML5 drop on visual TimelineRunway creates a new track with verified folder-import-*:
    await act(async () => {
      renderTimeline(true);
      await flushAsync();
    });
    const visualRunway = container.querySelector<HTMLElement>(
      '.timeline-runway[data-track-family="visual"]',
    )!;
    expect(visualRunway).not.toBeNull();
    await act(async () => {
      visualRunway.dispatchEvent(
        htmlAssetDropEvent(
          {
            assetId: PRIMARY_BADGE.id,
            kind: 'image',
            displayName: PRIMARY_BADGE.displayName,
          },
          100,
        ),
      );
      await flushAsync();
    });

    const allPlacedClips = setup.session.timelineProject.compositions[
      emptyBase.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(allPlacedClips).toHaveLength(3);
    for (const clip of allPlacedClips) {
      expect('assetId' in clip ? clip.assetId : undefined).toBe(folderId);
    }
  });

  it('surfaces placement errors with 0 unhandled rejections, leaves receipts not-attached (#12), and clears Monitor/Assets surface guards on unmount (#4)', async () => {
    let releaseSlowImport!: () => void;
    let blockNextImport = false;
    installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE, PRIMARY_POSTER],
      beforeFinalizeImport: async () => {
        if (!blockNextImport) return;
        await new Promise<void>((resolve) => {
          releaseSlowImport = resolve;
        });
      },
    });

    const unhandled: unknown[] = [];
    const onUnhandledWindow = (event: PromiseRejectionEvent) => {
      unhandled.push(event.reason);
    };
    const onUnhandledProcess = (reason: unknown) => {
      unhandled.push(reason);
    };
    window.addEventListener('unhandledrejection', onUnhandledWindow);
    process.on('unhandledRejection', onUnhandledProcess);

    try {
      const base = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
      const trackId = base.compositions[base.rootCompositionId]!.tracks[0]!.id;
      const setup = createProductionPlacementSetup({ timeline: base });
      setup.setThrowOnPlacement(new Error('Disk quota exceeded while writing timeline'));
      const timelineToast = vi.fn();
      const monitorToast = vi.fn();
      const noop = vi.fn();

      const monitorContext = makeMinimalMonitorContext(setup.session, monitorToast);

      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);

      const renderWorkspace = (showMonitor: boolean) =>
        root?.render(
          <EditorPanelContext.Provider value={monitorContext}>
            <div>
              <AssetLibraryPanel
                projectId="project-folder-1"
                storage={storage}
                folderProjectBound={true}
                onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
                  setup.controller.resolve(source, {
                    toastOnError: false,
                    ...(commitInQueue === undefined ? {} : { commitInQueue }),
                    ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                  })
                }
                onAddToTimeline={noop}
              />
              <TimelinePanel
                project={setup.session.timelineProject}
                visualProject={setup.session.visualProject}
                playheadUs={0}
                playing={false}
                selectedIds={[]}
                viewport={{ originUs: 0, pixelsPerSecond: 50 }}
                onViewportChange={noop}
                autoFit={false}
                onAutoFitChange={noop}
                onTogglePlayback={noop}
                onSeek={noop}
                onToggleSelection={noop}
                onClearSelection={noop}
                onDispatch={noop}
                showToast={timelineToast}
                folderProjectBound={true}
                onResolveLibraryAssetForPlacement={(source, surfaceGuard) =>
                  setup.controller.resolve(source, {
                    toastOnError: true,
                    ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                  })
                }
                onMediaPlacement={(placements, transaction) =>
                  setup.dispatchMediaPlacement(placements, transaction)
                }
              />
              {showMonitor && (
                <MonitorPanel
                  onAssetDrop={async (_asset, librarySource, surfaceGuard) => {
                    const fence = setup.controller.captureFence(undefined, surfaceGuard);
                    if (librarySource === undefined) return;
                    await setup.controller.resolve(librarySource, {
                      toastOnError: true,
                      fence,
                      commitInQueue: (resolved) => {
                        if (resolved.kind !== 'resolved') return;
                        setup.controller.placeAtCapturedDestination(
                          {
                            assetId: resolved.asset.id,
                            kind: resolved.asset.kind,
                            displayName: resolved.asset.displayName,
                            sha256: resolved.asset.sha256,
                            bytes: resolved.asset.bytes,
                            descriptor: resolved.asset.descriptor,
                          },
                          resolved.fence ?? fence,
                        );
                        resolved.markAttached?.();
                      },
                    });
                  }}
                />
              )}
            </div>
          </EditorPanelContext.Provider>,
        );

      await act(async () => {
        renderWorkspace(true);
        await flushAsync();
      });

      const cards = container.querySelectorAll<HTMLElement>('.asset-card');
      const badgeCard = cards[0]!;
      const posterCard = cards[1]!;
      const trackEl = container.querySelector<HTMLElement>(
        `[data-editor-pointer-dnd-target="timeline-track"][data-track-id="${trackId}"]`,
      )!;
      const monitorTarget = container.querySelector<HTMLElement>(
        '[data-editor-pointer-dnd-target="monitor"]',
      )!;
      expect(monitorTarget).not.toBeNull();

      let dropHitElements: Element[] = [trackEl];
      const priorElementsFromPoint = document.elementsFromPoint;
      const priorElementFromPoint = document.elementFromPoint;
      document.elementsFromPoint = () => dropHitElements;
      document.elementFromPoint = () => dropHitElements[0] ?? null;
      restorePoints = () => {
        document.elementsFromPoint = priorElementsFromPoint;
        document.elementFromPoint = priorElementFromPoint;
      };

      // 1) TimelinePanel post-publication placement throw -> error toast, not-attached, 0 unhandled rejections:
      await act(async () => {
        badgeCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
        document.dispatchEvent(pointerEvent('pointermove', 200, 30));
        document.dispatchEvent(pointerEvent('pointerup', 200, 30));
        await flushAsync();
      });
      expect(timelineToast).toHaveBeenCalledWith(
        expect.stringContaining('Disk quota exceeded while writing timeline'),
        'error',
      );
      expect(setup.publications).toHaveLength(1);
      expect(setup.publications[0]!.attached).toBe(false);

      // 2) MonitorPanel post-publication placement throw -> error toast, not-attached, 0 unhandled rejections:
      dropHitElements = [monitorTarget];
      await act(async () => {
        posterCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
        document.dispatchEvent(pointerEvent('pointermove', 120, 120));
        document.dispatchEvent(pointerEvent('pointerup', 120, 120));
        await flushAsync();
      });
      expect(monitorToast).toHaveBeenCalledWith(
        expect.stringContaining('Disk quota exceeded while writing timeline'),
        'error',
      );
      expect(setup.publications).toHaveLength(2);
      expect(setup.publications.every((entry) => entry.attached === false)).toBe(true);
      // Verify the REAL ProjectOperationLedger entries persisted via createFolderPublicationPersister stay 'review' / 'not-attached':
      const badgeFolderId = `folder-import-${'0'.repeat(31)}1`;
      const posterFolderId = `folder-import-${'0'.repeat(31)}2`;
      for (const id of [badgeFolderId, posterFolderId]) {
        const ledgerRecord = setup.operationLedger.get(`folder-publication:confirmed:${id}`);
        expect(ledgerRecord).toBeDefined();
        expect(ledgerRecord?.status).toBe('review');
        expect(JSON.parse(ledgerRecord!.resultRef!)).toMatchObject({
          kind: 'confirmed',
          attachment: 'not-attached',
        });
      }
      expect(unhandled).toEqual([]);

      // 3) Unmounting MonitorPanel mid-import releases its surface guard immediately (#4):
      setup.setThrowOnPlacement(undefined);
      setup.session.replaceVisualProject({ ...setup.session.visualProject, assets: {} });
      blockNextImport = true;
      dropHitElements = [monitorTarget];
      await act(async () => {
        badgeCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
        document.dispatchEvent(pointerEvent('pointermove', 120, 120));
        document.dispatchEvent(pointerEvent('pointerup', 120, 120));
        await flushAsync();
      });
      expect(setup.controller.hasActiveImports()).toBe(true);

      await act(async () => {
        renderWorkspace(false);
        await flushAsync();
      });
      expect(setup.controller.hasActiveImports()).toBe(false);

      await act(async () => {
        releaseSlowImport();
        await flushAsync();
      });
      expect(
        setup.session.timelineProject.compositions[base.rootCompositionId]!.tracks[0]!.clips,
      ).toHaveLength(0);
      expect(unhandled).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onUnhandledWindow);
      process.off('unhandledRejection', onUnhandledProcess);
    }
  });

  it('fails closed across AssetLibraryPanel +, MonitorPanel drop, and TimelinePanel pointer + HTML drops when Desktop binding disposition is unavailable or throws (Round 2 #4)', async () => {
    let dispositionMode: 'unavailable' | 'throw' = 'unavailable';
    installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE],
      folderDisposition: async () => {
        if (dispositionMode === 'throw') {
          throw new Error('Desktop folder stream IPC unavailable');
        }
        return { kind: 'unavailable' };
      },
    });

    const base = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const trackId = base.compositions[base.rootCompositionId]!.tracks[0]!.id;
    // folderBound is false (renderer lacks a positive folder-binding flag while Desktop binding is unknown!):
    const setup = createProductionPlacementSetup({ timeline: base, folderBound: false });
    const timelineToast = vi.fn((message: string, kind = 'info') => {
      setup.toasts.push({ message, kind });
    });
    const monitorToast = vi.fn((message: string, kind = 'info') => {
      setup.toasts.push({ message, kind });
    });
    const noop = vi.fn();
    const monitorContext = makeMinimalMonitorContext(setup.session, monitorToast);

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <EditorPanelContext.Provider value={monitorContext}>
          <div>
            <AssetLibraryPanel
              projectId="project-folder-1"
              storage={storage}
              folderProjectBound={false}
              onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
                setup.controller.resolve(source, {
                  toastOnError: false,
                  ...(commitInQueue === undefined ? {} : { commitInQueue }),
                  ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                })
              }
              onAddToTimeline={(asset, fence) =>
                setup.controller.placeAtCapturedDestination(
                  asset,
                  fence ?? setup.controller.captureFence(),
                )
              }
            />
            <TimelinePanel
              project={setup.session.timelineProject}
              visualProject={setup.session.visualProject}
              playheadUs={0}
              playing={false}
              selectedIds={[]}
              viewport={{ originUs: 0, pixelsPerSecond: 50 }}
              onViewportChange={noop}
              autoFit={false}
              onAutoFitChange={noop}
              onTogglePlayback={noop}
              onSeek={noop}
              onToggleSelection={noop}
              onClearSelection={noop}
              onDispatch={noop}
              showToast={timelineToast}
              folderProjectBound={false}
              onResolveLibraryAssetForPlacement={(source, surfaceGuard) =>
                setup.controller.resolve(source, {
                  toastOnError: true,
                  ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                })
              }
              onResolveHtmlDraggedAssetForPlacement={setup.resolveHtmlDraggedAsset}
              onMediaPlacement={(placements, transaction) =>
                setup.dispatchMediaPlacement(placements, transaction)
              }
            />
            <MonitorPanel
              onAssetDrop={async (asset, librarySource, surfaceGuard) => {
                const fence = setup.controller.captureFence(undefined, surfaceGuard);
                if (librarySource !== undefined) {
                  let passthrough = false;
                  const resolution = await setup.controller.resolve(librarySource, {
                    toastOnError: true,
                    fence,
                    commitInQueue: (resolved) => {
                      if (resolved.kind === 'passthrough') {
                        passthrough = true;
                        return;
                      }
                      setup.controller.placeAtCapturedDestination(
                        {
                          assetId: resolved.asset.id,
                          kind: resolved.asset.kind,
                          displayName: resolved.asset.displayName,
                          sha256: resolved.asset.sha256,
                          bytes: resolved.asset.bytes,
                          descriptor: resolved.asset.descriptor,
                        },
                        resolved.fence ?? fence,
                      );
                      resolved.markAttached?.();
                    },
                  });
                  if (resolution.kind === 'aborted') return;
                  if (passthrough || resolution.kind === 'passthrough') {
                    setup.controller.placeAtCapturedDestination(asset, fence);
                  }
                }
              }}
            />
          </div>
        </EditorPanelContext.Provider>,
      );
      await flushAsync();
    });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    const card = container.querySelector<HTMLElement>('.asset-card')!;
    const emptyDropZone = container.querySelector<HTMLElement>('.timeline-track .timeline-lane')!;
    const monitorTarget = container.querySelector<HTMLElement>(
      '[data-editor-pointer-dnd-target="monitor"]',
    )!;
    const trackEl = container.querySelector<HTMLElement>(
      `[data-editor-pointer-dnd-target="timeline-track"][data-track-id="${trackId}"]`,
    )!;
    expect(addButton).not.toBeNull();
    expect(card).not.toBeNull();
    expect(emptyDropZone).not.toBeNull();
    expect(monitorTarget).not.toBeNull();

    let dropHitElements: Element[] = [trackEl];
    const priorElementsFromPoint = document.elementsFromPoint;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementsFromPoint = () => dropHitElements;
    document.elementFromPoint = () => dropHitElements[0] ?? null;
    restorePoints = () => {
      document.elementsFromPoint = priorElementsFromPoint;
      document.elementFromPoint = priorElementFromPoint;
    };

    for (const mode of ['unavailable', 'throw'] as const) {
      dispositionMode = mode;
      setup.toasts.length = 0;

      // 1) AssetLibraryPanel + click:
      await act(async () => {
        addButton.click();
        await flushAsync();
      });
      // 2) MonitorPanel pointer drop:
      dropHitElements = [monitorTarget];
      await act(async () => {
        card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
        document.dispatchEvent(pointerEvent('pointermove', 120, 120));
        document.dispatchEvent(pointerEvent('pointerup', 120, 120));
        await flushAsync();
      });
      // 3) TimelinePanel pointer drop:
      dropHitElements = [trackEl];
      await act(async () => {
        card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
        document.dispatchEvent(pointerEvent('pointermove', 200, 30));
        document.dispatchEvent(pointerEvent('pointerup', 200, 30));
        await flushAsync();
      });
      // 4) TimelinePanel HTML5 drop:
      await act(async () => {
        emptyDropZone.dispatchEvent(
          htmlAssetDropEvent({
            assetId: PRIMARY_BADGE.id,
            kind: 'image',
            displayName: PRIMARY_BADGE.displayName,
          }),
        );
        await flushAsync();
      });

      const errorToasts = setup.toasts.filter((entry) => entry.kind === 'error');
      expect(errorToasts.length).toBeGreaterThanOrEqual(4);
      const placedClips = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips);
      expect(placedClips).toEqual([]);
      expect(Object.keys(setup.session.visualProject.assets)).toEqual([]);
    }
  });

  it('imports Additional Library + in an explicitly unbound Desktop project via control-plane + OPFS cache and cancels cleanly if AssetLibraryPanel unmounts mid-flight (Round 2 #5)', async () => {
    let blockReadOriginal = false;
    let releaseReadOriginal!: () => void;
    let blockBeginImportAsset = false;
    let releaseBeginImportAsset!: () => void;

    const bridge = installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE],
      additionalCatalogs: {
        [ADDITIONAL_ROOT]: {
          witness: ADDITIONAL_WITNESS,
          assets: [ADDITIONAL_VIDEO_NO_DURATION],
        },
      },
      originalBytesByWitness: {
        [`${ADDITIONAL_WITNESS}:${ADDITIONAL_VIDEO_NO_DURATION.id}`]: ABC_BYTES,
      },
      folderDisposition: { kind: 'unbound' },
      beforeReadOriginal: async () => {
        if (!blockReadOriginal) return;
        await new Promise<void>((resolve) => {
          releaseReadOriginal = resolve;
        });
      },
      beforeBeginProjectImportAsset: async () => {
        if (!blockBeginImportAsset) return;
        await new Promise<void>((resolve) => {
          releaseBeginImportAsset = resolve;
        });
      },
    });

    const base = emptySpikeProject({ trackCount: 1, durationUs: 60 * SECOND_US });
    const rootComp = base.compositions[base.rootCompositionId]!;
    const childComp: Composition = {
      ...rootComp,
      id: 'comp-unbound-nested',
      name: 'Unbound Nested',
      tracks: [{ ...rootComp.tracks[0]!, id: 'unbound-nested-v1', clips: [] }],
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
                  id: 'unbound-compound-30s',
                  kind: 'composition',
                  compositionId: 'comp-unbound-nested',
                  startUs: 30 * SECOND_US,
                  durationUs: 25 * SECOND_US,
                  childOffsetUs: 0,
                },
              ],
            },
          ],
        },
        'comp-unbound-nested': childComp,
      },
    };

    const describeMediaFile = vi.fn(async () => ({
      mimeType: 'video/mp4',
      durationUs: 7 * SECOND_US,
      width: 1920,
      height: 1080,
    }));
    const setup = createProductionPlacementSetup({
      timeline: withCompound,
      folderBound: false,
      hostOverrides: { describeMediaFile },
    });
    setup.setActiveDestination({
      compositionId: 'comp-unbound-nested',
      instancePath: ['unbound-compound-30s'],
    });
    setup.setRootPlayheadUs(34 * SECOND_US); // Local time inside compound at 30s -> 4s!

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderAssetsPanel = (mounted: boolean) =>
      root?.render(
        mounted ? (
          <AssetLibraryPanel
            projectId="project-folder-1"
            storage={storage}
            folderProjectBound={false}
            onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
              setup.controller.resolve(source, {
                toastOnError: false,
                ...(commitInQueue === undefined ? {} : { commitInQueue }),
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onAddToTimeline={(asset, fence) =>
              setup.controller.placeAtCapturedDestination(
                asset,
                fence ?? setup.controller.captureFence(),
              )
            }
          />
        ) : (
          <div data-unmounted="true" />
        ),
      );

    await act(async () => {
      renderAssetsPanel(true);
      await flushAsync();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flushAsync();
    });

    // 1) Successful Additional + click in an explicitly 'unbound' Desktop project:
    const getAdditionalAddBtn = () =>
      container!.querySelector<HTMLButtonElement>(
        `button[aria-label="Add B-Roll.mp4 from ${ADDITIONAL_ROOT} to timeline"]`,
      )!;
    expect(getAdditionalAddBtn()).not.toBeNull();

    await act(async () => {
      getAdditionalAddBtn().click();
      await flushAsync(12);
      const deadline = Date.now() + 5_000;
      while (
        setup.session.timelineProject.compositions['comp-unbound-nested']!.tracks[0]!.clips
          .length === 0 &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        await flushAsync(4, 1);
      }
    });

    const nestedClips =
      setup.session.timelineProject.compositions['comp-unbound-nested']!.tracks[0]!.clips;
    expect(nestedClips).toHaveLength(1);
    const importedClip = nestedClips[0]!;
    expect(importedClip.startUs).toBe(4 * SECOND_US);
    expect(importedClip.durationUs).toBe(7 * SECOND_US);
    const placedAssetId = 'assetId' in importedClip ? importedClip.assetId : '';
    expect(placedAssetId).toMatch(/^asset-/u);
    expect(placedAssetId).not.toMatch(/^joylib-/u);
    expect(setup.opfsFiles.has(placedAssetId)).toBe(true);
    expect(bridge.primaryLibraryUploads.size).toBe(0);
    expect(bridge.registeredAssets.has(placedAssetId)).toBe(true);
    expect(bridge.committedProjectAssets.has(placedAssetId)).toBe(true);
    expect(bridge.invoke).toHaveBeenCalledWith(
      'desktop.media.project.import.asset.begin',
      expect.objectContaining({
        id: placedAssetId,
        sha256: ABC_SHA256,
        bytes: ABC_BYTES.byteLength,
      }),
    );
    expect(bridge.invoke).toHaveBeenCalledWith(
      'desktop.media.project.import.commit',
      expect.objectContaining({ importId: expect.any(String) }),
    );
    const missing = await deriveMissingMedia(
      setup.session.visualProject.assets,
      setup.opfsCache,
      undefined,
    );
    expect(missing).toEqual([]);

    // 2) Unmounting AssetLibraryPanel on a fresh project while readDesktopLibraryOriginal is pending cancels with zero placement:
    setup.session.replaceVisualProject({ ...setup.session.visualProject, assets: {} });
    setup.opfsFiles.clear();
    bridge.registeredAssets.clear();
    bridge.committedProjectAssets.clear();
    blockReadOriginal = true;
    await act(async () => {
      getAdditionalAddBtn().click();
      await flushAsync(4);
    });
    expect(setup.controller.hasActiveImports()).toBe(true);
    await act(async () => {
      renderAssetsPanel(false);
      await flushAsync(4);
    });
    expect(setup.controller.hasActiveImports()).toBe(false);
    await act(async () => {
      releaseReadOriginal();
      await flushAsync(8);
    });
    expect(
      setup.session.timelineProject.compositions['comp-unbound-nested']!.tracks[0]!.clips,
    ).toHaveLength(1);
    expect(setup.opfsFiles.size).toBe(0);
    expect(bridge.registeredAssets.size).toBe(0);
    expect(bridge.primaryLibraryUploads.size).toBe(0);

    // 3) Re-mount with a fresh project state and unmount AssetLibraryPanel while transactional asset.begin is pending -> rolls back OPFS & registry:
    setup.session.replaceVisualProject({ ...setup.session.visualProject, assets: {} });
    setup.opfsFiles.clear();
    bridge.registeredAssets.clear();
    bridge.committedProjectAssets.clear();
    blockReadOriginal = false;
    blockBeginImportAsset = true;
    await act(async () => {
      renderAssetsPanel(true);
      await flushAsync();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flushAsync();
    });
    await act(async () => {
      getAdditionalAddBtn().click();
      await flushAsync(8);
    });
    expect(setup.controller.hasActiveImports()).toBe(true);
    await act(async () => {
      renderAssetsPanel(false);
      await flushAsync(4);
    });
    expect(setup.controller.hasActiveImports()).toBe(false);
    expect(setup.opfsFiles.size).toBe(0);
    await act(async () => {
      releaseBeginImportAsset();
      await flushAsync(8);
    });
    expect(
      setup.session.timelineProject.compositions['comp-unbound-nested']!.tracks[0]!.clips,
    ).toHaveLength(1);
    expect(setup.opfsFiles.size).toBe(0);
    expect(bridge.registeredAssets.size).toBe(0);
    expect(bridge.committedProjectAssets.size).toBe(0);
    expect(bridge.primaryLibraryUploads.size).toBe(0);
    expect(bridge.invoke).toHaveBeenCalledWith(
      'desktop.media.project.import.abort',
      expect.objectContaining({ importId: expect.any(String) }),
    );
  });

  it('serializes rapid 3x same-asset + clicks on an unbound Primary asset (passthrough) so all 3 clips land without dropping gestures (Round 2 #6)', async () => {
    installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE],
      folderDisposition: { kind: 'unbound' },
    });
    // Simulate async OPFS/library fetch during passthrough direct catalog placement:
    globalThis.fetch = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(new Uint8Array(BADGE_BYTES), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const setup = createProductionPlacementSetup({ folderBound: false });
    const addToTimeline = vi.fn(
      (
        asset: {
          readonly assetId: string;
          readonly kind: 'image' | 'video' | 'audio';
          readonly displayName: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly descriptor: BrowserAsset['descriptor'];
        },
        fence = setup.controller.captureFence(),
      ) => {
        setup.controller.placeAtCapturedDestination(asset, fence);
      },
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AssetLibraryPanel
          projectId="project-folder-1"
          storage={storage}
          folderProjectBound={false}
          onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
            setup.controller.resolve(source, {
              toastOnError: false,
              ...(commitInQueue === undefined ? {} : { commitInQueue }),
              ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
            })
          }
          onAddToTimeline={addToTimeline}
        />,
      );
      await flushAsync();
    });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    expect(addButton).not.toBeNull();

    // Fire 3 rapid un-awaited clicks on the exact same unbound Primary asset in the same tick:
    await act(async () => {
      addButton.click();
      addButton.click();
      addButton.click();
      await vi.waitFor(() => {
        expect(addToTimeline).toHaveBeenCalledTimes(3);
      });
      await flushAsync(16);
    });

    expect(addToTimeline).toHaveBeenCalledTimes(3);
    const placedClips = setup.session.timelineProject.compositions[
      setup.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(placedClips).toHaveLength(3);
    expect(placedClips.map((clip) => ('assetId' in clip ? clip.assetId : undefined))).toEqual([
      PRIMARY_BADGE.id,
      PRIMARY_BADGE.id,
      PRIMARY_BADGE.id,
    ]);
  });

  it.each([
    'asset',
    'sourceIn',
    'timeRemap',
    'selection',
    'selection-away-and-back',
    'selection-during-attachment',
    'shorter',
    'authored-initial',
    'authored-proof-valid',
    'authored-proof-selection',
    'authored-proof-generation',
    'authored-proof-project',
    'mask-identity',
    'mask-generation',
    'original-generation',
    'replacement-generation',
    'project-switch',
    'project-switch-during-attachment',
    'resolved-replacement-generation',
  ] as const)(
    'refuses delayed Alt+Replace when target %s changes at the same range',
    async (change) => {
      const authoredProof = change.startsWith('authored-proof-');
      const authoredClip = change === 'authored-initial' || authoredProof;
      let releaseProof: (() => void) | undefined;
      const proofCommitted = vi.fn();
      const proof = vi.fn(
        async (
          _track: string,
          _clip: unknown,
          _id: string,
          signal: AbortSignal,
          current: () => boolean,
        ) => {
          await new Promise<void>((resolve) => {
            releaseProof = resolve;
          });
          if (!signal.aborted && current()) proofCommitted();
        },
      );
      const projectSwitch =
        change === 'project-switch' ||
        change === 'project-switch-during-attachment' ||
        change === 'authored-proof-project';
      const resolvedGeneration = change === 'resolved-replacement-generation';
      const resolvedPending =
        resolvedGeneration ||
        change === 'project-switch-during-attachment' ||
        change === 'selection-during-attachment';
      const observeAttachment =
        resolvedPending || change === 'selection-away-and-back' || change === 'original-generation';
      let ownerIsCurrent = true;
      let releaseImport: (() => void) | undefined;
      let releaseAttachment: (() => void) | undefined;
      let resolvedId: string | undefined;
      let pointerDrop: Promise<LibraryPlacementResolution> | undefined;
      const rollbackAttachment = vi.fn();
      const prepareAttachment = vi.fn();
      installFolderProjectDesktopBridge({
        primaryAssets:
          change === 'shorter' || authoredProof
            ? [
                {
                  ...PRIMARY_BADGE,
                  kind: 'video',
                  descriptor: { mimeType: 'video/mp4', durationUs: 3 * SECOND_US },
                },
              ]
            : [PRIMARY_BADGE, PRIMARY_POSTER],
        ...(resolvedPending
          ? {}
          : {
              beforeFinalizeImport: () =>
                new Promise<void>((resolve) => {
                  releaseImport = resolve;
                }),
            }),
      });

      const base = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
      const rootComp = base.compositions[base.rootCompositionId]!;
      const trackId = rootComp.tracks[0]!.id;
      const sourceFrameRate = { num: 30, den: 1 };
      const speedPlacement = createSpeedCurvePlacement(
        {
          version: 1,
          preservePitch: false,
          points: [
            { at: 0, speed: 1, easing: 'linear' },
            { at: 1, speed: 1, easing: 'linear' },
          ],
        },
        { startUs: 0, endUs: 3 * SECOND_US, mediaDurationUs: 3 * SECOND_US, direction: 'forward' },
        3 * SECOND_US,
      );
      const speedEdit = resolveSpeedCurveEdit(speedPlacement, { sourceFrameRate });
      if (!speedEdit.ok) throw new Error(speedEdit.reason);
      const initialTimeline: SpikeProject = {
        ...base,
        compositions: {
          [base.rootCompositionId]: {
            ...rootComp,
            tracks: [
              {
                ...rootComp.tracks[0]!,
                clips: [
                  makeVideoClip('target-clip', 0, (change === 'shorter' ? 5 : 3) * SECOND_US, {
                    assetId: 'orig-asset',
                    sourceInUs: 0,
                    ...(authoredClip
                      ? {
                          timeRemap: speedEdit.remap,
                          speedCurve: {
                            version: 1,
                            placement: speedEdit.placement,
                            effectiveSpeedScale: speedEdit.effectiveSpeedScale,
                            pitchMode: 'follow-rate',
                            assetId: 'orig-asset',
                            kind: 'video',
                            sha256: 'a'.repeat(64),
                            bytes: 42,
                            sourceFrameRate,
                          },
                        }
                      : {}),
                  }),
                ],
              },
            ],
          },
        },
      };

      const setup = createProductionPlacementSetup({
        timeline: initialTimeline,
        ...(authoredClip
          ? {
              assets: {
                'orig-asset': {
                  id: 'orig-asset',
                  kind: 'video' as const,
                  displayName: 'Original',
                  sha256: 'a'.repeat(64),
                  bytes: 42,
                  descriptor: { mimeType: 'video/mp4', durationUs: 3 * SECOND_US },
                },
                ...(authoredProof
                  ? {
                      'saved-replacement': {
                        id: 'saved-replacement',
                        kind: 'video' as const,
                        displayName: 'Replacement',
                        sha256: PRIMARY_BADGE.sha256,
                        bytes: PRIMARY_BADGE.bytes,
                        descriptor: { mimeType: 'video/mp4', durationUs: 3 * SECOND_US },
                      },
                    }
                  : {}),
              },
            }
          : {}),
        ...(projectSwitch ? { hostOverrides: { isOwnerCurrent: () => ownerIsCurrent } } : {}),
      });
      if (change === 'shorter')
        setup.session.replaceVisualProject({
          ...setup.session.visualProject,
          assets: {
            'orig-asset': {
              id: 'orig-asset',
              kind: 'video',
              displayName: 'Original',
              descriptor: { mimeType: 'video/mp4', durationUs: 5 * SECOND_US },
            },
          },
        });
      if (change === 'original-generation')
        setup.session.replaceVisualProject({
          ...setup.session.visualProject,
          assets: {
            'orig-asset': {
              id: 'orig-asset',
              kind: 'video',
              displayName: 'Original',
              sha256: 'a'.repeat(64),
              bytes: 42,
              descriptor: { mimeType: 'video/mp4', durationUs: 10 * SECOND_US },
            },
          },
        });
      const generationCase =
        change === 'mask-identity' ||
        change === 'mask-generation' ||
        change === 'original-generation' ||
        change === 'replacement-generation' ||
        resolvedGeneration;
      if (change === 'mask-identity' || change === 'mask-generation') {
        setup.session.replaceVisualProject({
          ...setup.session.visualProject,
          assets: {
            'orig-asset': {
              id: 'orig-asset',
              kind: 'video',
              displayName: 'Original',
              sha256: 'a'.repeat(64),
              bytes: 42,
              descriptor: { mimeType: 'video/mp4', durationUs: 10 * SECOND_US },
            },
            mask: {
              id: 'mask',
              kind: 'video',
              displayName: 'Mask',
              sha256: 'b'.repeat(64),
              bytes: 42,
              descriptor: { mimeType: 'video/webm', durationUs: 10 * SECOND_US },
            },
          },
          pluginData: {
            ...setup.session.visualProject.pluginData,
            'joy.videoMaskSource': { 'target-clip': 'mask' },
          },
        });
      }
      const scope = setup.session.timelineMediaCacheScope;
      const generationId =
        change === 'replacement-generation'
          ? PRIMARY_BADGE.id
          : change === 'original-generation'
            ? 'orig-asset'
            : 'mask';
      const initialGenerationKey =
        generationCase && !resolvedGeneration ? scope.assetKey(generationId) : undefined;
      const placement = vi.spyOn(setup, 'dispatchMediaPlacement');
      const showToast = vi.fn();
      const noop = vi.fn();

      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);

      const renderWithTimeline = (
        project: SpikeProject,
        selectedIds: readonly string[] = [],
        active = setup,
      ) =>
        root?.render(
          <div>
            <AssetLibraryPanel
              projectId={active.projectId}
              storage={storage}
              folderProjectBound={true}
              onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
                active.controller.resolve(source, {
                  toastOnError: false,
                  ...(commitInQueue === undefined ? {} : { commitInQueue }),
                  ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                })
              }
              onAddToTimeline={noop}
            />
            <EditorPanelContext.Provider
              value={
                generationCase || projectSwitch || authoredProof
                  ? makeMinimalMonitorContext(active.session, showToast)
                  : undefined
              }
            >
              <TimelinePanel
                project={project}
                visualProject={active.session.visualProject}
                playheadUs={0}
                playing={false}
                selectedIds={selectedIds}
                viewport={{ originUs: 0, pixelsPerSecond: 50 }}
                onViewportChange={noop}
                autoFit={false}
                onAutoFitChange={noop}
                onTogglePlayback={noop}
                onSeek={noop}
                onToggleSelection={noop}
                onClearSelection={noop}
                onDispatch={noop}
                showToast={showToast}
                folderProjectBound={true}
                {...(authoredProof ? { onReplaceAuthoredCurveSource: proof } : {})}
                onResolveLibraryAssetForPlacement={(source, surfaceGuard, commitInQueue) => {
                  pointerDrop = active.controller.resolve(source, {
                    toastOnError: true,
                    ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                    ...(commitInQueue !== undefined && (observeAttachment || projectSwitch)
                      ? {
                          commitInQueue: async (resolution) => {
                            if (!observeAttachment || resolution.kind !== 'resolved') {
                              await commitInQueue(resolution);
                              return;
                            }
                            resolvedId = resolution.asset.id;
                            await commitInQueue({
                              ...resolution,
                              prepareAttachment: async () => {
                                prepareAttachment();
                                // Keep the real folder resolution and pause only the pre-attachment await.
                                await resolution.prepareAttachment?.();
                                if (resolvedPending)
                                  await new Promise<void>((resolve) => {
                                    releaseAttachment = resolve;
                                  });
                              },
                              rollbackAttachment: async () => {
                                rollbackAttachment();
                                await resolution.rollbackAttachment?.();
                              },
                            });
                          },
                        }
                      : {}),
                  });
                  return pointerDrop;
                }}
                onMediaPlacement={(placements, transaction) =>
                  active.dispatchMediaPlacement(placements, transaction)
                }
              />
            </EditorPanelContext.Provider>
          </div>,
        );

      await act(async () => {
        renderWithTimeline(initialTimeline);
        await flushAsync();
      });
      if (container.querySelector('.asset-card') === null) {
        await act(async () => {
          container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
          await flushAsync();
        });
      }

      const cards = container.querySelectorAll<HTMLElement>('.asset-card');
      const badgeCard = cards[0]!;
      const getTrackEl = () =>
        container!.querySelector<HTMLElement>(
          `[data-editor-pointer-dnd-target="timeline-track"][data-track-id="${trackId}"]`,
        )!;
      const getClipEl = () =>
        container!.querySelector<HTMLElement>(
          '[data-editor-pointer-dnd-target="timeline-clip"][data-clip-id="target-clip"]',
        )!;

      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        right: 1000,
        top: 0,
        bottom: 60,
        width: 1000,
        height: 60,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);

      const dropHitElements: Element[] = [getClipEl(), getTrackEl()];
      const priorElementsFromPoint = document.elementsFromPoint;
      const priorElementFromPoint = document.elementFromPoint;
      document.elementsFromPoint = () => dropHitElements;
      document.elementFromPoint = () => dropHitElements[0] ?? null;
      restorePoints = () => {
        document.elementsFromPoint = priorElementsFromPoint;
        document.elementFromPoint = priorElementFromPoint;
      };

      const initialRevision = setup.session.projectRevisionId;
      const initialHistory = setup.session.historyEntries;

      // Hold the real library import until the target is edited.
      await act(async () => {
        badgeCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
        document.dispatchEvent(pointerEvent('pointermove', 30, 30, { altKey: true }));
        document.dispatchEvent(pointerEvent('pointerup', 30, 30, { altKey: true }));
        await flushAsync();
      });

      if (change === 'authored-initial') {
        expect(showToast).toHaveBeenCalledWith(
          'Speed curve replacement requires verified saved folder originals.',
          'info',
        );
        expect(pointerDrop).toBeUndefined();
        expect(releaseImport).toBeUndefined();
        expect(placement).not.toHaveBeenCalled();
        expect(setup.session.projectRevisionId).toBe(initialRevision);
        expect(setup.session.historyEntries).toEqual(initialHistory);
        expect(setup.session.timelineProject).toEqual(initialTimeline);
        return;
      }

      if (authoredProof) {
        expect(proof).toHaveBeenCalledOnce();
        expect(proof.mock.calls[0]![2]).toBe('saved-replacement');
        expect(pointerDrop).toBeUndefined();
        expect(releaseProof).toBeTypeOf('function');
        const [, , , signal, current] = proof.mock.calls[0]!;
        expect(current()).toBe(true);
        if (change === 'authored-proof-selection') {
          await act(async () => {
            renderWithTimeline(initialTimeline, ['target-clip']);
            await flushAsync();
          });
          await act(async () => {
            renderWithTimeline(initialTimeline, []);
            await flushAsync();
          });
        } else if (change === 'authored-proof-generation') {
          await act(async () => scope.invalidateAsset('saved-replacement'));
          expect(signal.aborted).toBe(true);
        } else if (change === 'authored-proof-project') {
          const next = createProductionPlacementSetup({
            projectId: 'other-project',
            timeline: { ...emptySpikeProject({ trackCount: 1 }), id: 'other-timeline' },
          });
          await act(async () => {
            renderWithTimeline(next.session.timelineProject, [], next);
            await flushAsync();
          });
        }
        await act(async () => {
          releaseProof?.();
          await flushAsync();
        });
        expect(proofCommitted).toHaveBeenCalledTimes(change === 'authored-proof-valid' ? 1 : 0);
        expect(setup.session.projectRevisionId).toBe(initialRevision);
        expect(setup.session.historyEntries).toEqual(initialHistory);
        expect(placement).not.toHaveBeenCalled();
        return;
      }

      if (resolvedPending) {
        expect(releaseAttachment).toBeTypeOf('function');
        expect(resolvedId).toBe(`folder-import-${'0'.repeat(31)}1`);
        expect(resolvedId).not.toBe(PRIMARY_BADGE.id);
      } else {
        expect(releaseImport).toBeTypeOf('function');
      }
      const next = projectSwitch
        ? createProductionPlacementSetup({
            timeline: { ...initialTimeline, id: 'second-project-timeline' },
            projectId: 'project-folder-2',
          })
        : undefined;
      const nextPlacement =
        next === undefined ? undefined : vi.spyOn(next, 'dispatchMediaPlacement');
      if (next !== undefined) {
        next.session.dispatchTimeline({
          label: 'New project track edit',
          commands: [
            {
              type: 'timeline.renameTrack',
              payload: {
                compositionId: base.rootCompositionId,
                trackId,
                newName: 'New project edit',
              },
            },
          ],
        });
        ownerIsCurrent = false;
        setup.bumpEpoch();
      }
      const timeRemap = {
        version: 2 as const,
        direction: 'forward' as const,
        keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' as const }],
      };
      if (change === 'asset') {
        setup.session.dispatchTimeline({
          label: 'Replace clip media',
          commands: [
            {
              type: 'timeline.setClipAsset',
              payload: {
                compositionId: base.rootCompositionId,
                trackId,
                clipId: 'target-clip',
                assetId: 'newer-user-asset',
              },
            },
          ],
        });
      } else if (change === 'timeRemap') {
        setup.session.dispatchTimeline({
          label: 'Change time remap',
          commands: [
            {
              type: 'timeline.setTimeRemap',
              payload: {
                compositionId: base.rootCompositionId,
                trackId,
                clipId: 'target-clip',
                timeRemap,
              },
            },
          ],
        });
      }
      if (change === 'mask-identity') {
        const visual = setup.session.visualProject;
        setup.session.replaceVisualProject({
          ...visual,
          assets: { ...visual.assets, mask: { ...visual.assets.mask!, sha256: 'c'.repeat(64) } },
        });
      } else if (
        change === 'mask-generation' ||
        change === 'replacement-generation' ||
        change === 'original-generation'
      ) {
        await act(async () => scope.invalidateAsset(generationId));
      }
      if (generationCase && !resolvedGeneration)
        expect(scope.assetKey(generationId)).not.toBe(initialGenerationKey);
      if (resolvedGeneration) {
        const catalogGeneration = scope.assetKey(PRIMARY_BADGE.id);
        const projectGeneration = scope.assetKey(resolvedId!);
        scope.invalidateAsset(resolvedId!);
        expect(scope.assetKey(resolvedId!)).not.toBe(projectGeneration);
        expect(scope.assetKey(PRIMARY_BADGE.id)).toBe(catalogGeneration);
      }
      const editedTimeline: SpikeProject =
        change === 'sourceIn'
          ? {
              ...initialTimeline,
              compositions: {
                ...initialTimeline.compositions,
                [base.rootCompositionId]: {
                  ...rootComp,
                  tracks: [
                    {
                      ...rootComp.tracks[0]!,
                      clips: [
                        makeVideoClip('target-clip', 0, 3 * SECOND_US, {
                          assetId: 'orig-asset',
                          sourceInUs: SECOND_US,
                        }),
                      ],
                    },
                  ],
                },
              },
            }
          : setup.session.timelineProject;
      await act(async () => {
        renderWithTimeline(
          next?.session.timelineProject ?? editedTimeline,
          change === 'selection' ||
            change === 'selection-away-and-back' ||
            change === 'selection-during-attachment'
            ? ['target-clip']
            : [],
          next,
        );
        await flushAsync();
      });
      if (change === 'selection-away-and-back') {
        await act(async () => {
          renderWithTimeline(editedTimeline, []);
          await flushAsync();
        });
      }
      const beforeTimeline = setup.session.timelineProject;
      const beforeVisual = setup.session.visualProject;
      const beforeRevision = setup.session.projectRevisionId;
      const beforeHistory = setup.session.historyEntries;
      const nextTimeline = next?.session.timelineProject;
      const nextVisual = next?.session.visualProject;
      const nextRevision = next?.session.projectRevisionId;
      const nextHistory = next?.session.historyEntries;
      await act(async () => {
        if (resolvedPending) releaseAttachment?.();
        else releaseImport?.();
        await pointerDrop;
        await flushAsync();
      });
      if (projectSwitch || resolvedGeneration || change === 'selection-during-attachment') {
        expect(placement).not.toHaveBeenCalled();
        expect(setup.session.timelineProject).toStrictEqual(beforeTimeline);
        expect(setup.session.visualProject).toStrictEqual(beforeVisual);
        expect(setup.session.projectRevisionId).toBe(beforeRevision);
        expect(setup.session.historyEntries).toStrictEqual(beforeHistory);
        expect(setup.publications.every(({ attached }) => !attached)).toBe(true);
        if (next !== undefined) {
          expect(nextPlacement).not.toHaveBeenCalled();
          expect(next.session.timelineProject).toStrictEqual(nextTimeline);
          expect(next.session.visualProject).toStrictEqual(nextVisual);
          expect(next.session.projectRevisionId).toBe(nextRevision);
          expect(next.session.historyEntries).toStrictEqual(nextHistory);
          expect(
            next.session.timelineProject.compositions[base.rootCompositionId]!.tracks[0]!.name,
          ).toBe('New project edit');
          if (resolvedPending) expect(rollbackAttachment).toHaveBeenCalled();
        } else {
          expect(rollbackAttachment).toHaveBeenCalled();
          if (change === 'selection-during-attachment')
            expect(showToast).toHaveBeenCalledWith(
              'The target clip changed before media replacement could finish.',
              'info',
            );
        }
      } else if (change === 'shorter') {
        expect(placement).toHaveBeenCalledOnce();
        expect(placement.mock.results[0]).toMatchObject({
          type: 'throw',
          value: { code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' },
        });
        expect(showToast).toHaveBeenCalledWith(
          'The replacement cannot cover this clip’s source range. The original clip is unchanged.',
          'error',
        );
        expect(setup.session.timelineProject).toStrictEqual(beforeTimeline);
        expect(setup.session.visualProject).toStrictEqual(beforeVisual);
        expect(setup.session.projectRevisionId).toBe(beforeRevision);
        expect(setup.session.historyEntries).toStrictEqual(beforeHistory);
      } else {
        expect(placement).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith(
          'The target clip changed before media replacement could finish.',
          'info',
        );
        if (change === 'selection-away-and-back' || change === 'original-generation')
          expect(prepareAttachment).not.toHaveBeenCalled();
      }
      const live =
        setup.session.timelineProject.compositions[base.rootCompositionId]!.tracks[0]!.clips[0]!;
      if (change === 'asset')
        expect(live).toMatchObject({ id: 'target-clip', assetId: 'newer-user-asset' });
      if (change === 'timeRemap')
        expect(live).toMatchObject({ id: 'target-clip', assetId: 'orig-asset', timeRemap });
      if (generationCase || change === 'selection' || change === 'selection-away-and-back') {
        expect(setup.session.timelineProject).toStrictEqual(beforeTimeline);
        expect(setup.session.visualProject).toStrictEqual(beforeVisual);
        expect(setup.session.projectRevisionId).toBe(beforeRevision);
        expect(setup.session.historyEntries).toStrictEqual(beforeHistory);
      }
      const ledger = setup.operationLedger.get(
        `folder-publication:confirmed:folder-import-${'0'.repeat(31)}1`,
      );
      if (projectSwitch && ledger === undefined) {
        // A fenced import may cancel before publication becomes visible to the old owner.
        expect(setup.publications).toHaveLength(0);
      } else {
        expect(ledger?.status).toBe('review');
        expect(JSON.parse(ledger!.resultRef!)).toMatchObject({ attachment: 'not-attached' });
      }
    },
  );

  it('preserves existingRecord metadata authority on HTML5 drop without overwriting stored durationUs, mimeType, or displayName (Round 2 #8)', async () => {
    installFolderProjectDesktopBridge([PRIMARY_BADGE]);
    const emptyBase = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const setup = createProductionPlacementSetup({ timeline: emptyBase });
    const existingId = `folder-import-${'e'.repeat(32)}`;
    const canonicalSha = '445566'.padEnd(64, '9');
    setup.session.replaceVisualProject({
      ...setup.session.visualProject,
      assets: {
        [existingId]: {
          id: existingId,
          kind: 'video',
          displayName: 'Canonical Master.mp4',
          sha256: canonicalSha,
          bytes: 512_000,
          descriptor: {
            mimeType: 'video/mp4',
            durationUs: 9 * SECOND_US,
            width: 1920,
            height: 1080,
          },
        },
      },
    });

    const noop = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderTimeline = () =>
      root?.render(
        <TimelinePanel
          project={setup.session.timelineProject}
          visualProject={setup.session.visualProject}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 50 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
          folderProjectBound={true}
          onResolveHtmlDraggedAssetForPlacement={setup.resolveHtmlDraggedAsset}
          onMediaPlacement={(placements, transaction) => {
            setup.dispatchMediaPlacement(placements, transaction);
            renderTimeline();
          }}
        />,
      );

    await act(async () => {
      renderTimeline();
      await flushAsync();
    });

    const emptyDropZone = container.querySelector<HTMLElement>('.timeline-track .timeline-lane')!;
    expect(emptyDropZone).not.toBeNull();

    // Dispatch an HTML5 drop for existingId carrying stale/mutated displayName, mimeType, and 1s durationUs:
    await act(async () => {
      emptyDropZone.dispatchEvent(
        htmlAssetDropEvent({
          assetId: existingId,
          kind: 'video',
          displayName: 'Stale Drag Title.webm',
          sha256: '0'.repeat(64),
          bytes: 12,
          descriptor: {
            mimeType: 'video/webm',
            durationUs: 1 * SECOND_US,
            width: 320,
            height: 240,
          },
        }),
      );
      await flushAsync();
    });

    const placedClips =
      setup.session.timelineProject.compositions[emptyBase.rootCompositionId]!.tracks[0]!.clips;
    expect(placedClips).toHaveLength(1);
    expect(placedClips[0]!.durationUs).toBe(9 * SECOND_US);
    expect(setup.session.visualProject.assets[existingId]).toEqual({
      id: existingId,
      kind: 'video',
      displayName: 'Canonical Master.mp4',
      sha256: canonicalSha,
      bytes: 512_000,
      descriptor: {
        mimeType: 'video/mp4',
        durationUs: 9 * SECOND_US,
        width: 1920,
        height: 1080,
      },
    });
  });

  it('rolls back real Desktop originals on disk and OPFS on unbound Additional + UI Cancel, panel unmount, or placement throw, preserves pre-existing shared blobs, and publishes on commit (Round 3 #5 & Round 4 #5)', async () => {
    const localDatabaseSpec = '../../desktop/src/store/local-database.js';
    const localOriginalsSpec = '../../desktop/src/main/local-originals.js';
    const mediaChannelSpec = '../../desktop/src/main/media-channel.js';
    const orchestratorSpec = '../../desktop/src/jobs/job-orchestrator.js';
    const [
      { LocalDatabase },
      { createLocalOriginalWriter },
      { createMediaChannelHandlers },
      { createJobOrchestrator },
    ] = (await Promise.all([
      import(localDatabaseSpec),
      import(localOriginalsSpec),
      import(mediaChannelSpec),
      import(orchestratorSpec),
    ])) as [
      {
        readonly LocalDatabase: new (options: {
          readonly filePath: string;
          readonly now: () => string;
        }) => {
          readonly jobDispatch: unknown;
          readonly projectDocuments: unknown;
          readonly projectHeads: unknown;
          readonly localAssets: {
            get(id: string): { readonly id: string; readonly storedPath?: string } | undefined;
            remove(id: string): boolean;
          };
          close(): void;
        };
      },
      {
        readonly createLocalOriginalWriter: (options: {
          readonly directory: string;
          readonly assets: unknown;
          readonly unlinkFile?: (path: string) => Promise<void>;
        }) => {
          stageProjectOriginalUpload?(
            uploadId: string,
            assetId?: string,
          ): Promise<{ readonly ok: boolean }>;
        };
      },
      {
        readonly createMediaChannelHandlers: (deps: Record<string, unknown>) => Record<
          string,
          (payload: unknown) => Promise<{
            readonly ok: boolean;
            readonly data?: unknown;
            readonly error?: string;
          }>
        >;
      },
      {
        readonly createJobOrchestrator: (options: {
          readonly store: unknown;
          readonly now: () => string;
          readonly newId: () => string;
          readonly newLeaseToken: () => string;
        }) => unknown;
      },
    ];

    const tempRoot = mkdtempSync(join(tmpdir(), 'joy-round4-additional-originals-'));
    tempDirs.push(tempRoot);
    const databasePath = join(tempRoot, 'desktop.sqlite');
    const originalDirectory = join(tempRoot, 'media', 'originals');
    let blockNativeUnlink = false;
    const { unlink: fsUnlink } = await import('node:fs/promises');
    const db = new LocalDatabase({ filePath: databasePath, now: () => 'T0' });
    try {
      const realOriginals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: db.localAssets,
        unlinkFile: async (targetPath: string) => {
          if (blockNativeUnlink) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          await fsUnlink(targetPath);
        },
      });
      expect(typeof realOriginals.stageProjectOriginalUpload).toBe('function');
      let jobSeq = 0;
      const realHandlers = createMediaChannelHandlers({
        orchestrator: createJobOrchestrator({
          store: db.jobDispatch,
          now: () => 'T0',
          newId: () => `job-${++jobSeq}`,
          newLeaseToken: () => 'lease-0',
        }),
        jobStore: db.jobDispatch,
        projectDocuments: db.projectDocuments,
        projectHeads: db.projectHeads,
        assets: db.localAssets,
        originals: realOriginals,
      });

      let pauseAfterNativeFinish = false;
      let reachedAfterNativeFinish = false;
      let releaseAfterNativeFinish!: () => void;
      const trackedAssetIds = new Set<string>();

      const bridge = installFolderProjectDesktopBridge({
        primaryAssets: [PRIMARY_BADGE],
        additionalCatalogs: {
          [ADDITIONAL_ROOT]: {
            witness: ADDITIONAL_WITNESS,
            assets: [ADDITIONAL_VIDEO_NO_DURATION],
          },
        },
        originalBytesByWitness: {
          [`${ADDITIONAL_WITNESS}:${ADDITIONAL_VIDEO_NO_DURATION.id}`]: ABC_BYTES,
        },
        folderDisposition: { kind: 'unbound' },
      });
      const mockInvoke = bridge.invoke.getMockImplementation()!;
      bridge.invoke.mockImplementation(
        async (channel: string, payload?: Record<string, unknown>) => {
          if (channel.startsWith('desktop.media.project.import.')) {
            if (
              channel === 'desktop.media.project.import.asset.begin' &&
              typeof payload?.['id'] === 'string'
            ) {
              trackedAssetIds.add(payload['id']);
            }
            const result = await realHandlers[channel]!(payload ?? {});
            if (!result.ok) {
              throw new Error(result.error ?? 'Native project import IPC failed');
            }
            if (channel === 'desktop.media.project.import.asset.finish' && pauseAfterNativeFinish) {
              reachedAfterNativeFinish = true;
              await new Promise<void>((resolve) => {
                releaseAfterNativeFinish = resolve;
              });
            }
            return result.data;
          }
          return mockInvoke(channel, payload);
        },
      );

      const sharedOpfs = installSharedOpfsNavigatorFixture();
      const base = emptySpikeProject({ trackCount: 1, durationUs: 60 * SECOND_US });
      const setup = createProductionPlacementSetup({
        timeline: base,
        folderBound: false,
        originalAssetCache: Promise.resolve(sharedOpfs.createPeerCache()),
        hostOverrides: {
          describeMediaFile: async () => ({
            mimeType: 'video/mp4',
            durationUs: 5 * SECOND_US,
            width: 1920,
            height: 1080,
          }),
        },
      });

      const diskFiles = (): string[] =>
        existsSync(originalDirectory) ? readdirSync(originalDirectory) : [];

      const mountPanel = async () => {
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        await act(async () => {
          root?.render(
            <ProductionAssetLibraryHarness
              setup={setup}
              folderProjectBound={false}
              onAddToTimeline={(asset, fence) =>
                setup.controller.placeAtCapturedDestination(
                  asset,
                  fence ?? setup.controller.captureFence(),
                )
              }
            />,
          );
          await flushAsync();
        });
        await act(async () => {
          container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
          await flushAsync();
        });
      };

      await mountPanel();
      const getAddButton = () =>
        container!.querySelector<HTMLButtonElement>(
          `button[aria-label="Add B-Roll.mp4 from ${ADDITIONAL_ROOT} to timeline"]`,
        )!;
      expect(getAddButton()).not.toBeNull();

      // 1) Rendered UI Cancel button clicked AFTER real project.import.asset.finish ran on disk:
      pauseAfterNativeFinish = true;
      reachedAfterNativeFinish = false;
      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          expect(reachedAfterNativeFinish).toBe(true);
        });
      });
      // Bytes were verified in staging (.upload), NOT yet published as ${sha256}.bin:
      expect(existsSync(join(originalDirectory, `${ABC_SHA256}.bin`))).toBe(false);
      expect(diskFiles().filter((name) => name.endsWith('.upload'))).toHaveLength(1);

      const cancelButton = container!.querySelector<HTMLButtonElement>(
        '.dropped-import-progress button',
      )!;
      expect(cancelButton).not.toBeNull();
      expect(cancelButton.textContent).toBe('Cancel');

      await act(async () => {
        cancelButton.click();
        releaseAfterNativeFinish();
        await vi.waitFor(() => {
          expect(diskFiles()).toEqual([]);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });

      expect(
        setup.session.timelineProject.compositions[base.rootCompositionId]!.tracks[0]!.clips,
      ).toHaveLength(0);
      expect(sharedOpfs.files.size).toBe(0);
      expect(diskFiles()).toEqual([]);
      for (const id of trackedAssetIds) {
        expect(db.localAssets.get(id)).toBeUndefined();
      }
      expect(bridge.primaryLibraryUploads.size).toBe(0);

      // 2) Unmounting AssetLibraryPanel AFTER real project.import.asset.finish leaves 0 .bin and 0 .upload files:
      reachedAfterNativeFinish = false;
      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          expect(reachedAfterNativeFinish).toBe(true);
        });
      });
      expect(diskFiles().filter((name) => name.endsWith('.upload'))).toHaveLength(1);

      await act(async () => {
        root?.unmount();
        root = undefined;
        container?.remove();
        container = undefined;
        releaseAfterNativeFinish();
        await vi.waitFor(() => {
          expect(diskFiles()).toEqual([]);
        });
      });
      expect(sharedOpfs.files.size).toBe(0);
      expect(diskFiles()).toEqual([]);
      for (const id of trackedAssetIds) {
        expect(db.localAssets.get(id)).toBeUndefined();
      }

      // Re-mount panel for placement-throw, shared-blob preservation, and commit checks:
      pauseAfterNativeFinish = false;
      await mountPanel();

      // 3) Placement throw AFTER both project.import.asset.finish AND OPFS staging complete leaves 0 disk files:
      setup.setThrowOnPlacement(new Error('Simulated timeline commit failure'));
      const countBeforeThrow = trackedAssetIds.size;
      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          expect(trackedAssetIds.size).toBeGreaterThan(countBeforeThrow);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });
      expect(
        setup.session.timelineProject.compositions[base.rootCompositionId]!.tracks[0]!.clips,
      ).toHaveLength(0);
      expect(sharedOpfs.files.size).toBe(0);
      expect(diskFiles()).toEqual([]);
      for (const id of trackedAssetIds) {
        expect(db.localAssets.get(id)).toBeUndefined();
      }
      expect(bridge.primaryLibraryUploads.size).toBe(0);

      // 4) Pre-existing shared ${sha256}.bin on disk is preserved byte-for-byte on cancelled/thrown Additional +:
      mkdirSync(originalDirectory, { recursive: true });
      const sharedBinPath = join(originalDirectory, `${ABC_SHA256}.bin`);
      writeFileSync(sharedBinPath, ABC_BYTES);
      const countBeforeSharedThrow = trackedAssetIds.size;
      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          expect(trackedAssetIds.size).toBeGreaterThan(countBeforeSharedThrow);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });
      expect(diskFiles()).toEqual([`${ABC_SHA256}.bin`]);
      expect(readFileSync(sharedBinPath)).toEqual(Buffer.from(ABC_BYTES));
      expect(sharedOpfs.files.size).toBe(0);
      unlinkSync(sharedBinPath);
      expect(diskFiles()).toEqual([]);

      // 5) Retry succeeds, publishes ${sha256}.bin on commit, marks SQLite storedPath, and reuses on repeat +:
      setup.setThrowOnPlacement(undefined);
      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          const clips = setup.session.timelineProject.compositions[
            base.rootCompositionId
          ]!.tracks.flatMap((track) => track.clips);
          expect(clips).toHaveLength(1);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });
      const afterFirstSuccess = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips);
      expect(afterFirstSuccess).toHaveLength(1);
      const committedAssetId =
        'assetId' in afterFirstSuccess[0]! ? afterFirstSuccess[0]!.assetId : '';
      expect(committedAssetId).toMatch(/^asset-/u);
      expect(sharedOpfs.files.size).toBe(1);
      expect(diskFiles()).toEqual([`${ABC_SHA256}.bin`]);
      expect(readFileSync(sharedBinPath)).toEqual(Buffer.from(ABC_BYTES));
      expect(db.localAssets.get(committedAssetId)?.storedPath).toBe(sharedBinPath);
      expect(bridge.primaryLibraryUploads.size).toBe(0);

      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          const clips = setup.session.timelineProject.compositions[
            base.rootCompositionId
          ]!.tracks.flatMap((track) => track.clips);
          expect(clips).toHaveLength(2);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });
      const afterSecondClick = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips);
      expect(afterSecondClick).toHaveLength(2);
      expect(afterSecondClick.map((clip) => ('assetId' in clip ? clip.assetId : ''))).toEqual([
        committedAssetId,
        committedAssetId,
      ]);
      expect(sharedOpfs.files.size).toBe(1);
      expect(diskFiles()).toEqual([`${ABC_SHA256}.bin`]);
      expect(bridge.primaryLibraryUploads.size).toBe(0);

      // 6) Round 5 #2: Native project.import.commit failure on a fresh unbound Additional + leaves 0 new clips, 0 OPFS entries, 0 SQLite rows, and 0 disk files; and an OPFS-only record lacking a native Desktop original is never reused:
      const clipsBeforeCommitFailure = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips).length;
      setup.session.replaceVisualProject({ ...setup.session.visualProject, assets: {} });
      sharedOpfs.files.clear();
      unlinkSync(sharedBinPath);
      db.localAssets.remove(committedAssetId);
      trackedAssetIds.clear();
      expect(diskFiles()).toEqual([]);

      let failNextNativeCommit = true;
      const baseBridgeInvoke = bridge.invoke.getMockImplementation()!;
      bridge.invoke.mockImplementation(
        async (channel: string, payload?: Record<string, unknown>) => {
          if (channel === 'desktop.media.project.import.commit' && failNextNativeCommit) {
            failNextNativeCommit = false;
            for (const id of trackedAssetIds) {
              db.localAssets.remove(id);
            }
          }
          return baseBridgeInvoke(channel, payload);
        },
      );

      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          expect(trackedAssetIds.size).toBe(1);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });

      expect(
        setup.session.timelineProject.compositions[base.rootCompositionId]!.tracks.flatMap(
          (track) => track.clips,
        ),
      ).toHaveLength(clipsBeforeCommitFailure);
      expect(Object.keys(setup.session.visualProject.assets)).toHaveLength(0);
      expect(sharedOpfs.files.size).toBe(0);
      expect(diskFiles()).toEqual([]);
      for (const id of trackedAssetIds) {
        expect(db.localAssets.get(id)).toBeUndefined();
      }
      expect(container?.textContent).toContain('Could not import B-Roll.mp4');

      // Now seed an OPFS-only project asset with matching sha256/bytes whose Desktop native original is missing:
      const orphanId = 'asset-opfs-only-without-native';
      await sharedOpfs.createPeerCache().put(
        {
          assetId: orphanId,
          sha256: ABC_SHA256,
          bytes: ABC_BYTES.byteLength,
          mimeType: 'video/mp4',
        },
        new Blob([ABC_BYTES], { type: 'video/mp4' }),
      );
      setup.session.replaceVisualProject({
        ...setup.session.visualProject,
        assets: {
          [orphanId]: {
            id: orphanId,
            kind: 'video',
            displayName: 'B-Roll.mp4',
            sha256: ABC_SHA256,
            bytes: ABC_BYTES.byteLength,
            descriptor: {
              mimeType: 'video/mp4',
              durationUs: 5 * SECOND_US,
              width: 1920,
              height: 1080,
            },
          },
        },
      });

      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          const clips = setup.session.timelineProject.compositions[
            base.rootCompositionId
          ]!.tracks.flatMap((track) => track.clips);
          expect(clips).toHaveLength(clipsBeforeCommitFailure + 1);
          expect(setup.controller.hasActiveImports()).toBe(false);
          expect(getAddButton().disabled).toBe(false);
        });
      });

      const allClipsAfterRecovery = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips);
      const recoveredClip = allClipsAfterRecovery.at(-1)!;
      const recoveredAssetId = 'assetId' in recoveredClip ? recoveredClip.assetId : '';
      expect(recoveredAssetId).not.toBe(orphanId);
      expect(recoveredAssetId).toMatch(/^asset-/u);
      expect(diskFiles()).toEqual([`${ABC_SHA256}.bin`]);
      expect(readFileSync(sharedBinPath)).toEqual(Buffer.from(ABC_BYTES));
      expect(db.localAssets.get(recoveredAssetId)?.storedPath).toBe(sharedBinPath);

      // 7) Round 6 #4 & #2: Equal-length corruption on disk of an already-registered native original (while OPFS still holds valid bytes!)
      // is detected by probe-committed -> skips broken reuse -> repairs ${ABC_SHA256}.bin on disk; and if placement throws after repair,
      // rolling back the repair does NOT delete ${ABC_SHA256}.bin still referenced by recoveredAssetId!
      const corruptOnDisk = new Uint8Array(ABC_BYTES);
      corruptOnDisk[0] = corruptOnDisk[0]! ^ 0xff;
      writeFileSync(sharedBinPath, corruptOnDisk);
      expect(readFileSync(sharedBinPath)).toEqual(Buffer.from(corruptOnDisk));

      // First test repair + rollback preservation (Round 6 #2): placement throws after commit repaired ${ABC_SHA256}.bin:
      setup.setThrowOnPlacement(new Error('Simulated throw after repairing shared blob'));
      const countBeforeRepairThrow = trackedAssetIds.size;
      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          expect(trackedAssetIds.size).toBeGreaterThan(countBeforeRepairThrow);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
        await flushAsync(4);
      });
      expect(container?.textContent).toContain('Simulated throw after repairing shared blob');
      // The repaired ${ABC_SHA256}.bin MUST remain intact on disk because recoveredAssetId still references it AND it was a repair!
      expect(existsSync(sharedBinPath)).toBe(true);
      expect(readFileSync(sharedBinPath)).toEqual(Buffer.from(ABC_BYTES));
      expect(db.localAssets.get(recoveredAssetId)?.storedPath).toBe(sharedBinPath);

      // Now corrupt ${ABC_SHA256}.bin in-place again while both OPFS and visualProject.assets have recoveredAssetId (Round 6 #4):
      writeFileSync(sharedBinPath, corruptOnDisk);
      setup.setThrowOnPlacement(undefined);
      const clipsBeforeCorruptRepair = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips).length;

      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          const clips = setup.session.timelineProject.compositions[
            base.rootCompositionId
          ]!.tracks.flatMap((track) => track.clips);
          expect(clips).toHaveLength(clipsBeforeCorruptRepair + 1);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
        await flushAsync(4);
      });
      const repairedClip = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips).at(-1)!;
      const repairedAssetId = 'assetId' in repairedClip ? repairedClip.assetId : '';
      // Skipped reusing the corrupted recoveredAssetId, ran a fresh Additional upload, and repaired ${ABC_SHA256}.bin on disk!
      expect(repairedAssetId).not.toBe(recoveredAssetId);
      expect(readFileSync(sharedBinPath)).toEqual(Buffer.from(ABC_BYTES));

      // 8) Round 6 #3: Cancelling via UI Cancel while EPERM blocks native .upload unlink surfaces incomplete cleanup in UI,
      // and clicking + again once EPERM clears automatically drains the pending cleanup so 0 .upload files survive!
      setup.session.replaceVisualProject({ ...setup.session.visualProject, assets: {} });
      sharedOpfs.files.clear();
      pauseAfterNativeFinish = true;
      reachedAfterNativeFinish = false;
      blockNativeUnlink = true;

      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          expect(reachedAfterNativeFinish).toBe(true);
        });
      });
      expect(diskFiles().filter((name) => name.endsWith('.upload'))).toHaveLength(1);

      const cancelWithEpermBtn = container!.querySelector<HTMLButtonElement>(
        '.dropped-import-progress button',
      )!;
      await act(async () => {
        cancelWithEpermBtn.click();
        releaseAfterNativeFinish();
        await vi.waitFor(() => {
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
        await flushAsync(4);
      });
      expect(container?.textContent).toContain('Project import media cleanup is incomplete');
      // Staged .upload survived EPERM on first attempt, and cleanup state was retained:
      expect(diskFiles().filter((name) => name.endsWith('.upload'))).toHaveLength(1);

      // Clear EPERM and click + through the normal UI -> drains pending cleanup (0 .upload left) and places clip cleanly!
      blockNativeUnlink = false;
      pauseAfterNativeFinish = false;
      const clipsBeforeRetryClick = setup.session.timelineProject.compositions[
        base.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips).length;

      await act(async () => {
        getAddButton().click();
        await vi.waitFor(() => {
          const clips = setup.session.timelineProject.compositions[
            base.rootCompositionId
          ]!.tracks.flatMap((track) => track.clips);
          expect(clips).toHaveLength(clipsBeforeRetryClick + 1);
          expect(setup.controller.hasActiveImports()).toBe(false);
          expect(getAddButton().disabled).toBe(false);
        });
      });
      expect(diskFiles().filter((name) => name.endsWith('.upload'))).toEqual([]);
      expect(diskFiles()).toEqual([`${ABC_SHA256}.bin`]);
      expect(readFileSync(sharedBinPath)).toEqual(Buffer.from(ABC_BYTES));
    } finally {
      db.close();
    }
  });

  it('preserves saved joylib-* catalog asset metadata on unbound HTML5 drop and uses verified catalog metadata on first-time unbound HTML5 drop (Round 3 #6)', async () => {
    installFolderProjectDesktopBridge({
      primaryAssets: [PRIMARY_BADGE, PRIMARY_POSTER],
      folderDisposition: { kind: 'unbound' },
      originalBytesByWitness: {
        [`${PRIMARY_WITNESS}:${PRIMARY_BADGE.id}`]: BADGE_RAW_BYTES,
        [`${PRIMARY_WITNESS}:${PRIMARY_POSTER.id}`]: POSTER_RAW_BYTES,
      },
    });
    const emptyBase = emptySpikeProject({ trackCount: 1, durationUs: 30 * SECOND_US });
    const setup = createProductionPlacementSetup({ timeline: emptyBase, folderBound: false });

    // Pre-populate PRIMARY_BADGE (a joylib-* catalog asset!) in visualProject.assets with authoritative project metadata:
    setup.session.replaceVisualProject({
      ...setup.session.visualProject,
      assets: {
        [PRIMARY_BADGE.id]: {
          id: PRIMARY_BADGE.id,
          kind: 'video',
          displayName: 'Saved Project Cut Badge.mp4',
          sha256: PRIMARY_BADGE.sha256,
          bytes: PRIMARY_BADGE.bytes,
          descriptor: {
            mimeType: 'video/mp4',
            durationUs: 11 * SECOND_US,
            width: 1920,
            height: 1080,
          },
        },
      },
    });

    const noop = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderTimeline = () =>
      root?.render(
        <TimelinePanel
          project={setup.session.timelineProject}
          visualProject={setup.session.visualProject}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 50 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
          folderProjectBound={false}
          onResolveHtmlDraggedAssetForPlacement={setup.resolveHtmlDraggedAsset}
          onMediaPlacement={(placements, transaction) => {
            setup.dispatchMediaPlacement(placements, transaction);
            renderTimeline();
          }}
        />,
      );

    await act(async () => {
      renderTimeline();
      await flushAsync();
    });

    const emptyDropZone = container.querySelector<HTMLElement>('.timeline-track .timeline-lane')!;
    expect(emptyDropZone).not.toBeNull();

    // 1) Drop existing saved joylib-* asset with stale/forged drag displayName, mimeType, durationUs, sha256, and bytes:
    await act(async () => {
      emptyDropZone.dispatchEvent(
        htmlAssetDropEvent({
          assetId: PRIMARY_BADGE.id,
          kind: 'video',
          displayName: 'Stale Forged Drag Name.webm',
          sha256: '0'.repeat(64),
          bytes: 7,
          descriptor: {
            mimeType: 'video/webm',
            durationUs: 1 * SECOND_US,
            width: 160,
            height: 90,
          },
        }),
      );
      await flushAsync(8);
    });

    const clipsAfterSavedDrop =
      setup.session.timelineProject.compositions[emptyBase.rootCompositionId]!.tracks[0]!.clips;
    expect(clipsAfterSavedDrop).toHaveLength(1);
    expect(clipsAfterSavedDrop[0]!.durationUs).toBe(11 * SECOND_US);
    expect(setup.session.visualProject.assets[PRIMARY_BADGE.id]).toEqual({
      id: PRIMARY_BADGE.id,
      kind: 'video',
      displayName: 'Saved Project Cut Badge.mp4',
      sha256: PRIMARY_BADGE.sha256,
      bytes: PRIMARY_BADGE.bytes,
      descriptor: {
        mimeType: 'video/mp4',
        durationUs: 11 * SECOND_US,
        width: 1920,
        height: 1080,
      },
    });

    // 2) First-time HTML5 drop of unattached PRIMARY_POSTER with forged drag payload uses verified Primary catalog metadata:
    const trackEl = container.querySelector<HTMLElement>('.timeline-track .timeline-lane')!;
    expect(trackEl).not.toBeNull();
    await act(async () => {
      trackEl.dispatchEvent(
        htmlAssetDropEvent({
          assetId: PRIMARY_POSTER.id,
          kind: 'image',
          displayName: 'Forged Poster Name.gif',
          sha256: 'f'.repeat(64),
          bytes: 3,
          descriptor: {
            mimeType: 'image/gif',
            width: 8,
            height: 8,
          },
        }),
      );
      await flushAsync(8);
    });

    expect(setup.session.visualProject.assets[PRIMARY_POSTER.id]).toEqual({
      id: PRIMARY_POSTER.id,
      kind: 'image',
      displayName: PRIMARY_POSTER.displayName,
      sha256: PRIMARY_POSTER.sha256,
      bytes: PRIMARY_POSTER.bytes,
      descriptor: {
        mimeType: PRIMARY_POSTER.descriptor.mimeType,
        width: PRIMARY_POSTER.descriptor.width,
        height: PRIMARY_POSTER.descriptor.height,
      },
    });
  });

  it('renders an accessible Cancel button in AssetLibraryPanel during unbound Primary passthrough + and aborts cleanly when clicked (Round 3 #7 & Round 4 #6)', async () => {
    const badgeRealBytes = new TextEncoder().encode('primary-badge-real-png-bytes');
    const badgeRealSha256 = createHash('sha256').update(badgeRealBytes).digest('hex');
    const verifiedBadge: BrowserAsset = {
      ...PRIMARY_BADGE,
      id: `joylib-${badgeRealSha256}`,
      sha256: badgeRealSha256,
      bytes: badgeRealBytes.byteLength,
    };

    installFolderProjectDesktopBridge({
      primaryAssets: [verifiedBadge],
      folderDisposition: { kind: 'unbound' },
    });
    const sharedOpfs = installSharedOpfsNavigatorFixture();

    let enteredFetch = false;
    let releaseFetch!: () => void;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      enteredFetch = true;
      await new Promise<void>((resolve, reject) => {
        releaseFetch = resolve;
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
      return new Response(badgeRealBytes, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const setup = createProductionPlacementSetup({
      folderBound: false,
      originalAssetCache: Promise.resolve(sharedOpfs.createPeerCache()),
    });
    const addToTimeline = vi.fn(
      (
        asset: {
          readonly assetId: string;
          readonly kind: 'image' | 'video' | 'audio';
          readonly displayName: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly descriptor: BrowserAsset['descriptor'];
        },
        fence = setup.controller.captureFence(),
      ) => {
        setup.controller.placeAtCapturedDestination(asset, fence);
      },
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ProductionAssetLibraryHarness
          setup={setup}
          folderProjectBound={false}
          onAddToTimeline={addToTimeline}
        />,
      );
      await flushAsync();
    });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    expect(addButton).not.toBeNull();
    expect(container.querySelector('.dropped-import-progress')).toBeNull();

    await act(async () => {
      addButton.click();
      await flushAsync(8);
    });
    expect(enteredFetch).toBe(true);
    expect(setup.controller.hasActiveImports()).toBe(true);

    // The normal UI renders DroppedImportProgress with an enabled Cancel button while Primary passthrough is active:
    const progressBar = container.querySelector<HTMLElement>('.dropped-import-progress');
    expect(progressBar).not.toBeNull();
    expect(progressBar?.textContent).toContain('24 Badge');
    const cancelButton = progressBar!.querySelector<HTMLButtonElement>('button')!;
    expect(cancelButton).not.toBeNull();
    expect(cancelButton.textContent).toBe('Cancel');
    expect(cancelButton.disabled).toBe(false);

    // User clicks the actual rendered Cancel button inside AssetLibraryPanel:
    await act(async () => {
      cancelButton.click();
      releaseFetch?.();
      await flushAsync(10);
    });

    expect(setup.controller.hasActiveImports()).toBe(false);
    expect(container.querySelector('.dropped-import-progress')).toBeNull();
    expect(addToTimeline).not.toHaveBeenCalled();
    expect(sharedOpfs.files.size).toBe(0);
    const placedClips = setup.session.timelineProject.compositions[
      setup.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(placedClips).toHaveLength(0);
  });

  it('never deletes a concurrent writer’s cached catalog original when Primary passthrough + is cancelled via the UI Cancel button (Round 4 #7)', async () => {
    const sharedBytes = new TextEncoder().encode('shared-catalog-badge-verified-bytes');
    const sharedSha256 = createHash('sha256').update(sharedBytes).digest('hex');
    const catalogBadge: BrowserAsset = {
      ...PRIMARY_BADGE,
      id: `joylib-${sharedSha256}`,
      sha256: sharedSha256,
      bytes: sharedBytes.byteLength,
    };
    const peerDescriptor = {
      assetId: catalogBadge.id,
      sha256: sharedSha256,
      bytes: sharedBytes.byteLength,
      mimeType: 'image/png',
    };

    installFolderProjectDesktopBridge({
      primaryAssets: [catalogBadge],
      folderDisposition: { kind: 'unbound' },
    });
    const sharedOpfs = installSharedOpfsNavigatorFixture();
    const writerBCache = sharedOpfs.createPeerCache();

    let blockFetch = true;
    let enteredFetch = false;
    let releaseFetch!: () => void;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      enteredFetch = true;
      if (blockFetch) {
        await new Promise<void>((resolve, reject) => {
          releaseFetch = resolve;
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      return new Response(sharedBytes, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const setup = createProductionPlacementSetup({
      folderBound: false,
      originalAssetCache: Promise.resolve(writerBCache),
    });
    const addToTimeline = vi.fn(
      (
        asset: {
          readonly assetId: string;
          readonly kind: 'image' | 'video' | 'audio';
          readonly displayName: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly descriptor: BrowserAsset['descriptor'];
        },
        fence = setup.controller.captureFence(),
      ) => {
        setup.controller.placeAtCapturedDestination(asset, fence);
      },
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ProductionAssetLibraryHarness
          setup={setup}
          folderProjectBound={false}
          onAddToTimeline={addToTimeline}
        />,
      );
      await flushAsync();
    });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    expect(addButton).not.toBeNull();

    // Case 1: Writer A checks absence and enters fetch; Writer B populates the same joylib-* ID; Writer A is cancelled via UI Cancel button:
    await act(async () => {
      addButton.click();
      await flushAsync(8);
    });
    expect(enteredFetch).toBe(true);

    await writerBCache.put(peerDescriptor, new Blob([sharedBytes], { type: 'image/png' }));
    expect(sharedOpfs.files.has(`${catalogBadge.id}.bin`)).toBe(true);

    const cancelDuringFetchBtn = container.querySelector<HTMLButtonElement>(
      '.dropped-import-progress button',
    )!;
    expect(cancelDuringFetchBtn.textContent).toBe('Cancel');
    await act(async () => {
      cancelDuringFetchBtn.click();
      releaseFetch?.();
      await flushAsync(10);
    });

    expect(addToTimeline).not.toHaveBeenCalled();
    const preservedAfterFetchCancel = await writerBCache.get(catalogBadge.id);
    expect(preservedAfterFetchCancel).toBeDefined();
    expect(Array.from(new Uint8Array(await preservedAfterFetchCancel!.arrayBuffer()))).toEqual(
      Array.from(sharedBytes),
    );

    // Case 2: OPFS starts empty; Writer A acquires the shared Web Lock inside putIfAbsent and pauses at commit;
    // Writer B queues behind Writer A on the same Web Lock; user clicks UI Cancel on Writer A:
    sharedOpfs.files.clear();
    blockFetch = false;
    let writerAAtCloseGate = false;
    let releaseWriterAClose!: () => void;
    let gateNextClose = true;
    sharedOpfs.setBeforeCloseGate(async () => {
      if (!gateNextClose) return;
      gateNextClose = false;
      writerAAtCloseGate = true;
      await new Promise<void>((resolve) => {
        releaseWriterAClose = resolve;
      });
    });

    await act(async () => {
      addButton.click();
      await flushAsync(10);
    });
    expect(writerAAtCloseGate).toBe(true);

    // Writer B starts writing the same catalog ID concurrently and waits on the shared Web Lock:
    const writerBQueuedPut = writerBCache.put(
      peerDescriptor,
      new Blob([sharedBytes], { type: 'image/png' }),
    );

    const cancelDuringPutBtn = container.querySelector<HTMLButtonElement>(
      '.dropped-import-progress button',
    )!;
    expect(cancelDuringPutBtn).not.toBeNull();
    expect(cancelDuringPutBtn.textContent).toBe('Cancel');

    await act(async () => {
      cancelDuringPutBtn.click();
      releaseWriterAClose();
      await writerBQueuedPut;
      await flushAsync(10);
    });

    expect(addToTimeline).not.toHaveBeenCalled();
    const preservedAfterLockHandoff = await writerBCache.get(catalogBadge.id);
    expect(preservedAfterLockHandoff).toBeDefined();
    expect(Array.from(new Uint8Array(await preservedAfterLockHandoff!.arrayBuffer()))).toEqual(
      Array.from(sharedBytes),
    );

    // Case 3: When no other writer exists and Writer A is cancelled mid-putIfAbsent via the UI Cancel button, OPFS stays empty:
    sharedOpfs.files.clear();
    writerAAtCloseGate = false;
    gateNextClose = true;
    await act(async () => {
      addButton.click();
      await flushAsync(10);
    });
    expect(writerAAtCloseGate).toBe(true);

    const cancelSoloPutBtn = container.querySelector<HTMLButtonElement>(
      '.dropped-import-progress button',
    )!;
    expect(cancelSoloPutBtn.textContent).toBe('Cancel');
    await act(async () => {
      cancelSoloPutBtn.click();
      releaseWriterAClose();
      await flushAsync(10);
    });

    expect(addToTimeline).not.toHaveBeenCalled();
    expect(sharedOpfs.files.size).toBe(0);
    expect(await writerBCache.get(catalogBadge.id)).toBeUndefined();
  });

  it('restores the active Primary passthrough progress banner and rendered Cancel button when an overlapping file import finishes, and cancels cleanly (Round 5 #5)', async () => {
    const badgeRealBytes = new TextEncoder().encode('primary-badge-overlap-handoff-bytes');
    const badgeRealSha256 = createHash('sha256').update(badgeRealBytes).digest('hex');
    const verifiedBadge: BrowserAsset = {
      ...PRIMARY_BADGE,
      id: `joylib-${badgeRealSha256}`,
      sha256: badgeRealSha256,
      bytes: badgeRealBytes.byteLength,
    };

    installFolderProjectDesktopBridge({
      primaryAssets: [verifiedBadge],
      folderDisposition: { kind: 'unbound' },
    });
    const sharedOpfs = installSharedOpfsNavigatorFixture();

    let enteredFetch = false;
    let releaseFetch!: () => void;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      enteredFetch = true;
      await new Promise<void>((resolve, reject) => {
        releaseFetch = resolve;
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
      return new Response(badgeRealBytes, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const setup = createProductionPlacementSetup({
      folderBound: false,
      originalAssetCache: Promise.resolve(sharedOpfs.createPeerCache()),
    });
    const addToTimeline = vi.fn(
      (
        asset: {
          readonly assetId: string;
          readonly kind: 'image' | 'video' | 'audio';
          readonly displayName: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly descriptor: BrowserAsset['descriptor'];
        },
        fence = setup.controller.captureFence(),
      ) => {
        setup.controller.placeAtCapturedDestination(asset, fence);
      },
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ProductionAssetLibraryHarness
          setup={setup}
          folderProjectBound={false}
          onAddToTimeline={addToTimeline}
        />,
      );
      await flushAsync();
    });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add 24 Badge to timeline"]',
    )!;
    expect(addButton).not.toBeNull();

    // 1) Start Primary passthrough + -> progress banner shows '24 Badge' with Cancel button:
    await act(async () => {
      addButton.click();
      await flushAsync(8);
    });
    expect(enteredFetch).toBe(true);
    expect(setup.controller.hasActiveImports()).toBe(true);
    expect(container.querySelector('.dropped-import-progress')?.textContent).toContain('24 Badge');

    // 2) Concurrent file import starts and owns the foreground progress banner:
    const fileController = new AbortController();
    await act(async () => {
      setup.startFileImport(fileController, 'Dropped-Clip.mp4', 1);
      setup.updateFileImport(fileController, { ratio: 0.6 }, 'Dropped-Clip.mp4', 1);
      await flushAsync(4);
    });
    expect(container.querySelector('.dropped-import-progress')?.textContent).toContain(
      'Dropped-Clip.mp4',
    );
    expect(setup.controller.hasActiveImports()).toBe(true);

    // 3) File import finishes -> Primary passthrough banner & rendered Cancel button immediately reappear:
    await act(async () => {
      setup.endFileImport(fileController);
      await flushAsync(4);
    });
    const restoredBanner = container.querySelector<HTMLElement>('.dropped-import-progress');
    expect(restoredBanner).not.toBeNull();
    expect(restoredBanner?.textContent).toContain('24 Badge');
    const restoredCancelButton = restoredBanner!.querySelector<HTMLButtonElement>('button')!;
    expect(restoredCancelButton).not.toBeNull();
    expect(restoredCancelButton.textContent).toBe('Cancel');
    expect(restoredCancelButton.disabled).toBe(false);

    // 4) Click the restored rendered Cancel button -> Primary passthrough aborts cleanly with 0 clips placed:
    await act(async () => {
      restoredCancelButton.click();
      releaseFetch?.();
      await flushAsync(10);
    });

    expect(setup.controller.hasActiveImports()).toBe(false);
    expect(container.querySelector('.dropped-import-progress')).toBeNull();
    expect(addToTimeline).not.toHaveBeenCalled();
    expect(sharedOpfs.files.size).toBe(0);
    const placedClips = setup.session.timelineProject.compositions[
      setup.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((track) => track.clips);
    expect(placedClips).toHaveLength(0);
  });

  it('replaces a pre-existing symlink at originals/${sha256}.bin during unbound Additional + so resolveNativeProjectOriginal returns ready, and drains failed Project A native abort + OPFS remove on keyed Project B remount freeing the 8-slot cap (Round 7 #5 & #6)', async () => {
    const localDatabaseSpec = '../../desktop/src/store/local-database.js';
    const localOriginalsSpec = '../../desktop/src/main/local-originals.js';
    const mediaChannelSpec = '../../desktop/src/main/media-channel.js';
    const orchestratorSpec = '../../desktop/src/jobs/job-orchestrator.js';
    const persistenceDesktopSpec = '@joy-media/project-persistence/desktop';
    const [
      { LocalDatabase },
      { createLocalOriginalWriter },
      { createMediaChannelHandlers },
      { createJobOrchestrator },
      { resolveNativeProjectOriginal },
    ] = (await Promise.all([
      import(localDatabaseSpec),
      import(localOriginalsSpec),
      import(mediaChannelSpec),
      import(orchestratorSpec),
      import(persistenceDesktopSpec),
    ])) as [
      {
        readonly LocalDatabase: new (options: {
          readonly filePath: string;
          readonly now: () => string;
        }) => {
          readonly jobDispatch: unknown;
          readonly projectDocuments: unknown;
          readonly projectHeads: unknown;
          readonly localAssets: {
            get(id: string): { readonly id: string; readonly storedPath?: string } | undefined;
            remove(id: string): boolean;
          };
          close(): void;
        };
      },
      {
        readonly createLocalOriginalWriter: (options: {
          readonly directory: string;
          readonly assets: unknown;
          readonly renameFile?: (oldPath: string, newPath: string) => Promise<void>;
          readonly unlinkFile?: (path: string) => Promise<void>;
        }) => unknown;
      },
      {
        readonly createMediaChannelHandlers: (deps: Record<string, unknown>) => Record<
          string,
          (payload: unknown) => Promise<{
            readonly ok: boolean;
            readonly data?: unknown;
            readonly error?: string;
          }>
        >;
      },
      {
        readonly createJobOrchestrator: (options: {
          readonly store: unknown;
          readonly now: () => string;
          readonly newId: () => string;
          readonly newLeaseToken: () => string;
        }) => unknown;
      },
      {
        readonly resolveNativeProjectOriginal: (
          databasePath: string,
          asset: Record<string, unknown>,
        ) => { readonly status: string; readonly path?: string };
      },
    ];

    const tempRoot = mkdtempSync(join(tmpdir(), 'joy-round7-symlink-and-switch-'));
    tempDirs.push(tempRoot);
    const databasePath = join(tempRoot, 'desktop.sqlite');
    const originalDirectory = join(tempRoot, 'media', 'originals');
    mkdirSync(originalDirectory, { recursive: true });

    // Pre-plant a symlink at media/originals/${ABC_SHA256}.bin pointing to an external identical file (Round 7 #5):
    const externalSource = join(tempRoot, 'external-abc.bin');
    writeFileSync(externalSource, ABC_BYTES);
    const nativeTargetPath = join(originalDirectory, `${ABC_SHA256}.bin`);
    symlinkSync(externalSource, nativeTargetPath, 'file');
    expect(lstatSync(nativeTargetPath).isSymbolicLink()).toBe(true);

    let blockNativeRename = false;
    let blockNativeUnlink = false;
    const { rename: fsRename, unlink: fsUnlink } = await import('node:fs/promises');
    const db = new LocalDatabase({ filePath: databasePath, now: () => 'T0' });
    try {
      const realOriginals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: db.localAssets,
        renameFile: async (oldPath: string, newPath: string) => {
          if (blockNativeRename) {
            throw Object.assign(new Error('EPERM: operation not permitted, rename'), {
              code: 'EPERM',
            });
          }
          await fsRename(oldPath, newPath);
        },
        unlinkFile: async (targetPath: string) => {
          if (blockNativeUnlink && targetPath.endsWith('.upload')) {
            throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
              code: 'EPERM',
            });
          }
          await fsUnlink(targetPath);
        },
      });
      let jobSeq = 0;
      const realHandlers = createMediaChannelHandlers({
        orchestrator: createJobOrchestrator({
          store: db.jobDispatch,
          now: () => 'T0',
          newId: () => `job-${++jobSeq}`,
          newLeaseToken: () => 'lease-0',
        }),
        jobStore: db.jobDispatch,
        projectDocuments: db.projectDocuments,
        projectHeads: db.projectHeads,
        assets: db.localAssets,
        originals: realOriginals,
      });

      const bridge = installFolderProjectDesktopBridge({
        primaryAssets: [PRIMARY_BADGE],
        additionalCatalogs: {
          [ADDITIONAL_ROOT]: {
            witness: ADDITIONAL_WITNESS,
            assets: [ADDITIONAL_VIDEO_NO_DURATION],
          },
        },
        originalBytesByWitness: {
          [`${ADDITIONAL_WITNESS}:${ADDITIONAL_VIDEO_NO_DURATION.id}`]: ABC_BYTES,
        },
        folderDisposition: { kind: 'unbound' },
      });
      const mockInvoke = bridge.invoke.getMockImplementation()!;
      const projectABeginAssetIds: string[] = [];
      let currentMountedProjectId = 'project-symlink';
      bridge.invoke.mockImplementation(
        async (channel: string, payload?: Record<string, unknown>) => {
          if (channel.startsWith('desktop.media.project.import.')) {
            if (
              channel === 'desktop.media.project.import.asset.begin' &&
              payload?.['action'] !== 'probe-committed' &&
              currentMountedProjectId === 'project-a' &&
              typeof payload?.['id'] === 'string'
            ) {
              projectABeginAssetIds.push(payload['id']);
            }
            const result = await realHandlers[channel]!(payload ?? {});
            if (!result.ok) {
              throw new Error(result.error ?? 'Native project import IPC failed');
            }
            return result.data;
          }
          return mockInvoke(channel, payload);
        },
      );

      // --- Part 1 (Round 7 #5): Mounted Additional + replaces symlink with regular file accepted by resolveNativeProjectOriginal ---
      const sharedOpfs = installSharedOpfsNavigatorFixture();
      const symlinkSetup = createProductionPlacementSetup({
        folderBound: false,
        originalAssetCache: Promise.resolve(sharedOpfs.createPeerCache()),
        hostOverrides: {
          describeMediaFile: async () => ({
            mimeType: 'video/mp4',
            durationUs: 5 * SECOND_US,
            width: 1920,
            height: 1080,
          }),
        },
      });
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <ProductionAssetLibraryHarness
            setup={symlinkSetup}
            folderProjectBound={false}
            onAddToTimeline={(asset, fence = symlinkSetup.controller.captureFence()) => {
              symlinkSetup.controller.placeAtCapturedDestination(asset, fence);
            }}
          />,
        );
        await flushAsync(8);
      });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
        await flushAsync();
      });

      const addAdditionalBtn = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Add B-Roll.mp4 from ${ADDITIONAL_ROOT} to timeline"]`,
      )!;
      expect(addAdditionalBtn).not.toBeNull();
      await act(async () => {
        addAdditionalBtn.click();
        await vi.waitFor(() => {
          expect(Object.values(symlinkSetup.session.visualProject.assets)).toHaveLength(1);
          expect(symlinkSetup.controller.hasActiveImports()).toBe(false);
        });
      });

      const attachedAssets = Object.values(symlinkSetup.session.visualProject.assets);
      expect(attachedAssets).toHaveLength(1);
      const attachedRecord = attachedAssets[0]!;
      expect(lstatSync(nativeTargetPath).isSymbolicLink()).toBe(false);
      expect(lstatSync(nativeTargetPath).isFile()).toBe(true);
      expect(readFileSync(externalSource)).toEqual(Buffer.from(ABC_BYTES));
      expect(
        resolveNativeProjectOriginal(
          databasePath,
          attachedRecord as unknown as Record<string, unknown>,
        ),
      ).toMatchObject({
        status: 'ready',
        sha256: ABC_SHA256,
        bytes: ABC_BYTES.byteLength,
      });

      // --- Part 2 (Round 7 #6): Mounted keyed workspace remount key="project-a" -> key="project-b" drains failed abort + OPFS remove ---
      db.localAssets.remove(attachedRecord.id);
      unlinkSync(nativeTargetPath);
      sharedOpfs.files.clear();
      let failOpfsRemove = false;
      const baseRemoveEntry = sharedOpfs.opfsRoot.removeEntry.bind(sharedOpfs.opfsRoot);
      sharedOpfs.opfsRoot.removeEntry = async (name: string) => {
        if (failOpfsRemove && name.endsWith('.bin')) {
          throw new Error('OPFS remove locked in Project A');
        }
        return baseRemoveEntry(name);
      };

      const appCleanupRegistry: PendingImportCleanupRegistry = createPendingImportCleanupRegistry();

      function KeyedWorkspaceHarness({
        projectId,
      }: {
        readonly projectId: 'project-a' | 'project-b';
      }) {
        const setupRef = useRef<ReturnType<typeof createProductionPlacementSetup> | null>(null);
        if (setupRef.current === null) {
          setupRef.current = createProductionPlacementSetup({
            folderBound: false,
            originalAssetCache: Promise.resolve(sharedOpfs.createPeerCache()),
            hostOverrides: {
              getProjectId: () => projectId,
              getControlPlaneProject: () => ({
                controlPlaneProjectId: projectId,
                title: projectId,
              }),
              cleanupRegistry: appCleanupRegistry,
              describeMediaFile: async () => ({
                mimeType: 'video/mp4',
                durationUs: 5 * SECOND_US,
                width: 1920,
                height: 1080,
              }),
            },
          });
        }
        const activeSetup = setupRef.current;
        useEffect(() => {
          void activeSetup.controller.retryPendingCleanups().catch(() => undefined);
          return () => {
            activeSetup.bumpEpoch();
          };
        }, [activeSetup]);

        return (
          <AssetLibraryPanel
            projectId={projectId}
            storage={storage}
            folderProjectBound={false}
            onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard) =>
              activeSetup.controller.resolve(source, {
                toastOnError: true,
                ...(commitInQueue === undefined ? {} : { commitInQueue }),
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              })
            }
            onAddToTimeline={(asset, fence = activeSetup.controller.captureFence()) => {
              activeSetup.controller.placeAtCapturedDestination(asset, fence);
            }}
          />
        );
      }

      currentMountedProjectId = 'project-a';
      await act(async () => {
        root?.render(<KeyedWorkspaceHarness key="project-a" projectId="project-a" />);
        await flushAsync(8);
      });

      // Trigger Additional + in Project A while commit rename + .upload unlink hit EPERM AND OPFS remove fails:
      blockNativeRename = true;
      blockNativeUnlink = true;
      failOpfsRemove = true;
      const projectAAddBtn = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Add B-Roll.mp4 from ${ADDITIONAL_ROOT} to timeline"]`,
      )!;
      await act(async () => {
        projectAAddBtn.click();
        await vi.waitFor(() => {
          expect(appCleanupRegistry.size()).toBe(1);
        });
      });

      expect(projectABeginAssetIds).toHaveLength(1);
      const leakedProjectAAssetId = projectABeginAssetIds[0]!;
      expect(appCleanupRegistry.size()).toBe(1);
      expect(sharedOpfs.files.has(`${leakedProjectAAssetId}.bin`)).toBe(true);
      expect(db.localAssets.get(leakedProjectAAssetId)).toBeDefined();

      // Open 7 additional imports to prove Project A's failed abort is currently occupying 1 of the 8 native slots:
      const fillerImportIds: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const fillerImportId = `import-slot-filler-${i}`;
        fillerImportIds.push(fillerImportId);
        expect(
          await realHandlers['desktop.media.project.import.asset.begin']!({
            importId: fillerImportId,
            id: `asset-slot-filler-${i}`,
            kind: 'video',
            displayName: `filler-${i}.mp4`,
            sha256: ABC_SHA256,
            bytes: ABC_BYTES.byteLength,
          }),
        ).toMatchObject({ ok: true });
      }
      // A 9th import is rejected while Project A's failed abort still holds its slot:
      expect(
        await realHandlers['desktop.media.project.import.asset.begin']!({
          importId: 'import-slot-overflow',
          id: 'asset-slot-overflow',
          kind: 'video',
          displayName: 'overflow.mp4',
          sha256: ABC_SHA256,
          bytes: ABC_BYTES.byteLength,
        }),
      ).toEqual({
        ok: false,
        error: 'Too many project imports are active',
      });

      // Clear EPERM and OPFS lock, then switch keyed workspace from key="project-a" to key="project-b":
      blockNativeRename = false;
      blockNativeUnlink = false;
      failOpfsRemove = false;
      currentMountedProjectId = 'project-b';
      await act(async () => {
        root?.render(<KeyedWorkspaceHarness key="project-b" projectId="project-b" />);
      });
      await vi.waitFor(() => {
        expect(appCleanupRegistry.size()).toBe(0);
      });

      // Project B's mount automatically drained Project A's pending native abort + OPFS remove and freed the native slot!
      expect(appCleanupRegistry.size()).toBe(0);
      expect(sharedOpfs.files.has(`${leakedProjectAAssetId}.bin`)).toBe(false);
      expect(db.localAssets.get(leakedProjectAAssetId)).toBeUndefined();
      expect(
        await realHandlers['desktop.media.project.import.asset.begin']!({
          importId: 'import-slot-freed-by-project-b',
          id: 'asset-slot-freed-by-project-b',
          kind: 'video',
          displayName: 'freed.mp4',
          sha256: ABC_SHA256,
          bytes: ABC_BYTES.byteLength,
        }),
      ).toMatchObject({ ok: true });

      for (const id of [...fillerImportIds, 'import-slot-freed-by-project-b']) {
        await realHandlers['desktop.media.project.import.abort']!({ importId: id });
      }
      expect(readdirSync(originalDirectory).filter((name) => name.endsWith('.upload'))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('rejects a same-length corrupted OPFS copy during mounted Additional + reuse and fails closed with 0 offline joylib-* clips when the Primary root switches or joy-asset fetch fails on unbound Primary + and Timeline drop (Round 8 #5 & #6)', async () => {
    const localDatabaseSpec = '../../desktop/src/store/local-database.js';
    const localOriginalsSpec = '../../desktop/src/main/local-originals.js';
    const mediaChannelSpec = '../../desktop/src/main/media-channel.js';
    const orchestratorSpec = '../../desktop/src/jobs/job-orchestrator.js';
    const [
      { LocalDatabase },
      { createLocalOriginalWriter },
      { createMediaChannelHandlers },
      { createJobOrchestrator },
    ] = (await Promise.all([
      import(localDatabaseSpec),
      import(localOriginalsSpec),
      import(mediaChannelSpec),
      import(orchestratorSpec),
    ])) as [
      {
        readonly LocalDatabase: new (options: {
          readonly filePath: string;
          readonly now: () => string;
        }) => {
          readonly jobDispatch: unknown;
          readonly projectDocuments: unknown;
          readonly projectHeads: unknown;
          readonly localAssets: {
            get(id: string): { readonly id: string; readonly storedPath?: string } | undefined;
            remove(id: string): boolean;
          };
          close(): void;
        };
      },
      {
        readonly createLocalOriginalWriter: (options: {
          readonly directory: string;
          readonly assets: unknown;
        }) => unknown;
      },
      {
        readonly createMediaChannelHandlers: (deps: Record<string, unknown>) => Record<
          string,
          (payload: unknown) => Promise<{
            readonly ok: boolean;
            readonly data?: unknown;
            readonly error?: string;
          }>
        >;
      },
      {
        readonly createJobOrchestrator: (options: {
          readonly store: unknown;
          readonly now: () => string;
          readonly newId: () => string;
          readonly newLeaseToken: () => string;
        }) => unknown;
      },
    ];
    const { sha256OfBlob } = await import('./blob-sha256.js');

    const tempRoot = mkdtempSync(join(tmpdir(), 'joy-r8-mounted-'));
    tempDirs.push(tempRoot);
    const databasePath = join(tempRoot, 'desktop.sqlite');
    const originalDirectory = join(tempRoot, 'media', 'originals');
    mkdirSync(originalDirectory, { recursive: true });

    const db = new LocalDatabase({ filePath: databasePath, now: () => 'T0' });
    try {
      const realOriginals = createLocalOriginalWriter({
        directory: originalDirectory,
        assets: db.localAssets,
      });
      let jobSeq = 0;
      const realHandlers = createMediaChannelHandlers({
        orchestrator: createJobOrchestrator({
          store: db.jobDispatch,
          now: () => 'T0',
          newId: () => `job-${++jobSeq}`,
          newLeaseToken: () => 'lease-0',
        }),
        jobStore: db.jobDispatch,
        projectDocuments: db.projectDocuments,
        projectHeads: db.projectHeads,
        assets: db.localAssets,
        originals: realOriginals,
      });

      let livePrimaryRoot = PRIMARY_ROOT;
      let livePrimaryWitness = PRIMARY_WITNESS;
      let livePrimaryAssets: readonly BrowserAsset[] = [PRIMARY_BADGE, PRIMARY_POSTER];
      let failJoyAssetFetch = false;

      const priorFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (failJoyAssetFetch || livePrimaryWitness !== PRIMARY_WITNESS) {
          return new Response('Not Found', { status: 404 });
        }
        if (url.includes('24-badge.png') || url.includes(PRIMARY_BADGE.id)) {
          return new Response(BADGE_RAW_BYTES, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch;
      restoreFetch = () => {
        globalThis.fetch = priorFetch;
        restoreFetch = undefined;
      };

      const bridge = installFolderProjectDesktopBridge({
        primaryAssets: [PRIMARY_BADGE, PRIMARY_POSTER],
        additionalCatalogs: {
          [ADDITIONAL_ROOT]: {
            witness: ADDITIONAL_WITNESS,
            assets: [ADDITIONAL_VIDEO_NO_DURATION],
          },
        },
        originalBytesByWitness: {
          [`${ADDITIONAL_WITNESS}:${ADDITIONAL_VIDEO_NO_DURATION.id}`]: ABC_BYTES,
        },
        folderDisposition: { kind: 'unbound' },
      });
      const baseInvoke = bridge.invoke.getMockImplementation()!;
      bridge.invoke.mockImplementation(
        async (channel: string, payload?: Record<string, unknown>) => {
          if (channel.startsWith('desktop.media.project.import.')) {
            const result = await realHandlers[channel]!(payload ?? {});
            if (!result.ok) {
              throw new Error(result.error ?? 'Native project import IPC failed');
            }
            return result.data;
          }
          if (channel === 'desktop.asset-library.get-settings') {
            return { directory: livePrimaryRoot, additionalDirectories: [ADDITIONAL_ROOT] };
          }
          if (channel === 'desktop.asset-library.get-catalog') {
            const requestedDir = payload?.['directory'];
            if (typeof requestedDir === 'string' && requestedDir === ADDITIONAL_ROOT) {
              return baseInvoke(channel, payload);
            }
            return {
              libraryRoot: livePrimaryRoot,
              libraryWitness: livePrimaryWitness,
              assets: livePrimaryAssets,
            };
          }
          return baseInvoke(channel, payload);
        },
      );

      const sharedOpfs = installSharedOpfsNavigatorFixture();
      const setup = createProductionPlacementSetup({
        folderBound: false,
        originalAssetCache: Promise.resolve(sharedOpfs.createPeerCache()),
        hostOverrides: {
          describeMediaFile: async () => ({
            mimeType: 'video/mp4',
            durationUs: 5 * SECOND_US,
            width: 1920,
            height: 1080,
          }),
        },
      });

      const noop = () => undefined;
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);

      const renderWorkspace = () =>
        root?.render(
          <div>
            <ProductionAssetLibraryHarness
              setup={setup}
              folderProjectBound={false}
              onAddToTimeline={(asset, fence = setup.controller.captureFence()) => {
                setup.controller.placeAtCapturedDestination(asset, fence);
              }}
            />
            <TimelinePanel
              project={setup.session.timelineProject}
              visualProject={setup.session.visualProject}
              playheadUs={0}
              playing={false}
              selectedIds={[]}
              viewport={{ originUs: 0, pixelsPerSecond: 50 }}
              onViewportChange={noop}
              autoFit={false}
              onAutoFitChange={noop}
              onTogglePlayback={noop}
              onSeek={noop}
              onToggleSelection={noop}
              onSelectClips={noop}
              onClearSelection={noop}
              onDispatch={noop}
              onMediaPlacement={(placements, tx) => setup.dispatchMediaPlacement(placements, tx)}
              folderProjectBound={false}
              onResolveLibraryAssetForPlacement={(source, surfaceGuard) =>
                setup.controller.resolve(source, {
                  toastOnError: true,
                  ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                })
              }
            />
          </div>,
        );

      await act(async () => {
        renderWorkspace();
        await flushAsync(8);
      });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
        await flushAsync();
      });

      // --- Part A (Round 8 #5): Mounted Additional + rejects equal-length corrupt OPFS copy and re-imports verified bytes ---
      const addAdditionalBtn = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Add B-Roll.mp4 from ${ADDITIONAL_ROOT} to timeline"]`,
      )!;
      expect(addAdditionalBtn).not.toBeNull();
      await act(async () => {
        addAdditionalBtn.click();
        await vi.waitFor(() => {
          expect(Object.keys(setup.session.visualProject.assets)).toHaveLength(1);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });

      const firstImportedId = Object.keys(setup.session.visualProject.assets)[0]!;
      expect(db.localAssets.get(firstImportedId)).toBeDefined();
      expect(sharedOpfs.files.has(`${firstImportedId}.bin`)).toBe(true);

      // Corrupt the OPFS copy in-place with an equal-length wrong-digest blob while Desktop's native .bin remains intact:
      const corruptAbcBytes = new Uint8Array(ABC_BYTES);
      corruptAbcBytes[0] = corruptAbcBytes[0]! ^ 0xff;
      sharedOpfs.files.set(
        `${firstImportedId}.bin`,
        new Blob([corruptAbcBytes], { type: 'video/mp4' }),
      );
      await act(async () => {
        renderWorkspace();
        await flushAsync(4);
      });

      await act(async () => {
        addAdditionalBtn.click();
        await vi.waitFor(() => {
          expect(Object.keys(setup.session.visualProject.assets)).toHaveLength(2);
          expect(setup.controller.hasActiveImports()).toBe(false);
        });
      });

      const allImportedIds = Object.keys(setup.session.visualProject.assets);
      const secondImportedId = allImportedIds.find((id) => id !== firstImportedId)!;
      expect(secondImportedId).toBeDefined();
      const secondOpfsBlob = await sharedOpfs.createPeerCache().get(secondImportedId);
      expect(secondOpfsBlob).toBeDefined();
      expect(await sha256OfBlob(secondOpfsBlob!)).toBe(ABC_SHA256);

      // --- Part B (Round 8 #6): joy-asset:// fetch failure on Desktop fails closed with 0 offline joylib-* clips ---
      const clipsBeforePrimaryFailures = setup.session.timelineProject.compositions[
        setup.session.timelineProject.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips).length;

      failJoyAssetFetch = true;
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')?.click();
        await flushAsync();
      });
      const addPrimaryBadgeBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Add 24 Badge to timeline"]',
      )!;
      expect(addPrimaryBadgeBtn).not.toBeNull();
      await act(async () => {
        addPrimaryBadgeBtn.click();
        await flushAsync(10);
      });
      expect(container.textContent).toContain('Could not add 24 Badge to this project');
      expect(
        setup.session.timelineProject.compositions[
          setup.session.timelineProject.rootCompositionId
        ]!.tracks.flatMap((track) => track.clips),
      ).toHaveLength(clipsBeforePrimaryFailures);
      failJoyAssetFetch = false;

      // --- Part C (Round 8 #6): Primary root changes before unbound Primary + AND Timeline pointer drop execute -> fails closed with 0 offline joylib-* clips ---
      livePrimaryRoot = 'E:/Switched-Primary-Library';
      livePrimaryWitness = 'witness:switched-primary-root';
      livePrimaryAssets = [];

      // 1) Assets + with stale witness captured before root switch:
      await act(async () => {
        addPrimaryBadgeBtn.click();
        await flushAsync(10);
      });
      expect(container.textContent).toContain(
        'Could not add 24 Badge to this project: The Media Library changed before 24 Badge could be added; refresh Media and try again.',
      );

      // 2) Timeline pointer drop with stale witness captured before root switch:
      const trackRow = container.querySelector<HTMLElement>(
        '[data-editor-pointer-dnd-target="timeline-track"]',
      )!;
      expect(trackRow).not.toBeNull();
      const posterCard = [...container.querySelectorAll<HTMLElement>('.asset-card')].find((node) =>
        node.textContent?.includes('Hero Poster'),
      )!;
      expect(posterCard).toBeDefined();
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        right: 1000,
        top: 0,
        bottom: 60,
        width: 1000,
        height: 60,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
      const priorElementsFromPoint = document.elementsFromPoint;
      const priorElementFromPoint = document.elementFromPoint;
      document.elementsFromPoint = () => [trackRow];
      document.elementFromPoint = () => trackRow;
      restorePoints = () => {
        document.elementsFromPoint = priorElementsFromPoint;
        document.elementFromPoint = priorElementFromPoint;
        restorePoints = undefined;
      };
      await act(async () => {
        posterCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
        document.dispatchEvent(pointerEvent('pointermove', 250, 30));
        document.dispatchEvent(pointerEvent('pointerup', 250, 30));
        await flushAsync(12);
      });

      expect(setup.toasts).toContainEqual({
        kind: 'error',
        message:
          'The Media Library changed before Hero Poster could be added; refresh Media and try again.',
      });
      const finalClips = setup.session.timelineProject.compositions[
        setup.session.timelineProject.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips);
      expect(finalClips).toHaveLength(clipsBeforePrimaryFailures);
      expect(
        finalClips.some(
          (clip) => 'assetId' in clip && LIBRARY_CATALOG_ASSET_ID_PATTERN.test(clip.assetId),
        ),
      ).toBe(false);
    } finally {
      db.close();
    }
  });

  it('closes Round 9 #3 & #4 in mounted AssetLibraryPanel + TimelinePanel: blocks > 32 MiB offline Primary drops, blocks uncached Primary drops on pre-placement root switch, and preserves Writer B’s OPFS repair when Writer A cancels', async () => {
    const largeChunk = new Uint8Array(1024 * 1024);
    largeChunk.fill(0x3c);
    const largeChunkCount = 33; // 33 MiB (> 32 MiB)
    const largeBytesTotal = largeChunk.byteLength * largeChunkCount;
    const largeHash = createHash('sha256');
    for (let i = 0; i < largeChunkCount; i += 1) {
      largeHash.update(largeChunk);
    }
    const largeSha = largeHash.digest('hex');
    const largePrimaryVideo: BrowserAsset = {
      id: `joylib-${largeSha}`,
      projectId: 'catalog-global',
      kind: 'video',
      displayName: 'Oversize-Primary.mp4',
      sha256: largeSha,
      bytes: largeBytesTotal,
      descriptor: {
        mimeType: 'video/mp4',
        durationUs: 5 * SECOND_US,
        width: 1920,
        height: 1080,
      },
      createdAt: 1_700_000_050_000,
      cloudBacked: false,
      relativePath: 'video/Oversize-Primary.mp4',
    };

    const smallBytes = new TextEncoder().encode('round9-ui-small-primary-verified-bytes');
    const smallSha = createHash('sha256').update(smallBytes).digest('hex');
    const smallPrimaryImage: BrowserAsset = {
      id: `joylib-${smallSha}`,
      projectId: 'catalog-global',
      kind: 'image',
      displayName: 'Repairable-Badge',
      sha256: smallSha,
      bytes: smallBytes.byteLength,
      descriptor: {
        mimeType: 'image/png',
        width: 640,
        height: 360,
      },
      createdAt: 1_700_000_060_000,
      cloudBacked: false,
      relativePath: 'images/Repairable-Badge.png',
    };

    let liveWitness = PRIMARY_WITNESS;
    let liveAssets: readonly BrowserAsset[] = [largePrimaryVideo, smallPrimaryImage];
    let pauseRepairFetch = false;
    let enteredRepairFetch = false;
    let releaseRepairFetch!: () => void;

    const bridge = installFolderProjectDesktopBridge({
      primaryAssets: [largePrimaryVideo, smallPrimaryImage],
      folderDisposition: { kind: 'unbound' },
      originalBytesByWitness: {
        [`${PRIMARY_WITNESS}:${smallPrimaryImage.id}`]: smallBytes,
      },
    });
    const baseInvoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (channel: string, payload?: Record<string, unknown>) => {
      if (channel === 'desktop.asset-library.get-catalog') {
        return {
          libraryRoot: liveWitness === PRIMARY_WITNESS ? PRIMARY_ROOT : 'F:/Switched-Root',
          libraryWitness: liveWitness,
          assets: liveAssets,
        };
      }
      if (channel === 'desktop.asset-library.read-original') {
        if (payload?.['witness'] !== liveWitness) {
          throw new Error('Library root changed');
        }
        return baseInvoke(channel, payload);
      }
      return baseInvoke(channel, payload);
    });

    const priorFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('Oversize-Primary.mp4') || url.includes(largePrimaryVideo.id)) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.includes('Repairable-Badge.png') || url.includes(smallPrimaryImage.id)) {
        enteredRepairFetch = true;
        if (pauseRepairFetch) {
          await new Promise<void>((resolve, reject) => {
            releaseRepairFetch = resolve;
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        if (liveWitness !== PRIMARY_WITNESS) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(smallBytes, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = priorFetch;
      restoreFetch = undefined;
    };

    const sharedOpfs = installSharedOpfsNavigatorFixture();
    let failOpfsCacheWrites = false;
    const basePeerCache = sharedOpfs.createPeerCache();
    const controllableCache = {
      isAvailable: () => basePeerCache.isAvailable(),
      hasSharedLock: () => basePeerCache.hasSharedLock(),
      supportsGuardedWrite: () => basePeerCache.supportsGuardedWrite(),
      get: (id: string) => basePeerCache.get(id),
      remove: (id: string) => basePeerCache.remove(id),
      put: async (
        desc: Parameters<typeof basePeerCache.put>[0],
        blob: Parameters<typeof basePeerCache.put>[1],
      ) => {
        if (failOpfsCacheWrites) throw new Error('QuotaExceededError');
        return basePeerCache.put(desc, blob);
      },
      putIfAbsent: async (
        desc: Parameters<typeof basePeerCache.putIfAbsent>[0],
        blob: Parameters<typeof basePeerCache.putIfAbsent>[1],
        opts?: Parameters<typeof basePeerCache.putIfAbsent>[2],
      ) => {
        if (failOpfsCacheWrites) throw new Error('QuotaExceededError');
        return basePeerCache.putIfAbsent(desc, blob, opts);
      },
      putIfAbsentOrCorrupt: async (
        desc: Parameters<typeof basePeerCache.putIfAbsentOrCorrupt>[0],
        blob: Parameters<typeof basePeerCache.putIfAbsentOrCorrupt>[1],
        opts?: Parameters<typeof basePeerCache.putIfAbsentOrCorrupt>[2],
      ) => {
        if (failOpfsCacheWrites) throw new Error('QuotaExceededError');
        return basePeerCache.putIfAbsentOrCorrupt(desc, blob, opts);
      },
      putStreamIfAbsentOrCorrupt: async (
        desc: Parameters<typeof basePeerCache.putStreamIfAbsentOrCorrupt>[0],
        openStream: Parameters<typeof basePeerCache.putStreamIfAbsentOrCorrupt>[1],
        opts?: Parameters<typeof basePeerCache.putStreamIfAbsentOrCorrupt>[2],
      ) => {
        if (failOpfsCacheWrites) {
          return new OpfsOriginalAssetCache(undefined, null).putStreamIfAbsentOrCorrupt(
            desc,
            openStream,
            opts,
          );
        }
        return basePeerCache.putStreamIfAbsentOrCorrupt(desc, openStream, opts);
      },
    } as unknown as ReturnType<typeof sharedOpfs.createPeerCache>;

    const setup = createProductionPlacementSetup({
      folderBound: false,
      originalAssetCache: Promise.resolve(controllableCache),
    });

    const noop = () => undefined;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderWorkspace = () =>
      root?.render(
        <div>
          <ProductionAssetLibraryHarness
            setup={setup}
            folderProjectBound={false}
            onAddToTimeline={(asset, fence = setup.controller.captureFence()) => {
              setup.controller.placeAtCapturedDestination(asset, fence);
            }}
          />
          <TimelinePanel
            project={setup.session.timelineProject}
            visualProject={setup.session.visualProject}
            playheadUs={0}
            playing={false}
            selectedIds={[]}
            viewport={{ originUs: 0, pixelsPerSecond: 50 }}
            onViewportChange={noop}
            autoFit={false}
            onAutoFitChange={noop}
            onTogglePlayback={noop}
            onSeek={noop}
            onToggleSelection={noop}
            onSelectClips={noop}
            onClearSelection={noop}
            onDispatch={noop}
            showToast={(msg, kind) => setup.toasts.push({ message: msg, kind })}
            onMediaPlacement={(placements, tx) => setup.dispatchMediaPlacement(placements, tx)}
            folderProjectBound={false}
            onResolveLibraryAssetForPlacement={async (source, surfaceGuard) => {
              const res = await setup.controller.resolve(source, {
                toastOnError: true,
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              });
              if (
                failOpfsCacheWrites &&
                res.kind === 'passthrough' &&
                source.asset.id === smallPrimaryImage.id
              ) {
                // Switch Primary root AFTER controller.resolve returns passthrough and BEFORE TimelinePanel runs prepareAttachment():
                liveWitness = 'witness:switched-before-timeline-attach';
                liveAssets = [];
              }
              return res;
            }}
          />
        </div>,
      );

    await act(async () => {
      renderWorkspace();
      await flushAsync(8);
    });

    const trackRow = container.querySelector<HTMLElement>(
      '[data-editor-pointer-dnd-target="timeline-track"]',
    )!;
    expect(trackRow).not.toBeNull();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1000,
      top: 0,
      bottom: 60,
      width: 1000,
      height: 60,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const priorElementsFromPoint = document.elementsFromPoint;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementsFromPoint = () => [trackRow];
    document.elementFromPoint = () => trackRow;
    restorePoints = () => {
      document.elementsFromPoint = priorElementsFromPoint;
      document.elementFromPoint = priorElementFromPoint;
      restorePoints = undefined;
    };

    // 1) Round 9 #3a: > 32 MiB Primary card dropped onto TimelinePanel when joy-asset:// is 404 -> 0 clips attached!
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flushAsync();
    });
    const oversizeCard = [...container.querySelectorAll<HTMLElement>('.asset-card')].find((node) =>
      node.textContent?.includes('Oversize-Primary.mp4'),
    )!;
    expect(oversizeCard).toBeDefined();
    await act(async () => {
      oversizeCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 200, 30));
      document.dispatchEvent(pointerEvent('pointerup', 200, 30));
      await flushAsync(12);
    });
    expect(setup.toasts).toContainEqual({
      kind: 'error',
      message:
        'The Media Library changed before Oversize-Primary.mp4 could be added; refresh Media and try again.',
    });
    expect(
      setup.session.timelineProject.compositions[
        setup.session.timelineProject.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips),
    ).toHaveLength(0);

    // 2) Round 9 #3b: Small Primary card dropped onto TimelinePanel when OPFS write fails and Primary root changes right before placement -> 0 clips attached!
    failOpfsCacheWrites = true;
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')?.click();
      await flushAsync();
    });
    const smallCard = [...container.querySelectorAll<HTMLElement>('.asset-card')].find((node) =>
      node.textContent?.includes('Repairable-Badge'),
    )!;
    expect(smallCard).toBeDefined();
    await act(async () => {
      smallCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 220, 30));
      document.dispatchEvent(pointerEvent('pointerup', 220, 30));
      await flushAsync(12);
    });
    expect(setup.toasts).toContainEqual({
      kind: 'error',
      message: expect.stringContaining(
        'The Media Library changed before Repairable-Badge could be added; refresh Media and try again.',
      ),
    });
    expect(
      setup.session.timelineProject.compositions[
        setup.session.timelineProject.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips),
    ).toHaveLength(0);

    // 3) Round 9 #4: AssetLibraryPanel + repair race — Writer A sees corrupt OPFS entry, Writer B repairs it while Writer A fetches, Writer A is cancelled -> Writer B's valid OPFS copy survives intact!
    failOpfsCacheWrites = false;
    liveWitness = PRIMARY_WITNESS;
    liveAssets = [largePrimaryVideo, smallPrimaryImage];
    const corruptSmallBytes = new Uint8Array(smallBytes);
    corruptSmallBytes[0] = corruptSmallBytes[0]! ^ 0xff;
    sharedOpfs.files.set(
      `${smallPrimaryImage.id}.bin`,
      new Blob([corruptSmallBytes], { type: 'image/png' }),
    );
    sharedOpfs.operations.length = 0;

    // Force placeDirectCatalogAsset in AssetLibraryPanel (Writer A) to fetch over joy-asset:// and pause:
    pauseRepairFetch = true;
    enteredRepairFetch = false;
    const addSmallBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add Repairable-Badge to timeline"]',
    )!;
    expect(addSmallBtn).not.toBeNull();

    // Let controller.resolve pass quickly using a temporary pre-verified read-original while OPFS write is temporarily suppressed ONLY during controller.resolve,
    // so placeDirectCatalogAsset (Assets + repair path at AssetLibraryPanel.tsx:1016) itself sees the corrupt OPFS blob and runs joy-asset:// fetch!
    failOpfsCacheWrites = true;
    await act(async () => {
      addSmallBtn.click();
      await vi.waitFor(() => {
        expect(enteredRepairFetch).toBe(true);
      });
    });
    failOpfsCacheWrites = false;

    // Writer B repairs the corrupt OPFS entry with valid bytes while Writer A is paused in fetch:
    const writerBCache = sharedOpfs.createPeerCache();
    expect(
      await writerBCache.putIfAbsentOrCorrupt(
        {
          assetId: smallPrimaryImage.id,
          sha256: smallSha,
          bytes: smallBytes.byteLength,
          mimeType: 'image/png',
        },
        new Blob([smallBytes], { type: 'image/png' }),
      ),
    ).toBe(true);
    expect(await sha256Hex((await writerBCache.get(smallPrimaryImage.id))!)).toBe(smallSha);

    // Cancel Writer A via the rendered UI Cancel button (and release fetch so even if Writer A raced past fetch, cancellation cannot delete Writer B's copy):
    const cancelBtn = container
      .querySelector<HTMLElement>('.dropped-import-progress')
      ?.querySelector<HTMLButtonElement>('button');
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
      releaseRepairFetch?.();
      await flushAsync(10);
    });

    expect(sharedOpfs.operations).not.toContain(`remove:${smallPrimaryImage.id}.bin`);
    const survivingBlob = await writerBCache.get(smallPrimaryImage.id);
    expect(survivingBlob).toBeDefined();
    expect(await sha256Hex(survivingBlob!)).toBe(smallSha);
  });

  it('keeps droppedImportProgress and active Cancel signal live while TimelinePanel pointer-drop awaits prepareAttachment(), aborting cleanly with 0 clips attached (Round 10 #4)', async () => {
    const chunkBytes = 1024 * 1024;
    const chunkCount = 33; // 33 MiB (> 32 MiB)
    const totalBytes = chunkBytes * chunkCount;
    const chunkBuf = new Uint8Array(chunkBytes).fill(0x42);
    const hasher = createHash('sha256');
    for (let i = 0; i < chunkCount; i += 1) {
      hasher.update(chunkBuf);
    }
    const largeSha = hasher.digest('hex');
    const largePrimaryAsset: BrowserAsset = {
      id: `joylib-${largeSha}`,
      projectId: 'catalog-global',
      kind: 'video',
      displayName: 'CancelDuringPrepare33M.mp4',
      sha256: largeSha,
      bytes: totalBytes,
      descriptor: {
        mimeType: 'video/mp4',
        durationUs: 3 * SECOND_US,
        width: 1920,
        height: 1080,
      },
      createdAt: 1_700_000_090_000,
      cloudBacked: false,
      relativePath: 'video/CancelDuringPrepare33M.mp4',
    };

    installFolderProjectDesktopBridge({
      primaryAssets: [largePrimaryAsset],
      folderDisposition: { kind: 'unbound' },
    });

    let enteredPrepareProbe = false;
    let prepareProbeSignalAborted = false;
    const priorFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('CancelDuringPrepare33M.mp4') && !url.includes(largePrimaryAsset.id)) {
        return new Response('Not Found', { status: 404 });
      }
      const rawHeaders = init?.headers;
      const rangeHeader =
        rawHeaders instanceof Headers
          ? rawHeaders.get('Range')
          : Array.isArray(rawHeaders)
            ? rawHeaders.find(([key]) => key.toLowerCase() === 'range')?.[1]
            : (rawHeaders as Record<string, string> | undefined)?.['Range'];
      if (rangeHeader === 'bytes=0-0') {
        enteredPrepareProbe = true;
        await new Promise<void>((_resolve, reject) => {
          if (init?.signal?.aborted) {
            prepareProbeSignalAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          init?.signal?.addEventListener(
            'abort',
            () => {
              prepareProbeSignalAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      }
      let emitted = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (emitted >= chunkCount) {
            ctrl.close();
            return;
          }
          emitted += 1;
          ctrl.enqueue(chunkBuf);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    }) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = priorFetch;
      restoreFetch = undefined;
    };

    // Unavailable OPFS forces prepareAttachment() to run its pre-attachment Range availability probe:
    const setup = createProductionPlacementSetup({
      folderBound: false,
      originalAssetCache: Promise.resolve(new OpfsOriginalAssetCache(undefined, null)),
    });

    const noop = () => undefined;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    function TimelineDropCancelHarness() {
      const [progress, setProgress] = useState<DroppedImportProgressState | undefined>(() =>
        setup.getDroppedImportProgress(),
      );
      useEffect(() => setup.subscribeDroppedImportProgress(setProgress), []);
      return (
        <div>
          <ProductionAssetLibraryHarness
            setup={setup}
            folderProjectBound={false}
            onAddToTimeline={(asset, fence = setup.controller.captureFence()) => {
              setup.controller.placeAtCapturedDestination(asset, fence);
            }}
          />
          <TimelinePanel
            project={setup.session.timelineProject}
            visualProject={setup.session.visualProject}
            playheadUs={0}
            playing={false}
            selectedIds={[]}
            viewport={{ originUs: 0, pixelsPerSecond: 50 }}
            onViewportChange={noop}
            autoFit={false}
            onAutoFitChange={noop}
            onTogglePlayback={noop}
            onSeek={noop}
            onToggleSelection={noop}
            onSelectClips={noop}
            onClearSelection={noop}
            onDispatch={noop}
            {...(progress === undefined ? {} : { droppedImportProgress: progress })}
            onCancelDroppedImport={() => setup.cancelDroppedImport()}
            showToast={(msg, kind) => setup.toasts.push({ message: msg, kind })}
            onMediaPlacement={(placements, tx) => setup.dispatchMediaPlacement(placements, tx)}
            folderProjectBound={false}
            onResolveLibraryAssetForPlacement={(source, surfaceGuard, commitInQueue) =>
              setup.controller.resolve(source, {
                toastOnError: true,
                ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
                ...(commitInQueue === undefined ? {} : { commitInQueue }),
              })
            }
          />
        </div>
      );
    }

    await act(async () => {
      root?.render(<TimelineDropCancelHarness />);
      await flushAsync(8);
    });

    const trackRow = container.querySelector<HTMLElement>(
      '[data-editor-pointer-dnd-target="timeline-track"]',
    )!;
    expect(trackRow).not.toBeNull();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1000,
      top: 0,
      bottom: 60,
      width: 1000,
      height: 60,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const priorElementsFromPoint = document.elementsFromPoint;
    const priorElementFromPoint = document.elementFromPoint;
    document.elementsFromPoint = () => [trackRow];
    document.elementFromPoint = () => trackRow;
    restorePoints = () => {
      document.elementsFromPoint = priorElementsFromPoint;
      document.elementFromPoint = priorElementFromPoint;
      restorePoints = undefined;
    };

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flushAsync();
    });
    const largeCard = [...container.querySelectorAll<HTMLElement>('.asset-card')].find((node) =>
      node.textContent?.includes('CancelDuringPrepare33M.mp4'),
    )!;
    expect(largeCard).toBeDefined();

    await act(async () => {
      largeCard.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      document.dispatchEvent(pointerEvent('pointermove', 240, 30));
      document.dispatchEvent(pointerEvent('pointerup', 240, 30));
      await vi.waitFor(
        () => {
          expect(enteredPrepareProbe).toBe(true);
        },
        { timeout: 10_000 },
      );
    });

    // While paused INSIDE prepareAttachment(), droppedImportProgress and its Cancel button are STILL live!
    expect(setup.getDroppedImportProgress()).toBeDefined();
    const cancelBtn = container
      .querySelector<HTMLElement>('.dropped-import-progress')
      ?.querySelector<HTMLButtonElement>('button');
    expect(cancelBtn).toBeDefined();
    expect(cancelBtn?.textContent).toBe('Cancel');

    await act(async () => {
      cancelBtn!.click();
      await flushAsync(10);
    });

    expect(prepareProbeSignalAborted).toBe(true);
    expect(setup.getDroppedImportProgress()).toBeUndefined();
    expect(container.querySelector('.dropped-import-progress')).toBeNull();
    expect(setup.toasts.filter((t) => t.kind === 'error')).toEqual([]);
    expect(
      setup.session.timelineProject.compositions[
        setup.session.timelineProject.rootCompositionId
      ]!.tracks.flatMap((track) => track.clips),
    ).toHaveLength(0);
  });
});
