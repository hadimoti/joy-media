/* global process, fetch, AbortSignal */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { join, parse, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getJoyMediaHome } from '@joy-media/project-persistence/joy-media-home';
import type { CliFlags } from '../cli.js';
import {
  c,
  logError,
  logInfo,
  logLine,
  logSuccess,
  logWarn,
  printBanner,
  printJson,
} from '../utils/logger.js';
import { describeProjectDatabase, type DataLocation } from '../utils/sqlite-location.js';
import { powershellOptions } from '../utils/windows-powershell.js';
import { CLI_VERSION } from '../version.js';
import { isLocalPath } from '../utils/local-path.js';
import { readDriveTypes } from './doctor-local-cmd.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface DoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: DoctorStatus;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly action?: string;
}

export interface DoctorReport {
  readonly scope: 'core';
  readonly ok: boolean;
  readonly summary: Readonly<Record<DoctorStatus, number>>;
  readonly checks: readonly DoctorCheck[];
  /** The project database in use and where it comes from. Read from the environment and flags only. */
  readonly dataLocation: DataLocation;
}

const DATA_LOCATION_LABELS: Readonly<Record<DataLocation['source'], string>> = {
  '--sqlite-path': 'from --sqlite-path',
  JOY_MEDIA_SQLITE_PATH: 'from JOY_MEDIA_SQLITE_PATH',
  JOY_MEDIA_HOME: 'from JOY_MEDIA_HOME',
  APPDATA: 'default, in APPDATA',
  default: 'default, in the JOY Media home folder',
};

export const EDGE_TIMEOUT_MS = 3000;

function readDesktopEvidence(root: string | undefined): Record<string, unknown> | undefined {
  if (root === undefined) return undefined;
  try {
    const file = resolve(root, 'diagnostics', 'host-health-v1.json');
    let current = parse(file).root;
    for (const part of file.slice(current.length).split(sep)) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) return undefined;
    }
    const leaf = lstatSync(file);
    if (!leaf.isFile() || leaf.isSymbolicLink() || leaf.size > 8192) return undefined;
    const fd = openSync(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 8192 || info.dev !== leaf.dev || info.ino !== leaf.ino)
        return undefined;
      const buffer = Buffer.alloc(8193);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      if (bytes > 8192) return undefined;
      const raw: unknown = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
      const doc = raw as Record<string, unknown>;
      if (doc.schemaVersion !== 1) return undefined;
      if (
        ![doc.renderer, doc.worker, doc.versions].every(
          (part) => typeof part === 'object' && part !== null && !Array.isArray(part),
        )
      )
        return undefined;
      const record = (value: unknown): Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {};
      const count = (value: unknown): number =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
          ? Math.min(value, 9999)
          : 0;
      const timestamp = (value: unknown): string | null =>
        typeof value === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) &&
        Number.isFinite(Date.parse(value))
          ? value
          : null;
      const version = (value: unknown): string =>
        typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u.test(value) ? value : 'unknown';
      const renderer = record(doc.renderer);
      const worker = record(doc.worker);
      const versions = record(doc.versions);
      const app = record(doc.app);
      const sampledAt = timestamp(doc.sampledAt);
      const rendererFailures = count(renderer.failures);
      const workerFailures = count(worker.failures);
      const schedules = count(worker.restartSchedules);
      const lastFailureAt = timestamp(renderer.lastFailureAt);
      const validCount = (value: unknown): boolean =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 9999;
      if (
        doc.observation !== 'last-sample-not-live' ||
        sampledAt === null ||
        app.id !== 'joy-media-desktop' ||
        typeof app.version !== 'string' ||
        typeof renderer.state !== 'string' ||
        !['starting', 'gone', 'loaded'].includes(renderer.state) ||
        typeof worker.state !== 'string' ||
        !['unknown', 'starting', 'unavailable', 'connected'].includes(worker.state) ||
        ![renderer.failures, worker.failures, worker.restartSchedules].every(validCount) ||
        typeof renderer.loadedAfterFailure !== 'boolean' ||
        typeof worker.reconnected !== 'boolean' ||
        (renderer.failures !== 0 && lastFailureAt === null) ||
        (renderer.failures === 0 && renderer.lastFailureAt !== null) ||
        (renderer.state === 'gone' && renderer.failures === 0) ||
        (renderer.loadedAfterFailure === true &&
          (rendererFailures === 0 || renderer.state !== 'loaded')) ||
        (worker.reconnected === true && (workerFailures === 0 || worker.state !== 'connected'))
      )
        return undefined;
      return {
        status: 'recorded',
        observation: 'last-sample-not-live',
        sampledAt,
        app: { id: 'joy-media-desktop', version: version(app.version) },
        renderer: {
          state: renderer.state,
          failures: rendererFailures,
          lastFailureAt,
          loadedAfterFailure: renderer.loadedAfterFailure,
        },
        worker: {
          state: worker.state,
          failures: workerFailures,
          restartSchedules: schedules,
          reconnected: worker.reconnected,
        },
        versions: { electron: version(versions.electron), node: version(versions.node) },
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function checkNode(): DoctorCheck {
  const version = process.versions.node;
  const major = Number.parseInt(version.split('.')[0] ?? '0', 10);
  return major >= 22
    ? {
        id: 'node',
        label: 'Node.js Runtime',
        status: 'pass',
        message: `v${version} (supported >= 22)`,
      }
    : {
        id: 'node',
        label: 'Node.js Runtime',
        status: 'fail',
        message: `v${version} (requires >= 22)`,
      };
}

function checkSqlite(): DoctorCheck {
  try {
    const memDb = new DatabaseSync(':memory:');
    memDb.exec('PRAGMA journal_mode = WAL');
    memDb.exec('CREATE TABLE test (id INTEGER PRIMARY KEY)');
    memDb.close();
    return { id: 'sqlite', label: 'Built-in SQLite Engine', status: 'pass', message: 'Functional' };
  } catch (error) {
    return {
      id: 'sqlite',
      label: 'Built-in SQLite Engine',
      status: 'fail',
      message: `${String(error)} (Not functional)`,
    };
  }
}

function checkGpu(): DoctorCheck {
  const label = 'Hardware GPU';
  if (process.platform !== 'win32') {
    return { id: 'gpu', label, status: 'warn', message: 'not checked on this platform' };
  }

  try {
    const options = powershellOptions();
    const result = spawnSync(
      options.file,
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name',
      ],
      { encoding: 'utf8', env: options.env, timeout: 5000 },
    );
    const name = result.stdout?.trim().split(/\r?\n/)[0]?.trim();
    if (result.status === 0 && name) {
      return { id: 'gpu', label, status: 'pass', message: name, details: { name } };
    }
    return { id: 'gpu', label, status: 'warn', message: 'GPU could not be identified' };
  } catch {
    return { id: 'gpu', label, status: 'warn', message: 'GPU could not be identified' };
  }
}

function safeUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

async function checkEdge(): Promise<DoctorCheck> {
  const label = 'Production Edge';
  const configured = process.env.JOY_MEDIA_EDGE_URL?.trim();
  if (configured === undefined || configured === '' || configured.toLowerCase() === 'off') {
    return { id: 'edge', label, status: 'skip', message: 'not configured' };
  }

  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    return { id: 'edge', label, status: 'warn', message: 'Invalid JOY_MEDIA_EDGE_URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      id: 'edge',
      label,
      status: 'warn',
      message: 'JOY_MEDIA_EDGE_URL must use HTTP or HTTPS',
    };
  }

  const url = safeUrl(parsed);
  try {
    const response = await fetch(parsed, { signal: AbortSignal.timeout(EDGE_TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        id: 'edge',
        label,
        status: 'warn',
        message: `HTTP ${response.status} from configured endpoint`,
        details: { url, httpStatus: response.status },
      };
    }
    await response.body?.cancel().catch(() => undefined);
    return { id: 'edge', label, status: 'pass', message: 'Connected', details: { url } };
  } catch (error) {
    const timedOut = (error as Error | undefined)?.name === 'TimeoutError';
    return {
      id: 'edge',
      label,
      status: 'warn',
      message: timedOut ? `No response within ${EDGE_TIMEOUT_MS / 1000}s` : 'Unreachable',
      details: { url },
    };
  }
}

