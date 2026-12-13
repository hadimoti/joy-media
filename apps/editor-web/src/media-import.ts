import {
  BrowserControlPlaneClient,
  type BrowserAsset,
  type BrowserAssetRegistration,
  type BrowserMediaDescriptor,
} from './control-plane-client.js';
import {
  openOpfsOriginalAssetCache,
  type OpfsOriginalAssetCache,
} from './opfs-original-asset-cache.js';
import { inspectImageAnimation, validateImageAnimationBudget } from './animated-image-metadata.js';
import { revokeDetachedObjectUrl } from './media-object-url.js';
import { sha256OfBlob } from './blob-sha256.js';
import { importFolderMedia, inspectFolderMediaImport } from './folder-media-preview.js';
import {
  onDesktopDroppedImportProgress,
  prepareDesktopDroppedFiles,
  revokeDesktopDroppedFileTickets,
  type DesktopDroppedFileTicket,
  type DesktopDroppedFileBatch,
} from './desktop-client.js';

export interface MediaImportProgress {
  readonly ratio: number;
  readonly message: string;
  readonly fileName?: string;
  readonly current?: number;
  readonly total?: number;
}

export interface MediaImportOptions {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly file: File;
  /** Explicit native editor identity (not the control-plane binding). Omit for the legacy route. */
  readonly folderTarget?: FolderMediaImportTarget;
  /** Optional human-readable catalog name when the upload file is synthetic. */
  readonly displayName?: string;
  readonly assetId?: string;
  readonly client?: Pick<
    BrowserControlPlaneClient,
    'ensureProject' | 'registerAsset' | 'assets' | 'uploadAssetOriginal'
  >;
  readonly originalAssetCache?:
    Pick<OpfsOriginalAssetCache, 'put'> | Promise<Pick<OpfsOriginalAssetCache, 'put'>>;
  readonly onProgress?: (progress: MediaImportProgress) => void;
  readonly describeMedia?: (
    file: File,
    kind: BrowserAsset['kind'],
    mimeType: string,
  ) => Promise<BrowserMediaDescriptor>;
  readonly createAssetId?: () => string;
}

export interface DroppedMediaImportOptions {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly files: readonly File[];
  readonly folderTarget?: FolderMediaImportTarget;
  readonly client?: Pick<
    BrowserControlPlaneClient,
    'ensureProject' | 'importDroppedAsset' | 'cancelDroppedImport'
  >;
  readonly originalAssetCache?:
    | Pick<OpfsOriginalAssetCache, 'putFromVerifiedDesktopImport'>
    | Promise<Pick<OpfsOriginalAssetCache, 'putFromVerifiedDesktopImport'>>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: MediaImportProgress) => void;
  /** For a folder target, check the current attachment fence in the callback after every await. */
  readonly onImported?: (
    asset: BrowserAsset,
    ticket: DesktopDroppedFileTicket,
  ) => void | Promise<void>;
}

export interface FolderDroppedReceipt {
  readonly assetId: string;
  readonly displayName: string;
  readonly asset: BrowserAsset;
  readonly revision: string;
  readonly cleanupWarning?: true;
}
export interface DroppedMediaImportBatchResult {
  readonly assets: readonly BrowserAsset[];
  /** Confirmed owned bytes, even when a later cancellation prevents attachment.
   * A document owner must recheck its own scope immediately before attaching. */
  readonly folderReceipts?: readonly FolderDroppedReceipt[];
  readonly failures: readonly { readonly displayName: string; readonly message: string }[];
  readonly cancelled: boolean;
  readonly skippedMessage?: string;
  readonly folderDepth: 1;
  readonly folderCount: number;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  aac: 'audio/aac',
  aiff: 'audio/aiff',
  avif: 'image/avif',
  bmp: 'image/bmp',
  flac: 'audio/flac',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  m4a: 'audio/mp4',
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  ogv: 'video/ogg',
  png: 'image/png',
  wav: 'audio/wav',
  webm: 'video/webm',
  webp: 'image/webp',
};

const generatedAssetIdsByFile = new WeakMap<File, Map<string, string>>();

export interface FolderMediaImportTarget {
  readonly projectId: string;
  readonly stillCurrent: () => boolean;
  readonly signal?: AbortSignal;
  /** Explicit opt-in only when the caller permits a genuinely unbound legacy project. */
  readonly allowUnboundLegacy?: boolean;
}

export type FolderMediaImportResult =
  | { readonly kind: 'unbound' }
  | { readonly kind: 'imported'; readonly asset: BrowserAsset; readonly cleanupWarning?: true };

function folderImportWanted(target: FolderMediaImportTarget): boolean {
  try {
    return !target.signal?.aborted && target.stillCurrent();
  } catch {
    return false;
  }
}

