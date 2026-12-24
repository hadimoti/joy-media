import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  isLocalProcessAlive,
  openProjectFolder,
  openProjectFolderDiscover,
  readSavedProjectHead,
  readSavedProjectHeadFromDatabase,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  spawnManagedTreeProcess,
  terminateProcessTree,
  terminateWorkerWithGrace,
} from '@joy-media/joy-agent-engine/node';
import { getDefaultSqlitePath } from '../utils/config.js';
import type { CliFlags } from '../cli.js';
import {
  emitStructuredCliValue,
  logError,
  logStep,
  logSuccess,
  printJson,
} from '../utils/logger.js';
import { locateFolderProject } from '../utils/project-folder-route.js';
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  ensureWalJournalModeIfNeeded,
  isSqliteBusyError,
  runWithSqliteBusyRetrySync,
} from '../utils/sqlite-busy-retry.js';
import {
  FILM_MASTER_PIXEL_CEILING,
  FilmRangeExceededError,
  planFilmProgramAndRange,
  type WorkprintQuality,
} from './film-render-compositor.js';
import { FilmAudioTimingUnsupportedError } from './film-render-audio-timing.js';
import { filmFileWitness, hashFilmFile, verifyQcEvidence } from './film-render-qc.js';
import {
  executeFilmRenderPipeline,
  privateFilmStage,
  removeOwnedStage,
  reclaimFilmOutputStage,
  type FilmOutputStage,
  FILM_COMPOSITOR_ID,
  type FilmRenderExecutionResult,
  type FilmWorkerJobSpec,
} from './film-render-worker.js';

export const WORKPRINT_IN_APP_STAGE_LIMIT_MS = 20_000;
export const WORKPRINT_CLI_STAGE_LIMIT_MS = 25_000;
export const MASTER_HARD_JOB_DEADLINE_MS = 600_000;
export const MAX_ACTIVE_MASTER_ENCODERS = 1;

export class FilmRenderCommandError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, exitCode = 1, details?: Record<string, unknown>) {
    super(message);
    this.name = 'FilmRenderCommandError';
    this.code = code;
    this.exitCode = exitCode;
    if (details !== undefined) this.details = details;
  }
}

function planFilmCommand(...args: Parameters<typeof planFilmProgramAndRange>) {
  try {
    return planFilmProgramAndRange(...args);
  } catch (error) {
    if (error instanceof FilmRangeExceededError)
      throw new FilmRenderCommandError(error.code, error.message);
    if (error instanceof FilmAudioTimingUnsupportedError)
      throw new FilmRenderCommandError(error.code, error.message, 1, { clipId: error.clipId });
    throw error;
  }
}

export interface WorkprintReceipt {
  readonly ok: true;
  readonly replayed: boolean;
  readonly jobId: string;
  readonly status: 'completed';
  readonly projectId: string;
  readonly revision: string;
  readonly preset: 'workprint';
  readonly outputPath: string;
  readonly workprintPath: string;
  readonly workprintSha256: string;
  readonly qcSha256: Readonly<Record<string, string>>;
  readonly sha256: string;
  readonly contactSheetPath: string;
  readonly seamFrames: FilmRenderExecutionResult['seamFrames'];
  readonly textCrops: readonly string[];
  readonly audioPeakDb: number;
  readonly proofFrame: FilmRenderExecutionResult['proofFrame'];
  readonly frameCount: number;
  readonly rate: string;
  readonly durationUs: number;
  readonly elapsedMs: number;
  readonly omittedSeams: FilmRenderExecutionResult['omittedSeams'];
  readonly dimensions: { readonly width: number; readonly height: number };
  readonly videoEndPtsUs: number;
  readonly audioChannels: number;
  readonly audioSampleRate: number;
  readonly avSyncOffsetUs: number | null;
  readonly primingCompensationUs: number;
  readonly avSyncWithinOneFrame: boolean;
  readonly compositor: string;
  readonly encoder: string;
  readonly maxQueueDepth: number;
  readonly excerptOnly: boolean;
  readonly coveredRangeUs: readonly [number, number];
  readonly programSeamInventory: FilmRenderExecutionResult['programSeamInventory'];
  readonly requestDigest: string;
  readonly partialFilePresent: false;
}

