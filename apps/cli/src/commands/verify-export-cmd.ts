import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { CliFlags } from '../cli.js';
import { emitStructuredCliValue, logError, logSuccess, printJson } from '../utils/logger.js';

const MAX_RESULT_BYTES = 128 * 1024;
const VERIFY_DIR_PREFIX = 'joy-verify-export-';

interface InputDigest {
  readonly bytes: number;
  readonly sha256: string;
  readonly device: number;
  readonly inode: number;
  readonly modifiedAtMs: number;
}

interface VerificationRecord {
  readonly version: 1;
  readonly kind: 'verified-export';
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly signature: 'ftyp';
  readonly verification: Readonly<Record<string, unknown>>;
}

class VerifyExportError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export async function handleVerifyExportCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
    const signal = flags.machine?.signal;
    signal?.throwIfAborted();
    if (
      args.length !== 2 ||
      args[0] !== 'export' ||
      args[1] === undefined ||
      extname(args[1]).toLowerCase() !== '.mp4' ||
      flags.apply ||
      flags.replace
    )
      throw new VerifyExportError('usage', 'Use verify export <file.mp4> [--json].', 2);

    const requestedPath = resolve(args[1]);
    const inputPath = await realpath(requestedPath).catch(() => undefined);
    if (inputPath === undefined)
      throw new VerifyExportError('input_missing', 'The MP4 file could not be opened.');
    const before = await digestInput(inputPath, signal);
    const runtime = resolveRuntime();
    const directory = await mkdtemp(join(tmpdir(), VERIFY_DIR_PREFIX));
    try {
      // Decode a private snapshot so a same-size file replacement during range reads
      // cannot make the verifier report facts for bytes it did not hash.
      const snapshotPath = await realpath(directory).then((dir) => join(dir, 'input.mp4'));
      await copyFile(inputPath, snapshotPath, constants.COPYFILE_EXCL).catch(() => {
        throw new VerifyExportError('snapshot_failed', 'Could not stage the MP4 for verification.');
      });
      const snapshot = await digestInput(snapshotPath, signal);
      if (snapshot.sha256 !== before.sha256 || snapshot.bytes !== before.bytes)
        throw new VerifyExportError('input_changed', 'The MP4 file changed before verification.');
      const requestPath = join(directory, 'request.json');
      await writeFile(
        requestPath,
        JSON.stringify({ version: 1, kind: 'verify-export', inputPath: snapshotPath }),
        { flag: 'wx' },
      );
      emitStructuredCliValue({ type: 'verifying' });
      const exit = await runRenderer(runtime, requestPath, signal);
      const result = await readResult(join(directory, 'result.json'), exit);
      const after = await digestInput(inputPath, signal);
      const snapshotAfter = await digestInput(snapshotPath, signal);
      if (!sameInput(before, after) || !sameInput(snapshot, snapshotAfter))
        throw new VerifyExportError('input_changed', 'The MP4 file changed during verification.');
      if (!isVerificationReport(result.verification))
        throw new VerifyExportError(
          'invalid_report',
          'The decoded MP4 verification report is invalid.',
        );
      const record: VerificationRecord = {
        version: 1,
        kind: 'verified-export',
        file: basename(inputPath),
        bytes: before.bytes,
        sha256: before.sha256,
        signature: 'ftyp',
        verification: result.verification,
      };
      if (flags.json) printJson(record);
      else logSuccess(`Verified and fully decoded ${record.file} (${record.sha256}).`);
      return 0;
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (error) {
    const failure =
      error instanceof VerifyExportError
        ? error
        : new VerifyExportError('verification_failed', 'The MP4 could not be fully decoded.');
    if (flags.json)
      printJson({ version: 1, kind: 'error', code: failure.code, message: failure.message });
    else logError(failure.message);
    return failure.exitCode;
  }
}

async function digestInput(path: string, signal?: AbortSignal): Promise<InputDigest> {
  let file;
  try {
    const details = await lstat(path);
    if (!details.isFile()) throw new Error('not a regular file');
    file = await open(path, 'r');
    const signature = Buffer.alloc(8);
    const { bytesRead } = await file.read(signature, 0, signature.byteLength, 0);
    if (bytesRead !== signature.byteLength || signature.toString('ascii', 4) !== 'ftyp')
      throw new VerifyExportError(
        'invalid_signature',
        'The input does not have an MP4 ftyp signature.',
      );
    const before = await file.stat();
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({
      autoClose: false,
      start: 0,
      ...(signal !== undefined && { signal }),
    })) {
      const buffer = chunk as Buffer;
      hash.update(buffer);
      bytes += buffer.byteLength;
    }
    const after = await file.stat();
    if (
      bytes !== before.size ||
      bytes !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ino !== after.ino ||
      before.dev !== after.dev
    )
      throw new VerifyExportError('input_changed', 'The MP4 file changed during verification.');
    return {
      bytes,
      sha256: hash.digest('hex'),
      device: before.dev,
      inode: before.ino,
      modifiedAtMs: before.mtimeMs,
    };
  } catch (error) {
    if (error instanceof VerifyExportError) throw error;
    throw new VerifyExportError('input_unreadable', 'The MP4 file could not be read safely.');
  } finally {
    await file?.close().catch(() => undefined);
  }
}

