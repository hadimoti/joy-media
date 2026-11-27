import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  SqliteProjectHeadStore,
  readSavedProjectHead,
  resolveNativeProjectOriginal,
} from '@joy-media/project-persistence/desktop';
import { parseProjectPackage, remapPortableProjectDocuments } from '@joy-media/project-persistence';
import { unpackProjectPackageFile } from './project-package-unpack.js';

function makePackage(declared: boolean, sha256?: string) {
  // Retain this fresh synthetic directory; no test cleanup runs on user files.
  const dir = mkdtempSync(join(tmpdir(), 'joy-cli-unlisted-asset-'));
  const time = '2026-11-27T00:00:00.000Z';
  const source = createEmptyEditorProject({
    projectId: 'source',
    title: 'Source',
    now: time,
    width: 1920,
    height: 1080,
    fps: 30,
  });
  const asset = {
    id: 'foreign-missing-id',
    kind: 'image',
    displayName: 'Missing image',
    ...(sha256 === undefined ? {} : { sha256 }),
  };
  const pkg = {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media',
    exportedAt: time,
    source: { id: 'source', title: 'Source', createdAt: time, updatedAt: time },
    documents: {
      ...source,
      visual: {
        ...source.visual,
        assets: declared ? { [asset.id]: asset } : {},
        visualObjects: {
          object: {
            id: 'object',
            kind: 'image',
            assetId: asset.id,
            transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
          },
          other: {
            id: 'other',
            kind: 'image',
            assetId: asset.id,
            transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
          },
        },
      },
      lookInstances: emptyLookInstancesDocument('source'),
    },
    media: declared ? [{ asset, status: 'missing', missingReason: 'unavailable' }] : [],
  };
  const packagePath = join(dir, 'fixture.joyproject.json');
  const databasePath = join(dir, 'profile.sqlite3');
  const bytes = JSON.stringify(pkg);
  writeFileSync(packagePath, bytes, { flag: 'wx' });
  const digest = createHash('sha256').update(bytes).digest('hex');
  return { packagePath, databasePath, projectId: 'target', requestKey: 'request', digest };
}

