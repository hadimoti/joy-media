import { createHash, randomBytes } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_FOLDER_ORIGINAL_BYTES,
  materializeProjectFolderAsset,
  readSavedProjectLifecycleFromDatabase,
  sameProjectFolderBinding,
  type MaterializedFolderAsset,
  type ProjectFolderBinding,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';

export const SAVED_ORIGINAL_TOKEN = /^[a-f0-9]{48}$/u;
export const SAVED_ORIGINAL_BLOCK_BYTES = 1024 * 1024;
const MAX_HANDLES = 64;
const MAX_RESIDENT_BYTES = 4 * MAX_FOLDER_ORIGINAL_BYTES;
const HASH = /^[a-f0-9]{64}$/u;
const unavailable = { kind: 'unavailable' } as const;

export interface SavedOriginalRequest {
  readonly revision: string;
  readonly assetId: string;
}

const hasControlCharacter = (value: string) =>
  [...value].some((character) => character.charCodeAt(0) < 32);

export function parseSavedOriginalRequest(value: unknown): SavedOriginalRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { assetId, revision } = value as Record<string, unknown>;
  if (
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, 'assetId') ||
    !Object.hasOwn(value, 'revision') ||
    typeof assetId !== 'string' ||
    assetId.length < 1 ||
    assetId.length > 1024 ||
    /[\\/:]/u.test(assetId) ||
    hasControlCharacter(assetId) ||
    assetId === '.' ||
    assetId === '..' ||
    typeof revision !== 'string' ||
    revision.length < 1 ||
    revision.length > 256 ||
    hasControlCharacter(revision)
  )
    return undefined;
  return { assetId, revision };
}

interface Identity extends SavedOriginalRequest {
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
}

function savedAsset(db: DatabaseSync, projectId: string, request: SavedOriginalRequest) {
  // The lifecycle and head tables need one SQLite read snapshot. End it
  // before any async file work so later checks observe intervening saves.
  db.exec('BEGIN');
  let state: ReturnType<typeof readSavedProjectLifecycleFromDatabase>;
  try {
    state = readSavedProjectLifecycleFromDatabase(db, projectId);
  } finally {
    db.exec('ROLLBACK');
  }
  if (state.kind !== 'found' || state.state !== 'active') return { kind: 'unavailable' } as const;
  if (state.head.revision !== request.revision) return { kind: 'stale' } as const;
  const assets = state.head.bundle.visual.assets;
  const asset = Object.hasOwn(assets, request.assetId) ? assets[request.assetId] : undefined;
  if (asset === undefined) return { kind: 'missing' } as const;
  if (
    asset.id !== request.assetId ||
    asset.originalIdentity !== undefined ||
    isUnresolvedImportAssetId(asset.id) ||
    !['audio', 'video', 'image', 'lut'].includes(asset.kind) ||
    typeof asset.sha256 !== 'string' ||
    !HASH.test(asset.sha256) ||
    typeof asset.bytes !== 'number' ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes < 1
  )
    return { kind: 'unavailable' } as const;
  const mime = asset.descriptor?.mimeType?.toLowerCase();
  const mimeType =
    typeof mime === 'string' &&
    mime.length <= 255 &&
    /^[a-z]+\/[a-z0-9.+-]+$/u.test(mime) &&
    (asset.kind === 'lut' ? mime === 'application/x-cube' : mime.startsWith(asset.kind + '/'))
      ? mime
      : 'application/octet-stream';
  if (asset.kind === 'lut' && (mimeType !== 'application/x-cube' || asset.bytes > 32 * 1024 * 1024))
    return { kind: 'unavailable' } as const;
  return {
    status: 'found' as const,
    ...request,
    kind: asset.kind,
    sha256: asset.sha256,
    bytes: asset.bytes,
    mimeType,
    generation: state.generation,
  };
}

interface Snapshot {
  readonly projectId: string;
  readonly binding: ProjectFolderBinding;
  readonly asset: Extract<ReturnType<typeof savedAsset>, { status: 'found' }>;
  readonly copy: MaterializedFolderAsset;
  readonly file: FileHandle;
  readonly blockHashes: readonly string[];
  liveInvalid: boolean;
}

