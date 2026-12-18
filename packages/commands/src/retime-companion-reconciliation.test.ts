import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  VIDEO_MASK_SOURCE_PLUGIN_KEY,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  withClips,
} from '@joy-media/test-fixtures';
import {
  applyRetimeCompanionReconciliation,
  planRetimeCompanionReconciliation,
  undoRetimeCompanionReconciliation,
  type RetimeCompanionState,
} from './retime-companion-reconciliation.js';

const asset: AssetRecordV1 = {
  id: 'media-a',
  kind: 'video',
  displayName: 'Original media',
  sha256: 'a'.repeat(64),
  bytes: 1024,
  descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
};
const assets = { [asset.id]: asset };
const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };

function makeClipPair() {
  const before: VideoClip = {
    id: 'clip-1',
    kind: 'video',
    assetId: asset.id,
    startUs: 1_000_000,
    durationUs: 4_000_000,
    sourceInUs: 0,
  };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 1, speed: 2, easing: 'linear' },
      ],
    },
    { startUs: 0, endUs: 4_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
    2_000_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, clocks);
  if (!compiled.ok) throw new Error(compiled.reason);
  const after: VideoClip = {
    id: before.id,
    kind: 'video',
    assetId: asset.id,
    startUs: 1_000_000,
    durationUs: compiled.placement.durationUs,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      placement: compiled.placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      assetId: asset.id,
      kind: 'video',
      sha256: asset.sha256!,
      bytes: asset.bytes!,
      ...clocks,
    },
  };
  return { before, after };
}