/** Call at each async attachment boundary, including in the final document owner. */
export function assertFolderImportAttachable(
  target: FolderMediaImportTarget,
  assetId: string,
  cleanupWarning = false,
): void {
  if (!folderImportWanted(target))
    throw new Error(
      (target.signal?.aborted ? 'Import cancelled' : 'Project changed') +
        ' after folder publication; verified original ' +
        assetId +
        ' retained without attaching' +
        (cleanupWarning ? '; staging cleanup pending' : ''),
    );
}

/**
 * A scoped folder import returns metadata only after the native importer verified the
 * exact bytes. Uncertain publication is not rollback; callers must never retry
 * through the global library. The saved document remains the caller's responsibility.
 */
export async function tryImportFolderMediaFile(
  options: MediaImportOptions,
  target: FolderMediaImportTarget,
): Promise<FolderMediaImportResult> {
  const wanted = () => folderImportWanted(target);
  const progress = (ratio: number, message: string) => {
    try {
      report(options, ratio, message);
    } catch {
      /* Observer errors cannot change publication. */
    }
  };
  const check = () => {
    if (!wanted()) throw new Error('Folder media import cancelled or project changed');
  };
  check();
  const disposition = await inspectFolderMediaImport(target.projectId);
  check();
  if (disposition.kind === 'unbound') return { kind: 'unbound' };
  if (disposition.kind !== 'ready')
    throw new Error('Native project folder import unavailable; no shared library fallback');
  const { file } = options;
  const displayName = options.displayName ?? file.name;
  if (
    !Number.isSafeInteger(file.size) ||
    file.size < 1 ||
    file.size > 5 * 1024 ** 3 ||
    !file.name ||
    file.name.length > 255 ||
    /[\\/]/u.test(file.name) ||
    !displayName ||
    displayName.length > 255 ||
    /[\\/]/u.test(displayName)
  )
    throw new Error('Invalid folder media selection');
  if (options.assetId !== undefined && !/^folder-import-[a-f0-9]{32}$/u.test(options.assetId))
    throw new Error('Explicit asset identity is not a folder import identity');
  const declared = normalizedMimeType(file);
  const mimeType = sniffMediaMimeType(
    new Uint8Array(await file.slice(0, 64).arrayBuffer()),
    declared,
  );
  check();
  const kind = assetKind(mimeType);
  // Existing image animation inspection requires a whole-file buffer. Do not
  // mislabel large animated images or claim bounded metadata decoding here.
  if (kind === 'image' && file.size > 32 * 1024 * 1024)
    throw new Error('Folder image metadata is limited to 32 MiB; choose a smaller image');
  progress(0.05, 'Hashing ' + file.name + ' for folder import...');
  const sha256 = await sha256OfBlob(
    file,
    target.signal === undefined ? {} : { signal: target.signal },
  );
  check();
  const descriptor = {
    ...(await (options.describeMedia ?? describeMedia)(file, kind, mimeType)),
    mimeType,
  };
  check();
  const id = options.assetId ?? 'folder-import-' + crypto.randomUUID().replaceAll('-', '');
  const asset: BrowserAsset = {
    id,
    projectId: target.projectId,
    kind,
    displayName,
    sha256,
    bytes: file.size,
    descriptor,
    createdAt: Date.now(),
    cloudBacked: false,
  };
  const outcome = await importFolderMedia(
    target.projectId,
    disposition.revision,
    { id, kind, displayName, sha256, bytes: file.size, mimeType },
    file,
    wanted,
    {
      ...(target.signal === undefined ? {} : { signal: target.signal }),
      onProgress: (phase, written, total) =>
        progress(
          0.15 + (0.84 * written) / total,
          phase === 'finalizing'
            ? 'Verifying folder original...'
            : 'Storing ' + file.name + ' in the project folder...',
        ),
    },
  );
  if (outcome !== 'restored' && outcome !== 'restored-cleanup-pending')
    throw new Error(
      outcome === 'unconfirmed'
        ? 'Folder publication unconfirmed for ' +
            id +
            '; reconcile before retrying, do not use the shared library'
        : 'Folder media import ' + outcome + '; no shared library fallback',
    );
  const ensureAttachable = () =>
    assertFolderImportAttachable(target, id, outcome === 'restored-cleanup-pending');
  ensureAttachable();
  progress(
    1,
    outcome === 'restored-cleanup-pending'
      ? 'Folder original stored; staging cleanup pending'
      : file.name + ' stored in the project folder.',
  );
  ensureAttachable();
  return {
    kind: 'imported',
    asset,
    ...(outcome === 'restored-cleanup-pending' ? { cleanupWarning: true as const } : {}),
  };
}

