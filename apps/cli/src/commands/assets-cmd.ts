/* global console, process */
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CliFlags } from '../cli.js';
import { cliDiagnosticsEnabled, emitStructuredCliValue } from '../utils/logger.js';
import { handleAssetsImport } from './assets-import.js';
import { inspectSavedAsset } from './assets-inspect.js';

interface AssetEntry {
  id: string;
  kind: string;
  bytes: number;
  displayName: string;
  relativePath: string;
  [key: string]: unknown;
}

interface AssetCatalog {
  assets: unknown[];
}

interface CatalogStatIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

interface ReadCatalogResult {
  readonly catalog: AssetCatalog | undefined;
  readonly stat: CatalogStatIdentity | null;
}

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

function normalizeSearchText(value: string): string {
  return (hasNonAscii(value) ? value.normalize('NFC') : value).toLowerCase();
}

export function resolveAssetLibraryDirectory(override?: string, homeDirectory = homedir()): string {
  return override || process.env.JOY_MEDIA_ASSET_LIBRARY || join(homeDirectory, 'joy-media-assets');
}

/**
 * Returns a checker: true when the catalog lists the asset and its file is on disk (T-R04, the
 * render's missing-media check). An unsafe or missing entry counts as missing. A library with no
 * catalog has no files. The catalog is read on the first call only, so a project that uses no
 * file assets never reads it, and a corrupt catalog cannot stop such a render.
 */
export function createAssetLibraryFileCheck(
  libraryDirectory: string,
): (assetId: string) => boolean {
  let entries: ReadonlyMap<string, AssetEntry> | undefined;
  const verifyPath = createLibraryPathVerifier(libraryDirectory);
  const loadEntries = (): ReadonlyMap<string, AssetEntry> => {
    const { catalog } = readCatalogWithStat(libraryDirectory);
    const map = new Map<string, AssetEntry>();
    for (const candidate of catalog?.assets ?? []) {
      if (isAssetEntry(candidate)) map.set(candidate.id, candidate);
    }
    return map;
  };
  return (assetId) => {
    entries ??= loadEntries();
    const entry = entries.get(assetId);
    if (entry === undefined) return false;
    try {
      return existsSync(verifyPath(entry));
    } catch {
      return false;
    }
  };
}

function reportError(code: string, message: string, json: boolean): void {
  if (json) {
    const report = { code, error: message };
    if (!emitStructuredCliValue(report)) console.log(JSON.stringify(report));
  } else console.error(message);
}

