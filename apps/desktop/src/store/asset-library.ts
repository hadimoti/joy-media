import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  ASSET_CATALOG_LOCK_WAIT_MS,
  acquireAssetCatalogLock,
  createAssetCatalogLockToken,
} from '@joy-media/project-persistence/desktop';
import type { LocalAsset } from './local-assets.js';
import { isVisibleLibraryAsset } from './asset-library-counts.js';

export const ASSET_LIBRARY_ROOT_CHANGED =
  'The asset library folder changed. Refresh and try again.';
export const ASSET_LIBRARY_IDENTITY_UNSUPPORTED =
  'This filesystem does not provide a supported asset library identity. Catalog deletion is unavailable.';
export const ASSET_LIBRARY_IDENTITY_UNAVAILABLE =
  'The asset library identity is unavailable. Refresh and try again before deleting.';

interface DirectoryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

type ReadDirectoryIdentity = (directory: string) => Promise<DirectoryIdentity>;
const readDirectoryIdentity: ReadDirectoryIdentity = (directory) =>
  lstat(directory, { bigint: true });

export interface AssetLibraryRootBinding {
  readonly directory: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  /** Parent metadata helps detect a root moved away and returned to the same name. */
  readonly parent?: DirectoryIdentity;
  /** Main-process witness validity; never serialized to the renderer. */
  readonly isValid?: () => boolean;
}

interface AssetLibraryCatalogRead {
  readonly binding: AssetLibraryRootBinding;
  readonly generation: number;
}

export interface AssetLibraryCatalogWitnesses {
  beginRead(directory: string): Promise<AssetLibraryCatalogRead>;
  finishRead(read: AssetLibraryCatalogRead): Promise<string>;
  resolve(token: string): AssetLibraryRootBinding | undefined;
  invalidate(): void;
}

