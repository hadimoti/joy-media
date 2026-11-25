import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliFlags } from '../cli.js';

const mocks = vi.hoisted(() => ({
  readHead: vi.fn(),
  resolveRuntime: vi.fn(),
  runRenderer: vi.fn(),
  printJson: vi.fn(),
  logError: vi.fn(),
  workspaces: [] as string[],
}));

vi.mock('@joy-media/project-persistence/desktop', () => ({
  readSavedProjectHead: mocks.readHead,
}));
vi.mock('../utils/config.js', () => ({ getDefaultSqlitePath: vi.fn() }));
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
});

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
