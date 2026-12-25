import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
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
import type { FileHandle } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, delimiter, extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { CliFlags } from '../cli.js';
import {
  resolveWindowsRenderRuntime,
  type WindowsRenderRuntime,
} from '../utils/windows-render-runtime.js';
import { emitStructuredCliValue, logError, logSuccess, printJson } from '../utils/logger.js';

const MAX_RESULT_BYTES = 128 * 1024;
const VERIFY_DIR_PREFIX = 'joy-verify-export-';
const execFileAsync = promisify(execFile);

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
    readonly frameCount?: { readonly expectedFrames: number; readonly decodedVideoFrames: number },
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
      !['.mp4', '.mov'].includes(extname(args[1]).toLowerCase()) ||
      flags.apply ||
      flags.replace
    )
      throw new VerifyExportError(
        'usage',
        'Use verify export <file.mp4|file.mov> [--expected-frames <positive-integer>] [--json].',
        2,
      );

    const expectedFrames =
      flags.expectedFrames === undefined ? undefined : Number(flags.expectedFrames);
    if (
      flags.expectedFrames !== undefined &&
      (!/^\d+$/.test(flags.expectedFrames) ||
        expectedFrames === undefined ||
        !Number.isSafeInteger(expectedFrames) ||
        expectedFrames <= 0)
    )
      throw new VerifyExportError('usage', '--expected-frames must be a positive safe integer.', 2);

    const requestedPath = resolve(args[1]);
    const inputExtension = extname(requestedPath).toLowerCase();
    const containerName = inputExtension === '.mov' ? 'MOV' : 'MP4';
    const inputPath = await realpath(requestedPath).catch(() => undefined);
    if (inputPath === undefined)
      throw new VerifyExportError(
        'input_missing',
        `The ${containerName} file could not be opened.`,
      );
    const before = await digestInput(inputPath, signal, true);
    const runtime = resolveWindowsRenderRuntime(import.meta.url);
    const directory = await mkdtemp(join(tmpdir(), VERIFY_DIR_PREFIX));
    try {
      // Decode a private snapshot so a same-size file replacement during range reads
      // cannot make the verifier report facts for bytes it did not hash.
      const snapshotPath = await realpath(directory).then((dir) =>
        join(dir, `input${inputExtension}`),
      );
      await copyFile(inputPath, snapshotPath, constants.COPYFILE_EXCL).catch(() => {
        throw new VerifyExportError(
          'snapshot_failed',
          `Could not stage the ${containerName} for verification.`,
        );
      });
      const snapshot = await digestInput(snapshotPath, signal);
      if (snapshot.sha256 !== before.sha256 || snapshot.bytes !== before.bytes)
        throw new VerifyExportError(
          'input_changed',
          `The ${containerName} file changed before verification.`,
        );
      emitStructuredCliValue({ type: 'verifying' });
      let result: Record<string, unknown>;
      if (runtime !== undefined) {
        const requestPath = join(directory, 'request.json');
        await writeFile(
          requestPath,
          JSON.stringify({ version: 1, kind: 'verify-export', inputPath: snapshotPath }),
          { flag: 'wx' },
        );
        const exit = await runRenderer(runtime, requestPath, signal);
        result = await readResult(join(directory, 'result.json'), exit);
      } else {
        // BUG-P13-JC-15: Allow standalone CLI invocations (`node joy-media-bundle.mjs verify export`)
        // to verify MP4/MOV exports independently via ffprobe + full ffmpeg decode without
        // requiring the packaged Electron renderer binary.
        const fallbackVerification = await verifyExportWithFfprobeFfmpeg(
          snapshotPath,
          inputExtension === '.mov' ? 'mov' : 'mp4',
          signal,
        );
        result = { version: 1, kind: 'verified-export', verification: fallbackVerification };
      }
      const after = await digestInput(inputPath, signal);
      const snapshotAfter = await digestInput(snapshotPath, signal);
      if (!sameInput(before, after) || !sameInput(snapshot, snapshotAfter))
        throw new VerifyExportError(
          'input_changed',
          `The ${containerName} file changed during verification.`,
        );
      if (!isVerificationReport(result.verification))
        throw new VerifyExportError(
          'invalid_report',
          `The decoded ${containerName} verification report is invalid.`,
        );
      const actualFrames = Number(result.verification.decodedVideoFrames);
      const mismatch =
        expectedFrames === undefined
          ? undefined
          : getFrameCountMismatch(actualFrames, expectedFrames);
      if (mismatch !== undefined)
        throw new VerifyExportError(
          'frame_count_mismatch',
          `Decoded video frame count ${mismatch.actual} does not match expected count ${mismatch.expected}.`,
          1,
          { expectedFrames: mismatch.expected, decodedVideoFrames: mismatch.actual },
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
      printJson({
        version: 1,
        kind: 'error',
        code: failure.code,
        message: failure.message,
        ...(failure.code === 'frame_count_mismatch' ? failure.frameCount : {}),
      });
    else logError(failure.message);
    return failure.exitCode;
  }
}

