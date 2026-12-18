import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  migrateV0ToV1,
  resolveSpeedCurveEdit,
  trimSpeedCurve,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { applyRecordedTransaction, applyTransaction } from './history.js';
import { prepareSavedSpeedCurve, previewSavedSpeedCurve } from './saved-speed-curve.js';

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

  it('previews with deterministic proposalId, exact legalRangeUs, exact undo/redo, and normalized refusal codes (4C.2-07)', () => {
    const { head, request } = fixture();
    const curveReq = {
      ...request,
      shape: { preset: 'hero' },
      target: { durationUs: 3_000_000 },
    };
    const p1 = previewSavedSpeedCurve(head, curveReq, 'timeline.setSpeedCurve');
    const p2 = previewSavedSpeedCurve(head, curveReq, 'timeline.setSpeedCurve');
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    if (!p1.ok || !p2.ok) return;
    expect(p1.preview.proposalId).toBe(p2.preview.proposalId);
    expect(p1.preview.proposalId).toMatch(/^scprop_[0-9a-f]{16}$/);
    expect(p1.preview.resolvedDurationUs).toBeGreaterThanOrEqual(p1.preview.legalRangeUs.minUs);
    expect(p1.preview.resolvedDurationUs).toBeLessThanOrEqual(p1.preview.legalRangeUs.maxUs);

    const applied = applyTransaction(
      head.bundle.timeline,
      p1.prepared.transaction,
      head.bundle.visual.assets,
    );
    expect(applied.project).toStrictEqual(p1.prepared.timeline);
    expect(applyRecordedTransaction(applied.project, applied.record, 'undo')).toStrictEqual(
      head.bundle.timeline,
    );
    expect(applyRecordedTransaction(head.bundle.timeline, applied.record, 'redo')).toStrictEqual(
      applied.project,
    );

    // INVALID_REQUEST (XOR violations)
    const bothShapes = previewSavedSpeedCurve(
      head,
      { ...request, shape: { preset: 'hero', points } },
      'timeline.setSpeedCurve',
    );
    expect(bothShapes.ok).toBe(false);
    if (!bothShapes.ok) expect(bothShapes.code).toBe('INVALID_REQUEST');

    const bothTargets = previewSavedSpeedCurve(
      head,
      { ...request, target: { durationUs: 3_000_000, edge: 'end', timeUs: 6_000_000 } },
      'timeline.setSpeedCurve',
    );
    expect(bothTargets.ok).toBe(false);
    if (!bothTargets.ok) expect(bothTargets.code).toBe('INVALID_REQUEST');

    // STALE_REVISION
    const stale = previewSavedSpeedCurve(
      head,
      { ...curveReq, baseRevision: 'rev-stale' },
      'timeline.setSpeedCurve',
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('STALE_REVISION');

    // LOCKED_OR_LINKED (locked track and linked clip)
    const lockedHead = {
      ...head,
      bundle: {
        ...head.bundle,
        timeline: {
          ...head.bundle.timeline,
          compositions: {
            ...head.bundle.timeline.compositions,
            root: {
              ...head.bundle.timeline.compositions.root!,
              tracks: head.bundle.timeline.compositions.root!.tracks.map((t) => ({
                ...t,
                locked: true,
              })),
            },
          },
        },
      },
    };
    const lockedRes = previewSavedSpeedCurve(lockedHead, curveReq, 'timeline.setSpeedCurve');
    expect(lockedRes.ok).toBe(false);
    if (!lockedRes.ok) expect(lockedRes.code).toBe('LOCKED_OR_LINKED');

    const linkedHead = {
      ...head,
      bundle: {
        ...head.bundle,
        timeline: {
          ...head.bundle.timeline,
          linkGroups: [{ id: 'lg-1', compositionId: 'root', clipIds: ['clip', 'audio-clip'] }],
        },
      },
    };
    const linkedRes = previewSavedSpeedCurve(linkedHead, curveReq, 'timeline.setSpeedCurve');
    expect(linkedRes.ok).toBe(false);
    if (!linkedRes.ok) expect(linkedRes.code).toBe('LOCKED_OR_LINKED');

    // UNSUPPORTED: trimmed sub-domain curve for setSpeedCurve + shape change for rateStretchClip + preservePitch true
    const originalClip = head.bundle.timeline.compositions.root!.tracks[0]!.clips[0]!;
    if (originalClip.kind === 'video' && originalClip.speedCurve) {
      const trimmedPlacement = trimSpeedCurve(
        originalClip.speedCurve.placement,
        200_000,
        1_800_000,
      );
      const trimmedCompiled = resolveSpeedCurveEdit(trimmedPlacement, {
        sourceFrameRate: { num: 30, den: 1 },
        audioSampleRate: 48_000,
      });
      if (trimmedCompiled.ok) {
        const trimmedClip = {
          ...originalClip,
          durationUs: trimmedCompiled.placement.durationUs,
          sourceInUs: trimmedCompiled.remap.keyframes[0]!.sourceTimeUs,
          timeRemap: trimmedCompiled.remap,
          speedCurve: {
            ...originalClip.speedCurve,
            placement: trimmedCompiled.placement,
            effectiveSpeedScale: trimmedCompiled.effectiveSpeedScale,
          },
        };
        const trimmedHead = {
          ...head,
          bundle: {
            ...head.bundle,
            timeline: withClips(head.bundle.timeline, 'track-0', [trimmedClip]),
          },
        };
        const trimmedRes = previewSavedSpeedCurve(trimmedHead, curveReq, 'timeline.setSpeedCurve');
        expect(trimmedRes.ok).toBe(false);
        if (!trimmedRes.ok) expect(trimmedRes.code).toBe('UNSUPPORTED');
      }
    }

    const shapeChangeStretch = previewSavedSpeedCurve(head, curveReq, 'timeline.rateStretchClip');
    expect(shapeChangeStretch.ok).toBe(false);
    if (!shapeChangeStretch.ok) expect(shapeChangeStretch.code).toBe('UNSUPPORTED');

    const pitchTrue = previewSavedSpeedCurve(
      head,
      { ...curveReq, preservePitch: true },
      'timeline.setSpeedCurve',
    );
    expect(pitchTrue.ok).toBe(false);
    if (!pitchTrue.ok) expect(['INVALID_REQUEST', 'UNSUPPORTED']).toContain(pitchTrue.code);

    // OUT_OF_RANGE
    const outOfRange = previewSavedSpeedCurve(
      head,
      { ...request, target: { durationUs: 90_000_000 } },
      'timeline.rateStretchClip',
    );
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.code).toBe('OUT_OF_RANGE');

    // UNCHANGED
    const unchanged = previewSavedSpeedCurve(head, request, 'timeline.rateStretchClip');
    expect(unchanged.ok).toBe(false);
    if (!unchanged.ok) expect(unchanged.code).toBe('UNCHANGED');
  });
});