/**
 * Registers an original only after local integrity verification, then stores
 * the exact bytes in the local media library. A retry resumes an interrupted
 * store when the existing registration still matches the selected file.
 */
export async function importMediaFile(options: MediaImportOptions): Promise<BrowserAsset> {
  if (options.folderTarget !== undefined) {
    const result = await tryImportFolderMediaFile(options, options.folderTarget);
    if (result.kind === 'imported') {
      // A completion observer can schedule a microtask before this continuation.
      assertFolderImportAttachable(
        options.folderTarget,
        result.asset.id,
        result.cleanupWarning === true,
      );
      return result.asset;
    }
    if (
      options.folderTarget.allowUnboundLegacy !== true ||
      !folderImportWanted(options.folderTarget)
    )
      throw new Error('Folder target is unbound or no longer current; no shared library fallback');
    // Only an authoritative unbound response and explicit caller permission permit the legacy path.
  }
  const client = options.client ?? new BrowserControlPlaneClient();
  const cache = await (options.originalAssetCache ?? openOpfsOriginalAssetCache());
  const { file } = options;
  if (file.size < 1) throw new Error('selected media file is empty');
  if (file.name.length < 1 || file.name.length > 255 || /[\\/]/.test(file.name)) {
    throw new Error('selected media file name is invalid');
  }

  const declaredMimeType = normalizedMimeType(file);
  const displayName = options.displayName ?? file.name;
  if (displayName.length < 1 || displayName.length > 255 || /[\\/]/.test(displayName)) {
    throw new Error('asset display name is invalid');
  }
  report(options, 0.02, `Reading ${file.name}...`);
  const buffer = await readFileWithProgress(file, (ratio) => {
    report(options, 0.02 + 0.38 * ratio, `Reading ${file.name}...`);
  });
  report(options, 0.42, `Hashing ${file.name}...`);
  const sha256 = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)));
  const mimeType = sniffMediaMimeType(new Uint8Array(buffer), declaredMimeType);
  const kind = assetKind(mimeType);
  const explicitAssetId = options.assetId?.trim() || undefined;
  let idsByProject = generatedAssetIdsByFile.get(file);
  let generatedAssetId =
    explicitAssetId === undefined ? idsByProject?.get(options.projectId) : undefined;
  if (explicitAssetId === undefined && generatedAssetId === undefined) {
    generatedAssetId = options.createAssetId
      ? options.createAssetId()
      : createImportedAssetId(sha256);
    idsByProject ??= new Map<string, string>();
    idsByProject.set(options.projectId, generatedAssetId);
    generatedAssetIdsByFile.set(file, idsByProject);
  }
  const id = explicitAssetId || generatedAssetId!;
  validateAssetId(id);

  const descriptor = await (options.describeMedia ?? describeMedia)(file, kind, mimeType);
  const registration: BrowserAssetRegistration = {
    id,
    kind,
    displayName,
    sha256,
    bytes: file.size,
    descriptor: { ...descriptor, mimeType },
    locations: [{ kind: 'opfs-cache', ref: `opfs-${sha256.slice(0, 32)}` }],
  };

  report(options, 0.55, `Saving ${file.name} locally...`);
  await cache.put(
    {
      assetId: registration.id,
      sha256: registration.sha256,
      bytes: registration.bytes,
      mimeType: registration.descriptor.mimeType,
    },
    file,
  );

  report(options, 0.82, `Registering ${file.name}...`);
  await client.ensureProject(options.projectId, options.projectTitle);
  const registered = await registerOrResume(client, options.projectId, registration);

  report(options, 0.9, `Storing ${file.name} in the local media library...`);
  const uploaded = await client.uploadAssetOriginal(
    options.projectId,
    registered,
    file,
    (ratio) => {
      report(options, 0.9 + 0.1 * ratio, `Storing ${file.name} in the local media library...`);
    },
  );
  report(options, 1, `${file.name} stored in the local media library.`);
  if (explicitAssetId === undefined) {
    idsByProject?.delete(options.projectId);
    if (idsByProject?.size === 0) generatedAssetIdsByFile.delete(file);
  }
  return uploaded;
}

const FOLDER_DROPPED_CHANNEL = 'desktop.media.project.folder.import-dropped';
const asRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function resolveTicketSourceFile(
  files: readonly File[],
  ticket: DesktopDroppedFileTicket,
  consumedIndices: Set<number>,
): File | undefined {
  const expectedName = ticket.displayName.normalize('NFC');
  const indexed = files[ticket.sourceIndex];
  if (
    !consumedIndices.has(ticket.sourceIndex) &&
    indexed !== undefined &&
    indexed.name.normalize('NFC') === expectedName
  ) {
    consumedIndices.add(ticket.sourceIndex);
    return indexed;
  }
  for (let index = 0; index < files.length; index += 1) {
    if (consumedIndices.has(index)) continue;
    const candidate = files[index];
    if (candidate !== undefined && candidate.name.normalize('NFC') === expectedName) {
      consumedIndices.add(index);
      return candidate;
    }
  }
  return undefined;
}

