import { describe, expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import { applyCommand } from './commands.js';
import { applyRecordedTransaction, applyTransaction } from './history.js';

const fixture = () => ({
  ...withClips(emptySpikeProject(), 'track-0', [makeVideoClip('live', 0, SECOND_US)]),
  linkGroups: [
    { id: 'g', compositionId: 'root', clipIds: ['live', 'stale'], note: { keep: true } },
  ],
});

describe('synthetic link member lifecycle', () => {
  it('blocks stale ID reuse by insert, duplicate and split while preserving the old metadata', () => {
    const project = fixture();
    const before = JSON.stringify(project);
    const target = { compositionId: 'root', trackId: 'track-0' };
    expect(() =>
      applyCommand(project, {
        type: 'timeline.insertClip',
        payload: {
          ...target,
          clip: makeVideoClip('stale', SECOND_US, SECOND_US),
        },
      }),
    ).toThrow(/acquire or lose/);
    expect(() =>
      applyCommand(project, {
        type: 'timeline.duplicateClip',
        payload: {
          ...target,
          clipId: 'live',
          newClipId: 'stale',
          newStartUs: SECOND_US,
        },
      }),
    ).toThrow(/acquire or lose/);
    expect(() =>
      applyCommand(project, {
        type: 'timeline.splitClip',
        payload: {
          ...target,
          clipId: 'live',
          newClipId: 'stale',
          atUs: SECOND_US / 2,
        },
      }),
    ).toThrow(/acquire or lose/);
    expect(JSON.stringify(project)).toBe(before);
  });

  it('scopes reservations to their composition', () => {
    const project = fixture();
    const other = {
      ...project.compositions.root!,
      id: 'other',
      tracks: project.compositions.root!.tracks.map((track) => ({ ...track, clips: [] })),
    };
    const input = { ...project, compositions: { ...project.compositions, other } };
    const result = applyCommand(input, {
      type: 'timeline.insertClip',
      payload: {
        compositionId: 'other',
        trackId: 'track-0',
        clip: makeVideoClip('stale', 0, SECOND_US),
      },
    }).project;
    expect(result.linkGroups).toEqual(input.linkGroups);
    expect(result.compositions.other!.tracks[0]!.clips[0]!.id).toBe('stale');
  });

  it('rejects replacing a linked clip with the same ID through a track snapshot', () => {
    const project = fixture();
    expect(() =>
      applyCommand(project, {
        type: 'timeline.restoreTrackClips',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clips: [makeVideoClip('live', 0, SECOND_US, { assetId: 'replacement' })],
        },
      }),
    ).toThrow(/acquire or lose/);
  });

  it('refuses ambiguous linked clip IDs and preserves group metadata on removal', () => {
    const project = fixture();
    const duplicate = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...project.compositions.root!,
          tracks: project.compositions.root!.tracks.map((track, index) =>
            index === 1 ? { ...track, clips: [makeVideoClip('live', 0, SECOND_US)] } : track,
          ),
        },
      },
    };
    const remove = {
      type: 'timeline.removeClip' as const,
      payload: {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: 'live',
      },
    };
    expect(() => applyCommand(duplicate, remove)).toThrow(/provenance/);
    expect(() => applyCommand(project, remove)).toThrow(/provenance/);
    expect(project.linkGroups[0]!.note).toEqual({ keep: true });
  });

  it('rejects undo when restoring an unrelated clip would activate a stale member', () => {
    const base = withClips(emptySpikeProject(), 'track-0', [makeVideoClip('old', 0, SECOND_US)]);
    const removal = applyTransaction(base, {
      label: 'Remove',
      commands: [
        {
          type: 'timeline.removeClip',
          payload: { compositionId: 'root', trackId: 'track-0', clipId: 'old' },
        },
      ],
    });
    const changed = {
      ...removal.project,
      linkGroups: [{ id: 'g', compositionId: 'root', clipIds: ['old', 'missing'] }],
    };
    expect(() => applyRecordedTransaction(changed, removal.record, 'undo')).toThrow(
      /acquire or lose/,
    );
    expect(changed.linkGroups[0]!.clipIds).toEqual(['old', 'missing']);
  });

  it('fails closed on a legacy undo record for a dissolved group', () => {
    const project = withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('peer', 0, SECOND_US),
    ]);
    expect(() =>
      applyCommand(project, {
        type: 'timeline.insertClip',
        payload: {
          compositionId: 'root',
          trackId: 'track-1',
          clip: makeVideoClip('old', 0, SECOND_US),
          restoreLinkGroup: {
            index: 0,
            group: { id: 'g', compositionId: 'root', clipIds: ['old', 'peer'] },
          },
        },
      }),
    ).toThrow(/provenance/);
  });
});
