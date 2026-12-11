import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';

function fixture() {
  const values = new Map<string, string>();
  let writes = 0;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes++;
      values.set(key, value);
    },
    removeItem: (key: string) => {
      writes++;
      values.delete(key);
    },
  };
  const session = new EditorSession(storage, buildReferenceSpikeProject(), INITIAL_EDITOR_PROJECT);
  const before = session.visualProject;
  const after = { ...before, title: 'Compound title' };
  session.dispatchCompound('Split and rename', {
    document: after,
    timeline: {
      label: 'Split product',
      commands: [
        {
          type: 'timeline.splitClip',
          payload: {
            compositionId: session.timelineProject.rootCompositionId,
            trackId: 'track-0',
            clipId: 'product',
            atUs: 15_000_000,
            newClipId: 'snapshot-conflict-product-b',
          },
        },
      ],
    },
  });
  return { session, before, after, values, writeCount: () => writes };
}

function expectRefusal(f: ReturnType<typeof fixture>, direction: 'undo' | 'redo') {
  const document = f.session.visualProject;
  const timeline = f.session.timelineProject;
  const history = f.session.historyEntries;
  const cursor = f.session.historyCursorSequence;
  const revision = f.session.projectRevisionId;
  const stored = [...f.values.entries()];
  const writes = f.writeCount();
  expect(() => f.session[direction]()).toThrow(/conflict/i);
  expect(f.writeCount()).toBe(writes);
  expect([...f.values.entries()]).toEqual(stored);
  expect(f.session.visualProject).toEqual(document);
  expect(f.session.timelineProject).toEqual(timeline);
  expect(f.session.historyEntries).toEqual(history);
  expect(f.session.historyCursorSequence).toBe(cursor);
  expect(f.session.projectRevisionId).toBe(revision);
}

describe('EditorSession snapshot history conflicts', () => {
  it('refuses compound Undo after an unrelated synchronization and retains the history', () => {
    const f = fixture();
    f.session.synchronizeVisualProject({
      ...f.session.visualProject,
      exportPreset: 'youtube-1080',
    });
    expectRefusal(f, 'undo');
    f.session.synchronizeVisualProject(f.after);
    f.session.undo();
    expect(f.session.visualProject).toEqual(f.before);
  });

  it('refuses compound Undo after a same-field synchronization', () => {
    const f = fixture();
    f.session.synchronizeVisualProject({ ...f.session.visualProject, title: 'Later title' });
    expectRefusal(f, 'undo');
    expect(f.session.visualProject.title).toBe('Later title');
  });

  it('undoes and redoes both participants when the snapshot still matches', () => {
    const f = fixture();
    const appliedTimeline = f.session.timelineProject;
    f.session.undo();
    expect(f.session.visualProject).toEqual(f.before);
    expect(f.session.timelineProject).not.toEqual(appliedTimeline);
    expect(f.session.historyCursorSequence).toBe(0);
    f.session.redo();
    expect(f.session.visualProject).toEqual(f.after);
    expect(f.session.timelineProject).toEqual(appliedTimeline);
    expect(f.session.historyCursorSequence).toBe(1);
  });

  it('refuses compound Redo before any writes and retains the redo history', () => {
    const f = fixture();
    f.session.undo();
    f.session.synchronizeVisualProject({ ...f.session.visualProject, title: 'Later title' });
    expectRefusal(f, 'redo');
    f.session.synchronizeVisualProject(f.before);
    f.session.redo();
    expect(f.session.visualProject).toEqual(f.after);
  });
});
