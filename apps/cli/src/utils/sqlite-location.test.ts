import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { describeProjectDatabase, resolveDefaultSqliteLocation } from './sqlite-location.js';

const DEFAULT_HOME = join('C:', 'Users', 'alice', '.joy-media');
const APPDATA = join('C:', 'Users', 'alice', 'AppData', 'Roaming');
const JOY_HOME = join('D:', 'joy-data');
const DB = 'joy-media.sqlite3';
const LINUX_HOME = '/home/alice';
const LINUX_DEFAULT_HOME = join(LINUX_HOME, '.joy-media');
const LINUX_XDG = '/custom/xdg';

describe('resolveDefaultSqliteLocation', () => {
  it('puts the database under <JOY_MEDIA_HOME>/desktop when the variable is set', () => {
    const location = resolveDefaultSqliteLocation({
      env: { JOY_MEDIA_HOME: JOY_HOME, APPDATA },
      platform: 'win32',
      defaultHome: DEFAULT_HOME,
    });

    expect(location).toEqual({
      path: join(resolve(JOY_HOME), 'desktop', DB),
      source: 'JOY_MEDIA_HOME',
    });
  });

  it('resolves a relative JOY_MEDIA_HOME against the working directory', () => {
    const location = resolveDefaultSqliteLocation({
      env: { JOY_MEDIA_HOME: '  relative-home  ' },
      platform: 'win32',
      defaultHome: DEFAULT_HOME,
    });

    expect(location.path).toBe(join(resolve('relative-home'), 'desktop', DB));
    expect(location.source).toBe('JOY_MEDIA_HOME');
  });

  it('ignores an empty or blank JOY_MEDIA_HOME and keeps the APPDATA default on Windows', () => {
    for (const blank of ['', '   ']) {
      const location = resolveDefaultSqliteLocation({
        env: { JOY_MEDIA_HOME: blank, APPDATA },
        platform: 'win32',
        defaultHome: DEFAULT_HOME,
      });

      expect(location).toEqual({
        path: join(APPDATA, '@joy-media', 'desktop', DB),
        source: 'APPDATA',
      });
    }
  });

  it('keeps the home-folder default when JOY_MEDIA_HOME is blank and APPDATA is missing', () => {
    const location = resolveDefaultSqliteLocation({
      env: { JOY_MEDIA_HOME: ' ' },
      platform: 'win32',
      defaultHome: DEFAULT_HOME,
    });

    expect(location).toEqual({ path: join(DEFAULT_HOME, DB), source: 'default' });
  });

  it('uses ~/.config/@joy-media/desktop on Linux when JOY_MEDIA_HOME and XDG_CONFIG_HOME are unset, even if APPDATA is set', () => {
    const location = resolveDefaultSqliteLocation({
      env: { APPDATA },
      platform: 'linux',
      defaultHome: DEFAULT_HOME,
      pathExists: () => false,
    });

    expect(location).toEqual({
      path: join(dirname(DEFAULT_HOME), '.config', '@joy-media', 'desktop', DB),
      source: 'default',
    });
  });

  it('uses $XDG_CONFIG_HOME/@joy-media/desktop on Linux when set to an absolute path', () => {
    const location = resolveDefaultSqliteLocation({
      env: { HOME: LINUX_HOME, XDG_CONFIG_HOME: LINUX_XDG },
      platform: 'linux',
      defaultHome: LINUX_DEFAULT_HOME,
      pathExists: () => false,
    });

    expect(location).toEqual({
      path: join(LINUX_XDG, '@joy-media', 'desktop', DB),
      source: 'default',
    });
  });

  it('ignores blank or relative XDG_CONFIG_HOME on Linux and falls back to ~/.config', () => {
    for (const badXdg of ['', '   ', 'relative/config']) {
      const location = resolveDefaultSqliteLocation({
        env: { HOME: LINUX_HOME, XDG_CONFIG_HOME: badXdg },
        platform: 'linux',
        defaultHome: LINUX_DEFAULT_HOME,
        pathExists: () => false,
      });

      expect(location).toEqual({
        path: join(LINUX_HOME, '.config', '@joy-media', 'desktop', DB),
        source: 'default',
      });
    }
  });

  it('falls back to legacy ~/.joy-media/joy-media.sqlite3 on Linux when desktop DB is missing and legacy DB exists', () => {
    const desktopDb = join(LINUX_XDG, '@joy-media', 'desktop', DB);
    const legacyDb = join(LINUX_DEFAULT_HOME, DB);

    const location = resolveDefaultSqliteLocation({
      env: { HOME: LINUX_HOME, XDG_CONFIG_HOME: LINUX_XDG },
      platform: 'linux',
      defaultHome: LINUX_DEFAULT_HOME,
      pathExists: (candidate) => candidate === legacyDb,
    });

    expect(location).toEqual({ path: legacyDb, source: 'default' });
    expect(location.path).not.toBe(desktopDb);
  });

  it('prefers the Desktop DB on Linux when both Desktop and legacy DB exist', () => {
    const desktopDb = join(LINUX_HOME, '.config', '@joy-media', 'desktop', DB);
    const legacyDb = join(LINUX_DEFAULT_HOME, DB);

    const location = resolveDefaultSqliteLocation({
      env: { HOME: LINUX_HOME },
      platform: 'linux',
      defaultHome: LINUX_DEFAULT_HOME,
      pathExists: (candidate) => candidate === desktopDb || candidate === legacyDb,
    });

    expect(location).toEqual({ path: desktopDb, source: 'default' });
  });

  it('moves a POSIX default under JOY_MEDIA_HOME/desktop even when XDG_CONFIG_HOME is set', () => {
    const pathExists = vi.fn(() => true);
    const location = resolveDefaultSqliteLocation({
      env: { JOY_MEDIA_HOME: JOY_HOME, HOME: LINUX_HOME, XDG_CONFIG_HOME: LINUX_XDG },
      platform: 'linux',
      defaultHome: DEFAULT_HOME,
      pathExists,
    });

    expect(location).toEqual({
      path: join(resolve(JOY_HOME), 'desktop', DB),
      source: 'JOY_MEDIA_HOME',
    });
    expect(pathExists).not.toHaveBeenCalled();
  });

  it('keeps the home-folder default on darwin', () => {
    const location = resolveDefaultSqliteLocation({
      env: { HOME: LINUX_HOME, XDG_CONFIG_HOME: LINUX_XDG },
      platform: 'darwin',
      defaultHome: LINUX_DEFAULT_HOME,
    });

    expect(location).toEqual({ path: join(LINUX_DEFAULT_HOME, DB), source: 'default' });
  });
});

