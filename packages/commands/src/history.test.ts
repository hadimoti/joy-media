import { describe, expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import type { SpikeCommand } from './commands.js';
import { applyCommand, CommandError } from './commands.js';
import { applyTransaction, ProjectHistory } from './history.js';

const TARGET = { compositionId: 'root', trackId: 'track-0' } as const;

const insert = (id: string, startUs: number, durationUs: number): SpikeCommand => ({
  type: 'timeline.insertClip',
  payload: { ...TARGET, clip: makeVideoClip(id, startUs, durationUs) },
});

describe('applyTransaction', () => {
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
