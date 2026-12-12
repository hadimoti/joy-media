import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureLocalAssetSchema, SqliteLocalAssetStore } from '../store/local-assets.js';
import { createLocalOriginalWriter, MAX_ORIGINAL_CHUNK_BYTES } from './local-originals.js';

const BYTES = new TextEncoder().encode('chunked original bytes');
const SHA256 = createHash('sha256').update(BYTES).digest('hex');

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-'));
  tempDirs.push(root);
  const db = new DatabaseSync(':memory:');
  ensureLocalAssetSchema(db);
  const assets = new SqliteLocalAssetStore(db, () => 'T0');
  assets.register({
    id: 'asset-1',
    kind: 'video',
    displayName: 'clip.mp4',
    sha256: SHA256,
    bytes: BYTES.byteLength,
  });
  const directory = join(root, 'originals');
  return { directory, writer: createLocalOriginalWriter({ directory, assets }) };
}

/** Temporary files of unfinished uploads, which must never outlive the upload. */
function partialFiles(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => name.endsWith('.upload'));
  } catch {
    return [];
  }
}

describe('chunked original uploads', () => {
  it('commits the file under its checksum once every piece has arrived', async () => {
    const { directory, writer } = setup();

    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES.subarray(0, 10))).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('asset-1', 10, BYTES.subarray(10))).toEqual({
      ok: true,
    });
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });

    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
    expect(partialFiles(directory)).toEqual([]);
  });

  it('commits a staged upload under the registered hash after its bytes are verified', async () => {
    const { directory, writer } = setup();

    expect(await writer.beginOriginalUpload('drop-ticket-1', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('drop-ticket-1', 0, BYTES.subarray(0, 8))).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('drop-ticket-1', 8, BYTES.subarray(8))).toEqual({
      ok: true,
    });
    expect(await writer.finishOriginalUpload('drop-ticket-1', 'asset-1')).toEqual({ ok: true });
    writer.commitOriginalUpload('drop-ticket-1');

    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
    expect(partialFiles(directory)).toEqual([]);
  });

  it('removes a cancelled staged upload before its asset ID is known', async () => {
    const { directory, writer } = setup();
    expect(await writer.beginOriginalUpload('drop-ticket-2', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('drop-ticket-2', 0, BYTES.subarray(0, 5))).toEqual({
      ok: true,
    });

    await writer.abortOriginalUpload('drop-ticket-2');

    expect(partialFiles(directory)).toEqual([]);
    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(false);
  });

  it('refuses a piece that does not start where the last one ended', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES.subarray(0, 5));

    expect(await writer.appendOriginalChunk('asset-1', 9, BYTES.subarray(9))).toEqual({
      ok: false,
      error: 'Original upload is out of order',
    });
    expect(partialFiles(directory)).toEqual([]);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({
      ok: false,
      error: 'Original upload is incomplete',
    });
  });

  it('refuses a piece that repeats bytes already written, and drops the upload', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES.subarray(0, 10));

    expect(await writer.appendOriginalChunk('asset-1', 5, BYTES.subarray(5, 10))).toEqual({
      ok: false,
      error: 'Original upload is out of order',
    });
    expect(partialFiles(directory)).toEqual([]);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({
      ok: false,
      error: 'Original upload is incomplete',
    });
  });

  it('refuses a piece that would make the upload larger than its registration', async () => {
    const { writer } = setup();

    expect(
      await writer.appendOriginalChunk('asset-1', 0, new Uint8Array(BYTES.byteLength + 1)),
    ).toEqual({ ok: false, error: 'Original size does not match its registration' });
  });

  it('refuses a finish that is short of the registered size, and removes the file', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES.subarray(0, 5));

    expect(await writer.finishOriginalUpload('asset-1')).toEqual({
      ok: false,
      error: 'Original size does not match its registration',
    });
    expect(partialFiles(directory)).toEqual([]);
    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(false);
  });

  it('refuses a piece above the one-message limit', async () => {
    const { writer } = setup();

    expect(
      await writer.appendOriginalChunk('asset-1', 0, new Uint8Array(MAX_ORIGINAL_CHUNK_BYTES + 1)),
    ).toEqual({ ok: false, error: 'Original piece is larger than one message allows' });
  });

  it('refuses a finished upload whose bytes do not match the checksum, and removes it', async () => {
    const { directory, writer } = setup();
    const wrong = new Uint8Array(BYTES);
    wrong[0] = wrong[0]! ^ 0xff;
    await writer.appendOriginalChunk('asset-1', 0, wrong);

    expect(await writer.finishOriginalUpload('asset-1')).toEqual({
      ok: false,
      error: 'Original does not match its registered checksum',
    });
    expect(partialFiles(directory)).toEqual([]);
    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(false);
  });

  it('removes an unfinished upload when the renderer aborts it', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES.subarray(0, 4));

    await writer.abortOriginalUpload('asset-1');

    expect(partialFiles(directory)).toEqual([]);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({
      ok: false,
      error: 'Original upload is incomplete',
    });
  });

  it('retains a finished checksum blob when cancellation removes its staged registration', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(true);

    await writer.abortOriginalUpload('asset-1');

    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(true);
  });

  it('keeps a finished original after the caller commits it', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });
    await writer.commitOriginalUpload('asset-1');

    await writer.abortOriginalUpload('asset-1');

    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(true);
  });

  it('does not delete a checksum file that existed before the cancelled upload', async () => {
    const { directory, writer } = setup();
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${SHA256}.bin`), BYTES);
    await writer.appendOriginalChunk('asset-1', 0, BYTES);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });

    await writer.abortOriginalUpload('asset-1');

    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
  });

  it('ignores an abort when there is no upload to drop', async () => {
    const { writer } = setup();

    await expect(writer.abortOriginalUpload('asset-1')).resolves.toBeUndefined();
    await expect(writer.abortAllOriginalUploads()).resolves.toBeUndefined();
  });

  it('drops every unfinished upload on quit, and removes its temporary file', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES.subarray(0, 4));

    await writer.abortAllOriginalUploads();

    expect(partialFiles(directory)).toEqual([]);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({
      ok: false,
      error: 'Original upload is incomplete',
    });
  });

  it('removes temporary files left by an earlier run when the writer starts', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-'));
    tempDirs.push(root);
    const directory = join(root, 'originals');
    mkdirSync(directory);
    writeFileSync(join(directory, 'left-behind.upload'), 'partial');
    writeFileSync(join(directory, `${SHA256}.bin`), BYTES);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);

    createLocalOriginalWriter({ directory, assets: new SqliteLocalAssetStore(db, () => 'T0') });

    expect(partialFiles(directory)).toEqual([]);
    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
  });

  it('keeps two pieces that arrive together in order', async () => {
    const { directory, writer } = setup();

    const results = await Promise.all([
      writer.appendOriginalChunk('asset-1', 0, BYTES.subarray(0, 10)),
      writer.appendOriginalChunk('asset-1', 10, BYTES.subarray(10)),
    ]);

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
  });

  it('commits an upload whose checksum file already exists, and keeps that file', async () => {
    const { directory, writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });

    await writer.appendOriginalChunk('asset-1', 0, BYTES);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(partialFiles(directory)).toEqual([]);
    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
  });

  it('refuses a second finish once the upload has been committed', async () => {
    const { writer } = setup();
    await writer.appendOriginalChunk('asset-1', 0, BYTES);
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });

    expect(await writer.finishOriginalUpload('asset-1')).toEqual({
      ok: false,
      error: 'Original upload is incomplete',
    });
  });

  it('reports a storage failure with the fixed message when the originals folder is a file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-'));
    tempDirs.push(root);
    const blocker = join(root, 'originals');
    writeFileSync(blocker, 'not a folder');
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    assets.register({
      id: 'asset-1',
      kind: 'video',
      displayName: 'clip.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    const writer = createLocalOriginalWriter({ directory: blocker, assets });

    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES)).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
  });

  it('refuses a chunk for an asset that is not registered', async () => {
    const { writer } = setup();

    expect(await writer.appendOriginalChunk('missing', 0, BYTES)).toEqual({
      ok: false,
      error: 'Asset is not registered',
    });
  });

  it('keeps staged project uploads out of final checksum storage until commit and deletes them on abort while preserving pre-existing shared blobs', async () => {
    const { directory, writer } = setup();

    // 1) Staged upload aborted before commit leaves 0 .bin files and 0 .upload files:
    expect(await writer.beginOriginalUpload('asset-1', BYTES.byteLength)).toEqual({ ok: true });
    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-1')).toEqual({ ok: true });
    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(false);
    expect(partialFiles(directory)).toHaveLength(1);

    await writer.abortOriginalUpload('asset-1');
    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(false);
    expect(partialFiles(directory)).toEqual([]);

    // 2) Staged upload committed publishes ${SHA256}.bin and removes the staged file:
    expect(await writer.beginOriginalUpload('asset-1', BYTES.byteLength)).toEqual({ ok: true });
    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-1')).toEqual({ ok: true });
    expect(await writer.commitOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
    expect(partialFiles(directory)).toEqual([]);

    // 3) Aborting a subsequent staged upload with the same checksum preserves the pre-existing shared .bin:
    expect(await writer.beginOriginalUpload('asset-1', BYTES.byteLength)).toEqual({ ok: true });
    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-1')).toEqual({ ok: true });
    expect(partialFiles(directory)).toHaveLength(1);

    await writer.abortOriginalUpload('asset-1');
    expect(partialFiles(directory)).toEqual([]);
    expect(readFileSync(join(directory, `${SHA256}.bin`))).toEqual(Buffer.from(BYTES));
  });

  it('retains a staged .upload path and surfaces the error when unlink fails, then removes it on retry (Round 5 #3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    assets.register({
      id: 'asset-1',
      kind: 'video',
      displayName: 'clip.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    const directory = join(root, 'originals');
    let blockUploadUnlink = false;
    const writer = createLocalOriginalWriter({
      directory,
      assets,
      unlinkFile: async (path) => {
        if (blockUploadUnlink && String(path).endsWith('.upload')) {
          throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
            code: 'EPERM',
          });
        }
        await unlink(path);
      },
    });

    expect(await writer.beginOriginalUpload('asset-1', BYTES.byteLength)).toEqual({ ok: true });
    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-1')).toEqual({ ok: true });

    const stagedNames = partialFiles(directory);
    expect(stagedNames).toHaveLength(1);

    blockUploadUnlink = true;
    await expect(writer.abortOriginalUpload('asset-1')).rejects.toMatchObject({ code: 'EPERM' });
    expect(partialFiles(directory)).toEqual(stagedNames);

    blockUploadUnlink = false;
    await expect(writer.abortOriginalUpload('asset-1')).resolves.toBeUndefined();
    expect(partialFiles(directory)).toEqual([]);
    expect(existsSync(join(directory, `${SHA256}.bin`))).toBe(false);
  });

  it('verifies existing checksum-named destination digests and replaces corrupt equal-length .bin files on commit and finish (Round 5 #4)', async () => {
    const { directory, writer } = setup();
    mkdirSync(directory, { recursive: true });
    const targetPath = join(directory, `${SHA256}.bin`);
    const corruptEqualLength = new Uint8Array(BYTES);
    corruptEqualLength[0] = corruptEqualLength[0]! ^ 0xff;

    // 1) Staged commit replaces an equal-length corrupt ${SHA256}.bin with verified staged bytes:
    writeFileSync(targetPath, corruptEqualLength);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(corruptEqualLength));

    expect(await writer.beginOriginalUpload('asset-1', BYTES.byteLength)).toEqual({ ok: true });
    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-1')).toEqual({ ok: true });
    expect(await writer.commitOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(partialFiles(directory)).toEqual([]);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));

    // 2) Direct finishOriginalUpload also replaces an equal-length corrupt ${SHA256}.bin:
    writeFileSync(targetPath, corruptEqualLength);
    expect(await writer.appendOriginalChunk('asset-1', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.finishOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(partialFiles(directory)).toEqual([]);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));

    // 3) Direct storeOriginal also replaces an equal-length corrupt ${SHA256}.bin:
    writeFileSync(targetPath, corruptEqualLength);
    expect(await writer.storeOriginal('asset-1', BYTES)).toEqual({ ok: true });
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));
  });

  it('serializes overlapping commits and rollbacks across distinct asset IDs sharing a checksum (Round 6 #1)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r6-1-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    for (const id of ['asset-1', 'asset-2', 'asset-3', 'asset-4']) {
      assets.register({
        id,
        kind: 'video',
        displayName: `${id}.mp4`,
        sha256: SHA256,
        bytes: BYTES.byteLength,
      });
    }
    const directory = join(root, 'originals');
    const targetPath = join(directory, `${SHA256}.bin`);

    let pauseStagedDiscard = false;
    let enteredStagedDiscard!: () => void;
    let releaseStagedDiscard!: () => void;
    const stagedDiscardEntered = new Promise<void>((resolve) => {
      enteredStagedDiscard = resolve;
    });

    let pauseTargetUnlink = false;
    let enteredTargetUnlink!: () => void;
    let releaseTargetUnlink!: () => void;
    const targetUnlinkEntered = new Promise<void>((resolve) => {
      enteredTargetUnlink = resolve;
    });

    const writer = createLocalOriginalWriter({
      directory,
      assets,
      unlinkFile: async (path) => {
        if (pauseStagedDiscard && String(path).endsWith('.upload')) {
          pauseStagedDiscard = false;
          enteredStagedDiscard();
          await new Promise<void>((resolve) => {
            releaseStagedDiscard = resolve;
          });
        }
        if (pauseTargetUnlink && String(path).endsWith('.bin')) {
          pauseTargetUnlink = false;
          enteredTargetUnlink();
          await new Promise<void>((resolve) => {
            releaseTargetUnlink = resolve;
          });
        }
        await unlink(path);
      },
    });

    // Interleaving A: Import 1 commits ${SHA256}.bin; Import 2 hashes it and pauses while unlinking its staged copy;
    // Import 1 rolls back concurrently -> Import 1 waits on checksum queue and preserves ${SHA256}.bin for Import 2!
    for (const id of ['asset-1', 'asset-2']) {
      expect(await writer.beginOriginalUpload(id, BYTES.byteLength)).toEqual({ ok: true });
      expect(await writer.appendOriginalChunk(id, 0, BYTES)).toEqual({ ok: true });
      expect(await writer.stageProjectOriginalUpload!(id)).toEqual({ ok: true });
    }
    expect(await writer.commitOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));

    pauseStagedDiscard = true;
    const commit2Promise = Promise.resolve(writer.commitOriginalUpload('asset-2'));
    await stagedDiscardEntered;

    const rollback1Promise = writer.rollbackCommittedOriginalUpload!('asset-1');
    releaseStagedDiscard();

    expect(await commit2Promise).toEqual({ ok: true });
    await rollback1Promise;
    assets.remove('asset-1');

    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));
    expect(assets.storedPath('asset-2')).toBe(targetPath);
    expect(await writer.verifyStoredOriginal!(assets.get('asset-2')!)).toBe(true);
    expect(partialFiles(directory)).toEqual([]);

    // Clean slate for Interleaving B: Import 3 commits ${SHA256}.bin, starts rolling back and pauses mid-unlink(.bin)
    // while Import 4 concurrently calls commitOriginalUpload -> Import 4 waits and renames its staged copy after unlink!
    assets.remove('asset-2');
    await unlink(targetPath);

    for (const id of ['asset-3', 'asset-4']) {
      expect(await writer.beginOriginalUpload(id, BYTES.byteLength)).toEqual({ ok: true });
      expect(await writer.appendOriginalChunk(id, 0, BYTES)).toEqual({ ok: true });
      expect(await writer.stageProjectOriginalUpload!(id)).toEqual({ ok: true });
    }
    expect(await writer.commitOriginalUpload('asset-3')).toEqual({ ok: true });

    pauseTargetUnlink = true;
    const rollback3Promise = writer.rollbackCommittedOriginalUpload!('asset-3');
    await targetUnlinkEntered;

    const commit4Promise = Promise.resolve(writer.commitOriginalUpload('asset-4'));
    releaseTargetUnlink();

    await rollback3Promise;
    assets.remove('asset-3');
    expect(await commit4Promise).toEqual({ ok: true });

    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));
    expect(assets.storedPath('asset-4')).toBe(targetPath);
    expect(partialFiles(directory)).toEqual([]);
    db.close();
  });

  it('preserves repaired shared blobs and cross-session persisted asset references when rolling back (Round 6 #2)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r6-2-'));
    tempDirs.push(root);
    const dbPath = join(root, 'desktop.sqlite');
    const directory = join(root, 'originals');
    mkdirSync(directory, { recursive: true });
    const targetPath = join(directory, `${SHA256}.bin`);

    // Session 1: Older project commits legacy-asset to SQLite and closes.
    {
      const db1 = new DatabaseSync(dbPath);
      ensureLocalAssetSchema(db1);
      const assets1 = new SqliteLocalAssetStore(db1, () => 'T0');
      assets1.register({
        id: 'legacy-project-asset',
        kind: 'video',
        displayName: 'legacy.mp4',
        sha256: SHA256,
        bytes: BYTES.byteLength,
      });
      const writer1 = createLocalOriginalWriter({ directory, assets: assets1 });
      expect(await writer1.storeOriginal('legacy-project-asset', BYTES)).toEqual({ ok: true });
      expect(assets1.storedPath('legacy-project-asset')).toBe(targetPath);
      db1.close();
    }

    // Equal-length corruption occurs on disk between sessions:
    const corrupt = new Uint8Array(BYTES);
    corrupt[0] = corrupt[0]! ^ 0xff;
    writeFileSync(targetPath, corrupt);

    // Session 2: Fresh writer (empty in-memory reference map) repairs ${SHA256}.bin and then rolls back!
    const db2 = new DatabaseSync(dbPath);
    ensureLocalAssetSchema(db2);
    const assets2 = new SqliteLocalAssetStore(db2, () => 'T1');
    const writer2 = createLocalOriginalWriter({ directory, assets: assets2 });

    expect(await writer2.verifyStoredOriginal!(assets2.get('legacy-project-asset')!)).toBe(false);

    assets2.register({
      id: 'repairing-import-asset',
      kind: 'video',
      displayName: 'repair.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    expect(await writer2.beginOriginalUpload('repairing-import-asset', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer2.appendOriginalChunk('repairing-import-asset', 0, BYTES)).toEqual({
      ok: true,
    });
    expect(await writer2.stageProjectOriginalUpload!('repairing-import-asset')).toEqual({
      ok: true,
    });
    expect(await writer2.commitOriginalUpload('repairing-import-asset')).toEqual({ ok: true });
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));

    // Rolling back the repairing import MUST NOT delete the repaired file referenced by legacy-project-asset!
    await writer2.rollbackCommittedOriginalUpload!('repairing-import-asset');
    assets2.remove('repairing-import-asset');

    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));
    expect(await writer2.verifyStoredOriginal!(assets2.get('legacy-project-asset')!)).toBe(true);

    // Even if ${SHA256}.bin was missing on disk before a new import created it, persisted legacy-project-asset reference prevents deletion on rollback:
    await unlink(targetPath);
    assets2.register({
      id: 'recreating-import-asset',
      kind: 'video',
      displayName: 'recreate.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    expect(await writer2.beginOriginalUpload('recreating-import-asset', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer2.appendOriginalChunk('recreating-import-asset', 0, BYTES)).toEqual({
      ok: true,
    });
    expect(await writer2.stageProjectOriginalUpload!('recreating-import-asset')).toEqual({
      ok: true,
    });
    expect(await writer2.commitOriginalUpload('recreating-import-asset')).toEqual({ ok: true });

    await writer2.rollbackCommittedOriginalUpload!('recreating-import-asset');
    assets2.remove('recreating-import-asset');

    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));
    db2.close();
  });

  it('retains staged .upload on commit rename EPERM and retains committed .bin ownership on rollback unlink EPERM for retry (Round 6 #3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r6-3-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    assets.register({
      id: 'asset-commit-eperm',
      kind: 'video',
      displayName: 'commit-eperm.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    assets.register({
      id: 'asset-rollback-eperm',
      kind: 'video',
      displayName: 'rollback-eperm.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    const directory = join(root, 'originals');
    const targetPath = join(directory, `${SHA256}.bin`);
    let blockRename = false;
    let blockBinUnlink = false;

    const writer = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        if (blockRename) {
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), {
            code: 'EPERM',
          });
        }
        await rename(oldPath, newPath);
      },
      unlinkFile: async (path) => {
        if (blockBinUnlink && String(path).endsWith('.bin')) {
          throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
            code: 'EPERM',
          });
        }
        await unlink(path);
      },
    });

    // 1) Failed commit due to rename EPERM retains staged .upload so abortOriginalUpload deletes it once EPERM clears:
    expect(await writer.beginOriginalUpload('asset-commit-eperm', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('asset-commit-eperm', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-commit-eperm')).toEqual({ ok: true });
    expect(partialFiles(directory)).toHaveLength(1);

    blockRename = true;
    expect(await writer.commitOriginalUpload('asset-commit-eperm')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(existsSync(targetPath)).toBe(false);
    expect(partialFiles(directory)).toHaveLength(1);

    blockRename = false;
    await expect(writer.abortOriginalUpload('asset-commit-eperm')).resolves.toBeUndefined();
    expect(partialFiles(directory)).toEqual([]);
    assets.remove('asset-commit-eperm');

    // 2) Failed rollback due to .bin unlink EPERM preserves ownership so retry deletes ${SHA256}.bin:
    expect(await writer.beginOriginalUpload('asset-rollback-eperm', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('asset-rollback-eperm', 0, BYTES)).toEqual({
      ok: true,
    });
    expect(await writer.stageProjectOriginalUpload!('asset-rollback-eperm')).toEqual({ ok: true });
    expect(await writer.commitOriginalUpload('asset-rollback-eperm')).toEqual({ ok: true });
    expect(existsSync(targetPath)).toBe(true);

    blockBinUnlink = true;
    await expect(
      writer.rollbackCommittedOriginalUpload!('asset-rollback-eperm'),
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(existsSync(targetPath)).toBe(true);

    blockBinUnlink = false;
    await expect(
      writer.rollbackCommittedOriginalUpload!('asset-rollback-eperm'),
    ).resolves.toBeUndefined();
    expect(existsSync(targetPath)).toBe(false);
    expect(partialFiles(directory)).toEqual([]);
    db.close();
  });

  it('retains failed-verification .upload across EPERM for abort retry and rolls back .bin when markStored throws (Round 7 #3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r7-3-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    for (const id of [
      'asset-verify-stage',
      'asset-verify-finish',
      'asset-mark-throw',
      'asset-mark-eperm',
    ]) {
      assets.register({
        id,
        kind: 'video',
        displayName: `${id}.mp4`,
        sha256: SHA256,
        bytes: BYTES.byteLength,
      });
    }
    const directory = join(root, 'originals');
    const targetPath = join(directory, `${SHA256}.bin`);
    let blockUploadUnlink = false;
    let blockBinUnlink = false;

    const writer = createLocalOriginalWriter({
      directory,
      assets,
      unlinkFile: async (path) => {
        const text = String(path);
        if (blockUploadUnlink && text.endsWith('.upload')) {
          throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
            code: 'EPERM',
          });
        }
        if (blockBinUnlink && text.endsWith('.bin')) {
          throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
            code: 'EPERM',
          });
        }
        await unlink(path);
      },
    });

    const wrongBytes = new Uint8Array(BYTES);
    wrongBytes[0] = wrongBytes[0]! ^ 0xff;

    // Gap A1: Checksum mismatch in stageProjectOriginalUpload + EPERM on .upload unlink:
    expect(await writer.beginOriginalUpload('asset-verify-stage', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('asset-verify-stage', 0, wrongBytes)).toEqual({
      ok: true,
    });
    blockUploadUnlink = true;
    expect(await writer.stageProjectOriginalUpload!('asset-verify-stage')).toEqual({
      ok: false,
      error: 'Original does not match its registered checksum',
    });
    expect(partialFiles(directory)).toHaveLength(1);
    // Repeated finish/stage calls cannot reuse or publish the failed upload:
    expect(await writer.stageProjectOriginalUpload!('asset-verify-stage')).toEqual({
      ok: false,
      error: 'Original upload is incomplete',
    });
    expect(await writer.finishOriginalUpload('asset-verify-stage')).toEqual({
      ok: false,
      error: 'Original upload is incomplete',
    });
    await expect(writer.abortOriginalUpload('asset-verify-stage')).rejects.toMatchObject({
      code: 'EPERM',
    });
    expect(partialFiles(directory)).toHaveLength(1);

    blockUploadUnlink = false;
    await expect(writer.abortOriginalUpload('asset-verify-stage')).resolves.toBeUndefined();
    expect(partialFiles(directory)).toEqual([]);

    // Gap A2: Checksum mismatch in direct finishOriginalUpload + EPERM on .upload unlink:
    expect(await writer.appendOriginalChunk('asset-verify-finish', 0, wrongBytes)).toEqual({
      ok: true,
    });
    blockUploadUnlink = true;
    expect(await writer.finishOriginalUpload('asset-verify-finish')).toEqual({
      ok: false,
      error: 'Original does not match its registered checksum',
    });
    expect(partialFiles(directory)).toHaveLength(1);
    await expect(writer.abortOriginalUpload('asset-verify-finish')).rejects.toMatchObject({
      code: 'EPERM',
    });

    blockUploadUnlink = false;
    await expect(writer.abortOriginalUpload('asset-verify-finish')).resolves.toBeUndefined();
    expect(partialFiles(directory)).toEqual([]);

    // Gap B1: markStored throws without EPERM -> immediately unlinks newly placed ${SHA256}.bin:
    const realMarkStored = assets.markStored.bind(assets);
    const markSpy = vi.spyOn(assets, 'markStored').mockImplementation((assetId, storedPath) => {
      if (assetId === 'asset-mark-throw' || assetId === 'asset-mark-eperm') {
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return realMarkStored(assetId, storedPath);
    });

    expect(await writer.beginOriginalUpload('asset-mark-throw', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('asset-mark-throw', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-mark-throw')).toEqual({ ok: true });
    expect(await writer.commitOriginalUpload('asset-mark-throw')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(existsSync(targetPath)).toBe(false);
    expect(partialFiles(directory)).toEqual([]);

    // Gap B2: markStored throws AND immediate .bin unlink hits EPERM -> retains ownership for rollback retry:
    expect(await writer.beginOriginalUpload('asset-mark-eperm', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('asset-mark-eperm', 0, BYTES)).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-mark-eperm')).toEqual({ ok: true });

    blockBinUnlink = true;
    expect(await writer.commitOriginalUpload('asset-mark-eperm')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(existsSync(targetPath)).toBe(true);
    await expect(
      writer.rollbackCommittedOriginalUpload!('asset-mark-eperm', {
        retireAssetRegistration: true,
      }),
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(existsSync(targetPath)).toBe(true);

    blockBinUnlink = false;
    await expect(
      writer.rollbackCommittedOriginalUpload!('asset-mark-eperm', {
        retireAssetRegistration: true,
      }),
    ).resolves.toBeUndefined();
    expect(existsSync(targetPath)).toBe(false);
    expect(assets.get('asset-mark-eperm')).toBeUndefined();
    expect(partialFiles(directory)).toEqual([]);
    markSpy.mockRestore();
    db.close();
  });

  it('retires SQLite registrations inside checksum serialization so concurrent rollbacks unlink the last session-created blob (Round 7 #4)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r7-4-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    for (const id of ['asset-1', 'asset-2']) {
      assets.register({
        id,
        kind: 'video',
        displayName: `${id}.mp4`,
        sha256: SHA256,
        bytes: BYTES.byteLength,
      });
    }
    const directory = join(root, 'originals');
    const targetPath = join(directory, `${SHA256}.bin`);

    let hasStoredReferenceCalls = 0;
    const realHasStoredReference = assets.hasStoredReference.bind(assets);
    vi.spyOn(assets, 'hasStoredReference').mockImplementation((storedPath, excluding) => {
      hasStoredReferenceCalls += 1;
      return realHasStoredReference(storedPath, excluding);
    });

    const writer = createLocalOriginalWriter({ directory, assets });
    for (const id of ['asset-1', 'asset-2']) {
      expect(await writer.beginOriginalUpload(id, BYTES.byteLength)).toEqual({ ok: true });
      expect(await writer.appendOriginalChunk(id, 0, BYTES)).toEqual({ ok: true });
      expect(await writer.stageProjectOriginalUpload!(id)).toEqual({ ok: true });
    }
    // asset-1 creates ${SHA256}.bin from absent; asset-2 reuses ${SHA256}.bin in the same session:
    expect(await writer.commitOriginalUpload('asset-1')).toEqual({ ok: true });
    expect(await writer.commitOriginalUpload('asset-2')).toEqual({ ok: true });
    expect(existsSync(targetPath)).toBe(true);

    // Concurrent rollbacks with retireAssetRegistration: true:
    await Promise.all([
      writer.rollbackCommittedOriginalUpload!('asset-1', { retireAssetRegistration: true }),
      writer.rollbackCommittedOriginalUpload!('asset-2', { retireAssetRegistration: true }),
    ]);

    expect(hasStoredReferenceCalls).toBeGreaterThanOrEqual(2);
    expect(assets.get('asset-1')).toBeUndefined();
    expect(assets.get('asset-2')).toBeUndefined();
    expect(existsSync(targetPath)).toBe(false);
    expect(partialFiles(directory)).toEqual([]);
    db.close();
  });

  it('refuses to reuse a pre-existing symlink at originals/${sha256}.bin and replaces it with a real regular file (Round 7 #5)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r7-5-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    assets.register({
      id: 'asset-symlink-replace',
      kind: 'video',
      displayName: 'symlink-replace.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    const directory = join(root, 'originals');
    mkdirSync(directory, { recursive: true });
    const externalPath = join(root, 'external-identical.bin');
    writeFileSync(externalPath, BYTES);
    const targetPath = join(directory, `${SHA256}.bin`);
    symlinkSync(externalPath, targetPath, 'file');
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);

    const writer = createLocalOriginalWriter({ directory, assets });
    expect(
      await writer.verifyStoredOriginal!({
        storedPath: targetPath,
        sha256: SHA256,
        bytes: BYTES.byteLength,
      }),
    ).toBe(false);

    expect(await writer.beginOriginalUpload('asset-symlink-replace', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await writer.appendOriginalChunk('asset-symlink-replace', 0, BYTES)).toEqual({
      ok: true,
    });
    expect(await writer.stageProjectOriginalUpload!('asset-symlink-replace')).toEqual({
      ok: true,
    });
    expect(await writer.commitOriginalUpload('asset-symlink-replace')).toEqual({ ok: true });

    const placedInfo = lstatSync(targetPath);
    expect(placedInfo.isSymbolicLink()).toBe(false);
    expect(placedInfo.isFile()).toBe(true);
    expect(readFileSync(targetPath)).toEqual(Buffer.from(BYTES));
    // External symlink target was never deleted or modified:
    expect(readFileSync(externalPath)).toEqual(Buffer.from(BYTES));
    expect(await writer.verifyStoredOriginal!(assets.get('asset-symlink-replace')!)).toBe(true);

    // Also refuse fail-closed if the originals directory itself is a symlink:
    const symlinkedDir = join(root, 'originals-link');
    symlinkSync(directory, symlinkedDir, 'junction');
    assets.register({
      id: 'asset-unsafe-dir',
      kind: 'video',
      displayName: 'unsafe-dir.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    const unsafeDirWriter = createLocalOriginalWriter({ directory: symlinkedDir, assets });
    expect(await unsafeDirWriter.storeOriginal('asset-unsafe-dir', BYTES)).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    db.close();
  });

  it('records rollback ownership immediately upon rename so post-rename verification read failures never strand originals/${sha256}.bin (Round 8 #3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r8-3-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    for (const id of [
      'asset-post-rename-commit-immediate',
      'asset-post-rename-finish-immediate',
      'asset-post-rename-store-immediate',
      'asset-post-rename-commit-eperm',
    ]) {
      assets.register({
        id,
        kind: 'video',
        displayName: `${id}.mp4`,
        sha256: SHA256,
        bytes: BYTES.byteLength,
      });
    }
    const directory = join(root, 'originals');
    const targetPath = join(directory, `${SHA256}.bin`);

    let renamedToTarget = false;
    let failPostRenameRead = false;
    let blockBinUnlink = false;

    const writer = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPath) {
          renamedToTarget = true;
        }
      },
      openFile: async (path, flags, mode) => {
        if (failPostRenameRead && renamedToTarget && String(path) === targetPath) {
          throw Object.assign(new Error('EIO: transient post-rename read failure'), {
            code: 'EIO',
          });
        }
        return open(path, flags, mode);
      },
      unlinkFile: async (path) => {
        if (
          blockBinUnlink &&
          (String(path) === targetPath || String(path).startsWith(`${targetPath}.`))
        ) {
          throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
            code: 'EPERM',
          });
        }
        await unlink(path);
      },
    });

    // 1) Staged commitOriginalUpload: post-rename read failure with immediate unlink removes .bin right away:
    expect(
      await writer.beginOriginalUpload('asset-post-rename-commit-immediate', BYTES.byteLength),
    ).toEqual({ ok: true });
    expect(
      await writer.appendOriginalChunk('asset-post-rename-commit-immediate', 0, BYTES),
    ).toEqual({ ok: true });
    expect(await writer.stageProjectOriginalUpload!('asset-post-rename-commit-immediate')).toEqual({
      ok: true,
    });
    renamedToTarget = false;
    failPostRenameRead = true;
    expect(await writer.commitOriginalUpload('asset-post-rename-commit-immediate')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(renamedToTarget).toBe(true);
    expect(existsSync(targetPath)).toBe(false);
    expect(assets.get('asset-post-rename-commit-immediate')?.storedPath).toBeUndefined();
    expect(partialFiles(directory)).toEqual([]);

    // 2) Direct finishOriginalUpload: post-rename read failure unlinks .bin immediately:
    expect(
      await writer.appendOriginalChunk('asset-post-rename-finish-immediate', 0, BYTES),
    ).toEqual({ ok: true });
    renamedToTarget = false;
    expect(await writer.finishOriginalUpload('asset-post-rename-finish-immediate')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(renamedToTarget).toBe(true);
    expect(existsSync(targetPath)).toBe(false);
    expect(partialFiles(directory)).toEqual([]);

    // 3) Direct storeOriginal: post-rename read failure unlinks .bin immediately:
    renamedToTarget = false;
    expect(await writer.storeOriginal('asset-post-rename-store-immediate', BYTES)).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(renamedToTarget).toBe(true);
    expect(existsSync(targetPath)).toBe(false);

    // 4) Staged commitOriginalUpload: post-rename read failure + EPERM on immediate unlink retains ownership so retry rollback removes .bin and retires row:
    expect(
      await writer.beginOriginalUpload('asset-post-rename-commit-eperm', BYTES.byteLength),
    ).toEqual({ ok: true });
    expect(await writer.appendOriginalChunk('asset-post-rename-commit-eperm', 0, BYTES)).toEqual({
      ok: true,
    });
    expect(await writer.stageProjectOriginalUpload!('asset-post-rename-commit-eperm')).toEqual({
      ok: true,
    });
    renamedToTarget = false;
    blockBinUnlink = true;
    expect(await writer.commitOriginalUpload('asset-post-rename-commit-eperm')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(renamedToTarget).toBe(true);
    expect(existsSync(targetPath)).toBe(true);

    // First rollback attempt while EPERM persists rejects without losing ownership:
    await expect(
      writer.rollbackCommittedOriginalUpload!('asset-post-rename-commit-eperm', {
        retireAssetRegistration: true,
      }),
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(existsSync(targetPath)).toBe(true);
    expect(assets.get('asset-post-rename-commit-eperm')).toBeDefined();

    // Second rollback attempt once EPERM clears deletes .bin and retires SQLite row:
    blockBinUnlink = false;
    await expect(
      writer.rollbackCommittedOriginalUpload!('asset-post-rename-commit-eperm', {
        retireAssetRegistration: true,
      }),
    ).resolves.toBeUndefined();
    expect(existsSync(targetPath)).toBe(false);
    expect(assets.get('asset-post-rename-commit-eperm')).toBeUndefined();
    expect(partialFiles(directory)).toEqual([]);
    db.close();
  });

  it('rejects originals/${sha256}.bin when replaced mid-hash during handle-pinned verification in both verifyStoredOriginal and placeVerifiedBlob (Round 8 #7)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r8-7-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    assets.register({
      id: 'asset-existing-swap',
      kind: 'video',
      displayName: 'existing-swap.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });
    assets.register({
      id: 'asset-publish-swap',
      kind: 'video',
      displayName: 'publish-swap.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
    });

    const directory = join(root, 'originals');
    mkdirSync(directory, { recursive: true });
    const targetPath = join(directory, `${SHA256}.bin`);
    const tamperedBytes = new Uint8Array(BYTES);
    tamperedBytes[0] = tamperedBytes[0]! ^ 0xff;
    let swapDuringNextTargetRead = false;
    let swapSeq = 0;

    const writer = createLocalOriginalWriter({
      directory,
      assets,
      openFile: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        if (swapDuringNextTargetRead && String(path) === targetPath) {
          swapDuringNextTargetRead = false;
          const realCreateReadStream = handle.createReadStream.bind(handle);
          handle.createReadStream = ((streamOptions) => {
            const stream = realCreateReadStream(streamOptions);
            let swapped = false;
            stream.on('data', () => {
              if (swapped) return;
              swapped = true;
              const displacedPath = join(root, `displaced-${++swapSeq}.bin`);
              renameSync(targetPath, displacedPath);
              writeFileSync(targetPath, tamperedBytes);
            });
            return stream;
          }) as typeof handle.createReadStream;
        }
        return handle;
      },
    });

    // 1) verifyStoredOriginal rejects a file whose pathname was swapped to another inode mid-hash even though the open handle hashed to SHA256:
    writeFileSync(targetPath, BYTES);
    assets.markStored('asset-existing-swap', targetPath);
    expect(await writer.verifyStoredOriginal!(assets.get('asset-existing-swap')!)).toBe(true);

    swapDuringNextTargetRead = true;
    expect(await writer.verifyStoredOriginal!(assets.get('asset-existing-swap')!)).toBe(false);
    rmSync(targetPath, { force: true });
    assets.remove('asset-existing-swap');

    // 2) Round 9 #6: commitOriginalUpload post-rename verification rejects a mid-hash pathname swap to a foreign inode,
    // refuses markStored, AND preserves the external replacement inode that our writer never published:
    let swapAfterRenameArmed = false;
    let externalReplacementIno: bigint | undefined;
    const swapOnPostRenameWriter = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPath) {
          swapAfterRenameArmed = true;
        }
      },
      openFile: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        if (swapAfterRenameArmed && String(path) === targetPath) {
          swapAfterRenameArmed = false;
          const realCreateReadStream = handle.createReadStream.bind(handle);
          handle.createReadStream = ((streamOptions) => {
            const stream = realCreateReadStream(streamOptions);
            let swapped = false;
            stream.on('data', () => {
              if (swapped) return;
              swapped = true;
              const displacedPath = join(root, `displaced-publish-${++swapSeq}.bin`);
              renameSync(targetPath, displacedPath);
              writeFileSync(targetPath, tamperedBytes);
              externalReplacementIno = lstatSync(targetPath, { bigint: true }).ino;
            });
            return stream;
          }) as typeof handle.createReadStream;
        }
        return handle;
      },
    });

    expect(
      await swapOnPostRenameWriter.beginOriginalUpload('asset-publish-swap', BYTES.byteLength),
    ).toEqual({ ok: true });
    expect(
      await swapOnPostRenameWriter.appendOriginalChunk('asset-publish-swap', 0, BYTES),
    ).toEqual({ ok: true });
    expect(await swapOnPostRenameWriter.stageProjectOriginalUpload!('asset-publish-swap')).toEqual({
      ok: true,
    });
    expect(await swapOnPostRenameWriter.commitOriginalUpload('asset-publish-swap')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(assets.get('asset-publish-swap')?.storedPath).toBeUndefined();
    expect(existsSync(targetPath)).toBe(true);
    expect(externalReplacementIno).toBeDefined();
    expect(lstatSync(targetPath, { bigint: true }).ino).toBe(externalReplacementIno);
    expect(readFileSync(targetPath).equals(tamperedBytes)).toBe(true);
    rmSync(targetPath, { force: true });

    // 3) Round 9 #5: Same-inode in-place equal-length rewrite after the stream chunk is read (preserving dev, ino, size,
    // and even backdated mtime) is rejected by verifyStoredOriginal AND post-rename commitOriginalUpload (which DO unlink our own placed inode):
    assets.register({
      id: 'asset-same-inode-verify',
      kind: 'video',
      displayName: 'same-inode.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });
    assets.register({
      id: 'asset-same-inode-publish',
      kind: 'video',
      displayName: 'same-inode-publish.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });

    let rewriteSameInodeOnNextRead = false;
    let sameInodePostRenameArmed = false;
    let observedInoBeforeRewrite: bigint | undefined;
    let observedInoAfterRewrite: bigint | undefined;
    const sameInodeWriter = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (sameInodePostRenameArmed && String(newPath) === targetPath) {
          rewriteSameInodeOnNextRead = true;
          sameInodePostRenameArmed = false;
        }
      },
      openFile: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        if (rewriteSameInodeOnNextRead && String(path) === targetPath) {
          rewriteSameInodeOnNextRead = false;
          const realCreateReadStream = handle.createReadStream.bind(handle);
          handle.createReadStream = ((streamOptions) => {
            const stream = realCreateReadStream(streamOptions);
            let rewritten = false;
            stream.on('data', () => {
              if (rewritten) return;
              rewritten = true;
              const statBefore = lstatSync(targetPath, { bigint: true });
              observedInoBeforeRewrite = statBefore.ino;
              const fd = openSync(targetPath, 'r+');
              try {
                writeSync(fd, tamperedBytes, 0, tamperedBytes.byteLength, 0);
              } finally {
                closeSync(fd);
              }
              utimesSync(targetPath, statBefore.atime, statBefore.mtime);
              observedInoAfterRewrite = lstatSync(targetPath, { bigint: true }).ino;
            });
            return stream;
          }) as typeof handle.createReadStream;
        }
        return handle;
      },
    });

    expect(await sameInodeWriter.storeOriginal('asset-same-inode-verify', BYTES)).toEqual({
      ok: true,
    });
    rewriteSameInodeOnNextRead = true;
    expect(
      await sameInodeWriter.verifyStoredOriginal!(assets.get('asset-same-inode-verify')!),
    ).toBe(false);
    expect(observedInoBeforeRewrite).toBeDefined();
    expect(observedInoAfterRewrite).toBe(observedInoBeforeRewrite);
    rmSync(targetPath, { force: true });
    assets.remove('asset-same-inode-verify');

    expect(
      await sameInodeWriter.beginOriginalUpload('asset-same-inode-publish', BYTES.byteLength),
    ).toEqual({ ok: true });
    expect(await sameInodeWriter.appendOriginalChunk('asset-same-inode-publish', 0, BYTES)).toEqual(
      { ok: true },
    );
    expect(await sameInodeWriter.stageProjectOriginalUpload!('asset-same-inode-publish')).toEqual({
      ok: true,
    });
    sameInodePostRenameArmed = true;
    expect(await sameInodeWriter.commitOriginalUpload('asset-same-inode-publish')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(assets.get('asset-same-inode-publish')?.storedPath).toBeUndefined();
    // Because the inode at targetPath WAS our placed inode (not a foreign replacement), rollback unlinked it:
    expect(existsSync(targetPath)).toBe(false);

    // 4) Round 9 #7: Ordinary finishOriginalUpload and storeOriginal retry failed-placement unlink via abortOriginalUpload and abortAllOriginalUploads once transient EPERM clears:
    assets.register({
      id: 'asset-ordinary-finish-eperm',
      kind: 'video',
      displayName: 'ordinary-finish.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });
    assets.register({
      id: 'asset-ordinary-store-eperm',
      kind: 'video',
      displayName: 'ordinary-store.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });

    let failOrdinaryPostRenameOpen = false;
    let blockOrdinaryTargetUnlink = false;
    let ordinaryUnlinkAttempts = 0;
    const ordinaryRetryWriter = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPath) {
          failOrdinaryPostRenameOpen = true;
        }
      },
      openFile: async (path, flags, mode) => {
        if (failOrdinaryPostRenameOpen && String(path) === targetPath) {
          failOrdinaryPostRenameOpen = false;
          throw Object.assign(new Error('EIO: post-rename read failure'), { code: 'EIO' });
        }
        return open(path, flags, mode);
      },
      unlinkFile: async (path) => {
        if (String(path) === targetPath || String(path).startsWith(`${targetPath}.`)) {
          ordinaryUnlinkAttempts += 1;
          if (blockOrdinaryTargetUnlink) {
            throw Object.assign(new Error('EPERM: transient lock on .bin'), { code: 'EPERM' });
          }
        }
        await unlink(path);
      },
    });

    // 4a) Ordinary chunked finishOriginalUpload -> post-rename read failure + EPERM -> clear EPERM -> abortOriginalUpload retries unlink:
    expect(
      await ordinaryRetryWriter.beginOriginalUpload(
        'asset-ordinary-finish-eperm',
        BYTES.byteLength,
      ),
    ).toEqual({ ok: true });
    expect(
      await ordinaryRetryWriter.appendOriginalChunk('asset-ordinary-finish-eperm', 0, BYTES),
    ).toEqual({ ok: true });
    blockOrdinaryTargetUnlink = true;
    expect(await ordinaryRetryWriter.finishOriginalUpload('asset-ordinary-finish-eperm')).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(ordinaryUnlinkAttempts).toBe(1);
    expect(existsSync(targetPath)).toBe(true);

    blockOrdinaryTargetUnlink = false;
    await ordinaryRetryWriter.abortOriginalUpload('asset-ordinary-finish-eperm');
    expect(ordinaryUnlinkAttempts).toBe(2);
    expect(existsSync(targetPath)).toBe(false);

    // 4b) Ordinary storeOriginal -> post-rename read failure + EPERM -> clear EPERM -> abortAllOriginalUploads retries unlink:
    ordinaryUnlinkAttempts = 0;
    blockOrdinaryTargetUnlink = true;
    expect(await ordinaryRetryWriter.storeOriginal('asset-ordinary-store-eperm', BYTES)).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    expect(ordinaryUnlinkAttempts).toBe(1);
    expect(existsSync(targetPath)).toBe(true);

    blockOrdinaryTargetUnlink = false;
    await ordinaryRetryWriter.abortAllOriginalUploads();
    expect(ordinaryUnlinkAttempts).toBe(2);
    expect(existsSync(targetPath)).toBe(false);
    db.close();
  });

  it('restores a foreign replacement arriving between lstat(target) and rename(target, quarantine) and resolves distinct uploadId -> assetId failed placements during in-flight shutdown (Round 10 #5 & #6)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r10-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    const directory = join(root, 'originals');
    const targetPath = join(directory, `${SHA256}.bin`);

    // --- Round 10 #5: Foreign replacement arrives right AFTER lstat(target) checks identity and right BEFORE rename(target, quarantine) ---
    assets.register({
      id: 'asset-r10-race-victim',
      kind: 'video',
      displayName: 'r10-race.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });

    const foreignReplacementBytes = Buffer.from('external-replacement-between-lstat-and-rename');
    let placedInoAtTarget: bigint | undefined;
    let armPostVerifySwapBetweenLstatAndRename = false;
    let expectedForeignStat: ReturnType<typeof lstatSync> | undefined;

    const raceWriter = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPath && placedInoAtTarget === undefined) {
          placedInoAtTarget = lstatSync(targetPath, { bigint: true }).ino;
        }
      },
      lstatFile: (async (path: Parameters<typeof lstat>[0], opts?: Parameters<typeof lstat>[1]) => {
        const result = await lstat(path, opts as never);
        if (
          armPostVerifySwapBetweenLstatAndRename &&
          String(path) === targetPath &&
          typeof result.ino === 'bigint' &&
          result.ino === placedInoAtTarget
        ) {
          armPostVerifySwapBetweenLstatAndRename = false;
          // External writer replaces targetPath AFTER lstat(targetPath) returned our placed inode
          // and BEFORE unlinkPlacedTargetIfMatchingIdentity calls rename(targetPath, quarantine):
          const displacedOurPlacedPath = join(root, 'displaced-our-placed-inode.bin');
          renameSync(targetPath, displacedOurPlacedPath);
          const incomingForeignTemp = join(root, 'incoming-foreign-replacement.tmp');
          writeFileSync(incomingForeignTemp, foreignReplacementBytes);
          renameSync(incomingForeignTemp, targetPath);
          expectedForeignStat = lstatSync(targetPath, { bigint: true });
        }
        return result;
      }) as typeof lstat,
    });

    expect(await raceWriter.beginOriginalUpload('upload-r10-race', BYTES.byteLength)).toEqual({
      ok: true,
    });
    expect(await raceWriter.appendOriginalChunk('upload-r10-race', 0, BYTES)).toEqual({
      ok: true,
    });
    expect(
      await raceWriter.stageProjectOriginalUpload!('upload-r10-race', 'asset-r10-race-victim'),
    ).toEqual({ ok: true });
    expect(await raceWriter.commitOriginalUpload('upload-r10-race')).toEqual({ ok: true });
    expect(placedInoAtTarget).toBeDefined();

    armPostVerifySwapBetweenLstatAndRename = true;
    await raceWriter.rollbackCommittedOriginalUpload!('asset-r10-race-victim', {
      retireAssetRegistration: true,
    });

    expect(expectedForeignStat).toBeDefined();
    expect(existsSync(targetPath)).toBe(true);
    const survivingStat = lstatSync(targetPath, { bigint: true });
    expect(survivingStat.dev).toBe(expectedForeignStat!.dev);
    expect(survivingStat.ino).toBe(expectedForeignStat!.ino);
    expect(survivingStat.ino).not.toBe(placedInoAtTarget);
    expect(readFileSync(targetPath).equals(foreignReplacementBytes)).toBe(true);
    expect(readdirSync(directory).filter((name) => name.includes('rollback-verify'))).toEqual([]);
    rmSync(targetPath, { force: true });

    // --- Round 10 #6: finishOriginalUpload('upload-id-A', 'asset-id-B') (uploadId !== assetId) in flight when abortAllOriginalUploads() starts ---
    const bytesB = new TextEncoder().encode('round10-distinct-upload-and-asset-id-bytes');
    const shaB = createHash('sha256').update(bytesB).digest('hex');
    const targetPathB = join(directory, `${shaB}.bin`);

    assets.register({
      id: 'asset-id-B',
      kind: 'video',
      displayName: 'dropped-distinct.mp4',
      sha256: shaB,
      bytes: bytesB.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });

    let pauseInFlightPublish = true;
    let enteredInFlightPublish = false;
    let releaseInFlightPublish!: () => void;
    let failPostRenameOpenB = false;
    let blockUnlinkB = true;
    let unlinkAttemptsB = 0;

    const distinctAliasWriter = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPathB) {
          failPostRenameOpenB = true;
          if (pauseInFlightPublish) {
            pauseInFlightPublish = false;
            enteredInFlightPublish = true;
            await new Promise<void>((resolve) => {
              releaseInFlightPublish = resolve;
            });
          }
        }
      },
      openFile: async (path, flags, mode) => {
        if (failPostRenameOpenB && String(path) === targetPathB) {
          failPostRenameOpenB = false;
          throw Object.assign(new Error('EIO: post-rename read failure'), { code: 'EIO' });
        }
        return open(path, flags, mode);
      },
      unlinkFile: async (path) => {
        if (String(path) === targetPathB || String(path).startsWith(`${targetPathB}.`)) {
          unlinkAttemptsB += 1;
          if (blockUnlinkB) {
            throw Object.assign(new Error('EPERM: transient lock on distinct asset .bin'), {
              code: 'EPERM',
            });
          }
        }
        await unlink(path);
      },
    });

    expect(await distinctAliasWriter.beginOriginalUpload('upload-id-A', bytesB.byteLength)).toEqual(
      { ok: true },
    );
    expect(await distinctAliasWriter.appendOriginalChunk('upload-id-A', 0, bytesB)).toEqual({
      ok: true,
    });

    // Start finishOriginalUpload('upload-id-A', 'asset-id-B') where uploadId !== assetId, and pause BEFORE failure is recorded:
    const inFlightFinish = distinctAliasWriter.finishOriginalUpload('upload-id-A', 'asset-id-B');
    await vi.waitFor(() => {
      expect(enteredInFlightPublish).toBe(true);
    });

    // Start shutdown abortAllOriginalUploads() WHILE finishOriginalUpload('upload-id-A', 'asset-id-B') is still in flight!
    // First test transient EPERM during that shutdown drain so we verify BOTH in-flight alias discovery AND retry:
    const firstShutdown = distinctAliasWriter.abortAllOriginalUploads();
    releaseInFlightPublish();

    expect(await inFlightFinish).toEqual({
      ok: false,
      error: 'Original could not be stored',
    });
    // Shutdown drained the queued finishOriginalUpload, discovered 'asset-id-B', and attempted rollback unlink (which hit EPERM):
    await expect(firstShutdown).rejects.toMatchObject({ code: 'EPERM' });
    expect(unlinkAttemptsB).toBeGreaterThanOrEqual(2);
    expect(existsSync(targetPathB)).toBe(true);

    // Clear EPERM -> abortOriginalUpload('upload-id-A') (using ONLY uploadId!) resolves 'asset-id-B' alias and deletes ${shaB}.bin:
    blockUnlinkB = false;
    await distinctAliasWriter.abortOriginalUpload('upload-id-A');
    expect(existsSync(targetPathB)).toBe(false);

    // Also verify immediate single-shot abortAllOriginalUploads() while another distinct uploadId !== assetId finish is in flight (no EPERM):
    const bytesD = new TextEncoder().encode('round10-distinct-upload-C-asset-D-immediate-shutdown');
    const shaD = createHash('sha256').update(bytesD).digest('hex');
    const targetPathD = join(directory, `${shaD}.bin`);
    assets.register({
      id: 'asset-id-D',
      kind: 'video',
      displayName: 'dropped-distinct-2.mp4',
      sha256: shaD,
      bytes: bytesD.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });

    let enteredPublishD = false;
    let releasePublishD!: () => void;
    let failPostRenameOpenD = false;
    const immediateShutdownWriter = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPathD && !enteredPublishD) {
          failPostRenameOpenD = true;
          enteredPublishD = true;
          await new Promise<void>((resolve) => {
            releasePublishD = resolve;
          });
        }
      },
      openFile: async (path, flags, mode) => {
        if (failPostRenameOpenD && String(path) === targetPathD) {
          failPostRenameOpenD = false;
          throw Object.assign(new Error('EIO: post-rename read failure D'), { code: 'EIO' });
        }
        return open(path, flags, mode);
      },
    });

    expect(
      await immediateShutdownWriter.beginOriginalUpload('upload-id-C', bytesD.byteLength),
    ).toEqual({ ok: true });
    expect(await immediateShutdownWriter.appendOriginalChunk('upload-id-C', 0, bytesD)).toEqual({
      ok: true,
    });
    const finishC = immediateShutdownWriter.finishOriginalUpload('upload-id-C', 'asset-id-D');
    await vi.waitFor(() => {
      expect(enteredPublishD).toBe(true);
    });
    // Temporarily block unlink ONLY inside finishC's own rollbackUnmarkedPlacement so pendingFailedPlacements.add('asset-id-D')
    // is recorded AFTER abortAllOriginalUploads() has already started waiting!
    let blockFinishUnlinkOnce = true;
    const immediateShutdownWriter2 = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPathD && !enteredPublishD) {
          failPostRenameOpenD = true;
          enteredPublishD = true;
          await new Promise<void>((resolve) => {
            releasePublishD = resolve;
          });
        }
      },
      openFile: async (path, flags, mode) => {
        if (failPostRenameOpenD && String(path) === targetPathD) {
          failPostRenameOpenD = false;
          throw Object.assign(new Error('EIO: post-rename read failure D2'), { code: 'EIO' });
        }
        return open(path, flags, mode);
      },
      unlinkFile: async (path) => {
        if (
          blockFinishUnlinkOnce &&
          (String(path) === targetPathD || String(path).startsWith(`${targetPathD}.`))
        ) {
          blockFinishUnlinkOnce = false;
          throw Object.assign(new Error('EPERM: transient during finish rollback only'), {
            code: 'EPERM',
          });
        }
        await unlink(path);
      },
    });
    releasePublishD();
    await finishC;
    await immediateShutdownWriter.abortAllOriginalUploads();

    enteredPublishD = false;
    expect(
      await immediateShutdownWriter2.beginOriginalUpload('upload-id-C2', bytesD.byteLength),
    ).toEqual({ ok: true });
    expect(await immediateShutdownWriter2.appendOriginalChunk('upload-id-C2', 0, bytesD)).toEqual({
      ok: true,
    });
    const finishC2 = immediateShutdownWriter2.finishOriginalUpload('upload-id-C2', 'asset-id-D');
    await vi.waitFor(() => {
      expect(enteredPublishD).toBe(true);
    });
    // Start abortAllOriginalUploads() BEFORE finishC2 finishes or records pendingFailedPlacements('asset-id-D'):
    const shutdownPromise = immediateShutdownWriter2.abortAllOriginalUploads();
    releasePublishD();
    expect(await finishC2).toEqual({ ok: false, error: 'Original could not be stored' });
    await shutdownPromise;
    expect(existsSync(targetPathD)).toBe(false);
    expect(readdirSync(directory).filter((name) => name.endsWith('.bin'))).toEqual([]);
    db.close();
  });

  it('preserves BOTH foreign replacements when a second external write hits EEXIST during quarantine mismatch restore (Round 11)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-media-chunked-r11-'));
    tempDirs.push(root);
    const db = new DatabaseSync(':memory:');
    ensureLocalAssetSchema(db);
    const assets = new SqliteLocalAssetStore(db, () => 'T0');
    const directory = join(root, 'originals');
    const targetPath = join(directory, `${SHA256}.bin`);

    assets.register({
      id: 'asset-r11-double-race',
      kind: 'video',
      displayName: 'r11-double-race.mp4',
      sha256: SHA256,
      bytes: BYTES.byteLength,
      descriptor: { mimeType: 'video/mp4' },
    });

    const foreignR1Bytes = Buffer.from('foreign-replacement-R1-must-never-be-unlinked');
    const foreignR2Bytes = Buffer.from('second-foreign-replacement-R2-causes-link-EEXIST');
    let placedInoAtTarget: bigint | undefined;
    let armSwapR1BeforeRename = false;
    let armPlaceR2BeforeLink = false;
    let expectedR1Stat: ReturnType<typeof lstatSync> | undefined;
    let expectedR2Stat: ReturnType<typeof lstatSync> | undefined;

    const doubleRaceWriter = createLocalOriginalWriter({
      directory,
      assets,
      renameFile: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (String(newPath) === targetPath && placedInoAtTarget === undefined) {
          placedInoAtTarget = lstatSync(targetPath, { bigint: true }).ino;
        }
      },
      lstatFile: (async (path: Parameters<typeof lstat>[0], opts?: Parameters<typeof lstat>[1]) => {
        const result = await lstat(path, opts as never);
        if (
          armSwapR1BeforeRename &&
          String(path) === targetPath &&
          typeof result.ino === 'bigint' &&
          result.ino === placedInoAtTarget
        ) {
          armSwapR1BeforeRename = false;
          armPlaceR2BeforeLink = true;
          // 1st external writer replaces our placed inode F with R1 right before rename(target, quarantine):
          renameSync(targetPath, join(root, 'displaced-placed-F.bin'));
          const r1Temp = join(root, 'incoming-R1.tmp');
          writeFileSync(r1Temp, foreignR1Bytes);
          renameSync(r1Temp, targetPath);
          expectedR1Stat = lstatSync(targetPath, { bigint: true });
        } else if (
          armPlaceR2BeforeLink &&
          String(path).includes('.rollback-verify.bin') &&
          expectedR1Stat !== undefined &&
          typeof result.ino === 'bigint' &&
          result.ino === expectedR1Stat.ino
        ) {
          armPlaceR2BeforeLink = false;
          // 2nd external writer creates R2 at targetPath right BEFORE link(quarantine, target) runs,
          // forcing link(quarantine, target) to fail with EEXIST while quarantine is the sole link to R1!
          const r2Temp = join(root, 'incoming-R2.tmp');
          writeFileSync(r2Temp, foreignR2Bytes);
          renameSync(r2Temp, targetPath);
          expectedR2Stat = lstatSync(targetPath, { bigint: true });
        }
        return result;
      }) as typeof lstat,
    });

    expect(
      await doubleRaceWriter.beginOriginalUpload('upload-r11-double', BYTES.byteLength),
    ).toEqual({ ok: true });
    expect(await doubleRaceWriter.appendOriginalChunk('upload-r11-double', 0, BYTES)).toEqual({
      ok: true,
    });
    expect(
      await doubleRaceWriter.stageProjectOriginalUpload!(
        'upload-r11-double',
        'asset-r11-double-race',
      ),
    ).toEqual({ ok: true });
    expect(await doubleRaceWriter.commitOriginalUpload('upload-r11-double')).toEqual({ ok: true });
    expect(placedInoAtTarget).toBeDefined();

    armSwapR1BeforeRename = true;
    await doubleRaceWriter.rollbackCommittedOriginalUpload!('asset-r11-double-race', {
      retireAssetRegistration: true,
    });

    // R2 must remain intact at targetPath:
    expect(expectedR1Stat).toBeDefined();
    expect(expectedR2Stat).toBeDefined();
    expect(existsSync(targetPath)).toBe(true);
    const liveTargetStat = lstatSync(targetPath, { bigint: true });
    expect(liveTargetStat.dev).toBe(expectedR2Stat!.dev);
    expect(liveTargetStat.ino).toBe(expectedR2Stat!.ino);
    expect(readFileSync(targetPath).equals(foreignR2Bytes)).toBe(true);

    // R1 must NEVER be unlinked: it must be preserved intact under `.preserved-foreign-<uuid>.bin` with its exact inode & bytes!
    expect(readdirSync(directory).filter((name) => name.includes('rollback-verify'))).toEqual([]);
    const preservedR1Files = readdirSync(directory).filter((name) =>
      name.startsWith(`${SHA256}.bin.preserved-foreign-`),
    );
    expect(preservedR1Files).toHaveLength(1);
    const preservedR1Path = join(directory, preservedR1Files[0]!);
    const preservedR1Stat = lstatSync(preservedR1Path, { bigint: true });
    expect(preservedR1Stat.dev).toBe(expectedR1Stat!.dev);
    expect(preservedR1Stat.ino).toBe(expectedR1Stat!.ino);
    expect(readFileSync(preservedR1Path).equals(foreignR1Bytes)).toBe(true);

    // Even a subsequent rollback / shutdown sweep must never delete R1 or R2:
    await doubleRaceWriter.rollbackCommittedOriginalUpload!('asset-r11-double-race', {
      retireAssetRegistration: true,
    });
    await doubleRaceWriter.abortAllOriginalUploads();
    expect(readFileSync(targetPath).equals(foreignR2Bytes)).toBe(true);
    expect(readFileSync(preservedR1Path).equals(foreignR1Bytes)).toBe(true);
    db.close();
  });
});
