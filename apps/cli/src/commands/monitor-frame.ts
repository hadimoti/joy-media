import { createHash } from 'node:crypto';
import { linkSync, rmSync } from 'node:fs';
import { lstat, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { logError, logSuccess, printJson } from '../utils/logger.js';
import { MAX_PNG_INPUT_BYTES, probePng } from './probe-png.js';
import { resolveWindowsRenderRuntime } from '../utils/windows-render-runtime.js';
import { runHeadlessRenderer } from './render-encode.js';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_RECEIPT_BYTES = 8192;
const MAX_FRAME_BYTES = MAX_PNG_INPUT_BYTES;
const MAX_FRAME_PIXELS = 1920 * 1080;

interface SampleReceipt {
  readonly version: 1;
  readonly kind: 'sampled-frame';
  readonly projectId: string;
  readonly revision: string;
  readonly timeUs: number;
  readonly bytes: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
}

class MonitorFrameError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
    readonly currentRevision?: string,
  ) {
    super(message);
  }
}

export async function handleMonitorFrameCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
    const receipt = await sampleFrame(args, flags);
    if (flags.json) printJson(receipt);
    else
      logSuccess(
        `Sampled ${receipt.width}×${receipt.height} at ${receipt.timeUs / 1_000_000}s to ${flags.output}.`,
      );
    return 0;
  } catch (error) {
    if (flags.machine?.signal.aborted === true) throw flags.machine.signal.reason;
    const failure =
      error instanceof MonitorFrameError
        ? error
        : new MonitorFrameError('frame_failed', 'The timeline frame could not be sampled.');
    if (flags.json)
      printJson({
        version: 1,
        kind: 'error',
        code: failure.code,
        message: failure.message,
        ...(failure.currentRevision === undefined
          ? {}
          : { currentRevision: failure.currentRevision }),
      });
    else logError(failure.message);
    return failure.exitCode;
  }
}

async function sampleFrame(
  args: string[],
  flags: CliFlags,
): Promise<SampleReceipt & { readonly output: string }> {
  const signal = flags.machine?.signal;
  signal?.throwIfAborted();
  if (
    args.length !== 1 ||
    args[0] !== 'frame' ||
    flags.project === undefined ||
    !PROJECT_ID.test(flags.project) ||
    flags.start === undefined ||
    !Number.isFinite(flags.start) ||
    flags.start < 0 ||
    flags.output === undefined ||
    extname(flags.output).toLowerCase() !== '.png' ||
    flags.replace ||
    flags.apply ||
    flags.preset !== undefined ||
    flags.concurrency !== undefined ||
    flags.allowMissing
  )
    throw new MonitorFrameError(
      'usage',
      'Use monitor frame --project <id> --start <seconds> --output <new.png>.',
      2,
    );

  const databasePath = await realpath(
    flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }),
  ).catch(() => {
    throw new MonitorFrameError('project_missing', 'The saved local project could not be found.');
  });
  const head = readSavedProjectHead(databasePath, flags.project);
  if (head === undefined)
    throw new MonitorFrameError('project_missing', 'The saved local project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw new MonitorFrameError(
      'project_head_stale',
      'The saved project changed; choose its current revision.',
      1,
      head.revision,
    );
  const root = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  if (root === undefined)
    throw new MonitorFrameError('composition_missing', 'The saved composition was not found.');
  const timeUs = Math.round(flags.start * 1_000_000);
  if (!Number.isSafeInteger(timeUs) || timeUs >= root.durationUs)
    throw new MonitorFrameError(
      'frame_time_invalid',
      'Choose a time inside the saved composition.',
    );

  const requested = resolve(flags.output);
  const outputDirectory = await realpath(dirname(requested)).catch(() => undefined);
  if (outputDirectory === undefined)
    throw new MonitorFrameError('invalid_output', 'The output directory does not exist.');
  const output = join(outputDirectory, basename(requested));
  try {
    await lstat(output);
    throw new MonitorFrameError(
      'output_exists',
      'Choose a new PNG path; monitor frame never overwrites.',
    );
  } catch (error) {
    if (error instanceof MonitorFrameError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new MonitorFrameError('invalid_output', 'The PNG destination is unavailable.');
  }

  const runtime = resolveWindowsRenderRuntime(import.meta.url);
  if (runtime === undefined)
    throw new MonitorFrameError(
      'encoder_unavailable',
      'The renderer is unavailable. Run this command from a supported JOY Media package.',
    );
  const work = await mkdtemp(join(outputDirectory, '.joy-frame-'));
  try {
    const requestPath = join(work, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        kind: 'sample-frame',
        databasePath,
        projectId: flags.project,
        expectedRevision: head.revision,
        timeUs,
      }),
      { flag: 'wx' },
    );
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    const resultPath = join(work, 'result.json');
    const receiptStats = await stat(resultPath).catch(() => undefined);
    if (!receiptStats?.isFile() || receiptStats.size > MAX_RECEIPT_BYTES)
      throw new MonitorFrameError(
        'renderer_failed',
        'The frame renderer stopped without a result.',
      );
    const result: unknown = JSON.parse(await readFile(resultPath, 'utf8'));
    if (exit !== 0 || !isSampleReceipt(result)) {
      const message =
        isRecord(result) && typeof result.message === 'string'
          ? result.message.slice(0, 240)
          : 'The frame could not be sampled.';
      throw new MonitorFrameError('renderer_failed', message);
    }
    const staged = join(work, 'frame.png');
    const stagedStats = await stat(staged).catch(() => undefined);
    if (
      result.projectId !== flags.project ||
      result.revision !== head.revision ||
      result.timeUs !== timeUs ||
      !stagedStats?.isFile() ||
      stagedStats.size !== result.bytes ||
      stagedStats.size > MAX_FRAME_BYTES ||
      !(await isVerifiedPng(staged, result))
    )
      throw new MonitorFrameError('frame_invalid', 'The renderer returned an invalid PNG sample.');
    signal?.throwIfAborted();
    try {
      linkSync(staged, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw new MonitorFrameError('invalid_output', 'The PNG could not be published.');
      throw new MonitorFrameError('output_exists', 'Choose a new PNG path.');
    }
    return { ...result, output };
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* Cleanup does not affect the output receipt. */
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSampleReceipt(value: unknown): value is SampleReceipt {
  if (!isRecord(value)) return false;
  return (
    value.version === 1 &&
    value.kind === 'sampled-frame' &&
    typeof value.projectId === 'string' &&
    typeof value.revision === 'string' &&
    Number.isSafeInteger(value.timeUs) &&
    Number.isSafeInteger(value.bytes) &&
    typeof value.sha256 === 'string' &&
    SHA256.test(value.sha256) &&
    Number.isSafeInteger(value.width) &&
    Number.isSafeInteger(value.height) &&
    (value.width as number) > 0 &&
    (value.height as number) > 0 &&
    (value.width as number) * (value.height as number) <= MAX_FRAME_PIXELS &&
    (value.bytes as number) > 0 &&
    (value.bytes as number) <= MAX_FRAME_BYTES
  );
}

async function isVerifiedPng(path: string, receipt: SampleReceipt): Promise<boolean> {
  try {
    const bytes = await readFile(path);
    if (
      bytes.length !== receipt.bytes ||
      createHash('sha256').update(bytes).digest('hex') !== receipt.sha256
    )
      return false;
    const png = probePng(bytes);
    return png.width === receipt.width && png.height === receipt.height;
  } catch {
    return false;
  }
}