async function importFolderDroppedBatch(
  options: DroppedMediaImportOptions,
  batch: DesktopDroppedFileBatch,
  target: FolderMediaImportTarget,
  libraryDescriptor?: BrowserMediaDescriptor,
): Promise<DroppedMediaImportBatchResult> {
  const bridge = window.joyDesktop;
  if (bridge === undefined || !bridge.channels.includes(FOLDER_DROPPED_CHANNEL))
    throw new Error('Native folder dropped import unavailable; no shared library fallback');
  const wanted = () => folderImportWanted(target);
  const assets: BrowserAsset[] = [],
    failures: { displayName: string; message: string }[] = (batch.rejectedItems ?? []).map(
      (item) => ({ displayName: item.displayName, message: item.message }),
    ),
    folderReceipts: FolderDroppedReceipt[] = [];
  const consumedSourceIndices = new Set<number>();
  let active: DesktopDroppedFileTicket | undefined;
  let cancelled = false;
  const progress = (
    ticket: DesktopDroppedFileTicket,
    index: number,
    ratio: number,
    message: string,
  ) => {
    try {
      options.onProgress?.({
        ratio: Math.max(0, Math.min(1, ratio)),
        message,
        fileName: ticket.displayName,
        current: index + 1,
        total: batch.tickets.length,
      });
    } catch {
      /* Observational only. */
    }
  };
  const cancelActive = () => {
    if (active !== undefined)
      try {
        void Promise.resolve(
          bridge.invoke('desktop.media.asset.cancel-dropped-import', { ticketId: active.id }),
        ).catch(() => undefined);
      } catch {
        /* Cancellation is best effort. */
      }
  };
  const unsubscribe = onDesktopDroppedImportProgress((event) => {
    if (active === undefined || active.id !== event.ticketId) return;
    if (!wanted()) {
      cancelActive();
      return;
    }
    const index = batch.tickets.indexOf(active);
    progress(
      active,
      index,
      event.stage === 'hash' ? 0.4 * event.ratio : 0.4 + 0.55 * event.ratio,
      'Importing ' + active.displayName + ' into the project folder...',
    );
    if (!wanted()) cancelActive();
  });
  target.signal?.addEventListener('abort', cancelActive);
  try {
    for (const [index, ticket] of batch.tickets.entries()) {
      if (!wanted()) {
        cancelled = true;
        break;
      }
      active = ticket;
      try {
        progress(ticket, index, 0.01, 'Preparing ' + ticket.displayName + '...');
        if (!wanted()) {
          cancelled = true;
          break;
        }
        // Each ticket is admitted against the current saved head, not a stale
        // revision captured before an earlier attachment or document save.
        const disposition = await inspectFolderMediaImport(target.projectId);
        if (!wanted()) {
          cancelled = true;
          break;
        }
        if (disposition.kind !== 'ready')
          throw new Error(
            'Native folder import target changed or unavailable; no shared library fallback',
          );
        const file = resolveTicketSourceFile(options.files, ticket, consumedSourceIndices);
        if (file !== undefined && ticket.mediaKind === 'image' && file.size > 32 * 1024 * 1024)
          throw new Error('Folder image metadata is limited to 32 MiB; choose a smaller image');
        const descriptor =
          libraryDescriptor ??
          (file === undefined
            ? { mimeType: ticket.mimeType }
            : await describeDroppedMedia(file, ticket.mediaKind, ticket.mimeType));
        if (!wanted()) {
          cancelled = true;
          break;
        }
        progress(
          ticket,
          index,
          0.02,
          'Importing ' + ticket.displayName + ' into the project folder...',
        );
        if (!wanted()) {
          cancelled = true;
          break;
        }
        const value = await bridge.invoke(FOLDER_DROPPED_CHANNEL, {
          version: 1,
          projectId: target.projectId,
          expectedRevision: disposition.revision,
          ticketId: ticket.id,
          descriptor,
        });
        if (
          !asRecord(value) ||
          typeof value.id !== 'string' ||
          !/^folder-import-[a-f0-9]{32}$/u.test(value.id) ||
          value.kind !== ticket.mediaKind ||
          value.displayName !== ticket.displayName ||
          typeof value.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(value.sha256) ||
          typeof value.bytes !== 'number' ||
          !Number.isSafeInteger(value.bytes) ||
          value.bytes < 1 ||
          value.bytes > 5 * 1024 ** 3 ||
          !asRecord(value.descriptor) ||
          value.descriptor.mimeType !== ticket.mimeType ||
          value.deduplicated !== false ||
          value.folderRevision !== disposition.revision
        )
          throw new Error('Folder publication receipt unconfirmed; reconcile before retrying');
        const assetId = value.id,
          warning = value.cleanupWarning === true;
        const d: BrowserMediaDescriptor = {
          mimeType: ticket.mimeType,
          ...Object.fromEntries(
            ['durationUs', 'width', 'height'].flatMap((key) => {
              const n = (value.descriptor as Record<string, unknown>)[key];
              return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? [[key, n]] : [];
            }),
          ),
        };
        const asset: BrowserAsset = {
          id: assetId,
          projectId: target.projectId,
          kind: ticket.mediaKind,
          displayName: ticket.displayName,
          sha256: value.sha256,
          bytes: value.bytes,
          descriptor: d,
          createdAt: Date.now(),
          cloudBacked: false,
        };
        folderReceipts.push({
          assetId,
          displayName: ticket.displayName,
          asset,
          revision: disposition.revision,
          ...(warning ? { cleanupWarning: true as const } : {}),
        });
        assertFolderImportAttachable(target, assetId, warning);
        // Completion observers can synchronously cancel or change the project.
        progress(
          ticket,
          index,
          1,
          warning
            ? 'Folder original stored; staging cleanup pending'
            : ticket.displayName + ' stored in the project folder.',
        );
        assertFolderImportAttachable(target, assetId, warning);
        if (options.onImported !== undefined) {
          await options.onImported(asset, ticket);
          assertFolderImportAttachable(target, assetId, warning);
        }
        assets.push(asset);
      } catch (error) {
        failures.push({ displayName: ticket.displayName, message: message(error) });
        if (!wanted()) {
          cancelled = true;
          break;
        }
      } finally {
        active = undefined;
      }
    }
  } finally {
    target.signal?.removeEventListener('abort', cancelActive);
    unsubscribe();
  }
  if (!wanted()) cancelled = true;
  return {
    assets: cancelled ? [] : assets,
    folderReceipts,
    failures,
    cancelled,
    ...(batch.skippedMessage === undefined ? {} : { skippedMessage: batch.skippedMessage }),
    folderDepth: batch.folderDepth,
    folderCount: batch.folderCount,
  };
}

