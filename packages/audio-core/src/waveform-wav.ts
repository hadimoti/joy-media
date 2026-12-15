import { Sha256 } from './sha256.js';
import {
  MAX_WAVEFORM_PEAK_CHUNK_FRAMES,
  WaveformPeakPyramidBuilder,
  type WaveformPeakIdentity,
} from './waveform-peak-file.js';

export const MAX_WAVEFORM_WAV_CHUNK_BYTES = 64 * 1024;
const MAX_RIFF_BYTES = 0xffffffff + 8;
const MAX_RIFF_CHUNKS = 4096;
const WAV_DECODER_VERSION = 1;

export interface WaveformWavWitness {
  readonly sha256: string;
  readonly sourceBytes: number;
  /** Verified media duration when provided by the source owner. */
  readonly durationUs?: number;
}

export interface ExtractedWaveformPeaks {
  readonly identity: WaveformPeakIdentity;
  readonly bytes: Uint8Array;
}

/** Internal PCM layout from the same bytes whose digest matched the source witness. */
export interface VerifiedWaveformWavScan {
  readonly identity: WaveformPeakIdentity;
  readonly dataOffset: number;
  readonly dataLength: number;
  readonly format: Uint8Array;
}

export type WaveformWavErrorCode =
  'WAV_INVALID' | 'WAV_UNSUPPORTED' | 'WAV_SOURCE_CHANGED' | 'WAV_LIMIT';
export type WaveformWavWorkerReply =
  | { readonly ok: true; readonly peaks: ExtractedWaveformPeaks }
  | { readonly ok: false; readonly code: WaveformWavErrorCode };

export class WaveformWavError extends Error {
  constructor(readonly code: WaveformWavErrorCode) {
    super(code);
  }
}

function fail(code: WaveformWavErrorCode): never {
  throw new WaveformWavError(code);
}

/** Counts and hashes all bytes, including skipped metadata and RIFF padding. */
class WavReader {
  readonly #hash = new Sha256();
  #chunk: Uint8Array = new Uint8Array(0);
  #offset = 0;
  #received = 0;

  constructor(
    private readonly source: AsyncIterator<Uint8Array>,
    private readonly length: number,
    private readonly signal?: AbortSignal,
  ) {}

  async read(length: number): Promise<Uint8Array> {
    const bytes = new Uint8Array(length);
    await this.consume(length, bytes);
    return bytes;
  }