export async function runDoctorChecks(sqlitePathFlag?: string): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [
    checkNode(),
    checkSqlite(),
    checkGpu(),
    await checkEdge(),
    {
      id: 'packaged-renderer',
      label: 'Packaged renderer',
      status: 'skip',
      message: 'availability not checked',
      action: 'Use a supported JOY Media package and verify the renderer with a local render.',
    },
    {
      id: 'ffmpeg-ffprobe',
      label: 'FFmpeg and ffprobe',
      status: 'skip',
      message: 'availability not checked',
      action:
        'Install FFmpeg and ffprobe as documented for the package, then verify a local render and decode.',
    },
  ];
  const summary: Record<DoctorStatus, number> = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status]++;
  // Environment and flags only. This must not read or create a file, so it never calls getDefaultSqlitePath().
  const dataLocation = describeProjectDatabase({
    flagPath: sqlitePathFlag,
    env: process.env,
    platform: process.platform,
    defaultHome: getJoyMediaHome(),
  });
  return { scope: 'core', ok: summary.fail === 0, summary, checks, dataLocation };
}

export async function handleDoctorCommand(args: string[] = [], flags?: CliFlags): Promise<number> {
  void args;
  if (flags?.desktopData !== undefined && flags.bundle === undefined) {
    logError('--desktop-data requires --bundle.');
    return 2;
  }
  if (flags?.bundle !== undefined) {
    if (!flags.json) {
      logError('A diagnostic bundle requires --json.');
      return 2;
    }
    const paths = [flags.bundle, ...(flags.desktopData === undefined ? [] : [flags.desktopData])];
    if (paths.some((path) => /^[\\/]{2}/u.test(path) || /^[\\/]{2}/u.test(resolve(path)))) {
      logError('Diagnostic paths must be local.');
      return 2;
    }
    if (process.platform === 'win32') {
      const drives = readDriveTypes();
      if (!paths.every((path) => isLocalPath(path, drives))) {
        logError('Diagnostic paths must be local.');
        return 2;
      }
    }
    const version = (value: string | undefined): string =>
      value !== undefined && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u.test(value) ? value : 'unknown';
    const desktop = readDesktopEvidence(flags.desktopData);
    const desktopVersions = desktop?.versions as { electron: string; node: string } | undefined;
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      target: {
        platform: ['win32', 'linux', 'darwin'].includes(process.platform)
          ? process.platform
          : 'unknown',
        arch: ['x64', 'arm64'].includes(process.arch) ? process.arch : 'unknown',
      },
      versions: {
        cli: version(CLI_VERSION),
        node: version(process.versions.node),
        electron: desktopVersions?.electron ?? 'unknown',
        ffmpeg: 'unknown',
        worker: 'unknown',
      },
      desktop: desktop ?? { status: 'unknown' },
    };
    try {
      writeFileSync(flags.bundle, `${JSON.stringify(report, null, 2)}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
    } catch {
      logError('Could not create diagnostic bundle.');
      return 1;
    }
    printJson(report);
    return 0;
  }
  const json = flags?.json === true;
  if (!json) {
    printBanner();
    logLine(`  ${c('JOY Media System Diagnostic & Health Check (Doctor)', 'bold')}\n`);
  }

  const report = await runDoctorChecks(flags?.sqlitePath);
  const exitCode = report.ok ? 0 : 1;
  const idsWith = (status: DoctorStatus): string[] =>
    report.checks.filter((check) => check.status === status).map((check) => check.id);
  const failed = idsWith('fail');
  const warned = idsWith('warn');
  const failureSummary =
    `${failed.length} diagnostic check(s) failed: ${failed.join(', ')}.` +
    (warned.length ? ` ${warned.length} warning(s): ${warned.join(', ')}.` : '');

  if (json) {
    printJson(report);
    if (!report.ok) logError(failureSummary);
    return exitCode;
  }

  logInfo(
    `Data location: ${report.dataLocation.path} (${DATA_LOCATION_LABELS[report.dataLocation.source]})`,
  );
  logLine();
  for (const check of report.checks) {
    const line = `${check.label}: ${check.message}${check.action === undefined ? '' : ` — ${check.action}`}`;
    if (check.status === 'pass') logSuccess(line);
    else if (check.status === 'warn') logWarn(line);
    else if (check.status === 'skip') logInfo(line);
    else logError(line);
  }

  logLine();
  if (!report.ok) {
    logError(failureSummary);
  } else if (warned.length > 0) {
    logWarn(
      `Core checks passed with ${warned.length} warning(s): ${warned.join(', ')}. ` +
        'Optional features may be unavailable. Run joy-media doctor-local for local checks.',
    );
  } else {
    logSuccess('Core checks passed. Renderer and external media tools were not checked.');
    logInfo('Run joy-media doctor-local for local checks.');
  }
  return exitCode;
}