export function getFrameCountMismatch(
  actual: number,
  expected: number,
): { readonly actual: number; readonly expected: number } | undefined {
  return actual === expected ? undefined : { actual, expected };
}

async function digestInput(
  path: string,
  signal?: AbortSignal,
  checkBoxExtents = false,
): Promise<InputDigest> {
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
    if (checkBoxExtents) await verifyMp4Boxes(file, before.size, signal);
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

/** Validate declared top-level extents before a tolerant demuxer can drop a truncated sample. */
async function verifyMp4Boxes(
  file: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
): Promise<void> {
  const header = Buffer.alloc(16);
  const limit = BigInt(fileSize);
  let offset = 0n;
  let media = false;
  let movie = false;
  const invalid = () =>
    new VerifyExportError('decode_failed', 'The MP4 container has incomplete media or metadata.');
  while (offset < limit) {
    signal?.throwIfAborted();
    const position = Number(offset);
    if ((await file.read(header, 0, 8, position)).bytesRead !== 8) throw invalid();
    const type = header.toString('ascii', 4, 8);
    const size = header.readUInt32BE(0);
    let headerSize = 8;
    let boxSize = BigInt(size);
    if (size === 1) {
      if ((await file.read(header, 8, 8, position + 8)).bytesRead !== 8) throw invalid();
      boxSize = header.readBigUInt64BE(8);
      headerSize = 16;
    } else if (size === 0) {
      // An EOF-sized media box is checked against its declared sample spans during decode.
      boxSize = limit - offset;
    }
    if (type === 'uuid') headerSize += 16;
    if (boxSize < BigInt(headerSize) || offset + boxSize > limit) throw invalid();
    if (type === 'mdat' && boxSize > BigInt(headerSize)) media = true;
    if (type === 'moov' && boxSize > BigInt(headerSize)) movie = true;
    offset += boxSize;
  }
  if (!media || !movie) throw invalid();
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

export function isVerificationReport(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const report = value as Record<string, unknown>;
  if (
    (report.container !== 'mp4' && report.container !== 'mov') ||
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
      !isPositiveNumber(track.frameRate) ||
      (track.firstDecodedFrame !== undefined &&
        (!isRecord(track.firstDecodedFrame) ||
          !isPositiveInteger(track.firstDecodedFrame.width) ||
          !isPositiveInteger(track.firstDecodedFrame.height)))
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
      !isPositiveInteger(track.decodedFrames)
    )
      return Number.NaN;
    return sum + track.decodedFrames;
  }, 0);
  if (videoFrames !== report.decodedVideoFrames || audioFrames !== report.decodedAudioFrames)
    return false;
  if (report.container === 'mov') {
    const video = report.videoTracks[0];
    const audio = report.audioTracks[0];
    return (
      report.videoTrackCount === 1 &&
      report.audioTrackCount === 1 &&
      isRecord(video) &&
      video.codec === 'prores' &&
      video.codecTag === 'ap4h' &&
      video.pixelFormat === 'yuva444p12le' &&
      video.alphaDecoded === true &&
      isRecord(audio) &&
      audio.codec === 'pcm_s24le' &&
      audio.sampleRate === 48000 &&
      audio.channels === 2 &&
      isPositiveInteger(report.decodedAudioFrames)
    );
  }
  return true;
}

