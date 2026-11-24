// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyLookInstancesDocument } from '@joy-media/project-schema';
import { DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import type { WorkflowNodeV2 } from '@joy-media/project-schema';
import type { GraphTransaction } from '@joy-media/commands';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import { DesktopProjectOpenGate } from './desktop-project-open.js';
import type { DesktopProjectSaveStatus } from './desktop-project-open.js';
import type { ProjectHeadLifecycle } from './project-head-lifecycle.js';
import { TIMELINE_PROJECT_LOG_KEY, VISUAL_OBJECT_PROJECT_LOG_KEY } from './editor-session.js';
import {
  getCatalogProject,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import { loadAdoptedNativeEditorSessionDraft } from './native-editor-draft-adoption.js';
import type { AdoptedNativeDraftSession } from './native-editor-draft-adoption.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MemoryStorage implements ProjectWriterStorage {
  readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
}

const entry: ProjectCatalogEntry = {
  id: 'catalog-adoption-gate',
  title: 'Local copy',
  createdAt: '2026-11-24T00:00:00.000Z',
  updatedAt: '2026-11-24T00:00:00.000Z',
  timelineProjectId: 'timeline-adoption-gate',
  visualProjectId: 'visual-adoption-gate',
};
const nativeBundle: ProjectDocumentBundle = {
  timeline: { ...emptySpikeProject(), id: entry.timelineProjectId },
  visual: { ...createLegacyAnimationFixture(), id: entry.visualProjectId, title: 'External edit' },
  lookInstances: emptyLookInstancesDocument(entry.timelineProjectId),
};

const graphNode: WorkflowNodeV2 = {
  id: 'adopted-first-graph-edit',
  type: 'analysis.transcribe',
  schemaVersion: 1,
  label: 'First optional edit',
  inputs: [{ id: 'in', label: 'Audio', dataType: 'AudioArtifact', required: true }],
  outputs: [{ id: 'out', label: 'Transcript', dataType: 'Transcript', required: true }],
  config: {},
  executionPolicy: { requiredCapabilities: ['timeline.read'], requiresApproval: false },
};
const firstGraphEdit: GraphTransaction = {
  label: 'First graph edit',
  commands: [{ type: 'graph.node.create', payload: { node: graphNode } }],
};

let mounted: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  mounted?.remove();
  mounted = undefined;
  root = undefined;
});

describe('Desktop project open adoption', () => {
  it('adopts native-newer into writable namespaced session and keeps legacy rows byte exact', async () => {
    const storage = new MemoryStorage();
    const existingCard = {
      ...entry,
      canvas: { width: 640, height: 360 },
      durationUs: 4_000_000,
    };
    upsertCatalogProject(storage, existingCard);
    storage.setItem(DUAL_LENS_FLAG_KEY, 'on');
    storage.setItem(TIMELINE_PROJECT_LOG_KEY, '{"legacy":"timeline"}');
    storage.setItem(VISUAL_OBJECT_PROJECT_LOG_KEY, '{"legacy":"visual"}');
    const before = [
      storage.getItem(TIMELINE_PROJECT_LOG_KEY),
      storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY),
    ];
    const writer = {
      assertActive: () => undefined,
      guardStorage: (value: ProjectWriterStorage) => value,
      release: async () => undefined,
      fence: 1,
    } as unknown as ProjectWriterHandle;
    const first = {
      open: vi.fn(async () => ({
        kind: 'native-newer',
        projectId: entry.id,
        previousRevision: 'rev-1',
        headRevision: 'rev-2',
        headBundle: nativeBundle,
        localBundle: nativeBundle,
      })),
      save: vi.fn(async () => ({ kind: 'saved', revision: 'rev-3' })),
      cancel: vi.fn(),
    } as unknown as ProjectHeadLifecycle;
    const verify = {
      open: vi.fn(async () => ({
        kind: 'bound',
        projectId: entry.id,
        revision: 'rev-2',
        bundle: nativeBundle,
        localState: 'matched',
      })),
      save: vi
        .fn()
        .mockResolvedValueOnce({ kind: 'saved', revision: 'rev-3' })
        .mockResolvedValueOnce({ kind: 'saved', revision: 'rev-approved' }),
      confirmProjectedHead: vi.fn(async () => true),
      cancel: vi.fn(),
    } as unknown as ProjectHeadLifecycle;
    let activeDraft: AdoptedNativeDraftSession | undefined;
    let saveStatus: DesktopProjectSaveStatus | undefined;
    const createLifecycle = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(verify);
    mounted = document.createElement('div');
    document.body.append(mounted);
    root = createRoot(mounted);
    await act(async () => {
      root?.render(
        createElement(DesktopProjectOpenGate, {
          entry,
          createLifecycle,
          storage,
          writer,
          onBack: () => undefined,
          children: (status, draft) => {
            activeDraft = draft;
            saveStatus = status;
            return createElement(
              'output',
              { 'data-adopted': String(draft !== undefined) },
              draft?.session.visualProject.title ?? 'waiting',
            );
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mounted.querySelector('output')?.textContent).toBe('External edit');
    expect(mounted.querySelector('output')?.getAttribute('data-adopted')).toBe('true');
    expect(getCatalogProject(storage, entry.id)).toEqual({
      ...existingCard,
      title: 'External edit',
    });
    expect(verify.open).toHaveBeenCalledOnce();
    if (activeDraft === undefined || saveStatus === undefined)
      throw new Error('adopted workspace did not mount');
    activeDraft.session.replaceVisualProject({
      ...activeDraft.session.visualProject,
      title: 'Desktop edit',
    });
    activeDraft.session.dispatchGraph(firstGraphEdit);
    await act(async () => {
      saveStatus?.requestSave();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((verify.save as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toMatchObject({
      visual: { title: 'Desktop edit' },
      graph: { nodes: [{ id: graphNode.id }] },
    });
    const reopened = loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
    expect(reopened.kind).toBe('found');
    if (reopened.kind === 'found') expect(reopened.draft.bundle?.visual.title).toBe('Desktop edit');
    if (reopened.kind === 'found')
      expect(reopened.draft.bundle?.graph?.nodes[0]?.id).toBe(graphNode.id);
    expect(saveStatus.confirmedRevision).toBe('rev-3');
    if (reopened.kind !== 'found' || reopened.draft.bundle === undefined)
      throw new Error('missing test draft');
    const confirmedBundle = reopened.draft.bundle;
    await act(async () => {
      expect(await saveStatus?.acceptProjectedHead(confirmedBundle, 'rev-approved')).toBe(false);
      const release = saveStatus?.beginApprovedWrite();
      expect(release).toBeTypeOf('function');
      expect(saveStatus?.beginApprovedWrite()).toBeUndefined();
      saveStatus?.requestSave();
      expect(verify.save).toHaveBeenCalledOnce();
      expect(await saveStatus?.acceptProjectedHead(confirmedBundle, 'rev-approved')).toBe(true);
      expect(verify.save).toHaveBeenCalledOnce();
      release?.();
      release?.();
    });
    expect(saveStatus.confirmedRevision).toBe('rev-approved');
    expect(verify.confirmProjectedHead).toHaveBeenCalledWith(
      confirmedBundle,
      'rev-approved',
      expect.any(Function),
    );
    expect(verify.save).toHaveBeenCalledTimes(2);
    expect([
      storage.getItem(TIMELINE_PROJECT_LOG_KEY),
      storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY),
    ]).toEqual(before);
  });
});
