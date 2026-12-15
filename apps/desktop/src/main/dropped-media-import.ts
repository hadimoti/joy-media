import { createHash, randomBytes } from 'node:crypto';
import {
  MAX_RECOVERY_CHUNK_BYTES,
  RECOVERY_TOKEN,
  type FolderRecoveryRequest,
} from '../store/project-folder-recovery.js';
import { constants, realpath as realpathCallback, type BigIntStats } from 'node:fs';
import { access, lstat, open, opendir, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  resolveDroppedPath,
  type DroppedPathSource,
  type OpaqueFileRef,
  type ResolvedDroppedPath,
} from '../file-boundary.js';
import type { FileRegistry } from './file-registry.js';
import {
  MAX_LOCAL_ORIGINAL_BYTES,
  MAX_ORIGINAL_CHUNK_BYTES,
  type LocalOriginalWriter,
} from './local-originals.js';
import {
  resolveLibraryFolderSource,
  type AssetLibraryPort,
  type AssetLibraryRootBinding,
} from '../store/asset-library.js';
import type {
  LocalAsset,
  LocalAssetRegistration,
  LocalAssetRegistrationResult,
} from '../store/local-assets.js';

export interface DroppedFileInput {
  readonly path: string;
  readonly name: string;
}

export interface DroppedMediaTicket extends OpaqueFileRef {
  /** Independent of the secret one-use ticket, safe for a staged project record. */
  readonly folderAssetId?: string;
  readonly expiresAt?: number;
  readonly mediaKind: 'video' | 'audio' | 'image';
  readonly mimeType: string;
  readonly sourceIndex: number;
}

export type DroppedMediaRejectedReason =
  | 'unsupported-type'
  | 'empty-file'
  | 'too-large'
  | 'directory'
  | 'unsafe-path'
  | 'unreadable'
  | 'invalid-input';

export interface DroppedMediaRejectedItem {
  readonly displayName: string;
  readonly reason: DroppedMediaRejectedReason;
  readonly message: string;
}

export interface DroppedFileBatch {
  readonly tickets: readonly DroppedMediaTicket[];
  readonly skippedMessage?: string;
  readonly rejectedItems?: readonly DroppedMediaRejectedItem[];
  /** Dropped directories are expanded into immediate files only. */
  readonly folderDepth: 1;
  readonly folderCount: number;
}

export interface DroppedMediaProgress {
  readonly ticketId: string;
  readonly stage: 'hash' | 'store';
  readonly ratio: number;
}

export interface DroppedMediaAsset {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly descriptor: Readonly<Record<string, unknown>>;
  readonly deduplicated: boolean;
  readonly cleanupWarning?: true;
  readonly folderRevision?: string;
}

export type DroppedMediaResult =
  | { readonly ok: true; readonly data: DroppedMediaAsset }
  | { readonly ok: false; readonly error: string };

/** Only a trusted main-process caller constructs the target. No renderer path. */
export interface FolderTicketTarget {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly request: (request: FolderRecoveryRequest) => Promise<unknown>;
}

export interface DroppedMediaImportService {
  prepareDroppedPaths(value: unknown): Promise<DroppedFileBatch>;
  prepareLibraryFolderSource(
    binding: AssetLibraryRootBinding,
    id: string,
    projectId: string,
    forProposal?: boolean,
  ): Promise<DroppedMediaTicket>;
  importTicket(
    ticketId: string,
    descriptor?: unknown,
    folder?: FolderTicketTarget,
  ): Promise<DroppedMediaResult>;
  cancelFolderImports(projectId?: string): void;
  cancel(ticketId: string): Promise<{ readonly ok: boolean }>;
  revokeTickets(ticketIds: readonly string[]): void;
}

interface DroppedMediaImportDeps {
  readonly fileRegistry: FileRegistry;
  readonly assets: {
    get(assetId: string): LocalAsset | undefined;
    register(asset: LocalAssetRegistration): LocalAssetRegistrationResult;
    remove(assetId: string): void;
  };
  readonly originals: LocalOriginalWriter;
  readonly library?: AssetLibraryPort;
  readonly resolveDroppedPath?: (
    value: string,
    source?: DroppedPathSource,
  ) => Promise<ResolvedDroppedPath>;
  readonly fileSystem?: {
    open(filePath: string, flags: 'r'): Promise<FileHandle>;
    opendir(directory: string): Promise<DroppedDirectoryHandle>;
    stat(filePath: string): Promise<BigIntStats>;
    lstat?(filePath: string): Promise<BigIntStats>;
    realpathNative(filePath: string): Promise<string>;
  };
  readonly readChunks?: (
    file: FileHandle,
    signal: AbortSignal,
    expectedBytes: number,
  ) => AsyncIterable<Uint8Array>;
  readonly fileExists?: (filePath: string) => Promise<boolean>;
  readonly onProgress?: (progress: DroppedMediaProgress) => void;
}

interface DroppedDirectoryEntry {
  readonly name: string;
  isFile(): boolean;
}

interface DroppedDirectoryHandle extends AsyncIterable<DroppedDirectoryEntry> {
  close(): Promise<void>;
}

const MEDIA_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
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
  tif: 'image/tiff',
  tiff: 'image/tiff',
  wav: 'audio/wav',
  webm: 'video/webm',
  webp: 'image/webp',
};

