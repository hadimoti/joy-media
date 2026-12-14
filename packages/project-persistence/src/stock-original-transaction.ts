import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  constants,
  writeSync,
  type BigIntStats,
  linkSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureProjectFolderBinding } from './project-folder-store.js';
import type { ProjectFolderHandle } from './project-folder-contract.js';
import type { ProjectHeadCommitRequest, SqliteProjectHeadStore } from './project-head-store.js';

// Desktop and CLI use this namespace for independently random proposal IDs.
export const STOCK_FOLDER_ID = /^folder-import-570caa11[a-f0-9]{24}$/u;
export interface PendingStockOriginal {
  readonly request: {
    readonly expectedRevision: string;
    readonly assetId: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly mediaKind: 'audio' | 'video' | 'image' | 'lut';
    readonly mimeType: string;
    readonly displayName: string;
  };
  readonly path: string;
  readonly root: string;
}

function sameFileVersion(a: BigIntStats, b: BigIntStats) {
  return (
    a.isFile() &&
    b.isFile() &&
    a.ino !== 0n &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function assertNamedVersion(path: string, witness: BigIntStats) {
  if (realpathSync(path) !== path || !sameFileVersion(witness, lstatSync(path, { bigint: true })))
    throw new Error('Stock source changed');
}

function verifyFile(path: string, bytes: number, sha256: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    realpathSync(path) !== path ||
    stat.size !== BigInt(bytes)
  )
    throw new Error('Unverified stock original');
  const fd = openSync(path, 'r');
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!sameFileVersion(stat, before)) throw new Error('Stock source changed');
    const hash = createHash('sha256');
    const block = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while (read < bytes) {
      const size = readSync(fd, block, 0, Math.min(bytes - read, block.length), null);
      if (!size) throw new Error('Stock source truncated');
      read += size;
      hash.update(block.subarray(0, size));
    }
    const after = fstatSync(fd, { bigint: true });
    if (!sameFileVersion(before, after) || hash.digest('hex') !== sha256)
      throw new Error('Stock source changed');
    assertNamedVersion(path, after);
    return after;
  } finally {
    closeSync(fd);
  }
}

// The journal lives in the trusted profile, outside both the supplied project
// and the head transaction that rolls back on process exit. Never infer ownership
// from a filename in an opened project.
function leaseIdentity(handle: ProjectFolderHandle) {
  const binding = captureProjectFolderBinding(handle);
  if (handle.mode !== 'write' || !binding.ok) throw new Error('Stock folder lease unavailable');
  return JSON.stringify([handle.projectId, binding.value]);
}

