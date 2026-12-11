import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import {
  browserRemuxArgs,
  EXPORT_FINAL_ENCODE,
  ffmpegArgs,
  freezeManifest,
  dimensionsForPreset,
  remuxBrowserMp4,
  remuxBrowserMp4Async,
  probeBrowserVideoColor,
  renderFixture,
  renderRgbaFrames,
  verifyExport,
  verifyExportAgainstManifest,
} from './index.js';
describe('deterministic export contract', () => {
  const manifest = {
    projectId: 'p',
    revision: 4,
    width: 64,
    height: 36,
    frameRate: 30,
    durationUs: 100_000,
    preset: 'social-h264-aac',
  } as const;
  it('freezes a manifest and uses argument arrays', () => {
    expect(freezeManifest(manifest)).toEqual(manifest);
    expect(ffmpegArgs(manifest, 'out.mp4')).toContain('libx264');
  });

  it('binds the actual snapped source span while retaining raw marks', () => {
    const requested = {
      ...manifest,
      durationUs: 500500,
      sourceRange: { startUs: 500500, endUs: 1001000 },
      sourceRangeInput: { startUs: 500000, endUs: 1000000 },
    };
    expect(freezeManifest(requested).sourceRange).toEqual(requested.sourceRange);
    expect(() => freezeManifest({ ...requested, durationUs: 500000 })).toThrow(/differs/);
  });

  it('validates the opt-in and combines loudness with the bounded audio filter', () => {
    expect(
      freezeManifest({
        ...manifest,
        audioNormalization: 'ebu-r128',
        audio: { codec: 'aac', sampleRate: 48000, channels: 2, bitrate: 128000 },
      }).audioNormalization,
    ).toBe('ebu-r128');
    expect(() => freezeManifest({ ...manifest, audioNormalization: 'invalid' } as never)).toThrow(
      /normalization/,
    );
    expect(() => freezeManifest({ ...manifest, audioNormalization: 'ebu-r128' })).toThrow(
      /sample rate/,
    );
    expect(() =>
      freezeManifest({
        ...manifest,
        audioNormalization: 'ebu-r128',
        audio: { codec: 'aac', sampleRate: 12345, channels: 2, bitrate: 128000 },
      }),
    ).toThrow(/sample rate/);
    const plain = browserRemuxArgs('in.mp4', 'out.mp4', 30, 30, false);
    const normalized = browserRemuxArgs('in.mp4', 'out.mp4', 30, 30, false, undefined, 'ebu-r128');
    expect(plain[plain.indexOf('-af') + 1]).toBe('asetpts=PTS-STARTPTS,apad');
    expect(normalized.filter((arg) => arg === '-af')).toHaveLength(1);
    expect(normalized[normalized.indexOf('-af') + 1]).toBe(
      'asetpts=PTS-STARTPTS,atrim=duration=1.000000,loudnorm=I=-23:TP=-1:LRA=7,aresample=48000,apad',
    );
  });

  it('measures normalized AAC from the real async Worker remux', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-loudness-fixture-'));
    const input = join(directory, 'input.mp4');
    const output = join(directory, 'output.mp4');
    try {
      const source = spawnSync(
        'ffmpeg',
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=size=64x36:rate=30:duration=4',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=1000:sample_rate=48000:duration=4',
          '-af',
          'volume=0.1',
          '-c:v',
          'libx264',
          '-c:a',
          'aac',
          '-shortest',
          input,
        ],
        { encoding: 'utf8' },
      );
      expect(source.status, source.stderr).toBe(0);
      const probe = await remuxBrowserMp4Async(input, output, 30, 120, {
        audioNormalization: 'ebu-r128',
        audioSampleRate: 48000,
      });
      expect(probe).toMatchObject({ videoCodec: 'h264', audioCodec: 'aac' });
      const rate = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'a:0',
          '-show_entries',
          'stream=sample_rate',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          output,
        ],
        { encoding: 'utf8' },
      );
      expect(rate.status, rate.stderr).toBe(0);
      expect(rate.stdout.trim()).toBe('48000');
      const measurement = spawnSync(
        'ffmpeg',
        ['-i', output, '-filter_complex', 'ebur128=peak=true', '-f', 'null', '-'],
        { encoding: 'utf8' },
      );
      expect(measurement.status, measurement.stderr).toBe(0);
      const values = [...measurement.stderr.matchAll(/\bI:\s*(-?\d+(?:\.\d+)?)\s+LUFS/g)];
      const lufs = Number(values.at(-1)?.[1]);
      expect(lufs).toBeGreaterThan(-24.5);
      expect(lufs).toBeLessThan(-21.5);
      console.info(`Decoded AAC integrated loudness: ${lufs} LUFS`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it('uses a valid H.264 target bitrate and falls back to CRF for invalid values', () => {
    const args = browserRemuxArgs('in.mp4', 'out.mp4', 30, 3, false, 8_000_000);
    expect(args.slice(args.indexOf('-b:v'), args.indexOf('-b:v') + 2)).toEqual(['-b:v', '8000000']);
    expect(args).not.toContain('-crf');
    for (const bitrate of [undefined, 0, -1, 1.5, Number.NaN, 300_000_001]) {
      const fallback = browserRemuxArgs('in.mp4', 'out.mp4', 30, 3, false, bitrate);
      expect(fallback).not.toContain('-b:v');
      expect(fallback.slice(fallback.indexOf('-crf'), fallback.indexOf('-crf') + 2)).toEqual([
        '-crf',
        String(EXPORT_FINAL_ENCODE.crf),
      ]);
    }
  });

  it('encodes and verifies exact HEVC/AAC frames without accepting the wrong codec', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-hevc-fixture-'));
    const input = join(directory, 'input.mp4');
    const output = join(directory, 'output.mp4');
    try {
      renderFixture({ ...manifest, width: 64, height: 64, durationUs: 1_000_000 }, input);
      const result = await remuxBrowserMp4Async(input, output, 30, 30, { videoCodec: 'hevc' });
      expect(result).toMatchObject({ videoCodec: 'hevc', audioCodec: 'aac' });
      expect(() => verifyExport(output)).toThrow(/h264\/aac/);
      expect(() =>
        verifyExportAgainstManifest(input, {
          ...manifest,
          width: 64,
          height: 64,
          durationUs: 1_000_000,
          videoCodec: 'hevc',
        }),
      ).toThrow(/hevc\/aac/);
      expect(() =>
        verifyExportAgainstManifest(output, {
          ...manifest,
          width: 64,
          height: 64,
          durationUs: 1_000_000,
          videoCodec: 'h264',
        }),
      ).toThrow(/h264\/aac/);
      const probe = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-count_frames',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_name,codec_tag_string,profile,pix_fmt,nb_read_frames',
          '-of',
          'json',
          output,
        ],
        { encoding: 'utf8' },
      );
      expect(probe.status, probe.stderr).toBe(0);
      expect(JSON.parse(probe.stdout).streams[0]).toMatchObject({
        codec_name: 'hevc',
        codec_tag_string: 'hvc1',
        profile: 'Main',
        pix_fmt: 'yuv420p',
        nb_read_frames: '30',
      });
      const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', output, '-f', 'null', '-'], {
        encoding: 'utf8',
      });
      expect(decode.status, decode.stderr).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([2_000_000, undefined])(
    'encodes and verifies exact VP9/AAC frames with bitrate %s',
    async (videoBitrate) => {
      const directory = mkdtempSync(join(tmpdir(), 'joy-vp9-fixture-'));
      const input = join(directory, 'input.mp4');
      const output = join(directory, 'output.mp4');
      try {
        renderFixture({ ...manifest, width: 64, height: 64, durationUs: 1_000_000 }, input);
        const result = await remuxBrowserMp4Async(input, output, 30, 30, {
          videoCodec: 'vp9',
          ...(videoBitrate === undefined ? {} : { videoBitrate }),
        });
        expect(result).toMatchObject({ videoCodec: 'vp9', audioCodec: 'aac' });
        expect(() => verifyExport(output)).toThrow(/h264\/aac/);
        const probe = spawnSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-count_frames',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=codec_name,codec_tag_string,profile,pix_fmt,nb_read_frames',
            '-of',
            'json',
            output,
          ],
          { encoding: 'utf8' },
        );
        expect(probe.status, probe.stderr).toBe(0);
        expect(JSON.parse(probe.stdout).streams[0]).toMatchObject({
          codec_name: 'vp9',
          codec_tag_string: 'vp09',
          profile: 'Profile 0',
          pix_fmt: 'yuv420p',
          nb_read_frames: '30',
        });
        const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', output, '-f', 'null', '-'], {
          encoding: 'utf8',
        });
        expect(decode.status, decode.stderr).toBe(0);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it('uses the shared final encode settings on both browser remux paths', () => {
    const args = browserRemuxArgs('staged.mp4', 'output.mp4', 30, 30, false);
    expect(args).toContain('libx264');
    expect(args).toContain('-pix_fmt');
    expect(args).toContain('yuv420p');
    expect(args).toContain('-crf');
    expect(args).toContain(String(EXPORT_FINAL_ENCODE.crf));
    expect(args).toContain('-preset');
    expect(args).toContain(EXPORT_FINAL_ENCODE.preset);
    expect(args).toContain('-b:a');
    expect(args).toContain(EXPORT_FINAL_ENCODE.audioBitrate);
    expect(args.slice(args.indexOf('-vf'), args.indexOf('-af'))).toEqual([
      '-vf',
      'setpts=N/(30*TB),tpad=stop_mode=clone:stop=-1',
    ]);
  });

  it.each([undefined, 30])(
    'bounds decoder, simple-filter and encoder threads with frameCount %s',
    (frameCount) => {
      const args = browserRemuxArgs('staged.mp4', 'output.mp4', 30, frameCount, true);
      const input = args.indexOf('-i');
      expect(args.slice(0, input)).toEqual(['-y', '-filter_threads', '1', '-threads:v', '4']);
      expect(args[input + 1]).toBe('staged.mp4');
      const output = args.slice(input + 2, -1);
      expect(output.slice(output.indexOf('-threads:v'), output.indexOf('-threads:v') + 2)).toEqual([
        '-threads:v',
        '4',
      ]);
      expect(output.indexOf('-threads:v')).toBeGreaterThan(output.indexOf('-c:v'));
      expect(args.filter((arg) => arg === '-threads:v')).toHaveLength(2);
      expect(args.filter((arg) => arg === '-filter_threads')).toHaveLength(1);
      expect(args.at(-1)).toBe('output.mp4');
    },
  );

  it('adds BT.709 limited-range tags only for tagged staged inputs', () => {
    const untaggedArgs = browserRemuxArgs('staged.mp4', 'output.mp4', 30, undefined, false);
    const taggedArgs = browserRemuxArgs('staged.mp4', 'output.mp4', 30, undefined, true);
    expect(untaggedArgs).not.toContain('-color_primaries');
    expect(taggedArgs).toEqual(
      expect.arrayContaining([
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
      ]),
    );
  });

  it('accepts a normal canvas export size', () => {
    expect(freezeManifest({ ...manifest, width: 1920, height: 1080 })).toMatchObject({
      width: 1920,
      height: 1080,
    });
  });

  it('rejects odd H.264 canvas dimensions instead of changing the output size', () => {
    expect(() => freezeManifest({ ...manifest, width: 65, height: 36 })).toThrow(/even/i);
  });

  it('rejects a canvas above the documented H.264 export limit', () => {
    expect(() => freezeManifest({ ...manifest, width: 3840, height: 2162 })).toThrow(
      /export limit|maximum|supports up to/i,
    );
  });

  it.each(['reels-1080', 'shorts-1080', 'youtube-1080', 'high-bitrate'] as const)(
    'keeps canvas dimensions for the %s export preset',
    (preset) => {
      expect(dimensionsForPreset(preset, { width: 1234, height: 987 })).toEqual({
        width: 1234,
        height: 987,
      });
    },
  );
  it('produces a verified H.264/AAC fixture through ffmpeg', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-export-'));
    const output = join(directory, 'fixture.mp4');
    renderFixture(manifest, output);
    expect(existsSync(output)).toBe(true);
    expect(readdirSync(directory).some((name) => name.includes('.partial.'))).toBe(false);
    expect(verifyExport(output)).toMatchObject({
      videoCodec: 'h264',
      audioCodec: 'aac',
      width: 64,
      height: 36,
      durationUs: 100_000,
      frameRate: 30,
      videoStreamCount: 1,
      audioStreamCount: 1,
    });
    expect(verifyExportAgainstManifest(output, manifest)).toMatchObject({
      width: 64,
      height: 36,
    });
  });
  it('encodes evaluated RGBA pixels through the verified export path', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-rgba-export-'));
    const output = join(directory, 'scene-reel.mp4');
    const red = new Uint8Array(manifest.width * manifest.height * 4);
    for (let offset = 0; offset < red.length; offset += 4) {
      red[offset] = 220;
      red[offset + 3] = 255;
    }
    renderRgbaFrames(manifest, [red, red], output);
    expect(verifyExport(output)).toMatchObject({ videoCodec: 'h264', audioCodec: 'aac' });
  });
  // This intentionally runs two full-size 100 ms FFmpeg encodes. Under the
  // parallel repository suite, CPU contention can exceed Vitest's
  // five-second default even though the export remains healthy.
  it('exports both golden social formats from a frozen revision', () => {
    for (const format of REFERENCE_PROJECT.formats) {
      const output = join(
        mkdtempSync(join(tmpdir(), 'joy-media-reference-')),
        `${format.width}x${format.height}.mp4`,
      );
      renderFixture(
        {
          ...manifest,
          projectId: REFERENCE_PROJECT.id,
          revision: REFERENCE_PROJECT.revision,
          width: format.width,
          height: format.height,
        },
        output,
      );
      expect(verifyExport(output)).toMatchObject(format);
    }
  }, 60_000);
  it('remuxes browser MP4 to h264/aac with exactly one video and audio stream at 30 fps', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-remux-'));
    const fixturePath = join(directory, 'browser.mp4');
    const outputPath = join(directory, 'remuxed.mp4');
    renderFixture(manifest, fixturePath);
    expect(probeBrowserVideoColor(fixturePath)).toBe(false);
    const probe = remuxBrowserMp4(fixturePath, outputPath);
    expect(probe.videoCodec).toBe('h264');
    expect(probe.audioCodec).toBe('aac');
    expect(probe.videoStreamCount).toBe(1);
    expect(probe.audioStreamCount).toBe(1);
    expect(probe.frameRate).toBe(30);
    expect(readdirSync(directory).some((name) => name.includes('.partial.'))).toBe(false);
  });

  it.each(['sync', 'async'] as const)(
    'preserves the destination when %s remux lacks the required AAC stream',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'joy-media-remux-invalid-'));
      try {
        const source = join(directory, 'source.mp4');
        const videoOnly = join(directory, 'video-only.mp4');
        const output = join(directory, 'output.mp4');
        renderFixture(manifest, source);
        const strip = spawnSync('ffmpeg', ['-y', '-i', source, '-an', '-c:v', 'copy', videoOnly]);
        expect(strip.status).toBe(0);
        writeFileSync(output, 'existing output');
        if (mode === 'sync') {
          expect(() => remuxBrowserMp4(videoOnly, output)).toThrow(/missing required/i);
        } else {
          await expect(remuxBrowserMp4Async(videoOnly, output)).rejects.toThrow(
            /missing required/i,
          );
        }
        expect(readFileSync(output, 'utf8')).toBe('existing output');
        expect(readdirSync(directory).some((name) => name.includes('.partial.'))).toBe(false);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('detects BT.709 limited-range tags on the staged input', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-color-probe-'));
    const fixturePath = join(directory, 'browser.mp4');
    const taggedPath = join(directory, 'tagged.mp4');
    const outputPath = join(directory, 'remuxed.mp4');
    renderFixture(manifest, fixturePath);
    const tagged = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-i',
        fixturePath,
        '-c',
        'copy',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        taggedPath,
      ],
      { encoding: 'utf8', shell: false },
    );
    expect(tagged.status).toBe(0);
    expect(probeBrowserVideoColor(taggedPath)).toBe(true);
    remuxBrowserMp4(taggedPath, outputPath);
    expect(probeBrowserVideoColor(outputPath)).toBe(true);
  });
  it.each(['sync', 'async'] as const)(
    'preserves exact frames, timestamps and audible AAC through the %s bounded remux',
    async (route) => {
      const directory = mkdtempSync(join(tmpdir(), 'joy-media-bounded-remux-'));
      const input = join(directory, 'four-fps-staged.mp4');
      const output = join(directory, 'normalized.mp4');
      const commands: unknown[] = [];
      const capture = (program: string, args: string[], label: string) => {
        const result = spawnSync(program, args, { shell: false, maxBuffer: 2 * 1024 * 1024 });
        writeFileSync(join(directory, label + '.stdout'), result.stdout);
        writeFileSync(join(directory, label + '.stderr'), result.stderr);
        commands.push({ program, args, status: result.status, error: result.error?.message });
        writeFileSync(join(directory, 'commands.json'), JSON.stringify(commands, null, 2) + '\n');
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr.toString()).toBe(0);
        return result.stdout;
      };
      capture(
        'ffmpeg',
        [
          '-v',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=64x36:rate=4:duration=1',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=997:sample_rate=48000:duration=1',
          '-c:v',
          'libx264',
          '-crf',
          '16',
          '-preset',
          'slow',
          '-threads:v',
          '2',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '256k',
          '-ac',
          '2',
          input,
        ],
        'fixture',
      );
      const probe =
        route === 'sync'
          ? remuxBrowserMp4(input, output, 30, 30)
          : await remuxBrowserMp4Async(input, output, 30, 30);
      expect(probe).toMatchObject({
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 64,
        height: 36,
        frameRate: 30,
        videoStreamCount: 1,
        audioStreamCount: 1,
      });
      expect(verifyExportAgainstManifest(output, { ...manifest, durationUs: 1_000_000 })).toEqual(
        probe,
      );
      const counted = JSON.parse(
        capture(
          'ffprobe',
          [
            '-v',
            'error',
            '-count_frames',
            '-show_entries',
            'stream=codec_type,nb_read_frames,sample_rate,channels:format=start_time,duration',
            '-of',
            'json',
            output,
          ],
          'frame-count',
        ).toString(),
      ) as {
        streams: {
          codec_type: string;
          nb_read_frames?: string;
          sample_rate?: string;
          channels?: number;
        }[];
        format: { start_time: string; duration: string };
      };
      expect(
        Number(counted.streams.find((stream) => stream.codec_type === 'video')?.nb_read_frames),
      ).toBe(30);
      expect(counted.streams.find((stream) => stream.codec_type === 'audio')).toMatchObject({
        sample_rate: '48000',
        channels: 2,
      });
      expect(Number(counted.format.start_time)).toBe(0);
      capture(
        'ffmpeg',
        [
          '-v',
          'error',
          '-xerror',
          '-threads:v',
          '2',
          '-i',
          output,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0',
          '-f',
          'null',
          '-',
        ],
        'full-av-decode',
      );
      const decodeAudio = (file: string, label: string) =>
        capture(
          'ffmpeg',
          [
            '-v',
            'error',
            '-i',
            file,
            '-map',
            '0:a:0',
            '-ac',
            '2',
            '-ar',
            '48000',
            '-c:a',
            'pcm_f32le',
            '-f',
            'f32le',
            'pipe:1',
          ],
          label,
        );
      const sourceAudio = decodeAudio(input, 'source-audio');
      const outputAudio = decodeAudio(output, 'output-audio');
      // Ignore AAC boundary padding; compare the same interior tone in both real files.
      const rms = (pcm: Buffer, channel: number) => {
        const first = 4800,
          last = 38400;
        expect(pcm.length).toBeGreaterThanOrEqual(last * 2 * 4);
        let energy = 0;
        for (let frame = first; frame < last; frame++) {
          const sample = pcm.readFloatLE((frame * 2 + channel) * 4);
          energy += sample * sample;
        }
        return Math.sqrt(energy / (last - first));
      };
      const audio = [0, 1].map((channel) => ({
        sourceRms: rms(sourceAudio, channel),
        outputRms: rms(outputAudio, channel),
      }));
      writeFileSync(join(directory, 'audio-rms.json'), JSON.stringify(audio, null, 2) + '\n');
      for (const channel of audio) {
        expect(channel.sourceRms).toBeGreaterThan(0.03);
        expect(channel.outputRms / channel.sourceRms).toBeGreaterThanOrEqual(0.9);
        expect(channel.outputRms / channel.sourceRms).toBeLessThanOrEqual(1.1);
      }
      expect(readdirSync(directory).some((name) => name.includes('.partial.'))).toBe(false);
    },
    20_000,
  );

  it('runs async remux with a fake ffmpeg, reports failures, and aborts cleanly', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-async-remux-'));
    const fixturePath = join(directory, 'browser.mp4');
    const outputPath = join(directory, 'remuxed.mp4');
    const scriptPath = join(directory, 'fake-ffmpeg.mjs');
    renderFixture(manifest, fixturePath);
    const runFakeFfmpeg = (script: string, signal?: AbortSignal) => {
      writeFileSync(scriptPath, script);
      return remuxBrowserMp4Async(fixturePath, outputPath, 30, undefined, {
        ffmpegPath: process.execPath,
        ffmpegArgsPrefix: [scriptPath],
        ...(signal === undefined ? {} : { signal }),
      });
    };
    try {
      const successScript = [
        "import { copyFileSync } from 'node:fs';",
        'const args = process.argv.slice(2);',
        "copyFileSync(args[args.indexOf('-i') + 1], args.at(-1));",
      ].join('\n');
      const probe = await runFakeFfmpeg(successScript);
      expect(probe).toMatchObject({ videoCodec: 'h264', audioCodec: 'aac' });
      rmSync(outputPath, { force: true });

      await expect(
        runFakeFfmpeg("process.stderr.write('fake remux failure'); process.exit(7);"),
      ).rejects.toThrow('ffmpeg remux failed: fake remux failure');
      const controller = new AbortController();
      const aborted = runFakeFfmpeg('setInterval(() => undefined, 1000);', controller.signal);
      setTimeout(() => controller.abort(), 35);
      await expect(aborted).rejects.toThrow('canceled');
      expect(readdirSync(directory).some((name) => name.includes('.partial.'))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('retries only NVENC startup failure after removing its partial and never retries cancellation or disk errors', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-nvenc-fallback-'));
    const input = join(directory, 'input.mp4');
    const output = join(directory, 'output.mp4');
    const script = join(directory, 'fake-ffmpeg.mjs');
    const calls = join(directory, 'calls.txt');
    renderFixture(manifest, input);
    const run = (hardwareBody: string, signal?: AbortSignal) => {
      writeFileSync(
        script,
        [
          "import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';",
          'const args = process.argv.slice(2);',
          `const calls = ${JSON.stringify(calls)};`,
          "const hw = args.includes('h264_nvenc');",
          "appendFileSync(calls, hw ? 'hardware\\n' : 'software\\n');",
          `if (hw) { writeFileSync(args.at(-1), 'partial'); ${hardwareBody} } else {`,
          "  if (readFileSync(args.at(-1), 'utf8') !== '') throw new Error('partial survived');",
          "  writeFileSync(args.at(-1), readFileSync(args[args.indexOf('-i') + 1]));",
          '}',
        ].join('\n'),
      );
      return remuxBrowserMp4Async(input, output, 30, undefined, {
        ffmpegPath: process.execPath,
        ffmpegArgsPrefix: [script],
        h264Encoder: 'nvenc',
        ...(signal === undefined ? {} : { signal }),
      });
    };
    try {
      await run(
        "process.stderr.write('[h264_nvenc @ 0x1] Cannot load nvcuda.dll\\n'); process.exit(1);",
      );
      expect(readFileSync(calls, 'utf8')).toBe('hardware\nsoftware\n');
      expect(verifyExport(output).videoCodec).toBe('h264');
      rmSync(output);
      rmSync(calls);
      for (const diagnostic of [
        "[vost#0:0 @ 0x1] Unknown encoder 'h264_nvenc'",
        "Unknown encoder 'h264_nvenc'",
        '[h264_nvenc @ 0x1] Cannot load libnvidia-encode.so.1',
      ]) {
        await run(`process.stderr.write(${JSON.stringify(diagnostic + '\n')}); process.exit(1);`);
        expect(readFileSync(calls, 'utf8')).toBe('hardware\nsoftware\n');
        rmSync(output);
        rmSync(calls);
      }
      await expect(
        run(
          "process.stderr.write('[h264_nvenc @ 0x1] Cannot load nvcuda.dll\\nPermission denied\\n'); process.exit(1);",
        ),
      ).rejects.toThrow(/Permission denied/);
      expect(readFileSync(calls, 'utf8')).toBe('hardware\n');
      expect(existsSync(output)).toBe(false);
      rmSync(calls);
      await expect(
        run(
          "process.stderr.write('[h264_nvenc @ 0x1] Cannot load nvcuda.dll\\nNo space left on device\\n'); process.exit(1);",
        ),
      ).rejects.toThrow(/No space left on device/);
      expect(readFileSync(calls, 'utf8')).toBe('hardware\n');
      rmSync(calls);
      await expect(
        run(
          "process.stderr.write('[h264_nvenc @ 0x1] Provided preset is invalid\\n'); process.exit(1);",
        ),
      ).rejects.toThrow(/Provided preset is invalid/);
      expect(readFileSync(calls, 'utf8')).toBe('hardware\n');
      rmSync(calls);
      const failure = await run(
        "renameSync(args.at(-1), args.at(-1) + '.owned'); writeFileSync(args.at(-1), 'foreign'); process.stderr.write('[h264_nvenc @ 0x1] Cannot load nvcuda.dll\\n'); process.exit(1);",
      ).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        message: expect.stringContaining('Cannot load nvcuda.dll'),
        cleanupFailure: { message: 'The temporary render file changed ownership.' },
      });
      expect(readFileSync(calls, 'utf8')).toBe('hardware\n');
      const foreign = readdirSync(directory).find((name) => name.endsWith('.partial.mp4'));
      expect(foreign).toBeDefined();
      expect(readFileSync(join(directory, foreign!), 'utf8')).toBe('foreign');
      rmSync(join(directory, foreign!));
      rmSync(join(directory, foreign! + '.owned'));
      rmSync(calls);
      const changedController = new AbortController();
      const changedPending = run(
        "renameSync(args.at(-1), args.at(-1) + '.owned'); writeFileSync(args.at(-1), 'foreign'); setInterval(() => {}, 1000);",
        changedController.signal,
      );
      await vi.waitFor(() =>
        expect(readdirSync(directory).some((name) => name.endsWith('.owned'))).toBe(true),
      );
      changedController.abort();
      const cancelled = await changedPending.catch((error: unknown) => error);
      expect(cancelled).toMatchObject({
        message: 'canceled',
        cleanupFailure: { message: 'The temporary render file changed ownership.' },
      });
      expect(readFileSync(calls, 'utf8')).toBe('hardware\n');
      const cancelledForeign = readdirSync(directory).find((name) =>
        name.endsWith('.partial.mp4'),
      )!;
      expect(readFileSync(join(directory, cancelledForeign), 'utf8')).toBe('foreign');
      rmSync(join(directory, cancelledForeign));
      rmSync(join(directory, cancelledForeign + '.owned'));
      rmSync(calls);
      const controller = new AbortController();
      const pending = run('setInterval(() => {}, 1000);', controller.signal);
      await vi.waitFor(() => expect(existsSync(calls)).toBe(true));
      controller.abort();
      await expect(pending).rejects.toThrow('canceled');
      expect(readFileSync(calls, 'utf8')).toBe('hardware\n');
      expect(readdirSync(directory).some((name) => name.includes('.partial.'))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);
  it('names the OS error and keeps it as the cause when ffmpeg cannot be started', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-missing-ffmpeg-'));
    const fixturePath = join(directory, 'browser.mp4');
    const outputPath = join(directory, 'remuxed.mp4');
    const missingFfmpeg = join(directory, 'no-such-ffmpeg');
    renderFixture(manifest, fixturePath);
    try {
      const failure = await remuxBrowserMp4Async(fixturePath, outputPath, 30, undefined, {
        ffmpegPath: missingFfmpeg,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      const error = failure as Error;
      expect(error.message).toContain('ENOENT');
      expect(error.message).toContain(missingFfmpeg);
      expect(error.cause).toMatchObject({ code: 'ENOENT' });
      expect(readdirSync(directory).some((name) => name.includes('.partial.'))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('never starts ffmpeg when the export is already aborted or canceled', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-precanceled-remux-'));
    const fixturePath = join(directory, 'browser.mp4');
    const outputPath = join(directory, 'remuxed.mp4');
    const scriptPath = join(directory, 'marks-start.mjs');
    const markerPath = join(directory, 'started.txt');
    renderFixture(manifest, fixturePath);
    writeFileSync(
      scriptPath,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markerPath)}, 'started');\n`,
    );
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(
        remuxBrowserMp4Async(fixturePath, outputPath, 30, undefined, {
          ffmpegPath: process.execPath,
          ffmpegArgsPrefix: [scriptPath],
          signal: controller.signal,
        }),
      ).rejects.toThrow('canceled');
      await expect(
        remuxBrowserMp4Async(fixturePath, outputPath, 30, undefined, {
          ffmpegPath: process.execPath,
          ffmpegArgsPrefix: [scriptPath],
          cancelled: () => true,
        }),
      ).rejects.toThrow('canceled');
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('normalizes slow browser-capture timestamps to the authored frame count', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-remux-timeline-'));
    const fixturePath = join(directory, 'slow-browser.mp4');
    const outputPath = join(directory, 'normalized.mp4');
    renderFixture(
      {
        ...manifest,
        frameRate: 1,
        durationUs: 2_000_000,
      },
      fixturePath,
    );

    const probe = remuxBrowserMp4(fixturePath, outputPath, 30, 2);
    expect(probe.frameRate).toBe(30);
    expect(probe.durationUs).toBeGreaterThanOrEqual(60_000);
    expect(probe.durationUs).toBeLessThanOrEqual(100_000);
  });

  it('pads a short browser capture to the authored frame count', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-media-remux-short-capture-'));
    const fixturePath = join(directory, 'short-browser.mp4');
    const outputPath = join(directory, 'normalized.mp4');
    const frames = Array.from({ length: 29 }, (_, index) => {
      const frame = new Uint8Array(manifest.width * manifest.height * 4);
      for (let offset = 0; offset < frame.length; offset += 4) {
        frame[offset] = index * 8;
        frame[offset + 1] = 220;
        frame[offset + 3] = 255;
      }
      return frame;
    });
    renderRgbaFrames({ ...manifest, durationUs: 1_000_000 }, frames, fixturePath);

    const probe = remuxBrowserMp4(fixturePath, outputPath, manifest.frameRate, 30);
    const countResult = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-count_frames',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=nb_read_frames',
        '-of',
        'default=nw=1:nk=1',
        outputPath,
      ],
      { encoding: 'utf8', shell: false },
    );
    expect(countResult.status).toBe(0);
    expect(Number(countResult.stdout.trim())).toBe(30);
    expect(probe.durationUs).toBeGreaterThanOrEqual(950_000);
    expect(probe.durationUs).toBeLessThanOrEqual(1_050_000);
  });
});