export interface AssetLibraryPort {
  addAsset(
    assetId: string,
    onNewEntry?: (root: AssetLibraryRootBinding) => void,
    /** Receives the verified catalog root for an internal registration in this process. */
    onInternalReference?: (root: AssetLibraryRootBinding) => void,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  removeEntry(
    id: string,
    expectedRoot?: string | AssetLibraryRootBinding,
  ): Promise<{ readonly removed: boolean }>;
  removeInternalAsset(
    assetId: string,
    expectedRoot: AssetLibraryRootBinding,
  ): Promise<{ readonly removed: boolean }>;
  /** Bulk sweep only; this does not establish per-registration provenance. */
  removeInternalEntries(): Promise<void>;
}

interface AssetLibraryOptions {
  readonly directory: () => string;
  readonly registrations: { get(assetId: string): LocalAsset | undefined };
  /** Must be the witness registry invalidated by library settings changes. */
  readonly catalogWitnesses?: AssetLibraryCatalogWitnesses;
  readonly lockWaitMs?: number;
  /** Test seam for simulating owner-token write failures. */
  readonly writeOwnerToken?: (handle: FileHandle, token: string) => Promise<void>;
  /** Test seam for simulating catalog lock cleanup failures. */
  readonly unlinkLock?: (lockPath: string) => Promise<void>;
  /** Test seams for simulating catalog persistence failures. */
  readonly writeCatalogTemporaryFile?: (filePath: string, data: string) => Promise<void>;
  readonly renameCatalogTemporaryFile?: (
    temporaryPath: string,
    catalogPath: string,
  ) => Promise<void>;
}

interface LibraryEntry {
  readonly id: string;
  readonly projectId: string;
  readonly kind: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly descriptor: Readonly<Record<string, unknown>>;
  readonly tags: readonly string[];
  readonly createdAt: number;
  readonly cloudBacked: boolean;
  readonly relativePath: string;
  readonly displayName: string;
  readonly sortName: string;
  readonly internal?: true;
  readonly internalAssetIds?: readonly string[];
}

const BUSY_MESSAGE = 'The asset library is busy. Try the import again.';
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const LIBRARY_ENTRY_ID_PATTERN = /^joylib-[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInternalEntry(value: unknown): boolean {
  return isRecord(value) && value['internal'] === true;
}

function normalizeRootKey(directory: string): string {
  const normalized = path.normalize(directory);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

interface CachedCatalogIndex {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly byId: ReadonlyMap<string, readonly Record<string, unknown>[]>;
  readonly counts: {
    readonly total: number;
    readonly audio: number;
    readonly image: number;
    readonly video: number;
  };
}

interface CachedParsedLibraryFile {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly value: unknown;
}

export interface CatalogImageLookupEntry {
  readonly relativePath: string;
  readonly displayName?: string;
}

interface CachedCatalogImageLookup {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly imagesById: ReadonlyMap<string, CatalogImageLookupEntry>;
}

interface CachedModels3dCount {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly count: number;
}

interface IndexedCatalogSearchEntry {
  readonly raw: Record<string, unknown>;
  readonly agentRecord: Record<string, unknown>;
  readonly imageRefRecord?: { readonly id: string; readonly displayName: string };
  readonly speechRefRecord?: Record<string, unknown>;
  readonly kind: string;
  readonly nameLower: string;
  readonly kindLower: string;
  readonly mimeLower: string;
  readonly tagsLower: readonly string[];
  readonly tagsJoined: string;
  readonly haystack: string;
}

interface CachedCatalogSearchIndex {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly all: readonly IndexedCatalogSearchEntry[];
  readonly byKind: ReadonlyMap<string, readonly IndexedCatalogSearchEntry[]>;
  readonly imageRefEntries: readonly IndexedCatalogSearchEntry[];
  readonly imageRefs: readonly { readonly id: string; readonly displayName: string }[];
  readonly speechRefEntries: readonly IndexedCatalogSearchEntry[];
  readonly speechRefs: readonly Record<string, unknown>[];
}

export type AssetLibraryQueryMode = 'full' | 'agent' | 'image-ref' | 'speech-ref';

export interface AssetLibraryQueryOptions {
  readonly query?: string;
  readonly kind?: 'audio' | 'image' | 'video';
  readonly cursor?: number;
  readonly pageSize?: number;
  readonly mode?: AssetLibraryQueryMode;
}

export interface AssetLibraryQueryResult {
  readonly items: readonly unknown[];
  readonly total: number;
  readonly nextCursor?: number;
}

const catalogIndexCache = new Map<string, CachedCatalogIndex>();
const parsedLibraryFileCache = new Map<string, CachedParsedLibraryFile>();
const catalogImageLookupCache = new Map<string, CachedCatalogImageLookup>();
const catalogSearchIndexCache = new Map<string, CachedCatalogSearchIndex>();
const models3dCountCache = new Map<string, CachedModels3dCount>();
const MAX_CATALOG_INDEX_CACHE_ENTRIES = 16;
const MAX_PARSED_LIBRARY_FILE_CACHE_ENTRIES = 8;
const MAX_CATALOG_SEARCH_INDEX_CACHE_ENTRIES = 8;
const MAX_CATALOG_FILE_BYTES = 64 * 1024 * 1024;
const SAFE_LIBRARY_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,47}$/;
const MAX_LIBRARY_TAGS_PER_ENTRY = 24;
const MAX_SPEECH_LIBRARY_REFERENCE_BYTES = 32 * 1024 * 1024;
const SPEECH_WAV_MIME_PATTERN = /^audio\/(?:wav|x-wav|wave)$/iu;

function parsedFileCacheKey(canonicalRoot: string, fileName: string): string {
  return `${normalizeRootKey(canonicalRoot)}\0${fileName}`;
}

function invalidateCatalogIndexCache(directory?: string): void {
  if (directory === undefined) {
    catalogIndexCache.clear();
    parsedLibraryFileCache.clear();
    catalogImageLookupCache.clear();
    catalogSearchIndexCache.clear();
    models3dCountCache.clear();
    return;
  }
  const key = normalizeRootKey(directory);
  catalogIndexCache.delete(key);
  catalogImageLookupCache.delete(key);
  catalogSearchIndexCache.delete(key);
  models3dCountCache.delete(key);
  const prefix = `${key}\0`;
  for (const cacheKey of parsedLibraryFileCache.keys()) {
    if (cacheKey.startsWith(prefix)) parsedLibraryFileCache.delete(cacheKey);
  }
}

function sameCatalogStat(
  a: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
  b: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function readCachedCatalogIndex(root: string): Promise<CachedCatalogIndex> {
  const catalogPath = path.join(root, 'catalog.json');
  const key = normalizeRootKey(root);
  const currentStat = await lstat(catalogPath, { bigint: true });
  if (!currentStat.isFile() || currentStat.isSymbolicLink()) {
    throw new Error('Invalid asset library catalog.');
  }
  const cached = catalogIndexCache.get(key);
  if (cached !== undefined && sameCatalogStat(cached, currentStat)) {
    return cached;
  }
  const parsed = (await readAssetLibraryCatalog(root)) as { assets?: unknown };
  if (!isRecord(parsed) || !Array.isArray(parsed['assets'])) {
    throw new Error('Invalid library catalog.');
  }
  const afterStat = await lstat(catalogPath, { bigint: true });
  if (!sameCatalogStat(currentStat, afterStat)) {
    throw new Error('Invalid asset library catalog.');
  }
  const byId = new Map<string, Record<string, unknown>[]>();
  let audio = 0;
  let image = 0;
  let video = 0;
  let total = 0;
  for (const entry of parsed['assets']) {
    if (!isRecord(entry) || isInternalEntry(entry)) continue;
    total += 1;
    if (entry['kind'] === 'audio') audio += 1;
    else if (entry['kind'] === 'image') image += 1;
    else if (entry['kind'] === 'video') video += 1;
    const id = entry['id'];
    if (typeof id === 'string') {
      const list = byId.get(id);
      if (list === undefined) byId.set(id, [entry]);
      else list.push(entry);
    }
  }
  const index: CachedCatalogIndex = {
    dev: afterStat.dev,
    ino: afterStat.ino,
    size: afterStat.size,
    mtimeNs: afterStat.mtimeNs,
    ctimeNs: afterStat.ctimeNs,
    byId,
    counts: { total, audio, image, video },
  };
  if (catalogIndexCache.size >= MAX_CATALOG_INDEX_CACHE_ENTRIES) {
    catalogIndexCache.delete(catalogIndexCache.keys().next().value!);
  }
  catalogIndexCache.set(key, index);
  return index;
}

function catalogCounts(assets: readonly unknown[]): {
  total: number;
  audio: number;
  image: number;
  video: number;
} {
  const visible = assets.filter((asset) => !isInternalEntry(asset));
  return {
    total: visible.length,
    audio: visible.filter((asset) => isRecord(asset) && asset['kind'] === 'audio').length,
    image: visible.filter((asset) => isRecord(asset) && asset['kind'] === 'image').length,
    video: visible.filter((asset) => isRecord(asset) && asset['kind'] === 'video').length,
  };
}

interface CatalogAssetUpdate {
  readonly assets: unknown[];
  readonly changed: boolean;
}

async function updateCatalogAssets(
  options: AssetLibraryOptions,
  update: (assets: readonly unknown[]) => CatalogAssetUpdate,
  expectedRoot?: AssetLibraryRootBinding,
): Promise<boolean> {
  const directory = expectedRoot?.directory ?? options.directory();
  const witnesses = options.catalogWitnesses;
  if (witnesses === undefined) throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
  const binding =
    expectedRoot ??
    witnesses.resolve(await witnesses.finishRead(await witnesses.beginRead(directory)));
  if (binding === undefined || binding.directory !== directory) {
    throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  }
  if (binding.parent === undefined || binding.isValid === undefined) {
    throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
  }
  const operationParentPath = path.dirname(path.resolve(directory));
  let operationParent: DirectoryIdentity;
  try {
    operationParent = await readDirectoryIdentity(operationParentPath);
  } catch {
    throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  }
  if (!sameDirectoryIdentity(operationParent, binding.parent)) {
    throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  }
  const requireOperationParentUnchanged = async (): Promise<void> => {
    let currentParent: DirectoryIdentity;
    try {
      currentParent = await readDirectoryIdentity(operationParentPath);
    } catch {
      throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
    }
    if (
      !sameDirectoryIdentity(currentParent, operationParent) ||
      currentParent.ctimeNs !== operationParent.ctimeNs ||
      currentParent.mtimeNs !== operationParent.mtimeNs
    ) {
      throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
    }
  };
  const physicalBinding: AssetLibraryRootBinding = {
    directory: binding.directory,
    dev: binding.dev,
    ino: binding.ino,
    birthtimeNs: binding.birthtimeNs,
    ...(binding.parent === undefined ? {} : { parent: binding.parent }),
  };
  const requireCurrentRoot = async (): Promise<void> => {
    if (normalizeRootKey(options.directory()) !== normalizeRootKey(directory))
      throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
    await requireRootBinding(binding);
    await requireOperationParentUnchanged();
    if (normalizeRootKey(options.directory()) !== normalizeRootKey(directory))
      throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  };
  const catalogPath = path.join(directory, 'catalog.json');
  const backupPath = `${catalogPath}.joy-media-backup`;
  const lockPath = `${catalogPath}.lock`;
  const ownerToken = createAssetCatalogLockToken();
  let locked = false;
  let temporaryPath: string | undefined;
  let catalogWritten = false;
  let cleanupError: unknown;
  let operationError: unknown;
  try {
    await requireCurrentRoot();
    locked = await acquireLock(
      lockPath,
      options.lockWaitMs ?? 10_000,
      ownerToken,
      () => {
        locked = true;
      },
      options.writeOwnerToken ?? ((handle, token) => handle.writeFile(token)),
      requireCurrentRoot,
    );
    if (!locked) throw new Error(BUSY_MESSAGE);
    await requireCurrentRoot();

    let catalog: Record<string, unknown> & { assets: unknown[] };
    let catalogExists = true;
    try {
      const parsed: unknown = JSON.parse(await readFile(catalogPath, 'utf8'));
      if (!isRecord(parsed) || !Array.isArray(parsed['assets'])) {
        throw new Error('catalog.json does not contain an assets array');
      }
      catalog = parsed as Record<string, unknown> & { assets: unknown[] };
    } catch (error) {
      if (isNotFound(error)) {
        catalogExists = false;
        catalog = { version: 1, assets: [] };
      } else {
        throw error;
      }
    }

    await requireCurrentRoot();
    const result = update(catalog.assets);
    if (result.changed) {
      if (catalogExists) {
        await requireCurrentRoot();
        try {
          await copyFile(catalogPath, backupPath, constants.COPYFILE_EXCL);
        } catch (error) {
          if (!isAlreadyExists(error)) throw error;
        }
      }
      await requireCurrentRoot();
      temporaryPath = `${catalogPath}.${process.pid}.${randomUUID()}.tmp`;
      await (options.writeCatalogTemporaryFile ?? ((filePath, data) => writeFile(filePath, data)))(
        temporaryPath,
        JSON.stringify(
          { ...catalog, assets: result.assets, counts: catalogCounts(result.assets) },
          null,
          2,
        ),
      );
      // As with removeEntry, this check cannot make a path-based rename atomic.
      await requireCurrentRoot();
      await (options.renameCatalogTemporaryFile ?? rename)(temporaryPath, catalogPath);
      invalidateCatalogIndexCache(directory);
      temporaryPath = undefined;
      catalogWritten = true;
    }
  } catch (error) {
    operationError = error;
  } finally {
    // A settings change invalidates publication, but our own lock and temporary
    // file can still be removed if their original physical root is unchanged.
    const samePhysicalRoot = () =>
      Promise.all([requireRootBinding(physicalBinding), requireOperationParentUnchanged()]).then(
        () => true,
        () => false,
      );
    if (temporaryPath !== undefined && (await samePhysicalRoot())) {
      await unlink(temporaryPath).catch(() => undefined);
    }
    if (locked && (await samePhysicalRoot())) {
      try {
        if ((await readFile(lockPath, 'utf8')) === ownerToken) {
          await requireRootBinding(physicalBinding);
          await requireOperationParentUnchanged();
          await (options.unlinkLock ?? unlink)(lockPath);
        }
      } catch (error) {
        if (!isNotFound(error)) cleanupError = error;
      }
    }
  }
  if (operationError !== undefined) throw operationError;
  if (cleanupError !== undefined && !catalogWritten) throw cleanupError;
  if (!catalogWritten) await requireCurrentRoot();
  return catalogWritten;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function rootBinding(directory: string): Promise<AssetLibraryRootBinding> {
  try {
    const info = await lstat(directory, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || info.ino === 0n)
      throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
    return { directory, dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs };
  } catch {
    throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  }
}

async function requireRootBinding(binding: AssetLibraryRootBinding): Promise<void> {
  if (binding.isValid?.() === false) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  const current = await rootBinding(binding.directory);
  if (
    current.dev !== binding.dev ||
    current.ino !== binding.ino ||
    current.birthtimeNs !== binding.birthtimeNs
  ) {
    throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  }
  if (binding.parent !== undefined) {
    let parent: DirectoryIdentity;
    try {
      parent = await readDirectoryIdentity(path.dirname(path.resolve(binding.directory)));
    } catch {
      throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
    }
    if (!sameDirectoryIdentity(parent, binding.parent)) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  }
  if (binding.isValid?.() === false) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
}

function sameDirectoryIdentity(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return (
    a.isDirectory() &&
    b.isDirectory() &&
    a.isSymbolicLink?.() !== true &&
    b.isSymbolicLink?.() !== true &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs
  );
}

/** Captured before catalog I/O, then checked again before issuing an opaque witness. */
export async function captureAssetLibraryCatalogBinding(
  directory: string,
  readIdentity: ReadDirectoryIdentity = readDirectoryIdentity,
): Promise<AssetLibraryRootBinding> {
  const resolved = path.resolve(directory);
  const parentPath = path.dirname(resolved);
  if (resolved === parentPath) throw new Error(ASSET_LIBRARY_IDENTITY_UNSUPPORTED);
  let root: DirectoryIdentity;
  let parent: DirectoryIdentity;
  try {
    root = await readIdentity(directory);
    parent = await readIdentity(parentPath);
  } catch {
    throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
  }
  if (
    [root, parent].some(
      (info) =>
        !info.isDirectory() ||
        info.isSymbolicLink?.() === true ||
        [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs].some(
          (value) => typeof value !== 'bigint' || value <= 0n,
        ),
    )
  ) {
    throw new Error(ASSET_LIBRARY_IDENTITY_UNSUPPORTED);
  }
  return { directory, dev: root.dev, ino: root.ino, birthtimeNs: root.birthtimeNs, parent };
}

export function createAssetLibraryCatalogWitnesses(
  directory: () => string | readonly string[],
): AssetLibraryCatalogWitnesses {
  let generation = 0;
  const issued = new Map<string, AssetLibraryRootBinding>();
  const containsRoot = (root: string): boolean => {
    const configured = directory();
    const key = normalizeRootKey(root);
    return typeof configured === 'string'
      ? normalizeRootKey(configured) === key
      : configured.some((entry) => normalizeRootKey(entry) === key);
  };
  const checkRead = (read: AssetLibraryCatalogRead): void => {
    if (generation !== read.generation || !containsRoot(read.binding.directory)) {
      throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
    }
  };
  return {
    async beginRead(root) {
      const started = generation;
      if (!containsRoot(root)) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
      const binding = await captureAssetLibraryCatalogBinding(root);
      const read = { binding, generation: started };
      checkRead(read);
      return read;
    },
    async finishRead(read) {
      checkRead(read);
      await requireRootBinding(read.binding);
      checkRead(read);
      for (const [token, binding] of issued) {
        if (
          binding.isValid?.() !== false &&
          normalizeRootKey(binding.directory) === normalizeRootKey(read.binding.directory) &&
          binding.dev === read.binding.dev &&
          binding.ino === read.binding.ino &&
          binding.birthtimeNs === read.binding.birthtimeNs &&
          binding.parent !== undefined &&
          read.binding.parent !== undefined &&
          sameDirectoryIdentity(binding.parent, read.binding.parent)
        ) {
          return token;
        }
      }
      const token = randomUUID();
      const binding: AssetLibraryRootBinding = {
        ...read.binding,
        isValid: () =>
          issued.get(token) === binding &&
          generation === read.generation &&
          containsRoot(binding.directory),
      };
      issued.set(token, binding);
      if (issued.size > 128) issued.delete(issued.keys().next().value!);
      return token;
    },
    resolve(token) {
      return issued.get(token);
    },
    invalidate() {
      generation += 1;
      issued.clear();
    },
  };
}

async function acquireLock(
  lockPath: string,
  lockWaitMs: number,
  ownerToken: string,
  onAcquired: () => void,
  writeOwnerToken: (handle: FileHandle, token: string) => Promise<void>,
  verifyBeforeMutation?: () => Promise<void>,
): Promise<boolean> {
  return acquireAssetCatalogLock({
    lockPath,
    lockWaitMs,
    ownerToken,
    onAcquired,
    writeOwnerToken,
    ...(verifyBeforeMutation === undefined ? {} : { verifyBeforeMutation }),
  });
}

export function createAssetLibrary(options: AssetLibraryOptions): AssetLibraryPort {
  const lockWaitMs = options.lockWaitMs ?? ASSET_CATALOG_LOCK_WAIT_MS;
  return {
    async addAsset(assetId, onNewEntry, onInternalReference) {
      let locked = false;
      let catalogWritten = false;
      let temporaryPath: string | undefined;
      let result:
        { readonly ok: true } | { readonly ok: false; readonly error: string } | undefined;
      let operationError: string | undefined;
      let cleanupError: string | undefined;
      let lockPath: string | undefined;
      let ownerToken: string | undefined;
      let binding: AssetLibraryRootBinding | undefined;
      let internalBindingRequired = false;
      try {
        const registration = options.registrations.get(assetId);
        if (registration === undefined) throw new Error('Asset is not registered');
        if (!registration.storedPath) throw new Error('The original has not been stored yet');
        if (!SHA256_PATTERN.test(registration.sha256)) {
          throw new Error('Asset has an invalid SHA-256 checksum');
        }
        if (
          registration.kind !== 'image' &&
          registration.kind !== 'audio' &&
          registration.kind !== 'video'
        ) {
          throw new Error('Asset kind is not supported by the asset library');
        }

        const directory = options.directory();
        const folder = registration.kind === 'image' ? 'images' : registration.kind;
        const id = `joylib-${registration.sha256}`;
        const relativePath = `${folder}/${id}`;
        const target = path.join(directory, relativePath);
        const catalogPath = path.join(directory, 'catalog.json');
        const backupPath = `${catalogPath}.joy-media-backup`;
        lockPath = `${catalogPath}.lock`;
        ownerToken = createAssetCatalogLockToken();
        internalBindingRequired =
          registration.internal === true && onInternalReference !== undefined;
        if (internalBindingRequired && options.catalogWitnesses === undefined) {
          throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
        }
        await mkdir(directory, { recursive: true });
        if (internalBindingRequired) {
          const witnesses = options.catalogWitnesses;
          if (witnesses === undefined) throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
          const read = await witnesses.beginRead(directory);
          binding = witnesses.resolve(await witnesses.finishRead(read));
          if (binding === undefined || binding.directory !== directory) {
            throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
          }
          if (binding.parent === undefined || binding.isValid === undefined) {
            throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
          }
        } else {
          binding = onNewEntry === undefined ? undefined : await rootBinding(directory);
        }
        const requireInternalRoot = async (): Promise<void> => {
          if (!internalBindingRequired) return;
          if (options.directory() !== directory || binding === undefined) {
            throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
          }
          await requireRootBinding(binding);
          if (options.directory() !== directory) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
        };
        await requireInternalRoot();
        await mkdir(path.dirname(target), { recursive: true });
        // The media is staged before the lock so a slow copy cannot hold it, but a
        // content-addressed file that is already stored is kept: rename() replaces its
        // destination, so renaming over it would rewrite stored bytes and fails
        // outright on Windows while that file is open elsewhere.
        if (!(await pathExists(target))) {
          const mediaTemporaryPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
          temporaryPath = mediaTemporaryPath;
          await requireInternalRoot();
          await copyFile(registration.storedPath, mediaTemporaryPath, constants.COPYFILE_EXCL);
          try {
            await requireInternalRoot();
            await rename(mediaTemporaryPath, target);
            temporaryPath = undefined;
          } catch (error) {
            await requireInternalRoot();
            // The rename failed, so the media is only staged when another writer put the
            // same content-addressed file there first; keep the file that is there.
            const staged = await pathExists(target).catch(() => false);
            if (!staged) throw error;
            await unlink(mediaTemporaryPath).catch(() => undefined);
            temporaryPath = undefined;
          }
        }
        locked = await acquireLock(
          lockPath,
          lockWaitMs,
          ownerToken,
          () => {
            locked = true;
          },
          options.writeOwnerToken ?? ((handle, token) => handle.writeFile(token)),
          internalBindingRequired ? requireInternalRoot : undefined,
        );
        if (!locked) {
          result = { ok: false, error: BUSY_MESSAGE };
        } else {
          await requireInternalRoot();
          let catalog: Record<string, unknown> & { assets: unknown[] };
          let catalogExists = true;
          let previousCatalog: Buffer | undefined;
          try {
            previousCatalog = await readFile(catalogPath);
            const parsed: unknown = JSON.parse(previousCatalog.toString('utf8'));
            if (
              typeof parsed !== 'object' ||
              parsed === null ||
              Array.isArray(parsed) ||
              !Array.isArray((parsed as Record<string, unknown>).assets)
            ) {
              throw new Error('catalog.json does not contain an assets array');
            }
            catalog = parsed as Record<string, unknown> & { assets: unknown[] };
          } catch (error) {
            if (
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'ENOENT'
            ) {
              catalogExists = false;
              catalog = { version: 1, assets: [] };
            } else {
              throw error;
            }
          }

          const isEntryForId = (entry: unknown): boolean => isRecord(entry) && entry['id'] === id;
          const matchingEntries = catalog.assets.filter(isEntryForId);
          const hasEntry = matchingEntries.length > 0;
          const hasUserEntry = matchingEntries.some((entry) => !isInternalEntry(entry));
          const namesAreCurrent = matchingEntries.every(
            (entry) => isRecord(entry) && entry['displayName'] === registration.displayName,
          );

          const entry: LibraryEntry = {
            id,
            projectId: '',
            kind: registration.kind,
            sha256: registration.sha256,
            bytes: registration.bytes,
            descriptor: { mimeType: 'application/octet-stream', ...registration.descriptor },
            tags: [],
            createdAt: Date.now(),
            cloudBacked: false,
            relativePath,
            displayName: registration.displayName,
            sortName: registration.displayName.toLowerCase(),
          };

          let assets = catalog.assets;
          let changed = false;
          if (registration.internal === true) {
            const internalEntries = matchingEntries.filter(isInternalEntry);
            if (internalEntries.length > 0) {
              let addedReference = false;
              assets = catalog.assets.map((item) => {
                if (!isEntryForId(item) || !isInternalEntry(item) || !isRecord(item)) return item;
                const previousIds = Array.isArray(item['internalAssetIds'])
                  ? item['internalAssetIds'].filter(
                      (candidate): candidate is string => typeof candidate === 'string',
                    )
                  : [];
                if (previousIds.includes(registration.id)) return item;
                addedReference = true;
                return {
                  ...item,
                  internal: true,
                  internalAssetIds: [...previousIds, registration.id],
                };
              });
              changed = addedReference;
            } else if (!hasUserEntry) {
              assets = [
                ...catalog.assets,
                { ...entry, internal: true, internalAssetIds: [registration.id] },
              ];
              changed = true;
            }
          } else if (hasEntry && namesAreCurrent && !matchingEntries.some(isInternalEntry)) {
            result = { ok: true };
          } else {
            // One entry per content. A later import of the same bytes under another name renames
            // regular entries for them. An internal export never changes a user's row.
            assets = hasEntry
              ? catalog.assets.map((item) =>
                  isEntryForId(item) && isRecord(item)
                    ? (() => {
                        const publicEntry = { ...item };
                        delete publicEntry['internal'];
                        delete publicEntry['internalAssetIds'];
                        return {
                          ...publicEntry,
                          displayName: entry.displayName,
                          sortName: entry.sortName,
                        };
                      })()
                    : item,
                )
              : [...catalog.assets, entry];
            changed = true;
          }

          if (changed) {
            if (catalogExists && previousCatalog !== undefined) {
              try {
                await requireInternalRoot();
                await copyFile(catalogPath, backupPath, constants.COPYFILE_EXCL);
              } catch (error) {
                if (!isAlreadyExists(error)) throw error;
              }
            }
            const updatedCatalog = { ...catalog, counts: catalogCounts(assets), assets };
            temporaryPath = `${catalogPath}.${process.pid}.${randomUUID()}.tmp`;
            await requireInternalRoot();
            await writeFile(temporaryPath, JSON.stringify(updatedCatalog, null, 2));
            await requireInternalRoot();
            if (binding !== undefined) await requireRootBinding(binding);
            await rename(temporaryPath, catalogPath);
            invalidateCatalogIndexCache(directory);
            temporaryPath = undefined;
            catalogWritten = true;
            if (binding !== undefined) {
              await requireRootBinding(binding);
              if (!hasEntry && registration.internal !== true) onNewEntry?.(binding);
            }
            result = { ok: true };
          } else if (result === undefined) {
            result = { ok: true };
          }
          if (
            result?.ok === true &&
            registration.internal === true &&
            onInternalReference !== undefined
          ) {
            await requireInternalRoot();
            onInternalReference(binding!);
          }
        }
      } catch (error) {
        operationError = errorMessage(error);
      } finally {
        const cleanupBinding =
          binding === undefined
            ? undefined
            : {
                directory: binding.directory,
                dev: binding.dev,
                ino: binding.ino,
                birthtimeNs: binding.birthtimeNs,
                ...(binding.parent === undefined ? {} : { parent: binding.parent }),
              };
        const sameRoot =
          (onNewEntry === undefined && !internalBindingRequired) ||
          (cleanupBinding !== undefined &&
            (await requireRootBinding(cleanupBinding).then(
              () => true,
              () => false,
            )));
        if (
          sameRoot &&
          temporaryPath !== undefined &&
          (!internalBindingRequired ||
            (cleanupBinding !== undefined &&
              (await requireRootBinding(cleanupBinding).then(
                () => true,
                () => false,
              ))))
        ) {
          await unlink(temporaryPath).catch(() => undefined);
        }
        if (sameRoot && locked && lockPath !== undefined && ownerToken !== undefined) {
          try {
            const lockContent = await readFile(lockPath, 'utf8');
            // A replacement lock may be empty or partial; only a full token proves ownership, so failed writes wait for 60-second stale cleanup.
            if (lockContent === ownerToken) {
              if (internalBindingRequired && cleanupBinding !== undefined) {
                await requireRootBinding(cleanupBinding);
              }
              await unlink(lockPath);
            }
          } catch (error) {
            if (!isNotFound(error)) cleanupError = errorMessage(error);
          }
        }
      }
      if (operationError !== undefined || (cleanupError !== undefined && !catalogWritten)) {
        const message = [operationError, cleanupError && `Lock cleanup failed: ${cleanupError}`]
          .filter((part): part is string => part !== undefined)
          .join('; ');
        return { ok: false, error: `The asset library could not be updated: ${message}` };
      }
      // A written catalog is usable; its leftover lock expires after 60 seconds.
      return (
        result ?? { ok: false, error: `The asset library could not be updated: ${BUSY_MESSAGE}` }
      );
    },
    async removeEntry(id, expectedRoot) {
      if (
        typeof id !== 'string' ||
        !LIBRARY_ENTRY_ID_PATTERN.test(id) ||
        id.includes('..') ||
        /[\\/]/.test(id)
      ) {
        throw new Error(
          'Invalid asset library entry id: expected joylib- followed by 64 lowercase hexadecimal characters',
        );
      }

      const directory = options.directory();
      const expectedDirectory =
        typeof expectedRoot === 'string' ? expectedRoot : expectedRoot?.directory;
      const requireOriginalRoot = () => {
        if (expectedDirectory !== undefined && options.directory() !== expectedDirectory) {
          throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
        }
      };
      if (
        expectedDirectory !== undefined &&
        (expectedDirectory.length === 0 || directory !== expectedDirectory)
      ) {
        throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
      }
      const catalogPath = path.join(directory, 'catalog.json');
      const lockPath = `${catalogPath}.lock`;
      const ownerToken = createAssetCatalogLockToken();
      let locked = false;
      let temporaryPath: string | undefined;
      let removed = false;
      let cleanupError: unknown;
      let binding: AssetLibraryRootBinding | undefined;
      try {
        if (expectedRoot === undefined) await mkdir(directory, { recursive: true });
        binding = typeof expectedRoot === 'object' ? expectedRoot : await rootBinding(directory);
        await requireRootBinding(binding);
        locked = await acquireLock(
          lockPath,
          lockWaitMs,
          ownerToken,
          () => {
            locked = true;
          },
          options.writeOwnerToken ?? ((handle, token) => handle.writeFile(token)),
        );
        if (!locked) throw new Error(BUSY_MESSAGE);
        requireOriginalRoot();
        await requireRootBinding(binding);

        let catalog: Record<string, unknown> & { assets: unknown[] };
        try {
          const parsed: unknown = JSON.parse(await readFile(catalogPath, 'utf8'));
          if (
            typeof parsed !== 'object' ||
            parsed === null ||
            Array.isArray(parsed) ||
            !Array.isArray((parsed as Record<string, unknown>).assets)
          ) {
            throw new Error('catalog.json does not contain an assets array');
          }
          catalog = parsed as Record<string, unknown> & { assets: unknown[] };
        } catch (error) {
          if (isNotFound(error)) {
            catalog = { version: 1, assets: [] };
          } else {
            throw error;
          }
        }

        requireOriginalRoot();
        await requireRootBinding(binding);
        const assets = catalog.assets.filter(
          (entry) =>
            !(
              typeof entry === 'object' &&
              entry !== null &&
              (entry as Record<string, unknown>).id === id
            ),
        );
        if (assets.length !== catalog.assets.length) {
          temporaryPath = `${catalogPath}.${process.pid}.${randomUUID()}.tmp`;
          await (
            options.writeCatalogTemporaryFile ?? ((filePath, data) => writeFile(filePath, data))
          )(
            temporaryPath,
            JSON.stringify({ ...catalog, assets, counts: catalogCounts(assets) }, null, 2),
          );
          // Path-based rename cannot make the identity check atomic with publication.
          requireOriginalRoot();
          await requireRootBinding(binding);
          await (options.renameCatalogTemporaryFile ?? rename)(temporaryPath, catalogPath);
          invalidateCatalogIndexCache(directory);
          temporaryPath = undefined;
          removed = true;
        }
      } finally {
        const sameRoot =
          binding !== undefined &&
          (await requireRootBinding(binding).then(
            () => true,
            () => false,
          ));
        if (sameRoot && temporaryPath !== undefined) {
          await unlink(temporaryPath).catch(() => undefined);
        }
        if (sameRoot && locked) {
          try {
            if ((await readFile(lockPath, 'utf8')) === ownerToken) {
              await (options.unlinkLock ?? unlink)(lockPath);
            }
          } catch (error) {
            if (!isNotFound(error)) cleanupError = error;
          }
        }
      }
      if (cleanupError !== undefined && !removed) throw cleanupError;
      if (!removed) {
        requireOriginalRoot();
        if (binding !== undefined) await requireRootBinding(binding);
      }
      return { removed };
    },
    async removeInternalAsset(assetId, expectedRoot) {
      if (expectedRoot === undefined) throw new Error(ASSET_LIBRARY_IDENTITY_UNAVAILABLE);
      let removed = false;
      await updateCatalogAssets(
        options,
        (assets) => {
          let found = false;
          const updated = assets.flatMap((entry) => {
            if (!isInternalEntry(entry) || !isRecord(entry)) return [entry];
            const ids = Array.isArray(entry['internalAssetIds'])
              ? entry['internalAssetIds'].filter(
                  (candidate): candidate is string => typeof candidate === 'string',
                )
              : [];
            if (!ids.includes(assetId)) return [entry];
            found = true;
            const remainingIds = ids.filter((candidate) => candidate !== assetId);
            return remainingIds.length === 0
              ? []
              : [{ ...entry, internal: true, internalAssetIds: remainingIds }];
          });
          removed = found;
          return { assets: updated, changed: found };
        },
        expectedRoot,
      );
      return { removed };
    },
    async removeInternalEntries() {
      await updateCatalogAssets(options, (assets) => {
        const updated = assets.filter((entry) => !isInternalEntry(entry));
        return { assets: updated, changed: updated.length !== assets.length };
      });
    },
  };
}

async function readBoundedLibraryFile(
  filePath: string,
  max: number,
  invalidMessage = 'Invalid library original.',
): Promise<Uint8Array> {
  const before = await lstat(filePath, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size < 1n || before.size > BigInt(max))
    throw new Error(invalidMessage);
  const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size
    )
      throw new Error('Library source changed.');
    const data = Buffer.alloc(Number(opened.size) + 1);
    let offset = 0;
    while (offset < data.length) {
      const read = await file.read(data, offset, data.length - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    const after = await file.stat({ bigint: true });
    const named = await lstat(filePath, { bigint: true });
    if (
      offset !== Number(opened.size) ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino ||
      named.size !== opened.size
    )
      throw new Error('Library source changed.');
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function readCachedLibraryJsonFile(
  directory: string,
  fileName: string,
  invalidMessage: string,
): Promise<unknown> {
  const filePath = path.join(directory, fileName);
  let canonicalRoot: string | undefined;
  let before: Awaited<ReturnType<typeof lstat>> & {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  };
  let canCache = false;
  let cacheKey = '';
  try {
    canonicalRoot = await realpath(directory);
    const st = await lstat(filePath, { bigint: true });
    before = st;
    if (st.isFile() && !st.isSymbolicLink()) {
      canCache = true;
      cacheKey = parsedFileCacheKey(canonicalRoot, fileName);
      const cached = parsedLibraryFileCache.get(cacheKey);
      if (cached !== undefined && sameCatalogStat(cached, st)) {
        // Refresh insertion order for simple LRU eviction.
        parsedLibraryFileCache.delete(cacheKey);
        parsedLibraryFileCache.set(cacheKey, cached);
        return cached.value;
      }
    }
  } catch {
    canCache = false;
    before = undefined!;
  }
  const bytes = await readBoundedLibraryFile(filePath, 64 * 1024 * 1024, invalidMessage);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
  } catch {
    throw new Error(invalidMessage);
  }
  if (canCache) {
    try {
      const after = await lstat(filePath, { bigint: true });
      if (after.isFile() && !after.isSymbolicLink() && sameCatalogStat(before, after)) {
        parsedLibraryFileCache.delete(cacheKey);
        if (parsedLibraryFileCache.size >= MAX_PARSED_LIBRARY_FILE_CACHE_ENTRIES) {
          const oldest = parsedLibraryFileCache.keys().next().value;
          if (oldest !== undefined) parsedLibraryFileCache.delete(oldest);
        }
        parsedLibraryFileCache.set(cacheKey, {
          dev: after.dev,
          ino: after.ino,
          size: after.size,
          mtimeNs: after.mtimeNs,
          ctimeNs: after.ctimeNs,
          value: parsed,
        });
      }
    } catch {
      /* skip caching if stat changed or failed */
    }
  }
  return parsed;
}

/** Read and parse a catalog only after enforcing its byte limit before allocation/parsing. */
export async function readAssetLibraryCatalog(directory: string): Promise<unknown> {
  return readCachedLibraryJsonFile(directory, 'catalog.json', 'Invalid asset library catalog.');
}

/**
 * Stat-validated synchronous lookup for a single non-internal image entry in `catalog.json`.
 * Keeps a compact `Map<lowercasedId, { relativePath, displayName }>` per root so main-process
 * opaque ref resolution never blocks the event loop re-reading and re-parsing 20+ MiB catalogs.
 */
export function lookupCatalogImageAssetSync(
  directory: string,
  assetId: string,
): CatalogImageLookupEntry | undefined {
  const normalizedId = assetId.trim().toLowerCase();
  if (!LIBRARY_ENTRY_ID_PATTERN.test(normalizedId)) return undefined;
  const catalogPath = path.join(directory, 'catalog.json');
  const key = normalizeRootKey(directory);
  let beforeStat: ReturnType<typeof lstatSync> & {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  };
  try {
    beforeStat = lstatSync(catalogPath, { bigint: true });
  } catch {
    catalogImageLookupCache.delete(key);
    return undefined;
  }
  if (
    !beforeStat.isFile() ||
    beforeStat.isSymbolicLink() ||
    beforeStat.size > BigInt(MAX_CATALOG_FILE_BYTES)
  ) {
    catalogImageLookupCache.delete(key);
    return undefined;
  }
  const cached = catalogImageLookupCache.get(key);
  if (cached !== undefined && sameCatalogStat(cached, beforeStat)) {
    return cached.imagesById.get(normalizedId);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(catalogPath, 'utf8')) as unknown;
  } catch {
    catalogImageLookupCache.delete(key);
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['assets'])) {
    catalogImageLookupCache.delete(key);
    return undefined;
  }
  const imagesById = new Map<string, CatalogImageLookupEntry>();
  for (const entry of parsed['assets']) {
    if (!isRecord(entry) || entry['kind'] !== 'image' || entry['internal'] === true) continue;
    const rawId = entry['id'];
    if (typeof rawId !== 'string') continue;
    const entryId = rawId.toLowerCase();
    if (imagesById.has(entryId)) continue;
    const relativePath =
      typeof entry['relativePath'] === 'string' && entry['relativePath'].trim().length > 0
        ? entry['relativePath'].trim()
        : `images/${entryId}`;
    const displayName =
      typeof entry['displayName'] === 'string' && entry['displayName'].trim().length > 0
        ? entry['displayName'].trim()
        : undefined;
    imagesById.set(
      entryId,
      displayName === undefined ? { relativePath } : { relativePath, displayName },
    );
  }
  try {
    const afterStat = lstatSync(catalogPath, { bigint: true });
    if (
      afterStat.isFile() &&
      !afterStat.isSymbolicLink() &&
      sameCatalogStat(beforeStat, afterStat)
    ) {
      catalogImageLookupCache.delete(key);
      if (catalogImageLookupCache.size >= MAX_CATALOG_INDEX_CACHE_ENTRIES) {
        const oldest = catalogImageLookupCache.keys().next().value;
        if (oldest !== undefined) catalogImageLookupCache.delete(oldest);
      }
      catalogImageLookupCache.set(key, {
        dev: afterStat.dev,
        ino: afterStat.ino,
        size: afterStat.size,
        mtimeNs: afterStat.mtimeNs,
        ctimeNs: afterStat.ctimeNs,
        imagesById,
      });
    }
  } catch {
    /* skip caching if stat changed */
  }
  return imagesById.get(normalizedId);
}

/** O(1) stat-validated single-entry lookup backed by `readCachedCatalogIndex`. */
export async function readAssetLibraryCatalogEntry(
  directory: string,
  assetId: string,
): Promise<Record<string, unknown> | null> {
  const index = await readCachedCatalogIndex(directory);
  const matches = index.byId.get(assetId);
  if (matches === undefined) return null;
  for (const entry of matches) {
    if (isVisibleLibraryAsset(entry)) return entry;
  }
  return null;
}

function sanitizeLibraryTagsForQuery(tags: unknown): readonly string[] {
  if (!Array.isArray(tags)) return [];
  const cleaned: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const trimmed = tag.trim();
    if (!SAFE_LIBRARY_TAG_PATTERN.test(trimmed)) continue;
    cleaned.push(trimmed);
    if (cleaned.length >= MAX_LIBRARY_TAGS_PER_ENTRY) break;
  }
  return cleaned;
}

function isPlaceableImageRecord(entry: Record<string, unknown>): boolean {
  const descriptor = entry['descriptor'];
  if (!isRecord(descriptor)) return false;
  const id = entry['id'];
  const mimeType = descriptor['mimeType'];
  return (
    typeof id === 'string' &&
    LIBRARY_ENTRY_ID_PATTERN.test(id) &&
    entry['sha256'] === id.slice('joylib-'.length) &&
    entry['kind'] === 'image' &&
    typeof entry['displayName'] === 'string' &&
    Number.isSafeInteger(entry['bytes']) &&
    Number(entry['bytes']) > 0 &&
    typeof mimeType === 'string' &&
    mimeType.startsWith('image/')
  );
}

function toSpeechReferenceRecord(
  entry: Record<string, unknown>,
  idCounts: ReadonlyMap<string, number>,
): Record<string, unknown> | undefined {
  const id = entry['id'];
  const match = typeof id === 'string' ? /^joylib-([a-f0-9]{64})$/u.exec(id) : null;
  const descriptor = isRecord(entry['descriptor']) ? entry['descriptor'] : undefined;
  const mimeType = descriptor?.['mimeType'];
  if (
    match === null ||
    idCounts.get(id as string) !== 1 ||
    entry['internal'] === true ||
    entry['kind'] !== 'audio' ||
    typeof entry['displayName'] !== 'string' ||
    entry['displayName'].length < 1 ||
    entry['displayName'].length > 255 ||
    /[/\\\p{C}]/u.test(entry['displayName']) ||
    typeof entry['sha256'] !== 'string' ||
    !SHA256_PATTERN.test(entry['sha256']) ||
    entry['sha256'] !== match[1] ||
    !Number.isSafeInteger(entry['bytes']) ||
    typeof entry['bytes'] !== 'number' ||
    entry['bytes'] < 1 ||
    entry['bytes'] > MAX_SPEECH_LIBRARY_REFERENCE_BYTES ||
    entry['relativePath'] !== `audio/${id}` ||
    typeof mimeType !== 'string' ||
    !SPEECH_WAV_MIME_PATTERN.test(mimeType)
  ) {
    return undefined;
  }
  return {
    id,
    kind: 'audio',
    displayName: entry['displayName'],
    sha256: entry['sha256'],
    bytes: entry['bytes'],
    relativePath: entry['relativePath'],
    descriptor: { mimeType },
  };
}

async function readCachedCatalogSearchIndex(directory: string): Promise<CachedCatalogSearchIndex> {
  const catalogPath = path.join(directory, 'catalog.json');
  const key = normalizeRootKey(directory);
  const currentStat = await lstat(catalogPath, { bigint: true });
  if (!currentStat.isFile() || currentStat.isSymbolicLink()) {
    catalogSearchIndexCache.delete(key);
    throw new Error('Invalid asset library catalog.');
  }
  const cached = catalogSearchIndexCache.get(key);
  if (cached !== undefined && sameCatalogStat(cached, currentStat)) {
    // Refresh insertion order for LRU.
    catalogSearchIndexCache.delete(key);
    catalogSearchIndexCache.set(key, cached);
    return cached;
  }
  const parsed = (await readAssetLibraryCatalog(directory)) as { assets?: unknown };
  if (!isRecord(parsed) || !Array.isArray(parsed['assets'])) {
    throw new Error('Invalid library catalog.');
  }
  const afterStat = await lstat(catalogPath, { bigint: true });
  if (!sameCatalogStat(currentStat, afterStat)) {
    throw new Error('Invalid asset library catalog.');
  }
  const idCounts = new Map<string, number>();
  for (const rawEntry of parsed['assets']) {
    if (isRecord(rawEntry) && typeof rawEntry['id'] === 'string') {
      idCounts.set(rawEntry['id'], (idCounts.get(rawEntry['id']) ?? 0) + 1);
    }
  }
  const all: IndexedCatalogSearchEntry[] = [];
  const byKind = new Map<string, IndexedCatalogSearchEntry[]>();
  const imageRefEntries: IndexedCatalogSearchEntry[] = [];
  const imageRefs: { readonly id: string; readonly displayName: string }[] = [];
  const speechRefEntries: IndexedCatalogSearchEntry[] = [];
  const speechRefs: Record<string, unknown>[] = [];
  for (const rawEntry of parsed['assets']) {
    if (!isRecord(rawEntry) || !isVisibleLibraryAsset(rawEntry)) continue;
    const id = typeof rawEntry['id'] === 'string' ? rawEntry['id'] : '';
    const kind = typeof rawEntry['kind'] === 'string' ? rawEntry['kind'] : '';
    const displayName = typeof rawEntry['displayName'] === 'string' ? rawEntry['displayName'] : '';
    const descriptor = isRecord(rawEntry['descriptor']) ? rawEntry['descriptor'] : undefined;
    const mimeType =
      typeof descriptor?.['mimeType'] === 'string' ? descriptor['mimeType'] : undefined;
    const tags = sanitizeLibraryTagsForQuery(rawEntry['tags']);
    const agentRecord: Record<string, unknown> = {
      id,
      kind,
      displayName,
      bytes: rawEntry['bytes'],
      createdAt: rawEntry['createdAt'],
      ...(tags.length > 0 ? { tags } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(typeof descriptor?.['width'] === 'number' && Number.isFinite(descriptor['width'])
        ? { width: descriptor['width'] }
        : {}),
      ...(typeof descriptor?.['height'] === 'number' && Number.isFinite(descriptor['height'])
        ? { height: descriptor['height'] }
        : {}),
      ...(typeof descriptor?.['durationUs'] === 'number' &&
      Number.isFinite(descriptor['durationUs'])
        ? { durationUs: descriptor['durationUs'] }
        : {}),
    };
    const imageRefRecord = isPlaceableImageRecord(rawEntry)
      ? { id: rawEntry['id'] as string, displayName }
      : undefined;
    const speechRefRecord = toSpeechReferenceRecord(rawEntry, idCounts);
    const nameLower = displayName.normalize('NFC').toLowerCase();
    const kindLower = kind.toLowerCase();
    const mimeLower = (mimeType ?? '').toLowerCase();
    const tagsLower = tags.map((tag) => tag.normalize('NFC').toLowerCase());
    const tagsJoined = tagsLower.join(' ');
    const haystack = `${nameLower} ${kindLower} ${tagsJoined} ${mimeLower}`;
    const indexed: IndexedCatalogSearchEntry = {
      raw: rawEntry,
      agentRecord,
      ...(imageRefRecord === undefined ? {} : { imageRefRecord }),
      ...(speechRefRecord === undefined ? {} : { speechRefRecord }),
      kind,
      nameLower,
      kindLower,
      mimeLower,
      tagsLower,
      tagsJoined,
      haystack,
    };
    all.push(indexed);
    if (kind.length > 0) {
      let bucket = byKind.get(kind);
      if (bucket === undefined) {
        bucket = [];
        byKind.set(kind, bucket);
      }
      bucket.push(indexed);
    }
    if (imageRefRecord !== undefined) {
      imageRefEntries.push(indexed);
      imageRefs.push(imageRefRecord);
    }
    if (speechRefRecord !== undefined) {
      speechRefEntries.push(indexed);
      speechRefs.push(speechRefRecord);
    }
  }
  const built: CachedCatalogSearchIndex = {
    dev: afterStat.dev,
    ino: afterStat.ino,
    size: afterStat.size,
    mtimeNs: afterStat.mtimeNs,
    ctimeNs: afterStat.ctimeNs,
    all,
    byKind,
    imageRefEntries,
    imageRefs,
    speechRefEntries,
    speechRefs,
  };
  catalogSearchIndexCache.delete(key);
  if (catalogSearchIndexCache.size >= MAX_CATALOG_SEARCH_INDEX_CACHE_ENTRIES) {
    const oldest = catalogSearchIndexCache.keys().next().value;
    if (oldest !== undefined) catalogSearchIndexCache.delete(oldest);
  }
  catalogSearchIndexCache.set(key, built);
  return built;
}

/** Query and score catalog entries inside the main process using a stat-validated pre-normalized index. */
export async function queryAssetLibraryCatalog(
  directory: string,
  options: AssetLibraryQueryOptions = {},
): Promise<AssetLibraryQueryResult> {
  const index = await readCachedCatalogSearchIndex(directory);
  const mode: AssetLibraryQueryMode = options.mode ?? 'full';
  const cursor =
    typeof options.cursor === 'number' && Number.isSafeInteger(options.cursor) && options.cursor > 0
      ? options.cursor
      : 0;
  const hasExplicitPageSize =
    typeof options.pageSize === 'number' &&
    Number.isSafeInteger(options.pageSize) &&
    options.pageSize > 0;
  const rawQuery = options.query?.trim();
  const tokens =
    rawQuery === undefined || rawQuery.length === 0
      ? []
      : rawQuery
          .normalize('NFC')
          .toLowerCase()
          .replace(/[^a-z0-9\u0600-\u06ff-]+/gi, ' ')
          .trim()
          .split(/\s+/)
          .filter((token) => token.length > 0);

  if (mode === 'speech-ref' && tokens.length === 0) {
    const total = index.speechRefs.length;
    const end = hasExplicitPageSize ? cursor + options.pageSize! : total;
    const items =
      cursor === 0 && end >= total ? index.speechRefs : index.speechRefs.slice(cursor, end);
    const nextCursor = cursor + items.length;
    return { items, total, ...(nextCursor < total ? { nextCursor } : {}) };
  }

  if (mode === 'image-ref' && tokens.length === 0) {
    const total = index.imageRefs.length;
    const end = hasExplicitPageSize ? cursor + options.pageSize! : total;
    const items =
      cursor === 0 && end >= total ? index.imageRefs : index.imageRefs.slice(cursor, end);
    const nextCursor = cursor + items.length;
    return { items, total, ...(nextCursor < total ? { nextCursor } : {}) };
  }

  const pageSize = hasExplicitPageSize ? options.pageSize! : 32;
  const pool: readonly IndexedCatalogSearchEntry[] =
    mode === 'speech-ref'
      ? options.kind !== undefined && options.kind !== 'audio'
        ? []
        : index.speechRefEntries
      : mode === 'image-ref'
        ? options.kind !== undefined && options.kind !== 'image'
          ? []
          : index.imageRefEntries
        : options.kind !== undefined
          ? (index.byKind.get(options.kind) ?? [])
          : index.all;

  const project = (entry: IndexedCatalogSearchEntry): unknown => {
    if (mode === 'agent') return entry.agentRecord;
    if (mode === 'image-ref') return entry.imageRefRecord;
    if (mode === 'speech-ref') return entry.speechRefRecord;
    return entry.raw;
  };

  if (tokens.length === 0) {
    const total = pool.length;
    const sliced = pool.slice(cursor, cursor + pageSize).map(project);
    const nextCursor = cursor + sliced.length;
    return {
      items: sliced,
      total,
      ...(nextCursor < total ? { nextCursor } : {}),
    };
  }

  const scoreEntryForTokens = (
    item: IndexedCatalogSearchEntry,
    queryTokens: readonly string[],
  ): { readonly matchedTokens: number; readonly score: number } => {
    let matchedTokens = 0;
    let score = 0;
    for (let t = 0; t < queryTokens.length; t += 1) {
      const token = queryTokens[t]!;
      if (!item.haystack.includes(token)) continue;
      matchedTokens += 1;
      let exactTag = false;
      for (let k = 0; k < item.tagsLower.length; k += 1) {
        const tag = item.tagsLower[k]!;
        if (tag === token || tag === `category-${token}`) {
          exactTag = true;
          break;
        }
      }
      if (exactTag) score += 45;
      else if (item.tagsJoined.includes(token)) score += 25;
      if (item.nameLower.startsWith(token)) score += 35;
      else if (item.nameLower.includes(token)) score += 22;
      if (item.kindLower === token) score += 20;
      if (item.mimeLower.includes(token)) score += 6;
    }
    return { matchedTokens, score };
  };

  // Fast strict-AND pass first: avoid scoring thousands of partial-match entries
  // when at least one entry matches all query tokens.
  const ranked: Array<{
    readonly entry: IndexedCatalogSearchEntry;
    readonly index: number;
    readonly matchedTokens: number;
    readonly score: number;
  }> = [];
  const tokenCount = tokens.length;
  const firstToken = tokens[0]!;
  for (let i = 0; i < pool.length; i += 1) {
    const item = pool[i]!;
    if (!item.haystack.includes(firstToken)) continue;
    let allPresent = true;
    for (let t = 1; t < tokenCount; t += 1) {
      if (!item.haystack.includes(tokens[t]!)) {
        allPresent = false;
        break;
      }
    }
    if (!allPresent) continue;
    const { matchedTokens, score } = scoreEntryForTokens(item, tokens);
    ranked.push({ entry: item, index: i, matchedTokens, score });
  }

  if (ranked.length === 0 && tokenCount > 1) {
    // Relaxed OR fallback when strict AND has zero matches.
    for (let i = 0; i < pool.length; i += 1) {
      const item = pool[i]!;
      const { matchedTokens, score } = scoreEntryForTokens(item, tokens);
      if (matchedTokens > 0) {
        ranked.push({ entry: item, index: i, matchedTokens, score });
      }
    }
  }

  ranked.sort(
    (a, b) => b.matchedTokens - a.matchedTokens || b.score - a.score || a.index - b.index,
  );
  const total = ranked.length;
  const items = ranked.slice(cursor, cursor + pageSize).map((item) => project(item.entry));
  const nextCursor = cursor + items.length;
  return {
    items,
    total,
    ...(nextCursor < total ? { nextCursor } : {}),
  };
}

function extract3dIndexCount(index: unknown): number {
  if (isRecord(index)) {
    if (Array.isArray(index['models'])) return index['models'].length;
    if (typeof index['total'] === 'number' && Number.isFinite(index['total'])) {
      return Math.max(0, Math.floor(index['total']));
    }
  }
  return 0;
}

function setCachedModels3dCount(cacheKey: string, entry: CachedModels3dCount): void {
  models3dCountCache.delete(cacheKey);
  if (models3dCountCache.size >= MAX_CATALOG_INDEX_CACHE_ENTRIES) {
    const oldest = models3dCountCache.keys().next().value;
    if (oldest !== undefined) models3dCountCache.delete(oldest);
  }
  models3dCountCache.set(cacheKey, entry);
}

/**
 * Stat-cached 3D model count for `get-catalog` metadata.
 * Reads `3d-index.json` without pinning the full 13+ MiB parsed object tree in
 * `parsedLibraryFileCache` until the user explicitly opens the 3D index.
 */
export async function readAssetLibrary3dIndexCount(directory: string): Promise<number> {
  const indexPath = path.join(directory, '3d-index.json');
  let canonicalRoot = directory;
  try {
    canonicalRoot = await realpath(directory);
  } catch {
    canonicalRoot = directory;
  }
  const cacheKey = normalizeRootKey(canonicalRoot);
  let beforeStat: Awaited<ReturnType<typeof lstat>> & {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  };
  try {
    beforeStat = await lstat(indexPath, { bigint: true });
  } catch {
    models3dCountCache.delete(cacheKey);
    return 0;
  }
  if (!beforeStat.isFile() || beforeStat.isSymbolicLink()) {
    models3dCountCache.delete(cacheKey);
    return 0;
  }
  const cachedCount = models3dCountCache.get(cacheKey);
  if (cachedCount !== undefined && sameCatalogStat(cachedCount, beforeStat)) {
    return cachedCount.count;
  }
  const parsedCached = parsedLibraryFileCache.get(
    parsedFileCacheKey(canonicalRoot, '3d-index.json'),
  );
  if (parsedCached !== undefined && sameCatalogStat(parsedCached, beforeStat)) {
    const count = extract3dIndexCount(parsedCached.value);
    setCachedModels3dCount(cacheKey, {
      dev: beforeStat.dev,
      ino: beforeStat.ino,
      size: beforeStat.size,
      mtimeNs: beforeStat.mtimeNs,
      ctimeNs: beforeStat.ctimeNs,
      count,
    });
    return count;
  }
  const bytes = await readBoundedLibraryFile(
    indexPath,
    MAX_CATALOG_FILE_BYTES,
    'Invalid 3D asset library index.',
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
  } catch {
    throw new Error('Invalid 3D asset library index.');
  }
  const count = extract3dIndexCount(parsed);
  try {
    const afterStat = await lstat(indexPath, { bigint: true });
    if (
      afterStat.isFile() &&
      !afterStat.isSymbolicLink() &&
      sameCatalogStat(beforeStat, afterStat)
    ) {
      setCachedModels3dCount(cacheKey, {
        dev: afterStat.dev,
        ino: afterStat.ino,
        size: afterStat.size,
        mtimeNs: afterStat.mtimeNs,
        ctimeNs: afterStat.ctimeNs,
        count,
      });
    }
  } catch {
    /* skip caching if stat changed */
  }
  return count;
}

/** Read and parse 3d-index.json from a configured asset library root (returns empty index if absent). */
export async function readAssetLibrary3dIndex(directory: string): Promise<unknown> {
  const indexPath = path.join(directory, '3d-index.json');
  try {
    await stat(indexPath);
  } catch {
    try {
      const canonicalRoot = await realpath(directory);
      parsedLibraryFileCache.delete(parsedFileCacheKey(canonicalRoot, '3d-index.json'));
      models3dCountCache.delete(normalizeRootKey(canonicalRoot));
    } catch {
      parsedLibraryFileCache.delete(parsedFileCacheKey(directory, '3d-index.json'));
      models3dCountCache.delete(normalizeRootKey(directory));
    }
    return { version: 2, total: 0, models: [] };
  }
  const parsed = await readCachedLibraryJsonFile(
    directory,
    '3d-index.json',
    'Invalid 3D asset library index.',
  );
  try {
    const canonicalRoot = await realpath(directory);
    const currentStat = await lstat(indexPath, { bigint: true });
    if (currentStat.isFile() && !currentStat.isSymbolicLink()) {
      setCachedModels3dCount(normalizeRootKey(canonicalRoot), {
        dev: currentStat.dev,
        ino: currentStat.ino,
        size: currentStat.size,
        mtimeNs: currentStat.mtimeNs,
        ctimeNs: currentStat.ctimeNs,
        count: extract3dIndexCount(parsed),
      });
    }
  } catch {
    /* best-effort count cache sync */
  }
  return parsed;
}

/** Read a confined .glb/.gltf model under `3d/` inside a configured asset library root. */
export async function readVerifiedAssetLibrary3dModel(
  directory: string,
  relativePath: string,
): Promise<{ readonly data: Uint8Array; readonly bytes: number; readonly relativePath: string }> {
  const normalized = relativePath.replace(/\\/gu, '/').replace(/^\/+/u, '');
  if (
    !normalized.startsWith('3d/') ||
    normalized.includes('..') ||
    !/\.(glb|gltf)$/iu.test(normalized)
  ) {
    throw new Error('Invalid 3D asset path.');
  }
  const realRoot = await realpath(directory);
  const candidate = path.resolve(realRoot, normalized);
  const realTarget = await realpath(candidate);
  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('3D asset escapes configured library root.');
  }
  const data = await readBoundedLibraryFile(
    realTarget,
    64 * 1024 * 1024,
    '3D asset exceeds maximum supported size.',
  );
  return { data, bytes: data.byteLength, relativePath: normalized };
}

interface ResolvedCatalogAssetLocation {
  readonly sourcePath: string;
  readonly parent: string;
  readonly ancestors: readonly {
    readonly dirPath: string;
    readonly dev: bigint;
    readonly ino: bigint;
  }[];
}

function sameNormalizedPath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function isContainedInRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function parseCatalogRelativeSegments(
  entry: Record<string, unknown>,
  kind: 'image' | 'audio' | 'video',
  id: string,
): readonly string[] {
  const raw = entry['relativePath'];
  if (raw === undefined) {
    return [kind === 'image' ? 'images' : kind, id];
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.includes('\0') ||
    path.isAbsolute(raw) ||
    /^[A-Za-z]:/u.test(raw) ||
    raw.startsWith('/') ||
    raw.startsWith('\\')
  ) {
    throw new Error('Invalid library entry.');
  }
  const segments = raw.replaceAll('\\', '/').split('/');
  if (
    segments.length < 1 ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === '.' ||
        segment === '..' ||
        segment.includes(':') ||
        Array.from(segment, (character) => character.charCodeAt(0)).some(
          (code) => code < 32 || code === 127,
        ),
    )
  ) {
    throw new Error('Invalid library entry.');
  }
  return segments;
}

async function resolveCatalogAssetLocation(
  root: string,
  entry: Record<string, unknown>,
  kind: 'image' | 'audio' | 'video',
  id: string,
): Promise<ResolvedCatalogAssetLocation> {
  const segments = parseCatalogRelativeSegments(entry, kind, id);
  const ancestors: { dirPath: string; dev: bigint; ino: bigint }[] = [];
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    const info = await lstat(current, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('Invalid library folder.');
    }
    ancestors.push({ dirPath: current, dev: info.dev, ino: info.ino });
  }
  const parent = current;
  const realParent = await realpath(parent);
  if (!sameNormalizedPath(realParent, parent) || !isContainedInRoot(root, realParent)) {
    throw new Error('Invalid library folder.');
  }
  const sourcePath = path.join(parent, segments.at(-1)!);
  if (!isContainedInRoot(root, sourcePath)) {
    throw new Error('Invalid library entry.');
  }
  return { sourcePath, parent, ancestors };
}