function fileIdentity(stat: BigIntStats) {
  if (!stat.isFile() || stat.ino === 0n || stat.birthtimeNs === 0n) return undefined;
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function forgetPart(db: DatabaseSync, lease: string, name: string) {
  db.prepare('DELETE FROM joy_stock_parts WHERE lease=? AND name=?').run(lease, name);
}

/** Called only on first attachment of a writable worker session. A second
 * worker cannot enter while an in-progress copy holds the folder write lease. */
export function recoverStockParts(handle: ProjectFolderHandle, catalogPath: string) {
  const lease = leaseIdentity(handle);
  const directory = join(handle.root, 'assets');
  const db = new DatabaseSync(catalogPath, { timeout: 1000 });
  try {
    if (
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='joy_stock_parts'").get()
    )
      return;
    const records = db
      .prepare('SELECT name,identity,sha256 FROM joy_stock_parts WHERE lease=?')
      .all(lease);
    for (const { name, identity, sha256 } of records) {
      if (
        typeof name !== 'string' ||
        !/^\.joy-stock-[a-f0-9]{32}\.part$/u.test(name) ||
        typeof identity !== 'string' ||
        typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(sha256)
      )
        continue;
      try {
        const path = join(directory, name);
        const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (!info) {
          forgetPart(db, lease, name);
          continue;
        }
        if (fileIdentity(info) !== identity || realpathSync(path) !== path) continue;
        // A crash between link and unlink leaves two names for one inode.
        // Remove the private name only if the other link is the canonical file.
        if (info.nlink !== 1n) {
          const original = join(directory, sha256 + '.bin');
          if (
            info.nlink !== 2n ||
            fileIdentity(lstatSync(original, { bigint: true })) !== identity ||
            realpathSync(original) !== original
          )
            continue;
        }
        if (
          leaseIdentity(handle) !== lease ||
          fileIdentity(lstatSync(path, { bigint: true })) !== identity
        )
          continue;
        unlinkSync(path);
        syncDirectory(directory);
        forgetPart(db, lease, name);
      } catch {
        /* Retain uncertain or busy files and retry next writable open. */
      }
    }
  } finally {
    db.close();
  }
}

function copyIntoPart(path: string, fd: number, bytes: number) {
  const input = openSync(path, 'r');
  try {
    const block = Buffer.allocUnsafe(1024 * 1024);
    let remaining = bytes;
    while (remaining > 0) {
      const size = readSync(input, block, 0, Math.min(block.length, remaining), null);
      if (!size) throw new Error('Stock source truncated');
      for (let offset = 0; offset < size;) {
        const written = writeSync(fd, block, offset, size - offset);
        if (!written) throw new Error('Stock copy interrupted');
        offset += written;
      }
      remaining -= size;
    }
  } finally {
    closeSync(input);
  }
}

// Publish complete files only. A crash before link leaves a journaled
// private part. A crash after link leaves a complete, reusable original.
// Never remove, truncate or replace an existing destination during retry.
function publishOriginal(
  handle: ProjectFolderHandle,
  catalogPath: string,
  directory: string,
  target: string,
  path: string,
  bytes: number,
  sha256: string,
  created: Map<string, { dev: bigint; ino: bigint }>,
) {
  const name = '.joy-stock-' + randomBytes(16).toString('hex') + '.part';
  const part = join(directory, name);
  const lease = leaseIdentity(handle);
  const journal = new DatabaseSync(catalogPath, { timeout: 1000 });
  try {
    journal.exec(
      'CREATE TABLE IF NOT EXISTS joy_stock_parts(lease TEXT NOT NULL,name TEXT NOT NULL,identity TEXT NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(lease,name))',
    );
    const fd = openSync(part, 'wx+', 0o600);
    let identity: string | undefined;
    try {
      const stat = fstatSync(fd, { bigint: true });
      identity = fileIdentity(stat);
      if (!identity || stat.nlink !== 1n) throw new Error('Stock staging file changed');
      journal
        .prepare('INSERT INTO joy_stock_parts(lease,name,identity,sha256) VALUES (?,?,?,?)')
        .run(lease, name, identity, sha256);
      copyIntoPart(path, fd, bytes);
      verifyFile(part, bytes, sha256);
      if (
        leaseIdentity(handle) !== lease ||
        fileIdentity(lstatSync(part, { bigint: true })) !== identity
      )
        throw new Error('Stock staging file changed');
      fsyncSync(fd);
      try {
        linkSync(part, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
        throw error;
      }
      created.set(target, { dev: stat.dev, ino: stat.ino });
      // Flush the new link through the open file handle on Windows, where
      // Node cannot open a directory for fsync.
      if (process.platform === 'win32') fsyncSync(fd);
    } finally {
      closeSync(fd);
      if (
        identity &&
        leaseIdentity(handle) === lease &&
        fileIdentity(lstatSync(part, { bigint: true })) === identity &&
        realpathSync(part) === part
      ) {
        unlinkSync(part);
        syncDirectory(directory);
        forgetPart(journal, lease, name);
      }
    }
  } finally {
    journal.close();
  }
}

function syncDirectory(directory: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Only a successful head CAS may admit the verified private copies. All rows
// and the receipt share the same transaction. Never unlink an existing blob.
export function commitWithStockOriginals(
  handle: ProjectFolderHandle,
  heads: SqliteProjectHeadStore,
  request: ProjectHeadCommitRequest,
  withUndo: boolean,
  pending: ReadonlyMap<string, PendingStockOriginal>,
  catalogPath: string,
  admitCommit?: () => void,
) {
  const created = new Map<string, { dev: bigint; ino: bigint }>();
  let owner: { db: DatabaseSync; dev: bigint; ino: bigint } | undefined;
  const admit = (db: DatabaseSync) => {
    const directory = join(handle.root, 'assets');
    const fresh: PendingStockOriginal[] = [];
    for (const [id, asset] of Object.entries(request.bundle.visual.assets)) {
      if (!STOCK_FOLDER_ID.test(id)) continue;
      const row = db
        .prepare('SELECT sha256,bytes,kind FROM joy_folder_assets WHERE asset_id=?')
        .get(id);
      if (row) {
        if (row.sha256 !== asset.sha256 || row.bytes !== asset.bytes || row.kind !== asset.kind)
          throw new Error('Stock identity conflict');
        continue;
      }
      const item = pending.get(id);
      if (
        !item ||
        item.root !== handle.root ||
        item.request.expectedRevision !== request.expectedRevision ||
        item.request.assetId !== asset.id ||
        item.request.sha256 !== asset.sha256 ||
        item.request.bytes !== asset.bytes ||
        item.request.mediaKind !== asset.kind ||
        item.request.mimeType !== asset.descriptor?.mimeType ||
        item.request.displayName !== asset.displayName
      )
        throw new Error('Missing approved stock original');
      fresh.push(item);
    }
    if (!fresh.length) return;
    const directoryStat = lstatSync(directory, { bigint: true });
    owner = { db, dev: directoryStat.dev, ino: directoryStat.ino };
    if (realpathSync(directory) !== directory || lstatSync(directory).isSymbolicLink())
      throw new Error('Unsafe stock folder');
    if (
      !db
        .prepare('PRAGMA table_info(joy_folder_assets)')
        .all()
        .some((col) => col.name === 'mime_type')
    )
      db.exec('ALTER TABLE joy_folder_assets ADD COLUMN mime_type TEXT');
    const insert = db.prepare(
      'INSERT INTO joy_folder_assets (asset_id,kind,display_name,sha256,bytes,relative_path,mime_type) VALUES (?,?,?,?,?,?,?)',
    );
    const admitted = new Map<string, BigIntStats>();
    for (const { path, request: source } of fresh) {
      const target = join(directory, source.sha256 + '.bin');
      verifyFile(path, source.bytes, source.sha256);
      const shared = db
        .prepare('SELECT 1 FROM joy_folder_assets WHERE sha256=? LIMIT 1')
        .get(source.sha256);
      // A completed link may outlive its uncommitted index row. Revalidate it
      // in place, even when there is no space left for another private copy.
      if (!shared && !lstatSync(target, { throwIfNoEntry: false })) {
        publishOriginal(
          handle,
          catalogPath,
          directory,
          target,
          path,
          source.bytes,
          source.sha256,
          created,
        );
      }
      const witness = verifyFile(target, source.bytes, source.sha256);
      const earlier = admitted.get(target);
      if (earlier && !sameFileVersion(earlier, witness)) throw new Error('Stock source changed');
      admitted.set(target, witness);
      insert.run(
        source.assetId,
        source.mediaKind,
        source.displayName,
        source.sha256,
        source.bytes,
        'assets/' + source.sha256 + '.bin',
        source.mimeType,
      );
    }
    syncDirectory(directory);
    // This hook returns directly to SQLite COMMIT. A later copy or index
    // insert may have raced an earlier verified name, including a reused blob.
    for (const [target, witness] of admitted) assertNamedVersion(target, witness);
  };
  try {
    return withUndo
      ? heads.commitWithUndo(request, undefined, undefined, (db) => {
          admit(db);
          admitCommit?.();
        })
      : heads.commit(request, admit);
  } catch (error) {
    for (const [target, owned] of created) {
      try {
        // The folder write lease excludes another owner. Retain bytes on
        // unconfirmed rollback or any other reference to the same digest.
        const directory = lstatSync(join(handle.root, 'assets'), { bigint: true });
        if (
          !owner ||
          owner.dev !== directory.dev ||
          owner.ino !== directory.ino ||
          owner.db.isTransaction ||
          owner.db
            .prepare('SELECT 1 FROM joy_folder_assets WHERE sha256=? LIMIT 1')
            .get(target.slice(-68, -4))
        )
          continue;
        const stat = lstatSync(target, { bigint: true });
        if (
          owned.ino !== 0n &&
          owned.ino === stat.ino &&
          owned.dev === stat.dev &&
          stat.isFile() &&
          stat.nlink === 1n &&
          realpathSync(target) === target
        ) {
          unlinkSync(target);
          syncDirectory(join(handle.root, 'assets'));
        }
      } catch {
        /* Keep the original error and retain uncertain files for recovery. */
      }
    }
    throw error;
  }
}
