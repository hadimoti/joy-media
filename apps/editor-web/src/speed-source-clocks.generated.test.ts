import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AudioSample, AudioSampleSink, InputAudioTrack } from 'mediabunny';
import { afterEach, expect, it, vi } from 'vitest';
import {
  assertEquivalentSpeedSourceTiming,
  probeSpeedSourceClocks,
} from './speed-source-clocks.js';

it('compares 90-second generated MP4 video packet clocks independently of equal-length content bytes', async () => {
  vi.stubGlobal(
    'VideoDecoder',
    class {
      static async isConfigSupported(config: unknown) {
        return { supported: true, config };
      }
    },
  );
  const dir = mkdtempSync(join(tmpdir(), 'joy-speed-clock-'));
  try {
    const generate = (name: string, color: string, fps: number) => {
      const path = join(dir, name + '.mp4');
      const result = spawnSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          `color=c=${color}:s=32x32:r=${fps}:d=90`,
          '-an',
          '-c:v',
          'libx264',
          '-bf',
          '0',
          '-g',
          '1',
          '-y',
          path,
        ],
        { encoding: 'utf8' },
      );
      if (result.status !== 0) throw new Error(result.stderr || String(result.error));
      return readFileSync(path);
    };
    const a = generate('a', 'red', 10),
      b = generate('b', 'blue', 10),
      c = generate('c', 'green', 5);
    const length = Math.max(a.length, b.length);
    const sameLength = (data: Buffer) =>
      new Blob([new Uint8Array(Buffer.concat([data, Buffer.alloc(length - data.length)]))]);
    const first = sameLength(a),
      second = sameLength(b);
    expect(first.size).toBe(second.size);
    expect(a.equals(b)).toBe(false);
    const signal = new AbortController().signal;
    const clocks = await probeSpeedSourceClocks(first, signal);
    await expect(
      assertEquivalentSpeedSourceTiming(first, second, clocks, signal),
    ).resolves.toBeUndefined();
    await expect(
      assertEquivalentSpeedSourceTiming(first, new Blob([new Uint8Array(c)]), clocks, signal),
    ).rejects.toThrow(/timing|clock/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it('allows 90-second AAC priming and padding but requires the complete audible schedule', async () => {
  class DecoderCapability {
    static async isConfigSupported(config: unknown) {
      return { supported: true, config };
    }
  }
  vi.stubGlobal('VideoDecoder', DecoderCapability);
  vi.stubGlobal('AudioDecoder', DecoderCapability);
  const dir = mkdtempSync(join(tmpdir(), 'joy-speed-aac-'));
  try {
    const path = join(dir, 'aac.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=s=32x32:r=10:d=90',
        '-f',
        'lavfi',
        '-i',
        'sine=sample_rate=48000:duration=90',
        '-c:v',
        'libx264',
        '-bf',
        '0',
        '-c:a',
        'aac',
        '-y',
        path,
      ],
      { encoding: 'utf8' },
    );
    if (generated.status !== 0) throw new Error(generated.stderr || String(generated.error));
    const blob = new Blob([new Uint8Array(readFileSync(path))]);
    const signal = new AbortController().signal;
    const clocks = await probeSpeedSourceClocks(blob, signal);
    expect(clocks.audioSampleRate).toBe(48_000);

    // Match the native decoder's frame size, including a full final decoded frame.
    let decodeGap = false;
    const frames = vi.spyOn(AudioSampleSink.prototype, 'samples');
    frames.mockImplementation(async function* () {
      for (let start = -1024; start < 90 * 48_000; start += 1024) {
        if (decodeGap && start === 1024) continue;
        yield new AudioSample({
          data: new Float32Array(1024),
          format: 'f32',
          numberOfChannels: 1,
          sampleRate: 48_000,
          timestamp: start / 48_000,
        });
      }
    });
    await expect(
      assertEquivalentSpeedSourceTiming(blob, blob, clocks, signal, 90_000_000),
    ).resolves.toBeUndefined();
    decodeGap = true;
    await expect(
      assertEquivalentSpeedSourceTiming(blob, blob, clocks, signal, 90_000_000),
    ).rejects.toThrow('Replacement audio coverage cannot be verified.');

    // Both originals advertise the same delayed or truncated audio track.
    // Agreement alone cannot make audio available at either video boundary.
    const firstTimestamp = vi
      .spyOn(InputAudioTrack.prototype, 'getFirstTimestamp')
      .mockResolvedValue(0.125);
    await expect(
      assertEquivalentSpeedSourceTiming(blob, blob, clocks, signal, 90_000_000),
    ).rejects.toThrow('Replacement audio does not cover the full video source.');
    firstTimestamp.mockRestore();
    vi.spyOn(InputAudioTrack.prototype, 'computeDuration').mockResolvedValue(89.875);
    await expect(
      assertEquivalentSpeedSourceTiming(blob, blob, clocks, signal, 90_000_000),
    ).rejects.toThrow('Replacement audio does not cover the full video source.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
