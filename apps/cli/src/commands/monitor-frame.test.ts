import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliFlags } from '../cli.js';

const mocks = vi.hoisted(() => ({
  readHead: vi.fn(),
  resolveRuntime: vi.fn(),
  runRenderer: vi.fn(),
  openFolder: vi.fn(),
  printJson: vi.fn(),
  logError: vi.fn(),
  workspaces: [] as string[],
}));

vi.mock('@joy-media/project-persistence/desktop', () => ({
  readSavedProjectHead: mocks.readHead,
}));
vi.mock('../utils/config.js', () => ({ getDefaultSqlitePath: vi.fn() }));
vi.mock('../utils/project-folder-route.js', () => ({
  folderProfile: (sqlitePath: string | undefined) => ({ catalogPath: sqlitePath ?? 'unused.sqlite3' }),
  openSelectedFolder: mocks.openFolder,
}));
vi.mock('../utils/logger.js', () => ({
  logError: mocks.logError,
  logSuccess: vi.fn(),
  printJson: mocks.printJson,
}));
vi.mock('../utils/windows-render-runtime.js', () => ({
  resolveWindowsRenderRuntime: mocks.resolveRuntime,
}));
vi.mock('./render-encode.js', () => ({ runHeadlessRenderer: mocks.runRenderer }));

import { handleMonitorFrameCommand } from './monitor-frame.js';

afterEach(() => {
  for (const path of mocks.workspaces.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
  vi.clearAllMocks();
  mocks.openFolder.mockResolvedValue(undefined);
});

function canRunFfmpeg(): boolean {
  try {
    return spawnSync('ffmpeg', ['-version'], { shell: false, windowsHide: true, stdio: 'ignore' })
      .status === 0;
  } catch {
    return false;
  }
}

function stillFlags(root: string, output: string): CliFlags {
  const database = join(root, 'projects.sqlite3');
  writeFileSync(database, 'isolated test database');
  return {
    project: 'project-test',
    start: 0.5,
    output,
    sqlitePath: database,
    json: true,
    apply: false,
    name: undefined,
    provider: undefined,
    model: undefined,
    apiKey: undefined,
    baseUrl: undefined,
    width: undefined,
    height: undefined,
    fps: undefined,
    track: undefined,
    clip: undefined,
    asset: undefined,
    duration: undefined,
    end: undefined,
    at: undefined,
    scale: undefined,
    preset: undefined,
  } as CliFlags;
}

function prepareSuccessfulRenderer(source: Buffer): void {
  const width = source.readUInt32BE(16);
  const height = source.readUInt32BE(20);
  const sha256 = createHash('sha256').update(source).digest('hex');
  mocks.readHead.mockReturnValue({
    revision: 'revision-test',
    bundle: {
      timeline: {
        rootCompositionId: 'root',
        compositions: { root: { durationUs: 1_000_000 } },
      },
    },
  });
  mocks.resolveRuntime.mockReturnValue({ exePath: 'renderer.exe' });
  mocks.runRenderer.mockImplementation(async (_runtime: unknown, requestPath: string) => {
    const work = dirname(requestPath);
    writeFileSync(join(work, 'frame.png'), source);
    writeFileSync(
      join(work, 'result.json'),
      JSON.stringify({
        version: 1,
        kind: 'sampled-frame',
        projectId: 'project-test',
        revision: 'revision-test',
        timeUs: 500_000,
        bytes: source.length,
        sha256,
        width,
        height,
      }),
    );
    return 0;
  });
}

describe('monitor frame interrupted renderer cleanup', () => {
  it('removes a partial staged frame and never publishes it after chunk failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-monitor-frame-interrupted-'));
    mocks.workspaces.push(root);
    const database = join(root, 'projects.sqlite3');
    const output = join(root, 'sample.png');
    writeFileSync(database, 'isolated test database');
    mocks.readHead.mockReturnValue({
      revision: 'revision-test',
      bundle: {
        timeline: {
          rootCompositionId: 'root',
          compositions: { root: { durationUs: 1_000_000 } },
        },
      },
    });
    mocks.resolveRuntime.mockReturnValue({ exePath: 'renderer.exe' });
    let partialPath = '';
    mocks.runRenderer.mockImplementation(async (_runtime: unknown, requestPath: string) => {
      const work = dirname(requestPath);
      partialPath = join(work, 'frame.png');
      writeFileSync(partialPath, Buffer.alloc(1024 * 1024));
      writeFileSync(
        join(work, 'result.json'),
        JSON.stringify({
          version: 1,
          kind: 'error',
          code: 'frame_failed',
          message: 'append failed',
        }),
      );
      return 1;
    });

    const flags = {
      project: 'project-test',
      start: 0.5,
      output,
      sqlitePath: database,
      json: true,
      apply: false,
      name: undefined,
      provider: undefined,
      model: undefined,
      apiKey: undefined,
      baseUrl: undefined,
      width: undefined,
      height: undefined,
      fps: undefined,
      track: undefined,
      clip: undefined,
      asset: undefined,
      duration: undefined,
      end: undefined,
      at: undefined,
      scale: undefined,
      preset: undefined,
    } as CliFlags;

    await expect(handleMonitorFrameCommand(['frame'], flags)).resolves.toBe(1);

    expect(partialPath).not.toBe('');
    expect(mocks.runRenderer).toHaveBeenCalledOnce();
    expect(existsSync(partialPath)).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('.joy-frame-'))).toEqual([]);
    expect(readdirSync(root)).not.toContain('sample.png');
  });
});

