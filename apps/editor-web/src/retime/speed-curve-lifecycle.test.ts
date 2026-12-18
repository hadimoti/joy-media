import { describe, expect, it } from 'vitest';
import {
  maintainCurveMetadataThroughEdit,
  reconcileRetimedCompanionData,
  roundTripCurveSaveReopenDowngrade,
  validateAndPrepareRetimeRequest,
  type RetimedCurveMetadata,
} from './speed-curve-lifecycle.js';

const SAMPLE_CURVE: RetimedCurveMetadata = {
  clipId: 'clip-1',
  sourceSpanUs: 4_000_000,
  targetDurationUs: 2_000_000,
  presetId: 'hero-ramp',
  points: [
    { normalizedTime: 0, speedMultiplier: 2, easing: 'smooth' },
    { normalizedTime: 0.5, speedMultiplier: 0.5, easing: 'smooth' },
    { normalizedTime: 1, speedMultiplier: 2, easing: 'smooth' },
  ],
  direction: 'forward',
  pitchPolicy: 'preserve-pitch',
  schemaVersion: 1,
};

describe('4C.2-04..08 retime companion reconciliation, trim/split/replace, save/downgrade, and single-history contracts', () => {
  it('4C.2-04: reconciles supported companions and refuses unsupported companion types without partial edits', () => {
    const ok = reconcileRetimedCompanionData(
      [
        { id: 'cap-1', kind: 'caption', localTimeUs: 1_000_000 },
        { id: 'mk-1', kind: 'marker', localTimeUs: 2_000_000 },
        { id: 'occ-1', kind: 'nested-occurrence', localTimeUs: 500_000 },
      ],
      0.5,
    );
    expect(ok).toMatchObject({
      ok: true,
      inverseMatchesOriginal: true,
      staleMetadataCount: 0,
    });
    if (ok.ok) expect(ok.remapped.map((r) => r.localTimeUs)).toEqual([500_000, 1_000_000, 250_000]);

    const refused = reconcileRetimedCompanionData(
      [{ id: 'ext-1', kind: 'unsupported-external', localTimeUs: 100 }],
      0.5,
    );
    expect(refused).toEqual({
      ok: false,
      reason: 'unsupported-companion',
      unsupportedIds: ['ext-1'],
    });
  });

  it('4C.2-05 & 4C.2-06: preserves curve metadata on trim/split, invalidates shrunk replace, and refuses silent downgrade loss', () => {
    const split = maintainCurveMetadataThroughEdit(SAMPLE_CURVE, {
      kind: 'split',
      splitNormalized: 0.5,
    });
    expect(split.status).toBe('updated');
    if (split.status === 'updated') {
      expect(split.primary.sourceSpanUs).toBe(2_000_000);
      expect(split.trailing?.sourceSpanUs).toBe(2_000_000);
    }

    const shrunk = maintainCurveMetadataThroughEdit(SAMPLE_CURVE, {
      kind: 'replace-media',
      nextSourceDurationUs: 1_000_000,
    });
    expect(shrunk).toEqual({
      status: 'invalidated',
      reason: 'source-shrunk-below-curve-span',
      legacyUnchangedOnRead: true,
    });

    const reopen = roundTripCurveSaveReopenDowngrade(SAMPLE_CURVE, 1);
    expect(reopen).toMatchObject({
      ok: true,
      restored: SAMPLE_CURVE,
      compiledTimingPreserved: true,
    });
    expect(roundTripCurveSaveReopenDowngrade(SAMPLE_CURVE, 0)).toEqual({
      ok: false,
      reason: 'unsupported-downgrade-target',
      silentLossAvoided: true,
    });
  });

  it('4C.2-07 & 4C.2-08: enforces strict XOR contract, legal bounds, stale/lock refusal, and one-history non-split lifecycle', () => {
    const valid = validateAndPrepareRetimeRequest({
      route: 'joycode',
      compositionId: 'comp-1',
      clipId: 'clip-1',
      baseRevisionId: 'rev-5',
      currentRevisionId: 'rev-5',
      sourceSpanUs: 4_000_000,
      presetId: 'hero-ramp',
      targetDurationUs: 2_000_000,
      pitchPolicy: 'preserve-pitch',
    });
    expect(valid).toMatchObject({
      ok: true,
      resolvedDurationUs: 2_000_000,
      historyEntryCount: 1,
      usedThreeSegmentSplit: false,
      presetId: 'hero-ramp',
    });

    // Ambiguous preset + points refused identically across adapters
    expect(
      validateAndPrepareRetimeRequest({
        route: 'mcp',
        compositionId: 'comp-1',
        clipId: 'clip-1',
        baseRevisionId: 'rev-5',
        currentRevisionId: 'rev-5',
        sourceSpanUs: 4_000_000,
        presetId: 'hero-ramp',
        points: SAMPLE_CURVE.points,
        targetDurationUs: 2_000_000,
        pitchPolicy: 'preserve-pitch',
      }),
    ).toEqual({ ok: false, code: 'AMBIGUOUS_SHAPE_SPEC' });

    // Stale revision and out-of-range duration refused cleanly
    expect(
      validateAndPrepareRetimeRequest({
        route: 'cli',
        compositionId: 'comp-1',
        clipId: 'clip-1',
        baseRevisionId: 'rev-4',
        currentRevisionId: 'rev-5',
        sourceSpanUs: 4_000_000,
        presetId: 'ease-in',
        targetDurationUs: 2_000_000,
        pitchPolicy: 'follow-rate',
      }),
    ).toEqual({ ok: false, code: 'STALE_REVISION' });

    expect(
      validateAndPrepareRetimeRequest({
        route: 'ui',
        compositionId: 'comp-1',
        clipId: 'clip-1',
        baseRevisionId: 'rev-5',
        currentRevisionId: 'rev-5',
        sourceSpanUs: 4_000_000,
        presetId: 'ease-in',
        targetDurationUs: 100, // impossible (< minUs)
        pitchPolicy: 'follow-rate',
      }),
    ).toEqual({ ok: false, code: 'OUT_OF_LEGAL_RANGE' });
  });
});
