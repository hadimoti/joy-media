import { spawnSync } from 'node:child_process';
import type * as nodeFs from 'node:fs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleDoctorLocalCommand } from './doctor-local-cmd.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync as typeof spawnSync) };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    mkdirSync: vi.fn(actual.mkdirSync),
    lstatSync: vi.fn(actual.lstatSync),
    readdirSync: vi.fn(actual.readdirSync),
  };
});

const SAVED_ENV = [
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'JOY_MEDIA_HOME',
  'JOY_MEDIA_ASSET_LIBRARY',
  'JOY_MODELS_DIR',
  'JOY_MEDIA_SQLITE_PATH',
];
let saved: Record<string, string | undefined> = {};
let home = '';

/** Runs the check as if on the given platform, so Windows and Linux logic run on every CI host. */
async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return await run();
  } finally {
    if (original !== undefined) Object.defineProperty(process, 'platform', original);
  }
}

async function onWindows<T>(run: () => Promise<T>): Promise<T> {
  return onPlatform('win32', run);
}

async function onLinux<T>(run: () => Promise<T>): Promise<T> {
  return onPlatform('linux', run);
}

/** The drive list the fake query answers with: the test folder's drive is fixed, and Z: is a network drive. */
function driveList(): string {
  const drive = /^[A-Za-z]:/.exec(home)?.[0]?.toUpperCase();
  return `${drive === undefined ? '' : `${drive}=3`}\nZ:=4\n`;
}

/** Captures every line the check prints, so a test can assert on what the person sees. */
function captureOutput(): () => string {
  const lines: string[] = [];
  const record = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  vi.spyOn(console, 'log').mockImplementation(record);
  vi.spyOn(console, 'warn').mockImplementation(record);
  vi.spyOn(console, 'error').mockImplementation(record);
  return () => lines.join('\n');
}

