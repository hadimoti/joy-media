import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  VisualObjectProjectHistory,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';

const a = { id: 'a', caption: 'First', durationUs: 10, future: { keep: true } };
const b = { id: 'b', caption: 'Second', durationUs: 20, extra: 'keep' };
const initial = {
  ...INITIAL_EDITOR_PROJECT,
  futureProject: true,
  storyboard: { version: 1 as const, futureBoard: 'keep', cards: [a, b] },
};
const edit: VisualObjectTransaction = {
  label: 'Edit card',
  commands: [
    {
      type: 'storyboard.card.edit',
      payload: {
        cardId: 'a',
        expected: { caption: 'First', durationUs: 10 },
        values: { caption: 'Changed', durationUs: 30 },
      },
    },
  ],
};
const reorder: VisualObjectTransaction = {
  label: 'Reorder',
  commands: [
    {
      type: 'storyboard.cards.reorder',
      payload: { expectedOrder: ['a', 'b'], order: ['b', 'a'] },
    },
  ],
};
function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe('storyboard document commands', () => {
  it('creates and removes cards through session history while distinguishing absent and empty boards', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const beforeTimeline = session.timelineProject;
    const insert: VisualObjectTransaction = {
      label: 'Add',
      commands: [
        { type: 'storyboard.card.insert', payload: { expectedOrder: null, index: 0, card: a } },
      ],
    };
    session.dispatchVisualObjects(insert);
    expect(session.visualProject.storyboard?.cards).toEqual([a]);
    session.undo();
    expect(Object.hasOwn(session.visualProject, 'storyboard')).toBe(false);
    session.redo();
    expect(session.visualProject.storyboard?.cards).toEqual([a]);
    session.dispatchVisualObjects({
      label: 'Remove',
      commands: [
        {
          type: 'storyboard.card.remove',
          payload: { expectedOrder: ['a'], card: a, removeBoard: false },
        },
      ],
    });
    expect(session.visualProject.storyboard?.cards).toEqual([]);
    session.undo();
    expect(session.visualProject.storyboard?.cards).toEqual([a]);
    expect(session.timelineProject).toEqual(beforeTimeline);
  });

  it('guards creation and removal against stale state and retains unrelated data on undo', () => {
    const history = new VisualObjectProjectHistory(initial);
    const insertedCard = { id: 'c', caption: '', durationUs: 1, future: 7 };
    const staleCard = { ...a, future: { keep: false } };
    const insert: VisualObjectTransaction = {
      label: 'Insert',
      commands: [
        {
          type: 'storyboard.card.insert',
          payload: { expectedOrder: ['a', 'b'], index: 1, card: insertedCard },
        },
      ],
    };
    history.apply(insert);
    const added = history.present;
    history.replacePresent({
      ...added,
      storyboard: {
        ...added.storyboard!,
        cards: [a, added.storyboard!.cards[1]!, { ...b, caption: 'Independent' }],
      },
    });
    expect(history.undo().project.storyboard).toEqual({
      ...initial.storyboard,
      cards: [a, { ...b, caption: 'Independent' }],
    });
    expect(() =>
      history.apply({
        label: 'Stale insert',
        commands: [
          { type: 'storyboard.card.insert', payload: { expectedOrder: null, index: 0, card: a } },
        ],
      }),
    ).toThrow(/conflict/);
    const removal: VisualObjectTransaction = {
      label: 'Remove',
      commands: [
        {
          type: 'storyboard.card.remove',
          payload: { expectedOrder: ['a', 'b'], card: a, removeBoard: false },
        },
      ],
    };
    history.apply(removal);
    expect(history.undo().project.storyboard?.cards).toEqual([a, { ...b, caption: 'Independent' }]);
    expect(() =>
      history.apply({
        label: 'Stale',
        commands: [
          {
            type: 'storyboard.card.remove',
            payload: { expectedOrder: ['a', 'b'], card: staleCard, removeBoard: false },
          },
        ],
      }),
    ).toThrow(/conflict/);
    expect(() =>
      history.apply({
        label: 'Invalid asset',
        commands: [
          {
            type: 'storyboard.card.insert',
            payload: {
              expectedOrder: ['a', 'b'],
              index: 2,
              card: { id: 'x', caption: '', durationUs: 1, assetId: 'missing' },
            },
          },
        ],
      }),
    ).toThrow(/invalid/);
  });

  it('restores an existing empty board and refuses to erase a concurrently added board field', () => {
    const empty = {
      ...INITIAL_EDITOR_PROJECT,
      storyboard: { version: 1 as const, cards: [], future: true },
    };
    const history = new VisualObjectProjectHistory(empty);
    history.apply({
      label: 'Add',
      commands: [
        {
          type: 'storyboard.card.insert',
          payload: {
            expectedOrder: [],
            index: 0,
            card: a,
          },
        },
      ],
    });
    expect(history.undo().project.storyboard).toEqual(empty.storyboard);

    const absent = new VisualObjectProjectHistory(INITIAL_EDITOR_PROJECT);
    absent.apply({
      label: 'Add',
      commands: [
        {
          type: 'storyboard.card.insert',
          payload: {
            expectedOrder: null,
            index: 0,
            card: a,
          },
        },
      ],
    });
    const added = absent.present;
    const changedBoard = { ...added.storyboard!, future: true };
    absent.replacePresent({ ...added, storyboard: changedBoard });
    expect(() => absent.undo()).toThrow(/conflict/);
    expect(absent.canUndo).toBe(true);
    expect(absent.present.storyboard).toHaveProperty('future', true);
  });

  it('uses EditorSession transactions and shared undo/redo, preserving unknown fields', () => {
    const session = new EditorSession(storage(), buildReferenceSpikeProject(), initial);
    session.dispatchVisualObjects(edit);
    session.dispatchVisualObjects(reorder);
    expect(session.visualProject.storyboard).toEqual({
      ...initial.storyboard,
      cards: [b, { ...a, caption: 'Changed', durationUs: 30 }],
    });
    expect(session.visualProject).toHaveProperty('futureProject', true);
    session.undo();
    expect(session.visualProject.storyboard?.cards.map((card) => card.id)).toEqual(['a', 'b']);
    session.undo();
    expect(session.visualProject.storyboard).toEqual(initial.storyboard);
    session.redo();
    session.redo();
    expect(session.visualProject.storyboard?.cards.map((card) => card.id)).toEqual(['b', 'a']);
    expect(session.visualProject.storyboard?.cards[1]?.caption).toBe('Changed');
  });

  it('rejects stale and invalid edits and rolls back a partially applied transaction', () => {
    const history = new VisualObjectProjectHistory(initial);
    expect(() =>
      history.apply({ label: 'Atomic', commands: [...edit.commands, ...edit.commands] }),
    ).toThrow(/conflict/);
    expect(history.present).toBe(initial);
    expect(history.canUndo).toBe(false);
    expect(() =>
      history.apply({
        label: 'Invalid',
        commands: [
          {
            type: 'storyboard.card.edit',
            payload: {
              cardId: 'a',
              expected: { caption: 'First', durationUs: 10 },
              values: { caption: 'bad', durationUs: 0 },
            },
          },
        ],
      }),
    ).toThrow(/invalid/);
    expect(() =>
      history.apply({
        label: 'Bad order',
        commands: [
          {
            type: 'storyboard.cards.reorder',
            payload: { expectedOrder: ['a', 'b'], order: ['a', 'a'] },
          },
        ],
      }),
    ).toThrow(/invalid/);
    history.apply(reorder);
    expect(() => history.apply(reorder)).toThrow(/conflict/);
    expect(history.undo().project).toEqual(initial);
  });

  it('keeps unrelated card changes on undo and validates asset references', () => {
    const history = new VisualObjectProjectHistory(initial);
    history.apply(edit);
    const changed = history.present;
    history.replacePresent({
      ...changed,
      storyboard: {
        ...changed.storyboard!,
        cards: [changed.storyboard!.cards[0]!, { ...b, caption: 'Independent' }],
      },
    });
    expect(history.undo().project.storyboard?.cards).toEqual([a, { ...b, caption: 'Independent' }]);
    expect(() =>
      history.apply({
        label: 'Missing asset',
        commands: [
          {
            type: 'storyboard.card.edit',
            payload: {
              cardId: 'a',
              expected: { caption: 'First', durationUs: 10 },
              values: { caption: 'First', durationUs: 10, assetId: 'missing' },
            },
          },
        ],
      }),
    ).toThrow(/invalid/);
  });

  it('does not lose history when undo or redo encounters a conflicting replacement', () => {
    const history = new VisualObjectProjectHistory(initial);
    history.apply(edit);
    const changed = history.present;
    history.replacePresent({ ...changed, storyboard: { ...changed.storyboard!, cards: [a, b] } });
    expect(() => history.undo()).toThrow(/conflict/);
    expect(history.canUndo).toBe(true);
    history.replacePresent(changed);
    history.undo();
    history.replacePresent(changed);
    expect(() => history.redo()).toThrow(/conflict/);
    expect(history.canRedo).toBe(true);
    history.replacePresent(initial);
    expect(history.redo().project.storyboard?.cards[0]?.caption).toBe('Changed');
  });
});
