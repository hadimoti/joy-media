import type { AudioState, CommandTransaction } from '@joy-media/commands';
import type {
  AnimationDescriptorV1,
  AssetRecordV1,
  JoyProjectV1,
  SpikeProject,
} from '@joy-media/project-schema';
import { createSha256 } from '@joy-media/workflow-engine';
import { withProjectAudio } from './audio-session.js';
import { sha256OfBlob } from './blob-sha256.js';
import type {
  BrowserAsset,
  BrowserAssetRegistration,
  BrowserControlPlaneClient,
} from './control-plane-client.js';
import {
  readDesktopLibraryOriginal,
  revokeDesktopDroppedFileTickets,
  resolveDesktopAssetUrl,
  type DesktopAssetCatalog,
} from './desktop-client.js';
import type { DroppedImportProgressState } from './DroppedImportProgress.js';
import type { EditorSession } from './editor-session.js';
import {
  folderMediaPreview,
  inspectFolderMediaImport,
  supportsFolderStreamImport,
} from './folder-media-preview.js';
import { integrityClaims } from './media-identity.js';
import {
  assertFolderImportAttachable,
  describeMedia,
  importLibraryFolderMedia,
  reserveLibraryFolderMedia,
  type FolderLibraryTicket,
  type DroppedMediaImportOptions,
  type FolderMediaImportTarget,
} from './media-import.js';
import { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import type { ProjectOperationLedger } from './project-operation-ledger.js';
import { timelineCompositionView, timelineViewLocalTime } from './timeline-composition-view.js';
import { buildTimelineMediaImportTransaction } from './timeline-media-import.js';
import {
  applyTimelineMediaPlacement,
  type TimelineClipCopy,
  type TimelineMediaPlacement,
} from './timeline-media-placement.js';

export interface WitnessedLibrarySource {
  readonly ticket?: FolderLibraryTicket;
  readonly witness: string;
  readonly asset: BrowserAsset;
  readonly isAdditional?: boolean;
}

export interface LibraryPlacementDestination {
  readonly compositionId: string;
  readonly instancePath: readonly string[];
}

export function sameLibraryPlacementDestination(
  a: LibraryPlacementDestination,
  b: LibraryPlacementDestination,
): boolean {
  return (
    a.compositionId === b.compositionId &&
    a.instancePath.length === b.instancePath.length &&
    a.instancePath.every((id, index) => id === b.instancePath[index])
  );
}

export interface LibraryPlacementSurfaceGuard {
  readonly isCurrent?: () => boolean;
  readonly signal?: AbortSignal;
}

export interface LibraryPlacementFence {
  readonly destination: LibraryPlacementDestination;
  readonly rootPlayheadUs?: number;
  readonly isCurrent: () => boolean;
  readonly signal?: AbortSignal;
}

export type LibraryPlacementResolution =
  | {
      readonly kind: 'resolved';
      readonly asset: BrowserAsset;
      readonly reused?: true;
      readonly fence?: LibraryPlacementFence;
      readonly prepareAttachment?: () => Promise<void>;
      readonly publishOnApproval?: () => Promise<void>;
      readonly expiresAt?: number;
      readonly rollbackAttachment?: () => Promise<void>;
      readonly markAttached?: () => void;
    }
  | {
      readonly kind: 'passthrough';
      readonly fence?: LibraryPlacementFence;
      readonly verifiedAsset?: BrowserAsset;
      readonly prepareAttachment?: () => Promise<void>;
    }
  | { readonly kind: 'aborted' };

export const FOLDER_IMPORTED_ASSET_ID_PATTERN = /^folder-import-[a-f0-9]{32}$/u;
import { LIBRARY_CATALOG_ASSET_ID_PATTERN } from './editor-pointer-dnd.js';
export { LIBRARY_CATALOG_ASSET_ID_PATTERN };
const MAX_WITNESSED_METADATA_PROBE_BYTES = 32 * 1024 * 1024;

/** Once a workspace witnesses a folder, a later unbound response cannot authorize library fallback. */
export function createLibraryPlacementFolderAuthority(
  projectId: string,
  inspect: typeof inspectFolderMediaImport = inspectFolderMediaImport,
) {
  let witnessedFolder = false;
  return {
    isFolderBound: () => witnessedFolder,
    inspectFolderImport: async (targetId: string): ReturnType<typeof inspectFolderMediaImport> => {
      if (targetId !== projectId) return { kind: 'unavailable' };
      if (inspect === inspectFolderMediaImport && !supportsFolderStreamImport()) {
        return { kind: 'unbound' };
      }
      const disposition = await inspect(targetId).catch(() => ({ kind: 'unavailable' as const }));
      if (disposition.kind === 'ready') witnessedFolder = true;
      if (witnessedFolder && disposition.kind === 'unbound') return { kind: 'unavailable' };
      return disposition;
    },
  };
}

export function isPlaceableCatalogBrowserAsset(value: unknown): value is BrowserAsset {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const descriptor = record['descriptor'];
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return false;
  const mimeType = (descriptor as Record<string, unknown>)['mimeType'];
  return (
    typeof record['id'] === 'string' &&
    LIBRARY_CATALOG_ASSET_ID_PATTERN.test(record['id']) &&
    record['sha256'] === record['id'].slice('joylib-'.length) &&
    (record['kind'] === 'image' || record['kind'] === 'audio' || record['kind'] === 'video') &&
    typeof record['displayName'] === 'string' &&
    Number.isSafeInteger(record['bytes']) &&
    Number(record['bytes']) > 0 &&
    typeof mimeType === 'string' &&
    mimeType.startsWith(`${String(record['kind'])}/`)
  );
}

export async function findReusableFolderImportedLibraryAsset(options: {
  readonly projectId: string;
  readonly projectAssets: Readonly<Record<string, AssetRecordV1>>;
  readonly sourceAsset: BrowserAsset;
  readonly missingAssetIds?: ReadonlySet<string> | undefined;
  readonly probeFolderAsset?: (projectId: string, record: AssetRecordV1) => Promise<boolean>;
}): Promise<BrowserAsset | undefined> {
  const {
    projectId,
    projectAssets,
    sourceAsset,
    missingAssetIds,
    probeFolderAsset = async (targetProjectId, record) => {
      const preview = await folderMediaPreview(
        targetProjectId,
        record,
        integrityClaims(record, undefined),
        'probe',
      );
      return preview.kind === 'available';
    },
  } = options;
  for (const record of Object.values(projectAssets)) {
    if (
      !FOLDER_IMPORTED_ASSET_ID_PATTERN.test(record.id) ||
      record.kind !== sourceAsset.kind ||
      record.sha256 !== sourceAsset.sha256 ||
      record.bytes !== sourceAsset.bytes ||
      missingAssetIds?.has(record.id) === true
    ) {
      continue;
    }
    const available = await probeFolderAsset(projectId, record).catch(() => false);
    if (!available) continue;
    const durationUs = record.descriptor?.durationUs ?? sourceAsset.descriptor.durationUs;
    const width = record.descriptor?.width ?? sourceAsset.descriptor.width;
    const height = record.descriptor?.height ?? sourceAsset.descriptor.height;
    const animation = record.descriptor?.animation ?? sourceAsset.descriptor.animation;
    return {
      id: record.id,
      projectId,
      kind: sourceAsset.kind,
      displayName: record.displayName || sourceAsset.displayName,
      sha256: sourceAsset.sha256,
      bytes: sourceAsset.bytes,
      descriptor: {
        mimeType: record.descriptor?.mimeType ?? sourceAsset.descriptor.mimeType,
        ...(durationUs === undefined ? {} : { durationUs }),
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(animation === undefined ? {} : { animation }),
      },
      createdAt: sourceAsset.createdAt,
      cloudBacked: false,
    };
  }
  return undefined;
}

export async function importLibraryFolderAssetToProject(
  options: DroppedMediaImportOptions,
  target: FolderMediaImportTarget,
  source: WitnessedLibrarySource,
): Promise<{
  readonly kind: 'imported';
  readonly asset: BrowserAsset;
  readonly cleanupWarning?: true;
}> {
  const imported = await importLibraryFolderMedia(options, target, source);
  const receipt = imported.folderReceipts?.[0];
  if (receipt === undefined)
    throw new Error(imported.failures[0]?.message ?? 'Library import was cancelled.');
  const mergedDescriptor = {
    ...receipt.asset.descriptor,
    ...(receipt.asset.descriptor.durationUs === undefined &&
    source.asset.descriptor.durationUs !== undefined
      ? { durationUs: source.asset.descriptor.durationUs }
      : {}),
    ...(receipt.asset.descriptor.width === undefined && source.asset.descriptor.width !== undefined
      ? { width: source.asset.descriptor.width }
      : {}),
    ...(receipt.asset.descriptor.height === undefined &&
    source.asset.descriptor.height !== undefined
      ? { height: source.asset.descriptor.height }
      : {}),
    ...(receipt.asset.descriptor.animation === undefined &&
    source.asset.descriptor.animation !== undefined
      ? { animation: source.asset.descriptor.animation }
      : {}),
  };
  const asset: BrowserAsset = {
    ...receipt.asset,
    descriptor: mergedDescriptor,
  };
  return {
    kind: 'imported',
    asset,
    ...(receipt.cleanupWarning ? { cleanupWarning: true as const } : {}),
  };
}

export interface ConfirmedLibraryFolderPublication {
  readonly kind: 'confirmed';
  readonly projectId: string;
  readonly asset: BrowserAsset;
  readonly revision?: string;
  readonly cleanupWarning?: true;
}

export type RetainedFolderPublication =
  | ConfirmedLibraryFolderPublication
  | {
      readonly kind: 'reported-retained' | 'unresolved';
      readonly projectId: string;
      // A local reconciliation key is not a native asset identity.
      readonly receiptId: string;
      readonly assetId?: string;
      readonly displayName?: string;
      readonly detail: string;
      readonly cleanupWarning?: true;
    };

export function folderPublicationAssetId(record: RetainedFolderPublication): string {
  return record.kind === 'confirmed' ? record.asset.id : record.receiptId;
}

export function retainedFolderPublicationKey(record: RetainedFolderPublication): string {
  return JSON.stringify([record.projectId, record.kind, folderPublicationAssetId(record)]);
}

export function writeFolderPublicationToLedger(
  operationLedger: ProjectOperationLedger,
  record: RetainedFolderPublication,
  revision: number,
  attached: boolean,
): void {
  const id = 'folder-publication:' + record.kind + ':' + folderPublicationAssetId(record);
  const fingerprint =
    record.kind === 'confirmed'
      ? JSON.stringify([record.asset.id, record.asset.sha256, record.asset.bytes])
      : record.receiptId;
  operationLedger.begin({
    id,
    type: 'import',
    fingerprint,
    revision,
  });
  operationLedger.finish(id, attached ? 'applied' : 'review', {
    resultRef: JSON.stringify({
      ...record,
      // Historical outcome at attachment commit, not current undo/redo membership.
      attachment: attached ? 'attached' : 'not-attached',
    }),
    ...(record.kind !== 'confirmed' ? { error: record.detail } : {}),
  });
}

export function createFolderPublicationPersister(options: {
  readonly operationLedger: ProjectOperationLedger;
  readonly getRevision: () => number;
  readonly assertWriterActive?: () => void;
  readonly pendingRecords?: Map<
    string,
    { readonly record: RetainedFolderPublication; readonly attached: boolean }
  >;
}): (record: RetainedFolderPublication, attached?: boolean) => boolean {
  return (record: RetainedFolderPublication, attached = false): boolean => {
    const key = retainedFolderPublicationKey(record);
    const effectiveAttached = attached || options.pendingRecords?.get(key)?.attached === true;
    options.pendingRecords?.set(key, { record, attached: effectiveAttached });
    try {
      options.assertWriterActive?.();
      writeFolderPublicationToLedger(
        options.operationLedger,
        record,
        options.getRevision(),
        effectiveAttached,
      );
      options.pendingRecords?.delete(key);
      return true;
    } catch {
      return false;
    }
  };
}

export function commitLiveProjectAudioState(
  session: EditorSession,
  audioStateRef: { current: AudioState },
  next: AudioState,
): AudioState {
  session.replaceVisualProject(withProjectAudio(session.visualProject, next));
  audioStateRef.current = next;
  return next;
}

export function applyLiveTimelineMediaPlacement(
  session: EditorSession,
  audioStateRef: { current: AudioState },
  transaction: CommandTransaction,
  placements: readonly TimelineMediaPlacement[],
  copies: readonly TimelineClipCopy[] = [],
): AudioState {
  const nextAudio = applyTimelineMediaPlacement(
    session,
    audioStateRef.current,
    transaction,
    placements,
    copies,
  );
  audioStateRef.current = nextAudio;
  return nextAudio;
}

export interface DesktopProjectImportBridge {
  readonly channels?: readonly string[];
  invoke(channel: string, payload?: unknown): Promise<unknown>;
}

const NATIVE_PROJECT_IMPORT_CHANNELS = [
  'desktop.media.project.import.asset.begin',
  'desktop.media.project.import.asset.chunk',
  'desktop.media.project.import.asset.finish',
  'desktop.media.project.import.commit',
  'desktop.media.project.import.abort',
] as const;

const UNBOUND_PROJECT_IMPORT_CHUNK_BYTES = 8 * 1024 * 1024;

function asNativeProjectImportBridge(bridge: unknown): DesktopProjectImportBridge | undefined {
  if (typeof bridge !== 'object' || bridge === null) return undefined;
  const candidate = bridge as {
    readonly channels?: unknown;
    readonly invoke?: unknown;
  };
  if (typeof candidate.invoke !== 'function' || !Array.isArray(candidate.channels)) {
    return undefined;
  }
  const channels = candidate.channels as readonly unknown[];
  if (!NATIVE_PROJECT_IMPORT_CHANNELS.every((channel) => channels.includes(channel))) {
    return undefined;
  }
  return candidate as DesktopProjectImportBridge;
}

export async function findReusableUnboundImportedLibraryAsset(options: {
  readonly projectId: string;
  readonly projectAssets: Readonly<Record<string, AssetRecordV1>>;
  readonly sourceAsset: BrowserAsset;
  readonly missingAssetIds?: ReadonlySet<string> | undefined;
  readonly originalAssetCache: Promise<
    Partial<Pick<OpfsOriginalAssetCache, 'get' | 'isAvailable'>>
  >;
  readonly isDesktopHost?: boolean | undefined;
  readonly desktopBridge?: unknown;
}): Promise<BrowserAsset | undefined> {
  const {
    projectId,
    projectAssets,
    sourceAsset,
    missingAssetIds,
    originalAssetCache,
    isDesktopHost,
    desktopBridge,
  } = options;
  const rawBridge =
    desktopBridge ??
    (typeof window !== 'undefined'
      ? (window as unknown as { joyDesktop?: unknown }).joyDesktop
      : undefined);
  const desktopMode = isDesktopHost === true || rawBridge !== undefined;
  const nativeBridge = asNativeProjectImportBridge(rawBridge);
  if (desktopMode && nativeBridge === undefined) return undefined;
  const candidates = Object.values(projectAssets).filter(
    (record) =>
      !LIBRARY_CATALOG_ASSET_ID_PATTERN.test(record.id) &&
      record.kind === sourceAsset.kind &&
      record.sha256 === sourceAsset.sha256 &&
      record.bytes === sourceAsset.bytes &&
      missingAssetIds?.has(record.id) !== true,
  );
  if (candidates.length === 0) return undefined;
  const cache = await originalAssetCache.catch(() => undefined);
  if (cache === undefined || typeof cache.get !== 'function') return undefined;
  if (typeof cache.isAvailable === 'function' && !cache.isAvailable()) return undefined;
  for (const record of candidates) {
    const cached = await cache.get(record.id).catch(() => undefined);
    if (cached === undefined || cached.size !== sourceAsset.bytes) continue;
    const cachedSha256 = await sha256OfBlob(cached).catch(() => undefined);
    if (cachedSha256 !== sourceAsset.sha256) continue;
    if (nativeBridge !== undefined) {
      const probe = await nativeBridge
        .invoke('desktop.media.project.import.asset.begin', {
          action: 'probe-committed',
          assetId: record.id,
          sha256: sourceAsset.sha256,
          bytes: sourceAsset.bytes,
        })
        .catch(() => undefined);
      const nativeAvailable =
        typeof probe === 'object' &&
        probe !== null &&
        (('available' in probe && (probe as { readonly available?: unknown }).available === true) ||
          ('ok' in probe &&
            (probe as { readonly ok?: unknown }).ok === true &&
            typeof (probe as { readonly data?: unknown }).data === 'object' &&
            (probe as { readonly data?: { readonly available?: unknown } | null }).data
              ?.available === true));
      if (!nativeAvailable) continue;
    }
    const durationUs = record.descriptor?.durationUs ?? sourceAsset.descriptor.durationUs;
    const width = record.descriptor?.width ?? sourceAsset.descriptor.width;
    const height = record.descriptor?.height ?? sourceAsset.descriptor.height;
    const animation = record.descriptor?.animation ?? sourceAsset.descriptor.animation;
    return {
      id: record.id,
      projectId,
      kind: sourceAsset.kind,
      displayName: record.displayName || sourceAsset.displayName,
      sha256: sourceAsset.sha256,
      bytes: sourceAsset.bytes,
      descriptor: {
        mimeType: record.descriptor?.mimeType ?? sourceAsset.descriptor.mimeType,
        ...(durationUs === undefined ? {} : { durationUs }),
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(animation === undefined ? {} : { animation }),
      },
      createdAt: sourceAsset.createdAt,
      cloudBacked: false,
    };
  }
  return undefined;
}

export interface UnboundAdditionalImportInput {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly file: File;
  readonly sourceAsset: BrowserAsset;
  readonly descriptor: BrowserAsset['descriptor'];
  readonly desktopBridge?: unknown;
  readonly client: Pick<
    BrowserControlPlaneClient,
    'ensureProject' | 'registerAsset' | 'uploadAssetOriginal'
  >;
  readonly originalAssetCache: Promise<
    Pick<OpfsOriginalAssetCache, 'put'> &
      Partial<
        Pick<
          OpfsOriginalAssetCache,
          | 'isAvailable'
          | 'get'
          | 'remove'
          | 'supportsGuardedWrite'
          | 'putIfAbsent'
          | 'putIfAbsentOrCorrupt'
        >
      >
  >;
  readonly stillWanted: () => boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { ratio: number; message: string }) => void;
}

