import { describe, expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import { applyCommand, type SpikeCommand } from './commands.js';
import { applyRecordedTransaction, applyTransaction } from './history.js';

const target = { compositionId: 'root', trackId: 'track-0', clipId: 'live' };
const fixture = () => ({
  ...withClips(
    withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('live', 0, SECOND_US),
      makeVideoClip('free', 3 * SECOND_US, SECOND_US),
    ]),
    'track-1',
    [makeVideoClip('peer', 0, SECOND_US)],
  ),
  linkGroups: [
    { id: 'g', compositionId: 'root', clipIds: ['live', 'peer', 'missing'] },
    { id: 'other', compositionId: 'root', clipIds: ['other-a', 'other-b'] },
  ],
});

describe('synthetic linked member mutation protection', () => {
  const commands: SpikeCommand[] = [
    { type: 'timeline.moveClip', payload: { ...target, newStartUs: SECOND_US } },
    {
      type: 'timeline.moveElement',
      payload: {
        compositionId: 'root',
        sourceTrackId: 'track-0',
        targetTrackId: 'track-1',
        clipId: 'live',
        newStartUs: SECOND_US,
      },
    },
    {
      type: 'timeline.moveElements',
      payload: {
        compositionId: 'root',
        moves: [
          {
            compositionId: 'root',
            sourceTrackId: 'track-0',
            targetTrackId: 'track-1',
            clipId: 'live',
            newStartUs: SECOND_US,
          },
        ],
      },
    },
    { type: 'timeline.trimClipStart', payload: { ...target, newStartUs: SECOND_US / 4 } },
    { type: 'timeline.trimClipEnd', payload: { ...target, newEndUs: SECOND_US / 2 } },
    { type: 'timeline.splitClip', payload: { ...target, atUs: SECOND_US / 2, newClipId: 'right' } },
    { type: 'timeline.setClipRate', payload: { ...target, playbackRate: 2 } },
    { type: 'timeline.setClipAsset', payload: { ...target, assetId: 'replacement' } },
    { type: 'timeline.toggleClipReverse', payload: target },
    {
      type: 'timeline.setTimeRemap',
      payload: {
        ...target,
        timeRemap: {
          version: 2,
          direction: 'forward',
          keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' }],
        },
      },
    },
    {
      type: 'timeline.freezeFrame',
      payload: {
        ...target,
        atUs: SECOND_US / 2,
        holdUs: SECOND_US / 4,
        freezeClipId: 'hold',
        rightClipId: 'right',
      },
    },
  ];

  for (const command of commands) {
    it(`rejects ${command.type} without changing the input`, () => {
      const project = fixture();
      const before = structuredClone(project);
      expect(() => applyCommand(project, command)).toThrow(/link group member/);
      expect(project).toEqual(before);
    });
  }

  it('rejects moving a member to another track even when its clip data is unchanged', () => {
    const project = fixture();
    const emptyTarget = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...project.compositions.root!,
          tracks: [
            ...project.compositions.root!.tracks,
            { id: 'track-2', kind: 'video' as const, order: 2, enabled: true, clips: [] },
          ],
        },
      },
    };
    expect(() =>
      applyCommand(emptyTarget, {
        type: 'timeline.moveElement',
        payload: {
          compositionId: 'root',
          sourceTrackId: 'track-0',
          targetTrackId: 'track-2',
          clipId: 'live',
          newStartUs: 0,
        },
      }),
    ).toThrow(/link group member/);
  });

  it('rejects an indirect ripple of a member caused by freezing an unrelated clip', () => {
    const project = {
      ...withClips(emptySpikeProject(), 'track-0', [
        makeVideoClip('free', 0, SECOND_US),
        makeVideoClip('live', 2 * SECOND_US, SECOND_US),
      ]),
      linkGroups: [{ id: 'g', compositionId: 'root', clipIds: ['live', 'missing'] }],
    };
    expect(() =>
      applyCommand(project, {
        type: 'timeline.freezeFrame',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clipId: 'free',
          atUs: SECOND_US / 2,
          holdUs: SECOND_US / 4,
          freezeClipId: 'hold',
          rightClipId: 'right',
        },
      }),
    ).toThrow(/link group member/);
  });

  it('permits unrelated edits and no-ops while preserving unrelated groups', () => {
    const project = fixture();
    const moved = applyCommand(project, {
      type: 'timeline.moveClip',
      payload: {
        ...target,
        clipId: 'free',
        newStartUs: 4 * SECOND_US,
      },
    }).project;
    expect(moved.linkGroups).toEqual(project.linkGroups);
    expect(
      applyCommand(project, {
        type: 'timeline.moveClip',
        payload: {
          ...target,
          newStartUs: 0,
        },
      }).project,
    ).toEqual(project);
  });

  it('does not enable moving a whole group even in a single command', () => {
    const project = fixture();
    expect(() =>
      applyCommand(project, {
        type: 'timeline.moveElements',
        payload: {
          compositionId: 'root',
          moves: [
            {
              compositionId: 'root',
              sourceTrackId: 'track-0',
              targetTrackId: 'track-0',
              clipId: 'live',
              newStartUs: SECOND_US,
            },
            {
              compositionId: 'root',
              sourceTrackId: 'track-1',
              targetTrackId: 'track-1',
              clipId: 'peer',
              newStartUs: SECOND_US,
            },
          ],
        },
      }),
    ).toThrow(/link group member/);
  });

  it('rejects joining a linked member to a continuous unlinked clip', () => {
    const base = fixture();
    const project = withClips(base, 'track-0', [
      makeVideoClip('live', 0, SECOND_US),
      makeVideoClip('tail', SECOND_US, SECOND_US, {
        assetId: 'asset-live',
        sourceInUs: 6 * SECOND_US,
      }),
    ]);
    expect(() =>
      applyCommand(project, {
        type: 'timeline.joinClips',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          firstClipId: 'live',
          secondClipId: 'tail',
        },
      }),
    ).toThrow(/link group member/);
  });

  it('blocks removal from either live group while preserving both', () => {
    const base = fixture();
    const project = {
      ...base,
      linkGroups: [
        base.linkGroups[0]!,
        { id: 'other', compositionId: 'root', clipIds: ['free', 'other-a', 'other-b'] },
      ],
    };
    expect(() =>
      applyTransaction(project, {
        label: 'Remove other',
        commands: [{ type: 'timeline.removeClip', payload: { ...target, clipId: 'free' } }],
      }),
    ).toThrow(/provenance/);
    expect(project.linkGroups![1]!.clipIds).toEqual(['free', 'other-a', 'other-b']);
  });

  it('permits restoring an unrelated snapshot and reordering tracks', () => {
    const project = fixture();
    const originalClips = project.compositions.root!.tracks[0]!.clips;
    const changed = applyCommand(project, {
      type: 'timeline.moveClip',
      payload: {
        ...target,
        clipId: 'free',
        newStartUs: 4 * SECOND_US,
      },
    }).project;
    expect(
      applyCommand(changed, {
        type: 'timeline.restoreTrackClips',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clips: originalClips,
        },
      }).project,
    ).toEqual(project);
    expect(
      applyCommand(project, {
        type: 'timeline.reorderTrack',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          newOrder: 1,
        },
      }).project.linkGroups,
    ).toEqual(project.linkGroups);
  });

  it('refuses member removal until restoration has trusted provenance', () => {
    const project = fixture();
    const before = structuredClone(project);
    expect(() =>
      applyTransaction(project, {
        label: 'Remove',
        commands: [{ type: 'timeline.removeClip', payload: target }],
      }),
    ).toThrow(/provenance/);
    expect(() =>
      applyCommand(project, {
        type: 'timeline.removeClip',
        payload: {
          compositionId: 'root',
          trackId: 'track-1',
          clipId: 'peer',
        },
      }),
    ).toThrow(/provenance/);
    expect(project).toEqual(before);
  });

  it('keeps legacy projects and serialized undo without link groups working', () => {
    const project = withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('live', 0, SECOND_US),
    ]);
    const edited = applyTransaction(project, {
      label: 'Move',
      commands: [{ type: 'timeline.moveClip', payload: { ...target, newStartUs: SECOND_US } }],
    });
    const record = JSON.parse(JSON.stringify(edited.record)) as typeof edited.record;
    expect(applyRecordedTransaction(edited.project, record, 'undo')).toEqual(project);
  });
});
