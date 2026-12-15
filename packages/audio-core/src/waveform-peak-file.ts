import type { WaveformBucket } from './audio.js';
import { encodeWaveformPeaks, decodeWaveformPeaks } from './peaks.js';
import { sha256Bytes } from './sha256.js';

// v1: fixed header and directory, channel-major int16 LE pairs, then SHA-256
// of every preceding byte. Identity is supplied by the already verified source owner.
const HEADER = 88;
const ENTRY = 24;
const RATES = [256, 64, 16, 4] as const;
const DATA = HEADER + ENTRY * RATES.length;
const DIGEST = 32;
const MAX_BYTES = 64 * 1024 * 1024;

export interface WaveformPeakIdentity {
  readonly sha256: string;
  readonly sourceBytes: number;
  readonly streamIndex: number;
  readonly decoderVersion: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly sampleCount: number;
  readonly durationUs: number;
}
export interface WaveformPeakLevel {
  readonly bucketsPerSecond: number;
  readonly channels: readonly (readonly WaveformBucket[])[];
}
export interface WaveformPeakFile {
  readonly identity: WaveformPeakIdentity;
  readonly levels: readonly WaveformPeakLevel[];
}
function fail(): never {
  throw new RangeError('Invalid or stale jwpk file');
}
function int(value: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail();
}
function validateIdentity(i: WaveformPeakIdentity) {
  if (!/^[0-9a-f]{64}$/.test(i.sha256)) fail();
  int(i.sourceBytes, 1);
  int(i.streamIndex, 0, 0xffffffff);
  int(i.decoderVersion, 1, 0xffffffff);
  int(i.sampleRate, 1, 0xffffffff);
  int(i.channels, 1, 32);
  int(i.sampleCount, 1);
  int(i.durationUs, 1);
}
function count(i: WaveformPeakIdentity, rate: number): number {
  const n =
    (BigInt(i.sampleCount) * BigInt(rate) + BigInt(i.sampleRate) - 1n) / BigInt(i.sampleRate);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  return Number(n);
}
function u64(v: DataView, offset: number): number {
  const n = v.getBigUint64(offset, true);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  return Number(n);
}
function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from({ length: hex.length / 2 }, (_, n) =>
    parseInt(hex.slice(n * 2, n * 2 + 2), 16),
  );
}
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function encodeWaveformPeakFile(file: WaveformPeakFile): Uint8Array {
  const i = file.identity;
  validateIdentity(i);
  if (file.levels.length !== RATES.length) fail();
  let total = DATA + DIGEST;
  for (let k = 0; k < RATES.length; k++) {
    const level = file.levels[k]!;
    const expected = count(i, RATES[k]!);
    if (
      level.bucketsPerSecond !== RATES[k] ||
      level.channels.length !== i.channels ||
      level.channels.some((c) => c.length !== expected)
    )
      fail();
    for (const channel of level.channels)
      for (const p of channel)
        if (
          !Number.isFinite(p.min) ||
          !Number.isFinite(p.max) ||
          p.min < -1 ||
          p.max > 1 ||
          p.min > p.max
        )
          fail();
    total += expected * i.channels * 4;
    if (!Number.isSafeInteger(total) || total > MAX_BYTES) fail();
  }
  const bytes = new Uint8Array(total);
  const v = new DataView(bytes.buffer);
  bytes.set([0x4a, 0x57, 0x50, 0x4b]);
  v.setUint16(4, 1, true);
  v.setUint16(6, HEADER, true);
  v.setUint32(8, i.sampleRate, true);
  v.setUint16(12, i.channels, true);
  v.setUint16(14, 1, true); // preserve channels
  v.setUint32(16, i.streamIndex, true);
  v.setUint32(20, i.decoderVersion, true);
  v.setBigUint64(24, BigInt(i.sourceBytes), true);
  v.setBigUint64(32, BigInt(i.sampleCount), true);
  v.setBigUint64(40, BigInt(i.durationUs), true);
  bytes.set(hexBytes(i.sha256), 48);
  v.setUint32(80, RATES.length, true);
  v.setUint32(84, 0, true);
  let offset = DATA;
  for (let k = 0; k < RATES.length; k++) {
    const level = file.levels[k]!;
    const n = count(i, RATES[k]!);
    const size = n * i.channels * 4;
    const pos = HEADER + k * ENTRY;
    v.setUint32(pos, RATES[k]!, true);
    v.setUint32(pos + 4, 0, true);
    v.setBigUint64(pos + 8, BigInt(n), true);
    v.setBigUint64(pos + 16, BigInt(offset), true);
    for (const channel of level.channels) {
      const encoded = encodeWaveformPeaks(channel);
      bytes.set(encoded, offset);
      offset += encoded.length;
    }
    if (offset > total - DIGEST || size !== n * i.channels * 4) fail();
  }
  bytes.set(hexBytes(sha256Bytes(bytes.subarray(0, total - DIGEST))), total - DIGEST);
  return bytes;
}

