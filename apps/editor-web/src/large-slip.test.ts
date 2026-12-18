import type { CommandTransaction, SpikeCommand } from '@joy-media/commands';
import { type AssetRecordV1 } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { expect, it, vi } from 'vitest';
import {
  compileTimelineEditGesture,
  dispatchTimelineEditGesture,
} from './commands/timeline-commands.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import { updateUniversalTimelineForTransaction } from './universal-placement.js';

const target = { compositionId: 'root', trackId: 'track-0', clipId: 'drone' };
const clip = makeVideoClip(target.clipId, 2_000_000, 1_000_000, {
  assetId: 'drone-source',
  sourceInUs: 0,
});
const frameRate = { num: 30, den: 1 };

function video(id: string, durationUs: number): AssetRecordV1 {
  return {
    id,
    kind: 'video',
    displayName: id,
    sha256: 'a'.repeat(64),
    bytes: 42,
    descriptor: { mimeType: 'video/mp4', durationUs },
  };
}

function fixture() {
  const timeline = withClips(
    emptySpikeProject({ trackCount: 1, durationUs: 9_000_000, frameRate }),
    target.trackId,
    [
      makeVideoClip('left', 1_000_000, 1_000_000),
      clip,
      makeVideoClip('right', 3_000_000, 1_000_000),
    ],
  );
  const { root } = INITIAL_EDITOR_PROJECT.compositions;
  const visual = {
    ...INITIAL_EDITOR_PROJECT,
    assets: { [clip.assetId]: video(clip.assetId, 12_000_000), mask: video('mask', 5_000_000) },
    pluginData: { 'joy.videoMaskSource': { [clip.id]: 'mask' } },
    compositions: {
      ...INITIAL_EDITOR_PROJECT.compositions,
      root: {
        ...root!,
        tracks: [
          ...root!.tracks,
          {
            id: target.trackId,
            kind: 'video' as const,
            name: 'Video',
            order: 0,
            enabled: true,
            locked: false,
            clips: [clip],
          },
        ],
      },
    },
    universalTimeline: {
      schemaVersion: 1 as const,
      items: [
        {
          ...target,
          id: clip.id,
          elementKind: 'video' as const,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          source: { kind: 'asset' as const, id: clip.assetId },
          withinTrackOrder: 0,
        },
      ],
    },
  };
  const journal = new Map<string, string>();
  const storage = {
    getItem: (key: string) => journal.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => void journal.set(key, value)),
  };
  const session = new EditorSession(storage, timeline, visual);
  function dispatch(transaction: CommandTransaction) {
    const prepared = prepareTimelinePresentation(
      session.visualProject,
      audioStateFromProject(session.visualProject),
      session.timelineProject,
      transaction,
    );
    session.dispatchCompound(transaction.label, {
      timeline: transaction,
      document: prepared.project,
    });
    return session.timelineProject;
  }
  function slip(deltaFrames: number) {
    return dispatchTimelineEditGesture(
      {
        timelineProject: session.timelineProject,
        visualProject: session.visualProject,
        projectRevisionId: session.projectRevisionId,
        dispatchTimeline: dispatch,
      },
      'root',
      { kind: 'slip', trackId: target.trackId, clipId: clip.id, deltaFrames },
      session.projectRevisionId,
    );
  }
  return { session, visual, timeline, storage, dispatch, slip };
}

it('slips beyond one clip length on a masked source without crossing either neighbour', () => {
  const { session, storage, slip, visual, timeline } = fixture();
  const original = session.visualProject;
  const before = session.timelineProject;
  const beforeClips = before.compositions.root!.tracks[0]!.clips;
  const assertSource = (sourceInUs: number) => {
    const after = session.timelineProject.compositions.root!.tracks[0]!.clips;
    expect(after).toEqual([beforeClips[0], { ...clip, sourceInUs }, beforeClips[2]]);
    expect(session.visualProject.universalTimeline?.items[0]).toMatchObject({
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      sourceInUs,
    });
    expect(
      session.visualProject.compositions.root!.tracks.find((track) => track.id === target.trackId)
        ?.clips,
    ).toEqual([{ ...clip, sourceInUs }]);
  };
  slip(300);
  assertSource(4_000_000);
  const ahead = session.visualProject;
  const shifted = session.timelineProject;
  expect(session.historyEntries.at(-1)).toMatchObject({ label: 'Slip edit', commandCount: 1 });
  slip(-300);
  assertSource(0);
  session.undo();
  expect(session.visualProject).toEqual(ahead);
  expect(session.timelineProject).toEqual(shifted);
  session.undo();
  expect(session.visualProject).toEqual(original);
  expect(session.timelineProject).toEqual(before);
  session.redo();
  assertSource(4_000_000);
  const reopened = new EditorSession(storage, timeline, visual);
  expect(reopened.timelineProject).toEqual(session.timelineProject);
  expect(reopened.visualProject).toEqual(session.visualProject);
});