const MAX_DROPPED_ITEMS = 512;
const MAX_DROPPED_FOLDER_ENTRIES = 2_000;
const MAX_DROPPED_BATCH_ENTRIES = 5_000;
const MAX_DROPPED_PATH_LENGTH = 32_768;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const DROPPED_TICKET_TTL_MS = 2 * 60 * 1000;

async function* defaultReadChunks(
  file: FileHandle,
  signal: AbortSignal,
  expectedBytes: number,
): AsyncIterable<Uint8Array> {
  const stream = file.createReadStream({
    autoClose: false,
    end: expectedBytes - 1,
    highWaterMark: STREAM_CHUNK_BYTES,
    signal,
    start: 0,
  });
  for await (const chunk of stream) yield chunk;
}

function sameRealPath(left: string, right: string): boolean {
  const normalize = process.platform === 'win32' ? path.win32.normalize : path.normalize;
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function nativeRealpath(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    realpathCallback.native(filePath, (error, resolvedPath) => {
      if (error !== null) reject(error);
      else resolve(resolvedPath);
    });
  });
}

/**
 * Resolving both spellings with fs.realpath.native accepts a Windows 8.3 alias
 * only when it identifies the same canonical real path.
 */
export async function sameCanonicalRealPath(
  left: string,
  right: string,
  canonicalize: (filePath: string) => Promise<string> = nativeRealpath,
): Promise<boolean> {
  try {
    const [canonicalLeft, canonicalRight] = await Promise.all([
      canonicalize(left),
      canonicalize(right),
    ]);
    return sameRealPath(canonicalLeft, canonicalRight);
  } catch {
    return false;
  }
}

function sameFileVersion(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.ino !== 0n &&
    right.ino !== 0n &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    sameFileMetadata(left, right)
  );
}

function sameFileMetadata(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
  );
}

function sameOpenedFileVersion(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameFileMetadata(left, right) &&
    (left.ino === 0n || right.ino === 0n || sameFileVersion(left, right))
  );
}

async function stillMatchesOpenedFile(
  fileSystem: NonNullable<DroppedMediaImportDeps['fileSystem']>,
  file: FileHandle,
  sourcePath: string,
  validatedPath: string,
  initialPathInfo: BigIntStats,
  initialHandleInfo: BigIntStats,
  hasUsableFileIdentity: boolean,
): Promise<boolean> {
  try {
    const currentHandleInfo = await file.stat({ bigint: true });
    if (
      !currentHandleInfo.isFile() ||
      !sameOpenedFileVersion(initialHandleInfo, currentHandleInfo)
    ) {
      return false;
    }
    if (!hasUsableFileIdentity) return true;

    const [currentPathInfo, pathStillResolvesToTarget, lstatSafe] = await Promise.all([
      fileSystem.stat(validatedPath),
      sameCanonicalRealPath(sourcePath, validatedPath, fileSystem.realpathNative),
      fileSystem.lstat === undefined
        ? Promise.resolve(true)
        : fileSystem.lstat(validatedPath).then(
            (info) => info.isFile() && !info.isSymbolicLink(),
            () => false,
          ),
    ]);
    return (
      lstatSafe &&
      currentPathInfo.isFile() &&
      pathStillResolvesToTarget &&
      sameFileVersion(initialPathInfo, initialHandleInfo) &&
      sameFileVersion(initialHandleInfo, currentPathInfo)
    );
  } catch {
    return false;
  }
}

async function defaultFileExists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  );
}

async function verifyStoredCopyDigest(
  filePath: string,
  expectedBytes: number,
  expectedSha256: string,
): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    const info = await lstat(filePath, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.size !== BigInt(expectedBytes)) {
      return false;
    }
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const openedInfo = await handle.stat({ bigint: true });
    if (!openedInfo.isFile() || openedInfo.size !== BigInt(expectedBytes)) {
      return false;
    }
    const hash = createHash('sha256');
    let readBytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      readBytes += (chunk as Uint8Array).byteLength;
      if (readBytes > expectedBytes) return false;
      hash.update(chunk as Uint8Array);
    }
    return readBytes === expectedBytes && hash.digest('hex') === expectedSha256;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function sliceUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  const last = value.charCodeAt(maxUnits - 1);
  if (last >= 0xd800 && last <= 0xdbff) return value.slice(0, maxUnits - 1);
  return value.slice(0, maxUnits);
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) out += value[i];
  }
  return out;
}

function safeName(value: string): string {
  const cleaned = stripControlChars(value.normalize('NFC'));
  const base = cleaned.split(/[\\/]/).pop() ?? '';
  if (base === '' || base === '.' || base === '..') return 'unnamed file';
  return sliceUtf16Safe(base, 255) || 'unnamed file';
}

function mediaType(filePath: string): string | undefined {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  return Object.hasOwn(MEDIA_TYPE_BY_EXTENSION, extension)
    ? MEDIA_TYPE_BY_EXTENSION[extension]
    : undefined;
}

function mediaKind(mimeType: string): 'video' | 'audio' | 'image' {
  return mimeType.startsWith('video/')
    ? 'video'
    : mimeType.startsWith('audio/')
      ? 'audio'
      : 'image';
}

