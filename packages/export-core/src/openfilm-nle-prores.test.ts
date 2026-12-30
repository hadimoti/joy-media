import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertProresAlphaDiskHeadroom,
  bakeDynamicOverlays,
  buildProRes4444EncodeArgs,
  containMotion,
  encodeProRes4444AlphaFromRgbaFrames,
  encoderWait,
  exportFcpxmlTimeline,
  exportXmemlTimeline,
  graphFailure,
  isEncoderStallError,
  nvencBusy,
  pageMotion,
  planDynamicOverlayBakes,
  PRORES_MAX_HEIGHT,
  PRORES_MAX_PIXELS,
  PRORES_MAX_WIDTH,
  prores709,
  proresOptions,
  DEFAULT_VAAPI_DEVICE,
  HARDWARE_ENCODERS,
  remuxBrowserMp4Async,
  renderFixture,
  RepeatedEncoderStall,
  resolveNvencFallbackChain,
  runWithHardwareEncoderFallback,
  TRANSIENT_NVENC_ENCODE,
  VAAPI_UPLOAD_FILTER,
  vaapiDevice,
  vaapiOptions,
  vaapiVideoFilter,
  validateProRes4444Plan,
  verifyExport,
  verifyProRes4444Alpha,
  type InterchangeTimelineDocument,
} from './index.js';