async function verifyCatalogAncestorsUnchanged(
  root: string,
  location: ResolvedCatalogAssetLocation,
): Promise<boolean> {
  for (const ancestor of location.ancestors) {
    const after = await lstat(ancestor.dirPath, { bigint: true });
    if (
      !after.isDirectory() ||
      after.isSymbolicLink() ||
      after.dev !== ancestor.dev ||
      after.ino !== ancestor.ino
    ) {
      return false;
    }
  }
  const realParent = await realpath(location.parent);
  return sameNormalizedPath(realParent, location.parent) && isContainedInRoot(root, realParent);
}

/** Read only a catalog-declared content-addressed original from a witnessed root. */
export async function readVerifiedAssetLibraryOriginal(
  binding: AssetLibraryRootBinding,
  id: string,
): Promise<{
  data: Uint8Array;
  sha256: string;
  kind: 'image' | 'audio' | 'video';
  mimeType: string;
  displayName: string;
}> {
  const match = /^joylib-([a-f0-9]{64})$/u.exec(id);
  if (!binding || !match || binding.isValid?.() !== true)
    throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  await requireRootBinding(binding);
  const root = await realpath(binding.directory);
  const index = await readCachedCatalogIndex(root);
  const matches = index.byId.get(id) ?? [];
  if (matches.length !== 1 || !isRecord(matches[0]))
    throw new Error('Library entry is unavailable.');
  const entry = matches[0];
  const kind = entry['kind'];
  if (
    (kind !== 'image' && kind !== 'audio' && kind !== 'video') ||
    entry['sha256'] !== match[1] ||
    !Number.isSafeInteger(entry['bytes']) ||
    Number(entry['bytes']) < 1 ||
    Number(entry['bytes']) > 32 * 1024 * 1024
  )
    throw new Error('Invalid library entry.');
  const location = await resolveCatalogAssetLocation(root, entry, kind, id);
  const data = await readBoundedLibraryFile(location.sourcePath, 32 * 1024 * 1024);
  if (
    !(await verifyCatalogAncestorsUnchanged(root, location)) ||
    data.byteLength !== entry['bytes'] ||
    createHash('sha256').update(data).digest('hex') !== match[1]
  )
    throw new Error('Library original changed.');
  await requireRootBinding(binding);
  const descriptor = isRecord(entry['descriptor']) ? entry['descriptor'] : {};
  const mime = descriptor['mimeType'];
  if (
    typeof mime !== 'string' ||
    !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(mime) ||
    !mime.toLowerCase().startsWith(`${kind}/`)
  )
    throw new Error('Invalid library media type.');
  return {
    data: new Uint8Array(data),
    sha256: match[1]!,
    kind,
    mimeType: mime,
    displayName: typeof entry['displayName'] === 'string' ? entry['displayName'].slice(0, 255) : id,
  };
}

