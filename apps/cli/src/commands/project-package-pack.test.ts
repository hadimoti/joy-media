import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProjectPackage } from '@joy-media/project-persistence';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  validateJoyProjectV1,
  validateSpikeProject,
} from '@joy-media/project-schema';
import * as persistenceDesktop from '@joy-media/project-persistence/desktop';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { packSavedProjectPackage, readVerifiedManagedOriginal } from './project-package-pack.js';

const projectId = 'portable-pack-fixture';
type FixtureAsset = {
  id: string;
  kind: 'audio' | 'video' | 'image';
  bytes?: number;
  sha256?: string;
  displayName: string;
};
let profile = '';
afterEach(() => {
  if (profile) rmSync(profile, { recursive: true, force: true });
  profile = '';
  vi.restoreAllMocks();
});

function seedProject(databasePath: string, assets: readonly FixtureAsset[] = []) {
  const { visual: baseVisual, timeline } = createEmptyEditorProject({
    projectId,
    title: 'Portable pack fixture',
    now: '2026-11-25T00:00:00Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  const visual = {
    ...baseVisual,
    assets: Object.fromEntries(assets.map((asset) => [asset.id, asset])),
  };
  const store = new SqliteProjectHeadStore(databasePath);
  try {
    store.commit({
      projectId,
      requestKey: 'seed-project-package',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-project-package',
      bundle: {
        visual,
        timeline,
        lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
      },
    });
  } finally {
    store.close();
  }
}

function registerOriginal(
  databasePath: string,
  asset: FixtureAsset & { bytes: number; sha256: string },
  content?: Buffer,
) {
  const originals = join(profile, 'media', 'originals');
  mkdirSync(originals, { recursive: true });
  const mediaPath = join(originals, `${asset.sha256}.bin`);
  if (content === undefined) {
    const fd = openSync(mediaPath, 'w');
    try {
      ftruncateSync(fd, asset.bytes);
    } finally {
      closeSync(fd);
    }
  } else writeFileSync(mediaPath, content);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS local_assets (
      asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, created_at TEXT NOT NULL,
      descriptor_json TEXT, internal INTEGER NOT NULL DEFAULT 0
    )`);
    db.prepare(
      `INSERT INTO local_assets
      (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      asset.id,
      asset.kind,
      asset.displayName,
      asset.sha256,
      asset.bytes,
      mediaPath,
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
}

describe('saved native project package pack', () => {
  it('writes one exact saved head and embeds only hash-verified managed originals', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('verified local original');
    const asset = {
      id: 'managed-audio',
      kind: 'audio' as const,
      displayName: 'voice.wav',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    seedProject(database, [asset]);
    registerOriginal(database, asset, bytes);

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result).toMatchObject({
      kind: 'project-package-created',
      projectId,
      revision: expect.any(String),
      warnings: [],
    });
    expect(pkg.source).toMatchObject({ id: projectId, title: 'Portable pack fixture' });
    expect(pkg.documents.visual.assets).toEqual({ [asset.id]: asset });
    expect(pkg.media).toEqual([
      { asset, status: 'embedded', dataBase64: bytes.toString('base64') },
    ]);
    expect(validateJoyProjectV1(pkg.documents.visual)).toEqual([]);
    expect(validateSpikeProject(pkg.documents.timeline)).toEqual([]);
  });

  it('reports typed missing-media reasons, rejects stale revisions and never overwrites', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-refusal-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('missing managed original');
    const asset = {
      id: 'unregistered-audio',
      kind: 'audio' as const,
      displayName: 'missing.wav',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    seedProject(database, [asset]);
    expect(() => packSavedProjectPackage(database, projectId, output, 'stale-revision')).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_STALE' }),
    );
    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_UNREGISTERED', assetId: asset.id }),
    ]);
    expect(pkg.media).toEqual([{ asset, status: 'missing', missingReason: 'unavailable' }]);
    const existing = readFileSync(output);
    expect(() => packSavedProjectPackage(database, projectId, output)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_OUTPUT_EXISTS' }),
    );
    expect(readFileSync(output)).toEqual(existing);
    expect(readdirSync(profile).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('distinguishes unavailable files from changed managed originals without following stored paths', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-media-status-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const source = Buffer.from('managed media bytes');
    const hash = createHash('sha256').update(source).digest('hex');
    const unregistered = {
      id: 'unregistered',
      kind: 'audio' as const,
      displayName: 'u.wav',
      bytes: source.length,
      sha256: hash,
    };
    const missingHash = createHash('sha256').update('missing source').digest('hex');
    const missing = {
      id: 'missing',
      kind: 'video' as const,
      displayName: 'm.mp4',
      bytes: source.length,
      sha256: missingHash,
    };
    const changed = {
      id: 'changed',
      kind: 'image' as const,
      displayName: 'c.png',
      bytes: source.length,
      sha256: hash,
    };
    const outside = {
      id: 'outside-path',
      kind: 'audio' as const,
      displayName: 'outside.wav',
      bytes: source.length,
      sha256: hash,
    };
    seedProject(database, [unregistered, missing, changed, outside]);
    registerOriginal(database, changed, source);
    const changedPath = join(profile, 'media', 'originals', `${hash}.bin`);
    writeFileSync(changedPath, Buffer.from('xanaged media bytes'));
    const missingPath = join(profile, 'media', 'originals', `${missingHash}.bin`);
    const externalMedia = join(profile, 'outside.bin');
    writeFileSync(externalMedia, source);
    const db = new DatabaseSync(database);
    try {
      db.prepare(
        'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      ).run(
        missing.id,
        missing.kind,
        missing.displayName,
        missing.sha256,
        missing.bytes,
        missingPath,
        new Date().toISOString(),
      );
      db.prepare(
        'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      ).run(
        outside.id,
        outside.kind,
        outside.displayName,
        outside.sha256,
        outside.bytes,
        externalMedia,
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: 'PROJECT_PACKAGE_MEDIA_UNREGISTERED',
        assetId: unregistered.id,
      }),
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_MISSING', assetId: missing.id }),
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: changed.id }),
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: outside.id }),
    ]);
    expect(pkg.media).toEqual([
      { asset: unregistered, status: 'missing', missingReason: 'unavailable' },
      { asset: missing, status: 'missing', missingReason: 'unavailable' },
      { asset: changed, status: 'missing', missingReason: 'integrity-mismatch' },
      { asset: outside, status: 'missing', missingReason: 'integrity-mismatch' },
    ]);
  });

  it('rejects managed-original roots redirected by a directory junction', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-junction-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('managed under expected root');
    const asset = {
      id: 'junction-asset',
      kind: 'audio' as const,
      displayName: 'managed.wav',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    seedProject(database, [asset]);
    registerOriginal(database, asset, bytes);
    const originals = join(profile, 'media', 'originals');
    const external = join(profile, 'external-originals');
    mkdirSync(external);
    writeFileSync(join(external, `${asset.sha256}.bin`), bytes);
    rmSync(originals, { recursive: true });
    symlinkSync(external, originals, process.platform === 'win32' ? 'junction' : 'dir');

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: asset.id }),
    ]);
    expect(pkg.media).toEqual([{ asset, status: 'missing', missingReason: 'integrity-mismatch' }]);
  });

  it('keeps warnings bounded and redacts path-like asset IDs before publishing', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-warning-bound-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const assets: FixtureAsset[] = [
      { id: 'C:\\private\\customer.wav', kind: 'audio', displayName: 'private.wav' },
      ...Array.from({ length: 79 }, (_, index) => ({
        id: `missing-${index}`,
        kind: 'audio' as const,
        displayName: 'missing.wav',
      })),
    ];
    seedProject(database, assets);

    const result = packSavedProjectPackage(database, projectId, output);
    const serializedResult = JSON.stringify(result);
    expect(result.warnings).toHaveLength(32);
    expect(result.warningsOmitted).toBe(48);
    expect(result.warnings[0]).toMatchObject({ assetId: 'redacted-asset-id' });
    expect(serializedResult).not.toContain('customer.wav');
    expect(serializedResult.length).toBeLessThan(8000);
  });

  it('fills legacy media manifest integrity from verified originals without changing saved documents', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-legacy-asset-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const bytes = Buffer.from('legacy managed audio');
    const legacyAsset = { id: 'legacy-audio', kind: 'audio' as const, displayName: 'legacy.wav' };
    seedProject(database, [legacyAsset]);
    const originals = join(profile, 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const mediaPath = join(originals, `${sha256}.bin`);
    writeFileSync(mediaPath, bytes);
    const db = new DatabaseSync(database);
    try {
      db.exec(`CREATE TABLE local_assets (
        asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
        sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT,
        created_at TEXT NOT NULL, descriptor_json TEXT, internal INTEGER NOT NULL DEFAULT 0
      )`);
      db.prepare(
        'INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, internal) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      ).run(
        legacyAsset.id,
        legacyAsset.kind,
        legacyAsset.displayName,
        sha256,
        bytes.length,
        mediaPath,
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }

    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([]);
    expect(pkg.documents.visual.assets).toEqual({ [legacyAsset.id]: legacyAsset });
    expect(pkg.media).toEqual([
      {
        asset: { ...legacyAsset, sha256, bytes: bytes.length },
        status: 'embedded',
        dataBase64: bytes.toString('base64'),
      },
    ]);
  });

  it('does not read a file whose opened size exceeds the resolver-approved media size', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-bounded-read-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const expected = Buffer.from('x');
    const asset = {
      id: 'raced-media',
      kind: 'audio' as const,
      displayName: 'raced.wav',
      bytes: expected.length,
      sha256: createHash('sha256').update(expected).digest('hex'),
    };
    seedProject(database, [asset]);
    const originals = join(profile, 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const mediaPath = join(originals, `${asset.sha256}.bin`);
    const fd = openSync(mediaPath, 'w');
    try {
      ftruncateSync(fd, 32 * 1024 * 1024);
    } finally {
      closeSync(fd);
    }
    vi.spyOn(persistenceDesktop, 'resolveNativeProjectOriginal').mockReturnValue({
      status: 'ready',
      path: mediaPath,
      sha256: asset.sha256,
      bytes: expected.length,
    });
    const result = packSavedProjectPackage(database, projectId, output);

    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_CHANGED', assetId: asset.id }),
    ]);
  });

  it('rejects a managed pathname replaced after the approved descriptor is opened', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-opened-path-race-'));
    const database = join(profile, 'projects.sqlite3');
    seedProject(database);
    const originals = join(profile, 'media', 'originals');
    mkdirSync(originals, { recursive: true });
    const expected = Buffer.from('approved original bytes');
    const sha256 = createHash('sha256').update(expected).digest('hex');
    const mediaPath = join(originals, `${sha256}.bin`);
    const detachedPath = join(originals, 'detached-original.bin');
    writeFileSync(mediaPath, expected);

    const result = readVerifiedManagedOriginal(database, mediaPath, sha256, expected.length, () => {
      renameSync(mediaPath, detachedPath);
      writeFileSync(mediaPath, Buffer.from('replacement media bytes'));
    });

    expect(result).toEqual({ status: 'changed' });
  });

  it('marks media above the Desktop aggregate cap missing without reading or publishing it', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-cap-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    const asset = {
      id: 'oversized-audio',
      kind: 'audio' as const,
      displayName: 'large.wav',
      bytes: 128 * 1024 * 1024 + 1,
      sha256: 'a'.repeat(64),
    };
    seedProject(database, [asset]);
    registerOriginal(database, asset);
    const result = packSavedProjectPackage(database, projectId, output);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(output, 'utf8')));
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_OVER_CAP', assetId: asset.id }),
    ]);
    expect(pkg.media).toEqual([{ asset, status: 'missing', missingReason: 'size-limit' }]);
  });

  it('refuses a trashed native head with a typed scope error and no stage file', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-project-pack-trashed-'));
    const database = join(profile, 'projects.sqlite3');
    const output = join(profile, 'portable.joyproject.json');
    seedProject(database);
    const store = new SqliteProjectHeadStore(database);
    const expectedRevision = store.readHead(projectId)!.revision;
    const policyDigest = createHash('sha256')
      .update('joy-media-cli-native-project-lifecycle-v1', 'utf8')
      .digest('hex');
    const operationDigest = createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          operation: 'project.trash',
          projectId,
          expectedRevision,
          expectedGeneration: 0,
          approval: 'explicit-cli-apply',
        }),
        'utf8',
      )
      .digest('hex');
    store.transitionProjectLifecycle({
      action: 'trash',
      projectId,
      requestKey: 'trash-project-package-test',
      expectedRevision,
      expectedGeneration: 0,
      policyDigest,
      operationDigest,
    });
    store.close();

    expect(() => packSavedProjectPackage(database, projectId, output)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_SCOPE_INVALID' }),
    );
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(profile).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
