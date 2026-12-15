import { describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import {
  frameIndexAtUs,
  frameStartUs,
  type AssetRecordV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { EditorSession } from '../editor-session.js';
import { ProjectHistory, applyTransaction, applyRecordedTransaction } from '@joy-media/commands';
import { buildTimelineDeletePlan } from '../delete-timeline-elements.js';
import {
  buildClipContextMenu,
  buildEmptyCanvasContextMenu,
  buildTrackHeaderContextMenu,
  compileTimelineEditGesture,
  dispatchTimelineEditGesture,
  marqueeSelectClipIds,
  TIMELINE_COMMANDS,
  TimelineGestureConflictError,
  type TimelineEditGesture,
} from './timeline-commands.js';

describe('timeline selection delete', () => {
  it('removes the whole selection in one undoable, redoable transaction without rippling', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('a', 0, 1_000_000),
      makeVideoClip('b', 1_000_000, 1_000_000),
      makeVideoClip('c', 2_000_000, 1_000_000),
    ]);
    const plan = buildTimelineDeletePlan({
      composition: project.compositions.root!,
      selectedIds: ['a', 'b'],
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error(plan.reason);
    const history = new ProjectHistory(project);
    history.apply(plan.transaction);
    expect(
      history.present.compositions.root!.tracks[0]!.clips.map((clip) => [clip.id, clip.startUs]),
    ).toEqual([['c', 2_000_000]]);
    expect(history.undoRecords).toHaveLength(1);
    expect(history.undo()).toEqual(project);
    expect(history.redo().compositions.root!.tracks[0]!.clips.map((clip) => clip.id)).toEqual([
      'c',
    ]);
  });

  it('refuses the entire selection when the document locks a selected track', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('a', 0, 1_000_000),
      makeVideoClip('b', 1_000_000, 1_000_000),
    ]);
    const composition = project.compositions.root!;
    const locked = {
      ...composition,
      tracks: composition.tracks.map((track) => ({ ...track, locked: true })),
    };
    expect(
      buildTimelineDeletePlan({
        composition: locked,
        selectedIds: ['a', 'b'],
        tracks: [{ id: 'track-0', locked: false }],
      }),
    ).toMatchObject({ ok: false });
  });
});

