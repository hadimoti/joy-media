import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';
import { spawnSync } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import type * as NodeFs from 'node:fs';
import { lstatSync, openSync } from 'node:fs';
import * as provider from '../agent/provider.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcess>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof NodeFs>();
  return { ...actual, openSync: vi.fn(actual.openSync), lstatSync: vi.fn(actual.lstatSync) };
});

let dir: string;
beforeEach(() => {
  vi.resetAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'joy-host-diagnostic-test-'));
  vi.mocked(spawnSync).mockReturnValue({
    status: 0,
    stdout: `${dir.slice(0, 2)}=3`,
    stderr: '',
    pid: 0,
    output: [],
    signal: null,
  } as never);
});
afterEach(() => vi.restoreAllMocks());
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.skipIf(process.platform !== 'linux' || !process.env.JOY_TEST_FIFO_ROOT)(
  'returns unknown for supplied FIFO Desktop evidence',
  async () => {
    const out = join(dir, 'fifo-report.json');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await runCli([
        'doctor',
        '--json',
        '--bundle',
        out,
        '--desktop-data',
        process.env.JOY_TEST_FIFO_ROOT!,
      ]),
    ).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8')).desktop.status).toBe('unknown');
  },
);

it.skipIf(process.platform !== 'linux')(
  'treats backslashes as literal filename characters on Linux',
  async () => {
    const desktop = join(dir, 'with\\literal');
    mkdirSync(join(desktop, 'diagnostics'), { recursive: true });
    writeFileSync(
      join(desktop, 'diagnostics', 'host-health-v1.json'),
      JSON.stringify({
        schemaVersion: 1,
        observation: 'last-sample-not-live',
        sampledAt: '2026-11-29T00:01:00.000Z',
        app: { id: 'joy-media-desktop', version: '1.1.4' },
        renderer: {
          state: 'starting',
          failures: 0,
          lastFailureAt: null,
          loadedAfterFailure: false,
        },
        worker: { state: 'unknown', failures: 0, restartSchedules: 0, reconnected: false },
        versions: { electron: '35.1.0', node: '22.14.0' },
      }),
    );
    const out = join(dir, 'report.json');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runCli(['doctor', '--json', '--bundle', out, '--desktop-data', desktop])).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8')).desktop.status).toBe('recorded');
  },
);

it('creates a shareable offline bundle without leaking private configuration', async () => {
  const file = join(dir, 'bundle.json');
  const key = 'CANARY_SECRET_48385';
  const original = process.env.JOY_MEDIA_EDGE_URL;
  process.env.JOY_MEDIA_EDGE_URL = `https://${key}.invalid/private`;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(key));
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await runCli(['doctor', '--json', '--bundle', file])).toBe(0);
    const bytes = readFileSync(file, 'utf8');
    expect(JSON.parse(bytes)).toBeTypeOf('object');
    expect(bytes).not.toContain(key);
    expect(bytes).not.toContain(dir);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(() => JSON.parse(output.mock.calls.map((x) => x.join(' ')).join('\n'))).not.toThrow();
  } finally {
    if (original === undefined) delete process.env.JOY_MEDIA_EDGE_URL;
    else process.env.JOY_MEDIA_EDGE_URL = original;
  }
});

it('does not overwrite an existing bundle', async () => {
  const file = join(dir, 'existing.json');
  writeFileSync(file, 'keep');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['doctor', '--json', '--bundle', file])).not.toBe(0);
  expect(readFileSync(file, 'utf8')).toBe('keep');
});

