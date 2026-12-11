import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { browserRemuxArgs } from './index.js';

describe('browser remux stream selection', () => {
  it('remuxes a video-only input without requiring an audio stream', () => {
    const fixture = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=64x36:r=5:d=1',
      '-c:v',
      'ffv1',
      '-f',
      'matroska',
      'pipe:1',
    ]);
    expect(fixture.status, fixture.stderr?.toString()).toBe(0);
    const args = [...browserRemuxArgs('pipe:0', 'pipe:1', 5, 5, false)];
    args.splice(args.length - 1, 0, '-f', 'matroska');
    const output = spawnSync('ffmpeg', args, { input: fixture.stdout });
    expect(output.status, output.stderr?.toString()).toBe(0);
  });

  it('encodes the first video and audio even when secondary streams are default', () => {
    const fixture = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=red:s=64x36:r=5:d=1',
        '-f',
        'lavfi',
        '-i',
        'color=blue:s=128x72:r=5:d=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100:duration=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:sample_rate=48000:duration=1',
        '-map',
        '0:v',
        '-map',
        '1:v',
        '-map',
        '2:a',
        '-map',
        '3:a',
        '-disposition:v:0',
        '0',
        '-disposition:v:1',
        'default',
        '-disposition:a:0',
        '0',
        '-disposition:a:1',
        'default',
        '-c:v',
        'ffv1',
        '-c:a',
        'pcm_s16le',
        '-f',
        'matroska',
        'pipe:1',
      ],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    expect(fixture.status, fixture.stderr?.toString()).toBe(0);

    const args = [...browserRemuxArgs('pipe:0', 'pipe:1', 5, undefined, false)];
    args.splice(args.length - 1, 0, '-f', 'matroska');
    const output = spawnSync('ffmpeg', args, { input: fixture.stdout, maxBuffer: 8 * 1024 * 1024 });
    expect(output.status, output.stderr?.toString()).toBe(0);
    const probe = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height,sample_rate',
        '-of',
        'json',
        'pipe:0',
      ],
      { input: output.stdout },
    );
    expect(probe.status, probe.stderr?.toString()).toBe(0);
    const streams = (JSON.parse(probe.stdout.toString()) as { streams: object[] }).streams;
    expect(streams).toEqual([
      { codec_type: 'video', width: 64, height: 36 },
      { codec_type: 'audio', sample_rate: '44100' },
    ]);
  });
});
