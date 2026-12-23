import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  SqliteJoyCodeSessionStore,
} from '@joy-media/project-persistence/desktop';
import { joyCodeProjectSessionHandlers } from './joy-code-session-ipc.js';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';

const NOW = '2026-12-21T00:00:00.000Z';

function makeRecord(projectId: string, revision: number, sessionId = 'session-a') {
  return {
    schemaVersion: 3 as const,
    projectId,
    revision,
    activeSessionId: sessionId,
    sessions: [
      {
        id: sessionId,
        createdAt: NOW,
        updatedAt: NOW,
        draft: `draft-${revision}`,
        conversation: {
          version: 1 as const,
          id: sessionId,
          status: 'draft' as const,
          messages: [],
          updatedAt: NOW,
        },
      },
    ],
    events: [],
  };
}

describe('joyCodeProjectSessionHandlers catalog & folder storage route parity', () => {
  it('exposes receiptCapacity at 0, 254, 255, and 256 receipts on catalog route with stale/missing/corrupt/UTF-8 bounds checks', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
    db.prepare('INSERT INTO project_heads VALUES (?, ?)').run('catalog-p1', 'head-1');
    const store = new SqliteJoyCodeSessionStore(db);

    try {
      // Missing project
      expect(
        joyCodeProjectSessionHandlers.read(store, {
          schemaVersion: 1,
          projectId: 'missing-project',
          expectedProjectRevision: 'head-1',
        }),
      ).toEqual({
        ok: true,
        data: { schemaVersion: 1, status: 'project-missing' },
      });

      // Stale native head
      expect(
        joyCodeProjectSessionHandlers.read(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-stale',
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          currentProjectRevision: 'head-1',
        },
      });

      // Fresh project -> missing with full 256 capacity
      expect(
        joyCodeProjectSessionHandlers.read(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
        }),
      ).toEqual({
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'missing',
          projectId: 'catalog-p1',
          projectRevision: 'head-1',
          receiptCapacity: { used: 0, limit: 256, remaining: 256 },
        },
      });

      // Commit up to 254 receipts
      let expectedIndexRevision: string | null = null;
      for (let i = 1; i <= 254; i++) {
        const res = joyCodeProjectSessionHandlers.commit(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
          expectedIndexRevision,
          indexRevision: `idx-${i}`,
          operationId: `op-${i}`,
          record: makeRecord('catalog-p1', i),
        });
        expect(res).toMatchObject({
          ok: true,
          data: { status: 'committed', indexRevision: `idx-${i}` },
        });
        expectedIndexRevision = `idx-${i}`;
      }

      // 254 used -> remaining: 2
      expect(
        joyCodeProjectSessionHandlers.read(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
        }),
      ).toMatchObject({
        ok: true,
        data: {
          status: 'ready',
          indexRevision: 'idx-254',
          receiptCapacity: { used: 254, limit: 256, remaining: 2 },
        },
      });

      // Stale index check
      expect(
        joyCodeProjectSessionHandlers.commit(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
          expectedIndexRevision: 'idx-stale',
          indexRevision: 'idx-255-stale',
          operationId: 'op-255-stale',
          record: makeRecord('catalog-p1', 255),
        }),
      ).toEqual({
        ok: true,
        data: { schemaVersion: 1, status: 'stale', currentIndexRevision: 'idx-254' },
      });

      // 3-byte UTF-8 > 512 KiB rejected cleanly as invalid-record (NOT STORAGE_UNAVAILABLE)
      const utf8Heavy = makeRecord('catalog-p1', 255);
      (utf8Heavy.sessions[0]!.conversation.messages as unknown[]).push(
        ...Array.from({ length: 24 }, (_, idx) => ({
          id: `m-${idx}`,
          role: 'user',
          body: '\u2014'.repeat(8_000),
          createdAt: NOW,
        })),
      );
      expect(
        joyCodeProjectSessionHandlers.commit(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
          expectedIndexRevision: 'idx-254',
          indexRevision: 'idx-255-big',
          operationId: 'op-255-big',
          record: utf8Heavy,
        }),
      ).toEqual({
        ok: true,
        data: { schemaVersion: 1, status: 'invalid-record', code: 'INVALID_RECORD' },
      });

      // 255th commit -> remaining: 1
      expect(
        joyCodeProjectSessionHandlers.commit(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
          expectedIndexRevision: 'idx-254',
          indexRevision: 'idx-255',
          operationId: 'op-255',
          record: makeRecord('catalog-p1', 255),
        }),
      ).toMatchObject({ ok: true, data: { status: 'committed', indexRevision: 'idx-255' } });
      expect(
        joyCodeProjectSessionHandlers.read(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
        }),
      ).toMatchObject({
        ok: true,
        data: {
          status: 'ready',
          receiptCapacity: { used: 255, limit: 256, remaining: 1 },
        },
      });

      // 256th commit -> remaining: 0
      const commit256Payload = {
        schemaVersion: 1,
        projectId: 'catalog-p1',
        expectedProjectRevision: 'head-1',
        expectedIndexRevision: 'idx-255',
        indexRevision: 'idx-256',
        operationId: 'op-256',
        record: makeRecord('catalog-p1', 256),
      };
      expect(joyCodeProjectSessionHandlers.commit(store, commit256Payload)).toMatchObject({
        ok: true,
        data: { status: 'committed', indexRevision: 'idx-256' },
      });
      expect(
        joyCodeProjectSessionHandlers.read(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
        }),
      ).toMatchObject({
        ok: true,
        data: {
          status: 'ready',
          receiptCapacity: { used: 256, limit: 256, remaining: 0 },
        },
      });

      // 257th commit -> RECEIPT_LIMIT_REACHED; exact replay of 256th still succeeds
      expect(
        joyCodeProjectSessionHandlers.commit(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
          expectedIndexRevision: 'idx-256',
          indexRevision: 'idx-257',
          operationId: 'op-257',
          record: makeRecord('catalog-p1', 257),
        }),
      ).toEqual({
        ok: true,
        data: { schemaVersion: 1, status: 'unavailable', code: 'RECEIPT_LIMIT_REACHED' },
      });
      expect(joyCodeProjectSessionHandlers.commit(store, commit256Payload)).toMatchObject({
        ok: true,
        data: { status: 'replayed', indexRevision: 'idx-256' },
      });

      // Corrupt record returns corrupt status without leaking content
      db.prepare(
        'UPDATE joy_code_session_project_records SET payload = ? WHERE project_id = ?',
      ).run('{corrupt-secret-body', 'catalog-p1');
      expect(
        joyCodeProjectSessionHandlers.read(store, {
          schemaVersion: 1,
          projectId: 'catalog-p1',
          expectedProjectRevision: 'head-1',
        }),
      ).toEqual({
        ok: true,
        data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
      });
    } finally {
      store.close();
      db.close();
    }
  });

  it('exposes identical receiptCapacity at 0, 254, 255, and 256 receipts through the folder-worker route', async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'joy-folder-receipt-cap-'));
    const catalogPath = path.join(directory, 'catalog.sqlite');
    const projectsRoot = path.join(directory, 'projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    const projectId = 'folder-cap-p1';
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Folder receipt capacity',
      now: NOW,
      width: 320,
      height: 180,
      fps: 30,
    });
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: 'Folder receipt capacity',
      originals: [],
      commit: {
        projectId,
        requestKey: 'head-initial',
        expectedRevision: null,
        bundle: {
          timeline: empty.timeline,
          visual: empty.visual,
          lookInstances: emptyLookInstancesDocument(projectId),
        },
        policyDigest: 'policy-v1',
        operationDigest: 'operation-v1',
      },
    });
    if (!created.ok) throw new Error(created.message);
    const headRevision = created.value.revision;

    const runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
    let seq = 0;
    const callWorker = async (action: 'read' | 'commit', request: Record<string, unknown>) => {
      const response = await runtime.dispatch({
        version: 1,
        requestId: `folder-req-${++seq}`,
        projectId,
        operation: 'joy-code.project-session',
        payload: { action, request },
      });
      if (!response?.ok) throw new Error(`folder worker failed: ${JSON.stringify(response)}`);
      return response.value as {
        kind: 'bound' | 'unbound';
        value?: { ok: boolean; data: unknown };
      };
    };

    try {
      // Unbound project returns unbound cleanly
      const unbound = await runtime.dispatch({
        version: 1,
        requestId: `folder-req-${++seq}`,
        projectId: 'unbound-project',
        operation: 'joy-code.project-session',
        payload: {
          action: 'read',
          request: {
            schemaVersion: 1,
            projectId: 'unbound-project',
            expectedProjectRevision: headRevision,
          },
        },
      });
      expect(unbound).toMatchObject({ ok: true, value: { kind: 'unbound' } });

      // Stale head on bound folder
      const staleHead = await callWorker('read', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: 'stale-head',
      });
      expect(staleHead).toMatchObject({
        kind: 'bound',
        value: {
          ok: true,
          data: { status: 'stale-project', currentProjectRevision: headRevision },
        },
      });

      // Fresh folder -> missing with 256 remaining
      const initial = await callWorker('read', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: headRevision,
      });
      expect(initial).toEqual({
        kind: 'bound',
        value: {
          ok: true,
          data: {
            schemaVersion: 1,
            status: 'missing',
            projectId,
            projectRevision: headRevision,
            receiptCapacity: { used: 0, limit: 256, remaining: 256 },
          },
        },
      });

      // Commit 254 times
      let expectedIndexRevision: string | null = null;
      for (let i = 1; i <= 254; i++) {
        const res = await callWorker('commit', {
          schemaVersion: 1,
          projectId,
          expectedProjectRevision: headRevision,
          expectedIndexRevision,
          indexRevision: `f-idx-${i}`,
          operationId: `f-op-${i}`,
          record: makeRecord(projectId, i),
        });
        expect(res.value).toMatchObject({
          ok: true,
          data: { status: 'committed', indexRevision: `f-idx-${i}` },
        });
        expectedIndexRevision = `f-idx-${i}`;
      }

      // 254 used -> remaining: 2
      expect(
        await callWorker('read', {
          schemaVersion: 1,
          projectId,
          expectedProjectRevision: headRevision,
        }),
      ).toMatchObject({
        kind: 'bound',
        value: {
          ok: true,
          data: {
            status: 'ready',
            indexRevision: 'f-idx-254',
            receiptCapacity: { used: 254, limit: 256, remaining: 2 },
          },
        },
      });

      // 255th commit -> remaining: 1
      await callWorker('commit', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: headRevision,
        expectedIndexRevision: 'f-idx-254',
        indexRevision: 'f-idx-255',
        operationId: 'f-op-255',
        record: makeRecord(projectId, 255),
      });
      expect(
        await callWorker('read', {
          schemaVersion: 1,
          projectId,
          expectedProjectRevision: headRevision,
        }),
      ).toMatchObject({
        kind: 'bound',
        value: {
          ok: true,
          data: {
            status: 'ready',
            receiptCapacity: { used: 255, limit: 256, remaining: 1 },
          },
        },
      });

      // 256th commit -> remaining: 0
      const commit256 = {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: headRevision,
        expectedIndexRevision: 'f-idx-255',
        indexRevision: 'f-idx-256',
        operationId: 'f-op-256',
        record: makeRecord(projectId, 256),
      };
      await callWorker('commit', commit256);
      expect(
        await callWorker('read', {
          schemaVersion: 1,
          projectId,
          expectedProjectRevision: headRevision,
        }),
      ).toMatchObject({
        kind: 'bound',
        value: {
          ok: true,
          data: {
            status: 'ready',
            receiptCapacity: { used: 256, limit: 256, remaining: 0 },
          },
        },
      });

      // 257th commit -> RECEIPT_LIMIT_REACHED; replay of 256th still succeeds
      expect(
        await callWorker('commit', {
          schemaVersion: 1,
          projectId,
          expectedProjectRevision: headRevision,
          expectedIndexRevision: 'f-idx-256',
          indexRevision: 'f-idx-257',
          operationId: 'f-op-257',
          record: makeRecord(projectId, 257),
        }),
      ).toMatchObject({
        kind: 'bound',
        value: {
          ok: true,
          data: { status: 'unavailable', code: 'RECEIPT_LIMIT_REACHED' },
        },
      });
      expect(await callWorker('commit', commit256)).toMatchObject({
        kind: 'bound',
        value: {
          ok: true,
          data: { status: 'replayed', indexRevision: 'f-idx-256' },
        },
      });
    } finally {
      await runtime.dispatch({
        version: 1,
        requestId: `folder-req-${++seq}`,
        projectId,
        operation: 'shutdown',
        payload: {},
      });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
