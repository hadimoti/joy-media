import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Sha256, sha256Bytes } from './sha256.js';
import { decodeWaveformPeakFile, WaveformPeakPyramidBuilder } from './waveform-peak-file.js';
import {
  extractWavWaveformPeaks,
  inspectWavWaveformSource,
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
} from './waveform-wav.js';

function riffChunk(name: string, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(8);
  header.write(name, 'ascii');
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)]);
}

function wav(
  format: number,
  bits: number,
  rate: number,
  channels: number,
  pcm: Buffer,
  extensible = false,
) {
  const fmt = Buffer.alloc(extensible ? 40 : 16);
  const align = channels * (bits / 8);
  fmt.writeUInt16LE(extensible ? 0xfffe : format, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * align, 8);
  fmt.writeUInt16LE(align, 12);
  fmt.writeUInt16LE(bits, 14);
  if (extensible) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(bits, 18);
    fmt.writeUInt32LE(format, 24);
    fmt.set([0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113], 28);
  }
  const payload = Buffer.concat([
    Buffer.from('WAVE'),
    riffChunk('JUNK', Buffer.from([1, 2, 3])),
    riffChunk('fmt ', fmt),
    riffChunk('data', pcm),
    riffChunk('LIST', Buffer.from('INFO!')),
  ]);
  return riffChunk('RIFF', payload);
}

function witness(bytes: Uint8Array) {
  return { sha256: createHash('sha256').update(bytes).digest('hex'), sourceBytes: bytes.length };
}

async function* split(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += size)
    yield bytes.subarray(offset, offset + size);
}

