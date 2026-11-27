import { expect, it, vi } from 'vitest';
import { DUAL_LENS_FLAG_KEY, type WorkflowGraphV2 } from '@joy-media/project-schema';
import type { ArtifactStore } from '@joy-media/commands';
import {
  CREATIVE_ARTIFACT_LOG_KEY,
  EditorSession,
  WORKFLOW_GRAPH_LOG_KEY,
} from './editor-session.js';
import { createBlankProjectDocuments } from './project-factory.js';
import { getCatalogProject, upsertCatalogProject } from './project-catalog.js';
import { createProjectPackage, importProjectPackage } from './project-package.js';
import { duplicateLocalProject, readProjectBundle } from './project-lifecycle.js';

function storage() {
  const values = new Map<string, string>();
  let failKey: string | undefined;
  let denyGetKey: string | undefined;
  return {
    getItem: (key: string) => {
      if (key === denyGetKey) throw new Error(`injected read denial for ${key}`);
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (key === failKey) {
        failKey = undefined;
        throw new Error(`injected storage failure for ${key}`);
      }
      values.set(key, value);
    },
    removeItem: (key: string) => values.delete(key),
    entries: () => [...values.entries()],
    failNextSet: (key: string) => {
      failKey = key;
    },
    denyReads: (key: string) => {
      denyGetKey = key;
    },
  };
}

function snapshotChecksum(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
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

it.each(['timeline', 'visual', 'audio', 'audio-clips', 'audio-clip', 'looks'] as const)(
  'rejects malformed %s documents before remapping or writing',
  async (domain) => {
    const at = '2026-11-24T00:00:00.000Z';
    const source = storage();
    const id = 'malformed-source';
    const seed = createBlankProjectDocuments(id, 'Source', at);
    const asset = {
      id: 'fixture',
      kind: 'image',
      displayName: 'Fixture',
      bytes: 1,
      sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    } as const;
    new EditorSession(source, seed.timeline, {
      ...seed.visual,
      assets: { [asset.id]: asset },
    });
    const entry = {
      id,
      title: 'Source',
      createdAt: at,
      updatedAt: at,
      timelineProjectId: id,
      visualProjectId: id,
    };
    upsertCatalogProject(source, entry);
    const pkg = await createProjectPackage(entry, source, {
      assetBlobLoader: async () => new Blob(['a'], { type: 'image/png' }),
    });
    expect(pkg.media).toEqual([
      {
        status: 'embedded',
        dataBase64: 'YQ==',
        asset: { ...asset, descriptor: { mimeType: 'image/png' } },
      },
    ]);
    const malformed = {
      ...pkg,
      documents: {
        ...pkg.documents,
        ...(domain === 'timeline'
          ? { timeline: { ...pkg.documents.timeline, compositions: null } }
          : domain === 'looks'
            ? { lookInstances: { instances: null } }
            : {
                visual: {
                  ...pkg.documents.visual,
                  ...(domain === 'visual'
                    ? { assets: null }
                    : {
                        audio:
                          domain === 'audio'
                            ? null
                            : { clips: domain === 'audio-clips' ? null : { bad: null } },
                      }),
                },
              }),
      },
    } as unknown as typeof pkg;
    const target = storage();
    const before = target.entries();
    const assetWriter = vi.fn();
    await expect(importProjectPackage(target, malformed, { assetWriter })).rejects.toThrow(
      domain === 'timeline' ? 'timeline' : domain === 'looks' ? 'lookInstances' : 'visual',
    );
    expect(assetWriter).not.toHaveBeenCalled();
    expect(target.entries()).toEqual(before);
  },
);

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

it('opens around a corrupt optional graph log without changing it or hiding valid artifacts', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'corrupt-graph-bundle';
  const seed = createBlankProjectDocuments(id, 'Corrupt graph bundle', at);
  const artifacts: ArtifactStore = { artifacts: {}, versions: {} };
  new EditorSession(source, seed.timeline, seed.visual, {
    graph: { schemaVersion: 1, nodes: [], edges: [] },
    artifacts,
  });
  const entry = {
    id,
    title: 'Corrupt graph bundle',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);

  const graphKey = source.getItem(WORKFLOW_GRAPH_LOG_KEY)!;
  const graphDatabase = JSON.parse(graphKey) as {
    projects: Record<string, { snapshots: { checksum: string }[] }>;
  };
  graphDatabase.projects[id]!.snapshots[0]!.checksum = 'bad-checksum';
  source.setItem(WORKFLOW_GRAPH_LOG_KEY, JSON.stringify(graphDatabase));
  const corruptGraphKey = source.getItem(WORKFLOW_GRAPH_LOG_KEY)!;
  const validArtifactKey = source.getItem(CREATIVE_ARTIFACT_LOG_KEY)!;
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const enabledSeed = createBlankProjectDocuments(id, entry.title, at);
  expect(() => new EditorSession(source, enabledSeed.timeline, enabledSeed.visual)).toThrow(
    /no valid snapshot/i,
  );
  expect(source.getItem(WORKFLOW_GRAPH_LOG_KEY)).toBe(corruptGraphKey);
  source.setItem(DUAL_LENS_FLAG_KEY, 'off');

  const reopenedSeed = createBlankProjectDocuments(id, entry.title, at);
  const reopened = new EditorSession(source, reopenedSeed.timeline, reopenedSeed.visual);
  expect(reopened.graphDocumentState).toBe('corrupt');
  expect(reopened.artifactDocumentState).toBe('loaded');
  expect(reopened.recoveryWarnings.join('\n')).toMatch(
    /workflow graph.*corrupt|no valid snapshot/i,
  );
  expect(reopened.artifacts).toEqual(artifacts);
  reopened.replaceVisualProject({ ...reopened.visualProject, title: 'Edited around corruption' });
  expect(source.getItem(WORKFLOW_GRAPH_LOG_KEY)).toBe(corruptGraphKey);
  expect(source.getItem(CREATIVE_ARTIFACT_LOG_KEY)).toBe(validArtifactKey);

  const reopenedAgain = new EditorSession(source, reopenedSeed.timeline, reopenedSeed.visual);
  expect(reopenedAgain.graphDocumentState).toBe('corrupt');
  expect(source.getItem(WORKFLOW_GRAPH_LOG_KEY)).toBe(corruptGraphKey);
  expect(() => readProjectBundle(source, entry)).toThrow(/workflow graph log is corrupt/i);
  await expect(createProjectPackage(entry, source)).rejects.toThrow(
    /corrupt.*graph|graph.*corrupt/i,
  );
});

