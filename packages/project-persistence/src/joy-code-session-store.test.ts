import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteJoyCodeSessionProjectRowsInTransaction,
  SqliteJoyCodeSessionStore,
} from './joy-code-session-store.js';

const payload = JSON.stringify({ schemaVersion: 3, sessions: [{ id: 'session-1' }] });

describe('SqliteJoyCodeSessionStore', () => {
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
          payload: 'x'.repeat(600 * 1024),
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
});
