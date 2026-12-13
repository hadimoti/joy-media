import { filmTools } from './film-render-tools.js';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readSync,
  writeSync,
  openSync,
  closeSync,
  lstatSync,
  fstatSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { spawnManagedTreeProcess, terminateProcessTree } from '@joy-media/joy-agent-engine/node';

export const DEFAULT_MAX_WORKPRINT_SEAM_FRAMES = 12;
export const DEFAULT_MAX_WORKPRINT_TEXT_CROPS = 2;

export type WorkprintSeamReason =
  'first' | 'last' | 'cut-out' | 'cut-in' | 'proof' | 'fastest-motion' | 'smallest-text';

export interface WorkprintSeamEntry {
  readonly frameIndex: number;
  readonly reason: WorkprintSeamReason;
}

export interface WorkprintSeamSelectionInput {
  readonly frameCount: number;
  readonly cutFrameIndices?: readonly number[];
  readonly proofFrameIndex?: number;
  readonly fastestMotionFrameIndex?: number;
  readonly smallestTextFrameIndex?: number;
  readonly maxSeamFrames?: number;
}

export interface WorkprintSeamSelectionResult {
  readonly selected: readonly WorkprintSeamEntry[];
  readonly omittedSeams: readonly WorkprintSeamEntry[];
  readonly proofFrameIndex: number;
}

export interface WorkprintTextCropCandidate {
  readonly id: string;
  readonly frameIndex: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly widthNorm: number;
  readonly heightNorm: number;
  readonly fontSizePx?: number;
}

export interface WorkprintTextCropSpec {
  readonly id: string;
  readonly frameIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface EncodedStreamTimingEvaluation {
  readonly frameDurationUs: number;
  readonly expectedEndPtsUs: number;
  readonly videoEndPtsErrorUs: number;
  readonly primingCompensationUs: number;
  readonly compensatedAudioStartUs: number | null;
  readonly avSyncOffsetUs: number | null;
  readonly avSyncWithinOneFrame: boolean;
  readonly frameCountMatches: boolean;
}

export interface DecodedSeamFrameFile {
  readonly frameIndex: number;
  readonly reason: WorkprintSeamReason;
  readonly path: string;
}

export interface DecodedTextCropFile {
  readonly id: string;
  readonly frameIndex: number;
  readonly path: string;
  readonly width: number;
  readonly height: number;
}

export interface ClosedMp4ProbeMetrics {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly rate: string;
  readonly durationUs: number;
  readonly videoFirstPtsUs: number;
  readonly videoEndPtsUs: number;
  readonly audioChannels: number;
  readonly audioSampleRate: number;
  readonly audioFirstPtsUs: number | undefined;
  readonly audioPrimingSamples: number;
  readonly primingCompensationUs: number;
  readonly avSyncOffsetUs: number | null;
  readonly avSyncWithinOneFrame: boolean;
  readonly samplePts: readonly number[];
  readonly audioPeakDb: number;
}

export interface SinglePassDecodeBundle {
  readonly probe: ClosedMp4ProbeMetrics;
  readonly contactSheetPath: string;
  readonly qcSha256: Readonly<Record<string, string>>;
  readonly stagedEvidence: ReadonlyMap<string, Buffer>;
  readonly seamFrames: readonly DecodedSeamFrameFile[];
  readonly omittedSeams: readonly WorkprintSeamEntry[];
  readonly textCrops: readonly string[];
  readonly textCropFiles: readonly DecodedTextCropFile[];
  readonly proofFrame: { readonly frameIndex: number; readonly path: string };
}

const SEAM_PRIORITY: Readonly<Record<WorkprintSeamReason, number>> = {
  first: 0,
  last: 1,
  proof: 2,
  'cut-out': 3,
  'cut-in': 4,
  'fastest-motion': 5,
  'smallest-text': 6,
};

export function selectWorkprintSeamFrames(
  input: WorkprintSeamSelectionInput,
): WorkprintSeamSelectionResult {
  const frameCount = Math.max(1, Math.floor(input.frameCount));
  const cap = Math.max(
    1,
    Math.min(
      DEFAULT_MAX_WORKPRINT_SEAM_FRAMES,
      input.maxSeamFrames ?? DEFAULT_MAX_WORKPRINT_SEAM_FRAMES,
    ),
  );
  const defaultProof = Math.min(frameCount - 1, Math.floor(frameCount / 2));
  const rawProof = input.proofFrameIndex;
  const proofFrameIndex =
    rawProof !== undefined && Number.isSafeInteger(rawProof)
      ? Math.max(0, Math.min(frameCount - 1, rawProof))
      : defaultProof;

  const byFrame = new Map<number, WorkprintSeamReason>();
  const record = (frameIndex: number, reason: WorkprintSeamReason): void => {
    if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex >= frameCount) return;
    const prev = byFrame.get(frameIndex);
    if (prev === undefined || SEAM_PRIORITY[reason] < SEAM_PRIORITY[prev]) {
      byFrame.set(frameIndex, reason);
    }
  };