it('keeps a disabled editor usable when an optional graph log cannot be read', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'unreadable-graph-bundle';
  const seed = createBlankProjectDocuments(id, 'Unreadable graph bundle', at);
  new EditorSession(source, seed.timeline, seed.visual, {
    graph: { schemaVersion: 1, nodes: [], edges: [] },
    artifacts: { artifacts: {}, versions: {} },
  });
  const entry = {
    id,
    title: 'Unreadable graph bundle',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);
  const graphBytes = source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1];
  const artifactBytes = source.entries().find(([key]) => key === CREATIVE_ARTIFACT_LOG_KEY)?.[1];
  source.setItem(DUAL_LENS_FLAG_KEY, 'off');
  source.denyReads(WORKFLOW_GRAPH_LOG_KEY);

  const reopenedSeed = createBlankProjectDocuments(id, entry.title, at);
  const reopened = new EditorSession(source, reopenedSeed.timeline, reopenedSeed.visual);
  expect(reopened.graphDocumentState).toBe('unreadable');
  expect(reopened.artifactDocumentState).toBe('loaded');
  expect(reopened.recoveryWarnings.join('\n')).toMatch(/restore read access/i);
  reopened.replaceVisualProject({ ...reopened.visualProject, title: 'Edited around read denial' });
  expect(source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1]).toBe(graphBytes);
  expect(source.entries().find(([key]) => key === CREATIVE_ARTIFACT_LOG_KEY)?.[1]).toBe(
    artifactBytes,
  );
  expect(() => readProjectBundle(source, entry)).toThrow(/corrupt or unreadable/i);
});