beforeEach(() => {
  saved = Object.fromEntries(SAVED_ENV.map((key) => [key, process.env[key]]));
  for (const key of SAVED_ENV) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), 'joy-local-check-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.JOY_MEDIA_HOME = join(home, '.joy-media');
  process.env.JOY_MODELS_DIR = join(home, 'JOY', 'models');
  vi.clearAllMocks();
  vi.mocked(spawnSync).mockImplementation(((_file: string, args: readonly string[]) => ({
    status: 0,
    stdout: args.join(' ').includes('DriveInfo') ? driveList() : '',
  })) as unknown as typeof spawnSync);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  for (const key of SAVED_ENV) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('explicit local check', () => {
  it('refuses unsupported platforms and reads nothing', async () => {
    captureOutput();
    expect(await onPlatform('darwin', () => handleDoctorLocalCommand())).toBe(2);
    expect(vi.mocked(existsSync)).not.toHaveBeenCalled();
    expect(vi.mocked(readdirSync)).not.toHaveBeenCalled();
  });

  it('runs on Linux without invoking PowerShell and checks XDG DB, POSIX venvs, asset library, and disk space', async () => {
    delete process.env.JOY_MEDIA_HOME;
    const xdgDir = join(home, 'xdg-config');
    const desktopDb = join(xdgDir, '@joy-media', 'desktop', 'joy-media.sqlite3');
    mkdirSync(join(xdgDir, '@joy-media', 'desktop'), { recursive: true });
    writeFileSync(desktopDb, 'sqlite');

    const assetsDir = join(home, 'joy-media-assets');
    mkdirSync(assetsDir, { recursive: true });

    // Create one POSIX venv using bin/python and another using bin/python3
    const venv1 = join(home, '.joy-media', 'venv-realesrgan', 'bin');
    const venv2 = join(home, '.joy-media', 'venv-tts', 'bin');
    mkdirSync(venv1, { recursive: true });
    mkdirSync(venv2, { recursive: true });
    writeFileSync(join(venv1, 'python'), '');
    writeFileSync(join(venv2, 'python3'), '');

    process.env.XDG_CONFIG_HOME = xdgDir;
    const output = captureOutput();

    expect(await onLinux(() => handleDoctorLocalCommand({ json: true }))).toBe(0);
    expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
    const report = JSON.parse(output().slice(output().indexOf('{')));
    expect(report.status).toBe('checked');
    expect(report.checks).toContainEqual({ id: 'database', status: 'present' });
    expect(report.checks).toContainEqual({
      id: 'legacy-environments',
      status: 'inventory',
      count: 2,
    });
    expect(report.checks).toContainEqual({ id: 'asset-library', status: 'present' });
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        id: 'disk-space',
        status: 'present',
        freeBytes: expect.any(Number),
      }),
    );
  });

  it('reports missing asset library and refuses linked paths on Linux', async () => {
    delete process.env.JOY_MEDIA_HOME;
    const target = join(home, 'elsewhere');
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(home, '.joy-media'), 'junction');
    process.env.JOY_MEDIA_ASSET_LIBRARY = join(home, 'missing-assets');
    const output = captureOutput();

    expect(await onLinux(() => handleDoctorLocalCommand({ json: true }))).toBe(0);
    const report = JSON.parse(output().slice(output().indexOf('{')));
    expect(report.checks).toContainEqual({ id: 'database', status: 'unknown' });
    expect(report.checks).toContainEqual({ id: 'asset-library', status: 'missing' });
    expect(report.checks).toContainEqual({ id: 'provider-settings', status: 'unknown' });
  });

  it('reports a UNC model folder as not checked on Linux and never lists it', async () => {
    process.env.JOY_MODELS_DIR = '\\\\server\\share\\models';
    const output = captureOutput();

    expect(await onLinux(() => handleDoctorLocalCommand())).toBe(0);

    expect(output()).toContain('Local Model Weights: not checked');
    const listed = vi.mocked(readdirSync).mock.calls.map(([path]) => String(path));
    expect(listed.some((path) => path.startsWith('\\\\'))).toBe(false);
  });

  it('uses legacy ~/.joy-media DB on Linux when Desktop XDG DB is absent and legacy DB exists', async () => {
    delete process.env.JOY_MEDIA_HOME;
    const xdgDir = join(home, 'empty-xdg');
    const legacyDir = join(home, '.joy-media');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'joy-media.sqlite3'), 'legacy');
    process.env.XDG_CONFIG_HOME = xdgDir;
    const output = captureOutput();

    expect(await onLinux(() => handleDoctorLocalCommand({ json: true }))).toBe(0);
    const report = JSON.parse(output().slice(output().indexOf('{')));
    expect(report.checks).toContainEqual({ id: 'database', status: 'present' });
  });

  it('reports a network database path as not checked and never inspects it', async () => {
    process.env.JOY_MEDIA_SQLITE_PATH = 'Z:\\data\\joy.db';
    const output = captureOutput();

    await onWindows(() => handleDoctorLocalCommand());

    expect(output()).toContain('Desktop Project Store: not checked');
    const inspected = vi.mocked(existsSync).mock.calls.map(([path]) => String(path));
    expect(inspected.some((path) => path.startsWith('Z:'))).toBe(false);
  });

  it('reports a UNC model folder as not checked and never lists it', async () => {
    process.env.JOY_MODELS_DIR = '\\\\server\\share\\models';
    const output = captureOutput();

    await onWindows(() => handleDoctorLocalCommand());

    expect(output()).toContain('Local Model Weights: not checked');
    const listed = vi.mocked(readdirSync).mock.calls.map(([path]) => String(path));
    expect(listed.some((path) => path.startsWith('\\\\'))).toBe(false);
  });

  it('lists a local model folder', async () => {
    const models = join(home, 'JOY', 'models');
    mkdirSync(models, { recursive: true });
    writeFileSync(join(models, 'a.bin'), 'x');
    writeFileSync(join(models, 'b.bin'), 'y');
    process.env.JOY_MODELS_DIR = models;
    const output = captureOutput();

    await onWindows(() => handleDoctorLocalCommand());

    expect(output()).toContain('2 file(s) found');
  });

  it('reports an unreadable model folder as unknown instead of aborting JSON output', async () => {
    const models = join(home, 'JOY', 'models');
    mkdirSync(models, { recursive: true });
    const output = captureOutput();
    vi.mocked(readdirSync).mockImplementation(() => {
      throw new Error('unreadable');
    });
    expect(await onWindows(() => handleDoctorLocalCommand({ json: true }))).toBe(0);
    const report = JSON.parse(output().slice(output().indexOf('{')));
    expect(report.checks).toContainEqual({ id: 'model-files', status: 'unknown' });
  });

  it('does not read the provider settings through a junction', async () => {
    const target = join(home, 'elsewhere');
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(home, '.joy-media'), 'junction');
    const output = captureOutput();

    await onWindows(() => handleDoctorLocalCommand());

    expect(output()).toContain('Joy Agent Provider: not checked');
    const inspected = vi.mocked(existsSync).mock.calls.map(([path]) => String(path));
    expect(inspected).not.toContain(join(home, '.joy-media', 'ai-providers.json'));
  });

  it('states what it cannot detect', async () => {
    const output = captureOutput();

    await onWindows(() => handleDoctorLocalCommand());

    expect(output()).toContain('cloud placeholder that downloads on first read');
    expect(output()).toContain('link created between the check and the read');
  });
});

it.skipIf(process.platform !== 'win32')(
  'does not provision a redirected APPDATA database before classification',
  async () => {
    const previous = process.env.APPDATA;
    delete process.env.JOY_MEDIA_HOME;
    process.env.APPDATA = '\\\\canary.invalid\\share';
    const actual = await vi.importActual<typeof nodeFs>('node:fs');
    vi.mocked(mkdirSync).mockImplementation(((path: nodeFs.PathLike, options?: unknown) => {
      if (String(path).includes('canary.invalid')) throw new Error('blocked remote filesystem');
      return actual.mkdirSync(path, options as never);
    }) as typeof mkdirSync);
    const output = captureOutput();
    try {
      expect(await handleDoctorLocalCommand({ json: true })).toBe(0);
      const report = JSON.parse(output().slice(output().indexOf('{')));
      expect(report.checks).toContainEqual({ id: 'database', status: 'unknown' });
      expect(
        vi.mocked(mkdirSync).mock.calls.some(([path]) => String(path).includes('canary.invalid')),
      ).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = previous;
    }
  },
);