describe('buildTrackHeaderContextMenu', () => {
  const buildMenu = (canRemoveTrack: boolean) =>
    buildTrackHeaderContextMenu(vi.fn(), vi.fn(), vi.fn(), true, canRemoveTrack);

  it('enables Remove Track only when the caller proves removal is valid', () => {
    const removeTrack = buildMenu(true).find((item) => item.label === 'Remove Track');

    expect(removeTrack).toMatchObject({ disabled: false });
  });

  it('keeps Remove Track visible but disabled for invalid track states', () => {
    const removeTrack = buildMenu(false).find((item) => item.label === 'Remove Track');

    expect(removeTrack).toMatchObject({ disabled: true });
  });

  it('preserves the removal callback for the enabled menu item', () => {
    const action = vi.fn();
    const menu = buildTrackHeaderContextMenu(vi.fn(), action, vi.fn(), true, true);

    expect(menu.find((item) => item.label === 'Remove Track')?.disabled).toBe(false);
    menu.find((item) => item.label === 'Remove Track')?.action?.();
    expect(action).toHaveBeenCalledOnce();
  });

  it('disables every clip mutation from a locked track context menu', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, 5_000_000),
    ]);
    const composition = project.compositions.root!;
    const track = composition.tracks[0]!;
    const items = buildClipContextMenu(
      {
        project,
        compositionId: 'root',
        playheadUs: 1_000_000,
        selectedTrackIds: [track.id],
        selectedClip: { track, clip: track.clips[0]! },
      },
      vi.fn(),
      true,
    );
    expect(
      items.filter((item) => item.action && !item.dividerBefore).every((item) => item.disabled),
    ).toBe(true);
  });

  it('exposes copy and cut in clip context menu', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, 5_000_000),
    ]);
    const composition = project.compositions.root!;
    const track = composition.tracks[0]!;
    const items = buildClipContextMenu(
      {
        project,
        compositionId: 'root',
        playheadUs: 1_000_000,
        selectedTrackIds: [track.id],
        selectedClip: { track, clip: track.clips[0]! },
      },
      vi.fn(),
      false,
    );

    const copyItem = items.find((item) => item.label === 'Copy clip');
    const cutItem = items.find((item) => item.label === 'Cut clip');
    expect(copyItem).toBeDefined();
    expect(cutItem).toBeDefined();
    expect(copyItem?.shortcut).toBe('Ctrl+C');
    expect(cutItem?.shortcut).toBe('Ctrl+X');
  });

  it('exposes audio detach only for video clips and disables it on locked tracks', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, 5_000_000),
    ]);
    const track = project.compositions.root!.tracks[0]!;
    const detach = vi.fn();
    const menu = buildClipContextMenu(
      {
        project,
        compositionId: 'root',
        playheadUs: 1_000_000,
        selectedTrackIds: [track.id],
        selectedClip: { track, clip: track.clips[0]! },
      },
      vi.fn(),
      true,
      undefined,
      detach,
    );
    const item = menu.find((entry) => entry.label === 'Detach embedded audio');
    expect(item?.disabled).toBe(true);
    item?.action?.();
    expect(detach).toHaveBeenCalledOnce();
  });

  it('includes paste in empty canvas context menu when onPaste is provided', () => {
    const onPaste = vi.fn();
    const items = buildEmptyCanvasContextMenu(vi.fn(), vi.fn(), onPaste);
    const pasteItem = items.find((item) => item.label === 'Paste at playhead');
    expect(pasteItem).toBeDefined();
    expect(pasteItem?.shortcut).toBe('Ctrl+V');
    pasteItem?.action?.();
    expect(onPaste).toHaveBeenCalledOnce();
  });

  it('registers copy, cut, paste and snapping in TIMELINE_COMMANDS', () => {
    const ids = TIMELINE_COMMANDS.map((c) => c.id);
    expect(ids).toContain('clip.copy');
    expect(ids).toContain('clip.cut');
    expect(ids).toContain('clip.paste');
    expect(ids).toContain('tool.snapping');

    const snapCmd = TIMELINE_COMMANDS.find((c) => c.id === 'tool.snapping');
    expect(snapCmd?.shortcut).toBe('N');
    expect(snapCmd?.group).toBe('tools');
  });
});

