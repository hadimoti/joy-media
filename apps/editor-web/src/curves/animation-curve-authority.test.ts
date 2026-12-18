import { describe, expect, it } from 'vitest';
import {
  TIMELINE_5E1_RECEIVER_LEDGER,
  canonicalRationalFrameTimeUs,
  copySelectedKeyframes,
  createBoundedRateAwareViewport,
  frameIndexAtRationalTimeUs,
  pasteSelectedKeyframes,
  resolveRangeMarkOperation,
  resolveUnifiedAnimationBinding,
  stepRationalFrameUs,
} from './animation-curve-authority.js';

describe('5E.1 animation curve authority, rational time, viewport, and key copy/paste', () => {
  it('5E.1-01: unifies legacy, namespaced V2 vector, angle, and effect-parameter bindings without shadow curves', () => {
    const legacyX = resolveUnifiedAnimationBinding({ objectId: 'c1', rawPropertyId: 'x' });
    const v2X = resolveUnifiedAnimationBinding({
      objectId: 'c1',
      rawPropertyId: 'visual.transform.position.x',
    });
    expect(legacyX.ok && v2X.ok).toBe(true);
    if (legacyX.ok && v2X.ok) {
      expect(legacyX.binding.canonicalKey).toBe(v2X.binding.canonicalKey);
      expect(legacyX.binding.shadowCurveCreated).toBe(false);
      expect(v2X.binding.companionChannels).toEqual(['visual.transform.position.y']);
    }

    const fx = resolveUnifiedAnimationBinding({
      objectId: 'c1',
      rawPropertyId: 'blur.radius',
      effectInstanceId: 'fx-7',
    });
    expect(fx).toMatchObject({
      ok: true,
      binding: { kind: 'effect-parameter', effectInstanceId: 'fx-7', shadowCurveCreated: false },
    });

    expect(
      resolveUnifiedAnimationBinding({
        objectId: 'c1',
        rawPropertyId: 'opacity',
        expressionProperties: new Set(['opacity']),
      }),
    ).toEqual({ ok: false, reason: 'expression-owned' });
    expect(
      resolveUnifiedAnimationBinding({
        objectId: 'c1',
        rawPropertyId: 'opacity',
        trackLocked: true,
      }),
    ).toEqual({ ok: false, reason: 'locked-track' });
  });

  it('5E.1-02: keeps Frame 1 at 30fps at exact 33,334 us without snapping back to Frame 0', () => {
    const fps30 = { num: 30, den: 1 };
    const f1 = canonicalRationalFrameTimeUs(1, fps30);
    expect(f1).toBe(33_334);
    expect(frameIndexAtRationalTimeUs(f1, fps30)).toBe(1);
    expect(stepRationalFrameUs(0, 1, fps30)).toBe(33_334);
    expect(stepRationalFrameUs(f1, -1, fps30)).toBe(0);
  });

  it('5E.1-03: supports zoom above 200 px/s, independent Flow scale, and 24-hour stability', () => {
    const vp = createBoundedRateAwareViewport({ pxPerSecond: 120, scrollStartUs: 0 });
    vp.setZoom(1200, 1_000_000);
    expect(vp.getState().pxPerSecond).toBe(1200);
    vp.setFlowGraphScale(0.75);
    expect(vp.getState().pxPerSecond).toBe(1200);
    expect(vp.getState().flowGraphScale).toBe(0.75);

    const dayUs = 24 * 3600 * 1_000_000;
    vp.setScrollStartUs(dayUs - 5_000_000);
    const x = vp.timeToX(dayUs - 4_000_000);
    expect(vp.xToTimeUs(x)).toBe(dayUs - 4_000_000);
  });

  it('5E.1-04: A/B/C fixture selecting A and C copies and pastes exactly 2 keys in one undoable edit', () => {
    const all = [
      { id: 'A', timeUs: 0, value: 0, interpolation: 'linear' as const },
      { id: 'B', timeUs: 500_000, value: 50, interpolation: 'ease-in' as const },
      { id: 'C', timeUs: 1_000_000, value: 100, interpolation: 'ease-out' as const },
    ];
    const clip = copySelectedKeyframes('c1:opacity', all, new Set(['A', 'C']))!;
    expect(clip.keys).toHaveLength(2);
    expect(clip.keys.map((k) => k.value)).toEqual([0, 100]);

    const pasted = pasteSelectedKeyframes('c1:opacity', all, clip, 2_000_000);
    expect(pasted.ok).toBe(true);
    if (pasted.ok) {
      expect(pasted.insertedCount).toBe(2);
      expect(pasted.historyEntryCount).toBe(1);
      expect(pasted.nextKeys.map((k) => k.timeUs)).toEqual([
        0, 500_000, 1_000_000, 2_000_000, 3_000_000,
      ]);
    }
  });

  it('5E.1-07 & 5E.1-08: enforces exclusive Out range marks, IME guard, and distinct WorkflowGraph/Spatial owners', () => {
    expect(
      resolveRangeMarkOperation({
        action: 'mark-in',
        playheadUs: 1_000_000,
        isComposingOrTextInput: true,
      }),
    ).toMatchObject({ handled: false, outExclusive: true });
    const marked = resolveRangeMarkOperation({
      action: 'mark-out',
      playheadUs: 4_000_000,
      currentInUs: 1_000_000,
    });
    expect(marked).toEqual({
      handled: true,
      inUs: 1_000_000,
      outUs: 4_000_000,
      outExclusive: true,
    });
    expect(TIMELINE_5E1_RECEIVER_LEDGER.workflowGraphDistinctFromValueGraph).toBe(true);
    expect(TIMELINE_5E1_RECEIVER_LEDGER.spatialEditingDistinctFromValueGraph).toBe(true);
  });
});
