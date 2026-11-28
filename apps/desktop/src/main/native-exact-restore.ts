import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveNativeProjectOriginal } from '@joy-media/project-persistence/desktop';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';

type Result = { readonly ok: boolean; readonly data?: unknown; readonly error?: string };
type Request = { projectId: string; expectedRevision: string; assetId: string; bytes: number };
type Upload = {
  path: string;
  fd: number;
  written: number;
  finishing: boolean;
  directoryDevice: number;
  directoryInode: number;
};

/** A bounded, project-head-fenced restore of an already registered native original. */
export function createNativeExactRestore(
  databasePath: string,
  readHead: (id: string) => ProjectHead | undefined,
) {
  const uploads = new Map<string, Upload>();
  const directory = join(dirname(databasePath), 'media', 'originals');
  const failure = (): Result => ({ ok: false, error: 'The original could not be restored safely' });
  const parse = (value: unknown): Request | undefined => {
    if (typeof value !== 'object' || value === null) return undefined;
    const p = value as Record<string, unknown>;
    if (
      typeof p.projectId !== 'string' ||
      p.projectId.length < 1 ||
      p.projectId.length > 256 ||
      typeof p.expectedRevision !== 'string' ||
      p.expectedRevision.length < 1 ||
      p.expectedRevision.length > 256 ||
      typeof p.assetId !== 'string' ||
      p.assetId.length < 1 ||
      p.assetId.length > 128 ||
      !Number.isSafeInteger(p.bytes) ||
      (p.bytes as number) < 0
    )
      return undefined;
    return p as Request;
  };
  const key = (r: Request) => JSON.stringify([r.projectId, r.expectedRevision, r.assetId, r.bytes]);
  const clean = (id: string) => {
    const upload = uploads.get(id);
    if (!upload) return;
    uploads.delete(id);
    if (upload.fd >= 0)
      try {
        closeSync(upload.fd);
      } catch {
        /* already closed */
      }
    try {
      unlinkSync(upload.path);
    } catch {
      /* already removed */
    }
  };
  const digest = async (path: string) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
  };
  const savedAsset = (r: Request) => {
    const head = readHead(r.projectId);
    if (!head || head.revision !== r.expectedRevision) return undefined;
    const asset = head.bundle.visual.assets[r.assetId];
    if (
      !asset ||
      asset.id !== r.assetId ||
      asset.originalIdentity?.state === 'unresolved-import' ||
      isUnresolvedImportAssetId(asset.id) ||
      !asset.sha256 ||
      !/^[a-f0-9]{64}$/.test(asset.sha256) ||
      (asset.bytes !== undefined &&
        (!Number.isSafeInteger(asset.bytes) || asset.bytes < 1 || asset.bytes !== r.bytes))
    )
      return undefined;
    return asset;
  };
  return {
    begin(value: unknown): Result {
      const r = parse(value);
      if (!r || uploads.size >= 8 || uploads.has(key(r))) return failure();
      try {
        const asset = savedAsset(r);
        if (!asset) return failure();
        // A missing registry is an error, not evidence of a local-only record. Hold a
        // write lock while checking the exact head and whether this asset has any row.
        const db = new DatabaseSync(databasePath);
        let localOnly = false;
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          db.exec('BEGIN IMMEDIATE');
          const head = db
            .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
            .get(r.projectId) as { revision: string } | undefined;
          if (head?.revision !== r.expectedRevision) throw new Error('stale');
          const registration = db
            .prepare('SELECT asset_id FROM local_assets WHERE asset_id = ?')
            .get(r.assetId);
          localOnly = registration === undefined;
          db.exec('COMMIT');
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* no active transaction */
          }
          throw error;
        } finally {
          db.close();
        }
        if (localOnly) return { ok: true, data: { kind: 'local-only' } };
        // A registered native original requires its exact declared size and the
        // existing native staging bounds, unlike the local-only OPFS path.
        if (asset.bytes !== r.bytes || r.bytes < 1 || r.bytes > 5 * 1024 ** 3) return failure();
        if (
          !['missing', 'ready'].includes(resolveNativeProjectOriginal(databasePath, asset).status)
        )
          return failure();
        mkdirSync(directory, { recursive: true });
        const directoryInfo = lstatSync(directory);
        if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) return failure();
        const path = join(directory, `${randomUUID()}.upload`);
        const fd = openSync(path, 'wx');
        uploads.set(key(r), {
          path,
          fd,
          written: 0,
          finishing: false,
          directoryDevice: directoryInfo.dev,
          directoryInode: directoryInfo.ino,
        });
        return { ok: true, data: { kind: 'native' } };
      } catch {
        return failure();
      }
    },
    chunk(value: unknown): Result {
      const r = parse(value);
      if (!r || typeof value !== 'object' || value === null) return failure();
      const p = value as Record<string, unknown>;
      const u = uploads.get(key(r));
      if (
        !u ||
        u.finishing ||
        !(p.chunk instanceof Uint8Array) ||
        p.chunk.byteLength < 1 ||
        p.chunk.byteLength > 16 * 1024 ** 2 ||
        p.offset !== u.written ||
        u.written + p.chunk.byteLength > r.bytes
      )
        return failure();
      try {
        let offset = 0;
        while (offset < p.chunk.byteLength)
          offset += writeSync(u.fd, p.chunk, offset, p.chunk.byteLength - offset);
        u.written += offset;
        return { ok: true };
      } catch {
        clean(key(r));
        return failure();
      }
    },
    async finish(value: unknown): Promise<Result> {
      const r = parse(value);
      if (!r) return failure();
      const id = key(r);
      const u = uploads.get(id);
      if (!u || u.finishing) return failure();
      if (u.written !== r.bytes) {
        clean(id);
        return failure();
      }
      u.finishing = true;
      let db: DatabaseSync | undefined;
      try {
        fsyncSync(u.fd);
        closeSync(u.fd);
        u.fd = -1;
        const asset = savedAsset(r);
        if (!asset || (await digest(u.path)) !== asset.sha256) return failure();
        const prior = resolveNativeProjectOriginal(databasePath, asset);
        if (prior.status !== 'missing' && prior.status !== 'ready') return failure();
        let witness: ReturnType<typeof statSync> | undefined;
        if (prior.status === 'ready') {
          witness = statSync(prior.path);
          if ((await digest(prior.path)) !== asset.sha256) return failure();
        }
        db = new DatabaseSync(databasePath);
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec('BEGIN IMMEDIATE');
        const row = db
          .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
          .get(r.projectId) as { revision: string } | undefined;
        if (row?.revision !== r.expectedRevision) throw new Error('stale');
        const liveDirectory = lstatSync(directory);
        if (
          !liveDirectory.isDirectory() ||
          liveDirectory.isSymbolicLink() ||
          liveDirectory.dev !== u.directoryDevice ||
          liveDirectory.ino !== u.directoryInode
        )
          throw new Error('changed directory');
        const current = resolveNativeProjectOriginal(databasePath, asset);
        if (current.status === 'missing' && !witness)
          linkSync(u.path, join(directory, `${asset.sha256}.bin`));
        else if (current.status === 'ready' && witness) {
          const latest = statSync(current.path);
          if (
            latest.dev !== witness.dev ||
            latest.ino !== witness.ino ||
            latest.size !== witness.size ||
            latest.mtimeMs !== witness.mtimeMs
          )
            throw new Error('changed');
        } else throw new Error('changed');
        db.exec('COMMIT');
        const verified = resolveNativeProjectOriginal(databasePath, asset);
        if (verified.status !== 'ready' || (await digest(verified.path)) !== asset.sha256)
          return failure();
        return { ok: true };
      } catch {
        try {
          db?.exec('ROLLBACK');
        } catch {
          /* no active transaction */
        }
        return failure();
      } finally {
        db?.close();
        clean(id);
      }
    },
    abort(value: unknown): Result {
      const r = parse(value);
      if (!r || uploads.get(key(r))?.finishing) return failure();
      clean(key(r));
      return { ok: true };
    },
    discard(): void {
      for (const id of uploads.keys()) clean(id);
    },
  };
}