  record(0, 'first');
  record(frameCount - 1, 'last');
  record(proofFrameIndex, 'proof');

  const sortedCuts = [...new Set(input.cutFrameIndices ?? [])]
    .filter((idx) => Number.isSafeInteger(idx) && idx > 0 && idx < frameCount)
    .sort((a, b) => a - b);
  for (const cutIdx of sortedCuts) {
    record(cutIdx - 1, 'cut-out');
    record(cutIdx, 'cut-in');
  }

  if (input.fastestMotionFrameIndex !== undefined) {
    record(input.fastestMotionFrameIndex, 'fastest-motion');
  }
  if (input.smallestTextFrameIndex !== undefined) {
    record(input.smallestTextFrameIndex, 'smallest-text');
  }

  const allCandidates: WorkprintSeamEntry[] = [...byFrame.entries()]
    .map(([frameIndex, reason]) => ({ frameIndex, reason }))
    .sort((a, b) => a.frameIndex - b.frameIndex);

  if (allCandidates.length <= cap) {
    return { selected: allCandidates, omittedSeams: [], proofFrameIndex };
  }

  const anchorIndices = new Set<number>([0, frameCount - 1, proofFrameIndex]);
  const anchors = allCandidates
    .filter((entry) => anchorIndices.has(entry.frameIndex))
    .slice(0, cap);
  const kept = new Set<number>(anchors.map((a) => a.frameIndex));
  const remainingPool = allCandidates
    .filter((entry) => !kept.has(entry.frameIndex))
    .sort(
      (a, b) => SEAM_PRIORITY[a.reason] - SEAM_PRIORITY[b.reason] || a.frameIndex - b.frameIndex,
    );

  const slotsLeft = Math.max(0, cap - anchors.length);
  for (const candidate of remainingPool.slice(0, slotsLeft)) {
    kept.add(candidate.frameIndex);
  }

  const selected = allCandidates.filter((entry) => kept.has(entry.frameIndex));
  const omittedSeams = allCandidates.filter((entry) => !kept.has(entry.frameIndex));
  return { selected, omittedSeams, proofFrameIndex };
}

