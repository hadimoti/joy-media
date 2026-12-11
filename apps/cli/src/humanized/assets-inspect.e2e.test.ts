import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandbox, REPO_ROOT, type Sandbox } from './harness.js';

function pngChunk(type: string, content: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + content.length);
  chunk.writeUInt32BE(content.length);
  chunk.write(type, 4);
  content.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function syntheticPng(mode: 'valid' | 'filter' | 'extra-stream' | 'interlaced'): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  header[12] = mode === 'interlaced' ? 1 : 0;
  const row = Buffer.from([mode === 'filter' ? 5 : 0, 255, 0, 60, 255, 18, 22, 240, 128]);
  const compressed = deflateSync(row);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', compressed.subarray(0, 4)),
    pngChunk(
      'IDAT',
      Buffer.concat([
        compressed.subarray(4),
        mode === 'extra-stream' ? Buffer.from([1, 2, 3]) : Buffer.alloc(0),
      ]),
    ),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('saved asset inspection through separate CLI processes', () => {
  let sandbox: Sandbox;
  beforeEach(() => {
    sandbox = createSandbox('native-asset-inspect');
  });
  afterEach(() => sandbox.cleanup());

  it('checks the exact bound bytes and reports a changed, missing, or wrong-project original', async () => {
    const profile = sandbox.path('native profile');
    mkdirSync(profile);
    const database = join(profile, 'asset inspect.sqlite3');
    const db = ['--sqlite-path', database, '--format=json'];
    const created = await sandbox.run([
      'project',
      'create',
      'Synthetic asset inspect',
      '--native',
      '--idempotency-key',
      'synthetic-asset-inspect',
      ...db,
    ]);
    expect(created.code, created.all).toBe(0);
    const { projectId } = created.json<{ result: { projectId: string } }>().result;
    const wav = sandbox.path('spaced reference.wav');
    writeFileSync(wav, readFileSync(join(REPO_ROOT, 'packages/test-fixtures/media/audio.wav')));
    const imported = await sandbox.run(['assets', 'import', wav, '--project', projectId, ...db]);
    expect(imported.code, imported.all).toBe(0);
    const { assetId, revision, sha256 } = imported.json<{
      result: { assetId: string; revision: string; sha256: string };
    }>().result;
    const probe = ['assets', 'inspect', assetId, '--project', projectId, ...db];
    const ready = await sandbox.run([...probe, '--expected-revision', revision]);
    expect(ready.code, ready.all).toBe(0);
    expect(ready.json()).toMatchObject({
      command: 'assets inspect',
      projectId,
      baseRevision: revision,
      result: { assetId, mediaKind: 'audio', sha256, state: 'verified' },
    });

    const alias = sandbox.path('alternate profile route');
    symlinkSync(profile, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const aliased = await sandbox.run([
      'assets',
      'inspect',
      assetId,
      '--project',
      projectId,
      '--sqlite-path',
      join(alias, 'asset inspect.sqlite3'),
      '--format=json',
    ]);
    expect(aliased.code, aliased.all).toBe(0);
    expect(aliased.json()).toMatchObject({ result: { state: 'verified', baseRevision: revision } });

    const native = join(profile, 'media', 'originals', sha256 + '.bin');
    const bytes = readFileSync(native);
    bytes[bytes.length - 1]! ^= 0xff;
    writeFileSync(native, bytes);
    const changed = await sandbox.run(probe);
    expect(changed.code, changed.all).toBe(0);
    expect(changed.json()).toMatchObject({ result: { state: 'changed', baseRevision: revision } });
    renameSync(native, native + '.retained');
    const missing = await sandbox.run(probe);
    expect(missing.code, missing.all).toBe(0);
    expect(missing.json()).toMatchObject({ result: { state: 'missing', baseRevision: revision } });

    const counterfeit = sandbox.path('wrong source.wav');
    writeFileSync(counterfeit, bytes);
    const badRelink = await sandbox.run([
      'assets',
      'relink',
      assetId,
      counterfeit,
      '--project',
      projectId,
      ...db,
    ]);
    expect(badRelink.code).toBe(1);
    expect(badRelink.json()).toMatchObject({ error: { code: 'ASSET_RELINK_MISMATCH' } });
    expect((await sandbox.run(probe)).json()).toMatchObject({ result: { state: 'missing' } });

    const libraryCatalog = join(sandbox.home, 'joy-media-assets', 'catalog.json');
    expect(existsSync(libraryCatalog)).toBe(true);
    renameSync(libraryCatalog, libraryCatalog + '.retained');

    const renamedSource = sandbox.path('replacement filename.wav');
    writeFileSync(renamedSource, readFileSync(wav));
    const restored = await sandbox.run([
      'assets',
      'relink',
      assetId,
      renamedSource,
      '--project',
      projectId,
      '--expected-revision',
      revision,
      ...db,
    ]);
    expect(restored.code, restored.all).toBe(0);
    expect(restored.json()).toMatchObject({
      result: { kind: 'asset-relinked', assetId, revision, displayName: 'spaced reference.wav' },
    });
    expect((await sandbox.run(probe)).json()).toMatchObject({
      result: { state: 'verified', baseRevision: revision },
    });

    expect(existsSync(libraryCatalog)).toBe(false);

    const other = await sandbox.run([
      'project',
      'create',
      'Other synthetic project',
      '--native',
      '--idempotency-key',
      'synthetic-other-project',
      ...db,
    ]);
    const otherId = other.json<{ result: { projectId: string } }>().result.projectId;
    const refused = await sandbox.run(['assets', 'inspect', assetId, '--project', otherId, ...db]);
    expect(refused.code, refused.all).toBe(1);
    expect(refused.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
    const reopened = await sandbox.run(['project', 'open', projectId, ...db]);
    expect(reopened.json()).toMatchObject({ result: { revision } });
  });

  it('imports and relinks a bounded PNG while corrupt and unsupported images have no side effects', async () => {
    const profile = sandbox.path('native png profile');
    mkdirSync(profile);
    const database = join(profile, 'joy-media.sqlite3');
    const db = ['--sqlite-path', database, '--format=json'];
    const created = await sandbox.run([
      'project',
      'create',
      'PNG asset safety',
      '--native',
      '--idempotency-key',
      'synthetic-png-asset',
      ...db,
    ]);
    expect(created.code, created.all).toBe(0);
    const { projectId, revision: before } = created.json<{
      result: { projectId: string; revision: string };
    }>().result;
    const png = sandbox.path('Synthetic palette.png');
    const valid = syntheticPng('valid');
    const badCrc = Buffer.from(valid);
    badCrc[45]! ^= 1;
    const negative = [
      [badCrc, 'ASSET_MEDIA_INVALID'],
      [valid.subarray(0, -1), 'ASSET_MEDIA_INVALID'],
      [syntheticPng('extra-stream'), 'ASSET_MEDIA_INVALID'],
      [syntheticPng('filter'), 'ASSET_MEDIA_INVALID'],
      [syntheticPng('interlaced'), 'ASSET_MEDIA_UNSUPPORTED'],
    ] as const;
    for (const [bytes, errorCode] of negative) {
      writeFileSync(png, bytes);
      const refused = await sandbox.run(['assets', 'import', png, '--project', projectId, ...db]);
      expect(refused.code, refused.all).toBe(1);
      expect(refused.json()).toMatchObject({ error: { code: errorCode } });
    }
    expect(existsSync(join(profile, 'media'))).toBe(false);
    const catalog = join(sandbox.home, 'joy-media-assets', 'catalog.json');
    expect(existsSync(catalog)).toBe(false);
    expect((await sandbox.run(['project', 'open', projectId, ...db])).json()).toMatchObject({
      result: { revision: before },
    });

    writeFileSync(png, valid);
    const imported = await sandbox.run(['assets', 'import', png, '--project', projectId, ...db]);
    expect(imported.code, imported.all).toBe(0);
    expect(imported.json()).toMatchObject({
      result: {
        mediaKind: 'image',
        displayName: 'Synthetic palette.png',
        descriptor: { mimeType: 'image/png', width: 2, height: 1 },
      },
    });
    const { assetId, sha256, revision } = imported.json<{
      result: { assetId: string; sha256: string; revision: string };
    }>().result;
    const original = join(profile, 'media', 'originals', sha256 + '.bin');
    const library = join(sandbox.home, 'joy-media-assets', 'image', assetId);
    expect(readFileSync(original)).toEqual(valid);
    expect(readFileSync(library)).toEqual(valid);
    renameSync(original, original + '.retained');
    const restored = await sandbox.run([
      'assets',
      'relink',
      assetId,
      png,
      '--project',
      projectId,
      '--expected-revision',
      revision,
      ...db,
    ]);
    expect(restored.code, restored.all).toBe(0);
    expect(restored.json()).toMatchObject({ result: { assetId, revision, restored: true } });
    expect(readFileSync(original)).toEqual(valid);

    const place = [
      'edit',
      'prepare',
      'timeline.insertExistingAsset',
      '--asset',
      assetId,
      '--start',
      '0.2',
      '--duration',
      '0.8',
      '--project',
      projectId,
      '--expected-revision',
      revision,
      ...db,
    ];
    const wrongTrack = await sandbox.run([...place, '--track', 'track-1']);
    expect(wrongTrack.code, wrongTrack.all).toBe(2);
    expect(wrongTrack.json()).toMatchObject({ error: { code: 'EDIT_MEDIA_TRACK_MISMATCH' } });
    const prepared = await sandbox.run([...place, '--track', 'track-0']);
    expect(prepared.code, prepared.all).toBe(0);
    const reviewed = prepared.json<{ result: { operation: { clipId: string } } }>().result;
    const plan = sandbox.path('reviewed image placement.json');
    writeFileSync(plan, JSON.stringify(reviewed));
    const apply = ['edit', 'apply', plan, '--apply', '--project', projectId, ...db];
    const committed = await sandbox.run(apply);
    expect(committed.code, committed.all).toBe(0);
    expect((await sandbox.run(apply)).json()).toMatchObject({
      result: committed.json<{ result: object }>().result,
    });

    const listed = await sandbox.run(['timeline', 'query', '--project', projectId, ...db]);
    expect(listed.code, listed.all).toBe(0);
    expect(listed.all).toContain(reviewed.operation.clipId);
    expect(listed.all).toContain(assetId);
    const undone = await sandbox.run([
      'edit',
      'undo',
      plan,
      '--apply',
      '--project',
      projectId,
      ...db,
    ]);
    expect(undone.code, undone.all).toBe(0);
    const after = await sandbox.run(['timeline', 'query', '--project', projectId, ...db]);
    expect(after.code, after.all).toBe(0);
    expect(after.all).not.toContain(reviewed.operation.clipId);
  });
});