export interface MasterSubmitReceipt {
  readonly ok: boolean;
  readonly replayed: boolean;
  readonly jobId: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly projectId: string;
  readonly revision: string;
  readonly preset: 'master';
  readonly outputPath: string;
  readonly requestDigest: string;
  readonly deadlineMs: number;
  readonly partialFilePresent: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface MasterDeliveryReceipt {
  readonly ok: true;
  readonly replayed: boolean;
  readonly jobId: string;
  readonly status: 'completed';
  readonly projectId: string;
  readonly revision: string;
  readonly preset: 'master';
  readonly outputPath: string;
  readonly outputSha256: string;
  readonly outputFileIdentity: string;
  readonly sha256: string;
  readonly dimensions: { readonly width: number; readonly height: number };
  readonly frameCount: number;
  readonly rate: string;
  readonly durationUs: number;
  readonly videoEndPtsUs: number;
  readonly audioChannels: number;
  readonly audioSampleRate: number;
  readonly audioPeakDb: number;
  readonly avSyncOffsetUs: number | null;
  readonly primingCompensationUs: number;
  readonly avSyncWithinOneFrame: boolean;
  readonly samplePts: readonly number[];
  readonly coverage: {
    readonly coveredRangeUs: readonly [number, number];
    readonly totalFrames: number;
    readonly checkedFrameCount: number;
    readonly excerptOnly: boolean;
  };
  readonly checkedFrames: readonly string[];
  readonly qcSha256: Readonly<Record<string, string>>;
  readonly contactSheetPath: string;
  readonly seamFrames: FilmRenderExecutionResult['seamFrames'];
  readonly textCrops: readonly string[];
  readonly compositor: string;
  readonly encoder: string;
  readonly maxQueueDepth: number;
  readonly requestDigest: string;
  readonly elapsedMs: number;
}

function emitFilmJson(value: unknown): void {
  if (!emitStructuredCliValue(value)) printJson(value);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`)
    .join(',')}}`;
}

const FILM_TABLE_NAMES = [
  'film_render_receipts',
  'film_publication_witnesses',
  'film_output_stages',
  'film_stage_owners',
  'local_film_jobs',
] as const;

function openFilmSqlite(sqlitePath: string): DatabaseSync {
  mkdirSync(dirname(sqlitePath), { recursive: true });
  return runWithSqliteBusyRetrySync(() => {
    const db = new DatabaseSync(sqlitePath, { timeout: DEFAULT_SQLITE_BUSY_TIMEOUT_MS });
    try {
      db.exec(`PRAGMA busy_timeout = ${DEFAULT_SQLITE_BUSY_TIMEOUT_MS};`);
      ensureWalJournalModeIfNeeded(db);
      const existing = db
        .prepare(
          `SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (${FILM_TABLE_NAMES.map(() => '?').join(',')})`,
        )
        .get(...FILM_TABLE_NAMES) as { readonly count?: number } | undefined;
      if (Number(existing?.count ?? 0) < FILM_TABLE_NAMES.length) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS film_render_receipts (
            request_digest TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            revision TEXT NOT NULL,
            preset TEXT NOT NULL,
            receipt_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS film_publication_witnesses (
            job_id TEXT PRIMARY KEY,
            pending_path TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS film_output_stages (
            job_id TEXT NOT NULL,
            role TEXT NOT NULL,
            stage_json TEXT NOT NULL,
            PRIMARY KEY(job_id,role)
          );
          CREATE TABLE IF NOT EXISTS film_stage_owners (
            job_id TEXT PRIMARY KEY,
            stage_path TEXT NOT NULL,
            identity TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS local_film_jobs (
            job_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            revision TEXT NOT NULL,
            preset TEXT NOT NULL,
            idempotency_key TEXT,
            request_digest TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued','running','cancelling','succeeded','failed','cancelled')),
            spec_path TEXT NOT NULL,
            output_path TEXT NOT NULL,
            receipt_json TEXT,
            error_code TEXT,
            error_message TEXT,
            worker_pid INTEGER,
            worker_spawned_at_ms INTEGER,
            job_deadline_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
      }
      return db;
    } catch (error) {
      try {
        db.close();
      } catch {
        // ignore close cleanup errors
      }
      throw error;
    }
  });
}

function rethrowIfFilmSqliteBusy(error: unknown): never {
  if (isSqliteBusyError(error)) {
    throw new FilmRenderCommandError(
      'DATABASE_LOCKED',
      'SQLite catalog database is temporarily locked (SQLITE_BUSY). Retry shortly.',
      1,
      { retryable: true, sqliteCode: 'SQLITE_BUSY' },
    );
  }
  throw error;
}

function isReceiptOutputIntact(
  receipt: WorkprintReceipt | MasterDeliveryReceipt,
  expectedIdentity?: string,
): boolean {
  const mp4 = 'workprintPath' in receipt ? receipt.workprintPath : receipt.outputPath;
  const expectedSha = 'workprintSha256' in receipt ? receipt.workprintSha256 : receipt.outputSha256;
  try {
    const required = [
      receipt.contactSheetPath,
      ...receipt.seamFrames.map((s) => s.path),
      ...receipt.textCrops,
      ...('proofFrame' in receipt ? [receipt.proofFrame.path] : receipt.checkedFrames),
    ];
    if (
      expectedSha !== receipt.sha256 ||
      !verifyQcEvidence(receipt.qcSha256) ||
      required.some((path) => !Object.hasOwn(receipt.qcSha256, path))
    )
      return false;
    const actual = hashFilmFile(mp4);
    return (
      actual.sha256 === expectedSha &&
      (expectedIdentity === undefined || actual.identity === expectedIdentity)
    );
  } catch {
    return false;
  }
}

function readMasterReceipt(json: string | null): MasterDeliveryReceipt | null {
  const receipt = json === null ? null : (JSON.parse(json) as MasterDeliveryReceipt);
  if (receipt && !receipt.qcSha256) {
    throw new FilmRenderCommandError(
      'RENDER_LEGACY_RECEIPT_UNVERIFIED',
      'This older master receipt has no QC hashes. Its historical record is unchanged. Render again with a new idempotency key and a new output path to obtain a verified receipt.',
    );
  }
  return receipt;
}

function verifiedMaster(row: {
  receipt_json: string | null;
  job_id: string;
  output_path: string;
  request_digest: string;
}): MasterDeliveryReceipt {
  const receipt = readMasterReceipt(row.receipt_json);
  if (
    !receipt ||
    receipt.preset !== 'master' ||
    receipt.jobId !== row.job_id ||
    receipt.outputPath !== row.output_path ||
    receipt.requestDigest !== row.request_digest ||
    !isReceiptOutputIntact(receipt)
  ) {
    throw new FilmRenderCommandError(
      'RENDER_PUBLICATION_UNVERIFIED',
      'Master output or QC evidence is missing, changed, or lacks a verified digest.',
    );
  }
  return receipt;
}

// A running job with a receipt is prepared, not yet delivered. The receipt is
// durable before rename. Both normal completion and recovery hold BEGIN IMMEDIATE.
function completeMaster(db: DatabaseSync, receipt: MasterDeliveryReceipt): void {
  const json = JSON.stringify(receipt);
  const result = db
    .prepare(
      "UPDATE local_film_jobs SET status = 'succeeded', updated_at = ? WHERE job_id = ? AND status = 'running' AND receipt_json = ? AND revision = ? AND request_digest = ? AND output_path = ? AND project_id = ?",
    )
    .run(
      Date.now(),
      receipt.jobId,
      json,
      receipt.revision,
      receipt.requestDigest,
      receipt.outputPath,
      receipt.projectId,
    );
  if (!result.changes) throw new Error('PUBLICATION_FENCED');
  db.prepare(
    `INSERT OR REPLACE INTO film_render_receipts
     (request_digest, project_id, revision, preset, receipt_json, created_at)
     VALUES (?, ?, ?, 'master', ?, ?)`,
  ).run(receipt.requestDigest, receipt.projectId, receipt.revision, json, Date.now());
}

function masterStageCleanup(
  db: DatabaseSync,
  jobId: string,
  mode: 'discard' | 'preserve-qc' | 'empty-seal-only' = 'discard',
): () => void {
  const stage = privateFilmStage(jobId);
  const claim = db
    .prepare('SELECT identity FROM film_stage_owners WHERE job_id=? AND stage_path=?')
    .get(jobId, stage);
  const identity = claim?.identity;
  const outputs = db
    .prepare(
      `SELECT stage_json,output_path FROM film_output_stages JOIN local_film_jobs USING(job_id) WHERE job_id=?`,
    )
    .all(jobId);
  return () => {
    for (const entry of outputs) {
      try {
        const output = JSON.parse(String(entry.stage_json)) as FilmOutputStage;
        if (mode === 'empty-seal-only' && output.role !== 'seal') continue;
        reclaimFilmOutputStage(output, String(entry.output_path), mode === 'discard', stage);
      } catch {
        /* Corrupt ownership information is not authority to delete. */
      }
    }
    if (mode === 'empty-seal-only') return;
    if (/^film-[a-f0-9]{16}$/.test(jobId) && typeof identity === 'string')
      removeOwnedStage(stage, identity);
  };
}

const PREPARED_MASTER_TIMEOUT_MESSAGE =
  'Worker exceeded the prepared master deadline. Pending files were retained.';
const MASTER_RECOVERY_ROWS = `FROM local_film_jobs
  WHERE (status IN ('queued','running')
    OR (status='failed' AND error_code='RENDER_TIMEOUT' AND error_message=?
        AND receipt_json IS NOT NULL AND worker_pid IS NOT NULL))
  AND (? IS NULL OR job_id=?)`;

function beginMasterRecovery(db: DatabaseSync, jobId?: string): () => void {
  db.exec('BEGIN IMMEDIATE');
  const abandonedStages: (() => void)[] = [];
  // A PID may be missing or already reused. The deadline fences an
  // unprepared row without granting authority to kill or reclaim files.
  const now = Date.now();
  const pending = db
    .prepare(
      `SELECT job_id,status,receipt_json,output_path,worker_pid,job_deadline_at ${MASTER_RECOVERY_ROWS}`,
    )
    .all(PREPARED_MASTER_TIMEOUT_MESSAGE, jobId ?? null, jobId ?? null);
  for (const row of pending) {
    const ownerDead = typeof row.worker_pid === 'number' && !isLocalProcessAlive(row.worker_pid);
    if (row.status === 'failed') {
      // The previous deadline fence prevents publication. Only a confirmed
      // dead owner permits cleanup of its witnessed private stages.
      if (ownerDead) abandonedStages.push(masterStageCleanup(db, String(row.job_id)));
      continue;
    }
    const expired = Number(row.job_deadline_at) <= now;
    if (row.receipt_json === null) {
      // Re-read under BEGIN IMMEDIATE and fence the same dead process. An
      // inconclusive liveness check must never authorize cleanup.
      if (!ownerDead) {
        if (expired)
          db.prepare(
            `UPDATE local_film_jobs SET status='failed',error_code='RENDER_TIMEOUT',
          error_message='Master worker exceeded its deadline before preparing delivery.',updated_at=?
          WHERE job_id=? AND status=? AND receipt_json IS NULL AND job_deadline_at<=?`,
          ).run(now, row.job_id!, row.status!, now);
        continue;
      }
      const failed = db
        .prepare(
          `UPDATE local_film_jobs SET status='failed',error_code='WORKER_EXITED',
        error_message='Worker exited before preparing the master receipt.',updated_at=?
        WHERE job_id=? AND worker_pid=? AND status=? AND receipt_json IS NULL`,
        )
        .run(Date.now(), row.job_id!, row.worker_pid!, row.status!);
      if (failed.changes) abandonedStages.push(masterStageCleanup(db, String(row.job_id)));
      continue;
    }
    if (row.status !== 'running') continue;
    // During the gap between prepare and publication the staged file still
    // exists. Never infer success from a matching previous export in that gap.
    const witness = db
      .prepare('SELECT pending_path FROM film_publication_witnesses WHERE job_id=?')
      .get(row.job_id!);
    const staged =
      typeof witness?.pending_path === 'string'
        ? witness.pending_path
        : join(dirname(String(row.output_path)), `.joy-film-stage-${row.job_id}`, 'encoded.mp4');
    // A live PID does not prove that the original worker is still running.
    // After the deadline, fence the row without touching any of its files.
    // If the pending copy is gone, reconcile the destination below instead.
    const pendingExists = existsSync(staged);
    if (pendingExists && expired && !ownerDead) {
      db.prepare(
        `UPDATE local_film_jobs SET status='failed',error_code='RENDER_TIMEOUT',
        error_message=?,updated_at=?
        WHERE job_id=? AND status='running'
          AND receipt_json IS NOT NULL AND job_deadline_at<=?`,
      ).run(PREPARED_MASTER_TIMEOUT_MESSAGE, now, row.job_id!, now);
      continue;
    }
    const receipt = JSON.parse(String(row.receipt_json)) as MasterDeliveryReceipt;
    let present = false;
    if (pendingExists) {
      if (!ownerDead) continue;
      try {
        present = filmFileWitness(staged).identity === receipt.outputFileIdentity;
      } catch {
        /* Uncertain outcome. */
      }
    }
    if (present) {
      db.prepare(
        `UPDATE local_film_jobs SET status='failed',error_code='WORKER_EXITED',
        error_message='Worker exited before publishing the prepared master.',updated_at=? WHERE job_id=? AND status='running'`,
      ).run(Date.now(), row.job_id!);
      abandonedStages.push(masterStageCleanup(db, String(row.job_id)));
      continue;
    }
    // A missing pending copy does not prove the worker stopped. Even cleanup
    // that preserves QC removes owned private intermediates and media stages.
    abandonedStages.push(
      masterStageCleanup(db, String(row.job_id), ownerDead ? 'preserve-qc' : 'empty-seal-only'),
    );
    if (
      receipt.jobId === row.job_id &&
      receipt.outputPath === row.output_path &&
      receipt.preset === 'master' &&
      receipt.outputSha256 === receipt.sha256 &&
      typeof receipt.outputFileIdentity === 'string' &&
      isReceiptOutputIntact(receipt, receipt.outputFileIdentity)
    ) {
      completeMaster(db, receipt);
    } else {
      db.prepare(
        `UPDATE local_film_jobs SET status='failed', error_code='RENDER_PUBLICATION_UNVERIFIED',
        error_message=?, updated_at=? WHERE job_id=?`,
      ).run(
        ownerDead
          ? 'Prepared master no longer matches the output or QC evidence.'
          : 'Prepared master could not be verified. Staging files retained because the worker may still be running.',
        Date.now(),
        row.job_id!,
      );
    }
  }
  return () => {
    // Keep the pending copy as evidence of a pre-rename crash until failure is
    // durable. A failed COMMIT must leave this evidence for the next recovery.
    db.exec('COMMIT');
    for (const cleanup of abandonedStages) cleanup();
  };
}

function recoverMasterPublications(db: DatabaseSync, jobId?: string): void {
  if (
    !db
      .prepare(
        `SELECT status,worker_pid,job_deadline_at,receipt_json IS NOT NULL AS prepared ${MASTER_RECOVERY_ROWS}`,
      )
      .all(PREPARED_MASTER_TIMEOUT_MESSAGE, jobId ?? null, jobId ?? null)
      .some(
        (row) =>
          (typeof row.worker_pid === 'number' && !isLocalProcessAlive(row.worker_pid)) ||
          (row.status !== 'failed' &&
            (row.prepared === 1 || Number(row.job_deadline_at) <= Date.now())),
      )
  )
    return;
  const commitRecovery = beginMasterRecovery(db, jobId);
  commitRecovery();
}

async function loadSavedBundle(options: {
  readonly sqlitePath: string;
  readonly projectId?: string;
  readonly projectFolder?: string;
}): Promise<{
  readonly projectId: string;
  readonly revision: string;
  readonly bundle: ProjectDocumentBundle;
  readonly projectFolderRoot?: string;
}> {
  if (options.projectFolder !== undefined) {
    const opened = await openProjectFolderDiscover(resolve(options.projectFolder), 'read-only');
    if (!opened.ok) {
      throw new FilmRenderCommandError('PROJECT_OPEN_FAILED', opened.message, 1);
    }
    try {
      const targetId = options.projectId ?? opened.value.projectId;
      const folderHead = await withProjectFolderOperation(opened.value, targetId, false, (db) =>
        readSavedProjectHeadFromDatabase(db, targetId),
      );
      if (!folderHead.ok || folderHead.value === undefined) {
        throw new FilmRenderCommandError(
          'PROJECT_HEAD_NOT_FOUND',
          folderHead.ok ? `Project "${targetId}" not found.` : folderHead.message,
          1,
        );
      }
      return {
        projectId: folderHead.value.projectId,
        revision: folderHead.value.revision,
        bundle: folderHead.value.bundle,
        projectFolderRoot: opened.value.root,
      };
    } finally {
      await opened.value.close();
    }
  }

  if (options.projectId === undefined) {
    throw new FilmRenderCommandError('USAGE', 'Pass --project <id> or --project-folder <dir>.', 2);
  }
  const folderRoot = locateFolderProject(options.sqlitePath, options.projectId);
  if (folderRoot !== undefined) {
    const opened = await openProjectFolder(folderRoot, options.projectId, 'read-only');
    if (!opened.ok) {
      throw new FilmRenderCommandError('PROJECT_OPEN_FAILED', opened.message, 1);
    }
    try {
      const folderHead = await withProjectFolderOperation(
        opened.value,
        options.projectId,
        false,
        (db) => readSavedProjectHeadFromDatabase(db, options.projectId!),
      );
      if (!folderHead.ok || folderHead.value === undefined) {
        throw new FilmRenderCommandError(
          'PROJECT_HEAD_NOT_FOUND',
          folderHead.ok ? `Project "${options.projectId}" not found.` : folderHead.message,
          1,
        );
      }
      return {
        projectId: folderHead.value.projectId,
        revision: folderHead.value.revision,
        bundle: folderHead.value.bundle,
        projectFolderRoot: opened.value.root,
      };
    } finally {
      await opened.value.close();
    }
  }

  const head = readSavedProjectHead(options.sqlitePath, options.projectId);
  if (head === undefined) {
    throw new FilmRenderCommandError(
      'PROJECT_HEAD_NOT_FOUND',
      `Project "${options.projectId}" was not found.`,
      1,
    );
  }
  return {
    projectId: head.projectId,
    revision: head.revision,
    bundle: head.bundle,
  };
}

function buildArtifactDirAndPrefix(
  outputPath: string,
  digest: string,
): {
  readonly artifactsDir: string;
  readonly artifactPrefix: string;
} {
  const dir = dirname(outputPath);
  const short = digest.slice(0, 12);
  return {
    artifactsDir: join(dir, `.joy-qc-${short}`),
    artifactPrefix: '',
  };
}

function resolveCompiledWorkerJsUrl(): URL | undefined {
  try {
    const currentFile = fileURLToPath(import.meta.url);
    const dir = dirname(currentFile);
    const directWorkerJs = join(dir, 'film-render-worker.js');
    if (existsSync(directWorkerJs) && currentFile.endsWith('.js')) {
      return pathToFileURL(directWorkerJs);
    }
    const bundledWorkerJs = join(dir, 'commands', 'film-render-worker.js');
    if (existsSync(bundledWorkerJs) && currentFile.endsWith('.mjs')) {
      return pathToFileURL(bundledWorkerJs);
    }
    if (existsSync(directWorkerJs) && !currentFile.endsWith('.ts')) {
      return pathToFileURL(directWorkerJs);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveBackgroundCliInvocation(): { readonly execArgs: readonly string[] } {
  const currentFile = fileURLToPath(import.meta.url);
  const dir = dirname(currentFile);
  if (currentFile.endsWith('.mjs') && existsSync(currentFile)) {
    return { execArgs: [currentFile] };
  }
  const candidateDistBin = resolve(dir, '..', 'bin.js');
  if (existsSync(candidateDistBin) && currentFile.endsWith('.js')) {
    return { execArgs: [candidateDistBin] };
  }
  const pkgRootDistBin = resolve(dir, '../../dist/bin.js');
  if (existsSync(pkgRootDistBin)) {
    return { execArgs: [pkgRootDistBin] };
  }
  const pkgRootBundle = resolve(dir, '../../dist/joy-media-bundle.mjs');
  if (existsSync(pkgRootBundle)) {
    return { execArgs: [pkgRootBundle] };
  }
  const srcBin = resolve(dir, '../bin.ts');
  return { execArgs: ['--experimental-strip-types', srcBin] };
}

async function runSpecInTerminableWorker(
  spec: FilmWorkerJobSpec,
  abortSignal?: AbortSignal,
): Promise<FilmRenderExecutionResult> {
  if (abortSignal?.aborted === true) {
    throw new FilmRenderCommandError('RENDER_CANCELLED', 'Workprint render was cancelled.');
  }
  const workerUrl = resolveCompiledWorkerJsUrl();
  if (workerUrl === undefined) {
    return await executeFilmRenderPipeline(spec, {
      ...(abortSignal === undefined ? {} : { signal: abortSignal }),
    });
  }

  return await new Promise<FilmRenderExecutionResult>((resolveRun, rejectRun) => {
    let settleWorker!: () => void;
    let workerSettled = false;
    const markWorkerSettled = (): void => {
      if (workerSettled) return;
      workerSettled = true;
      settleWorker();
    };
    const workerSettlePromise = new Promise<void>((resolveSettle) => {
      settleWorker = resolveSettle;
    });

    // Whichever side transitions out of 0 first wins: publication (1) or cancellation (2).
    const publicationState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const worker = new Worker(workerUrl, { workerData: { ...spec, publicationState } });
    const trackedChildren: { readonly pid: number; readonly spawnedAtMs: number }[] = [];
    const trackedStageDirs = new Map<string, string>();
    const outputs = new Map<string, FilmOutputStage>();
    let settled = false;
    let cleaningUp = false;

    const removeTempArtifacts = (): void => {
      for (const stage of outputs.values())
        reclaimFilmOutputStage(
          stage,
          spec.outputPath,
          Atomics.load(publicationState, 0) !== 1,
          spec.stageDir,
        );
      for (const [dir, identity] of trackedStageDirs) removeOwnedStage(dir, identity);
    };

    const killAll = async (reasonError: Error): Promise<void> => {
      if (cleaningUp || settled) return;
      if (Atomics.compareExchange(publicationState, 0, 0, 2) !== 0) return;
      cleaningUp = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      try {
        worker.postMessage({ type: 'abort' });
      } catch {
        // ignore
      }
      await terminateWorkerWithGrace({
        worker,
        settlePromise: workerSettlePromise,
        graceMs: 500,
      });
      for (const child of trackedChildren) {
        await terminateProcessTree({
          pid: child.pid,
          spawnedAtMs: child.spawnedAtMs,
          graceMs: 100,
        });
      }
      removeTempArtifacts();
      if (!settled) {
        settled = true;
        rejectRun(reasonError);
      }
    };

    const timer = setTimeout(
      () => {
        void killAll(
          new FilmRenderCommandError('RENDER_TIMEOUT', 'Workprint render exceeded stage deadline.'),
        );
      },
      Math.max(1, spec.deadlineMs),
    );

    const onAbort = (): void => {
      void killAll(
        new FilmRenderCommandError('RENDER_CANCELLED', 'Workprint render was cancelled.'),
      );
    };
    if (abortSignal?.aborted === true) {
      onAbort();
      return;
    }
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    worker.on('message', (msg: unknown) => {
      if (msg === null || typeof msg !== 'object') return;
      const rec = msg as Record<string, unknown>;
      if (rec.type === 'output-stage') {
        const stage = rec.stage as FilmOutputStage;
        outputs.set(stage.dir, stage);
        return;
      }
      if (rec.type === 'stage-dir' && typeof rec.stageDir === 'string') {
        if (rec.stageDir === spec.stageDir && typeof rec.identity === 'string')
          trackedStageDirs.set(rec.stageDir, rec.identity);
        return;
      }
      if (rec.type === 'child-pid' && typeof rec.pid === 'number') {
        trackedChildren.push({
          pid: rec.pid,
          spawnedAtMs: typeof rec.spawnedAtMs === 'number' ? rec.spawnedAtMs : Date.now(),
        });
        return;
      }
      if (rec.type === 'completed') {
        markWorkerSettled();
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        void worker.terminate();
        if (!settled && !cleaningUp) {
          settled = true;
          resolveRun(rec.result as FilmRenderExecutionResult);
        } else if (cleaningUp) {
          removeTempArtifacts();
        }
        return;
      }
      if (rec.type === 'failed') {
        markWorkerSettled();
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        void worker.terminate();
        if (!settled && !cleaningUp) {
          settled = true;
          removeTempArtifacts();
          const code = typeof rec.code === 'string' ? rec.code : 'RENDER_FAILED';
          const message = typeof rec.message === 'string' ? rec.message : 'Worker render failed.';
          rejectRun(new FilmRenderCommandError(code, message));
        }
      }
    });

    worker.on('error', (err) => {
      markWorkerSettled();
      if (!settled && !cleaningUp) {
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        settled = true;
        removeTempArtifacts();
        rejectRun(new FilmRenderCommandError('RENDER_FAILED', err.message));
      }
    });

    worker.on('exit', (code) => {
      markWorkerSettled();
      if (!settled && !cleaningUp) {
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        settled = true;
        removeTempArtifacts();
        rejectRun(
          new FilmRenderCommandError(
            'RENDER_FAILED',
            `Render worker exited unexpectedly with code ${code}.`,
          ),
        );
      }
    });
  });
}

export async function runWorkprintRender(input: {
  readonly sqlitePath: string;
  readonly projectId?: string;
  readonly projectFolder?: string;
  readonly outputPath: string;
  readonly expectedRevision?: string;
  readonly quality?: WorkprintQuality;
  readonly startSec?: number;
  readonly endSec?: number;
  readonly width?: number;
  readonly height?: number;
  readonly rateSpec?: string;
  readonly proofFrameIndex?: number;
  readonly strictRange?: boolean;
  readonly stageLimitMs?: number;
  readonly remainingRunMs?: number;
  readonly abortSignal?: AbortSignal;
}): Promise<WorkprintReceipt> {
  const t0 = Date.now();
  const sqlitePath = resolve(input.sqlitePath);
  const outPath = resolve(input.outputPath);
  const loaded = await loadSavedBundle({
    sqlitePath,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.projectFolder === undefined ? {} : { projectFolder: input.projectFolder }),
  });

  if (input.expectedRevision !== undefined && loaded.revision !== input.expectedRevision) {
    throw new FilmRenderCommandError(
      'REVISION_CONFLICT',
      `Expected revision "${input.expectedRevision}", but current saved revision is "${loaded.revision}".`,
      1,
      { expectedRevision: input.expectedRevision, actualRevision: loaded.revision },
    );
  }

  const quality: WorkprintQuality = input.quality ?? 'standard';
  const plan = planFilmCommand(loaded.bundle, {
    preset: 'workprint',
    quality,
    ...(input.startSec === undefined ? {} : { startSec: input.startSec }),
    ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
    ...(input.width === undefined ? {} : { width: input.width }),
    ...(input.height === undefined ? {} : { height: input.height }),
    ...(input.rateSpec === undefined ? {} : { rateSpec: input.rateSpec }),
    ...(input.strictRange === undefined ? {} : { strictRange: input.strictRange }),
  });

  const proofIdx =
    input.proofFrameIndex !== undefined
      ? Math.max(0, Math.min(plan.frameCount - 1, input.proofFrameIndex))
      : Math.min(plan.frameCount - 1, Math.floor(plan.frameCount / 2));

  const requestDigest = createHash('sha256')
    .update(
      stableJson({
        projectId: loaded.projectId,
        revision: loaded.revision,
        preset: 'workprint',
        compositor: FILM_COMPOSITOR_ID,
        rangeStartUs: plan.rangeStartUs,
        rangeEndUs: plan.rangeEndUs,
        width: plan.dimensions.width,
        height: plan.dimensions.height,
        rate: plan.rateString,
        quality,
        proofFrameIndex: proofIdx,
        strictRange: input.strictRange === true,
        outputPath: outPath,
      }),
    )
    .digest('hex');

  const db = openFilmSqlite(sqlitePath);
  try {
    const cached = db
      .prepare('SELECT receipt_json FROM film_render_receipts WHERE request_digest = ?')
      .get(requestDigest) as { readonly receipt_json: string } | undefined;
    if (cached !== undefined) {
      const parsed = JSON.parse(cached.receipt_json) as WorkprintReceipt;
      if (isReceiptOutputIntact(parsed)) {
        return {
          ...parsed,
          replayed: true,
          elapsedMs: Math.max(1, Date.now() - t0),
        };
      }
    }
  } finally {
    db.close();
  }

  const defaultStageLimit =
    process.env.CI === 'true'
      ? Math.max(WORKPRINT_CLI_STAGE_LIMIT_MS, 60_000)
      : WORKPRINT_CLI_STAGE_LIMIT_MS;
  const stageLimit = input.stageLimitMs ?? defaultStageLimit;
  const deadlineMs =
    input.remainingRunMs === undefined
      ? stageLimit
      : Math.max(1, Math.min(stageLimit, input.remainingRunMs));

  const runId = `workprint-${randomUUID().slice(0, 12)}`;
  const { artifactsDir, artifactPrefix } = buildArtifactDirAndPrefix(outPath, requestDigest);
  const spec: FilmWorkerJobSpec = {
    runId,
    projectId: loaded.projectId,
    expectedRevision: loaded.revision,
    preset: 'workprint',
    quality,
    outputPath: outPath,
    stageDir: privateFilmStage(runId),
    artifactsDir,
    artifactPrefix,
    ...(loaded.projectFolderRoot === undefined
      ? {}
      : { projectFolderRoot: loaded.projectFolderRoot }),
    ...(input.startSec === undefined ? {} : { startSec: input.startSec }),
    ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
    width: plan.dimensions.width,
    height: plan.dimensions.height,
    rateSpec: plan.rateString,
    proofFrameIndex: proofIdx,
    ...(input.strictRange === undefined ? {} : { strictRange: input.strictRange }),
    deadlineMs,
    bundle: loaded.bundle,
  };

  let execResult: FilmRenderExecutionResult;
  try {
    execResult = await runSpecInTerminableWorker(spec, input.abortSignal);
  } catch (error) {
    if (error instanceof FilmRenderCommandError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    const explicitCode =
      error !== null &&
      typeof error === 'object' &&
      typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined;
    if (explicitCode === 'RENDER_TIMEOUT' || explicitCode === 'RENDER_CANCELLED') {
      throw new FilmRenderCommandError(explicitCode, msg, 1);
    }
    if (msg.includes('WORKPRINT_RANGE_EXCEEDED')) {
      throw new FilmRenderCommandError('WORKPRINT_RANGE_EXCEEDED', msg, 1);
    }
    throw new FilmRenderCommandError('RENDER_FAILED', msg, 1);
  }

  const receipt: WorkprintReceipt = {
    ok: true,
    replayed: false,
    jobId: `wp-${requestDigest.slice(0, 12)}`,
    status: 'completed',
    projectId: loaded.projectId,
    revision: loaded.revision,
    preset: 'workprint',
    outputPath: execResult.outputPath,
    workprintPath: execResult.outputPath,
    workprintSha256: execResult.sha256,
    qcSha256: execResult.qcSha256,
    sha256: execResult.sha256,
    contactSheetPath: execResult.contactSheetPath,
    seamFrames: execResult.seamFrames,
    textCrops: execResult.textCrops,
    audioPeakDb: execResult.audioPeakDb,
    proofFrame: execResult.proofFrame,
    frameCount: execResult.frameCount,
    rate: execResult.rate,
    durationUs: execResult.durationUs,
    elapsedMs: Math.max(1, Date.now() - t0),
    omittedSeams: execResult.omittedSeams,
    dimensions: execResult.dimensions,
    videoEndPtsUs: execResult.videoEndPtsUs,
    audioChannels: execResult.audioChannels,
    audioSampleRate: execResult.audioSampleRate,
    avSyncOffsetUs: execResult.avSyncOffsetUs,
    primingCompensationUs: execResult.primingCompensationUs,
    avSyncWithinOneFrame: execResult.avSyncWithinOneFrame,
    compositor: execResult.compositor,
    encoder: execResult.encoder,
    maxQueueDepth: execResult.maxQueueDepth,
    excerptOnly: execResult.excerptOnly,
    coveredRangeUs: execResult.coveredRangeUs,
    programSeamInventory: execResult.programSeamInventory,
    requestDigest,
    partialFilePresent: false,
  };

  const writeDb = openFilmSqlite(sqlitePath);
  try {
    writeDb
      .prepare(
        `INSERT OR REPLACE INTO film_render_receipts
         (request_digest, project_id, revision, preset, receipt_json, created_at)
         VALUES (?, ?, ?, 'workprint', ?, ?)`,
      )
      .run(requestDigest, loaded.projectId, loaded.revision, JSON.stringify(receipt), Date.now());
  } finally {
    writeDb.close();
  }

  return receipt;
}

export async function submitMasterRenderJob(input: {
  readonly sqlitePath: string;
  readonly projectId?: string;
  readonly projectFolder?: string;
  readonly outputPath: string;
  readonly expectedRevision?: string;
  readonly idempotencyKey?: string;
  readonly startSec?: number;
  readonly endSec?: number;
  readonly width?: number;
  readonly height?: number;
  readonly rateSpec?: string;
  readonly proofFrameIndex?: number;
  readonly remainingRunMs?: number;
}): Promise<MasterSubmitReceipt> {
  const sqlitePath = resolve(input.sqlitePath);
  const outPath = resolve(input.outputPath);
  const loaded = await loadSavedBundle({
    sqlitePath,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.projectFolder === undefined ? {} : { projectFolder: input.projectFolder }),
  });

  if (input.expectedRevision !== undefined && loaded.revision !== input.expectedRevision) {
    throw new FilmRenderCommandError(
      'REVISION_CONFLICT',
      `Expected revision "${input.expectedRevision}", but current saved revision is "${loaded.revision}".`,
      1,
      { expectedRevision: input.expectedRevision, actualRevision: loaded.revision },
    );
  }

  const plan = planFilmCommand(loaded.bundle, {
    preset: 'master',
    quality: 'high',
    ...(input.startSec === undefined ? {} : { startSec: input.startSec }),
    ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
    ...(input.width === undefined ? {} : { width: input.width }),
    ...(input.height === undefined ? {} : { height: input.height }),
    ...(input.rateSpec === undefined ? {} : { rateSpec: input.rateSpec }),
  });

  if (plan.dimensions.width * plan.dimensions.height > FILM_MASTER_PIXEL_CEILING) {
    throw new FilmRenderCommandError(
      'RENDER_PIXEL_CEILING_EXCEEDED',
      `Master dimensions ${plan.dimensions.width}x${plan.dimensions.height} exceed ${FILM_MASTER_PIXEL_CEILING} ceiling.`,
      2,
    );
  }

  const requestDigest = createHash('sha256')
    .update(
      stableJson({
        projectId: loaded.projectId,
        revision: loaded.revision,
        preset: 'master',
        compositor: FILM_COMPOSITOR_ID,
        rangeStartUs: plan.rangeStartUs,
        rangeEndUs: plan.rangeEndUs,
        width: plan.dimensions.width,
        height: plan.dimensions.height,
        rate: plan.rateString,
        quality: 'high',
        proofFrameIndex:
          input.proofFrameIndex ?? Math.min(plan.frameCount - 1, Math.floor(plan.frameCount / 2)),
        outputPath: outPath,
      }),
    )
    .digest('hex');

  const deadlineMs =
    input.remainingRunMs === undefined
      ? MASTER_HARD_JOB_DEADLINE_MS
      : Math.max(1_000, Math.min(MASTER_HARD_JOB_DEADLINE_MS, input.remainingRunMs));

  const preSpawn = (() => {
    try {
      return runWithSqliteBusyRetrySync(() => {
        const db = openFilmSqlite(sqlitePath);
        try {
          recoverMasterPublications(db);
          if (input.idempotencyKey !== undefined) {
            const existingByKey = db
              .prepare(
                'SELECT job_id, status, request_digest, output_path, error_code, error_message, receipt_json FROM local_film_jobs WHERE project_id = ? AND idempotency_key = ?',
              )
              .get(loaded.projectId, input.idempotencyKey) as
              | {
                  readonly job_id: string;
                  readonly status: string;
                  readonly request_digest: string;
                  readonly output_path: string;
                  readonly receipt_json: string | null;
                  readonly error_code: string | null;
                  readonly error_message: string | null;
                }
              | undefined;
            if (existingByKey !== undefined) {
              if (existingByKey.request_digest !== requestDigest) {
                if (existingByKey.status === 'succeeded')
                  readMasterReceipt(existingByKey.receipt_json);
                throw new FilmRenderCommandError(
                  'IDEMPOTENCY_CONFLICT',
                  `idempotencyKey "${input.idempotencyKey}" already exists with different arguments.`,
                  1,
                );
              }
              if (existingByKey.status === 'succeeded') verifiedMaster(existingByKey);
              const mappedStatus: MasterSubmitReceipt['status'] =
                existingByKey.status === 'succeeded'
                  ? 'completed'
                  : existingByKey.status === 'failed'
                    ? 'failed'
                    : existingByKey.status === 'cancelled' || existingByKey.status === 'cancelling'
                      ? 'cancelled'
                      : 'running';
              return {
                kind: 'replay' as const,
                receipt: {
                  ok: mappedStatus === 'completed' || mappedStatus === 'running',
                  replayed: true,
                  jobId: existingByKey.job_id,
                  status: mappedStatus,
                  projectId: loaded.projectId,
                  revision: loaded.revision,
                  preset: 'master' as const,
                  outputPath: existingByKey.output_path,
                  requestDigest,
                  deadlineMs,
                  partialFilePresent: false,
                  ...(existingByKey.error_code === null
                    ? {}
                    : { errorCode: existingByKey.error_code }),
                  ...(existingByKey.error_message === null
                    ? {}
                    : { errorMessage: existingByKey.error_message }),
                },
              };
            }
          }

          const cached = db
            .prepare('SELECT receipt_json FROM film_render_receipts WHERE request_digest = ?')
            .get(requestDigest) as { readonly receipt_json: string } | undefined;
          if (cached !== undefined) {
            const parsed = JSON.parse(cached.receipt_json) as MasterDeliveryReceipt;
            if (
              parsed.preset === 'master' &&
              parsed.requestDigest === requestDigest &&
              parsed.outputPath === outPath &&
              isReceiptOutputIntact(parsed)
            ) {
              return {
                kind: 'replay' as const,
                receipt: {
                  ok: true,
                  replayed: true,
                  jobId: parsed.jobId,
                  status: 'completed' as const,
                  projectId: loaded.projectId,
                  revision: loaded.revision,
                  preset: 'master' as const,
                  outputPath: parsed.outputPath,
                  requestDigest,
                  deadlineMs,
                  partialFilePresent: false,
                },
              };
            }
          }

          const jobId = `film-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
          const jobDir = join(dirname(sqlitePath), '.joy-film-jobs', jobId);
          mkdirSync(jobDir, { recursive: true });
          const specPath = join(jobDir, 'spec.json');
          const { artifactsDir, artifactPrefix } = buildArtifactDirAndPrefix(
            outPath,
            requestDigest,
          );
          const spec: FilmWorkerJobSpec & { readonly sqlitePath: string; readonly jobId: string } =
            {
              jobId,
              sqlitePath,
              runId: jobId,
              projectId: loaded.projectId,
              expectedRevision: loaded.revision,
              preset: 'master',
              quality: 'high',
              outputPath: outPath,
              stageDir: privateFilmStage(jobId),
              artifactsDir,
              artifactPrefix,
              ...(loaded.projectFolderRoot === undefined
                ? {}
                : { projectFolderRoot: loaded.projectFolderRoot }),
              ...(input.startSec === undefined ? {} : { startSec: input.startSec }),
              ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
              width: plan.dimensions.width,
              height: plan.dimensions.height,
              rateSpec: plan.rateString,
              ...(input.proofFrameIndex === undefined
                ? {}
                : { proofFrameIndex: input.proofFrameIndex }),
              deadlineMs,
              bundle: loaded.bundle,
            };
          writeFileSync(specPath, JSON.stringify(spec), 'utf8');

          const now = Date.now();
          db.prepare(
            `INSERT INTO local_film_jobs
           (job_id, project_id, revision, preset, idempotency_key, request_digest, status, spec_path, output_path, job_deadline_at, created_at, updated_at)
           VALUES (?, ?, ?, 'master', ?, ?, 'queued', ?, ?, ?, ?, ?)`,
          ).run(
            jobId,
            loaded.projectId,
            loaded.revision,
            input.idempotencyKey ?? null,
            requestDigest,
            specPath,
            outPath,
            now + deadlineMs,
            now,
            now,
          );
          return { kind: 'spawn' as const, jobId, specPath };
        } finally {
          db.close();
        }
      });
    } catch (error) {
      rethrowIfFilmSqliteBusy(error);
    }
  })();
  if (preSpawn.kind === 'replay') return preSpawn.receipt;

  // Spawn the worker AFTER releasing the SQLite handle so parent and worker never contend on startup.
  const { jobId, specPath } = preSpawn;
  const { execArgs } = resolveBackgroundCliInvocation();
  const managed = spawnManagedTreeProcess(
    process.execPath,
    [...execArgs, 'render', '_film-worker', '--spec', specPath, '--sqlite-path', sqlitePath],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    managed.child.once('spawn', resolveSpawn);
    managed.child.once('error', rejectSpawn);
  });
  managed.child.unref?.();

  if (managed.pid !== undefined) {
    try {
      runWithSqliteBusyRetrySync(() => {
        const db = openFilmSqlite(sqlitePath);
        try {
          db.prepare(
            "UPDATE local_film_jobs SET worker_pid = ?, worker_spawned_at_ms = ? WHERE job_id = ? AND status='queued' AND worker_pid IS NULL",
          ).run(managed.pid!, managed.spawnedAtMs, jobId);
        } finally {
          db.close();
        }
      });
    } catch (error) {
      // If the worker already claimed the row concurrently, SQLite busy here is non-fatal
      // because the worker records its own PID in the atomic claim UPDATE.
      if (!isSqliteBusyError(error)) throw error;
    }
  }

  return {
    ok: true,
    replayed: false,
    jobId,
    status: 'running',
    projectId: loaded.projectId,
    revision: loaded.revision,
    preset: 'master',
    outputPath: outPath,
    requestDigest,
    deadlineMs,
    partialFilePresent: false,
  };
}

export async function deliverOrStatusFilmJob(input: {
  readonly sqlitePath: string;
  readonly jobId: string;
  readonly deliver?: boolean;
  readonly cancel?: boolean;
  readonly maxWaitMs?: number;
  readonly expectedRevision?: string;
}): Promise<
  | MasterDeliveryReceipt
  | {
      readonly ok: true;
      readonly jobId: string;
      readonly status: string;
      readonly projectId: string;
      readonly revision: string;
      readonly outputPath: string;
      readonly partialFilePresent?: boolean;
      readonly errorCode?: string;
      readonly errorMessage?: string;
    }
> {
  const sqlitePath = resolve(input.sqlitePath);
  const readRow = () => {
    try {
      return runWithSqliteBusyRetrySync(() => {
        const db = openFilmSqlite(sqlitePath);
        try {
          recoverMasterPublications(db, input.jobId);
          return db.prepare('SELECT * FROM local_film_jobs WHERE job_id = ?').get(input.jobId) as
            | {
                readonly job_id: string;
                readonly project_id: string;
                readonly revision: string;
                readonly preset: string;
                readonly request_digest: string;
                readonly status: string;
                readonly spec_path: string;
                readonly output_path: string;
                readonly receipt_json: string | null;
                readonly error_code: string | null;
                readonly error_message: string | null;
                readonly worker_pid: number | null;
                readonly worker_spawned_at_ms: number | null;
                readonly job_deadline_at: number;
                readonly created_at: number;
                readonly updated_at: number;
              }
            | undefined;
        } finally {
          db.close();
        }
      });
    } catch (error) {
      rethrowIfFilmSqliteBusy(error);
    }
  };

  let row = readRow();
  if (row === undefined) {
    throw new FilmRenderCommandError(
      'JOB_NOT_FOUND',
      `Film render job "${input.jobId}" was not found.`,
      1,
    );
  }
  if (input.expectedRevision !== undefined && row.revision !== input.expectedRevision) {
    throw new FilmRenderCommandError(
      'REVISION_CONFLICT',
      `Job "${input.jobId}" belongs to revision "${row.revision}", expected "${input.expectedRevision}".`,
      1,
    );
  }

  if (input.cancel === true) {
    const db = openFilmSqlite(sqlitePath);
    let cancelled = false;
    let cleanup: () => void;
    try {
      const commitRecovery = beginMasterRecovery(db, row.job_id);
      cleanup = masterStageCleanup(db, row.job_id);
      cancelled =
        db
          .prepare(
            "UPDATE local_film_jobs SET status = 'cancelled', updated_at = ? WHERE job_id = ? AND status IN ('queued','running','cancelling')",
          )
          .run(Date.now(), row.job_id).changes === 1;
      commitRecovery();
    } finally {
      db.close();
    }
    if (!cancelled) return deliverOrStatusFilmJob({ ...input, cancel: false, deliver: false });
    if (
      typeof row.worker_pid === 'number' &&
      row.worker_pid !== process.pid &&
      row.worker_spawned_at_ms != null
    ) {
      await terminateProcessTree({
        pid: row.worker_pid,
        ...(row.worker_spawned_at_ms == null ? {} : { spawnedAtMs: row.worker_spawned_at_ms }),
        graceMs: 500,
      });
    }
    cleanup();
    return {
      ok: true,
      jobId: row.job_id,
      status: 'cancelled',
      projectId: row.project_id,
      revision: row.revision,
      outputPath: row.output_path,
      partialFilePresent: false,
    };
  }

  if (input.deliver !== true) {
    if (row.status === 'succeeded') return verifiedMaster(row);
    return {
      ok: true,
      jobId: row.job_id,
      status: row.status,
      projectId: row.project_id,
      revision: row.revision,
      outputPath: row.output_path,
      ...(row.error_code === null ? {} : { errorCode: row.error_code }),
      ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
    };
  }

  // One bounded host-side blocking wait up to min(remainingJobDeadlineMs, callerBudgetMs).
  const callerWaitMs = input.maxWaitMs ?? MASTER_HARD_JOB_DEADLINE_MS;
  const remainingJobMs = Math.max(1, row.job_deadline_at - Date.now());
  const stopAtMs = Date.now() + Math.min(remainingJobMs, callerWaitMs);

  while (true) {
    row = readRow();
    if (row === undefined) {
      throw new FilmRenderCommandError(
        'JOB_NOT_FOUND',
        `Film render job "${input.jobId}" disappeared.`,
        1,
      );
    }
    if (row.status === 'succeeded') return verifiedMaster(row);
    if (row.status === 'failed') {
      throw new FilmRenderCommandError(
        row.error_code ?? 'RENDER_FAILED',
        row.error_message ?? 'Master render failed.',
        1,
      );
    }
    if (row.status === 'cancelled') {
      throw new FilmRenderCommandError('JOB_CANCELED', 'Master render job was cancelled.', 1);
    }
    if (Date.now() >= row.job_deadline_at) {
      // Fence the worker before terminating it; a committed success always wins.
      const db = openFilmSqlite(sqlitePath);
      let cleanup: () => void;
      try {
        const commitRecovery = beginMasterRecovery(db, row.job_id);
        cleanup = masterStageCleanup(db, row.job_id);
        const fenced = db
          .prepare(
            "UPDATE local_film_jobs SET status = 'failed', error_code = 'RENDER_TIMEOUT', error_message = ?, updated_at = ? WHERE job_id = ? AND status IN ('queued','running','cancelling')",
          )
          .run('Master job exceeded 10-minute deadline.', Date.now(), row.job_id);
        commitRecovery();
        if (!fenced.changes) continue;
      } finally {
        db.close();
      }
      if (
        typeof row.worker_pid === 'number' &&
        row.worker_pid !== process.pid &&
        row.worker_spawned_at_ms != null
      ) {
        await terminateProcessTree({
          pid: row.worker_pid,
          ...(row.worker_spawned_at_ms == null ? {} : { spawnedAtMs: row.worker_spawned_at_ms }),
          graceMs: 500,
        });
      }
      cleanup();
      throw new FilmRenderCommandError('RENDER_TIMEOUT', 'Master job exceeded deadline.', 1);
    }
    if (Date.now() >= stopAtMs) {
      throw new FilmRenderCommandError(
        'JOB_WAIT_TIMEOUT',
        `Bounded wait expired while job "${row.job_id}" is still ${row.status}.`,
        1,
      );
    }
    // The next read reconciles dead workers and late commits under the same lock.
    await new Promise((r) => setTimeout(r, 35));
  }
}

export async function runFilmWorkerSubcommand(args: string[], flags: CliFlags): Promise<number> {
  const specIdx = args.indexOf('--spec');
  const specPath = flags.spec ?? (specIdx >= 0 ? args[specIdx + 1] : undefined);
  const sqliteIdx = args.indexOf('--sqlite-path');
  const sqlitePath = resolve(
    flags.sqlitePath ??
      (sqliteIdx >= 0 ? args[sqliteIdx + 1] : undefined) ??
      getDefaultSqlitePath({ provision: false }),
  );
  if (specPath === undefined || !existsSync(specPath)) return 2;

  const spec = JSON.parse(readFileSync(specPath, 'utf8')) as FilmWorkerJobSpec & {
    readonly jobId: string;
    readonly sqlitePath?: string;
  };
  const dbPath = resolve(spec.sqlitePath ?? sqlitePath);
  const t0 = Date.now();
  let renamed = false;
  let prepared = false;
  let absoluteDeadlineAt: number;

  // Enforce max 1 active master encoder atomically via SQLite BEGIN IMMEDIATE lock.
  while (true) {
    const db = openFilmSqlite(dbPath);
    try {
      let txCommitted = false;
      try {
        const commitRecovery = beginMasterRecovery(db);
        const self = db
          .prepare(
            'SELECT status, job_deadline_at, request_digest FROM local_film_jobs WHERE job_id = ?',
          )
          .get(spec.jobId) as
          | {
              readonly status: string;
              readonly job_deadline_at: number;
              readonly request_digest: string;
            }
          | undefined;
        if (self === undefined || self.status !== 'queued') {
          commitRecovery();
          txCommitted = true;
          return 0;
        }
        if (Date.now() >= self.job_deadline_at) {
          db.prepare(
            "UPDATE local_film_jobs SET status = 'failed', error_code = 'RENDER_TIMEOUT', error_message = 'Master job deadline expired while queued.', updated_at = ? WHERE job_id = ?",
          ).run(Date.now(), spec.jobId);
          commitRecovery();
          txCommitted = true;
          return 1;
        }

        // beginMasterRecovery owns all stale-worker transitions and cleanup.
        // If a worker exits after that check, the next poll reconciles it.
        const activeOther = db
          .prepare("SELECT 1 FROM local_film_jobs WHERE status = 'running' AND job_id != ? LIMIT 1")
          .get(spec.jobId);
        if (activeOther === undefined) {
          // A fast child can win this lock before the spawning parent writes
          // its PID. Record both owner and process start in the claim itself.
          const claimed = db
            .prepare(
              "UPDATE local_film_jobs SET status = 'running',worker_pid=?,worker_spawned_at_ms=?, updated_at = ? WHERE job_id = ? AND status = 'queued' AND (worker_pid IS NULL OR worker_pid=?)",
            )
            .run(
              process.pid,
              Math.floor(performance.timeOrigin),
              Date.now(),
              spec.jobId,
              process.pid,
            );
          commitRecovery();
          txCommitted = true;
          if (Number(claimed.changes ?? 0) === 0) {
            return 0;
          }
          absoluteDeadlineAt = self.job_deadline_at;
          break;
        }
        commitRecovery();
        txCommitted = true;
      } catch (txErr) {
        if (!txCommitted) {
          try {
            db.exec('ROLLBACK;');
          } catch {
            // ignore rollback error
          }
        }
        const errMsg = txErr instanceof Error ? txErr.message : String(txErr);
        if (!errMsg.includes('SQLITE_BUSY') && !errMsg.includes('database is locked')) {
          throw txErr;
        }
      }
    } finally {
      db.close();
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    try {
      const db = openFilmSqlite(dbPath);
      try {
        const row = db
          .prepare('SELECT status, job_deadline_at FROM local_film_jobs WHERE job_id = ?')
          .get(spec.jobId) as
          { readonly status: string; readonly job_deadline_at: number } | undefined;
        if (row === undefined || row.status === 'cancelled' || row.status === 'cancelling') {
          controller.abort();
        } else {
          db.prepare('UPDATE local_film_jobs SET updated_at = ? WHERE job_id = ?').run(
            Date.now(),
            spec.jobId,
          );
        }
      } finally {
        db.close();
      }
    } catch {
      // ignore transient sqlite poll error
    }
  }, 200);
  heartbeat.unref?.();

  try {
    await executeFilmRenderPipeline(spec, {
      signal: controller.signal,
      absoluteDeadlineAt,
      cleanupDeferred: () => prepared,
      onOutputStage: (stage) => {
        const db = openFilmSqlite(dbPath);
        try {
          const claim = db
            .prepare(
              `INSERT OR REPLACE INTO film_output_stages(job_id,role,stage_json)
            SELECT job_id,?,? FROM local_film_jobs WHERE job_id=? AND status='running' AND output_path=?`,
            )
            .run(
              stage.role === 'media' ? 'media:' + stage.dir : stage.role,
              JSON.stringify(stage),
              spec.jobId,
              spec.outputPath,
            );
          if (!claim.changes) throw new Error('PUBLICATION_FENCED');
        } finally {
          db.close();
        }
      },
      onStageDir: (dir, identity) => {
        if (dir !== spec.stageDir) return;
        const db = openFilmSqlite(dbPath);
        try {
          const claim = db
            .prepare(
              `INSERT INTO film_stage_owners (job_id, stage_path, identity)
            SELECT job_id, ?, ? FROM local_film_jobs WHERE job_id=? AND status='running' AND output_path=?`,
            )
            .run(dir, identity, spec.jobId, spec.outputPath);
          if (!claim.changes) throw new Error('PUBLICATION_FENCED');
        } finally {
          db.close();
        }
      },
      checkFence: () => {
        const db = openFilmSqlite(dbPath);
        try {
          const row = db
            .prepare(
              'SELECT status, revision, job_deadline_at FROM local_film_jobs WHERE job_id = ?',
            )
            .get(spec.jobId) as
            | {
                readonly status: string;
                readonly revision: string;
                readonly job_deadline_at: number;
              }
            | undefined;
          return (
            row !== undefined &&
            row.status === 'running' &&
            row.revision === spec.expectedRevision &&
            Date.now() < row.job_deadline_at
          );
        } finally {
          db.close();
        }
      },
      publish: (res, commit, pendingPath, pendingIdentity) => {
        // Serialize the final cancellation/deadline check, receipt writes and rename
        // against the parent's conditional cancellation and timeout updates.
        const db = openFilmSqlite(dbPath);
        try {
          db.exec('BEGIN IMMEDIATE');
          const row = db
            .prepare(
              'SELECT request_digest, status,revision,job_deadline_at FROM local_film_jobs WHERE job_id = ?',
            )
            .get(spec.jobId) as
            | {
                readonly request_digest: string;
                readonly status: string;
                readonly revision: string;
                readonly job_deadline_at: number;
              }
            | undefined;
          if (
            row === undefined ||
            row.status !== 'running' ||
            row.revision !== spec.expectedRevision
          ) {
            throw new Error('PUBLICATION_FENCED');
          }
          const requestDigest = row.request_digest;

          const deliveryReceipt: MasterDeliveryReceipt = {
            ok: true,
            replayed: false,
            jobId: spec.jobId,
            status: 'completed',
            projectId: res.projectId,
            revision: res.revision,
            preset: 'master',
            outputPath: res.outputPath,
            outputSha256: res.sha256,
            outputFileIdentity: pendingIdentity,
            sha256: res.sha256,
            dimensions: res.dimensions,
            frameCount: res.frameCount,
            rate: res.rate,
            durationUs: res.durationUs,
            videoEndPtsUs: res.videoEndPtsUs,
            audioChannels: res.audioChannels,
            audioSampleRate: res.audioSampleRate,
            audioPeakDb: res.audioPeakDb,
            avSyncOffsetUs: res.avSyncOffsetUs,
            primingCompensationUs: res.primingCompensationUs,
            avSyncWithinOneFrame: res.avSyncWithinOneFrame,
            samplePts: res.samplePts,
            coverage: {
              coveredRangeUs: res.coveredRangeUs,
              totalFrames: res.frameCount,
              checkedFrameCount: res.seamFrames.length,
              excerptOnly: res.excerptOnly,
            },
            checkedFrames: res.seamFrames.map((s) => s.path),
            qcSha256: res.qcSha256,
            contactSheetPath: res.contactSheetPath,
            seamFrames: res.seamFrames,
            textCrops: res.textCrops,
            compositor: res.compositor,
            encoder: res.encoder,
            maxQueueDepth: res.maxQueueDepth,
            requestDigest,
            elapsedMs: Math.max(1, Date.now() - t0),
          };

          db.prepare(
            'INSERT INTO film_publication_witnesses(job_id,pending_path) VALUES (?,?)',
          ).run(spec.jobId, pendingPath);
          db.prepare(
            "UPDATE local_film_jobs SET receipt_json = ?, updated_at = ? WHERE job_id = ? AND status = 'running'",
          ).run(JSON.stringify(deliveryReceipt), Date.now(), spec.jobId);
          db.exec('COMMIT');
          prepared = true;

          // A cancellation that acquired the lock after prepare fences this
          // conditional update. Only a verified, still-running job may rename.
          commit(() => {
            db.exec('BEGIN IMMEDIATE');
            completeMaster(db, deliveryReceipt);
            if (Date.now() >= row.job_deadline_at) throw new Error('RENDER_TIMEOUT');
          });
          renamed = true;
          db.exec('COMMIT');
          prepared = false;
        } finally {
          db.close();
        }
      },
    });
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const code = controller.signal.aborted
      ? 'JOB_CANCELED'
      : error instanceof FilmAudioTimingUnsupportedError
        ? error.code
        : (error as { code?: string } | null)?.code === 'RENDER_TIMEOUT' || msg.includes('TIMEOUT')
          ? 'RENDER_TIMEOUT'
          : 'RENDER_FAILED';
    const db = openFilmSqlite(dbPath);
    try {
      if (renamed) {
        // A failed COMMIT may be ambiguous. Leave the prepared record intact
        // if SQLite remains unavailable so the next status call can recover.
        recoverMasterPublications(db, spec.jobId);
        const row = db.prepare('SELECT status FROM local_film_jobs WHERE job_id=?').get(spec.jobId);
        return row?.status === 'succeeded' ? 0 : 1;
      }
      const failed = db
        .prepare(
          `UPDATE local_film_jobs
         SET status = CASE WHEN status IN ('cancelled','cancelling') THEN 'cancelled' ELSE 'failed' END,
             error_code = ?,
             error_message = ?,
             updated_at = ?
         WHERE job_id = ? AND status IN ('queued','running','cancelling')`,
        )
        .run(code, msg, Date.now(), spec.jobId);
      if (failed.changes) masterStageCleanup(db, spec.jobId)();
    } finally {
      db.close();
    }
    return 1;
  } finally {
    clearInterval(heartbeat);
    try {
      if (resolve(specPath) === join(dirname(dbPath), '.joy-film-jobs', spec.jobId, 'spec.json')) {
        rmSync(specPath, { force: true });
        rmdirSync(dirname(specPath));
      }
    } catch {
      // ignore
    }
  }
}

export async function handleRenderWorkprintCommand(
  args: string[],
  flags: CliFlags,
): Promise<number> {
  const json = flags.json === true;
  if (args.length > 0) {
    const msg = `Unexpected positional argument "${args[0]}" for render workprint.`;
    if (json) {
      emitFilmJson({
        ok: false,
        code: 'USAGE',
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    } else {
      logError(msg);
    }
    return 2;
  }
  const outRaw = flags.out ?? flags.output;
  if (!outRaw) {
    const msg = 'Use render workprint --project <id> --out <file.mp4>.';
    if (json) {
      emitFilmJson({
        ok: false,
        code: 'USAGE',
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    } else {
      logError(msg);
    }
    return 2;
  }

  const quality: WorkprintQuality =
    flags.quality === '960x540' || flags.quality === 'high' ? flags.quality : 'standard';
  const sqlitePath = resolve(
    flags.sqlitePath ??
      (flags.projectFolder !== undefined
        ? join(resolve(flags.projectFolder), '.joy-film-cache.sqlite')
        : getDefaultSqlitePath({ provision: false })),
  );
  try {
    const receipt = await runWorkprintRender({
      sqlitePath,
      ...(flags.project === undefined ? {} : { projectId: flags.project }),
      ...(flags.projectFolder === undefined ? {} : { projectFolder: flags.projectFolder }),
      outputPath: outRaw,
      ...(flags.expectedRevision === undefined ? {} : { expectedRevision: flags.expectedRevision }),
      quality,
      ...(flags.start === undefined ? {} : { startSec: flags.start }),
      ...(flags.end === undefined ? {} : { endSec: flags.end }),
      ...(flags.width === undefined ? {} : { width: flags.width }),
      ...(flags.height === undefined ? {} : { height: flags.height }),
      ...(flags.rate === undefined ? {} : { rateSpec: flags.rate }),
      ...(flags.proofFrame === undefined ? {} : { proofFrameIndex: flags.proofFrame }),
      ...(flags.strictRange === true ? { strictRange: true } : {}),
      ...(flags.budgetMs === undefined ? {} : { remainingRunMs: flags.budgetMs }),
    });
    if (json) {
      emitFilmJson({ ...receipt, networkRequestsAttempted: 0 });
    } else {
      logSuccess(`Rendered workprint MP4 to ${receipt.workprintPath}`);
      logStep('SHA-256', receipt.workprintSha256);
      logStep('Contact sheet', receipt.contactSheetPath);
    }
    return 0;
  } catch (error) {
    const err = error instanceof FilmRenderCommandError ? error : undefined;
    const msg = error instanceof Error ? error.message : String(error);
    const code = err?.code ?? 'RENDER_FAILED';
    if (json) {
      emitFilmJson({
        ok: false,
        code,
        errorCode: code,
        diagnostic: msg,
        partialFilePresent: false,
        ...(err?.details ?? {}),
        networkRequestsAttempted: 0,
      });
    } else {
      logError(`${code}: ${msg}`);
    }
    return err?.exitCode ?? 1;
  }
}

export async function handleRenderMasterCommand(args: string[], flags: CliFlags): Promise<number> {
  const json = flags.json === true;
  if (args.length > 0) {
    const msg = `Unexpected positional argument "${args[0]}" for render master.`;
    if (json) {
      emitFilmJson({
        ok: false,
        code: 'USAGE',
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    } else {
      logError(msg);
    }
    return 2;
  }
  const outRaw = flags.out ?? flags.output;
  if (!outRaw) {
    const msg = 'Use render master --project <id> --out <file.mp4>.';
    if (json) {
      emitFilmJson({
        ok: false,
        code: 'USAGE',
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    } else {
      logError(msg);
    }
    return 2;
  }
  const sqlitePath = resolve(
    flags.sqlitePath ??
      (flags.projectFolder !== undefined
        ? join(resolve(flags.projectFolder), '.joy-film-cache.sqlite')
        : getDefaultSqlitePath({ provision: false })),
  );
  try {
    const receipt = await submitMasterRenderJob({
      sqlitePath,
      ...(flags.project === undefined ? {} : { projectId: flags.project }),
      ...(flags.projectFolder === undefined ? {} : { projectFolder: flags.projectFolder }),
      outputPath: outRaw,
      ...(flags.expectedRevision === undefined ? {} : { expectedRevision: flags.expectedRevision }),
      ...(flags.idempotencyKey === undefined ? {} : { idempotencyKey: flags.idempotencyKey }),
      ...(flags.start === undefined ? {} : { startSec: flags.start }),
      ...(flags.end === undefined ? {} : { endSec: flags.end }),
      ...(flags.width === undefined ? {} : { width: flags.width }),
      ...(flags.height === undefined ? {} : { height: flags.height }),
      ...(flags.rate === undefined ? {} : { rateSpec: flags.rate }),
      ...(flags.proofFrame === undefined ? {} : { proofFrameIndex: flags.proofFrame }),
      ...(flags.budgetMs === undefined ? {} : { remainingRunMs: flags.budgetMs }),
    });
    if (json) {
      emitFilmJson({
        ...receipt,
        ...(receipt.errorCode === undefined ? {} : { code: receipt.errorCode }),
        ...(receipt.errorMessage === undefined ? {} : { diagnostic: receipt.errorMessage }),
        networkRequestsAttempted: 0,
      });
    } else if (receipt.ok) {
      logSuccess(`Submitted master render job ${receipt.jobId}`);
      logStep('Status', receipt.status);
    } else {
      logError(
        `${receipt.errorCode ?? receipt.status.toUpperCase()}: ${receipt.errorMessage ?? `Master render job ${receipt.jobId} is ${receipt.status}.`}`,
      );
    }
    return receipt.ok ? 0 : 1;
  } catch (error) {
    const err = error instanceof FilmRenderCommandError ? error : undefined;
    const msg = error instanceof Error ? error.message : String(error);
    const code = err?.code ?? 'RENDER_FAILED';
    if (json) {
      emitFilmJson({
        ok: false,
        code,
        errorCode: code,
        diagnostic: msg,
        ...(err?.details ?? {}),
        networkRequestsAttempted: 0,
      });
    } else {
      logError(`${code}: ${msg}`);
    }
    return err?.exitCode ?? 1;
  }
}

export async function handleRenderStatusCommand(args: string[], flags: CliFlags): Promise<number> {
  const json = flags.json === true;
  const jobId = flags.job ?? args[0];
  if (!jobId) {
    const msg = 'Use render status --job <jobId> [--deliver] [--max-wait-ms <ms>].';
    if (json) {
      emitFilmJson({
        ok: false,
        code: 'USAGE',
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    } else {
      logError(msg);
    }
    return 2;
  }
  const sqlitePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  try {
    const res = await deliverOrStatusFilmJob({
      sqlitePath,
      jobId,
      deliver: flags.deliver === true,
      cancel: flags.cancel === true,
      ...(flags.maxWaitMs === undefined ? {} : { maxWaitMs: flags.maxWaitMs }),
      ...(flags.expectedRevision === undefined ? {} : { expectedRevision: flags.expectedRevision }),
    });
    if (json) {
      emitFilmJson({ ...res, networkRequestsAttempted: 0 });
    } else {
      logSuccess(`Job ${res.jobId}: ${res.status}`);
      logStep('Output', res.outputPath);
    }
    return 0;
  } catch (error) {
    const err = error instanceof FilmRenderCommandError ? error : undefined;
    const msg = error instanceof Error ? error.message : String(error);
    const code = err?.code ?? 'JOB_STATUS_FAILED';
    if (json) {
      emitFilmJson({
        ok: false,
        code,
        errorCode: code,
        diagnostic: msg,
        ...(err?.details ?? {}),
        networkRequestsAttempted: 0,
      });
    } else {
      logError(`${code}: ${msg}`);
    }
    return err?.exitCode ?? 1;
  }
}
