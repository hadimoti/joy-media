import { describe, expect, it } from 'vitest';
import type { ArtifactStore } from '@joy-media/commands';
import {
  DUAL_LENS_FLAG_KEY,
  emptyLookInstancesDocument,
  type WorkflowGraphV2,
} from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import {
  EditorSession,
  TIMELINE_PROJECT_LOG_KEY,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
} from './editor-session.js';
import {
  acquireProjectWriter,
  type OriginWriterLock,
  type OriginWriterLockManager,
  type ProjectWriterStorage,
} from './project-writer.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import {
  ADOPTED_NATIVE_DRAFT_DATA_PREFIX,
  adoptedNativeDraftPointerKey,
  adoptNativeEditorSessionDraft,
  loadAdoptedNativeEditorSessionDraft,
  purgeAdoptedNativeEditorSessionDraft,
} from './native-editor-draft-adoption.js';

class MemoryStorage implements ProjectWriterStorage {
  readonly values = new Map<string, string>();
  failWhen: ((key: string) => boolean) | undefined;

  get length(): number {
    return this.values.size;
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failWhen?.(key)) throw new Error('quota denied');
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
  const result = await acquireProjectWriter({ storage, lockManager: new RetainedLockManager() });
  if (result.kind !== 'owned') throw new Error(`unexpected writer result: ${result.kind}`);
  return result.writer;
}

function entry(id = 'catalog-adopt'): ProjectCatalogEntry {
  return {
    id,
    title: 'Adopt me',
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
    timelineProjectId: `${id}-timeline`,
    visualProjectId: `${id}-visual`,
  };
}

function bundle(
  project: ProjectCatalogEntry,
  title: string,
  optional: 'absent' | 'present' = 'absent',
): ProjectDocumentBundle {
  const graph: WorkflowGraphV2 = { schemaVersion: 1, nodes: [], edges: [] };
  const artifacts: ArtifactStore = { artifacts: {}, versions: {} };
  return {
    timeline: { ...emptySpikeProject(), id: project.timelineProjectId },
    visual: { ...createLegacyAnimationFixture(), id: project.visualProjectId, title },
    ...(optional === 'present' ? { graph, artifacts } : {}),
    lookInstances: emptyLookInstancesDocument(project.timelineProjectId),
  };
}

function snapshotLegacyRows(storage: MemoryStorage, project: ProjectCatalogEntry) {
  return {
    timeline: storage.getItem(TIMELINE_PROJECT_LOG_KEY),
    visual: storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY),
  };
}