it('copies only validated Desktop evidence and drops injected paths and credentials', async () => {
  const desktop = join(dir, 'desktop');
  mkdirSync(join(desktop, 'diagnostics'), { recursive: true });
  writeFileSync(
    join(desktop, 'diagnostics', 'host-health-v1.json'),
    JSON.stringify({
      schemaVersion: 1,
      observation: 'last-sample-not-live',
      sampledAt: '2026-11-29T00:01:00.000Z',
      app: { id: 'joy-media-desktop', version: '1.1.4' },
      renderer: {
        state: 'gone',
        failures: 1,
        lastFailureAt: '2026-11-29T00:00:00.000Z',
        loadedAfterFailure: false,
        message: 'CANARY_CREDENTIAL',
      },
      worker: {
        state: 'connected',
        failures: 1,
        restartSchedules: 1,
        reconnected: true,
        path: dir,
      },
      versions: { electron: '35.1.0', node: '22.14.0', private: 'CANARY_CREDENTIAL' },
    }),
  );
  const output = join(dir, 'report.json');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['doctor', '--json', '--bundle', output, '--desktop-data', desktop])).toBe(0);
  const bytes = readFileSync(output, 'utf8');
  const report = JSON.parse(bytes);
  expect(report.desktop.renderer.failures).toBe(1);
  expect(report.desktop.worker.reconnected).toBe(true);
  expect(report.versions.electron).toBe('35.1.0');
  expect(bytes).not.toContain('CANARY_CREDENTIAL');
  expect(bytes).not.toContain(dir);
});

it('returns a JSON unknown result for local checks on an unsupported platform', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await runCli(['doctor-local', '--json'])).toBe(2);
    const report = JSON.parse(output.mock.calls.map((x) => x.join(' ')).join('\n'));
    expect(report.status).toBe('unknown');
    expect(report.checks).toEqual([]);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

it('treats oversized or malformed Desktop evidence as unknown', async () => {
  const desktop = join(dir, 'desktop');
  mkdirSync(join(desktop, 'diagnostics'), { recursive: true });
  const evidence = join(desktop, 'diagnostics', 'host-health-v1.json');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const [index, value] of ['x'.repeat(10000), '{broken', '{"schemaVersion":1}'].entries()) {
    writeFileSync(evidence, value);
    const output = join(dir, `report-${index}.json`);
    expect(await runCli(['doctor', '--json', '--bundle', output, '--desktop-data', desktop])).toBe(
      0,
    );
    expect(JSON.parse(readFileSync(output, 'utf8')).desktop.status).toBe('unknown');
  }
});

it('does not read Desktop evidence through a linked diagnostics directory', async () => {
  const desktop = join(dir, 'desktop');
  const linked = join(dir, 'linked');
  mkdirSync(desktop);
  mkdirSync(linked);
  writeFileSync(
    join(linked, 'host-health-v1.json'),
    JSON.stringify({ schemaVersion: 1, renderer: { failures: 99 } }),
  );
  symlinkSync(
    linked,
    join(desktop, 'diagnostics'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const output = join(dir, 'report.json');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['doctor', '--json', '--bundle', output, '--desktop-data', desktop])).toBe(0);
  expect(JSON.parse(readFileSync(output, 'utf8')).desktop.status).toBe('unknown');
});

it('rejects nonfinite or inconsistent Desktop counters', async () => {
  const desktop = join(dir, 'desktop');
  mkdirSync(join(desktop, 'diagnostics'), { recursive: true });
  writeFileSync(
    join(desktop, 'diagnostics', 'host-health-v1.json'),
    '{"schemaVersion":1,"renderer":{"failures":100000000},"worker":{"failures":-1,"restartSchedules":1e999},"versions":{}}',
  );
  const output = join(dir, 'report.json');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['doctor', '--json', '--bundle', output, '--desktop-data', desktop])).toBe(0);
  const doc = JSON.parse(readFileSync(output, 'utf8'));
  expect(doc.desktop.status).toBe('unknown');
});