describe('retime companion & nested occurrence reconciliation (4C.2-04)', () => {
  it('reconciles clip-domain vs composition-domain keyframes, fades, transcripts, object ranges, and nested occurrences with exact inverse restoration', () => {
    const { before, after } = makeClipPair();
    const base = emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 });
    const rootComp = base.compositions.root!;
    const timeline = {
      ...base,
      compositions: {
        root: {
          ...rootComp,
          tracks: [{ ...rootComp.tracks[0]!, clips: [before] }],
        },
        outer: {
          ...rootComp,
          id: 'outer',
          tracks: [
            {
              ...rootComp.tracks[0]!,
              id: 'outer-track',
              clips: [
                {
                  id: 'nested-occ-1',
                  kind: 'composition' as const,
                  compositionId: 'root',
                  startUs: 0,
                  durationUs: 5_000_000,
                  childOffsetUs: 1_000_000,
                },
              ],
            },
          ],
        },
      },
    };
    const visual = { ...createLegacyAnimationFixture(), assets, pluginData: {}, transitions: [] };
    const initial: RetimeCompanionState = {
      timeline,
      visual,
      companions: {
        keyframes: [
          {
            id: 'kf-clip',
            propertyId: 'opacity',
            timeDomain: 'clip',
            timeUs: 2_000_000,
            value: 0.5,
          },
          {
            id: 'kf-comp',
            propertyId: 'x',
            timeDomain: 'composition',
            timeUs: 3_500_000,
            value: 120,
          },
        ],
        audioFades: { fadeInUs: 1_000_000, fadeOutUs: 1_000_000 },
        transcriptLinks: [
          { id: 'tr-1', startUs: 2_000_000, endUs: 4_000_000, text: 'Hello world' },
        ],
        objectRanges: [{ objectId: 'obj-1', startUs: 1_000_000, durationUs: 4_000_000 }],
        nestedOccurrences: [
          {
            parentCompositionId: 'outer',
            parentTrackId: 'outer-track',
            occurrenceClipId: 'nested-occ-1',
            startUs: 0,
            durationUs: 5_000_000,
            childOffsetUs: 1_000_000,
          },
        ],
      },
    };

    const plan = planRetimeCompanionReconciliation({
      state: initial,
      compositionId: 'root',
      trackId: 'track-0',
      clipId: before.id,
      before,
      after,
      assets,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    // Clip-domain keyframe halves from 2s -> 1s; composition-domain keyframe stays pinned at 3.5s!
    expect(plan.nextCompanions.keyframes).toEqual([
      { id: 'kf-clip', propertyId: 'opacity', timeDomain: 'clip', timeUs: 1_000_000, value: 0.5 },
      { id: 'kf-comp', propertyId: 'x', timeDomain: 'composition', timeUs: 3_500_000, value: 120 },
    ]);
    // Audio fades scale cleanly inside the new 2s duration.
    expect(plan.nextCompanions.audioFades).toEqual({ fadeInUs: 500_000, fadeOutUs: 500_000 });
    // Transcript link remaps into [1.5s, 2.5s] and keeps source timestamps truthful.
    expect(plan.nextCompanions.transcriptLinks![0]).toMatchObject({
      id: 'tr-1',
      startUs: 1_500_000,
      endUs: 2_500_000,
      sourceStartUs: 1_000_000,
    });
    // Object range scales to new [1s, 3s) duration 2s.
    expect(plan.nextCompanions.objectRanges).toEqual([
      { objectId: 'obj-1', startUs: 1_000_000, durationUs: 2_000_000 },
    ]);
    // Nested occurrence clamps cleanly from 5s down to readable 2s (afterEndUs 3s - offset 1s).
    expect(plan.nextCompanions.nestedOccurrences![0]!.durationUs).toBe(2_000_000);

    const applied = applyRetimeCompanionReconciliation(initial, plan, assets);
    expect(applied.state.timeline.compositions.outer!.tracks[0]!.clips[0]!.durationUs).toBe(
      2_000_000,
    );
    // Exact inverse restores timeline, visual, and every companion item bit-for-bit!
    const undone = undoRetimeCompanionReconciliation(applied.state, applied.inverse);
    expect(undone).toStrictEqual(initial);
  });

  it('refuses unsupported companions, bound video masks, replacement audio, and stale curve metadata with zero partial edits', () => {
    const { before, after } = makeClipPair();
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 }),
      'track-0',
      [before],
    );
    const visual = { ...createLegacyAnimationFixture(), assets, pluginData: {}, transitions: [] };
    const snapshot = JSON.stringify({ timeline, visual });

    // 1. Explicit unsupported companion kind refuses with zero mutation.
    const unsupported = planRetimeCompanionReconciliation({
      state: {
        timeline,
        visual,
        companions: {
          unsupportedCompanions: [{ kind: '3d-camera-bake', id: 'cam-1' }],
        },
      },
      compositionId: 'root',
      trackId: 'track-0',
      clipId: before.id,
      before,
      after,
      assets,
    });
    expect(unsupported).toMatchObject({ ok: false, code: 'UNSUPPORTED_COMPANION_TYPE' });

    // 2. Bound video mask refuses.
    const masked = planRetimeCompanionReconciliation({
      state: {
        timeline,
        visual: {
          ...visual,
          pluginData: { [VIDEO_MASK_SOURCE_PLUGIN_KEY]: { [before.id]: 'mask-a' } },
        },
        companions: {},
      },
      compositionId: 'root',
      trackId: 'track-0',
      clipId: before.id,
      before,
      after,
      assets,
    });
    expect(masked).toMatchObject({ ok: false, code: 'VIDEO_MASK_UNSUPPORTED' });

    // 3. Replacement audio refuses.
    const replacedAudio = planRetimeCompanionReconciliation({
      state: {
        timeline,
        visual: {
          ...visual,
          audio: {
            ...visual.audio,
            clips: {
              [before.id]: { sourceAssetId: 'wav-1', gain: 1, pan: 0, mute: false, solo: false },
            },
            buses: [],
            effects: [],
          },
        },
        companions: {},
      },
      compositionId: 'root',
      trackId: 'track-0',
      clipId: before.id,
      before,
      after,
      assets,
    });
    expect(replacedAudio).toMatchObject({ ok: false, code: 'REPLACEMENT_AUDIO_UNSUPPORTED' });

    // 4. Stale curve metadata refuses explicitly.
    const staleAfter: VideoClip = {
      ...after,
      speedCurve: { ...after.speedCurve!, sha256: 'b'.repeat(64) },
    };
    const stale = planRetimeCompanionReconciliation({
      state: { timeline, visual, companions: {} },
      compositionId: 'root',
      trackId: 'track-0',
      clipId: before.id,
      before,
      after: staleAfter,
      assets,
    });
    expect(stale).toMatchObject({ ok: false, code: 'STALE_CURVE_METADATA' });

    // Input documents remain completely untouched across every refusal.
    expect(JSON.stringify({ timeline, visual })).toBe(snapshot);
  });
});
