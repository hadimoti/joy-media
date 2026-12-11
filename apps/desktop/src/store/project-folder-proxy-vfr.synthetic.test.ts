import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { generateFolderProxy } from './project-folder-proxy.js';

// Decoded timestamps do not establish browser duration or seek equivalence.
it('preserves every decoded timestamp of the numbered VFR fixture, including its final frame', async () => {
  const path = fileURLToPath(
    new URL(
      '../../../../packages/test-fixtures/live-director-generated/vfr-numbered.mp4',
      import.meta.url,
    ),
  );
  const original = readFileSync(path);
  expect(createHash('sha256').update(original).digest('hex')).toBe(
    'cb756c5431e83480f8b58a6419429a646f51085de14f4d2893ac10f0d0129efd',
  );

  const timestamps = (input: string | Uint8Array): number[] => {
    const result = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'frame=best_effort_timestamp_time',
        '-of',
        'json',
        typeof input === 'string' ? input : 'pipe:0',
      ],
      { input: typeof input === 'string' ? undefined : input, timeout: 15000 },
    );
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout.toString()) as {
      frames: Array<{ best_effort_timestamp_time?: string }>;
    };
    const times = parsed.frames.map((frame) => Number(frame.best_effort_timestamp_time));
    expect(times.every(Number.isFinite)).toBe(true);
    return times;
  };

  const duration = (input: Uint8Array): number => {
    const result = spawnSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', 'pipe:0'],
      { input, timeout: 15000 },
    );
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout.toString()) as { format: { duration?: string } };
    const value = Number(parsed.format.duration);
    expect(Number.isFinite(value)).toBe(true);
    return value;
  };

  const proxy = await generateFolderProxy(original, 120);
  const sourceTimes = timestamps(path);
  const proxyTimes = timestamps(proxy);
  const fixtureTicks = [0, 512, 2560, 3072, 7168, 7680, 14848, 23040];
  expect(sourceTimes).toHaveLength(fixtureTicks.length);
  expect(proxyTimes).toHaveLength(fixtureTicks.length);
  for (let i = 0; i < fixtureTicks.length; i++) {
    expect(sourceTimes[i]!).toBeCloseTo(fixtureTicks[i]! / 15360, 5);
    expect(proxyTimes[i]!).toBeCloseTo(sourceTimes[i]!, 3);
  }
  expect(duration(proxy)).toBeCloseTo(duration(original), 3);
}, 90000);
