import {
  sourceTimeAtVideoClipTime,
  validateSpikeProject,
  VIDEO_MASK_SOURCE_PLUGIN_KEY,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { emptySpikeProject, withClips } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import { applyCommand, type SpikeCommand } from './commands.js';
import { applyRecordedTransaction, applyTransaction } from './history.js';
import {
  clampMediaTrimBoundary,
  clampPairedMediaTrimBoundary,
  evaluateTransitionHandleBounds,
  findSavedMediaOverrun,
  hasUnknownTimedMediaDuration,
} from './media-trim.js';

const asset: AssetRecordV1 = {
  id: 'media',
  kind: 'video',
  displayName: 'Synthetic video',
  descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
};
const clip: VideoClip = {
  id: 'clip',
  assetId: asset.id,
  kind: 'video',
  startUs: 3_000_000,
  sourceInUs: 2_000_000,
  durationUs: 3_000_000,
};
const identity = { compositionId: 'root', trackId: 'track-0', clipId: clip.id };
const trimStart = (newStartUs: number): SpikeCommand => ({
  type: 'timeline.trimClipStart',
  payload: { ...identity, newStartUs },
});
const trimEnd = (newEndUs: number): SpikeCommand => ({
  type: 'timeline.trimClipEnd',
  payload: { ...identity, newEndUs },
});

const lastSample = (video: VideoClip, end: number) => sourceTimeAtVideoClipTime(video, end - 1);

describe('media trim boundaries', () => {
  it('limits both edges of ordinary video and audio at known source durations', () => {
    for (const media of [asset, { ...asset, kind: 'audio' as const }]) {
      expect(clampMediaTrimBoundary(clip, media, 'start', 0)).toBe(1_000_000);
      expect(clampMediaTrimBoundary(clip, media, 'end', 15_000_000)).toBe(11_000_000);
      expect(clampMediaTrimBoundary({ ...clip, playbackRate: 2 }, media, 'end', 15_000_000)).toBe(
        7_000_000,
      );
      expect(clampMediaTrimBoundary({ ...clip, playbackRate: 0.5 }, media, 'start', 0)).toBe(0);
    }
  });

  it('counts the first reverse sample inclusively and preserves the reverse source offset', () => {
    const reverse = { ...clip, sourceInUs: 7_999_999, reversed: true };
    expect(clampMediaTrimBoundary(reverse, asset, 'end', 14_000_000)).toBe(11_000_000);
    expect(clampMediaTrimBoundary(reverse, asset, 'start', 0)).toBe(1_000_000);
    const project = withClips(emptySpikeProject(), 'track-0', [reverse]);
    const edit = applyCommand(
      project,
      {
        type: 'timeline.trimClipStart',
        payload: { ...identity, newStartUs: 4_000_000 },
      },
      { [asset.id]: asset },
    );
    expect(edit.project.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      startUs: 4_000_000,
      durationUs: 2_000_000,
      sourceInUs: 6_999_999,
    });
  });

  it('uses the last playable microsecond at fractional and fast rates', () => {
    const media = { ...asset, descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 } };
    const half = { ...clip, startUs: 0, sourceInUs: 0, durationUs: 2_000_000, playbackRate: 0.5 };
    const maximum = clampMediaTrimBoundary(half, media, 'end', 24_000_000);
    expect(maximum).toBe(23_999_999);
    expect(lastSample(half, maximum)).toBe(11_999_999);
    expect(lastSample(half, maximum + 1)).toBe(12_000_000);

    const odd = { ...media, descriptor: { ...media.descriptor, durationUs: 11 } };
    const fast = { ...half, durationUs: 3, playbackRate: 2 };
    expect(clampMediaTrimBoundary(fast, odd, 'end', 7)).toBe(6);
    expect(lastSample(fast, 6)).toBe(10);
    const reverse = { ...fast, sourceInUs: 10, reversed: true };
    expect(clampMediaTrimBoundary(reverse, odd, 'end', 7)).toBe(6);
    expect(lastSample(reverse, 6)).toBe(0);
  });

  it('uses a nearby feasible start when rounding the head would move the final sample past the source', () => {
    const media = { ...asset, descriptor: { mimeType: 'video/mp4', durationUs: 12 } };
    const forward = { ...clip, startUs: 0, sourceInUs: 0, durationUs: 23, playbackRate: 0.5 };
    const reverse = { ...forward, sourceInUs: 11, reversed: true };
    for (const candidate of [forward, reverse]) {
      const start = clampMediaTrimBoundary(candidate, media, 'start', 3);
      expect(start).toBe(2);
      const project = withClips(emptySpikeProject(), 'track-0', [candidate]);
      const updated = applyCommand(
        project,
        {
          type: 'timeline.trimClipStart',
          payload: { ...identity, newStartUs: start },
        },
        { [media.id]: media },
      );
      const result = updated.project.compositions.root!.tracks[0]!.clips[0] as VideoClip;
      expect(lastSample(result, 23)).toBe(lastSample(candidate, 23));
    }
  });

  it('preserves stills, known freeze holds and unpaired legacy behavior', () => {
    expect(clampMediaTrimBoundary(clip, { ...asset, kind: 'image' }, 'end', 15_000_000)).toBe(
      15_000_000,
    );
    expect(clampMediaTrimBoundary(clip, { ...asset, kind: 'other' }, 'end', 15_000_000)).toBe(
      15_000_000,
    );
    expect(clampMediaTrimBoundary(clip, undefined, 'end', 15_000_000)).toBe(15_000_000);
    const mismatched: AssetRecordV1 = { id: 'other-id', kind: 'video', displayName: 'Different' };
    expect(clampMediaTrimBoundary(clip, mismatched, 'end', 15_000_000)).toBe(15_000_000);
    expect(clampMediaTrimBoundary({ ...clip, playbackRate: 0 }, asset, 'end', 15_000_000)).toBe(
      15_000_000,
    );
  });

  it('bounds paired trims whose asset record is missing and replays their exact inverses', () => {
    const project = withClips(emptySpikeProject(), 'track-0', [clip]);
    const boundaryError = expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' });
    expect(() => applyCommand(project, trimStart(2_500_000), {})).toThrow(boundaryError);
    expect(() => applyCommand(project, trimEnd(6_500_000), {})).toThrow(boundaryError);
    expect(applyCommand(project, trimEnd(6_000_000), {}).project).toBe(project);
    const transaction = {
      label: 'Trim inward',
      commands: [trimStart(3_500_000), trimEnd(5_500_000)],
    };
    const edit = applyTransaction(project, transaction, {});
    expect(edit.project.compositions.root!.tracks[0]!.clips[0]).toEqual({
      ...clip,
      startUs: 3_500_000,
      durationUs: 2_000_000,
      sourceInUs: 2_500_000,
    });
    expect(applyRecordedTransaction(edit.project, edit.record, 'undo')).toEqual(project);
    expect(applyRecordedTransaction(project, edit.record, 'redo')).toEqual(edit.project);
    expect(applyCommand(project, trimEnd(6_500_000)).project).not.toEqual(project);
  });

  it('uses the old playable samples after a paired asset goes missing, including fractional heads', () => {
    const fractional = { ...clip, startUs: 0, durationUs: 23, playbackRate: 0.5 };
    const project = withClips(emptySpikeProject(), 'track-0', [fractional]);
    expect(clampPairedMediaTrimBoundary(fractional, undefined, 'start', 3)).toBe(2);
    expect(() => applyCommand(project, trimStart(3), {})).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
    const result = applyCommand(project, trimStart(2), {}).project;
    const trimmed = result.compositions.root!.tracks[0]!.clips[0] as VideoClip;
    expect(lastSample(trimmed, 23)).toBe(lastSample(fractional, 23));
  });

  it('cannot trust a duration or static classification from an unresolved or mismatched asset', () => {
    const id = 'unresolved-import-001';
    const unresolvedClip = { ...clip, assetId: id };
    const unresolved: AssetRecordV1 = {
      ...asset,
      id,
      originalIdentity: { state: 'unresolved-import' },
    };
    const boundaryError = expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' });
    const project = withClips(emptySpikeProject(), 'track-0', [unresolvedClip]);
    for (const media of [
      unresolved,
      { ...unresolved, kind: 'image' as const },
      { ...asset, id },
      undefined,
    ]) {
      expect(clampPairedMediaTrimBoundary(unresolvedClip, media, 'end', 6_500_000, true)).toBe(
        6_000_000,
      );
      expect(clampPairedMediaTrimBoundary(unresolvedClip, media, 'end', 5_500_000, true)).toBe(
        5_500_000,
      );
      const records = media === undefined ? {} : { [id]: media };
      expect(() => applyCommand(project, trimEnd(6_500_000), records, () => 'authored')).toThrow(
        boundaryError,
      );
    }
    const mismatchedImage: AssetRecordV1 = { ...asset, id: 'different', kind: 'image' };
    expect(clampPairedMediaTrimBoundary(clip, mismatchedImage, 'end', 6_500_000, true)).toBe(
      6_000_000,
    );
    const { descriptor: _, ...unresolvedWithoutDuration } = unresolved;
    expect(hasUnknownTimedMediaDuration(unresolvedWithoutDuration)).toBe(false);
  });

  it('permits a verified authored trim or still and honors live offline authority', () => {
    const text = { ...clip, assetId: 'joy.text:sample' };
    const project = withClips(emptySpikeProject(), 'track-0', [text]);
    const authoredAuthority = (target: typeof identity, current: VideoClip) =>
      target.compositionId === identity.compositionId &&
      target.trackId === identity.trackId &&
      target.clipId === text.id &&
      current === text
        ? ('authored' as const)
        : undefined;
    const authored = applyCommand(project, trimEnd(6_500_000), {}, authoredAuthority);
    expect(authored.project.compositions.root!.tracks[0]!.clips[0]).toEqual({
      ...text,
      durationUs: 3_500_000,
    });
    const still: AssetRecordV1 = { ...asset, kind: 'image' };
    expect(clampPairedMediaTrimBoundary(clip, still, 'end', 6_500_000)).toBe(6_500_000);
    expect(clampPairedMediaTrimBoundary(clip, still, 'end', 6_500_000, false, true)).toBe(
      6_000_000,
    );
    const mediaProject = withClips(emptySpikeProject(), 'track-0', [clip]);
    expect(() =>
      applyCommand(mediaProject, trimEnd(6_500_000), { [asset.id]: asset }, () => 'unverified'),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));
    expect(
      applyCommand(mediaProject, trimEnd(5_500_000), { [asset.id]: asset }, () => 'unverified')
        .project,
    ).not.toBe(mediaProject);
  });

  it.each(['video', 'audio'] as const)(
    'allows only inward trims on confirmed %s with unknown duration',
    (kind) => {
      const media: AssetRecordV1 = { id: asset.id, kind, displayName: 'Unknown duration' };
      const assets = { [media.id]: media };
      const project = withClips(emptySpikeProject(), 'track-0', [clip]);
      const sourceBoundaryError = expect.objectContaining({
        code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY',
      });
      expect(clampMediaTrimBoundary(clip, media, 'start', 2_500_000)).toBe(clip.startUs);
      expect(clampMediaTrimBoundary(clip, media, 'end', 6_500_000)).toBe(6_000_000);
      expect(() => applyCommand(project, trimStart(2_500_000), assets)).toThrow(
        sourceBoundaryError,
      );
      expect(() => applyCommand(project, trimEnd(6_500_000), assets)).toThrow(sourceBoundaryError);
      expect(applyCommand(project, trimEnd(6_000_000), assets).project).toBe(project);
      const edit = applyTransaction(
        project,
        { label: 'Trim inward', commands: [trimStart(3_500_000), trimEnd(5_500_000)] },
        assets,
      );
      expect(edit.project.compositions.root!.tracks[0]!.clips[0]).toEqual({
        ...clip,
        startUs: 3_500_000,
        durationUs: 2_000_000,
        sourceInUs: 2_500_000,
      });
      expect(applyRecordedTransaction(edit.project, edit.record, 'undo')).toEqual(project);
      expect(applyRecordedTransaction(project, edit.record, 'redo')).toEqual(edit.project);
      expect(applyCommand(project, trimEnd(6_500_000)).project).not.toEqual(project);
    },
  );

  it.each([
    { reversed: false, known: false },
    { reversed: true, known: false },
    { reversed: false, known: true },
    { reversed: true, known: true },
  ])(
    'rejects fractional start cuts that break Undo (reversed $reversed, known $known)',
    ({ reversed, known }) => {
      const media: AssetRecordV1 = known
        ? asset
        : { id: asset.id, kind: 'video', displayName: 'Unknown duration' };
      // 23 microseconds makes the one-microsecond cut add a sample after rounding twice.
      // At 24 microseconds that cut stays inside the old range but its inverse still
      // rounds the negative half-sample differently and misses the old head.
      for (const durationUs of [23, 24]) {
        const candidate = { ...clip, startUs: 0, durationUs, playbackRate: 0.5, reversed };
        const project = withClips(emptySpikeProject(), 'track-0', [candidate]);
        const assets = { [media.id]: media };
        expect(clampMediaTrimBoundary(candidate, media, 'start', 1)).toBe(0);
        expect(() => applyCommand(project, trimStart(1), assets)).toThrow(
          expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
        );
        expect(clampMediaTrimBoundary(candidate, media, 'start', 3)).toBe(2);
        const edit = applyTransaction(
          project,
          { label: 'Trim inward', commands: [trimStart(2)] },
          assets,
        );
        const result = edit.project.compositions.root!.tracks[0]!.clips[0] as VideoClip;
        expect(lastSample(result, durationUs)).toBe(lastSample(candidate, durationUs));
        expect(applyRecordedTransaction(edit.project, edit.record, 'undo')).toEqual(project);
        expect(applyRecordedTransaction(project, edit.record, 'redo')).toEqual(edit.project);
      }
    },
  );

  it('bounds unknown-duration holds and refuses to trim unknown remaps', () => {
    const media: AssetRecordV1 = { id: asset.id, kind: 'video', displayName: 'Unknown duration' };
    const hold = { ...clip, playbackRate: 0 };
    expect(clampMediaTrimBoundary(hold, media, 'end', 6_500_000)).toBe(6_000_000);
    expect(clampMediaTrimBoundary(hold, media, 'end', 5_500_000)).toBe(5_500_000);
    const remapped: VideoClip = {
      ...clip,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [{ timeUs: 0, sourceTimeUs: clip.sourceInUs, interpolation: 'hold' }],
      },
    };
    expect(clampMediaTrimBoundary(remapped, media, 'end', 5_500_000)).toBe(6_000_000);
    expect(clampMediaTrimBoundary(remapped, media, 'start', 3_500_000)).toBe(3_000_000);
  });

  it('rejects direct trim overruns with paired authority, ignores a boundary no-op and preserves exact history', () => {
    const assets = { [asset.id]: asset };
    const project = withClips(emptySpikeProject(), 'track-0', [clip]);
    expect(() => applyCommand(project, trimEnd(11_000_001), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
    expect(applyCommand(project, trimEnd(6_000_000), assets).project).toBe(project);
    const edit = applyTransaction(
      project,
      { label: 'Trim', commands: [trimEnd(11_000_000)] },
      assets,
    );
    const undo = applyRecordedTransaction(edit.project, edit.record, 'undo');
    expect(undo).toEqual(project);
    expect(applyRecordedTransaction(undo, edit.record, 'redo')).toEqual(edit.project);
    expect(applyCommand(project, trimEnd(11_000_001)).project).not.toEqual(project);
  });

  it('allows shortening an old overrun, but does not permit further extension', () => {
    const legacy = { ...clip, durationUs: 9_000_000 };
    expect(clampMediaTrimBoundary(legacy, asset, 'end', 14_000_000)).toBe(12_000_000);
    expect(clampMediaTrimBoundary(legacy, asset, 'end', 11_500_000)).toBe(11_500_000);
    expect(clampMediaTrimBoundary(legacy, asset, 'end', 11_000_000)).toBe(11_000_000);
  });

  it('preserves the link lifecycle refusal for changed members', () => {
    const other = { ...clip, id: 'other', startUs: 13_000_000 };
    const project = {
      ...withClips(emptySpikeProject(), 'track-0', [clip, other]),
      linkGroups: [{ id: 'linked', compositionId: 'root', clipIds: [clip.id, other.id] }],
    };
    expect(() => applyCommand(project, trimEnd(7_000_000), { [asset.id]: asset })).toThrow(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_MEMBER_LIFECYCLE' }),
    );
    expect(applyCommand(project, trimEnd(6_000_000), { [asset.id]: asset }).project).toBe(project);
  });
});

