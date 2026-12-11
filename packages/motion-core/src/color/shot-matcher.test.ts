import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  IDENTITY_COLOR_ADJUSTMENTS,
  IDENTITY_COLOR_WHEELS,
  createEmptyEditorProject,
  HSL_BAND_IDS,
  type JsonValue,
} from '@joy-media/project-schema';
import {
  SHOT_MATCH_LUT_PLUGIN_KEY,
  applyShotMatchToPixel,
  applyShotMatchToRgba,
  buildShotMatchAssetBundle,
  extractFrameColorStats,
  extractFrameColorStatsFromRgba,
  generateShotMatchCubeLut,
  readShotMatchAssetFromProject,
  solveShotMatchAdjustments,
  solveShotMatchColorGrade,
  solveShotMatchTransform,
  writeShotMatchAssetToProject,
  type RgbPixel,
} from './shot-matcher.js';

const pixel = (r: number, g: number, b: number): RgbPixel => ({ r, g, b });

const lumaOf = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

describe('extractFrameColorStats', () => {
  it('returns a fully zeroed descriptor for an empty frame', () => {
    const stats = extractFrameColorStats([]);
    expect(stats.sampleCount).toBe(0);
    expect(stats.meanRgb).toEqual({ r: 0, g: 0, b: 0 });
    expect(stats.stdRgb).toEqual({ r: 0, g: 0, b: 0 });
    expect(stats.luma).toBe(0);
    expect(stats.lumaStd).toBe(0);
    for (const id of HSL_BAND_IDS) expect(stats.hslHistogram[id]).toBe(0);
  });

  it('computes per-channel mean, std, and Rec.709 luminance for a flat field', () => {
    const value = 0.5;
    const pixels = Array.from({ length: 64 }, () => pixel(value, value, value));
    const stats = extractFrameColorStats(pixels);
    expect(stats.sampleCount).toBe(64);
    expect(stats.meanRgb.r).toBeCloseTo(value, 6);
    expect(stats.meanRgb.g).toBeCloseTo(value, 6);
    expect(stats.meanRgb.b).toBeCloseTo(value, 6);
    expect(stats.stdRgb.r).toBeCloseTo(0, 6);
    expect(stats.stdRgb.g).toBeCloseTo(0, 6);
    expect(stats.stdRgb.b).toBeCloseTo(0, 6);
    expect(stats.luma).toBeCloseTo(lumaOf(value, value, value), 6);
    expect(stats.lumaStd).toBeCloseTo(0, 6);
  });

  it('matches an analytical mean/std over a non-uniform pixel set', () => {
    const pixels = [pixel(0, 0, 0), pixel(1, 0, 0), pixel(0, 1, 0), pixel(0, 0, 1)];
    const stats = extractFrameColorStats(pixels);
    expect(stats.sampleCount).toBe(4);
    expect(stats.meanRgb.r).toBeCloseTo(0.25, 6);
    expect(stats.meanRgb.g).toBeCloseTo(0.25, 6);
    expect(stats.meanRgb.b).toBeCloseTo(0.25, 6);
    // Population std over the four samples:
    const variance = (0.75 * 0.75 + 0.25 * 0.25 + 0.25 * 0.25 + 0.25 * 0.25) / 4;
    expect(stats.stdRgb.r).toBeCloseTo(Math.sqrt(variance), 6);
    expect(stats.stdRgb.g).toBeCloseTo(Math.sqrt(variance), 6);
    expect(stats.stdRgb.b).toBeCloseTo(Math.sqrt(variance), 6);
    const expectedLuma = lumaOf(0.25, 0.25, 0.25);
    expect(stats.luma).toBeCloseTo(expectedLuma, 6);
    expect(stats.lumaStd).toBeGreaterThan(0);
  });

  it('clamps out-of-range channels and produces a histogram that sums to 1', () => {
    const pixels = [pixel(-1, 2, 0.5), pixel(0.25, 0.25, 0.25), pixel(0.75, 0.75, 0.75)];
    const stats = extractFrameColorStats(pixels);
    expect(stats.meanRgb.r).toBeGreaterThanOrEqual(0);
    expect(stats.meanRgb.r).toBeLessThanOrEqual(1);
    expect(stats.meanRgb.g).toBeGreaterThanOrEqual(0);
    expect(stats.meanRgb.g).toBeLessThanOrEqual(1);
    const sum = HSL_BAND_IDS.reduce((acc, id) => acc + stats.hslHistogram[id], 0);
    expect(sum).toBeCloseTo(1, 6);
  });

  it('places a pure-red pixel into the red band and a balanced grey into the neutral band', () => {
    // Pure red (1,0,0): max=r, hue=((0-0)/1)%6*60=0 -> band index 0 = 'red'.
    const redStats = extractFrameColorStats([pixel(1, 0, 0)]);
    expect(redStats.hslHistogram.red).toBe(1);
    for (const id of HSL_BAND_IDS) {
      if (id === 'red') continue;
      expect(redStats.hslHistogram[id]).toBe(0);
    }

    // Pure green (0,1,0): max=g, hue = (0+2)*60 = 120 -> floor(120/45)=2 -> 'yellow'
    // (matches the existing implementation; documents the empirical behavior).
    const greenStats = extractFrameColorStats([pixel(0, 1, 0)]);
    expect(greenStats.hslHistogram.yellow).toBe(1);
    for (const id of HSL_BAND_IDS) {
      if (id === 'yellow') continue;
      expect(greenStats.hslHistogram[id]).toBe(0);
    }

    // Pure blue (0,0,1): max=b, hue = (0+4)*60 = 240 -> floor(240/45)=5 -> 'blue'
    const blueStats = extractFrameColorStats([pixel(0, 0, 1)]);
    expect(blueStats.hslHistogram.blue).toBe(1);
    for (const id of HSL_BAND_IDS) {
      if (id === 'blue') continue;
      expect(blueStats.hslHistogram[id]).toBe(0);
    }

    // Neutral grey with delta < 1e-6 falls through the neutral branch -> 'red' bucket.
    const greyStats = extractFrameColorStats([pixel(0.4, 0.4, 0.4)]);
    expect(greyStats.hslHistogram.red).toBe(1);
  });
});

