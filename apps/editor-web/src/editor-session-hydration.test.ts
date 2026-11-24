import { describe, expect, it } from 'vitest';
import type { ArtifactStore } from '@joy-media/commands';
import { emptyLookInstancesDocument, type WorkflowGraphV2 } from '@joy-media/project-schema';
import type { BrowserKeyValueStore, ProjectDocumentBundle } from '@joy-media/project-persistence';
import { createBlankProjectDocuments } from './project-factory.js';
import { agentIdempotencyStorageKey } from './agent-idempotency-store.js';
import {
  EditorSession,
  LOOK_INSTANCES_LOG_KEY,
  TIMELINE_PROJECT_LOG_KEY,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
  WORKFLOW_GRAPH_LOG_KEY,
  CREATIVE_ARTIFACT_LOG_KEY,
  editorSessionCompoundJournalKey,
} from './editor-session.js';
import {
  acquireProjectWriter,
  type OriginWriterLock,
  type OriginWriterLockManager,
  type ProjectWriterStorage,
} from './project-writer.js';
import {
  hydrateLegacyEditorSessionDraft,
  hydrateNativeEditorSessionDraft,
} from './editor-session-hydration.js';
import type { ProjectCatalogEntry } from './project-catalog.js';

class MemoryStorage implements ProjectWriterStorage {
  readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
}

class RetainedLockManager implements OriginWriterLockManager {
  async request<T>(
    name: string,
    _options: { readonly mode: 'exclusive'; readonly ifAvailable: true },
    callback: (lock: OriginWriterLock | null) => T | Promise<T>,
  ): Promise<T> {
    return callback({ name, mode: 'exclusive' });
  }
}

async function acquireWriter(storage: MemoryStorage) {
  const acquired = await acquireProjectWriter({
    storage,
    lockManager: new RetainedLockManager(),
  });
  if (acquired.kind !== 'owned') throw new Error(`unexpected writer result: ${acquired.kind}`);
  return acquired.writer;
}

function boundDocuments(timelineId: string, visualId: string, title: string) {
  return {
    timeline: { ...createBlankProjectDocuments(timelineId, title).timeline, id: timelineId },
    visual: { ...createBlankProjectDocuments(visualId, title).visual, id: visualId },
  };
}

function entry(timelineId: string, visualId: string): ProjectCatalogEntry {
  return {
    id: 'catalog-project',
    title: 'Catalog title',
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
    timelineProjectId: timelineId,
    visualProjectId: visualId,
  };
}