describe('saved media overruns', () => {
  const projectWith = (...clips: VideoClip[]) => withClips(emptySpikeProject(), 'track-0', clips);
  const withDuration = (media: AssetRecordV1, durationUs: number): AssetRecordV1 => ({
    ...media,
    descriptor: { ...media.descriptor!, durationUs },
  });
  const offender = { compositionId: identity.compositionId, clipId: identity.clipId };

  describe('nested video mask identity', () => {
    const durationUs = 3_000_000;
    const otherOriginal = { ...asset, id: 'other-original' };
    const mask = {
      ...withDuration(asset, durationUs),
      id: 'mask',
      sha256: 'a'.repeat(64),
      bytes: 42,
    };
    const assets = { [asset.id]: asset, [otherOriginal.id]: otherOriginal, [mask.id]: mask };
    const visual = { pluginData: { [VIDEO_MASK_SOURCE_PLUGIN_KEY]: { [clip.id]: mask.id } } };
    const nestedTimeline = (differentChild: boolean) => {
      const leaf = { ...clip, startUs: 0, sourceInUs: 0, durationUs };
      const base = projectWith(leaf);
      const left = { ...base.compositions.root!, id: 'left-child', durationUs };
      const right = {
        ...left,
        id: 'right-child',
        tracks: withClips(base, 'track-0', [{ ...leaf, assetId: otherOriginal.id }]).compositions
          .root!.tracks,
      };
      const parent = withClips(emptySpikeProject(), 'track-0', [
        {
          kind: 'composition',
          id: 'first-instance',
          compositionId: left.id,
          startUs: 0,
          durationUs,
          childOffsetUs: 0,
        },
        {
          kind: 'composition',
          id: 'second-instance',
          compositionId: differentChild ? right.id : left.id,
          startUs: durationUs,
          durationUs,
          childOffsetUs: 0,
        },
      ]);
      return {
        ...parent,
        compositions: {
          ...parent.compositions,
          [left.id]: left,
          ...(differentChild ? { [right.id]: right } : {}),
        },
      };
    };

    it('refuses one new mask binding for distinct authored clips sharing an ID', () => {
      const timeline = nestedTimeline(true);
      expect(validateSpikeProject(timeline)).toEqual([]);
      expect(findSavedMediaOverrun({ timeline, assets }, { timeline, assets, visual })).toEqual(
        expect.objectContaining({ clipId: clip.id }),
      );
    });

    it('allows one mask binding for multiple placements of the same authored clip', () => {
      const timeline = nestedTimeline(false);
      expect(validateSpikeProject(timeline)).toEqual([]);
      expect(
        findSavedMediaOverrun({ timeline, assets }, { timeline, assets, visual }),
      ).toBeUndefined();
    });

    it('refuses a new owner of an existing mask ID without blocking repair of old collisions', () => {
      const unambiguous = { timeline: nestedTimeline(false), assets, visual };
      const ambiguous = { ...unambiguous, timeline: nestedTimeline(true) };
      expect(findSavedMediaOverrun(unambiguous, ambiguous)).toEqual({
        compositionId: 'right-child',
        clipId: clip.id,
      });
      expect(findSavedMediaOverrun(ambiguous, { ...ambiguous })).toBeUndefined();
      expect(findSavedMediaOverrun(ambiguous, unambiguous)).toBeUndefined();
      const newBytes = { ...mask, sha256: 'b'.repeat(64) };
      expect(
        findSavedMediaOverrun(ambiguous, {
          ...ambiguous,
          assets: { ...assets, [mask.id]: newBytes },
        }),
      ).toEqual(expect.objectContaining({ clipId: clip.id }));
    });
  });

  describe('transition source coverage', () => {
    const left = {
      ...clip,
      id: 'left',
      assetId: 'left-media',
      startUs: 0,
      sourceInUs: 0,
      durationUs: 4_000_000,
    };
    const incoming = {
      ...clip,
      id: 'right',
      startUs: 4_000_000,
      sourceInUs: 3_000_000,
      durationUs: 2_000_000,
      reversed: true,
    };
    const transition = {
      id: 'transition',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'dissolve' as const,
      durationUs: 500_000,
    };
    const plainVisual = { pluginData: {}, transitions: [] };
    const transitionVisual = { pluginData: {}, transitions: [transition] };

    it.each([
      { duration: 3_500_001, invalid: false },
      { duration: 3_500_000, invalid: true },
    ])(
      'validates the reverse incoming transition handle at duration $duration',
      ({ duration, invalid }) => {
        const timeline = projectWith(left, incoming);
        const assets = {
          media: withDuration(asset, duration),
          'left-media': { ...asset, id: 'left-media' },
        };
        const before = { timeline, assets, visual: plainVisual };
        const after = { timeline, assets, visual: transitionVisual };
        expect(findSavedMediaOverrun(before, after)).toEqual(
          invalid ? { compositionId: 'root', clipId: 'right' } : undefined,
        );
      },
    );

    it('allows the forward incoming transition to hold the zero source frame', () => {
      const timeline = projectWith(left, { ...incoming, sourceInUs: 0, reversed: false });
      const assets = { media: asset, 'left-media': { ...asset, id: 'left-media' } };
      expect(
        findSavedMediaOverrun(
          { timeline, assets, visual: plainVisual },
          { timeline, assets, visual: transitionVisual },
        ),
      ).toBeUndefined();
    });

    it('checks a reverse transition into a masked child shared by two occurrences', () => {
      const reverseHeadUs = 2_499_999;
      const child = {
        ...projectWith(left, { ...incoming, sourceInUs: reverseHeadUs }).compositions.root!,
        id: 'transition-child',
        durationUs: 6_000_000,
      };
      const root = withClips(emptySpikeProject({ durationUs: 12_000_000 }), 'track-0', [
        {
          kind: 'composition',
          id: 'first-occurrence',
          compositionId: child.id,
          startUs: 0,
          durationUs: child.durationUs,
          childOffsetUs: 0,
        },
        {
          kind: 'composition',
          id: 'second-occurrence',
          compositionId: child.id,
          startUs: child.durationUs,
          durationUs: child.durationUs,
          childOffsetUs: 0,
        },
      ]);
      const timeline = { ...root, compositions: { ...root.compositions, [child.id]: child } };
      expect(validateSpikeProject(timeline)).toEqual([]);

      const mask = { ...withDuration(asset, 3_000_000), id: 'transition-mask' };
      const assets = {
        media: asset,
        'left-media': { ...asset, id: 'left-media' },
        [mask.id]: mask,
      };
      const pluginData = { [VIDEO_MASK_SOURCE_PLUGIN_KEY]: { [incoming.id]: mask.id } };
      const before = { timeline, assets, visual: { pluginData, transitions: [] } };
      const withLead = (durationUs: number) => ({
        ...before,
        visual: { pluginData, transitions: [{ ...transition, durationUs }] },
      });
      const legal = withLead(500_000);
      expect(findSavedMediaOverrun(before, legal)).toBeUndefined();
      // The child starts the incoming side at 2,499,999. The first
      // pre-roll sample at a 500,001us lead hits the exclusive mask end.
      expect(findSavedMediaOverrun(legal, withLead(500_001))).toEqual({
        compositionId: child.id,
        clipId: incoming.id,
      });
      // Only the last 500,000us of the lead is visible. Reopening the
      // earlier window must recheck the same transition and leaf objects.
      const full = withLead(500_001);
      const clippedParent = withClips(emptySpikeProject(), 'track-0', [
        {
          kind: 'composition',
          id: 'clipped',
          compositionId: child.id,
          startUs: 0,
          childOffsetUs: 3_500_000,
          durationUs: 2_500_000,
        },
        {
          kind: 'composition',
          id: 'ends-at-cut',
          compositionId: child.id,
          startUs: 2_500_000,
          childOffsetUs: 0,
          durationUs: 4_000_000,
        },
      ]);
      const clipped = {
        ...full,
        timeline: {
          ...clippedParent,
          compositions: {
            ...clippedParent.compositions,
            [child.id]: child,
          },
        },
      };
      expect(validateSpikeProject(clipped.timeline)).toEqual([]);
      expect(findSavedMediaOverrun(legal, clipped)).toBeUndefined();
      expect(findSavedMediaOverrun(clipped, full)).toEqual({
        compositionId: child.id,
        clipId: incoming.id,
      });
      const otherTrack = {
        ...full,
        visual: {
          pluginData,
          transitions: [{ ...transition, trackId: 'other', durationUs: 500_001 }],
        },
      };
      expect(findSavedMediaOverrun(legal, otherTrack)).toBeUndefined();
    });

    it('does not apply a root transition to a nested child clip with the same ID', () => {
      const root = projectWith(left, { ...incoming, sourceInUs: 0, reversed: false });
      const child = projectWith({ ...incoming, startUs: 4_000_000 }).compositions.root!;
      const timeline = {
        ...root,
        compositions: { ...root.compositions, child: { ...child, id: 'child' } },
      };
      const assets = {
        media: withDuration(asset, 3_500_000),
        'left-media': { ...asset, id: 'left-media' },
      };
      expect(
        findSavedMediaOverrun(
          { timeline, assets, visual: plainVisual },
          { timeline, assets, visual: transitionVisual },
        ),
      ).toBeUndefined();
    });
  });

  it('distinguishes an offline record from a different unmeasured file at the same ID', () => {
    const timeline = projectWith(clip);
    const before = { timeline, assets: { media: { ...asset, sha256: 'a'.repeat(64) } } };
    const offline = { timeline, assets: {} };
    expect(findSavedMediaOverrun(before, offline)).toBeUndefined();
    expect(findSavedMediaOverrun(offline, before)).toBeUndefined();
    const unmeasured = { ...asset, sha256: 'b'.repeat(64), descriptor: { mimeType: 'video/mp4' } };
    expect(findSavedMediaOverrun(before, { timeline, assets: { media: unmeasured } })).toEqual(
      offender,
    );
  });

  it.each([
    ['video', 'forward'],
    ['video', 'reverse'],
    ['audio', 'forward'],
    ['audio', 'reverse'],
  ] as const)('checks only played samples of a known-duration %s %s hold', (kind, direction) => {
    const media = {
      ...asset,
      kind,
      descriptor: { ...asset.descriptor!, mimeType: kind === 'audio' ? 'audio/wav' : 'video/mp4' },
    };
    const heldSourceUs = 8_000_000;
    const remapped: VideoClip = {
      ...clip,
      timeRemap: {
        version: 2,
        direction,
        keyframes: [
          { timeUs: 0, sourceTimeUs: heldSourceUs, interpolation: 'hold' },
          {
            timeUs: clip.durationUs,
            sourceTimeUs: direction === 'forward' ? 10_000_000 : 0,
            interpolation: 'hold',
          },
        ],
      },
    };
    const before = { timeline: projectWith(clip), assets: { [asset.id]: media } };
    const after = { ...before, timeline: projectWith(remapped) };
    expect(lastSample(remapped, remapped.startUs + remapped.durationUs)).toBe(heldSourceUs);
    expect(findSavedMediaOverrun(before, after)).toBeUndefined();
    expect(
      findSavedMediaOverrun(after, {
        ...after,
        assets: { [asset.id]: withDuration(media, heldSourceUs + 1) },
      }),
    ).toBeUndefined();
    expect(
      findSavedMediaOverrun(after, {
        ...after,
        assets: { [asset.id]: withDuration(media, heldSourceUs) },
      }),
    ).toEqual(offender);
  });

  it('rejects a forward hold once extending the clip makes its terminal key playable', () => {
    const held: VideoClip = {
      ...clip,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 8_000_000, interpolation: 'hold' },
          { timeUs: clip.durationUs, sourceTimeUs: 10_000_000, interpolation: 'hold' },
        ],
      },
    };
    const before = { timeline: projectWith(held), assets: { [asset.id]: asset } };
    const extended = { ...held, durationUs: held.durationUs + 2 };
    expect(lastSample(extended, extended.startUs + extended.durationUs)).toBe(10_000_000);
    expect(findSavedMediaOverrun(before, { ...before, timeline: projectWith(extended) })).toEqual(
      offender,
    );
  });

  it('checks a replacement clip against the replacement asset duration', () => {
    const replacement = { ...withDuration(asset, 4_999_999), id: 'replacement' };
    const before = { timeline: projectWith(clip), assets: { [asset.id]: asset } };
    const { project: timeline } = applyCommand(before.timeline, {
      type: 'timeline.setClipAsset',
      payload: { ...identity, assetId: replacement.id },
    });
    expect(
      findSavedMediaOverrun(before, {
        timeline,
        assets: { ...before.assets, [replacement.id]: replacement },
      }),
    ).toEqual(offender);
    expect(
      findSavedMediaOverrun(before, {
        timeline,
        assets: { ...before.assets, [replacement.id]: withDuration(replacement, 5_000_000) },
      }),
    ).toBeUndefined();
  });

  it.each(['video', 'audio'] as const)(
    'refuses a timed %s reassignment to an unverified other asset before saving',
    (kind) => {
      const currentAsset = { ...asset, kind };
      const other: AssetRecordV1 = { id: 'opaque', kind: 'other', displayName: 'Unmeasured' };
      const assets = { [asset.id]: currentAsset, [other.id]: other };
      const timeline = projectWith(clip);
      const command: SpikeCommand = {
        type: 'timeline.setClipAsset',
        payload: { ...identity, assetId: other.id },
      };
      const next = applyCommand(timeline, command).project;

      expect(findSavedMediaOverrun({ timeline, assets }, { timeline: next, assets })).toEqual(
        offender,
      );
      expect(() =>
        applyTransaction(timeline, { label: 'Replace source', commands: [command] }, assets),
      ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));
      expect(timeline.compositions.root!.tracks[0]!.clips[0]).toEqual(clip);

      const repair = applyTransaction(
        next,
        {
          label: 'Restore measured source',
          commands: [{ ...command, payload: { ...identity, assetId: asset.id } }],
        },
        assets,
      );
      expect(repair.project).toEqual(timeline);
      expect(applyRecordedTransaction(repair.project, repair.record, 'undo')).toEqual(next);
    },
  );

  it('keeps still-image replacements and inward correction of unverified other placements', () => {
    const still: AssetRecordV1 = { id: 'still', kind: 'image', displayName: 'Still' };
    const other: AssetRecordV1 = { id: 'opaque', kind: 'other', displayName: 'Unmeasured' };
    const assets = { [asset.id]: asset, [still.id]: still, [other.id]: other };
    const command: SpikeCommand = {
      type: 'timeline.setClipAsset',
      payload: { ...identity, assetId: still.id },
    };
    const timeline = projectWith(clip);
    const result = applyTransaction(
      timeline,
      { label: 'Replace with still', commands: [command] },
      assets,
    );
    expect(result.project.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      assetId: still.id,
    });
    expect(applyRecordedTransaction(result.project, result.record, 'undo')).toEqual(timeline);

    const existing = { ...clip, assetId: other.id };
    const previous = { timeline: projectWith(existing), assets };
    expect(
      findSavedMediaOverrun(previous, {
        timeline: projectWith({ ...existing, durationUs: existing.durationUs - 1 }),
        assets,
      }),
    ).toBeUndefined();
    expect(
      findSavedMediaOverrun(previous, {
        timeline: projectWith({ ...existing, durationUs: existing.durationUs + 1 }),
        assets,
      }),
    ).toEqual(offender);
    expect(clampPairedMediaTrimBoundary(existing, other, 'end', 6_500_000)).toBe(6_000_000);
    expect(clampPairedMediaTrimBoundary(existing, other, 'end', 6_500_000, true)).toBe(6_500_000);
  });

  it('rejects a fixed-duration rate change that introduces out-of-range samples', () => {
    const before = { timeline: projectWith(clip), assets: { [asset.id]: asset } };
    const { project: fast } = applyCommand(before.timeline, {
      type: 'timeline.setClipRate',
      payload: { ...identity, playbackRate: 4, preserveSourceRange: false },
    });
    expect(findSavedMediaOverrun(before, { ...before, timeline: fast })).toEqual(offender);
  });

  it('rejects a direction change that underflows source time and accepts a window-preserving flip', () => {
    const before = { timeline: projectWith(clip), assets: { [asset.id]: asset } };
    expect(
      findSavedMediaOverrun(before, {
        ...before,
        timeline: projectWith({ ...clip, reversed: true }),
      }),
    ).toEqual(offender);
    const { project: reversed } = applyCommand(before.timeline, {
      type: 'timeline.toggleClipReverse',
      payload: identity,
    });
    expect(findSavedMediaOverrun(before, { ...before, timeline: reversed })).toBeUndefined();
  });

  it('allows a source-neutral reverse split of an old overrun', () => {
    const legacy = {
      ...clip,
      startUs: 0,
      sourceInUs: 4_000_000,
      durationUs: 6_000_000,
      reversed: true,
    };
    const before = { timeline: projectWith(legacy), assets: { [asset.id]: asset } };
    const { project: timeline } = applyCommand(before.timeline, {
      type: 'timeline.splitClip',
      payload: { ...identity, atUs: 3_000_000, newClipId: 'right' },
    });
    const [left, right] = timeline.compositions.root!.tracks[0]!.clips;
    expect(left).toEqual({ ...legacy, durationUs: 3_000_000 });
    expect(right).toEqual({
      ...legacy,
      id: 'right',
      startUs: 3_000_000,
      durationUs: 3_000_000,
      sourceInUs: 1_000_000,
    });
    expect(findSavedMediaOverrun(before, { ...before, timeline })).toBeUndefined();
  });

  it.each(['overlap', 'moved', 'other track', 'other asset', 'rate', 'remap'] as const)(
    'does not grandfather a forged %s right sibling as a neutral split',
    (change) => {
      const legacy = { ...clip, startUs: 0, sourceInUs: 0, durationUs: 12_000_000 };
      const before = {
        timeline: projectWith(legacy),
        assets: { [asset.id]: asset, replacement: { ...asset, id: 'replacement' } },
      };
      const { project: split } = applyCommand(before.timeline, {
        type: 'timeline.splitClip',
        payload: { ...identity, atUs: 6_000_000, newClipId: 'right' },
      });
      const root = split.compositions.root!;
      const track = root.tracks[0]!;
      const [left, originalRight] = track.clips;
      if (originalRight?.kind !== 'video' || left === undefined)
        throw new Error('Expected split video');
      const right: VideoClip = {
        ...originalRight,
        ...(change === 'overlap' ? { startUs: originalRight.startUs - 1 } : {}),
        ...(change === 'moved' ? { startUs: originalRight.startUs + 1 } : {}),
        ...(change === 'other asset' ? { assetId: 'replacement' } : {}),
        ...(change === 'rate' ? { playbackRate: 1.5 } : {}),
        ...(change === 'remap'
          ? {
              timeRemap: {
                version: 2 as const,
                direction: 'forward' as const,
                keyframes: [
                  { timeUs: 0, sourceTimeUs: 6_000_000, interpolation: 'linear' as const },
                  { timeUs: 6_000_000, sourceTimeUs: 12_000_000, interpolation: 'linear' as const },
                ],
              },
            }
          : {}),
      };
      const tracks =
        change === 'other track'
          ? [
              { ...track, clips: [left] },
              { ...track, id: 'track-1', clips: [right] },
            ]
          : [{ ...track, clips: [left, right] }];
      const timeline = {
        ...split,
        compositions: { ...split.compositions, root: { ...root, tracks } },
      };
      expect(findSavedMediaOverrun(before, { ...before, timeline })).toEqual({
        compositionId: 'root',
        clipId: 'right',
      });
    },
  );

  it('allows reducing an old overrun without recertifying other legacy clips', () => {
    const legacy = { ...clip, durationUs: 9_000_000 };
    const other = { ...legacy, id: 'other-legacy-clip', startUs: 15_000_000 };
    const before = { timeline: projectWith(legacy, other), assets: { [asset.id]: asset } };
    const corrected = { ...legacy, durationUs: 8_500_000 };
    const worse = { ...legacy, durationUs: 9_000_001 };
    expect(
      findSavedMediaOverrun(before, { ...before, timeline: projectWith(corrected, other) }),
    ).toBeUndefined();
    expect(
      findSavedMediaOverrun(before, { ...before, timeline: projectWith(worse, other) }),
    ).toEqual(offender);
    expect(
      findSavedMediaOverrun(before, {
        ...before,
        timeline: projectWith(corrected, other),
        assets: { [asset.id]: withDuration(asset, 9_999_999) },
      }),
    ).toEqual({ compositionId: identity.compositionId, clipId: other.id });
  });
});