describe.skipIf(!canRunFfmpeg())('monitor frame still formats', () => {
  it.each([
    ['.webp', 'webp', 'image/webp', true],
    ['.tif', 'tiff', 'image/tiff', true],
    ['.jpg', 'jpeg', 'image/jpeg', false],
  ] as const)(
    'publishes a verified %s from the saved PNG receipt',
    async (extension, outputFormat, mimeType, alphaVerified) => {
      const root = mkdtempSync(join(tmpdir(), 'joy-monitor-frame-still-'));
      mocks.workspaces.push(root);
      const source = readFileSync(
        new URL('../../../../apps/site/assets/img/joy-media-mark.png', import.meta.url),
      );
      prepareSuccessfulRenderer(source);
      const output = join(root, `sample${extension}`);

      await expect(
        handleMonitorFrameCommand(['frame'], stillFlags(root, output)),
      ).resolves.toBe(0);

      const receipt = mocks.printJson.mock.calls[0]?.[0] as Record<string, unknown>;
      const finalBytes = readFileSync(output);
      expect(receipt).toMatchObject({
        kind: 'sampled-frame',
        bytes: finalBytes.length,
        sha256: createHash('sha256').update(finalBytes).digest('hex'),
        output,
        outputFormat,
        mimeType,
        ...(alphaVerified ? { alphaVerified: true } : {}),
      });
      if (!alphaVerified) expect(receipt).not.toHaveProperty('alphaVerified');
      expect(receipt.sourcePng).toMatchObject({
        bytes: source.length,
        sha256: createHash('sha256').update(source).digest('hex'),
      });
      expect(mocks.runRenderer).toHaveBeenCalledOnce();
    },
  );

  it('keeps the PNG receipt shape unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-monitor-frame-still-'));
    mocks.workspaces.push(root);
    const source = readFileSync(
      new URL('../../../../apps/site/assets/img/joy-media-mark.png', import.meta.url),
    );
    prepareSuccessfulRenderer(source);
    const output = join(root, 'sample.png');

    await expect(handleMonitorFrameCommand(['frame'], stillFlags(root, output))).resolves.toBe(0);

    expect(mocks.printJson.mock.calls[0]?.[0]).toEqual({
      version: 1,
      kind: 'sampled-frame',
      projectId: 'project-test',
      revision: 'revision-test',
      timeUs: 500_000,
      bytes: source.length,
      sha256: createHash('sha256').update(source).digest('hex'),
      width: source.readUInt32BE(16),
      height: source.readUInt32BE(20),
      output,
    });
  });
});