/** Stream a witnessed catalog original directly into the active project folder. */
export type FolderLibraryTicket = DesktopDroppedFileTicket & {
  readonly folderAssetId?: string;
  readonly expiresAt?: number;
};

export async function reserveLibraryFolderMedia(
  target: FolderMediaImportTarget,
  source: { readonly witness: string; readonly asset: BrowserAsset },
  forProposal = false,
): Promise<FolderLibraryTicket> {
  const bridge = window.joyDesktop;
  if (
    !/^joylib-[a-f0-9]{64}$/u.test(source.asset.id) ||
    source.asset.sha256 !== source.asset.id.slice('joylib-'.length) ||
    !Number.isSafeInteger(source.asset.bytes) ||
    Number(source.asset.bytes) < 1 ||
    !folderImportWanted(target) ||
    window.location.origin !== 'joy-media-app://renderer' ||
    bridge === undefined ||
    !bridge.channels.includes(FOLDER_DROPPED_CHANNEL)
  )
    throw new Error('Native folder library import unavailable; no shared library fallback');
  const value: unknown = await bridge.invoke(FOLDER_DROPPED_CHANNEL, {
    version: 1,
    action: forProposal ? 'prepare-stock' : 'prepare-library',
    witness: source.witness,
    assetId: source.asset.id,
    projectId: target.projectId,
  });
  if (!asRecord(value) || typeof value.id !== 'string' || !/^library-[a-f0-9]{32}$/u.test(value.id))
    throw new Error('The library original is unavailable or changed.');
  const ticketId = value.id;
  try {
    if (
      value.kind !== 'local-file' ||
      value.mediaKind !== source.asset.kind ||
      value.mimeType !== source.asset.descriptor.mimeType ||
      value.displayName !== source.asset.displayName ||
      value.sourceIndex !== 0
    )
      throw new Error('The library original is unavailable or changed.');
    if (!folderImportWanted(target)) throw new Error('Folder reservation cancelled');
    return value as unknown as FolderLibraryTicket;
  } catch (error) {
    await revokeDesktopDroppedFileTickets([ticketId]).catch(() => undefined);
    throw error;
  }
}