/** Decoding requires a caller-owned verified source identity, to reject stale cache generations. */
export function decodeWaveformPeakFile(
  bytes: Uint8Array,
  expected: WaveformPeakIdentity,
): WaveformPeakFile {
  validateIdentity(expected);
  if (bytes.length < DATA + DIGEST || bytes.length > MAX_BYTES) fail();
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    toHex(bytes.subarray(0, 4)) !== '4a57504b' ||
    v.getUint16(4, true) !== 1 ||
    v.getUint16(6, true) !== HEADER ||
    v.getUint16(14, true) !== 1 ||
    v.getUint32(80, true) !== 4 ||
    v.getUint32(84, true) !== 0
  )
    fail();
  if (
    toHex(bytes.subarray(bytes.length - DIGEST)) !==
    sha256Bytes(bytes.subarray(0, bytes.length - DIGEST))
  )
    fail();
  const identity: WaveformPeakIdentity = {
    sha256: toHex(bytes.subarray(48, 80)),
    sourceBytes: u64(v, 24),
    sampleCount: u64(v, 32),
    durationUs: u64(v, 40),
    sampleRate: v.getUint32(8, true),
    channels: v.getUint16(12, true),
    streamIndex: v.getUint32(16, true),
    decoderVersion: v.getUint32(20, true),
  };
  validateIdentity(identity);
  if (
    (Object.keys(identity) as (keyof WaveformPeakIdentity)[]).some(
      (k) => identity[k] !== expected[k],
    )
  )
    fail();
  let offset = DATA;
  const levels: WaveformPeakLevel[] = [];
  for (let k = 0; k < RATES.length; k++) {
    const pos = HEADER + k * ENTRY;
    const n = count(identity, RATES[k]!);
    const end = offset + n * identity.channels * 4;
    if (
      v.getUint32(pos, true) !== RATES[k] ||
      v.getUint32(pos + 4, true) !== 0 ||
      u64(v, pos + 8) !== n ||
      u64(v, pos + 16) !== offset ||
      !Number.isSafeInteger(end) ||
      end > bytes.length - DIGEST
    )
      fail();
    const channels: WaveformBucket[][] = [];
    for (let c = 0; c < identity.channels; c++) {
      const decoded = decodeWaveformPeaks(bytes.subarray(offset, offset + n * 4));
      const peaks = decoded.map((p, index) => {
        const min = v.getInt16(offset + index * 4, true);
        const max = v.getInt16(offset + index * 4 + 2, true);
        if (min > max) fail();
        return {
          min: min > 0 ? (p.min * 32768) / 32767 : p.min,
          max: max < 0 ? (p.max * 32767) / 32768 : p.max,
        };
      });
      channels.push(peaks);
      offset += n * 4;
    }
    levels.push({ bucketsPerSecond: RATES[k]!, channels });
  }
  if (offset !== bytes.length - DIGEST) fail();
  return { identity, levels };
}
