import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  type BigIntStats,
} from 'node:fs';
import { link, unlink, open, mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  folderError,
  MAX_FOLDER_ORIGINAL_BYTES,
  type FolderAsset,
  type FolderAssetQuery,
  type FolderAssetSource,
  type FolderResult,
  type ProjectFolderHandle,
} from './project-folder-contract.js';
import {
  beginFolderOperation,
  folderAssetsPath,
  folderDatabase,
  resolveNonSymlinkRealPath,
  sameCanonicalRealPath,
  validateFolderPaths,
  withProjectFolderOperation,
} from './project-folder-store.js';

const HASH = /^[a-f0-9]{64}$/u;
const validText = (value: string): boolean =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0');

function validateHandle(handle: ProjectFolderHandle, write = false): FolderResult<true> {
  if (handle.closed) return folderError('closed', 'Project folder is closed');
  if (write && handle.mode !== 'write')
    return folderError('read-only', 'Project folder is read-only');
  try {
    validateFolderPaths(handle.root);
  } catch {
    return folderError('unsafe-path', 'Project folder path changed or is unsafe');
  }
  try {
    const rows = folderDatabase(handle)
      .prepare('SELECT version, project_id FROM joy_folder_metadata')
      .all() as { version: number; project_id: string }[];
    if (rows.length !== 1 || rows[0]?.version !== 1)
      return folderError('damaged', 'Invalid folder metadata');
    if (rows[0].project_id !== handle.projectId)
      return folderError('wrong-project', 'Project folder identity changed');
    return { ok: true, value: true };
  } catch {
    return folderError('damaged', 'Project database cannot be read');
  }
}

const validMediaMime = (kind: string, value: unknown): value is string =>
  typeof value === 'string' &&
  ((kind === 'lut' && value === 'application/x-cube') ||
    (kind === 'other' && ['font/ttf', 'font/otf', 'font/woff', 'font/woff2'].includes(value)) ||
    (value.length <= 255 &&
      /^(audio|video|image)\/[a-z0-9.+-]+$/u.test(value) &&
      value.startsWith(kind + '/')));

/** The optional subtype is additive metadata, not a path or identity migration.
 * Old v1 folders are read without modifying their asset index. */
function hasAssetMimeColumn(handle: ProjectFolderHandle): boolean {
  return (
    folderDatabase(handle).prepare('PRAGMA table_info(joy_folder_assets)').all() as {
      name: string;
    }[]
  ).some((column) => column.name === 'mime_type');
}
function readAsset(handle: ProjectFolderHandle, id: string): FolderAsset | undefined {
  const mimeColumn = hasAssetMimeColumn(handle);
  const row = folderDatabase(handle)
    .prepare(
      'SELECT asset_id, kind, display_name, sha256, bytes, relative_path' +
        (mimeColumn ? ', mime_type' : '') +
        ' FROM joy_folder_assets WHERE asset_id = ?',
    )
    .get(id) as
    | {
        asset_id: string;
        kind: string;
        display_name: string;
        sha256: string;
        bytes: number;
        relative_path: string;
        mime_type?: unknown;
      }
    | undefined;
  if (!row) return undefined;
  const mimeType = row.mime_type;
  if (mimeType !== undefined && mimeType !== null && !validMediaMime(row.kind, mimeType))
    throw new Error('Invalid admitted media subtype');
  return {
    id: row.asset_id,
    kind: row.kind,
    displayName: row.display_name,
    sha256: row.sha256,
    bytes: row.bytes,
    relativePath: row.relative_path,
    ...(typeof mimeType === 'string' ? { mimeType } : {}),
  };
}

async function digestFile(
  path: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path, signal === undefined ? {} : { signal })) {
    const data = chunk as Buffer;
    bytes += data.length;
    if (bytes > MAX_FOLDER_ORIGINAL_BYTES) throw new Error('Original exceeds maximum size');
    hash.update(data);
  }
  return { sha256: hash.digest('hex'), bytes };
}

