import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameIndexAtUs, frameStartUs } from '@joy-media/project-schema';
import {
  DEFAULT_VISION_MODEL_CATALOG,
  createHairEdgePortraitFixture,
  evaluateOptionalModelDownload,
  evaluatePortraitMatteQuality,
  frameIndexToRationalTimeUs,
  segmentPortraitSequence,
  summarizeVisionFeatureStatuses,
  trackPlanarQuadSequence,
  trackPointSequence,
  type PlanarQuad,
  type TrackerFrame,
  type VisionModelCatalogEntry,
} from './index.js';
import { verifyLocalVisionModelInventory } from './model-inventory-node.js';

function createTrackedFrames(
  count: number,
  width = 96,
  height = 96,
): {
  readonly frames: readonly TrackerFrame[];
  readonly expectedCenters: readonly { readonly x: number; readonly y: number }[];
  readonly expectedRotationsDeg: readonly number[];
  readonly seedQuad: PlanarQuad;
} {
  const frames: TrackerFrame[] = [];
  const expectedCenters: { x: number; y: number }[] = [];
  const expectedRotationsDeg: number[] = [];

  const boxW = 24;
  const boxH = 20;

  for (let f = 0; f < count; f++) {
    const cx = 36 + f * 3.5;
    const cy = 36 + f * 2.0;
    const angleDeg = f * 2.5;
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    expectedCenters.push({ x: cx / (width - 1), y: cy / (height - 1) });
    expectedRotationsDeg.push(angleDeg);

    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        // Subtle textured background
        const bg = 28 + ((x * 3 + y * 5) % 15);
        rgba[idx] = bg;
        rgba[idx + 1] = bg;
        rgba[idx + 2] = bg;
        rgba[idx + 3] = 255;

        // Transform pixel back into rotated target card frame
        const dx = x - cx;
        const dy = y - cy;
        const lx = cos * dx + sin * dy;
        const ly = -sin * dx + cos * dy;
        if (Math.abs(lx) <= boxW / 2 && Math.abs(ly) <= boxH / 2) {
          // High-contrast asymmetric corner markers inside card so each corner has strong unique gradient
          const quadrantR = lx < 0 ? 225 : 85;
          const quadrantG = ly < 0 ? 210 : 90;
          const checker = (Math.floor((lx + boxW / 2) / 4) + Math.floor((ly + boxH / 2) / 4)) & 1;
          rgba[idx] = checker ? quadrantR : 245;
          rgba[idx + 1] = checker ? quadrantG : 40;
          rgba[idx + 2] = lx * ly > 0 ? 230 : 45;
        }
      }
    }
    frames.push({ width, height, rgba });
  }

  const seedQuad: PlanarQuad = {
    topLeft: { x: (36 - boxW / 2) / (width - 1), y: (36 - boxH / 2) / (height - 1) },
    topRight: { x: (36 + boxW / 2) / (width - 1), y: (36 - boxH / 2) / (height - 1) },
    bottomRight: { x: (36 + boxW / 2) / (width - 1), y: (36 + boxH / 2) / (height - 1) },
    bottomLeft: { x: (36 - boxW / 2) / (width - 1), y: (36 + boxH / 2) / (height - 1) },
  };

  return { frames, expectedCenters, expectedRotationsDeg, seedQuad };
}