it('rejects a reconnect claim without an observed Worker failure', async () => {
  const desktop = join(dir, 'desktop');
  mkdirSync(join(desktop, 'diagnostics'), { recursive: true });
  writeFileSync(
    join(desktop, 'diagnostics', 'host-health-v1.json'),
    JSON.stringify({
      schemaVersion: 1,
      observation: 'last-sample-not-live',
      sampledAt: '2026-11-29T00:01:00.000Z',
      app: { id: 'joy-media-desktop', version: '1.1.4' },
      renderer: { state: 'loaded', failures: 0, lastFailureAt: null, loadedAfterFailure: false },
      worker: { state: 'connected', failures: 0, restartSchedules: 0, reconnected: true },
      versions: { electron: '35.1.0', node: '22.14.0' },
    }),
  );
  const output = join(dir, 'report.json');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['doctor', '--json', '--bundle', output, '--desktop-data', desktop])).toBe(0);
  expect(JSON.parse(readFileSync(output, 'utf8')).desktop.status).toBe('unknown');
});

it('labels worker status as legacy inventory rather than live Worker readiness', async () => {
  vi.mocked(spawnSync).mockReturnValue({
    status: 1,
    stdout: '',
    stderr: '',
    pid: 0,
    output: [],
    signal: null,
  } as never);
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['worker', 'status', '--json'])).toBe(0);
  const doc = JSON.parse(output.mock.calls.map((x) => x.join(' ')).join('\n'));
  expect(doc.scope).toBe('legacy-environment-and-model-file-inventory');
});

it('rejects desktop-data without bundle before considering configured edge', async () => {
  const original = process.env.JOY_MEDIA_EDGE_URL;
  process.env.JOY_MEDIA_EDGE_URL = 'https://canary.invalid/';
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('blocked'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await runCli(['doctor', '--json', '--desktop-data', dir])).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    if (original === undefined) delete process.env.JOY_MEDIA_EDGE_URL;
    else process.env.JOY_MEDIA_EDGE_URL = original;
  }
});

it('reports a typed unchecked packaged renderer and encoder prerequisite', async () => {
  const saved = process.env.JOY_MEDIA_EDGE_URL;
  process.env.JOY_MEDIA_EDGE_URL = 'off';
  vi.mocked(spawnSync).mockReturnValue({
    status: 1,
    stdout: '',
    stderr: '',
    pid: 0,
    output: [],
    signal: null,
  } as never);
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await runCli(['doctor', '--json'])).toBe(0);
    const report = JSON.parse(output.mock.calls.map((line) => line.join(' ')).join('\n'));
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        id: 'packaged-renderer',
        status: 'skip',
        action: expect.any(String),
      }),
    );
    expect(report.checks).toContainEqual(
      expect.objectContaining({ id: 'ffmpeg-ffprobe', status: 'skip', action: expect.any(String) }),
    );
  } finally {
    if (saved === undefined) delete process.env.JOY_MEDIA_EDGE_URL;
    else process.env.JOY_MEDIA_EDGE_URL = saved;
  }
});

it.skipIf(process.platform !== 'win32')(
  'keeps the Windows local JSON document and stderr free of private canaries',
  async () => {
    const savedHome = process.env.JOY_MEDIA_HOME;
    const savedModels = process.env.JOY_MODELS_DIR;
    process.env.JOY_MEDIA_HOME = dir;
    process.env.JOY_MODELS_DIR = join(dir, 'CANARY_PRIVATE_PATH');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: `${dir.slice(0, 2)}=3`,
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    } as never);
    vi.spyOn(provider, 'resolveByokConfig').mockImplementation(() => {
      throw new Error('CANARY_SECRET_PROVIDER');
    });
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runCli(['doctor-local', '--json'])).toBe(0);
      expect(JSON.parse(out.mock.calls.map((x) => x.join(' ')).join('\n')).status).toBe('checked');
      const stderr = err.mock.calls.map((x) => x.join(' ')).join('\n');
      expect(stderr).not.toContain(dir);
      expect(stderr).not.toContain('CANARY_SECRET_PROVIDER');
    } finally {
      if (savedHome === undefined) delete process.env.JOY_MEDIA_HOME;
      else process.env.JOY_MEDIA_HOME = savedHome;
      if (savedModels === undefined) delete process.env.JOY_MODELS_DIR;
      else process.env.JOY_MODELS_DIR = savedModels;
    }
  },
);