/** Main-process-only source capability; its path must never be sent to the renderer. */
export interface LibraryFolderSource {
  readonly sourcePath: string;
  readonly id: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly kind: 'image' | 'audio' | 'video';
  readonly mimeType: string;
  readonly displayName: string;
  valid(): Promise<boolean>;
}

export async function resolveLibraryFolderSource(
  binding: AssetLibraryRootBinding,
  id: string,
): Promise<LibraryFolderSource> {
  const match = /^joylib-([a-f0-9]{64})$/u.exec(id);
  if (!match || binding.isValid?.() !== true) throw new Error(ASSET_LIBRARY_ROOT_CHANGED);
  await requireRootBinding(binding);
  const root = await realpath(binding.directory);
  const index = await readCachedCatalogIndex(root);
  const matches = index.byId.get(id) ?? [];
  if (matches.length !== 1 || !isRecord(matches[0]))
    throw new Error('Library entry is unavailable.');
  const entry = matches[0];
  const catalogStamp = {
    dev: index.dev,
    ino: index.ino,
    size: index.size,
    mtimeNs: index.mtimeNs,
    ctimeNs: index.ctimeNs,
  };
  const kind = entry['kind'];
  const descriptor = isRecord(entry['descriptor']) ? entry['descriptor'] : {};
  const mimeType = descriptor['mimeType'];
  if (
    (kind !== 'image' && kind !== 'audio' && kind !== 'video') ||
    entry['sha256'] !== match[1] ||
    !Number.isSafeInteger(entry['bytes']) ||
    Number(entry['bytes']) < 1 ||
    Number(entry['bytes']) > 5 * 1024 ** 3 ||
    typeof mimeType !== 'string' ||
    !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(mimeType) ||
    !mimeType.toLowerCase().startsWith(`${kind}/`)
  )
    throw new Error('Invalid library entry.');
  const location = await resolveCatalogAssetLocation(root, entry, kind, id);
  const { sourcePath } = location;
  const sourceInfo = await lstat(sourcePath, { bigint: true });
  const realSourcePath = await realpath(sourcePath);
  if (
    !sourceInfo.isFile() ||
    sourceInfo.isSymbolicLink() ||
    !sameNormalizedPath(realSourcePath, sourcePath) ||
    !isContainedInRoot(root, realSourcePath) ||
    sourceInfo.size !== BigInt(Number(entry['bytes']))
  )
    throw new Error('Library original changed.');
  await requireRootBinding(binding);
  const displayName =
    typeof entry['displayName'] === 'string'
      ? path.basename(entry['displayName']).slice(0, 255)
      : id;
  return {
    sourcePath,
    id,
    sha256: match[1]!,
    bytes: Number(entry['bytes']),
    kind,
    mimeType,
    displayName,
    async valid() {
      try {
        await requireRootBinding(binding);
        const [ancestorsUnchanged, currentFile, currentRealSource, currentCatalogStat] =
          await Promise.all([
            verifyCatalogAncestorsUnchanged(root, location),
            lstat(sourcePath, { bigint: true }),
            realpath(sourcePath),
            lstat(path.join(root, 'catalog.json'), { bigint: true }),
          ]);
        if (
          binding.isValid?.() !== true ||
          !ancestorsUnchanged ||
          !currentFile.isFile() ||
          currentFile.isSymbolicLink() ||
          !sameNormalizedPath(currentRealSource, sourcePath) ||
          !isContainedInRoot(root, currentRealSource) ||
          currentFile.dev !== sourceInfo.dev ||
          currentFile.ino !== sourceInfo.ino ||
          currentFile.size !== sourceInfo.size ||
          currentFile.mtimeNs !== sourceInfo.mtimeNs ||
          currentFile.ctimeNs !== sourceInfo.ctimeNs ||
          !currentCatalogStat.isFile() ||
          currentCatalogStat.isSymbolicLink()
        ) {
          return false;
        }
        // Only re-read/re-resolve the catalog when catalog.json's stat changed.
        if (sameCatalogStat(currentCatalogStat, catalogStamp)) {
          return true;
        }
        const latest = await resolveLibraryFolderSource(binding, id);
        return (
          latest.sourcePath === sourcePath &&
          latest.sha256 === match[1] &&
          latest.bytes === Number(entry['bytes']) &&
          latest.kind === kind &&
          latest.mimeType === mimeType &&
          latest.displayName === displayName
        );
      } catch {
        return false;
      }
    },
  };
}
