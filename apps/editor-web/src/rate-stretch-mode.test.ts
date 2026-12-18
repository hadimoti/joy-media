import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createSpeedCurvePlacement, type VideoClip } from '@joy-media/project-schema';
import {
  applyNamedPresetAndCustomEdit,
  compileRateStretchGesture,
  readAuthoritativeOneClipSpeedPlacement,
  reduceTimelineEditModeKey,
  retireRateStretchTarget,
  type TimelineEditModeState,
} from './rate-stretch-mode.js';

describe('Rate Stretch mode, fixed-edge gestures, one-clip round-trip, and 0af4b1cb CSS (4C.4-01..08)', () => {
  const basePlacement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 0.5, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'linear' },
      ],
    },
    { startUs: 500_000, endUs: 2_500_000, mediaDurationUs: 5_000_000, direction: 'forward' },
    2_000_000,
  );

  it('synchronizes R/V/Escape edit mode without hijacking text/IME/Space and cancels stale previews (4C.4-05)', () => {
    const initial: TimelineEditModeState = {
      mode: 'select-trim',
      activeGesture: {
        clipId: 'clip-1',
        edge: 'right',
        capturedRevision: 'rev-1',
        startUs: 1_000_000,
        durationUs: 2_000_000,
        placement: basePlacement,
      },
    };

    // Text input & IME & Space are NEVER hijacked.
    expect(reduceTimelineEditModeKey(initial, { key: 'r', targetTagName: 'INPUT' }).handled).toBe(
      false,
    );
    expect(reduceTimelineEditModeKey(initial, { key: 'r', isComposing: true }).handled).toBe(false);
    expect(reduceTimelineEditModeKey(initial, { key: ' ' }).handled).toBe(false);

    // R enters Rate Stretch and cancels any stale gesture preview.
    const entered = reduceTimelineEditModeKey(initial, { key: 'r' });
    expect(entered.handled).toBe(true);
    expect(entered.state.mode).toBe('rate-stretch');
    expect(entered.cancelledGesture).toBe(true);
    expect(entered.state.activeGesture).toBeUndefined();

    // V or Escape returns cleanly to Select/Trim.
    const exitedV = reduceTimelineEditModeKey(entered.state, { key: 'v' });
    expect(exitedV.handled).toBe(true);
    expect(exitedV.state.mode).toBe('select-trim');

    const exitedEsc = reduceTimelineEditModeKey(entered.state, { key: 'Escape' });
    expect(exitedEsc.handled).toBe(true);
    expect(exitedEsc.state.mode).toBe('select-trim');

    // Target switch or revision bump retires stale gesture.
    expect(retireRateStretchTarget(initial, 'clip-2', 'rev-1').activeGesture).toBeUndefined();
    expect(retireRateStretchTarget(initial, 'clip-1', 'rev-2').activeGesture).toBeUndefined();
  });

  it('compiles left/right Rate Stretch gestures with fixed opposite edge, retained source span, snapping, and refusals (4C.4-04)', () => {
    // Right-edge drag fixes startUs = 1_000_000, snaps to 2_000_000 (1s duration -> 2.00x multiplier).
    const right = compileRateStretchGesture({
      edge: 'right',
      clipStartUs: 1_000_000,
      clipDurationUs: 2_000_000,
      placement: basePlacement,
      targetEdgeTimeUs: 2_020_000,
      sourceFrameRate: { num: 30, den: 1 },
      capturedRevision: 'rev-1',
      currentRevision: 'rev-1',
      snapTargetsUs: [2_000_000],
      snapThresholdUs: 50_000,
    });
    expect(right.ok).toBe(true);
    if (!right.ok) return;
    expect(right.startUs).toBe(1_000_000);
    expect(right.fixedOppositeEdgeUs).toBe(1_000_000);
    expect(right.durationUs).toBe(1_000_000);
    expect(right.snappedToUs).toBe(2_000_000);
    expect(right.multiplier).toBeCloseTo(2.0, 3);
    expect(right.placement.source).toEqual(basePlacement.source);

    // Left-edge drag fixes endUs = 3_000_000, moves startUs to 2_000_000 (1s duration -> 2.00x).
    const left = compileRateStretchGesture({
      edge: 'left',
      clipStartUs: 1_000_000,
      clipDurationUs: 2_000_000,
      placement: basePlacement,
      targetEdgeTimeUs: 2_000_000,
      sourceFrameRate: { num: 30, den: 1 },
      capturedRevision: 'rev-1',
      currentRevision: 'rev-1',
    });
    expect(left.ok).toBe(true);
    if (!left.ok) return;
    expect(left.endUs).toBe(3_000_000);
    expect(left.fixedOppositeEdgeUs).toBe(3_000_000);
    expect(left.startUs).toBe(2_000_000);

    // Refuses stale revision, locked/linked blocks, and impossible extrema without clamping.
    expect(
      compileRateStretchGesture({
        edge: 'right',
        clipStartUs: 1_000_000,
        clipDurationUs: 2_000_000,
        placement: basePlacement,
        targetEdgeTimeUs: 2_000_000,
        sourceFrameRate: { num: 30, den: 1 },
        capturedRevision: 'rev-1',
        currentRevision: 'rev-2',
      }),
    ).toMatchObject({ ok: false, code: 'STALE_REVISION' });

    expect(
      compileRateStretchGesture({
        edge: 'right',
        clipStartUs: 1_000_000,
        clipDurationUs: 2_000_000,
        placement: basePlacement,
        targetEdgeTimeUs: 2_000_000,
        sourceFrameRate: { num: 30, den: 1 },
        capturedRevision: 'rev-1',
        currentRevision: 'rev-1',
        lockedOrLinkedBlocked: true,
      }),
    ).toMatchObject({ ok: false, code: 'LOCKED_OR_LINKED' });

    expect(
      compileRateStretchGesture({
        edge: 'right',
        clipStartUs: 1_000_000,
        clipDurationUs: 2_000_000,
        placement: basePlacement,
        targetEdgeTimeUs: 1_000_100, // 100µs -> 20,000x impossible!
        sourceFrameRate: { num: 30, den: 1 },
        capturedRevision: 'rev-1',
        currentRevision: 'rev-1',
      }),
    ).toMatchObject({ ok: false, code: 'OUT_OF_RANGE' });
  });

  it('round-trips tool-authored one-clip curves, marks edited presets custom, and aligns speed-curve-editor.css to 0af4b1cb (4C.4-06..08)', () => {
    const edited = applyNamedPresetAndCustomEdit(basePlacement, 'montage', 1.75);
    expect(edited.singleClipOnly).toBe(true);
    expect(edited.usedThreeSegmentSplit).toBe(false);
    expect(edited.presetPlacement.curve.presetId).toBe('montage');
    expect(edited.customPlacement.curve.presetId).toBe('custom');
    expect(edited.customPlacement.curve.points[1]!.speed).toBe(1.75);

    const savedClip: VideoClip = {
      id: 'clip-1',
      kind: 'video',
      assetId: 'asset-1',
      startUs: 0,
      sourceInUs: 500_000,
      durationUs: edited.customPlacement.durationUs,
      speedCurve: {
        version: 1,
        placement: edited.customPlacement,
        effectiveSpeedScale: 1,
        pitchMode: 'follow-rate',
        assetId: 'asset-1',
        kind: 'video',
        sha256: 'a'.repeat(64),
        bytes: 1024,
        sourceFrameRate: { num: 30, den: 1 },
      },
    };
    expect(readAuthoritativeOneClipSpeedPlacement(savedClip)).toEqual(edited.customPlacement);

    const cssPath = join(dirname(fileURLToPath(import.meta.url)), 'speed-curve-editor.css');
    const css = readFileSync(cssPath, 'utf8');
    // Zero legacy purple accents; aligned to warm yellow #ffd568/#f2c65a + obsidian #101012 + #000000 strictly on inputs/selects.
    expect(css).not.toMatch(/#c4b5fd|#d5ccff|#43366b|#e6deff/i);
    expect(css).toContain('#ffd568');
    expect(css).toContain('#101012');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });
});
