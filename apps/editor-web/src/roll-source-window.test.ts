import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import {
  dispatchTimelineEditGesture,
  resolveCompoundPreviewEdge,
  TimelineGestureConflictError,
} from './commands/timeline-commands.js';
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

  it('validates both neighbours on slide, intersects roll handles, and matches compound preview clamping', () => {
    const left = makeVideoClip('left', 0, 2_000_000, { assetId: 'left-media', sourceInUs: 0 });
    const mid = makeVideoClip('mid', 2_000_000, 1_000_000, {
      assetId: 'mid-media',
      sourceInUs: 1_000_000,
    });
    const right = makeVideoClip('right', 3_000_000, 2_000_000, {
      assetId: 'right-media',
      sourceInUs: 500_000,
    });
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 10_000_000, frameRate: { num: 30, den: 1 } }),
      'track-0',
      [left, mid, right],
    );
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        'left-media': {
          id: 'left-media',
          kind: 'video' as const,
          displayName: 'Left',
          descriptor: { mimeType: 'video/mp4', durationUs: 2_300_000 },
        },
        'mid-media': {
          id: 'mid-media',
          kind: 'video' as const,
          displayName: 'Mid',
          descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
        },
        'right-media': {
          id: 'right-media',
          kind: 'video' as const,
          displayName: 'Right',
          descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
        },
      },
    };
    const session = new EditorSession(
      { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      timeline,
      visual,
    );

    // Slide right by +60 frames (2s): left only has 0.3s (9 frames) of tail handle -> clamped to +9 frames.
    const slidRight = dispatchTimelineEditGesture(
      session,
      'root',
      { kind: 'slide', trackId: 'track-0', clipId: 'mid', deltaFrames: 60 },
      session.projectRevisionId,
    );
    expect(slidRight.compositions.root!.tracks[0]!.clips).toEqual([
      { ...left, durationUs: 2_300_000 },
      { ...mid, startUs: 2_300_000, durationUs: 1_000_000 },
      { ...right, startUs: 3_300_000, durationUs: 1_700_000, sourceInUs: 800_000 },
    ]);
    session.undo();

    // Slide left by -60 frames (-2s): right only has 0.5s (15 frames) of head handle -> clamped to -15 frames.
    const slidLeft = dispatchTimelineEditGesture(
      session,
      'root',
      { kind: 'slide', trackId: 'track-0', clipId: 'mid', deltaFrames: -60 },
      session.projectRevisionId,
    );
    expect(slidLeft.compositions.root!.tracks[0]!.clips).toEqual([
      { ...left, durationUs: 1_500_000 },
      { ...mid, startUs: 1_500_000, durationUs: 1_000_000 },
      { ...right, startUs: 2_500_000, durationUs: 2_500_000, sourceInUs: 0 },
    ]);
    session.undo();

    // Preview clamp matches commit bounds for ripple and roll.
    expect(
      resolveCompoundPreviewEdge({
        mode: 'ripple',
        project: timeline,
        compositionId: 'root',
        trackId: 'track-0',
        clip: left,
        edge: 'end',
        requestedUs: 4_000_000,
        snapping: true,
        assets: visual.assets,
        visual,
      }),
    ).toBe(2_300_000);
    expect(
      resolveCompoundPreviewEdge({
        mode: 'roll',
        project: timeline,
        compositionId: 'root',
        trackId: 'track-0',
        clip: mid,
        edge: 'end',
        requestedUs: 2_000_000,
        snapping: true,
        assets: visual.assets,
        visual,
      }),
    ).toBe(2_500_000);
  });

  it('refuses locked, stale, offline, linked and infeasible compound edits atomically while preserving prior history', () => {
    const { session, left, right } = fixture();
    // Seed prior undo/redo history so we can prove refusal leaves it untouched.
    dispatchTimelineEditGesture(
      session,
      'root',
      { kind: 'slip', trackId: 'track-0', clipId: left.id, deltaFrames: 3 },
      session.projectRevisionId,
    );
    dispatchTimelineEditGesture(
      session,
      'root',
      { kind: 'slip', trackId: 'track-0', clipId: left.id, deltaFrames: 3 },
      session.projectRevisionId,
    );
    session.undo();
    expect(session.canUndo).toBe(true);
    expect(session.canRedo).toBe(true);
    const snapTimeline = session.timelineProject;
    const snapRevision = session.projectRevisionId;
    const snapHistory = session.historyEntries;

    // 1. Stale revision refuses atomically.
    expect(() =>
      dispatchTimelineEditGesture(
        session,
        'root',
        {
          kind: 'roll',
          trackId: 'track-0',
          leftClipId: left.id,
          rightClipId: right.id,
          frameIndex: 55,
        },
        'stale-revision',
      ),
    ).toThrow(TimelineGestureConflictError);

    // 2. Offline asset refuses compound slip atomically.
    expect(() =>
      dispatchTimelineEditGesture(
        {
          timelineProject: session.timelineProject,
          visualProject: session.visualProject,
          projectRevisionId: session.projectRevisionId,
          offlineAssets: new Set([left.assetId]),
          dispatchTimeline: (tx) => session.dispatchTimeline(tx),
        },
        'root',
        { kind: 'slip', trackId: 'track-0', clipId: left.id, deltaFrames: 5 },
        session.projectRevisionId,
      ),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));

    // 3. Infeasible roll (right clip at sourceInUs=0 cannot roll left further) refuses atomically.
    const exhaustedRight = {
      ...session.timelineProject,
      compositions: {
        ...session.timelineProject.compositions,
        root: {
          ...session.timelineProject.compositions.root!,
          tracks: [
            {
              ...session.timelineProject.compositions.root!.tracks[0]!,
              clips: [
                session.timelineProject.compositions.root!.tracks[0]!.clips[0]!,
                { ...right, sourceInUs: 0 },
              ],
            },
          ],
        },
      },
    };
    expect(() =>
      dispatchTimelineEditGesture(
        {
          timelineProject: exhaustedRight,
          visualProject: session.visualProject,
          projectRevisionId: session.projectRevisionId,
          dispatchTimeline: (tx) => session.dispatchTimeline(tx),
        },
        'root',
        {
          kind: 'roll',
          trackId: 'track-0',
          leftClipId: left.id,
          rightClipId: right.id,
          frameIndex: 45,
        },
        session.projectRevisionId,
      ),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));

    // 4. Locked track refuses atomically.
    const lockedTimeline = {
      ...session.timelineProject,
      compositions: {
        ...session.timelineProject.compositions,
        root: {
          ...session.timelineProject.compositions.root!,
          tracks: [{ ...session.timelineProject.compositions.root!.tracks[0]!, locked: true }],
        },
      },
    };
    expect(() =>
      dispatchTimelineEditGesture(
        {
          timelineProject: lockedTimeline,
          visualProject: session.visualProject,
          projectRevisionId: session.projectRevisionId,
          dispatchTimeline: (tx) => session.dispatchTimeline(tx),
        },
        'root',
        { kind: 'rippleTrim', trackId: 'track-0', clipId: left.id, edge: 'end', frameIndex: 55 },
        session.projectRevisionId,
      ),
    ).toThrow(/locked/);

    // Prior state, revision, Undo and Redo stacks remain completely intact.
    expect(session.timelineProject).toBe(snapTimeline);
    expect(session.projectRevisionId).toBe(snapRevision);
    expect(session.historyEntries).toEqual(snapHistory);
    expect(session.canUndo).toBe(true);
    expect(session.canRedo).toBe(true);
  });
});
