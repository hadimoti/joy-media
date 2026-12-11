import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectToFfmpegFilter, effectStackToFfmpegFiltergraph } from './ffmpeg-backend.js';
import {
  applyChromaKeyBuffer,
  compositeKeyedOverBackground,
  createMovingEdgeChromaFixture,
  evaluateChromaKeyMatte,
} from './matte-metrics.js';
import {
  buildVidstabDetectFilter,
  buildVidstabTransformFilter,
  escapeFfmpegFilterValue,
  normalizeVidstabOptions,
} from './vidstab.js';
import { stabilizeClipWithVidstab } from './vidstab-runner.js';

describe('ffmpeg-backend', () => {
  const ffmpegProbe = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  const renderTest =
    ffmpegProbe.error && (ffmpegProbe.error as NodeJS.ErrnoException).code === 'ENOENT'
      ? it.skip
      : it;

  function runFiltergraphRgba(
    graph: string,
    pixels: Uint8Array | number[],
    width: number,
    height: number,
  ): Uint8Array {
    const result = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-filter_complex_threads',
        '1',
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgba',
        '-video_size',
        `${width}x${height}`,
        '-i',
        'pipe:0',
        '-filter_complex',
        graph,
        '-map',
        '[v]',
        '-frames:v',
        '1',
        '-c:v',
        'rawvideo',
        '-threads',
        '1',
        '-pix_fmt',
        'rgba',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      { input: Buffer.from(pixels), windowsHide: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr.toString()).toBe(0);
    expect(result.stdout.length).toBe(width * height * 4);
    return new Uint8Array(result.stdout);
  }

  function renderKey(
    screen: 'green' | 'blue',
    pixels: number[],
    params: Record<string, number> = {},
  ) {
    const graph = effectStackToFfmpegFiltergraph([
      { id: 'key', effectId: 'chroma-key', enabled: true, params: { screen, ...params } },
    ]);
    expect(graph).toBeDefined();
    return [...runFiltergraphRgba(graph!, pixels, pixels.length / 4, 1)];
  }

  renderTest.each([
    ['green', [0, 255, 0, 255, 40, 160, 40, 200, 200, 40, 30, 128]],
    ['blue', [0, 0, 255, 255, 40, 40, 160, 200, 200, 40, 30, 128]],
  ] as const)(
    'keys %s pixels and suppresses spill without replacing source alpha',
    (screen, pixels) => {
      const output = renderKey(screen, [...pixels], { similarity: 0.05, blend: 0, spill: 1 });
      expect(output[3]).toBe(0);
      expect(output[7]).toBe(200);
      expect(output[11]).toBe(128);
      const spillChannel = screen === 'green' ? 5 : 6;
      expect(output[spillChannel]).toBeLessThanOrEqual(41);
      expect(output.slice(8, 11)).toEqual([200, 40, 30]);
    },
  );

  renderTest('feathers the matte while preserving partially transparent input', () => {
    const output = renderKey('green', [40, 255, 0, 128], { similarity: 0.05, blend: 0.1 });
    expect(output[3]).toBeGreaterThan(45);
    expect(output[3]).toBeLessThan(60);
  });

  renderTest('keys the exact screen color even at zero similarity and blend', () => {
    const output = renderKey('green', [0, 255, 0, 255, 1, 255, 0, 255], {
      similarity: 0,
      blend: 0,
    });
    expect(output[3]).toBe(0);
    expect(output[7]).toBe(255);
  });

  renderTest('leaves retained colors intact when spill suppression is disabled', () => {
    const output = renderKey('green', [40, 160, 40, 200], { similarity: 0.05, blend: 0, spill: 0 });
    expect(output).toEqual([40, 160, 40, 200]);
  });

  renderTest('clamps spill strength and falls back safely for non-finite parameters', () => {
    const output = renderKey('blue', [40, 40, 160, 200], {
      similarity: Number.NaN,
      blend: Number.POSITIVE_INFINITY,
      spill: 9,
    });
    expect(output).toEqual([40, 40, 40, 200]);
  });

  it('brightness-contrast emits an identity RGB filter for neutral inputs', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 0, contrast: 0 },
      },
      '0:v',
      'e1',
    );
    expect(result).toContain('lutrgb');
    expect(result).toContain('val*1.00000000+0.00000000*maxval');
  });

  it('brightness-contrast with non-zero params', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 0.15, contrast: 0.2 },
      },
      '0:v',
      'e1',
    );
    expect(result).toContain('lutrgb');
    expect(result).toContain('val*1.20000000+0.05000000*maxval');
  });

  it('bounds brightness and contrast to the same numeric range as the preview', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 2, contrast: -2 },
      },
      'in',
      'out',
    );
    expect(result).toContain('val*0.00000000+1.50000000*maxval');
    expect(result).toContain('[in]');
    expect(result).toContain('[out]');
  });

  it('sepia produces colorchannelmixer filter', () => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId: 'sepia', enabled: true, params: { amount: 0.5 } },
      'in',
      'out',
    );
    expect(result).toContain('colorchannelmixer');
    expect(result).toContain('[in]');
    expect(result).toContain('[out]');
  });

  it.each(['gaussian-blur', 'blur'])('preserves pixels for zero-strength %s', (effectId) => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId, enabled: true, params: { amount: 0 } },
      '0:v',
      'out',
    );
    expect(result).toBe('[0:v]null[out]');
  });

  it('gaussian-blur keeps RGB and alpha in the shared sampled kernel', () => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId: 'gaussian-blur', enabled: true, params: { amount: 4 } },
      '0:v',
      'blurred',
    );
    expect(result).toContain('[0:v]format=gbrap,pad=');
    expect(result).toContain('alpha(X,Y)');
    expect(result).toContain('interpolation=bilinear');
    expect(result).toContain('format=rgba[blurred]');
    expect(result).not.toContain('gblur=');
  });

  it.each([{ hue: 0, saturation: 0 }, {}] as Record<string, number>[])(
    'uses an exact identity for neutral hue and saturation: %j',
    (params) => {
      expect(
        effectToFfmpegFilter(
          { id: 'e1', effectId: 'hue-saturation', enabled: true, params },
          'in',
          'out',
        ),
      ).toBe('[in]null[out]');
    },
  );

  it('hue-saturation produces hue filter', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'hue-saturation',
        enabled: true,
        params: { hue: 0.1, saturation: 0.3 },
      },
      '0:v',
      'out',
    );
    expect(result).toContain('hue=');
    expect(result).toContain('h=18.0');
    expect(result).toContain('s=1.30');
  });

  it('unknown effect returns undefined', () => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId: 'nonexistent-effect', enabled: true, params: {} },
      '0:v',
      'e1',
    );
    expect(result).toBeUndefined();
  });

  it('disabled effect returns undefined', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: false,
        params: { brightness: 0.5, contrast: 0.5 },
      },
      '0:v',
      'e1',
    );
    expect(result).toBeUndefined();
  });

  it('effectStackToFfmpegFiltergraph chains multiple filters', () => {
    const result = effectStackToFfmpegFiltergraph([
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 0.05, contrast: 0.1 },
      },
      { id: 'e2', effectId: 'gaussian-blur', enabled: true, params: { amount: 3 } },
    ]);
    expect(result).toBeDefined();
    expect(result).toContain('lutrgb');
    expect(result).toContain('geq=');
  });

  it('retains one shared halo through consecutive blurs before the final crop', () => {
    const result = effectStackToFfmpegFiltergraph([
      { id: 'first', effectId: 'gaussian-blur', enabled: true, params: { amount: 4 } },
      { id: 'second', effectId: 'blur', enabled: true, params: { amount: 4 } },
    ]);
    expect(result).toBeDefined();
    expect(result!.match(/pad=iw/g)).toHaveLength(1);
    expect(result!.match(/crop=iw/g)).toHaveLength(1);
    expect(result).toContain('pad=iw+52:ih+52:26:26');
    expect(result).toMatch(/\[e1\]crop=iw-52:ih-52:26:26,format=rgba\[v\]$/);
  });

  it('effectStackToFfmpegFiltergraph handles empty input', () => {
    expect(effectStackToFfmpegFiltergraph([])).toBeUndefined();
    expect(
      effectStackToFfmpegFiltergraph([
        { id: 'e1', effectId: 'brightness-contrast', enabled: false, params: {} },
      ]),
    ).toBeUndefined();
  });

  it('rejects filtergraph label injection attempts', () => {
    expect(() =>
      effectToFfmpegFilter(
        { id: 'v1', effectId: 'vignette', enabled: true, params: { amount: 0.4 } },
        '0:v];bad',
        'out',
      ),
    ).toThrow(RangeError);
    expect(() =>
      effectStackToFfmpegFiltergraph(
        [{ id: 'v1', effectId: 'vignette', enabled: true, params: { amount: 0.4 } }],
        '0:v;echo',
      ),
    ).toThrow(RangeError);
  });

  it.each([
    ['green', 0],
    ['green', 2],
    ['blue', 3],
  ] as const)(
    'OF-061: evaluates moving-edge %s chroma key + despill and keyed transition compositing',
    (screen, frameIndex) => {
      const fixture = createMovingEdgeChromaFixture({
        width: 64,
        height: 48,
        screen,
        frameIndex,
        frames: 6,
      });
      const params = { screen, similarity: 0.2, blend: 0.25, spill: 0.9 };
      const keyed = applyChromaKeyBuffer(fixture.sourceRgba, fixture.width, fixture.height, params);
      const metrics = evaluateChromaKeyMatte({
        sourceRgba: fixture.sourceRgba,
        keyedRgba: keyed,
        groundTruthAlpha: fixture.groundTruthAlpha,
        width: fixture.width,
        height: fixture.height,
        screen,
      });

      expect(metrics.alphaIoU).toBeGreaterThanOrEqual(0.92);
      expect(metrics.thresholdIoU).toBeGreaterThanOrEqual(0.95);
      expect(metrics.alphaMae).toBeLessThanOrEqual(0.03);
      expect(metrics.boundaryIoU).toBeGreaterThanOrEqual(0.75);
      expect(metrics.retainedForegroundFidelity).toBeGreaterThanOrEqual(0.99);
      expect(metrics.retainedForegroundMaxDelta).toBeLessThanOrEqual(2);
      expect(metrics.spillSuppressionRatio).toBeGreaterThanOrEqual(0.85);

      const over = compositeKeyedOverBackground(
        keyed,
        fixture.backgroundRgba,
        fixture.width,
        fixture.height,
      );
      expect(over[3]).toBe(255);
      // Background corner pixel remains pure background color (no green/blue bleed)
      expect(over[0]).toBe(fixture.backgroundRgba[0]);
      expect(over[1]).toBe(fixture.backgroundRgba[1]);
      expect(over[2]).toBe(fixture.backgroundRgba[2]);

      const dissolvedStart = compositeKeyedOverBackground(
        keyed,
        fixture.backgroundRgba,
        fixture.width,
        fixture.height,
        { transitionMode: 'dissolve', transitionProgress: 0 },
      );
      expect(dissolvedStart).toEqual(fixture.backgroundRgba);

      const wipedHalf = compositeKeyedOverBackground(
        keyed,
        fixture.backgroundRgba,
        fixture.width,
        fixture.height,
        { transitionMode: 'wipe-left', transitionProgress: 0.5 },
      );
      // Right-half exterior stays pure background at 50% wipe
      const rightMidIdx = (24 * fixture.width + 60) * 4;
      expect(wipedHalf[rightMidIdx]).toBe(fixture.backgroundRgba[rightMidIdx]);
    },
  );

  renderTest(
    'OF-061: matches real FFmpeg chroma-key output on moving-edge frame within 2 levels',
    () => {
      const fixture = createMovingEdgeChromaFixture({
        width: 48,
        height: 36,
        screen: 'green',
        frameIndex: 1,
      });
      const params = { screen: 'green' as const, similarity: 0.3, blend: 0.25, spill: 0.9 };
      const cpuKeyed = applyChromaKeyBuffer(
        fixture.sourceRgba,
        fixture.width,
        fixture.height,
        params,
      );
      const graph = effectStackToFfmpegFiltergraph([
        { id: 'key', effectId: 'chroma-key', enabled: true, params },
      ]);
      expect(graph).toBeDefined();
      const ffKeyed = runFiltergraphRgba(graph!, fixture.sourceRgba, fixture.width, fixture.height);

      let maxChannelDiff = 0;
      for (let i = 0; i < cpuKeyed.length; i++) {
        maxChannelDiff = Math.max(maxChannelDiff, Math.abs(cpuKeyed[i]! - ffKeyed[i]!));
      }
      expect(maxChannelDiff).toBeLessThanOrEqual(2);
    },
  );

  renderTest(
    'executes stylized filter stack on real FFmpeg preserving alpha without label collisions',
    () => {
      const width = 24;
      const height = 24;
      const rgba = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 4;
          rgba[idx] = Math.round((x / (width - 1)) * 220);
          rgba[idx + 1] = Math.round((y / (height - 1)) * 200);
          rgba[idx + 2] = (x + y) % 2 === 0 ? 180 : 60;
          rgba[idx + 3] = 180;
        }
      }

      const stack = [
        { id: 's1', effectId: 'vignette', enabled: true, params: { amount: 0.45 } },
        { id: 's2', effectId: 'posterize', enabled: true, params: { levels: 6 } },
        { id: 's3', effectId: 'pixelate', enabled: true, params: { blockSize: 4 } },
        { id: 's4', effectId: 'noise', enabled: true, params: { amount: 0.1, seed: 7 } },
        { id: 's5', effectId: 'unsharp-mask', enabled: true, params: { amount: 0.6, radius: 1 } },
        { id: 's6', effectId: 'vibrance', enabled: true, params: { amount: 0.35 } },
        { id: 's7', effectId: 'glow', enabled: true, params: { amount: 0.35 } },
        { id: 's8', effectId: 'bloom', enabled: true, params: { amount: 0.3, threshold: 0.5 } },
        { id: 's9', effectId: 'chromatic-aberration', enabled: true, params: { shiftPx: 2 } },
        {
          id: 's10',
          effectId: 'curves',
          enabled: true,
          params: { shadows: 0.05, midtones: 0.08, highlights: -0.05 },
        },
        {
          id: 's11',
          effectId: 'color-overlay',
          enabled: true,
          params: { r: 240, g: 160, b: 80, opacity: 0.2 },
        },
        { id: 's12', effectId: 'crt', enabled: true, params: { scanlines: 0.4 } },
        { id: 's13', effectId: 'emboss', enabled: true, params: { strength: 1.0 } },
        { id: 's14', effectId: 'edge-detect', enabled: true, params: { threshold: 0.3 } },
        {
          id: 's15',
          effectId: 'monochrome',
          enabled: true,
          params: { threshold: 0.5, softness: 0.05, contrast: 0.2, invert: 0 },
        },
      ] as const;

      const graph = effectStackToFfmpegFiltergraph(stack);
      expect(graph).toBeDefined();
      const out = runFiltergraphRgba(graph!, rgba, width, height);
      expect(out.length).toBe(rgba.length);
      // Alpha must remain 180 across the stack
      expect(out[3]).toBe(180);
      expect(out[(12 * width + 12) * 4 + 3]).toBe(180);
    },
  );

  it('normalizes vidstab options and rejects filtergraph injection in transform path', () => {
    const opts = normalizeVidstabOptions({
      shakiness: 9,
      accuracy: 2,
      unsharp: { lumaSize: 6, lumaAmount: 1.2 },
    });
    expect(opts.shakiness).toBe(9);
    expect(opts.accuracy).toBe(9); // accuracy >= shakiness invariant
    expect(opts.unsharp.lumaSize).toBe(7); // forced odd
    expect(buildVidstabDetectFilter('transforms.trf', opts)).toContain(
      'vidstabdetect=result=transforms.trf:shakiness=9:accuracy=9',
    );
    expect(buildVidstabTransformFilter('transforms.trf', opts)).toContain(
      'unsharp=lx=7:ly=7:la=1.20',
    );
    expect(() => escapeFfmpegFilterValue('transforms.trf;bad=1')).toThrow(RangeError);
    expect(() => escapeFfmpegFilterValue("transforms'.trf")).toThrow(RangeError);
  });

  it('reports missing vidstab filters cleanly without leaving temp files', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'joy-vidstab-test-'));
    try {
      const inputPath = join(scratch, 'clip.mp4');
      const outputPath = join(scratch, 'out.mp4');
      writeFileSync(inputPath, Buffer.from('not-used-before-probe'));

      const missingFilter = await stabilizeClipWithVidstab({
        inputPath,
        outputPath,
        allowedRoots: [scratch],
        tempParentDir: scratch,
        probeFilters: () => ({ vidstabdetect: false, vidstabtransform: false, unsharp: true }),
      });
      expect(missingFilter.ok).toBe(false);
      expect(missingFilter.code).toBe('VIDSTAB_FILTER_MISSING');
      expect(missingFilter.missingFilters).toEqual(['vidstabdetect', 'vidstabtransform']);
      expect(missingFilter.tempDirCleaned).toBe(true);

      const missingBin = await stabilizeClipWithVidstab({
        inputPath,
        outputPath,
        allowedRoots: [scratch],
        tempParentDir: scratch,
        probeFilters: () => undefined,
      });
      expect(missingBin.ok).toBe(false);
      expect(missingBin.code).toBe('FFMPEG_MISSING');
      expect(missingBin.tempDirCleaned).toBe(true);

      const outsidePath = await stabilizeClipWithVidstab({
        inputPath: join(scratch, '..', 'outside.mp4'),
        outputPath,
        allowedRoots: [scratch],
      });
      expect(outsidePath.ok).toBe(false);
      expect(outsidePath.code).toBe('INVALID_PATH');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  renderTest('rejects symlink input paths for vidstab stabilization', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'joy-vidstab-sym-'));
    try {
      const realInput = join(scratch, 'real.mp4');
      const linkInput = join(scratch, 'link.mp4');
      const outputPath = join(scratch, 'out.mp4');
      writeFileSync(realInput, Buffer.from('dummy'));
      let linked = false;
      try {
        symlinkSync(realInput, linkInput);
        linked = true;
      } catch {
        // Windows without Developer Mode may disallow symlinks; skip symlink-create assertion only if OS denies symlink creation
      }
      if (linked) {
        const res = await stabilizeClipWithVidstab({
          inputPath: linkInput,
          outputPath,
          allowedRoots: [scratch],
        });
        expect(res.ok).toBe(false);
        expect(res.code).toBe('SYMLINK_REJECTED');
        expect(res.tempDirCleaned).toBe(true);
      }

      // Symlinked/junctioned allowedRoots canonicalizes cleanly, while symlinked/junctioned
      // parent components inside an allowed root are rejected with SYMLINK_REJECTED.
      const realRoot = join(scratch, 'real-root');
      const realSub = join(realRoot, 'sub');
      const junctionRoot = join(scratch, 'junction-root');
      const nestedSymlinkParent = join(realRoot, 'linked-sub');
      mkdirSync(realSub, { recursive: true });
      const confinedClip = join(realSub, 'clip.mp4');
      writeFileSync(confinedClip, Buffer.from('dummy-mp4'));
      const dirType = process.platform === 'win32' ? 'junction' : 'dir';
      let dirLinked = false;
      try {
        symlinkSync(realRoot, junctionRoot, dirType);
        symlinkSync(realSub, nestedSymlinkParent, dirType);
        dirLinked = true;
      } catch {
        // Ignore if environment prohibits directory links
      }
      if (dirLinked) {
        const throughNestedLink = await stabilizeClipWithVidstab({
          inputPath: join(nestedSymlinkParent, 'clip.mp4'),
          outputPath: join(realRoot, 'out-nested.mp4'),
          allowedRoots: [realRoot],
        });
        expect(throughNestedLink.ok).toBe(false);
        expect(throughNestedLink.code).toBe('SYMLINK_REJECTED');

        // Junctioned allowedRoots resolves canonically via realpathSync(root) for both canonical
        // and junction-prefixed paths, advancing past path verification to filter probing.
        const viaJunctionCanonical = await stabilizeClipWithVidstab({
          inputPath: join(realSub, 'clip.mp4'),
          outputPath: join(realRoot, 'out-canonical.mp4'),
          allowedRoots: [junctionRoot],
          probeFilters: () => ({ vidstabdetect: false, vidstabtransform: false, unsharp: false }),
        });
        expect(viaJunctionCanonical.ok).toBe(false);
        expect(viaJunctionCanonical.code).toBe('VIDSTAB_FILTER_MISSING');

        const viaJunctionRoot = await stabilizeClipWithVidstab({
          inputPath: join(junctionRoot, 'sub', 'clip.mp4'),
          outputPath: join(junctionRoot, 'out.mp4'),
          allowedRoots: [junctionRoot],
          probeFilters: () => ({ vidstabdetect: false, vidstabtransform: false, unsharp: false }),
        });
        expect(viaJunctionRoot.ok).toBe(false);
        expect(viaJunctionRoot.code).toBe('VIDSTAB_FILTER_MISSING');
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  renderTest(
    'runs real two-pass FFmpeg vidstab stabilization on a shaky synthetic clip and cleans temp dir',
    async () => {
      const scratch = mkdtempSync(join(tmpdir(), 'joy-vidstab-real-'));
      const tempBase = join(scratch, 'tmp');
      mkdirSync(tempBase, { recursive: true });
      try {
        const width = 256;
        const height = 192;
        const frameCount = 24;
        const rawFrames = Buffer.alloc(width * height * 3 * frameCount);
        // Render a non-periodic multi-feature synthetic scene whose camera shakes sinusoidally
        for (let f = 0; f < frameCount; f++) {
          const shiftX = Math.round(Math.sin(f * 1.1) * 10);
          const shiftY = Math.round(Math.cos(f * 1.3) * 8);
          const frameOffset = f * width * height * 3;
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              const sx = x - shiftX;
              const sy = y - shiftY;
              const distCenter = Math.hypot(sx - 128, sy - 96);
              const inDisc = distCenter <= 34;
              const inBar = sx >= 52 && sx < 76 && sy >= 36 && sy < 148;
              const inCornerBox = sx >= 170 && sx < 214 && sy >= 44 && sy < 84;
              const gradR = Math.max(20, Math.min(220, Math.round(40 + sx * 0.65)));
              const gradG = Math.max(20, Math.min(220, Math.round(50 + sy * 0.8)));
              const gradB = Math.max(20, Math.min(220, Math.round(90 + (sx - sy) * 0.25)));
              const idx = frameOffset + (y * width + x) * 3;
              if (inDisc) {
                rawFrames[idx] = 240;
                rawFrames[idx + 1] = 195;
                rawFrames[idx + 2] = 45;
              } else if (inBar) {
                rawFrames[idx] = 220;
                rawFrames[idx + 1] = 60;
                rawFrames[idx + 2] = 60;
              } else if (inCornerBox) {
                rawFrames[idx] = 45;
                rawFrames[idx + 1] = 195;
                rawFrames[idx + 2] = 225;
              } else {
                rawFrames[idx] = gradR;
                rawFrames[idx + 1] = gradG;
                rawFrames[idx + 2] = gradB;
              }
            }
          }
        }

        const inputMp4 = join(scratch, 'shaky.mp4');
        const outputMp4 = join(scratch, 'stabilized.mp4');
        const gen = spawnSync(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            '-video_size',
            `${width}x${height}`,
            '-framerate',
            '24',
            '-i',
            'pipe:0',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-crf',
            '15',
            inputMp4,
          ],
          { input: rawFrames, windowsHide: true },
        );
        expect(gen.status, gen.stderr?.toString()).toBe(0);

        const res = await stabilizeClipWithVidstab({
          inputPath: inputMp4,
          outputPath: outputMp4,
          allowedRoots: [scratch],
          tempParentDir: tempBase,
          options: {
            shakiness: 8,
            accuracy: 15,
            smoothing: 15,
            crop: 'black',
            optzoom: 1,
            unsharp: true,
          },
        });
        expect(res.ok, res.message).toBe(true);
        expect(res.code).toBe('OK');
        expect(res.tempDirCleaned).toBe(true);
        expect(res.outputBytes).toBeGreaterThan(0);
        expect(readdirSync(tempBase)).toEqual([]);

        const decodeLumaFrames = (path: string): Uint8Array => {
          const dec = spawnSync(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-i',
              path,
              '-f',
              'rawvideo',
              '-pix_fmt',
              'gray',
              'pipe:1',
            ],
            { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
          );
          expect(dec.error).toBeUndefined();
          expect(dec.status, dec.stderr?.toString()).toBe(0);
          return new Uint8Array(dec.stdout);
        };

        const meanInterframeDiff = (lumaBuf: Uint8Array): number => {
          const frameBytes = width * height;
          const count = Math.floor(lumaBuf.length / frameBytes);
          let total = 0;
          let samples = 0;
          for (let f = 1; f < count; f++) {
            const prev = (f - 1) * frameBytes;
            const curr = f * frameBytes;
            for (let y = 24; y < height - 24; y++) {
              for (let x = 24; x < width - 24; x++) {
                total += Math.abs(lumaBuf[curr + y * width + x]! - lumaBuf[prev + y * width + x]!);
                samples++;
              }
            }
          }
          return total / Math.max(1, samples);
        };

        const shakyDiff = meanInterframeDiff(decodeLumaFrames(inputMp4));
        const stabDiff = meanInterframeDiff(decodeLumaFrames(outputMp4));
        expect(stabDiff).toBeLessThan(shakyDiff * 0.55);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
});