describe('EDIT-01-T3 timeline gestures on the shared OPS-01 Undo stack', () => {
  const memoryStorage = () => {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  };
  for (const rate of [
    { num: 24000, den: 1001 },
    { num: 30000, den: 1001 },
    { num: 30, den: 1 },
  ]) {
    const frame = (n: number) => frameStartUs(n, rate);
    const fixture = () => {
      const base = {
        ...emptySpikeProject({ trackCount: 2, durationUs: frame(400), frameRate: rate }),
        id: `edit01-t3-${rate.num}`,
      };
      const withVideo = withClips(base, 'track-0', [
        makeVideoClip('a', 0, frame(30), { assetId: 'asset-intro' }),
        makeVideoClip('b', frame(30), frame(60) - frame(30), {
          assetId: 'asset-product',
          sourceInUs: frame(100),
        }),
        makeVideoClip('c', frame(60), frame(90) - frame(60), {
          assetId: 'asset-outro',
          sourceInUs: frame(200),
        }),
      ]);
      const withMusic = withClips(withVideo, 'track-1', [makeVideoClip('music', 0, frame(90))]);
      const root = withMusic.compositions.root!;
      return {
        ...withMusic,
        compositions: {
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'track-1' ? { ...track, locked: true } : track,
            ),
          },
        },
      };
    };
    const trackClips = (project: SpikeProject) =>
      Object.fromEntries(
        project.compositions.root!.tracks[0]!.clips.map((clip) => [clip.id, clip]),
      );

    it(`records each rational gesture as one shared history step at ${rate.num}/${rate.den}`, () => {
      const storage = memoryStorage();
      const initial = fixture();
      const session = new EditorSession(storage, initial, INITIAL_EDITOR_PROJECT);
      const gestures: TimelineEditGesture[] = [
        { kind: 'roll', trackId: 'track-0', leftClipId: 'a', rightClipId: 'b', frameIndex: 35 },
        { kind: 'rippleTrim', trackId: 'track-0', clipId: 'c', edge: 'end', frameIndex: 80 },
        { kind: 'slip', trackId: 'track-0', clipId: 'c', deltaFrames: 3 },
        { kind: 'slide', trackId: 'track-0', clipId: 'b', deltaFrames: -2 },
        { kind: 'speed', trackId: 'track-0', clipId: 'c', playbackRate: 2 },
        {
          kind: 'freeze',
          trackId: 'track-0',
          clipId: 'b',
          frameIndex: 40,
          holdFrames: 4,
          freezeClipId: 'hold',
          rightClipId: 'b-tail',
        },
      ];
      const states: SpikeProject[] = [session.timelineProject];
      const revisions = [session.projectRevisionId];
      for (const gesture of gestures) {
        const expected = compileTimelineEditGesture(session.timelineProject, 'root', gesture);
        const next = dispatchTimelineEditGesture(
          session,
          'root',
          gesture,
          session.projectRevisionId,
        );
        expect(next).toBe(session.timelineProject);
        const tip = session.historyEntries.at(-1)!;
        expect(tip).toMatchObject({
          source: 'timeline',
          label: expected.label,
          commandCount: expected.commands.length,
          direction: 'current',
        });
        expect(session.projectRevisionId).not.toBe(revisions.at(-1));
        states.push(next);
        revisions.push(session.projectRevisionId);
        for (const clip of next.compositions.root!.tracks[0]!.clips) {
          for (const edge of [clip.startUs, clip.startUs + clip.durationUs]) {
            expect(frameStartUs(frameIndexAtUs(edge, rate), rate), `${clip.id}`).toBe(edge);
          }
        }
        expect(next.compositions.root!.tracks[1]).toEqual(initial.compositions.root!.tracks[1]);
      }
      expect(session.historyEntries.map(({ label }) => label)).toEqual([
        'Document',
        'Roll edit',
        'Ripple trim',
        'Slip edit',
        'Slide edit',
        'Change speed',
        'Freeze frame',
      ]);
      expect(trackClips(session.timelineProject)).toMatchObject({
        a: { durationUs: frame(33) },
        hold: { startUs: frame(40), durationUs: frame(44) - frame(40), playbackRate: 0 },
      });

      const reopened = new EditorSession(storage, initial, INITIAL_EDITOR_PROJECT);
      expect(reopened.timelineProject).toEqual(session.timelineProject);

      for (let index = gestures.length - 1; index >= 0; index--) {
        session.undo();
        expect(session.timelineProject).toEqual(states[index]);
      }
      expect(session.timelineProject).toEqual(states[0]);
      expect(session.canUndo).toBe(false);
      for (let index = 1; index <= gestures.length; index++) {
        session.redo();
        expect(session.timelineProject).toEqual(states[index]);
      }
    });

    it(`refuses the same roll atomically when its asset records are missing at ${rate.num}/${rate.den}`, () => {
      const session = new EditorSession(memoryStorage(), fixture(), {
        ...INITIAL_EDITOR_PROJECT,
        assets: {},
      });
      const before = session.timelineProject;
      const history = session.historyEntries;
      const revision = session.projectRevisionId;
      expect(() =>
        dispatchTimelineEditGesture(
          session,
          'root',
          { kind: 'roll', trackId: 'track-0', leftClipId: 'a', rightClipId: 'b', frameIndex: 35 },
          revision,
        ),
      ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));
      expect(session.timelineProject).toBe(before);
      expect(session.historyEntries).toEqual(history);
      expect(session.projectRevisionId).toBe(revision);
    });

    it(`refuses stale, locked and off-grid gestures without touching the stack at ${rate.num}/${rate.den}`, () => {
      const session = new EditorSession(memoryStorage(), fixture(), INITIAL_EDITOR_PROJECT);
      const before = session.timelineProject;
      const history = session.historyEntries;
      const revision = session.projectRevisionId;
      expect(() =>
        dispatchTimelineEditGesture(
          session,
          'root',
          { kind: 'slip', trackId: 'track-0', clipId: 'b', deltaFrames: 1 },
          `${revision}-stale`,
        ),
      ).toThrow(TimelineGestureConflictError);
      expect(() =>
        dispatchTimelineEditGesture(session, 'root', {
          kind: 'rippleTrim',
          trackId: 'track-1',
          clipId: 'music',
          edge: 'end',
          frameIndex: 50,
        }),
      ).toThrow(/locked/);
      expect(() =>
        dispatchTimelineEditGesture(session, 'root', {
          kind: 'roll',
          trackId: 'track-0',
          leftClipId: 'a',
          rightClipId: 'c',
          frameIndex: 40,
        }),
      ).toThrow(/adjacent/);
      expect(session.timelineProject).toBe(before);
      expect(session.historyEntries).toEqual(history);
      expect(session.projectRevisionId).toBe(revision);
    });

    it(`deletes a marquee selection as one undoable step at ${rate.num}/${rate.den}`, () => {
      const initial = fixture();
      const session = new EditorSession(memoryStorage(), initial, INITIAL_EDITOR_PROJECT);
      const opened = session.timelineProject;
      const composition = session.timelineProject.compositions.root!;
      const marquee = { startUs: frame(45), endUs: frame(31), trackIds: ['track-0'] };
      expect(marqueeSelectClipIds(composition, marquee)).toEqual(['b']);
      const wide = { startUs: frame(29), endUs: frame(61), trackIds: ['track-0', 'track-1'] };
      expect(marqueeSelectClipIds(composition, wide)).toEqual(['a', 'b', 'c', 'music']);
      expect(marqueeSelectClipIds(composition, marquee, ['a'], 'add')).toEqual(['a', 'b']);
      expect(marqueeSelectClipIds(composition, wide, ['b', 'x'], 'toggle')).toEqual([
        'x',
        'a',
        'c',
        'music',
      ]);
      const lockedPlan = buildTimelineDeletePlan({
        composition,
        selectedIds: marqueeSelectClipIds(composition, wide),
      });
      expect(lockedPlan.ok).toBe(false);
      const plan = buildTimelineDeletePlan({
        composition,
        selectedIds: marqueeSelectClipIds(composition, { ...wide, trackIds: ['track-0'] }),
      });
      if (!plan.ok) throw new Error(plan.reason);
      session.dispatchTimeline(plan.transaction);
      expect(session.timelineProject.compositions.root!.tracks[0]!.clips).toEqual([]);
      expect(session.historyEntries).toHaveLength(2);
      session.undo();
      expect(session.timelineProject).toEqual(opened);
    });
  }
});

