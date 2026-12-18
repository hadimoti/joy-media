import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { applyTransaction } from '@joy-media/commands';
import { evaluateRateStretchGesture } from './timeline-rate-stretch.js';

const asset: AssetRecordV1 = {
  id: 'media-1',
  kind: 'video',
  displayName: 'Stretch source',
  sha256: 'a'.repeat(64),
  bytes: 4096,
  descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
};
const assets = { [asset.id]: asset };
const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };

function makeStretchClip(startUs = 2_000_000, durationUs = 4_000_000): VideoClip {
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'linear' },
      ],
    },
    { startUs: 0, endUs: 4_000_000, mediaDurationUs: 10_000_000, direction: 'forward' },
    durationUs,
  );
  const compiled = resolveSpeedCurveEdit(placement, clocks);
  if (!compiled.ok) throw new Error(compiled.reason);
  return {
    id: 'stretch-clip',
    kind: 'video',
    assetId: asset.id,
    startUs,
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
}

describe('left/right Rate Stretch gestures with fixed opposite edge (4C.4-04)', () => {
  it('stretches left edge with fixed right edge and right edge with fixed left edge while retaining source interval & snapping HUD', () => {
    const clip = makeStretchClip(2_000_000, 4_000_000); // [2s, 6s]
    const timeline = withClips(
      emptySpikeProject({ durationUs: 10_000_000, frameRate: { num: 30, den: 1 } }),
      'track-0',
      [clip],
    );

    // Drag left ('start') edge near playhead at 4s -> fixes right edge at 6s, duration = 2s, multiplier = 2x!
    const leftStretch = evaluateRateStretchGesture({
      timeline,
      compositionId: 'root',
      trackId: 'track-0',
      clipId: clip.id,
      capturedRevision: 'rev-1',
      currentRevision: 'rev-1',
      edge: 'start',
      requestedTimeUs: 4_010_000, // within 1-frame snap tolerance of playhead 4_000_000
      assets,
      snap: { playheadUs: 4_000_000 },
    });
    expect(leftStretch.ok).toBe(true);
    if (!leftStretch.ok) return;
    expect(leftStretch.hud.fixedEdgeUs).toBe(6_000_000);
    expect(leftStretch.hud.resolvedEndUs).toBe(6_000_000);
    expect(leftStretch.hud.resolvedStartUs).toBe(4_000_000);
    expect(leftStretch.hud.resolvedDurationUs).toBe(2_000_000);
    expect(leftStretch.hud.effectiveMultiplier).toBeCloseTo(2, 3);
    expect(leftStretch.hud.snappedTo).toBe('playhead');
    // Source interval [0, 4s] is retained verbatim (unlike trim which crops domain).
    expect(leftStretch.after.speedCurve!.placement.source).toEqual(
      clip.speedCurve!.placement.source,
    );
    expect(leftStretch.after.speedCurve!.placement.domain).toEqual({ start: 0, end: 1 });

    // Drag right ('end') edge near beat at 8s -> fixes left edge at 2s, duration = 6s!
    const rightStretch = evaluateRateStretchGesture({
      timeline,
      compositionId: 'root',
      trackId: 'track-0',
      clipId: clip.id,
      capturedRevision: 'rev-1',
      currentRevision: 'rev-1',
      edge: 'end',
      requestedTimeUs: 7_990_000,
      assets,
      snap: { beatTimesUs: [4_000_000, 8_000_000] },
    });
    expect(rightStretch.ok).toBe(true);
    if (!rightStretch.ok) return;
    expect(rightStretch.hud.fixedEdgeUs).toBe(2_000_000);
    expect(rightStretch.hud.resolvedStartUs).toBe(2_000_000);
    expect(rightStretch.hud.resolvedEndUs).toBe(8_000_000);
    expect(rightStretch.hud.snappedTo).toBe('beat');
    expect(rightStretch.hud.effectiveMultiplier).toBeCloseTo(4 / 6, 3);
  });

  it('intersects linked partner constraints, refuses stale/locked/infeasible gestures, and leaves normal trim cropping untouched', () => {
    const clip = makeStretchClip(2_000_000, 4_000_000);
    const partner = { ...makeStretchClip(2_000_000, 4_000_000), id: 'partner-clip' };
    const neighbor = makeVideoClip('neighbor', 8_500_000, 500_000);
    const timeline = withClips(
      emptySpikeProject({ durationUs: 10_000_000, frameRate: { num: 30, den: 1 } }),
      'track-0',
      [clip, neighbor],
    );

    // Partner's right neighbor at 7_000_000 caps right stretch at duration 5_000_000 (even though clip's own neighbor is at 8.5s).
    const linked = evaluateRateStretchGesture({
      timeline,
      compositionId: 'root',
      trackId: 'track-0',
      clipId: clip.id,
      capturedRevision: 'rev-1',
      currentRevision: 'rev-1',
      edge: 'end',
      requestedTimeUs: 8_000_000,
      assets,
      linkedPartnerBounds: [
        { clip: partner, leftNeighborEndUs: 0, rightNeighborStartUs: 7_000_000 },
      ],
    });
    expect(linked.ok).toBe(true);
    if (linked.ok) {
      expect(linked.hud.resolvedEndUs).toBeLessThanOrEqual(7_000_000);
    }

    // Stale revision refuses cleanly.
    expect(
      evaluateRateStretchGesture({
        timeline,
        compositionId: 'root',
        trackId: 'track-0',
        clipId: clip.id,
        capturedRevision: 'rev-1',
        currentRevision: 'rev-2',
        edge: 'end',
        requestedTimeUs: 5_000_000,
        assets,
      }),
    ).toMatchObject({ ok: false, code: 'STALE_REVISION' });

    // Locked track refuses cleanly.
    const rootComp = timeline.compositions.root!;
    const lockedTimeline = {
      ...timeline,
      compositions: {
        root: { ...rootComp, tracks: [{ ...rootComp.tracks[0]!, locked: true }] },
      },
    };
    expect(
      evaluateRateStretchGesture({
        timeline: lockedTimeline,
        compositionId: 'root',
        trackId: 'track-0',
        clipId: clip.id,
        capturedRevision: 'rev-1',
        currentRevision: 'rev-1',
        edge: 'end',
        requestedTimeUs: 5_000_000,
        assets,
      }),
    ).toMatchObject({ ok: false, code: 'LOCKED_TRACK' });

    // Normal trim still crops the retained domain (separate from Rate Stretch).
    const trimmed = applyTransaction(
      timeline,
      {
        label: 'Normal trim',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: clip.id,
              newEndUs: 4_000_000,
            },
          },
        ],
      },
      assets,
    );
    const trimmedClip = trimmed.project.compositions.root!.tracks[0]!.clips.find(
      (c) => c.id === clip.id,
    ) as VideoClip;
    expect(trimmedClip.speedCurve!.placement.domain.end).toBeCloseTo(0.5, 6);
  });
});