describe('verified RIFF waveform extraction', () => {
  it('derives trusted PCM layout only after reading and verifying even the trailing metadata', async () => {
    const pcm = Buffer.from([1, 2, 3, 4]);
    const bytes = wav(1, 16, 44_100, 2, pcm);
    const expected = witness(bytes);
    const scan = await inspectWavWaveformSource(expected, split(bytes, 1));
    expect(scan.identity).toMatchObject({
      ...expected,
      channels: 2,
      sampleRate: 44_100,
      sampleCount: 1,
      durationUs: 23,
    });
    expect(scan.dataLength).toBe(4);
    expect(bytes.subarray(scan.dataOffset, scan.dataOffset + scan.dataLength)).toEqual(pcm);
    expect(new DataView(scan.format.buffer).getUint16(12, true)).toBe(4);
    bytes[bytes.length - 2] = bytes[bytes.length - 2]! ^ 1;
    await expect(inspectWavWaveformSource(expected, split(bytes, 1))).rejects.toMatchObject({
      code: 'WAV_SOURCE_CHANGED',
    });
  });
  it.each([
    { format: 1, bits: 8, rate: 8000, extensible: false },
    { format: 1, bits: 16, rate: 48_000, extensible: false },
    { format: 1, bits: 24, rate: 44_100, extensible: true },
    { format: 1, bits: 32, rate: 96_000, extensible: false },
    { format: 3, bits: 32, rate: 48_000, extensible: true },
  ])(
    'preserves $bits-bit format $format samples/channels at $rate Hz with one-byte chunks',
    async ({ format, bits, rate, extensible }) => {
      const planar = [
        [-1, 0, 0.75],
        [0.5, -0.75, -0.25],
        [0, 0, 0],
      ];
      const pcm = Buffer.alloc(9 * (bits / 8));
      for (let i = 0; i < 9; i++) {
        const sample = planar[i % 3]![Math.floor(i / 3)]!;
        const at = i * (bits / 8);
        if (format === 3) pcm.writeFloatLE(sample, at);
        else if (bits === 8) pcm.writeUInt8((sample + 1) * 128, at);
        else pcm.writeIntLE(sample * 2 ** (bits - 1), at, bits / 8);
      }
      const source = wav(format, bits, rate, 3, pcm, extensible);
      const expected = { ...witness(source), durationUs: 3001 };
      const extracted = await extractWavWaveformPeaks(expected, split(source, 1));
      expect(extracted.identity).toMatchObject({
        ...expected,
        channels: 3,
        streamIndex: 0,
        sampleRate: rate,
        sampleCount: 3,
      });
      const builder = new WaveformPeakPyramidBuilder(extracted.identity);
      builder.add(
        planar.map((channel) => Float32Array.from(channel)),
        0,
      );
      expect(extracted.bytes).toEqual(builder.finish());
    },
  );

  it('keeps samples either side of the PCM buffer boundary and final partial group', async () => {
    const frames = 16_387;
    const pcm = Buffer.alloc(frames * 4);
    pcm.writeInt16LE(-32_768, 16_383 * 4);
    pcm.writeInt16LE(32_767, 16_384 * 4 + 2);
    pcm.writeInt16LE(-16_384, (frames - 1) * 4 + 2);
    const source = wav(1, 16, 48_000, 2, pcm);
    const result = await extractWavWaveformPeaks(witness(source), split(source, 4093));
    expect(result.identity.sampleCount).toBe(frames);
    expect(result.identity.durationUs).toBe(Math.ceil((frames * 1_000_000) / 48_000));
    const { levels } = decodeWaveformPeakFile(result.bytes, result.identity);
    const fine = levels[0]!;
    expect(fine.channels[0]![Math.floor((16_383 * 256) / 48_000)]!.min).toBe(-1);
    expect(fine.channels[1]!.at(-1)?.max).toBeCloseTo(32_767 / 32_768, 4);
    expect(fine.channels[1]!.at(-1)?.min).toBe(-0.5);
  });

  it('refuses truncated, substituted and oversize-delivered input before returning a cache record', async () => {
    const source = wav(1, 16, 48_000, 1, Buffer.from([1, 2, 3, 4]));
    const expected = witness(source);
    const changed = Buffer.from(source);
    changed[21] = changed[21]! ^ 1;
    await expect(extractWavWaveformPeaks(expected, split(changed, 7))).rejects.toMatchObject({
      code: 'WAV_SOURCE_CHANGED',
    });
    await expect(
      extractWavWaveformPeaks(expected, split(source.subarray(0, -1), 7)),
    ).rejects.toMatchObject({
      code: 'WAV_SOURCE_CHANGED',
    });
    const oversized = Buffer.alloc(MAX_WAVEFORM_WAV_CHUNK_BYTES + 2);
    await expect(
      extractWavWaveformPeaks(witness(oversized), split(oversized, oversized.length)),
    ).rejects.toMatchObject({
      code: 'WAV_LIMIT',
    });
  });

  it('refuses non-PCM formats, inconsistent framing, and nonfinite float PCM', async () => {
    const unsupported = wav(6, 8, 48_000, 1, Buffer.alloc(1));
    await expect(
      extractWavWaveformPeaks(witness(unsupported), split(unsupported, 7)),
    ).rejects.toMatchObject({ code: 'WAV_UNSUPPORTED' });
    const badAlign = wav(1, 24, 48_000, 2, Buffer.alloc(4));
    await expect(
      extractWavWaveformPeaks(witness(badAlign), split(badAlign, 7)),
    ).rejects.toMatchObject({ code: 'WAV_INVALID' });
    const pcm = Buffer.alloc(4);
    pcm.writeFloatLE(NaN);
    const badFloat = wav(3, 32, 48_000, 1, pcm);
    await expect(
      extractWavWaveformPeaks(witness(badFloat), split(badFloat, 7)),
    ).rejects.toMatchObject({ code: 'WAV_INVALID' });
  });

  it('releases the input iterator when cancelled after PCM but before the full-file hash', async () => {
    const source = wav(1, 16, 48_000, 1, Buffer.from([1, 2, 3, 4]));
    const controller = new AbortController();
    let disposed = false;
    const input = (async function* () {
      try {
        yield source.subarray(0, -12);
        controller.abort();
        yield source.subarray(-12);
      } finally {
        disposed = true;
      }
    })();
    await expect(
      extractWavWaveformPeaks(witness(source), input, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(disposed).toBe(true);
  });
});

it.each([0, 55, 56, 63, 64, 65, 193])(
  'matches native SHA-256 across arbitrary fragments of %i bytes',
  async (size) => {
    const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 197 + 31) % 256);
    const expected = witness(bytes).sha256;
    expect(sha256Bytes(bytes)).toBe(expected);
    const state = new Sha256();
    for await (const chunk of split(bytes, 15)) state.update(chunk);
    expect(state.digestHex()).toBe(expected);
  },
);