function parseInput(value: unknown): DroppedFileInput | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate['path'] !== 'string' ||
    candidate['path'].length > MAX_DROPPED_PATH_LENGTH ||
    candidate['path'].includes('\0') ||
    typeof candidate['name'] !== 'string'
  ) {
    return undefined;
  }
  return { path: candidate['path'], name: safeName(candidate['name']) };
}

function safeDescriptor(mimeType: string, value: unknown): Readonly<Record<string, unknown>> {
  const descriptor: Record<string, unknown> = { mimeType };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return descriptor;
  const candidate = value as Record<string, unknown>;
  for (const key of ['durationUs', 'width', 'height'] as const) {
    const number = candidate[key];
    if (typeof number === 'number' && Number.isSafeInteger(number) && number > 0) {
      descriptor[key] = number;
    }
  }
  return descriptor;
}

function isCancelled(signal: AbortSignal): boolean {
  return signal.aborted;
}

function cancellationError(): Error {
  return new Error('Import cancelled');
}

export function createDroppedMediaImportService(
  deps: DroppedMediaImportDeps,
): DroppedMediaImportService {
  const resolvePath = deps.resolveDroppedPath ?? resolveDroppedPath;
  const fileSystem = deps.fileSystem ?? {
    open: (filePath: string, _flags: 'r') =>
      open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
    opendir,
    stat: (filePath: string) => stat(filePath, { bigint: true }),
    lstat: (filePath: string) => lstat(filePath, { bigint: true }),
    realpathNative: nativeRealpath,
  };
  const readChunks = deps.readChunks ?? defaultReadChunks;
  const fileExists = deps.fileExists ?? defaultFileExists;
  const verifyExistingStoredCopy =
    deps.fileExists === undefined
      ? (storedPath: string, bytes: number, sha256: string) =>
          verifyStoredCopyDigest(storedPath, bytes, sha256)
      : (storedPath: string) => fileExists(storedPath);
  const active = new Map<string, AbortController>();
  const folderActive = new Map<string, string>();
  let folderGeneration = 0;
  const projectGenerations = new Map<string, number>();
  const pendingTickets = new Map<
    string,
    {
      readonly timer: ReturnType<typeof setTimeout>;
      readonly displayName: string;
      readonly mimeType: string;
      readonly librarySource?: Awaited<ReturnType<typeof resolveLibraryFolderSource>>;
      readonly libraryProjectId?: string;
      readonly folderAssetId?: string;
    }
  >();
  const assetQueues = new Map<string, Promise<void>>();
  const revokePendingTicket = (ticketId: string): void => {
    const pending = pendingTickets.get(ticketId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    pendingTickets.delete(ticketId);
    if (pending.librarySource === undefined) {
      deps.fileRegistry.revoke({
        kind: 'local-file',
        id: ticketId,
        displayName: pending.displayName,
      });
    }
  };
  const rememberTicket = (
    ticket: DroppedMediaTicket,
    librarySource?: Awaited<ReturnType<typeof resolveLibraryFolderSource>>,
    libraryProjectId?: string,
  ): void => {
    const timer = setTimeout(() => revokePendingTicket(ticket.id), DROPPED_TICKET_TTL_MS);
    timer.unref?.();
    pendingTickets.set(ticket.id, {
      timer,
      displayName: ticket.displayName,
      mimeType: ticket.mimeType,
      ...(librarySource === undefined ? {} : { librarySource }),
      ...(libraryProjectId === undefined ? {} : { libraryProjectId }),
      ...(ticket.folderAssetId === undefined ? {} : { folderAssetId: ticket.folderAssetId }),
    });
  };
  const reportProgress = (progress: DroppedMediaProgress): void => {
    try {
      deps.onProgress?.(progress);
    } catch {
      // A closed renderer cannot interrupt the main-process import.
    }
  };
  const withAssetQueue = async <T>(assetId: string, task: () => Promise<T>): Promise<T> => {
    const previous = assetQueues.get(assetId) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => turn);
    assetQueues.set(assetId, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (assetQueues.get(assetId) === tail) assetQueues.delete(assetId);
    }
  };

  const addCandidate = async (
    filePath: string,
    fallbackName: string,
    sourceIndex: number,
    source: DroppedPathSource,
    tickets: DroppedMediaTicket[],
    skippedNames: string[],
    rejectedItems: DroppedMediaRejectedItem[],
  ): Promise<void> => {
    const displayName = safeName(fallbackName);
    const reject = (reason: DroppedMediaRejectedReason, message: string): void => {
      skippedNames.push(displayName);
      rejectedItems.push({ displayName, reason, message });
    };
    let resolved: ResolvedDroppedPath;
    try {
      resolved = await resolvePath(filePath, source);
    } catch (error) {
      const text = error instanceof Error ? error.message.toLowerCase() : '';
      const reason: DroppedMediaRejectedReason =
        text.includes('symlink') ||
        text.includes('junction') ||
        text.includes('supported local path')
          ? 'unsafe-path'
          : 'unreadable';
      reject(
        reason,
        reason === 'unsafe-path'
          ? 'Item points outside a safe local path or crosses a restricted link.'
          : 'Item could not be read.',
      );
      return;
    }
    if (resolved.kind !== 'file') {
      reject('directory', 'Nested directories are not attached directly.');
      return;
    }
    if (fileSystem.lstat !== undefined) {
      try {
        const entryInfo = await fileSystem.lstat(resolved.path);
        if (!entryInfo.isFile() || entryInfo.isSymbolicLink()) {
          reject('unsafe-path', 'Item is not a regular local file.');
          return;
        }
      } catch {
        reject('unreadable', 'Item could not be read.');
        return;
      }
    }
    const mimeType = mediaType(resolved.path);
    if (mimeType === undefined) {
      reject('unsupported-type', 'Unsupported media file extension.');
      return;
    }
    if (resolved.size < 1) {
      reject('empty-file', 'Selected media file is empty.');
      return;
    }
    if (resolved.size > MAX_LOCAL_ORIGINAL_BYTES) {
      reject('too-large', 'Selected media file exceeds the maximum allowed size.');
      return;
    }
    try {
      const ref = deps.fileRegistry.registerSelection(resolved.path, displayName);
      const ticket = { ...ref, mediaKind: mediaKind(mimeType), mimeType, sourceIndex };
      rememberTicket(ticket);
      tickets.push(ticket);
    } catch {
      reject('invalid-input', 'Item could not be registered for import.');
    }
  };

  return {
    async prepareLibraryFolderSource(binding, id, projectId, forProposal = false) {
      const generation = folderGeneration;
      const projectGeneration = projectGenerations.get(projectId) ?? 0;
      const source = await resolveLibraryFolderSource(binding, id);
      if (
        !(await source.valid()) ||
        generation !== folderGeneration ||
        projectGeneration !== (projectGenerations.get(projectId) ?? 0)
      )
        throw new Error('Library import authority changed.');
      const ticket: DroppedMediaTicket = {
        kind: 'local-file',
        id: `library-${randomBytes(16).toString('hex')}`,
        folderAssetId: forProposal
          ? 'folder-import-570caa11' + randomBytes(12).toString('hex')
          : 'folder-import-' + randomBytes(16).toString('hex'),
        expiresAt: Date.now() + DROPPED_TICKET_TTL_MS,
        displayName: source.displayName,
        mediaKind: source.kind,
        mimeType: source.mimeType,
        sourceIndex: 0,
      };
      rememberTicket(ticket, source, projectId);
      return ticket;
    },

    async prepareDroppedPaths(value) {
      const allInputs = Array.isArray(value) ? value : [];
      const inputs = allInputs.slice(0, MAX_DROPPED_ITEMS);
      const tickets: DroppedMediaTicket[] = [];
      const skippedNames: string[] = [];
      const rejectedItems: DroppedMediaRejectedItem[] = [];
      let skippedFolderLimitEntries = 0;
      let skippedBatchLimitEntries = 0;
      let skippedBatchLimitRoots = 0;
      const skippedRootLimitItems = Math.max(0, allInputs.length - inputs.length);
      let batchEntryCount = 0;
      let folderCount = 0;
      for (let index = 0; index < inputs.length; index += 1) {
        const rawItem = inputs[index];
        const input = parseInput(rawItem);
        if (input === undefined) {
          if (
            typeof rawItem === 'object' &&
            rawItem !== null &&
            typeof (rawItem as Record<string, unknown>)['name'] === 'string'
          ) {
            const displayName = safeName((rawItem as Record<string, unknown>)['name'] as string);
            skippedNames.push(displayName);
            rejectedItems.push({
              displayName,
              reason: 'invalid-input',
              message: 'Dropped item does not have a valid local file path.',
            });
          }
          continue;
        }
        if (batchEntryCount >= MAX_DROPPED_BATCH_ENTRIES) {
          skippedBatchLimitRoots += 1;
          continue;
        }
        batchEntryCount += 1;
        let resolved: ResolvedDroppedPath;
        try {
          resolved = await resolvePath(input.path, 'direct');
        } catch (error) {
          const text = error instanceof Error ? error.message.toLowerCase() : '';
          const reason: DroppedMediaRejectedReason =
            text.includes('symlink') ||
            text.includes('junction') ||
            text.includes('supported local path')
              ? 'unsafe-path'
              : 'unreadable';
          skippedNames.push(input.name);
          rejectedItems.push({
            displayName: input.name,
            reason,
            message:
              reason === 'unsafe-path'
                ? 'Item points outside a safe local path or crosses a restricted link.'
                : 'Item could not be read.',
          });
          continue;
        }
        if (resolved.kind === 'directory') {
          folderCount += 1;
          let directory: DroppedDirectoryHandle;
          try {
            directory = await fileSystem.opendir(resolved.path);
          } catch {
            skippedNames.push(input.name);
            rejectedItems.push({
              displayName: input.name,
              reason: 'unreadable',
              message: 'Dropped folder could not be opened.',
            });
            continue;
          }
          let folderEntryCount = 0;
          try {
            for await (const entry of directory) {
              folderEntryCount += 1;
              batchEntryCount += 1;
              if (folderEntryCount > MAX_DROPPED_FOLDER_ENTRIES) {
                // This is the first observed entry beyond the cap; stop instead of draining the directory.
                skippedFolderLimitEntries += 1;
                break;
              }
              if (batchEntryCount > MAX_DROPPED_BATCH_ENTRIES) {
                // This is a lower bound; do not enumerate the rest of an over-limit directory.
                skippedBatchLimitEntries += 1;
                break;
              }
              if (!entry.isFile()) continue;
              const childPath = path.join(resolved.path, entry.name);
              await addCandidate(
                childPath,
                entry.name,
                index,
                'folder-entry',
                tickets,
                skippedNames,
                rejectedItems,
              );
            }
          } catch {
            skippedNames.push(input.name);
            rejectedItems.push({
              displayName: input.name,
              reason: 'unreadable',
              message: 'Dropped folder could not be read.',
            });
          } finally {
            await directory.close().catch(() => undefined);
          }
          continue;
        }
        await addCandidate(
          resolved.path,
          input.name,
          index,
          'registered',
          tickets,
          skippedNames,
          rejectedItems,
        );
      }
      const skippedMessages: string[] = [];
      if (skippedNames.length > 0) {
        skippedMessages.push(
          `${skippedNames.length} ${skippedNames.length === 1 ? 'file was' : 'files were'} skipped: ${skippedNames.join(', ')}`,
        );
      }
      if (skippedFolderLimitEntries > 0) {
        skippedMessages.push(
          `At least ${skippedFolderLimitEntries} more ${skippedFolderLimitEntries === 1 ? 'entry was' : 'entries were'} skipped because the dropped folder exceeded the ${MAX_DROPPED_FOLDER_ENTRIES}-entry limit.`,
        );
      }
      if (skippedBatchLimitEntries > 0) {
        skippedMessages.push(
          `At least ${skippedBatchLimitEntries} more ${skippedBatchLimitEntries === 1 ? 'entry was' : 'entries were'} skipped because the ${MAX_DROPPED_BATCH_ENTRIES}-entry drop limit was reached.`,
        );
      }
      if (skippedBatchLimitRoots > 0) {
        skippedMessages.push(
          `${skippedBatchLimitRoots} ${skippedBatchLimitRoots === 1 ? 'dropped item was' : 'dropped items were'} skipped because the ${MAX_DROPPED_BATCH_ENTRIES}-entry drop limit was reached.`,
        );
      }
      if (skippedRootLimitItems > 0) {
        skippedMessages.push(
          `${skippedRootLimitItems} ${skippedRootLimitItems === 1 ? 'dropped item was' : 'dropped items were'} skipped because only the first ${MAX_DROPPED_ITEMS} dropped items are processed.`,
        );
      }
      const skippedMessage = skippedMessages.length === 0 ? undefined : skippedMessages.join(' ');
      return {
        tickets,
        ...(skippedMessage === undefined ? {} : { skippedMessage }),
        ...(rejectedItems.length === 0 ? {} : { rejectedItems }),
        folderDepth: 1,
        folderCount,
      };
    },

    async importTicket(ticketId, rawDescriptor, folder) {
      const pending = pendingTickets.get(ticketId);
      if (
        !/^[A-Za-z0-9._-]{1,128}$/.test(ticketId) ||
        pending === undefined ||
        active.has(ticketId)
      ) {
        return { ok: false, error: 'Dropped media ticket is invalid' };
      }
      if (
        pending.librarySource !== undefined &&
        (folder === undefined || folder.projectId !== pending.libraryProjectId)
      )
        return { ok: false, error: 'Library ticket requires its original project folder' };
      clearTimeout(pending.timer);
      pendingTickets.delete(ticketId);
      const ref: OpaqueFileRef = { kind: 'local-file', id: ticketId, displayName: '' };
      let sourcePath: string;
      try {
        sourcePath = pending.librarySource?.sourcePath ?? deps.fileRegistry.resolvePath(ref);
      } catch {
        if (pending.librarySource === undefined) deps.fileRegistry.revoke(ref);
        return { ok: false, error: 'Dropped media ticket is invalid' };
      }
      const controller = new AbortController();
      active.set(ticketId, controller);
      if (folder !== undefined) folderActive.set(ticketId, folder.projectId);
      let uploadStarted = false;
      let committed = false;
      let originalFinished = false;
      let openedFile: FileHandle | undefined;
      let registeredAssetId: string | undefined;
      let libraryAttempted = false;
      const uploadId = `dropped-${ticketId}`;
      const addToLibrary = async (id: string) => {
        if (isCancelled(controller.signal)) throw cancellationError();
        if (deps.library === undefined) return undefined;
        libraryAttempted = true;
        // Supplying the callback also enables addAsset's physical-root checks. A
        // published row can be reused by another writer, so do not roll it back.
        const result = await deps.library.addAsset(id, () => undefined);
        if (isCancelled(controller.signal)) {
          throw cancellationError();
        }
        return result;
      };
      try {
        const info = await resolvePath(sourcePath, 'registered');
        const mimeType = pending.mimeType;
        if (info.kind !== 'file' || mimeType === undefined) {
          return { ok: false, error: 'Dropped media ticket is invalid' };
        }
        if (
          pending.librarySource !== undefined &&
          (info.size !== pending.librarySource.bytes || !(await pending.librarySource.valid()))
        )
          return { ok: false, error: 'Library original changed' };
        if (info.size < 1) return { ok: false, error: 'Selected media file is empty' };
        if (info.size > MAX_LOCAL_ORIGINAL_BYTES) {
          return { ok: false, error: 'The selected media file is too large' };
        }

        if (isCancelled(controller.signal)) throw cancellationError();
        if (fileSystem.lstat !== undefined) {
          const lstatInfo = await fileSystem.lstat(info.path);
          if (!lstatInfo.isFile() || lstatInfo.isSymbolicLink()) {
            return { ok: false, error: 'Dropped media ticket is invalid' };
          }
        }
        const validatedPathInfo = await fileSystem.stat(info.path);
        if (!validatedPathInfo.isFile()) {
          return { ok: false, error: 'Dropped media ticket is invalid' };
        }
        if (validatedPathInfo.size < 1n) {
          return { ok: false, error: 'Selected media file is empty' };
        }
        if (validatedPathInfo.size > BigInt(MAX_LOCAL_ORIGINAL_BYTES)) {
          return { ok: false, error: 'The selected media file is too large' };
        }
        if (validatedPathInfo.size !== BigInt(info.size)) {
          return { ok: false, error: 'The selected media file changed during import' };
        }
        if (!(await sameCanonicalRealPath(sourcePath, info.path, fileSystem.realpathNative))) {
          return { ok: false, error: 'The selected media file changed during import' };
        }

        openedFile = await fileSystem.open(sourcePath, 'r');
        const openedInfo = await openedFile.stat({ bigint: true });
        if (!openedInfo.isFile()) {
          return { ok: false, error: 'Dropped media ticket is invalid' };
        }
        if (openedInfo.size < 1n) return { ok: false, error: 'Selected media file is empty' };
        if (openedInfo.size > BigInt(MAX_LOCAL_ORIGINAL_BYTES)) {
          return { ok: false, error: 'The selected media file is too large' };
        }
        const hasUsableFileIdentity = validatedPathInfo.ino !== 0n && openedInfo.ino !== 0n;
        // An inode of 0 cannot prove path/handle identity. In that case, the single stream below
        // hashes the staged bytes, and finishOriginalUpload verifies the copy without rereading
        // the source path.
        if (
          openedInfo.size !== BigInt(info.size) ||
          (hasUsableFileIdentity && !sameFileVersion(validatedPathInfo, openedInfo))
        ) {
          return { ok: false, error: 'The selected media file changed during import' };
        }
        const openedSize = Number(openedInfo.size);
        if (isCancelled(controller.signal)) throw cancellationError();

        if (folder !== undefined) {
          // Reuse the existing opened source and identity/version checks. No new
          // path resolution or global-original publication route is introduced.
          const matches = () =>
            stillMatchesOpenedFile(
              fileSystem,
              openedFile!,
              sourcePath,
              info.path,
              validatedPathInfo,
              openedInfo,
              hasUsableFileIdentity,
            );
          const same = async () => {
            if (isCancelled(controller.signal)) throw cancellationError();
            const pathMatches = await matches();
            return (
              pathMatches &&
              (pending.librarySource === undefined || (await pending.librarySource.valid()))
            );
          };
          const hash = createHash('sha256');
          let hashed = 0;
          for await (const piece of readChunks(openedFile, controller.signal, openedSize)) {
            if (isCancelled(controller.signal)) throw cancellationError();
            if (hashed + piece.byteLength > openedSize)
              return { ok: false, error: 'The selected media file changed during import' };
            hash.update(piece);
            hashed += piece.byteLength;
            reportProgress({ ticketId, stage: 'hash', ratio: hashed / openedSize });
          }
          if (hashed !== openedSize || !(await same()))
            return { ok: false, error: 'The selected media file changed during import' };
          const sha256 = hash.digest('hex'),
            kind = pending.librarySource?.kind ?? mediaKind(mimeType),
            displayName = pending.displayName;
          if (
            pending.librarySource !== undefined &&
            (sha256 !== pending.librarySource.sha256 ||
              openedSize !== pending.librarySource.bytes ||
              !(await pending.librarySource.valid()))
          )
            return { ok: false, error: 'Library original changed' };
          const id = pending.folderAssetId ?? 'folder-import-' + randomBytes(16).toString('hex');
          const descriptor = safeDescriptor(mimeType, rawDescriptor);
          const obj = (value: unknown): value is Record<string, unknown> =>
            typeof value === 'object' && value !== null && !Array.isArray(value);
          const staleProject = 'The saved project changed during import.';
          const retryCurrentProject = staleProject + ' Retry the import from the current project.';
          let token: string | undefined,
            beginSent = false,
            finishSent = false;
          let result: DroppedMediaResult = {
            ok: false,
            error:
              'Folder import could not be confirmed for ' + id + '; no shared library fallback',
          };
          try {
            if (isCancelled(controller.signal)) throw cancellationError();
            beginSent = true;
            const begun = await folder.request({
              action: 'begin-import',
              assetId: id,
              expectedRevision: folder.expectedRevision,
              sha256,
              bytes: openedSize,
              mediaKind: kind,
              displayName,
              mimeType,
            });
            if (obj(begun) && typeof begun.token === 'string' && RECOVERY_TOKEN.test(begun.token))
              token = begun.token;
            if (
              obj(begun) &&
              begun.kind === 'stale' &&
              begun.token === undefined &&
              begun.cleanupWarning !== true
            ) {
              result = { ok: false, error: retryCurrentProject };
            } else if (
              !obj(begun) ||
              begun.kind !== 'begun' ||
              token === undefined ||
              begun.assetId !== id ||
              begun.revision !== folder.expectedRevision ||
              begun.sha256 !== sha256 ||
              begun.bytes !== openedSize
            ) {
              result = {
                ok: false,
                error:
                  obj(begun) && begun.cleanupWarning === true
                    ? 'Folder import admission and staging cleanup unconfirmed for ' +
                      id +
                      '; reconcile before retrying'
                    : 'Folder import admission refused or unconfirmed for ' +
                      id +
                      '; no shared library fallback',
              };
            } else {
              let written = 0;
              for await (const piece of readChunks(openedFile, controller.signal, openedSize)) {
                if (isCancelled(controller.signal)) throw cancellationError();
                if (written + piece.byteLength > openedSize)
                  throw new Error('Source length changed');
                for (
                  let offset = 0;
                  offset < piece.byteLength;
                  offset += MAX_RECOVERY_CHUNK_BYTES
                ) {
                  if (isCancelled(controller.signal)) throw cancellationError();
                  const chunk = Buffer.from(
                    piece.subarray(
                      offset,
                      Math.min(piece.byteLength, offset + MAX_RECOVERY_CHUNK_BYTES),
                    ),
                  );
                  if (chunk.byteLength === 0) continue;
                  const receipt = await folder.request({
                    action: 'append',
                    token,
                    offset: written,
                    dataBase64: chunk.toString('base64'),
                  });
                  if (
                    !obj(receipt) ||
                    receipt.kind !== 'appended' ||
                    receipt.nextOffset !== written + chunk.byteLength
                  )
                    throw new Error('Unconfirmed chunk');
                  written += chunk.byteLength;
                  reportProgress({ ticketId, stage: 'store', ratio: written / openedSize });
                }
              }
              if (written !== openedSize || !(await same()))
                throw new Error('Source version changed');
              if (isCancelled(controller.signal)) throw cancellationError();
              finishSent = true;
              const receipt = await folder.request({ action: 'finish', token });
              // The worker emits stale before calling the importer. A failed
              // readback after publication is unavailable, so it remains uncertain.
              if (obj(receipt) && receipt.kind === 'stale') {
                result = {
                  ok: false,
                  error:
                    receipt.cleanupWarning === true
                      ? staleProject +
                        ' Folder staging cleanup is unconfirmed for ' +
                        id +
                        '. Reconcile before retrying.'
                      : retryCurrentProject,
                };
              } else if (
                obj(receipt) &&
                receipt.kind === 'added' &&
                receipt.assetId === id &&
                receipt.revision === folder.expectedRevision &&
                receipt.sha256 === sha256 &&
                receipt.bytes === openedSize
              ) {
                result = {
                  ok: true,
                  data: {
                    id,
                    kind,
                    displayName,
                    sha256,
                    bytes: openedSize,
                    descriptor,
                    deduplicated: false,
                    folderRevision: folder.expectedRevision,
                    ...(receipt.cleanupWarning === true ? { cleanupWarning: true as const } : {}),
                  },
                };
              }
            }
          } catch {
            result = {
              ok: false,
              error: finishSent
                ? 'Folder publication unconfirmed for ' + id + '; reconcile before retrying'
                : beginSent && token === undefined
                  ? 'Folder import admission and staging cleanup unconfirmed for ' +
                    id +
                    '; reconcile before retrying'
                  : isCancelled(controller.signal)
                    ? 'Import cancelled before publication'
                    : 'Folder import failed before publication',
            };
          } finally {
            if (token !== undefined && !finishSent) {
              try {
                const aborted = await folder.request({ action: 'abort', token });
                if (!obj(aborted) || aborted.kind !== 'discarded')
                  result = { ok: false, error: 'Folder staging cleanup unconfirmed for ' + id };
              } catch {
                result = { ok: false, error: 'Folder staging cleanup unconfirmed for ' + id };
              }
            }
          }
          return result;
        }

        const hash = createHash('sha256');
        let hashedBytes = 0;
        let written = 0;
        const started = await deps.originals.beginOriginalUpload(uploadId, openedSize);
        if (!started.ok) return { ok: false, error: 'The original could not be stored' };
        uploadStarted = true;
        for await (const piece of readChunks(openedFile, controller.signal, openedSize)) {
          if (isCancelled(controller.signal)) throw cancellationError();
          const bytes = Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
          if (
            hashedBytes + bytes.byteLength > openedSize ||
            hashedBytes + bytes.byteLength > MAX_LOCAL_ORIGINAL_BYTES
          ) {
            return { ok: false, error: 'The selected media file changed during import' };
          }
          for (let offset = 0; offset < bytes.byteLength; offset += MAX_ORIGINAL_CHUNK_BYTES) {
            if (isCancelled(controller.signal)) throw cancellationError();
            const chunk = Buffer.from(
              bytes.subarray(offset, Math.min(bytes.byteLength, offset + MAX_ORIGINAL_CHUNK_BYTES)),
            );
            const result = await deps.originals.appendOriginalChunk(uploadId, written, chunk);
            if (!result.ok) return { ok: false, error: 'The original could not be stored' };
            hash.update(chunk);
            hashedBytes += chunk.byteLength;
            written += chunk.byteLength;
            reportProgress({
              ticketId,
              stage: 'hash',
              ratio: Math.min(1, hashedBytes / openedSize),
            });
            reportProgress({
              ticketId,
              stage: 'store',
              ratio: Math.min(1, written / openedSize),
            });
          }
        }
        if (isCancelled(controller.signal)) throw cancellationError();
        if (
          hashedBytes !== openedSize ||
          written !== openedSize ||
          !(await stillMatchesOpenedFile(
            fileSystem,
            openedFile,
            sourcePath,
            info.path,
            validatedPathInfo,
            openedInfo,
            hasUsableFileIdentity,
          ))
        ) {
          return { ok: false, error: 'The selected media file changed during import' };
        }
        const sha256 = hash.digest('hex');
        const importAssetId = `joylib-${sha256}`;
        const kind = mediaKind(mimeType);
        const displayName = pending.displayName;
        const descriptor = safeDescriptor(mimeType, rawDescriptor);
        return await withAssetQueue(importAssetId, async () => {
          if (isCancelled(controller.signal)) throw cancellationError();
          const existing = deps.assets.get(importAssetId);
          if (
            existing !== undefined &&
            (existing.sha256 !== sha256 || existing.bytes !== openedSize)
          ) {
            return { ok: false, error: 'Asset ID is already registered with other content' };
          }

          if (
            existing?.storedPath !== undefined &&
            (await verifyExistingStoredCopy(existing.storedPath, openedSize, sha256))
          ) {
            await deps.originals.abortOriginalUpload(uploadId);
            uploadStarted = false;
            if (isCancelled(controller.signal)) throw cancellationError();
            const libraryResult = await addToLibrary(importAssetId);
            if (isCancelled(controller.signal)) throw cancellationError();
            if (libraryResult !== undefined && !libraryResult.ok) {
              return {
                ok: false,
                error:
                  'The asset library update could not be confirmed; an asset registration or library entry may remain',
              };
            }
            committed = true;
            return {
              ok: true,
              data: {
                id: importAssetId,
                kind: existing.kind as 'video' | 'audio' | 'image',
                displayName: existing.displayName,
                sha256,
                bytes: openedSize,
                descriptor: existing.descriptor ?? descriptor,
                deduplicated: true,
              },
            };
          }

          const registration = deps.assets.register({
            id: importAssetId,
            kind,
            displayName,
            sha256,
            bytes: openedSize,
            descriptor,
          });
          if (registration.kind === 'conflict') {
            return { ok: false, error: 'Asset ID is already registered with other content' };
          }
          registeredAssetId = importAssetId;

          const finished = await deps.originals.finishOriginalUpload(uploadId, importAssetId);
          if (!finished.ok) {
            if (isCancelled(controller.signal)) throw cancellationError();
            return {
              ok: false,
              error: 'The original could not be stored; an asset registration may remain',
            };
          }
          originalFinished = true;
          if (isCancelled(controller.signal)) throw cancellationError();
          const libraryResult = await addToLibrary(importAssetId);
          if (isCancelled(controller.signal)) throw cancellationError();
          if (libraryResult !== undefined && !libraryResult.ok) {
            return {
              ok: false,
              error:
                'The asset library update could not be confirmed; an asset registration or library entry may remain',
            };
          }
          deps.originals.commitOriginalUpload(uploadId);
          committed = true;
          return {
            ok: true,
            data: {
              id: importAssetId,
              kind,
              displayName,
              sha256,
              bytes: openedSize,
              descriptor,
              deduplicated: false,
            },
          };
        });
      } catch {
        const retained = libraryAttempted
          ? '; an asset registration or library entry may remain'
          : registeredAssetId !== undefined
            ? '; an asset registration may remain'
            : '';
        return {
          ok: false,
          error:
            (isCancelled(controller.signal)
              ? 'Import cancelled'
              : 'The selected media file could not be imported') + retained,
        };
      } finally {
        await openedFile?.close().catch(() => undefined);
        if (uploadStarted && !committed) {
          if (originalFinished && !isCancelled(controller.signal)) {
            deps.originals.commitOriginalUpload(uploadId);
          } else {
            await deps.originals.abortOriginalUpload(uploadId).catch(() => undefined);
          }
        }
        // Registrations are content-addressed and may already be reused by
        // another process, including before the library update begins.
        if (pending.librarySource === undefined) deps.fileRegistry.revoke(ref);
        active.delete(ticketId);
        folderActive.delete(ticketId);
      }
    },

    cancelFolderImports(projectId) {
      if (projectId === undefined) {
        folderGeneration += 1;
        projectGenerations.clear();
      } else {
        projectGenerations.set(projectId, (projectGenerations.get(projectId) ?? 0) + 1);
      }
      for (const [id, pending] of pendingTickets) {
        if (
          pending.librarySource !== undefined &&
          (projectId === undefined || pending.libraryProjectId === projectId)
        )
          revokePendingTicket(id);
      }
      for (const [id, scope] of folderActive) {
        if (projectId === undefined || scope === projectId) active.get(id)?.abort();
      }
    },

    async cancel(ticketId) {
      const controller = active.get(ticketId);
      if (controller === undefined) {
        if (pendingTickets.get(ticketId)?.librarySource === undefined) return { ok: false };
        revokePendingTicket(ticketId);
        return { ok: true };
      }
      controller.abort();
      return { ok: true };
    },

    revokeTickets(ticketIds) {
      for (const ticketId of ticketIds) revokePendingTicket(ticketId);
    },
  };
}