describe('describeProjectDatabase', () => {
  const base = { env: {}, platform: 'win32' as const, defaultHome: DEFAULT_HOME };

  it('gives --sqlite-path precedence over JOY_MEDIA_HOME and JOY_MEDIA_SQLITE_PATH', () => {
    const flagPath = join('E:', 'scratch', 'flag.sqlite3');
    const location = describeProjectDatabase({
      ...base,
      flagPath,
      env: { JOY_MEDIA_HOME: JOY_HOME, JOY_MEDIA_SQLITE_PATH: join('F:', 'env.sqlite3') },
    });

    expect(location).toEqual({ path: resolve(flagPath), source: '--sqlite-path' });
  });

  it('names JOY_MEDIA_SQLITE_PATH when it is the only override', () => {
    const envPath = join('F:', 'env.sqlite3');
    const location = describeProjectDatabase({
      ...base,
      env: { JOY_MEDIA_HOME: JOY_HOME, JOY_MEDIA_SQLITE_PATH: envPath },
    });

    expect(location).toEqual({ path: envPath, source: 'JOY_MEDIA_SQLITE_PATH' });
  });

  it('names JOY_MEDIA_HOME when the variable selects the folder', () => {
    const location = describeProjectDatabase({ ...base, env: { JOY_MEDIA_HOME: JOY_HOME } });

    expect(location).toEqual({
      path: join(resolve(JOY_HOME), 'desktop', DB),
      source: 'JOY_MEDIA_HOME',
    });
  });

  it('names the default when no override is set', () => {
    const location = describeProjectDatabase({ ...base, env: { APPDATA } });

    expect(location).toEqual({
      path: join(APPDATA, '@joy-media', 'desktop', DB),
      source: 'APPDATA',
    });
  });

  it('returns the Linux XDG default path without probing disk when pathExists is omitted', () => {
    const location = describeProjectDatabase({
      platform: 'linux',
      env: { HOME: LINUX_HOME, XDG_CONFIG_HOME: LINUX_XDG },
      defaultHome: LINUX_DEFAULT_HOME,
    });

    expect(location).toEqual({
      path: join(LINUX_XDG, '@joy-media', 'desktop', DB),
      source: 'default',
    });
  });
});
