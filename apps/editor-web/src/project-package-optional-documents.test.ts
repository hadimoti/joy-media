import { expect, it } from 'vitest';
import { DUAL_LENS_FLAG_KEY, type WorkflowGraphV2 } from '@joy-media/project-schema';
import type { ArtifactStore } from '@joy-media/commands';
import { EditorSession } from './editor-session.js';
import { createBlankProjectDocuments } from './project-factory.js';
import { getCatalogProject, upsertCatalogProject } from './project-catalog.js';
import { createProjectPackage, importProjectPackage } from './project-package.js';
import { readProjectBundle } from './project-lifecycle.js';

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    entries: () => [...values.entries()],
  };
}

it('preserves explicitly supplied graph and artifacts through disabled import, reopen, and autosave', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const sourceId = 'source-bundle';
  const seed = createBlankProjectDocuments(sourceId, 'Bundle QA', at);
  const graph: WorkflowGraphV2 = {
    schemaVersion: 1,
    nodes: [
      {
        id: 'fixture-step',
        type: 'transform.trim',
        label: 'Fixture step',
        schemaVersion: 1,
        inputs: [],
        outputs: [],
        config: {},
        executionPolicy: { requiredCapabilities: [], requiresApproval: false },
      },
    ],
    edges: [],
  };
  const artifacts: ArtifactStore = {
    artifacts: {
      'fixture-artifact': {
        id: 'fixture-artifact',
        kind: 'script',
        schemaVersion: 1,
        revision: 1,
        label: 'Sample',
        contentRef: { type: 'inline', value: 'test line' },
        binding: { type: 'none' },
        provenance: {
          sourceArtifactIds: [],
          inputHashes: [],
          createdBy: { type: 'human', id: 'fixture' },
        },
        createdAt: at,
        updatedAt: at,
      },
    },
    versions: {},
  };
  new EditorSession(source, seed.timeline, seed.visual, { graph, artifacts });
  const sourceEntry = {
    id: sourceId,
    title: 'Bundle QA',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: sourceId,
    visualProjectId: sourceId,
  };
  upsertCatalogProject(source, sourceEntry);
  const authored = await createProjectPackage(sourceEntry, source);

  const target = storage();
  target.setItem(DUAL_LENS_FLAG_KEY, 'off');
  const imported = await importProjectPackage(target, authored, {
    createId: () => 'target-bundle',
    now: () => '2026-11-24T01:00:00.000Z',
  });
  expect(getCatalogProject(target, imported.entry.id)).toEqual(imported.entry);

  // Reopening and an ordinary visual autosave with Dual Lens disabled must not
  // erase explicitly imported optional documents or make editing available.
  const reopenSeed = createBlankProjectDocuments(imported.entry.id, imported.entry.title, at);
  const reopened = new EditorSession(target, reopenSeed.timeline, reopenSeed.visual);
  expect(reopened.graphEnabled).toBe(false);
  expect(() => reopened.dispatchGraph({ label: 'blocked', commands: [] })).toThrow(
    /editing is disabled/,
  );
  expect(() => reopened.dispatchArtifacts({ label: 'blocked', commands: [] })).toThrow(/disabled/);
  reopened.replaceVisualProject({ ...reopened.visualProject, title: 'Autosaved while disabled' });

  const exportedAgain = await createProjectPackage(imported.entry, target);
  expect(exportedAgain.documents.graph?.nodes).toEqual(graph.nodes);
  expect(exportedAgain.documents.artifacts?.artifacts).toEqual(artifacts.artifacts);
});