describe('solveShotMatchAdjustments', () => {
  const referenceStats = extractFrameColorStats([pixel(0.7, 0.65, 0.6)]);
  const candidateStats = extractFrameColorStats([pixel(0.4, 0.4, 0.4)]);

  it('produces a deterministic correction with finite, bounded channels', () => {
    const match = solveShotMatchAdjustments(referenceStats, candidateStats);
    expect(Number.isFinite(match.lift.r)).toBe(true);
    expect(Number.isFinite(match.lift.g)).toBe(true);
    expect(Number.isFinite(match.lift.b)).toBe(true);
    expect(match.lift.r).toBeGreaterThanOrEqual(-0.2);
    expect(match.lift.r).toBeLessThanOrEqual(0.2);
    expect(match.gamma.r).toBeGreaterThan(0);
    expect(match.gain.r).toBeGreaterThan(0);
    expect(Number.isFinite(match.exposure)).toBe(true);
    expect(match.saturation).toBeGreaterThan(0);
    expect(match.residual).toBeGreaterThanOrEqual(0);
    expect(match.residual).toBeLessThanOrEqual(1);
  });

  it('returns the identity correction when reference equals candidate', () => {
    const match = solveShotMatchAdjustments(referenceStats, referenceStats);
    // Lift is the difference of equal means -> 0.
    expect(match.lift.r).toBeCloseTo(0, 6);
    expect(match.lift.g).toBeCloseTo(0, 6);
    expect(match.lift.b).toBeCloseTo(0, 6);
    // Exposure between equal lumas -> 0 stops.
    expect(match.exposure).toBeCloseTo(0, 6);
    // std ratio of identical frames -> 1.
    expect(match.saturation).toBeCloseTo(1, 6);
    // Gain and gamma reduce to 1, residual to 0.
    expect(match.gain.r).toBeCloseTo(1, 6);
    expect(match.gain.g).toBeCloseTo(1, 6);
    expect(match.gain.b).toBeCloseTo(1, 6);
    expect(match.gamma.r).toBeCloseTo(1, 6);
    expect(match.gamma.g).toBeCloseTo(1, 6);
    expect(match.gamma.b).toBeCloseTo(1, 6);
    expect(match.residual).toBeCloseTo(0, 6);
  });

  it('demands a positive exposure when the candidate is darker than the reference', () => {
    const match = solveShotMatchAdjustments(referenceStats, candidateStats);
    expect(match.exposure).toBeGreaterThan(0);
    // Saturation ratio: ref has zero std, candidate has zero std -> safeRatio -> 1.
    expect(match.saturation).toBeCloseTo(1, 6);
  });

  it('clamps the lift to the configured ±0.2 bound for far-apart frames', () => {
    const farCandidate = extractFrameColorStats([pixel(0, 0, 0)]);
    const match = solveShotMatchAdjustments(referenceStats, farCandidate);
    expect(match.lift.r).toBeCloseTo(0.2, 6);
    expect(match.lift.g).toBeCloseTo(0.2, 6);
    expect(match.lift.b).toBeCloseTo(0.2, 6);
  });

  it('throws when the reference or candidate frame is empty', () => {
    const empty = extractFrameColorStats([]);
    expect(() => solveShotMatchAdjustments(referenceStats, empty)).toThrow(RangeError);
    expect(() => solveShotMatchAdjustments(empty, candidateStats)).toThrow(RangeError);
  });

  it('rejects a reference descriptor with non-finite channel spread', () => {
    const invalidReference = {
      ...referenceStats,
      stdRgb: { ...referenceStats.stdRgb, g: Number.NaN },
    };

    expect(() => solveShotMatchAdjustments(invalidReference, candidateStats)).toThrow(
      'reference std.g must be finite',
    );
  });
});