export function selectWorkprintTextCrops(
  candidates: readonly WorkprintTextCropCandidate[],
  frameWidth: number,
  frameHeight: number,
  maxCrops = DEFAULT_MAX_WORKPRINT_TEXT_CROPS,
): readonly WorkprintTextCropSpec[] {
  const limit = Math.max(0, Math.min(DEFAULT_MAX_WORKPRINT_TEXT_CROPS, maxCrops));
  if (limit === 0 || frameWidth < 2 || frameHeight < 2) return [];

  const uniqueById = new Map<string, WorkprintTextCropCandidate>();
  for (const candidate of candidates) {
    if (candidate.widthNorm <= 0 || candidate.heightNorm <= 0) continue;
    const prev = uniqueById.get(candidate.id);
    const candArea = candidate.widthNorm * candidate.heightNorm;
    const prevArea = prev === undefined ? Infinity : prev.widthNorm * prev.heightNorm;
    if (prev === undefined || candArea < prevArea) {
      uniqueById.set(candidate.id, candidate);
    }
  }

  const ranked = [...uniqueById.values()]
    .sort(
      (a, b) =>
        (a.fontSizePx ?? a.heightNorm * frameHeight) -
          (b.fontSizePx ?? b.heightNorm * frameHeight) ||
        a.widthNorm * a.heightNorm - b.widthNorm * b.heightNorm ||
        a.frameIndex - b.frameIndex ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limit);

  return ranked.map((box) => {
    const padX = 12;
    const padY = 8;
    const rawX = Math.floor(box.xNorm * frameWidth) - padX;
    const rawY = Math.floor(box.yNorm * frameHeight) - padY;
    const rawW = Math.ceil(box.widthNorm * frameWidth) + padX * 2;
    const rawH = Math.ceil(box.heightNorm * frameHeight) + padY * 2;
    const x = Math.max(0, Math.min(frameWidth - 2, rawX));
    const y = Math.max(0, Math.min(frameHeight - 2, rawY));
    const width = Math.max(2, Math.min(frameWidth - x, rawW));
    const height = Math.max(2, Math.min(frameHeight - y, rawH));
    return { id: box.id, frameIndex: box.frameIndex, x, y, width, height };
  });
}

