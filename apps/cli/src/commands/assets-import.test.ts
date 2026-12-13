import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';
import { createDefaultProject } from '../utils/project-loader.js';
import { handleAssetsImport } from './assets-import.js';

const desktopRoot = resolve('apps/desktop');
const electronExecutable = join(desktopRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const headlessRenderer = join(desktopRoot, 'renderer', 'headless-render.html');
const canProbeVideoOffscreen =
  process.platform === 'win32' && existsSync(electronExecutable) && existsSync(headlessRenderer);
const canCreateAudioOnlyMp4 =
  canProbeVideoOffscreen &&
  spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0;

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

  async function waitForProbeRequest(directory: string): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      for (const name of readdirSync(directory)) {
        if (name.startsWith('asset-import-') && existsSync(join(directory, name, 'request.json')))
          return;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
    }
    throw new Error('Timed out waiting for the staged video decoder request.');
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

  it.skipIf(!canProbeVideoOffscreen)(
    'imports and fully decodes a genuine local H.264 MP4 before updating its project',
    async () => {
      const fixture = createProfile();
      const sourcePath = join(fixture.profile, 'A video with spaces.mp4');
      const bytes = readFileSync(resolve('packages/test-fixtures/media/video.mp4'));
      writeFileSync(sourcePath, bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const assetId = `joylib-${sha256}`;
      const originalPath = join(fixture.profile, 'media', 'originals', `${sha256}.bin`);
      const stdout = captureOutput();
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', desktopRoot);
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', electronExecutable);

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
        projectId: fixture.projectId,
        assetId,
        mediaKind: 'video',
        displayName: 'A video with spaces.mp4',
        sha256,
        bytes: bytes.byteLength,
        descriptor: {
          mimeType: 'video/mp4',
          durationUs: 3_000_000,
          width: 320,
          height: 180,
        },
      });
      expect(JSON.stringify(parseLastJson(stdout))).not.toContain(fixture.profile);
      const saved = new SqliteProjectHeadStore(fixture.databasePath);
      try {
        expect(saved.readHead(fixture.projectId)?.bundle.visual.assets[assetId]).toMatchObject({
          id: assetId,
          kind: 'video',
          sha256,
          bytes: bytes.byteLength,
          descriptor: { mimeType: 'video/mp4', durationUs: 3_000_000, width: 320, height: 180 },
        });
        expect(readFileSync(originalPath)).toEqual(bytes);
        expect(readFileSync(join(fixture.libraryPath, 'video', assetId))).toEqual(bytes);
        expect(saved.readHead(fixture.projectId)?.bundle.timeline).toEqual(
          projectBundle(fixture.projectId).timeline,
        );
        const importedRevision = saved.readHead(fixture.projectId)!.revision;
        rmSync(originalPath);
        stdout.length = 0;
        expect(
          await runCli([
            'assets',
            'relink',
            assetId,
            sourcePath,
            '--project',
            fixture.projectId,
            '--sqlite-path',
            fixture.databasePath,
            '--json',
          ]),
        ).toBe(0);
        expect(parseLastJson(stdout)).toMatchObject({
          kind: 'asset-relinked',
          assetId,
          mediaKind: 'video',
          restored: true,
        });
        expect(readFileSync(originalPath)).toEqual(bytes);
        expect(saved.readHead(fixture.projectId)?.revision).toBe(importedRevision);
      } finally {
        saved.close();
      }
    },
    120_000,
  );

  it.skipIf(!canProbeVideoOffscreen).each(['metadata', 'same-size contents'] as const)(
    'rejects a source that changes while the bundled decoder is validating its staged copy (%s)',
    async (change) => {
      const fixture = createProfile();
      const sourcePath = join(fixture.profile, 'Video that changes.mp4');
      const bytes = readFileSync(resolve('packages/test-fixtures/media/video.mp4'));
      writeFileSync(sourcePath, bytes);
      const before = readFileSync(fixture.databasePath);
      const stdout = captureOutput();
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', desktopRoot);
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', electronExecutable);
      const mutation = waitForProbeRequest(fixture.profile).then(async () => {
        if (change === 'same-size contents') bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
        writeFileSync(sourcePath, bytes);
        // Same-tick rewrites can retain both timestamps on NTFS.
        if (change === 'metadata') await utimes(sourcePath, 1, 1);
      });

      const exit = await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]);
      await mutation;

      expect(exit).toBe(1);
      expect(parseLastJson(stdout)).toMatchObject({
        code: 'ASSET_MEDIA_CHANGED',
        message:
          change === 'metadata'
            ? 'The selected media file changed during import.'
            : 'The selected MP4 contents changed during decoder validation.',
      });
      expect(readFileSync(fixture.databasePath)).toEqual(before);
      expect(existsSync(fixture.libraryPath)).toBe(false);
      expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
    },
    120_000,
  );

  it.skipIf(!canProbeVideoOffscreen)(
    'propagates cancellation during MP4 decoding before native publication',
    async () => {
      const fixture = createProfile();
      const sourcePath = join(fixture.profile, 'Cancelled video.mp4');
      const bytes = readFileSync(resolve('packages/test-fixtures/media/video.mp4'));
      writeFileSync(sourcePath, bytes);
      const before = readFileSync(fixture.databasePath);
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', desktopRoot);
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', electronExecutable);
      const controller = new AbortController();
      const cancellation = new DOMException('Import was cancelled.', 'AbortError');
      const importing = handleAssetsImport(['import', sourcePath], {
        project: fixture.projectId,
        sqlitePath: fixture.databasePath,
        json: true,
        machine: { signal: controller.signal },
      } as Parameters<typeof handleAssetsImport>[1]);
      await waitForProbeRequest(fixture.profile);
      controller.abort(cancellation);

      await expect(importing).rejects.toBe(cancellation);
      expect(readFileSync(fixture.databasePath)).toEqual(before);
      expect(existsSync(fixture.libraryPath)).toBe(false);
      expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
    },
    120_000,
  );

  it.skipIf(!canProbeVideoOffscreen)(
    'rejects a pathname replaced while the bundled decoder is validating its staged copy',
    async () => {
      const fixture = createProfile();
      const sourcePath = join(fixture.profile, 'Replaced video.mp4');
      const movedPath = join(fixture.profile, 'Original video handle.mp4');
      const bytes = readFileSync(resolve('packages/test-fixtures/media/video.mp4'));
      writeFileSync(sourcePath, bytes);
      const before = readFileSync(fixture.databasePath);
      const stdout = captureOutput();
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', desktopRoot);
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', electronExecutable);
      const replacement = waitForProbeRequest(fixture.profile).then(() => {
        renameSync(sourcePath, movedPath);
        writeFileSync(sourcePath, bytes);
      });

      const exit = await runCli([
        'assets',
        'import',
        sourcePath,
        '--project',
        fixture.projectId,
        '--sqlite-path',
        fixture.databasePath,
        '--json',
      ]);
      await replacement;

      expect(exit).toBe(1);
      expect(parseLastJson(stdout)).toMatchObject({ code: 'ASSET_MEDIA_CHANGED' });
      expect(readFileSync(fixture.databasePath)).toEqual(before);
      expect(existsSync(fixture.libraryPath)).toBe(false);
      expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
    },
    120_000,
  );

  it('returns a typed decoder-unavailable error without storing an MP4', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Video.mp4');
    writeFileSync(sourcePath, readFileSync(resolve('packages/test-fixtures/media/video.mp4')));
    const before = readFileSync(fixture.databasePath);
    const stdout = captureOutput();
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', join(fixture.profile, 'missing-renderer'));
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', join(fixture.profile, 'missing-electron.exe'));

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
    expect(parseLastJson(stdout)).toMatchObject({ code: 'ASSET_VIDEO_PROBE_UNAVAILABLE' });
    expect(readFileSync(fixture.databasePath)).toEqual(before);
    expect(existsSync(fixture.libraryPath)).toBe(false);
    expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
  });

  it('rejects a mislabeled MP4 before creating native asset files', async () => {
    const fixture = createProfile();
    const sourcePath = join(fixture.profile, 'Audio disguised as video.mp4');
    writeFileSync(sourcePath, pcmWav());
    const before = readFileSync(fixture.databasePath);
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
    ).toBe(1);
    expect(parseLastJson(stdout)).toMatchObject({ code: 'ASSET_MEDIA_INVALID' });
    expect(JSON.stringify(parseLastJson(stdout))).not.toContain(fixture.profile);
    expect(readFileSync(fixture.databasePath)).toEqual(before);
    expect(existsSync(fixture.libraryPath)).toBe(false);
    expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
  });

  it.skipIf(!canProbeVideoOffscreen)(
    'rejects truncated MP4 media before storing it',
    async () => {
      const fixture = createProfile();
      const sourcePath = join(fixture.profile, 'Truncated.mp4');
      const bytes = readFileSync(resolve('packages/test-fixtures/media/video.mp4'));
      writeFileSync(sourcePath, bytes.subarray(0, 256));
      const before = readFileSync(fixture.databasePath);
      const stdout = captureOutput();
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', desktopRoot);
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', electronExecutable);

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
      expect(parseLastJson(stdout)).toMatchObject({ code: 'ASSET_MEDIA_INVALID' });
      expect(readFileSync(fixture.databasePath)).toEqual(before);
      expect(existsSync(fixture.libraryPath)).toBe(false);
      expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
    },
    120_000,
  );

  it.skipIf(!canCreateAudioOnlyMp4)(
    'rejects a valid audio-only MP4 because it has no decodable video track',
    async () => {
      const fixture = createProfile();
      const sourcePath = join(fixture.profile, 'Audio only.mp4');
      const generated = spawnSync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=880:sample_rate=48000',
          '-t',
          '0.2',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          sourcePath,
        ],
        { windowsHide: true, stdio: 'ignore' },
      );
      expect(generated.status).toBe(0);
      const before = readFileSync(fixture.databasePath);
      const stdout = captureOutput();
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', desktopRoot);
      vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', electronExecutable);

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
      expect(parseLastJson(stdout)).toMatchObject({ code: 'ASSET_MEDIA_INVALID' });
      expect(readFileSync(fixture.databasePath)).toEqual(before);
      expect(existsSync(fixture.libraryPath)).toBe(false);
      expect(existsSync(join(fixture.profile, 'media'))).toBe(false);
    },
    120_000,
  );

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
