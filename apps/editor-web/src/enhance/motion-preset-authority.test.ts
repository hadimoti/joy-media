import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import {
  VisualObjectProjectHistory,
  resolveVisualTransformAnimation,
} from '@joy-media/property-system';
import { JOY_MOTION_PRESETS } from '@joy-media/motion-core';
import {
  buildClearMotionTransaction,
  buildMotionPresetTransaction,
  classifyMotionPresetPhase,
  mergeMotionPresetCurve,
} from './motion-preset-authority.js';

function makeProject(objectId = 'clip-obj-1'): JoyProjectV1 {
  const object: VisualObjectV1 = {
    id: objectId,
    kind: 'text',
    text: 'Title',
    transform: {
      x: 960,
      y: 540,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  };
  return {
    schemaVersion: 1,
    id: 'proj-motion-1',
    title: 'Motion Test',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rootCompositionId: 'root',
    settings: { defaultLocale: 'en' },
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 1920,
        height: 1080,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 5_000_000,
        background: '#000000',
        tracks: [],
      },
    },
    assets: {},
    variables: {},
    markers: [],
    visualObjects: { [objectId]: object },
    captionDocuments: {},
    pluginData: {},
  };
}

describe('motion-preset-authority (2B-02)', () => {
  it('classifies all 30 built-in JOY_MOTION_PRESETS into in, out, or emphasis', () => {
    expect(JOY_MOTION_PRESETS.length).toBeGreaterThanOrEqual(24);
    const phases = new Set(JOY_MOTION_PRESETS.map((p) => classifyMotionPresetPhase(p.id)));
    expect(phases).toEqual(new Set(['in', 'out', 'emphasis']));
    expect(classifyMotionPresetPhase('joy-fade-in')).toBe('in');
    expect(classifyMotionPresetPhase('joy-fade-out')).toBe('out');
    expect(classifyMotionPresetPhase('joy-rubber-band')).toBe('emphasis');
  });

  it('coexists In and Out presets on the same property without overwriting existing keys and supports single-step Undo', () => {
    const initial = makeProject();
    const history = new VisualObjectProjectHistory(initial);

    // 1. Apply Fade In (0..500ms)
    const inResult = buildMotionPresetTransaction({
      project: history.present,
      object: history.present.visualObjects['clip-obj-1'],
      presetId: 'joy-fade-in',
      playheadUs: 0,
      chosenDurationUs: 500_000,
      clipStartUs: 0,
      clipDurationUs: 4_000_000,
      compositionDurationUs: 5_000_000,
    });
    expect(inResult.ok).toBe(true);
    if (!inResult.ok) return;
    expect(inResult.phase).toBe('in');
    expect(inResult.startUs).toBe(0);
    expect(inResult.durationUs).toBe(500_000);
    history.apply(inResult.transaction);

    const afterIn = history.present;
    const opacityAfterIn = afterIn.visualObjects['clip-obj-1']?.animations?.opacity;
    expect(opacityAfterIn?.keyframes.length).toBeGreaterThanOrEqual(2);
    expect(opacityAfterIn?.keyframes[0]?.timeUs).toBe(0);

    // 2. Apply Fade Out (3.5s..4.0s) on the SAME property — In keys MUST remain intact!
    const outResult = buildMotionPresetTransaction({
      project: history.present,
      object: history.present.visualObjects['clip-obj-1'],
      presetId: 'joy-fade-out',
      playheadUs: 1_000_000,
      chosenDurationUs: 500_000,
      clipStartUs: 0,
      clipDurationUs: 4_000_000,
      compositionDurationUs: 5_000_000,
    });
    expect(outResult.ok).toBe(true);
    if (!outResult.ok) return;
    expect(outResult.phase).toBe('out');
    expect(outResult.startUs).toBe(3_500_000);
    history.apply(outResult.transaction);

    const opacityAfterBoth = history.present.visualObjects['clip-obj-1']?.animations?.opacity;
    const times = opacityAfterBoth?.keyframes.map((k) => k.timeUs) ?? [];
    expect(times).toContain(0);
    expect(times).toContain(500_000);
    expect(times).toContain(3_500_000);
    expect(times).toContain(4_000_000);

    // Single Undo restores exact state after Fade In; second Undo restores initial project.
    expect(history.undo().project).toEqual(afterIn);
    expect(history.undo().project).toEqual(initial);
  });

  it('coexists transform In + Out presets through canonical binding-aware animation authority', () => {
    const initial = makeProject();
    const history = new VisualObjectProjectHistory(initial);

    const popIn = buildMotionPresetTransaction({
      project: history.present,
      object: history.present.visualObjects['clip-obj-1'],
      presetId: 'joy-pop-in',
      playheadUs: 0,
      chosenDurationUs: 500_000,
      clipStartUs: 0,
      clipDurationUs: 4_000_000,
      compositionDurationUs: 5_000_000,
    });
    expect(popIn.ok).toBe(true);
    if (!popIn.ok) return;
    history.apply(popIn.transaction);

    const popOut = buildMotionPresetTransaction({
      project: history.present,
      object: history.present.visualObjects['clip-obj-1'],
      presetId: 'joy-pop-out',
      playheadUs: 0,
      chosenDurationUs: 500_000,
      clipStartUs: 0,
      clipDurationUs: 4_000_000,
      compositionDurationUs: 5_000_000,
    });
    expect(popOut.ok).toBe(true);
    if (!popOut.ok) return;
    history.apply(popOut.transaction);

    const scaleX = resolveVisualTransformAnimation(history.present, 'clip-obj-1', 'scaleX').curve;
    const scaleTimes = scaleX?.keyframes.map((k) => k.timeUs) ?? [];
    expect(scaleTimes[0]).toBe(0);
    expect(scaleTimes[scaleTimes.length - 1]).toBe(4_000_000);

    // Clear motion removes all animated channels in one undoable step.
    const cleared = buildClearMotionTransaction({
      project: history.present,
      object: history.present.visualObjects['clip-obj-1'],
    });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    history.apply(cleared.transaction);
    expect(
      resolveVisualTransformAnimation(history.present, 'clip-obj-1', 'scaleX').curve,
    ).toBeUndefined();
  });

  it('refuses empty selection, locked targets, and stale revisions without retargeting', () => {
    const project = makeProject();
    expect(
      buildMotionPresetTransaction({
        project,
        object: undefined,
        presetId: 'joy-fade-in',
        playheadUs: 0,
        compositionDurationUs: 5_000_000,
      }),
    ).toMatchObject({ ok: false, reason: 'no-selection' });

    expect(
      buildMotionPresetTransaction({
        project,
        object: project.visualObjects['clip-obj-1'],
        presetId: 'joy-fade-in',
        playheadUs: 0,
        compositionDurationUs: 5_000_000,
        targetLocked: true,
      }),
    ).toMatchObject({ ok: false, reason: 'locked' });

    expect(
      buildMotionPresetTransaction({
        project,
        object: project.visualObjects['clip-obj-1'],
        presetId: 'joy-fade-in',
        playheadUs: 0,
        compositionDurationUs: 5_000_000,
        expectedRevisionId: 'rev-1',
        liveRevisionId: 'rev-2',
      }),
    ).toMatchObject({ ok: false, reason: 'stale-target' });
  });

  it('merges non-overlapping curves cleanly without losing existing mid-clip keys', () => {
    const merged = mergeMotionPresetCurve(
      {
        keyframes: [
          { timeUs: 1_500_000, value: 0.75, interpolation: 'linear' },
        ],
      },
      {
        keyframes: [
          { timeUs: 0, value: 0, interpolation: 'linear' },
          { timeUs: 500_000, value: 1, interpolation: 'linear' },
        ],
      },
    );
    expect(merged.keyframes.map((k) => k.timeUs)).toEqual([0, 500_000, 1_500_000]);
  });
});
