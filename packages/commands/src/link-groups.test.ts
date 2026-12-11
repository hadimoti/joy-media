import { describe, expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import { applyRecordedTransaction, applyTransaction } from './history.js';
import { applyCommand, validateCommandEnvelope } from './commands.js';

describe('link group metadata in timeline history', () => {
  it('preserves explicit membership across serialization, duplication, undo, and redo', () => {
    const base = withClips(
      withClips(emptySpikeProject(), 'track-0', [
        makeVideoClip('video', 0, SECOND_US, { assetId: 'shared' }),
        makeVideoClip('unrelated', SECOND_US, SECOND_US, { assetId: 'shared' }),
      ]),
      'track-1',
      [makeVideoClip('audio', 0, SECOND_US, { assetId: 'shared' })],
    );
    const initial = {
      ...base,
      linkGroups: [{ id: 'group-1', compositionId: 'root', clipIds: ['video', 'audio'] }],
    };
    const applied = applyTransaction(initial, {
      label: 'Duplicate',
      commands: [
        {
          type: 'timeline.duplicateClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'video',
            newClipId: 'copy',
            newStartUs: 2 * SECOND_US,
          },
        },
      ],
    });
    const saved = JSON.parse(JSON.stringify(applied.project)) as typeof applied.project;
    const record = JSON.parse(JSON.stringify(applied.record)) as typeof applied.record;
    expect(saved.linkGroups).toEqual(initial.linkGroups);
    expect(saved.linkGroups![0]!.clipIds).not.toContain('copy');
    expect(saved.linkGroups![0]!.clipIds).not.toContain('unrelated');
    const undone = applyRecordedTransaction(saved, record, 'undo');
    expect(undone).toEqual(initial);
    expect(applyRecordedTransaction(undone, record, 'redo')).toEqual(saved);
  });

  it('blocks removing a member while trusted restoration is unavailable', () => {
    const initial = {
      ...withClips(emptySpikeProject(), 'track-0', [
        makeVideoClip('video', 0, SECOND_US),
        makeVideoClip('unrelated', SECOND_US, SECOND_US),
      ]),
      linkGroups: [
        {
          id: 'other',
          compositionId: 'root',
          clipIds: ['unrelated', 'other-clip'],
          label: 'untouched',
        },
        { id: 'g', compositionId: 'root', clipIds: ['audio', 'video', 'third'], label: 'keep' },
        { id: 'elsewhere', compositionId: 'other-composition', clipIds: ['video', 'else'] },
      ],
    };
    expect(() =>
      applyTransaction(initial, {
        label: 'Remove',
        commands: [
          {
            type: 'timeline.removeClip',
            payload: { compositionId: 'root', trackId: 'track-0', clipId: 'video' },
          },
        ],
      }),
    ).toThrow(/provenance/);
    expect(initial.linkGroups[1]!.clipIds).toEqual(['audio', 'video', 'third']);
  });

  it('refuses to discard a two-member group on removal', () => {
    const initial = {
      ...withClips(emptySpikeProject(), 'track-0', [makeVideoClip('video', 0, SECOND_US)]),
      linkGroups: [
        { id: 'before', compositionId: 'root', clipIds: ['a', 'b'] },
        { id: 'g', compositionId: 'root', clipIds: ['video', 'audio'] },
        { id: 'after', compositionId: 'root', clipIds: ['c', 'd'] },
      ],
    };
    expect(() =>
      applyTransaction(initial, {
        label: 'Remove',
        commands: [
          {
            type: 'timeline.removeClip',
            payload: { compositionId: 'root', trackId: 'track-0', clipId: 'video' },
          },
        ],
      }),
    ).toThrow(/provenance/);
    expect(initial.linkGroups).toHaveLength(3);
  });

  it('does not change groups when an unrelated clip is removed or restored', () => {
    const initial = {
      ...withClips(emptySpikeProject(), 'track-0', [makeVideoClip('unrelated', 0, SECOND_US)]),
      linkGroups: [{ id: 'g', compositionId: 'root', clipIds: ['a', 'b'] }],
    };
    const removed = applyTransaction(initial, {
      label: 'Remove',
      commands: [
        {
          type: 'timeline.removeClip',
          payload: { compositionId: 'root', trackId: 'track-0', clipId: 'unrelated' },
        },
      ],
    });
    expect(removed.project.linkGroups).toBe(initial.linkGroups);
    expect(applyRecordedTransaction(removed.project, removed.record, 'undo')).toEqual(initial);
  });

  it('rejects fabricated restore snapshots even when the remaining group matches', () => {
    const initial = {
      ...withClips(emptySpikeProject(), 'track-0', [makeVideoClip('video', 0, SECOND_US)]),
      linkGroups: [{ id: 'g', compositionId: 'root', clipIds: ['video', 'audio', 'third'] }],
    };
    const reduced = {
      ...withClips(initial, 'track-0', []),
      linkGroups: [{ id: 'g', compositionId: 'root', clipIds: ['audio', 'third'] }],
    };
    const command = {
      type: 'timeline.insertClip' as const,
      payload: {
        compositionId: 'root',
        trackId: 'track-0',
        clip: initial.compositions.root!.tracks[0]!.clips[0]!,
        restoreLinkGroup: { index: 0, group: initial.linkGroups[0]! },
      },
    };
    const envelope = {
      projectId: 'project',
      expectedRevision: 'r1',
      requestId: 'restore',
      actor: { type: 'human' as const, id: 'test' },
      command,
    };
    expect(() => validateCommandEnvelope(envelope)).toThrow(/provenance/);
    expect(() => applyCommand(reduced, command)).toThrow(/provenance/);
    expect(() => applyTransaction(reduced, { label: 'Restore', commands: [command] })).toThrow(
      /provenance/,
    );
    const record = JSON.parse(JSON.stringify({ commands: [command], inverses: [command] }));
    expect(() => applyRecordedTransaction(reduced, record, 'undo')).toThrow(/provenance/);
    expect(() => applyRecordedTransaction(reduced, record, 'redo')).toThrow(/provenance/);
    expect(reduced.linkGroups[0]!.clipIds).toEqual(['audio', 'third']);
  });

  it('rejects a transaction that would discard a group after removing multiple members', () => {
    const initial = {
      ...withClips(emptySpikeProject(), 'track-0', [
        makeVideoClip('a', 0, SECOND_US),
        makeVideoClip('b', SECOND_US, SECOND_US),
        makeVideoClip('c', 2 * SECOND_US, SECOND_US),
      ]),
      linkGroups: [{ id: 'g', compositionId: 'root', clipIds: ['a', 'b', 'c'] }],
    };
    expect(() =>
      applyTransaction(initial, {
        label: 'Remove two',
        commands: [
          {
            type: 'timeline.removeClip',
            payload: { compositionId: 'root', trackId: 'track-0', clipId: 'a' },
          },
          {
            type: 'timeline.removeClip',
            payload: { compositionId: 'root', trackId: 'track-0', clipId: 'b' },
          },
        ],
      }),
    ).toThrow(/provenance/);
    expect(initial.linkGroups[0]!.clipIds).toEqual(['a', 'b', 'c']);
  });
});