function storageSnapshot(storage: MemoryStorage): readonly (readonly [string, string])[] {
  return [...storage.values.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function projectRow(storage: BrowserKeyValueStore, key: string, id: string): unknown {
  const raw = storage.getItem(key);
  if (raw === null) return undefined;
  return (JSON.parse(raw) as { projects?: Record<string, unknown> }).projects?.[id];
}

function checksum(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function writeSnapshot(
  storage: MemoryStorage,
  key: string,
  projectId: string,
  payload: unknown,
  schemaVersion: number,
) {
  const raw = storage.getItem(key);
  const database =
    raw === null ? { projects: {} } : (JSON.parse(raw) as { projects: Record<string, unknown> });
  database.projects[projectId] = {
    snapshots: [{ revision: 1, schemaVersion, payload, checksum: checksum(payload) }],
    transactions: [],
  };
  storage.setItem(key, JSON.stringify(database));
}

describe('EditorSession hydration drafts', () => {
  it('reads a full legacy bundle under the writer fence, recovers journals in the overlay, and leaves browser storage untouched', async () => {
    const storage = new MemoryStorage();
    const timelineId = 'bound-timeline';
    const visualId = 'bound-visual';
    const initial = boundDocuments(timelineId, visualId, 'Legacy title');
    const legacyGraph: WorkflowGraphV2 = { schemaVersion: 1, nodes: [], edges: [] };
    const legacyArtifacts: ArtifactStore = { artifacts: {}, versions: {} };
    const originalSession = new EditorSession(storage, initial.timeline, initial.visual, {
      graph: legacyGraph,
      artifacts: legacyArtifacts,
    });
    const timelineBefore = projectRow(storage, TIMELINE_PROJECT_LOG_KEY, timelineId);
    const visualBefore = projectRow(storage, VISUAL_OBJECT_PROJECT_LOG_KEY, visualId);
    originalSession.replaceVisualProject({
      ...originalSession.visualProject,
      title: 'Uncommitted after image',
    });
    const visualAfter = projectRow(storage, VISUAL_OBJECT_PROJECT_LOG_KEY, visualId);
    expect(visualAfter).not.toEqual(visualBefore);

    const preparedJournal = {
      version: 2,
      state: 'prepared',
      projectId: timelineId,
      previous: [
        {
          storageKey: TIMELINE_PROJECT_LOG_KEY,
          projectId: timelineId,
          storageKind: 'project-log',
          serialized: JSON.stringify(timelineBefore),
        },
        {
          storageKey: VISUAL_OBJECT_PROJECT_LOG_KEY,
          projectId: visualId,
          storageKind: 'project-log',
          serialized: JSON.stringify(visualBefore),
        },
      ],
    };
    const journalKey = editorSessionCompoundJournalKey(timelineId);
    storage.setItem(journalKey, JSON.stringify(preparedJournal));
    const writer = await acquireWriter(storage);
    const originalBytes = storageSnapshot(storage);
    try {
      const draft = hydrateLegacyEditorSessionDraft(storage, entry(timelineId, visualId), writer);
      expect(draft.bundle?.timeline.id).toBe(timelineId);
      expect(draft.bundle?.visual.id).toBe(visualId);
      expect(draft.bundle?.visual.title).toBe('Legacy title');
      expect(draft.graphState).toBe('loaded');
      expect(draft.artifactState).toBe('loaded');
      expect(draft.bundle?.graph).toEqual(legacyGraph);
      expect(draft.bundle?.artifacts).toEqual(legacyArtifacts);
      expect(draft.bundle?.lookInstances).toEqual(emptyLookInstancesDocument(timelineId));
      expect(draft.storage).not.toBe(storage);
      expect(draft.storage.getItem(journalKey)).toBeNull();
      expect(storageSnapshot(storage)).toEqual(originalBytes);
    } finally {
      await writer.release();
    }
  });

  it('reports a corrupt legacy optional document without mutating its original bytes', async () => {
    const storage = new MemoryStorage();
    const timelineId = 'corrupt-timeline';
    const visualId = 'corrupt-visual';
    const initial = boundDocuments(timelineId, visualId, 'Legacy title');
    new EditorSession(storage, initial.timeline, initial.visual, {
      graph: { schemaVersion: 1, nodes: [], edges: [] },
    });
    const raw = storage.getItem(WORKFLOW_GRAPH_LOG_KEY)!;
    const database = JSON.parse(raw) as {
      projects: Record<string, { snapshots: { checksum: string }[] }>;
    };
    database.projects[timelineId]!.snapshots[0]!.checksum = 'broken';
    storage.setItem(WORKFLOW_GRAPH_LOG_KEY, JSON.stringify(database));
    const writer = await acquireWriter(storage);
    const originalBytes = storageSnapshot(storage);
    try {
      const draft = hydrateLegacyEditorSessionDraft(storage, entry(timelineId, visualId), writer);
      expect(draft.graphState).toBe('corrupt');
      expect(draft.bundle).toBeUndefined();
      expect(draft.recoveryWarnings.join('\n')).toMatch(/workflow graph/i);
      expect(storageSnapshot(storage)).toEqual(originalBytes);
    } finally {
      await writer.release();
    }
  });

  it.each([
    ['graph', WORKFLOW_GRAPH_LOG_KEY],
    ['artifacts', CREATIVE_ARTIFACT_LOG_KEY],
  ])(
    'marks a legacy %s transaction-only row corrupt and keeps the other optional document',
    async (label, key) => {
      const storage = new MemoryStorage();
      const timelineId = `transaction-only-${label}`;
      const visualId = `transaction-only-visual-${label}`;
      const initial = boundDocuments(timelineId, visualId, 'Legacy title');
      const graph: WorkflowGraphV2 = { schemaVersion: 1, nodes: [], edges: [] };
      const artifacts: ArtifactStore = { artifacts: {}, versions: {} };
      new EditorSession(storage, initial.timeline, initial.visual, { graph, artifacts });
      const database = JSON.parse(storage.getItem(key)!) as {
        projects: Record<string, { snapshots: unknown[]; transactions: unknown[] }>;
      };
      database.projects[timelineId]!.snapshots = [];
      database.projects[timelineId]!.transactions = [
        { revision: 1, payload: {}, checksum: 'record-only' },
      ];
      storage.setItem(key, JSON.stringify(database));
      const writer = await acquireWriter(storage);
      const originalBytes = storageSnapshot(storage);
      try {
        const draft = hydrateLegacyEditorSessionDraft(storage, entry(timelineId, visualId), writer);
        expect(label === 'graph' ? draft.graphState : draft.artifactState).toBe('corrupt');
        expect(label === 'graph' ? draft.artifactState : draft.graphState).toBe('loaded');
        expect(draft.bundle).toBeUndefined();
        expect(draft.recoveryWarnings.join('\n')).toMatch(
          new RegExp(label === 'graph' ? 'graph' : 'artifact', 'i'),
        );
        expect(storageSnapshot(storage)).toEqual(originalBytes);
      } finally {
        await writer.release();
      }
    },
  );

  it.each([
    ['timeline', TIMELINE_PROJECT_LOG_KEY, 'required-timeline'],
    ['visual', VISUAL_OBJECT_PROJECT_LOG_KEY, 'required-visual'],
    ['Looks', LOOK_INSTANCES_LOG_KEY, 'required-timeline'],
  ])(
    'rejects malformed targeted %s rows instead of seeding a blank bundle',
    async (_label, key, projectId) => {
      const storage = new MemoryStorage();
      const ids = { timelineId: 'required-timeline', visualId: 'required-visual' };
      const initial = boundDocuments(ids.timelineId, ids.visualId, 'Legacy title');
      new EditorSession(storage, initial.timeline, initial.visual);
      storage.setItem(
        key,
        JSON.stringify({ projects: { [projectId]: { snapshots: [null], transactions: [] } } }),
      );
      const writer = await acquireWriter(storage);
      const originalBytes = storageSnapshot(storage);
      try {
        expect(() =>
          hydrateLegacyEditorSessionDraft(storage, entry(ids.timelineId, ids.visualId), writer),
        ).toThrow(/corrupt|invalid/i);
        expect(storageSnapshot(storage)).toEqual(originalBytes);
      } finally {
        await writer.release();
      }
    },
  );

  it('withholds the complete bundle when required recovery emitted warnings', async () => {
    const storage = new MemoryStorage();
    const timelineId = 'warn-timeline';
    const visualId = 'warn-visual';
    const initial = boundDocuments(timelineId, visualId, 'Legacy title');
    new EditorSession(storage, initial.timeline, initial.visual);
    const raw = storage.getItem(TIMELINE_PROJECT_LOG_KEY)!;
    const database = JSON.parse(raw) as {
      projects: Record<
        string,
        {
          snapshots: {
            checksum: string;
            revision: number;
            schemaVersion: number;
            payload: unknown;
          }[];
        }
      >;
    };
    const snapshots = database.projects[timelineId]!.snapshots;
    snapshots.push({ ...snapshots[0]!, revision: snapshots[0]!.revision + 1, checksum: 'broken' });
    storage.setItem(TIMELINE_PROJECT_LOG_KEY, JSON.stringify(database));
    const writer = await acquireWriter(storage);
    try {
      const draft = hydrateLegacyEditorSessionDraft(storage, entry(timelineId, visualId), writer);
      expect(draft.recoveryWarnings.join('\n')).toMatch(/snapshot revision/i);
      expect(draft.bundle).toBeUndefined();
    } finally {
      await writer.release();
    }
  });

  it('rejects present required log rows with no snapshot instead of treating them as absent', async () => {
    const storage = new MemoryStorage();
    const timelineId = 'empty-row-timeline';
    const visualId = 'empty-row-visual';
    const initial = boundDocuments(timelineId, visualId, 'Legacy title');
    new EditorSession(storage, initial.timeline, initial.visual);
    storage.setItem(
      TIMELINE_PROJECT_LOG_KEY,
      JSON.stringify({ projects: { [timelineId]: { snapshots: [], transactions: [] } } }),
    );
    const writer = await acquireWriter(storage);
    const originalBytes = storageSnapshot(storage);
    try {
      expect(() =>
        hydrateLegacyEditorSessionDraft(storage, entry(timelineId, visualId), writer),
      ).toThrow(/recoverable snapshots/i);
      expect(storageSnapshot(storage)).toEqual(originalBytes);
    } finally {
      await writer.release();
    }
  });

  it.each([
    ['timeline', TIMELINE_PROJECT_LOG_KEY],
    ['visual', VISUAL_OBJECT_PROJECT_LOG_KEY],
    ['Looks', LOOK_INSTANCES_LOG_KEY],
  ])(
    'rejects a recovered %s document whose embedded id differs from its catalog binding',
    async (label, key) => {
      const storage = new MemoryStorage();
      const timelineId = 'bound-timeline';
      const visualId = 'bound-visual';
      const initial = boundDocuments(timelineId, visualId, 'Legacy title');
      new EditorSession(storage, initial.timeline, initial.visual);
      const wrongId = 'other-payload-id';
      const payload =
        label === 'timeline'
          ? { ...initial.timeline, id: wrongId }
          : label === 'visual'
            ? { ...initial.visual, id: wrongId }
            : { ...emptyLookInstancesDocument(wrongId), instances: {} };
      const schemaVersion = label === 'timeline' ? 0 : 1;
      const projectId = label === 'visual' ? visualId : timelineId;
      writeSnapshot(storage, key, projectId, payload, schemaVersion);
      const writer = await acquireWriter(storage);
      try {
        expect(() =>
          hydrateLegacyEditorSessionDraft(storage, entry(timelineId, visualId), writer),
        ).toThrow(/catalog bindings/i);
      } finally {
        await writer.release();
      }
    },
  );

  it('seeds a native winner over stale bound browser rows while retaining unrelated rows in the BrowserKeyValueStore draft', async () => {
    const storage = new MemoryStorage();
    const timelineId = 'native-timeline';
    const visualId = 'native-visual';
    const initial = boundDocuments(timelineId, visualId, 'Browser stale');
    const staleGraph: WorkflowGraphV2 = {
      schemaVersion: 1,
      nodes: [
        {
          id: 'stale-node',
          type: 'transform.trim',
          label: 'Stale',
          schemaVersion: 1,
          inputs: [],
          outputs: [],
          config: {},
          executionPolicy: { requiredCapabilities: [], requiresApproval: false },
        },
      ],
      edges: [],
    };
    const staleArtifacts: ArtifactStore = { artifacts: {}, versions: {} };
    new EditorSession(storage, initial.timeline, initial.visual, {
      graph: staleGraph,
      artifacts: staleArtifacts,
    });
    const other = boundDocuments('other-timeline', 'other-visual', 'Unrelated');
    new EditorSession(storage, other.timeline, other.visual, {
      graph: { schemaVersion: 1, nodes: [], edges: [] },
      artifacts: { artifacts: {}, versions: {} },
    });
    const receiptKey = agentIdempotencyStorageKey(timelineId);
    storage.setItem(receiptKey, JSON.stringify({ version: 2, records: [], executionReceipts: [] }));
    const writer = await acquireWriter(storage);
    const browserBytes = storageSnapshot(storage);
    try {
      const nativeGraph: WorkflowGraphV2 = {
        schemaVersion: 1,
        nodes: [
          {
            id: 'native-node',
            type: 'transform.trim',
            label: 'Native',
            schemaVersion: 1,
            inputs: [],
            outputs: [],
            config: {},
            executionPolicy: { requiredCapabilities: [], requiresApproval: false },
          },
        ],
        edges: [],
      };
      const nativeBundle: ProjectDocumentBundle = {
        timeline: initial.timeline,
        visual: { ...initial.visual, title: 'Native winner' },
        graph: nativeGraph,
        artifacts: { artifacts: {}, versions: {} },
        lookInstances: emptyLookInstancesDocument(timelineId),
      };
      const draft = hydrateNativeEditorSessionDraft(
        storage,
        entry(timelineId, visualId),
        nativeBundle,
        writer,
      );
      expect(draft.session.timelineProject.id).toBe(timelineId);
      expect(draft.session.visualProject.id).toBe(visualId);
      expect(draft.session.visualProject.title).toBe('Native winner');
      expect(draft.session.workflowGraph.nodes[0]?.id).toBe('native-node');
      expect(projectRow(draft.storage, TIMELINE_PROJECT_LOG_KEY, 'other-timeline')).toBeDefined();
      expect(
        projectRow(draft.storage, VISUAL_OBJECT_PROJECT_LOG_KEY, 'other-visual'),
      ).toBeDefined();
      expect(projectRow(draft.storage, WORKFLOW_GRAPH_LOG_KEY, 'other-timeline')).toBeDefined();
      expect(projectRow(draft.storage, WORKFLOW_GRAPH_LOG_KEY, timelineId)).toBeDefined();
      expect(draft.storage.getItem(receiptKey)).toBeNull();
      expect(storageSnapshot(storage)).toEqual(browserBytes);
      draft.session.replaceVisualProject({
        ...draft.session.visualProject,
        title: 'Native draft edit',
      });
      expect(draft.session.visualProject.title).toBe('Native draft edit');
      expect(storageSnapshot(storage)).toEqual(browserBytes);
    } finally {
      await writer.release();
    }
  });

  it('rejects native bundles whose documents do not match the paired catalog IDs', async () => {
    const storage = new MemoryStorage();
    const writer = await acquireWriter(storage);
    const timelineId = 'expected-timeline';
    const visualId = 'expected-visual';
    const wrong = boundDocuments('wrong-timeline', 'wrong-visual', 'Wrong IDs');
    const bundle: ProjectDocumentBundle = {
      ...wrong,
      lookInstances: emptyLookInstancesDocument('wrong-timeline'),
    };
    try {
      expect(() =>
        hydrateNativeEditorSessionDraft(storage, entry(timelineId, visualId), bundle, writer),
      ).toThrow(/catalog bindings/i);
      expect(storageSnapshot(storage)).toEqual([['joy-media.project-writer-fence.v1', '1']]);
    } finally {
      await writer.release();
    }
  });
});