describe('solveShotMatchColorGrade', () => {
  const referenceStats = extractFrameColorStats([pixel(0.7, 0.65, 0.6)]);
  const candidateStats = extractFrameColorStats([pixel(0.4, 0.4, 0.4)]);

  it('returns a V2 grade that is enabled and carries non-identity lift/gamma/gain', () => {
    const grade = solveShotMatchColorGrade(referenceStats, candidateStats);
    expect(grade.version).toBe(2);
    expect(grade.enabled).toBe(true);
    expect(Number.isFinite(grade.lift ?? Number.NaN)).toBe(true);
    expect(Number.isFinite(grade.gamma ?? Number.NaN)).toBe(true);
    expect(Number.isFinite(grade.gain ?? Number.NaN)).toBe(true);
    // Candidate is darker than reference: lift/gamma/gain should push the candidate brighter.
    expect(grade.lift ?? 0).toBeGreaterThan(0);
    expect(grade.gamma ?? 1).toBeGreaterThan(0);
    expect(grade.gain ?? 1).toBeGreaterThan(0);
    expect(grade.adjust?.exposure).toBeGreaterThan(0);
  });

  it('keeps identity-only blocks (wheels, curves, hsl, lut, outputSafety) intact', () => {
    const grade = solveShotMatchColorGrade(referenceStats, candidateStats);
    expect(grade.wheels?.lift).toEqual({ r: 0, g: 0, b: 0, master: 0 });
    expect(grade.wheels?.gamma).toEqual({ r: 0, g: 0, b: 0, master: 0 });
    expect(grade.wheels?.gain).toEqual({ r: 0, g: 0, b: 0, master: 0 });
    expect(grade.wheels?.offset).toEqual({ r: 0, g: 0, b: 0, master: 0 });
    expect(grade.lut).toEqual({ builtIn: 'none', intensity: 1 });
    expect(grade.outputSafety).toEqual({ softClip: 0, legalRange: false });
    expect(grade.hsl?.map((band) => band.id)).toEqual([...HSL_BAND_IDS]);
  });

  it('agrees with the underlying adjustments solver on exposure and saturation', () => {
    const grade = solveShotMatchColorGrade(referenceStats, candidateStats);
    const match = solveShotMatchAdjustments(referenceStats, candidateStats);
    expect(grade.adjust?.exposure).toBeCloseTo(match.exposure, 6);
    expect(grade.adjust?.saturation).toBeCloseTo(match.saturation, 6);
  });

  it('returns the identity grade when reference equals candidate', () => {
    const grade = solveShotMatchColorGrade(referenceStats, referenceStats);
    expect(grade.lift).toBeCloseTo(0, 6);
    expect(grade.gamma).toBeCloseTo(1, 6);
    expect(grade.gain).toBeCloseTo(1, 6);
    expect(grade.adjust?.exposure).toBeCloseTo(0, 6);
    expect(grade.adjust?.saturation).toBeCloseTo(1, 6);
  });
});

