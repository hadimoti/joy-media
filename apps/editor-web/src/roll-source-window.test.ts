import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import { dispatchTimelineEditGesture } from './commands/timeline-commands.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';

describe('bounded timeline gestures', () => {
  it.each([1_000_000, 3_000_000])(
    'bounds nested slip without blocking unrelated legacy repairs (child duration %i)',
    (durationUs) => {
      const base = emptySpikeProject({
        trackCount: 1,
        durationUs: 8_000_000,
        frameRate: { num: 30, den: 1 },
      });
      const nested = {
        kind: 'composition' as const,
        id: 'nested',
        compositionId: 'child',
        startUs: 0,
        durationUs: 2_000_000,
        childOffsetUs: 0,
      };
      const video = makeVideoClip('video', 3_000_000, 2_000_000, {
        assetId: 'asset-intro',
        sourceInUs: 0,
      });
      const timeline = withClips(
        {
          ...base,
          compositions: {
            ...base.compositions,
            child: { ...base.compositions.root!, id: 'child', durationUs, tracks: [] },
          },
        },
        'track-0',
        [nested, video],
      );
      const session = new EditorSession(
        { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        timeline,
        INITIAL_EDITOR_PROJECT,
      );
      const slip = () =>
        dispatchTimelineEditGesture(session, 'root', {
          kind: 'slip',
          clipId: nested.id,
          trackId: 'track-0',
          deltaFrames: 45,
        });
      if (durationUs === 3_000_000) {
        expect(slip().compositions.root!.tracks[0]!.clips[0]).toEqual({
          ...nested,
          childOffsetUs: 1_000_000,
        });
        session.undo();
      } else expect(slip).toThrow(/source frames/);
      const edited = dispatchTimelineEditGesture(session, 'root', {
        kind: 'rippleTrim',
        clipId: video.id,
        trackId: 'track-0',
        edge: 'end',
        frameIndex: 120,
      });
      expect(edited.compositions.root!.tracks[0]!.clips).toEqual([
        nested,
        { ...video, durationUs: 1_000_000 },
      ]);
    },
  );

  function fixture() {
    const left = makeVideoClip('roll-left', 0, 2_000_000, {
      assetId: 'roll-left-media',
      sourceInUs: 0,
    });
    const right = makeVideoClip('roll-right', 2_000_000, 2_000_000, {
      assetId: 'roll-right-media',
      sourceInUs: 1_000_000,
    });
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 8_000_000, frameRate: { num: 30, den: 1 } }),
      'track-0',
      [left, right],
    );
    const records = new Map<string, string>();
    const session = new EditorSession(
      {
        getItem: (key) => records.get(key) ?? null,
        setItem: (key, value) => void records.set(key, value),
      },
      timeline,
      {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          ...INITIAL_EDITOR_PROJECT.assets,
          'roll-left-media': {
            id: 'roll-left-media',
            kind: 'video',
            displayName: 'Left',
            descriptor: { mimeType: 'video/mp4', durationUs: 2_500_000 },
          },
          'roll-right-media': {
            id: 'roll-right-media',
            kind: 'video',
            displayName: 'Right',
            descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
          },
        },
      },
    );
    return { session, left, right };
  }
  it.each([
    { kind: 'roll', leftClipId: 'roll-left', rightClipId: 'roll-right', frameIndex: 15 },
    { kind: 'rippleTrim', clipId: 'roll-left', edge: 'end', frameIndex: 100 },
    { kind: 'slip', clipId: 'roll-left', deltaFrames: 20 },
  ] as const)('clamps $kind before displacement and preserves one history step', (gesture) => {
    const { session, left, right } = fixture();
    const before = session.timelineProject;
    const edited = dispatchTimelineEditGesture(
      session,
      'root',
      { ...gesture, trackId: 'track-0' },
      session.projectRevisionId,
    );
    const expected =
      gesture.kind === 'roll'
        ? [
            { ...left, durationUs: 1_000_000 },
            { ...right, startUs: 1_000_000, durationUs: 3_000_000, sourceInUs: 0 },
          ]
        : gesture.kind === 'slip'
          ? [{ ...left, sourceInUs: 500_000 }, right]
          : [
              { ...left, durationUs: 2_500_000 },
              { ...right, startUs: 2_500_000 },
            ];
    expect(edited.compositions.root!.tracks[0]!.clips).toEqual(expected);
    session.undo();
    expect(session.timelineProject).toEqual(before);
    session.redo();
    expect(session.timelineProject).toEqual(edited);
  });
  it('rolls to the last legal rational cut when the left source is exhausted', () => {
    const { session, left, right } = fixture();
    const before = session.timelineProject;
    const after = dispatchTimelineEditGesture(
      session,
      'root',
      {
        kind: 'roll',
        trackId: 'track-0',
        leftClipId: left.id,
        rightClipId: right.id,
        frameIndex: 90,
      },
      session.projectRevisionId,
    );
    expect(after.compositions.root!.tracks[0]!.clips).toEqual([
      { ...left, durationUs: 2_500_000 },
      { ...right, startUs: 2_500_000, durationUs: 1_500_000, sourceInUs: 1_500_000 },
    ]);
    expect(session.historyEntries.at(-1)?.label).toBe('Roll edit');
    session.undo();
    expect(session.timelineProject).toEqual(before);
    session.redo();
    expect(session.timelineProject).toEqual(after);
  });
});