export function evaluateEncodedStreamTiming(input: {
  readonly frameRate: { readonly num: number; readonly den: number };
  readonly expectedFrameCount: number;
  readonly actualFrameCount: number;
  readonly videoFirstPtsUs: number;
  readonly videoEndPtsUs: number;
  readonly audioFirstPtsUs?: number;
  readonly audioPrimingSamples?: number;
  readonly audioSampleRate?: number;
}): EncodedStreamTimingEvaluation {
  const num = Math.max(1, input.frameRate.num);
  const den = Math.max(1, input.frameRate.den);
  const frameDurationUs = Math.round((1_000_000 * den) / num);
  const expectedEndPtsUs = Math.round((input.expectedFrameCount * 1_000_000 * den) / num);
  const videoEndPtsErrorUs = Math.abs(input.videoEndPtsUs - expectedEndPtsUs);
  const frameCountMatches = input.actualFrameCount === input.expectedFrameCount;

  if (input.audioFirstPtsUs === undefined) {
    return {
      frameDurationUs,
      expectedEndPtsUs,
      videoEndPtsErrorUs,
      primingCompensationUs: 0,
      compensatedAudioStartUs: null,
      avSyncOffsetUs: null,
      avSyncWithinOneFrame: true,
      frameCountMatches,
    };
  }

  const sampleRate =
    input.audioSampleRate && input.audioSampleRate > 0 ? input.audioSampleRate : 48_000;
  const primingSamples = Math.max(0, input.audioPrimingSamples ?? 0);
  const primingCompensationUs = Math.round((primingSamples * 1_000_000) / sampleRate);
  const compensatedAudioStartUs =
    input.audioFirstPtsUs < input.videoFirstPtsUs
      ? input.audioFirstPtsUs + primingCompensationUs
      : Math.max(0, input.audioFirstPtsUs - primingCompensationUs);
  const avSyncOffsetUs = Math.abs(compensatedAudioStartUs - input.videoFirstPtsUs);
  return {
    frameDurationUs,
    expectedEndPtsUs,
    videoEndPtsErrorUs,
    primingCompensationUs,
    compensatedAudioStartUs,
    avSyncOffsetUs,
    avSyncWithinOneFrame: avSyncOffsetUs <= frameDurationUs,
    frameCountMatches,
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const destRow = y * (stride + 1);
    raw[destRow] = 0;
    const srcStart = y * stride;
    raw.set(rgba.subarray(srcStart, srcStart + stride), destRow + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function cropRgbaRect(
  frameRgba: Uint8Array,
  frameWidth: number,
  crop: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): Uint8Array {
  const out = new Uint8Array(crop.width * crop.height * 4);
  for (let row = 0; row < crop.height; row += 1) {
    const srcOffset = ((crop.y + row) * frameWidth + crop.x) * 4;
    out.set(frameRgba.subarray(srcOffset, srcOffset + crop.width * 4), row * crop.width * 4);
  }
  return out;
}

function buildContactSheetRgba(
  tiles: readonly { readonly labelIndex: number; readonly rgba: Uint8Array }[],
  srcWidth: number,
  srcHeight: number,
): { readonly width: number; readonly height: number; readonly rgba: Uint8Array } {
  const count = Math.max(1, tiles.length);
  const cols = Math.min(4, count);
  const rows = Math.ceil(count / cols);
  const thumbW = Math.min(320, Math.max(80, Math.floor(srcWidth / (srcWidth > 960 ? 4 : 2))));
  const thumbH = Math.max(46, Math.round((thumbW * srcHeight) / Math.max(1, srcWidth)));
  const gap = 4;
  const sheetW = cols * thumbW + (cols + 1) * gap;
  const sheetH = rows * thumbH + (rows + 1) * gap;
  const sheet = new Uint8Array(sheetW * sheetH * 4);

  for (let p = 0; p < sheetW * sheetH; p += 1) {
    sheet[p * 4] = 20;
    sheet[p * 4 + 1] = 20;
    sheet[p * 4 + 2] = 22;
    sheet[p * 4 + 3] = 255;
  }

  for (let i = 0; i < tiles.length; i += 1) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = gap + col * (thumbW + gap);
    const oy = gap + row * (thumbH + gap);
    const tile = tiles[i]!.rgba;
    for (let ty = 0; ty < thumbH; ty += 1) {
      const sy = Math.min(srcHeight - 1, Math.floor((ty * srcHeight) / thumbH));
      for (let tx = 0; tx < thumbW; tx += 1) {
        const sx = Math.min(srcWidth - 1, Math.floor((tx * srcWidth) / thumbW));
        const sIdx = (sy * srcWidth + sx) * 4;
        const dIdx = ((oy + ty) * sheetW + (ox + tx)) * 4;
        sheet[dIdx] = tile[sIdx]!;
        sheet[dIdx + 1] = tile[sIdx + 1]!;
        sheet[dIdx + 2] = tile[sIdx + 2]!;
        sheet[dIdx + 3] = 255;
      }
    }
  }
  return { width: sheetW, height: sheetH, rgba: sheet };
}

async function runToolCollectStdout(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<Buffer> {
  const managed = spawnManagedTreeProcess(executable, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const chunks: Buffer[] = [];
  let stderrText = '';
  let aborted = false;

  const onAbort = (): void => {
    aborted = true;
    void managed.terminate({ graceMs: 500 });
  };
  if (abortSignal?.aborted === true) {
    onAbort();
  } else {
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  }
  const deadlineTimer = setTimeout(
    () => {
      aborted = true;
      void managed.terminate({ graceMs: 500 });
    },
    Math.max(500, timeoutMs),
  );
  deadlineTimer.unref?.();

  managed.child.stdout?.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  managed.child.stderr?.setEncoding('utf8');
  managed.child.stderr?.on('data', (chunk: string) => {
    if (stderrText.length < 8192) stderrText += chunk;
  });

  try {
    const outcome = await managed.exitPromise;
    if (aborted) {
      throw new Error(`TOOL_ABORTED_OR_TIMEOUT: ${executable} aborted (${stderrText.trim()})`);
    }
    if (outcome.code !== 0) {
      throw new Error(`TOOL_FAILED (${outcome.code}): ${executable} failed: ${stderrText.trim()}`);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(deadlineTimer);
    abortSignal?.removeEventListener('abort', onAbort);
    if (managed.child.exitCode === null && managed.child.signalCode === null) {
      await terminateProcessTree({
        child: managed.child,
        ...(managed.pid === undefined ? {} : { pid: managed.pid }),
        spawnedAtMs: managed.spawnedAtMs,
        exitPromise: managed.exitPromise,
        graceMs: 250,
      });
    }
  }
}

function parseRationalFraction(raw: string | undefined): {
  readonly num: number;
  readonly den: number;
} {
  if (!raw) return { num: 24, den: 1 };
  const parts = raw.split('/');
  const num = Number(parts[0]);
  const den = parts.length > 1 ? Number(parts[1]) : 1;
  if (!Number.isFinite(num) || num <= 0 || !Number.isFinite(den) || den <= 0) {
    return { num: 24, den: 1 };
  }
  return { num, den };
}

function computeAudioPeakDbFromPcm(pcmFloat32Bytes: Buffer): number {
  let maxAbs = 0;
  const sampleCount = Math.floor(pcmFloat32Bytes.byteLength / 4);
  for (let i = 0; i < sampleCount; i += 1) {
    const v = Math.abs(pcmFloat32Bytes.readFloatLE(i * 4));
    if (v > maxAbs) maxAbs = v;
  }
  if (maxAbs <= 1e-9) return -120;
  return Math.round(20 * Math.log10(maxAbs) * 100) / 100;
}

// A few isolated pixels are not evidence of a visible frame. Allow for compression
// noise by using a stricter threshold on the original than on the decoded MP4.
export function hasVisibleFilmContent(
  rgba: Uint8Array,
  threshold: number,
  width: number,
  height: number,
): boolean {
  const cols = Math.min(64, width),
    rows = Math.min(64, height);
  const required = Math.ceil((cols * rows) / 100);
  let count = 0;
  for (let row = 0; row < rows; row++) {
    const y = Math.floor(((row + 0.5) * height) / rows);
    for (let col = 0; col < cols; col++) {
      const i = 4 * (y * width + Math.floor(((col + 0.5) * width) / cols));
      if (Math.max(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!) > threshold && ++count >= required)
        return true;
    }
  }
  return false;
}

export async function probeAndDecodeClosedMp4(input: {
  readonly expectedVisibleFrames?: ReadonlySet<number>;
  readonly mp4Path: string;
  readonly artifactDir: string;
  readonly prefix: string;
  readonly expectedFrameCount: number;
  readonly expectedRate: { readonly num: number; readonly den: number };
  readonly cutFrameIndices: readonly number[];
  readonly proofFrameIndex?: number;
  readonly fastestMotionFrameIndex?: number;
  readonly smallestTextFrameIndex?: number;
  readonly textCropCandidates: readonly WorkprintTextCropCandidate[];
  readonly timeoutMs: number;
  readonly abortSignal?: AbortSignal;
}): Promise<SinglePassDecodeBundle> {
  if (!existsSync(input.mp4Path)) {
    throw new Error(`Closed MP4 missing at "${input.mp4Path}".`);
  }
  const deadlineAt = Date.now() + Math.max(1_000, input.timeoutMs);
  const remaining = (): number => Math.max(500, deadlineAt - Date.now());

  const ffprobeRaw = await runToolCollectStdout(
    filmTools().ffprobe,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', input.mp4Path],
    remaining(),
    input.abortSignal,
  );
  const probed = JSON.parse(ffprobeRaw.toString('utf8')) as {
    readonly streams?: ReadonlyArray<{
      readonly codec_type?: string;
      readonly width?: number;
      readonly height?: number;
      readonly nb_frames?: string;
      readonly r_frame_rate?: string;
      readonly avg_frame_rate?: string;
      readonly time_base?: string;
      readonly start_pts?: number;
      readonly start_time?: string;
      readonly duration_ts?: number;
      readonly duration?: string;
      readonly channels?: number;
      readonly sample_rate?: string;
      readonly initial_padding?: number;
    }>;
  };
  const vStream = probed.streams?.find((s) => s.codec_type === 'video');
  const aStream = probed.streams?.find((s) => s.codec_type === 'audio');
  if (vStream === undefined || !vStream.width || !vStream.height) {
    throw new Error('Decoded MP4 missing valid video stream.');
  }

  const width = vStream.width;
  const height = vStream.height;
  const timeBase = parseRationalFraction(vStream.time_base);
  const videoFirstPtsUs =
    typeof vStream.start_pts === 'number'
      ? Math.round((vStream.start_pts * 1_000_000 * timeBase.num) / timeBase.den)
      : Math.round(Number(vStream.start_time ?? '0') * 1_000_000);
  const videoEndPtsUs =
    typeof vStream.duration_ts === 'number'
      ? videoFirstPtsUs +
        Math.round((vStream.duration_ts * 1_000_000 * timeBase.num) / timeBase.den)
      : Math.round(Number(vStream.duration ?? '0') * 1_000_000);

  const audioChannels = aStream?.channels ?? 0;
  const audioSampleRate = Number(aStream?.sample_rate ?? '0') || 48_000;
  const audioTimeBase = parseRationalFraction(aStream?.time_base);
  const audioFirstPtsUs =
    aStream === undefined
      ? undefined
      : typeof aStream.start_pts === 'number'
        ? Math.round((aStream.start_pts * 1_000_000 * audioTimeBase.num) / audioTimeBase.den)
        : Math.round(Number(aStream.start_time ?? '0') * 1_000_000);
  const audioPrimingSamples = aStream?.initial_padding ?? 0;

  let audioPeakDb = -120;
  if (aStream !== undefined) {
    const pcmOut = await runToolCollectStdout(
      filmTools().ffmpeg,
      [
        '-v',
        'error',
        '-i',
        input.mp4Path,
        '-vn',
        '-f',
        'f32le',
        '-ac',
        '2',
        '-ar',
        String(audioSampleRate),
        'pipe:1',
      ],
      remaining(),
      input.abortSignal,
    );
    audioPeakDb = computeAudioPeakDbFromPcm(pcmOut);
  }

  const expectedFrameCount = Math.max(
    1,
    Number(vStream.nb_frames ?? input.expectedFrameCount) || input.expectedFrameCount,
  );

  const seamSelection = selectWorkprintSeamFrames({
    frameCount: expectedFrameCount,
    cutFrameIndices: input.cutFrameIndices,
    ...(input.proofFrameIndex === undefined ? {} : { proofFrameIndex: input.proofFrameIndex }),
    ...(input.fastestMotionFrameIndex === undefined
      ? {}
      : { fastestMotionFrameIndex: input.fastestMotionFrameIndex }),
    ...(input.smallestTextFrameIndex === undefined
      ? {}
      : { smallestTextFrameIndex: input.smallestTextFrameIndex }),
  });

  const textCropSpecs = selectWorkprintTextCrops(input.textCropCandidates, width, height);

  const wantedFrameReasons = new Map<number, WorkprintSeamReason>();
  for (const s of seamSelection.selected) {
    wantedFrameReasons.set(s.frameIndex, s.reason);
  }
  const wantedCropsByFrame = new Map<number, WorkprintTextCropSpec[]>();
  for (const c of textCropSpecs) {
    const clampedFrame = Math.max(0, Math.min(expectedFrameCount - 1, c.frameIndex));
    const list = wantedCropsByFrame.get(clampedFrame) ?? [];
    list.push({ ...c, frameIndex: clampedFrame });
    wantedCropsByFrame.set(clampedFrame, list);
  }

  // Keep the bounded selection of PNGs private to this process until the
  // entire decode passes. No writes or removals in a user-selected directory.
  const stagedEvidence = new Map<string, Buffer>();
  const frameByteSize = width * height * 4;
  const qcSha256: Record<string, string> = {};
  const writeEvidence = (path: string, png: Buffer) => {
    qcSha256[path] = sha256HexFileBuffer(png);
    stagedEvidence.set(path, png);
  };
  const seamFrames: DecodedSeamFrameFile[] = [];
  const textCropFiles: DecodedTextCropFile[] = [];
  const contactSheetTiles: { readonly labelIndex: number; readonly rgba: Uint8Array }[] = [];
  let proofFramePath = '';

  // Single-pass decode: stream raw RGBA frames from closed MP4 sequentially and materialize only
  // selected seam frames, native-resolution text crops, proof frame, and contact sheet tiles.
  let actualDecodedFrames = 0;
  let unexpectedBlackFrame: number | undefined;
  let leftover = Buffer.alloc(0);

  const handleDecodedFrame = (frameIndex: number, frameRgba: Uint8Array): void => {
    if (
      input.expectedVisibleFrames?.has(frameIndex) &&
      !hasVisibleFilmContent(frameRgba, 8, width, height)
    )
      unexpectedBlackFrame ??= frameIndex;
    const seamReason = wantedFrameReasons.get(frameIndex);
    if (seamReason !== undefined) {
      const padded = String(frameIndex).padStart(4, '0');
      const seamPath = join(input.artifactDir, `${input.prefix}seam-${padded}-${seamReason}.png`);
      writeEvidence(seamPath, encodeRgbaToPng(width, height, frameRgba));
      seamFrames.push({ frameIndex, reason: seamReason, path: seamPath });
      contactSheetTiles.push({ labelIndex: frameIndex, rgba: new Uint8Array(frameRgba) });
      if (frameIndex === seamSelection.proofFrameIndex) {
        proofFramePath = seamPath;
      }
    } else if (frameIndex === seamSelection.proofFrameIndex) {
      const proofPath = join(
        input.artifactDir,
        `${input.prefix}proof-${String(frameIndex).padStart(4, '0')}.png`,
      );
      writeEvidence(proofPath, encodeRgbaToPng(width, height, frameRgba));
      proofFramePath = proofPath;
    }

    const cropsHere = wantedCropsByFrame.get(frameIndex);
    if (cropsHere !== undefined) {
      for (const crop of cropsHere) {
        const idx = textCropFiles.length;
        const cropPath = join(input.artifactDir, `${input.prefix}text-crop-${idx}.png`);
        const cropRgba = cropRgbaRect(frameRgba, width, crop);
        writeEvidence(cropPath, encodeRgbaToPng(crop.width, crop.height, cropRgba));
        textCropFiles.push({
          id: crop.id,
          frameIndex,
          path: cropPath,
          width: crop.width,
          height: crop.height,
        });
      }
    }
  };

  await new Promise<void>((resolveDecode, rejectDecode) => {
    const managed = spawnManagedTreeProcess(
      filmTools().ffmpeg,
      [
        '-v',
        'error',
        '-i',
        input.mp4Path,
        '-map',
        '0:v:0',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stderrText = '';
    let settled = false;

    const abortDecode = (reason: string): void => {
      if (settled) return;
      settled = true;
      void managed.terminate({ graceMs: 500 }).finally(() => {
        rejectDecode(new Error(`SINGLE_PASS_DECODE_ABORTED: ${reason}`));
      });
    };
    const onAbort = (): void => abortDecode('cancelled');
    if (input.abortSignal?.aborted === true) {
      onAbort();
      return;
    }
    input.abortSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => abortDecode('deadline-exceeded'), remaining());
    timer.unref?.();

    managed.child.stderr?.setEncoding('utf8');
    managed.child.stderr?.on('data', (chunk: string) => {
      if (stderrText.length < 8192) stderrText += chunk;
    });

    managed.child.stdout?.on('data', (chunk: Buffer) => {
      const combined = leftover.length === 0 ? chunk : Buffer.concat([leftover, chunk]);
      let offset = 0;
      while (offset + frameByteSize <= combined.length) {
        const slice = combined.subarray(offset, offset + frameByteSize);
        handleDecodedFrame(actualDecodedFrames, slice);
        actualDecodedFrames += 1;
        offset += frameByteSize;
      }
      leftover =
        offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    });

    void managed.exitPromise.then((outcome) => {
      clearTimeout(timer);
      input.abortSignal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (outcome.code !== 0) {
        rejectDecode(
          new Error(`FFmpeg single-pass decode failed (${outcome.code}): ${stderrText.trim()}`),
        );
        return;
      }
      resolveDecode();
    });
  });

  if (unexpectedBlackFrame !== undefined)
    throw new Error('MEDIA_UNEXPECTED_BLACK_FRAME: ' + unexpectedBlackFrame);
  if (actualDecodedFrames !== input.expectedFrameCount) {
    throw new Error(
      `Decoded frame count mismatch: expected ${input.expectedFrameCount}, got ${actualDecodedFrames}`,
    );
  }

  const contactSheet = buildContactSheetRgba(contactSheetTiles, width, height);
  const contactSheetPath = join(input.artifactDir, `${input.prefix}contact-sheet.png`);
  writeEvidence(
    contactSheetPath,
    encodeRgbaToPng(contactSheet.width, contactSheet.height, contactSheet.rgba),
  );

  const timing = evaluateEncodedStreamTiming({
    frameRate: input.expectedRate,
    expectedFrameCount: input.expectedFrameCount,
    actualFrameCount: actualDecodedFrames,
    videoFirstPtsUs,
    videoEndPtsUs,
    ...(audioFirstPtsUs === undefined ? {} : { audioFirstPtsUs }),
    audioPrimingSamples,
    audioSampleRate,
  });

  const samplePts = seamSelection.selected.map((s) =>
    Math.round((s.frameIndex * 1_000_000 * input.expectedRate.den) / input.expectedRate.num),
  );

  return {
    probe: {
      width,
      height,
      frameCount: actualDecodedFrames,
      rate: `${input.expectedRate.num}/${input.expectedRate.den}`,
      durationUs: timing.expectedEndPtsUs,
      videoFirstPtsUs,
      videoEndPtsUs,
      audioChannels,
      audioSampleRate,
      audioFirstPtsUs,
      audioPrimingSamples,
      primingCompensationUs: timing.primingCompensationUs,
      avSyncOffsetUs: timing.avSyncOffsetUs,
      avSyncWithinOneFrame: timing.avSyncWithinOneFrame,
      samplePts,
      audioPeakDb,
    },
    contactSheetPath,
    qcSha256,
    stagedEvidence,
    seamFrames,
    omittedSeams: seamSelection.omittedSeams,
    textCrops: textCropFiles.map((c) => c.path),
    textCropFiles,
    proofFrame: { frameIndex: seamSelection.proofFrameIndex, path: proofFramePath },
  };
}

function witness(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n)
    throw new Error('RENDER_STAGE_CHANGED');
  // The inode, volume and creation time survive same-volume rename. ctime
  // can change on rename, so only include it in the transient read fence.
  const identity = createHash('sha256')
    .update([stat.dev, stat.ino, stat.birthtimeNs].join(':'))
    .digest('hex');
  return {
    identity,
    size: Number(stat.size),
    version: [identity, stat.ctimeNs, stat.mtimeNs, stat.size].join(':'),
  };
}

export function filmDescriptorWitness(fd: number) {
  return witness(fstatSync(fd, { bigint: true }));
}

export function filmFileWitness(path: string) {
  return witness(lstatSync(path, { bigint: true }));
}

export function hashFilmFile(
  path: string,
  options: { copyFd?: number; checkBudget?: () => void; expectedVersion?: string } = {},
) {
  const before = filmFileWitness(path);
  if (options.expectedVersion !== undefined && before.version !== options.expectedVersion)
    throw new Error('RENDER_STAGE_CHANGED');
  const fd = openSync(path, 'r');
  try {
    const start = fstatSync(fd, { bigint: true });
    if (witness(start).version !== before.version) throw new Error('RENDER_STAGE_CHANGED');
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, Number(start.size))));
    let remaining = start.size;
    while (remaining > 0n) {
      options.checkBudget?.();
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, Number(remaining)), null);
      if (!count) throw new Error('RENDER_STAGE_CHANGED');
      remaining -= BigInt(count);
      hash.update(chunk.subarray(0, count));
      if (options.copyFd !== undefined) {
        let offset = 0;
        while (offset < count) {
          const written = writeSync(options.copyFd, chunk, offset, count - offset, null);
          if (!written) throw new Error('RENDER_SHORT_WRITE');
          offset += written;
        }
      }
    }
    if (
      witness(fstatSync(fd, { bigint: true })).version !== before.version ||
      filmFileWitness(path).version !== before.version
    )
      throw new Error('RENDER_STAGE_CHANGED');
    return { ...before, sha256: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}

export function verifyQcEvidence(digests: Readonly<Record<string, string>>): boolean {
  try {
    const files = Object.entries(digests);
    return (
      files.length > 0 && files.every(([path, digest]) => hashFilmFile(path).sha256 === digest)
    );
  } catch {
    return false;
  }
}

export function sha256HexFileBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}