export async function importLibraryFolderMedia(
  options: DroppedMediaImportOptions,
  target: FolderMediaImportTarget,
  source: {
    readonly witness: string;
    readonly asset: BrowserAsset;
    readonly ticket?: FolderLibraryTicket;
  },
): Promise<DroppedMediaImportBatchResult> {
  const ticket = source.ticket ?? (await reserveLibraryFolderMedia(target, source));
  const ticketId = ticket.id;
  try {
    if (!folderImportWanted(target))
      throw new Error('Folder media import cancelled or project changed');
    return await importFolderDroppedBatch(
      { ...options, files: [] },
      { tickets: [ticket], folderDepth: 1, folderCount: 0 },
      target,
      source.asset.descriptor,
    );
  } finally {
    await revokeDesktopDroppedFileTickets([ticketId]).catch(() => undefined);
  }
}

/** Imports OS-dropped files through main-process tickets; browser imports keep the regular path. */
export async function importDroppedMediaFiles(
  options: DroppedMediaImportOptions,
): Promise<DroppedMediaImportBatchResult | undefined> {
  if (options.signal?.aborted) throw new Error('Import cancelled');
  const target = options.folderTarget;
  const signal =
    target?.signal && options.signal
      ? AbortSignal.any([target.signal, options.signal])
      : (target?.signal ?? options.signal);
  const scopedTarget =
    target === undefined ? undefined : { ...target, ...(signal === undefined ? {} : { signal }) };
  if (scopedTarget !== undefined && !folderImportWanted(scopedTarget))
    throw new Error('Folder media import cancelled or project changed');
  const batch = await prepareDesktopDroppedFiles(options.files);
  if (batch === undefined) {
    if (scopedTarget !== undefined)
      throw new Error('Native folder dropped import unavailable; no shared library fallback');
    return undefined;
  }
  if (scopedTarget !== undefined) {
    let legacy = false;
    let nativeResult: DroppedMediaImportBatchResult | undefined;
    try {
      if (!folderImportWanted(scopedTarget))
        throw new Error('Folder media import cancelled or project changed');
      const disposition = await inspectFolderMediaImport(scopedTarget.projectId);
      if (!folderImportWanted(scopedTarget))
        throw new Error('Folder media import cancelled or project changed');
      if (disposition.kind === 'ready') {
        nativeResult = await importFolderDroppedBatch(options, batch, scopedTarget);
      } else {
        if (disposition.kind !== 'unbound' || scopedTarget.allowUnboundLegacy !== true)
          throw new Error(
            'Native folder dropped import unavailable or unbound; no shared library fallback',
          );
        legacy = true;
      }
    } finally {
      if (!legacy)
        await revokeDesktopDroppedFileTickets(batch.tickets.map((t) => t.id)).catch(
          () => undefined,
        );
    }
    // The cleanup await is another scope boundary. Keep receipts, not an
    // attachable result, if the target changed during ticket revocation.
    if (nativeResult !== undefined)
      return folderImportWanted(scopedTarget)
        ? nativeResult
        : { ...nativeResult, assets: [], cancelled: true };
  }
  const legacyWanted = () =>
    scopedTarget === undefined ? !options.signal?.aborted : folderImportWanted(scopedTarget);
  const client = options.client ?? new BrowserControlPlaneClient();
  const assets: BrowserAsset[] = [];
  const failures: { displayName: string; message: string }[] = (batch.rejectedItems ?? []).map(
    (item) => ({ displayName: item.displayName, message: item.message }),
  );
  const ticketIds = batch.tickets.map((ticket) => ticket.id);
  let activeTicketId: string | undefined;
  let activeName = '';
  let cancelled = false;
  const consumedSourceIndices = new Set<number>();
  const submittedNames: string[] = [];
  const reportTicketProgress = (
    ticket: DesktopDroppedFileTicket,
    index: number,
    ratio: number,
    progressMessage: string,
  ): void => {
    options.onProgress?.({
      ratio: Math.min(1, Math.max(0, ratio)),
      message: progressMessage,
      fileName: ticket.displayName,
      current: index + 1,
      total: batch.tickets.length,
    });
  };
  const unsubscribe = onDesktopDroppedImportProgress((progress) => {
    if (progress.ticketId !== activeTicketId) return;
    if (scopedTarget !== undefined && !legacyWanted()) {
      cancelActive();
      return;
    }
    const ratio = progress.stage === 'hash' ? 0.4 * progress.ratio : 0.4 + 0.55 * progress.ratio;
    const ticketIndex = batch.tickets.findIndex((ticket) => ticket.id === activeTicketId);
    const ticket = batch.tickets[ticketIndex];
    if (ticket !== undefined) {
      reportTicketProgress(ticket, ticketIndex, ratio, `Importing ${activeName} locally...`);
      if (scopedTarget !== undefined && !legacyWanted()) cancelActive();
    }
  });
  const cancelActive = (): void => {
    if (activeTicketId !== undefined) {
      void client.cancelDroppedImport(activeTicketId).catch(() => undefined);
    }
  };
  signal?.addEventListener('abort', cancelActive);
  try {
    const cache = await (options.originalAssetCache ?? openOpfsOriginalAssetCache());
    if (!legacyWanted()) {
      cancelled = true;
    } else {
      await client.ensureProject(options.projectId, options.projectTitle);
      if (!legacyWanted()) cancelled = true;
    }

    for (let index = 0; index < batch.tickets.length && !cancelled; index += 1) {
      if (!legacyWanted()) {
        cancelled = true;
        break;
      }
      const ticket = batch.tickets[index]!;
      activeTicketId = ticket.id;
      activeName = ticket.displayName;
      const file = resolveTicketSourceFile(options.files, ticket, consumedSourceIndices);
      try {
        reportTicketProgress(ticket, index, 0.01, `Preparing ${activeName}...`);
        if (scopedTarget !== undefined && !legacyWanted()) {
          cancelled = true;
          break;
        }
        const descriptor =
          file === undefined
            ? { mimeType: ticket.mimeType }
            : await describeDroppedMedia(file, ticket.mediaKind, ticket.mimeType);
        if (scopedTarget !== undefined && !legacyWanted()) {
          cancelled = true;
          break;
        }
        reportTicketProgress(ticket, index, 0.02, `Importing ${activeName} locally...`);
        if (!legacyWanted()) {
          cancelled = true;
          break;
        }
        // The initial unbound decision is not a lease: metadata and previous
        // ticket callbacks may have attached a folder to this same project.
        // Reinspect immediately before each legacy submission.
        if (scopedTarget !== undefined) {
          const disposition = await inspectFolderMediaImport(scopedTarget.projectId);
          if (!legacyWanted()) {
            cancelled = true;
            break;
          }
          if (disposition.kind !== 'unbound') {
            failures.push({
              displayName: ticket.displayName,
              message:
                'Native folder import target changed or unavailable; no shared library fallback',
            });
            cancelled = true;
            break;
          }
        }
        submittedNames.push(ticket.displayName);
        const imported = await client.importDroppedAsset(options.projectId, ticket.id, descriptor);
        if (!legacyWanted()) {
          cancelled = true;
          break;
        }
        if (file !== undefined) {
          await cache
            .putFromVerifiedDesktopImport(
              {
                assetId: imported.id,
                sha256: imported.sha256,
                bytes: imported.bytes,
                mimeType: imported.descriptor.mimeType,
              },
              file,
            )
            .catch(() => undefined);
        }
        if (!legacyWanted()) {
          cancelled = true;
          break;
        }
        assets.push(imported);
        await options.onImported?.(imported, ticket);
        reportTicketProgress(ticket, index, 1, `${activeName} stored in the local media library.`);
      } catch (error) {
        if (!legacyWanted()) {
          cancelled = true;
          break;
        }
        failures.push({
          displayName: ticket.displayName,
          message: message(error),
        });
      } finally {
        activeTicketId = undefined;
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancelActive);
    unsubscribe();
    await revokeDesktopDroppedFileTickets(ticketIds).catch(() => undefined);
  }

  if (!legacyWanted()) cancelled = true;
  if (cancelled) {
    for (const displayName of submittedNames) {
      failures.push({
        displayName,
        message: 'Import stopped; an asset registration or library entry may remain',
      });
    }
  }
  if (scopedTarget !== undefined && (cancelled || !legacyWanted()))
    return {
      assets: [],
      failures,
      cancelled: true,
      ...(batch.skippedMessage === undefined ? {} : { skippedMessage: batch.skippedMessage }),
      folderDepth: batch.folderDepth,
      folderCount: batch.folderCount,
    };
  return {
    assets,
    failures,
    cancelled,
    ...(batch.skippedMessage === undefined ? {} : { skippedMessage: batch.skippedMessage }),
    folderDepth: batch.folderDepth,
    folderCount: batch.folderCount,
  };
}

/** Content-addressed IDs are shared with the asset library. */
export function createImportedAssetId(sha256: string): string {
  return `joylib-${sha256}`;
}

export function normalizedMimeType(file: Pick<File, 'name' | 'type'>): string {
  const declared = file.type.trim().toLowerCase();
  if (/^(video|audio|image)\/[a-z0-9.+-]+$/.test(declared)) return declared;
  const extension = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const inferred = extension === undefined ? undefined : MIME_BY_EXTENSION[extension];
  if (inferred !== undefined) return inferred;
  throw new Error('selected file must be a supported video, audio, or image');
}

export function sniffMediaMimeType(bytes: Uint8Array, declaredMimeType: string): string {
  if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(bytes, 0, 4) === '\x89PNG') return 'image/png';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return declaredMimeType;
}