describe('editable package unresolved references', () => {
  it('refuses unlisted dangling references before both prepare and apply write a database', () => {
    const { digest, ...options } = makePackage(false);
    for (const apply of [false, true]) {
      try {
        unpackProjectPackageFile({ ...options, apply, expectedPackageDigest: digest });
        throw new Error('Expected refusal');
      } catch (error) {
        expect(error).toMatchObject({ code: 'PROJECT_PACKAGE_INVALID' });
        expect(String(error)).toContain('Relink the media');
      }
      expect(existsSync(options.databasePath)).toBe(false);
    }
  });

  it('retains normal declared missing-media imports and exact replay', () => {
    const { digest, ...options } = makePackage(true);
    const prepared = unpackProjectPackageFile({ ...options, apply: false });
    expect(prepared.media.missing).toBe(1);
    const approved = { ...options, apply: true, expectedPackageDigest: digest };
    const applied = unpackProjectPackageFile(approved);
    const reopened = readSavedProjectHead(options.databasePath, 'target');
    const mappedId = reopened?.bundle.visual.visualObjects.object?.assetId;
    expect(applied.media.missing).toBe(1);
    expect(mappedId).toMatch(/^unresolved-import-/);
    expect(mappedId).not.toBe('foreign-missing-id');
    expect(reopened?.bundle.visual.visualObjects.other?.assetId).toBe(mappedId);
    expect(unpackProjectPackageFile(approved).resultingRevision).toBe(applied.resultingRevision);
  });

  it('keeps an unhashed missing import unresolved even when a same-ID native row exists', () => {
    const { digest, ...options } = makePackage(true);
    const approved = { ...options, apply: true, expectedPackageDigest: digest };
    const applied = unpackProjectPackageFile(approved);
    const reopened = readSavedProjectHead(options.databasePath, 'target')!;
    const id = reopened.bundle.visual.visualObjects.object!.assetId!;
    const asset = reopened.bundle.visual.assets[id]!;
    expect(id).toMatch(/^unresolved-import-[a-f0-9]{64}$/);
    expect(asset.originalIdentity).toEqual({ state: 'unresolved-import' });
    expect(reopened.bundle.visual.visualObjects.other?.assetId).toBe(id);
    expect(unpackProjectPackageFile(approved).resultingRevision).toBe(applied.resultingRevision);

    const bytes = Buffer.from('synthetic unrelated image');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const originals = join(dirname(realpathSync(options.databasePath)), 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const path = join(originals, `${sha256}.bin`);
    writeFileSync(path, bytes, { flag: 'wx' });
    const db = new DatabaseSync(options.databasePath);
    db.exec(`CREATE TABLE IF NOT EXISTS local_assets (
      asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, created_at TEXT NOT NULL
    )`);
    db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id,
      'image',
      'unrelated',
      sha256,
      bytes.length,
      path,
      '2026-11-27',
    );
    db.prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'legacy-image',
      'image',
      'unrelated',
      sha256,
      bytes.length,
      path,
      '2026-11-27',
    );
    db.close();
    expect(resolveNativeProjectOriginal(options.databasePath, asset).status).toBe('unregistered');
    const { originalIdentity: ignored, ...legacyAsset } = asset;
    void ignored;
    expect(resolveNativeProjectOriginal(options.databasePath, legacyAsset).status).toBe(
      'unregistered',
    );
    expect(
      resolveNativeProjectOriginal(options.databasePath, { ...legacyAsset, id: 'legacy-image' })
        .status,
    ).toBe('ready');

    const duplicateStore = new SqliteProjectHeadStore(options.databasePath);
    duplicateStore.duplicateProjectFromSource({
      sourceProjectId: options.projectId,
      expectedSourceRevision: reopened.revision,
      projectId: 'duplicate',
      title: 'Duplicate',
      requestKey: 'duplicate-request',
    });
    duplicateStore.close();
    expect(
      readSavedProjectHead(options.databasePath, 'duplicate')?.bundle.visual.assets[id],
    ).toEqual(asset);
  });

  it('retains normal hash-bound missing media without requiring a size', () => {
    const hash = 'a'.repeat(64);
    const { digest, ...options } = makePackage(true, hash);
    unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: digest });
    const reopened = readSavedProjectHead(options.databasePath, 'target')!;
    const id = reopened.bundle.visual.visualObjects.object!.assetId!;
    expect(id).toMatch(/^asset-[a-f0-9]{64}$/);
    expect(reopened.bundle.visual.assets[id]).toMatchObject({ sha256: hash });
    expect(reopened.bundle.visual.assets[id]!.originalIdentity).toBeUndefined();
  });

  it('does not trust an unhashed project record merely because its missing manifest has a hash', () => {
    const { digest: _oldDigest, ...options } = makePackage(true);
    const pkg = JSON.parse(readFileSync(options.packagePath, 'utf8'));
    pkg.media[0].asset.sha256 = 'b'.repeat(64);
    const serialized = JSON.stringify(pkg);
    writeFileSync(options.packagePath, serialized);
    const digest = createHash('sha256').update(serialized).digest('hex');
    unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: digest });
    const reopened = readSavedProjectHead(options.databasePath, options.projectId)!;
    const id = reopened.bundle.visual.visualObjects.object!.assetId!;
    expect(id).toMatch(/^unresolved-import-/);
    expect(reopened.bundle.visual.assets[id]).toMatchObject({
      originalIdentity: { state: 'unresolved-import' },
    });
  });

  it('preserves a prior unresolved marker on a missing asset even if a hash was added', () => {
    const { digest: _oldDigest, ...options } = makePackage(true, 'a'.repeat(64));
    const sourceId = 'unresolved-import-' + 'c'.repeat(64);
    const pkg = JSON.parse(
      readFileSync(options.packagePath, 'utf8').replaceAll('foreign-missing-id', sourceId),
    );
    const source = pkg.documents.visual.assets[sourceId];
    source.originalIdentity = { state: 'unresolved-import' };
    pkg.media[0].asset.originalIdentity = { state: 'unresolved-import' };
    const serialized = JSON.stringify(pkg);
    writeFileSync(options.packagePath, serialized);
    const digest = createHash('sha256').update(serialized).digest('hex');
    unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: digest });
    const reopened = readSavedProjectHead(options.databasePath, options.projectId)!;
    const id = reopened.bundle.visual.visualObjects.object!.assetId!;
    expect(id).toMatch(/^unresolved-import-/);
    expect(reopened.bundle.visual.assets[id]).toMatchObject({
      sha256: 'a'.repeat(64),
      originalIdentity: { state: 'unresolved-import' },
    });
  });

  it('preserves a prefix-only unresolved identity even if a hash was later added', () => {
    const { digest: _oldDigest, ...options } = makePackage(true, 'a'.repeat(64));
    const sourceId = 'unresolved-import-' + 'c'.repeat(64);
    const serialized = readFileSync(options.packagePath, 'utf8').replaceAll(
      'foreign-missing-id',
      sourceId,
    );
    writeFileSync(options.packagePath, serialized);
    const digest = createHash('sha256').update(serialized).digest('hex');
    unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: digest });
    const reopened = readSavedProjectHead(options.databasePath, options.projectId)!;
    const id = reopened.bundle.visual.visualObjects.object!.assetId!;
    expect(id).toMatch(/^unresolved-import-/);
    expect(reopened.bundle.visual.assets[id]).toMatchObject({
      sha256: 'a'.repeat(64),
      originalIdentity: { state: 'unresolved-import' },
    });
  });

  it('does not launder a reserved ID through a missing non-file record', () => {
    const { digest: _oldDigest, ...options } = makePackage(true, 'a'.repeat(64));
    const sourceId = 'unresolved-import-' + 'e'.repeat(64);
    const pkg = JSON.parse(
      readFileSync(options.packagePath, 'utf8').replaceAll('foreign-missing-id', sourceId),
    );
    pkg.documents.visual.assets[sourceId].kind = 'other';
    pkg.media[0].asset.kind = 'other';
    const serialized = JSON.stringify(pkg);
    writeFileSync(options.packagePath, serialized);
    const digest = createHash('sha256').update(serialized).digest('hex');
    unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: digest });
    const reopened = readSavedProjectHead(options.databasePath, options.projectId)!;
    const id = reopened.bundle.visual.visualObjects.object!.assetId!;
    expect(id).toMatch(/^unresolved-import-/);
    expect(reopened.bundle.visual.assets[id]?.originalIdentity).toEqual({
      state: 'unresolved-import',
    });
  });

  it('refuses embedded bytes carrying only the unresolved ID prefix before writing', () => {
    const bytes = Buffer.from('unverified original');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const { digest: _oldDigest, ...options } = makePackage(true, hash);
    const sourceId = 'unresolved-import-' + 'd'.repeat(64);
    const pkg = JSON.parse(
      readFileSync(options.packagePath, 'utf8').replaceAll('foreign-missing-id', sourceId),
    );
    pkg.media[0] = {
      asset: pkg.documents.visual.assets[sourceId],
      status: 'embedded',
      dataBase64: bytes.toString('base64'),
    };
    const serialized = JSON.stringify(pkg);
    writeFileSync(options.packagePath, serialized);
    const digest = createHash('sha256').update(serialized).digest('hex');
    for (const apply of [false, true]) {
      expect(() =>
        unpackProjectPackageFile({ ...options, apply, expectedPackageDigest: digest }),
      ).toThrowError(expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }));
      expect(existsSync(options.databasePath)).toBe(false);
    }
  });

  it('refuses embedded bytes that claim to resolve an unverified original identity', () => {
    const { digest: _oldDigest, ...options } = makePackage(true);
    const sourceId = 'unresolved-import-' + 'c'.repeat(64);
    const pkg = JSON.parse(
      readFileSync(options.packagePath, 'utf8').replaceAll('foreign-missing-id', sourceId),
    );
    const source = pkg.documents.visual.assets[sourceId];
    source.originalIdentity = { state: 'unresolved-import' };
    const bytes = Buffer.from('verified embedded image');
    pkg.media[0] = {
      asset: { ...source },
      status: 'embedded',
      dataBase64: bytes.toString('base64'),
    };
    const serialized = JSON.stringify(pkg);
    writeFileSync(options.packagePath, serialized);
    const digest = createHash('sha256').update(serialized).digest('hex');
    for (const apply of [false, true]) {
      expect(() =>
        unpackProjectPackageFile({ ...options, apply, expectedPackageDigest: digest }),
      ).toThrowError(expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }));
      expect(existsSync(options.databasePath)).toBe(false);
    }
  });

  it('replays a previously committed legacy request without reopening its unsafe write path', () => {
    const { digest, ...options } = makePackage(false);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(options.packagePath, 'utf8')));
    const legacy = remapPortableProjectDocuments(pkg, {
      projectId: options.projectId,
      title: pkg.source.title,
      timestamp: pkg.exportedAt,
      assetIdMap: {},
    });
    const store = new SqliteProjectHeadStore(options.databasePath);
    const seeded = store.commitPackageImport({
      projectId: options.projectId,
      requestKey: options.requestKey,
      contentDigest: digest,
      bundle: {
        ...legacy,
        lookInstances: legacy.lookInstances ?? emptyLookInstancesDocument(options.projectId),
      },
      assetIds: [],
    });
    store.close();
    const before = readSavedProjectHead(options.databasePath, options.projectId);
    const replay = unpackProjectPackageFile({
      ...options,
      apply: true,
      expectedPackageDigest: digest,
    });
    expect(replay.resultingRevision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(options.databasePath, options.projectId)).toEqual(before);
    expect(() =>
      unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: '0'.repeat(64) }),
    ).toThrowError(expect.objectContaining({ code: 'PROJECT_PACKAGE_DIGEST_MISMATCH' }));
    expect(() =>
      unpackProjectPackageFile({
        ...options,
        requestKey: 'different',
        apply: true,
        expectedPackageDigest: digest,
      }),
    ).toThrowError(expect.objectContaining({ code: 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT' }));
    expect(readSavedProjectHead(options.databasePath, options.projectId)).toEqual(before);

    const changed = { ...pkg, exportedAt: '2026-11-27T00:00:01.000Z' };
    const changedBytes = JSON.stringify(changed);
    writeFileSync(options.packagePath, changedBytes);
    const changedDigest = createHash('sha256').update(changedBytes).digest('hex');
    expect(() =>
      unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: changedDigest }),
    ).toThrowError(expect.objectContaining({ code: 'PROJECT_HEAD_REQUEST_CONFLICT' }));
    expect(readSavedProjectHead(options.databasePath, options.projectId)).toEqual(before);
  });
});