async function resolveProjectFolderAsset(
  handle: ProjectFolderHandle,
  query: FolderAssetQuery,
  signal?: AbortSignal,
): Promise<FolderResult<FolderAsset & { path: string }>> {
  if (!query || !validText(query.id)) return folderError('invalid-input', 'Invalid asset ID');
  const valid = validateHandle(handle);
  if (!valid.ok) return valid;
  let asset: FolderAsset | undefined;
  try {
    asset = readAsset(handle, query.id);
  } catch {
    return folderError('damaged', 'Asset index cannot be read');
  }
  if (!asset) return folderError('missing', 'Asset is not registered in this project');
  if (
    !HASH.test(asset.sha256) ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes < 1 ||
    asset.bytes > MAX_FOLDER_ORIGINAL_BYTES ||
    asset.relativePath !== `assets/${asset.sha256}.bin`
  )
    return folderError('damaged', 'Asset index contains an invalid path or identity');
  if (
    (query.kind !== undefined && query.kind !== asset.kind) ||
    (query.sha256 !== undefined && query.sha256 !== asset.sha256) ||
    (query.bytes !== undefined && query.bytes !== asset.bytes) ||
    (query.mimeType !== undefined && query.mimeType !== asset.mimeType)
  )
    return folderError('changed', 'Asset identity differs from the requested asset');
  const path = join(folderAssetsPath(handle), asset.sha256 + '.bin');
  try {
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      !sameCanonicalRealPath(
        realpathSync.native(path),
        join(realpathSync.native(folderAssetsPath(handle)), basename(path)),
      )
    )
      return folderError('unsafe-path', 'Original is a link or outside the project');
    if (stat.size !== asset.bytes)
      return folderError('changed', 'Original size differs from its identity');
    const actual = await digestFile(path, signal);
    if (actual.bytes !== asset.bytes || actual.sha256 !== asset.sha256)
      return folderError('changed', 'Original contents differ from their identity');
    const live = validateHandle(handle);
    if (!live.ok) return live;
    return { ok: true, value: { ...asset, path } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return folderError('missing', 'Original is missing');
    return folderError('io', 'Original could not be read');
  }
}