async function registerOrResume(
  client: Pick<BrowserControlPlaneClient, 'registerAsset' | 'assets'>,
  projectId: string,
  registration: BrowserAssetRegistration,
): Promise<BrowserAsset> {
  try {
    return await client.registerAsset(projectId, registration);
  } catch (error) {
    if (!message(error).includes('ASSET_EXISTS')) throw error;
    const existing = (await client.assets(projectId)).find((asset) => asset.id === registration.id);
    if (
      existing === undefined ||
      existing.sha256 !== registration.sha256 ||
      existing.bytes !== registration.bytes ||
      existing.kind !== registration.kind ||
      existing.descriptor.mimeType !== registration.descriptor.mimeType
    ) {
      throw new Error(`asset ID "${registration.id}" already belongs to different media`);
    }
    return existing;
  }
}

export async function describeMedia(
  file: File,
  kind: BrowserAsset['kind'],
  mimeType: string,
): Promise<BrowserMediaDescriptor> {
  if (kind === 'image') return describeImage(file, mimeType);
  return describeTimedMedia(file, kind);
}

async function describeImage(file: File, mimeType: string): Promise<BrowserMediaDescriptor> {
  if (typeof createImageBitmap !== 'function') return { mimeType };
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const animation = inspectImageAnimation(await file.arrayBuffer());
      if (animation !== undefined) {
        validateImageAnimationBudget(animation, bitmap.width, bitmap.height);
      }
      return {
        mimeType,
        width: bitmap.width,
        height: bitmap.height,
        ...(animation === undefined ? {} : { animation, durationUs: animation.cycleDurationUs }),
      };
    } finally {
      bitmap.close();
    }
  } catch {
    throw new Error(`unable to decode ${file.name} as ${mimeType}`);
  }
}

