import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  SqliteProjectHeadStore,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import {
  parseProjectPackage,
  serializeProjectPackage,
  type PortableProjectPackageV1,
} from '@joy-media/project-persistence';
import {
  canonicalBindingKey,
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  monitorVisualLayerOrder,
} from '@joy-media/project-schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandbox, REPO_ROOT, type Sandbox } from './harness.js';
import { spawnCli } from './cli-helpers.js';

type Head = { projectId: string; revision: string };

describe('versioned machine interface at the normal process entry point', () => {
  let sandbox: Sandbox;
  beforeEach(() => {
    sandbox = createSandbox('machine-contract');
  });
  afterEach(() => {
    sandbox.cleanup();
  });

  async function makeProject(sqlitePath?: string): Promise<Head> {
    const response = await sandbox.run([
      'project',
      'create',
      'طرح synthetic',
      '--native',
      '--idempotency-key',
      'synthetic-native-create',
      '--width',
      '640',
      '--height',
      '360',
      '--non-interactive',
      '--request-id',
      'create.1',
      ...(sqlitePath === undefined ? [] : ['--sqlite-path', sqlitePath]),
    ]);
    expect(response.code, response.all).toBe(0);
    expect(response.stderr).toBe('');
    const document = response.json<{ result: Head }>();
    expect(document).toMatchObject({
      schemaVersion: 1,
      requestId: 'create.1',
      command: 'project create',
      ok: true,
      exitCode: 0,
      result: { kind: 'project-created', title: 'طرح synthetic' },
      warnings: [],
    });
    return document.result;
  }

  it('packs one saved native head through both versioned and legacy JSON routes', async () => {
    const sqlitePath = sandbox.path('package-native.sqlite3');
    const { projectId, revision } = await makeProject(sqlitePath);
    const head = readSavedProjectHead(sqlitePath, projectId)!;
    const versionedPath = sandbox.path('versioned.joyproject.json');
    const versioned = await sandbox.run([
      'project',
      'package',
      'pack',
      projectId,
      '--output',
      versionedPath,
      '--expected-revision',
      revision,
      '--sqlite-path',
      sqlitePath,
      '--project',
      projectId,
      '--format=json',
    ]);
    expect(versioned.code, versioned.all).toBe(0);
    expect(versioned.stderr).toBe('');
    expect(versioned.json()).toMatchObject({
      command: 'project package',
      ok: true,
      result: {
        kind: 'project-package-created',
        projectId,
        revision,
        outputPath: versionedPath,
        warnings: [],
      },
    });
    const packaged = parseProjectPackage(JSON.parse(readFileSync(versionedPath, 'utf8')));
    expect(packaged.documents).toEqual(head.bundle);
    expect(packaged.media).toEqual([]);

    const legacyPath = sandbox.path('legacy.joyproject.json');
    const legacy = await sandbox.run([
      'project',
      'package',
      'pack',
      projectId,
      '--output',
      legacyPath,
      '--sqlite-path',
      sqlitePath,
      '--json',
    ]);
    expect(legacy.code, legacy.all).toBe(0);
    expect(legacy.stderr).toBe('');
    expect(legacy.json()).toMatchObject({ kind: 'project-package-created', projectId, revision });
    expect(parseProjectPackage(JSON.parse(readFileSync(legacyPath, 'utf8'))).documents).toEqual(
      head.bundle,
    );

    const humanPath = sandbox.path('human.joyproject.json');
    const human = await sandbox.run([
      'project',
      'package',
      'pack',
      projectId,
      '--output',
      humanPath,
      '--sqlite-path',
      sqlitePath,
    ]);
    expect(human.code, human.all).toBe(0);
    expect(human.all).toContain('Created editable project package');
    expect(parseProjectPackage(JSON.parse(readFileSync(humanPath, 'utf8'))).documents).toEqual(
      head.bundle,
    );

    const inspected = await sandbox.run([
      'project',
      'package',
      'inspect',
      versionedPath,
      '--format=json',
    ]);
    expect(inspected.code, inspected.all).toBe(0);
    expect(inspected.stderr).toBe('');
    expect(inspected.json()).toMatchObject({
      command: 'project package',
      ok: true,
      result: {
        kind: 'project-package-inspected',
        readOnly: true,
        app: 'JOY Media',
        documents: { compositions: 1, assets: 0 },
        media: { embedded: 0, missing: 0, verifiedBytes: 0 },
      },
    });
    expect(readSavedProjectHead(sqlitePath, projectId)?.revision).toBe(revision);

    const unpack = await sandbox.run([
      'project',
      'package',
      'unpack',
      versionedPath,
      '--format=json',
    ]);
    expect(unpack.code).toBe(2);
    expect(unpack.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'USAGE' },
    });

    const brokenPackage = sandbox.path('broken.joyproject.json');
    writeFileSync(brokenPackage, '{"format":"not-a-package"}');
    const rejected = await sandbox.run([
      'project',
      'package',
      'inspect',
      brokenPackage,
      '--format=json',
    ]);
    expect(rejected.code).toBe(1);
    expect(rejected.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_INVALID' },
    });
    expect(readSavedProjectHead(sqlitePath, projectId)?.revision).toBe(revision);

    const stalePath = sandbox.path('stale.joyproject.json');
    const stale = await sandbox.run([
      'project',
      'package',
      'pack',
      projectId,
      '--output',
      stalePath,
      '--expected-revision',
      'old-head',
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(stale.code).toBe(1);
    expect(stale.json()).toMatchObject({ ok: false, error: { code: 'PROJECT_PACKAGE_STALE' } });
    expect(existsSync(stalePath)).toBe(false);
    expect(
      readdirSync(sandbox.path('.')).filter(
        (name) => name.includes('stale.joyproject.json.') && name.endsWith('.tmp'),
      ),
    ).toEqual([]);
  });

  it('unpacks a validated package only after approval and supports exact replay and repack', async () => {
    const source = createEmptyEditorProject({
      projectId: 'portable-source',
      title: 'Portable source title',
      now: '2026-11-25T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const mediaBytes = Buffer.from('synthetic embedded image bytes');
    const mediaHash = createHash('sha256').update(mediaBytes).digest('hex');
    const documentAsset = {
      id: 'portable-source-image',
      kind: 'image' as const,
      displayName: 'cover.png',
      generationProvenance: {
        providerId: 'local-synthetic',
        modelId: 'test-image',
        modelVersion: '1',
        prompt: 'Synthetic fixture',
        inputAssetHashes: [],
        parameters: {},
        generatedAssetId: 'portable-source-image',
        createdAt: '2026-11-25T00:00:00.000Z',
      },
    };
    const asset = {
      id: 'portable-source-image',
      kind: 'image' as const,
      displayName: 'cover.png',
      bytes: mediaBytes.byteLength,
      sha256: mediaHash,
      descriptor: { mimeType: 'image/png' },
      generationProvenance: documentAsset.generationProvenance,
    };
    const missingAsset = {
      id: 'portable-source-missing-video',
      kind: 'video' as const,
      displayName: 'offline.mp4',
    };
    const lutAsset = {
      id: 'portable-source-lut',
      kind: 'lut' as const,
      displayName: 'film.cube',
    };
    const animatedLutBinding = {
      ownerKind: 'color-output' as const,
      ownerId: 'output',
      propertyId: 'lut.reference',
      timeDomain: 'output' as const,
    };
    const lutDigest = 'c'.repeat(64);
    const pkg: PortableProjectPackageV1 = {
      format: 'joy-media-project',
      schemaVersion: 1,
      app: 'JOY Media',
      exportedAt: '2026-11-25T00:00:00.000Z',
      source: {
        id: 'portable-source',
        title: 'Portable source title',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
      },
      documents: {
        visual: {
          ...source.visual,
          assets: {
            [documentAsset.id]: documentAsset,
            [missingAsset.id]: missingAsset,
            [lutAsset.id]: lutAsset,
          },
          propertyAnimations: {
            [canonicalBindingKey(animatedLutBinding)]: {
              binding: animatedLutBinding,
              value: {
                kind: 'string',
                keys: [
                  {
                    timeUs: 0,
                    value: `asset:${lutAsset.id}:${lutDigest}`,
                  },
                ],
              },
            },
          },
        },
        timeline: source.timeline,
        lookInstances: emptyLookInstancesDocument('portable-source'),
      },
      media: [
        { asset, status: 'embedded', dataBase64: mediaBytes.toString('base64') },
        { asset: missingAsset, status: 'missing', missingReason: 'unavailable' },
        { asset: lutAsset, status: 'missing', missingReason: 'unavailable' },
      ],
    };
    const packagePath = sandbox.path('portable-source.joyproject.json');
    writeFileSync(packagePath, serializeProjectPackage(pkg));
    const sqlitePath = sandbox.path('unpacked-profile', 'joy-media.sqlite3');
    const targetProjectId = 'portable-copy-1';
    const baseArgs = [
      'project',
      'package',
      'unpack',
      packagePath,
      '--project',
      targetProjectId,
      '--idempotency-key',
      'unpack-request-1',
      '--sqlite-path',
      sqlitePath,
    ];

    const dryRun = await sandbox.run([...baseArgs, '--format=json']);
    expect(dryRun.code, dryRun.all).toBe(0);
    expect(dryRun.json()).toMatchObject({
      command: 'project package',
      ok: true,
      result: {
        kind: 'project-package-unpack-prepared',
        projectId: targetProjectId,
        media: { embedded: 1, missing: 2, verifiedBytes: mediaBytes.byteLength },
      },
    });
    const preparedDigest = dryRun.json<{ result: { contentDigest: string } }>().result
      .contentDigest;
    expect(existsSync(sqlitePath)).toBe(false);

    const missingDigestApproval = await sandbox.run([...baseArgs, '--apply', '--format=json']);
    expect(missingDigestApproval.code).toBe(1);
    expect(missingDigestApproval.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_DIGEST_REQUIRED' },
    });
    expect(existsSync(sqlitePath)).toBe(false);

    const invalidPath = sandbox.path('invalid.joyproject.json');
    writeFileSync(invalidPath, '{"format":"invalid"}');
    const invalid = await sandbox.run([
      'project',
      'package',
      'unpack',
      invalidPath,
      '--project',
      'invalid-copy',
      '--idempotency-key',
      'invalid-request',
      '--sqlite-path',
      sqlitePath,
      '--apply',
      '--expected-package-digest',
      createHash('sha256').update(readFileSync(invalidPath)).digest('hex'),
      '--format=json',
    ]);
    expect(invalid.code).toBe(1);
    expect(invalid.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_INVALID' },
    });
    expect(existsSync(sqlitePath)).toBe(false);

    const approvedArgs = [
      ...baseArgs,
      '--expected-package-digest',
      preparedDigest,
      '--apply',
      '--format=json',
    ];
    const applied = await sandbox.run(approvedArgs);
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stderr).toBe('');
    const appliedResult = applied.json<{ result: { resultingRevision: string } }>().result;
    expect(applied.json()).toMatchObject({
      command: 'project package',
      ok: true,
      result: {
        kind: 'project-package-unpacked',
        projectId: targetProjectId,
        baseRevision: null,
        media: { embedded: 1, missing: 2, verifiedBytes: mediaBytes.byteLength },
      },
    });
    const importedHead = readSavedProjectHead(sqlitePath, targetProjectId)!;
    expect(importedHead.bundle.visual.title).toBe('Portable source title');
    expect(importedHead.bundle.lookInstances.id).toBe(targetProjectId);
    const importedAsset = Object.values(importedHead.bundle.visual.assets)[0]!;
    expect(importedAsset).toMatchObject({
      bytes: mediaBytes.byteLength,
      sha256: mediaHash,
      descriptor: { mimeType: 'image/png' },
      generationProvenance: {
        generatedAssetId: importedAsset.id,
      },
    });
    expect(Object.values(importedHead.bundle.visual.assets)).toHaveLength(3);
    const importedLut = Object.values(importedHead.bundle.visual.assets).find(
      (candidate) => candidate.kind === 'lut',
    )!;
    const importedLutAnimation = Object.values(
      importedHead.bundle.visual.propertyAnimations ?? {},
    ).find((animation) => animation.binding.propertyId === 'lut.reference')!;
    expect(importedLutAnimation.value).toMatchObject({
      kind: 'string',
      keys: [{ value: `asset:${importedLut.id}:${lutDigest}` }],
    });
    const importedDatabase = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      expect(
        importedDatabase
          .prepare('SELECT kind, sha256, bytes, stored_path, internal FROM local_assets')
          .get(),
      ).toMatchObject({
        kind: 'image',
        sha256: mediaHash,
        bytes: mediaBytes.byteLength,
        stored_path: sandbox.path('unpacked-profile', 'media', 'originals', `${mediaHash}.bin`),
        internal: 1,
      });
      expect(
        importedDatabase
          .prepare('SELECT COUNT(*) AS count FROM local_assets WHERE internal = 0')
          .get(),
      ).toMatchObject({ count: 0 });
    } finally {
      importedDatabase.close();
    }

    const replay = await sandbox.run(approvedArgs);
    expect(replay.code, replay.all).toBe(0);
    expect(replay.json()).toMatchObject({
      result: {
        kind: 'project-package-unpacked',
        resultingRevision: appliedResult.resultingRevision,
      },
    });

    const changedPackage = { ...pkg, exportedAt: '2026-11-25T00:00:01.000Z' };
    writeFileSync(packagePath, serializeProjectPackage(changedPackage));
    const staleApproval = await sandbox.run(approvedArgs);
    expect(staleApproval.code).toBe(1);
    expect(staleApproval.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_DIGEST_MISMATCH' },
    });
    expect(readdirSync(sandbox.path('unpacked-profile', 'media', 'originals'))).toEqual([
      `${mediaHash}.bin`,
    ]);
    const changedDigestValue = createHash('sha256').update(readFileSync(packagePath)).digest('hex');
    const changedDigest = await sandbox.run([
      ...baseArgs,
      '--expected-package-digest',
      changedDigestValue,
      '--apply',
      '--format=json',
    ]);
    expect(changedDigest.code).toBe(1);
    expect(changedDigest.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' },
    });
    expect(readSavedProjectHead(sqlitePath, targetProjectId)?.revision).toBe(
      appliedResult.resultingRevision,
    );
    const occupied = await sandbox.run([
      ...baseArgs.slice(0, 6),
      '--idempotency-key',
      'different-request-for-existing-id',
      ...baseArgs.slice(8),
      '--expected-package-digest',
      changedDigestValue,
      '--apply',
      '--format=json',
    ]);
    expect(occupied.code).toBe(1);
    expect(occupied.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT' },
    });
    expect(readSavedProjectHead(sqlitePath, targetProjectId)?.revision).toBe(
      appliedResult.resultingRevision,
    );

    const repackedPath = sandbox.path('repacked.joyproject.json');
    const repacked = await sandbox.run([
      'project',
      'package',
      'pack',
      targetProjectId,
      '--output',
      repackedPath,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(repacked.code, repacked.all).toBe(0);
    const repackedPackage = parseProjectPackage(JSON.parse(readFileSync(repackedPath, 'utf8')));
    expect(repackedPackage.documents).toEqual(importedHead.bundle);
    expect(repackedPackage.media).toHaveLength(3);
    expect(repackedPackage.media.filter((entry) => entry.status === 'missing')).toHaveLength(2);
    const repackedEmbedded = repackedPackage.media.find((entry) => entry.status === 'embedded')!;
    expect(Buffer.from(repackedEmbedded.dataBase64!, 'base64')).toEqual(mediaBytes);
    expect(readdirSync(sandbox.path('unpacked-profile', 'media', 'originals'))).toEqual([
      `${mediaHash}.bin`,
    ]);

    const rollbackDatabasePath = sandbox.path('rollback-profile', 'joy-media.sqlite3');
    mkdirSync(dirname(rollbackDatabasePath), { recursive: true });
    const rollbackTargetId = 'asset-conflict-copy';
    const conflictingAssetId = `asset-${createHash('sha256')
      .update(JSON.stringify([rollbackTargetId, asset.id]), 'utf8')
      .digest('hex')}`;
    const rollbackDatabase = new DatabaseSync(rollbackDatabasePath);
    rollbackDatabase.exec(`CREATE TABLE local_assets (
      asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, created_at TEXT NOT NULL,
      descriptor_json TEXT, internal INTEGER NOT NULL DEFAULT 0
    )`);
    rollbackDatabase
      .prepare(
        'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
      )
      .run(
        conflictingAssetId,
        'image',
        'existing private asset',
        mediaHash,
        mediaBytes.byteLength,
        null,
        '2026-11-25T00:00:00.000Z',
      );
    rollbackDatabase.close();
    writeFileSync(packagePath, serializeProjectPackage(pkg));
    const failedCommit = await sandbox.run([
      'project',
      'package',
      'unpack',
      packagePath,
      '--project',
      rollbackTargetId,
      '--idempotency-key',
      'rollback-import',
      '--sqlite-path',
      rollbackDatabasePath,
      '--expected-package-digest',
      createHash('sha256').update(readFileSync(packagePath)).digest('hex'),
      '--apply',
      '--format=json',
    ]);
    expect(failedCommit.code).toBe(1);
    expect(failedCommit.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_IMPORT_ASSET_CONFLICT' },
    });
    expect(readSavedProjectHead(rollbackDatabasePath, rollbackTargetId)).toBeUndefined();
    const rolledBackDatabase = new DatabaseSync(rollbackDatabasePath, { readOnly: true });
    try {
      expect(
        rolledBackDatabase.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get(),
      ).toMatchObject({ count: 0 });
      expect(
        rolledBackDatabase.prepare('SELECT COUNT(*) AS count FROM local_assets').get(),
      ).toMatchObject({ count: 1 });
    } finally {
      rolledBackDatabase.close();
    }
    expect(
      readFileSync(sandbox.path('rollback-profile', 'media', 'originals', `${mediaHash}.bin`)),
    ).toEqual(mediaBytes);

    const concurrentProjectId = 'concurrent-replay-copy';
    const concurrentArgs = [
      'project',
      'package',
      'unpack',
      packagePath,
      '--project',
      concurrentProjectId,
      '--idempotency-key',
      'concurrent-replay-key',
      '--sqlite-path',
      sqlitePath,
      '--expected-package-digest',
      createHash('sha256').update(readFileSync(packagePath)).digest('hex'),
      '--apply',
      '--format=json',
    ];
    const [firstImport, concurrentReplay] = await Promise.all([
      sandbox.run(concurrentArgs),
      sandbox.run(concurrentArgs),
    ]);
    expect(firstImport.code, firstImport.all).toBe(0);
    expect(concurrentReplay.code, concurrentReplay.all).toBe(0);
    expect(concurrentReplay.json()).toMatchObject({
      result: {
        kind: 'project-package-unpacked',
        resultingRevision: firstImport.json<{ result: { resultingRevision: string } }>().result
          .resultingRevision,
      },
    });
  });

  it('rejects media fanout above the publisher limit before creating native SQLite state', async () => {
    const source = createEmptyEditorProject({
      projectId: 'fanout-source',
      title: 'Fanout fixture',
      now: '2026-11-25T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const bytes = Buffer.from('x');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const assets = Object.fromEntries(
      Array.from({ length: 10_001 }, (_, index) => {
        const id = `fanout-image-${index}`;
        return [
          id,
          {
            id,
            kind: 'image' as const,
            displayName: `image-${index}.png`,
            bytes: bytes.byteLength,
            sha256,
          },
        ];
      }),
    );
    const pkg: PortableProjectPackageV1 = {
      format: 'joy-media-project',
      schemaVersion: 1,
      app: 'JOY Media',
      exportedAt: '2026-11-25T00:00:00.000Z',
      source: {
        id: 'fanout-source',
        title: 'Fanout fixture',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
      },
      documents: {
        visual: { ...source.visual, assets },
        timeline: source.timeline,
        lookInstances: emptyLookInstancesDocument('fanout-source'),
      },
      media: Object.values(assets).map((asset) => ({
        asset,
        status: 'embedded' as const,
        dataBase64: bytes.toString('base64'),
      })),
    };
    const packagePath = sandbox.path('fanout.joyproject.json');
    writeFileSync(packagePath, serializeProjectPackage(pkg));
    const sqlitePath = sandbox.path('fanout-profile', 'joy-media.sqlite3');
    const digest = createHash('sha256').update(readFileSync(packagePath)).digest('hex');

    const applied = await sandbox.run([
      'project',
      'package',
      'unpack',
      packagePath,
      '--project',
      'fanout-copy',
      '--idempotency-key',
      'fanout-import',
      '--sqlite-path',
      sqlitePath,
      '--expected-package-digest',
      digest,
      '--apply',
      '--format=json',
    ]);

    expect(applied.code).toBe(1);
    expect(applied.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_MEDIA_LIMIT' },
    });
    expect(existsSync(sqlitePath)).toBe(false);
    expect(existsSync(sandbox.path('fanout-profile', 'media'))).toBe(false);
  });

  it('returns a prepared human summary without approval and a success summary after commit', async () => {
    const source = createEmptyEditorProject({
      projectId: 'human-source',
      title: 'Human package fixture',
      now: '2026-11-25T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const pkg: PortableProjectPackageV1 = {
      format: 'joy-media-project',
      schemaVersion: 1,
      app: 'JOY Media',
      exportedAt: '2026-11-25T00:00:00.000Z',
      source: {
        id: 'human-source',
        title: 'Human package fixture',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
      },
      documents: {
        visual: source.visual,
        timeline: source.timeline,
        lookInstances: emptyLookInstancesDocument('human-source'),
      },
      media: [],
    };
    const packagePath = sandbox.path('human-source.joyproject.json');
    writeFileSync(packagePath, serializeProjectPackage(pkg));
    const sqlitePath = sandbox.path('human-profile', 'joy-media.sqlite3');
    const baseArgs = [
      'project',
      'package',
      'unpack',
      packagePath,
      '--project',
      'human-copy',
      '--idempotency-key',
      'human-copy-request',
      '--sqlite-path',
      sqlitePath,
    ];

    const prepared = await sandbox.run(baseArgs);
    expect(prepared.code, prepared.all).toBe(0);
    expect(prepared.all).toContain('Review the package import');
    const digest = createHash('sha256').update(readFileSync(packagePath)).digest('hex');
    expect(prepared.all).toContain(digest);
    expect(existsSync(sqlitePath)).toBe(false);

    const applied = await sandbox.run([
      ...baseArgs,
      '--expected-package-digest',
      digest,
      '--apply',
    ]);
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stderr).toBe('');
    expect(applied.all).toContain('Imported editable package into a new saved project');
    expect(readSavedProjectHead(sqlitePath, 'human-copy')).toBeDefined();
  });

  it('refuses a final SQLite symlink before opening the native store writable', async () => {
    const source = createEmptyEditorProject({
      projectId: 'alias-source',
      title: 'Alias source',
      now: '2026-11-25T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const pkg: PortableProjectPackageV1 = {
      format: 'joy-media-project',
      schemaVersion: 1,
      app: 'JOY Media',
      exportedAt: '2026-11-25T00:00:00.000Z',
      source: {
        id: 'alias-source',
        title: 'Alias source',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
      },
      documents: {
        visual: source.visual,
        timeline: source.timeline,
        lookInstances: emptyLookInstancesDocument('alias-source'),
      },
      media: [],
    };
    const packagePath = sandbox.path('alias-source.joyproject.json');
    writeFileSync(packagePath, serializeProjectPackage(pkg));
    const outsideDatabasePath = sandbox.path('outside.sqlite3');
    const outsideDatabase = new DatabaseSync(outsideDatabasePath);
    outsideDatabase.exec('CREATE TABLE preserved_sentinel (value TEXT NOT NULL)');
    outsideDatabase.prepare('INSERT INTO preserved_sentinel (value) VALUES (?)').run('unchanged');
    outsideDatabase.close();
    const aliasPath = sandbox.path('alias.sqlite3');
    symlinkSync(outsideDatabasePath, aliasPath, 'file');

    const response = await sandbox.run([
      'project',
      'package',
      'unpack',
      packagePath,
      '--project',
      'alias-target',
      '--idempotency-key',
      'alias-target-request',
      '--sqlite-path',
      aliasPath,
      '--expected-package-digest',
      createHash('sha256').update(readFileSync(packagePath)).digest('hex'),
      '--apply',
      '--format=json',
    ]);
    expect(response.code).toBe(1);
    expect(response.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_ORIGINAL_DIRECTORY_INVALID' },
    });
    expect(lstatSync(aliasPath).isSymbolicLink()).toBe(true);
    const unchanged = new DatabaseSync(outsideDatabasePath, { readOnly: true });
    try {
      expect(unchanged.prepare('SELECT value FROM preserved_sentinel').get()).toMatchObject({
        value: 'unchanged',
      });
      expect(
        unchanged
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
          .get(),
      ).toBeUndefined();
    } finally {
      unchanged.close();
    }
  });

  it('round-trips a saved native project through package pack, fresh-profile unpack, and repack', async () => {
    const sourceSqlitePath = sandbox.path('roundtrip-source', 'joy-media.sqlite3');
    mkdirSync(dirname(sourceSqlitePath), { recursive: true });
    const sourceHead = await makeProject(sourceSqlitePath);
    const sourceSaved = readSavedProjectHead(sourceSqlitePath, sourceHead.projectId)!;
    const packagePath = sandbox.path('roundtrip.joyproject.json');
    const packed = await sandbox.run([
      'project',
      'package',
      'pack',
      sourceHead.projectId,
      '--output',
      packagePath,
      '--sqlite-path',
      sourceSqlitePath,
      '--format=json',
    ]);
    expect(packed.code, packed.all).toBe(0);

    const freshSqlitePath = sandbox.path('roundtrip-fresh-profile', 'joy-media.sqlite3');
    const targetProjectId = 'roundtrip-copy';
    const unpacked = await sandbox.run([
      'project',
      'package',
      'unpack',
      packagePath,
      '--project',
      targetProjectId,
      '--idempotency-key',
      'roundtrip-import',
      '--sqlite-path',
      freshSqlitePath,
      '--expected-package-digest',
      createHash('sha256').update(readFileSync(packagePath)).digest('hex'),
      '--apply',
      '--format=json',
    ]);
    expect(unpacked.code, unpacked.all).toBe(0);
    expect(readSavedProjectHead(freshSqlitePath, targetProjectId)).toBeDefined();

    const repackedPath = sandbox.path('roundtrip-repacked.joyproject.json');
    const repacked = await sandbox.run([
      'project',
      'package',
      'pack',
      targetProjectId,
      '--output',
      repackedPath,
      '--sqlite-path',
      freshSqlitePath,
      '--format=json',
    ]);
    expect(repacked.code, repacked.all).toBe(0);
    const roundTrip = parseProjectPackage(JSON.parse(readFileSync(repackedPath, 'utf8')));
    const sourceComposition = Object.values(sourceSaved.bundle.timeline.compositions)[0]!;
    const roundTripComposition = Object.values(roundTrip.documents.timeline.compositions)[0]!;
    expect(roundTripComposition).toMatchObject({
      name: sourceComposition.name,
      width: sourceComposition.width,
      height: sourceComposition.height,
      frameRate: sourceComposition.frameRate,
      durationUs: sourceComposition.durationUs,
      tracks: sourceComposition.tracks,
    });
    expect(roundTrip.documents.visual.title).toBe(sourceSaved.bundle.visual.title);
    expect(roundTrip.documents.visual.id).toBe(targetProjectId);
    expect(roundTrip.documents.lookInstances?.id).toBe(targetProjectId);
    expect(roundTrip.media).toEqual([]);
  });

  it('inspects a real 4 MiB WAV emitted by native package packing through the normal process', async () => {
    const sqlitePath = sandbox.path('large-wav.sqlite3');
    const { projectId, revision } = await makeProject(sqlitePath);
    const head = readSavedProjectHead(sqlitePath, projectId)!;
    const bytes = Buffer.alloc(4 * 1024 * 1024);
    bytes.write('RIFF', 0, 'ascii');
    bytes.writeUInt32LE(bytes.byteLength - 8, 4);
    bytes.write('WAVE', 8, 'ascii');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const asset = { id: 'large-wav', kind: 'audio' as const, displayName: 'large.wav' };
    const store = new SqliteProjectHeadStore(sqlitePath);
    store.commit({
      projectId,
      requestKey: 'large-wav.add-asset',
      expectedRevision: revision,
      policyDigest: 'fixture',
      operationDigest: 'large-wav.add-asset',
      bundle: {
        ...head.bundle,
        visual: {
          ...head.bundle.visual,
          assets: { ...head.bundle.visual.assets, [asset.id]: asset },
        },
      },
    });
    store.close();

    const originals = join(dirname(sqlitePath), 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const mediaPath = join(originals, `${sha256}.bin`);
    writeFileSync(mediaPath, bytes);
    const database = new DatabaseSync(sqlitePath);
    try {
      database.exec(`CREATE TABLE local_assets (
        asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
        sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT,
        created_at TEXT NOT NULL, descriptor_json TEXT, internal INTEGER NOT NULL DEFAULT 0
      )`);
      database
        .prepare(
          `INSERT INTO local_assets
          (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          asset.id,
          asset.kind,
          asset.displayName,
          sha256,
          bytes.byteLength,
          mediaPath,
          new Date().toISOString(),
        );
    } finally {
      database.close();
    }

    const packagePath = sandbox.path('large-wav.joyproject.json');
    const packed = await sandbox.run([
      'project',
      'package',
      'pack',
      projectId,
      '--output',
      packagePath,
      '--expected-revision',
      readSavedProjectHead(sqlitePath, projectId)!.revision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(packed.code, packed.all).toBe(0);
    const packageValue = JSON.parse(readFileSync(packagePath, 'utf8')) as {
      media: Array<{ asset: Record<string, unknown> }>;
      source: { title: string };
      documents: { visual: { title: string } };
    };
    expect(packageValue.media[0]?.asset.bytes).toBe(bytes.byteLength);
    // Match the legacy Desktop writer enrichment: descriptor exists in the manifest only.
    packageValue.media[0]!.asset.descriptor = {
      mimeType: new Blob([bytes], {
        type: 'audio/wav; name="poster; alternate.wav"',
      }).type,
    };
    packageValue.source.title = 'Catalog title differs from visual title';
    packageValue.documents.visual.title = '   ';
    writeFileSync(packagePath, JSON.stringify(packageValue));

    const inspected = await sandbox.run([
      'project',
      'package',
      'inspect',
      packagePath,
      '--format=json',
    ]);
    expect(inspected.code, inspected.all).toBe(0);
    expect(inspected.json()).toMatchObject({
      command: 'project package',
      ok: true,
      result: {
        kind: 'project-package-inspected',
        readOnly: true,
        documents: { assets: 1 },
        media: { embedded: 1, missing: 0, verifiedBytes: bytes.byteLength },
      },
    });
    expect(inspected.stdout).not.toContain('Catalog title differs from visual title');
    expect(inspected.stdout).not.toContain('audio/wav');

    packageValue.source.title = '   ';
    writeFileSync(packagePath, JSON.stringify(packageValue));
    const emptyTitle = await sandbox.run([
      'project',
      'package',
      'inspect',
      packagePath,
      '--format=json',
    ]);
    expect(emptyTitle.code).toBe(1);
    expect(emptyTitle.json()).toMatchObject({
      command: 'project package',
      ok: false,
      error: { code: 'PROJECT_PACKAGE_INVALID' },
    });
    expect(emptyTitle.stdout).not.toContain('Catalog title');
  });

  it('refuses conflicting positional and --project scopes in every CLI output mode', async () => {
    const sqlitePath = sandbox.path('package-scope.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const conflictingId = 'different-envelope-project';
    const cases = [
      { mode: 'versioned-json', args: ['--format=json'] },
      { mode: 'ndjson', args: ['--format=ndjson', '--request-id', 'pack.scope.ndjson'] },
      { mode: 'legacy-json', args: ['--json'] },
      { mode: 'human', args: [] },
    ] as const;
    for (const entry of cases) {
      const output = sandbox.path(`scope-${entry.mode}.joyproject.json`);
      const response = await sandbox.run([
        'project',
        'package',
        'pack',
        projectId,
        '--project',
        conflictingId,
        '--output',
        output,
        '--sqlite-path',
        sqlitePath,
        ...entry.args,
      ]);
      expect(response.code, `${entry.mode}: ${response.all}`).toBe(1);
      expect(existsSync(output), entry.mode).toBe(false);
      if (entry.mode === 'versioned-json') {
        expect(response.json()).toMatchObject({
          command: 'project package',
          projectId: conflictingId,
          ok: false,
          error: { code: 'PROJECT_PACKAGE_SCOPE_MISMATCH' },
        });
      } else if (entry.mode === 'ndjson') {
        const events = response.stdout
          .trim()
          .split(/\r?\n/u)
          .map((line) => JSON.parse(line));
        expect(events.at(-1)).toMatchObject({
          command: 'project package',
          projectId: conflictingId,
          type: 'failed',
          error: { code: 'PROJECT_PACKAGE_SCOPE_MISMATCH' },
        });
      } else if (entry.mode === 'legacy-json') {
        expect(response.json()).toMatchObject({
          type: 'error',
          code: 'PROJECT_PACKAGE_SCOPE_MISMATCH',
        });
      } else {
        expect(response.stderr).toContain('must match --project');
      }
    }
  });

  it('redacts unsafe asset IDs from packaged-media warnings before JSON and human output', async () => {
    const sqlitePath = sandbox.path('package-warning-redaction.sqlite3');
    const { projectId, revision } = await makeProject(sqlitePath);
    const head = readSavedProjectHead(sqlitePath, projectId)!;
    const unsafeId = 'C:\\private\\customer.wav';
    const store = new SqliteProjectHeadStore(sqlitePath);
    store.commit({
      projectId,
      requestKey: 'add-unsafe-package-warning-asset',
      expectedRevision: revision,
      policyDigest: 'fixture',
      operationDigest: 'add-unsafe-package-warning-asset',
      bundle: {
        ...head.bundle,
        visual: {
          ...head.bundle.visual,
          assets: {
            [unsafeId]: { id: unsafeId, kind: 'audio', displayName: 'missing.wav' },
          },
        },
      },
    });
    store.close();

    const jsonOutput = sandbox.path('safe-warning-json.joyproject.json');
    const json = await sandbox.run([
      'project',
      'package',
      'pack',
      projectId,
      '--output',
      jsonOutput,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(json.code, json.all).toBe(0);
    expect(json.all).not.toContain(unsafeId);
    expect(json.json()).toMatchObject({
      result: { warnings: [{ assetId: 'redacted-asset-id' }], warningsOmitted: 0 },
    });

    const humanOutput = sandbox.path('safe-warning-human.joyproject.json');
    const human = await sandbox.run([
      'project',
      'package',
      'pack',
      projectId,
      '--output',
      humanOutput,
      '--sqlite-path',
      sqlitePath,
    ]);
    expect(human.code, human.all).toBe(0);
    expect(human.all).not.toContain(unsafeId);
    expect(human.all).toContain('redacted-asset-id');
  });

  it('moves one overlapping root visual layer through the real CLI process and restores the exact receipt', async () => {
    const sqlitePath = sandbox.path('layer-order.sqlite3');
    const run = (args: readonly string[]) => sandbox.run(args, { entry: 'bundle' });
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    const initial = store.readHead(projectId)!;
    const root = initial.bundle.timeline.compositions.root!;
    const track = root.tracks.find((row) => (row.family ?? 'visual') === 'visual')!;
    const clipA = {
      id: 'layer-clip-a',
      kind: 'video' as const,
      assetId: 'asset-a',
      startUs: 0,
      durationUs: 3_000_000,
      sourceInUs: 0,
    };
    const clipB = {
      id: 'layer-clip-b',
      kind: 'video' as const,
      assetId: 'asset-b',
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 0,
    };
    const makeObject = (id: string, text: string) => ({
      id,
      kind: 'text' as const,
      text,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    });
    const seeded = store.commit({
      projectId,
      expectedRevision: initial.revision,
      requestKey: 'seed-layer-order',
      policyDigest: 'fixture',
      operationDigest: 'seed-layer-order',
      bundle: {
        ...initial.bundle,
        timeline: {
          ...initial.bundle.timeline,
          compositions: {
            ...initial.bundle.timeline.compositions,
            root: {
              ...root,
              tracks: root.tracks.map((row) =>
                row.id === track.id ? { ...row, clips: [clipA, clipB] } : row,
              ),
            },
          },
        },
        visual: {
          ...initial.bundle.visual,
          universalTimeline: {
            ...initial.bundle.visual.universalTimeline!,
            schemaVersion: 1,
            items: [
              {
                id: 'layer-clip-a',
                compositionId: 'root',
                trackId: track.id,
                elementKind: 'text' as const,
                startUs: clipA.startUs,
                durationUs: clipA.durationUs,
                source: { kind: 'object' as const, id: 'layer-a' },
                withinTrackOrder: 0,
              },
              {
                id: 'layer-clip-b',
                compositionId: 'root',
                trackId: track.id,
                elementKind: 'text' as const,
                startUs: clipB.startUs,
                durationUs: clipB.durationUs,
                source: { kind: 'object' as const, id: 'layer-b' },
                withinTrackOrder: 1,
              },
            ],
          },
          compositions: {
            ...initial.bundle.visual.compositions,
            root: {
              ...initial.bundle.visual.compositions.root!,
              tracks: [
                ...initial.bundle.visual.compositions.root!.tracks.filter(
                  (row) => row.id !== track.id,
                ),
                {
                  id: track.id,
                  kind: 'video' as const,
                  family: 'visual' as const,
                  name: track.name ?? track.id,
                  order: track.order,
                  enabled: track.enabled,
                  locked: track.locked ?? false,
                  clips: [clipA, clipB],
                },
              ],
            },
          },
          visualObjects: {
            ...initial.bundle.visual.visualObjects,
            'layer-a': makeObject('layer-a', 'A'),
            'layer-b': makeObject('layer-b', 'B'),
          },
          pluginData: {
            ...initial.bundle.visual.pluginData,
            'joy.clipObjects': { 'layer-clip-a': 'layer-a', 'layer-clip-b': 'layer-b' },
            'joy.monitor.layerOrder': {
              version: 1,
              tracks: { [track.id]: ['layer-a', 'layer-b'], untouched: ['keep'] },
            },
          },
        },
      },
    });
    const before = store.readHead(projectId)!;
    const prepare = await run([
      'edit',
      'prepare',
      'monitor.moveVisualLayer',
      'forward',
      '--clip',
      'layer-clip-a',
      '--object',
      'layer-a',
      '--track',
      track.id,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--expected-revision',
      seeded.resultingRevision,
    ]);
    expect(prepare.code, prepare.all).toBe(0);
    expect(prepare.stderr).toBe('');
    const response = prepare.json<{
      result: {
        operation: { kind: string };
        requestKey: string;
        operationDigest: string;
        baseRevision: string;
      };
    }>();
    const plan = response.result;
    expect(plan.operation.kind).toBe('monitor.moveVisualLayer');
    expect(store.readHead(projectId)).toEqual(before);
    const planPath = sandbox.path('layer-order-plan.json');
    writeFileSync(planPath, prepare.stdout);
    const applied = await run([
      'edit',
      'apply',
      '--input',
      planPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--apply',
      '--expected-revision',
      plan.baseRevision,
      '--format=json',
    ]);
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stderr).toBe('');
    const afterApply = store.readHead(projectId)!;
    expect(afterApply.bundle.visual.pluginData['joy.monitor.layerOrder']).toEqual({
      version: 1,
      tracks: { [track.id]: ['layer-b', 'layer-a'], untouched: ['keep'] },
    });
    expect(
      afterApply.bundle.timeline.compositions.root!.tracks.find((row) => row.id === track.id)!
        .clips,
    ).toEqual([clipA, clipB]);
    const replay = await run([
      'edit',
      'apply',
      '--input',
      planPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--apply',
      '--format=json',
    ]);
    expect(replay.code, replay.all).toBe(0);
    expect(replay.json<{ result: unknown }>().result).toEqual(
      applied.json<{ result: unknown }>().result,
    );
    const undo = await run([
      'edit',
      'undo',
      '--input',
      planPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--apply',
      '--expected-revision',
      afterApply.revision,
      '--format=json',
    ]);
    expect(undo.code, undo.all).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
    const afterUndo = store.readHead(projectId)!;
    const boundary = await run([
      'edit',
      'prepare',
      'monitor.moveVisualLayer',
      'backward',
      '--clip',
      'layer-clip-a',
      '--object',
      'layer-a',
      '--track',
      track.id,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--expected-revision',
      afterUndo.revision,
    ]);
    expect(boundary.code, boundary.all).toBe(2);
    expect(boundary.json()).toMatchObject({ error: { code: 'EDIT_LAYER_ORDER_BOUNDARY' } });
    const opaqueBundle = {
      ...before.bundle,
      visual: {
        ...before.bundle.visual,
        pluginData: {
          ...before.bundle.visual.pluginData,
          'joy.monitor.layerOrder': {
            version: 2,
            tracks: { [track.id]: ['layer-a', 'layer-b'], untouched: ['keep'] },
          } as never,
        },
      },
    };
    const opaqueReceipt = store.commit({
      projectId,
      requestKey: 'seed-layer-order-opaque',
      expectedRevision: afterUndo.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-layer-order-opaque',
      bundle: opaqueBundle,
    });
    const opaqueBefore = store.readHead(projectId)!;
    const opaque = await run([
      'edit',
      'prepare',
      'monitor.moveVisualLayer',
      'forward',
      '--clip',
      'layer-clip-a',
      '--object',
      'layer-a',
      '--track',
      track.id,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--expected-revision',
      opaqueReceipt.resultingRevision,
    ]);
    expect(opaque.code, opaque.all).toBe(2);
    expect(opaque.json()).toMatchObject({ error: { code: 'EDIT_LAYER_ORDER_OPAQUE' } });
    expect(store.readHead(projectId)).toEqual(opaqueBefore);

    const malformedReceipt = store.commit({
      projectId,
      requestKey: 'seed-layer-order-malformed',
      expectedRevision: opaqueBefore.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-layer-order-malformed',
      bundle: {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          pluginData: {
            ...before.bundle.visual.pluginData,
            'joy.monitor.layerOrder': {
              version: 1,
              tracks: { [track.id]: ['layer-a', 42, 'layer-b'] },
            } as never,
          },
        },
      },
    });
    const malformedBefore = store.readHead(projectId)!;
    const malformed = await run([
      'edit',
      'prepare',
      'monitor.moveVisualLayer',
      'forward',
      '--clip',
      'layer-clip-a',
      '--object',
      'layer-a',
      '--track',
      track.id,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--expected-revision',
      malformedReceipt.resultingRevision,
    ]);
    expect(malformed.code, malformed.all).toBe(2);
    expect(malformed.json()).toMatchObject({ error: { code: 'EDIT_LAYER_ORDER_MALFORMED' } });
    expect(store.readHead(projectId)).toEqual(malformedBefore);
    store.close();
  });

  it('orders PNG controllers created by the normal prepared asset insert process', async () => {
    const sqlitePath = sandbox.path('inserted-png-layer-order.sqlite3');
    const run = (args: readonly string[]) => sandbox.run(args, { entry: 'bundle' });
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    try {
      const initial = store.readHead(projectId)!;
      const track = initial.bundle.timeline.compositions.root!.tracks.find(
        (row) => (row.family ?? 'visual') === 'visual',
      )!;
      const seeded = store.commit({
        projectId,
        expectedRevision: initial.revision,
        requestKey: 'seed-inserted-png-asset',
        policyDigest: 'fixture',
        operationDigest: 'seed-inserted-png-asset',
        bundle: {
          ...initial.bundle,
          visual: {
            ...initial.bundle.visual,
            assets: {
              ...initial.bundle.visual.assets,
              'still-source': {
                id: 'still-source',
                kind: 'image',
                displayName: 'Synthetic PNG',
                descriptor: { mimeType: 'image/png', width: 640, height: 360 },
              },
            },
          },
        },
      });

      const prepared = await run([
        'edit',
        'prepare',
        'timeline.insertExistingAsset',
        '--asset',
        'still-source',
        '--track',
        track.id,
        '--start',
        '2',
        '--duration',
        '1',
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--format=json',
      ]);
      expect(prepared.code, prepared.all).toBe(0);
      expect(prepared.stderr).toBe('');
      const insertPlan = prepared.json<{
        result: {
          baseRevision: string;
          operation: { clipId: string; controllerIntentVersion?: number };
        };
      }>().result;
      expect(insertPlan.operation.controllerIntentVersion).toBe(1);
      const insertPlanPath = sandbox.path('insert-png.json');
      writeFileSync(insertPlanPath, prepared.stdout);
      const insertApplied = await run([
        'edit',
        'apply',
        '--input',
        insertPlanPath,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--apply',
        '--expected-revision',
        insertPlan.baseRevision,
        '--format=json',
      ]);
      expect(insertApplied.code, insertApplied.all).toBe(0);
      expect(insertApplied.stderr).toBe('');

      const pngClipId = insertPlan.operation.clipId;
      const pngControllerId = `media-controller-${pngClipId}`;
      const afterInsert = store.readHead(projectId)!;
      expect(afterInsert.revision).not.toBe(seeded.resultingRevision);
      expect(afterInsert.bundle.visual.universalTimeline?.items).toContainEqual(
        expect.objectContaining({
          id: pngClipId,
          elementKind: 'image',
          source: { kind: 'asset', id: 'still-source' },
        }),
      );
      expect(afterInsert.bundle.visual.visualObjects[pngControllerId]).toMatchObject({
        id: pngControllerId,
        kind: 'image',
        assetId: 'still-source',
      });

      const neighborClip = {
        id: 'layer-order-neighbor-clip',
        kind: 'video' as const,
        assetId: 'still-source',
        startUs: 2_000_000,
        durationUs: 1_000_000,
        sourceInUs: 0,
      };
      const neighborObject = {
        id: 'layer-order-neighbor-object',
        kind: 'text' as const,
        text: 'Neighbor',
        transform: {
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      };
      store.commit({
        projectId,
        expectedRevision: afterInsert.revision,
        requestKey: 'seed-inserted-png-layer-neighbor',
        policyDigest: 'fixture',
        operationDigest: 'seed-inserted-png-layer-neighbor',
        bundle: {
          ...afterInsert.bundle,
          timeline: {
            ...afterInsert.bundle.timeline,
            compositions: {
              ...afterInsert.bundle.timeline.compositions,
              root: {
                ...afterInsert.bundle.timeline.compositions.root!,
                tracks: afterInsert.bundle.timeline.compositions.root!.tracks.map((row) =>
                  row.id === track.id ? { ...row, clips: [...row.clips, neighborClip] } : row,
                ),
              },
            },
          },
          visual: {
            ...afterInsert.bundle.visual,
            compositions: {
              ...afterInsert.bundle.visual.compositions,
              root: {
                ...afterInsert.bundle.visual.compositions.root!,
                tracks: afterInsert.bundle.visual.compositions.root!.tracks.map((row) =>
                  row.id === track.id ? { ...row, clips: [...row.clips, neighborClip] } : row,
                ),
              },
            },
            visualObjects: {
              ...afterInsert.bundle.visual.visualObjects,
              [neighborObject.id]: neighborObject,
            },
            pluginData: {
              ...afterInsert.bundle.visual.pluginData,
              'joy.clipObjects': {
                ...(afterInsert.bundle.visual.pluginData['joy.clipObjects'] as Record<
                  string,
                  string
                >),
                [neighborClip.id]: neighborObject.id,
              },
              'joy.monitor.layerOrder': {
                version: 1,
                tracks: { [track.id]: [pngControllerId, neighborObject.id] },
              },
            },
            universalTimeline: {
              ...afterInsert.bundle.visual.universalTimeline!,
              items: [
                ...afterInsert.bundle.visual.universalTimeline!.items,
                {
                  id: neighborClip.id,
                  compositionId: 'root',
                  trackId: track.id,
                  elementKind: 'text' as const,
                  startUs: neighborClip.startUs,
                  durationUs: neighborClip.durationUs,
                  source: { kind: 'object' as const, id: neighborObject.id },
                  withinTrackOrder: 100,
                },
              ],
            },
          },
        },
      });
      const beforeMove = store.readHead(projectId)!;
      expect(
        monitorVisualLayerOrder(
          beforeMove.bundle.visual,
          beforeMove.bundle.timeline,
          pngClipId,
          pngControllerId,
        ),
      ).toEqual([pngControllerId, neighborObject.id]);

      const mismatchedCreative = store.commit({
        projectId,
        expectedRevision: beforeMove.revision,
        requestKey: 'seed-png-creative-asset-mismatch',
        policyDigest: 'fixture',
        operationDigest: 'seed-png-creative-asset-mismatch',
        bundle: {
          ...beforeMove.bundle,
          visual: {
            ...beforeMove.bundle.visual,
            assets: {
              ...beforeMove.bundle.visual.assets,
              'other-png': {
                id: 'other-png',
                kind: 'image',
                displayName: 'Different PNG',
                descriptor: { mimeType: 'image/png', width: 640, height: 360 },
              },
            },
            compositions: {
              ...beforeMove.bundle.visual.compositions,
              root: {
                ...beforeMove.bundle.visual.compositions.root!,
                tracks: beforeMove.bundle.visual.compositions.root!.tracks.map((row) =>
                  row.id === track.id
                    ? {
                        ...row,
                        clips: row.clips.map((clip) =>
                          clip.id === pngClipId ? { ...clip, assetId: 'other-png' } : clip,
                        ),
                      }
                    : row,
                ),
              },
            },
          },
        },
      });
      const mismatchedBefore = store.readHead(projectId)!;
      const refused = await run([
        'edit',
        'prepare',
        'monitor.moveVisualLayer',
        'forward',
        '--clip',
        pngClipId,
        '--object',
        pngControllerId,
        '--track',
        track.id,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--format=json',
        '--expected-revision',
        mismatchedCreative.resultingRevision,
      ]);
      expect(refused.code, refused.all).toBe(2);
      expect(refused.json()).toMatchObject({ error: { code: 'EDIT_LAYER_SCOPE_MISMATCH' } });
      expect(store.readHead(projectId)).toEqual(mismatchedBefore);
      store.commit({
        projectId,
        expectedRevision: mismatchedBefore.revision,
        requestKey: 'restore-png-creative-asset',
        policyDigest: 'fixture',
        operationDigest: 'restore-png-creative-asset',
        bundle: beforeMove.bundle,
      });

      const orderPrepared = await run([
        'edit',
        'prepare',
        'monitor.moveVisualLayer',
        'forward',
        '--clip',
        pngClipId,
        '--object',
        pngControllerId,
        '--track',
        track.id,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--format=json',
      ]);
      expect(orderPrepared.code, orderPrepared.all).toBe(0);
      expect(orderPrepared.stderr).toBe('');
      const orderPlan = orderPrepared.json<{
        result: { baseRevision: string; operation: unknown };
      }>().result;
      expect(orderPlan.operation).toMatchObject({
        kind: 'monitor.moveVisualLayer',
        clipId: pngClipId,
        objectId: pngControllerId,
        direction: 'forward',
      });
      const orderPlanPath = sandbox.path('inserted-png-layer-plan.json');
      writeFileSync(orderPlanPath, orderPrepared.stdout);
      const orderApplied = await run([
        'edit',
        'apply',
        '--input',
        orderPlanPath,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--apply',
        '--expected-revision',
        orderPlan.baseRevision,
        '--format=json',
      ]);
      expect(orderApplied.code, orderApplied.all).toBe(0);
      expect(orderApplied.stderr).toBe('');
      const afterMove = store.readHead(projectId)!;
      expect(
        monitorVisualLayerOrder(
          afterMove.bundle.visual,
          afterMove.bundle.timeline,
          pngClipId,
          pngControllerId,
        ),
      ).toEqual([neighborObject.id, pngControllerId]);
    } finally {
      store.close();
    }
  });

  it('creates a native project at the explicit duration and keeps the default for existing scripts', async () => {
    const sqlitePath = sandbox.path('native-duration.sqlite3');
    const { projectId: defaultProjectId } = await makeProject(sqlitePath);
    const response = await sandbox.run([
      'project',
      'create',
      'Synthetic ten-minute project',
      '--native',
      '--idempotency-key',
      'synthetic-native-duration',
      '--duration',
      '600.125',
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(response.code, response.all).toBe(0);
    expect(response.stderr).toBe('');
    const { result } = response.json<{ result: Head }>();
    const store = new SqliteProjectHeadStore(sqlitePath);
    try {
      const requestedDuration = 600_125_000;
      const head = store.readHead(result.projectId);
      const defaultHead = store.readHead(defaultProjectId);
      expect(head?.revision).toBe(result.revision);
      expect(head?.bundle.timeline.compositions.root?.durationUs).toBe(requestedDuration);
      expect(head?.bundle.visual.compositions.root?.durationUs).toBe(requestedDuration);
      expect(defaultHead?.bundle.timeline.compositions.root?.durationUs).toBe(60_000_000);
      expect(defaultHead?.bundle.visual.compositions.root?.durationUs).toBe(60_000_000);
    } finally {
      store.close();
    }
  });

  it('routes native project trash through the machine approval and receipt contract', async () => {
    const sqlitePath = sandbox.path('project-lifecycle-machine.sqlite3');
    const { projectId, revision } = await makeProject(sqlitePath);
    const args = [
      'project',
      'trash',
      projectId,
      '--expected-revision',
      revision,
      '--expected-generation',
      '0',
      '--idempotency-key',
      'trash-machine-key',
      '--format=json',
      '--sqlite-path',
      sqlitePath,
    ];
    const denied = await sandbox.run([...args, '--request-id', 'trash.denied']);
    expect(denied.code).toBe(1);
    expect(denied.json()).toMatchObject({
      command: 'project trash',
      ok: false,
      error: { code: 'APPROVAL_REQUIRED' },
    });
    const approved = await sandbox.run([...args, '--apply', '--request-id', 'trash.approved']);
    expect(approved.code, approved.all).toBe(0);
    expect(approved.json()).toMatchObject({
      command: 'project trash',
      ok: true,
      result: {
        kind: 'project-trashed',
        projectId,
        baseRevision: revision,
        resultingRevision: revision,
        replayed: false,
      },
    });
    const store = new SqliteProjectHeadStore(sqlitePath);
    try {
      expect(store.projectLifecycle(projectId)).toMatchObject({ state: 'trashed' });
    } finally {
      store.close();
    }
  });

  it('discovers supported capability scopes and the exact schema without creating a profile', async () => {
    const before = readdirSync(sandbox.home).sort();
    const inventory = await sandbox.run(['capabilities', 'list', '--format=json']);
    expect(inventory.code, inventory.all).toBe(0);
    expect(inventory.stderr).toBe('');
    expect(inventory.json()).toMatchObject({
      command: 'capabilities list',
      result: {
        schemaVersion: 1,
        kind: 'capability-inventory',
        operations: expect.arrayContaining([
          expect.objectContaining({
            id: 'caption.setSegmentTiming',
            availability: expect.objectContaining({ deterministicCli: 'prepared-native' }),
          }),
        ]),
        nativeOnlyCli: expect.arrayContaining([
          expect.objectContaining({ id: 'audio.mixClip' }),
          expect.objectContaining({ id: 'caption.splitCue' }),
          expect.objectContaining({ id: 'caption.joinCue' }),
        ]),
        deliveryCli: expect.arrayContaining([expect.objectContaining({ id: 'assets.import-png' })]),
      },
    });
    const detail = await sandbox.run([
      'capabilities',
      'show',
      'timeline.insertExistingAsset',
      '--non-interactive',
    ]);
    expect(detail.code, detail.all).toBe(0);
    expect(detail.json()).toMatchObject({
      command: 'capabilities show',
      result: {
        entry: {
          id: 'timeline.insertExistingAsset',
          preparedCli: { coverage: expect.stringContaining('still image') },
        },
      },
    });
    const style = await sandbox.run(['capabilities', 'show', 'text.setStyle', '--format=json']);
    expect(style.json()).toMatchObject({
      result: {
        entry: {
          id: 'text.setStyle',
          preparedCli: { prepare: expect.stringContaining('--font-size') },
        },
      },
    });
    const track = await sandbox.run(['capabilities', 'show', 'timeline.addTrack', '--format=json']);
    expect(track.code, track.all).toBe(0);
    expect(track.json()).toMatchObject({
      result: {
        entry: {
          id: 'timeline.addTrack',
          preparedCli: { prepare: expect.stringContaining('--track <new-track-id>') },
        },
      },
    });
    const audioMix = await sandbox.run(['capabilities', 'show', 'audio.mixClip', '--format=json']);
    expect(audioMix.code, audioMix.all).toBe(0);
    expect(audioMix.json()).toMatchObject({
      result: {
        entry: {
          id: 'audio.mixClip',
          preparedCli: {
            prepare: expect.stringContaining('--gain <0..2>'),
            undo: expect.stringContaining('edit undo <plan.json>'),
          },
        },
      },
    });
    const missing = await sandbox.run(['capabilities', 'show', 'asset.unknown', '--format=json']);
    expect(missing.code).toBe(1);
    expect(missing.json()).toMatchObject({ error: { code: 'CAPABILITY_NOT_FOUND' } });
    const schema = await sandbox.run(['schema', '--format=json'], { entry: 'bundle' });
    const expected = JSON.parse(
      readFileSync(join(REPO_ROOT, 'apps/cli/src/cli-machine-v1.schema.json'), 'utf8'),
    );
    expect(schema.code, schema.all).toBe(0);
    expect(schema.json()).toMatchObject({ command: 'schema', result: expected });
    expect(readdirSync(sandbox.home).sort()).toEqual(before);
  });

  it('inspects one exact saved 3D scene and refuses missing, ambiguous and malformed state', async () => {
    const sqlitePath = sandbox.path('scene-inspect.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const initial = readSavedProjectHead(sqlitePath, projectId)!;
    const scene = (sceneId: string) => ({
      version: 1,
      sceneId,
      sourceRefs: ['C:\\private\\scene-input.glb'],
      camera: { position: [3, 2, 5], target: [0, 0, 0] },
      model: { position: [0, 0.5, 0], rotation: [0, 0.25, 0], scale: [1, 1, 1] },
      light: { intensity: 1.2, color: '#ffffff', path: 'C:\\private\\scene-light-canary' },
      material: { colors: ['#112233', '#aabbcc'] },
    });
    const unsafeRootId = 'C:\\private\\scene-root-id-canary';
    const unsafeCameraId = 'C:\\private\\scene-camera-id-canary';
    const unsafeLayerId = 'scene3d-C:\\private\\scene-render-layer-canary';
    const baseVisual = initial.bundle.visual;
    const root = baseVisual.compositions[baseVisual.rootCompositionId]!;
    const generatedLayers = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => {
        const id = `scene3d-layer-${String(index).padStart(3, '0')}`;
        return [
          id,
          {
            id,
            kind: 'image' as const,
            transform: {
              x: 0,
              y: 0,
              scaleX: 1,
              scaleY: 1,
              rotationDeg: 0,
              opacity: 1,
              crop: { left: 0, top: 0, right: 0, bottom: 0 },
            },
          },
        ];
      }),
    );
    const sceneVisual = {
      ...baseVisual,
      rootCompositionId: unsafeRootId,
      compositions: {
        ...baseVisual.compositions,
        [unsafeRootId]: {
          ...root,
          id: unsafeRootId,
          pixelAspectRatio: {
            ...root.pixelAspectRatio,
            path: 'C:\\private\\pixel-aspect-canary',
          } as typeof root.pixelAspectRatio,
          activeCameraId: unsafeCameraId,
        },
      },
      visualObjects: {
        ...baseVisual.visualObjects,
        ...generatedLayers,
        [unsafeCameraId]: {
          id: unsafeCameraId,
          kind: 'camera' as const,
          camera: { fieldOfViewDeg: 52 },
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
        [unsafeLayerId]: {
          id: unsafeLayerId,
          kind: 'image' as const,
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    };
    const store = new SqliteProjectHeadStore(sqlitePath);
    const seeded = store.commit({
      projectId,
      requestKey: 'scene-inspect-seed',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'scene-inspect-seed',
      bundle: {
        ...initial.bundle,
        visual: {
          ...sceneVisual,
          pluginData: {
            ...sceneVisual.pluginData,
            'joy.3d.v1': { 'scene-primary': scene('scene-primary') },
          },
        },
      },
    });
    store.close();
    const before = readdirSync(sandbox.home).sort();
    const inspected = await sandbox.run([
      'scene',
      'inspect',
      'scene-primary',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      seeded.resultingRevision,
      '--format=json',
    ]);
    expect(inspected.code, inspected.all).toBe(0);
    expect(inspected.stderr).toBe('');
    expect(inspected.json()).toMatchObject({
      command: 'scene inspect',
      ok: true,
      result: {
        kind: 'scene-inspect',
        projectId,
        baseRevision: seeded.resultingRevision,
        scene: {
          sceneId: 'scene-primary',
          sourceReferenceCount: 1,
          coordinateUnits: expect.stringContaining('no physical unit is saved'),
          camera: {
            position: [3, 2, 5],
            target: [0, 0, 0],
            fieldOfViewDegrees: 50,
          },
          model: { rotationRadians: [0, 0.25, 0] },
          materials: { colorCount: 2, colors: ['#112233', '#aabbcc'] },
        },
        composition: {
          id: '[redacted]',
          widthPixels: 640,
          heightPixels: 360,
          pixelAspectRatio: { num: 1, den: 1 },
          activeCameraId: '[redacted]',
        },
        layers: {
          count: 65,
          displayedCount: 64,
          ids: expect.arrayContaining(['[redacted]', 'scene3d-layer-000']),
          redactedIdCount: 1,
          truncatedCount: 1,
          sourceNamesOmitted: true,
        },
        renderLimits: {
          previewBackend: 'Three.js WebGL',
          previewDprPolicy: 'min(window.devicePixelRatio, 2)',
          previewMaximumDevicePixelRatio: 2,
          offscreenMp4EncodingSupported: false,
          renderedDuringInspection: false,
        },
      },
    });
    for (const canary of [
      'scene-light-canary',
      'pixel-aspect-canary',
      'scene-root-id-canary',
      'scene-camera-id-canary',
      'scene-render-layer-canary',
      'C:\\private\\scene-input.glb',
    ]) {
      expect(inspected.stdout).not.toContain(canary);
    }

    const ndjson = await sandbox.run([
      'scene',
      'inspect',
      'scene-primary',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      seeded.resultingRevision,
      '--format=ndjson',
    ]);
    expect(ndjson.code, ndjson.all).toBe(0);
    expect(ndjson.stderr).toBe('');
    expect(ndjson.stdout).not.toContain('canary');
    const terminal = JSON.parse(ndjson.stdout.trim().split(/\r?\n/u).at(-1)!) as {
      result: {
        composition: { id: string; activeCameraId: string | null };
        layers: { redactedIdCount: number };
      };
    };
    expect(terminal.result).toMatchObject({
      composition: { id: '[redacted]', activeCameraId: '[redacted]' },
      layers: { redactedIdCount: 1 },
    });

    const human = await sandbox.run([
      'scene',
      'inspect',
      'scene-primary',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
    ]);
    expect(human.code, human.all).toBe(0);
    expect(human.stdout).toContain('Composition [redacted]');
    expect(human.stdout).not.toContain('canary');

    const invalidId = await sandbox.run([
      'scene',
      'inspect',
      'C:\\private\\invalid-scene-id-canary',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(invalidId.code).toBe(2);
    expect(invalidId.all).not.toContain('invalid-scene-id-canary');

    const invalidIdNdjson = await sandbox.run([
      'scene',
      'inspect',
      'C:\\private\\invalid-scene-id-canary',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=ndjson',
    ]);
    expect(invalidIdNdjson.code).toBe(2);
    expect(invalidIdNdjson.all).not.toContain('invalid-scene-id-canary');

    const invalidIdHuman = await sandbox.run([
      'scene',
      'inspect',
      'C:\\private\\invalid-scene-id-canary',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
    ]);
    expect(invalidIdHuman.code).toBe(2);
    expect(invalidIdHuman.all).not.toContain('invalid-scene-id-canary');

    const missing = await sandbox.run([
      'scene',
      'inspect',
      'missing-scene',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(missing.code).toBe(1);
    expect(missing.json()).toMatchObject({
      command: 'scene inspect',
      error: { code: 'SCENE_NOT_FOUND' },
    });

    const ambiguousStore = new SqliteProjectHeadStore(sqlitePath);
    const current = readSavedProjectHead(sqlitePath, projectId)!;
    const ambiguousRevision = ambiguousStore.commit({
      projectId,
      requestKey: 'scene-inspect-ambiguous',
      expectedRevision: current.revision,
      policyDigest: 'fixture',
      operationDigest: 'scene-inspect-ambiguous',
      bundle: {
        ...current.bundle,
        visual: {
          ...current.bundle.visual,
          pluginData: {
            ...current.bundle.visual.pluginData,
            'joy.3d.v1': {
              'scene-primary': scene('scene-primary'),
              'scene-secondary': scene('scene-secondary'),
            },
          },
        },
      },
    });
    ambiguousStore.close();
    const ambiguous = await sandbox.run([
      'scene',
      'inspect',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.json()).toMatchObject({
      command: 'scene inspect',
      error: { code: 'SCENE_AMBIGUOUS' },
    });

    const malformedStore = new SqliteProjectHeadStore(sqlitePath);
    const latest = readSavedProjectHead(sqlitePath, projectId)!;
    const malformedRevision = malformedStore.commit({
      projectId,
      requestKey: 'scene-inspect-malformed',
      expectedRevision: latest.revision,
      policyDigest: 'fixture',
      operationDigest: 'scene-inspect-malformed',
      bundle: {
        ...latest.bundle,
        visual: {
          ...latest.bundle.visual,
          pluginData: {
            ...latest.bundle.visual.pluginData,
            'joy.3d.v1': { 'scene-primary': { version: 2, sceneId: 'scene-primary' } },
          },
        },
      },
    });
    malformedStore.close();
    const malformed = await sandbox.run([
      'scene',
      'inspect',
      'scene-primary',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(malformed.code).toBe(1);
    expect(malformed.json()).toMatchObject({
      command: 'scene inspect',
      error: { code: 'SCENE_DATA_INVALID' },
    });
    expect(readdirSync(sandbox.home).sort()).toEqual(before);
    expect(readSavedProjectHead(sqlitePath, projectId)?.revision).toBe(
      malformedRevision.resultingRevision,
    );
  });

  it('prepares, applies, inspects, replays and undoes a saved 3D camera through the machine process', async () => {
    const sqlitePath = sandbox.path('scene-camera-machine.sqlite3');
    const run = (args: readonly string[]) => sandbox.run(args, { entry: 'bundle' });
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    const initial = store.readHead(projectId)!;
    const scene = {
      version: 1,
      sceneId: 'scene-test',
      sourceRefs: ['synthetic-private-source.glb'],
      camera: { position: [3, 2, 5], target: [0, 0, 0] },
      model: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      light: { intensity: 1, color: '#ffffff' },
      material: { colors: ['#112233'] },
    };
    const seeded = store.commit({
      projectId,
      expectedRevision: initial.revision,
      requestKey: 'seed-scene-camera',
      policyDigest: 'fixture',
      operationDigest: 'seed-scene-camera',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          pluginData: { ...initial.bundle.visual.pluginData, 'joy.3d.v1': { 'scene-test': scene } },
        },
      },
    });
    const original = store.readHead(projectId)!;
    store.close();
    const common = ['--project', projectId, '--sqlite-path', sqlitePath];
    const prepare = await run([
      'edit',
      'prepare',
      'scene.setCamera',
      'scene-test',
      '[-4,3,8]',
      '[0,1,0]',
      ...common,
      '--expected-revision',
      seeded.resultingRevision,
      '--format=json',
    ]);
    expect(prepare.code, prepare.all).toBe(0);
    expect(prepare.stderr).toBe('');
    expect(prepare.stdout).not.toContain('synthetic-private-source.glb');
    expect(prepare.json()).toMatchObject({
      command: 'edit prepare',
      result: { operation: { kind: 'scene.setCamera', position: [-4, 3, 8], target: [0, 1, 0] } },
    });
    const planPath = sandbox.path('reviewed-scene-camera.json');
    writeFileSync(planPath, prepare.stdout);
    const applyArgs = [
      'edit',
      'apply',
      '--input',
      planPath,
      ...common,
      '--expected-revision',
      original.revision,
      '--apply',
      '--format=json',
    ];
    const applied = await run(applyArgs);
    expect(applied.code, applied.all).toBe(0);
    const receipt = applied.json<{ result: { receipt: { resultingRevision: string } } }>();
    const inspected = await run([
      'scene',
      'inspect',
      'scene-test',
      ...common,
      '--expected-revision',
      receipt.result.receipt.resultingRevision,
      '--format=json',
    ]);
    expect(inspected.code, inspected.all).toBe(0);
    expect(inspected.json()).toMatchObject({
      result: {
        scene: { camera: { position: [-4, 3, 8], target: [0, 1, 0] } },
        renderLimits: { offscreenMp4EncodingSupported: false },
      },
    });
    expect(inspected.stdout).not.toContain('synthetic-private-source.glb');
    expect((await run(applyArgs)).code).toBe(0);
    const unchanged = await run([
      'edit',
      'prepare',
      'scene.setCamera',
      'scene-test',
      '[-4,3,8]',
      '[0,1,0]',
      ...common,
      '--expected-revision',
      receipt.result.receipt.resultingRevision,
      '--format=json',
    ]);
    expect(unchanged.code, unchanged.all).toBe(2);
    expect(unchanged.json()).toMatchObject({ error: { code: 'SCENE_CAMERA_UNCHANGED' } });
    const undo = await run([
      'edit',
      'undo',
      '--input',
      planPath,
      ...common,
      '--expected-revision',
      receipt.result.receipt.resultingRevision,
      '--apply',
      '--format=json',
    ]);
    expect(undo.code, undo.all).toBe(0);
    expect(readSavedProjectHead(sqlitePath, projectId)?.bundle).toEqual(original.bundle);
  });

  it('lists and inspects only bundled first-party workflows without creating a profile', async () => {
    const before = readdirSync(sandbox.home).sort();
    const list = await sandbox.run(['workflow', 'list', '--format=json']);
    expect(list.code, list.all).toBe(0);
    expect(list.stderr).toBe('');
    expect(list.stdout.trim().split(/\r?\n/u)).toHaveLength(1);
    expect(list.json()).toMatchObject({
      command: 'workflow list',
      ok: true,
      result: {
        schemaVersion: 1,
        kind: 'workflow-list',
        scope: 'bundled-first-party',
        workflows: expect.arrayContaining([
          expect.objectContaining({
            id: 'joy.first-party.long-video-draft-reels',
            definitionVersion: '1.0.0',
          }),
        ]),
      },
    });
    const listDocument = list.json<{
      result: {
        workflows: readonly unknown[];
        execution: { inspectionOnly: boolean; limitation: string };
      };
    }>();
    expect(listDocument.result.workflows).toHaveLength(3);
    expect(listDocument.result.execution).toMatchObject({
      inspectionOnly: true,
      limitation: expect.stringContaining('port-backed nodes'),
    });

    const defaultList = await sandbox.run(['workflow', '--format=json']);
    expect(defaultList.code, defaultList.all).toBe(0);
    expect(defaultList.json()).toMatchObject({
      command: 'workflow list',
      ok: true,
      result: { kind: 'workflow-list', scope: 'bundled-first-party' },
    });

    const inspect = await sandbox.run([
      'workflow',
      'inspect',
      'joy.first-party.long-video-draft-reels',
      '--format=json',
    ]);
    expect(inspect.code, inspect.all).toBe(0);
    expect(inspect.stderr).toBe('');
    expect(inspect.json()).toMatchObject({
      command: 'workflow inspect',
      result: {
        kind: 'workflow-inspect',
        scope: 'bundled-first-party',
        workflow: {
          id: 'joy.first-party.long-video-draft-reels',
          nodeOrder: expect.arrayContaining(['ingest', 'approve-candidates', 'final-reels']),
          nodeKinds: expect.arrayContaining(['input.item', 'decision.approval', 'render.final']),
          approvalRequirements: expect.arrayContaining([
            expect.objectContaining({ nodeId: 'approve-candidates', kind: 'choose-candidates' }),
          ]),
          runtimeRequirements: expect.objectContaining({
            permissions: expect.arrayContaining(['provider.transcribe', 'render.final']),
          }),
        },
        execution: expect.objectContaining({ inspectionOnly: true }),
      },
    });

    const invalid = await sandbox.run(['workflow', 'inspect', '--format=json']);
    expect(invalid.code).toBe(2);
    expect(invalid.json()).toMatchObject({ command: 'workflow inspect', error: { code: 'USAGE' } });

    const unknown = await sandbox.run([
      'workflow',
      'inspect',
      'joy.first-party.unknown',
      '--format=json',
    ]);
    expect(unknown.code).toBe(1);
    expect(unknown.json()).toMatchObject({
      command: 'workflow inspect',
      error: {
        code: 'WORKFLOW_NOT_FOUND',
        message: 'The bundled first-party workflow was not found.',
      },
    });

    const unknownText = await sandbox.run(['workflow', 'inspect', 'joy.first-party.unknown']);
    expect(unknownText.code).toBe(1);
    expect(unknownText.stdout).toBe('');
    expect(unknownText.stderr).toContain('bundled first-party workflow was not found');

    const unknownNdjson = await sandbox.run([
      'workflow',
      'inspect',
      'joy.first-party.unknown',
      '--format=ndjson',
    ]);
    expect(unknownNdjson.code).toBe(1);
    expect(unknownNdjson.stderr).toBe('');
    const unknownEvents = unknownNdjson.stdout
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(unknownEvents.at(-1)).toMatchObject({
      command: 'workflow inspect',
      type: 'failed',
      ok: false,
      error: {
        code: 'WORKFLOW_NOT_FOUND',
        message: 'The bundled first-party workflow was not found.',
      },
    });

    const legacy = await sandbox.run(['workflow', 'list']);
    expect(legacy.code, legacy.all).toBe(0);
    expect(legacy.stdout).toContain('joy.first-party.long-video-draft-reels');
    expect(readdirSync(sandbox.home).sort()).toEqual(before);
  });

  it('returns the audio mix range code through the real machine process route', async () => {
    const sqlitePath = sandbox.path('audio-mix.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    let trackId = 'track-0';
    try {
      const head = store.readHead(projectId)!;
      const root = head.bundle.timeline.compositions.root!;
      const track = root.tracks[0]!;
      trackId = track.id;
      const clipId = 'machine-audio-mix-clip';
      const assetId = 'machine-audio-mix-source';
      const clip = {
        id: clipId,
        kind: 'video' as const,
        assetId,
        startUs: 0,
        durationUs: 2_000_000,
        sourceInUs: 0,
      };
      const item = {
        id: clipId,
        compositionId: root.id,
        trackId: track.id,
        elementKind: 'video' as const,
        startUs: clip.startUs,
        durationUs: clip.durationUs,
        source: { kind: 'asset' as const, id: assetId },
        sourceInUs: 0,
        withinTrackOrder: 0,
      };
      store.commit({
        projectId,
        requestKey: 'seed-machine-audio-mix',
        expectedRevision: head.revision,
        policyDigest: 'fixture',
        operationDigest: 'seed-machine-audio-mix',
        bundle: {
          ...head.bundle,
          timeline: {
            ...head.bundle.timeline,
            compositions: {
              ...head.bundle.timeline.compositions,
              root: {
                ...root,
                tracks: root.tracks.map((entry) =>
                  entry.id === track.id ? { ...entry, clips: [...entry.clips, clip] } : entry,
                ),
              },
            },
          },
          visual: {
            ...head.bundle.visual,
            assets: {
              ...head.bundle.visual.assets,
              [assetId]: {
                id: assetId,
                kind: 'video',
                displayName: 'Synthetic audio-bearing video',
                descriptor: {
                  mimeType: 'video/mp4',
                  width: 640,
                  height: 360,
                  durationUs: 2_000_000,
                },
              },
            },
            universalTimeline: {
              schemaVersion: 1,
              items: [...(head.bundle.visual.universalTimeline?.items ?? []), item],
            },
          },
        },
      });
    } finally {
      store.close();
    }
    const result = await sandbox.run([
      'edit',
      'prepare',
      'audio.mixClip',
      '--clip',
      'machine-audio-mix-clip',
      '--track',
      trackId,
      '--gain',
      '9',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--request-id',
      'audio-mix-invalid-range',
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.json()).toMatchObject({
      command: 'edit prepare',
      error: { code: 'EDIT_AUDIO_MIX_RANGE_INVALID' },
      exitCode: 2,
    });
  });

  it('routes reviewed effect stack edits and clip rate through the machine process', async () => {
    const sqlitePath = sandbox.path('sepia-stack-machine.sqlite3');
    const run = (args: readonly string[]) => sandbox.run(args, { entry: 'bundle' });
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    const initial = store.readHead(projectId)!;
    const root = initial.bundle.timeline.compositions.root!;
    const visualTrack = root.tracks.find((track) => (track.family ?? 'visual') === 'visual')!;
    const clipId = 'machine-sepia-clip';
    const assetId = 'machine-sepia-asset';
    const objectId = `media-controller-${clipId}`;
    const clip = {
      id: clipId,
      kind: 'video' as const,
      assetId,
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 0,
    };
    const item = {
      id: clipId,
      compositionId: root.id,
      trackId: visualTrack.id,
      elementKind: 'video' as const,
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      source: { kind: 'asset' as const, id: assetId },
      sourceInUs: clip.sourceInUs,
      withinTrackOrder: 0,
    };
    const stack = [
      { id: 'sepia-first', effectId: 'sepia', enabled: true, params: { amount: 0.2 } },
      { id: 'brightness-middle', effectId: 'brightness', enabled: false, params: { amount: 0.4 } },
      { id: 'sepia-last', effectId: 'sepia', enabled: true, params: { amount: 0.6 } },
    ];
    const seeded = store.commit({
      projectId,
      expectedRevision: initial.revision,
      requestKey: 'seed-machine-sepia-stack',
      policyDigest: 'fixture',
      operationDigest: 'seed-machine-sepia-stack',
      bundle: {
        ...initial.bundle,
        timeline: {
          ...initial.bundle.timeline,
          compositions: {
            ...initial.bundle.timeline.compositions,
            root: {
              ...root,
              tracks: root.tracks.map((track) =>
                track.id === visualTrack.id ? { ...track, clips: [...track.clips, clip] } : track,
              ),
            },
          },
        },
        visual: {
          ...initial.bundle.visual,
          assets: {
            ...initial.bundle.visual.assets,
            [assetId]: {
              id: assetId,
              kind: 'video',
              displayName: 'Synthetic local footage',
              descriptor: { mimeType: 'video/mp4', width: 640, height: 360, durationUs: 2_000_000 },
            },
          },
          visualObjects: {
            ...initial.bundle.visual.visualObjects,
            [objectId]: {
              id: objectId,
              kind: 'null',
              assetId,
              transform: {
                x: 0,
                y: 0,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                opacity: 1,
                crop: { left: 0, top: 0, right: 0, bottom: 0 },
              },
              effects: stack,
            },
          },
          pluginData: {
            ...initial.bundle.visual.pluginData,
            'joy.clipObjects': { [clipId]: objectId },
            'joy.clipMediaKinds': { [clipId]: 'video' },
          },
          universalTimeline: {
            schemaVersion: 1,
            items: [...(initial.bundle.visual.universalTimeline?.items ?? []), item],
          },
        },
      },
    });
    store.close();

    const scope = [
      '--clip',
      clipId,
      '--track',
      visualTrack.id,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
    ];
    const help = await run(['edit', '--help', '--format=json']);
    expect(help.code, help.all).toBe(0);
    expect(help.json()).toMatchObject({
      command: 'help',
      result: {
        name: 'edit',
        machineActions: expect.arrayContaining(['effects', 'prepare', 'apply', 'undo']),
      },
    });

    const query = await run([
      'edit',
      'effects',
      ...scope,
      '--expected-revision',
      seeded.resultingRevision,
      '--format=json',
      '--request-id',
      'sepia-effects-list',
    ]);
    expect(query.code, query.all).toBe(0);
    expect(query.stderr).toBe('');
    expect(query.json()).toMatchObject({
      command: 'edit effects',
      ok: true,
      result: {
        kind: 'clip-effect-list',
        baseRevision: seeded.resultingRevision,
        effects: stack.map((effect) => ({ id: effect.id, effectId: effect.effectId })),
      },
    });

    const invalidApply = await run([
      'edit',
      'effects',
      ...scope,
      '--expected-revision',
      seeded.resultingRevision,
      '--apply',
      '--format=json',
    ]);
    expect(invalidApply.code, invalidApply.all).toBe(2);
    expect(invalidApply.stderr).toBe('');
    expect(invalidApply.json()).toMatchObject({
      command: 'edit effects',
      error: { code: 'USAGE' },
    });

    const missing = await run([
      'edit',
      'prepare',
      'effect.removeClip',
      ...scope,
      '--effect-instance',
      'missing-sepia',
      '--expected-revision',
      seeded.resultingRevision,
      '--format=json',
      '--request-id',
      'sepia-effects-missing',
    ]);
    expect(missing.code, missing.all).toBe(2);
    expect(missing.stderr).toBe('');
    expect(missing.json()).toMatchObject({
      command: 'edit prepare',
      error: { code: 'EDIT_EFFECT_NOT_FOUND' },
      exitCode: 2,
    });

    const invalidPosition = await run([
      'edit',
      'prepare',
      'effect.reorderClip',
      ...scope,
      '--effect-instance',
      'sepia-last',
      '--index',
      '3',
      '--expected-revision',
      seeded.resultingRevision,
      '--format=json',
    ]);
    expect(invalidPosition.code, invalidPosition.all).toBe(2);
    expect(invalidPosition.json()).toMatchObject({
      error: { code: 'EDIT_EFFECT_INDEX_OUT_OF_RANGE' },
    });

    const readStack = () => {
      const reader = new SqliteProjectHeadStore(sqlitePath);
      try {
        return reader.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects;
      } finally {
        reader.close();
      }
    };
    const runMutation = async (
      action: 'setClipAmount' | 'removeClip' | 'reorderClip' | 'setClipEnabled',
      instanceId: string,
      amount?: string,
    ) => {
      const beforeEffects = readStack();
      const reader = new SqliteProjectHeadStore(sqlitePath);
      let revision: string;
      try {
        revision = reader.readHead(projectId)!.revision;
      } finally {
        reader.close();
      }
      const operation = `effect.${action}`;
      const request = await run([
        'edit',
        'prepare',
        operation,
        ...scope,
        '--effect-instance',
        instanceId,
        ...(amount === undefined
          ? []
          : [
              action === 'reorderClip'
                ? '--index'
                : action === 'setClipEnabled'
                  ? '--enabled'
                  : '--amount',
              amount,
            ]),
        '--expected-revision',
        revision,
        '--format=json',
        '--request-id',
        `sepia-${action}-${instanceId}`,
      ]);
      expect(request.code, request.all).toBe(0);
      expect(request.stderr).toBe('');
      const plan = request.json();
      expect(plan).toMatchObject({
        command: 'edit prepare',
        baseRevision: revision,
        result: {
          kind: 'prepared-edit',
          operation: { kind: operation, effectInstanceId: instanceId },
        },
      });
      const planPath = sandbox.path(`reviewed ${action} ${instanceId}.json`);
      writeFileSync(planPath, request.stdout);
      const apply = await run([
        'edit',
        'apply',
        '--input',
        planPath,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--expected-revision',
        revision,
        '--apply',
        '--format=json',
        '--request-id',
        `sepia-apply-${action}-${instanceId}`,
      ]);
      expect(apply.code, apply.all).toBe(0);
      const receipt = apply.json<{
        readonly result: { readonly receipt: { readonly resultingRevision: string } };
      }>();
      expect(receipt).toMatchObject({
        command: 'edit apply',
        ok: true,
        result: { kind: 'edit-receipt' },
      });
      expect(readStack()).toEqual(
        action === 'setClipAmount'
          ? beforeEffects?.map((effect) =>
              effect.id === instanceId
                ? { ...effect, params: { ...effect.params, amount: Number(amount) } }
                : effect,
            )
          : action === 'setClipEnabled'
            ? beforeEffects?.map((effect) =>
                effect.id === instanceId ? { ...effect, enabled: amount === 'true' } : effect,
              )
            : action === 'reorderClip'
              ? (() => {
                  const effects = [...(beforeEffects ?? [])];
                  const index = effects.findIndex((effect) => effect.id === instanceId);
                  const [effect] = effects.splice(index, 1);
                  effects.splice(Number(amount), 0, effect!);
                  return effects;
                })()
              : beforeEffects?.filter((effect) => effect.id !== instanceId),
      );
      const replay = await run([
        'edit',
        'apply',
        '--input',
        planPath,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--expected-revision',
        revision,
        '--apply',
        '--format=json',
        '--request-id',
        `sepia-replay-${action}-${instanceId}`,
      ]);
      expect(replay.code, replay.all).toBe(0);
      expect(replay.json()).toMatchObject({ result: { kind: 'edit-receipt' } });
      const appliedRevision = receipt.result.receipt.resultingRevision;
      const undo = await run([
        'edit',
        'undo',
        '--input',
        planPath,
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--expected-revision',
        appliedRevision,
        '--apply',
        '--format=json',
        '--request-id',
        `sepia-undo-${action}-${instanceId}`,
      ]);
      expect(undo.code, undo.all).toBe(0);
      expect(undo.json()).toMatchObject({
        command: 'edit undo',
        ok: true,
        result: { kind: 'edit-receipt' },
      });
      expect(readStack()).toEqual(beforeEffects);
    };

    await runMutation('setClipAmount', 'sepia-first', '0.9');
    await runMutation('removeClip', 'sepia-last');
    await runMutation('reorderClip', 'sepia-last', '0');
    await runMutation('setClipEnabled', 'sepia-first', 'false');
    const legacyJson = await run(['edit', 'effects', ...scope, '--json']);
    expect(legacyJson.code, legacyJson.all).toBe(0);
    expect(legacyJson.stderr).toBe('');
    expect(legacyJson.json()).toMatchObject({
      kind: 'clip-effect-list',
      effects: stack.map((effect) => ({ id: effect.id, effectId: effect.effectId })),
    });

    const rateStore = new SqliteProjectHeadStore(sqlitePath);
    const rateBefore = rateStore.readHead(projectId)!;
    const savedVisual = rateBefore.bundle.visual;
    const visualRoot = savedVisual.compositions[root.id]!;
    const controller = savedVisual.visualObjects[objectId]!;
    rateStore.commit({
      projectId,
      expectedRevision: rateBefore.revision,
      requestKey: 'seed-machine-speed',
      policyDigest: 'fixture',
      operationDigest: 'seed-machine-speed',
      bundle: {
        ...rateBefore.bundle,
        visual: {
          ...savedVisual,
          visualObjects: {
            ...savedVisual.visualObjects,
            [objectId]: { ...controller, effects: [] },
          },
          compositions: {
            ...savedVisual.compositions,
            [root.id]: {
              ...visualRoot,
              tracks: visualRoot.tracks.some((track) => track.id === visualTrack.id)
                ? visualRoot.tracks.map((track) =>
                    track.id === visualTrack.id
                      ? { ...track, clips: [...track.clips, clip] }
                      : track,
                  )
                : [
                    ...visualRoot.tracks,
                    {
                      id: visualTrack.id,
                      kind: 'video' as const,
                      family: 'visual' as const,
                      name: visualTrack.name ?? 'Video',
                      order: visualTrack.order,
                      enabled: visualTrack.enabled,
                      locked: false,
                      clips: [clip],
                    },
                  ],
            },
          },
        },
      },
    });
    const rateHead = rateStore.readHead(projectId)!;
    rateStore.close();
    expect({
      timelineRoot: rateHead.bundle.timeline.rootCompositionId,
      visualRoot: rateHead.bundle.visual.rootCompositionId,
      timelineSize: [
        rateHead.bundle.timeline.compositions[root.id]?.width,
        rateHead.bundle.timeline.compositions[root.id]?.height,
        rateHead.bundle.timeline.compositions[root.id]?.durationUs,
      ],
      visualSize: [
        rateHead.bundle.visual.compositions[root.id]?.width,
        rateHead.bundle.visual.compositions[root.id]?.height,
        rateHead.bundle.visual.compositions[root.id]?.durationUs,
      ],
      timelineClips: rateHead.bundle.timeline.compositions[root.id]?.tracks
        .filter((track) => track.id === visualTrack.id)
        .flatMap((track) => track.clips.map((entry) => entry.id)),
      visualClips: rateHead.bundle.visual.compositions[root.id]?.tracks
        .filter((track) => track.id === visualTrack.id)
        .flatMap((track) => track.clips.map((entry) => entry.id)),
    }).toMatchObject({
      timelineRoot: root.id,
      visualRoot: root.id,
      visualSize: [root.width, root.height, root.durationUs],
      timelineClips: [clipId],
      visualClips: [clipId],
    });
    const ratePlan = await run([
      'edit',
      'prepare',
      'timeline.setClipRate',
      ...scope,
      '--value',
      '2',
      '--expected-revision',
      rateHead.revision,
      '--format=json',
    ]);
    expect(ratePlan.code, ratePlan.all).toBe(0);
    expect(ratePlan.json()).toMatchObject({
      command: 'edit prepare',
      result: { kind: 'prepared-edit', operation: { kind: 'timeline.setClipRate', rate: 2 } },
    });
    const ratePlanPath = sandbox.path('reviewed clip rate.json');
    writeFileSync(ratePlanPath, ratePlan.stdout);
    const rateApplyArgs = [
      'edit',
      'apply',
      '--input',
      ratePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      rateHead.revision,
      '--apply',
      '--format=json',
    ];
    const rateApply = await run(rateApplyArgs);
    expect(rateApply.code, rateApply.all).toBe(0);
    const rateReceipt = rateApply.json<{ result: { receipt: { resultingRevision: string } } }>();
    const appliedStore = new SqliteProjectHeadStore(sqlitePath);
    const changed = appliedStore.readHead(projectId)!;
    appliedStore.close();
    expect(
      changed.bundle.timeline.compositions[root.id]!.tracks.find(
        (track) => track.id === visualTrack.id,
      )!.clips.find((entry) => entry.id === clipId),
    ).toMatchObject({ durationUs: 1_000_000, playbackRate: 2 });
    expect(
      changed.bundle.visual.compositions[root.id]!.tracks.find(
        (track) => track.id === visualTrack.id,
      )!.clips.find((entry) => entry.id === clipId),
    ).toMatchObject({ durationUs: 1_000_000, playbackRate: 2 });
    expect((await run(rateApplyArgs)).code).toBe(0);
    const unchangedRate = await run([
      'edit',
      'prepare',
      'timeline.setClipRate',
      ...scope,
      '--value',
      '2',
      '--expected-revision',
      rateReceipt.result.receipt.resultingRevision,
      '--format=json',
    ]);
    expect(unchangedRate.code, unchangedRate.all).toBe(2);
    expect(unchangedRate.json()).toMatchObject({ error: { code: 'EDIT_RATE_UNCHANGED' } });
    const rateUndo = await run([
      'edit',
      'undo',
      '--input',
      ratePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      rateReceipt.result.receipt.resultingRevision,
      '--apply',
      '--format=json',
    ]);
    expect(rateUndo.code, rateUndo.all).toBe(0);
    const undoneStore = new SqliteProjectHeadStore(sqlitePath);
    const reverseHead = undoneStore.readHead(projectId)!;
    expect(reverseHead.bundle).toEqual(rateHead.bundle);
    undoneStore.close();
    const reversePlan = await run([
      'edit',
      'prepare',
      'timeline.toggleClipReverse',
      ...scope,
      '--expected-revision',
      reverseHead.revision,
      '--format=json',
    ]);
    expect(reversePlan.code, reversePlan.all).toBe(0);
    expect(reversePlan.json()).toMatchObject({
      command: 'edit prepare',
      result: { kind: 'prepared-edit', operation: { kind: 'timeline.toggleClipReverse', clipId } },
    });
    const reversePlanPath = sandbox.path('reviewed reverse.json');
    writeFileSync(reversePlanPath, reversePlan.stdout);
    const reverseArgs = [
      'edit',
      'apply',
      '--input',
      reversePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      reverseHead.revision,
      '--apply',
      '--format=json',
    ];
    const reverseApply = await run(reverseArgs);
    expect(reverseApply.code, reverseApply.all).toBe(0);
    const reverseReceipt = reverseApply.json<{
      result: { receipt: { resultingRevision: string } };
    }>();
    const reverseStore = new SqliteProjectHeadStore(sqlitePath);
    const reverseSaved = reverseStore.readHead(projectId)!;
    reverseStore.close();
    expect(
      reverseSaved.bundle.timeline.compositions[root.id]!.tracks.find(
        (track) => track.id === visualTrack.id,
      )!.clips.find((entry) => entry.id === clipId),
    ).toMatchObject({ sourceInUs: 1_999_999, durationUs: 2_000_000, reversed: true });
    expect(
      reverseSaved.bundle.visual.compositions[root.id]!.tracks.find(
        (track) => track.id === visualTrack.id,
      )!.clips.find((entry) => entry.id === clipId),
    ).toMatchObject({ sourceInUs: 1_999_999, durationUs: 2_000_000, reversed: true });
    expect((await run(reverseArgs)).code).toBe(0);
    const reverseUndo = await run([
      'edit',
      'undo',
      '--input',
      reversePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      reverseReceipt.result.receipt.resultingRevision,
      '--apply',
      '--format=json',
    ]);
    expect(reverseUndo.code, reverseUndo.all).toBe(0);
    const finalStore = new SqliteProjectHeadStore(sqlitePath);
    const afterReverseUndo = finalStore.readHead(projectId)!;
    expect(afterReverseUndo.bundle).toEqual(reverseHead.bundle);
    const { [objectId]: _controller, ...otherObjects } =
      afterReverseUndo.bundle.visual.visualObjects;
    const pluginData = { ...afterReverseUndo.bundle.visual.pluginData };
    delete pluginData['joy.clipObjects'];
    delete pluginData['joy.clipMediaKinds'];
    finalStore.commit({
      projectId,
      expectedRevision: afterReverseUndo.revision,
      requestKey: 'machine-freeze-seed',
      policyDigest: 'fixture',
      operationDigest: 'machine-freeze-seed',
      bundle: {
        ...afterReverseUndo.bundle,
        visual: { ...afterReverseUndo.bundle.visual, visualObjects: otherObjects, pluginData },
      },
    });
    const freezeHead = finalStore.readHead(projectId)!;
    finalStore.close();
    const freezePlan = await run([
      'edit',
      'prepare',
      'timeline.freezeFrame',
      ...scope,
      '--at',
      '1',
      '--duration',
      '1',
      '--expected-revision',
      freezeHead.revision,
      '--format=json',
    ]);
    expect(freezePlan.code, freezePlan.all).toBe(0);
    const freezeDoc = freezePlan.json<{
      result: { operation: { freezeClipId: string; rightClipId: string } };
    }>();
    const freezePlanPath = sandbox.path('reviewed freeze.json');
    writeFileSync(freezePlanPath, freezePlan.stdout);
    const freezeApplyArgs = [
      'edit',
      'apply',
      '--input',
      freezePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      freezeHead.revision,
      '--apply',
      '--format=json',
    ];
    const freezeApply = await run(freezeApplyArgs);
    expect(freezeApply.code, freezeApply.all).toBe(0);
    const freezeReceipt = freezeApply.json<{
      result: { receipt: { resultingRevision: string } };
    }>();
    const freezeStore = new SqliteProjectHeadStore(sqlitePath);
    const freezeSaved = freezeStore.readHead(projectId)!;
    freezeStore.close();
    const frozen = freezeSaved.bundle.timeline.compositions[root.id]!.tracks.find(
      (track) => track.id === visualTrack.id,
    )!.clips;
    expect(frozen.map((entry) => entry.id)).toEqual([
      clipId,
      freezeDoc.result.operation.freezeClipId,
      freezeDoc.result.operation.rightClipId,
    ]);
    expect(frozen[1]).toMatchObject({
      startUs: 1_000_000,
      durationUs: 1_000_000,
      sourceInUs: 1_000_000,
      playbackRate: 0,
    });
    expect(frozen[2]).toMatchObject({
      startUs: 2_000_000,
      durationUs: 1_000_000,
      sourceInUs: 1_000_000,
    });
    expect(
      freezeSaved.bundle.visual.audio?.clips[freezeDoc.result.operation.freezeClipId],
    ).toMatchObject({ mute: true });
    expect((await run(freezeApplyArgs)).code).toBe(0);
    const freezeUndo = await run([
      'edit',
      'undo',
      '--input',
      freezePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      freezeReceipt.result.receipt.resultingRevision,
      '--apply',
      '--format=json',
    ]);
    expect(freezeUndo.code, freezeUndo.all).toBe(0);
    const verifiedStore = new SqliteProjectHeadStore(sqlitePath);
    const duplicateHead = verifiedStore.readHead(projectId)!;
    expect(duplicateHead.bundle).toEqual(freezeHead.bundle);
    verifiedStore.close();
    const duplicatePlan = await run([
      'edit',
      'prepare',
      'timeline.duplicateClip',
      ...scope,
      '--start',
      '3',
      '--expected-revision',
      duplicateHead.revision,
      '--format=json',
    ]);
    expect(duplicatePlan.code, duplicatePlan.all).toBe(0);
    const duplicateDoc = duplicatePlan.json<{ result: { operation: { newClipId: string } } }>();
    const duplicatePlanPath = sandbox.path('reviewed duplicate.json');
    writeFileSync(duplicatePlanPath, duplicatePlan.stdout);
    const duplicateApplyArgs = [
      'edit',
      'apply',
      '--input',
      duplicatePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      duplicateHead.revision,
      '--apply',
      '--format=json',
    ];
    const duplicateApply = await run(duplicateApplyArgs);
    expect(duplicateApply.code, duplicateApply.all).toBe(0);
    const duplicateReceipt = duplicateApply.json<{
      result: { receipt: { resultingRevision: string } };
    }>();
    const duplicateStore = new SqliteProjectHeadStore(sqlitePath);
    const duplicateSaved = duplicateStore.readHead(projectId)!;
    duplicateStore.close();
    const copied = duplicateSaved.bundle.timeline.compositions[root.id]!.tracks.find(
      (track) => track.id === visualTrack.id,
    )!.clips;
    expect(copied).toEqual([
      expect.objectContaining({ id: clipId, startUs: 0 }),
      expect.objectContaining({
        id: duplicateDoc.result.operation.newClipId,
        startUs: 3_000_000,
        durationUs: 2_000_000,
        sourceInUs: 0,
        assetId,
      }),
    ]);
    expect(
      duplicateSaved.bundle.visual.compositions[root.id]!.tracks.find(
        (track) => track.id === visualTrack.id,
      )!.clips,
    ).toEqual(copied);
    expect((await run(duplicateApplyArgs)).code).toBe(0);
    const duplicateUndo = await run([
      'edit',
      'undo',
      '--input',
      duplicatePlanPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      duplicateReceipt.result.receipt.resultingRevision,
      '--apply',
      '--format=json',
    ]);
    expect(duplicateUndo.code, duplicateUndo.all).toBe(0);
    const duplicateFinalStore = new SqliteProjectHeadStore(sqlitePath);
    expect(duplicateFinalStore.readHead(projectId)!.bundle).toEqual(duplicateHead.bundle);
    duplicateFinalStore.close();
  });

  it('routes revision-bound opacity keyframe read, removal, replay and Undo through the machine process', async () => {
    const sqlitePath = sandbox.path('opacity-keyframes-machine.sqlite3');
    const run = (args: readonly string[]) => sandbox.run(args, { entry: 'bundle' });
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    const initial = store.readHead(projectId)!;
    const objectId = 'machine-opacity-title';
    const seeded = store.commit({
      projectId,
      requestKey: 'machine-seed-opacity-keys',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'machine-seed-opacity-keys',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          visualObjects: {
            ...initial.bundle.visual.visualObjects,
            [objectId]: {
              id: objectId,
              kind: 'text',
              text: 'Synthetic opacity keys',
              transform: {
                x: 0,
                y: 0,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                opacity: 1,
                crop: { left: 0, top: 0, right: 0, bottom: 0 },
              },
              animations: {
                opacity: {
                  keyframes: [
                    { timeUs: 0, value: 1, interpolation: 'linear' },
                    { timeUs: 1_000_000, value: 0.4, interpolation: 'hold' },
                    { timeUs: 2_000_000, value: 0.2, interpolation: 'linear' },
                  ],
                },
              },
            },
          },
        },
      },
    });
    const seededBundle = store.readHead(projectId)!.bundle;
    store.close();
    const scope = [
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--object',
      objectId,
      '--property',
      'opacity',
    ];
    const help = await run(['edit', '--help', '--format=json']);
    expect(help.json()).toMatchObject({
      result: { machineActions: expect.arrayContaining(['keyframes', 'prepare', 'apply', 'undo']) },
    });
    const keys = await run([
      'edit',
      'keyframes',
      ...scope,
      '--expected-revision',
      seeded.resultingRevision,
      '--format=json',
      '--request-id',
      'machine-opacity-keys',
    ]);
    expect(keys.code, keys.all).toBe(0);
    expect(keys.json()).toMatchObject({
      command: 'edit keyframes',
      baseRevision: seeded.resultingRevision,
      result: {
        kind: 'opacity-keyframe-list',
        keyframes: [
          { id: 'opacity@0', timeUs: 0 },
          { id: 'opacity@1000000', timeUs: 1_000_000, interpolation: 'hold' },
          { id: 'opacity@2000000', timeUs: 2_000_000 },
        ],
      },
    });
    const stale = await run([
      'edit',
      'keyframes',
      ...scope,
      '--expected-revision',
      'stale-revision',
      '--format=json',
      '--request-id',
      'machine-opacity-stale-read',
    ]);
    expect(stale.code).toBe(1);
    expect(stale.json()).toMatchObject({
      command: 'edit keyframes',
      error: { code: 'STALE_REVISION' },
    });

    const prepared = await run([
      'edit',
      'prepare',
      'motion.removeKeyframe',
      ...scope,
      '--at',
      '1',
      '--expected-revision',
      seeded.resultingRevision,
      '--format=json',
      '--request-id',
      'machine-opacity-remove',
    ]);
    expect(prepared.code, prepared.all).toBe(0);
    expect(prepared.json()).toMatchObject({
      command: 'edit prepare',
      result: {
        kind: 'prepared-edit',
        policyDigest: 'joy-media-cli-opacity-remove-authoritative-v2',
        baseRevision: seeded.resultingRevision,
        operation: {
          kind: 'motion.removeKeyframe',
          objectId,
          propertyId: 'opacity',
          timeUs: 1_000_000,
        },
      },
    });
    const planPath = sandbox.path('opacity-remove-review.json');
    writeFileSync(planPath, prepared.stdout);
    const applyArgs = [
      'edit',
      'apply',
      '--input',
      planPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--expected-revision',
      seeded.resultingRevision,
      '--apply',
      '--format=json',
    ];
    const applied = await run([...applyArgs, '--request-id', 'machine-opacity-apply']);
    expect(applied.code, applied.all).toBe(0);
    expect(applied.json()).toMatchObject({
      command: 'edit apply',
      ok: true,
      result: { kind: 'edit-receipt' },
    });
    const appliedDocument = applied.json<{
      readonly result: { readonly receipt: { readonly resultingRevision: string } };
    }>();
    const replay = await run([...applyArgs, '--request-id', 'machine-opacity-replay']);
    expect(replay.code, replay.all).toBe(0);
    expect(replay.json<{ readonly result: unknown }>().result).toEqual(appliedDocument.result);
    const undo = await run([
      'edit',
      'undo',
      '--input',
      planPath,
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--apply',
      '--format=json',
      '--request-id',
      'machine-opacity-undo',
    ]);
    expect(undo.code, undo.all).toBe(0);
    expect(undo.json()).toMatchObject({
      command: 'edit undo',
      ok: true,
      result: { kind: 'edit-receipt' },
    });
    const restored = new SqliteProjectHeadStore(sqlitePath);
    try {
      expect(restored.readHead(projectId)?.bundle).toEqual(seededBundle);
    } finally {
      restored.close();
    }
  });

  it('returns the opacity alias-reactivation refusal through the machine process without writing', async () => {
    const sqlitePath = sandbox.path('opacity-alias-reactivation-machine.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    const objectId = 'machine-opacity-alias-target';
    const base = store.readHead(projectId)!;
    const common = {
      ownerKind: 'visual-object' as const,
      ownerId: objectId,
      timeDomain: 'composition' as const,
    };
    const shortBinding = { ...common, propertyId: 'opacity' };
    const namespacedBinding = { ...common, propertyId: 'visual.transform.opacity' };
    const shortCurve = {
      keyframes: [{ timeUs: 1_000_000, value: 0.1, interpolation: 'hold' as const }],
    };
    const authoritativeCurve = {
      keyframes: [{ timeUs: 1_000_000, value: 0.8, interpolation: 'hold' as const }],
    };
    store.commit({
      projectId,
      requestKey: 'seed-machine-opacity-alias-reactivation',
      expectedRevision: base.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-machine-opacity-alias-reactivation',
      bundle: {
        ...base.bundle,
        visual: {
          ...base.bundle.visual,
          visualObjects: {
            ...base.bundle.visual.visualObjects,
            [objectId]: {
              id: objectId,
              kind: 'image',
              transform: {
                x: 0,
                y: 0,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                opacity: 1,
                crop: { left: 0, top: 0, right: 0, bottom: 0 },
              },
            },
          },
          propertyAnimations: {
            [canonicalBindingKey(shortBinding)]: {
              binding: shortBinding,
              value: { kind: 'scalar', curve: shortCurve },
            },
            [canonicalBindingKey(namespacedBinding)]: {
              binding: namespacedBinding,
              value: { kind: 'scalar', curve: authoritativeCurve },
            },
          },
        },
      },
    });
    const seeded = store.readHead(projectId)!;
    store.close();
    const result = await sandbox.run([
      'edit',
      'prepare',
      'motion.removeKeyframe',
      '--object',
      objectId,
      '--property',
      'opacity',
      '--at',
      '1',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--request-id',
      'machine-opacity-alias-reactivation',
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.json()).toMatchObject({
      command: 'edit prepare',
      ok: false,
      error: { code: 'EDIT_MOTION_ALIAS_REACTIVATION' },
      exitCode: 2,
    });
    const after = new SqliteProjectHeadStore(sqlitePath);
    try {
      expect(after.readHead(projectId)).toEqual(seeded);
    } finally {
      after.close();
    }
  });

  it('returns malformed controller bindings through the real machine route without writing', async () => {
    const sqlitePath = sandbox.path('controller-malformed.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    let revision: string;
    try {
      const head = store.readHead(projectId)!;
      revision = head.revision;
      store.commit({
        projectId,
        requestKey: 'seed-malformed-controller-bindings',
        expectedRevision: head.revision,
        policyDigest: 'fixture',
        operationDigest: 'malformed-controller-bindings',
        bundle: {
          ...head.bundle,
          visual: {
            ...head.bundle.visual,
            assets: {
              ...head.bundle.visual.assets,
              'controller-source': {
                id: 'controller-source',
                kind: 'image',
                displayName: 'Controller source',
                descriptor: { mimeType: 'image/png', width: 4, height: 4 },
              },
            },
            pluginData: {
              ...head.bundle.visual.pluginData,
              'joy.clipObjects': ['preserved-opaque-value'],
            },
          },
        },
      });
      revision = store.readHead(projectId)!.revision;
    } finally {
      store.close();
    }
    const result = await sandbox.run([
      'edit',
      'prepare',
      'timeline.insertExistingAsset',
      '--asset',
      'controller-source',
      '--track',
      'track-0',
      '--start',
      '0',
      '--duration',
      '1',
      '--project',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--request-id',
      'controller.malformed',
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.json()).toMatchObject({
      command: 'edit prepare',
      ok: false,
      error: { code: 'EDIT_CONTROLLER_BINDING_MALFORMED' },
      exitCode: 2,
    });
    const after = new SqliteProjectHeadStore(sqlitePath);
    try {
      expect(after.readHead(projectId)?.revision).toBe(revision);
    } finally {
      after.close();
    }
  });

  it('returns a controller ID collision through the real machine route without writing', async () => {
    const sqlitePath = sandbox.path('controller-collision.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    let plan: Record<string, unknown>;
    let seededRevision: string;
    try {
      const head = store.readHead(projectId)!;
      const requestKey = '8f403f85-c5a5-4b91-8d5e-7f8c071bd300';
      const operation = {
        kind: 'timeline.insertExistingAsset',
        compositionId: head.bundle.timeline.rootCompositionId,
        targetTrackId:
          head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId]!.tracks[0]!.id,
        assetId: 'collision-image',
        startUs: 0,
        durationUs: 1_000_000,
        clipId: `${requestKey}-asset-0`,
        controllerIntentVersion: 1,
      };
      const seeded = store.commit({
        projectId,
        requestKey: 'seed-controller-id-collision',
        expectedRevision: head.revision,
        policyDigest: 'fixture',
        operationDigest: 'controller-id-collision',
        bundle: {
          ...head.bundle,
          visual: {
            ...head.bundle.visual,
            assets: {
              ...head.bundle.visual.assets,
              'collision-image': {
                id: 'collision-image',
                kind: 'image',
                displayName: 'Collision source',
                descriptor: { mimeType: 'image/png', width: 4, height: 4 },
              },
            },
            pluginData: {
              ...head.bundle.visual.pluginData,
              'joy.clipObjects': { [`${requestKey}-asset-0`]: 'existing-project-object' },
            },
          },
        },
      });
      seededRevision = seeded.resultingRevision;
      const intent = {
        version: 1,
        kind: 'prepared-edit',
        projectId,
        baseRevision: seededRevision,
        requestKey,
        operation,
        policyDigest: 'joy-media-cli-deterministic-edit-v1',
      };
      plan = {
        ...intent,
        operationDigest: createHash('sha256').update(JSON.stringify(intent)).digest('hex'),
      };
    } finally {
      store.close();
    }
    const result = await sandbox.run(
      [
        'edit',
        'apply',
        '--input=-',
        '--apply',
        '--project',
        projectId,
        '--sqlite-path',
        sqlitePath,
        '--format=json',
        '--request-id',
        'controller.collision',
      ],
      { input: JSON.stringify(plan) },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.json()).toMatchObject({
      command: 'edit apply',
      ok: false,
      error: { code: 'EDIT_CONTROLLER_COLLISION' },
      exitCode: 2,
    });
    const after = new SqliteProjectHeadStore(sqlitePath);
    try {
      expect(after.readHead(projectId)?.revision).toBe(seededRevision);
    } finally {
      after.close();
    }
  });

  it('reports a missing dissolve junction through the real machine process route', async () => {
    const sqlitePath = sandbox.path('dissolve.sqlite3');
    const { projectId, revision } = await makeProject(sqlitePath);
    const result = await sandbox.run([
      'edit',
      'prepare',
      'transition.addAtJunction',
      'missing-outgoing',
      'missing-incoming',
      '--track',
      'track-0',
      '--duration',
      '0.3',
      '--project',
      projectId,
      '--expected-revision',
      revision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(result.code, result.all).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.json()).toMatchObject({
      command: 'edit prepare',
      error: { code: 'EDIT_TRANSITION_SCOPE_MISMATCH' },
      exitCode: 2,
    });
    const head = await sandbox.run([
      'project',
      'open',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(head.json()).toMatchObject({ result: { revision } });
  });

  it('serializes exact transition removal and refusal paths through the machine pipe', async () => {
    const sqlitePath = sandbox.path('transition-remove.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    let preparedRevision: string;
    try {
      const before = store.readHead(projectId)!;
      const compositionId = before.bundle.timeline.rootCompositionId;
      const root = before.bundle.timeline.compositions[compositionId]!;
      const track = root.tracks.find((candidate) => (candidate.family ?? 'visual') === 'visual')!;
      const clips = [
        {
          id: 'remove-out',
          kind: 'video' as const,
          assetId: 'remove-out-asset',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 0,
        },
        {
          id: 'remove-in',
          kind: 'video' as const,
          assetId: 'remove-in-asset',
          startUs: 2_000_000,
          durationUs: 2_000_000,
          sourceInUs: 0,
        },
      ];
      const seeded = store.commit({
        projectId,
        requestKey: 'seed-machine-transition-remove',
        expectedRevision: before.revision,
        policyDigest: 'fixture',
        operationDigest: 'seed-machine-transition-remove',
        bundle: {
          ...before.bundle,
          timeline: {
            ...before.bundle.timeline,
            compositions: {
              ...before.bundle.timeline.compositions,
              [compositionId]: {
                ...root,
                tracks: root.tracks.map((candidate) =>
                  candidate.id === track.id ? { ...candidate, clips } : candidate,
                ),
              },
            },
          },
          visual: {
            ...before.bundle.visual,
            compositions: {
              ...before.bundle.visual.compositions,
              [compositionId]: {
                ...before.bundle.visual.compositions[compositionId]!,
                tracks: [
                  ...before.bundle.visual.compositions[compositionId]!.tracks.filter(
                    (candidate) => candidate.id !== track.id,
                  ),
                  {
                    id: track.id,
                    kind: 'video',
                    family: 'visual',
                    name: track.name ?? 'Video',
                    order: track.order,
                    enabled: track.enabled,
                    locked: track.locked ?? false,
                    clips,
                  },
                ],
              },
            },
            assets: {
              ...before.bundle.visual.assets,
              ...Object.fromEntries(
                clips.map((clip) => [
                  clip.assetId,
                  {
                    id: clip.assetId,
                    kind: 'video' as const,
                    displayName: clip.assetId,
                    descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000 },
                  },
                ]),
              ),
            },
            universalTimeline: {
              schemaVersion: 1,
              items: clips.map((clip, index) => ({
                id: clip.id,
                compositionId,
                trackId: track.id,
                elementKind: 'video' as const,
                startUs: clip.startUs,
                durationUs: clip.durationUs,
                sourceInUs: clip.sourceInUs,
                source: { kind: 'asset' as const, id: clip.assetId },
                withinTrackOrder: index,
              })),
            },
            transitions: [
              {
                id: 'saved-machine-transition',
                trackId: track.id,
                leftClipId: clips[0]!.id,
                rightClipId: clips[1]!.id,
                type: 'unknown',
                durationUs: 400_000,
              },
            ],
          },
        },
      });
      preparedRevision = seeded.resultingRevision;
    } finally {
      store.close();
    }
    const result = await sandbox.run([
      'edit',
      'prepare',
      'transition.remove',
      'missing-transition',
      '--project',
      projectId,
      '--expected-revision',
      preparedRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(result.code, result.all).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.json()).toMatchObject({
      command: 'edit prepare',
      ok: false,
      error: { code: 'EDIT_TRANSITION_SCOPE_MISMATCH' },
      exitCode: 2,
    });
    const head = await sandbox.run([
      'project',
      'open',
      projectId,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(head.json()).toMatchObject({ result: { revision: preparedRevision } });

    const unsupported = await sandbox.run([
      'edit',
      'prepare',
      'transition.remove',
      'saved-machine-transition',
      '--project',
      projectId,
      '--expected-revision',
      preparedRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--request-id',
      'transition.remove.unsupported',
    ]);
    expect(unsupported.code, unsupported.all).toBe(2);
    expect(unsupported.stderr).toBe('');
    expect(unsupported.json()).toMatchObject({
      command: 'edit prepare',
      ok: false,
      error: { code: 'EDIT_TRANSITION_BACKEND_UNSUPPORTED' },
      exitCode: 2,
    });

    const winnerStore = new SqliteProjectHeadStore(sqlitePath);
    let winnerRevision: string;
    try {
      const current = winnerStore.readHead(projectId)!;
      const transitions = current.bundle.visual.transitions ?? [];
      winnerRevision = winnerStore.commit({
        projectId,
        requestKey: 'seed-machine-supported-transition',
        expectedRevision: current.revision,
        policyDigest: 'fixture',
        operationDigest: 'seed-machine-supported-transition',
        bundle: {
          ...current.bundle,
          visual: {
            ...current.bundle.visual,
            transitions: transitions.map((transition) => ({ ...transition, type: 'gl:fade' })),
          },
        },
      }).resultingRevision;
    } finally {
      winnerStore.close();
    }

    const listing = await sandbox.run([
      'edit',
      'transitions',
      '--project',
      projectId,
      '--expected-revision',
      winnerRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(listing.code, listing.all).toBe(0);
    expect(listing.json()).toMatchObject({
      result: {
        kind: 'transition-list',
        transitions: [
          {
            id: 'saved-machine-transition',
            backendSupported: true,
            prepareEligibility: { state: 'eligible' },
          },
        ],
      },
    });

    const plan = await sandbox.run([
      'edit',
      'prepare',
      'transition.remove',
      'saved-machine-transition',
      '--project',
      projectId,
      '--expected-revision',
      winnerRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--request-id',
      'transition.remove.approved',
    ]);
    expect(plan.code, plan.all).toBe(0);
    expect(plan.json()).toMatchObject({
      result: {
        kind: 'prepared-edit',
        operation: { kind: 'transition.remove', transitionId: 'saved-machine-transition' },
      },
    });
    const planPath = sandbox.path('transition-remove-plan.json');
    writeFileSync(planPath, plan.stdout);
    const applied = await sandbox.run([
      'edit',
      'apply',
      '--input',
      planPath,
      '--project',
      projectId,
      '--expected-revision',
      winnerRevision,
      '--sqlite-path',
      sqlitePath,
      '--apply',
      '--format=json',
      '--request-id',
      'transition.remove.apply',
    ]);
    expect(applied.code, applied.all).toBe(0);
    expect(applied.json()).toMatchObject({ command: 'edit apply', ok: true, exitCode: 0 });
    const after = new SqliteProjectHeadStore(sqlitePath);
    try {
      expect(after.readHead(projectId)?.bundle.visual.transitions).toEqual([]);
    } finally {
      after.close();
    }
  });

  it('blocks removal when the Creative mirror disagrees with the Classic junction', async () => {
    const sqlitePath = sandbox.path('transition-creative-mismatch.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    let savedRevision: string;
    try {
      const before = store.readHead(projectId)!;
      const compositionId = before.bundle.timeline.rootCompositionId;
      const classicRoot = before.bundle.timeline.compositions[compositionId]!;
      const classicTrack = classicRoot.tracks.find((candidate) => candidate.kind === 'video')!;
      const creativeRoot = before.bundle.visual.compositions[compositionId]!;
      const clips = [
        {
          id: 'mismatch-left',
          kind: 'video' as const,
          assetId: 'mismatch-left-asset',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 0,
        },
        {
          id: 'mismatch-right',
          kind: 'video' as const,
          assetId: 'mismatch-right-asset',
          startUs: 2_000_000,
          durationUs: 2_000_000,
          sourceInUs: 0,
        },
      ];
      const creativeClips = [{ ...clips[0]!, durationUs: 1_900_000 }, clips[1]!];
      savedRevision = store.commit({
        projectId,
        requestKey: 'seed-machine-transition-creative-mismatch',
        expectedRevision: before.revision,
        policyDigest: 'fixture',
        operationDigest: 'seed-machine-transition-creative-mismatch',
        bundle: {
          ...before.bundle,
          timeline: {
            ...before.bundle.timeline,
            compositions: {
              ...before.bundle.timeline.compositions,
              [compositionId]: {
                ...classicRoot,
                tracks: classicRoot.tracks.map((candidate) =>
                  candidate.id === classicTrack.id ? { ...candidate, clips } : candidate,
                ),
              },
            },
          },
          visual: {
            ...before.bundle.visual,
            compositions: {
              ...before.bundle.visual.compositions,
              [compositionId]: {
                ...creativeRoot,
                tracks: [
                  ...creativeRoot.tracks.filter((candidate) => candidate.id !== classicTrack.id),
                  {
                    id: classicTrack.id,
                    kind: 'video',
                    family: 'visual',
                    name: 'Video',
                    order: classicTrack.order,
                    enabled: classicTrack.enabled,
                    locked: false,
                    clips: creativeClips,
                  },
                ],
              },
            },
            transitions: [
              {
                id: 'creative-mismatch-transition',
                trackId: classicTrack.id,
                leftClipId: clips[0]!.id,
                rightClipId: clips[1]!.id,
                type: 'gl:fade',
                durationUs: 400_000,
              },
            ],
          },
        },
      }).resultingRevision;
    } finally {
      store.close();
    }

    const listing = await sandbox.run([
      'edit',
      'transitions',
      '--project',
      projectId,
      '--expected-revision',
      savedRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(listing.code, listing.all).toBe(0);
    expect(listing.json()).toMatchObject({
      result: {
        transitions: [
          {
            id: 'creative-mismatch-transition',
            prepareEligibility: { state: 'blocked', reason: 'scope-mismatch' },
          },
        ],
      },
    });
    const prepared = await sandbox.run([
      'edit',
      'prepare',
      'transition.remove',
      'creative-mismatch-transition',
      '--project',
      projectId,
      '--expected-revision',
      savedRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--request-id',
      'transition.remove.creative-mismatch',
    ]);
    expect(prepared.code, prepared.all).toBe(2);
    expect(prepared.stderr).toBe('');
    expect(prepared.json()).toMatchObject({
      command: 'edit prepare',
      error: { code: 'EDIT_TRANSITION_SCOPE_MISMATCH' },
    });
    const after = new SqliteProjectHeadStore(sqlitePath);
    let boundedRevision: string;
    try {
      expect(after.readHead(projectId)?.revision).toBe(savedRevision);
      expect(after.readHead(projectId)?.bundle.visual.transitions).toHaveLength(1);
      const current = after.readHead(projectId)!;
      const compositionId = current.bundle.timeline.rootCompositionId;
      const classicRoot = current.bundle.timeline.compositions[compositionId]!;
      const classicTrack = classicRoot.tracks.find((candidate) => candidate.kind === 'video')!;
      const visualRoot = current.bundle.visual.compositions[compositionId]!;
      const classicPair = classicTrack.clips.filter((clip) =>
        ['mismatch-left', 'mismatch-right'].includes(clip.id),
      );
      boundedRevision = after.commit({
        projectId,
        requestKey: 'seed-machine-transition-creative-bounds',
        expectedRevision: savedRevision,
        policyDigest: 'fixture',
        operationDigest: 'seed-machine-transition-creative-bounds',
        bundle: {
          ...current.bundle,
          visual: {
            ...current.bundle.visual,
            compositions: {
              ...current.bundle.visual.compositions,
              [compositionId]: {
                ...visualRoot,
                durationUs: 3_500_000,
                tracks: visualRoot.tracks.map((track) =>
                  track.id === classicTrack.id ? { ...track, clips: classicPair } : track,
                ),
              },
            },
          },
        },
      }).resultingRevision;
    } finally {
      after.close();
    }

    const boundedListing = await sandbox.run([
      'edit',
      'transitions',
      '--project',
      projectId,
      '--expected-revision',
      boundedRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
    ]);
    expect(boundedListing.code, boundedListing.all).toBe(0);
    expect(boundedListing.json()).toMatchObject({
      result: {
        transitions: [
          {
            id: 'creative-mismatch-transition',
            prepareEligibility: { state: 'blocked', reason: 'scope-mismatch' },
          },
        ],
      },
    });
    const boundedPrepare = await sandbox.run([
      'edit',
      'prepare',
      'transition.remove',
      'creative-mismatch-transition',
      '--project',
      projectId,
      '--expected-revision',
      boundedRevision,
      '--sqlite-path',
      sqlitePath,
      '--format=json',
      '--request-id',
      'transition.remove.creative-bounds',
    ]);
    expect(boundedPrepare.code, boundedPrepare.all).toBe(2);
    expect(boundedPrepare.json()).toMatchObject({
      command: 'edit prepare',
      error: { code: 'EDIT_TRANSITION_SCOPE_MISMATCH' },
    });
    const boundedAfter = new SqliteProjectHeadStore(sqlitePath);
    try {
      expect(boundedAfter.readHead(projectId)?.revision).toBe(boundedRevision);
      expect(boundedAfter.readHead(projectId)?.bundle.visual.transitions).toHaveLength(1);
    } finally {
      boundedAfter.close();
    }
  });

  it('redacts unsafe saved transition metadata from every CLI output format', async () => {
    const sqlitePath = sandbox.path('transition-list-redaction.sqlite3');
    const { projectId } = await makeProject(sqlitePath);
    const store = new SqliteProjectHeadStore(sqlitePath);
    try {
      const before = store.readHead(projectId)!;
      const compositionId = before.bundle.timeline.rootCompositionId;
      const root = before.bundle.timeline.compositions[compositionId]!;
      const track = root.tracks.find((candidate) => (candidate.family ?? 'visual') === 'visual')!;
      store.commit({
        projectId,
        requestKey: 'seed-transition-list-redaction',
        expectedRevision: before.revision,
        policyDigest: 'fixture',
        operationDigest: 'seed-transition-list-redaction',
        bundle: {
          ...before.bundle,
          visual: {
            ...before.bundle.visual,
            timelineTrackDeck: {
              schemaVersion: 1,
              rows: [
                {
                  compositionId,
                  trackId: track.id,
                  family: 'visual',
                  name: 'Video',
                  order: track.order,
                  enabled: true,
                  locked: true,
                },
              ],
            },
            transitions: [
              {
                id: 'locked-transition',
                trackId: track.id,
                leftClipId: 'left',
                rightClipId: 'right',
                type: 'gl:fade',
                durationUs: 400_000,
              },
              {
                id: 'unknown-backend',
                trackId: track.id,
                leftClipId: 'left',
                rightClipId: 'right',
                type: 'CLI_CONTROL_CANARY/transition-secret',
                durationUs: 400_000,
              },
              {
                id: 'CLI_IMPOSSIBLE/ID_CANARY',
                trackId: track.id,
                leftClipId: 'left',
                rightClipId: 'right',
                type: 'gl:fade',
                durationUs: 400_000,
              },
            ],
          },
        },
      });
    } finally {
      store.close();
    }
    const base = ['edit', 'transitions', '--project', projectId, '--sqlite-path', sqlitePath];
    const outputs = [
      await sandbox.run(base),
      await sandbox.run([...base, '--json']),
      await sandbox.run([...base, '--format=json']),
      await sandbox.run([...base, '--format=ndjson']),
    ];
    for (const output of outputs) {
      expect(output.code, output.all).toBe(0);
      expect(output.all).not.toContain('CLI_CONTROL_CANARY');
      expect(output.all).not.toContain('CLI_IMPOSSIBLE/ID_CANARY');
      expect(output.all).toContain('locked-transition');
      expect(output.all).toContain('blocked');
      expect(output.all).toContain('unknown-backend');
    }
    expect(outputs[1]!.json()).toMatchObject({ omittedCount: 1 });
    expect(outputs[3]!.all).toContain('"omittedCount":1');
    expect(outputs[2]!.json()).toMatchObject({
      result: {
        kind: 'transition-list',
        totalCount: 3,
        returnedCount: 2,
        omittedCount: 1,
        truncatedCount: 0,
        transitions: [
          {
            id: 'locked-transition',
            backendSupported: true,
            prepareEligibility: { state: 'blocked', reason: 'locked' },
          },
          {
            id: 'unknown-backend',
            type: 'unknown',
            backendSupported: false,
            prepareEligibility: { state: 'blocked', reason: 'unsupported-backend' },
          },
        ],
      },
    });
  });

  it('reports bundled editor catalogs without provisioning a local profile', async () => {
    const before = readdirSync(sandbox.home).sort();
    const families = await sandbox.run(['catalog', 'list', '--non-interactive']);
    expect(families.code, families.all).toBe(0);
    expect(families.json()).toMatchObject({
      command: 'catalog list',
      result: {
        kind: 'catalog-families',
        families: [
          { id: 'transitions' },
          { id: 'effects' },
          { id: 'color' },
          { id: 'fonts' },
          { id: 'titles' },
          { id: 'captions' },
          { id: 'motion' },
          { id: 'looks' },
        ],
      },
    });
    const font = await sandbox.run([
      'catalog',
      'show',
      'fonts',
      'Vazirmatn Variable',
      '--format=json',
    ]);
    expect(font.json()).toMatchObject({
      result: {
        family: 'fonts',
        entry: { license: 'OFL-1.1', bundled: true, scripts: expect.stringContaining('Persian') },
      },
    });
    const motion = await sandbox.run(['catalog', 'show', 'motion', 'joy-fade-in', '--format=json']);
    expect(motion.json()).toMatchObject({ result: { entry: { channels: ['opacity'] } } });
    const missing = await sandbox.run([
      'catalog',
      'show',
      'captions',
      'not-a-template',
      '--format=json',
    ]);
    expect(missing.code).toBe(1);
    expect(missing.json()).toMatchObject({ error: { code: 'CATALOG_ENTRY_NOT_FOUND' } });
    expect(readdirSync(sandbox.home).sort()).toEqual(before);
  });

  it('reads a live publication and an exited local job without replaying the work', async () => {
    const databasePath = sandbox.path('worker lifecycle.sqlite3');
    const database = ['--sqlite-path', databasePath, '--format=json'];
    const created = await sandbox.run([
      'project',
      'create',
      'Job lifecycle',
      '--native',
      '--idempotency-key',
      'job-lifecycle-create',
      ...database,
    ]);
    expect(created.code, created.all).toBe(0);
    const { projectId, revision } = created.json<{ result: Head }>().result;
    const deadPid = Number(
      execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], {
        encoding: 'utf8',
        windowsHide: true,
      }).trim(),
    );
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`CREATE TABLE local_render_jobs(
        id TEXT, project_id TEXT, request_key TEXT, revision TEXT, preset TEXT, output TEXT,
        state TEXT, publication_claimed INTEGER, worker_pid INTEGER, created_at INTEGER,
        updated_at INTEGER, result_json TEXT, error_code TEXT
      )`);
      const add = db.prepare(
        'INSERT INTO local_render_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)',
      );
      const now = Date.now();
      const output = sandbox.path('must stay empty.mp4');
      add.run(
        'still-publishing',
        projectId,
        'live',
        revision,
        'mp4',
        output,
        'running',
        1,
        process.pid,
        now - 65_000,
        now - 60_000,
      );
      add.run(
        'known-exit',
        projectId,
        'dead',
        revision,
        'mp4',
        output,
        'running',
        1,
        deadPid,
        now,
        now,
      );
      add.run(
        'cancelled-exit',
        projectId,
        'cancelled',
        revision,
        'mp4',
        output,
        'cancelling',
        0,
        deadPid,
        now,
        now,
      );
    } finally {
      db.close();
    }
    const scope = ['--project', projectId, ...database];
    const live = await sandbox.run(['job', 'show', 'still-publishing', ...scope]);
    const knownExit = await sandbox.run([
      'job',
      'wait',
      'known-exit',
      '--timeout-ms',
      '3000',
      ...scope,
    ]);
    const cancelledExit = await sandbox.run(['job', 'show', 'cancelled-exit', ...scope]);
    expect(live.json()).toMatchObject({ result: { state: 'publishing' } });
    expect(knownExit.json()).toMatchObject({
      result: { state: 'interrupted', failureCode: 'OUTCOME_UNKNOWN' },
    });
    expect(cancelledExit.json()).toMatchObject({
      result: { state: 'interrupted', failureCode: 'OUTCOME_UNKNOWN' },
    });
    expect(existsSync(sandbox.path('must stay empty.mp4'))).toBe(false);
  });

  it('reviews, applies and undoes a BOM-enabled proposal without a model or implicit write', async () => {
    const { projectId, revision } = await makeProject();
    const prepare = [
      '--format',
      'json',
      'edit',
      'prepare',
      'text.insertTemplate',
      'clean-title',
      'سلام synthetic',
      '--project',
      projectId,
      '--start',
      '0.2',
      '--duration',
      '1',
      '--expected-revision',
      revision,
    ];
    const preview = await sandbox.run(prepare, { entry: 'bundle' });
    expect(preview.code, preview.all).toBe(0);
    expect(preview.json()).toMatchObject({
      command: 'edit prepare',
      projectId,
      baseRevision: revision,
      ok: true,
      result: { kind: 'prepared-edit', projectId, baseRevision: revision },
    });
    const path = sandbox.path('approved plan with spaces.json');
    writeFileSync(path, '\uFEFF' + preview.stdout);
    const denied = await sandbox.run([
      'edit',
      'apply',
      '--project',
      projectId,
      '--input',
      path,
      '--format=ndjson',
      '--request-id',
      'approval.1',
    ]);
    expect(denied.code, denied.all).toBe(1);
    expect(denied.stderr).toBe('');
    expect(denied.ndjson()).toMatchObject([
      { schemaVersion: 1, requestId: 'approval.1', sequence: 1, type: 'started', projectId },
      {
        schemaVersion: 1,
        requestId: 'approval.1',
        sequence: 2,
        type: 'approval_required',
        review: { command: 'edit prepare' },
      },
      {
        schemaVersion: 1,
        requestId: 'approval.1',
        sequence: 3,
        type: 'failed',
        exitCode: 1,
        ok: false,
        error: { code: 'APPROVAL_REQUIRED', retryable: false },
      },
    ]);
    const dryRun = await sandbox.run([
      'edit',
      'apply',
      '--input',
      path,
      '--project',
      projectId,
      '--dry-run',
    ]);
    expect(dryRun.code, dryRun.all).toBe(0);
    expect(dryRun.json()).toMatchObject({
      result: { kind: 'edit-validation', baseRevision: revision },
    });
    const approved = await sandbox.run(
      [
        'edit',
        'apply',
        '--project',
        projectId,
        '--input=-',
        '--apply',
        '--format=ndjson',
        '--expected-revision',
        revision,
      ],
      { input: '\uFEFF' + preview.stdout },
    );
    expect(approved.code, approved.all).toBe(0);
    const records = approved.ndjson<{ result?: { receipt: { resultingRevision: string } } }>();
    expect(records).toMatchObject([
      { sequence: 1, type: 'started' },
      { sequence: 2, type: 'completed', ok: true, projectId, baseRevision: revision },
    ]);
    const resulting = records[1]?.result?.receipt.resultingRevision;
    expect(resulting).toBeTruthy();
    const stale = await sandbox.run(prepare);
    expect(stale.code, stale.all).toBe(1);
    expect(stale.json()).toMatchObject({
      error: { code: 'STALE_REVISION', currentRevision: resulting },
    });
    const undo = await sandbox.run([
      'edit',
      'undo',
      '--input',
      path,
      '--project',
      projectId,
      '--apply',
      '--expected-revision',
      resulting!,
      '--format',
      'json',
    ]);
    expect(undo.code, undo.all).toBe(0);
    expect(undo.json()).toMatchObject({
      baseRevision: resulting,
      result: { kind: 'edit-receipt' },
    });
  });

  it.runIf(process.platform !== 'win32').each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'emits one cancelled record for %s while waiting on the input pipe',
    async (signal, code) => {
      const result = await spawnCli(
        sandbox,
        ['edit', 'apply', '--project', 'synthetic', '--input=-', '--apply', '--format=ndjson'],
        {
          keepStdinOpen: true,
          timeoutMs: 4000,
          onSpawn: (child) => child.stdout.once('data', () => child.kill(signal)),
        },
      );
      expect(result.code, result.stderr).toBe(code);
      expect(result.stderr).toBe('');
      expect(
        result.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toMatchObject([
        { sequence: 1, type: 'started' },
        { sequence: 2, type: 'cancelled', exitCode: code, error: { code: 'CANCELLED' } },
      ]);
    },
  );

  it.each(['json', 'ndjson'])(
    'keeps a large %s terminal record intact when the parent is slow',
    async (format) => {
      const displayName = 'A'.repeat(2_000_000);
      writeFileSync(sandbox.path('asset.dat'), 'x');
      writeFileSync(
        sandbox.path('catalog.json'),
        JSON.stringify({
          assets: [
            {
              id: 'fixture-asset',
              kind: 'audio',
              bytes: 1,
              displayName,
              relativePath: 'asset.dat',
            },
          ],
        }),
      );
      const result = await spawnCli(
        sandbox,
        ['assets', 'list', '--library', sandbox.cwd, '--format', format],
        {
          timeoutMs: 8000,
          onSpawn(child) {
            child.stdout.pause();
            setTimeout(() => child.stdout.resume(), 1100);
          },
        },
      );
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      const terminal = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
      expect(terminal.ok).toBe(true);
      expect(terminal.result[0].displayName).toBe(displayName);
    },
  );

  it.runIf(process.platform !== 'win32').each(['json', 'ndjson'])(
    'finishes writing a committed %s terminal record after a first interrupt',
    async (format) => {
      const displayName = 'B'.repeat(2_000_000);
      writeFileSync(sandbox.path('asset.dat'), 'x');
      writeFileSync(
        sandbox.path('catalog.json'),
        JSON.stringify({
          assets: [
            {
              id: 'fixture-asset',
              kind: 'audio',
              bytes: 1,
              displayName,
              relativePath: 'asset.dat',
            },
          ],
        }),
      );
      const result = await spawnCli(
        sandbox,
        ['assets', 'list', '--library', sandbox.cwd, '--format', format],
        {
          timeoutMs: 8000,
          onSpawn(child) {
            child.stdout.once('data', () => {
              child.stdout.pause();
              setTimeout(() => child.kill('SIGINT'), 450);
              setTimeout(() => child.stdout.resume(), 1100);
            });
          },
        },
      );
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      const terminal = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
      expect(terminal.ok).toBe(true);
      expect(terminal.result[0].displayName).toBe(displayName);
    },
  );

  it('bounds an open plan pipe with a typed terminal deadline', async () => {
    const result = await spawnCli(
      sandbox,
      [
        'edit',
        'apply',
        '--project',
        'synthetic',
        '--input=-',
        '--apply',
        '--format=ndjson',
        '--timeout-ms',
        '50',
      ],
      { keepStdinOpen: true, timeoutMs: 4000 },
    );
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toBe('');
    const records = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toMatchObject([
      { sequence: 1, type: 'started' },
      { sequence: 2, type: 'failed', error: { code: 'REQUEST_TIMEOUT', retryable: true } },
    ]);
  });

  it('keeps the command exit code when the stdout reader closes the pipe', async () => {
    const result = await spawnCli(sandbox, ['operations', '--format=ndjson'], {
      closeStdoutImmediately: true,
      timeoutMs: 4000,
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('keeps agent help and version read-only even beside a legacy credential file', async () => {
    mkdirSync(sandbox.joyDir, { recursive: true });
    const path = join(sandbox.joyDir, 'ai-providers.json');
    const original = JSON.stringify({
      synthetic: {
        baseUrl: 'http://127.0.0.1:9',
        model: 'local-fixture',
        apiKey: 'synthetic-private-key',
      },
    });
    writeFileSync(path, original);
    const before = readdirSync(sandbox.joyDir);
    for (const flag of ['--help', '--version']) {
      const result = await sandbox.run(['agent', flag, '--format=json']);
      expect(result.code, result.all).toBe(0);
      expect(result.json()).toMatchObject({ ok: true });
      expect(result.all).not.toContain('synthetic-private-key');
    }
    expect(readdirSync(sandbox.joyDir)).toEqual(before);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('keeps usage envelopes and diagnostics safe and never starts an implicit provider request', async () => {
    const sentinel = 'synthetic-secret-private-file-and-prompt';
    const unknown = await sandbox.run([sentinel, '--format', 'ndjson']);
    expect(unknown.code).toBe(2);
    expect(unknown.all).not.toContain(sentinel);
    expect(unknown.ndjson()).toMatchObject([
      { sequence: 1, type: 'started' },
      { sequence: 2, type: 'failed', error: { code: 'UNKNOWN_COMMAND' } },
    ]);
    const remote = await sandbox.run([
      'agent',
      'run',
      sentinel,
      '--api-key',
      sentinel,
      '--non-interactive',
      '--diagnostics',
      '--request-id',
      'redacted.1',
    ]);
    expect(remote.code).toBe(2);
    expect(remote.all).not.toContain(sentinel);
    expect(remote.stderr.trim()).toBe('JOY redacted.1: UNSUPPORTED');
    expect(remote.json()).toMatchObject({ error: { code: 'UNSUPPORTED' } });
    expect(existsSync(sandbox.path('credentials.json'))).toBe(false);
    const malformed = await sandbox.run(['--format=xml', '--bad-option', sentinel]);
    expect(malformed.code).toBe(2);
    expect(malformed.all).not.toContain(sentinel);
    const apply = ['edit', 'apply', '--apply', '--project', 'unknown', '--input=-'];
    for (const input of ['{', 'x'.repeat(11_000), 'null']) {
      const rejected = await sandbox.run(apply, { input });
      expect(rejected.code).toBe(2);
      expect(rejected.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    }
    const versionedHelp = await sandbox.run(['--help', '--format=json']);
    expect(versionedHelp.json()).toMatchObject({
      result: {
        machine: {
          schemaVersion: 1,
          routes: {
            edit: [
              'looks',
              'effects',
              'keyframes',
              'appearance-keyframes',
              'transitions',
              'transition-keyframes',
              'prepare',
              'apply',
              'undo',
            ],
            scene: [
              'inspect',
              'import-glb',
              'place-preset',
              'generate-prop',
              'validate',
              'write-html',
            ],
            workflow: ['list', 'inspect'],
          },
        },
      },
    });
    const legacy = await sandbox.run([sentinel, '--json']);
    expect(legacy.code).toBe(1);
    expect(legacy.json()).toMatchObject({ code: 'unknown_command' });
  });

  it('keeps skills/joy-media-cli/SKILL.md and RECIPES.md aligned with live CLI machine-contract & discovery envelopes', async () => {
    const skillText = readFileSync(join(REPO_ROOT, 'skills', 'joy-media-cli', 'SKILL.md'), 'utf8');
    const recipesText = readFileSync(
      join(REPO_ROOT, 'skills', 'joy-media-cli', 'RECIPES.md'),
      'utf8',
    );
    expect(skillText).toContain('RECIPES.md');
    expect(skillText).toContain('joy-media skills install --local --dir <workspace> --json');
    expect(skillText).toContain('joy-media capabilities list --format json');
    expect(skillText).toContain('joy-media schema --format json');
    expect(skillText).toContain('joy-media mcp');
    expect(recipesText).toContain('$LASTEXITCODE');
    expect(recipesText).toContain('rc=$?');

    const installWorkspace = sandbox.path('installed-skill-ws');
    mkdirSync(installWorkspace, { recursive: true });
    const installed = await sandbox.run([
      'skills',
      'install',
      '--local',
      '--dir',
      installWorkspace,
      '--skill',
      'joy-media-cli',
      '--json',
    ]);
    expect(installed.code, installed.all).toBe(0);
    expect(installed.stderr).toBe('');
    expect(installed.json()).toMatchObject({
      ok: true,
      local: true,
      installed: [
        {
          skill: 'joy-media-cli',
          files: expect.arrayContaining([
            expect.objectContaining({ name: 'RECIPES.md' }),
            expect.objectContaining({ name: 'SKILL.md' }),
          ]),
        },
      ],
    });

    const caps = await sandbox.run([
      'capabilities',
      'list',
      '--format',
      'json',
      '--request-id',
      'kit03.caps',
    ]);
    expect(caps.code, caps.all).toBe(0);
    expect(caps.stderr).toBe('');
    expect(caps.json()).toMatchObject({
      schemaVersion: 1,
      requestId: 'kit03.caps',
      command: 'capabilities list',
      ok: true,
      exitCode: 0,
      result: { kind: 'capability-inventory' },
    });

    const schemaRes = await sandbox.run([
      'schema',
      '--format',
      'json',
      '--request-id',
      'kit03.schema',
    ]);
    expect(schemaRes.code, schemaRes.all).toBe(0);
    expect(schemaRes.stderr).toBe('');
    expect(schemaRes.json()).toMatchObject({
      schemaVersion: 1,
      requestId: 'kit03.schema',
      command: 'schema',
      ok: true,
      exitCode: 0,
      result: {
        properties: {
          schemaVersion: { const: 1 },
          type: {
            enum: ['started', 'progress', 'approval_required', 'completed', 'failed', 'cancelled'],
          },
        },
      },
    });
  });
});
