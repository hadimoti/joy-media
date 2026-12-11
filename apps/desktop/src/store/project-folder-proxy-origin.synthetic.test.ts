import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { generateFolderProxy } from './project-folder-proxy.js';

// FFprobe timestamp agreement alone does not qualify proxy playback or browser seeking.
it('preserves decoded frame timestamps for a synthetic MP4 with an empty edit', async () => {
  const fixture = fileURLToPath(
    new URL(
      '../../../../packages/test-fixtures/live-director-generated/nonzero-pts-origin.mp4',
      import.meta.url,
    ),
  );
  const original = readFileSync(fixture);
  expect(createHash('sha256').update(original).digest('hex')).toBe(
    'c2fc09042d15b4236ee0466b42350518853b36831a53c68de1da0ba5806c3af2',
  );

  // Inspect the fixture by path so ffprobe can read its original MP4 edit list.
  const trace = spawnSync('ffprobe', ['-v', 'trace', '-i', fixture], {
    encoding: 'utf8',
    timeout: 15000,
  });
  expect(trace.status).toBe(0);
  expect(trace.stderr).toMatch(/type:'elst'/u);
  expect(trace.stderr).toMatch(/duration=2000 time=-1 rate=1\.000000/u);

  const probe = (bytes: Uint8Array): number[] => {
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
        'pipe:0',
      ],
      { input: bytes, timeout: 15000 },
    );
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout.toString()) as {
      frames: Array<{ best_effort_timestamp_time: string }>;
    };
    const times = parsed.frames.map((frame) => Number(frame.best_effort_timestamp_time));
    expect(times.every(Number.isFinite)).toBe(true);
    return times;
  };

  const sourceTimes = probe(original);
  const proxyTimes = probe(await generateFolderProxy(original, 120));
  expect(sourceTimes).toHaveLength(12);
  expect(proxyTimes).toHaveLength(sourceTimes.length);
  expect(sourceTimes[0]).toBeCloseTo(2, 6);
  for (let i = 0; i < sourceTimes.length; i++) {
    expect(proxyTimes[i]!).toBeCloseTo(sourceTimes[i]!, 3);
  }
}, 90000);