/** Uses image dimensions without reading the full dropped file into a renderer ArrayBuffer. */
async function describeDroppedMedia(
  file: File,
  kind: BrowserAsset['kind'],
  mimeType: string,
): Promise<BrowserMediaDescriptor> {
  if (kind !== 'image') return describeTimedMedia(file, kind);
  if (typeof createImageBitmap !== 'function') return { mimeType };
  try {
    const bitmap = await createImageBitmap(file);
    try {
      return { mimeType, width: bitmap.width, height: bitmap.height };
    } finally {
      bitmap.close();
    }
  } catch {
    throw new Error(`unable to decode ${file.name} as ${mimeType}`);
  }
}

async function describeTimedMedia(
  file: File,
  kind: 'audio' | 'video',
): Promise<BrowserMediaDescriptor> {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { mimeType: normalizedMimeType(file) };
  }
  const element = document.createElement(kind);
  const url = URL.createObjectURL(file);
  element.preload = 'metadata';
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('metadata read timed out')), 10_000);
      element.onloadedmetadata = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      element.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error('metadata is unavailable'));
      };
    });
    element.src = url;
    await loaded;
    const durationUs = Math.round(element.duration * 1_000_000);
    const duration =
      Number.isSafeInteger(durationUs) && durationUs > 0 ? { durationUs } : undefined;
    if (duration === undefined) throw new Error('metadata duration is unavailable');
    if (kind === 'video') {
      const video = element as HTMLVideoElement;
      return {
        mimeType: normalizedMimeType(file),
        ...duration,
        ...(video.videoWidth > 0 ? { width: video.videoWidth } : {}),
        ...(video.videoHeight > 0 ? { height: video.videoHeight } : {}),
      };
    }
    return { mimeType: normalizedMimeType(file), ...duration };
  } catch (error) {
    throw new Error(
      `unable to read ${file.name} metadata: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    element.onloadedmetadata = null;
    element.onerror = null;
    // Detach and unload the media consumer before revoking. Revoking while
    // the element still has this URL in `src` can race its pending fetch and
    // surface `net::ERR_FILE_NOT_FOUND (blob:...)` during reimport.
    element.removeAttribute('src');
    element.load();
    revokeDetachedObjectUrl(url);
  }
}

function assetKind(mimeType: string): BrowserAsset['kind'] {
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'image';
}

function validateAssetId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new Error(
      'asset ID may only contain Latin letters, digits, dots, underscores, or hyphens',
    );
  }
}

function report(options: MediaImportOptions, ratio: number, progressMessage: string): void {
  options.onProgress?.({ ratio: Math.min(1, Math.max(0, ratio)), message: progressMessage });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.length) return '';
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

async function readFileWithProgress(
  file: File,
  onProgress: (ratio: number) => void,
): Promise<ArrayBuffer> {
  if (typeof file.stream !== 'function' || file.size <= 0) {
    onProgress(1);
    return file.arrayBuffer();
  }
  const reader = file.stream().getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) {
      chunks.push(value);
      received += value.byteLength;
      onProgress(Math.min(1, received / file.size));
    }
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress(1);
  return merged.buffer;
}
