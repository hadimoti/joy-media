import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as NodeFs from 'node:fs';
import { expect, it, vi } from 'vitest';
import {
  assertProresDiskHeadroom,
  encodeNativeProres,
  PRORES_CLEANUP_UNCONFIRMED,
  PRORES_FILE_LIMIT_BYTES,
  verifyNativeProres,
} from './native-prores.js';

const disk = vi.hoisted(() => ({ free: undefined as bigint | undefined, fail: false }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof NodeFs>();
  return {
    ...actual,
    statfsSync: (...args: Parameters<typeof actual.statfsSync>) => {
      if (disk.fail) throw new Error('unavailable');
      if (disk.free !== undefined) return { bsize: 1n, bavail: disk.free };
      return actual.statfsSync(...args);
    },
  };
});

it('requires real staging-volume headroom and keeps the ProRes bound separate from MP4', () => {
  expect(PRORES_FILE_LIMIT_BYTES).toBe(32 * 1024 ** 3);
  expect(PRORES_CLEANUP_UNCONFIRMED).toMatch(/ProRes/);
  try {
    disk.free = 1024n ** 3n + 99n;
    expect(() => assertProresDiskHeadroom('synthetic', 100)).toThrow(/not enough free space/i);
    disk.free = 1024n ** 3n + 100n;
    expect(() => assertProresDiskHeadroom('synthetic', 100)).not.toThrow();
    disk.fail = true;
    expect(() => assertProresDiskHeadroom('synthetic')).toThrow(/unable to check free space/i);
  } finally {
    disk.free = undefined;
    disk.fail = false;
  }
});

it('encodes and fully checks synthetic transparent ProRes and PCM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'joy-prores-'));
  try {
    const png = join(dir, 'frame.png');
    const frames = join(dir, 'frames.pngstream');
    const pcm = join(dir, 'audio.f32');
    const output = join(dir, 'output.mov');
    const generated = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=320x180',
      '-vf',
      'format=rgba,colorchannelmixer=aa=0.5',
      '-frames:v',
      '1',
      '-threads',
      '1',
      png,
    ]);
    expect(generated.status, generated.stderr.toString()).toBe(0);
    const image = readFileSync(png);
    writeFileSync(frames, Buffer.concat(Array(6).fill(image)));
    writeFileSync(pcm, Buffer.alloc(9610 * 2 * 4));
    const result = await encodeNativeProres(
      frames,
      pcm,
      output,
      {
        width: 320,
        height: 180,
        frameCount: 6,
        rate: { num: 30000, den: 1001 },
        durationUs: 200200,
        audioFrames: 9610,
      },
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      container: 'mov',
      videoCodec: 'prores',
      alpha: true,
      audioCodec: 'pcm_s24le',
      decodedFrames: 6,
      decodedAudioFrames: 9610,
      sampleRate: 48000,
    });
    const probe = spawnSync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-read_intervals',
      '%+#1',
      '-show_entries',
      'stream=color_range,color_space,color_transfer,color_primaries:frame=color_range',
      '-of',
      'json',
      output,
    ]);
    expect(probe.status, probe.stderr.toString()).toBe(0);
    const probed = JSON.parse(probe.stdout.toString()) as {
      streams: Array<Record<string, unknown>>;
      frames?: Array<Record<string, unknown>>;
    };
    expect(probed.streams[0]).toMatchObject({
      color_space: 'bt709',
      color_transfer: 'iec61966-2-1',
      color_primaries: 'bt709',
    });
    expect(probed.streams[0]?.color_range ?? probed.frames?.[0]?.color_range).toBe('tv');
    const alpha = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      output,
      '-vf',
      'alphaextract',
      '-frames:v',
      '1',
      '-pix_fmt',
      'gray',
      '-f',
      'rawvideo',
      '-',
    ]);
    expect(alpha.status, alpha.stderr.toString()).toBe(0);
    expect(alpha.stdout.length).toBe(320 * 180);
    expect(alpha.stdout[0]).toBeGreaterThan(120);
    expect(alpha.stdout[0]).toBeLessThan(136);
    const legacy = join(dir, 'legacy.mov');
    const oldEncoder = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'image2pipe',
      '-framerate',
      '30000/1001',
      '-c:v',
      'png',
      '-i',
      frames,
      '-f',
      'f32le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      pcm,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'prores_ks',
      '-profile:v',
      '4',
      '-pix_fmt',
      'yuva444p10le',
      '-alpha_bits',
      '16',
      '-c:a',
      'pcm_s24le',
      '-f',
      'mov',
      legacy,
    ]);
    expect(oldEncoder.status, oldEncoder.stderr.toString()).toBe(0);
    expect((await verifyNativeProres(legacy, new AbortController().signal)).artifact).toMatchObject(
      { videoCodec: 'prores', decodedFrames: 6, decodedAudioFrames: 9610 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