it('classifies malformed optional log entries without throwing or rewriting them', () => {
  const at = '2026-11-24T00:00:00.000Z';
  for (const project of [
    { snapshots: [null], transactions: [] },
    { snapshots: [], transactions: [null] },
  ]) {
    const source = storage();
    source.setItem(DUAL_LENS_FLAG_KEY, 'off');
    source.setItem(WORKFLOW_GRAPH_LOG_KEY, JSON.stringify({ projects: { malformed: project } }));
    const original = source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1];
    const seed = createBlankProjectDocuments('malformed', 'Malformed project', at);
    const opened = new EditorSession(source, seed.timeline, seed.visual);
    expect(opened.graphDocumentState).toBe('corrupt');
    expect(opened.recoveryWarnings.join('\n')).toMatch(/invalid record/i);
    expect(source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1]).toBe(original);
  }
});

it('classifies coherent-checksum null graph snapshots without throwing or rewriting them', () => {
  const at = '2026-11-24T00:00:00.000Z';
  const id = 'null-payload';
  for (const payload of [null, { id, graph: null }]) {
    const source = storage();
    source.setItem(DUAL_LENS_FLAG_KEY, 'off');
    source.setItem(
      WORKFLOW_GRAPH_LOG_KEY,
      JSON.stringify({
        projects: {
          [id]: {
            snapshots: [
              { payload, checksum: snapshotChecksum(payload), revision: 0, schemaVersion: 1 },
            ],
            transactions: [],
          },
        },
      }),
    );
    const original = source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1];
    const seed = createBlankProjectDocuments(id, 'Null payload', at);
    const opened = new EditorSession(source, seed.timeline, seed.visual);
    expect(opened.graphDocumentState).toBe('corrupt');
    expect(opened.recoveryWarnings.join('\n')).toMatch(/no valid snapshot/i);
    expect(source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1]).toBe(original);
    const entry = {
      id,
      title: 'Null payload',
      createdAt: at,
      updatedAt: at,
      timelineProjectId: id,
      visualProjectId: id,
    };
    upsertCatalogProject(source, entry);
    expect(() =>
      duplicateLocalProject(source, entry, 'Should not copy', { createId: () => 'copy' }),
    ).toThrow(/workflow graph log is corrupt/i);
    expect(getCatalogProject(source, 'copy')).toBeUndefined();
  }
});

it('does not recover an optional document whose payload belongs to another project', () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'off');
  const expectedId = 'expected-project';
  const foreignPayload = {
    id: 'foreign-project',
    graph: { schemaVersion: 1, nodes: [], edges: [] },
  };
  source.setItem(
    WORKFLOW_GRAPH_LOG_KEY,
    JSON.stringify({
      projects: {
        [expectedId]: {
          snapshots: [
            {
              payload: foreignPayload,
              checksum: snapshotChecksum(foreignPayload),
              revision: 0,
              schemaVersion: 1,
            },
          ],
          transactions: [],
        },
      },
    }),
  );
  const original = source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1];
  const seed = createBlankProjectDocuments(expectedId, 'Expected project', at);
  const opened = new EditorSession(source, seed.timeline, seed.visual);
  expect(opened.graphDocumentState).toBe('corrupt');
  expect(opened.workflowGraph.nodes).toEqual([]);
  expect(source.entries().find(([key]) => key === WORKFLOW_GRAPH_LOG_KEY)?.[1]).toBe(original);
});

