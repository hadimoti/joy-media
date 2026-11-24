import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';
import { createDefaultProject } from '../utils/project-loader.js';

function pcmWav(): Buffer {
  const sampleRate = 8_000;
  const channels = 1;
  const bitsPerSample = 16;
  const dataBytes = sampleRate * channels * (bitsPerSample / 8);
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  wav.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  for (let offset = 44; offset < wav.length; offset += 2) wav.writeInt16LE(0, offset);
  return wav;
}

function projectBundle(projectId: string): ProjectDocumentBundle {
  return {
    timeline: {
      schemaVersion: 0,
      id: `timeline-${projectId}`,
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 1920,
          height: 1080,
          frameRate: { num: 30, den: 1 },
          durationUs: 1_000_000,
          tracks: [],
        },
      },
    },
    visual: { ...createDefaultProject('Native asset fixture'), id: `visual-${projectId}` },
    lookInstances: { id: `looks-${projectId}`, schemaVersion: 1, instances: {} },
  };
}

describe('assets import', () => {
  const profiles: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const profile of profiles.splice(0)) rmSync(profile, { recursive: true, force: true });
  });

  function createProfile(projectId = 'native-asset-project') {
    const profile = mkdtempSync(join(tmpdir(), 'joy-cli-assets-import-'));
    profiles.push(profile);
    const databasePath = join(profile, 'joy-media.sqlite3');
    const libraryPath = join(profile, 'asset library');
    const store = new SqliteProjectHeadStore(databasePath);
    const initial = store.commit({
      projectId,
      requestKey: 'initial',
      expectedRevision: null,
      policyDigest: 'fixture-policy',
      operationDigest: 'fixture-initial',
      bundle: projectBundle(projectId),
    });
    store.close();
    const database = new DatabaseSync(databasePath);
    database.exec(`CREATE TABLE app_settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    database
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('asset_library_directory', libraryPath, new Date().toISOString());
    database.close();
    return {
      profile,
      databasePath,
      libraryPath,
      projectId,
      initialRevision: initial.resultingRevision,
    };
  }

  function captureOutput() {
    const stdout: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    return stdout;
  }

  function parseLastJson(stdout: readonly string[]): Record<string, unknown> {
    const line = stdout.at(-1);
    if (line === undefined) throw new Error('CLI did not write JSON output');
    return JSON.parse(line) as Record<string, unknown>;
  }

  it('imports a PCM WAV into the native project and Desktop asset paths with stable identity', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Theme.wav');
    const bytes = pcmWav();
    writeFileSync(sourcePath, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const assetId = `joylib-${sha256}`;
    const stdout = captureOutput();

    expect(
      await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(0);
    const imported = parseLastJson(stdout);
    expect(imported).toMatchObject({
      version: 1,
      kind: 'asset-imported',
      projectId: fixture.projectId,
      assetId,
      sha256,
      bytes: bytes.byteLength,
      mediaKind: 'audio',
      displayName: 'Theme.wav',
      revision: expect.any(String),
      deduplicated: false,
      descriptor: { mimeType: 'audio/wav', durationUs: 1_000_000 },
    });
    expect(imported).not.toHaveProperty('absolutePath');
    expect(JSON.stringify(imported)).not.toContain(fixture.profile);

    const expectedOriginal = join(fixture.profile, 'media', 'originals', `${sha256}.bin`);
    const expectedLibraryAsset = join(fixture.libraryPath, 'audio', assetId);
    expect(readFileSync(expectedOriginal)).toEqual(bytes);
    expect(readFileSync(expectedLibraryAsset)).toEqual(bytes);
    const catalog = JSON.parse(readFileSync(join(fixture.libraryPath, 'catalog.json'), 'utf8')) as {
      assets: Array<Record<string, unknown>>;
    };
    expect(catalog.assets).toContainEqual(
      expect.objectContaining({
        id: assetId,
        kind: 'audio',
        projectId: '',
        sha256,
        bytes: bytes.byteLength,
        descriptor: { mimeType: 'audio/wav', durationUs: 1_000_000 },
        relativePath: `audio/${assetId}`,
      }),
    );

    const saved = new SqliteProjectHeadStore(fixture.databasePath);
    try {
      const head = saved.readHead(fixture.projectId)!;
      expect(head.bundle.visual.assets[assetId]).toEqual({
        id: assetId,
        kind: 'audio',
        displayName: 'Theme.wav',
        sha256,
        bytes: bytes.byteLength,
        descriptor: { mimeType: 'audio/wav', durationUs: 1_000_000 },
      });
      expect(head.bundle.timeline).toEqual(projectBundle(fixture.projectId).timeline);
      const localDatabase = new DatabaseSync(fixture.databasePath, { readOnly: true });
      try {
        expect(
          localDatabase
            .prepare('SELECT sha256, bytes, stored_path FROM local_assets WHERE asset_id = ?')
            .get(assetId),
        ).toEqual({ sha256, bytes: bytes.byteLength, stored_path: expectedOriginal });
      } finally {
        localDatabase.close();
      }
      const beforeDuplicateRevision = head.revision;
      stdout.length = 0;
      expect(
        await runCli([
          'assets',
          'import',
          sourcePath,
          '--project',
          fixture.projectId,
          '--sqlite-path',
          fixture.databasePath,
          '--json',
        ]),
      ).toBe(0);
      expect(parseLastJson(stdout)).toMatchObject({
        kind: 'asset-imported',
        assetId,
        revision: beforeDuplicateRevision,
        deduplicated: true,
      });
      expect(saved.readHead(fixture.projectId)?.revision).toBe(beforeDuplicateRevision);
    } finally {
      saved.close();
    }
  });

  it('stores an absolute original path when given a relative database path from another cwd', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'RelativeDb.wav');
    const bytes = pcmWav();
    writeFileSync(sourcePath, bytes);
    const stdout = captureOutput();
    const originalCwd = process.cwd();
    try {
      process.chdir(fixture.profile);
      expect(
        await runCli([
          'assets',
          'import',
          sourcePath,
          '--project',
          fixture.projectId,
          '--sqlite-path',
          'joy-media.sqlite3',
          '--json',
        ]),
      ).toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
    const output = parseLastJson(stdout);
    expect(output).toMatchObject({ kind: 'asset-imported' });
    expect(output).not.toHaveProperty('absolutePath');

    const database = new DatabaseSync(fixture.databasePath, { readOnly: true });
    let storedPath: string;
    try {
      storedPath = (
        database
          .prepare('SELECT stored_path FROM local_assets WHERE asset_id = ?')
          .get(String(output['assetId'])) as { readonly stored_path: string }
      ).stored_path;
    } finally {
      database.close();
    }
    expect(isAbsolute(storedPath)).toBe(true);
    process.chdir(tmpdir());
    try {
      expect(readFileSync(storedPath)).toEqual(bytes);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('returns typed invalid and missing media errors without changing the project or library', async () => {
    const fixture = createProfile();
    const before = readFileSync(fixture.databasePath);
    const missing = join(fixture.profile, 'missing.wav');
    const missingOutput = captureOutput();
    expect(
      await runCli([
        'assets',
        'import',
        missing,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(1);
    expect(parseLastJson(missingOutput)).toMatchObject({ code: 'ASSET_NOT_FOUND' });

    const invalidPath = join(fixture.profile, 'invalid.wav');
    writeFileSync(invalidPath, 'not wave data');
    const invalidOutput = captureOutput();
    expect(
      await runCli([
        'assets',
        'import',
        invalidPath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(1);
    expect(parseLastJson(invalidOutput)).toMatchObject({ code: 'ASSET_MEDIA_INVALID' });
    expect(JSON.stringify(parseLastJson(invalidOutput))).not.toContain(invalidPath);

    const unsupported = join(fixture.profile, 'unsupported.mp3');
    writeFileSync(unsupported, pcmWav());
    const unsupportedOutput = captureOutput();
    expect(
      await runCli([
        'assets',
        'import',
        unsupported,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(1);
    expect(parseLastJson(unsupportedOutput)).toMatchObject({ code: 'ASSET_MEDIA_UNSUPPORTED' });
    expect(existsSync(fixture.libraryPath)).toBe(false);
    expect(readFileSync(fixture.databasePath)).toEqual(before);
  });

  it('refuses a missing project before creating the native asset files', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Theme.wav');
    writeFileSync(sourcePath, pcmWav());
    const output = captureOutput();
    expect(
      await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        'unknown-project',
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(1);
    expect(parseLastJson(output)).toMatchObject({ code: 'PROJECT_HEAD_NOT_FOUND' });
    expect(existsSync(fixture.libraryPath)).toBe(false);
    expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
  });

  it('reports a stale project revision when a competing native writer wins', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Theme.wav');
    writeFileSync(sourcePath, pcmWav());
    const competing = new SqliteProjectHeadStore(fixture.databasePath);
    const commit = SqliteProjectHeadStore.prototype.commitWithUndo;
    vi.spyOn(SqliteProjectHeadStore.prototype, 'commitWithUndo').mockImplementation(function (
      this: SqliteProjectHeadStore,
      request,
    ) {
      const current = competing.readHead(fixture.projectId)!;
      competing.commit({
        projectId: fixture.projectId,
        requestKey: 'competing-native-edit',
        expectedRevision: current.revision,
        policyDigest: 'fixture-policy',
        operationDigest: 'competing-native-edit',
        bundle: {
          ...current.bundle,
          visual: { ...current.bundle.visual, title: 'Competing winner' },
        },
      });
      return commit.call(this, request);
    });
    const output = captureOutput();
    try {
      expect(
        await runCli([
          'assets',
          'import',
          sourcePath,
          '--project',
          fixture.projectId,
          '--sqlite-path',
          fixture.databasePath,
          '--json',
        ]),
      ).toBe(1);
      expect(parseLastJson(output)).toMatchObject({ code: 'PROJECT_HEAD_STALE' });
      expect(competing.readHead(fixture.projectId)?.bundle.visual.title).toBe('Competing winner');
      expect(competing.readHead(fixture.projectId)?.bundle.visual.assets).toEqual({});
    } finally {
      competing.close();
    }
  });

  it('rejects a duplicate import if the native head changes after the initial read', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Theme.wav');
    writeFileSync(sourcePath, pcmWav());
    const firstOutput = captureOutput();
    expect(
      await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(0);
    expect(parseLastJson(firstOutput)).toMatchObject({ kind: 'asset-imported' });

    const competing = new SqliteProjectHeadStore(fixture.databasePath);
    const originalExec = DatabaseSync.prototype.exec;
    let injected = false;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (!injected && sql === 'BEGIN IMMEDIATE') {
        injected = true;
        const current = competing.readHead(fixture.projectId)!;
        competing.commit({
          projectId: fixture.projectId,
          requestKey: 'competing-native-edit',
          expectedRevision: current.revision,
          policyDigest: 'fixture-policy',
          operationDigest: 'competing-native-edit',
          bundle: {
            ...current.bundle,
            visual: { ...current.bundle.visual, title: 'Competing winner' },
          },
        });
      }
      return originalExec.call(this, sql);
    });
    const output = captureOutput();
    try {
      expect(
        await runCli([
          'assets',
          'import',
          sourcePath,
          '--project',
          fixture.projectId,
          '--sqlite-path',
          fixture.databasePath,
          '--json',
        ]),
      ).toBe(1);
      expect(injected).toBe(true);
      expect(parseLastJson(output)).toMatchObject({ code: 'PROJECT_HEAD_STALE' });
      expect(competing.readHead(fixture.projectId)?.bundle.visual.title).toBe('Competing winner');
    } finally {
      competing.close();
    }
  });

  it('preserves a live catalog lock and reclaims an aged lock on retry', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Theme.wav');
    const bytes = pcmWav();
    writeFileSync(sourcePath, bytes);
    mkdirSync(fixture.libraryPath, { recursive: true });
    const lockPath = join(fixture.libraryPath, 'catalog.json.lock');
    const liveOwner = 'active-owner-token';
    writeFileSync(lockPath, liveOwner);
    const firstOutput = captureOutput();

    expect(
      await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(1);
    expect(parseLastJson(firstOutput)).toMatchObject({ code: 'ASSET_LIBRARY_BUSY' });
    expect(readFileSync(lockPath, 'utf8')).toBe(liveOwner);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const originalPath = join(fixture.profile, 'media', 'originals', `${sha256}.bin`);
    expect(readFileSync(originalPath)).toEqual(bytes);

    const staleTime = new Date(Date.now() - 61_000);
    await utimes(lockPath, staleTime, staleTime);
    const retryOutput = captureOutput();
    expect(
      await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(0);
    expect(parseLastJson(retryOutput)).toMatchObject({
      kind: 'asset-imported',
      sha256,
      deduplicated: false,
    });
    expect(existsSync(lockPath)).toBe(false);
    expect(readFileSync(join(fixture.libraryPath, 'audio', `joylib-${sha256}`))).toEqual(bytes);
    const saved = new SqliteProjectHeadStore(fixture.databasePath);
    try {
      expect(Object.keys(saved.readHead(fixture.projectId)!.bundle.visual.assets)).toContain(
        `joylib-${sha256}`,
      );
    } finally {
      saved.close();
    }
  });

  it('reclaims a stale lock whose versioned owner process is confirmed dead', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Theme.wav');
    const bytes = pcmWav();
    writeFileSync(sourcePath, bytes);
    mkdirSync(fixture.libraryPath, { recursive: true });
    const lockPath = join(fixture.libraryPath, 'catalog.json.lock');
    const deadPid = 987_654_321;
    writeFileSync(
      lockPath,
      `joy-media-catalog-lock-v1:${deadPid}:4e1d2ea0-83f6-48d9-94b1-b80f68cdb422`,
    );
    const staleTime = new Date(Date.now() - 61_000);
    await utimes(lockPath, staleTime, staleTime);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === deadPid && signal === 0)
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return true;
    });
    const output = captureOutput();

    expect(
      await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]),
    ).toBe(0);
    expect(killSpy).toHaveBeenCalledWith(deadPid, 0);
    expect(parseLastJson(output)).toMatchObject({ kind: 'asset-imported' });
    expect(existsSync(lockPath)).toBe(false);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    expect(readFileSync(join(fixture.libraryPath, 'audio', `joylib-${sha256}`))).toEqual(bytes);
  });
});