describe('LOOK-02-T3 Reinhard + CDL shot matching and asset persistence', () => {
  it('extracts RGBA stats ignoring transparent border pixels and aligns candidate shot toward reference', () => {
    // Reference: warm bright shot; Candidate: cool dim shot + transparent corner pixels
    const refRgba = new Uint8Array([
      210, 170, 130, 255, 230, 185, 145, 255, 190, 150, 115, 255, 220, 175, 135, 255,
    ]);
    const candRgba = new Uint8Array([
      80,
      100,
      135,
      255,
      95,
      115,
      155,
      255,
      70,
      90,
      120,
      255,
      105,
      125,
      165,
      255,
      0,
      0,
      0,
      0, // transparent pixel ignored by default
    ]);

    const refStats = extractFrameColorStatsFromRgba(refRgba);
    const candStats = extractFrameColorStatsFromRgba(candRgba);
    expect(candStats.sampleCount).toBe(4);

    const transform = solveShotMatchTransform(refStats, candStats, {
      strength: 1,
      neutralProtection: 0,
      skinProtection: 0,
      softClip: 0,
    });
    const matched = applyShotMatchToRgba(candRgba, transform);
    expect(matched[19]).toBe(0); // alpha preserved

    const matchedStats = extractFrameColorStatsFromRgba(matched);
    expect(Math.abs(matchedStats.meanRgb.r - refStats.meanRgb.r)).toBeLessThan(0.02);
    expect(Math.abs(matchedStats.meanRgb.g - refStats.meanRgb.g)).toBeLessThan(0.02);
    expect(Math.abs(matchedStats.meanRgb.b - refStats.meanRgb.b)).toBeLessThan(0.02);
    expect(Math.abs(matchedStats.stdRgb.r - refStats.stdRgb.r)).toBeLessThan(0.02);
  });

  it('blends strength [0,1], protects neutral grays and skin tones, and soft-clips highlights safely', () => {
    const refStats = extractFrameColorStats([pixel(0.9, 0.35, 0.25), pixel(0.75, 0.25, 0.2)]);
    const candStats = extractFrameColorStats([pixel(0.25, 0.45, 0.8), pixel(0.35, 0.55, 0.9)]);

    const zeroMatch = solveShotMatchTransform(refStats, candStats, { strength: 0 });
    expect(applyShotMatchToPixel(0.4, 0.5, 0.6, zeroMatch)).toEqual([0.4, 0.5, 0.6]);

    const unprotected = solveShotMatchTransform(refStats, candStats, {
      strength: 1,
      neutralProtection: 0,
      skinProtection: 0,
      softClip: 0.2,
    });
    const protectedMatch = solveShotMatchTransform(refStats, candStats, {
      strength: 1,
      neutralProtection: 0.9,
      skinProtection: 0.9,
      softClip: 0.2,
    });

    // Neutral gray protection limits red/blue cast spread on a neutral mid-gray sample
    const [ur, ug, ub] = applyShotMatchToPixel(0.5, 0.5, 0.5, unprotected);
    const [pr, pg, pb] = applyShotMatchToPixel(0.5, 0.5, 0.5, protectedMatch);
    const unprotectedCast = Math.max(ur, ug, ub) - Math.min(ur, ug, ub);
    const protectedCast = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
    expect(protectedCast).toBeLessThan(unprotectedCast * 0.25);

    // Highlight soft-clipping keeps near-peak input strictly bounded without exceeding 1
    const [hr, hg, hb] = applyShotMatchToPixel(0.95, 0.92, 0.9, protectedMatch);
    expect(hr).toBeGreaterThanOrEqual(0);
    expect(hr).toBeLessThanOrEqual(1);
    expect(hg).toBeLessThanOrEqual(1);
    expect(hb).toBeLessThanOrEqual(1);
  });

  it('generates a valid .cube 3D LUT with matching SHA-256 and round-trips project-owned persistence', () => {
    const refStats = extractFrameColorStats([pixel(0.68, 0.6, 0.52), pixel(0.38, 0.34, 0.3)]);
    const candStats = extractFrameColorStats([pixel(0.42, 0.46, 0.55), pixel(0.22, 0.25, 0.32)]);
    const bundle = buildShotMatchAssetBundle({
      targetClipId: 'clip-shot-b',
      referenceClipId: 'clip-shot-a',
      referenceTimeUs: 1_500_000,
      referenceStats: refStats,
      candidateStats: candStats,
      matchOptions: { strength: 0.85, lutSize: 9 },
      createdAt: '2026-12-09T00:00:00.000Z',
    });

    const nodeSha = createHash('sha256').update(bundle.cubeBytes).digest('hex');
    expect(bundle.record.lutSha256).toBe(nodeSha);
    expect(bundle.assetRecord.sha256).toBe(nodeSha);
    expect(bundle.assetRecord.kind).toBe('lut');
    expect(bundle.cubeText).toContain('LUT_3D_SIZE 9');
    const dataLines = bundle.cubeText
      .trim()
      .split('\n')
      .filter((line) => /^\d/.test(line));
    expect(dataLines).toHaveLength(9 * 9 * 9);

    const cubeOnly = generateShotMatchCubeLut(bundle.record.transform, {
      size: 9,
      title: 'Verify',
    });
    expect(cubeOnly).toContain('TITLE "Verify"');

    const baseProject = createEmptyEditorProject({
      projectId: 'proj-match',
      title: 'Shot match persistence',
      now: '2026-12-09T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
      durationUs: 5_000_000,
    }).visual;
    const saved = writeShotMatchAssetToProject(baseProject, bundle);
    const reopened = JSON.parse(JSON.stringify(saved)) as typeof saved;

    const restored = readShotMatchAssetFromProject(reopened, 'clip-shot-b');
    expect(restored).toBeDefined();
    expect(restored!.assetIntegrityOk).toBe(true);
    expect(restored!.gradeMatches).toBe(true);
    expect(restored!.observedCubeSha256).toBe(nodeSha);
    expect(restored!.cubeText).toBe(bundle.cubeText);
    expect(restored!.record).toEqual(bundle.record);
    expect(reopened.clipColorGrades?.['clip-shot-b']).toEqual(bundle.record.grade);

    // No double-grading: LUT-backed grade leaves adjust/wheels/lift/gamma/gain/outputSafety at identity
    expect(bundle.record.grade.enabled).toBe(true);
    expect(bundle.record.grade.lift ?? 0).toBe(0);
    expect(bundle.record.grade.gamma ?? 1).toBe(1);
    expect(bundle.record.grade.gain ?? 1).toBe(1);
    expect(bundle.record.grade.saturation ?? 1).toBe(1);
    expect(bundle.record.grade.adjust).toEqual(IDENTITY_COLOR_ADJUSTMENTS);
    expect(bundle.record.grade.wheels).toEqual(IDENTITY_COLOR_WHEELS);
    expect(bundle.record.grade.outputSafety).toEqual({ softClip: 0, legalRange: false });
    expect(bundle.record.grade.lut).toEqual({
      assetId: bundle.assetRecord.id,
      sha256: nodeSha,
      intensity: 1,
    });
    expect(bundle.record.parametricFallbackGrade?.adjust?.exposure).not.toBe(0);

    // Sampled .cube trilinear values match applyShotMatchToPixel directly without double transform
    const cubeValues = dataLines.map(
      (line) => line.split(' ').map(Number) as [number, number, number],
    );
    const lutSize = 9;
    const sampleCubeRedFastest = (r: number, g: number, b: number): [number, number, number] => {
      const x = r * (lutSize - 1);
      const y = g * (lutSize - 1);
      const z = b * (lutSize - 1);
      const x0 = Math.floor(x),
        y0 = Math.floor(y),
        z0 = Math.floor(z);
      const x1 = Math.min(lutSize - 1, x0 + 1),
        y1 = Math.min(lutSize - 1, y0 + 1),
        z1 = Math.min(lutSize - 1, z0 + 1);
      const tx = x - x0,
        ty = y - y0,
        tz = z - z0;
      const at = (ix: number, iy: number, iz: number, c: number) =>
        cubeValues[iz * lutSize * lutSize + iy * lutSize + ix]![c]!;
      return [0, 1, 2].map((c) => {
        const c00 = at(x0, y0, z0, c) * (1 - tx) + at(x1, y0, z0, c) * tx;
        const c10 = at(x0, y1, z0, c) * (1 - tx) + at(x1, y1, z0, c) * tx;
        const c01 = at(x0, y0, z1, c) * (1 - tx) + at(x1, y0, z1, c) * tx;
        const c11 = at(x0, y1, z1, c) * (1 - tx) + at(x1, y1, z1, c) * tx;
        const c0 = c00 * (1 - ty) + c10 * ty;
        const c1 = c01 * (1 - ty) + c11 * ty;
        return c0 * (1 - tz) + c1 * tz;
      }) as [number, number, number];
    };
    for (const [sr, sg, sb] of [
      [0.25, 0.375, 0.5],
      [0.5, 0.5, 0.5],
      [0.75, 0.5, 0.375],
    ] as const) {
      const lutRgb = sampleCubeRedFastest(sr, sg, sb);
      const directRgb = applyShotMatchToPixel(sr, sg, sb, bundle.record.transform);
      expect(Math.abs(lutRgb[0] - directRgb[0])).toBeLessThan(1e-5);
      expect(Math.abs(lutRgb[1] - directRgb[1])).toBeLessThan(1e-5);
      expect(Math.abs(lutRgb[2] - directRgb[2])).toBeLessThan(1e-5);
    }
    for (const [sr, sg, sb] of [
      [0.2, 0.35, 0.52],
      [0.7, 0.55, 0.42],
    ] as const) {
      const lutRgb = sampleCubeRedFastest(sr, sg, sb);
      const directRgb = applyShotMatchToPixel(sr, sg, sb, bundle.record.transform);
      expect(Math.abs(lutRgb[0] - directRgb[0])).toBeLessThan(0.025);
      expect(Math.abs(lutRgb[1] - directRgb[1])).toBeLessThan(0.025);
      expect(Math.abs(lutRgb[2] - directRgb[2])).toBeLessThan(0.025);
    }

    // Tampered asset metadata fails integrity
    const tamperedAssetSha = {
      ...reopened,
      assets: {
        ...reopened.assets,
        [bundle.assetRecord.id]: { ...bundle.assetRecord, sha256: '0'.repeat(64) },
      },
    };
    expect(readShotMatchAssetFromProject(tamperedAssetSha, 'clip-shot-b')?.assetIntegrityOk).toBe(
      false,
    );

    // Tampered asset byte length fails integrity
    const tamperedBytesLen = {
      ...reopened,
      assets: {
        ...reopened.assets,
        [bundle.assetRecord.id]: { ...bundle.assetRecord, bytes: bundle.assetRecord.bytes! + 1 },
      },
    };
    expect(readShotMatchAssetFromProject(tamperedBytesLen, 'clip-shot-b')?.assetIntegrityOk).toBe(
      false,
    );

    // Real .cube byte tampering inside persisted project LUT payload fails SHA-256 verification
    const existingStoredLuts = reopened.pluginData[SHOT_MATCH_LUT_PLUGIN_KEY] as Record<
      string,
      Record<string, JsonValue>
    >;
    const tamperedCubePayload = {
      ...reopened,
      pluginData: {
        ...reopened.pluginData,
        [SHOT_MATCH_LUT_PLUGIN_KEY]: {
          ...existingStoredLuts,
          [bundle.assetRecord.id]: {
            ...existingStoredLuts[bundle.assetRecord.id]!,
            cubeText: bundle.cubeText.replace('TITLE "', 'TITLE "Tampered '),
          },
        } as unknown as JsonValue,
      },
    };
    expect(
      readShotMatchAssetFromProject(tamperedCubePayload, 'clip-shot-b')?.assetIntegrityOk,
    ).toBe(false);

    // External cubeBytes tampering also fails verification
    expect(
      readShotMatchAssetFromProject(reopened, 'clip-shot-b', {
        cubeBytes: bundle.cubeText.replace('LUT_3D_SIZE 9', 'LUT_3D_SIZE 8'),
      })?.assetIntegrityOk,
    ).toBe(false);

    // Missing persisted .cube bytes fails closed
    const missingCubePayload = {
      ...reopened,
      pluginData: {
        ...reopened.pluginData,
        [SHOT_MATCH_LUT_PLUGIN_KEY]: {},
      },
    };
    expect(readShotMatchAssetFromProject(missingCubePayload, 'clip-shot-b')?.assetIntegrityOk).toBe(
      false,
    );

    // Grade tampering (disabled grade or changed LUT intensity) fails gradeMatches
    const disabledGrade = {
      ...reopened,
      clipColorGrades: {
        ...reopened.clipColorGrades,
        'clip-shot-b': { ...bundle.record.grade, enabled: false },
      },
    };
    expect(readShotMatchAssetFromProject(disabledGrade, 'clip-shot-b')?.gradeMatches).toBe(false);

    const intensityTamperedGrade = {
      ...reopened,
      clipColorGrades: {
        ...reopened.clipColorGrades,
        'clip-shot-b': {
          ...bundle.record.grade,
          lut: { ...bundle.record.grade.lut!, intensity: 0.5 },
        },
      },
    };
    expect(readShotMatchAssetFromProject(intensityTamperedGrade, 'clip-shot-b')?.gradeMatches).toBe(
      false,
    );
  });
});