function readCatalogWithStat(libraryDirectory: string): ReadCatalogResult {
  const catalogPath = join(libraryDirectory, 'catalog.json');
  let statIdentity: CatalogStatIdentity;
  let contents: string;
  let fd: number | undefined;
  try {
    fd = openSync(catalogPath, 'r');
    const st = fstatSync(fd, { bigint: true });
    statIdentity = {
      dev: st.dev.toString(),
      ino: st.ino.toString(),
      size: st.size.toString(),
      mtimeNs: st.mtimeNs.toString(),
      ctimeNs: st.ctimeNs.toString(),
    };
    contents = readFileSync(fd, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { catalog: undefined, stat: null };
    }
    throw new Error(
      `Cannot read asset catalog: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close error */
      }
    }
  }

  let catalog: unknown;
  try {
    catalog = JSON.parse(contents);
  } catch {
    throw new Error('Asset catalog is not valid JSON.');
  }
  if (
    typeof catalog !== 'object' ||
    catalog === null ||
    !('assets' in catalog) ||
    !Array.isArray(catalog.assets)
  ) {
    throw new Error('Asset catalog must contain an assets array.');
  }
  return { catalog: catalog as AssetCatalog, stat: statIdentity };
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR'].includes(String(error.code))
    ) {
      return false;
    }
    throw error;
  }
}

type CachedParentDirCheck =
  { readonly ok: true; readonly inside: boolean } | { readonly ok: false; readonly error: unknown };

/**
 * Creates a per-command path-confinement verifier that hoists `realpathSync(libraryDirectory)`
 * and caches canonical parent-directory containment checks across entries while preserving
 * strict symlink, dangling-link, and traversal rejection on every checked asset.
 */
function createLibraryPathVerifier(libraryDirectory: string): {
  (entry: AssetEntry): string;
  readonly getRealLibraryPath: () => string | undefined;
} {
  const libraryPath = resolve(libraryDirectory);
  let realLibraryResolved = false;
  let realLibraryPath: string | undefined;
  let realLibraryError: unknown;
  const parentDirCache = new Map<string, CachedParentDirCheck>();

  const ensureRealLibraryPath = ():
    | { readonly ok: true; readonly value: string }
    | { readonly ok: false; readonly error: unknown } => {
    if (!realLibraryResolved) {
      realLibraryResolved = true;
      try {
        realLibraryPath = realpathSync(libraryDirectory);
      } catch (error) {
        realLibraryError = error;
      }
    }
    if (realLibraryPath !== undefined) return { ok: true, value: realLibraryPath };
    return { ok: false, error: realLibraryError };
  };

  const verify = (entry: AssetEntry): string => {
    const absolutePath = resolve(libraryPath, entry.relativePath);
    const fromLibrary = relative(libraryPath, absolutePath);
    const escapeMessage = `Asset ${entry.id} has a relativePath that escapes the asset library.`;
    if (
      !entry.relativePath ||
      isAbsolute(entry.relativePath) ||
      fromLibrary === '..' ||
      fromLibrary.startsWith(`..${sep}`) ||
      isAbsolute(fromLibrary)
    ) {
      throw new Error(escapeMessage);
    }

    const rootReal = ensureRealLibraryPath();
    if (!rootReal.ok) {
      throw new Error(
        `Cannot verify the path of asset ${entry.id}: ${
          rootReal.error instanceof Error ? rootReal.error.message : String(rootReal.error)
        }`,
      );
    }
    const verifiedRootReal = rootReal.value;

    // Fast path for existing non-symlink files: verify parent directory realpath once per directory.
    let leafStat: ReturnType<typeof lstatSync> | undefined;
    let leafMissing = false;
    try {
      leafStat = lstatSync(absolutePath);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        ['ENOENT', 'ENOTDIR'].includes(String(error.code))
      ) {
        leafMissing = true;
      } else {
        throw new Error(
          `Cannot verify the path of asset ${entry.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    if (!leafMissing && leafStat !== undefined && !leafStat.isSymbolicLink()) {
      const parentDir = dirname(absolutePath);
      let cachedParent = parentDirCache.get(parentDir);
      if (cachedParent === undefined) {
        try {
          const realParent = realpathSync(parentDir);
          const fromRealLibrary = relative(verifiedRootReal, realParent);
          const inside =
            fromRealLibrary !== '..' &&
            !fromRealLibrary.startsWith(`..${sep}`) &&
            !isAbsolute(fromRealLibrary);
          cachedParent = { ok: true, inside };
        } catch (error) {
          cachedParent = { ok: false, error };
        }
        parentDirCache.set(parentDir, cachedParent);
      }
      if (!cachedParent.ok) {
        throw new Error(
          `Cannot verify the path of asset ${entry.id}: ${
            cachedParent.error instanceof Error
              ? cachedParent.error.message
              : String(cachedParent.error)
          }`,
        );
      }
      if (!cachedParent.inside) throw new Error(escapeMessage);
      return absolutePath;
    }

    let existingPath = leafMissing ? dirname(absolutePath) : absolutePath;
    if (leafMissing) {
      while (true) {
        let pathExists: boolean;
        try {
          pathExists = lexists(existingPath);
        } catch (error) {
          throw new Error(
            `Cannot verify the path of asset ${entry.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        if (pathExists) break;
        const parentPath = dirname(existingPath);
        if (parentPath === existingPath) throw new Error(escapeMessage);
        existingPath = parentPath;
      }
    }

    let realExistingPath: string;
    try {
      realExistingPath = realpathSync(existingPath);
    } catch (error) {
      let isDanglingLink = false;
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        try {
          isDanglingLink = lstatSync(existingPath).isSymbolicLink();
        } catch {
          // The path changed while it was being checked.
        }
      }
      if (isDanglingLink) throw new Error(escapeMessage);
      throw new Error(
        `Cannot verify the path of asset ${entry.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const fromRealLibrary = relative(verifiedRootReal, realExistingPath);
    if (
      fromRealLibrary === '..' ||
      fromRealLibrary.startsWith(`..${sep}`) ||
      isAbsolute(fromRealLibrary)
    ) {
      // Resolve links before containment checks so outside targets are refused.
      throw new Error(escapeMessage);
    }
    return absolutePath;
  };

  return Object.assign(verify, {
    getRealLibraryPath: () => {
      const resolved = ensureRealLibraryPath();
      return resolved.ok ? resolved.value : undefined;
    },
  });
}

function isAssetEntry(value: unknown): value is AssetEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'kind' in value &&
    typeof value.kind === 'string' &&
    'bytes' in value &&
    typeof value.bytes === 'number' &&
    'displayName' in value &&
    typeof value.displayName === 'string' &&
    'relativePath' in value &&
    typeof value.relativePath === 'string'
  );
}

function printUnknownId(id: string, json: boolean): number {
  reportError('unknown_asset', `Unknown asset id: ${id}`, json);
  return 1;
}

export async function handleAssetsCommand(args: string[], flags: CliFlags): Promise<number> {
  const [action, id] = args;
  const json = flags.json;
  if (action !== 'list' && (flags.limit !== undefined || flags.cursor !== undefined)) {
    reportError('usage_error', '--limit and --cursor are supported only by assets list.', json);
    return 2;
  }
  if (
    flags.search !== undefined &&
    (action !== 'list' || !flags.search.trim() || flags.search.length > 256)
  ) {
    reportError(
      'usage_error',
      '--search requires 1 to 256 characters and is supported only by assets list.',
      json,
    );
    return 2;
  }
  if (action === 'import' || action === 'relink') return handleAssetsImport(args, flags);
  if (action === 'inspect') return inspectSavedAsset(args.slice(1), flags);
  const libraryDirectory = resolveAssetLibraryDirectory(flags.library);
  if (!['list', 'show', 'path'].includes(action ?? '')) {
    reportError(
      'usage_error',
      'Usage: joy-media assets <list|show|path|import|inspect> [id] [options]',
      json,
    );
    return 2;
  }

  if (
    action === 'list' &&
    flags.kind !== undefined &&
    !['image', 'audio', 'video', 'lut'].includes(flags.kind)
  ) {
    reportError('usage_error', '--kind must be image, audio, video, or lut.', json);
    return 2;
  }
  if (action !== 'list' && flags.kind !== undefined) {
    reportError('usage_error', '--kind is supported only by assets list.', json);
    return 2;
  }
  if (action !== 'list' && !id) {
    reportError('usage_error', `Usage: joy-media assets ${action} <id> [options]`, json);
    return 2;
  }

  let catalogResult: ReadCatalogResult;
  try {
    catalogResult = readCatalogWithStat(libraryDirectory);
  } catch (error) {
    reportError('invalid_catalog', error instanceof Error ? error.message : String(error), json);
    return 1;
  }

  const rawAssets = catalogResult.catalog?.assets ?? [];
  const verifyAssetPath = createLibraryPathVerifier(libraryDirectory);

  if (action === 'list') {
    const search = flags.search?.trim().normalize('NFC').toLowerCase();
    let start = 0;
    let pageSize = flags.limit ?? 100;
    const paged = flags.limit !== undefined || flags.cursor !== undefined;
    const fingerprint = paged
      ? createHash('sha256')
          .update(
            JSON.stringify({
              root: resolve(libraryDirectory),
              realRoot: verifyAssetPath.getRealLibraryPath() ?? null,
              kind: flags.kind ?? null,
              search: search ?? null,
              catalogStat: catalogResult.stat,
            }),
          )
          .digest('hex')
      : '';

    if (flags.cursor !== undefined) {
      let cursor: unknown;
      try {
        if (flags.cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(flags.cursor)) throw new Error();
        cursor = JSON.parse(Buffer.from(flags.cursor, 'base64url').toString('utf8'));
      } catch {
        reportError('invalid_cursor', 'The asset list cursor is invalid.', json);
        return 2;
      }
      if (
        typeof cursor !== 'object' ||
        cursor === null ||
        !('version' in cursor) ||
        cursor.version !== 1 ||
        !('fingerprint' in cursor) ||
        typeof cursor.fingerprint !== 'string' ||
        !('offset' in cursor) ||
        typeof cursor.offset !== 'number' ||
        !Number.isSafeInteger(cursor.offset) ||
        cursor.offset <= 0 ||
        !('limit' in cursor) ||
        typeof cursor.limit !== 'number' ||
        !Number.isSafeInteger(cursor.limit) ||
        cursor.limit < 1 ||
        cursor.limit > 200
      ) {
        reportError('invalid_cursor', 'The asset list cursor is invalid.', json);
        return 2;
      }
      if (
        cursor.fingerprint !== fingerprint ||
        (flags.limit !== undefined && cursor.limit !== flags.limit)
      ) {
        reportError('stale_cursor', 'The asset list changed. Start the listing again.', json);
        return 1;
      }
      start = cursor.offset;
      pageSize = cursor.limit;
    }

    const neededValidEntries = paged ? start + pageSize + 1 : Number.POSITIVE_INFINITY;
    const safeEntries: Array<{ entry: AssetEntry; absolutePath: string }> = [];
    for (let i = 0; i < rawAssets.length; i += 1) {
      const candidate = rawAssets[i];
      if (!isAssetEntry(candidate)) continue;
      if (flags.kind !== undefined && candidate.kind !== flags.kind) continue;
      if (
        search !== undefined &&
        !normalizeSearchText(candidate.id).includes(search) &&
        !normalizeSearchText(candidate.displayName).includes(search)
      ) {
        continue;
      }
      try {
        safeEntries.push({ entry: candidate, absolutePath: verifyAssetPath(candidate) });
        if (safeEntries.length >= neededValidEntries) break;
      } catch (error) {
        if (cliDiagnosticsEnabled())
          console.error(error instanceof Error ? error.message : String(error));
      }
    }

    if (flags.cursor !== undefined && start >= safeEntries.length) {
      reportError('stale_cursor', 'The asset list changed. Start the listing again.', json);
      return 1;
    }

    const selected = paged ? safeEntries.slice(start, start + pageSize) : safeEntries;
    const nextOffset = start + selected.length;
    const nextCursor =
      paged && safeEntries.length > nextOffset
        ? Buffer.from(
            JSON.stringify({ version: 1, fingerprint, offset: nextOffset, limit: pageSize }),
          ).toString('base64url')
        : null;
    if (json) {
      const shown = selected.map(({ entry, absolutePath }) => ({
        ...entry,
        absolutePath,
        fileExists: existsSync(absolutePath),
      }));
      const result = paged ? { assets: shown, nextCursor } : shown;
      if (!emitStructuredCliValue(result)) console.log(JSON.stringify(result));
    } else {
      for (const { entry } of selected) {
        console.log(`${entry.id} ${entry.kind} ${entry.bytes} ${entry.displayName}`);
      }
      if (nextCursor !== null) console.log(`Next cursor: ${nextCursor}`);
    }
    return 0;
  }

  let entry: AssetEntry | undefined;
  for (let i = 0; i < rawAssets.length; i += 1) {
    const candidate = rawAssets[i];
    if (isAssetEntry(candidate) && candidate.id === id) {
      entry = candidate;
      break;
    }
  }
  if (!entry) return printUnknownId(id!, json);

  let absolutePath: string;
  try {
    absolutePath = verifyAssetPath(entry);
  } catch (error) {
    reportError('invalid_asset_path', error instanceof Error ? error.message : String(error), json);
    return 1;
  }
  if (action === 'path') {
    if (!emitStructuredCliValue({ absolutePath })) console.log(absolutePath);
    return 0;
  }

  const shownEntry = { ...entry, absolutePath, fileExists: existsSync(absolutePath) };
  if (json) {
    if (!emitStructuredCliValue(shownEntry)) console.log(JSON.stringify(shownEntry));
  } else {
    for (const [key, value] of Object.entries(shownEntry)) {
      console.log(`${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
    }
  }
  return 0;
}