it('keeps explicit empty documents loaded while absent optional documents stay unavailable', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'empty-bundle';
  const seed = createBlankProjectDocuments(id, 'Empty bundle', at);
  const emptyGraph: WorkflowGraphV2 = { schemaVersion: 1, nodes: [], edges: [] };
  const emptyArtifacts: ArtifactStore = { artifacts: {}, versions: {} };
  new EditorSession(source, seed.timeline, seed.visual, {
    graph: emptyGraph,
    artifacts: emptyArtifacts,
  });
  const entry = {
    id,
    title: 'Empty bundle',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);
  const pkg = await createProjectPackage(entry, source);

  const target = storage();
  target.setItem(DUAL_LENS_FLAG_KEY, 'off');
  const imported = await importProjectPackage(target, pkg, { createId: () => 'empty-target' });
  const reopened = new EditorSession(
    target,
    createBlankProjectDocuments(imported.entry.id, imported.entry.title, at).timeline,
    createBlankProjectDocuments(imported.entry.id, imported.entry.title, at).visual,
  );
  expect(reopened.graphDocumentState).toBe('loaded');
  expect(reopened.artifactDocumentState).toBe('loaded');
  expect(reopened.workflowGraph).toEqual(emptyGraph);
  expect(reopened.artifacts).toEqual(emptyArtifacts);

  const absent = storage();
  absent.setItem(DUAL_LENS_FLAG_KEY, 'off');
  const absentSeed = createBlankProjectDocuments('absent-bundle', 'Absent bundle', at);
  const absentEntry = {
    id: 'absent-bundle',
    title: 'Absent bundle',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: 'absent-bundle',
    visualProjectId: 'absent-bundle',
  };
  new EditorSession(absent, absentSeed.timeline, absentSeed.visual);
  upsertCatalogProject(absent, absentEntry);
  const absentSession = new EditorSession(absent, absentSeed.timeline, absentSeed.visual);
  expect(absentSession.graphDocumentState).toBe('unavailable');
  expect(absentSession.artifactDocumentState).toBe('unavailable');
  expect(readProjectBundle(absent, absentEntry)).not.toHaveProperty('graph');
  expect(readProjectBundle(absent, absentEntry)).not.toHaveProperty('artifacts');
});

it('rejects an invalid explicit artifact document before changing target storage', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'invalid-source';
  const seed = createBlankProjectDocuments(id, 'Invalid source', at);
  new EditorSession(source, seed.timeline, seed.visual, {
    artifacts: { artifacts: {}, versions: {} },
  });
  const entry = {
    id,
    title: 'Invalid source',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);
  const pkg = await createProjectPackage(entry, source);
  const malformed = {
    ...pkg,
    documents: { ...pkg.documents, artifacts: { artifacts: null, versions: {} } },
  } as unknown as typeof pkg;
  const target = storage();
  target.setItem(DUAL_LENS_FLAG_KEY, 'off');
  const before = target.entries();
  await expect(
    importProjectPackage(target, malformed, { createId: () => 'invalid-target' }),
  ).rejects.toThrow(/artifacts/);
  expect(target.entries()).toEqual(before);
});

it('imports an older package without a Looks document while Dual Lens stays disabled', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'legacy-bundle';
  const seed = createBlankProjectDocuments(id, 'Legacy bundle', at);
  new EditorSession(source, seed.timeline, seed.visual);
  const entry = {
    id,
    title: 'Legacy bundle',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);
  const current = await createProjectPackage(entry, source);
  const legacy = {
    ...current,
    documents: {
      timeline: current.documents.timeline,
      visual: current.documents.visual,
    },
  } as typeof current;

  const target = storage();
  target.setItem(DUAL_LENS_FLAG_KEY, 'off');
  const imported = await importProjectPackage(target, legacy, { createId: () => 'legacy-target' });
  const reopenedSeed = createBlankProjectDocuments(imported.entry.id, imported.entry.title, at);
  const reopened = new EditorSession(target, reopenedSeed.timeline, reopenedSeed.visual);
  expect(reopened.graphDocumentState).toBe('unavailable');
  expect(reopened.artifactDocumentState).toBe('unavailable');
  expect(Object.keys(reopened.lookInstances.instances)).toEqual([]);
});