describe('native EditorSession draft adoption', () => {
  it.each(['absent', 'present'] as const)(
    'publishes a durable writable namespace and reopens exact %s optional documents',
    async (optional) => {
      const storage = new MemoryStorage();
      const project = entry();
      const legacy = bundle(project, 'Legacy');
      new EditorSession(storage, legacy.timeline, legacy.visual);
      const legacyBefore = snapshotLegacyRows(storage, project);
      if (optional === 'absent') storage.setItem(DUAL_LENS_FLAG_KEY, 'on');
      const native = bundle(project, 'Native', optional);
      const writer = await acquireWriter(storage);
      try {
        const adopted = adoptNativeEditorSessionDraft(storage, project, native, writer);
        expect(adopted.bundle).toEqual(native);
        expect(storage.getItem(TIMELINE_PROJECT_LOG_KEY)).toBe(legacyBefore.timeline);
        expect(storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(legacyBefore.visual);
        expect(storage.getItem(adoptedNativeDraftPointerKey(project.id))).not.toBeNull();
        expect(adopted.storage).not.toBe(storage);
        adopted.session.replaceVisualProject({
          ...adopted.session.visualProject,
          title: 'Draft edit',
        });
        expect(adopted.session.visualProject.title).toBe('Draft edit');
      } finally {
        await writer.release();
      }

      const reopenedWriter = await acquireWriter(storage);
      try {
        const reopened = loadAdoptedNativeEditorSessionDraft(storage, project, reopenedWriter);
        expect(reopened.kind).toBe('found');
        if (reopened.kind !== 'found') throw new Error(`unexpected load: ${reopened.kind}`);
        expect(reopened.draft.bundle?.visual.title).toBe('Draft edit');
        expect(reopened.draft.graphState).toBe(optional === 'present' ? 'loaded' : 'absent');
        expect(reopened.draft.artifactState).toBe(optional === 'present' ? 'loaded' : 'absent');
        expect(storage.getItem(TIMELINE_PROJECT_LOG_KEY)).toBe(legacyBefore.timeline);
        expect(storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(legacyBefore.visual);
      } finally {
        await reopenedWriter.release();
      }
    },
  );

  it('keeps the previous pointer and legacy bytes when a staged namespace write hits quota', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const legacy = bundle(project, 'Legacy');
    new EditorSession(storage, legacy.timeline, legacy.visual);
    const legacyBefore = snapshotLegacyRows(storage, project);
    const firstWriter = await acquireWriter(storage);
    try {
      adoptNativeEditorSessionDraft(storage, project, bundle(project, 'First'), firstWriter);
    } finally {
      await firstWriter.release();
    }
    const pointerKey = adoptedNativeDraftPointerKey(project.id);
    const pointerBefore = storage.getItem(pointerKey);
    const writer = await acquireWriter(storage);
    storage.failWhen = (key) => key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX);
    try {
      expect(() =>
        adoptNativeEditorSessionDraft(storage, project, bundle(project, 'Second'), writer),
      ).toThrow(/draft|quota/i);
      expect(storage.getItem(pointerKey)).toBe(pointerBefore);
      expect(storage.getItem(TIMELINE_PROJECT_LOG_KEY)).toBe(legacyBefore.timeline);
      expect(storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(legacyBefore.visual);
    } finally {
      storage.failWhen = undefined;
      await writer.release();
    }
    const reopenWriter = await acquireWriter(storage);
    try {
      const reopened = loadAdoptedNativeEditorSessionDraft(storage, project, reopenWriter);
      expect(reopened.kind).toBe('found');
      if (reopened.kind === 'found') expect(reopened.draft.bundle?.visual.title).toBe('First');
    } finally {
      await reopenWriter.release();
    }
  });

  it('does not publish a partial namespace when pointer publication fails', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const writer = await acquireWriter(storage);
    storage.failWhen = (key) => key === adoptedNativeDraftPointerKey(project.id);
    try {
      expect(() =>
        adoptNativeEditorSessionDraft(storage, project, bundle(project, 'Native'), writer),
      ).toThrow(/draft|quota/i);
      expect(storage.getItem(adoptedNativeDraftPointerKey(project.id))).toBeNull();
      expect(
        [...storage.values.keys()].filter((key) =>
          key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX),
        ),
      ).not.toHaveLength(0);
      storage.failWhen = undefined;
      const retry = adoptNativeEditorSessionDraft(
        storage,
        project,
        bundle(project, 'Retry'),
        writer,
      );
      expect(retry.bundle?.visual.title).toBe('Retry');
      expect(
        [...storage.values.keys()].filter((key) =>
          key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX),
        ),
      ).toHaveLength(3);
    } finally {
      storage.failWhen = undefined;
      await writer.release();
    }
  });

  it('isolates adoption pointers and writable rows by catalog project ID', async () => {
    const storage = new MemoryStorage();
    const projectA = entry('catalog-a');
    const projectB = entry('catalog-b');
    const writer = await acquireWriter(storage);
    try {
      adoptNativeEditorSessionDraft(storage, projectA, bundle(projectA, 'A'), writer);
      adoptNativeEditorSessionDraft(storage, projectB, bundle(projectB, 'B'), writer);
      expect(storage.getItem(adoptedNativeDraftPointerKey(projectA.id))).not.toBeNull();
      expect(storage.getItem(adoptedNativeDraftPointerKey(projectB.id))).not.toBeNull();
      const openedA = loadAdoptedNativeEditorSessionDraft(storage, projectA, writer);
      const openedB = loadAdoptedNativeEditorSessionDraft(storage, projectB, writer);
      expect(openedA.kind).toBe('found');
      expect(openedB.kind).toBe('found');
      if (openedA.kind === 'found' && openedB.kind === 'found') {
        expect(openedA.draft.bundle?.visual.title).toBe('A');
        expect(openedB.draft.bundle?.visual.title).toBe('B');
      }
    } finally {
      await writer.release();
    }
  });

  it('accepts equivalent bundles with different property insertion order', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const native = bundle(project, 'Equivalent', 'present');
    const reordered = reverseObjectKeys(native) as ProjectDocumentBundle;
    const writer = await acquireWriter(storage);
    try {
      const adopted = adoptNativeEditorSessionDraft(storage, project, reordered, writer);
      expect(adopted.bundle).toEqual(native);
    } finally {
      await writer.release();
    }
  });

  it('revokes an older returned session after the pointer advances in the same writer life', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const writer = await acquireWriter(storage);
    try {
      const oldGeneration = adoptNativeEditorSessionDraft(
        storage,
        project,
        bundle(project, 'Old generation'),
        writer,
      );
      const current = adoptNativeEditorSessionDraft(
        storage,
        project,
        bundle(project, 'Current generation'),
        writer,
      );
      expect(() =>
        oldGeneration.session.replaceVisualProject({
          ...oldGeneration.session.visualProject,
          title: 'Stale write',
        }),
      ).toThrow(/no longer the active generation/i);
      expect(() => oldGeneration.storage.setItem('arbitrary', 'stale')).toThrow(
        /no longer the active generation/i,
      );
      expect(current.bundle?.visual.title).toBe('Current generation');
      const reopened = loadAdoptedNativeEditorSessionDraft(storage, project, writer);
      expect(reopened.kind).toBe('found');
      if (reopened.kind === 'found')
        expect(reopened.draft.bundle?.visual.title).toBe('Current generation');
    } finally {
      await writer.release();
    }
  });

  it('purges every owned generation and pointer while leaving legacy logs intact', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const legacy = bundle(project, 'Legacy');
    new EditorSession(storage, legacy.timeline, legacy.visual);
    const legacyBefore = snapshotLegacyRows(storage, project);
    const writer = await acquireWriter(storage);
    try {
      adoptNativeEditorSessionDraft(storage, project, bundle(project, 'First'), writer);
      adoptNativeEditorSessionDraft(storage, project, bundle(project, 'Second'), writer);
      storage.setItem(
        `${ADOPTED_NATIVE_DRAFT_DATA_PREFIX}${encodeURIComponent(project.id)}:99:orphan`,
        'orphan',
      );
      expect(purgeAdoptedNativeEditorSessionDraft(storage, project, writer)).toEqual({
        kind: 'purged',
      });
      expect(storage.getItem(adoptedNativeDraftPointerKey(project.id))).toBeNull();
      expect(
        [...storage.values.keys()].some((key) =>
          key.startsWith(`${ADOPTED_NATIVE_DRAFT_DATA_PREFIX}${encodeURIComponent(project.id)}:`),
        ),
      ).toBe(false);
      expect(storage.getItem(TIMELINE_PROJECT_LOG_KEY)).toBe(legacyBefore.timeline);
      expect(storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)).toBe(legacyBefore.visual);
    } finally {
      await writer.release();
    }
  });

  it('reports a missing pointer explicitly and does not initialize storage on load', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const writer = await acquireWriter(storage);
    const before = [...storage.values.entries()];
    try {
      expect(loadAdoptedNativeEditorSessionDraft(storage, project, writer)).toEqual({
        kind: 'missing',
      });
      expect([...storage.values.entries()]).toEqual(before);
    } finally {
      await writer.release();
    }
  });

  it('refuses to overwrite an unsupported pointer schema', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const pointerKey = adoptedNativeDraftPointerKey(project.id);
    const futurePointer = JSON.stringify({ version: 2, catalogProjectId: project.id });
    storage.setItem(pointerKey, futurePointer);
    const before = [...storage.values.entries()];
    const writer = await acquireWriter(storage);
    const afterFence = [...storage.values.entries()];
    try {
      expect(() =>
        adoptNativeEditorSessionDraft(storage, project, bundle(project, 'Native'), writer),
      ).toThrow(/refusing to replace/i);
      expect(storage.getItem(pointerKey)).toBe(futurePointer);
      expect(
        [...storage.values.entries()].filter(
          ([key]) => key !== 'joy-media.project-writer-fence.v1',
        ),
      ).toEqual(afterFence.filter(([key]) => key !== 'joy-media.project-writer-fence.v1'));
      expect(before.some(([key]) => key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX))).toBe(false);
    } finally {
      await writer.release();
    }
  });

  it('preserves writer fencing and rejects a bundle outside the catalog binding', async () => {
    const storage = new MemoryStorage();
    const project = entry();
    const writer = await acquireWriter(storage);
    await writer.release();
    const afterRelease = [...storage.values.entries()];
    expect(() =>
      adoptNativeEditorSessionDraft(storage, project, bundle(project, 'Native'), writer),
    ).toThrow(/writer/i);
    expect([...storage.values.entries()]).toEqual(afterRelease);

    const currentWriter = await acquireWriter(storage);
    const mismatched = {
      ...bundle(project, 'Wrong binding'),
      visual: { ...bundle(project, 'Wrong binding').visual, id: 'other-visual' },
    };
    const beforeMismatch = [...storage.values.entries()];
    try {
      expect(() =>
        adoptNativeEditorSessionDraft(storage, project, mismatched, currentWriter),
      ).toThrow(/catalog project bindings/i);
      expect([...storage.values.entries()]).toEqual(beforeMismatch);
    } finally {
      await currentWriter.release();
    }
  });
});

function reverseObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, item]) => [key, reverseObjectKeys(item)]),
  );
}