describe('occurrence-specific mask bounds', () => {
  it.each(['slip', 'rippleTrim'] as const)(
    'caps %s against the shorter playable source',
    (kind) => {
      const project = withClips(
        emptySpikeProject({
          trackCount: 1,
          durationUs: 15_000_000,
          frameRate: { num: 30, den: 1 },
        }),
        'track-0',
        [makeVideoClip('subject', 0, 2_000_000, { assetId: 'original', sourceInUs: 0 })],
      );
      const video = (id: string, durationUs: number): AssetRecordV1 => ({
        id,
        kind: 'video',
        displayName: id,
        descriptor: { mimeType: 'video/mp4', durationUs },
      });
      const assets = { original: video('original', 12_000_000), mask: video('mask', 3_000_000) };
      const target = { trackId: 'track-0', clipId: 'subject' };
      const transaction = compileTimelineEditGesture(
        project,
        'root',
        kind === 'slip'
          ? { ...target, kind, deltaFrames: 150 }
          : { ...target, kind, edge: 'end', frameIndex: 150 },
        assets,
        { pluginData: { 'joy.videoMaskSource': { subject: 'mask' } } },
      );
      const result = applyTransaction(project, transaction, assets);
      expect(result.project.compositions.root!.tracks[0]!.clips[0]).toMatchObject(
        kind === 'slip'
          ? { sourceInUs: 1_000_000, durationUs: 2_000_000 }
          : { sourceInUs: 0, durationUs: 3_000_000 },
      );
      expect(applyRecordedTransaction(result.project, result.record, 'undo')).toEqual(project);
    },
  );

  it.each([
    { id: 'unresolved-import-marked', originalIdentity: { state: 'unresolved-import' } as const },
    { id: 'unresolved-import-fixture' },
  ])('refuses Slip before compiling from unverified media $id', (identity) => {
    const clip = makeVideoClip('subject', 0, 2_000_000, {
      assetId: identity.id,
      sourceInUs: 1_000_000,
    });
    const project = withClips(
      emptySpikeProject({
        trackCount: 1,
        durationUs: 15_000_000,
        frameRate: { num: 30, den: 1 },
      }),
      'track-0',
      [clip],
    );
    const asset: AssetRecordV1 = {
      ...identity,
      kind: 'video',
      displayName: 'Unresolved original',
      descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 },
    };
    const assets = { [asset.id]: asset };
    const gesture = { kind: 'slip' as const, trackId: 'track-0', clipId: clip.id, deltaFrames: 5 };
    const error = expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' });
    expect(() => compileTimelineEditGesture(project, 'root', gesture, assets)).toThrow(error);

    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    const session = new EditorSession(storage, project, { ...INITIAL_EDITOR_PROJECT, assets });
    session.dispatchTimeline({
      label: 'Seed a redo branch',
      commands: [
        {
          type: 'timeline.setTrackLocked',
          payload: { compositionId: 'root', trackId: 'track-0', locked: true },
        },
      ],
    });
    session.undo();
    const revision = session.projectRevisionId;
    const history = session.historyEntries;
    const timeline = session.timelineProject;
    const write = vi.spyOn(storage, 'setItem');
    expect(() => dispatchTimelineEditGesture(session, 'root', gesture, revision)).toThrow(error);
    expect(session.timelineProject).toBe(timeline);
    expect(session.projectRevisionId).toBe(revision);
    expect(session.historyEntries).toEqual(history);
    expect(session.canRedo).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });
});

