import type { AssetRecordV1, VideoClip } from '@joy-media/project-schema';
import { emptySpikeProject, withClips } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import { applyCommand, type SpikeCommand } from './commands.js';
import { applyRecordedTransaction, applyTransaction } from './history.js';
import { clampMediaTrimBoundary } from './media-trim.js';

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
const trimEnd = (newEndUs: number): SpikeCommand => ({
  type: 'timeline.trimClipEnd',
  payload: { ...identity, newEndUs },
});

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

  it('leaves stills, freeze holds and unresolved metadata extendable', () => {
    expect(clampMediaTrimBoundary(clip, { ...asset, kind: 'image' }, 'end', 15_000_000)).toBe(
      15_000_000,
    );
    expect(clampMediaTrimBoundary(clip, { ...asset, kind: 'other' }, 'end', 15_000_000)).toBe(
      15_000_000,
    );
    expect(clampMediaTrimBoundary(clip, undefined, 'end', 15_000_000)).toBe(15_000_000);
    expect(clampMediaTrimBoundary({ ...clip, playbackRate: 0 }, asset, 'end', 15_000_000)).toBe(
      15_000_000,
    );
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
