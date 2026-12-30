import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** The project database file name. The desktop app and the CLI use the same file name. */
export const DATABASE_FILE_NAME = 'joy-media.sqlite3';

/** Where the default database comes from, when no flag or environment override names a file. */
export type DefaultSqliteSource = 'JOY_MEDIA_HOME' | 'APPDATA' | 'default';

/** Every source a reader can be told about, including the explicit overrides. */
export type DataLocationSource = '--sqlite-path' | 'JOY_MEDIA_SQLITE_PATH' | DefaultSqliteSource;

export interface DataLocation {
  readonly path: string;
  readonly source: DataLocationSource;
}

/**
 * The default project database for an environment. Order: a non-empty `JOY_MEDIA_HOME` moves
 * everything to `<JOY_MEDIA_HOME>/desktop`; otherwise APPDATA on Windows; on Linux, Electron's
 * userData path (`$XDG_CONFIG_HOME/@joy-media/desktop` or `~/.config/@joy-media/desktop`), falling
 * back to legacy `<defaultHome>/joy-media.sqlite3` only when the desktop DB does not exist and the
 * legacy DB already exists; otherwise `<defaultHome>/joy-media.sqlite3`.
 */
export function resolveDefaultSqliteLocation(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  /** The home folder used when neither JOY_MEDIA_HOME nor APPDATA applies (`~/.joy-media`). */
  readonly defaultHome: string;
  /** Optional existence check for the Linux legacy fallback. Defaults to `existsSync`. */
  readonly pathExists?: (path: string) => boolean;
}): DataLocation {
  const configuredHome = input.env.JOY_MEDIA_HOME?.trim();
  if (configuredHome) {
    return {
      path: join(resolve(configuredHome), 'desktop', DATABASE_FILE_NAME),
      source: 'JOY_MEDIA_HOME',
    };
  }
  if (input.platform === 'win32' && input.env.APPDATA) {
    return {
      path: join(input.env.APPDATA, '@joy-media', 'desktop', DATABASE_FILE_NAME),
      source: 'APPDATA',
    };
  }
  if (input.platform === 'linux') {
    const configuredXdg = input.env.XDG_CONFIG_HOME?.trim();
    const homeDir = input.env.HOME?.trim() || dirname(input.defaultHome);
    const xdgConfigHome =
      configuredXdg && isAbsolute(configuredXdg) ? configuredXdg : join(homeDir, '.config');
    const desktopPath = join(xdgConfigHome, '@joy-media', 'desktop', DATABASE_FILE_NAME);
    const legacyPath = join(input.defaultHome, DATABASE_FILE_NAME);
    const pathExists = input.pathExists ?? existsSync;
    if (!pathExists(desktopPath) && pathExists(legacyPath)) {
      return { path: legacyPath, source: 'default' };
    }
    return { path: desktopPath, source: 'default' };
  }
  return { path: join(input.defaultHome, DATABASE_FILE_NAME), source: 'default' };
}

/**
 * The database a command would use, named with where it came from. The `--sqlite-path` flag wins over
 * every environment setting. The `cli-config.json` key is not read here, because `doctor` reads no file.
 */
export function describeProjectDatabase(input: {
  readonly flagPath?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly defaultHome: string;
  readonly pathExists?: (path: string) => boolean;
}): DataLocation {
  if (input.flagPath) return { path: resolve(input.flagPath), source: '--sqlite-path' };
  const overridePath = input.env.JOY_MEDIA_SQLITE_PATH;
  if (overridePath) return { path: overridePath, source: 'JOY_MEDIA_SQLITE_PATH' };
  return resolveDefaultSqliteLocation({
    ...input,
    // `doctor` reads no file on disk, so default to pure path resolution here.
    pathExists: input.pathExists ?? (() => false),
  });
}