describe('duration-aware speed gestures', () => {
  it.each([
    { label: 'missing duration', durationUs: undefined, expectedFrame: 59 },
    { label: 'known ample duration', durationUs: 3_000_000, expectedFrame: 60 },
  ] as const)(
    'compiles half-speed against $label and preserves exact undo',
    ({ durationUs, expectedFrame }) => {
      const rate = { num: 30, den: 1 };
      const frame = (index: number) => frameStartUs(index, rate);
      const base = withClips(
        emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 }),
        'track-0',
        [makeVideoClip('clip-a', frame(0), frame(30), { assetId: 'source', sourceInUs: 0 })],
      );
      const project = {
        ...base,
        compositions: {
          ...base.compositions,
          root: { ...base.compositions.root!, frameRate: rate },
        },
      };
      const source: AssetRecordV1 = {
        id: 'source',
        kind: 'video',
        displayName: 'Source',
        descriptor: { mimeType: 'video/mp4', ...(durationUs === undefined ? {} : { durationUs }) },
      };
      const assets = { source };
      const transaction = compileTimelineEditGesture(
        project,
        'root',
        {
          kind: 'speed',
          trackId: 'track-0',
          clipId: 'clip-a',
          playbackRate: 0.5,
        },
        assets,
      );
      expect(transaction.commands).toContainEqual({
        type: 'timeline.trimClipEnd',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clipId: 'clip-a',
          newEndUs: frame(expectedFrame),
        },
      });
      const result = applyTransaction(project, transaction, assets);
      expect(result.project.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
        id: 'clip-a',
        startUs: frame(0),
        durationUs: frame(expectedFrame),
        sourceInUs: 0,
        playbackRate: 0.5,
      });
      expect(applyRecordedTransaction(result.project, result.record, 'undo')).toEqual(project);
    },
  );
});
