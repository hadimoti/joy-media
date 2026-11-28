import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeLookPcm } from '../../../apps/cli/src/commands/look-audio-native.js';
import { decodeHeadlessLookAudio } from '../../../apps/editor-web/src/headless-look-audio.js';

function receipt(bytes: Buffer, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind: 'decoded-look-audio',
    format: 'f32le-planar',
    sampleRate: 48000,
    channels: 1,
    frames: bytes.length / 4,
    firstSample: 0,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...extra,
  };
}
describe('Look packaged codec boundary', () => {
  it('preserves planar stereo samples, original rate and the exact source origin', async () => {
    const input = new Uint8Array([1, 2, 3]).buffer;
    const window = { sourceInUs: 100_000, durationUs: 100_000 };
    const result = await decodeHeadlessLookAudio(input, window, async (value, range) => {
      expect(value).toBe(input);
      expect(range).toEqual(window);
      return {
        sampleRate: 44100,
        firstSample: 4410,
        channels: [new Float32Array([0.5, -0.25, 0]), new Float32Array([-0.75, 0.125, 1])],
      };
    });
    const bytes = Buffer.from(result.bytes);
    const decoded = decodeLookPcm(
      receipt(bytes, {
        sampleRate: result.sampleRate,
        channels: result.channels,
        frames: result.frames,
        firstSample: result.firstSample,
      }),
      bytes,
    );
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.firstSample).toBe(4410);
    expect(Array.from(decoded.channels[0]!)).toEqual([0.5, -0.25, 0]);
    expect(Array.from(decoded.channels[1]!)).toEqual([-0.75, 0.125, 1]);
  });
  it.each([
    { channels: 3 },
    { sampleRate: 0 },
    { frames: 0 },
    { firstSample: -1 },
    { firstSample: 0.5 },
    { sha256: '0'.repeat(64) },
    { format: 'anything' },
    { bytes: 0 },
  ])('rejects a malformed or mismatched receipt %j', (extra) => {
    const bytes = Buffer.alloc(8);
    bytes.writeFloatLE(0.5, 0);
    expect(() => decodeLookPcm(receipt(bytes, extra), bytes)).toThrow(/valid bounded PCM/);
  });
  it('rejects non-finite output even when its byte digest matches', () => {
    const bytes = Buffer.alloc(4);
    bytes.writeFloatLE(Number.NaN);
    expect(() => decodeLookPcm(receipt(bytes), bytes)).toThrow(/non-finite/);
  });
  it('rejects a substituted source window and mismatched channel lengths', async () => {
    for (const changed of [
      { firstSample: 1, channels: [new Float32Array(1)] },
      { firstSample: 0, channels: [new Float32Array(1), new Float32Array(2)] },
    ]) {
      await expect(
        decodeHeadlessLookAudio(
          new Uint8Array([1]).buffer,
          { sourceInUs: 0, durationUs: 1000 },
          async () => ({ ...changed, sampleRate: 48000 }),
        ),
      ).rejects.toThrow();
    }
  });
  it('propagates a streaming decoder failure without serializing a result', async () => {
    await expect(
      decodeHeadlessLookAudio(
        new Uint8Array([1]).buffer,
        { sourceInUs: 0, durationUs: 1000 },
        async () => {
          throw new Error('codec rejected');
        },
      ),
    ).rejects.toThrow('codec rejected');
  });
  it('refuses empty input before starting the decoder', async () => {
    let started = false;
    await expect(
      decodeHeadlessLookAudio(new ArrayBuffer(0), { sourceInUs: 0, durationUs: 1000 }, async () => {
        started = true;
        throw new Error('must not start');
      }),
    ).rejects.toThrow(/encoded byte limit/);
    expect(started).toBe(false);
  });
});
