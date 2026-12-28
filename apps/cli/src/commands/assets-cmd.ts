/* global console, process */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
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
  assets: AssetEntry[];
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
  const loadEntries = (): ReadonlyMap<string, AssetEntry> => {
    const catalog = readCatalog(libraryDirectory);
    return new Map(
      (catalog?.assets ?? []).filter(isAssetEntry).map((entry) => [entry.id, entry] as const),
    );
  };
  return (assetId) => {
    entries ??= loadEntries();
    const entry = entries.get(assetId);
    if (entry === undefined) return false;
    try {
      return existsSync(getAbsoluteAssetPath(libraryDirectory, entry));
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

function readCatalog(libraryDirectory: string): AssetCatalog | undefined {
  const catalogPath = join(libraryDirectory, 'catalog.json');
  let contents: string;
  try {
    contents = readFileSync(catalogPath, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw new Error(
      `Cannot read asset catalog: ${error instanceof Error ? error.message : String(error)}`,
    );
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
  return catalog as AssetCatalog;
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

function getAbsoluteAssetPath(libraryDirectory: string, entry: AssetEntry): string {
  const libraryPath = resolve(libraryDirectory);
  const absolutePath = resolve(libraryPath, entry.relativePath);
  const fromLibrary = relative(libraryPath, absolutePath);
  if (
    !entry.relativePath ||
    isAbsolute(entry.relativePath) ||
    fromLibrary === '..' ||
    fromLibrary.startsWith(`..${sep}`) ||
    isAbsolute(fromLibrary)
  ) {
    throw new Error(`Asset ${entry.id} has a relativePath that escapes the asset library.`);
  }
  const escapeMessage = `Asset ${entry.id} has a relativePath that escapes the asset library.`;
  let realLibraryPath: string;
  try {
    realLibraryPath = realpathSync(libraryDirectory);
  } catch (error) {
    throw new Error(
      `Cannot verify the path of asset ${entry.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let existingPath = absolutePath;
  while (true) {
    let pathExists: boolean;
    try {
      pathExists = lexists(existingPath);
    } catch (error) {
      throw new Error(
        `Cannot verify the path of asset ${entry.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (pathExists) break;
    const parentPath = dirname(existingPath);
    if (parentPath === existingPath) throw new Error(escapeMessage);
    existingPath = parentPath;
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
      `Cannot verify the path of asset ${entry.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const fromRealLibrary = relative(realLibraryPath, realExistingPath);
  if (
    fromRealLibrary === '..' ||
    fromRealLibrary.startsWith(`..${sep}`) ||
    isAbsolute(fromRealLibrary)
  ) {
    // Resolve links before containment checks so outside targets are refused.
    throw new Error(`Asset ${entry.id} has a relativePath that escapes the asset library.`);
  }
  return absolutePath;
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

  let catalog: AssetCatalog | undefined;
  try {
    catalog = readCatalog(libraryDirectory);
  } catch (error) {
    reportError('invalid_catalog', error instanceof Error ? error.message : String(error), json);
    return 1;
  }

  const entries = (catalog?.assets ?? []).filter(isAssetEntry);
  if (action === 'list') {
    const search = flags.search?.trim().normalize('NFC').toLowerCase();
    const matches = entries.filter(
      (entry) =>
        (flags.kind === undefined || entry.kind === flags.kind) &&
        (search === undefined ||
          entry.id.normalize('NFC').toLowerCase().includes(search) ||
          entry.displayName.normalize('NFC').toLowerCase().includes(search)),
    );
    const safeEntries: Array<{ entry: AssetEntry; absolutePath: string }> = [];
    for (const entry of matches) {
      try {
        safeEntries.push({ entry, absolutePath: getAbsoluteAssetPath(libraryDirectory, entry) });
      } catch (error) {
        if (cliDiagnosticsEnabled())
          console.error(error instanceof Error ? error.message : String(error));
      }
    }
    let start = 0;
    let pageSize = flags.limit ?? 100;
    const paged = flags.limit !== undefined || flags.cursor !== undefined;
    const fingerprint = paged
      ? createHash('sha256')
          .update(
            JSON.stringify({
              root: resolve(libraryDirectory),
              kind: flags.kind,
              search,
              entries: safeEntries,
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
        (flags.limit !== undefined && cursor.limit !== flags.limit) ||
        cursor.offset >= safeEntries.length
      ) {
        reportError('stale_cursor', 'The asset list changed. Start the listing again.', json);
        return 1;
      }
      start = cursor.offset;
      pageSize = cursor.limit;
    }
    const selected = paged ? safeEntries.slice(start, start + pageSize) : safeEntries;
    const nextOffset = start + selected.length;
    const nextCursor =
      paged && nextOffset < safeEntries.length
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

  const entry = entries.find((candidate) => candidate.id === id);
  if (!entry) return printUnknownId(id!, json);

  let absolutePath: string;
  try {
    absolutePath = getAbsoluteAssetPath(libraryDirectory, entry);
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