export class IncompleteImportCleanupError extends Error {
  readonly retryCleanup: () => Promise<void>;

  constructor(message: string, retryCleanup: () => Promise<void>) {
    super(message);
    this.name = 'IncompleteImportCleanupError';
    this.retryCleanup = retryCleanup;
  }
}

function nativeResultFailureMessage(result: unknown, fallbackMessage: string): string | undefined {
  if (
    typeof result === 'object' &&
    result !== null &&
    'ok' in result &&
    (result as { readonly ok?: unknown }).ok === false
  ) {
    const errorValue = (result as { readonly error?: unknown }).error;
    return typeof errorValue === 'string' && errorValue.length > 0 ? errorValue : fallbackMessage;
  }
  return undefined;
}

export interface StagedUnboundAdditionalImport {
  readonly asset: BrowserAsset;
  readonly commit: () => Promise<void>;
  readonly rollback: (options?: { readonly includeCommitted?: boolean }) => Promise<void>;
  readonly settleAttached?: () => Promise<void>;
}

export async function importUnboundAdditionalOriginalToProject(
  input: UnboundAdditionalImportInput,
): Promise<StagedUnboundAdditionalImport | undefined> {
  const {
    projectId,
    projectTitle,
    file,
    sourceAsset,
    descriptor,
    desktopBridge,
    client,
    originalAssetCache,
    stillWanted,
    signal,
    onProgress,
  } = input;
  const isWanted = () => stillWanted() && signal?.aborted !== true;
  if (!isWanted()) return undefined;
  const assetId = `asset-${sourceAsset.sha256.slice(0, 16)}-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const registration: BrowserAssetRegistration = {
    id: assetId,
    kind: sourceAsset.kind,
    displayName: sourceAsset.displayName,
    sha256: sourceAsset.sha256,
    bytes: file.size,
    descriptor,
    locations: [{ kind: 'opfs-cache', ref: `opfs-${sourceAsset.sha256.slice(0, 32)}` }],
  };
  const cache = await originalAssetCache;
  if (!isWanted()) return undefined;

  const nativeBridge = asNativeProjectImportBridge(desktopBridge);
  const importId = nativeBridge === undefined ? undefined : crypto.randomUUID();
  let state: 'staged' | 'committing' | 'committed' | 'rollback-failed' | 'rolled-back' = 'staged';
  let nativeImportStarted = false;
  let nativeCleanupPending = false;
  let nativeCommitted = false;
  let cacheWriteStarted = false;
  let cacheCleanupPending = false;
  const retryCleanup = (): Promise<void> => rollback({ includeCommitted: nativeCommitted });

  const rollback = async (rollbackOptions?: {
    readonly includeCommitted?: boolean;
  }): Promise<void> => {
    if (state === 'rolled-back') return;
    if (state === 'committed' && rollbackOptions?.includeCommitted !== true) return;
    if (state === 'committed') {
      state = 'rollback-failed';
    }
    let firstError: Error | undefined;
    if (
      nativeBridge !== undefined &&
      importId !== undefined &&
      nativeImportStarted &&
      nativeCleanupPending
    ) {
      try {
        const abortResult = await nativeBridge.invoke('desktop.media.project.import.abort', {
          importId,
          ...(nativeCommitted ? { rollbackCommitted: true } : {}),
        });
        const failure = nativeResultFailureMessage(
          abortResult,
          'Project import media cleanup is incomplete.',
        );
        if (failure !== undefined) {
          throw new Error(failure);
        }
        nativeCleanupPending = false;
      } catch (error) {
        firstError = error instanceof Error ? error : new Error(String(error));
      }
    } else {
      nativeCleanupPending = false;
    }

    if (cacheWriteStarted && cacheCleanupPending) {
      if (typeof cache.remove === 'function') {
        try {
          await cache.remove(assetId);
          cacheCleanupPending = false;
        } catch (error) {
          firstError ??= error instanceof Error ? error : new Error(String(error));
        }
      } else {
        cacheCleanupPending = false;
      }
    } else {
      cacheCleanupPending = false;
    }

    if (firstError !== undefined) {
      state = 'rollback-failed';
      throw new IncompleteImportCleanupError(firstError.message, retryCleanup);
    }
    state = 'rolled-back';
  };

  try {
    if (nativeBridge !== undefined && importId !== undefined) {
      const invoke = nativeBridge.invoke.bind(nativeBridge);
      onProgress?.({
        ratio: 0.2,
        message: `Staging ${sourceAsset.displayName} for this project...`,
      });
      nativeImportStarted = true;
      nativeCleanupPending = true;
      const beginResult = await invoke('desktop.media.project.import.asset.begin', {
        importId,
        id: registration.id,
        kind: registration.kind,
        displayName: registration.displayName,
        sha256: registration.sha256,
        bytes: registration.bytes,
        descriptor: registration.descriptor,
      });
      const beginFailure = nativeResultFailureMessage(
        beginResult,
        'Project import media could not be staged.',
      );
      if (beginFailure !== undefined) throw new Error(beginFailure);
      if (!isWanted()) {
        await rollback();
        return undefined;
      }
      let offset = 0;
      while (offset < file.size) {
        if (!isWanted()) {
          await rollback();
          return undefined;
        }
        const piece = new Uint8Array(
          await file
            .slice(offset, Math.min(file.size, offset + UNBOUND_PROJECT_IMPORT_CHUNK_BYTES))
            .arrayBuffer(),
        );
        if (!isWanted()) {
          await rollback();
          return undefined;
        }
        const chunkResult = await invoke('desktop.media.project.import.asset.chunk', {
          importId,
          assetId: registration.id,
          offset,
          bytes: piece,
        });
        const chunkFailure = nativeResultFailureMessage(
          chunkResult,
          'Project import chunk upload failed.',
        );
        if (chunkFailure !== undefined) throw new Error(chunkFailure);
        offset += piece.byteLength;
        if (!isWanted()) {
          await rollback();
          return undefined;
        }
        onProgress?.({
          ratio: 0.2 + 0.5 * (offset / Math.max(1, file.size)),
          message: `Staging ${sourceAsset.displayName} for this project...`,
        });
      }
      const finishResult = await invoke('desktop.media.project.import.asset.finish', {
        importId,
        assetId: registration.id,
      });
      const finishFailure = nativeResultFailureMessage(
        finishResult,
        'Project import media verification failed.',
      );
      if (finishFailure !== undefined) throw new Error(finishFailure);
      if (!isWanted()) {
        await rollback();
        return undefined;
      }
    } else {
      await client.ensureProject(projectId, projectTitle);
      if (!isWanted()) {
        await rollback();
        return undefined;
      }
    }

    onProgress?.({ ratio: 0.85, message: `Saving ${sourceAsset.displayName} locally...` });
    const cacheDescriptor = {
      assetId: registration.id,
      sha256: registration.sha256,
      bytes: registration.bytes,
      mimeType: registration.descriptor.mimeType,
    };
    cacheWriteStarted = true;
    cacheCleanupPending = true;
    if (cache.supportsGuardedWrite?.() === true && cache.putIfAbsent !== undefined) {
      const stored = await cache.putIfAbsent(cacheDescriptor, file, { stillWanted: isWanted });
      if (!stored && !isWanted()) {
        await rollback();
        return undefined;
      }
    } else {
      if (!isWanted()) {
        await rollback();
        return undefined;
      }
      await cache.put(cacheDescriptor, file);
    }
    if (!isWanted()) {
      await rollback();
      return undefined;
    }

    const stagedAsset: BrowserAsset = {
      id: registration.id,
      projectId,
      kind: sourceAsset.kind,
      displayName: sourceAsset.displayName,
      sha256: sourceAsset.sha256,
      bytes: file.size,
      descriptor,
      createdAt: sourceAsset.createdAt,
      cloudBacked: false,
    };

    const commit = async (): Promise<void> => {
      if (state === 'committed') return;
      if (state === 'committing') {
        throw new Error('Staged media import commit is already in progress.');
      }
      if (state === 'rolled-back' || state === 'rollback-failed') {
        throw new Error('Staged media import was already cancelled.');
      }
      state = 'committing';
      try {
        if (nativeBridge !== undefined && importId !== undefined) {
          const result = await nativeBridge.invoke('desktop.media.project.import.commit', {
            importId,
          });
          const detail = nativeResultFailureMessage(result, 'Project import commit failed.');
          if (detail !== undefined) {
            throw new Error(detail);
          }
          nativeCommitted = true;
          nativeCleanupPending = true;
          state = 'committed';
          return;
        }
        const registered = await client.registerAsset(projectId, registration);
        await client.uploadAssetOriginal(projectId, registered, file, (ratio) => {
          onProgress?.({
            ratio: 0.85 + 0.15 * ratio,
            message: `Storing ${sourceAsset.displayName} in the local media library...`,
          });
        });
        state = 'committed';
      } catch (commitError) {
        state = 'rollback-failed';
        try {
          await rollback();
        } catch (cleanupError) {
          const commitMessage =
            commitError instanceof Error ? commitError.message : String(commitError);
          const cleanupMessage =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          const combinedMessage = commitMessage.includes(cleanupMessage)
            ? commitMessage
            : `${commitMessage} (${cleanupMessage})`;
          throw new IncompleteImportCleanupError(combinedMessage, retryCleanup);
        }
        throw commitError;
      }
    };

    let settledAttached = false;
    let settleInFlight: Promise<void> | undefined;
    const retrySettleAttached = (): Promise<void> => settleAttached();
    const settleAttached = (): Promise<void> => {
      if (settledAttached || state !== 'committed') return Promise.resolve();
      if (settleInFlight !== undefined) return settleInFlight;
      nativeCleanupPending = false;
      cacheCleanupPending = false;
      settleInFlight = (async () => {
        if (nativeBridge !== undefined && importId !== undefined && nativeCommitted) {
          let result: unknown;
          try {
            result = await nativeBridge.invoke('desktop.media.project.import.commit', {
              importId,
              settleAttached: true,
            });
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new IncompleteImportCleanupError(
              `Attachment settlement acknowledgement failed (${detail})`,
              retrySettleAttached,
            );
          }
          const failure = nativeResultFailureMessage(
            result,
            'Attachment settlement acknowledgement failed.',
          );
          if (failure !== undefined) {
            throw new IncompleteImportCleanupError(failure, retrySettleAttached);
          }
          const record =
            typeof result === 'object' && result !== null && !Array.isArray(result)
              ? (result as Record<string, unknown>)
              : undefined;
          const unwrapped =
            record?.['ok'] === true &&
            typeof record['data'] === 'object' &&
            record['data'] !== null &&
            !Array.isArray(record['data'])
              ? (record['data'] as Record<string, unknown>)
              : record;
          if (unwrapped?.['committed'] !== true && unwrapped?.['settled'] !== true) {
            throw new IncompleteImportCleanupError(
              'Attachment settlement acknowledgement was not confirmed.',
              retrySettleAttached,
            );
          }
        }
        settledAttached = true;
      })().finally(() => {
        settleInFlight = undefined;
      });
      return settleInFlight;
    };

    return {
      asset: stagedAsset,
      commit,
      rollback,
      settleAttached,
    };
  } catch (error) {
    if (error instanceof IncompleteImportCleanupError) {
      throw error;
    }
    try {
      await rollback();
    } catch (cleanupError) {
      const origMessage = error instanceof Error ? error.message : String(error);
      const cleanupMessage =
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      const combinedMessage = origMessage.includes(cleanupMessage)
        ? origMessage
        : `${origMessage} (${cleanupMessage})`;
      throw new IncompleteImportCleanupError(combinedMessage, retryCleanup);
    }
    throw error;
  }
}

export interface PendingImportCleanupRegistry {
  readonly register: (cleanup: () => Promise<void>) => void;
  readonly unregister?: (cleanup: () => Promise<void>) => void;
  readonly retryAll: (options?: { readonly throwOnFailure?: boolean }) => Promise<void>;
  readonly size: () => number;
  readonly clear?: () => void;
}

export function createPendingImportCleanupRegistry(): PendingImportCleanupRegistry {
  const pending = new Set<() => Promise<void>>();
  let activeDrain: Promise<void> = Promise.resolve();

  const runOnce = async (throwOnFailure: boolean): Promise<void> => {
    let firstError: unknown;
    for (const retry of [...pending]) {
      try {
        await retry();
        pending.delete(retry);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (throwOnFailure && firstError !== undefined) {
      throw firstError;
    }
  };

  return {
    register: (cleanup) => {
      pending.add(cleanup);
    },
    unregister: (cleanup) => {
      pending.delete(cleanup);
    },
    retryAll: (options) => {
      if (pending.size === 0) return activeDrain;
      const throwOnFailure = options?.throwOnFailure === true;
      const next = activeDrain.then(
        () => runOnce(throwOnFailure),
        () => runOnce(throwOnFailure),
      );
      activeDrain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    size: () => pending.size,
    clear: () => {
      pending.clear();
    },
  };
}

export const defaultPendingImportCleanupRegistry: PendingImportCleanupRegistry =
  createPendingImportCleanupRegistry();

export interface LibraryFolderPlacementHost {
  readonly isDesktopHost: () => boolean;
  readonly getDesktopBridge: () => unknown;
  readonly isOwnerCurrent: () => boolean;
  readonly isFolderBound: () => boolean;
  readonly getProjectId: () => string;
  readonly getControlPlaneProject: () => {
    readonly controlPlaneProjectId: string;
    readonly title: string;
  };
  readonly getClient: () => BrowserControlPlaneClient;
  readonly getOriginalAssetCache: () => Promise<OpfsOriginalAssetCache>;
  readonly getEpoch: () => number;
  readonly getWorkspacePreset: () => string;
  readonly getViewMode: () => string;
  readonly getActiveDestination: () => LibraryPlacementDestination;
  readonly getTimelineProject: () => SpikeProject;
  readonly getVisualProject: () => JoyProjectV1;
  readonly getMissingAssetIds: () => ReadonlySet<string> | undefined;
  readonly getRootPlayheadUs: () => number;
  readonly isTrackLocked: (trackId: string) => boolean;
  readonly dispatchMediaPlacement: (
    placements: readonly TimelineMediaPlacement[],
    transaction: CommandTransaction,
  ) => void;
  readonly persistPublication: (
    publication: ConfirmedLibraryFolderPublication,
    attached?: boolean,
  ) => boolean;
  readonly retainImportFailure: (error: unknown, displayName?: string) => string;
  readonly showToast: (message: string, kind: 'info' | 'success' | 'error') => void;
  readonly onLibraryChanged?: () => void;
  readonly onProgressStart?: (controller: AbortController, fileName: string) => void;
  readonly onProgressUpdate?: (
    controller: AbortController,
    progress: { ratio: number; fileName?: string; current?: number; total?: number },
    fileName: string,
  ) => void;
  readonly onProgressEnd?: (controller: AbortController) => void;
  readonly inspectFolderImport?: typeof inspectFolderMediaImport;
  readonly probeFolderAsset?: (projectId: string, record: AssetRecordV1) => Promise<boolean>;
  readonly readPrimaryLibraryCatalog?: () => Promise<DesktopAssetCatalog>;
  readonly readWitnessedOriginal?: (witness: string, asset: BrowserAsset) => Promise<File>;
  readonly fetchPrimaryLibraryOriginal?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly describeMediaFile?: typeof describeMedia;
  readonly importFolderAsset?: typeof importLibraryFolderAssetToProject;
  readonly importUnboundOriginalFile?: typeof importUnboundAdditionalOriginalToProject;
  readonly cleanupRegistry?: PendingImportCleanupRegistry | undefined;
}

export interface PlaceableTimelineAssetInput {
  readonly assetId: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly descriptor: {
    readonly mimeType: string;
    readonly durationUs?: number;
    readonly width?: number;
    readonly height?: number;
    readonly animation?: AnimationDescriptorV1;
  };
}

export interface LibraryFolderPlacementController {
  readonly captureFence: (
    explicitDestination?: LibraryPlacementDestination,
    surfaceGuard?: LibraryPlacementSurfaceGuard,
  ) => LibraryPlacementFence;
  readonly placeAtCapturedDestination: (
    asset: PlaceableTimelineAssetInput,
    fence: LibraryPlacementFence,
  ) => void;
  readonly resolve: (
    source: WitnessedLibrarySource,
    options?: {
      readonly toastOnError?: boolean;
      readonly reserveForProposal?: boolean;
      readonly fence?: LibraryPlacementFence;
      readonly surfaceGuard?: LibraryPlacementSurfaceGuard;
      /**
       * Optional commit callback executed inside the FIFO queue turn before the next
       * queued placement probes reuse or track occupancy.
       */
      readonly commitInQueue?: (
        resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
      ) => void | Promise<void>;
    },
  ) => Promise<LibraryPlacementResolution>;
  readonly hasActiveImports: () => boolean;
  readonly cancelActive: () => boolean;
  readonly retryPendingCleanups: () => Promise<void>;
  readonly invalidate: () => void;
}

export interface LibraryFolderPlacementControllerOptions {
  readonly cleanupRegistry?: PendingImportCleanupRegistry | undefined;
}

export function createLibraryFolderPlacementController(
  host: LibraryFolderPlacementHost,
  options?: LibraryFolderPlacementControllerOptions,
): LibraryFolderPlacementController {
  const inspectFolder = host.inspectFolderImport ?? inspectFolderMediaImport;
  const readOriginal = host.readWitnessedOriginal ?? readDesktopLibraryOriginal;
  const describeFile = host.describeMediaFile ?? describeMedia;
  const runFolderImport = host.importFolderAsset ?? importLibraryFolderAssetToProject;
  const runUnboundAdditionalImport =
    host.importUnboundOriginalFile ?? importUnboundAdditionalOriginalToProject;
  const cleanupRegistry =
    options?.cleanupRegistry ?? host.cleanupRegistry ?? defaultPendingImportCleanupRegistry;

  let queueTail: Promise<void> = Promise.resolve();
  const pendingControllers = new Set<AbortController>();
  const activeProgressControllers = new Set<AbortController>();
  let activeImportController: AbortController | null = null;

  const drainPendingCleanups = async (throwOnFailure: boolean): Promise<void> => {
    await cleanupRegistry.retryAll({ throwOnFailure });
  };

  const beginProgress = (controller: AbortController, fileName: string): void => {
    if (controller.signal.aborted || activeProgressControllers.has(controller)) return;
    activeProgressControllers.add(controller);
    activeImportController = controller;
    host.onProgressStart?.(controller, fileName);
  };

  const endProgress = (controller: AbortController): void => {
    const wasActive = activeProgressControllers.delete(controller);
    if (activeImportController === controller) {
      activeImportController = null;
    }
    if (wasActive) {
      host.onProgressEnd?.(controller);
    }
  };

  const captureFence = (
    explicitDestination?: LibraryPlacementDestination,
    surfaceGuard?: LibraryPlacementSurfaceGuard,
  ): LibraryPlacementFence => {
    const rawDestination = explicitDestination ?? host.getActiveDestination();
    const destination: LibraryPlacementDestination = {
      compositionId: rawDestination.compositionId,
      instancePath: [...rawDestination.instancePath],
    };
    const epochAtCapture = host.getEpoch();
    const presetAtCapture = host.getWorkspacePreset();
    const modeAtCapture = host.getViewMode();
    const bridgeAtCapture = host.getDesktopBridge();
    const capturedRootPlayheadUs = host.getRootPlayheadUs();
    const isCurrent = () =>
      surfaceGuard?.signal?.aborted !== true &&
      (surfaceGuard?.isCurrent?.() ?? true) &&
      host.isOwnerCurrent() &&
      host.getDesktopBridge() === bridgeAtCapture &&
      host.getEpoch() === epochAtCapture &&
      host.getWorkspacePreset() === presetAtCapture &&
      host.getViewMode() === modeAtCapture &&
      sameLibraryPlacementDestination(destination, host.getActiveDestination()) &&
      timelineCompositionView(
        host.getTimelineProject(),
        destination.compositionId,
        destination.instancePath,
      ) !== undefined;
    return {
      destination,
      rootPlayheadUs: capturedRootPlayheadUs,
      isCurrent,
      ...(surfaceGuard?.signal === undefined ? {} : { signal: surfaceGuard.signal }),
    };
  };

  const placeAtCapturedDestination = (
    asset: PlaceableTimelineAssetInput,
    fence: LibraryPlacementFence,
  ): void => {
    if (!fence.isCurrent()) {
      throw new Error('The import destination changed; no media was attached.');
    }
    const view = timelineCompositionView(
      host.getTimelineProject(),
      fence.destination.compositionId,
      fence.destination.instancePath,
    );
    if (view === undefined) {
      throw new Error(
        'The active timeline composition is unavailable. Refresh the project and retry.',
      );
    }
    const composition = view.composition;
    const localPlayheadUs = timelineViewLocalTime(
      view,
      fence.rootPlayheadUs ?? host.getRootPlayheadUs(),
    );
    const locked = new Set(
      composition.tracks
        .filter((track) => track.locked === true || host.isTrackLocked(track.id))
        .map((track) => track.id),
    );
    const clipId = `${asset.kind === 'audio' ? 'voice' : 'clip'}-${asset.assetId}-${crypto.randomUUID()}`;
    const transaction = buildTimelineMediaImportTransaction(
      composition,
      [{ id: asset.assetId, ...asset }],
      localPlayheadUs,
      locked,
      () => clipId,
      { mode: 'first-free', startUs: localPlayheadUs },
    );
    if (!fence.isCurrent()) {
      throw new Error('The import destination changed; no media was attached.');
    }
    host.dispatchMediaPlacement(
      [
        {
          asset: {
            id: asset.assetId,
            kind: asset.kind,
            displayName: asset.displayName,
            sha256: asset.sha256,
            bytes: asset.bytes,
            descriptor: asset.descriptor,
          },
          clipId,
          frame: { width: composition.width, height: composition.height },
        },
      ],
      transaction,
    );
  };

  const cancelActive = (): boolean => {
    let cancelledAny = false;
    for (const controller of pendingControllers) {
      if (!controller.signal.aborted) {
        controller.abort();
        cancelledAny = true;
      }
    }
    return cancelledAny;
  };

  const invalidate = (): void => {
    for (const controller of pendingControllers) {
      if (!controller.signal.aborted) controller.abort();
    }
    pendingControllers.clear();
    for (const controller of [...activeProgressControllers]) {
      endProgress(controller);
    }
    if (activeImportController !== null) {
      const finished = activeImportController;
      activeImportController = null;
      host.onProgressEnd?.(finished);
    }
  };

  interface QueuedResolutionOutcome {
    readonly resolution: LibraryPlacementResolution;
    readonly finalizeAfterQueueCommit?: (
      mode: 'settle' | 'abort',
    ) => Promise<'committed' | 'aborted'>;
  }

  const executeQueuedResolution = async (
    source: WitnessedLibrarySource,
    fence: LibraryPlacementFence,
    controller: AbortController,
    toastOnError: boolean,
    hasCommitInQueue: boolean,
    reserveForProposal: boolean,
  ): Promise<QueuedResolutionOutcome> => {
    const stillWanted = () => !controller.signal.aborted && fence.isCurrent();
    if (!stillWanted()) {
      if (controller.signal.aborted && host.isOwnerCurrent() && toastOnError) {
        host.showToast(
          'Media import cancelled; confirmed originals, if any, were retained for reconciliation.',
          'info',
        );
      }
      return { resolution: { kind: 'aborted' } };
    }

    if (!host.isDesktopHost()) {
      if (source.isAdditional === true) {
        if (toastOnError && host.isOwnerCurrent()) {
          host.showToast(
            `Additional library item ${source.asset.displayName} requires the JOY Media desktop app.`,
            'error',
          );
        }
        return { resolution: { kind: 'aborted' } };
      }
      if (!stillWanted()) return { resolution: { kind: 'aborted' } };
      if (hasCommitInQueue) {
        beginProgress(controller, source.asset.displayName);
      }
      return {
        resolution: { kind: 'passthrough', fence, verifiedAsset: source.asset },
      };
    }

    const projectId = host.getProjectId();
    if (!host.isFolderBound()) {
      let disposition: Awaited<ReturnType<typeof inspectFolderMediaImport>> | undefined;
      let inspectFailureDetail: string | undefined;
      if (host.inspectFolderImport === undefined && !supportsFolderStreamImport()) {
        // Non-packaged HTTP dev/browser harness origins cannot bind a `.joyproj` folder stream.
        disposition = { kind: 'unbound' };
      } else {
        try {
          disposition = await inspectFolder(projectId);
        } catch (error) {
          inspectFailureDetail = error instanceof Error ? error.message : String(error);
        }
      }
      if (!stillWanted()) return { resolution: { kind: 'aborted' } };
      if (disposition?.kind === 'unbound') {
        if (source.ticket) throw new Error('The approved folder is no longer bound.');
        if (source.isAdditional !== true) {
          const failPrimaryLibraryUnavailable = (detail?: string): QueuedResolutionOutcome => {
            const staleError = new Error(
              detail ??
                `The Media Library changed before ${source.asset.displayName} could be added; refresh Media and try again.`,
            );
            if (toastOnError) {
              if (host.isOwnerCurrent()) {
                host.showToast(staleError.message, 'error');
              }
              return { resolution: { kind: 'aborted' } };
            }
            throw staleError;
          };

          const cache = await host.getOriginalAssetCache().catch(() => undefined);
          if (!stillWanted()) return { resolution: { kind: 'aborted' } };
          const hasVerifiedCachedOriginalNow = async (): Promise<boolean> => {
            if (cache === undefined || typeof cache.get !== 'function') return false;
            const cachedBlob = await cache.get(source.asset.id).catch(() => undefined);
            if (
              !stillWanted() ||
              cachedBlob === undefined ||
              cachedBlob.size !== source.asset.bytes
            ) {
              return false;
            }
            const digest = await sha256OfBlob(cachedBlob).catch(() => undefined);
            return digest === source.asset.sha256;
          };

          const rawBridge =
            host.getDesktopBridge() ??
            (typeof window !== 'undefined'
              ? (window as unknown as { joyDesktop?: unknown }).joyDesktop
              : undefined);
          const bridgeCandidate =
            typeof rawBridge === 'object' && rawBridge !== null
              ? (rawBridge as {
                  readonly channels?: unknown;
                  readonly invoke?: (channel: string, payload?: unknown) => Promise<unknown>;
                })
              : undefined;

          const canCacheInOpfs =
            cache !== undefined && (typeof cache.isAvailable !== 'function' || cache.isAvailable());

          const cacheVerifiedPrimaryBlob = async (blob: Blob): Promise<void> => {
            if (!canCacheInOpfs || cache === undefined || !stillWanted()) {
              return;
            }
            const cacheDescriptor = {
              assetId: source.asset.id,
              sha256: source.asset.sha256,
              bytes: source.asset.bytes,
              mimeType: source.asset.descriptor.mimeType,
            };
            if (
              typeof cache.supportsGuardedWrite === 'function' &&
              cache.supportsGuardedWrite() &&
              typeof cache.putIfAbsentOrCorrupt === 'function'
            ) {
              await cache.putIfAbsentOrCorrupt(cacheDescriptor, blob, { stillWanted });
            } else if (
              typeof cache.supportsGuardedWrite === 'function' &&
              cache.supportsGuardedWrite() &&
              typeof cache.putIfAbsent === 'function'
            ) {
              await cache.putIfAbsent(cacheDescriptor, blob, { stillWanted });
            } else if (typeof cache.put === 'function' && stillWanted()) {
              await cache.put(cacheDescriptor, blob);
            }
          };

          const readLiveMatchingPrimaryAsset = async (): Promise<BrowserAsset | undefined> => {
            const useSingleEntryChannel =
              host.readPrimaryLibraryCatalog === undefined &&
              Array.isArray(bridgeCandidate?.channels) &&
              bridgeCandidate.channels.includes('desktop.asset-library.get-entry');
            let rawCatalog: unknown;
            try {
              rawCatalog =
                host.readPrimaryLibraryCatalog !== undefined
                  ? await host.readPrimaryLibraryCatalog()
                  : useSingleEntryChannel
                    ? await bridgeCandidate!.invoke!('desktop.asset-library.get-entry', {
                        assetId: source.asset.id,
                      })
                    : await bridgeCandidate!.invoke!('desktop.asset-library.get-catalog');
            } catch {
              return undefined;
            }
            const catalogFailure = nativeResultFailureMessage(
              rawCatalog,
              'Unable to verify the Media Library.',
            );
            if (catalogFailure !== undefined) return undefined;
            const unwrappedCatalog =
              typeof rawCatalog === 'object' &&
              rawCatalog !== null &&
              'ok' in rawCatalog &&
              (rawCatalog as { readonly ok?: unknown }).ok === true &&
              'data' in rawCatalog
                ? (rawCatalog as { readonly data?: unknown }).data
                : rawCatalog;
            const catalogRecord =
              typeof unwrappedCatalog === 'object' &&
              unwrappedCatalog !== null &&
              !Array.isArray(unwrappedCatalog)
                ? (unwrappedCatalog as Record<string, unknown>)
                : undefined;
            const liveWitness = catalogRecord?.['libraryWitness'];
            if (
              typeof liveWitness !== 'string' ||
              liveWitness.length === 0 ||
              liveWitness !== source.witness
            ) {
              return undefined;
            }
            if (useSingleEntryChannel && 'entry' in (catalogRecord ?? {})) {
              const candidate = catalogRecord?.['entry'];
              return isPlaceableCatalogBrowserAsset(candidate) &&
                candidate.id === source.asset.id &&
                candidate.kind === source.asset.kind &&
                candidate.sha256 === source.asset.sha256 &&
                candidate.bytes === source.asset.bytes
                ? candidate
                : undefined;
            }
            const liveAssets = catalogRecord?.['assets'];
            if (!Array.isArray(liveAssets)) {
              return undefined;
            }
            return liveAssets.find(
              (candidate): candidate is BrowserAsset =>
                isPlaceableCatalogBrowserAsset(candidate) &&
                candidate.id === source.asset.id &&
                candidate.kind === source.asset.kind &&
                candidate.sha256 === source.asset.sha256 &&
                candidate.bytes === source.asset.bytes,
            );
          };

          let verifiedWitnessAtTurn: string | undefined;
          let cachedInOpfsAtTurn = false;
          let usedStreamVerification = false;
          let lastVerifiedPrimaryAsset: BrowserAsset | undefined;

          const resolvePrimaryAssetUrl = (liveAsset?: BrowserAsset): string => {
            const defaultFolder = source.asset.kind === 'image' ? 'images' : source.asset.kind;
            const relativePath =
              liveAsset?.relativePath ||
              source.asset.relativePath ||
              `${defaultFolder}/${source.asset.id}`;
            return resolveDesktopAssetUrl(relativePath);
          };

          const resolvePrimaryFetcher = () =>
            host.fetchPrimaryLibraryOriginal ??
            (typeof globalThis.fetch === 'function'
              ? globalThis.fetch.bind(globalThis)
              : undefined);

          const openBlobSliceStream = (blob: Blob): ReadableStream<Uint8Array> => {
            const sliceBytes = 8 * 1024 * 1024;
            let offset = 0;
            return new ReadableStream<Uint8Array>({
              async pull(streamController) {
                if (!stillWanted()) {
                  streamController.close();
                  return;
                }
                if (offset >= blob.size) {
                  streamController.close();
                  return;
                }
                const nextEnd = Math.min(blob.size, offset + sliceBytes);
                const buf = await blob.slice(offset, nextEnd).arrayBuffer();
                offset = nextEnd;
                streamController.enqueue(new Uint8Array(buf));
              },
            });
          };

          const verifyPrimaryOriginalViaStream = async (
            liveAsset: BrowserAsset,
            cacheIfVerified: boolean,
          ): Promise<{
            readonly status: 'verified' | 'unavailable' | 'aborted';
            readonly cached: boolean;
          }> => {
            const fetcher = resolvePrimaryFetcher();
            if (fetcher === undefined) return { status: 'unavailable', cached: false };
            const assetUrl = resolvePrimaryAssetUrl(liveAsset);
            const cacheDescriptor = {
              assetId: source.asset.id,
              sha256: source.asset.sha256,
              bytes: source.asset.bytes,
              mimeType: liveAsset.descriptor.mimeType || source.asset.descriptor.mimeType,
            };

            const openPrimaryStream = async (): Promise<ReadableStream<Uint8Array>> => {
              const response = await fetcher(assetUrl, { signal: controller.signal });
              if (!stillWanted()) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error('aborted');
              }
              if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error(`HTTP ${response.status}`);
              }
              if (response.body !== null && typeof response.body?.getReader === 'function') {
                return response.body;
              }
              const fallbackBlob = await response.blob();
              return openBlobSliceStream(fallbackBlob);
            };

            let streamOutcome: { readonly verified: boolean; readonly cached: boolean };
            try {
              if (
                cacheIfVerified &&
                canCacheInOpfs &&
                cache !== undefined &&
                typeof cache.putStreamIfAbsentOrCorrupt === 'function'
              ) {
                streamOutcome = await cache.putStreamIfAbsentOrCorrupt(
                  cacheDescriptor,
                  openPrimaryStream,
                  { stillWanted, signal: controller.signal },
                );
              } else {
                streamOutcome = await new OpfsOriginalAssetCache(
                  undefined,
                  null,
                ).putStreamIfAbsentOrCorrupt(cacheDescriptor, openPrimaryStream, {
                  stillWanted,
                  signal: controller.signal,
                });
              }
            } catch {
              return { status: stillWanted() ? 'unavailable' : 'aborted', cached: false };
            }

            if (!stillWanted()) return { status: 'aborted', cached: false };
            if (!streamOutcome.verified) return { status: 'unavailable', cached: false };

            // Re-verify the Primary catalog witness after streaming from joy-asset:// so a root
            // switch before or during streaming cannot attribute foreign bytes to source.witness.
            const postStreamMatch = await readLiveMatchingPrimaryAsset();
            if (!stillWanted()) return { status: 'aborted', cached: false };
            if (postStreamMatch === undefined) return { status: 'unavailable', cached: false };

            usedStreamVerification = true;
            lastVerifiedPrimaryAsset = postStreamMatch;
            verifiedWitnessAtTurn = source.witness;
            return { status: 'verified', cached: streamOutcome.cached };
          };

          const verifyLivePrimaryOriginal = async (
            cacheIfVerified: boolean,
          ): Promise<{
            readonly status: 'verified' | 'unavailable' | 'aborted';
            readonly cached: boolean;
          }> => {
            if (host.readWitnessedOriginal !== undefined) {
              if (
                host.readPrimaryLibraryCatalog !== undefined ||
                typeof bridgeCandidate?.invoke === 'function'
              ) {
                const liveAsset = await readLiveMatchingPrimaryAsset();
                if (!stillWanted()) return { status: 'aborted', cached: false };
                if (liveAsset === undefined) return { status: 'unavailable', cached: false };
                lastVerifiedPrimaryAsset = liveAsset;
              }
              let witnessedFile: File;
              try {
                witnessedFile = await host.readWitnessedOriginal(source.witness, source.asset);
              } catch {
                return { status: stillWanted() ? 'unavailable' : 'aborted', cached: false };
              }
              if (!stillWanted()) return { status: 'aborted', cached: false };
              if (
                witnessedFile.size !== source.asset.bytes ||
                (await sha256OfBlob(witnessedFile, { signal: controller.signal }).catch(
                  () => undefined,
                )) !== source.asset.sha256
              ) {
                return { status: 'unavailable', cached: false };
              }
              if (!stillWanted()) return { status: 'aborted', cached: false };
              let cachedNow = false;
              if (cacheIfVerified) {
                cachedNow = await cacheVerifiedPrimaryBlob(witnessedFile)
                  .then(() => canCacheInOpfs && cache !== undefined)
                  .catch(() => false);
                if (!stillWanted()) return { status: 'aborted', cached: false };
                if (cachedNow) {
                  const entry = await cache?.get?.(source.asset.id).catch(() => undefined);
                  cachedNow = entry !== undefined && entry.size === source.asset.bytes;
                }
                if (
                  !cachedNow &&
                  (host.readPrimaryLibraryCatalog !== undefined ||
                    typeof bridgeCandidate?.invoke === 'function')
                ) {
                  const postCacheLive = await readLiveMatchingPrimaryAsset();
                  if (!stillWanted()) return { status: 'aborted', cached: false };
                  if (postCacheLive === undefined) return { status: 'unavailable', cached: false };
                }
              }
              usedStreamVerification = false;
              verifiedWitnessAtTurn = source.witness;
              return { status: 'verified', cached: cachedNow };
            }

            if (
              host.readPrimaryLibraryCatalog !== undefined ||
              typeof bridgeCandidate?.invoke === 'function'
            ) {
              const matchingLiveAsset = await readLiveMatchingPrimaryAsset();
              if (!stillWanted()) return { status: 'aborted', cached: false };
              if (matchingLiveAsset === undefined) return { status: 'unavailable', cached: false };
              lastVerifiedPrimaryAsset = matchingLiveAsset;

              const supportsReadOriginal =
                Array.isArray(bridgeCandidate?.channels) &&
                (bridgeCandidate.channels as readonly unknown[]).includes(
                  'desktop.asset-library.read-original',
                ) &&
                source.asset.bytes <= MAX_WITNESSED_METADATA_PROBE_BYTES &&
                typeof bridgeCandidate?.invoke === 'function';

              if (supportsReadOriginal) {
                let rawOriginal: unknown;
                try {
                  rawOriginal = await bridgeCandidate!.invoke!(
                    'desktop.asset-library.read-original',
                    {
                      witness: source.witness,
                      assetId: source.asset.id,
                    },
                  );
                } catch {
                  return { status: stillWanted() ? 'unavailable' : 'aborted', cached: false };
                }
                if (!stillWanted()) return { status: 'aborted', cached: false };
                if (rawOriginal !== undefined) {
                  const originalFailure = nativeResultFailureMessage(
                    rawOriginal,
                    'Library original is unavailable or changed.',
                  );
                  if (originalFailure !== undefined)
                    return { status: 'unavailable', cached: false };
                  const unwrappedOriginal =
                    typeof rawOriginal === 'object' &&
                    rawOriginal !== null &&
                    'ok' in rawOriginal &&
                    (rawOriginal as { readonly ok?: unknown }).ok === true &&
                    'data' in rawOriginal
                      ? (rawOriginal as { readonly data?: unknown }).data
                      : rawOriginal;
                  const originalRecord =
                    typeof unwrappedOriginal === 'object' &&
                    unwrappedOriginal !== null &&
                    !Array.isArray(unwrappedOriginal)
                      ? (unwrappedOriginal as Record<string, unknown>)
                      : undefined;
                  const rawData = originalRecord?.['data'];
                  if (
                    originalRecord === undefined ||
                    !ArrayBuffer.isView(rawData) ||
                    rawData.byteLength !== source.asset.bytes ||
                    originalRecord['sha256'] !== source.asset.sha256 ||
                    originalRecord['kind'] !== source.asset.kind
                  ) {
                    return { status: 'unavailable', cached: false };
                  }
                  const rawBytes = new Uint8Array(
                    rawData.buffer,
                    rawData.byteOffset,
                    rawData.byteLength,
                  );
                  const rawHasher = createSha256();
                  rawHasher.update(rawBytes);
                  const actualSha256 = rawHasher.hexDigest();
                  if (!stillWanted()) return { status: 'aborted', cached: false };
                  if (actualSha256 !== source.asset.sha256)
                    return { status: 'unavailable', cached: false };
                  let cachedNow = false;
                  if (cacheIfVerified && canCacheInOpfs && cache !== undefined) {
                    const copyBytes = new Uint8Array(rawBytes.byteLength);
                    copyBytes.set(rawBytes);
                    const verifiedBlob = new Blob([copyBytes], {
                      type:
                        typeof originalRecord['mimeType'] === 'string'
                          ? originalRecord['mimeType']
                          : source.asset.descriptor.mimeType,
                    });
                    cachedNow = await cacheVerifiedPrimaryBlob(verifiedBlob)
                      .then(() => true)
                      .catch(() => false);
                    if (!stillWanted()) return { status: 'aborted', cached: false };
                    if (cachedNow) {
                      const entry = await cache.get?.(source.asset.id).catch(() => undefined);
                      cachedNow = entry !== undefined && entry.size === source.asset.bytes;
                    }
                    if (!cachedNow) {
                      const postCacheLive = await readLiveMatchingPrimaryAsset();
                      if (!stillWanted()) return { status: 'aborted', cached: false };
                      if (postCacheLive === undefined)
                        return { status: 'unavailable', cached: false };
                    }
                  }
                  usedStreamVerification = false;
                  verifiedWitnessAtTurn = source.witness;
                  return { status: 'verified', cached: cachedNow };
                }
              }

              // Assets > 32 MiB (or bridges where read-original returned undefined) stream and
              // verify the live Primary bytes over joy-asset:// in bounded O(1) memory.
              return verifyPrimaryOriginalViaStream(matchingLiveAsset, cacheIfVerified);
            }

            verifiedWitnessAtTurn = source.witness;
            return { status: 'verified', cached: false };
          };

          const probeVerifiedUncachedPrimaryBeforeAttach = async (): Promise<
            'verified' | 'unavailable' | 'aborted'
          > => {
            if (!stillWanted()) return 'aborted';
            let currentLiveAsset = lastVerifiedPrimaryAsset;
            if (
              host.readPrimaryLibraryCatalog !== undefined ||
              typeof bridgeCandidate?.invoke === 'function'
            ) {
              const liveMatch = await readLiveMatchingPrimaryAsset();
              if (!stillWanted()) return 'aborted';
              if (liveMatch === undefined) return 'unavailable';
              currentLiveAsset = liveMatch;
            }
            if (usedStreamVerification) {
              const fetcher = resolvePrimaryFetcher();
              if (fetcher === undefined) return 'unavailable';
              const assetUrl = resolvePrimaryAssetUrl(currentLiveAsset);
              let probeRes: Response;
              try {
                probeRes = await fetcher(assetUrl, {
                  headers: { Range: 'bytes=0-0' },
                  signal: controller.signal,
                });
              } catch {
                return stillWanted() ? 'unavailable' : 'aborted';
              }
              if (!stillWanted()) {
                await probeRes.body?.cancel().catch(() => undefined);
                return 'aborted';
              }
              if (!probeRes.ok) {
                await probeRes.body?.cancel().catch(() => undefined);
                return 'unavailable';
              }
              if (probeRes.body !== null && typeof probeRes.body?.getReader === 'function') {
                const reader = probeRes.body.getReader();
                try {
                  const first = await reader.read();
                  const firstBytes =
                    first.value instanceof Uint8Array
                      ? first.value.byteLength
                      : ArrayBuffer.isView(first.value) ||
                          (typeof first.value === 'object' &&
                            first.value !== null &&
                            Object.prototype.toString.call(first.value) === '[object Uint8Array]')
                        ? (first.value as Uint8Array).byteLength
                        : 0;
                  if (source.asset.bytes > 0 && (first.done || firstBytes === 0)) {
                    await reader.cancel().catch(() => undefined);
                    return 'unavailable';
                  }
                } catch {
                  await reader.cancel().catch(() => undefined);
                  return stillWanted() ? 'unavailable' : 'aborted';
                }
                await reader.cancel().catch(() => undefined);
              }
              if (!stillWanted()) return 'aborted';
              if (
                host.readPrimaryLibraryCatalog !== undefined ||
                typeof bridgeCandidate?.invoke === 'function'
              ) {
                const postProbeLive = await readLiveMatchingPrimaryAsset();
                if (!stillWanted()) return 'aborted';
                if (postProbeLive === undefined) return 'unavailable';
              }
              return 'verified';
            }
            if (host.readWitnessedOriginal !== undefined) {
              try {
                const file = await host.readWitnessedOriginal(source.witness, source.asset);
                if (!stillWanted()) return 'aborted';
                return file.size === source.asset.bytes ? 'verified' : 'unavailable';
              } catch {
                return stillWanted() ? 'unavailable' : 'aborted';
              }
            }
            const supportsReadOriginal =
              Array.isArray(bridgeCandidate?.channels) &&
              (bridgeCandidate.channels as readonly unknown[]).includes(
                'desktop.asset-library.read-original',
              ) &&
              source.asset.bytes <= MAX_WITNESSED_METADATA_PROBE_BYTES &&
              typeof bridgeCandidate?.invoke === 'function';
            if (supportsReadOriginal) {
              try {
                const rawOriginal = await bridgeCandidate!.invoke!(
                  'desktop.asset-library.read-original',
                  {
                    witness: source.witness,
                    assetId: source.asset.id,
                  },
                );
                if (!stillWanted()) return 'aborted';
                if (rawOriginal === undefined) return 'verified';
                if (
                  nativeResultFailureMessage(
                    rawOriginal,
                    'Library original is unavailable or changed.',
                  ) !== undefined
                ) {
                  return 'unavailable';
                }
                const unwrapped =
                  typeof rawOriginal === 'object' &&
                  rawOriginal !== null &&
                  'ok' in rawOriginal &&
                  (rawOriginal as { readonly ok?: unknown }).ok === true &&
                  'data' in rawOriginal
                    ? (rawOriginal as { readonly data?: unknown }).data
                    : rawOriginal;
                const rec =
                  typeof unwrapped === 'object' && unwrapped !== null && !Array.isArray(unwrapped)
                    ? (unwrapped as Record<string, unknown>)
                    : undefined;
                const data = rec?.['data'];
                if (
                  rec === undefined ||
                  !ArrayBuffer.isView(data) ||
                  data.byteLength !== source.asset.bytes ||
                  rec['sha256'] !== source.asset.sha256 ||
                  rec['kind'] !== source.asset.kind
                ) {
                  return 'unavailable';
                }
                return 'verified';
              } catch {
                return stillWanted() ? 'unavailable' : 'aborted';
              }
            }
            return 'verified';
          };

          const hasVerifiedCachedOriginal = await hasVerifiedCachedOriginalNow();
          if (!stillWanted()) return { resolution: { kind: 'aborted' } };

          if (hasVerifiedCachedOriginal) {
            cachedInOpfsAtTurn = true;
          } else {
            if (hasCommitInQueue || source.asset.bytes > MAX_WITNESSED_METADATA_PROBE_BYTES) {
              beginProgress(controller, source.asset.displayName);
            }
            const verifyOutcome = await verifyLivePrimaryOriginal(true);
            if (verifyOutcome.status === 'aborted' || !stillWanted()) {
              return { resolution: { kind: 'aborted' } };
            }
            if (verifyOutcome.status !== 'verified') {
              return failPrimaryLibraryUnavailable();
            }
            cachedInOpfsAtTurn = verifyOutcome.cached;
          }

          const requiresLivePrimaryVerification =
            host.readWitnessedOriginal !== undefined ||
            host.readPrimaryLibraryCatalog !== undefined ||
            typeof bridgeCandidate?.invoke === 'function';
          const verifyPassthroughOriginal = async (): Promise<void> => {
            if (!stillWanted()) {
              throw new Error('The import destination changed; no media was attached.');
            }
            if (!requiresLivePrimaryVerification) return;
            if (cachedInOpfsAtTurn) {
              if (hasCommitInQueue) {
                return;
              }
              const existingCached = await cache?.get?.(source.asset.id).catch(() => undefined);
              if (!stillWanted()) {
                throw new Error('The import destination changed; no media was attached.');
              }
              if (existingCached !== undefined && existingCached.size === source.asset.bytes) {
                return;
              }
            } else if (!hasCommitInQueue && (await hasVerifiedCachedOriginalNow())) {
              if (!stillWanted()) {
                throw new Error('The import destination changed; no media was attached.');
              }
              return;
            }
            const status =
              verifiedWitnessAtTurn === source.witness
                ? await probeVerifiedUncachedPrimaryBeforeAttach()
                : (await verifyLivePrimaryOriginal(true)).status;
            if (status === 'aborted' || !stillWanted()) {
              throw new Error('The import destination changed; no media was attached.');
            }
            if (status !== 'verified') {
              throw new Error(
                `The Media Library changed before ${source.asset.displayName} could be added; refresh Media and try again.`,
              );
            }
          };
          const preparePassthroughAttachment = async (): Promise<void> => {
            await verifyPassthroughOriginal();
            if (host.inspectFolderImport !== undefined || supportsFolderStreamImport()) {
              const destination = await inspectFolder(projectId).catch(() => ({
                kind: 'unavailable' as const,
              }));
              if (!stillWanted() || host.isFolderBound() || destination.kind !== 'unbound')
                throw new Error(
                  'The project folder binding changed or is unavailable; no media was attached.',
                );
            }
          };

          if (hasCommitInQueue) {
            beginProgress(controller, source.asset.displayName);
          }
          return {
            resolution: {
              kind: 'passthrough',
              fence,
              verifiedAsset: source.asset,
              prepareAttachment: preparePassthroughAttachment,
            },
          };
        }
        const controlPlane = host.getControlPlaneProject();
        const reusableBeforeRead = await findReusableUnboundImportedLibraryAsset({
          projectId: controlPlane.controlPlaneProjectId,
          projectAssets: host.getVisualProject().assets,
          sourceAsset: source.asset,
          missingAssetIds: host.getMissingAssetIds(),
          originalAssetCache: host.getOriginalAssetCache(),
          isDesktopHost: true,
          desktopBridge: host.getDesktopBridge(),
        });
        if (!stillWanted()) return { resolution: { kind: 'aborted' } };
        if (reusableBeforeRead !== undefined) {
          return {
            resolution: {
              kind: 'resolved',
              asset: reusableBeforeRead,
              reused: true,
              fence,
              markAttached: () => undefined,
            },
          };
        }
        if (source.asset.bytes > MAX_WITNESSED_METADATA_PROBE_BYTES) {
          const oversizeError = new Error(
            'A saved project folder is required to import library files larger than 32 MB.',
          );
          if (toastOnError) {
            if (host.isOwnerCurrent()) {
              host.showToast(
                `Failed to import ${source.asset.displayName}: ${oversizeError.message}`,
                'error',
              );
            }
            return { resolution: { kind: 'aborted' } };
          }
          throw oversizeError;
        }
        beginProgress(controller, source.asset.displayName);
        try {
          const file = await readOriginal(source.witness, source.asset);
          if (!stillWanted()) return { resolution: { kind: 'aborted' } };
          let mergedDescriptor: BrowserAsset['descriptor'] = source.asset.descriptor;
          try {
            const described = await describeFile(
              file,
              source.asset.kind,
              source.asset.descriptor.mimeType,
            );
            mergedDescriptor = {
              ...source.asset.descriptor,
              ...described,
              mimeType: described.mimeType || source.asset.descriptor.mimeType,
            };
          } catch {
            // Fall back to catalog descriptor when browser metadata decoding is unavailable.
          }
          if (!stillWanted()) return { resolution: { kind: 'aborted' } };
          if (host.isFolderBound()) return { resolution: { kind: 'aborted' } };
          const recheckedDisposition = await inspectFolder(projectId).catch(() => ({
            kind: 'unavailable' as const,
          }));
          if (!stillWanted()) return { resolution: { kind: 'aborted' } };
          if (recheckedDisposition.kind !== 'unbound') {
            if (host.isOwnerCurrent()) {
              host.showToast(
                `Project folder binding changed while preparing ${source.asset.displayName}; refresh and try again.`,
                'error',
              );
            }
            return { resolution: { kind: 'aborted' } };
          }
          const reusableAfterRead = await findReusableUnboundImportedLibraryAsset({
            projectId: controlPlane.controlPlaneProjectId,
            projectAssets: host.getVisualProject().assets,
            sourceAsset: { ...source.asset, descriptor: mergedDescriptor },
            missingAssetIds: host.getMissingAssetIds(),
            originalAssetCache: host.getOriginalAssetCache(),
            isDesktopHost: true,
            desktopBridge: host.getDesktopBridge(),
          });
          if (!stillWanted()) return { resolution: { kind: 'aborted' } };
          if (reusableAfterRead !== undefined) {
            return {
              resolution: {
                kind: 'resolved',
                asset: reusableAfterRead,
                reused: true,
                fence,
                markAttached: () => undefined,
              },
            };
          }
          const staged = await runUnboundAdditionalImport({
            projectId: controlPlane.controlPlaneProjectId,
            projectTitle: controlPlane.title,
            file,
            sourceAsset: source.asset,
            descriptor: mergedDescriptor,
            desktopBridge: host.getDesktopBridge(),
            client: host.getClient(),
            originalAssetCache: host.getOriginalAssetCache(),
            stillWanted,
            signal: controller.signal,
            onProgress: (progress) => {
              if (!stillWanted()) return;
              host.onProgressUpdate?.(
                controller,
                {
                  ratio: progress.ratio,
                  fileName: source.asset.displayName,
                  current: 1,
                  total: 1,
                },
                source.asset.displayName,
              );
            },
          });
          if (staged === undefined) {
            return { resolution: { kind: 'aborted' } };
          }
          let attached = false;
          let prepared = false;
          let preparePromise: Promise<void> | undefined;
          let settlePromise: Promise<'committed' | 'aborted'> | undefined;
          let activeRetryCleanup = () => staged.rollback({ includeCommitted: prepared });
          const rollbackAttachment = async (): Promise<void> => {
            if (attached) return;
            try {
              await staged.rollback({ includeCommitted: prepared });
              cleanupRegistry.unregister?.(activeRetryCleanup);
            } catch (cleanupError) {
              if (cleanupError instanceof IncompleteImportCleanupError) {
                activeRetryCleanup = cleanupError.retryCleanup;
              }
              cleanupRegistry.register(activeRetryCleanup);
              throw cleanupError;
            }
          };
          if (!stillWanted()) {
            await rollbackAttachment();
            return { resolution: { kind: 'aborted' } };
          }
          const prepareAttachment = (): Promise<void> => {
            if (prepared) return Promise.resolve();
            if (preparePromise !== undefined) return preparePromise;
            preparePromise = (async () => {
              if (!stillWanted()) {
                await rollbackAttachment();
                throw new Error('The import destination changed; no media was attached.');
              }
              const view = timelineCompositionView(
                host.getTimelineProject(),
                fence.destination.compositionId,
                fence.destination.instancePath,
              );
              if (view === undefined) {
                await rollbackAttachment();
                throw new Error(
                  'The active timeline composition is unavailable. Refresh the project and retry.',
                );
              }
              try {
                await staged.commit();
                prepared = true;
              } catch (commitError) {
                if (commitError instanceof IncompleteImportCleanupError) {
                  cleanupRegistry.register(commitError.retryCleanup);
                }
                host.retainImportFailure(commitError, source.asset.displayName);
                throw commitError;
              }
              if (!stillWanted()) {
                await rollbackAttachment();
                throw new Error('The import destination changed; no media was attached.');
              }
            })().catch((prepareError) => {
              preparePromise = undefined;
              throw prepareError;
            });
            return preparePromise;
          };
          const finalizeAfterQueueCommit = (
            mode: 'settle' | 'abort',
          ): Promise<'committed' | 'aborted'> => {
            if (settlePromise !== undefined) return settlePromise;
            settlePromise = (async () => {
              if (mode === 'abort' || !attached) {
                await rollbackAttachment();
                return 'aborted';
              }
              if (!prepared) {
                try {
                  await staged.commit();
                  prepared = true;
                } catch (commitError) {
                  if (commitError instanceof IncompleteImportCleanupError) {
                    cleanupRegistry.register(commitError.retryCleanup);
                  }
                  host.retainImportFailure(commitError, source.asset.displayName);
                  throw commitError;
                }
              }
              try {
                await staged.settleAttached?.();
              } catch (settleAckError) {
                if (settleAckError instanceof IncompleteImportCleanupError) {
                  cleanupRegistry.register(settleAckError.retryCleanup);
                }
                const detail = host.retainImportFailure(settleAckError, source.asset.displayName);
                if (host.isOwnerCurrent()) {
                  host.showToast(
                    `Imported ${source.asset.displayName}; settlement acknowledgement is pending retry (${detail}).`,
                    'error',
                  );
                }
              }
              if (host.isOwnerCurrent()) {
                host.onLibraryChanged?.();
              }
              return 'committed';
            })().catch((settleError) => {
              settlePromise = undefined;
              throw settleError;
            });
            return settlePromise;
          };
          if (!hasCommitInQueue) {
            controller.signal.addEventListener(
              'abort',
              () => {
                if (!attached) {
                  void finalizeAfterQueueCommit('abort').catch((cleanupError) => {
                    const detail = host.retainImportFailure(cleanupError, source.asset.displayName);
                    if (host.isOwnerCurrent()) {
                      host.showToast(
                        'Failed to import ' + source.asset.displayName + ': ' + detail,
                        'error',
                      );
                    }
                  });
                }
              },
              { once: true },
            );
          }
          return {
            resolution: {
              kind: 'resolved',
              asset: staged.asset,
              fence,
              prepareAttachment,
              rollbackAttachment,
              markAttached: () => {
                if (attached) return;
                attached = true;
                if (!hasCommitInQueue) {
                  void finalizeAfterQueueCommit('settle').catch((settleError) => {
                    if (settleError instanceof IncompleteImportCleanupError) {
                      cleanupRegistry.register(settleError.retryCleanup);
                    }
                    const detail = host.retainImportFailure(settleError, source.asset.displayName);
                    if (host.isOwnerCurrent()) {
                      host.showToast(
                        `Imported ${source.asset.displayName}; settlement acknowledgement is pending retry (${detail}).`,
                        'error',
                      );
                    }
                  });
                }
              },
            },
            finalizeAfterQueueCommit,
          };
        } catch (error) {
          if (error instanceof IncompleteImportCleanupError) {
            cleanupRegistry.register(error.retryCleanup);
          }
          const detail = host.retainImportFailure(error, source.asset.displayName);
          if (
            !(error instanceof IncompleteImportCleanupError) &&
            (!stillWanted() || controller.signal.aborted)
          ) {
            return { resolution: { kind: 'aborted' } };
          }
          if (toastOnError) {
            if (host.isOwnerCurrent()) {
              host.showToast(
                'Failed to import ' + source.asset.displayName + ': ' + detail,
                'error',
              );
            }
            return { resolution: { kind: 'aborted' } };
          }
          throw error;
        }
      }
      if (disposition?.kind !== 'ready') {
        if (host.isOwnerCurrent()) {
          const suffix =
            inspectFailureDetail !== undefined
              ? `: ${inspectFailureDetail}`
              : '; verify the project folder and try again.';
          host.showToast(
            `Unable to verify project folder binding for ${source.asset.displayName}${suffix}`,
            'error',
          );
        }
        return { resolution: { kind: 'aborted' } };
      }
    }

    // A reserved proposal is bound to the exact ID issued by main. A later
    // reuse candidate must not replace the identity in the approved draft.
    const reusable = source.ticket
      ? undefined
      : await findReusableFolderImportedLibraryAsset({
          projectId,
          projectAssets: host.getVisualProject().assets,
          sourceAsset: source.asset,
          missingAssetIds: host.getMissingAssetIds(),
          ...(host.probeFolderAsset === undefined
            ? {}
            : { probeFolderAsset: host.probeFolderAsset }),
        });
    if (!stillWanted()) return { resolution: { kind: 'aborted' } };
    if (reusable !== undefined) {
      return {
        resolution: {
          kind: 'resolved',
          asset: reusable,
          reused: true,
          fence,
          markAttached: () => undefined,
        },
      };
    }

    let enrichedSource = source;
    if (
      (source.asset.kind === 'video' || source.asset.kind === 'audio') &&
      source.asset.descriptor.durationUs === undefined &&
      source.asset.bytes <= MAX_WITNESSED_METADATA_PROBE_BYTES
    ) {
      try {
        const file = await readOriginal(source.witness, source.asset);
        if (!stillWanted()) return { resolution: { kind: 'aborted' } };
        const described = await describeFile(
          file,
          source.asset.kind,
          source.asset.descriptor.mimeType,
        );
        enrichedSource = {
          ...source,
          asset: {
            ...source.asset,
            descriptor: { ...source.asset.descriptor, ...described },
          },
        };
      } catch {
        // Non-fatal: fall back to catalog descriptor when witnessed metadata probe is unavailable.
      }
    }
    if (!stillWanted()) return { resolution: { kind: 'aborted' } };

    const folderTarget: FolderMediaImportTarget = {
      projectId,
      stillCurrent: stillWanted,
      signal: controller.signal,
    };

    if (reserveForProposal) {
      // Preview reserves authority only. It never writes an original or a recovery receipt.
      const ticket = await reserveLibraryFolderMedia(folderTarget, enrichedSource, true);
      const id = ticket.folderAssetId;
      const release = () => revokeDesktopDroppedFileTickets([ticket.id]);
      if (
        !id ||
        !ticket.expiresAt ||
        !Number.isSafeInteger(ticket.expiresAt) ||
        ticket.expiresAt <= Date.now() ||
        !FOLDER_IMPORTED_ASSET_ID_PATTERN.test(id) ||
        !stillWanted() ||
        Object.hasOwn(host.getVisualProject().assets, id)
      ) {
        await release();
        throw new Error('The project import reservation is no longer valid.');
      }
      let markAttached: (() => void) | undefined;
      let published = false;
      let attached = false;
      const warning =
        'Stock staging cleanup is pending. Close any app using the temporary file. JOY will retry on the next import or project close.';
      const retryDiscard = async () => {
        const result: unknown = await window.joyDesktop?.invoke(
          'desktop.media.project.folder.import-dropped',
          {
            version: 1,
            action: 'discard-stock',
            projectId,
            assetId: id,
          },
        );
        if (
          !result ||
          typeof result !== 'object' ||
          !('kind' in result) ||
          result.kind !== 'discarded' ||
          ('cleanupWarning' in result && result.cleanupWarning === true)
        )
          throw new Error(warning);
      };
      const discard = async (afterSave = false) => {
        try {
          await retryDiscard();
          cleanupRegistry.unregister?.(retryDiscard);
        } catch {
          cleanupRegistry.register(retryDiscard);
          if (host.isOwnerCurrent() && host.getProjectId() === projectId)
            host.showToast(
              afterSave ? 'Stock edit saved. ' + warning : warning,
              afterSave ? 'info' : 'error',
            );
          throw new IncompleteImportCleanupError(warning, retryDiscard);
        }
      };
      return {
        resolution: {
          kind: 'resolved',
          asset: { ...enrichedSource.asset, id, projectId },
          fence,
          expiresAt: ticket.expiresAt,
          publishOnApproval: async () => {
            if (published) return;
            if (
              !stillWanted() ||
              host.getProjectId() !== projectId ||
              Object.hasOwn(host.getVisualProject().assets, id)
            )
              throw new Error('The original project changed before approval.');
            const imported = await resolve(
              { ...enrichedSource, ticket },
              { fence, surfaceGuard: { signal: controller.signal } },
            ).finally(async () => {
              if (controller.signal.aborted) await discard();
            });
            if (imported.kind !== 'resolved' || imported.asset.id !== id)
              throw new Error('The approved original could not be verified.');
            markAttached = imported.markAttached;
            published = true;
          },
          rollbackAttachment: async () => {
            controller.abort();
            await Promise.all([release(), discard()]);
          },
          markAttached: () => {
            if (!published || attached) return;
            attached = true;
            // A confirmed head is final even if the worker could not remove a
            // locked scratch file. Check its idempotent cleanup separately.
            void discard(true).catch(() => undefined);
            markAttached?.();
          },
        },
      };
    }

    beginProgress(controller, source.asset.displayName);
    try {
      const controlPlane = host.getControlPlaneProject();
      const result = await runFolderImport(
        {
          projectId: controlPlane.controlPlaneProjectId,
          projectTitle: controlPlane.title,
          files: [],
          client: host.getClient(),
          originalAssetCache: host.getOriginalAssetCache(),
          onProgress: (progress) => {
            if (!stillWanted()) return;
            host.onProgressUpdate?.(
              controller,
              { ...progress, fileName: source.asset.displayName, current: 1, total: 1 },
              source.asset.displayName,
            );
          },
        },
        folderTarget,
        enrichedSource,
      );
      const asset = result.asset;
      const publication: ConfirmedLibraryFolderPublication = {
        kind: 'confirmed',
        projectId,
        asset,
        ...(result.cleanupWarning ? { cleanupWarning: true as const } : {}),
      };
      // Proposal bytes are still private worker staging until the exact head commits.
      if (!source.ticket && !host.persistPublication(publication, false)) {
        throw new Error(
          'Verified original ' + asset.id + ' retained; receipt persistence needs reconciliation.',
        );
      }
      if (
        asset.sha256 !== source.asset.sha256 ||
        asset.bytes !== source.asset.bytes ||
        asset.kind !== source.asset.kind
      ) {
        throw new Error(
          'Library identity changed; the verified original was retained for reconciliation.',
        );
      }
      assertFolderImportAttachable(folderTarget, asset.id, result.cleanupWarning === true);
      if (!stillWanted()) {
        if (host.isOwnerCurrent()) {
          host.showToast(
            'Import stopped. Verified original was retained without attachment.',
            'info',
          );
        }
        return { resolution: { kind: 'aborted' } };
      }
      let marked = false;
      return {
        resolution: {
          kind: 'resolved',
          asset,
          fence,
          markAttached: () => {
            if (marked) return;
            marked = true;
            if (!host.persistPublication(publication, true) && host.isOwnerCurrent()) {
              host.showToast(
                'Import attached; publication receipt persistence needs reconciliation.',
                'error',
              );
            }
            if (result.cleanupWarning && host.isOwnerCurrent()) {
              host.showToast('Verified original attached; staging cleanup is pending.', 'info');
            }
            if (host.isOwnerCurrent()) {
              host.onLibraryChanged?.();
            }
          },
        },
      };
    } catch (error) {
      const detail = host.retainImportFailure(error, source.asset.displayName);
      if (controller.signal.aborted) {
        if (host.isOwnerCurrent()) {
          host.showToast(
            'Media import cancelled; confirmed originals, if any, were retained for reconciliation.',
            'info',
          );
        }
        return { resolution: { kind: 'aborted' } };
      }
      if (toastOnError) {
        if (host.isOwnerCurrent()) {
          host.showToast('Failed to import ' + source.asset.displayName + ': ' + detail, 'error');
        }
        return { resolution: { kind: 'aborted' } };
      }
      throw error;
    }
  };

  const resolve: LibraryFolderPlacementController['resolve'] = (source, options = {}) => {
    const toastOnError = options.toastOnError === true;
    const baseFence = options.fence ?? captureFence(undefined, options.surfaceGuard);
    if (!baseFence.isCurrent()) {
      const error = new Error('The import destination is no longer current.');
      if (toastOnError) {
        if (host.isOwnerCurrent()) host.showToast(error.message, 'error');
        return Promise.resolve({ kind: 'aborted' });
      }
      return Promise.reject(error);
    }

    const controller = new AbortController();
    pendingControllers.add(controller);
    const surfaceSignal = options.surfaceGuard?.signal ?? baseFence.signal;
    const onSurfaceAbort = () => {
      pendingControllers.delete(controller);
      if (!controller.signal.aborted) controller.abort();
      endProgress(controller);
    };
    if (surfaceSignal !== undefined) {
      if (surfaceSignal.aborted) {
        onSurfaceAbort();
      } else {
        surfaceSignal.addEventListener('abort', onSurfaceAbort, { once: true });
      }
    }

    const itemFence: LibraryPlacementFence = {
      destination: baseFence.destination,
      ...(baseFence.rootPlayheadUs === undefined
        ? {}
        : { rootPlayheadUs: baseFence.rootPlayheadUs }),
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted && baseFence.isCurrent(),
    };

    const run = async (): Promise<LibraryPlacementResolution> => {
      try {
        if (cleanupRegistry.size() > 0) {
          await drainPendingCleanups(false);
        }
        const { resolution, finalizeAfterQueueCommit } = await executeQueuedResolution(
          source,
          itemFence,
          controller,
          toastOnError,
          options.commitInQueue !== undefined,
          options.reserveForProposal === true,
        );
        if (
          options.commitInQueue !== undefined &&
          (resolution.kind === 'resolved' || resolution.kind === 'passthrough')
        ) {
          try {
            await options.commitInQueue(resolution);
          } catch (commitError) {
            if (commitError instanceof IncompleteImportCleanupError) {
              cleanupRegistry.register(commitError.retryCleanup);
              host.retainImportFailure(commitError, source.asset.displayName);
              if (toastOnError) {
                if (host.isOwnerCurrent()) {
                  host.showToast(
                    'Failed to import ' + source.asset.displayName + ': ' + commitError.message,
                    'error',
                  );
                }
                return { kind: 'aborted' };
              }
              throw commitError;
            }
            try {
              await finalizeAfterQueueCommit?.('abort');
            } catch (cleanupError) {
              if (cleanupError instanceof IncompleteImportCleanupError) {
                cleanupRegistry.register(cleanupError.retryCleanup);
              }
              const commitMessage =
                commitError instanceof Error ? commitError.message : String(commitError);
              const cleanupMessage =
                cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
              const combined = commitMessage.includes(cleanupMessage)
                ? commitMessage
                : `${commitMessage} (${cleanupMessage})`;
              const wrapped =
                cleanupError instanceof IncompleteImportCleanupError
                  ? new IncompleteImportCleanupError(combined, cleanupError.retryCleanup)
                  : new Error(combined);
              host.retainImportFailure(wrapped, source.asset.displayName);
              if (toastOnError) {
                if (host.isOwnerCurrent()) {
                  host.showToast(
                    'Failed to import ' + source.asset.displayName + ': ' + wrapped.message,
                    'error',
                  );
                }
                return { kind: 'aborted' };
              }
              throw wrapped;
            }
            throw commitError;
          }
          try {
            const settled = await finalizeAfterQueueCommit?.('settle');
            if (settled === 'aborted') {
              return { kind: 'aborted' };
            }
          } catch (settleError) {
            if (settleError instanceof IncompleteImportCleanupError) {
              cleanupRegistry.register(settleError.retryCleanup);
            }
            const detail = host.retainImportFailure(settleError, source.asset.displayName);
            if (toastOnError) {
              if (host.isOwnerCurrent()) {
                host.showToast(
                  'Failed to import ' + source.asset.displayName + ': ' + detail,
                  'error',
                );
              }
              return { kind: 'aborted' };
            }
            throw settleError;
          }
        }
        return resolution;
      } finally {
        surfaceSignal?.removeEventListener('abort', onSurfaceAbort);
        pendingControllers.delete(controller);
        endProgress(controller);
      }
    };

    const resultPromise = queueTail.then(run, run);
    queueTail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  };

  const retryPendingCleanups = (): Promise<void> => {
    const retryRun = () => drainPendingCleanups(true);
    const next = queueTail.then(retryRun, retryRun);
    queueTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    captureFence,
    placeAtCapturedDestination,
    resolve,
    hasActiveImports: () =>
      (activeImportController !== null && !activeImportController.signal.aborted) ||
      [...pendingControllers].some((candidate) => !candidate.signal.aborted),
    cancelActive,
    retryPendingCleanups,
    invalidate,
  };
}

export interface ImportProgressCoordinatorState {
  readonly fileProgress?: DroppedImportProgressState | undefined;
  readonly libraryProgress?: DroppedImportProgressState | undefined;
}

export function selectActiveImportProgress(
  state: ImportProgressCoordinatorState,
): DroppedImportProgressState | undefined {
  return state.fileProgress ?? state.libraryProgress;
}

export interface ImportProgressCoordinator {
  readonly getSnapshot: () => DroppedImportProgressState | undefined;
  readonly getState: () => ImportProgressCoordinatorState;
  readonly startFileImport: (controller: AbortController, fileName: string, total: number) => void;
  readonly updateFileImport: (
    controller: AbortController,
    progress: { ratio: number; fileName?: string; current?: number; total?: number },
    fileName: string,
    total: number,
    index?: number,
  ) => void;
  readonly endFileImport: (controller: AbortController) => void;
  readonly startLibraryImport: (controller: AbortController, fileName: string) => void;
  readonly updateLibraryImport: (
    controller: AbortController,
    progress: { ratio: number; fileName?: string; current?: number; total?: number },
    fileName: string,
  ) => void;
  readonly endLibraryImport: (controller: AbortController) => void;
  readonly cancelActiveBanner: (cancelLibrary: () => boolean) => boolean;
  readonly clearAll: () => void;
}

export function createImportProgressCoordinator(
  onChange: (active: DroppedImportProgressState | undefined) => void,
): ImportProgressCoordinator {
  let fileController: AbortController | null = null;
  let libraryController: AbortController | null = null;
  let fileProgress: DroppedImportProgressState | undefined;
  let libraryProgress: DroppedImportProgressState | undefined;

  const emit = (): void => {
    onChange(selectActiveImportProgress({ fileProgress, libraryProgress }));
  };

  return {
    getSnapshot: () => selectActiveImportProgress({ fileProgress, libraryProgress }),
    getState: () => ({ fileProgress, libraryProgress }),
    startFileImport: (controller, fileName, total) => {
      fileController = controller;
      fileProgress = { fileName, current: 0, total, percentage: 0, cancelling: false };
      emit();
    },
    updateFileImport: (controller, progress, fileName, total, index = 1) => {
      if (fileController !== controller) return;
      fileProgress = {
        fileName: progress.fileName ?? fileProgress?.fileName ?? fileName,
        current: progress.current ?? fileProgress?.current ?? index,
        total: progress.total ?? fileProgress?.total ?? total,
        percentage: Math.round(progress.ratio * 100),
        cancelling: fileProgress?.cancelling ?? false,
      };
      emit();
    },
    endFileImport: (controller) => {
      if (fileController !== controller) return;
      fileController = null;
      fileProgress = undefined;
      emit();
    },
    startLibraryImport: (controller, fileName) => {
      libraryController = controller;
      libraryProgress = { fileName, current: 0, total: 1, percentage: 0, cancelling: false };
      emit();
    },
    updateLibraryImport: (controller, progress, fileName) => {
      if (libraryController !== controller) return;
      libraryProgress = {
        fileName: progress.fileName ?? libraryProgress?.fileName ?? fileName,
        current: progress.current ?? libraryProgress?.current ?? 1,
        total: progress.total ?? libraryProgress?.total ?? 1,
        percentage: Math.round(progress.ratio * 100),
        cancelling: libraryProgress?.cancelling ?? false,
      };
      emit();
    },
    endLibraryImport: (controller) => {
      if (libraryController !== controller) return;
      libraryController = null;
      libraryProgress = undefined;
      emit();
    },
    cancelActiveBanner: (cancelLibrary) => {
      if (fileProgress !== undefined) {
        if (fileController === null || fileController.signal.aborted) return false;
        fileProgress = { ...fileProgress, cancelling: true };
        emit();
        fileController.abort();
        return true;
      }
      const cancelledLibrary = cancelLibrary();
      if (!cancelledLibrary) return false;
      if (libraryProgress !== undefined) {
        libraryProgress = { ...libraryProgress, cancelling: true };
        emit();
      }
      return true;
    },
    clearAll: () => {
      fileController = null;
      libraryController = null;
      if (fileProgress === undefined && libraryProgress === undefined) return;
      fileProgress = undefined;
      libraryProgress = undefined;
      emit();
    },
  };
}

export async function importOwnedLibraryFiles<T>(
  files: readonly File[],
  begin: (files: readonly File[]) => {
    current(): boolean;
    importFile(file: File, index: number): Promise<T>;
    place(assets: readonly T[]): void;
    cancel(): void;
    finish(): void;
  },
): Promise<void> {
  const batch = begin(files);
  try {
    const assets: T[] = [];
    for (let index = 0; index < files.length; index++) {
      if (!batch.current()) throw new Error('The import is no longer current.');
      assets.push(await batch.importFile(files[index]!, index));
    }
    if (!batch.current()) throw new Error('The import is no longer current.');
    batch.place(assets);
  } catch (error) {
    batch.cancel();
    throw error;
  } finally {
    batch.finish();
  }
}
