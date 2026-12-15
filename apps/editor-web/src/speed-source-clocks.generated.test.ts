import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  assertEquivalentSpeedSourceTiming,
  probeSpeedSourceClocks,
} from './speed-source-clocks.js';

it('compares real generated MP4 video packet clocks independently of equal-length content bytes', async () => {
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
          `color=c=${color}:s=32x32:r=${fps}:d=1`,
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
afterEach(() => vi.unstubAllGlobals());
