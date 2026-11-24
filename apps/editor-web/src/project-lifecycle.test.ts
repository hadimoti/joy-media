import { describe, expect, it } from 'vitest';
import {
  CREATIVE_ARTIFACT_LOG_KEY,
  EditorSession,
  WORKFLOW_GRAPH_LOG_KEY,
} from './editor-session.js';
import { createBlankProjectDocuments } from './project-factory.js';
import {
  getCatalogProject,
  listCatalogProjects,
  listTrashedCatalogProjects,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import {
  duplicateLocalProject,
  purgeLocalProject,
  renameLocalProject,
  restoreLocalProject,
  trashLocalProject,
} from './project-lifecycle.js';
import { joyCodeConversationKey, joyCodeSessionStoreKey } from './joy-code-conversation.js';
import { joyCodeHistoryKey } from './joy-code-history.js';
import {
  joyCodeLocalSessionIndexKey,
  createJoyCodeSessionProject,
  saveJoyCodeLocalSessionProject,
} from './joy-code-session-project.js';
import {
  JOY_AGENT_RUN_CHECKPOINT_STORAGE_PREFIX,
  joyAgentRunCheckpointStorageKey,
} from './joy-agent/run-store.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
  };
}

function createEntry(
  storage: ReturnType<typeof memoryStorage>,
  id = 'source-project',
): ProjectCatalogEntry {
  const now = '2026-08-09T00:00:00.000Z';
  const seeds = createBlankProjectDocuments(id, 'Source project', now);
  new EditorSession(storage, seeds.timeline, seeds.visual);
  const entry: ProjectCatalogEntry = {
    id,
    title: 'Source project',
    createdAt: now,
    updatedAt: now,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(storage, entry);
  return entry;
}

describe('project lifecycle', () => {
  it('purges private session indexes and per-session checkpoints for only the target binding', () => {
    const storage = memoryStorage();
    const entry = createEntry(storage, 'catalog-target');
    const timelineScope = 'embedded-timeline-target';
    const targetSessionId = 'legacy session Ω';
    const peerSessionId = 'peer-session';
    saveJoyCodeLocalSessionProject(
      storage,
      entry.id,
      createJoyCodeSessionProject(entry.id, targetSessionId, '2026-11-24T00:00:00.000Z'),
    );
    storage.setItem(
      joyAgentRunCheckpointStorageKey(entry.id, 'legacy-session-orphan'),
      'private checkpoint',
    );
    storage.setItem(
      joyAgentRunCheckpointStorageKey(timelineScope, 'timeline-run'),
      'timeline checkpoint',
    );
    storage.setItem(
      joyAgentRunCheckpointStorageKey('peer-project', peerSessionId),
      'peer checkpoint',
    );
    storage.setItem(joyCodeLocalSessionIndexKey('peer-project'), 'peer-index');

    purgeLocalProject(storage, { ...entry, timelineProjectId: timelineScope });

    expect(storage.getItem(joyCodeLocalSessionIndexKey(entry.id))).toBeNull();
    expect(
      storage.getItem(joyAgentRunCheckpointStorageKey(entry.id, 'legacy-session-orphan')),
    ).toBeNull();
    expect(
      storage.getItem(joyAgentRunCheckpointStorageKey(timelineScope, 'timeline-run')),
    ).toBeNull();
    expect(storage.getItem(joyAgentRunCheckpointStorageKey('peer-project', peerSessionId))).toBe(
      'peer checkpoint',
    );
    expect(storage.getItem(joyCodeLocalSessionIndexKey('peer-project'))).toBe('peer-index');
  });

  it('renames the catalog and persisted visual document without adding editor history', () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const renamed = renameLocalProject(storage, entry, 'Renamed project');
    expect(renamed.title).toBe('Renamed project');
    expect(getCatalogProject(storage, entry.id)?.title).toBe('Renamed project');
    const reopened = new EditorSession(
      storage,
      createBlankProjectDocuments(entry.id, entry.title).timeline,
      createBlankProjectDocuments(entry.id, entry.title).visual,
    );
    expect(reopened.visualProject.title).toBe('Renamed project');
    expect(reopened.historyEntries).toHaveLength(1);
    expect(reopened.historyEntries[0]?.label).toBe('Document');
  });

  it('duplicates current creative state with a fresh identity and no history', () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const source = new EditorSession(
      storage,
      createBlankProjectDocuments(entry.id, entry.title).timeline,
      createBlankProjectDocuments(entry.id, entry.title).visual,
    );
    source.renameProjectTitle('Source with edits');
    const duplicate = duplicateLocalProject(storage, entry, 'Source copy', {
      createId: () => 'duplicate-project',
      now: () => '2026-08-09T01:00:00.000Z',
    });
    expect(duplicate.id).toBe('duplicate-project');
    expect(listCatalogProjects(storage).map((item) => item.id)).toContain('duplicate-project');
    const reopened = new EditorSession(
      storage,
      createBlankProjectDocuments(duplicate.id, duplicate.title).timeline,
      createBlankProjectDocuments(duplicate.id, duplicate.title).visual,
    );
    expect(reopened.visualProject.title).toBe('Source copy');
    expect(reopened.timelineProject.id).toBe('duplicate-project');
    expect(reopened.historyEntries).toHaveLength(1);
    expect(reopened.historyEntries[0]?.label).toBe('Document');
  });

  it('uses a verified draft for rename and duplicate while retaining the archived source rows', () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const original = storage.getItem('joy-media.visual-object-project-log.v1');
    const draftStorage = memoryStorage();
    const seeds = createBlankProjectDocuments(entry.id, entry.title);
    const draft = new EditorSession(draftStorage, seeds.timeline, {
      ...seeds.visual,
      pluginData: { fixture: { updated: true } },
    });

    const renamed = renameLocalProject(storage, entry, 'Verified draft', draft);
    expect(getCatalogProject(storage, entry.id)?.title).toBe('Verified draft');
    expect(draft.visualProject.title).toBe('Verified draft');
    expect(storage.getItem('joy-media.visual-object-project-log.v1')).toBe(original);

    const sourceBundle = {
      timeline: draft.timelineProject,
      visual: draft.visualProject,
      lookInstances: draft.lookInstances,
    };
    const duplicate = duplicateLocalProject(storage, renamed, 'Verified copy', { sourceBundle });
    const copySeeds = createBlankProjectDocuments(duplicate.id, duplicate.title);
    const copied = new EditorSession(storage, copySeeds.timeline, copySeeds.visual);
    expect(copied.visualProject.pluginData).toEqual({ fixture: { updated: true } });
    expect(copied.visualProject.title).toBe('Verified copy');
    expect(draft.visualProject.title).toBe('Verified draft');
  });

  it('rejects a draft bound to a different library entry', () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const foreign = createBlankProjectDocuments('foreign', 'Other project');
    const draft = new EditorSession(memoryStorage(), foreign.timeline, foreign.visual);
    expect(() => renameLocalProject(storage, entry, 'Changed', draft)).toThrow(/project binding/i);
    expect(() =>
      duplicateLocalProject(storage, entry, 'Copied', {
        sourceBundle: {
          timeline: draft.timelineProject,
          visual: draft.visualProject,
          lookInstances: draft.lookInstances,
        },
      }),
    ).toThrow(/project binding/i);
    expect(getCatalogProject(storage, entry.id)?.title).toBe('Source project');
  });

  it('purges Browser history under the embedded timeline ID for a distinct catalog binding', () => {
    const storage = memoryStorage();
    const base = createEntry(storage, 'unrelated');
    const entry = {
      ...base,
      id: 'catalog-alias',
      title: 'Bundled project',
      timelineProjectId: 'embedded-timeline',
      visualProjectId: 'embedded-visual',
    };
    upsertCatalogProject(storage, entry);
    const seeds = createBlankProjectDocuments(entry.id, entry.title);
    new EditorSession(
      storage,
      { ...seeds.timeline, id: entry.timelineProjectId },
      { ...seeds.visual, id: entry.visualProjectId },
      {
        graph: { schemaVersion: 1, nodes: [], edges: [] },
        artifacts: { artifacts: {}, versions: {} },
      },
    );
    storage.setItem(joyCodeConversationKey(entry.timelineProjectId), 'target-conversation');
    storage.setItem(joyCodeConversationKey(base.timelineProjectId), 'unrelated-conversation');
    const logRows = (key: string) => JSON.parse(storage.getItem(key) ?? '{}').projects;
    expect(logRows(WORKFLOW_GRAPH_LOG_KEY)[entry.timelineProjectId]).toBeDefined();
    expect(logRows(CREATIVE_ARTIFACT_LOG_KEY)[entry.timelineProjectId]).toBeDefined();

    purgeLocalProject(storage, entry);
    expect(logRows(WORKFLOW_GRAPH_LOG_KEY)[entry.timelineProjectId]).toBeUndefined();
    expect(logRows(CREATIVE_ARTIFACT_LOG_KEY)[entry.timelineProjectId]).toBeUndefined();
    expect(storage.getItem(joyCodeConversationKey(entry.timelineProjectId))).toBeNull();
    expect(storage.getItem(joyCodeConversationKey(base.timelineProjectId))).toBe(
      'unrelated-conversation',
    );
    expect(getCatalogProject(storage, base.id)).toEqual(base);
  });

  it('purges checkpoint prefixes for an embedded Unicode timeline ID without constructing an invalid key', () => {
    const storage = memoryStorage();
    const entry = createEntry(storage, 'catalog-safe');
    const timelineProjectId = 'embedded timeline Ω';
    const unsafeCheckpointKey = `${JOY_AGENT_RUN_CHECKPOINT_STORAGE_PREFIX}:${encodeURIComponent(timelineProjectId)}:legacy-session-checkpoint`;
    const peerCheckpointKey = `${JOY_AGENT_RUN_CHECKPOINT_STORAGE_PREFIX}:peer-project:peer-session`;
    storage.setItem(unsafeCheckpointKey, 'private checkpoint');
    storage.setItem(peerCheckpointKey, 'peer checkpoint');

    purgeLocalProject(storage, { ...entry, timelineProjectId });

    expect(storage.getItem(unsafeCheckpointKey)).toBeNull();
    expect(storage.getItem(peerCheckpointKey)).toBe('peer checkpoint');
  });

  it('moves a project to Trash, restores it, and purges only the target data', () => {
    const storage = memoryStorage();
    const first = createEntry(storage, 'first-project');
    const second = createEntry(storage, 'second-project');
    storage.setItem(joyCodeConversationKey(first.id), JSON.stringify({ version: 1 }));
    storage.setItem(joyCodeHistoryKey(first.id), JSON.stringify([]));
    storage.setItem(
      joyCodeSessionStoreKey(first.id),
      JSON.stringify({
        version: 2,
        projectId: first.id,
        activeSessionId: 'session',
        sessions: [],
      }),
    );
    storage.setItem(
      joyCodeSessionStoreKey(second.id),
      JSON.stringify({
        version: 2,
        projectId: second.id,
        activeSessionId: 'session',
        sessions: [],
      }),
    );
    trashLocalProject(storage, first);
    expect(listCatalogProjects(storage).map((item) => item.id)).toEqual(['second-project']);
    expect(listTrashedCatalogProjects(storage).map((item) => item.id)).toEqual(['first-project']);
    restoreLocalProject(storage, first);
    expect(listCatalogProjects(storage).map((item) => item.id)).toContain('first-project');
    trashLocalProject(storage, first);
    purgeLocalProject(storage, first);
    expect(getCatalogProject(storage, first.id)).toBeUndefined();
    expect(getCatalogProject(storage, second.id)?.title).toBe('Source project');
    expect(storage.getItem(joyCodeConversationKey(first.id))).toBeNull();
    expect(storage.getItem(joyCodeHistoryKey(first.id))).toBeNull();
    expect(storage.getItem(joyCodeSessionStoreKey(first.id))).toBeNull();
    expect(storage.getItem(joyCodeSessionStoreKey(second.id))).not.toBeNull();
    expect(
      new EditorSession(
        storage,
        createBlankProjectDocuments(second.id, second.title).timeline,
        createBlankProjectDocuments(second.id, second.title).visual,
      ).timelineProject.id,
    ).toBe(second.id);
  });
});