  async consume(length: number, out?: Uint8Array): Promise<void> {
    let written = 0;
    while (written < length) {
      if (this.#offset === this.#chunk.length && !(await this.#next())) fail('WAV_SOURCE_CHANGED');
      const count = Math.min(length - written, this.#chunk.length - this.#offset);
      if (out !== undefined)
        out.set(this.#chunk.subarray(this.#offset, this.#offset + count), written);
      this.#offset += count;
      written += count;
    }
  }

  async verify(expected: string): Promise<void> {
    if (
      this.#offset !== this.#chunk.length ||
      (await this.#next()) ||
      this.#received !== this.length
    )
      fail('WAV_SOURCE_CHANGED');
    if (this.#hash.digestHex() !== expected) fail('WAV_SOURCE_CHANGED');
  }

  async #next(): Promise<boolean> {
    this.signal?.throwIfAborted();
    const part = await this.source.next();
    this.signal?.throwIfAborted();
    if (part.done) return false;
    const bytes = part.value;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) fail('WAV_INVALID');
    if (bytes.byteLength > MAX_WAVEFORM_WAV_CHUNK_BYTES) fail('WAV_LIMIT');
    this.#received += bytes.byteLength;
    if (this.#received > this.length) fail('WAV_SOURCE_CHANGED');
    // Hash and decode the same snapshot even when a producer reuses its buffer.
    this.#chunk = Uint8Array.from(bytes);
    this.#hash.update(this.#chunk);
    this.#offset = 0;
    return true;
  }
}

interface WavFormat {
  readonly channels: number;
  readonly sampleRate: number;
  readonly blockAlign: number;
  readonly bytesPerSample: number;
  readonly readSample: (view: DataView, offset: number) => number;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function fourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

const pcmReaders: Readonly<Record<number, WavFormat['readSample']>> = {
  8: (view, offset) => (view.getUint8(offset) - 128) / 128,
  16: (view, offset) => view.getInt16(offset, true) / 32_768,
  24: (view, offset) =>
    ((view.getInt8(offset + 2) << 16) | (view.getUint8(offset + 1) << 8) | view.getUint8(offset)) /
    8_388_608,
  32: (view, offset) => view.getInt32(offset, true) / 2_147_483_648,
};

export function parseFormat(bytes: Uint8Array): WavFormat {
  if (bytes.length < 16) fail('WAV_INVALID');
  const view = viewOf(bytes);
  let format = view.getUint16(0, true);
  const channels = view.getUint16(2, true);
  const sampleRate = view.getUint32(4, true);
  const byteRate = view.getUint32(8, true);
  const blockAlign = view.getUint16(12, true);
  const bits = view.getUint16(14, true);
  if (format === 0xfffe) {
    if (bytes.length !== 40 || view.getUint16(16, true) !== 22) fail('WAV_INVALID');
    const validBits = view.getUint16(18, true);
    const guidTail = [0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];
    if (validBits !== bits || guidTail.some((value, i) => value !== bytes[28 + i]))
      fail('WAV_UNSUPPORTED');
    format = view.getUint32(24, true);
  } else if (bytes.length !== 16 && (bytes.length !== 18 || view.getUint16(16, true) !== 0)) {
    fail('WAV_UNSUPPORTED');
  }
  const readSample =
    format === 1
      ? pcmReaders[bits]
      : format === 3 && bits === 32
        ? (v: DataView, at: number) => v.getFloat32(at, true)
        : undefined;
  if (!readSample) fail('WAV_UNSUPPORTED');
  const bytesPerSample = bits / 8;
  if (
    channels < 1 ||
    channels > 32 ||
    sampleRate < 1 ||
    blockAlign !== channels * bytesPerSample ||
    byteRate !== sampleRate * blockAlign
  )
    fail('WAV_INVALID');
  return { channels, sampleRate, blockAlign, bytesPerSample, readSample };
}

async function decodeData(
  reader: WavReader,
  format: WavFormat,
  identity: WaveformPeakIdentity,
  signal?: AbortSignal,
): Promise<WaveformPeakPyramidBuilder> {
  let builder: WaveformPeakPyramidBuilder;
  try {
    builder = new WaveformPeakPyramidBuilder(identity, signal);
  } catch (error) {
    if (signal?.aborted || !(error instanceof RangeError)) throw error;
    return fail('WAV_LIMIT');
  }
  const { blockAlign, channels, bytesPerSample, readSample } = format;
  const framesPerBlock = Math.min(
    MAX_WAVEFORM_PEAK_CHUNK_FRAMES,
    Math.floor(MAX_WAVEFORM_WAV_CHUNK_BYTES / blockAlign),
  );
  const buffer = new Uint8Array(framesPerBlock * blockAlign);
  const view = viewOf(buffer);
  const planar = Array.from({ length: channels }, () => new Float32Array(framesPerBlock));
  for (let frame = 0; frame < identity.sampleCount;) {
    const frames = Math.min(framesPerBlock, identity.sampleCount - frame);
    await reader.consume(frames * blockAlign, buffer);
    for (let i = 0; i < frames; i++) {
      for (let channel = 0; channel < channels; channel++) {
        const value = readSample(view, i * blockAlign + channel * bytesPerSample);
        if (!Number.isFinite(value) || value < -1 || value > 1) fail('WAV_INVALID');
        planar[channel]![i] = value;
      }
    }
    builder.add(
      frames === framesPerBlock ? planar : planar.map((channel) => channel.subarray(0, frames)),
      frame,
    );
    frame += frames;
  }
  return builder;
}

/**
 * Decodes bounded source-rate RIFF WAV chunks and verifies the entire source
 * before sealing the peak file. Supports PCM8/16/24/32 and normalized float32,
 * including equivalent extensible WAV headers. No resampling or downmixing.
 */
export async function extractWavWaveformPeaks(
  witness: WaveformWavWitness,
  input: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<ExtractedWaveformPeaks> {
  const { scan, builder } = await scanWavWaveformSource(witness, input, true, signal);
  signal?.throwIfAborted();
  if (!builder) return fail('WAV_INVALID');
  return { identity: scan.identity, bytes: builder.finish() };
}

/** Verifies the complete original and reports its PCM layout without building peaks. */
export async function inspectWavWaveformSource(
  witness: WaveformWavWitness,
  input: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<VerifiedWaveformWavScan> {
  const { scan } = await scanWavWaveformSource(witness, input, false, signal);
  signal?.throwIfAborted();
  return scan;
}

async function scanWavWaveformSource(
  witness: WaveformWavWitness,
  input: AsyncIterable<Uint8Array>,
  buildPeaks: boolean,
  signal?: AbortSignal,
) {
  const { sha256, sourceBytes, durationUs } = witness;
  if (
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    !Number.isSafeInteger(sourceBytes) ||
    sourceBytes < 12 ||
    (durationUs !== undefined && (!Number.isSafeInteger(durationUs) || durationUs < 1))
  )
    fail('WAV_INVALID');
  if (sourceBytes > MAX_RIFF_BYTES) fail('WAV_LIMIT');
  signal?.throwIfAborted();
  const iterator = input[Symbol.asyncIterator]();
  const reader = new WavReader(iterator, sourceBytes, signal);
  try {
    const head = await reader.read(12);
    if (fourCC(head, 0) !== 'RIFF' || fourCC(head, 8) !== 'WAVE') fail('WAV_UNSUPPORTED');
    if (viewOf(head).getUint32(4, true) + 8 !== sourceBytes) fail('WAV_SOURCE_CHANGED');
    let remaining = sourceBytes - 12;
    let chunkCount = 0;
    let formatBytes: Uint8Array | undefined;
    let format: WavFormat | undefined;
    let scan: VerifiedWaveformWavScan | undefined;
    let builder: WaveformPeakPyramidBuilder | undefined;
    while (remaining > 0) {
      if (++chunkCount > MAX_RIFF_CHUNKS) fail('WAV_LIMIT');
      if (remaining < 8) fail('WAV_INVALID');
      const header = await reader.read(8);
      const type = fourCC(header, 0);
      const length = viewOf(header).getUint32(4, true);
      const padded = length + (length % 2);
      remaining -= 8 + padded;
      if (remaining < 0) fail('WAV_INVALID');
      if (type === 'fmt ') {
        if (format !== undefined) fail('WAV_INVALID');
        if (length > 40) fail('WAV_UNSUPPORTED');
        formatBytes = await reader.read(length);
        format = parseFormat(formatBytes);
        if (length % 2 !== 0) await reader.consume(1);
      } else if (type === 'data') {
        if (!format || !formatBytes || scan || length === 0 || length % format.blockAlign !== 0)
          fail('WAV_INVALID');
        const sampleCount = length / format.blockAlign;
        const identity: WaveformPeakIdentity = {
          sha256,
          sourceBytes,
          streamIndex: 0,
          decoderVersion: WAV_DECODER_VERSION,
          channels: format.channels,
          sampleRate: format.sampleRate,
          sampleCount,
          durationUs: durationUs ?? Math.ceil((sampleCount * 1_000_000) / format.sampleRate),
        };
        scan = {
          identity,
          dataOffset: sourceBytes - remaining - padded,
          dataLength: length,
          format: formatBytes,
        };
        if (buildPeaks) builder = await decodeData(reader, format, identity, signal);
        else await reader.consume(length);
        if (length % 2 !== 0) await reader.consume(1);
      } else {
        await reader.consume(padded);
      }
    }
    if (!scan) fail('WAV_INVALID');
    await reader.verify(sha256);
    signal?.throwIfAborted();
    return { scan, builder };
  } finally {
    await iterator.return?.();
  }
}
