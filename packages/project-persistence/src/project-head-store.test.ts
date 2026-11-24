import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CreativeArtifactV2,
  LookInstancesDocument,
  WorkflowGraphV2,
} from '@joy-media/project-schema';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import type { ProjectDocumentBundle } from './project-package.js';
import { SqliteJoyCodeSessionStore } from './joy-code-session-store.js';
import {
  InvalidProjectHeadInputError,
  ProjectHeadRequestConflictError,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
} from './project-head-store.js';

function bundle(title = 'Initial'): ProjectDocumentBundle {
  const timeline = { ...emptySpikeProject(), id: 'embedded-timeline-id' };
  const visual = { ...createLegacyAnimationFixture(), id: 'embedded-visual-id', title };
  const artifact: CreativeArtifactV2 = {
    id: 'script-a',
    kind: 'script',
    schemaVersion: 1,
    revision: 1,
    label: 'Opening line',
    contentRef: { type: 'inline', value: title },
    binding: { type: 'none' },
    provenance: {
      sourceArtifactIds: [],
      inputHashes: [],
      createdBy: { type: 'human', id: 'test' },
    },
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
  };
  const graph: WorkflowGraphV2 = {
    schemaVersion: 1,
    nodes: [
      {
        id: 'trim-a',
        type: 'transform.trim',
        schemaVersion: 1,
        label: 'Trim opening',
        inputs: [],
        outputs: [],
        config: {},
        executionPolicy: { requiredCapabilities: [], requiresApproval: false },
      },
    ],
    edges: [],
  };
  const lookInstances: LookInstancesDocument = {
    id: 'embedded-looks-id',
    schemaVersion: 1,
    instances: {
      'look-a': {
        id: 'look-a',
        definitionId: 'editorial-clean',
        definitionVersion: 1,
        compositionId: 'root',
        entityBindings: { headline: 'title-a' },
        controlValues: { energy: 0.5 },
        overriddenBindingIds: [],
        createdEntityIds: ['title-a'],
      },
    },
  };
  return {
    timeline,
    visual,
    graph,
    artifacts: {
      artifacts: { [artifact.id]: artifact },
      versions: {
        [artifact.id]: [
          {
            id: 'script-a-version-0',
            artifactId: artifact.id,
            revision: 0,
            contentRef: { type: 'inline', value: 'Earlier line' },
            provenance: artifact.provenance,
            createdAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      },
    },
    lookInstances,
  };
}

function request(
  projectId: string,
  bundleValue: ProjectDocumentBundle,
  requestKey: string,
  expectedRevision: string | null,
) {
  return {
    projectId,
    bundle: bundleValue,
    requestKey,
    expectedRevision,
    policyDigest: 'policy-sha256',
    operationDigest: 'operation-sha256',
  };
}

describe('SqliteProjectHeadStore', () => {
  it('purges the scoped Joy Code record and receipt with the native project', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-session-purge-')),
      'head.sqlite3',
    );
    const heads = new SqliteProjectHeadStore(filePath);
    const sessions = new SqliteJoyCodeSessionStore(filePath);
    try {
      for (const projectId of ['target', 'other']) {
        const saved = heads.commit(request(projectId, bundle(), 'create', null));
        expect(
          sessions.commit({
            projectId,
            sessionId: 'session-one',
            operationId: 'seed',
            expectedRevision: null,
            revision: 'session-revision',
            expectedProjectRevision: saved.resultingRevision,
            payload: '{"fixture":true}',
          }),
        ).toMatchObject({ status: 'committed' });
      }
      expect(() => heads.purgeHead('target', 'stale')).toThrow(StaleProjectHeadError);
      expect(sessions.read('target', 'session-one')).toBeDefined();
      heads.purgeHead('target', heads.readHead('target')!.revision);
      expect(sessions.read('target', 'session-one')).toBeUndefined();
      expect(sessions.read('other', 'session-one')).toBeDefined();
      const audit = new DatabaseSync(filePath, { readOnly: true });
      try {
        const receiptOwnerIds = audit
          .prepare('SELECT project_id FROM joy_code_session_receipts')
          .all();
        expect(receiptOwnerIds).toEqual([{ project_id: 'other' }]);
      } finally {
        audit.close();
      }
    } finally {
      sessions.close();
      heads.close();
    }
  });

  it('permanently removes the checked head, undo state and receipts without allowing resurrection', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-head-purge-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const initial = request('catalog-purge', bundle(), 'initial', null);
    const first = store.commit(initial);
    const peer = store.commit(request('catalog-peer', bundle('Peer'), 'peer', null));
    const second = store.commitWithUndo(
      request(initial.projectId, bundle('Newer'), 'next', first.resultingRevision),
    );
    expect(() => store.purgeHead(initial.projectId, first.resultingRevision)).toThrow(
      StaleProjectHeadError,
    );
    expect(store.readHead(initial.projectId)?.revision).toBe(second.resultingRevision);
    expect(store.readUndoHead(initial.projectId, second.resultingRevision)?.revision).toBe(
      first.resultingRevision,
    );
    store.purgeHead(initial.projectId, second.resultingRevision);
    store.close();

    const reopened = new SqliteProjectHeadStore(filePath);
    try {
      reopened.purgeHead(initial.projectId, null);
      expect(reopened.readHead(initial.projectId)).toBeUndefined();
      expect(reopened.inspectHead(initial.projectId)).toEqual({ kind: 'purged' });
      expect(reopened.inspectHead('catalog-peer')).toEqual({
        kind: 'found',
        revision: peer.resultingRevision,
      });
      expect(reopened.inspectHead('unknown')).toEqual({ kind: 'missing' });
      expect(reopened.readReceipt(initial.projectId, initial.requestKey)).toBeUndefined();
      expect(reopened.readReceipt(initial.projectId, 'next')).toBeUndefined();
      expect(reopened.readUndoHead(initial.projectId, second.resultingRevision)).toBeUndefined();
      expect(() => reopened.commit(initial)).toThrow(StaleProjectHeadError);
      expect(reopened.readHead('catalog-peer')?.revision).toBe(peer.resultingRevision);
    } finally {
      reopened.close();
    }
  });

  it('can inspect and purge a damaged bundle using just its stored identity', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-head-damaged-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const saved = store.commit(request('catalog-damaged', bundle(), 'initial', null));
    const db = new DatabaseSync(filePath);
    try {
      db.prepare('UPDATE project_heads SET bundle_json = ? WHERE project_id = ?').run(
        '{',
        saved.projectId,
      );
      expect(() => store.readHead(saved.projectId)).toThrow();
      expect(store.inspectHead(saved.projectId)).toEqual({
        kind: 'found',
        revision: saved.resultingRevision,
      });
      store.purgeHead(saved.projectId, saved.resultingRevision);
      expect(store.inspectHead(saved.projectId)).toEqual({ kind: 'purged' });
    } finally {
      db.close();
      store.close();
    }
  });

  it('reopens a complete bundle and replays the original receipt without mutation', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-head-')), 'head.sqlite3');
    const first = new SqliteProjectHeadStore(filePath);
    const initial = bundle();
    const receipt1 = first.commit(request('catalog-a', initial, 'request-one', null));
    const receipt2 = first.commit(
      request('catalog-a', bundle('Later'), 'request-two', receipt1.resultingRevision),
    );

    expect(first.commit(request('catalog-a', initial, 'request-one', null))).toEqual(receipt1);
    expect(first.readHead('catalog-a')).toMatchObject({
      revision: receipt2.resultingRevision,
      bundle: bundle('Later'),
    });
    first.close();

    const reopened = new SqliteProjectHeadStore(filePath);
    expect(reopened.readHead('catalog-a')).toEqual({
      projectId: 'catalog-a',
      revision: receipt2.resultingRevision,
      bundle: bundle('Later'),
    });
    expect(reopened.readReceipt('catalog-a', 'request-one')).toEqual(receipt1);
    reopened.close();
  });

  it('rejects reuse of a project request key with changed input', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    store.commit(request('catalog-a', bundle(), 'request-one', null));

    expect(() =>
      store.commit(request('catalog-a', bundle('Changed'), 'request-one', null)),
    ).toThrow(ProjectHeadRequestConflictError);
    expect(() =>
      store.commit({
        ...request('catalog-a', bundle(), 'request-one', null),
        policyDigest: 'different-policy',
      }),
    ).toThrow(ProjectHeadRequestConflictError);
    expect(() =>
      store.commit({
        ...request('catalog-a', bundle(), 'request-one', null),
        operationDigest: 'different-operation',
      }),
    ).toThrow(ProjectHeadRequestConflictError);
    store.close();
  });

  it('serializes competing stores and reports the winning head to a stale writer', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-race-')), 'head.sqlite3');
    const first = new SqliteProjectHeadStore(filePath);
    const second = new SqliteProjectHeadStore(filePath);
    const initialReceipt = first.commit(request('catalog-a', bundle(), 'initial', null));
    const winner = first.commit(
      request('catalog-a', bundle('Winner'), 'winner', initialReceipt.resultingRevision),
    );

    let staleError: unknown;
    try {
      second.commit(
        request('catalog-a', bundle('Loser'), 'loser', initialReceipt.resultingRevision),
      );
    } catch (error) {
      staleError = error;
    }
    expect(staleError).toBeInstanceOf(StaleProjectHeadError);
    expect(staleError).toMatchObject({ currentRevision: winner.resultingRevision });
    expect(second.readHead('catalog-a')?.revision).toBe(winner.resultingRevision);
    first.close();
    second.close();
  });

  it('keeps a catalog project identity distinct from embedded document IDs and isolates scope', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const receiptA = store.commit(request('catalog-a', bundle(), 'same-key', null));
    const receiptB = store.commit(request('catalog-b', bundle('Other'), 'same-key', null));

    expect(receiptA.resultingRevision).not.toBe(receiptB.resultingRevision);
    expect(store.readHead('catalog-a')?.bundle.timeline.id).toBe('embedded-timeline-id');
    expect(store.readHead('catalog-a')?.bundle.visual.id).toBe('embedded-visual-id');
    expect(store.readReceipt('catalog-b', 'same-key')).toEqual(receiptB);
    store.close();
  });

  it('rolls back the head and keeps the prior inverse when receipt insertion fails', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-rollback-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const first = store.commit(request('catalog-a', bundle(), 'first', null));
    const second = store.commitWithUndo(
      request('catalog-a', bundle('Current'), 'second', first.resultingRevision),
    );
    const fault = new DatabaseSync(filePath);
    fault.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON project_head_receipts
      WHEN 1
      BEGIN SELECT RAISE(ABORT, 'injected receipt fault'); END`);

    expect(() =>
      store.commitWithUndo(
        request('catalog-a', bundle('Must Roll Back'), 'fault', second.resultingRevision),
      ),
    ).toThrow('injected receipt fault');
    expect(store.readHead('catalog-a')).toMatchObject({
      revision: second.resultingRevision,
      bundle: bundle('Current'),
    });
    expect(store.readUndoHead('catalog-a', second.resultingRevision)).toMatchObject({
      revision: first.resultingRevision,
      bundle: bundle(),
    });
    expect(store.readReceipt('catalog-a', 'fault')).toBeUndefined();
    fault.close();
    store.close();
  });

  it('rejects invalid targets and bundles without writing either table', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    expect(() => store.commit(request('', bundle(), 'bad-target', null))).toThrow(
      InvalidProjectHeadInputError,
    );
    expect(() =>
      store.commit(request('C:\\Users\\private', bundle(), 'path-target', null)),
    ).toThrow(InvalidProjectHeadInputError);
    expect(() =>
      store.commit(
        request('catalog-a', { ...bundle(), timeline: {} } as never, 'bad-bundle', null),
      ),
    ).toThrow(InvalidProjectHeadInputError);
    expect(store.readHead('catalog-a')).toBeUndefined();
    expect(store.readReceipt('catalog-a', 'bad-bundle')).toBeUndefined();
    store.close();
  });

  it('rejects future and malformed timeline shapes without changing the current head', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const first = store.commit(request('catalog-a', bundle(), 'first', null));
    const futureTimeline = { ...bundle().timeline, schemaVersion: 999 };
    const malformedTimeline = { ...bundle().timeline, rootCompositionId: 'missing-root' };

    expect(() =>
      store.commit(
        request(
          'catalog-a',
          { ...bundle('Future'), timeline: futureTimeline } as never,
          'future-version',
          first.resultingRevision,
        ),
      ),
    ).toThrow(InvalidProjectHeadInputError);
    expect(() =>
      store.commit(
        request(
          'catalog-a',
          { ...bundle('Malformed'), timeline: malformedTimeline } as never,
          'missing-root',
          first.resultingRevision,
        ),
      ),
    ).toThrow(InvalidProjectHeadInputError);
    expect(store.readHead('catalog-a')).toMatchObject({
      revision: first.resultingRevision,
      bundle: bundle(),
    });
    store.close();
  });

  it('rejects ill-formed Unicode in every key or digest before SQLite can alias it', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const loneHigh = '\ud800';
    const otherLoneHigh = '\ud801';

    for (const malformed of [loneHigh, otherLoneHigh]) {
      expect(() => store.commit(request('catalog-a', bundle(), `key-${malformed}`, null))).toThrow(
        InvalidProjectHeadInputError,
      );
      expect(() =>
        store.commit({
          ...request('catalog-a', bundle(), 'valid-key', null),
          policyDigest: `policy-${malformed}`,
        }),
      ).toThrow(InvalidProjectHeadInputError);
      expect(() =>
        store.commit({
          ...request('catalog-a', bundle(), 'valid-key', null),
          operationDigest: `operation-${malformed}`,
        }),
      ).toThrow(InvalidProjectHeadInputError);
    }
    expect(() => store.commit(request(loneHigh, bundle(), 'valid-key', null))).toThrow(
      InvalidProjectHeadInputError,
    );

    const initial = store.commit(request('catalog-a', bundle(), 'normal-key', null));
    expect(() =>
      store.commit(request('catalog-a', bundle('Changed'), 'next-key', `revision-${loneHigh}`)),
    ).toThrow(InvalidProjectHeadInputError);
    expect(store.readHead('catalog-a')?.revision).toBe(initial.resultingRevision);
    store.close();
  });

  it('accepts a well-formed supplementary Unicode pair in opaque request identity', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const result = store.commit({
      ...request('catalog-a', bundle(), 'request-😀', null),
      policyDigest: 'policy-😀',
      operationDigest: 'operation-😀',
    });
    expect(store.readReceipt('catalog-a', 'request-😀')).toEqual(result);
    store.close();
  });
});
