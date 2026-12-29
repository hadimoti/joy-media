import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Simple zero-dependency bounded concurrency runner so metadata/copy sweeps saturate NVMe
 * without hitting Windows EMFILE descriptor limits on 10,000+ file trees.
 */
export function createConcurrencyLimiter(limit = 32) {
  let active = 0;
  /** @type {Array<() => void>} */
  const queue = [];

  const next = () => {
    active -= 1;
    const wake = queue.shift();
    if (wake !== undefined) wake();
  };

  /**
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  return async function runLimited(task) {
    if (active >= limit) {
      await new Promise((resolveWake) => {
        queue.push(resolveWake);
      });
    }
    active += 1;
    try {
      return await task();
    } finally {
      next();
    }
  };
}

/**
 * Compares two `fs.Stats` records using byte size and microsecond-precision `mtimeMs`
 * (`utimes(path, atimeMs / 1000, mtimeMs / 1000)` preserves <1 us precision on NTFS/ext4/APFS).
 */
export function isSameFileStat(srcStat, destStat) {
  if (!destStat || !destStat.isFile() || destStat.isSymbolicLink()) return false;
  if (srcStat.size !== destStat.size) return false;
  return Math.abs(srcStat.mtimeMs - destStat.mtimeMs) < 0.01;
}

async function safeLstat(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Writes `buffer` to `destPath` only when `destPath` is missing, is not a regular non-symlink
 * file, or differs in byte contents — preserving `mtimeMs` on no-op builds.
 */
export async function writeBufferIfChanged(destPath, buffer) {
  const destInfo = await safeLstat(destPath);
  if (destInfo !== undefined) {
    if (destInfo.isSymbolicLink() || !destInfo.isFile()) {
      await rm(destPath, { recursive: true, force: true });
    } else if (destInfo.size === buffer.byteLength) {
      const existing = await readFile(destPath);
      if (existing.equals(buffer)) {
        return { written: false, bytes: 0 };
      }
    }
  }
  await mkdir(dirname(destPath), { recursive: true });
  await writeFile(destPath, buffer);
  return { written: true, bytes: buffer.byteLength };
}

/** UTF-8 convenience wrapper around `writeBufferIfChanged`. */
export async function writeTextFileIfChanged(destPath, text) {
  return writeBufferIfChanged(destPath, Buffer.from(text, 'utf8'));
}

/**
 * Incrementally copies a single file `srcPath` -> `destPath` when missing or changed,
 * preserving source timestamps so subsequent runs short-circuit via `isSameFileStat`.
 */
export async function syncFileIncremental(srcPath, destPath, options = {}) {
  const dereference = options.dereference === true;
  const srcLinkStat = await lstat(srcPath);
  if (srcLinkStat.isSymbolicLink() && !dereference) {
    throw new Error(`Refusing symbolic link during incremental file sync: ${srcPath}`);
  }
  const srcStat = dereference && srcLinkStat.isSymbolicLink() ? await stat(srcPath) : srcLinkStat;
  if (!srcStat.isFile()) {
    throw new Error(`Expected regular file source for incremental sync: ${srcPath}`);
  }

  const destStat = await safeLstat(destPath);
  if (destStat !== undefined) {
    if (destStat.isSymbolicLink() || !destStat.isFile()) {
      await rm(destPath, { recursive: true, force: true });
    } else if (isSameFileStat(srcStat, destStat)) {
      return { copiedFiles: 0, skippedFiles: 1, removedEntries: 0, copiedBytes: 0 };
    }
  }

  await mkdir(dirname(destPath), { recursive: true });
  await copyFile(srcPath, destPath);
  await utimes(destPath, srcStat.atimeMs / 1000, srcStat.mtimeMs / 1000);
  return { copiedFiles: 1, skippedFiles: 0, removedEntries: 0, copiedBytes: srcStat.size };
}

/**
 * Removes any direct child entries of `dirPath` whose names are not present in `keepNames`.
 */
export async function pruneDirectoryChildren(dirPath, keepNames) {
  if (!existsSync(dirPath)) return 0;
  const dirInfo = await safeLstat(dirPath);
  if (!dirInfo) return 0;
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    await rm(dirPath, { recursive: true, force: true });
    return 1;
  }
  const keep = keepNames instanceof Set ? keepNames : new Set(keepNames);
  let removed = 0;
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    if (keep.has(entry.name)) continue;
    await rm(join(dirPath, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/**
 * Incrementally mirrors `srcDir` -> `destDir` using `(size, mtimeMs)` delta checks and
 * prunes stale destination entries not present in `srcDir` (or excluded by `filter`).
 *
 * - Never traverses symbolic links at `destDir` (unlinks any symlinked destination entry).
 * - Refuses symbolic links in `srcDir` unless `dereference: true` (used for `.pnpm` packages).
 * - Skips creating empty subdirectories whose children are completely excluded by `filter`.
 */
export async function syncDirectoryIncremental(srcDir, destDir, options = {}) {
  const resolvedSrc = resolve(srcDir);
  const resolvedDest = resolve(destDir);
  const dereference = options.dereference === true;
  const filter = typeof options.filter === 'function' ? options.filter : undefined;
  const preserveRelativePaths =
    options.preserveRelativePaths instanceof Set
      ? options.preserveRelativePaths
      : new Set(options.preserveRelativePaths ?? []);
  const runLimited = options.limiter ?? createConcurrencyLimiter(options.concurrency ?? 32);

  const preservedAncestors = new Set();
  for (const relPath of preserveRelativePaths) {
    const normalized = String(relPath).replaceAll('\\', '/');
    const parts = normalized.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i += 1) {
      preservedAncestors.add(parts.slice(0, i).join('/'));
    }
  }

  const rootLinkStat = await lstat(resolvedSrc);
  if (rootLinkStat.isSymbolicLink() && !dereference) {
    throw new Error(`Refusing symbolic link source directory: ${resolvedSrc}`);
  }
  const rootStat =
    dereference && rootLinkStat.isSymbolicLink() ? await stat(resolvedSrc) : rootLinkStat;
  if (!rootStat.isDirectory()) {
    throw new Error(`Source path is not a directory: ${resolvedSrc}`);
  }

  const metrics = {
    copiedFiles: 0,
    skippedFiles: 0,
    removedEntries: 0,
    copiedBytes: 0,
  };

  async function syncSubtree(currentSrc, currentDest, relPrefix) {
    if (filter && !filter(currentSrc)) {
      const existingDest = await safeLstat(currentDest);
      if (
        existingDest &&
        !preserveRelativePaths.has(relPrefix) &&
        !preservedAncestors.has(relPrefix)
      ) {
        await rm(currentDest, { recursive: true, force: true });
        metrics.removedEntries += 1;
      }
      return false;
    }

    const srcEntries = await readdir(currentSrc, { withFileTypes: true });
    /** @type {Array<{ name: string, rel: string, srcPath: string, destPath: string, isDir: boolean, srcStat?: import('node:fs').Stats }>} */
    const activeEntries = [];

    for (const entry of srcEntries) {
      const childSrc = join(currentSrc, entry.name);
      if (filter && !filter(childSrc)) continue;

      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const childDest = join(currentDest, entry.name);

      if (entry.isSymbolicLink()) {
        if (!dereference) {
          throw new Error(`Refusing symbolic link during incremental directory sync: ${childSrc}`);
        }
        const targetStat = await stat(childSrc);
        if (targetStat.isDirectory()) {
          activeEntries.push({
            name: entry.name,
            rel: childRel,
            srcPath: childSrc,
            destPath: childDest,
            isDir: true,
          });
        } else if (targetStat.isFile()) {
          activeEntries.push({
            name: entry.name,
            rel: childRel,
            srcPath: childSrc,
            destPath: childDest,
            isDir: false,
            srcStat: targetStat,
          });
        }
      } else if (entry.isDirectory()) {
        activeEntries.push({
          name: entry.name,
          rel: childRel,
          srcPath: childSrc,
          destPath: childDest,
          isDir: true,
        });
      } else if (entry.isFile()) {
        activeEntries.push({
          name: entry.name,
          rel: childRel,
          srcPath: childSrc,
          destPath: childDest,
          isDir: false,
        });
      }
    }

    const destDirInfo = await safeLstat(currentDest);
    let destExistedAsDir = false;
    if (destDirInfo !== undefined) {
      if (destDirInfo.isSymbolicLink() || !destDirInfo.isDirectory()) {
        await rm(currentDest, { recursive: true, force: true });
        metrics.removedEntries += 1;
      } else {
        destExistedAsDir = true;
      }
    }

    const fileEntries = activeEntries.filter((item) => !item.isDir);
    const dirEntries = activeEntries.filter((item) => item.isDir);

    if (fileEntries.length === 0 && dirEntries.length === 0 && relPrefix !== '') {
      if (
        destExistedAsDir &&
        !preserveRelativePaths.has(relPrefix) &&
        !preservedAncestors.has(relPrefix)
      ) {
        await rm(currentDest, { recursive: true, force: true });
        metrics.removedEntries += 1;
      }
      return false;
    }

    if (!destExistedAsDir && (relPrefix === '' || fileEntries.length > 0)) {
      await mkdir(currentDest, { recursive: true });
      destExistedAsDir = true;
    }

    const keptNames = new Set(fileEntries.map((item) => item.name));

    await Promise.all([
      ...fileEntries.map((item) =>
        runLimited(async () => {
          const srcStat = item.srcStat ?? (await lstat(item.srcPath));
          const destStat = await safeLstat(item.destPath);
          if (destStat !== undefined) {
            if (destStat.isSymbolicLink() || !destStat.isFile()) {
              await rm(item.destPath, { recursive: true, force: true });
              metrics.removedEntries += 1;
            } else if (isSameFileStat(srcStat, destStat)) {
              metrics.skippedFiles += 1;
              return;
            }
          }
          await copyFile(item.srcPath, item.destPath);
          await utimes(item.destPath, srcStat.atimeMs / 1000, srcStat.mtimeMs / 1000);
          metrics.copiedFiles += 1;
          metrics.copiedBytes += srcStat.size;
        }),
      ),
      ...dirEntries.map(async (item) => {
        const hadContent = await syncSubtree(item.srcPath, item.destPath, item.rel);
        if (hadContent || preserveRelativePaths.has(item.rel) || preservedAncestors.has(item.rel)) {
          keptNames.add(item.name);
        }
      }),
    ]);

    const refreshedDestInfo = await safeLstat(currentDest);
    if (
      refreshedDestInfo &&
      refreshedDestInfo.isDirectory() &&
      !refreshedDestInfo.isSymbolicLink()
    ) {
      for (const existing of await readdir(currentDest, { withFileTypes: true })) {
        if (keptNames.has(existing.name)) continue;
        const childRel = relPrefix ? `${relPrefix}/${existing.name}` : existing.name;
        if (preserveRelativePaths.has(childRel) || preservedAncestors.has(childRel)) {
          keptNames.add(existing.name);
          continue;
        }
        await rm(join(currentDest, existing.name), { recursive: true, force: true });
        metrics.removedEntries += 1;
      }

      if (relPrefix !== '' && keptNames.size === 0) {
        await rm(currentDest, { recursive: true, force: true });
        return false;
      }
      return true;
    }

    return keptNames.size > 0;
  }

  await syncSubtree(resolvedSrc, resolvedDest, '');
  return metrics;
}