async function importAsset(
  handle: ProjectFolderHandle,
  source: FolderAssetSource,
): Promise<FolderResult<FolderAsset>> {
  if (
    !source ||
    !validText(source.id) ||
    !validText(source.kind) ||
    !validText(source.displayName) ||
    !validText(source.path) ||
    (source.mimeType !== undefined && !validMediaMime(source.kind, source.mimeType)) ||
    (source.expectedSha256 !== undefined && !HASH.test(source.expectedSha256)) ||
    (source.expectedBytes !== undefined &&
      (!Number.isSafeInteger(source.expectedBytes) ||
        source.expectedBytes < 1 ||
        source.expectedBytes > MAX_FOLDER_ORIGINAL_BYTES))
  )
    return folderError('invalid-input', 'Invalid original identity');
  const valid = validateHandle(handle, true);
  if (!valid.ok) return valid;
  let temp = '';
  try {
    const info = lstatSync(source.path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink())
      return folderError('unsafe-path', 'Source is a link or alias');
    try {
      resolveNonSymlinkRealPath(source.path);
    } catch {
      return folderError('unsafe-path', 'Source is a link or alias');
    }
    if (info.size < 1n || info.size > BigInt(MAX_FOLDER_ORIGINAL_BYTES))
      return folderError('invalid-input', 'Original size is outside supported limits');
    const input = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      const opened = await input.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.dev !== info.dev ||
        opened.ino !== info.ino ||
        opened.size !== info.size
      )
        return folderError('changed', 'Source changed before reading');
      temp = join(folderAssetsPath(handle), '.import-' + randomUUID());
      const output = await open(temp, 'wx', 0o600);
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (;;) {
          const read = await input.read(buffer, 0, buffer.length, null);
          if (!read.bytesRead) break;
          bytes += read.bytesRead;
          if (bytes > MAX_FOLDER_ORIGINAL_BYTES)
            return folderError('changed', 'Source size changed while reading');
          hash.update(buffer.subarray(0, read.bytesRead));
          for (let offset = 0; offset < read.bytesRead;) {
            const written = await output.write(buffer, offset, read.bytesRead - offset, null);
            if (!written.bytesWritten) throw new Error('Short write');
            offset += written.bytesWritten;
          }
        }
        await output.sync();
      } finally {
        await output.close();
      }
      const after = await input.stat({ bigint: true });
      const pathAfter = lstatSync(source.path, { bigint: true });
      if (
        BigInt(bytes) !== opened.size ||
        after.dev !== opened.dev ||
        after.ino !== opened.ino ||
        after.size !== opened.size ||
        after.mtimeNs !== opened.mtimeNs ||
        after.ctimeNs !== opened.ctimeNs ||
        pathAfter.dev !== opened.dev ||
        pathAfter.ino !== opened.ino ||
        pathAfter.isSymbolicLink()
      )
        return folderError('changed', 'Source changed while reading');
    } finally {
      await input.close();
    }
    const sha256 = hash.digest('hex');
    if (
      bytes < 1 ||
      (source.expectedBytes !== undefined && bytes !== source.expectedBytes) ||
      (source.expectedSha256 !== undefined && sha256 !== source.expectedSha256)
    )
      return folderError('changed', 'Source contents differ from the expected identity');
    const live = validateHandle(handle, true);
    if (!live.ok) return live;
    const existing = readAsset(handle, source.id);
    if (
      existing &&
      (!HASH.test(existing.sha256) || existing.relativePath !== `assets/${existing.sha256}.bin`)
    )
      return folderError('damaged', 'Asset index has an invalid relative path');
    if (
      existing &&
      (existing.kind !== source.kind ||
        existing.sha256 !== sha256 ||
        existing.bytes !== bytes ||
        (source.mimeType !== undefined &&
          (existing.mimeType !== source.mimeType || existing.displayName !== source.displayName)))
    )
      return folderError(
        'changed',
        'Asset ID already belongs to different content or admitted media metadata',
      );
    // Upgrade metadata only on an explicit verified subtype import, under the
    // existing write operation. A missing subtype on an existing ID is not
    // silently backfilled from a caller's retry claim.
    if (source.mimeType !== undefined && !hasAssetMimeColumn(handle))
      folderDatabase(handle).exec('ALTER TABLE joy_folder_assets ADD COLUMN mime_type TEXT');
    const destination = join(folderAssetsPath(handle), sha256 + '.bin');
    try {
      await link(temp, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      const destInfo = lstatSync(destination);
      if (
        !destInfo.isFile() ||
        destInfo.isSymbolicLink() ||
        !sameCanonicalRealPath(
          realpathSync.native(destination),
          join(realpathSync.native(folderAssetsPath(handle)), basename(destination)),
        )
      )
        return folderError('unsafe-path', 'Existing original is not a safe file');
      const actual = await digestFile(destination);
      if (actual.bytes !== bytes || actual.sha256 !== sha256)
        return folderError('changed', 'Existing original is corrupt');
    }
    if (process.platform === 'linux') {
      const directory = await open(
        folderAssetsPath(handle),
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
    const final = validateHandle(handle, true);
    if (!final.ok) return final;
    const asset: FolderAsset = existing ?? {
      id: source.id,
      kind: source.kind,
      displayName: source.displayName,
      sha256,
      bytes,
      relativePath: `assets/${sha256}.bin`,
      ...(source.mimeType === undefined ? {} : { mimeType: source.mimeType }),
    };
    if (hasAssetMimeColumn(handle))
      folderDatabase(handle)
        .prepare(
          'INSERT OR IGNORE INTO joy_folder_assets (asset_id,kind,display_name,sha256,bytes,relative_path,mime_type) VALUES (?,?,?,?,?,?,?)',
        )
        .run(
          asset.id,
          asset.kind,
          asset.displayName,
          asset.sha256,
          asset.bytes,
          asset.relativePath,
          asset.mimeType ?? null,
        );
    else
      folderDatabase(handle)
        .prepare(
          'INSERT OR IGNORE INTO joy_folder_assets (asset_id,kind,display_name,sha256,bytes,relative_path) VALUES (?,?,?,?,?,?)',
        )
        .run(
          asset.id,
          asset.kind,
          asset.displayName,
          asset.sha256,
          asset.bytes,
          asset.relativePath,
        );
    const published = readAsset(handle, source.id);
    if (
      !published ||
      published.kind !== asset.kind ||
      published.sha256 !== asset.sha256 ||
      published.bytes !== asset.bytes ||
      (source.mimeType !== undefined &&
        (published.mimeType !== source.mimeType || published.displayName !== source.displayName))
    )
      return folderError(
        'changed',
        'Asset ID was concurrently registered for different content or admitted media metadata',
      );
    return { ok: true, value: published };
  } catch (error) {
    return folderError(
      (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'io',
      'Original import failed; check the source, project access and free space',
    );
  } finally {
    // A failed cleanup leaves a uniquely named, non-authoritative stage; retries never adopt it.
    if (temp) {
      try {
        await unlink(temp);
      } catch {
        /* retain the original diagnostic */
      }
    }
  }
}

export interface FolderSourceWitness {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly birthtimeNs: bigint;
}
/** A service-owned, verified private copy, held until its consumer is finished. */
export interface MaterializedFolderAsset {
  readonly asset: FolderAsset;
  readonly sourceWitness?: FolderSourceWitness;
  readonly path: string;
  dispose(): Promise<void>;
}
export async function importProjectFolderAsset(
  handle: ProjectFolderHandle,
  source: FolderAssetSource,
): Promise<FolderResult<FolderAsset>> {
  const operation = await withProjectFolderOperation(handle, handle.projectId, true, () =>
    importAsset(handle, source),
  );
  return operation.ok ? operation.value : operation;
}
// Between exclusive creation and registration, the private scratch root
// may contain an empty copy. Never remove other contents on this path.
function removeUnregisteredCopy(directory: string, parent: BigIntStats, leaf?: BigIntStats): void {
  const same = (a: BigIntStats, b: BigIntStats) =>
    a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
  const ownsDirectory = () => {
    const named = lstatSync(directory, { bigint: true });
    return parent.isDirectory() && named.isDirectory() && same(parent, named);
  };
  if (!ownsDirectory()) return;
  try {
    if (leaf?.isFile() && leaf.size === 0n && leaf.nlink === 1n) {
      const target = join(directory, 'original.bin');
      const named = lstatSync(target, { bigint: true });
      if (
        named.isFile() &&
        named.size === 0n &&
        named.nlink === 1n &&
        same(leaf, named) &&
        ownsDirectory()
      )
        unlinkSync(target);
    }
  } finally {
    if (ownsDirectory()) rmdirSync(directory);
  }
}

export async function materializeProjectFolderAsset(
  handle: ProjectFolderHandle,
  query: FolderAssetQuery,
  scratchRoot: string,
  signal?: AbortSignal,
  options?: {
    readonly detachVerifiedCopy?: true;
    /** A terminable worker can journal its exclusive scratch file before
     * writing the first byte and take responsibility for verified disposal. */
    readonly onCopyCreated?: (
      path: string,
      fd: number,
      asset: FolderAsset,
    ) => {
      verified(): void;
      dispose(): void;
    };
  },
): Promise<FolderResult<MaterializedFolderAsset>> {
  const operation = beginFolderOperation(handle);
  if (!operation.ok) return operation;
  let release = true;
  let directory = '';
  let createdDirectory: BigIntStats | undefined;
  let createdLeaf: BigIntStats | undefined;
  let scratch: { verified(): void; dispose(): void } | undefined;
  try {
    if (!scratchRoot) return folderError('unsafe-path', 'Private scratch root is unsafe');
    let canonicalScratchRoot: string;
    try {
      canonicalScratchRoot = resolveNonSymlinkRealPath(scratchRoot);
    } catch {
      return folderError('unsafe-path', 'Private scratch root is unsafe');
    }
    signal?.throwIfAborted();
    const located = await resolveProjectFolderAsset(handle, query, signal);
    if (!located.ok) return located;
    signal?.throwIfAborted();
    const { path: original, ...asset } = located.value;
    const before = lstatSync(original);
    if (!before.isFile() || before.isSymbolicLink())
      return folderError('unsafe-path', 'Original is unsafe');
    const input = await open(original, 'r');
    try {
      const opened = await input.stat();
      const witnessStart = await input.stat({ bigint: true });
      let sourceWitness: FolderSourceWitness | undefined;
      if (
        !opened.isFile() ||
        opened.dev !== before.dev ||
        opened.ino !== before.ino ||
        opened.size !== asset.bytes
      )
        return folderError('changed', 'Original changed before reading');
      directory = await mkdtemp(join(canonicalScratchRoot, 'joy-verified-'));
      if (options?.onCopyCreated) createdDirectory = lstatSync(directory, { bigint: true });
      const target = join(directory, 'original.bin');
      const output = await open(target, 'wx', 0o600);
      try {
        if (options?.onCopyCreated) {
          createdLeaf = fstatSync(output.fd, { bigint: true });
          scratch = options.onCopyCreated(target, output.fd, asset);
        }
        const hash = createHash('sha256');
        let bytes = 0;
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (;;) {
          signal?.throwIfAborted();
          const read = await input.read(buffer, 0, buffer.length, null);
          if (read.bytesRead === 0) break;
          bytes += read.bytesRead;
          if (bytes > asset.bytes) return folderError('changed', 'Original changed size');
          hash.update(buffer.subarray(0, read.bytesRead));
          let offset = 0;
          while (offset < read.bytesRead) {
            signal?.throwIfAborted();
            const written = await output.write(buffer, offset, read.bytesRead - offset, null);
            if (written.bytesWritten === 0) throw new Error('Short write');
            offset += written.bytesWritten;
          }
        }
        signal?.throwIfAborted();
        await output.sync();
        signal?.throwIfAborted();
        const after = await input.stat();
        if (
          bytes !== asset.bytes ||
          hash.digest('hex') !== asset.sha256 ||
          after.size !== opened.size ||
          after.dev !== opened.dev ||
          after.ino !== opened.ino
        )
          return folderError('changed', 'Original changed while reading');
        try {
          const end = await input.stat({ bigint: true });
          const named = lstatSync(original, { bigint: true });
          const same = (a: typeof witnessStart, b: typeof witnessStart) =>
            a.dev === b.dev &&
            a.ino === b.ino &&
            a.size === b.size &&
            a.mtimeNs === b.mtimeNs &&
            a.ctimeNs === b.ctimeNs &&
            a.birthtimeNs === b.birthtimeNs;
          if (
            witnessStart.ino !== 0n &&
            end.isFile() &&
            named.isFile() &&
            !named.isSymbolicLink() &&
            same(witnessStart, end) &&
            same(end, named)
          )
            sourceWitness = {
              path: original,
              dev: end.dev,
              ino: end.ino,
              size: end.size,
              mtimeNs: end.mtimeNs,
              ctimeNs: end.ctimeNs,
              birthtimeNs: end.birthtimeNs,
            };
        } catch {
          /* The verified copy is still valid for export. */
        }
      } finally {
        await output.close();
      }
      const check = await digestFile(target, signal);
      signal?.throwIfAborted();
      if (check.bytes !== asset.bytes || check.sha256 !== asset.sha256)
        return folderError('changed', 'Verified copy did not match original identity');
      scratch?.verified();
      await input.close();
      const current = beginFolderOperation(handle);
      if (!current.ok) return current;
      current.value();
      const ownedDirectory = directory;
      directory = '';
      let disposed = false;
      // A detached private copy does not keep the project open. Its consumer
      // must independently authorize every access and still dispose the copy.
      const detached = options?.detachVerifiedCopy === true;
      release = detached;
      return {
        ok: true,
        value: {
          asset,
          path: target,
          ...(sourceWitness === undefined ? {} : { sourceWitness }),
          async dispose() {
            if (disposed) return;
            disposed = true;
            try {
              if (scratch) scratch.dispose();
              else
                await rm(ownedDirectory, {
                  recursive: true,
                  force: true,
                  ...(detached ? { maxRetries: 3, retryDelay: 100 } : {}),
                });
            } finally {
              if (!detached) operation.value();
            }
          },
        },
      };
    } finally {
      await input.close();
    }
  } catch {
    return folderError('io', 'Could not create verified media copy');
  } finally {
    if (directory) {
      try {
        if (scratch) scratch.dispose();
        else if (options?.onCopyCreated) {
          if (createdDirectory) removeUnregisteredCopy(directory, createdDirectory, createdLeaf);
        } else await rm(directory, { recursive: true, force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
    if (release) operation.value();
  }
}
