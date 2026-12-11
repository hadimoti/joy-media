import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { isLocalProcessAlive, readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { logStep, withStructuredCliOutput } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';
import { resolveWindowsRenderRuntime } from '../utils/windows-render-runtime.js';
import { handleRenderEncodeCommand, isValidRenderRange } from './render-encode.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const MAX_WAIT_MS = 30_000;
const HEARTBEAT_MS = 250;
const INTERRUPTED_AFTER_MS = 45_000;

type State = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled';
interface JobRow {
  readonly id: string;
  readonly project_id: string;
  readonly request_key: string;
  readonly revision: string;
  readonly preset: string;
  readonly output: string;
  readonly range_start?: number | null;
  readonly range_end?: number | null;
  readonly state: State;
  readonly publication_claimed?: number;
  readonly cancellation_confirmed?: number;
  readonly worker_pid?: number | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly result_json: string | null;
  readonly error_code: string | null;
}

function ensureJobsTable(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS local_render_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      revision TEXT NOT NULL,
      preset TEXT NOT NULL,
      output TEXT NOT NULL,
      range_start REAL,
      range_end REAL,
      state TEXT NOT NULL CHECK(state IN ('queued','running','cancelling','succeeded','failed','cancelled')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      result_json TEXT,
      error_code TEXT,
      publication_claimed INTEGER NOT NULL DEFAULT 0,
      worker_pid INTEGER,
      cancellation_confirmed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(project_id, request_key)
    )`);
    const columns = db.prepare('PRAGMA table_info(local_render_jobs)').all();
    if (!columns.some((column) => column['name'] === 'range_start'))
      db.exec('ALTER TABLE local_render_jobs ADD COLUMN range_start REAL');
    if (!columns.some((column) => column['name'] === 'range_end'))
      db.exec('ALTER TABLE local_render_jobs ADD COLUMN range_end REAL');
    if (!columns.some((column) => column['name'] === 'publication_claimed'))
      db.exec(
        'ALTER TABLE local_render_jobs ADD COLUMN publication_claimed INTEGER NOT NULL DEFAULT 0',
      );
    if (!columns.some((column) => column['name'] === 'worker_pid'))
      db.exec('ALTER TABLE local_render_jobs ADD COLUMN worker_pid INTEGER');
    if (!columns.some((column) => column['name'] === 'cancellation_confirmed'))
      db.exec(
        'ALTER TABLE local_render_jobs ADD COLUMN cancellation_confirmed INTEGER NOT NULL DEFAULT 0',
      );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function hasJobsTable(db: DatabaseSync): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'local_render_jobs'")
      .get() !== undefined
  );
}

function readJob(db: DatabaseSync, projectId: string, id: string): JobRow | undefined {
  if (!hasJobsTable(db)) return undefined;
  return db
    .prepare('SELECT * FROM local_render_jobs WHERE project_id = ? AND id = ?')
    .get(projectId, id) as unknown as JobRow | undefined;
}

function snapshot(row: JobRow) {
  const active = row.state === 'queued' || row.state === 'running' || row.state === 'cancelling';
  const workerExited =
    active && typeof row.worker_pid === 'number' && !isLocalProcessAlive(row.worker_pid);
  const cancellationError = row.state === 'cancelled' ? row.error_code : null;
  // Older cancelled rows erased cleanup errors and cannot prove cancellation.
  const unconfirmedCancellation = row.state === 'cancelled' && row.cancellation_confirmed !== 1;
  const interrupted =
    unconfirmedCancellation ||
    workerExited ||
    (active && row.worker_pid == null && Date.now() - row.updated_at > INTERRUPTED_AFTER_MS);
  return {
    version: 1,
    kind: 'local-render-job',
    jobId: row.id,
    projectId: row.project_id,
    baseRevision: row.revision,
    state:
      cancellationError !== null
        ? ('failed' as const)
        : interrupted
          ? ('interrupted' as const)
          : row.state === 'running' && row.publication_claimed === 1
            ? ('publishing' as const)
            : row.state,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    output: row.output,
    ...(cancellationError !== null
      ? { failureCode: cancellationError }
      : interrupted
        ? { failureCode: 'OUTCOME_UNKNOWN' }
        : row.error_code === null
          ? {}
          : { failureCode: row.error_code }),
    ...(row.result_json === null ? {} : { result: JSON.parse(row.result_json) as unknown }),
  };
}

function emitJob(row: JobRow, json: boolean): void {
  const job = snapshot(row);
  if (json) emitJson(job);
  else {
    logStep('Local render job', job.jobId);
    logStep('State', job.state);
    if (job.failureCode !== undefined) logStep('Outcome', job.failureCode);
  }
}

function requireExistingJob(db: DatabaseSync, projectId: string, id: string): JobRow {
  const job = readJob(db, projectId, id);
  if (job === undefined)
    throw new CommandFailure('JOB_NOT_FOUND', 'No render job matches that ID in this project.');
  return job;
}

export async function handleRenderJobCommand(args: string[], flags: CliFlags): Promise<number> {
  let db: DatabaseSync | undefined;
  try {
    const [action, id] = args;
    const projectId = flags.project;
    if (
      projectId === undefined ||
      !ID.test(projectId) ||
      !['start', 'list', 'show', 'wait', 'cancel', '_run'].includes(action ?? '') ||
      (action === 'start' || action === 'list'
        ? args.length !== 1
        : args.length !== 2 || !ID.test(id ?? '')) ||
      flags.provider !== undefined ||
      flags.model !== undefined ||
      flags.apiKey !== undefined ||
      flags.baseUrl !== undefined ||
      flags.profile !== undefined ||
      flags.cursor !== undefined ||
      (flags.limit !== undefined && action !== 'list') ||
      flags.oauth
    )
      throw usageFailure(
        'Use job start/list/show/wait/cancel with an explicit --project <catalog-id>.',
      );
    let database: string;
    try {
      database = realpathSync(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
    } catch {
      throw new CommandFailure(
        'PROJECT_HEAD_NOT_FOUND',
        'The saved project database was not found.',
      );
    }
    const mutates = action === 'start' || action === 'cancel' || action === '_run';
    db = new DatabaseSync(database, { readOnly: !mutates });
    db.exec('PRAGMA busy_timeout = 5000');
    if (action === 'start') {
      const row = await enqueueRender(db, database, projectId, flags);
      emitJob(row, flags.json);
      return 0;
    }
    if (action === 'list') {
      const page = hasJobsTable(db)
        ? (db
            .prepare(
              'SELECT * FROM local_render_jobs WHERE project_id = ? ORDER BY created_at DESC, id LIMIT ?',
            )
            .all(projectId, flags.limit ?? 50) as unknown as readonly JobRow[])
        : [];
      if (flags.json)
        emitJson({ version: 1, kind: 'local-render-jobs', projectId, jobs: page.map(snapshot) });
      else for (const row of page) emitJob(row, false);
      return 0;
    }
    const job = requireExistingJob(db, projectId, id!);
    if (action === '_run') {
      ensureJobsTable(db);
      return await runWorker(db, database, job, flags);
    }
    if (action === 'cancel') {
      ensureJobsTable(db);
      db.prepare(
        `
        UPDATE local_render_jobs SET
          cancellation_confirmed = CASE WHEN state = 'queued' THEN 1 ELSE cancellation_confirmed END,
          state = CASE state WHEN 'queued' THEN 'cancelled' ELSE 'cancelling' END,
          updated_at = ? WHERE id = ? AND project_id = ? AND state IN ('queued','running')
          AND publication_claimed = 0
      `,
      ).run(Date.now(), job.id, job.project_id);
    }
    if (action === 'wait') {
      const endAt = Date.now() + MAX_WAIT_MS;
      for (;;) {
        flags.machine?.signal.throwIfAborted();
        const current = requireExistingJob(db, projectId, job.id);
        const display = snapshot(current);
        if (!['queued', 'running', 'cancelling', 'publishing'].includes(display.state)) {
          emitJob(current, flags.json);
          return 0;
        }
        if (Date.now() >= endAt) {
          throw new CommandFailure(
            'JOB_WAIT_TIMEOUT',
            'The render job is still running. Query its status again.',
          );
        }
        await delay(HEARTBEAT_MS, undefined, {
          ...(flags.machine === undefined ? {} : { signal: flags.machine.signal }),
        });
      }
    }
    emitJob(requireExistingJob(db, projectId, job.id), flags.json);
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, 'job');
  } finally {
    db?.close();
  }
}

async function enqueueRender(
  db: DatabaseSync,
  database: string,
  projectId: string,
  flags: CliFlags,
): Promise<JobRow> {
  const key = flags.idempotencyKey;
  const userOutput = flags.output;
  const preset = (flags.preset ?? 'mp4').toLowerCase();
  if (
    key === undefined ||
    !ID.test(key) ||
    userOutput === undefined ||
    extname(userOutput).toLowerCase() !== '.mp4' ||
    !ID.test(preset) ||
    ['webm', 'prores'].includes(preset) ||
    !isValidRenderRange(flags.start, flags.end) ||
    flags.replace ||
    flags.apply
  )
    throw usageFailure(
      'Use job start --project <id> --output <file.mp4> --idempotency-key <key> [--start <seconds> --end <seconds>].',
    );
  if (resolveWindowsRenderRuntime(import.meta.url) === undefined)
    throw new CommandFailure(
      'ENCODER_UNAVAILABLE',
      'Local render jobs require the packaged renderer.',
    );
  let output: string;
  try {
    const path = resolve(userOutput);
    output = join(realpathSync(dirname(path)), basename(path));
  } catch {
    throw new CommandFailure('INVALID_OUTPUT', 'The output directory does not exist.');
  }
  const selectByKey = () =>
    db
      .prepare('SELECT * FROM local_render_jobs WHERE project_id = ? AND request_key = ?')
      .get(projectId, key) as unknown as JobRow | undefined;
  let row = hasJobsTable(db) ? selectByKey() : undefined;
  if (row === undefined) {
    const head = readSavedProjectHead(database, projectId);
    if (head === undefined)
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
    if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
      throw new CommandFailure('PROJECT_HEAD_STALE', 'The requested saved revision is stale.');
    ensureJobsTable(db);
    const id = randomUUID();
    const now = Date.now();
    db.prepare(
      `
      INSERT INTO local_render_jobs(id, project_id, request_key, revision, preset, output, range_start, range_end, state, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?
      WHERE EXISTS (SELECT 1 FROM project_heads WHERE project_id = ?)
      ON CONFLICT(project_id, request_key) DO NOTHING
    `,
    ).run(
      id,
      projectId,
      key,
      head.revision,
      preset,
      output,
      flags.start ?? null,
      flags.end ?? null,
      now,
      now,
      projectId,
    );
    row = selectByKey();
    if (row === undefined)
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  }
  if (
    row.output !== output ||
    row.preset !== preset ||
    (row.range_start ?? undefined) !== flags.start ||
    (row.range_end ?? undefined) !== flags.end ||
    (flags.expectedRevision !== undefined && flags.expectedRevision !== row.revision)
  )
    throw new CommandFailure(
      'REQUEST_CONFLICT',
      'This job key already names a different frozen render.',
    );
  if (row.state === 'queued' && snapshot(row).state !== 'interrupted') {
    try {
      const script = process.argv[1];
      if (script === undefined) throw new Error('Missing CLI entry script.');
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|_SECRET)$/iu.test(key)) delete env[key];
      }
      const child = spawn(
        process.execPath,
        [script, 'job', '_run', row.id, '--project', projectId, '--sqlite-path', database],
        { detached: true, windowsHide: true, stdio: 'ignore', shell: false, env },
      );
      await new Promise<void>((ready, fail) => {
        child.once('spawn', ready);
        child.once('error', fail);
      });
      child.unref();
    } catch {
      db.prepare(
        "UPDATE local_render_jobs SET state = 'failed', error_code = 'JOB_START_FAILED', updated_at = ? WHERE id = ? AND state = 'queued'",
      ).run(Date.now(), row.id);
      throw new CommandFailure(
        'JOB_START_FAILED',
        'The queued local render process could not start.',
      );
    }
  }
  return requireExistingJob(db, projectId, row.id);
}

async function runWorker(
  db: DatabaseSync,
  database: string,
  job: JobRow,
  flags: CliFlags,
): Promise<number> {
  const claimed = db
    .prepare(
      "UPDATE local_render_jobs SET state = 'running', updated_at = ?, worker_pid = ? WHERE project_id = ? AND id = ? AND state = 'queued'",
    )
    .run(Date.now(), process.pid, job.project_id, job.id);
  if (claimed.changes !== 1) return 0;

  const controller = new AbortController();
  const heartbeat = db.prepare(
    "UPDATE local_render_jobs SET updated_at = ? WHERE id = ? AND state = 'running'",
  );
  let requestedCancel = false;
  let controlFailure = false;
  const check = () => {
    try {
      if (heartbeat.run(Date.now(), job.id).changes !== 1) {
        requestedCancel = readJob(db, job.project_id, job.id)?.state === 'cancelling';
        controlFailure ||= !requestedCancel;
        controller.abort(
          controlFailure
            ? new CommandFailure('JOB_STATE_UNAVAILABLE', 'The render job state is unavailable.')
            : new CommandFailure('CANCELLED', 'The render was stopped before publication.'),
        );
      }
    } catch {
      controlFailure = true;
      controller.abort(
        new CommandFailure('JOB_STATE_UNAVAILABLE', 'The render job state is unavailable.'),
      );
    }
  };
  const claimPublication = () => {
    try {
      const claim = db
        .prepare(
          `
        UPDATE local_render_jobs SET publication_claimed = 1, updated_at = ?
        WHERE id = ? AND project_id = ? AND state = 'running' AND publication_claimed = 0
          AND EXISTS (SELECT 1 FROM project_heads WHERE project_id = ?)
      `,
        )
        .run(Date.now(), job.id, job.project_id, job.project_id);
      if (claim.changes === 1) return true;
      requestedCancel = readJob(db, job.project_id, job.id)?.state === 'cancelling';
      controlFailure ||= !requestedCancel;
    } catch {
      controlFailure = true;
    }
    return false;
  };
  const timer = setInterval(check, HEARTBEAT_MS);
  let result: unknown;
  let code = 1;
  try {
    check();
    code = await withStructuredCliOutput(
      {
        diagnostics: false,
        emit: (value) => {
          result = value;
        },
      },
      () =>
        handleRenderEncodeCommand([], {
          ...flags,
          sqlitePath: database,
          project: job.project_id,
          output: job.output,
          preset: job.preset,
          start: job.range_start ?? undefined,
          end: job.range_end ?? undefined,
          expectedRevision: job.revision,
          idempotencyKey: 'job-' + job.id,
          machine: { signal: controller.signal, claimPublication },
          json: true,
          replace: false,
          allowMissing: false,
          apply: false,
          concurrency: undefined,
          out: undefined,
        }),
    );
  } finally {
    clearInterval(timer);
  }
  const completed =
    code === 0 &&
    typeof result === 'object' &&
    result !== null &&
    'kind' in result &&
    result.kind === 'encoded';
  const rawCode =
    typeof result === 'object' && result !== null && 'code' in result ? result.code : undefined;
  const failureCode =
    typeof rawCode === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(rawCode)
      ? rawCode.toUpperCase()
      : 'ENCODE_FAILED';
  const confirmedCancellation =
    !controlFailure &&
    code !== 0 &&
    typeof result === 'object' &&
    result !== null &&
    'kind' in result &&
    result.kind === 'error' &&
    failureCode === 'CANCELLED';
  const state: State = completed ? 'succeeded' : 'failed';
  const reportedFailure =
    failureCode === 'RENDERER_CLEANUP_UNCONFIRMED'
      ? failureCode
      : controlFailure
        ? 'JOB_STATE_UNAVAILABLE'
        : failureCode;
  db.prepare(
    `
    UPDATE local_render_jobs SET
      state = CASE WHEN state = 'cancelling' AND ? = 1 THEN 'cancelled' ELSE ? END,
      cancellation_confirmed = CASE WHEN state = 'cancelling' AND ? = 1 THEN 1 ELSE 0 END,
      result_json = ?,
      error_code = CASE WHEN state = 'cancelling' AND ? = 1 THEN NULL ELSE ? END,
      updated_at = ?
    WHERE id = ? AND state IN ('running', 'cancelling')
  `,
  ).run(
    Number(confirmedCancellation),
    state,
    Number(confirmedCancellation),
    state === 'succeeded' ? JSON.stringify(result) : null,
    Number(confirmedCancellation),
    state === 'failed' ? reportedFailure : null,
    Date.now(),
    job.id,
  );
  return 0;
}
