import { describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import type { SpikeCommand } from './commands.js';
import { applyCommand, CommandError } from './commands.js';
import { applyRecordedTransaction, applyTransaction, ProjectHistory } from './history.js';

const TARGET = { compositionId: 'root', trackId: 'track-0' } as const;

const insert = (id: string, startUs: number, durationUs: number): SpikeCommand => ({
  type: 'timeline.insertClip',
  payload: { ...TARGET, clip: makeVideoClip(id, startUs, durationUs) },
});

const rename = (newName: string): SpikeCommand => ({
  type: 'timeline.renameTrack',
  payload: { ...TARGET, newName },
});

describe('applyTransaction', () => {
  it('keeps the forward record unchanged when the original command is mutated after undo', () => {
    const initial = emptySpikeProject();
    const clip = { ...makeVideoClip('snapshot', 0, SECOND_US), future: { values: [1, 2] } };
    const applied = applyTransaction(initial, {
      label: 'Insert',
      commands: [{ type: 'timeline.insertClip', payload: { ...TARGET, clip } }],
    });
    const undone = applyRecordedTransaction(applied.project, applied.record, 'undo');

    clip.future.values[1] = 9;
    const redone = applyRecordedTransaction(undone, applied.record, 'redo');
    expect(redone.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      id: 'snapshot',
      future: { values: [1, 2] },
    });
    expect(applyRecordedTransaction(redone, applied.record, 'undo')).toStrictEqual(initial);
    const replayedClip = redone.compositions.root!.tracks[0]!.clips[0]! as typeof clip;
    replayedClip.future.values[0] = 8;
    expect(
      applyRecordedTransaction(undone, applied.record, 'redo').compositions.root!.tracks[0]!
        .clips[0],
    ).toMatchObject({ future: { values: [1, 2] } });
  });

  it('round-trips a guarded insert and rejects replay on a locked track', () => {
    const initial = emptySpikeProject();
    const command: SpikeCommand = {
      type: 'timeline.insertClip',
      payload: { ...TARGET, clip: makeVideoClip('guarded', 0, SECOND_US), requireUnlocked: true },
    };
    const applied = applyTransaction(initial, { label: 'Insert guarded', commands: [command] });
    const record = JSON.parse(JSON.stringify(applied.record));
    expect(record.commands[0].payload.requireUnlocked).toBe(true);
    const undone = applyRecordedTransaction(applied.project, record, 'undo');
    expect(undone).toStrictEqual(initial);
    expect(applyRecordedTransaction(undone, record, 'redo')).toStrictEqual(applied.project);
    const locked = applyCommand(undone, {
      type: 'timeline.setTrackLocked',
      payload: { ...TARGET, locked: true },
    }).project;
    expect(() => applyRecordedTransaction(locked, record, 'redo')).toThrowError(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_TRACK_LOCKED' }),
    );
    expect(locked.compositions.root!.tracks[0]!.clips).toHaveLength(0);
    const lockedAfterInsert = applyCommand(applied.project, {
      type: 'timeline.setTrackLocked',
      payload: { ...TARGET, locked: true },
    }).project;
    expect(applyRecordedTransaction(lockedAfterInsert, record, 'undo')).toStrictEqual(locked);
  });

  it('keeps legacy insert and remove inverses working on locked tracks', () => {
    const locked = applyCommand(emptySpikeProject(), {
      type: 'timeline.setTrackLocked',
      payload: { ...TARGET, locked: true },
    }).project;
    const inserted = applyTransaction(locked, {
      label: 'Legacy insert',
      commands: [insert('legacy', 0, SECOND_US)],
    });
    expect(applyRecordedTransaction(inserted.project, inserted.record, 'undo')).toStrictEqual(
      locked,
    );
    const removed = applyTransaction(inserted.project, {
      label: 'Remove',
      commands: [{ type: 'timeline.removeClip', payload: { ...TARGET, clipId: 'legacy' } }],
    });
    expect(applyRecordedTransaction(removed.project, removed.record, 'undo')).toStrictEqual(
      inserted.project,
    );
  });

  it('rejects undo when an inserted clip changes outside history, including unknown fields', () => {
    const clip = { ...makeVideoClip('a', 0, SECOND_US), future: { values: [1, 2] } };
    const applied = applyTransaction(emptySpikeProject(), {
      label: 'Insert',
      commands: [{ type: 'timeline.insertClip', payload: { ...TARGET, clip } }],
    });
    const changedClip = { ...clip, future: { values: [1, 3] } };
    const changed = withClips(applied.project, 'track-0', [changedClip]);
    const before = structuredClone(changed);
    expect(() => applyRecordedTransaction(changed, applied.record, 'undo')).toThrowError(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_CLIP_CHANGED' }),
    );
    expect(changed).toStrictEqual(before);
    // A caller mutating its original object cannot silently change the inverse snapshot.
    clip.future.values[1] = 4;
    expect(() => applyRecordedTransaction(applied.project, applied.record, 'undo')).toThrowError(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_CLIP_CHANGED' }),
    );
  });

  it('allows unrelated edits and preserves unknown clip fields through undo and redo', () => {
    const clip = { ...makeVideoClip('a', 0, SECOND_US), future: { values: [1, 2] } };
    const initial = emptySpikeProject();
    const applied = applyTransaction(initial, {
      label: 'Insert',
      commands: [{ type: 'timeline.insertClip', payload: { ...TARGET, clip } }],
    });
    const unrelated = applyCommand(applied.project, {
      type: 'timeline.renameTrack',
      payload: { ...TARGET, newName: 'Unrelated' },
    }).project;
    const record = JSON.parse(JSON.stringify(applied.record));
    const undone = applyRecordedTransaction(unrelated, record, 'undo');
    expect(undone.compositions.root!.tracks[0]!.clips).toHaveLength(0);
    expect(applyRecordedTransaction(undone, record, 'redo')).toStrictEqual(unrelated);
  });

  it('leaves a transaction input untouched when a later inverse conflicts', () => {
    const applied = applyTransaction(emptySpikeProject(), {
      label: 'Insert two',
      commands: [insert('a', 0, SECOND_US), insert('b', SECOND_US, SECOND_US)],
    });
    const changed = applyCommand(applied.project, {
      type: 'timeline.trimClipEnd',
      payload: { ...TARGET, clipId: 'a', newEndUs: SECOND_US / 2 },
    }).project;
    const before = structuredClone(changed);
    expect(() => applyRecordedTransaction(changed, applied.record, 'undo')).toThrowError(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_CLIP_CHANGED' }),
    );
    expect(changed).toStrictEqual(before);
    expect(changed.compositions.root!.tracks[0]!.clips.map((clip) => clip.id)).toEqual(['a', 'b']);
  });

  it('keeps unguarded direct and legacy removals working on the current clip', () => {
    const applied = applyTransaction(emptySpikeProject(), {
      label: 'Insert',
      commands: [insert('a', 0, SECOND_US)],
    });
    const changed = applyCommand(applied.project, {
      type: 'timeline.trimClipEnd',
      payload: { ...TARGET, clipId: 'a', newEndUs: SECOND_US / 2 },
    }).project;
    const remove: SpikeCommand = {
      type: 'timeline.removeClip',
      payload: { ...TARGET, clipId: 'a' },
    };
    const removed = applyCommand(changed, remove);
    expect(applyCommand(removed.project, removed.inverse).project).toStrictEqual(changed);
    expect(
      applyRecordedTransaction(changed, { commands: [], inverses: [remove] }, 'undo'),
    ).toStrictEqual(removed.project);
  });

  it('applies a serialized inverse record in reverse order and redoes it exactly', () => {
    const initial = emptySpikeProject();
    const applied = applyTransaction(initial, {
      label: 'Two edits',
      commands: [
        insert('a', 0, SECOND_US),
        { type: 'timeline.renameTrack', payload: { ...TARGET, newName: 'Renamed' } },
      ],
    });
    const record = JSON.parse(JSON.stringify(applied.record));
    const undone = applyRecordedTransaction(applied.project, record, 'undo');
    expect(undone).toStrictEqual(initial);
    expect(applyRecordedTransaction(undone, record, 'redo')).toStrictEqual(applied.project);
  });

  it('applies commands atomically as one unit', () => {
    const project = emptySpikeProject();
    const { project: next, record } = applyTransaction(project, {
      label: 'Insert two clips',
      commands: [insert('a', 0, SECOND_US), insert('b', SECOND_US, SECOND_US)],
    });
    expect(next.compositions['root']!.tracks[0]!.clips).toHaveLength(2);
    expect(record.inverses).toHaveLength(2);
    // undoing via the recorded inverses restores the original
    let undone = next;
    for (const inverseCommand of record.inverses) {
      undone = applyCommand(undone, inverseCommand).project;
    }
    expect(undone).toEqual(project);
  });

  it('a failing command aborts the whole transaction and leaves state untouched', () => {
    const project = withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('existing', 2 * SECOND_US, SECOND_US),
    ]);
    const snapshot = JSON.parse(JSON.stringify(project));
    expect(() =>
      applyTransaction(project, {
        label: 'Partially invalid',
        commands: [
          insert('ok', 0, SECOND_US),
          insert('overlaps', 2 * SECOND_US, SECOND_US), // collides with "existing"
        ],
      }),
    ).toThrow(CommandError);
    expect(project).toEqual(snapshot);
  });

  it('rejects empty transactions', () => {
    expect(() => applyTransaction(emptySpikeProject(), { label: 'Empty', commands: [] })).toThrow(
      CommandError,
    );
  });
});