export interface MasterDeliveryCertificationEvidence {
  readonly preset: 'workprint' | 'master' | (string & {});
  readonly revision: string;
  readonly currentRevision: string;
  readonly excerptOnly?: boolean;
  readonly coveredRangeUs?: readonly [number, number];
  readonly requestedRangeUs?: readonly [number, number];
  readonly sha256?: string;
  readonly decodedVideoFrames?: number;
  readonly audioChannels?: number;
  readonly audioPeakDb?: number | null;
  readonly listened?: boolean;
  readonly verification?: unknown;
  readonly openFindings?: readonly {
    readonly id: string;
    readonly type: string;
    readonly evidenceDigest?: string;
    readonly reason: string;
  }[];
  readonly status?: 'completed' | 'failed' | 'cancelled' | 'running';
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface MasterDeliveryCertificationResult {
  readonly certified: boolean;
  readonly deliveryTier:
    'verified-master' | 'delivered-with-open-findings' | 'workprint-only' | 'rejected';
  readonly reasonCode?: string;
  readonly reason?: string;
  readonly audio: {
    readonly present: boolean;
    readonly measured: boolean;
    readonly listened: boolean;
    readonly peakDb: number | null;
    readonly hasHeadroom: boolean | null;
    readonly note: string;
  };
  readonly openFindings: readonly {
    readonly id: string;
    readonly type: string;
    readonly evidenceDigest?: string;
    readonly reason: string;
  }[];
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

export function evaluateMasterDeliveryCertification(
  evidence: MasterDeliveryCertificationEvidence,
): MasterDeliveryCertificationResult {
  const openFindings = evidence.openFindings ?? [];
  const hasAudio = typeof evidence.audioChannels === 'number' && evidence.audioChannels > 0;
  const peakDb =
    hasAudio && typeof evidence.audioPeakDb === 'number' && Number.isFinite(evidence.audioPeakDb)
      ? evidence.audioPeakDb
      : null;
  const listened = evidence.listened === true;
  const audio = {
    present: hasAudio,
    measured: hasAudio && peakDb !== null,
    listened,
    peakDb,
    hasHeadroom: peakDb === null ? null : peakDb <= -1,
    note: !hasAudio
      ? 'No audio track was decoded; output is silent.'
      : listened
        ? 'Audio peak measured from decoded PCM and human listening was recorded.'
        : 'Audio peak and sync were measured from decoded PCM; measurement is not human listening.',
  };

  const reject = (
    deliveryTier: 'workprint-only' | 'rejected',
    reasonCode: string,
    reason: string,
  ): MasterDeliveryCertificationResult => ({
    certified: false,
    deliveryTier,
    reasonCode,
    reason,
    audio,
    openFindings,
  });

  if (evidence.status === 'failed' || evidence.status === 'cancelled') {
    return reject(
      'rejected',
      evidence.errorCode ?? 'RENDER_FAILED',
      evidence.errorMessage ?? 'Render did not produce a completed artifact.',
    );
  }
  if (evidence.preset === 'workprint' || evidence.excerptOnly === true) {
    return reject(
      'workprint-only',
      'EXCERPT_CANNOT_CERTIFY_MASTER',
      'Workprint or excerptOnly output never certifies a verified-master deliverable.',
    );
  }
  if (evidence.revision.trim().length === 0 || evidence.revision !== evidence.currentRevision) {
    return reject(
      'rejected',
      'STALE_REVISION',
      `Delivery evidence revision "${evidence.revision}" does not match current project revision "${evidence.currentRevision}".`,
    );
  }
  if (typeof evidence.sha256 !== 'string' || !SHA256_HEX.test(evidence.sha256)) {
    return reject(
      'rejected',
      'MISSING_ARTIFACT_SHA256',
      'Closed artifact SHA-256 digest is required before certifying verified-master.',
    );
  }
  if (evidence.requestedRangeUs !== undefined) {
    const cov = evidence.coveredRangeUs;
    const req = evidence.requestedRangeUs;
    if (
      cov === undefined ||
      !Number.isFinite(cov[0]) ||
      !Number.isFinite(cov[1]) ||
      cov[0] > req[0] ||
      cov[1] < req[1]
    ) {
      return reject(
        'rejected',
        'INCOMPLETE_RANGE',
        'Decoded coverage does not span the full requested range.',
      );
    }
  }
  if (evidence.verification !== undefined && !isVerificationReport(evidence.verification)) {
    return reject(
      'rejected',
      'INVALID_DECODED_REPORT',
      'Decoded MP4/MOV verification report is invalid.',
    );
  }
  if (
    evidence.verification === undefined &&
    (!Number.isSafeInteger(evidence.decodedVideoFrames) || (evidence.decodedVideoFrames ?? 0) <= 0)
  ) {
    return reject(
      'rejected',
      'MISSING_DECODED_VIDEO_FRAMES',
      'Positive decoded video frame count is required before certifying verified-master.',
    );
  }
  if (openFindings.length > 0) {
    return {
      certified: false,
      deliveryTier: 'delivered-with-open-findings',
      reasonCode: 'OPEN_FINDINGS_REMAIN',
      reason: 'Master file decoded cleanly, but unresolved QC findings remain open in the receipt.',
      audio,
      openFindings,
    };
  }
  return {
    certified: true,
    deliveryTier: 'verified-master',
    audio,
    openFindings: [],
  };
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

function parseFraction(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  const [numStr, denStr] = raw.split('/');
  const num = Number(numStr);
  const den = denStr === undefined ? 1 : Number(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
  return num / den;
}

function resolveExecutableOnPath(command: 'ffmpeg' | 'ffprobe'): string | undefined {
  const pathEnv = process.env['PATH'] ?? process.env['Path'] ?? '';
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/gu, '');
    if (!dir || dir === '.' || dir === '.\\') continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, `${command}${suffix}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

async function verifyExportWithFfprobeFfmpeg(
  snapshotPath: string,
  container: 'mp4' | 'mov',
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const ffprobeBin = resolveExecutableOnPath('ffprobe');
  const ffmpegBin = resolveExecutableOnPath('ffmpeg');
  if (ffprobeBin === undefined || ffmpegBin === undefined) {
    throw new VerifyExportError(
      'renderer_unavailable',
      'The renderer is unavailable and ffmpeg/ffprobe were not found on PATH. Run export verification from a supported JOY Media package or install ffmpeg/ffprobe.',
    );
  }
  let probeStdout: string;
  try {
    const res = await execFileAsync(
      ffprobeBin,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        '-count_frames',
        snapshotPath,
      ],
      {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: 120_000,
        windowsHide: true,
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    probeStdout = res.stdout;
  } catch {
    throw new VerifyExportError('decode_failed', 'ffprobe could not inspect the exported media.');
  }

  // Full software decode check via ffmpeg -v error -f null -
  try {
    const decodeRes = await execFileAsync(
      ffmpegBin,
      ['-v', 'error', '-i', snapshotPath, '-f', 'null', '-'],
      {
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
        timeout: 180_000,
        windowsHide: true,
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    if (decodeRes.stderr.trim().length > 0) {
      throw new VerifyExportError(
        'decode_failed',
        `Export decode errors detected: ${cleanMessage(decodeRes.stderr.trim())}`,
      );
    }
  } catch (error) {
    if (error instanceof VerifyExportError) throw error;
    throw new VerifyExportError('decode_failed', 'The exported media could not be fully decoded.');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(probeStdout) as Record<string, unknown>;
  } catch {
    throw new VerifyExportError('invalid_report', 'ffprobe returned unreadable JSON.');
  }

  const format = isRecord(parsed['format']) ? parsed['format'] : {};
  const streams = Array.isArray(parsed['streams'])
    ? (parsed['streams'].filter(isRecord) as Record<string, unknown>[])
    : [];

  const durationSec = Number(format['duration'] ?? 0);
  const durationUs = Math.max(1, Math.round(durationSec * 1_000_000));
  const videoTracks: Record<string, unknown>[] = [];
  const audioTracks: Record<string, unknown>[] = [];
  let decodedVideoFrames = 0;
  let decodedAudioFrames = 0;

  for (const stream of streams) {
    if (stream['codec_type'] === 'video') {
      const width = Number(stream['width'] ?? 0);
      const height = Number(stream['height'] ?? 0);
      const frames = Number(stream['nb_read_frames'] ?? stream['nb_frames'] ?? 0);
      const fps =
        parseFraction(stream['avg_frame_rate']) || parseFraction(stream['r_frame_rate']) || 30;
      const pixFmt = String(stream['pix_fmt'] ?? '');
      const codecTag = String(stream['codec_tag_string'] ?? '');
      if (width > 0 && height > 0 && frames > 0) {
        decodedVideoFrames += frames;
        videoTracks.push({
          codec: String(stream['codec_name'] ?? 'unknown'),
          width,
          height,
          decodedFrames: frames,
          frameRate: fps,
          firstDecodedFrame: { width, height },
          ...(container === 'mov'
            ? {
                codecTag,
                pixelFormat: pixFmt,
                alphaDecoded: /(?:yuva|rgba|bgra|argb)/iu.test(pixFmt),
              }
            : {}),
        });
      }
    } else if (stream['codec_type'] === 'audio') {
      const sampleRate = Number(stream['sample_rate'] ?? 0);
      const channels = Number(stream['channels'] ?? 0);
      const frames = Number(stream['nb_read_frames'] ?? stream['nb_frames'] ?? 0);
      if (!Number.isSafeInteger(frames) || frames <= 0) {
        throw new VerifyExportError(
          'decode_failed',
          'Audio stream decoded 0 frames and failed verification.',
        );
      }
      if (sampleRate > 0 && channels > 0) {
        decodedAudioFrames += frames;
        audioTracks.push({
          codec: String(stream['codec_name'] ?? 'unknown'),
          sampleRate,
          channels,
          decodedFrames: frames,
        });
      }
    }
  }

  if (videoTracks.length === 0 || decodedVideoFrames <= 0) {
    throw new VerifyExportError('decode_failed', 'No decodable video stream found in export.');
  }

  return {
    backend: 'ffprobe-ffmpeg',
    container,
    durationUs,
    videoTrackCount: videoTracks.length,
    decodedVideoFrames,
    videoTracks,
    audioTrackCount: audioTracks.length,
    decodedAudioFrames,
    audioTracks,
  };
}

function resolveRuntime(): WindowsRenderRuntime {
  const runtime = resolveWindowsRenderRuntime(import.meta.url);
  if (runtime === undefined)
    throw new VerifyExportError(
      'renderer_unavailable',
      'The renderer is unavailable. Run export verification from a supported JOY Media package.',
    );
  return runtime;
}

async function runRenderer(
  runtime: WindowsRenderRuntime,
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