describe('unknown-duration rate transactions', () => {
  const unknown: AssetRecordV1 = { id: asset.id, kind: 'video', displayName: 'Unknown duration' };
  const assets = { [unknown.id]: unknown };
  const startUs = clip.startUs;
  const target = { ...clip, durationUs: 24 };
  const safeEnd = startUs + 47;
  const boundaryError = expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' });
  const rate = (playbackRate = 0.5): SpikeCommand => ({
    type: 'timeline.setClipRate',
    payload: { ...identity, playbackRate, preserveSourceRange: false },
  });

  it.each([false, true])(
    'preserves the original sampled window and exact history (reverse %s)',
    (reversed) => {
      const original = { ...target, reversed };
      const project = withClips(emptySpikeProject(), 'track-0', [original]);
      const edit = applyTransaction(
        project,
        { label: 'Slow down', commands: [rate(), trimEnd(safeEnd)] },
        assets,
      );
      const actual = edit.project.compositions.root!.tracks[0]!.clips[0] as VideoClip;
      expect(actual).toEqual({ ...original, playbackRate: 0.5, durationUs: 47 });
      expect(lastSample(actual, safeEnd)).toBe(lastSample(original, startUs + original.durationUs));
      expect(applyRecordedTransaction(edit.project, edit.record, 'undo')).toEqual(project);
      expect(applyRecordedTransaction(project, edit.record, 'redo')).toEqual(edit.project);

      const faster = applyTransaction(
        edit.project,
        {
          label: 'Speed up',
          commands: [rate(1), trimEnd(startUs + original.durationUs)],
        },
        assets,
      );
      expect(faster.project).toEqual(project);
    },
  );

  it('refuses one extra played sample, an ordinary extension, and a non-preserving inward pair', () => {
    const project = withClips(emptySpikeProject(), 'track-0', [target]);
    const before = structuredClone(project);
    expect(() =>
      applyTransaction(
        project,
        { label: 'One extra sample', commands: [rate(), trimEnd(safeEnd + 1)] },
        assets,
      ),
    ).toThrow(boundaryError);
    expect(() =>
      applyTransaction(
        project,
        { label: 'Direct extension', commands: [trimEnd(safeEnd)] },
        assets,
      ),
    ).toThrow(boundaryError);
    expect(() =>
      applyTransaction(
        project,
        { label: 'Faster but worse', commands: [rate(2), trimEnd(startUs + 23)] },
        assets,
      ),
    ).toThrow(boundaryError);
    expect(project).toEqual(before);
  });

  it('does not authorize an unrelated target, extra commands, or a mismatched asset record', () => {
    const other = { ...target, startUs: target.startUs + 1_000_000, id: 'other' };
    const project = withClips(emptySpikeProject(), 'track-0', [target, other]);
    const wrongTarget: SpikeCommand = {
      type: 'timeline.trimClipEnd',
      payload: { ...identity, clipId: other.id, newEndUs: other.startUs + 23 },
    };
    expect(() =>
      applyTransaction(
        project,
        { label: 'Unrelated tail', commands: [rate(), wrongTarget] },
        assets,
      ),
    ).toThrow(boundaryError);
    expect(() =>
      applyTransaction(
        project,
        { label: 'Non-adjacent rate trim', commands: [rate(), wrongTarget, trimEnd(safeEnd)] },
        assets,
      ),
    ).toThrow(boundaryError);
    expect(() =>
      applyTransaction(
        project,
        { label: 'Mismatched asset', commands: [rate(), trimEnd(safeEnd)] },
        { [unknown.id]: { ...unknown, id: 'different' } },
      ),
    ).toThrow(boundaryError);
  });

  it('rejects a missing record extension and an unsafe faster tail hidden in a longer edit', () => {
    const project = withClips(emptySpikeProject(), 'track-0', [target]);
    expect(() =>
      applyTransaction(
        project,
        {
          label: 'No source',
          commands: [rate(), trimEnd(startUs + 48)],
        },
        {},
      ),
    ).toThrow(boundaryError);
    expect(() =>
      applyTransaction(
        project,
        {
          label: 'Extra trim',
          commands: [rate(2), trimEnd(startUs + 20), trimEnd(startUs + 19)],
        },
        assets,
      ),
    ).toThrow(boundaryError);
  });

  it('refuses unresolved media and linked members even when the tail fits', () => {
    const other = { ...target, id: 'partner', startUs: target.startUs + 1_000_000 };
    const project = withClips(emptySpikeProject(), 'track-0', [target, other]);
    const change = { label: 'Slow down', commands: [rate(), trimEnd(safeEnd)] };
    expect(() =>
      applyTransaction(project, change, {
        [unknown.id]: { ...unknown, originalIdentity: { state: 'unresolved-import' } },
      }),
    ).toThrow(boundaryError);
    const group = { id: 'pair', compositionId: 'root', clipIds: [target.id, other.id] };
    expect(() => applyTransaction({ ...project, linkGroups: [group] }, change, assets)).toThrow(
      boundaryError,
    );
  });

  it('refuses a rate pair on holds and remaps with unknown duration', () => {
    const remapped: VideoClip = {
      ...target,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [{ timeUs: 0, sourceTimeUs: target.sourceInUs, interpolation: 'hold' }],
      },
    };
    for (const original of [{ ...target, playbackRate: 0 }, remapped]) {
      const project = withClips(emptySpikeProject(), 'track-0', [original]);
      expect(() =>
        applyTransaction(
          project,
          { label: 'Unsupported rate pair', commands: [rate(), trimEnd(safeEnd)] },
          assets,
        ),
      ).toThrow(boundaryError);
    }
  });
});

