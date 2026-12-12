import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  FILM_MASTER_PIXEL_CEILING,
  FilmRangeExceededError,
  planFilmProgramAndRange,
  type WorkprintQuality,
} from './film-render-compositor.js';
import { sha256HexFileBuffer } from './film-render-qc.js';
import {
  executeFilmRenderPipeline,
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

function openFilmSqlite(sqlitePath: string): DatabaseSync {
  mkdirSync(dirname(sqlitePath), { recursive: true });
  const db = new DatabaseSync(sqlitePath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS film_render_receipts (
      request_digest TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      preset TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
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
  return db;
}

function isReceiptOutputIntact(receipt: WorkprintReceipt | MasterDeliveryReceipt): boolean {
  const mp4 = 'workprintPath' in receipt ? receipt.workprintPath : receipt.outputPath;
  const expectedSha = 'workprintSha256' in receipt ? receipt.workprintSha256 : receipt.outputSha256;
  if (!existsSync(mp4) || !existsSync(receipt.contactSheetPath)) return false;
  for (const s of receipt.seamFrames) {
    if (!existsSync(s.path)) return false;
  }
  for (const c of receipt.textCrops) {
    if (!existsSync(c)) return false;
  }
  try {
    const actualSha = sha256HexFileBuffer(readFileSync(mp4));
    return actualSha === expectedSha;
  } catch {
    return false;
  }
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

    const worker = new Worker(workerUrl, { workerData: spec });
    const trackedChildren: { readonly pid: number; readonly spawnedAtMs: number }[] = [];
    const trackedStageDirs = new Set<string>();
    if (spec.stageDir !== undefined) {
      trackedStageDirs.add(spec.stageDir);
    }
    let settled = false;
    let cleaningUp = false;

    const removeTempArtifacts = (): void => {
      try {
        rmSync(spec.outputPath, { force: true, maxRetries: 5, retryDelay: 40 });
      } catch {
        // ignore
      }
      try {
        rmSync(spec.artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
      } catch {
        // ignore
      }
      for (const dir of trackedStageDirs) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
        } catch {
          // ignore
        }
      }
    };

    const killAll = async (reasonError: Error): Promise<void> => {
      if (cleaningUp || settled) return;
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
      if (rec.type === 'stage-dir' && typeof rec.stageDir === 'string') {
        trackedStageDirs.add(rec.stageDir);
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
  let plan;
  try {
    plan = planFilmProgramAndRange(loaded.bundle, {
      preset: 'workprint',
      quality,
      ...(input.startSec === undefined ? {} : { startSec: input.startSec }),
      ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
      ...(input.width === undefined ? {} : { width: input.width }),
      ...(input.height === undefined ? {} : { height: input.height }),
      ...(input.rateSpec === undefined ? {} : { rateSpec: input.rateSpec }),
      ...(input.strictRange === undefined ? {} : { strictRange: input.strictRange }),
    });
  } catch (error) {
    if (error instanceof FilmRangeExceededError) {
      throw new FilmRenderCommandError('WORKPRINT_RANGE_EXCEEDED', error.message, 1);
    }
    throw error;
  }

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
    stageDir: join(dirname(outPath), `.joy-film-stage-${runId}`),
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

  const plan = planFilmProgramAndRange(loaded.bundle, {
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

  const db = openFilmSqlite(sqlitePath);
  try {
    if (input.idempotencyKey !== undefined) {
      const existingByKey = db
        .prepare(
          'SELECT job_id, status, request_digest, output_path, error_code, error_message FROM local_film_jobs WHERE project_id = ? AND idempotency_key = ?',
        )
        .get(loaded.projectId, input.idempotencyKey) as
        | {
            readonly job_id: string;
            readonly status: string;
            readonly request_digest: string;
            readonly output_path: string;
            readonly error_code: string | null;
            readonly error_message: string | null;
          }
        | undefined;
      if (existingByKey !== undefined) {
        if (existingByKey.request_digest !== requestDigest) {
          throw new FilmRenderCommandError(
            'IDEMPOTENCY_CONFLICT',
            `idempotencyKey "${input.idempotencyKey}" already exists with different arguments.`,
            1,
          );
        }
        const mappedStatus: MasterSubmitReceipt['status'] =
          existingByKey.status === 'succeeded'
            ? 'completed'
            : existingByKey.status === 'failed'
              ? 'failed'
              : existingByKey.status === 'cancelled' || existingByKey.status === 'cancelling'
                ? 'cancelled'
                : 'running';
        return {
          ok: mappedStatus === 'completed' || mappedStatus === 'running',
          replayed: true,
          jobId: existingByKey.job_id,
          status: mappedStatus,
          projectId: loaded.projectId,
          revision: loaded.revision,
          preset: 'master',
          outputPath: existingByKey.output_path,
          requestDigest,
          deadlineMs,
          partialFilePresent: existsSync(existingByKey.output_path),
          ...(existingByKey.error_code === null ? {} : { errorCode: existingByKey.error_code }),
          ...(existingByKey.error_message === null
            ? {}
            : { errorMessage: existingByKey.error_message }),
        };
      }
    }

    const cached = db
      .prepare('SELECT receipt_json FROM film_render_receipts WHERE request_digest = ?')
      .get(requestDigest) as { readonly receipt_json: string } | undefined;
    if (cached !== undefined) {
      const parsed = JSON.parse(cached.receipt_json) as MasterDeliveryReceipt;
      if (isReceiptOutputIntact(parsed)) {
        return {
          ok: true,
          replayed: true,
          jobId: parsed.jobId,
          status: 'completed',
          projectId: loaded.projectId,
          revision: loaded.revision,
          preset: 'master',
          outputPath: parsed.outputPath,
          requestDigest,
          deadlineMs,
          partialFilePresent: false,
        };
      }
    }

    const jobId = `film-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const jobDir = join(dirname(sqlitePath), '.joy-film-jobs', jobId);
    mkdirSync(jobDir, { recursive: true });
    const specPath = join(jobDir, 'spec.json');
    const { artifactsDir, artifactPrefix } = buildArtifactDirAndPrefix(outPath, requestDigest);
    const spec: FilmWorkerJobSpec & { readonly sqlitePath: string; readonly jobId: string } = {
      jobId,
      sqlitePath,
      runId: jobId,
      projectId: loaded.projectId,
      expectedRevision: loaded.revision,
      preset: 'master',
      quality: 'high',
      outputPath: outPath,
      stageDir: join(dirname(outPath), `.joy-film-stage-${jobId}`),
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
      ...(input.proofFrameIndex === undefined ? {} : { proofFrameIndex: input.proofFrameIndex }),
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
      db.prepare(
        'UPDATE local_film_jobs SET worker_pid = ?, worker_spawned_at_ms = ? WHERE job_id = ?',
      ).run(managed.pid, managed.spawnedAtMs, jobId);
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
  } finally {
    db.close();
  }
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
    const db = openFilmSqlite(sqlitePath);
    try {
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
    try {
      db.prepare(
        "UPDATE local_film_jobs SET status = 'cancelled', updated_at = ? WHERE job_id = ? AND status IN ('queued','running','cancelling')",
      ).run(Date.now(), row.job_id);
    } finally {
      db.close();
    }
    if (typeof row.worker_pid === 'number') {
      await terminateProcessTree({
        pid: row.worker_pid,
        ...(row.worker_spawned_at_ms == null ? {} : { spawnedAtMs: row.worker_spawned_at_ms }),
        graceMs: 500,
      });
    }
    rmSync(row.output_path, { force: true, maxRetries: 5, retryDelay: 40 });
    rmSync(join(dirname(row.output_path), `.joy-film-stage-${row.job_id}`), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 40,
    });
    return {
      ok: true,
      jobId: row.job_id,
      status: 'cancelled',
      projectId: row.project_id,
      revision: row.revision,
      outputPath: row.output_path,
      partialFilePresent: existsSync(row.output_path),
    };
  }

  if (input.deliver !== true) {
    if (row.status === 'succeeded' && row.receipt_json !== null) {
      return JSON.parse(row.receipt_json) as MasterDeliveryReceipt;
    }
    return {
      ok: true,
      jobId: row.job_id,
      status: row.status === 'succeeded' ? 'completed' : row.status,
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
    if (row.status === 'succeeded' && row.receipt_json !== null) {
      return JSON.parse(row.receipt_json) as MasterDeliveryReceipt;
    }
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
      if (typeof row.worker_pid === 'number') {
        await terminateProcessTree({
          pid: row.worker_pid,
          ...(row.worker_spawned_at_ms == null ? {} : { spawnedAtMs: row.worker_spawned_at_ms }),
          graceMs: 500,
        });
      }
      rmSync(row.output_path, { force: true, maxRetries: 5, retryDelay: 40 });
      rmSync(join(dirname(row.output_path), `.joy-film-stage-${row.job_id}`), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 40,
      });
      const db = openFilmSqlite(sqlitePath);
      try {
        db.prepare(
          "UPDATE local_film_jobs SET status = 'failed', error_code = 'RENDER_TIMEOUT', error_message = ?, updated_at = ? WHERE job_id = ?",
        ).run('Master job exceeded 10-minute deadline.', Date.now(), row.job_id);
      } finally {
        db.close();
      }
      throw new FilmRenderCommandError('RENDER_TIMEOUT', 'Master job exceeded deadline.', 1);
    }
    if (Date.now() >= stopAtMs) {
      throw new FilmRenderCommandError(
        'JOB_WAIT_TIMEOUT',
        `Bounded wait expired while job "${row.job_id}" is still ${row.status}.`,
        1,
      );
    }
    if (
      (row.status === 'queued' || row.status === 'running') &&
      typeof row.worker_pid === 'number' &&
      !isLocalProcessAlive(row.worker_pid)
    ) {
      // Wait one brief tick in case DB commit landed concurrently with process exit.
      await new Promise((r) => setTimeout(r, 40));
      const recheck = readRow();
      if (
        recheck &&
        (recheck.status === 'succeeded' ||
          recheck.status === 'failed' ||
          recheck.status === 'cancelled')
      ) {
        continue;
      }
      rmSync(row.output_path, { force: true });
      throw new FilmRenderCommandError(
        'RENDER_FAILED',
        `Master worker process exited before publishing receipt for job "${row.job_id}".`,
        1,
      );
    }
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

  // Enforce max 1 active master encoder atomically via SQLite BEGIN IMMEDIATE lock.
  while (true) {
    const db = openFilmSqlite(dbPath);
    try {
      let txCommitted = false;
      try {
        db.exec('BEGIN IMMEDIATE;');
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
        if (self === undefined || self.status === 'cancelled' || self.status === 'cancelling') {
          db.exec('COMMIT;');
          txCommitted = true;
          return 0;
        }
        if (Date.now() >= self.job_deadline_at) {
          db.prepare(
            "UPDATE local_film_jobs SET status = 'failed', error_code = 'RENDER_TIMEOUT', error_message = 'Master job deadline expired while queued.', updated_at = ? WHERE job_id = ?",
          ).run(Date.now(), spec.jobId);
          db.exec('COMMIT;');
          txCommitted = true;
          return 1;
        }

        const activeOther = db
          .prepare(
            "SELECT job_id, worker_pid FROM local_film_jobs WHERE status = 'running' AND job_id != ?",
          )
          .all(spec.jobId) as unknown as ReadonlyArray<{
          readonly job_id: string;
          readonly worker_pid: number | null;
        }>;
        const liveOther = activeOther.find(
          (other) => typeof other.worker_pid === 'number' && isLocalProcessAlive(other.worker_pid),
        );
        if (liveOther === undefined) {
          // Reclaim any dead stale running rows so queue never permanently deadlocks.
          for (const stale of activeOther) {
            db.prepare(
              "UPDATE local_film_jobs SET status = 'failed', error_code = 'WORKER_EXITED', updated_at = ? WHERE job_id = ? AND status = 'running'",
            ).run(Date.now(), stale.job_id);
          }
          const claimed = db
            .prepare(
              "UPDATE local_film_jobs SET status = 'running', updated_at = ? WHERE job_id = ? AND status = 'queued'",
            )
            .run(Date.now(), spec.jobId);
          db.exec('COMMIT;');
          txCommitted = true;
          if (Number(claimed.changes ?? 0) === 0) {
            return 0;
          }
          break;
        }
        db.exec('COMMIT;');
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
        if (
          row === undefined ||
          row.status === 'cancelled' ||
          row.status === 'cancelling' ||
          Date.now() >= row.job_deadline_at
        ) {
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
    const res = await executeFilmRenderPipeline(spec, {
      signal: controller.signal,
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
    });

    const db = openFilmSqlite(dbPath);
    let requestDigest = '';
    try {
      const row = db
        .prepare('SELECT request_digest, status FROM local_film_jobs WHERE job_id = ?')
        .get(spec.jobId) as
        { readonly request_digest: string; readonly status: string } | undefined;
      if (row === undefined || row.status !== 'running') {
        rmSync(res.outputPath, { force: true });
        return 1;
      }
      requestDigest = row.request_digest;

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
        "UPDATE local_film_jobs SET status = 'succeeded', receipt_json = ?, updated_at = ? WHERE job_id = ? AND status = 'running'",
      ).run(JSON.stringify(deliveryReceipt), Date.now(), spec.jobId);
      db.prepare(
        `INSERT OR REPLACE INTO film_render_receipts
         (request_digest, project_id, revision, preset, receipt_json, created_at)
         VALUES (?, ?, ?, 'master', ?, ?)`,
      ).run(
        requestDigest,
        res.projectId,
        res.revision,
        JSON.stringify(deliveryReceipt),
        Date.now(),
      );
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    rmSync(spec.outputPath, { force: true });
    const msg = error instanceof Error ? error.message : String(error);
    const code = controller.signal.aborted
      ? 'JOB_CANCELED'
      : msg.includes('TIMEOUT')
        ? 'RENDER_TIMEOUT'
        : 'RENDER_FAILED';
    const db = openFilmSqlite(dbPath);
    try {
      db.prepare(
        `UPDATE local_film_jobs
         SET status = CASE WHEN status IN ('cancelled','cancelling') THEN 'cancelled' ELSE 'failed' END,
             error_code = ?,
             error_message = ?,
             updated_at = ?
         WHERE job_id = ?`,
      ).run(code, msg, Date.now(), spec.jobId);
    } finally {
      db.close();
    }
    return 1;
  } finally {
    clearInterval(heartbeat);
    try {
      rmSync(dirname(specPath), { recursive: true, force: true });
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
        partialFilePresent: existsSync(resolve(outRaw)),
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
