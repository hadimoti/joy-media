import { describe, expect, it } from 'vitest';
import { BrowserProjectStore, LocalProjectPersistence } from '@joy-media/project-persistence';
import type { PersistenceAdapter } from '@joy-media/project-persistence';
import { createBlankScene } from '@joy-media/motion-core';
import { EMPTY_ARTIFACT_STORE } from '@joy-media/commands';
import type { CommandTransaction } from '@joy-media/commands';
import { EMPTY_WORKFLOW_GRAPH, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type { SpikeProject } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { captureLegacyBrowserFixture } from '../../../packages/project-persistence/src/legacy-browser-capture.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  artifactAdapter,
  CREATIVE_ARTIFACT_LOG_KEY,
  graphAdapter,
  LOOK_INSTANCES_LOG_KEY,
  lookInstancesAdapter,
  timelineAdapter,
  TIMELINE_PROJECT_LOG_KEY,
  visualObjectAdapter,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
  WORKFLOW_GRAPH_LOG_KEY,
} from './editor-session.js';
import { MOTION_SCENE_LOG_KEY, motionSceneAdapter } from './legacy-studio-recovery.js';
import { recoverLegacyBrowserFixture } from './legacy-browser-fixture-recovery.js';

function capturedFixture() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  function writer<P, T>(key: string, adapter: PersistenceAdapter<P, T>, initial: P) {
    const persistence = new LocalProjectPersistence(
      new BrowserProjectStore<P, T>(storage, key),
      adapter,
    );
    persistence.initialize(initial);
    return persistence;
  }

  const timeline = { ...buildReferenceSpikeProject(), futureRoot: { retained: '\ud800' } };
  const track = timeline.compositions.root!.tracks[0]!;
  writer(TIMELINE_PROJECT_LOG_KEY, timelineAdapter, timeline).saveTransaction(
    timeline,
    {
      label: 'Lock track',
      commands: [
        {
          type: 'timeline.setTrackLocked',
          payload: { compositionId: 'root', trackId: track.id, locked: true },
        },
      ],
    },
    true,
  );

  const visual = { ...INITIAL_EDITOR_PROJECT, futureVisual: { retained: true } };
  writer(VISUAL_OBJECT_PROJECT_LOG_KEY, visualObjectAdapter, visual).saveTransaction(
    visual,
    {
      label: 'Move',
      commands: [
        {
          type: 'object.setTransformProperty',
          payload: { objectId: 'intro-title', key: 'x', value: 40 },
        },
      ],
    },
    true,
  );

  const graph = { id: 'graph-fixture', graph: EMPTY_WORKFLOW_GRAPH, futureWrapper: 42 };
  writer(WORKFLOW_GRAPH_LOG_KEY, graphAdapter, graph).saveTransaction(
    graph,
    {
      label: 'Add node',
      commands: [
        {
          type: 'graph.node.create',
          payload: {
            node: {
              id: 'node-a',
              type: 'analysis.transcribe',
              schemaVersion: 1,
              label: 'Node',
              inputs: [{ id: 'in', label: 'Audio', dataType: 'AudioArtifact', required: true }],
              outputs: [{ id: 'out', label: 'Transcript', dataType: 'Transcript', required: true }],
              config: {},
              executionPolicy: { requiredCapabilities: ['timeline.read'], requiresApproval: false },
            },
          },
        },
      ],
    },
    true,
  );

  const artifact = {
    id: 'artifact-fixture',
    schemaVersion: 1 as const,
    store: EMPTY_ARTIFACT_STORE,
  };
  writer(CREATIVE_ARTIFACT_LOG_KEY, artifactAdapter, artifact).saveTransaction(
    artifact,
    {
      label: 'Add artifact',
      commands: [
        {
          type: 'artifact.create',
          payload: {
            artifact: {
              id: 'artifact-a',
              kind: 'changeSet',
              schemaVersion: 1,
              revision: 0,
              label: 'Edit',
              contentRef: { type: 'inline', value: '{}' },
              binding: { type: 'none' },
              provenance: {
                sourceArtifactIds: [],
                inputHashes: [],
                createdBy: { type: 'agent', id: 'joy-code' },
              },
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          },
        },
      ],
    },
    true,
  );

  const look = emptyLookInstancesDocument('look-fixture');
  writer(LOOK_INSTANCES_LOG_KEY, lookInstancesAdapter, look);

  const motion = { ...createBlankScene('Motion'), id: 'motion-fixture', futureMotion: 'retained' };
  writer(MOTION_SCENE_LOG_KEY, motionSceneAdapter, motion).saveTransaction(
    motion,
    { type: 'scene.setDocumentDimensions', payload: { width: 800, height: 600 } },
    true,
  );
  values.set('future-unknown-key', 'opaque \ud800 payload');

  return captureLegacyBrowserFixture({
    fixtureId: 'disposable-replay',
    origin: 'fixture://declared',
    localStorage: [...values].map(([key, value]) => ({ key, value })),
    opfs: {
      state: 'available',
      files: [{ path: 'future/blob.bin', bytes: new Uint8Array([0, 255, 42]) }],
    },
  });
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

function editLog(
  capture: ReturnType<typeof capturedFixture>,
  logKey: string,
  edit: (row: any) => void,
) {
  const localStorage = capture.localStorage.map(({ key, value }) => {
    if (key !== logKey) return { key, value };
    const parsed = JSON.parse(value);
    edit(Object.values(parsed.projects)[0]);
    return { key, value: JSON.stringify(parsed) };
  });
  return captureLegacyBrowserFixture({
    fixtureId: 'corrupt-disposable',
    origin: 'fixture://declared',
    localStorage,
    opfs: { state: 'unavailable' },
  });
}

function editTimeline(capture: ReturnType<typeof capturedFixture>, edit: (row: any) => void) {
  return editLog(capture, TIMELINE_PROJECT_LOG_KEY, edit);
}

describe('released browser fixture document recovery', () => {
  it('replays real domain transactions and retains the original captured strings and bytes', () => {
    const capture = capturedFixture();
    const before = capture.localStorage.map(({ key, value, sha256 }) => ({ key, value, sha256 }));
    const bytes = capture.opfs.state === 'available' ? [...capture.opfs.files[0]!.bytes] : [];
    const result = recoverLegacyBrowserFixture(capture);
    expect(result.migrationEligible).toBe(false);
    expect(result.replayAdapter).toBe('current-worktree');
    expect(result.source).toBe(capture);
    expect(result.issues).toEqual([]);
    expect(result.documents).toHaveLength(6);
    expect(result.documents.every((entry) => entry.status === 'recovered')).toBe(true);
    const document = (key: string) => result.documents.find((entry) => entry.storageKey === key)!;
    expect(document(TIMELINE_PROJECT_LOG_KEY)).toMatchObject({
      status: 'recovered',
      revision: 1,
      project: {
        futureRoot: { retained: '\ud800' },
        compositions: {
          root: { tracks: expect.arrayContaining([expect.objectContaining({ locked: true })]) },
        },
      },
    });
    expect(document(VISUAL_OBJECT_PROJECT_LOG_KEY)).toMatchObject({
      status: 'recovered',
      revision: 1,
      project: { futureVisual: { retained: true } },
    });
    expect(document(WORKFLOW_GRAPH_LOG_KEY)).toMatchObject({
      status: 'recovered',
      revision: 1,
      project: { futureWrapper: 42, graph: { nodes: [{ id: 'node-a' }] } },
    });
    expect(document(CREATIVE_ARTIFACT_LOG_KEY)).toMatchObject({
      status: 'recovered',
      revision: 1,
      project: { store: { artifacts: { 'artifact-a': { id: 'artifact-a' } } } },
    });
    expect(document(LOOK_INSTANCES_LOG_KEY)).toMatchObject({ status: 'recovered', revision: 0 });
    expect(document(MOTION_SCENE_LOG_KEY)).toMatchObject({
      status: 'recovered',
      revision: 1,
      project: { width: 800, height: 600, futureMotion: 'retained' },
    });
    expect(capture.localStorage).toEqual(before);
    if (capture.opfs.state !== 'available') throw new Error('fixture files missing');
    expect([...capture.opfs.files[0]!.bytes]).toEqual(bytes);
  });

  it.each([
    [
      'snapshot checksum',
      (row: any) => {
        row.snapshots[0].checksum = 'bad';
      },
    ],
    [
      'transaction checksum',
      (row: any) => {
        row.transactions[0].checksum = 'bad';
      },
    ],
    [
      'semantic snapshot',
      (row: any) => {
        row.snapshots[0].payload.compositions = null;
        row.snapshots[0].checksum = checksum(row.snapshots[0].payload);
      },
    ],
    [
      'semantic transaction',
      (row: any) => {
        row.transactions[0].payload.commands[0].type = 'invalid.unknown';
        row.transactions[0].checksum = checksum(row.transactions[0].payload);
      },
    ],
    [
      'gap',
      (row: any) => {
        row.transactions[0].revision = 3;
      },
    ],
    [
      'duplicate revision',
      (row: any) => {
        row.transactions.push(structuredClone(row.transactions[0]));
      },
    ],
    [
      'identity mismatch',
      (row: any) => {
        row.snapshots[0].payload.id = 'other';
        row.snapshots[0].checksum = checksum(row.snapshots[0].payload);
      },
    ],
  ])('refuses %s without altering the captured source', (_label, edit) => {
    const capture = editTimeline(capturedFixture(), edit);
    const before = capture.localStorage.map(({ key, value }) => ({ key, value }));
    const result = recoverLegacyBrowserFixture(capture);
    expect(
      result.documents.find((entry) => entry.storageKey === TIMELINE_PROJECT_LOG_KEY),
    ).toMatchObject({ status: 'invalid' });
    expect(result.documents.filter((entry) => entry.status === 'recovered')).toHaveLength(5);
    expect(capture.localStorage.map(({ key, value }) => ({ key, value }))).toEqual(before);
  });

  it('does not hide a corrupt earlier transaction behind a later valid snapshot', () => {
    const capture = editTimeline(capturedFixture(), (row) => {
      const later = structuredClone(row.snapshots[0]);
      later.revision = 2;
      row.snapshots.push(later);
      row.transactions[0].payload.commands[0].type = 'invalid.unknown';
      row.transactions[0].checksum = checksum(row.transactions[0].payload);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find(
        (entry) => entry.storageKey === TIMELINE_PROJECT_LOG_KEY,
      ),
    ).toMatchObject({ status: 'invalid' });
  });

  it('replays across real periodic and whole-document snapshots', () => {
    const capture = capturedFixture();
    let value = capture.localStorage.find((entry) => entry.key === TIMELINE_PROJECT_LOG_KEY)!.value;
    const storage = {
      getItem: () => value,
      setItem: (_key: string, next: string) => {
        value = next;
      },
    };
    const persistence = new LocalProjectPersistence(
      new BrowserProjectStore<SpikeProject, CommandTransaction>(storage, TIMELINE_PROJECT_LOG_KEY),
      timelineAdapter,
      1,
    );
    const id = buildReferenceSpikeProject().id;
    const initial = persistence.recover(id).project;
    const unlocked = persistence.saveTransaction(
      initial,
      {
        label: 'Unlock',
        commands: [
          {
            type: 'timeline.setTrackLocked',
            payload: { compositionId: 'root', trackId: 'track-0', locked: false },
          },
        ],
      },
      true,
    );
    const replacement = { ...unlocked, futureReplacement: { preserved: true } };
    persistence.saveSnapshot(replacement, true);
    const expected = persistence.saveTransaction(
      replacement,
      {
        label: 'Lock again',
        commands: [
          {
            type: 'timeline.setTrackLocked',
            payload: { compositionId: 'root', trackId: 'track-0', locked: true },
          },
        ],
      },
      true,
    );
    const localStorage = capture.localStorage.map((entry) => ({
      key: entry.key,
      value: entry.key === TIMELINE_PROJECT_LOG_KEY ? value : entry.value,
    }));
    const input = captureLegacyBrowserFixture({
      fixtureId: 'snapshot-history',
      origin: 'fixture://declared',
      localStorage,
      opfs: { state: 'unavailable' },
    });
    const recovered = recoverLegacyBrowserFixture(input).documents.find(
      (entry) => entry.storageKey === TIMELINE_PROJECT_LOG_KEY,
    );
    expect(recovered).toMatchObject({
      status: 'recovered',
      revision: 4,
      project: expected,
      unreplayedEarlierTransactions: 0,
    });
  });

  it('does not hide a corrupt earlier snapshot behind a newer one', () => {
    const capture = editTimeline(capturedFixture(), (row) => {
      const later = structuredClone(row.snapshots[0]);
      later.revision = 2;
      row.snapshots.push(later);
      row.snapshots[0].payload.compositions = null;
      row.snapshots[0].checksum = checksum(row.snapshots[0].payload);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find(
        (entry) => entry.storageKey === TIMELINE_PROJECT_LOG_KEY,
      ),
    ).toMatchObject({ status: 'invalid' });
  });

  it.each([
    TIMELINE_PROJECT_LOG_KEY,
    VISUAL_OBJECT_PROJECT_LOG_KEY,
    WORKFLOW_GRAPH_LOG_KEY,
    CREATIVE_ARTIFACT_LOG_KEY,
    LOOK_INSTANCES_LOG_KEY,
    MOTION_SCENE_LOG_KEY,
  ])('refuses a future schema in %s even with a valid checksum', (key) => {
    const capture = editLog(capturedFixture(), key, (row) => {
      const snapshot = row.snapshots[0];
      snapshot.schemaVersion = 99;
      if (key === WORKFLOW_GRAPH_LOG_KEY) snapshot.payload.graph.schemaVersion = 99;
      else snapshot.payload.schemaVersion = 99;
      snapshot.checksum = checksum(snapshot.payload);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find((entry) => entry.storageKey === key),
    ).toMatchObject({ status: 'invalid' });
  });

  it.each([
    [
      VISUAL_OBJECT_PROJECT_LOG_KEY,
      (payload: any) => {
        payload.compositions = null;
      },
    ],
    [
      WORKFLOW_GRAPH_LOG_KEY,
      (payload: any) => {
        payload.graph.nodes = null;
      },
    ],
    [
      CREATIVE_ARTIFACT_LOG_KEY,
      (payload: any) => {
        payload.store.artifacts = null;
      },
    ],
    [
      LOOK_INSTANCES_LOG_KEY,
      (payload: any) => {
        payload.instances = null;
      },
    ],
    [
      MOTION_SCENE_LOG_KEY,
      (payload: any) => {
        payload.width = -1;
      },
    ],
  ])('validates the domain snapshot for %s even when its checksum is valid', (key, corrupt) => {
    const capture = editLog(capturedFixture(), key, (row) => {
      corrupt(row.snapshots[0].payload);
      row.snapshots[0].checksum = checksum(row.snapshots[0].payload);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find((entry) => entry.storageKey === key),
    ).toMatchObject({ status: 'invalid' });
  });

  it.each([
    TIMELINE_PROJECT_LOG_KEY,
    VISUAL_OBJECT_PROJECT_LOG_KEY,
    WORKFLOW_GRAPH_LOG_KEY,
    CREATIVE_ARTIFACT_LOG_KEY,
    MOTION_SCENE_LOG_KEY,
  ])('refuses an unknown transaction command in %s', (key) => {
    const capture = editLog(capturedFixture(), key, (row) => {
      const transaction = row.transactions[0];
      if (key === MOTION_SCENE_LOG_KEY) transaction.payload.type = 'scene.future';
      else transaction.payload.commands[0].type = 'future.unknown';
      transaction.checksum = checksum(transaction.payload);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find((entry) => entry.storageKey === key),
    ).toMatchObject({ status: 'invalid' });
  });

  it('refuses a transaction in a snapshot-only look document', () => {
    const capture = editLog(capturedFixture(), LOOK_INSTANCES_LOG_KEY, (row) => {
      row.transactions.push({ revision: 1, payload: {}, checksum: checksum({}) });
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find(
        (entry) => entry.storageKey === LOOK_INSTANCES_LOG_KEY,
      ),
    ).toMatchObject({ status: 'invalid', reason: 'unexpected-transaction' });
  });

  it.each([
    [TIMELINE_PROJECT_LOG_KEY, 'timeline.setClipAsset'],
    [TIMELINE_PROJECT_LOG_KEY, 'timeline.setTrackSolo'],
    [VISUAL_OBJECT_PROJECT_LOG_KEY, 'propertyAnimation.setKey'],
  ])('does not claim released replay for %s / %s with changed current semantics', (key, type) => {
    const capture = editLog(capturedFixture(), key, (row) => {
      row.transactions[0].payload.commands[0].type = type;
      row.transactions[0].checksum = checksum(row.transactions[0].payload);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find((entry) => entry.storageKey === key),
    ).toMatchObject({ status: 'unsupported', reason: 'released-semantics-unverified' });
  });

  it('refuses malformed motion commands that the released adapter would treat as no-ops', () => {
    const capture = editLog(capturedFixture(), MOTION_SCENE_LOG_KEY, (row) => {
      row.transactions[0].payload = { type: 'scene.setLayerText', payload: {} };
      row.transactions[0].checksum = checksum(row.transactions[0].payload);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find(
        (entry) => entry.storageKey === MOTION_SCENE_LOG_KEY,
      ),
    ).toMatchObject({ status: 'invalid' });
  });

  it('flags a supplied compound-write journal without interpreting or clearing it', () => {
    const base = capturedFixture();
    const key = 'joy-media.editor-compound-write.v1:fixture';
    const journal = '{"state":"prepared","future":{"untouched":true}}';
    const capture = captureLegacyBrowserFixture({
      fixtureId: 'with-journal',
      origin: 'fixture://declared',
      localStorage: [
        ...base.localStorage.map(({ key, value }) => ({ key, value })),
        { key, value: journal },
      ],
      opfs: { state: 'unavailable' },
    });
    const result = recoverLegacyBrowserFixture(capture);
    expect(result.issues).toContainEqual({ storageKey: key, code: 'journal-present' });
    expect(result.source.localStorage.find((entry) => entry.key === key)?.value).toBe(journal);
    expect(result.migrationEligible).toBe(false);
  });

  it('refuses a checkpoint that conflicts with its transaction', () => {
    const capture = editTimeline(capturedFixture(), (row) => {
      const checkpoint = structuredClone(row.snapshots[0]);
      checkpoint.revision = 1;
      row.snapshots.push(checkpoint);
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find(
        (entry) => entry.storageKey === TIMELINE_PROJECT_LOG_KEY,
      ),
    ).toMatchObject({ status: 'invalid', reason: 'snapshot-transaction-mismatch' });
  });

  it('identifies transactions older than the first retained snapshot as not semantically replayed', () => {
    const capture = editTimeline(capturedFixture(), (row) => {
      row.snapshots[0].revision = 1;
    });
    expect(
      recoverLegacyBrowserFixture(capture).documents.find(
        (entry) => entry.storageKey === TIMELINE_PROJECT_LOG_KEY,
      ),
    ).toMatchObject({ status: 'recovered', revision: 1, unreplayedEarlierTransactions: 1 });
  });

  it('reports malformed log JSON while retaining it verbatim', () => {
    const base = capturedFixture();
    const localStorage = base.localStorage.map(({ key, value }) => ({
      key,
      value: key === TIMELINE_PROJECT_LOG_KEY ? '{bad\ud800' : value,
    }));
    const capture = captureLegacyBrowserFixture({
      fixtureId: 'bad-json',
      origin: 'fixture://declared',
      localStorage,
      opfs: { state: 'unavailable' },
    });
    const result = recoverLegacyBrowserFixture(capture);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ storageKey: TIMELINE_PROJECT_LOG_KEY, code: 'invalid-json' }),
    );
    expect(
      result.source.localStorage.find((item) => item.key === TIMELINE_PROJECT_LOG_KEY)?.value,
    ).toBe('{bad\ud800');
  });
});
