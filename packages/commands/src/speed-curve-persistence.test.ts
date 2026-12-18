import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  withClips,
} from '@joy-media/test-fixtures';
import {
  evaluateSpeedCurveDowngrade,
  roundTripSpeedCurveBundle,
  verifySpeedCurveHistoricalRestore,
} from './speed-curve-persistence.js';

const asset: AssetRecordV1 = {
  id: 'media-1',
  kind: 'video',
  displayName: 'Curve source',
  sha256: 'a'.repeat(64),
  bytes: 2048,
  descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
};
const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };

function makeCurvedClip(
  points: readonly { at: number; speed: number; easing: 'linear' | 'smooth' | 'hold' }[],
  durationUs: number,
  preservePitch = false,
): VideoClip {
  const placement = createSpeedCurvePlacement(
    { version: 1, preservePitch, points },
    { startUs: 0, endUs: 4_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
    durationUs,
  );
  const compiled = resolveSpeedCurveEdit(placement, clocks);
  if (!compiled.ok) throw new Error(compiled.reason);
  return {
    id: 'clip-1',
    kind: 'video',
    assetId: asset.id,
    startUs: 1_000_000,
    durationUs: compiled.placement.durationUs,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    linkIdentity: 'incarnation-1',
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      placement: compiled.placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: preservePitch ? 'preserve' : 'follow-rate',
      assetId: asset.id,
      kind: 'video',
      sha256: asset.sha256!,
      bytes: asset.bytes!,
      ...clocks,
    },
  };
}

describe('speed-curve save/reopen, downgrade & exact historical restore (4C.2-06)', () => {
  it('preserves editable curve metadata and exact compiled timing across save and reopen', () => {
    const clip = makeCurvedClip(
      [
        { at: 0, speed: 1, easing: 'smooth' },
        { at: 1, speed: 3, easing: 'linear' },
      ],
      2_000_000,
    );
    const timeline = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [clip]);
    const visual = { ...createLegacyAnimationFixture(), assets: { [asset.id]: asset } };
    const result = roundTripSpeedCurveBundle(timeline, visual);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.preservedEditableCurves).toBe(true);
    expect(result.preservedCompiledTiming).toBe(true);
    expect(result.reopenedTimeline).toStrictEqual(timeline);
  });

  it('uses an equivalent constant fallback when exact and refuses variable/pitch-preserved curves cleanly', () => {
    // Exact constant 2x curve over [0, 1] -> safe equivalent constant downgrade.
    const constantCurve = makeCurvedClip(
      [
        { at: 0, speed: 2, easing: 'linear' },
        { at: 1, speed: 2, easing: 'linear' },
      ],
      2_000_000,
      false,
    );
    const okDowngrade = evaluateSpeedCurveDowngrade(constantCurve);
    expect(okDowngrade.ok).toBe(true);
    if (okDowngrade.ok) {
      expect(okDowngrade.mode).toBe('equivalent-constant');
      expect(okDowngrade.lossOfCurveMeaning).toBe(false);
      expect(okDowngrade.clip.speedCurve).toBeUndefined();
      expect(okDowngrade.clip.timeRemap).toBeUndefined();
      expect(okDowngrade.clip.playbackRate).toBe(2);
      expect(okDowngrade.clip.durationUs).toBe(2_000_000);
    }

    // Variable ramp -> explicit refusal, zero silent curve loss.
    const rampCurve = makeCurvedClip(
      [
        { at: 0, speed: 1, easing: 'smooth' },
        { at: 1, speed: 3, easing: 'linear' },
      ],
      2_000_000,
      false,
    );
    expect(evaluateSpeedCurveDowngrade(rampCurve)).toMatchObject({
      ok: false,
      code: 'CURVE_DOWNGRADE_NON_EQUIVALENT',
      lossOfCurveMeaning: false,
    });

    // Constant curve with preservePitch -> explicit refusal.
    const pitched = makeCurvedClip(
      [
        { at: 0, speed: 2, easing: 'linear' },
        { at: 1, speed: 2, easing: 'linear' },
      ],
      2_000_000,
      true,
    );
    expect(evaluateSpeedCurveDowngrade(pitched)).toMatchObject({
      ok: false,
      code: 'CURVE_DOWNGRADE_NON_EQUIVALENT',
      lossOfCurveMeaning: false,
    });
  });

  it('restores clip identity, link groups, and curve metadata bit-for-bit across Undo and Redo', () => {
    const before = makeCurvedClip(
      [
        { at: 0, speed: 1, easing: 'smooth' },
        { at: 1, speed: 2, easing: 'linear' },
      ],
      2_500_000,
    );
    const after = makeCurvedClip(
      [
        { at: 0, speed: 0.5, easing: 'smooth' },
        { at: 1, speed: 2, easing: 'linear' },
      ],
      3_000_000,
    );
    const initial = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [before]);
    const verification = verifySpeedCurveHistoricalRestore(
      initial,
      {
        label: 'Update speed curve',
        commands: [
          {
            type: 'timeline.retimeClip',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: before.id,
              before,
              after,
            },
          },
        ],
      },
      { [asset.id]: asset },
    );
    expect(verification).toEqual({
      ok: true,
      exactUndoMatch: true,
      exactRedoMatch: true,
      preservedLinksAndIdentity: true,
      preservedMetadata: true,
    });
  });
});