it('does not overwrite a malformed optional domain database during explicit bundle import', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'malformed-source';
  const seed = createBlankProjectDocuments(id, 'Malformed source', at);
  new EditorSession(source, seed.timeline, seed.visual, {
    graph: { schemaVersion: 1, nodes: [], edges: [] },
    artifacts: { artifacts: {}, versions: {} },
  });
  const entry = {
    id,
    title: 'Malformed source',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);
  const pkg = await createProjectPackage(entry, source);

  const target = storage();
  target.setItem(DUAL_LENS_FLAG_KEY, 'off');
  target.setItem(WORKFLOW_GRAPH_LOG_KEY, '{truncated optional domain');
  const before = target.entries();
  await expect(
    importProjectPackage(target, pkg, { createId: () => 'malformed-target' }),
  ).rejects.toThrow(/corrupt.*database|database.*corrupt/i);
  expect(target.entries()).toEqual(before);

  // A malformed unrelated record in a valid envelope stays isolated. A
  // different project can be imported without consulting or replacing it.
  const separateTarget = storage();
  separateTarget.setItem(DUAL_LENS_FLAG_KEY, 'off');
  const unrelatedCorrupt = { snapshots: null, transactions: [] };
  separateTarget.setItem(
    WORKFLOW_GRAPH_LOG_KEY,
    JSON.stringify({
      projects: {
        'unrelated-valid-project': { snapshots: [], transactions: [] },
        'unrelated-corrupt-project': unrelatedCorrupt,
      },
    }),
  );
  const imported = await importProjectPackage(separateTarget, pkg, {
    createId: () => 'malformed-target',
  });
  const beforeOpen = separateTarget.getItem(WORKFLOW_GRAPH_LOG_KEY);
  const reopenedSeed = createBlankProjectDocuments(imported.entry.id, imported.entry.title, at);
  const reopened = new EditorSession(separateTarget, reopenedSeed.timeline, reopenedSeed.visual);
  expect(reopened.graphDocumentState).toBe('loaded');
  expect(separateTarget.getItem(WORKFLOW_GRAPH_LOG_KEY)).toBe(beforeOpen);
  const saved = JSON.parse(separateTarget.getItem(WORKFLOW_GRAPH_LOG_KEY)!) as {
    projects: Record<string, unknown>;
  };
  expect(saved.projects['unrelated-valid-project']).toEqual({ snapshots: [], transactions: [] });
  expect(saved.projects['unrelated-corrupt-project']).toEqual(unrelatedCorrupt);
});

it('rolls back project logs and catalog when an optional log write fails during import', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'write-failure-source';
  const seed = createBlankProjectDocuments(id, 'Write failure source', at);
  new EditorSession(source, seed.timeline, seed.visual, {
    graph: { schemaVersion: 1, nodes: [], edges: [] },
    artifacts: { artifacts: {}, versions: {} },
  });
  const entry = {
    id,
    title: 'Write failure source',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);
  const pkg = await createProjectPackage(entry, source);

  const target = storage();
  target.setItem(DUAL_LENS_FLAG_KEY, 'off');
  target.failNextSet(CREATIVE_ARTIFACT_LOG_KEY);
  const before = target.entries();
  await expect(
    importProjectPackage(target, pkg, { createId: () => 'write-failure-target' }),
  ).rejects.toThrow(/storage failure/);
  expect(target.entries()).toEqual(before);
});

it('rechecks import identity after media staging so same-id concurrent imports cannot adopt each other', async () => {
  const at = '2026-11-24T00:00:00.000Z';
  const source = storage();
  source.setItem(DUAL_LENS_FLAG_KEY, 'on');
  const id = 'racing-import';
  const seed = createBlankProjectDocuments(id, 'Racing import', at);
  const session = new EditorSession(source, seed.timeline, seed.visual, {
    graph: { schemaVersion: 1, nodes: [], edges: [] },
    artifacts: { artifacts: {}, versions: {} },
  });
  session.replaceVisualProject({
    ...session.visualProject,
    assets: {
      'race-asset': {
        id: 'race-asset',
        kind: 'image',
        displayName: 'race.png',
        // The checksum and size of the bytes below: the exporter embeds only bytes a record names.
        sha256: 'de7030234493a8bea844dbe1d8676e68a2c1a4b014c721f0425a22b6df66faec',
        bytes: 11,
        descriptor: { mimeType: 'image/png', width: 1, height: 1 },
      },
    },
  });
  const entry = {
    id,
    title: 'Racing import',
    createdAt: at,
    updatedAt: at,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(source, entry);
  const pkg = await createProjectPackage(entry, source, {
    assetBlobLoader: async () => new Blob(['image bytes'], { type: 'image/png' }),
  });
  const target = storage();
  target.setItem(DUAL_LENS_FLAG_KEY, 'off');
  let arrivals = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const assetWriter = async () => {
    arrivals += 1;
    if (arrivals === 2) release();
    await gate;
  };
  const results = await Promise.allSettled([
    importProjectPackage(target, pkg, { assetWriter }),
    importProjectPackage(target, pkg, { assetWriter }),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
  expect(getCatalogProject(target, id)).toBeDefined();
});