it('rejects a non-regular Desktop evidence leaf without opening it', async () => {
  const desktop = join(dir, 'desktop');
  const leaf = join(desktop, 'diagnostics', 'host-health-v1.json');
  mkdirSync(leaf, { recursive: true });
  const out = join(dir, 'out.json');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['doctor', '--json', '--bundle', out, '--desktop-data', desktop])).toBe(0);
  expect(vi.mocked(openSync).mock.calls.some(([path]) => String(path) === leaf)).toBe(false);
});

it.skipIf(process.platform !== 'win32')(
  'refuses UNC desktop evidence before filesystem lookup',
  async () => {
    const out = join(dir, 'out.json');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(lstatSync).mockClear();
    const realLstat = await vi.importActual<typeof NodeFs>('node:fs');
    vi.mocked(lstatSync).mockImplementation(((path: NodeFs.PathLike, options?: unknown) => {
      if (String(path).includes('canary.invalid')) throw new Error('blocked UNC access');
      return realLstat.lstatSync(path, options as never);
    }) as typeof lstatSync);
    expect(
      await runCli([
        'doctor',
        '--json',
        '--bundle',
        out,
        '--desktop-data',
        '\\\\canary.invalid\\share',
      ]),
    ).toBe(2);
    expect(
      vi.mocked(lstatSync).mock.calls.some(([path]) => String(path).includes('canary.invalid')),
    ).toBe(false);
  },
);

it.each([
  ['renderer array', { renderer: { state: ['loaded'] } }],
  ['worker array', { worker: { state: ['connected'] } }],
  [
    'renderer count over limit',
    { renderer: { failures: 10000, lastFailureAt: '2026-11-29T00:00:00.000Z' } },
  ],
  ['worker count over limit', { worker: { failures: 10000 } }],
  ['schedule count over limit', { worker: { restartSchedules: 10000 } }],
  ['gone without failure', { renderer: { state: 'gone' } }],
])('rejects otherwise valid Desktop evidence with %s', async (_name, changes) => {
  const desktop = join(dir, 'strict-desktop');
  mkdirSync(join(desktop, 'diagnostics'), { recursive: true });
  const renderer = { state: 'loaded', failures: 0, lastFailureAt: null, loadedAfterFailure: false };
  const worker = { state: 'connected', failures: 0, restartSchedules: 0, reconnected: false };
  const doc = {
    schemaVersion: 1,
    observation: 'last-sample-not-live',
    sampledAt: '2026-11-29T00:01:00.000Z',
    app: { id: 'joy-media-desktop', version: '1.1.4' },
    renderer: { ...renderer, ...('renderer' in changes ? changes.renderer : {}) },
    worker: { ...worker, ...('worker' in changes ? changes.worker : {}) },
    versions: { electron: '35.1.0', node: '22.14.0' },
  };
  writeFileSync(join(desktop, 'diagnostics', 'host-health-v1.json'), JSON.stringify(doc));
  const out = join(dir, 'strict-report.json');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await runCli(['doctor', '--json', '--bundle', out, '--desktop-data', desktop])).toBe(0);
  expect(JSON.parse(readFileSync(out, 'utf8')).desktop.status).toBe('unknown');
});

it.skipIf(process.platform !== 'win32')(
  'fails closed before diagnostic I/O when drive classification times out',
  async () => {
    const out = join(dir, 'timeout.json');
    vi.mocked(spawnSync).mockReturnValue({
      status: null,
      stdout: '',
      error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
    } as never);
    vi.mocked(lstatSync).mockClear();
    vi.mocked(openSync).mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runCli(['doctor', '--json', '--bundle', out, '--desktop-data', dir])).toBe(2);
    expect(vi.mocked(lstatSync)).not.toHaveBeenCalled();
    expect(vi.mocked(openSync)).not.toHaveBeenCalled();
    expect(vi.mocked(spawnSync).mock.calls[0]?.[2]).toMatchObject({
      timeout: expect.any(Number),
      maxBuffer: expect.any(Number),
    });
  },
);