describe('LOOK-02-T2 vision, tracking, matte tiers, and model inventory', () => {
  it('tracks a 2D point across frames with sub-pixel rational-time keyframes, out-of-frame detection, and abort cancellation', () => {
    const { frames, expectedCenters } = createTrackedFrames(6);
    const fps = { num: 24000, den: 1001 };

    const tracked = trackPointSequence(frames, {
      seedPoint: expectedCenters[0]!,
      seedFrameIndex: 0,
      direction: 'forward',
      frameRate: fps,
      patchRadiusPx: 6,
      searchRadiusPx: 14,
    });
    expect(tracked.status).toBe('completed');
    expect(tracked.keyframes).toHaveLength(6);
    for (let f = 0; f < 6; f++) {
      const kf = tracked.keyframes[f]!;
      expect(kf.timeUs).toBe(frameIndexToRationalTimeUs(f, fps));
      expect(kf.status).toBe('tracked');
      expect(kf.outOfFrame).toBe(false);
      expect(Math.abs(kf.x - expectedCenters[f]!.x) * 95).toBeLessThan(1.5);
      expect(Math.abs(kf.y - expectedCenters[f]!.y) * 95).toBeLessThan(1.5);
    }
    expect(tracked.positionCurves.x.keyframes).toHaveLength(6);

    // Out-of-frame target exits viewport cleanly (moving past right edge)
    const exitFrames: TrackerFrame[] = [0, 1, 2, 3, 4].map((f) => {
      const cx = 80 + f * 4;
      const cy = 48;
      const rgba = new Uint8Array(96 * 96 * 4);
      for (let y = 0; y < 96; y++) {
        for (let x = 0; x < 96; x++) {
          const idx = (y * 96 + x) * 4;
          const dx = x - cx;
          const dy = y - cy;
          const inCard = Math.abs(dx) <= 6 && Math.abs(dy) <= 6;
          const checker = (Math.floor(dx + 10) + Math.floor(dy + 10)) & 1;
          rgba[idx] = inCard ? (checker ? 240 : 50) : 25;
          rgba[idx + 1] = inCard ? (dx < 0 ? 200 : 70) : 25;
          rgba[idx + 2] = inCard ? (dy < 0 ? 220 : 60) : 25;
          rgba[idx + 3] = 255;
        }
      }
      return { width: 96, height: 96, rgba };
    });
    const oobTracked = trackPointSequence(exitFrames, {
      seedPoint: { x: 80 / 95, y: 48 / 95 },
      seedFrameIndex: 0,
      direction: 'forward',
      patchRadiusPx: 5,
      searchRadiusPx: 12,
    });
    expect(oobTracked.keyframes.some((k) => k.outOfFrame && k.status === 'out-of-frame')).toBe(
      true,
    );

    // Cancellation mid-run stops immediately
    const controller = new AbortController();
    controller.abort();
    const canceled = trackPointSequence(frames, {
      seedPoint: expectedCenters[0]!,
      signal: controller.signal,
    });
    expect(canceled.status).toBe('canceled');
    expect(canceled.keyframes).toHaveLength(1);

    // High-frequency 1px checkerboard with odd displacement (+3, +2) must not alias
    const hfFrames: TrackerFrame[] = [0, 1, 2].map((f) => {
      const cx = 30 + f * 3;
      const cy = 30 + f * 2;
      const rgba = new Uint8Array(64 * 64 * 4);
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          const idx = (y * 64 + x) * 4;
          const dx = x - cx;
          const dy = y - cy;
          const inCard = Math.abs(dx) <= 9 && Math.abs(dy) <= 9;
          const pat = (dx + 20 + dy + 20) & 1;
          rgba[idx] = inCard ? (pat ? 235 : 40) : 25;
          rgba[idx + 1] = inCard ? (dx < 0 ? 210 : 75) : 25;
          rgba[idx + 2] = inCard ? (dy < 0 ? 220 : 55) : 25;
          rgba[idx + 3] = 255;
        }
      }
      return { width: 64, height: 64, rgba };
    });
    const hfTracked = trackPointSequence(hfFrames, {
      seedPoint: { x: 30 / 63, y: 30 / 63 },
      direction: 'forward',
    });
    for (let f = 0; f < 3; f++) {
      expect(Math.abs(hfTracked.keyframes[f]!.x * 63 - (30 + f * 3))).toBeLessThan(0.5);
      expect(Math.abs(hfTracked.keyframes[f]!.y * 63 - (30 + f * 2))).toBeLessThan(0.5);
    }
  });

  it('tracks a 4-corner planar quad with homography decomposition and editable callout keyframes', () => {
    const { frames, expectedCenters, expectedRotationsDeg, seedQuad } = createTrackedFrames(5);
    const fps = { num: 30, den: 1 };
    const result = trackPlanarQuadSequence(frames, {
      seedQuad,
      seedFrameIndex: 0,
      direction: 'forward',
      frameRate: fps,
      patchRadiusPx: 5,
      searchRadiusPx: 12,
    });
    expect(result.status).toBe('completed');
    expect(result.keyframes).toHaveLength(5);
    for (let f = 0; f < 5; f++) {
      const kf = result.keyframes[f]!;
      expect(kf.timeUs).toBe(frameIndexToRationalTimeUs(f, fps));
      expect(kf.reprojectionErrorPx).toBeLessThan(0.05);
      expect(Math.abs(kf.center.x - expectedCenters[f]!.x) * 95).toBeLessThan(2.0);
      expect(Math.abs(kf.center.y - expectedCenters[f]!.y) * 95).toBeLessThan(2.0);
      expect(Math.abs(kf.rotationDeg - expectedRotationsDeg[f]!)).toBeLessThan(5.0);
    }
    expect(result.calloutCurves.rotationDeg.keyframes).toHaveLength(5);
  });

  it('aligns frameIndexToRationalTimeUs with BigInt ceiling frameStartUs and intersects planar corners by frameIndex on AbortSignal', () => {
    for (const rate of [
      { num: 24, den: 1 },
      { num: 30000, den: 1001 },
      { num: 24000, den: 1001 },
    ] as const) {
      for (let i = 0; i <= 10; i++) {
        const t = frameIndexToRationalTimeUs(i, rate);
        expect(t).toBe(frameStartUs(i, rate));
        expect(frameIndexAtUs(t, rate)).toBe(i);
      }
    }
    expect(frameIndexToRationalTimeUs(2, { num: 24, den: 1 })).toBe(83_334);
    expect(frameIndexToRationalTimeUs(2, { num: 30000, den: 1001 })).toBe(66_734);

    expect(() => frameIndexToRationalTimeUs(-1, { num: 24, den: 1 })).toThrow(RangeError);
    expect(() => frameIndexToRationalTimeUs(1.5, { num: 24, den: 1 })).toThrow(RangeError);
    expect(() => frameIndexToRationalTimeUs(0, { num: 0, den: 1 })).toThrow(RangeError);
    expect(() => frameIndexToRationalTimeUs(0, { num: 29.97, den: 1 })).toThrow(RangeError);

    // Mid-run AbortSignal during `direction: 'both'` leaves asymmetric corner lengths;
    // planar keyframes must strictly intersect by exact frameIndex.
    const { frames, seedQuad } = createTrackedFrames(5);
    const full = trackPlanarQuadSequence(frames, {
      seedQuad,
      seedFrameIndex: 2,
      direction: 'both',
      frameRate: { num: 24, den: 1 },
      patchRadiusPx: 5,
      searchRadiusPx: 12,
    });
    expect(full.keyframes.map((k) => k.frameIndex)).toEqual([0, 1, 2, 3, 4]);

    const controller = new AbortController();
    let abortedChecks = 0;
    const midRunSignal = {
      get aborted() {
        abortedChecks += 1;
        // Corner 0 has 4 step checks (f=3, f=4, f=1, f=0); abort halfway through corner 1
        if (abortedChecks >= 8 && !controller.signal.aborted) {
          controller.abort();
        }
        return controller.signal.aborted;
      },
      get reason() {
        return controller.signal.reason;
      },
      addEventListener: controller.signal.addEventListener.bind(controller.signal),
      removeEventListener: controller.signal.removeEventListener.bind(controller.signal),
      dispatchEvent: controller.signal.dispatchEvent.bind(controller.signal),
      onabort: null,
      throwIfAborted: () => controller.signal.throwIfAborted(),
    } as unknown as AbortSignal;

    const abortedPlanar = trackPlanarQuadSequence(frames, {
      seedQuad,
      seedFrameIndex: 2,
      direction: 'both',
      frameRate: { num: 24, den: 1 },
      patchRadiusPx: 5,
      searchRadiusPx: 12,
      signal: midRunSignal,
    });
    expect(abortedPlanar.status).toBe('canceled');
    expect(abortedPlanar.keyframes.length).toBeGreaterThanOrEqual(1);
    expect(abortedPlanar.keyframes.length).toBeLessThan(5);
    for (const kf of abortedPlanar.keyframes) {
      const ref = full.keyframes.find((r) => r.frameIndex === kf.frameIndex);
      expect(ref).toBeDefined();
      expect(kf.timeUs).toBe(ref!.timeUs);
      expect(kf.quad).toEqual(ref!.quad);
    }
  });

  it('OF-060: evaluates hair-edge portrait matte across fast, balanced, and quality tiers', () => {
    const fixture = createHairEdgePortraitFixture({ width: 96, height: 96, frameCount: 5 });
    const resultsByTier = (['fast', 'balanced', 'quality'] as const).map((tier) => {
      const seq = segmentPortraitSequence(fixture.frames, fixture.width, fixture.height, {
        tier,
        backgroundColor: fixture.backgroundColor,
        temporalConsistency: 0.85,
        edge: { detail: 0.85, decontaminate: tier !== 'fast' },
      });
      return evaluatePortraitMatteQuality({
        tier,
        predictedAlphas: seq.map((s) => s.alpha),
        referenceAlphas: fixture.referenceAlphas,
        predictedCutouts: seq.map((s) => s.cutoutRgba),
        referenceForegrounds: fixture.cleanForegrounds,
        width: fixture.width,
        height: fixture.height,
      });
    });

    const [fast, balanced, quality] = resultsByTier as [
      ReturnType<typeof evaluatePortraitMatteQuality>,
      ReturnType<typeof evaluatePortraitMatteQuality>,
      ReturnType<typeof evaluatePortraitMatteQuality>,
    ];

    expect(fast.alphaIoU).toBeGreaterThan(0.85);
    expect(balanced.alphaIoU).toBeGreaterThan(0.9);
    expect(quality.alphaIoU).toBeGreaterThan(0.93);
    // Quality tier improves boundary accuracy and reduces temporal jitter relative to fast
    expect(quality.boundaryMae).toBeLessThan(fast.boundaryMae);
    expect(quality.boundaryIoU).toBeGreaterThan(fast.boundaryIoU);
    expect(quality.temporalJitter).toBeLessThanOrEqual(fast.temporalJitter);
    expect(quality.retainedForegroundFidelity).toBeGreaterThan(0.95);
  });

  it('OF-063: verifies local model SHA-256 digests with O_NOFOLLOW, detects missing/tampered/revoked models, and forbids silent downloads', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'joy-model-inv-'));
    try {
      const readyBytes = Buffer.from('verified-birefnet-onnx-payload');
      const readyHash = createHash('sha256').update(readyBytes).digest('hex');
      const badBytes = Buffer.from('corrupted-sam2-payload');

      mkdirSync(join(scratch, 'birefnet'), { recursive: true });
      mkdirSync(join(scratch, 'sam2'), { recursive: true });
      writeFileSync(join(scratch, 'birefnet/model.onnx'), readyBytes);
      writeFileSync(join(scratch, 'sam2/model.safetensors'), badBytes);

      const catalog: readonly VisionModelCatalogEntry[] = [
        {
          ...DEFAULT_VISION_MODEL_CATALOG[0]!,
          relativePath: 'birefnet/model.onnx',
          expectedSha256: readyHash,
          expectedBytes: readyBytes.length,
        },
        {
          ...DEFAULT_VISION_MODEL_CATALOG[1]!,
          relativePath: 'sam2/model.safetensors',
          expectedSha256: 'a'.repeat(64),
          expectedBytes: 64,
        },
        {
          ...DEFAULT_VISION_MODEL_CATALOG[2]!,
          relativePath: 'sam3/missing.safetensors',
          revoked: true,
          revocationReason: 'Upstream weights withdrawn.',
        },
      ];

      const report = await verifyLocalVisionModelInventory(catalog, scratch);
      expect(report.networkRequestsMade).toBe(0);
      expect(report.backgroundPaidGeneration).toBe(false);
      expect(report.modelRootConfined).toBe(true);
      expect(report.models.map((m) => [m.modelId, m.state])).toEqual([
        ['birefnet', 'ready'],
        ['sam2-grounded', 'digest-mismatch'],
        ['sam3', 'revoked'],
      ]);

      const features = summarizeVisionFeatureStatuses(report.models);
      expect(features.find((f) => f.feature === 'portrait.matte')).toMatchObject({
        state: 'ready',
        recoverable: true,
        license: 'MIT',
        autoDownloadAllowed: false,
        paidGenerationAllowed: false,
      });
      expect(features.find((f) => f.feature === 'track.planar')).toMatchObject({
        state: 'digest-mismatch',
        recoverable: true,
        autoDownloadAllowed: false,
        paidGenerationAllowed: false,
      });

      // Symlink escape rejection check
      const outside = join(scratch, 'outside.onnx');
      writeFileSync(outside, readyBytes);
      const linkPath = join(scratch, 'birefnet/symlink.onnx');
      let linked = false;
      try {
        symlinkSync(outside, linkPath);
        linked = true;
      } catch {
        // Ignore on Windows configurations lacking symlink privilege
      }
      if (linked) {
        const symReport = await verifyLocalVisionModelInventory(
          [{ ...catalog[0]!, relativePath: 'birefnet/symlink.onnx' }],
          scratch,
        );
        expect(symReport.models[0]?.state).toBe('symlink-rejected');
      }

      // Optional download gate blocks silent & revoked downloads
      expect(
        evaluateOptionalModelDownload(DEFAULT_VISION_MODEL_CATALOG[0]!, {
          userRequested: false,
          consentConfirmed: false,
        }),
      ).toMatchObject({
        allowed: false,
        reason: 'explicit-user-consent-required',
        backgroundPaidGeneration: false,
      });
      expect(
        evaluateOptionalModelDownload(catalog[2]!, {
          userRequested: true,
          consentConfirmed: true,
        }),
      ).toMatchObject({ allowed: false, reason: 'model-revoked', backgroundPaidGeneration: false });
      expect(
        evaluateOptionalModelDownload(DEFAULT_VISION_MODEL_CATALOG[0]!, {
          userRequested: true,
          consentConfirmed: true,
        }),
      ).toMatchObject({
        allowed: true,
        reason: 'user-approved-optional-download',
        requiresSha256Verification: true,
      });

      // Default unpinned catalog has no fake placeholder digests or SAM2 misattribution on SAM3,
      // and fails closed on local disk weights when catalog expectedSha256 is omitted.
      const sam3Entry = DEFAULT_VISION_MODEL_CATALOG.find((m) => m.modelId === 'sam3')!;
      expect(sam3Entry.sourceUrl).toBe('local-external-runner');
      expect(sam3Entry.optionalDownload).toBe(false);
      for (const entry of DEFAULT_VISION_MODEL_CATALOG) {
        expect(entry.expectedSha256).toBeUndefined();
      }
      const unpinnedReport = await verifyLocalVisionModelInventory(
        [{ ...DEFAULT_VISION_MODEL_CATALOG[0]!, relativePath: 'birefnet/model.onnx' }],
        scratch,
      );
      expect(unpinnedReport.models[0]).toMatchObject({
        state: 'digest-mismatch',
        diagnosticCode: 'UNPINNED_CATALOG_DIGEST',
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