describe('evaluateTransitionHandleBounds (5A-09)', () => {
  const media10s: AssetRecordV1 = {
    id: 'media-10s',
    kind: 'video',
    displayName: '10s media',
    descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
  };
  const mask3s: AssetRecordV1 = {
    id: 'mask-3s',
    kind: 'video',
    displayName: '3s mask',
    descriptor: { mimeType: 'video/webm', durationUs: 3_000_000 },
  };
  const stillImg: AssetRecordV1 = {
    id: 'still-img',
    kind: 'image',
    displayName: 'Still PNG',
  };

  it('evaluates actual incoming lead under forward hold-zero, reverse 1x/2x, and masked video bounds', () => {
    const left: VideoClip = {
      id: 'left',
      kind: 'video',
      assetId: media10s.id,
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 0,
    };
    // Forward incoming clip holds frame 0 on lead (matching sourceTimeAtTransitionLead),
    // so the feasible bound is limited by the clip durations (2_000_000us), not artificially 600_000us.
    const rightFwd: VideoClip = {
      id: 'right',
      kind: 'video',
      assetId: media10s.id,
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 600_000,
    };
    const timelineFwd = withClips(emptySpikeProject({ durationUs: 6_000_000 }), 'track-0', [
      left,
      rightFwd,
    ]);
    const assets = { [media10s.id]: media10s, [mask3s.id]: mask3s, [stillImg.id]: stillImg };

    const okFwd = evaluateTransitionHandleBounds({
      timeline: timelineFwd,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 2_000_000,
      assets,
    });
    expect(okFwd.ok).toBe(true);
    expect(okFwd.rightMaxDurationUs).toBe(2_000_000);
    expect(okFwd.maxFeasibleDurationUs).toBe(2_000_000);

    const overFwd = evaluateTransitionHandleBounds({
      timeline: timelineFwd,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 2_000_001,
      assets,
    });
    expect(overFwd.ok).toBe(false);
    expect(overFwd.maxFeasibleDurationUs).toBe(2_000_000);

    // Reverse incoming clip with sourceInUs = 9_399_999 in 10s media has 600ms of source head:
    // at 1x => 600_000us lead; at 2x => 300_000us lead!
    const rightRev: VideoClip = {
      id: 'right',
      kind: 'video',
      assetId: media10s.id,
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 9_399_999,
      reversed: true,
    };
    const timelineRev1x = withClips(emptySpikeProject({ durationUs: 6_000_000 }), 'track-0', [
      left,
      rightRev,
    ]);
    expect(
      evaluateTransitionHandleBounds({
        timeline: timelineRev1x,
        compositionId: 'root',
        trackId: 'track-0',
        leftClipId: 'left',
        rightClipId: 'right',
        requestedDurationUs: 600_000,
        assets,
      }),
    ).toMatchObject({ ok: true, rightMaxDurationUs: 600_000, maxFeasibleDurationUs: 600_000 });
    expect(
      evaluateTransitionHandleBounds({
        timeline: timelineRev1x,
        compositionId: 'root',
        trackId: 'track-0',
        leftClipId: 'left',
        rightClipId: 'right',
        requestedDurationUs: 600_001,
        assets,
      }).ok,
    ).toBe(false);

    const timelineRev2x = withClips(emptySpikeProject({ durationUs: 6_000_000 }), 'track-0', [
      left,
      { ...rightRev, playbackRate: 2 },
    ]);
    const res2x = evaluateTransitionHandleBounds({
      timeline: timelineRev2x,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 300_000,
      assets,
    });
    expect(res2x.ok).toBe(true);
    expect(res2x.rightMaxDurationUs).toBe(300_000);
    expect(
      evaluateTransitionHandleBounds({
        timeline: timelineRev2x,
        compositionId: 'root',
        trackId: 'track-0',
        leftClipId: 'left',
        rightClipId: 'right',
        requestedDurationUs: 300_001,
        assets,
      }).ok,
    ).toBe(false);

    // Reverse incoming clip with sourceInUs = 2_499_999 over 3s mask (effective duration = 3_000_000):
    // lead advances upward in source time up to 2_999_999 => exact max 500_000us; 500_001us refused!
    const rightRevMasked: VideoClip = {
      id: 'right',
      kind: 'video',
      assetId: media10s.id,
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 2_499_999,
      reversed: true,
    };
    const timelineRev = withClips(emptySpikeProject({ durationUs: 6_000_000 }), 'track-0', [
      left,
      rightRevMasked,
    ]);
    const visualMask = {
      pluginData: { [VIDEO_MASK_SOURCE_PLUGIN_KEY]: { right: mask3s.id } },
      transitions: [],
    };
    const revOk = evaluateTransitionHandleBounds({
      timeline: timelineRev,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 500_000,
      assets,
      visual: visualMask,
    });
    expect(revOk.ok).toBe(true);
    expect(revOk.maxFeasibleDurationUs).toBe(500_000);
    const revOver = evaluateTransitionHandleBounds({
      timeline: timelineRev,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 500_001,
      assets,
      visual: visualMask,
    });
    expect(revOver.ok).toBe(false);
    expect(revOver.maxFeasibleDurationUs).toBe(500_000);
  });

  it('clamps nested transitions to the tightest repeated occurrence window and keeps stills unbounded by media length', () => {
    const leftStill: VideoClip = {
      id: 'left',
      kind: 'video',
      assetId: stillImg.id,
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 0,
    };
    const rightStill: VideoClip = {
      id: 'right',
      kind: 'video',
      assetId: stillImg.id,
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 0,
    };
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const rootComp = base.compositions.root!;
    // Two occurrences of nested 'child': occ1 shows [0, 4_000_000), occ2 starts at childOffsetUs = 1_600_000
    // leaving only 400_000us before the cut at 2_000_000!
    const nestedTimeline = {
      ...base,
      compositions: {
        root: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [
                {
                  id: 'occ-1',
                  kind: 'composition' as const,
                  compositionId: 'child',
                  startUs: 0,
                  durationUs: 4_000_000,
                  childOffsetUs: 0,
                },
                {
                  id: 'occ-2',
                  kind: 'composition' as const,
                  compositionId: 'child',
                  startUs: 5_000_000,
                  durationUs: 2_400_000,
                  childOffsetUs: 1_600_000,
                },
              ],
            },
          ],
        },
        child: {
          ...rootComp,
          id: 'child',
          durationUs: 4_000_000,
          tracks: [{ ...rootComp.tracks[0]!, id: 'child-track', clips: [leftStill, rightStill] }],
        },
      },
    };
    const assets = { [stillImg.id]: stillImg };

    // On a root still pair, full 2_000_000us is feasible (stills are not limited by sourceInUs=0).
    const rootStillTimeline = withClips(emptySpikeProject({ durationUs: 6_000_000 }), 'track-0', [
      leftStill,
      rightStill,
    ]);
    const rootStillEval = evaluateTransitionHandleBounds({
      timeline: rootStillTimeline,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 2_000_000,
      assets,
    });
    expect(rootStillEval.ok).toBe(true);
    expect(rootStillEval.maxFeasibleDurationUs).toBe(2_000_000);

    // Inside repeated nested child, occ-2 limits lead to 400_000us even for stills!
    const nestedOk = evaluateTransitionHandleBounds({
      timeline: nestedTimeline,
      compositionId: 'child',
      trackId: 'child-track',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 400_000,
      assets,
    });
    expect(nestedOk.ok).toBe(true);
    expect(nestedOk.maxFeasibleDurationUs).toBe(400_000);

    const nestedOver = evaluateTransitionHandleBounds({
      timeline: nestedTimeline,
      compositionId: 'child',
      trackId: 'child-track',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 400_001,
      assets,
    });
    expect(nestedOver.ok).toBe(false);
    expect(nestedOver.maxFeasibleDurationUs).toBe(400_000);

    // Unknown/missing asset duration fails closed (maxFeasibleDurationUs === 0).
    const unknownAsset: AssetRecordV1 = { id: 'unk', kind: 'video', displayName: 'Unknown' };
    const unkTimeline = withClips(emptySpikeProject({ durationUs: 6_000_000 }), 'track-0', [
      leftStill,
      { ...rightStill, assetId: unknownAsset.id, sourceInUs: 500_000 },
    ]);
    const unkEval = evaluateTransitionHandleBounds({
      timeline: unkTimeline,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      requestedDurationUs: 100_000,
      assets: { [stillImg.id]: stillImg, [unknownAsset.id]: unknownAsset },
    });
    expect(unkEval.ok).toBe(false);
    expect(unkEval.maxFeasibleDurationUs).toBe(0);
  });

  it('enforces nested child media bounds inside composition transitions and enforces incoming lead when left is a nested composition (5A-09)', () => {
    const shortVideo: AssetRecordV1 = {
      id: 'gen-vid',
      kind: 'video',
      displayName: 'Generated video 1.5s',
      descriptor: { mimeType: 'video/mp4', durationUs: 1_500_000 },
    };
    const genStill: AssetRecordV1 = {
      id: 'gen-still',
      kind: 'image',
      displayName: 'Generated still',
    };
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const rootComp = base.compositions.root!;

    // 1. Nested incoming composition `child-in` has childOffsetUs = 1_000_000 (1s of composition headroom),
    //    but contains a video clip at [0, 800_000) with sourceInUs = 1_000_000 over 1.5s media (overruns at childTime >= 500_000)!
    //    So leadUs <= 200_000 stays strictly inside [800_000, 1_000_000) (clean), while leadUs = 500_000 enters the overrun region!
    const nestedCompTimeline = {
      ...base,
      compositions: {
        root: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [
                {
                  id: 'left-still',
                  kind: 'video' as const,
                  assetId: genStill.id,
                  startUs: 0,
                  durationUs: 2_000_000,
                  sourceInUs: 0,
                },
                {
                  id: 'right-comp',
                  kind: 'composition' as const,
                  compositionId: 'child-in',
                  startUs: 2_000_000,
                  durationUs: 2_000_000,
                  childOffsetUs: 1_000_000,
                },
              ],
            },
          ],
        },
        'child-in': {
          ...rootComp,
          id: 'child-in',
          durationUs: 4_000_000,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              id: 'child-track',
              clips: [
                {
                  id: 'child-overrun',
                  kind: 'video' as const,
                  assetId: shortVideo.id,
                  startUs: 0,
                  durationUs: 800_000,
                  sourceInUs: 1_000_000, // plays [1.0s, 1.8s) -> overruns 1.5s media after t=500_000!
                },
                {
                  id: 'child-safe',
                  kind: 'video' as const,
                  assetId: shortVideo.id,
                  startUs: 1_000_000,
                  durationUs: 1_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };
    const assets = {
      [shortVideo.id]: shortVideo,
      [genStill.id]: genStill,
      [media10s.id]: media10s,
    };
    const safeLead = evaluateTransitionHandleBounds({
      timeline: nestedCompTimeline,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left-still',
      rightClipId: 'right-comp',
      requestedDurationUs: 200_000,
      assets,
    });
    expect(safeLead.ok).toBe(true);
    expect(safeLead.maxFeasibleDurationUs).toBe(200_000);

    const overrunLead = evaluateTransitionHandleBounds({
      timeline: nestedCompTimeline,
      compositionId: 'root',
      trackId: 'track-0',
      leftClipId: 'left-still',
      rightClipId: 'right-comp',
      requestedDurationUs: 200_001,
      assets,
    });
    expect(overrunLead.ok).toBe(false);
    expect(overrunLead.maxFeasibleDurationUs).toBe(200_000);

    // 2. When `left` is a nested composition clip and `right` is a reversed video clip near the end
    //    of 10s media (sourceInUs = 9_800_000), `findSavedMediaOverrun` must still detect an incoming
    //    transition of 500_000us pushing the reverse lead sample past 10_000_000!
    const compToVideoTimeline = {
      ...base,
      compositions: {
        root: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              clips: [
                {
                  id: 'left-comp',
                  kind: 'composition' as const,
                  compositionId: 'child-left',
                  startUs: 0,
                  durationUs: 2_000_000,
                  childOffsetUs: 0,
                },
                {
                  id: 'right-vid',
                  kind: 'video' as const,
                  assetId: media10s.id,
                  startUs: 2_000_000,
                  durationUs: 2_000_000,
                  sourceInUs: 9_800_000,
                  reversed: true,
                },
              ],
            },
          ],
        },
        'child-left': {
          ...rootComp,
          id: 'child-left',
          durationUs: 2_000_000,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              id: 'child-left-track',
              clips: [
                {
                  id: 'child-still',
                  kind: 'video' as const,
                  assetId: genStill.id,
                  startUs: 0,
                  durationUs: 2_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };
    const beforeView = {
      timeline: compToVideoTimeline,
      assets,
      visual: { pluginData: {}, transitions: [] },
    };
    const afterView = {
      timeline: compToVideoTimeline,
      assets,
      visual: {
        pluginData: {},
        transitions: [
          {
            id: 'tr-comp-vid',
            trackId: 'track-0',
            leftClipId: 'left-comp',
            rightClipId: 'right-vid',
            type: 'cross-dissolve' as const,
            durationUs: 500_000,
          },
        ],
      },
    };
    expect(findSavedMediaOverrun(beforeView, afterView)).toEqual({
      compositionId: 'root',
      clipId: 'right-vid',
    });
  });
});