it('refuses a large slip with an offline mask before changing revision, journal, or Redo', () => {
  const { session, storage, slip } = fixture();
  slip(300);
  session.undo();
  session.setTrimMissingAssets(new Set(['mask']));
  const before = session.timelineProject;
  const visual = session.visualProject;
  const revision = session.projectRevisionId;
  const history = session.historyEntries;
  storage.setItem.mockClear();

  expect(() => slip(300)).toThrow(
    expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
  );
  expect(session.timelineProject).toBe(before);
  expect(session.visualProject).toBe(visual);
  expect(session.projectRevisionId).toBe(revision);
  expect(session.historyEntries).toEqual(history);
  expect(session.canRedo).toBe(true);
  expect(storage.setItem).not.toHaveBeenCalled();
});

it('projects Slip in a mixed transaction and refuses disagreement between paired placements', () => {
  const { session } = fixture();
  const visual = session.visualProject;
  const timeline = session.timelineProject;
  const moveStartUs = 4_000_000;
  const move: SpikeCommand = {
    type: 'timeline.moveClip',
    payload: { ...target, newStartUs: moveStartUs },
  };
  const slip = {
    type: 'timeline.slipClip',
    payload: {
      ...target,
      before: clip,
      newSourceInUs: 2_000_000,
      source: { kind: 'video', durationUs: 12_000_000, sha256: 'a'.repeat(64), bytes: 42 },
    },
  } satisfies SpikeCommand;
  // Projector entry supports multiple commands independently of the editor's one-command loop.
  const projected = updateUniversalTimelineForTransaction(
    visual,
    {
      label: 'Rename then slip',
      commands: [
        {
          type: 'timeline.renameTrack',
          payload: { compositionId: 'root', trackId: target.trackId, newName: 'Renamed' },
        },
        slip,
      ],
    },
    timeline,
  );
  expect(projected.universalTimeline?.items[0]).toMatchObject({
    startUs: clip.startUs,
    sourceInUs: 2_000_000,
  });
  expect(
    projected.compositions.root!.tracks.find((track) => track.id === target.trackId),
  ).toMatchObject({
    name: 'Renamed',
    clips: [{ ...clip, sourceInUs: 2_000_000 }],
  });
  expect(() =>
    updateUniversalTimelineForTransaction(
      visual,
      {
        label: 'Move then slip against an out-of-date creative row',
        commands: [
          move,
          { ...slip, payload: { ...slip.payload, before: { ...clip, startUs: moveStartUs } } },
        ],
      },
      timeline,
    ),
  ).toThrow(/saved timeline source/);
});

it('refuses a stale captured source even if the new same-ID file covers the requested interval', () => {
  const { visual, timeline } = fixture();
  const prepared = compileTimelineEditGesture(
    timeline,
    'root',
    { kind: 'slip', trackId: target.trackId, clipId: clip.id, deltaFrames: 100 },
    visual.assets,
    visual,
  );
  const changed = {
    ...visual,
    assets: {
      ...visual.assets,
      [clip.assetId]: { ...visual.assets[clip.assetId]!, sha256: 'b'.repeat(64) },
    },
  };
  const session = new EditorSession({ getItem: () => null, setItem: vi.fn() }, timeline, changed);
  expect(() => session.dispatchTimeline(prepared)).toThrow(
    expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
  );
  expect(session.canUndo).toBe(false);
});
