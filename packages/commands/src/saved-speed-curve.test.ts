import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  migrateV0ToV1,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { prepareSavedSpeedCurve } from './saved-speed-curve.js';

const points = [
  { at: 0, speed: 1, easing: 'linear' as const },
  { at: 1, speed: 1, easing: 'linear' as const },
];
const custom = [
  { at: 0, speed: 0.8, easing: 'linear' as const },
  { at: 1, speed: 1.2, easing: 'linear' as const },
];
function fixture(neighbor = false) {
  const empty = emptySpikeProject({
    trackCount: 1,
    durationUs: 80_000_000,
    frameRate: { num: 30, den: 1 },
  });
  const asset: AssetRecordV1 = {
    id: 'media',
    kind: 'video',
    displayName: 'Video',
    sha256: 'a'.repeat(64),
    bytes: 42,
    descriptor: { mimeType: 'video/mp4', durationUs: 6_000_000 },
  };
  const placement = createSpeedCurvePlacement(
    { version: 1, preservePitch: false, points },
    { startUs: 1_000_000, endUs: 3_000_000, mediaDurationUs: 6_000_000, direction: 'forward' },
    2_000_000,
  );
  const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };
  const edit = resolveSpeedCurveEdit(placement, clocks);
  if (!edit.ok) throw new Error(edit.reason);
  const clip = makeVideoClip('clip', 3_000_000, 2_000_000, {
    assetId: asset.id,
    sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: edit.remap,
    speedCurve: {
      version: 1,
      placement: edit.placement,
      effectiveSpeedScale: edit.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      assetId: asset.id,
      kind: 'video',
      sha256: asset.sha256!,
      bytes: asset.bytes!,
      ...clocks,
    },
  });
  const timeline = withClips(
    empty,
    'track-0',
    neighbor ? [clip, makeVideoClip('other', 6_000_000, 1_000_000)] : [clip],
  );
  const visual = {
    ...migrateV0ToV1(empty).project,
    assets: { [asset.id]: asset },
    universalTimeline: {
      schemaVersion: 2 as const,
      items: [
        {
          id: clip.id,
          compositionId: 'root',
          trackId: 'track-0',
          elementKind: 'video' as const,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          source: { kind: 'asset' as const, id: asset.id },
          sourceInUs: clip.sourceInUs,
          withinTrackOrder: 0,
        },
      ],
    },
  };
  return {
    head: { revision: 'rev-1', bundle: { timeline, visual } },
    clip,
    request: {
      compositionId: 'root',
      trackId: 'track-0',
      clipId: clip.id,
      baseRevision: 'rev-1',
      preservePitch: false,
      shape: { points },
      target: { durationUs: 2_000_000 },
    },
  };
}

describe('saved speed curve proposals', () => {
  it.each([{ preset: 'montage' }, { points: custom }])(
    'prepares preset or custom shape and mirrors geometry: %o',
    (shape) => {
      const { head, clip, request } = fixture();
      const before = JSON.stringify(head);
      const result = prepareSavedSpeedCurve(
        head,
        { ...request, shape, target: { durationUs: 3_000_000 } },
        'timeline.setSpeedCurve',
      );
      const after = result.timeline.compositions.root!.tracks[0]!.clips[0]!;
      if (after.kind !== 'video') throw new Error('Expected video clip');
      expect(after.speedCurve!.placement.source).toEqual(clip.speedCurve!.placement.source);
      expect(after.startUs).toBe(clip.startUs);
      expect(after.durationUs).toBe(3_000_000);
      expect(result.visual.universalTimeline!.items[0]).toMatchObject({
        startUs: after.startUs,
        durationUs: after.durationUs,
        sourceInUs: after.sourceInUs,
      });
      expect(result.transaction.commands[0]!.payload.before).toEqual(clip);
      expect(JSON.stringify(head)).toBe(before);
    },
  );
  it.each([
    { edge: 'start' as const, timeUs: 2_000_000, start: 2_000_000, end: 5_000_000 },
    { edge: 'end' as const, timeUs: 6_000_000, start: 3_000_000, end: 6_000_000 },
  ])('keeps opposite edge fixed for $edge', ({ edge, timeUs, start, end }) => {
    const { head, clip, request } = fixture();
    const result = prepareSavedSpeedCurve(
      head,
      { ...request, target: { edge, timeUs } },
      'timeline.rateStretchClip',
    );
    const after = result.timeline.compositions.root!.tracks[0]!.clips[0]!;
    if (after.kind !== 'video') throw new Error('Expected video clip');
    expect([after.startUs, after.startUs + after.durationUs]).toEqual([start, end]);
    expect(after.speedCurve!.placement.source).toEqual(clip.speedCurve!.placement.source);
    expect(result.visual.universalTimeline!.items[0]).toMatchObject({
      startUs: start,
      durationUs: end - start,
    });
  });
  it('refuses stale revision and changed stretch shape', () => {
    const { head, request } = fixture();
    expect(() =>
      prepareSavedSpeedCurve(head, { ...request, baseRevision: 'old' }, 'timeline.setSpeedCurve'),
    ).toThrow(/revision/i);
    expect(() =>
      prepareSavedSpeedCurve(
        head,
        { ...request, shape: { points: custom } },
        'timeline.rateStretchClip',
      ),
    ).toThrow(/shape/i);
  });
  it('refuses durations beyond the audio window and neighboring clips', () => {
    const { head, request } = fixture();
    expect(() =>
      prepareSavedSpeedCurve(
        head,
        { ...request, target: { durationUs: 11_000_000 } },
        'timeline.rateStretchClip',
      ),
    ).toThrow();
    const blocked = fixture(true);
    expect(() =>
      prepareSavedSpeedCurve(
        blocked.head,
        { ...blocked.request, target: { durationUs: 4_000_000 } },
        'timeline.rateStretchClip',
      ),
    ).toThrow();
  });
  it('refuses an unchanged request', () => {
    const { head, request } = fixture();
    expect(() => prepareSavedSpeedCurve(head, request, 'timeline.rateStretchClip')).toThrow(
      /unchanged/i,
    );
  });
});
