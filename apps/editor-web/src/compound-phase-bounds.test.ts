import { frameStartUs, type AssetRecordV1, type VideoClip } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import {
  dispatchTimelineEditGesture,
  type TimelineEditGesture,
} from './commands/timeline-commands.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';

const rate = { num: 30_000, den: 1_001 };
const frame = (index: number) => frameStartUs(index, rate);

function mediaClip(id: string, startFrame: number, endFrame: number, sourceInUs = 0): VideoClip {
  return makeVideoClip(id, frame(startFrame), frame(endFrame) - frame(startFrame), {
    assetId: `${id}-asset`,
    sourceInUs,
  });
}

function media(clip: VideoClip, durationUs: number): AssetRecordV1 {
  return {
    id: clip.assetId,
    kind: 'video',
    displayName: clip.id,
    descriptor: { mimeType: 'video/mp4', durationUs },
  };
}

function applyGesture(
  clips: readonly VideoClip[],
  sources: readonly AssetRecordV1[],
  gesture: TimelineEditGesture,
  expected: readonly VideoClip[],
) {
  const timeline = withClips(
    emptySpikeProject({ trackCount: 1, durationUs: 3_000_000, frameRate: rate }),
    'track-0',
    clips,
  );
  const storage = new Map<string, string>();
  const session = new EditorSession(
    {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    },
    timeline,
    {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        ...Object.fromEntries(sources.map((source) => [source.id, source])),
      },
    },
  );
  const before = session.timelineProject;
  const after = dispatchTimelineEditGesture(session, 'root', gesture, session.projectRevisionId);
  expect(after.compositions.root!.tracks[0]!.clips).toEqual(expected);
  expect(session.historyEntries).toHaveLength(2);
  session.undo();
  expect(session.timelineProject).toEqual(before);
  session.redo();
  expect(session.timelineProject).toEqual(after);
}

describe('5A-05 rational compound phase bounds', () => {
  it('resolves a ripple head using the final shifted tail rather than the ordinary trim window', () => {
    const clip = mediaClip('head', 0, 4);
    expect(frame(2) + frame(2)).toBe(frame(4) + 1);
    expect(frame(1) + frame(3)).toBe(frame(4));
    applyGesture(
      [clip],
      [media(clip, frame(4))],
      { kind: 'rippleTrim', trackId: 'track-0', clipId: clip.id, edge: 'start', frameIndex: 2 },
      [{ ...clip, sourceInUs: frame(1), durationUs: frame(3) }],
    );
  });

  it('backs a ripple tail off one frame when the shifted adjacent clip would add a source sample', () => {
    const clip = mediaClip('ripple', 0, 2);
    const adjacent = mediaClip('adjacent', 2, 3);
    expect(frame(7) - frame(6)).toBe(adjacent.durationUs + 1);
    expect(frame(6) - frame(5)).toBe(adjacent.durationUs);
    applyGesture(
      [clip, adjacent],
      [media(clip, 3_000_000), media(adjacent, adjacent.durationUs)],
      { kind: 'rippleTrim', trackId: 'track-0', clipId: clip.id, edge: 'end', frameIndex: 6 },
      [
        { ...clip, durationUs: frame(5) },
        { ...adjacent, startUs: frame(5) },
      ],
    );
  });

  it('backs a slide off one frame when the moved middle clip would add a source sample', () => {
    const left = mediaClip('left', 0, 2);
    const middle = mediaClip('middle', 2, 3);
    const right = mediaClip('right', 3, 12, 1_000_000);
    expect(frame(7) - frame(6)).toBe(middle.durationUs + 1);
    expect(frame(6) - frame(5)).toBe(middle.durationUs);
    applyGesture(
      [left, middle, right],
      [media(left, 3_000_000), media(middle, middle.durationUs), media(right, 3_000_000)],
      { kind: 'slide', trackId: 'track-0', clipId: middle.id, deltaFrames: 4 },
      [
        { ...left, durationUs: frame(5) },
        { ...middle, startUs: frame(5) },
        {
          ...right,
          startUs: frame(6),
          durationUs: frame(12) - frame(6),
          sourceInUs: right.sourceInUs + frame(6) - frame(3),
        },
      ],
    );
  });
});