describe('ProjectHistory', () => {
  it('isolates the initial project input across removal, undo, and redo', () => {
    const clip = { ...makeVideoClip('initial', 0, SECOND_US), future: { values: [1, 2] } };
    const initial = withClips(emptySpikeProject(), TARGET.trackId, [clip]);
    const history = new ProjectHistory(initial);
    const present = history.present;
    expect(history.present).toBe(present);

    clip.future.values[0] = 9;
    expect(history.present.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      future: { values: [1, 2] },
    });
    history.apply({
      label: 'Remove',
      commands: [{ type: 'timeline.removeClip', payload: { ...TARGET, clipId: clip.id } }],
    });
    clip.future.values[1] = 8;
    expect(history.undo().compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      future: { values: [1, 2] },
    });
    expect(history.redo().compositions.root!.tracks[0]!.clips).toHaveLength(0);
  });

  it('isolates inserted track and clip inputs across undo and redo', () => {
    const history = new ProjectHistory(emptySpikeProject());
    const initial = structuredClone(history.present);
    const track = {
      id: 'track-2',
      kind: 'video' as const,
      order: 2,
      enabled: true,
      clips: [],
      future: { labels: ['original'] },
    };
    const clip = { ...makeVideoClip('inserted', 0, SECOND_US), future: { values: [1, 2] } };
    const inserted = history.apply({
      label: 'Add track and clip',
      commands: [
        { type: 'timeline.addTrack', payload: { compositionId: 'root', track } },
        {
          type: 'timeline.insertClip',
          payload: { compositionId: 'root', trackId: track.id, clip },
        },
      ],
    });
    expect(history.present).toBe(inserted);

    track.future.labels[0] = 'changed';
    clip.future.values[0] = 9;
    expect(history.present.compositions.root!.tracks[2]).toMatchObject({
      future: { labels: ['original'] },
      clips: [{ id: 'inserted', future: { values: [1, 2] } }],
    });
    expect(history.undo()).toStrictEqual(initial);
    track.future.labels.push('later');
    clip.future.values[1] = 8;
    expect(history.redo().compositions.root!.tracks[2]).toMatchObject({
      future: { labels: ['original'] },
      clips: [{ id: 'inserted', future: { values: [1, 2] } }],
    });
  });

  it('does not let stack inspection alter a later undo or redo', () => {
    const initial = emptySpikeProject();
    const history = new ProjectHistory(initial);
    history.apply({
      label: 'Rename',
      commands: [{ type: 'timeline.renameTrack', payload: { ...TARGET, newName: 'Intended' } }],
    });

    const inverse = history.undoRecords[0]!.inverses[0]!;
    if (inverse.type !== 'timeline.renameTrack') throw new Error('Unexpected inverse');
    (inverse.payload as { newName?: string }).newName = 'Changed by inspector';
    expect(history.undo()).toStrictEqual(initial);

    const forward = history.redoRecords[0]!.commands[0]!;
    if (forward.type !== 'timeline.renameTrack') throw new Error('Unexpected command');
    (forward.payload as { newName?: string }).newName = 'Changed by inspector';
    expect(history.redo().compositions.root!.tracks[0]!.name).toBe('Intended');
  });

  it('does not let returned undo or redo records alter the opposite operation', () => {
    const initial = emptySpikeProject();
    const history = new ProjectHistory(initial);
    history.apply({
      label: 'Rename',
      commands: [{ type: 'timeline.renameTrack', payload: { ...TARGET, newName: 'Intended' } }],
    });

    const undone = history.undoWithRecord();
    const forward = undone.record.commands[0]!;
    if (forward.type !== 'timeline.renameTrack') throw new Error('Unexpected command');
    (forward.payload as { newName?: string }).newName = 'Changed after undo';
    const redone = history.redoWithRecord();
    expect(redone.project.compositions.root!.tracks[0]!.name).toBe('Intended');

    const inverse = redone.record.inverses[0]!;
    if (inverse.type !== 'timeline.renameTrack') throw new Error('Unexpected inverse');
    (inverse.payload as { newName?: string }).newName = 'Changed after redo';
    expect(history.undo()).toStrictEqual(initial);
  });

  it('keeps restored project data separate from its inverse and returned record', () => {
    const clip = { ...makeVideoClip('snapshot', 0, SECOND_US), future: { value: 1 } };
    const initial = withClips(emptySpikeProject(), TARGET.trackId, [clip]);
    const history = new ProjectHistory(initial);
    history.apply({
      label: 'Remove',
      commands: [{ type: 'timeline.removeClip', payload: { ...TARGET, clipId: clip.id } }],
    });

    const restored = history.undoWithRecord();
    const returnedInverse = restored.record.inverses[0]!;
    if (returnedInverse.type !== 'timeline.insertClip') throw new Error('Unexpected inverse');
    (returnedInverse.payload.clip as typeof clip).future.value = 7;
    const restoredClip = restored.project.compositions.root!.tracks[0]!.clips[0]! as typeof clip;
    expect(restoredClip.future.value).toBe(1);

    restoredClip.future.value = 9;
    const storedInverse = history.redoRecords[0]!.inverses[0]!;
    if (storedInverse.type !== 'timeline.insertClip') throw new Error('Unexpected inverse');
    expect((storedInverse.payload.clip as typeof clip).future.value).toBe(1);
  });

  it('leaves the present and redo stack untouched when a command cannot be snapshotted', () => {
    const history = new ProjectHistory(emptySpikeProject());
    history.apply({ label: 'Insert', commands: [insert('snapshot', 0, SECOND_US)] });
    history.undo();
    const before = structuredClone(history.present);
    const redoBefore = structuredClone(history.redoRecords);
    const command = {
      type: 'timeline.renameTrack',
      payload: { ...TARGET, newName: 'Invalid snapshot', extra: () => 'not cloneable' },
    } as SpikeCommand;

    expect(() => history.apply({ label: 'Invalid', commands: [command] })).toThrow();
    expect(history.present).toStrictEqual(before);
    expect(history.redoRecords).toStrictEqual(redoBefore);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(true);
  });

  it('preserves state and history when a guarded redo encounters a newly locked track', () => {
    const history = new ProjectHistory(emptySpikeProject());
    history.apply({
      label: 'Guarded insert',
      commands: [
        {
          type: 'timeline.insertClip',
          payload: {
            ...TARGET,
            clip: makeVideoClip('guarded', 0, SECOND_US),
            requireUnlocked: true,
          },
        },
      ],
    });
    history.undo();
    // Simulate a lock change outside this history instance.
    const track = history.present.compositions.root!.tracks[0]! as { locked?: boolean };
    track.locked = true;
    const before = structuredClone(history.present);
    const redoRecords = structuredClone(history.redoRecords);
    expect(() => history.redo()).toThrowError(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_TRACK_LOCKED' }),
    );
    expect(history.present).toStrictEqual(before);
    expect(history.redoRecords).toStrictEqual(redoRecords);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(true);
    expect(history.redoLabel).toBe('Guarded insert');
    track.locked = false;
    expect(history.redo().compositions.root!.tracks[0]!.clips[0]!.id).toBe('guarded');
  });

  it('keeps the undo entry and present state when an inserted clip was mutated', () => {
    const clip = { ...makeVideoClip('a', 0, SECOND_US), future: { value: 1 } };
    const history = new ProjectHistory(emptySpikeProject());
    history.apply({
      label: 'Insert',
      commands: [{ type: 'timeline.insertClip', payload: { ...TARGET, clip } }],
    });
    const presentClip = history.present.compositions.root!.tracks[0]!.clips[0]! as typeof clip;
    presentClip.future.value = 2;
    const before = structuredClone(history.present);
    expect(() => history.undo()).toThrowError(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_CLIP_CHANGED' }),
    );
    expect(history.present).toStrictEqual(before);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);
    expect(history.undoLabel).toBe('Insert');
  });

  it('restores absent, false, and true track locks exactly after undo and redo', () => {
    for (const initialLock of [undefined, false, true] as const) {
      const initial = emptySpikeProject();
      const comp = initial.compositions.root!;
      const project = {
        ...initial,
        compositions: {
          ...initial.compositions,
          root: {
            ...comp,
            tracks: comp.tracks.map((track) =>
              track.id === TARGET.trackId && initialLock !== undefined
                ? { ...track, locked: initialLock }
                : track,
            ),
          },
        },
      };
      expect(Object.hasOwn(project.compositions.root.tracks[0]!, 'locked')).toBe(
        initialLock !== undefined,
      );
      const history = new ProjectHistory(project);
      history.apply({
        label: 'Lock track',
        commands: [
          { type: 'timeline.setTrackLocked', payload: { ...TARGET, locked: initialLock !== true } },
        ],
      });
      expect(history.undo()).toStrictEqual(project);
      expect(history.redo()?.compositions.root?.tracks[0]?.locked).toBe(initialLock !== true);
      expect(history.undo()).toStrictEqual(project);
    }
  });
  it('replays a JSON-serialized inverse that restores an absent track lock', () => {
    const initial = emptySpikeProject();
    const applied = applyTransaction(initial, {
      label: 'Lock track',
      commands: [{ type: 'timeline.setTrackLocked', payload: { ...TARGET, locked: true } }],
    });
    const inverse: SpikeCommand = JSON.parse(JSON.stringify(applied.record.inverses[0]));
    expect(applyCommand(applied.project, inverse).project).toStrictEqual(initial);
  });

  it('undoes and redoes a track Solo command without losing explicit false', () => {
    const initial = emptySpikeProject();
    const comp = initial.compositions.root!;
    const explicitFalse = {
      ...initial,
      compositions: {
        ...initial.compositions,
        root: {
          ...comp,
          tracks: comp.tracks.map((track) =>
            track.id === TARGET.trackId ? { ...track, solo: false } : track,
          ),
        },
      },
    };
    const history = new ProjectHistory(explicitFalse);
    history.apply({
      label: 'Solo track',
      commands: [{ type: 'timeline.setTrackSolo', payload: { ...TARGET, solo: true } }],
    });
    expect(history.undo()).toEqual(explicitFalse);
    expect(history.redo()?.compositions.root?.tracks[0]?.solo).toBe(true);
  });

  it('undo/redo walk the transaction stack; labels explain what will be undone', () => {
    const history = new ProjectHistory(emptySpikeProject());
    const initial = history.present;

    history.apply({ label: 'Insert a', commands: [insert('a', 0, SECOND_US)] });
    const afterA = history.present;
    history.apply({
      label: 'Trim a',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: { ...TARGET, clipId: 'a', newEndUs: SECOND_US / 2 },
        },
      ],
    });
    const afterTrim = history.present;

    expect(history.undoLabel).toBe('Trim a');
    expect(history.undo()).toEqual(afterA);
    expect(history.undo()).toEqual(initial);
    expect(history.canUndo).toBe(false);

    expect(history.redo()).toEqual(afterA);
    expect(history.redo()).toEqual(afterTrim);
    expect(history.canRedo).toBe(false);
  });

  it('a new transaction clears the redo stack', () => {
    const history = new ProjectHistory(emptySpikeProject());
    history.apply({ label: 'Insert a', commands: [insert('a', 0, SECOND_US)] });
    history.undo();
    expect(history.canRedo).toBe(true);
    history.apply({ label: 'Insert b', commands: [insert('b', 0, SECOND_US)] });
    expect(history.canRedo).toBe(false);
  });

  it('undoes and redoes a compound merge as one history step', () => {
    const initial = withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('a', 0, SECOND_US),
      makeVideoClip('b', SECOND_US, SECOND_US),
    ]);
    const history = new ProjectHistory(initial);
    history.apply({
      label: 'Merge 2 clips',
      commands: [
        {
          type: 'timeline.createCompound',
          payload: {
            ...TARGET,
            clipIds: ['a', 'b'],
            compoundCompositionId: 'compound',
            compoundClipId: 'compound-clip',
          },
        },
      ],
    });
    const merged = history.present;
    expect(merged.compositions.compound).toBeDefined();
    expect(history.undo()).toEqual(initial);
    expect(history.redo()).toEqual(merged);
  });

  it('coalesces matching continuous interactions into one semantic undo step', () => {
    const history = new ProjectHistory(emptySpikeProject());
    history.apply({
      label: 'Disable track',
      coalesceKey: 'track-0-enabled',
      commands: [{ type: 'property.setTrackEnabled', payload: { ...TARGET, enabled: false } }],
    });
    history.apply({
      label: 'Enable track',
      coalesceKey: 'track-0-enabled',
      commands: [{ type: 'property.setTrackEnabled', payload: { ...TARGET, enabled: true } }],
    });
    expect(history.undoLabel).toBe('Enable track');
    expect(history.undo()).toEqual(emptySpikeProject());
    expect(history.canUndo).toBe(false);
  });

  it('keeps an undo boundary when a new branch reuses an older coalescing key', () => {
    const history = new ProjectHistory(emptySpikeProject());
    const initial = structuredClone(history.present);
    const first = structuredClone(
      history.apply({
        label: 'First',
        coalesceKey: 'rename',
        commands: [rename('First')],
      }),
    );
    history.apply({ label: 'Other', commands: [rename('Other')] });

    expect(history.undo()).toStrictEqual(first);
    expect(history.redoLabel).toBe('Other');
    history.apply({ label: 'Branch 1', coalesceKey: 'rename', commands: [rename('Branch 1')] });
    expect(history.canRedo).toBe(false);
    const branch = structuredClone(
      history.apply({
        label: 'Branch 2',
        coalesceKey: 'rename',
        commands: [rename('Branch 2')],
      }),
    );

    expect(history.undoLabel).toBe('Branch 2');
    expect(history.undo()).toStrictEqual(first);
    expect(history.undoLabel).toBe('First');
    expect(history.undo()).toStrictEqual(initial);
    expect(history.canUndo).toBe(false);
    expect(history.redo()).toStrictEqual(first);
    expect(history.redo()).toStrictEqual(branch);
    expect(history.canRedo).toBe(false);
  });

  it('keeps a redone entry separate from the next edit with the same key', () => {
    const history = new ProjectHistory(emptySpikeProject());
    const initial = structuredClone(history.present);
    const first = structuredClone(
      history.apply({
        label: 'First',
        coalesceKey: 'rename',
        commands: [rename('First')],
      }),
    );

    expect(history.undo()).toStrictEqual(initial);
    expect(history.redo()).toStrictEqual(first);
    const second = structuredClone(
      history.apply({
        label: 'Second',
        coalesceKey: 'rename',
        commands: [rename('Second')],
      }),
    );

    expect(history.undo()).toStrictEqual(first);
    expect(history.undo()).toStrictEqual(initial);
    expect(history.redo()).toStrictEqual(first);
    expect(history.redo()).toStrictEqual(second);
    expect(history.canRedo).toBe(false);
  });

  it('preserves the undo boundary and both stacks when a branch snapshot fails', () => {
    const history = new ProjectHistory(emptySpikeProject());
    const initial = structuredClone(history.present);
    const first = structuredClone(
      history.apply({
        label: 'First',
        coalesceKey: 'rename',
        commands: [rename('First')],
      }),
    );
    history.apply({ label: 'Other', commands: [rename('Other')] });
    history.undo();
    const undoBefore = history.undoRecords;
    const redoBefore = history.redoRecords;
    const invalid = {
      type: 'timeline.renameTrack',
      payload: { ...TARGET, newName: 'Invalid', extra: () => 'not cloneable' },
    } as SpikeCommand;

    expect(() =>
      history.apply({ label: 'Invalid', coalesceKey: 'rename', commands: [invalid] }),
    ).toThrow();
    expect(history.present).toStrictEqual(first);
    expect(history.undoRecords).toStrictEqual(undoBefore);
    expect(history.redoRecords).toStrictEqual(redoBefore);

    history.apply({ label: 'Branch', coalesceKey: 'rename', commands: [rename('Branch')] });
    expect(history.canRedo).toBe(false);
    expect(history.undo()).toStrictEqual(first);
    expect(history.undo()).toStrictEqual(initial);
  });

  it('preserves a continuous coalescing sequence when a snapshot fails', () => {
    const history = new ProjectHistory(emptySpikeProject());
    const initial = structuredClone(history.present);
    const first = structuredClone(
      history.apply({
        label: 'First',
        coalesceKey: 'rename',
        commands: [rename('First')],
      }),
    );
    const undoBefore = history.undoRecords;
    const invalid = {
      type: 'timeline.renameTrack',
      payload: { ...TARGET, newName: 'Invalid', extra: () => 'not cloneable' },
    } as SpikeCommand;

    expect(() =>
      history.apply({ label: 'Invalid', coalesceKey: 'rename', commands: [invalid] }),
    ).toThrow();
    expect(history.present).toStrictEqual(first);
    expect(history.undoRecords).toStrictEqual(undoBefore);
    expect(history.canRedo).toBe(false);

    const second = structuredClone(
      history.apply({
        label: 'Second',
        coalesceKey: 'rename',
        commands: [rename('Second')],
      }),
    );
    expect(history.undo()).toStrictEqual(initial);
    expect(history.canUndo).toBe(false);
    expect(history.redo()).toStrictEqual(second);
  });

  it.each(['undo', 'redo'] as const)(
    'preserves history and coalescing when a %s snapshot fails',
    (direction) => {
      const history = new ProjectHistory(emptySpikeProject());
      const initial = structuredClone(history.present);
      const first = structuredClone(
        history.apply({
          label: 'First',
          coalesceKey: 'rename',
          commands: [rename('First')],
        }),
      );
      if (direction === 'redo') {
        history.apply({ label: 'Other', commands: [rename('Other')] });
        history.undo();
      }
      const presentBefore = structuredClone(history.present);
      const undoBefore = history.undoRecords;
      const redoBefore = history.redoRecords;
      const clone = vi.spyOn(globalThis, 'structuredClone').mockImplementationOnce(() => {
        throw new Error('snapshot failed');
      });
      try {
        expect(() => history[direction]()).toThrow('snapshot failed');
      } finally {
        clone.mockRestore();
      }

      expect(history.present).toStrictEqual(presentBefore);
      expect(history.undoRecords).toStrictEqual(undoBefore);
      expect(history.redoRecords).toStrictEqual(redoBefore);
      history.apply({ label: 'Next', coalesceKey: 'rename', commands: [rename('Next')] });
      expect(history.undo()).toStrictEqual(direction === 'undo' ? initial : first);
    },
  );

  it('throws coded errors when stacks are empty', () => {
    const history = new ProjectHistory(emptySpikeProject());
    expect(() => history.undo()).toThrow(CommandError);
    expect(() => history.redo()).toThrow(CommandError);
  });

  it('replaying the serialized command log reproduces the final state', () => {
    const history = new ProjectHistory(emptySpikeProject());
    const log: SpikeCommand[] = [];
    const transactions = [
      { label: 't1', commands: [insert('a', 0, SECOND_US), insert('b', 2 * SECOND_US, SECOND_US)] },
      {
        label: 't2',
        commands: [
          {
            type: 'timeline.splitClip',
            payload: { ...TARGET, clipId: 'a', atUs: SECOND_US / 2, newClipId: 'a2' },
          } satisfies SpikeCommand,
        ],
      },
      {
        label: 't3',
        commands: [
          {
            type: 'timeline.moveClip',
            payload: { ...TARGET, clipId: 'b', newStartUs: 5 * SECOND_US },
          } satisfies SpikeCommand,
        ],
      },
    ];
    for (const tx of transactions) {
      history.apply(tx);
      log.push(...tx.commands);
    }
    // serialize -> revive -> replay against the same initial project
    const revived = JSON.parse(JSON.stringify(log)) as SpikeCommand[];
    let replayed = emptySpikeProject();
    for (const command of revived) {
      replayed = applyCommand(replayed, command).project;
    }
    expect(replayed).toEqual(history.present);
  });
});