function sameInput(left: InputDigest, right: InputDigest): boolean {
  return (
    left.bytes === right.bytes &&
    left.sha256 === right.sha256 &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.modifiedAtMs === right.modifiedAtMs
  );
}

function isVerificationReport(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const report = value as Record<string, unknown>;
  if (
    report.container !== 'mp4' ||
    !isPositiveInteger(report.durationUs) ||
    !isPositiveInteger(report.videoTrackCount) ||
    !isPositiveInteger(report.decodedVideoFrames) ||
    !Array.isArray(report.videoTracks) ||
    report.videoTracks.length !== report.videoTrackCount ||
    !isNonNegativeInteger(report.audioTrackCount) ||
    !isNonNegativeInteger(report.decodedAudioFrames) ||
    !Array.isArray(report.audioTracks) ||
    report.audioTracks.length !== report.audioTrackCount
  )
    return false;
  const videoFrames = report.videoTracks.reduce<number>((sum, track) => {
    if (!isRecord(track)) return Number.NaN;
    if (
      typeof track.codec !== 'string' ||
      !isPositiveInteger(track.width) ||
      !isPositiveInteger(track.height) ||
      !isPositiveInteger(track.decodedFrames) ||
      !isPositiveNumber(track.frameRate)
    )
      return Number.NaN;
    return sum + track.decodedFrames;
  }, 0);
  const audioFrames = report.audioTracks.reduce<number>((sum, track) => {
    if (!isRecord(track)) return Number.NaN;
    if (
      typeof track.codec !== 'string' ||
      !isPositiveInteger(track.sampleRate) ||
      !isPositiveInteger(track.channels) ||
      !isNonNegativeInteger(track.decodedFrames)
    )
      return Number.NaN;
    return sum + track.decodedFrames;
  }, 0);
  return videoFrames === report.decodedVideoFrames && audioFrames === report.decodedAudioFrames;
}

async function readResult(path: string, exit: number | null): Promise<Record<string, unknown>> {
  try {
    const details = await stat(path);
    if (!details.isFile() || details.size > MAX_RESULT_BYTES) throw new Error('invalid result');
    const result: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (
      exit === 0 &&
      isRecord(result) &&
      result.version === 1 &&
      result.kind === 'verified-export' &&
      isRecord(result.verification)
    )
      return result;
    if (isRecord(result) && result.kind === 'error') {
      const code = typeof result.code === 'string' ? result.code : 'decode_failed';
      const message =
        typeof result.message === 'string' ? result.message : 'The MP4 could not be decoded.';
      throw new VerifyExportError(code, cleanMessage(message));
    }
    throw new VerifyExportError('decode_failed', 'The MP4 could not be fully decoded.');
  } catch (error) {
    if (error instanceof VerifyExportError) throw error;
    throw new VerifyExportError(
      'renderer_failed',
      'The packaged MP4 verifier did not return a valid report.',
    );
  }
}

function cleanMessage(value: string): string {
  return value.replace(/\p{C}/gu, ' ').slice(0, 240);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

interface Runtime {
  readonly executable: string;
  readonly args: readonly string[];
}

function resolveRuntime(): Runtime {
  const testApplication = process.env.JOY_MEDIA_TEST_RENDER_APP;
  const testExecutable = process.env.JOY_MEDIA_TEST_RENDER_ELECTRON;
  if (
    testApplication &&
    testExecutable &&
    isAbsolute(testApplication) &&
    isAbsolute(testExecutable) &&
    existsSync(join(testApplication, 'renderer', 'headless-render.html')) &&
    existsSync(testExecutable)
  )
    return { executable: testExecutable, args: [testApplication] };
  const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  if (process.versions.electron && existsSync(join(appRoot, 'renderer', 'headless-render.html')))
    return { executable: process.execPath, args: [] };
  throw new VerifyExportError(
    'renderer_unavailable',
    'Run export verification from the JOY Media Windows package.',
  );
}

async function runRenderer(
  runtime: Runtime,
  requestPath: string,
  signal?: AbortSignal,
): Promise<number | null> {
  signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  delete env['ELECTRON_RUN_AS_NODE'];
  const child = spawn(
    runtime.executable,
    [...runtime.args, '--joy-media-render-request=' + requestPath],
    { env, shell: false, windowsHide: true, stdio: 'ignore' },
  );
  let stopped = false;
  const interrupt = () => {
    stopped = true;
    child.kill();
  };
  const timer = setTimeout(interrupt, 5 * 60_000);
  if (signal === undefined) {
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
  } else signal.addEventListener('abort', interrupt, { once: true });
  try {
    const status = await new Promise<number | null>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', resolveExit);
    });
    if (stopped) throw new VerifyExportError('cancelled', 'Verification was stopped.', 130);
    return status;
  } catch (error) {
    if (error instanceof VerifyExportError) throw error;
    throw new VerifyExportError('renderer_failed', 'The packaged MP4 verifier could not start.');
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    signal?.removeEventListener('abort', interrupt);
  }
}
