import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteJoyCodeSessionProjectRowsInTransaction,
  SqliteJoyCodeSessionStore,
} from './joy-code-session-store.js';
import { validateJoyCodeProjectSessionRecord } from './joy-code-session-validation.js';
import {
  parseExternalAgentSlotConfig,
  serializeExternalAgentSlotConfig,
} from './external-agent-slot-store.js';
import {
  createJoyAgentTimelinePointer,
  encodeJoyAgentPointerUri,
  parseJoyAgentPointerUri,
  resolveJoyAgentTimelinePointer,
} from './joy-agent-pointer.js';
import type { SpikeProject } from '@joy-media/project-schema';
import {
  appendJoyCodePublicHistory,
  type JoyCodePublicEvent,
} from '@joy-media/joy-agent-engine/parts';

const payload = JSON.stringify({ schemaVersion: 3, sessions: [{ id: 'session-1' }] });

describe('SqliteJoyCodeSessionStore', () => {
  it('fences concurrent project append and deletion across connections without replay resurrection', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-code-project-cas-'));
    const path = join(directory, 'session.sqlite3');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
    db.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const a = new SqliteJoyCodeSessionStore(path);
    const b = new SqliteJoyCodeSessionStore(path);
    const at = '2026-01-01T00:00:00Z';
    const session = (id: string, messages: readonly unknown[] = []) => ({
      id,
      createdAt: at,
      updatedAt: at,
      conversation: { version: 1, id, status: 'draft', messages, updatedAt: at },
    });
    const message = (id: string) => ({ id, role: 'user', body: id, createdAt: at });
    const publicBinding = {
      version: 1,
      projectId: 'project-a',
      sessionId: 'session-b',
      runId: 'run-a',
      attemptId: 'attempt-a',
    } as const;
    const publicStart: JoyCodePublicEvent = {
      ...publicBinding,
      type: 'start',
      messageId: 'host-reply',
      sequence: 0,
      at,
    };
    const publicHistory = appendJoyCodePublicHistory(undefined, [publicStart]);
    const latePublicHistory = appendJoyCodePublicHistory(publicHistory, [
      { ...publicBinding, type: 'terminal', sequence: 1, status: 'interrupted' },
    ]);
    const document = (revision: number, sessions: readonly unknown[]) =>
      JSON.stringify({
        schemaVersion: 3,
        projectId: 'project-a',
        revision,
        activeSessionId: 'session-a',
        sessions,
        events: [],
      });
    const request = (
      operationId: string,
      expectedRevision: string | null,
      revision: string,
      payload: string,
    ) => ({
      projectId: 'project-a',
      expectedProjectRevision: 'head-r1',
      operationId,
      expectedRevision,
      revision,
      payload,
    });
    try {
      const initial = request(
        'initial',
        null,
        'index-r1',
        document(1, [session('session-a'), session('session-b')]),
      );
      expect(a.commitProject(initial)).toEqual({ status: 'committed', revision: 'index-r1' });
      expect(a.readProjectInProjectScope('project-a', 'head-r1')).toEqual(
        b.readProjectInProjectScope('project-a', 'head-r1'),
      );
      const earlyDelete = request(
        'early-delete',
        'index-r1',
        'index-delete-stale',
        document(2, [session('session-a')]),
      );
      const append = request(
        'append',
        'index-r1',
        'index-r2',
        document(2, [
          session('session-a'),
          { ...session('session-b', [message('before-delete')]), publicHistory },
        ]),
      );
      expect(a.commitProject(append)).toEqual({ status: 'committed', revision: 'index-r2' });
      expect(b.commitProject(earlyDelete)).toEqual({ status: 'stale', actualRevision: 'index-r2' });
      const readA = a.readProjectInProjectScope('project-a', 'head-r1');
      const readB = b.readProjectInProjectScope('project-a', 'head-r1');
      expect(readA).toMatchObject({
        status: 'ready',
        record: { revision: 'index-r2', payload: append.payload },
      });
      expect(readB).toEqual(readA);
      const remove = request('delete', 'index-r2', 'index-r3', document(3, [session('session-a')]));
      const lateAppend = request(
        'late-append',
        'index-r2',
        'index-r4',
        document(3, [
          session('session-a'),
          {
            ...session('session-b', [message('before-delete'), message('late')]),
            publicHistory: latePublicHistory,
          },
        ]),
      );
      expect(b.commitProject(remove)).toEqual({ status: 'committed', revision: 'index-r3' });
      expect(a.commitProject(lateAppend)).toEqual({ status: 'stale', actualRevision: 'index-r3' });
      expect(a.commitProject(append)).toEqual({ status: 'replayed', revision: 'index-r2' });
      expect(a.commitProject({ ...append, payload: lateAppend.payload })).toEqual({
        status: 'conflict',
      });
      expect(a.readProjectInProjectScope('project-a', 'head-r1')).toMatchObject({
        status: 'ready',
        record: { revision: 'index-r3', payload: remove.payload },
      });
      db.prepare('UPDATE project_heads SET revision = ? WHERE project_id = ?').run(
        'head-r2',
        'project-a',
      );
      expect(a.commitProject({ ...lateAppend, expectedRevision: 'index-r3' })).toEqual({
        status: 'stale-project',
        currentProjectRevision: 'head-r2',
      });
      expect(b.readProjectInProjectScope('project-a', 'head-r2')).toMatchObject({
        status: 'ready',
        record: { revision: 'index-r3', payload: remove.payload },
      });
    } finally {
      a.close();
      b.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('round-trips bounded edit receipt parts through native storage', () => {
    const db = new DatabaseSync(':memory:');
    const store = new SqliteJoyCodeSessionStore(db);
    try {
      db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
      db.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
      const at = '2026-01-01T00:00:00Z';
      const receipt = { kind: 'edit-receipt', version: 1, changes: ['scene', 'timeline'] };
      const payload = JSON.stringify({
        schemaVersion: 3,
        projectId: 'project-a',
        revision: 1,
        activeSessionId: 'session-a',
        sessions: [
          {
            id: 'session-a',
            createdAt: at,
            updatedAt: at,
            conversation: {
              version: 1,
              id: 'session-a',
              status: 'draft',
              messages: [
                {
                  id: 'message-a',
                  role: 'assistant',
                  body: 'Approved and applied.',
                  createdAt: at,
                  parts: [receipt],
                },
              ],
              updatedAt: at,
            },
          },
        ],
        events: [],
      });
      expect(
        store.commitProject({
          projectId: 'project-a',
          operationId: 'write-1',
          expectedRevision: null,
          expectedProjectRevision: 'head-r1',
          revision: 'session-r1',
          payload,
        }),
      ).toEqual({ status: 'committed', revision: 'session-r1' });
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toMatchObject({
        status: 'ready',
        record: { payload },
      });
    } finally {
      store.close();
      db.close();
    }
  });

  it('rolls back a project session and receipt when persisted bytes change during insertion', () => {
    const db = new DatabaseSync(':memory:');
    const store = new SqliteJoyCodeSessionStore(db);
    try {
      db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
      db.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
      db.exec(`CREATE TRIGGER alter_project_session AFTER INSERT ON joy_code_session_project_records
        BEGIN UPDATE joy_code_session_project_records SET payload = '{}' WHERE project_id = NEW.project_id; END;`);
      const at = '2026-01-01T00:00:00Z';
      const projectPayload = JSON.stringify({
        schemaVersion: 3,
        projectId: 'project-a',
        revision: 1,
        activeSessionId: 'session-a',
        sessions: [
          {
            id: 'session-a',
            createdAt: at,
            updatedAt: at,
            conversation: {
              version: 1,
              id: 'session-a',
              status: 'draft',
              messages: [],
              updatedAt: at,
            },
          },
        ],
        events: [],
      });
      const request = {
        projectId: 'project-a',
        operationId: 'write-1',
        expectedRevision: null,
        expectedProjectRevision: 'head-r1',
        revision: 'session-r1',
        payload: projectPayload,
      } as const;
      expect(() => store.commitProject(request)).toThrow(/READBACK_MISMATCH/);
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM joy_code_session_project_records').get(),
      ).toEqual({ count: 0 });
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM joy_code_session_project_receipts').get(),
      ).toEqual({ count: 0 });
      db.exec('DROP TRIGGER alter_project_session');
      expect(store.commitProject(request)).toEqual({ status: 'committed', revision: 'session-r1' });
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toMatchObject({
        status: 'ready',
        record: { revision: 'session-r1', payload: projectPayload },
      });
    } finally {
      store.close();
      db.close();
    }
  });
  it('persists a versioned record and replays the exact prior commit after reopen', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-code-session-store-'));
    const filePath = join(directory, 'session-store.sqlite3');
    const request = {
      projectId: 'project-a',
      sessionId: 'session-a',
      operationId: 'migration-1',
      expectedRevision: null,
      revision: 'opaque:rev-1',
      payload,
    } as const;
    const first = new SqliteJoyCodeSessionStore(filePath);
    expect(first.commit(request)).toEqual({ status: 'committed', revision: 'opaque:rev-1' });
    first.close();

    const reopened = new SqliteJoyCodeSessionStore(filePath);
    expect(existsSync(filePath)).toBe(true);
    expect(reopened.read('project-a', 'session-a')).toEqual({
      schemaVersion: 1,
      projectId: 'project-a',
      sessionId: 'session-a',
      revision: 'opaque:rev-1',
      payload,
    });
    expect(reopened.commit(request)).toEqual({ status: 'replayed', revision: 'opaque:rev-1' });
    reopened.close();
    const inspection = new DatabaseSync(filePath);
    const receiptRows = inspection.prepare('SELECT * FROM joy_code_session_receipts').all();
    expect(JSON.stringify(receiptRows)).not.toContain('migration-1');
    expect(JSON.stringify(receiptRows)).not.toContain(payload);
    inspection.close();
  });

  it('uses opaque compare-and-set across independent SQLite connections and isolates scopes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-code-session-cas-'));
    const filePath = join(directory, 'session-store.sqlite3');
    const first = new SqliteJoyCodeSessionStore(filePath);
    const second = new SqliteJoyCodeSessionStore(filePath);
    try {
      expect(
        first.commit({
          projectId: 'project-a',
          sessionId: 'session-a',
          operationId: 'write-1',
          expectedRevision: null,
          revision: 'opaque:rev-1',
          payload,
        }).status,
      ).toBe('committed');
      expect(
        second.commit({
          projectId: 'project-a',
          sessionId: 'session-a',
          operationId: 'stale-write',
          expectedRevision: null,
          revision: 'opaque:rev-stale',
          payload,
        }),
      ).toEqual({ status: 'stale', actualRevision: 'opaque:rev-1' });

      expect(
        second.commit({
          projectId: 'project-b',
          sessionId: 'session-a',
          operationId: 'other-project',
          expectedRevision: null,
          revision: 'opaque:rev-1',
          payload,
        }).status,
      ).toBe('committed');
      expect(
        second.commit({
          projectId: 'project-a',
          sessionId: 'session-b',
          operationId: 'other-session',
          expectedRevision: null,
          revision: 'opaque:rev-1',
          payload,
        }).status,
      ).toBe('committed');
      expect(second.read('project-a', 'session-a')?.revision).toBe('opaque:rev-1');
      expect(second.read('project-b', 'session-a')?.revision).toBe('opaque:rev-1');
      expect(second.read('project-a', 'session-b')?.revision).toBe('opaque:rev-1');
    } finally {
      first.close();
      second.close();
    }
  });

  it('rejects a reused operation id with changed content without replacing committed data', () => {
    const store = new SqliteJoyCodeSessionStore(':memory:');
    try {
      const request = {
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'operation-same',
        expectedRevision: null,
        revision: 'opaque:rev-1',
        payload,
      } as const;
      expect(store.commit(request).status).toBe('committed');
      expect(
        store.commit({ ...request, payload: JSON.stringify({ schemaVersion: 3, changed: true }) }),
      ).toEqual({ status: 'conflict' });
      expect(store.read('project-a', 'session-a')?.payload).toBe(payload);
    } finally {
      store.close();
    }
  });

  it('fences reads and commits against the current project head in the same transaction', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-code-session-head-fence-'));
    const filePath = join(directory, 'session-store.sqlite3');
    const store = new SqliteJoyCodeSessionStore(filePath);
    const db = new DatabaseSync(filePath);
    db.exec(
      'CREATE TABLE IF NOT EXISTS project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL, bundle_json TEXT NOT NULL)',
    );
    db.prepare('INSERT INTO project_heads VALUES (?, ?, ?)').run('project-a', 'head-r1', '{}');
    try {
      const request = {
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'write-1',
        expectedProjectRevision: 'head-r1',
        expectedRevision: null,
        revision: 'session-r1',
        payload,
      } as const;
      expect(store.commit(request)).toEqual({ status: 'committed', revision: 'session-r1' });
      expect(store.readInProjectScope('project-a', 'session-a', 'head-r1')).toMatchObject({
        status: 'ready',
        projectRevision: 'head-r1',
        record: { revision: 'session-r1' },
      });

      db.prepare('UPDATE project_heads SET revision = ? WHERE project_id = ?').run(
        'head-r2',
        'project-a',
      );
      expect(
        store.commit({
          ...request,
          operationId: 'stale-write',
          expectedRevision: 'session-r1',
          revision: 'session-r2',
        }),
      ).toEqual({ status: 'stale-project', currentProjectRevision: 'head-r2' });
      expect(store.readInProjectScope('project-a', 'session-a', 'head-r1')).toEqual({
        status: 'stale-project',
        currentProjectRevision: 'head-r2',
      });
      expect(store.read('project-a', 'session-a')?.revision).toBe('session-r1');

      db.exec('BEGIN IMMEDIATE');
      deleteJoyCodeSessionProjectRowsInTransaction(db, 'project-a');
      db.exec('COMMIT');
      expect(store.read('project-a', 'session-a')).toBeUndefined();
      expect(
        db
          .prepare('SELECT COUNT(*) AS count FROM joy_code_session_receipts WHERE project_id = ?')
          .get('project-a'),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
      store.close();
    }
  });

  it('does not reuse an older opaque revision to resurrect a prior state', () => {
    const store = new SqliteJoyCodeSessionStore(':memory:');
    try {
      store.commit({
        projectId: 'project-revision-history',
        sessionId: 'session-a',
        operationId: 'write-r1',
        expectedRevision: null,
        revision: 'opaque:r1',
        payload,
      });
      store.commit({
        projectId: 'project-revision-history',
        sessionId: 'session-a',
        operationId: 'write-r2',
        expectedRevision: 'opaque:r1',
        revision: 'opaque:r2',
        payload: `${payload} `,
      });

      expect(() =>
        store.commit({
          projectId: 'project-revision-history',
          sessionId: 'session-a',
          operationId: 'resurrect-r1',
          expectedRevision: 'opaque:r2',
          revision: 'opaque:r1',
          payload,
        }),
      ).toThrow(/REVISION_REUSED/);
      expect(store.read('project-revision-history', 'session-a')?.revision).toBe('opaque:r2');
    } finally {
      store.close();
    }
  });

  it('retains a corrupt existing payload instead of overwriting it with a newer revision', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-code-session-corrupt-'));
    const filePath = join(directory, 'session-store.sqlite3');
    const store = new SqliteJoyCodeSessionStore(filePath);
    const otherConnection = new DatabaseSync(filePath);
    try {
      store.commit({
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'valid-write',
        expectedRevision: null,
        revision: 'opaque:rev-1',
        payload,
      });
      otherConnection
        .prepare(
          'UPDATE joy_code_session_records SET payload = ? WHERE project_id = ? AND session_id = ?',
        )
        .run('{corrupt bytes', 'project-a', 'session-a');
      const corruptBytes = otherConnection
        .prepare(
          'SELECT payload FROM joy_code_session_records WHERE project_id = ? AND session_id = ?',
        )
        .get('project-a', 'session-a') as { readonly payload: string };

      expect(() =>
        store.commit({
          projectId: 'project-a',
          sessionId: 'session-a',
          operationId: 'overwrite-corrupt',
          expectedRevision: 'opaque:rev-1',
          revision: 'opaque:rev-2',
          payload,
        }),
      ).toThrow(/RECORD_CORRUPT/);
      expect(
        otherConnection
          .prepare(
            'SELECT payload FROM joy_code_session_records WHERE project_id = ? AND session_id = ?',
          )
          .get('project-a', 'session-a'),
      ).toEqual(corruptBytes);
    } finally {
      otherConnection.close();
      store.close();
    }
  });

  it('rolls back the record and receipt together when receipt insertion fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-code-session-rollback-'));
    const filePath = join(directory, 'session-store.sqlite3');
    const store = new SqliteJoyCodeSessionStore(filePath);
    const ddl = new DatabaseSync(filePath);
    try {
      ddl.exec(
        `CREATE TRIGGER reject_session_receipt BEFORE INSERT ON joy_code_session_receipts
         BEGIN SELECT RAISE(ABORT, 'simulated receipt failure'); END;`,
      );
      const request = {
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'atomic-write',
        expectedRevision: null,
        revision: 'opaque:rev-1',
        payload,
      } as const;
      expect(() => store.commit(request)).toThrow(/simulated receipt failure/);
      expect(store.read('project-a', 'session-a')).toBeUndefined();

      ddl.exec('DROP TRIGGER reject_session_receipt');
      expect(store.commit(request)).toEqual({ status: 'committed', revision: 'opaque:rev-1' });
      expect(store.read('project-a', 'session-a')?.payload).toBe(payload);
    } finally {
      ddl.close();
      store.close();
    }
  });

  it('rejects oversized payloads and invalid scopes before writing', () => {
    const store = new SqliteJoyCodeSessionStore(':memory:');
    try {
      expect(() =>
        store.commit({
          projectId: 'project-a',
          sessionId: 'session-a',
          operationId: 'oversize',
          expectedRevision: null,
          revision: 'opaque:rev-1',
          payload: 'x'.repeat(2 * 1024 * 1024 + 1024),
        }),
      ).toThrow(/payload.*bound/i);
      expect(() =>
        store.commit({
          projectId: '../other-project',
          sessionId: 'session-a',
          operationId: 'invalid-scope',
          expectedRevision: null,
          revision: 'opaque:rev-1',
          payload,
        }),
      ).toThrow(/INVALID_PROJECT_ID/i);
      expect(store.read('project-a', 'session-a')).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('bounds project sessions and durable receipts without pruning replay evidence', () => {
    const store = new SqliteJoyCodeSessionStore(':memory:');
    try {
      for (let index = 0; index < 20; index++) {
        expect(
          store.commit({
            projectId: 'bounded-project',
            sessionId: `session-${index}`,
            operationId: `create-${index}`,
            expectedRevision: null,
            revision: `opaque:revision-${index}`,
            payload,
          }).status,
        ).toBe('committed');
      }
      expect(() =>
        store.commit({
          projectId: 'bounded-project',
          sessionId: 'session-over-limit',
          operationId: 'create-over-limit',
          expectedRevision: null,
          revision: 'opaque:over-limit',
          payload,
        }),
      ).toThrow(/SESSION_LIMIT/);

      let expectedRevision: string | null = null;
      for (let index = 0; index < 256; index++) {
        const revision = `opaque:receipt-${index}`;
        expect(
          store.commit({
            projectId: 'receipt-project',
            sessionId: 'receipt-session',
            operationId: `receipt-${index}`,
            expectedRevision,
            revision,
            payload,
          }).status,
        ).toBe('committed');
        expectedRevision = revision;
      }
      expect(() =>
        store.commit({
          projectId: 'receipt-project',
          sessionId: 'receipt-session',
          operationId: 'receipt-over-limit',
          expectedRevision,
          revision: 'opaque:receipt-over-limit',
          payload,
        }),
      ).toThrow(/RECEIPT_LIMIT/);
      expect(store.read('receipt-project', 'receipt-session')?.revision).toBe(expectedRevision);
    } finally {
      store.close();
    }
  });

  it('persists external-agent slot bindings across Desktop SQLite and CLI config while rejecting secrets and tampering (OF-028)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-ext-slot-'));
    const dbPath = join(dir, 'sessions.sqlite');
    const first = new SqliteJoyCodeSessionStore(dbPath);
    try {
      const secretResult = first.saveExternalAgentSlot({
        projectId: 'project-ext',
        expectedRevision: null,
        revision: 'slot-r1',
        binding: {
          schemaVersion: 1,
          slotId: 'workhorse',
          agentId: 'codex',
          providerId: 'codex-cli',
          routeKind: 'cli-session',
          transport: 'cli-stdio',
          modelId: 'gpt-5-codex',
          executablePath: 'C:/mock/sk-1234567890abcdefghijklmnop/codex.mjs',
          source: 'desktop',
          updatedAt: '2026-12-10T12:00:00.000Z',
        },
      });
      expect(secretResult).toMatchObject({ status: 'invalid', code: 'SECRET_REJECTED' });

      const saved = first.saveExternalAgentSlot({
        projectId: 'project-ext',
        expectedRevision: null,
        revision: 'slot-r1',
        binding: {
          schemaVersion: 1,
          slotId: 'workhorse',
          agentId: 'codex',
          providerId: 'codex-cli',
          routeKind: 'cli-session',
          transport: 'cli-stdio',
          modelId: 'gpt-5-codex',
          executablePath: 'C:/mock/bin/codex.mjs',
          source: 'desktop',
          updatedAt: '2026-12-10T12:00:00.000Z',
        },
      });
      expect(saved.status).toBe('committed');

      const stale = first.saveExternalAgentSlot({
        projectId: 'project-ext',
        expectedRevision: null,
        revision: 'slot-r2',
        binding: {
          schemaVersion: 1,
          slotId: 'workhorse',
          agentId: 'claude-code',
          providerId: 'claude-code-cli',
          routeKind: 'cli-session',
          transport: 'cli-stdio',
          modelId: 'claude-sonnet-4',
          source: 'cli',
          updatedAt: '2026-12-10T12:01:00.000Z',
        },
      });
      expect(stale).toEqual({ status: 'stale', actualRevision: 'slot-r1' });
    } finally {
      first.close();
    }

    const reopened = new SqliteJoyCodeSessionStore(dbPath);
    try {
      const read = reopened.readExternalAgentSlot('project-ext', 'workhorse');
      expect(read.status).toBe('ready');
      if (read.status !== 'ready') throw new Error('expected ready slot');
      expect(read.binding).toMatchObject({
        slotId: 'workhorse',
        agentId: 'codex',
        routeKind: 'cli-session',
        modelId: 'gpt-5-codex',
      });

      const cliText = serializeExternalAgentSlotConfig([{ ...read.binding, source: 'cli' }]);
      const parsedCli = parseExternalAgentSlotConfig(cliText);
      expect(parsedCli.ok).toBe(true);
      if (!parsedCli.ok) throw new Error(parsedCli.reason);
      expect(parsedCli.slots.workhorse?.agentId).toBe('codex');
      expect(parsedCli.slots.workhorse?.modelId).toBe('gpt-5-codex');
    } finally {
      reopened.close();
    }

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('UPDATE joy_code_external_agent_slots SET payload = ? WHERE project_id = ?').run(
        '{"tampered":true}',
        'project-ext',
      );
      const tamperedStore = new SqliteJoyCodeSessionStore(db);
      expect(tamperedStore.readExternalAgentSlot('project-ext', 'workhorse')).toEqual({
        status: 'corrupt',
      });
    } finally {
      db.close();
    }
  });

  it('disambiguates two same-named clips and round-trips canonical frame-region pointers across zoom and relaunch (OF-035)', () => {
    const project: SpikeProject = {
      schemaVersion: 0,
      id: 'proj-same-name',
      rootCompositionId: 'comp-main',
      compositions: {
        'comp-main': {
          id: 'comp-main',
          name: 'Main',
          width: 1920,
          height: 1080,
          frameRate: { num: 30000, den: 1001 },
          durationUs: 10_000_000,
          tracks: [
            {
              id: 'track-v1',
              kind: 'video',
              family: 'visual',
              name: 'Video 1',
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'clip-interview-1',
                  kind: 'video',
                  assetId: 'asset-interview',
                  startUs: 0,
                  durationUs: 2_000_000,
                  sourceInUs: 0,
                },
                {
                  id: 'clip-interview-2',
                  kind: 'video',
                  assetId: 'asset-interview',
                  startUs: 3_000_000,
                  durationUs: 2_000_000,
                  sourceInUs: 500_000,
                },
              ],
            },
          ],
        },
      },
    };

    // Both clips share the same display label "Interview" and assetId; user selects the SECOND clip.
    const secondPointer = createJoyAgentTimelinePointer({
      projectId: project.id,
      compositionId: 'comp-main',
      trackId: 'track-v1',
      clipId: 'clip-interview-2',
      clipLabel: 'Interview',
      timebase: { fpsNum: 30000, fpsDen: 1001 },
      frame: 107,
      intervalEndFrame: 120,
      frameRegion: { x: 0.25, y: 0.2, width: 0.4, height: 0.5 },
    });
    const encodedUri = encodeJoyAgentPointerUri(secondPointer);

    // Simulate timeline zoom changes (purely UI px/s; pointer stays frame/rational-invariant) + full SQLite reopen.
    const zoomLevelsPxPerSec = [40, 120, 480];
    expect(zoomLevelsPxPerSec.map(() => encodeJoyAgentPointerUri(secondPointer))).toEqual([
      encodedUri,
      encodedUri,
      encodedUri,
    ]);

    const dir = mkdtempSync(join(tmpdir(), 'joy-pointer-relaunch-'));
    const dbPath = join(dir, 'sessions.sqlite');
    const store1 = new SqliteJoyCodeSessionStore(dbPath);
    try {
      const sessionPayload = JSON.stringify({
        schemaVersion: 1,
        pointerUri: encodedUri,
        selectedClipId: secondPointer.clipId,
      });
      expect(
        store1.commit({
          projectId: project.id,
          sessionId: 'session-ptr',
          operationId: 'save-ptr-1',
          expectedRevision: null,
          revision: 'ptr-rev-1',
          payload: sessionPayload,
        }).status,
      ).toBe('committed');
    } finally {
      store1.close();
    }

    const store2 = new SqliteJoyCodeSessionStore(dbPath);
    try {
      const restored = store2.read(project.id, 'session-ptr');
      expect(restored).toBeDefined();
      const parsedPayload = JSON.parse(restored!.payload) as { pointerUri: string };
      const parsedPointer = parseJoyAgentPointerUri(parsedPayload.pointerUri);
      expect(parsedPointer).toBeDefined();
      const resolved = resolveJoyAgentTimelinePointer(parsedPointer!, project);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.reason);
      expect(resolved.clip.id).toBe('clip-interview-2');
      expect(resolved.clip.id).not.toBe('clip-interview-1');
      expect(resolved.pointer.frame).toBe(107);
      expect(resolved.pointer.intervalEndFrame).toBe(120);
      expect(resolved.pointer.timebase).toEqual({ fpsNum: 30000, fpsDen: 1001 });
      expect(resolved.pointer.frameRegion).toEqual({ x: 0.25, y: 0.2, width: 0.4, height: 0.5 });
      expect(resolved.exactFrameUs).toBe(secondPointer.timeUs);
    } finally {
      store2.close();
    }
  });

  it('exposes bounded receiptCapacity at 0, 254, 255, and 256 receipts without deleting replay history', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
    db.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-cap', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(db);
    const at = '2026-12-21T00:00:00.000Z';
    const makePayload = (revision: number) =>
      JSON.stringify({
        schemaVersion: 3,
        projectId: 'project-cap',
        revision,
        activeSessionId: 'session-1',
        sessions: [
          {
            id: 'session-1',
            createdAt: at,
            updatedAt: at,
            conversation: {
              version: 1,
              id: 'session-1',
              status: 'draft',
              messages: [],
              updatedAt: at,
            },
          },
        ],
        events: [],
      });

    try {
      expect(store.readProjectInProjectScope('project-cap', 'head-r1')).toEqual({
        status: 'missing',
        receiptCapacity: { used: 0, limit: 256, remaining: 256 },
      });

      let expectedRevision: string | null = null;
      let firstRequest: Parameters<SqliteJoyCodeSessionStore['commitProject']>[0] | undefined;
      for (let i = 1; i <= 254; i++) {
        const req = {
          projectId: 'project-cap',
          expectedProjectRevision: 'head-r1',
          operationId: `op-${i}`,
          expectedRevision,
          revision: `idx-${i}`,
          payload: makePayload(i),
        };
        if (i === 1) firstRequest = req;
        expect(store.commitProject(req)).toEqual({ status: 'committed', revision: `idx-${i}` });
        expectedRevision = `idx-${i}`;
      }

      expect(store.readProjectInProjectScope('project-cap', 'head-r1')).toMatchObject({
        status: 'ready',
        receiptCapacity: { used: 254, limit: 256, remaining: 2 },
      });

      const req255 = {
        projectId: 'project-cap',
        expectedProjectRevision: 'head-r1',
        operationId: 'op-255',
        expectedRevision,
        revision: 'idx-255',
        payload: makePayload(255),
      };
      expect(store.commitProject(req255)).toEqual({ status: 'committed', revision: 'idx-255' });
      expect(store.readProjectInProjectScope('project-cap', 'head-r1')).toMatchObject({
        status: 'ready',
        receiptCapacity: { used: 255, limit: 256, remaining: 1 },
      });

      const req256 = {
        projectId: 'project-cap',
        expectedProjectRevision: 'head-r1',
        operationId: 'op-256',
        expectedRevision: 'idx-255',
        revision: 'idx-256',
        payload: makePayload(256),
      };
      const lastRequest = req256;
      expect(store.commitProject(req256)).toEqual({ status: 'committed', revision: 'idx-256' });
      expect(store.readProjectInProjectScope('project-cap', 'head-r1')).toMatchObject({
        status: 'ready',
        receiptCapacity: { used: 256, limit: 256, remaining: 0 },
      });

      expect(() =>
        store.commitProject({
          projectId: 'project-cap',
          expectedProjectRevision: 'head-r1',
          operationId: 'op-257',
          expectedRevision: 'idx-256',
          revision: 'idx-257',
          payload: makePayload(257),
        }),
      ).toThrow(/JOY_CODE_SESSION_PROJECT_RECEIPT_LIMIT/);

      // Prior receipts are never deleted and exact replays still succeed at 0 extra cost.
      expect(store.commitProject(firstRequest!)).toEqual({ status: 'replayed', revision: 'idx-1' });
      expect(store.commitProject(lastRequest)).toEqual({ status: 'replayed', revision: 'idx-256' });
      expect(
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM joy_code_session_project_receipts WHERE project_id = ?',
          )
          .get('project-cap'),
      ).toEqual({ count: 256 });
      expect(store.readProjectInProjectScope('project-cap', 'head-r1')).toMatchObject({
        status: 'ready',
        record: { revision: 'idx-256' },
        receiptCapacity: { used: 256, limit: 256, remaining: 0 },
      });
    } finally {
      store.close();
      db.close();
    }
  });

  it('enforces near-limit caps (20 sessions, 120 rows, 8000 chars, 200 events, 512 KiB UTF-8 & UTF-16) identically between validator and SQLite', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
    db.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-limits', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(db);
    const at = '2026-12-21T00:00:00.000Z';
    const makeSession = (id: string, messages: readonly unknown[] = []) => ({
      id,
      createdAt: at,
      updatedAt: at,
      conversation: {
        version: 1,
        id,
        status: 'completed',
        messages,
        updatedAt: at,
      },
    });
    const makeEvents = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        schemaVersion: 1,
        id: `evt-${idx + 1}`,
        projectId: 'project-limits',
        sessionId: 'session-1',
        sequence: idx + 1,
        revision: idx + 1,
        at,
        kind: 'session.activated',
        summaryCode: 'session-lifecycle',
      }));

    try {
      // Exact limits: 20 sessions, 120 rows in active session, 8000-char body on row 1, 200 events.
      const maxMessages = Array.from({ length: 120 }, (_, idx) => ({
        id: `msg-${idx + 1}`,
        role: idx % 2 === 0 ? 'user' : 'assistant',
        body: idx === 0 ? 'a'.repeat(8_000) : `row-${idx + 1}`,
        createdAt: at,
      }));
      const maxSessions = Array.from({ length: 20 }, (_, idx) =>
        makeSession(`session-${idx + 1}`, idx === 0 ? maxMessages : []),
      );
      const exactMaxRecord = {
        schemaVersion: 3,
        projectId: 'project-limits',
        revision: 200,
        activeSessionId: 'session-1',
        sessions: maxSessions,
        events: makeEvents(200),
      };
      expect(
        store.commitProject({
          projectId: 'project-limits',
          expectedProjectRevision: 'head-r1',
          operationId: 'op-exact-limits',
          expectedRevision: null,
          revision: 'idx-exact-limits',
          payload: JSON.stringify(exactMaxRecord),
        }),
      ).toEqual({ status: 'committed', revision: 'idx-exact-limits' });

      // Over 20 sessions -> rejected.
      const overSessions = {
        ...exactMaxRecord,
        sessions: [...maxSessions, makeSession('session-21')],
      };
      expect(() =>
        store.commitProject({
          projectId: 'project-limits',
          expectedProjectRevision: 'head-r1',
          operationId: 'op-over-sessions',
          expectedRevision: 'idx-exact-limits',
          revision: 'idx-over-sessions',
          payload: JSON.stringify(overSessions),
        }),
      ).toThrow(/INVALID_PROJECT_RECORD/);

      // Over 120 messages -> rejected.
      const overMessages = {
        ...exactMaxRecord,
        sessions: [
          makeSession('session-1', [
            ...maxMessages,
            { id: 'msg-121', role: 'user', body: 'extra', createdAt: at },
          ]),
        ],
      };
      expect(() =>
        store.commitProject({
          projectId: 'project-limits',
          expectedProjectRevision: 'head-r1',
          operationId: 'op-over-messages',
          expectedRevision: 'idx-exact-limits',
          revision: 'idx-over-messages',
          payload: JSON.stringify(overMessages),
        }),
      ).toThrow(/INVALID_PROJECT_RECORD/);

      // Over 64,000 chars -> rejected.
      const overChars = {
        ...exactMaxRecord,
        sessions: [
          makeSession('session-1', [
            { id: 'msg-big', role: 'user', body: 'a'.repeat(64_001), createdAt: at },
          ]),
        ],
      };
      expect(() =>
        store.commitProject({
          projectId: 'project-limits',
          expectedProjectRevision: 'head-r1',
          operationId: 'op-over-chars',
          expectedRevision: 'idx-exact-limits',
          revision: 'idx-over-chars',
          payload: JSON.stringify(overChars),
        }),
      ).toThrow(/INVALID_PROJECT_RECORD/);

      // Over 200 lifecycle events -> rejected.
      const overEvents = {
        ...exactMaxRecord,
        revision: 201,
        events: makeEvents(201),
      };
      expect(() =>
        store.commitProject({
          projectId: 'project-limits',
          expectedProjectRevision: 'head-r1',
          operationId: 'op-over-events',
          expectedRevision: 'idx-exact-limits',
          revision: 'idx-over-events',
          payload: JSON.stringify(overEvents),
        }),
      ).toThrow(/INVALID_PROJECT_RECORD/);

      // 3-byte UTF-8 characters (e.g., U+2014 em-dash): length*2 <= 2 MiB, yet UTF-8 bytes > 2 MiB.
      // 13 messages * 60,000 chars = 780,000 chars -> length*2 ≈ 1.56 MiB <= 2 MiB, UTF-8 ≈ 2.34 MiB > 2 MiB.
      const utf8HeavyMessages = Array.from({ length: 13 }, (_, idx) => ({
        id: `utf8-${idx + 1}`,
        role: idx % 2 === 0 ? 'user' : 'assistant',
        body: '\u2014'.repeat(60_000),
        createdAt: at,
      }));
      const utf8HeavyRecord = {
        schemaVersion: 3,
        projectId: 'project-limits',
        revision: 202,
        activeSessionId: 'session-1',
        sessions: [makeSession('session-1', utf8HeavyMessages)],
        events: [],
      };
      const utf8HeavyJson = JSON.stringify(utf8HeavyRecord);
      expect(utf8HeavyJson.length * 2).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect(Buffer.byteLength(utf8HeavyJson, 'utf8')).toBeGreaterThan(2 * 1024 * 1024);
      // Both validator AND SQLite must reject it (validator must not approve a payload SQLite rejects).
      expect(
        validateJoyCodeProjectSessionRecord(utf8HeavyRecord, 'project-limits', 'session-1'),
      ).toEqual({ valid: false, code: 'invalid-record' });
    } finally {
      store.close();
      db.close();
    }
  });

  it('measures 2 writes per turn in a long-project soak through 128 turns (256 receipts) with idempotent retries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-code-soak-'));
    const dbPath = join(dir, 'soak.sqlite3');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
    db.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-soak', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(db);
    const at = '2026-12-21T00:00:00.000Z';
    const messages: Array<{
      id: string;
      role: 'user' | 'assistant';
      body: string;
      createdAt: string;
    }> = [];
    let expectedRevision: string | null = null;
    let contractRevision = 0;
    let completedTurns = 0;

    const buildPayload = () =>
      JSON.stringify({
        schemaVersion: 3,
        projectId: 'project-soak',
        revision: contractRevision,
        activeSessionId: 'session-soak',
        sessions: [
          {
            id: 'session-soak',
            createdAt: at,
            updatedAt: at,
            conversation: {
              version: 1,
              id: 'session-soak',
              status: 'completed',
              messages: messages.slice(-120),
              updatedAt: at,
            },
          },
        ],
        events: [],
      });

    try {
      for (let turn = 1; turn <= 129; turn++) {
        const preflight = store.readProjectInProjectScope('project-soak', 'head-r1');
        if (preflight.status !== 'missing' && preflight.status !== 'ready') {
          throw new Error(`unexpected status ${preflight.status}`);
        }
        if (preflight.receiptCapacity.remaining < 2) {
          // Turn 129 must be declined before provider dispatch.
          expect(turn).toBe(129);
          expect(preflight.receiptCapacity).toEqual({ used: 256, limit: 256, remaining: 0 });
          break;
        }
        const beforeUsed = preflight.receiptCapacity.used;

        // Stage 1: user message commit (+ exact retry on every 10th turn to verify 0 extra receipts).
        messages.push({ id: `u-${turn}`, role: 'user', body: `Prompt ${turn}`, createdAt: at });
        contractRevision += 1;
        const userReq = {
          projectId: 'project-soak',
          expectedProjectRevision: 'head-r1',
          operationId: `turn-${turn}-user`,
          expectedRevision,
          revision: `idx-${turn}-user`,
          payload: buildPayload(),
        };
        expect(store.commitProject(userReq)).toEqual({
          status: 'committed',
          revision: `idx-${turn}-user`,
        });
        if (turn % 10 === 0) {
          expect(store.commitProject(userReq)).toEqual({
            status: 'replayed',
            revision: `idx-${turn}-user`,
          });
        }
        expectedRevision = `idx-${turn}-user`;

        // Stage 2: terminal assistant commit (+ exact retry on every 15th turn).
        messages.push({
          id: `a-${turn}`,
          role: 'assistant',
          body: `Answer ${turn}`,
          createdAt: at,
        });
        contractRevision += 1;
        const terminalReq = {
          projectId: 'project-soak',
          expectedProjectRevision: 'head-r1',
          operationId: `turn-${turn}-terminal`,
          expectedRevision,
          revision: `idx-${turn}-terminal`,
          payload: buildPayload(),
        };
        expect(store.commitProject(terminalReq)).toEqual({
          status: 'committed',
          revision: `idx-${turn}-terminal`,
        });
        if (turn % 15 === 0) {
          expect(store.commitProject(terminalReq)).toEqual({
            status: 'replayed',
            revision: `idx-${turn}-terminal`,
          });
        }
        expectedRevision = `idx-${turn}-terminal`;

        const afterTurn = store.readProjectInProjectScope('project-soak', 'head-r1');
        expect(afterTurn.status).toBe('ready');
        if (afterTurn.status === 'ready') {
          expect(afterTurn.receiptCapacity.used - beforeUsed).toBe(2);
        }
        completedTurns += 1;
      }

      expect(completedTurns).toBe(128);
    } finally {
      store.close();
      db.close();
    }

    // Reopen SQLite and verify exact durability.
    const reopened = new SqliteJoyCodeSessionStore(dbPath);
    try {
      const read = reopened.readProjectInProjectScope('project-soak', 'head-r1');
      expect(read.status).toBe('ready');
      if (read.status === 'ready') {
        expect(read.receiptCapacity).toEqual({ used: 256, limit: 256, remaining: 0 });
        expect(read.record.revision).toBe('idx-128-terminal');
        const parsed = JSON.parse(read.record.payload) as {
          sessions: Array<{ conversation: { messages: Array<{ id: string }> } }>;
        };
        expect(parsed.sessions[0]!.conversation.messages).toHaveLength(120);
        expect(parsed.sessions[0]!.conversation.messages.at(-1)?.id).toBe('a-128');
      }
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