describe('WP-2.3: encoderWait stall watchdog & nvencBusy fallback chain', () => {
  it('rejects with ENCODER_STALLED when progress stops, and keeps waiting while alive.at advances', async () => {
    const alive = { at: Date.now() };
    const never = new Promise<string>(() => undefined);
    await expect(encoderWait(never, { stallMs: 40, alive })).rejects.toMatchObject({
      code: 'ENCODER_STALLED',
    });

    const activeAlive = { at: Date.now() };
    const ticker = setInterval(() => {
      activeAlive.at = Date.now();
    }, 15);
    try {
      const slowButActive = new Promise<string>((resolve) => {
        setTimeout(() => resolve('completed-ok'), 95);
      });
      await expect(encoderWait(slowButActive, { stallMs: 55, alive: activeAlive })).resolves.toBe(
        'completed-ok',
      );
    } finally {
      clearInterval(ticker);
    }
  });

  it('detects transient NVENC busy errors and upgrades repeated stalls to RepeatedEncoderStall', () => {
    expect(TRANSIENT_NVENC_ENCODE.test('OpenEncodeSessionEx failed: incompatible client key')).toBe(
      true,
    );
    expect(nvencBusy('h264_nvenc', new Error('maximum number of concurrent sessions'))).toBe(true);
    expect(nvencBusy('h264_nvenc', 'EncodeAPI Internal Error')).toBe(true);
    expect(nvencBusy('libx264', 'maximum number of concurrent sessions')).toBe(false);

    const firstStall = Object.assign(new Error('stalled 1'), { code: 'ENCODER_STALLED' as const });
    const secondStall = Object.assign(new Error('stalled 2'), { code: 'ENCODER_STALLED' as const });
    const escalated = graphFailure(firstStall, secondStall, ['-c:v', 'h264_nvenc'], 'win32');
    expect(escalated).toBeInstanceOf(RepeatedEncoderStall);
    expect(isEncoderStallError(escalated)).toBe(true);

    expect(resolveNvencFallbackChain('h264', 'win32')).toEqual([
      'h264_nvenc',
      'h264_qsv',
      'h264_amf',
      'libx264',
    ]);
    expect(resolveNvencFallbackChain('h264', 'linux')).toEqual([
      'h264_nvenc',
      'h264_vaapi',
      'libx264',
    ]);
    expect(resolveNvencFallbackChain('hevc', 'linux')).toEqual([
      'hevc_nvenc',
      'hevc_vaapi',
      'libx265',
    ]);
    expect(resolveNvencFallbackChain('h264', 'linux', new Set(['h264_nvenc']))).toEqual([
      'h264_nvenc',
      'libx264',
    ]);
    expect(resolveNvencFallbackChain('h264', 'linux', new Set(['h264_vaapi']))).toEqual([
      'h264_vaapi',
      'libx264',
    ]);
  });

  it('wires Linux VAAPI fallback encoders with -vaapi_device and format=nv12,hwupload', () => {
    expect(HARDWARE_ENCODERS.linux).toEqual({
      h264: ['h264_nvenc', 'h264_vaapi'],
      hevc: ['hevc_nvenc', 'hevc_vaapi'],
      av1: ['av1_nvenc', 'av1_vaapi'],
    });

    expect(vaapiDevice(['-i', 'in.mp4', '-c:v', 'h264_vaapi'], undefined, 'linux')).toEqual([
      '-vaapi_device',
      DEFAULT_VAAPI_DEVICE,
    ]);
    expect(
      vaapiDevice(
        ['-i', 'in.mp4', '-c:v', 'hevc_vaapi'],
        undefined,
        'linux',
        '/dev/dri/renderD129',
      ),
    ).toEqual(['-vaapi_device', '/dev/dri/renderD129']);
    expect(
      vaapiDevice(
        ['-vaapi_device', '/dev/dri/renderD128', '-c:v', 'h264_vaapi'],
        undefined,
        'linux',
      ),
    ).toEqual([]);
    expect(vaapiDevice(['-c:v', 'h264_nvenc'], undefined, 'linux')).toEqual([]);
    expect(vaapiDevice(['-c:v', 'h264_vaapi'], undefined, 'win32')).toEqual([]);

    expect(vaapiVideoFilter(undefined, 'h264_vaapi', 'linux')).toBe(VAAPI_UPLOAD_FILTER);
    expect(vaapiVideoFilter('scale=1280:720,', 'av1_vaapi', 'linux')).toBe(
      'scale=1280:720,format=nv12,hwupload',
    );
    expect(vaapiVideoFilter('format=nv12,hwupload', 'h264_vaapi', 'linux')).toBe(
      'format=nv12,hwupload',
    );
    expect(vaapiVideoFilter('scale=1280:720', 'h264_nvenc', 'linux')).toBe('scale=1280:720');
    expect(vaapiVideoFilter('scale=1280:720', 'h264_vaapi', 'win32')).toBe('scale=1280:720');

    expect(vaapiOptions('h264_vaapi')).toEqual({
      encoder: 'h264_vaapi',
      device: DEFAULT_VAAPI_DEVICE,
      inputArgs: ['-vaapi_device', '/dev/dri/renderD128'],
      filter: 'format=nv12,hwupload',
      video: ['-c:v', 'h264_vaapi'],
    });
    expect(
      vaapiOptions('hevc_vaapi', { device: '/dev/dri/renderD129', baseFilter: 'scale=1920:1080' }),
    ).toEqual({
      encoder: 'hevc_vaapi',
      device: '/dev/dri/renderD129',
      inputArgs: ['-vaapi_device', '/dev/dri/renderD129'],
      filter: 'scale=1920:1080,format=nv12,hwupload',
      video: ['-c:v', 'hevc_vaapi'],
    });
    expect(vaapiOptions('av1_vaapi')).toEqual({
      encoder: 'av1_vaapi',
      device: DEFAULT_VAAPI_DEVICE,
      inputArgs: ['-vaapi_device', '/dev/dri/renderD128'],
      filter: 'format=nv12,hwupload',
      video: ['-c:v', 'av1_vaapi'],
    });
    expect(() => vaapiOptions('h264_vaapi', { device: '/dev/dri/renderD128\0x' })).toThrow(
      RangeError,
    );
  });

  it('walks the deterministic nvenc -> qsv -> amf -> libx264 fallback chain on nvencBusy and stall', async () => {
    const tried: string[] = [];
    const recorded: string[] = [];
    const res = await runWithHardwareEncoderFallback(
      async (encoder) => {
        tried.push(encoder);
        if (encoder === 'h264_nvenc') {
          throw new Error('OpenEncodeSessionEx failed: maximum number of concurrent sessions');
        }
        if (encoder === 'h264_qsv') {
          // Simulate a hung QSV encode so encoderWait triggers ENCODER_STALLED
          return await new Promise<string>(() => undefined);
        }
        if (encoder === 'h264_amf') {
          throw new Error('CreateComponent AMF failed');
        }
        return `encoded-with-${encoder}`;
      },
      {
        platform: 'win32',
        codec: 'h264',
        stallMs: 40,
        onFallback: (r) => recorded.push(`${r.from}->${r.to}:${r.reason}`),
      },
    );

    expect(tried).toEqual(['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264']);
    expect(res.encoderUsed).toBe('libx264');
    expect(res.result).toBe('encoded-with-libx264');
    expect(recorded).toEqual([
      'h264_nvenc->h264_qsv:nvenc-busy',
      'h264_qsv->h264_amf:encoder-stalled',
      'h264_amf->libx264:hardware-startup',
    ]);
  });

  it('falls back through Linux h264_nvenc -> h264_vaapi -> libx264 on CUDA and VAAPI startup errors', async () => {
    const tried: string[] = [];
    const recorded: string[] = [];
    const res = await runWithHardwareEncoderFallback(
      async (encoder) => {
        tried.push(encoder);
        if (encoder === 'h264_nvenc') {
          throw new Error('Cannot load libcuda.so.1');
        }
        if (encoder === 'h264_vaapi') {
          throw new Error('Failed to initialise VAAPI connection: -1 (unknown libva error).');
        }
        return `encoded-with-${encoder}`;
      },
      {
        platform: 'linux',
        codec: 'h264',
        onFallback: (r) => recorded.push(`${r.from}->${r.to}:${r.reason}`),
      },
    );

    expect(tried).toEqual(['h264_nvenc', 'h264_vaapi', 'libx264']);
    expect(res.encoderUsed).toBe('libx264');
    expect(res.result).toBe('encoded-with-libx264');
    expect(recorded).toEqual([
      'h264_nvenc->h264_vaapi:hardware-startup',
      'h264_vaapi->libx264:hardware-startup',
    ]);
  });

  it('falls back in remuxBrowserMp4Async on nvencBusy and progress stall through qsv/amf to software', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-watchdog-remux-'));
    const input = join(dir, 'in.mp4');
    const output = join(dir, 'out.mp4');
    const script = join(dir, 'fake-ffmpeg.mjs');
    const calls = join(dir, 'calls.txt');
    try {
      renderFixture(
        {
          projectId: 'watchdog-test',
          revision: 1,
          width: 64,
          height: 36,
          frameRate: 30,
          durationUs: 100_000,
          preset: 'social-h264-aac',
        },
        input,
      );
      writeFileSync(
        script,
        [
          "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
          'const args = process.argv.slice(2);',
          `const calls = ${JSON.stringify(calls)};`,
          'const codec = args[args.indexOf("-c:v") + 1];',
          'appendFileSync(calls, codec + "\\n");',
          'if (codec === "h264_nvenc") {',
          '  process.stderr.write("[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: incompatible client key\\n");',
          '  process.exit(1);',
          '} else if (codec === "h264_qsv") {',
          '  setInterval(() => {}, 1000);', // stall until encoderWait trips
          '} else if (codec === "h264_amf") {',
          '  process.stderr.write("Unknown encoder \'h264_amf\'\\n");',
          '  process.exit(1);',
          '} else {',
          '  writeFileSync(args.at(-1), readFileSync(args[args.indexOf("-i") + 1]));',
          '}',
        ].join('\n'),
      );

      const fallbackEvents: string[] = [];
      const probe = await remuxBrowserMp4Async(input, output, 30, undefined, {
        ffmpegPath: process.execPath,
        ffmpegArgsPrefix: [script],
        h264Encoder: 'nvenc',
        hardwareFallbackEncoders: ['qsv', 'amf'],
        encoderStallTimeoutMs: 120,
        onEncoderFallback: (rec) => fallbackEvents.push(`${rec.from}->${rec.to}:${rec.reason}`),
      });

      expect(probe.videoCodec).toBe('h264');
      expect(verifyExport(output).videoCodec).toBe('h264');
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([
        'h264_nvenc',
        'h264_qsv',
        'h264_amf',
        'libx264',
      ]);
      expect(fallbackEvents).toEqual([
        'h264_nvenc->h264_qsv:nvenc-busy',
        'h264_qsv->h264_amf:encoder-stalled',
        'h264_amf->libx264:hardware-startup',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('WP-3.2: 4K ProRes 4444 alpha baker & proresOptions', () => {
  it('emits macOS VideoToolbox ayuv64le and Windows/Linux prores_ks yuva444p10le args', () => {
    const macAlpha = proresOptions({ alpha: true, platform: 'darwin' });
    expect(macAlpha.encoder).toBe('prores_videotoolbox');
    expect(macAlpha.video).toEqual([
      '-c:v',
      'prores_videotoolbox',
      '-profile:v',
      '4444',
      '-pix_fmt',
      'ayuv64le',
    ]);

    const winAlpha = proresOptions({ alpha: true, platform: 'win32' });
    expect(winAlpha.encoder).toBe('prores_ks');
    expect(winAlpha.video).toEqual([
      '-c:v',
      'prores_ks',
      '-profile:v',
      '4',
      '-pix_fmt',
      'yuva444p10le',
      '-alpha_bits',
      '16',
      '-vendor',
      'apl0',
    ]);

    const linux709 = prores709({ alpha: true, platform: 'linux' });
    expect(linux709.video).toEqual(
      expect.arrayContaining(['-c:v', 'prores_ks', '-colorspace', 'bt709', '-color_range', 'tv']),
    );
    expect(linux709.pix).toContain('out_color_matrix=bt709');
  });

  it('accepts 4K UHD (3840x2160) plans, rejects >4K, and builds silent video-only MOV args', () => {
    expect(PRORES_MAX_WIDTH).toBe(3840);
    expect(PRORES_MAX_HEIGHT).toBe(2160);
    expect(PRORES_MAX_PIXELS).toBe(3840 * 2160);

    const plan4k = {
      width: 3840,
      height: 2160,
      frameCount: 30,
      durationUs: 1_000_000,
      rate: { num: 30, den: 1 },
    };
    expect(() => validateProRes4444Plan(plan4k)).not.toThrow();
    expect(() => validateProRes4444Plan({ ...plan4k, width: 3842, height: 2160 })).toThrow(
      /Invalid ProRes 4444/,
    );

    const macArgs = buildProRes4444EncodeArgs({ kind: 'raw-rgba-stdin' }, 'overlay.mov', plan4k, {
      platform: 'darwin',
    });
    expect(macArgs).toEqual(
      expect.arrayContaining([
        '-c:v',
        'prores_videotoolbox',
        '-profile:v',
        '4444',
        '-pix_fmt',
        'ayuv64le',
        '-an',
      ]),
    );
    expect(macArgs).not.toContain('pcm_s24le');

    const winArgs = buildProRes4444EncodeArgs({ kind: 'raw-rgba-stdin' }, 'overlay.mov', plan4k, {
      platform: 'win32',
    });
    expect(winArgs).toEqual(
      expect.arrayContaining([
        '-c:v',
        'prores_ks',
        '-profile:v',
        '4',
        '-pix_fmt',
        'yuva444p10le',
        '-an',
      ]),
    );

    expect(() => assertProresAlphaDiskHeadroom(tmpdir(), -1)).toThrow(/Invalid ProRes staging/);
  });

  it('encodes a real silent video-only ProRes 4444 straight-alpha MOV and verifies ap4h + alphaextract', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-prores-alpha-'));
    const output = join(dir, 'overlay.mov');
    try {
      const width = 160;
      const height = 90;
      const frame = new Uint8Array(width * height * 4);
      // Left half transparent (alpha=0), right half semi-opaque red (alpha=240)
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 4;
          if (x >= width / 2) {
            frame[idx] = 230;
            frame[idx + 1] = 40;
            frame[idx + 2] = 40;
            frame[idx + 3] = 240;
          } else {
            frame[idx + 3] = 0;
          }
        }
      }
      const artifact = await encodeProRes4444AlphaFromRgbaFrames([frame, frame, frame], output, {
        width,
        height,
        frameCount: 3,
        durationUs: 100_000,
        rate: { num: 30, den: 1 },
      });
      expect(artifact).toMatchObject({
        container: 'mov',
        videoCodec: 'prores',
        codecTag: 'ap4h',
        alpha: true,
        width,
        height,
        decodedFrames: 3,
        hasAudio: false,
      });

      const verified = await verifyProRes4444Alpha(output);
      expect(verified.artifact.codecTag).toBe('ap4h');
      expect(verified.artifact.hasAudio).toBe(false);

      // Confirm non-trivial alpha range (transparent left half < 16, opaque right half > 235)
      const alphaRaw = spawnSync('ffmpeg', [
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
      expect(alphaRaw.status, alphaRaw.stderr.toString()).toBe(0);
      expect(alphaRaw.stdout.length).toBe(width * height);
      expect(alphaRaw.stdout[0]).toBeLessThan(16);
      expect(alphaRaw.stdout[width - 1]).toBeGreaterThan(235);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('WP-3.2: nle-dynamic-baker planning, disabled plate track, and XMEML/FCPXML wiring', () => {
  it('plans dynamic HTML/3D overlay bakes into <mediaOutputDir>/rendered/<slug>-<clipId>.mov with motion analysis and disabled plate track', () => {
    expect(containMotion({ w: 1920, h: 1080 }, { w: 1920, h: 1080 })).toEqual({ kind: 'none' });
    expect(
      containMotion({ w: 1920, h: 1080 }, { w: 1920, h: 1080 }, { x: 0, y: 0, r: 15 }),
    ).toEqual({ kind: 'bake' });
    expect(
      pageMotion({ w: 960, h: 540 }, { w: 1920, h: 1080 }, { x: 0, y: 0, w: 960, h: 540 }),
    ).toEqual({
      kind: 'motion',
      motion: { scale: 100, center: { h: -0.25, v: -0.25 } },
    });

    const plan = planDynamicOverlayBakes(
      [
        {
          clipId: 'clip-html-1',
          visualObjectId: 'vo-1',
          kind: 'agent-html-scene',
          name: 'Hero Persian Title',
          startUs: 0,
          durationUs: 1_000_000,
          width: 3840,
          height: 2160,
          fpsRational: { num: 30, den: 1 },
          sourcePlateAssetId: 'asset-main',
        },
        {
          clipId: 'clip-3d-2',
          visualObjectId: 'vo-2',
          kind: 'scene3d',
          name: 'Product Reveal 3D',
          startUs: 1_000_000,
          durationUs: 500_000,
          width: 1920,
          height: 1080,
          fpsRational: { num: 30, den: 1 },
          box: { x: 0, y: 0, w: 1920, h: 1080, r: 10 },
        },
      ],
      {
        mediaOutputDir: 'C:/exports/demo_Media',
        includeDisabledSourcePlateTrack: true,
      },
    );

    expect(plan.jobs).toHaveLength(2);
    expect(plan.jobs[0]?.relativePath).toBe('./rendered/hero-persian-title-clip-html-1.mov');
    expect(plan.jobs[0]?.request.outputMovPath).toMatch(
      /rendered[\\/]hero-persian-title-clip-html-1\.mov$/,
    );
    expect(plan.jobs[1]?.motionPlan).toEqual({ kind: 'bake' });
    expect(plan.disabledSourcePlateTrack).toMatchObject({
      id: 'track-source-plates-disabled',
      enabled: false,
      clips: [
        {
          clipId: 'clip-html-1-plate',
          sourcePlateAssetId: 'asset-main',
        },
      ],
    });
  });

  it('bakes dynamic RGBA overlays and wires bakedOverlayAssets + disabled source plate track into XMEML and FCPXML', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-nle-bake-'));
    try {
      const plan = planDynamicOverlayBakes(
        [
          {
            clipId: 'clip-dyn-1',
            visualObjectId: 'vo-dyn-1',
            kind: 'html-scene',
            name: 'Lower Third',
            startUs: 0,
            durationUs: 100_000,
            width: 128,
            height: 72,
            fpsRational: { num: 30, den: 1 },
            sourcePlateAssetId: 'asset-plate',
          },
        ],
        {
          mediaOutputDir: dir,
          includeDisabledSourcePlateTrack: true,
        },
      );

      const baked = await bakeDynamicOverlays(plan, async (job) => {
        const buf = new Uint8Array(job.request.width * job.request.height * 4);
        buf.fill(200);
        return Array.from({ length: job.frameCount }, () => buf);
      });
      expect(existsSync(plan.jobs[0]!.request.outputMovPath)).toBe(true);
      expect(baked.artifacts['clip-dyn-1']?.codecTag).toBe('ap4h');

      const doc: InterchangeTimelineDocument = {
        name: 'Baked Sequence',
        width: 1920,
        height: 1080,
        frameRate: { numerator: 30, denominator: 1 },
        durationUs: 1_000_000,
        assets: [
          {
            id: 'asset-plate',
            kind: 'video',
            name: 'plate.mp4',
            relativePath: './media/plate.mp4',
            width: 1920,
            height: 1080,
            durationUs: 2_000_000,
            hasVideo: true,
            hasAudio: false,
          },
        ],
        tracks: [
          {
            id: 'track-v1',
            kind: 'video',
            name: 'V1',
            order: 0,
            lane: 0,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'clip-plate-bg',
                kind: 'video',
                name: 'Background',
                assetId: 'asset-plate',
                startUs: 0,
                durationUs: 1_000_000,
                sourceInUs: 0,
              },
            ],
          },
          {
            id: 'track-overlay',
            kind: 'title',
            name: 'Dynamic Overlays',
            order: 1,
            lane: 1,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'clip-dyn-1',
                kind: 'title',
                name: 'Lower Third',
                startUs: 0,
                durationUs: 100_000,
                sourceInUs: 0,
                title: { text: 'Lower Third' },
              },
            ],
          },
        ],
        markers: [],
      };

      const xmeml = exportXmemlTimeline(doc, {
        bakedOverlayAssets: baked.bakedOverlayAssets,
        includeDisabledSourcePlateTrack: true,
      });
      expect(xmeml.ok).toBe(true);
      if (!xmeml.ok) throw new Error('XMEML failed');
      expect(xmeml.xml).toContain('lower-third-clip-dyn-1.mov');
      expect(xmeml.xml).toContain('<enabled>FALSE</enabled>');
      expect(xmeml.xml).toContain('clip-dyn-1-source-plate');

      const fcpxml = exportFcpxmlTimeline(doc, {
        bakedOverlayAssets: baked.bakedOverlayAssets,
        includeDisabledSourcePlateTrack: true,
      });
      expect(fcpxml.ok).toBe(true);
      if (!fcpxml.ok) throw new Error('FCPXML failed');
      expect(fcpxml.xml).toContain('./rendered/lower-third-clip-dyn-1.mov');
      expect(fcpxml.xml).toContain('enabled="0"');
      expect(fcpxml.xml).toContain('Lower Third (Source Plate)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