const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function readBlock(file: FileHandle, offset: number, length: number): Promise<Uint8Array> {
  const block = new Uint8Array(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(block, read, length - read, offset + read);
    if (bytesRead === 0) throw new Error('Incomplete original block');
    read += bytesRead;
  }
  return block;
}

/** Export handles own private verified copies. Only bounded, digest-checked blocks cross the worker boundary. */
export class SavedFolderOriginals {
  private readonly snapshots = new Map<string, Snapshot>();
  private handles = 0;
  private bytes = 0;

  constructor(
    private readonly signal: AbortSignal,
    private readonly scratchRoot?: string,
  ) {}

  async prepare(
    handle: ProjectFolderHandle,
    db: DatabaseSync,
    request: SavedOriginalRequest,
    currentBinding: () => ProjectFolderBinding | undefined,
  ) {
    const projectId = handle.projectId;
    const asset = savedAsset(db, projectId, request);
    const binding = currentBinding();
    if (binding === undefined || this.signal.aborted) return unavailable;
    if (!('status' in asset)) return asset;
    if (asset.bytes > MAX_FOLDER_ORIGINAL_BYTES) return { kind: 'unsupported-size' } as const;
    if (this.handles >= MAX_HANDLES || this.bytes + asset.bytes > MAX_RESIDENT_BYTES)
      return { kind: 'busy' } as const;
    this.handles++;
    this.bytes += asset.bytes;
    let copy: MaterializedFolderAsset | undefined;
    let file: FileHandle | undefined;
    let retained = false;
    try {
      const scratch = await realpath(this.scratchRoot ?? tmpdir());
      const folder = await realpath(handle.root);
      const relation = relative(folder, scratch);
      if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
        return unavailable;
      const result = await materializeProjectFolderAsset(
        handle,
        {
          id: asset.assetId,
          kind: asset.kind,
          sha256: asset.sha256,
          bytes: asset.bytes,
        },
        scratch,
        this.signal,
        { detachVerifiedCopy: true },
      );
      if (!result.ok) return unavailable;
      copy = result.value;
      file = await open(copy.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = await file.stat();
      if (!info.isFile() || info.size !== asset.bytes) return unavailable;
      if (copy.asset.mimeType !== undefined && copy.asset.mimeType !== asset.mimeType)
        return unavailable;
      const fullHash = createHash('sha256');
      const blockHashes: string[] = [];
      for (let offset = 0; offset < asset.bytes; offset += SAVED_ORIGINAL_BLOCK_BYTES) {
        this.signal.throwIfAborted();
        const block = await readBlock(
          file,
          offset,
          Math.min(SAVED_ORIGINAL_BLOCK_BYTES, asset.bytes - offset),
        );
        blockHashes.push(hash(block));
        fullHash.update(block);
      }
      const snapshot = { projectId, binding, asset, copy, file, blockHashes, liveInvalid: false };
      if (fullHash.digest('hex') !== asset.sha256 || !this.current(snapshot, db, currentBinding))
        return unavailable;
      const token = randomBytes(24).toString('hex');
      this.snapshots.set(token, snapshot);
      retained = true;
      const { revision, assetId, bytes, sha256, mimeType }: Identity = asset;
      return {
        kind: 'opened',
        token,
        projectId,
        revision,
        assetId,
        bytes,
        sha256,
        mimeType,
      } as const;
    } catch {
      return unavailable;
    } finally {
      if (!retained) {
        this.handles--;
        this.bytes -= asset.bytes;
        try {
          await file?.close();
        } finally {
          await copy?.dispose();
        }
      }
    }
  }

  private current(
    snapshot: Snapshot,
    db: DatabaseSync,
    currentBinding: () => ProjectFolderBinding | undefined,
  ): boolean {
    if (this.signal.aborted) return false;
    const binding = currentBinding();
    if (binding === undefined || !sameProjectFolderBinding(snapshot.binding, binding)) return false;
    const current = savedAsset(db, snapshot.projectId, snapshot.asset);
    return (
      'status' in current &&
      current.generation === snapshot.asset.generation &&
      current.kind === snapshot.asset.kind &&
      current.mimeType === snapshot.asset.mimeType &&
      current.sha256 === snapshot.asset.sha256 &&
      current.bytes === snapshot.asset.bytes
    );
  }

  owns(projectId: string, token: string): boolean {
    return this.snapshots.get(token)?.projectId === projectId;
  }

  checkLive(
    projectId: string,
    token: string,
    db: DatabaseSync,
    currentBinding: () => ProjectFolderBinding | undefined,
  ) {
    const snapshot = this.snapshots.get(token);
    if (snapshot?.projectId !== projectId || !this.current(snapshot, db, currentBinding))
      return unavailable;
    const witness = snapshot.copy.sourceWitness;
    if (!snapshot.liveInvalid && witness !== undefined) {
      try {
        const actual = lstatSync(witness.path, { bigint: true });
        if (
          !actual.isFile() ||
          actual.isSymbolicLink() ||
          actual.dev !== witness.dev ||
          actual.ino !== witness.ino ||
          actual.size !== witness.size ||
          actual.mtimeNs !== witness.mtimeNs ||
          actual.ctimeNs !== witness.ctimeNs ||
          actual.birthtimeNs !== witness.birthtimeNs
        )
          snapshot.liveInvalid = true;
      } catch {
        snapshot.liveInvalid = true;
      }
    } else snapshot.liveInvalid = true;
    if (!this.current(snapshot, db, currentBinding)) return unavailable;
    return {
      kind: snapshot.liveInvalid ? 'changed' : 'current',
      revision: snapshot.asset.revision,
    } as const;
  }

  async access(
    projectId: string,
    token: string,
    offset: number | undefined,
    db: DatabaseSync,
    currentBinding: () => ProjectFolderBinding | undefined,
  ) {
    const snapshot = this.snapshots.get(token);
    if (snapshot?.projectId !== projectId) return unavailable;
    try {
      if (!this.current(snapshot, db, currentBinding)) {
        await this.release(projectId, token);
        return unavailable;
      }
      if (offset === undefined)
        return { kind: 'current', revision: snapshot.asset.revision } as const;
      const size = snapshot.asset.bytes;
      if (offset >= size) return unavailable;
      const index = Math.floor(offset / SAVED_ORIGINAL_BLOCK_BYTES);
      const start = index * SAVED_ORIGINAL_BLOCK_BYTES;
      const block = await readBlock(
        snapshot.file,
        start,
        Math.min(SAVED_ORIGINAL_BLOCK_BYTES, size - start),
      );
      if (
        hash(block) !== snapshot.blockHashes[index] ||
        this.snapshots.get(token) !== snapshot ||
        !this.current(snapshot, db, currentBinding)
      ) {
        await this.release(projectId, token);
        return unavailable;
      }
      return {
        kind: 'block',
        revision: snapshot.asset.revision,
        offset,
        data: block.subarray(offset - start),
      } as const;
    } catch {
      await this.release(projectId, token);
      return unavailable;
    }
  }

  async release(projectId: string, token: string): Promise<boolean> {
    const snapshot = this.snapshots.get(token);
    if (snapshot === undefined) return true;
    if (snapshot.projectId !== projectId) return false;
    this.snapshots.delete(token);
    try {
      try {
        await snapshot.file.close();
      } finally {
        await snapshot.copy.dispose();
      }
      return true;
    } finally {
      this.handles--;
      this.bytes -= snapshot.asset.bytes;
    }
  }

  async releaseAll(projectId?: string): Promise<boolean> {
    const released = await Promise.allSettled(
      [...this.snapshots]
        .filter(([, snapshot]) => projectId === undefined || snapshot.projectId === projectId)
        .map(([token, snapshot]) => this.release(snapshot.projectId, token)),
    );
    return released.every((result) => result.status === 'fulfilled' && result.value);
  }
}
