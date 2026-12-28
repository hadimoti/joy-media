import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  deleteJoyCodeSessionProjectRowsInTransaction,
  SqliteJoyCodeSessionStore,
} from './joy-code-session-store.js';
import { createJoyCodeSessionNativeHandlers } from './joy-code-session-handler.js';
import { validateJoyCodeProjectSessionRecord } from './joy-code-session-validation.js';

interface SessionFixture {
  id: string;
  createdAt: string;
  updatedAt: string;
  conversation: {
    version: number;
    id: string;
    status: string;
    messages: unknown[];
    updatedAt: string;
    recentEntityReferences?: Record<string, unknown>[];
  };
}

interface ContractFixture {
  schemaVersion: number;
  projectId: string;
  revision: number;
  activeSessionId: string;
  sessions: SessionFixture[];
  events: unknown[];
}

function record(projectId = 'project-a', sessionId = 'session-a'): ContractFixture {
  return {
    schemaVersion: 3,
    projectId,
    revision: 0,
    activeSessionId: sessionId,
    sessions: [
      {
        id: sessionId,
        createdAt: '2026-11-24T10:00:00.000Z',
        updatedAt: '2026-11-24T10:00:00.000Z',
        conversation: {
          version: 1,
          id: sessionId,
          status: 'draft',
          messages: [],
          updatedAt: '2026-11-24T10:00:00.000Z',
        },
      },
    ],
    events: [],
  };
}

describe('Joy Code shared session validation', () => {
  it('accepts bounded session drafts and compacted event pages after session deletion', () => {
    const value = record();
    const sessionA = value.sessions[0]!;
    const sessionB = {
      ...sessionA,
      id: 'session-b',
      conversation: { ...sessionA.conversation, id: 'session-b' },
      draft: 'unsent local text',
    };
    value.sessions.push(sessionB);
    value.revision = 3;
    value.events = [
      {
        schemaVersion: 1,
        id: 'event-1',
        projectId: 'project-a',
        sessionId: 'session-a',
        sequence: 1,
        revision: 1,
        at: '2026-11-24T10:00:00.000Z',
        kind: 'session.created',
        summaryCode: 'session-lifecycle',
      },
      {
        schemaVersion: 1,
        id: 'event-3',
        projectId: 'project-a',
        sessionId: 'session-b',
        sequence: 2,
        revision: 3,
        at: '2026-11-24T10:02:00.000Z',
        kind: 'session.created',
        summaryCode: 'session-lifecycle',
      },
    ];
    expect(validateJoyCodeProjectSessionRecord(value, 'project-a', 'session-a')).toMatchObject({
      valid: true,
    });

    sessionB.draft = 'x'.repeat(64_001);
    expect(validateJoyCodeProjectSessionRecord(value, 'project-a', 'session-a')).toMatchObject({
      valid: false,
    });
  });

  it('validates a v3 project contract only within the expected project and session scope', () => {
    const valid = record();
    expect(validateJoyCodeProjectSessionRecord(valid, 'project-a', 'session-a')).toMatchObject({
      valid: true,
      record: { schemaVersion: 3, projectId: 'project-a' },
    });
    expect(validateJoyCodeProjectSessionRecord(valid, 'project-b', 'session-a')).toEqual({
      valid: false,
      code: 'project-mismatch',
    });
    expect(validateJoyCodeProjectSessionRecord(valid, 'project-a', 'session-missing')).toEqual({
      valid: false,
      code: 'session-missing',
    });
    expect(
      validateJoyCodeProjectSessionRecord(
        record('project-a', 'legacy thread 1'),
        'project-a',
        'legacy thread 1',
      ),
    ).toMatchObject({ valid: true });
  });

  it('rejects unknown message and event fields, malformed references, and oversize records', () => {
    const withUnknownMessageField = record();
    (withUnknownMessageField.sessions[0]!.conversation.messages as unknown[]).push({
      id: 'message-1',
      role: 'user',
      body: 'hello',
      createdAt: '2026-11-24T10:00:00.000Z',
      providerSecret: 'must-not-cross-boundary',
    } as never);
    expect(
      validateJoyCodeProjectSessionRecord(withUnknownMessageField, 'project-a', 'session-a'),
    ).toMatchObject({ valid: false, code: 'invalid-record' });

    const withInvalidEvent = record();
    (withInvalidEvent.events as unknown[]).push({
      schemaVersion: 1,
      id: 'event-1',
      projectId: 'project-a',
      sessionId: 'session-a',
      sequence: 1,
      revision: 1,
      at: '2026-11-24T10:00:00.000Z',
      kind: 'plan.approved',
      summaryCode: 'text-edit',
      prompt: 'must-not-cross-boundary',
    } as never);
    expect(
      validateJoyCodeProjectSessionRecord(withInvalidEvent, 'project-a', 'session-a'),
    ).toMatchObject({
      valid: false,
      code: 'invalid-record',
    });

    const tooLarge = record();
    (tooLarge.sessions[0]!.conversation.messages as unknown[]).push({
      id: 'message-big',
      role: 'user',
      body: 'x'.repeat(64_001),
      createdAt: '2026-11-24T10:00:00.000Z',
    });
    expect(validateJoyCodeProjectSessionRecord(tooLarge, 'project-a', 'session-a')).toMatchObject({
      valid: false,
      code: 'invalid-record',
    });
  });

  it('accepts bounded existing message parts and current-project entity references', () => {
    const value = record();
    value.sessions[0]!.conversation.messages = [
      {
        id: 'message-1',
        role: 'user',
        body: 'hello',
        createdAt: '2026-11-24T10:00:00.000Z',
        parts: [
          { kind: 'text', text: 'hello' },
          { kind: 'image', jobId: 'job-1', label: 'Preview' },
        ],
      },
    ];
    value.sessions[0]!.conversation.recentEntityReferences = [
      {
        version: 1,
        projectId: 'project-a',
        executionId: 'execution-1',
        resultRevision: 'head:timeline=1',
        entityId: 'clip-1',
        entityKind: 'visual-text',
        label: 'Text layer',
      },
    ];
    expect(validateJoyCodeProjectSessionRecord(value, 'project-a', 'session-a')).toMatchObject({
      valid: true,
    });
    value.sessions[0]!.conversation.recentEntityReferences![0]!.projectId = 'other-project';
    expect(validateJoyCodeProjectSessionRecord(value, 'project-a', 'session-a')).toMatchObject({
      valid: false,
      code: 'invalid-record',
    });
  });
});

describe('Joy Code native session handlers', () => {
  it('keeps a project session index durable and CAS-protected across two writers', () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'joy-session-index-'));
    const filePath = path.join(directory, 'profile.sqlite3');
    const database = new DatabaseSync(filePath);
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const secondDatabase = new DatabaseSync(filePath);
    const secondWriter = new SqliteJoyCodeSessionStore(secondDatabase);
    const payload = JSON.stringify(record());
    try {
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
        status: 'missing',
        receiptCapacity: { used: 0, limit: 256, remaining: 256 },
      });
      expect(store.readProjectInProjectScope('project-a', 'stale-head')).toEqual({
        status: 'stale-project',
        currentProjectRevision: 'head-r1',
      });
      expect(
        store.commitProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          operationId: 'create-session-index',
          expectedRevision: null,
          revision: 'index-r1',
          payload,
        }),
      ).toEqual({ status: 'committed', revision: 'index-r1' });
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
        status: 'ready',
        projectRevision: 'head-r1',
        record: {
          schemaVersion: 1,
          projectId: 'project-a',
          revision: 'index-r1',
          payload,
        },
        receiptCapacity: { used: 1, limit: 256, remaining: 255 },
      });
      expect(
        secondWriter.commitProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          operationId: 'second-writer',
          expectedRevision: null,
          revision: 'index-r2',
          payload,
        }),
      ).toEqual({ status: 'stale', actualRevision: 'index-r1' });
    } finally {
      store.close();
      secondWriter.close();
      database.close();
      secondDatabase.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('adopts the highest valid legacy session contract as the project index source', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const legacy = record();
    legacy.revision = 4;
    legacy.sessions.push({
      id: 'session-b',
      createdAt: '2026-11-24T10:00:00.000Z',
      updatedAt: '2026-11-24T10:00:00.000Z',
      conversation: {
        version: 1,
        id: 'session-b',
        status: 'draft',
        messages: [],
        updatedAt: '2026-11-24T10:00:00.000Z',
      },
    });
    const payload = JSON.stringify(legacy);
    const older = { ...legacy, revision: 2 };
    const olderPayload = JSON.stringify(older);
    try {
      store.commit({
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'migration-session-a',
        expectedRevision: null,
        revision: 'session-r1',
        payload,
        expectedProjectRevision: 'head-r1',
      });
      store.commit({
        projectId: 'project-a',
        sessionId: 'session-b',
        operationId: 'migration-session-b',
        expectedRevision: null,
        revision: 'session-r2',
        payload: olderPayload,
        expectedProjectRevision: 'head-r1',
      });
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
        status: 'ready',
        projectRevision: 'head-r1',
        record: { schemaVersion: 1, projectId: 'project-a', revision: null, payload },
        receiptCapacity: { used: 0, limit: 256, remaining: 256 },
      });
    } finally {
      store.close();
      database.close();
    }
  });

  it('marks a damaged durable project index as corrupt without returning its payload', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    try {
      store.commitProject({
        projectId: 'project-a',
        expectedProjectRevision: 'head-r1',
        operationId: 'write-index',
        expectedRevision: null,
        revision: 'index-r1',
        payload: JSON.stringify(record()),
      });
      database
        .prepare(
          'UPDATE joy_code_session_project_records SET payload_sha256 = ? WHERE project_id = ?',
        )
        .run('broken', 'project-a');
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
        status: 'corrupt',
      });
    } finally {
      store.close();
      database.close();
    }
  });

  it.each(['digest-mismatch', 'valid-digest-invalid-json'] as const)(
    'refuses a hydrated writer over a corrupt project index (%s)',
    (damage) => {
      const database = new DatabaseSync(':memory:');
      database.exec(
        'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
      );
      database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
      const store = new SqliteJoyCodeSessionStore(database);
      const payload = JSON.stringify(record());
      try {
        store.commitProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          operationId: 'initial',
          expectedRevision: null,
          revision: 'index-r1',
          payload,
        });
        const corrupt = '{synthetic-corruption';
        const hash =
          damage === 'digest-mismatch'
            ? '0'.repeat(64)
            : createHash('sha256').update(corrupt).digest('hex');
        database
          .prepare(
            'UPDATE joy_code_session_project_records SET payload = ?, payload_sha256 = ? WHERE project_id = ?',
          )
          .run(corrupt, hash, 'project-a');
        const before = database
          .prepare('SELECT * FROM joy_code_session_project_records WHERE project_id = ?')
          .get('project-a');
        expect(
          store.commitProject({
            projectId: 'project-a',
            expectedProjectRevision: 'head-r1',
            operationId: 'stale-client',
            expectedRevision: 'index-r1',
            revision: 'index-r2',
            payload,
          }),
        ).toEqual({ status: 'corrupt' });
        expect(
          database
            .prepare('SELECT * FROM joy_code_session_project_records WHERE project_id = ?')
            .get('project-a'),
        ).toEqual(before);
        expect(
          database
            .prepare(
              'SELECT COUNT(*) AS count FROM joy_code_session_project_receipts WHERE project_id = ?',
            )
            .get('project-a'),
        ).toMatchObject({ count: 1 });
      } finally {
        store.close();
        database.close();
      }
    },
  );

  it('refuses migration into a new index when its legacy source is corrupt', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const payload = JSON.stringify(record());
    try {
      store.commit({
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'legacy',
        expectedRevision: null,
        revision: 'legacy-r1',
        payload,
        expectedProjectRevision: 'head-r1',
      });
      database
        .prepare('UPDATE joy_code_session_records SET payload = ? WHERE project_id = ?')
        .run('{corrupt-legacy', 'project-a');
      expect(
        store.commitProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          operationId: 'migration',
          expectedRevision: null,
          revision: 'index-r1',
          payload,
        }),
      ).toEqual({ status: 'corrupt' });
      expect(
        database
          .prepare(
            'SELECT COUNT(*) AS count FROM joy_code_session_project_records WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ count: 0 });
      expect(
        database
          .prepare('SELECT payload FROM joy_code_session_records WHERE project_id = ?')
          .get('project-a'),
      ).toMatchObject({ payload: '{corrupt-legacy' });
    } finally {
      store.close();
      database.close();
    }
  });

  it('recognizes invalid stored UTF-8 even when its decoded text hashes like a valid record', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const value = record();
    value.sessions[0]!.conversation.messages.push({
      id: 'message-a',
      role: 'user',
      body: '\uFFFD',
      createdAt: '2026-11-24T10:00:00.000Z',
    });
    const payload = JSON.stringify(value);
    try {
      store.commitProject({
        projectId: 'project-a',
        expectedProjectRevision: 'head-r1',
        operationId: 'initial',
        expectedRevision: null,
        revision: 'index-r1',
        payload,
      });
      const bytes = Buffer.from(payload, 'utf8');
      const marker = bytes.indexOf(Buffer.from('\uFFFD', 'utf8'));
      expect(marker).toBeGreaterThanOrEqual(0);
      const malformed = Buffer.concat([
        bytes.subarray(0, marker),
        Buffer.from([0x80]),
        bytes.subarray(marker + 3),
      ]);
      database
        .prepare(
          'UPDATE joy_code_session_project_records SET payload = CAST(? AS TEXT) WHERE project_id = ?',
        )
        .run(malformed, 'project-a');
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
        status: 'corrupt',
      });
      expect(
        store.commitProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          operationId: 'stale-client',
          expectedRevision: 'index-r1',
          revision: 'index-r2',
          payload,
        }),
      ).toEqual({ status: 'corrupt' });
      expect(
        database
          .prepare(
            'SELECT hex(CAST(payload AS BLOB)) AS bytes FROM joy_code_session_project_records WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ bytes: malformed.toString('hex').toUpperCase() });
      const inspection = store.inspectProjectCorruption('project-a', 'head-r1');
      if (inspection.status !== 'corrupt') throw new Error('expected corrupt index');
      expect(
        store.recoverProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          fingerprint: inspection.fingerprint,
          operationId: 'repair-utf8',
          revision: 'index-r2',
          payload,
        }),
      ).toEqual({ status: 'recovered', revision: 'index-r2' });
      expect(
        database
          .prepare(
            'SELECT hex(CAST(source_payload AS BLOB)) AS bytes FROM joy_code_session_project_quarantine WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ bytes: malformed.toString('hex').toUpperCase() });
    } finally {
      store.close();
      database.close();
    }
  });

  it('never promotes or overwrites malformed UTF-8 in a legacy session', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const value = record();
    value.sessions[0]!.conversation.messages.push({
      id: 'message-a',
      role: 'user',
      body: '\uFFFD',
      createdAt: '2026-11-24T10:00:00.000Z',
    });
    const payload = JSON.stringify(value);
    try {
      store.commit({
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'legacy',
        expectedRevision: null,
        revision: 'legacy-r1',
        payload,
        expectedProjectRevision: 'head-r1',
      });
      const bytes = Buffer.from(payload, 'utf8');
      const marker = bytes.indexOf(Buffer.from('\uFFFD', 'utf8'));
      const malformed = Buffer.concat([
        bytes.subarray(0, marker),
        Buffer.from([0x80]),
        bytes.subarray(marker + 3),
      ]);
      database
        .prepare(
          'UPDATE joy_code_session_records SET payload = CAST(? AS TEXT) WHERE project_id = ?',
        )
        .run(malformed, 'project-a');
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
        status: 'corrupt',
      });
      expect(
        store.commitProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          operationId: 'promote',
          expectedRevision: null,
          revision: 'index-r1',
          payload,
        }),
      ).toEqual({ status: 'corrupt' });
      expect(() =>
        store.commit({
          projectId: 'project-a',
          sessionId: 'session-a',
          operationId: 'overwrite',
          expectedRevision: 'legacy-r1',
          revision: 'legacy-r2',
          payload,
          expectedProjectRevision: 'head-r1',
        }),
      ).toThrow(/RECORD_CORRUPT/);
      expect(
        database
          .prepare(
            'SELECT hex(CAST(payload AS BLOB)) AS bytes FROM joy_code_session_records WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ bytes: malformed.toString('hex').toUpperCase() });
      const inspection = store.inspectProjectCorruption('project-a', 'head-r1');
      if (inspection.status !== 'corrupt') throw new Error('expected corrupt legacy set');
      expect(
        store.recoverProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          fingerprint: inspection.fingerprint,
          operationId: 'recover-legacy',
          revision: 'index-r1',
          payload,
        }),
      ).toEqual({ status: 'recovered', revision: 'index-r1' });
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toMatchObject({
        status: 'ready',
        record: { payload },
      });
      expect(
        database
          .prepare(
            'SELECT hex(CAST(source_payload AS BLOB)) AS bytes FROM joy_code_session_legacy_quarantine WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ bytes: malformed.toString('hex').toUpperCase() });
      expect(
        database
          .prepare(
            'SELECT hex(CAST(payload AS BLOB)) AS bytes FROM joy_code_session_records WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ bytes: malformed.toString('hex').toUpperCase() });
    } finally {
      store.close();
      database.close();
    }
  });

  it('fences changes to a corrupt legacy set and rolls back incomplete quarantine', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const payload = JSON.stringify(record());
    try {
      store.commit({
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'legacy',
        expectedRevision: null,
        revision: 'legacy-r1',
        payload,
        expectedProjectRevision: 'head-r1',
      });
      database
        .prepare('UPDATE joy_code_session_records SET payload = ? WHERE project_id = ?')
        .run('corrupt one', 'project-a');
      const first = store.inspectProjectCorruption('project-a', 'head-r1');
      if (first.status !== 'corrupt') throw new Error('expected corrupt set');
      database
        .prepare('UPDATE joy_code_session_records SET payload = ? WHERE project_id = ?')
        .run('corrupt two', 'project-a');
      const request = {
        projectId: 'project-a',
        expectedProjectRevision: 'head-r1',
        fingerprint: first.fingerprint,
        operationId: 'repair',
        revision: 'index-r1',
        payload,
      };
      expect(store.recoverProject(request)).toEqual({ status: 'stale' });
      const current = store.inspectProjectCorruption('project-a', 'head-r1');
      if (current.status !== 'corrupt') throw new Error('expected corrupt set');
      database.exec(
        'CREATE TRIGGER reject_legacy_archive BEFORE INSERT ON joy_code_session_legacy_quarantine BEGIN SELECT RAISE(IGNORE); END',
      );
      expect(() => store.recoverProject({ ...request, fingerprint: current.fingerprint })).toThrow(
        /QUARANTINE_WRITE_FAILED/,
      );
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM joy_code_session_project_records').get(),
      ).toMatchObject({ count: 0 });
      expect(
        database
          .prepare('SELECT payload FROM joy_code_session_records WHERE project_id = ?')
          .get('project-a'),
      ).toMatchObject({ payload: 'corrupt two' });
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM joy_code_session_legacy_quarantine').get(),
      ).toMatchObject({ count: 0 });
    } finally {
      store.close();
      database.close();
    }
  });

  it.each(['oversized', 'unsafe-integer'] as const)(
    'refuses unreadable legacy session rows without materializing them (%s)',
    (damage) => {
      const database = new DatabaseSync(':memory:');
      database.exec(
        'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
      );
      database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
      const store = new SqliteJoyCodeSessionStore(database);
      const payload = JSON.stringify(record());
      try {
        store.commit({
          projectId: 'project-a',
          sessionId: 'session-a',
          operationId: 'legacy',
          expectedRevision: null,
          revision: 'legacy-r1',
          payload,
          expectedProjectRevision: 'head-r1',
        });
        if (damage === 'oversized')
          database
            .prepare('UPDATE joy_code_session_records SET payload = ? WHERE project_id = ?')
            .run('x'.repeat(512 * 1024 + 1), 'project-a');
        else
          database.exec(
            "UPDATE joy_code_session_records SET schema_version = 9223372036854775807 WHERE project_id = 'project-a'",
          );
        expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
          status: 'corrupt',
        });
        expect(
          store.commitProject({
            projectId: 'project-a',
            expectedProjectRevision: 'head-r1',
            operationId: 'promote',
            expectedRevision: null,
            revision: 'index-r1',
            payload,
          }),
        ).toEqual({ status: 'corrupt' });
        expect(() => store.read('project-a', 'session-a')).toThrow(/RECORD_CORRUPT/);
        expect(() =>
          store.commit({
            projectId: 'project-a',
            sessionId: 'session-a',
            operationId: 'overwrite',
            expectedRevision: 'legacy-r1',
            revision: 'legacy-r2',
            payload,
            expectedProjectRevision: 'head-r1',
          }),
        ).toThrow(/RECORD_CORRUPT/);
      } finally {
        store.close();
        database.close();
      }
    },
  );

  it.each(['oversized', 'unsafe-integer'] as const)(
    'fails closed on an unreadable project index (%s)',
    (damage) => {
      const database = new DatabaseSync(':memory:');
      database.exec(
        'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
      );
      database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
      const store = new SqliteJoyCodeSessionStore(database);
      const payload = JSON.stringify(record());
      try {
        store.commitProject({
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
          operationId: 'initial',
          expectedRevision: null,
          revision: 'index-r1',
          payload,
        });
        if (damage === 'oversized')
          database
            .prepare('UPDATE joy_code_session_project_records SET payload = ? WHERE project_id = ?')
            .run('x'.repeat(2 * 1024 * 1024 + 1), 'project-a');
        else
          database.exec(
            "UPDATE joy_code_session_project_records SET schema_version = 9223372036854775807 WHERE project_id = 'project-a'",
          );
        expect(store.readProjectInProjectScope('project-a', 'head-r1')).toEqual({
          status: 'corrupt',
        });
        expect(store.inspectProjectCorruption('project-a', 'head-r1')).toEqual({
          status: 'unsupported',
        });
        expect(
          store.commitProject({
            projectId: 'project-a',
            expectedProjectRevision: 'head-r1',
            operationId: 'attempt',
            expectedRevision: 'index-r1',
            revision: 'index-r2',
            payload,
          }),
        ).toEqual({ status: 'corrupt' });
        expect(
          database
            .prepare('SELECT revision FROM joy_code_session_project_records WHERE project_id = ?')
            .get('project-a'),
        ).toMatchObject({ revision: 'index-r1' });
      } finally {
        store.close();
        database.close();
      }
    },
  );

  it('archives a corrupt index atomically before an explicit, scoped recovery and replays safely', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const payload = JSON.stringify(record());
    try {
      store.commitProject({
        projectId: 'project-a',
        expectedProjectRevision: 'head-r1',
        operationId: 'initial',
        expectedRevision: null,
        revision: 'index-r1',
        payload,
      });
      const corrupt = '{private-synthetic-corruption';
      database
        .prepare('UPDATE joy_code_session_project_records SET payload = ? WHERE project_id = ?')
        .run(corrupt, 'project-a');
      const inspection = store.inspectProjectCorruption('project-a', 'head-r1');
      expect(inspection.status).toBe('corrupt');
      if (inspection.status !== 'corrupt') throw new Error('expected corrupt index');
      const request = {
        projectId: 'project-a',
        expectedProjectRevision: 'head-r1',
        fingerprint: inspection.fingerprint,
        operationId: 'repair-one',
        revision: 'index-r2',
        payload,
      };
      expect(store.recoverProject(request)).toEqual({ status: 'recovered', revision: 'index-r2' });
      expect(store.recoverProject(request)).toEqual({ status: 'replayed', revision: 'index-r2' });
      expect(
        store.recoverProject({ ...request, payload: JSON.stringify({ ...record(), revision: 1 }) }),
      ).toEqual({ status: 'conflict' });
      expect(store.readProjectInProjectScope('project-a', 'head-r1')).toMatchObject({
        status: 'ready',
        record: { revision: 'index-r2', payload },
      });
      expect(
        database
          .prepare(
            'SELECT source_payload FROM joy_code_session_project_quarantine WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ source_payload: corrupt });
      expect(
        database
          .prepare(
            'SELECT COUNT(*) AS count FROM joy_code_session_project_quarantine WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ count: 1 });
    } finally {
      store.close();
      database.close();
    }
  });

  it('refuses stale or healthy recovery targets and rolls back when archiving fails', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    const payload = JSON.stringify(record());
    try {
      store.commitProject({
        projectId: 'project-a',
        expectedProjectRevision: 'head-r1',
        operationId: 'initial',
        expectedRevision: null,
        revision: 'index-r1',
        payload,
      });
      expect(store.inspectProjectCorruption('project-a', 'head-r1')).toEqual({
        status: 'not-corrupt',
      });
      database
        .prepare('UPDATE joy_code_session_project_records SET payload = ? WHERE project_id = ?')
        .run('{first-corruption', 'project-a');
      const inspection = store.inspectProjectCorruption('project-a', 'head-r1');
      if (inspection.status !== 'corrupt') throw new Error('expected corrupt index');
      const request = {
        projectId: 'project-a',
        expectedProjectRevision: 'head-r1',
        fingerprint: inspection.fingerprint,
        operationId: 'repair',
        revision: 'index-r2',
        payload,
      };
      expect(
        store.recoverProject({ ...request, expectedProjectRevision: 'old-head' }),
      ).toMatchObject({ status: 'stale-project' });
      database
        .prepare('UPDATE joy_code_session_project_records SET payload = ? WHERE project_id = ?')
        .run('{second-corruption', 'project-a');
      expect(store.recoverProject(request)).toEqual({ status: 'stale' });
      const refreshed = store.inspectProjectCorruption('project-a', 'head-r1');
      if (refreshed.status !== 'corrupt') throw new Error('expected corrupt index');
      database.exec(
        `CREATE TRIGGER reject_quarantine BEFORE INSERT ON joy_code_session_project_quarantine BEGIN SELECT RAISE(ABORT, 'synthetic archive failure'); END`,
      );
      expect(() =>
        store.recoverProject({ ...request, fingerprint: refreshed.fingerprint }),
      ).toThrow();
      expect(
        database
          .prepare('SELECT payload FROM joy_code_session_project_records WHERE project_id = ?')
          .get('project-a'),
      ).toMatchObject({ payload: '{second-corruption' });
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM joy_code_session_project_quarantine').get(),
      ).toMatchObject({ count: 0 });
      expect(
        database
          .prepare(
            'SELECT COUNT(*) AS count FROM joy_code_session_project_receipts WHERE project_id = ?',
          )
          .get('project-a'),
      ).toMatchObject({ count: 1 });
      database.exec('DROP TRIGGER reject_quarantine');
      database.exec(
        'CREATE TRIGGER ignore_quarantine BEFORE INSERT ON joy_code_session_project_quarantine BEGIN SELECT RAISE(IGNORE); END',
      );
      expect(() =>
        store.recoverProject({ ...request, fingerprint: refreshed.fingerprint }),
      ).toThrow(/QUARANTINE_WRITE_FAILED/);
      expect(
        database
          .prepare('SELECT payload FROM joy_code_session_project_records WHERE project_id = ?')
          .get('project-a'),
      ).toMatchObject({ payload: '{second-corruption' });
      database.exec('DROP TRIGGER ignore_quarantine');
      expect(store.recoverProject({ ...request, fingerprint: refreshed.fingerprint })).toEqual({
        status: 'recovered',
        revision: 'index-r2',
      });
      expect(
        store.recoverProject({
          ...request,
          operationId: 'other',
          fingerprint: refreshed.fingerprint,
          revision: 'index-r3',
        }),
      ).toEqual({ status: 'stale' });
    } finally {
      store.close();
      database.close();
    }
  });

  it('deletes quarantine only with its own project session data', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(
      'CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)',
    );
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-a', 'head-r1');
    database.prepare('INSERT INTO project_heads VALUES (?, ?)').run('project-b', 'head-r1');
    const store = new SqliteJoyCodeSessionStore(database);
    try {
      for (const projectId of ['project-a', 'project-b']) {
        const payload = JSON.stringify(record(projectId));
        store.commitProject({
          projectId,
          expectedProjectRevision: 'head-r1',
          operationId: 'initial',
          expectedRevision: null,
          revision: 'index-r1',
          payload,
        });
        database
          .prepare('UPDATE joy_code_session_project_records SET payload = ? WHERE project_id = ?')
          .run('{damaged', projectId);
        const inspection = store.inspectProjectCorruption(projectId, 'head-r1');
        if (inspection.status !== 'corrupt') throw new Error('expected corrupt index');
        expect(
          store.recoverProject({
            projectId,
            expectedProjectRevision: 'head-r1',
            fingerprint: inspection.fingerprint,
            operationId: 'repair',
            revision: 'index-r2',
            payload,
          }),
        ).toMatchObject({ status: 'recovered' });
        database
          .prepare(
            'INSERT INTO joy_code_session_legacy_quarantine (project_id, fingerprint, source_session_id, source_payload, archived_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'synthetic', 'session-a', 'private', 'now');
      }
      deleteJoyCodeSessionProjectRowsInTransaction(database, 'project-a');
      expect(
        database.prepare('SELECT project_id FROM joy_code_session_project_quarantine').all(),
      ).toEqual([{ project_id: 'project-b' }]);
      expect(
        database.prepare('SELECT project_id FROM joy_code_session_legacy_quarantine').all(),
      ).toEqual([{ project_id: 'project-b' }]);
      expect(store.readProjectInProjectScope('project-b', 'head-r1')).toMatchObject({
        status: 'ready',
      });
    } finally {
      store.close();
      database.close();
    }
  });

  it('reads, CAS commits, and idempotently replays one versioned scoped record', () => {
    const store = new SqliteJoyCodeSessionStore(':memory:');
    const handlers = createJoyCodeSessionNativeHandlers(store);
    const value = record();
    const baseRequest = {
      schemaVersion: 1,
      projectId: 'project-a',
      sessionId: 'session-a',
      operationId: 'migration-1',
      expectedRevision: null,
      revision: 'opaque:session-revision-1',
      record: value,
    };
    try {
      expect(
        handlers.read({ schemaVersion: 1, projectId: 'project-a', sessionId: 'session-a' }),
      ).toEqual({
        schemaVersion: 1,
        status: 'missing',
      });
      expect(handlers.commit(baseRequest)).toEqual({
        schemaVersion: 1,
        status: 'committed',
        revision: 'opaque:session-revision-1',
      });
      expect(handlers.commit(baseRequest)).toEqual({
        schemaVersion: 1,
        status: 'replayed',
        revision: 'opaque:session-revision-1',
      });
      expect(
        handlers.read({ schemaVersion: 1, projectId: 'project-a', sessionId: 'session-a' }),
      ).toEqual({
        schemaVersion: 1,
        status: 'ready',
        projectId: 'project-a',
        sessionId: 'session-a',
        revision: 'opaque:session-revision-1',
        record: value,
      });
      expect(
        handlers.commit({ ...baseRequest, operationId: 'stale', revision: 'opaque:stale' }),
      ).toEqual({
        schemaVersion: 1,
        status: 'stale',
        actualRevision: 'opaque:session-revision-1',
      });
    } finally {
      store.close();
    }
  });

  it('rejects invalid scope before store and returns sanitized unavailable errors', () => {
    let calls = 0;
    const handlers = createJoyCodeSessionNativeHandlers({
      read() {
        calls += 1;
        throw new Error('secret raw payload C:\\private\\project.json');
      },
      commit() {
        calls += 1;
        throw new Error('secret raw payload C:\\private\\project.json');
      },
    });
    expect(handlers.read({ schemaVersion: 1, projectId: 'other', sessionId: 'session-a' })).toEqual(
      {
        schemaVersion: 1,
        status: 'unavailable',
        code: 'STORAGE_UNAVAILABLE',
      },
    );
    expect(
      handlers.commit({
        schemaVersion: 1,
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'operation-1',
        expectedRevision: null,
        revision: 'opaque:revision-1',
        record: record('project-other', 'session-a'),
      }),
    ).toEqual({ schemaVersion: 1, status: 'invalid-record', code: 'PROJECT_MISMATCH' });
    expect(calls).toBe(1);
  });

  it('sanitizes corrupt stored JSON instead of exposing payload or parser details', () => {
    const store = new SqliteJoyCodeSessionStore(':memory:');
    const handlers = createJoyCodeSessionNativeHandlers(store);
    try {
      store.commit({
        projectId: 'project-a',
        sessionId: 'session-a',
        operationId: 'corrupt-record',
        expectedRevision: null,
        revision: 'opaque:revision-1',
        payload: '{raw secret JSON',
      });
      expect(
        handlers.read({ schemaVersion: 1, projectId: 'project-a', sessionId: 'session-a' }),
      ).toEqual({
        schemaVersion: 1,
        status: 'corrupt',
        code: 'INVALID_STORED_RECORD',
      });
    } finally {
      store.close();
    }
  });

  it('surfaces explicit RECEIPT_LIMIT_REACHED at the 256-receipt cap without dropping prior receipts', () => {
    const store = new SqliteJoyCodeSessionStore(':memory:');
    const handlers = createJoyCodeSessionNativeHandlers(store);
    try {
      let expectedRevision: string | null = null;
      for (let index = 0; index < 256; index++) {
        const revision = `opaque:revision-${index + 1}`;
        const committed = handlers.commit({
          schemaVersion: 1,
          projectId: 'project-cap',
          sessionId: 'session-cap',
          operationId: `operation-${index + 1}`,
          expectedRevision,
          revision,
          record: record('project-cap', 'session-cap'),
        });
        expect(committed).toEqual({ schemaVersion: 1, status: 'committed', revision });
        expectedRevision = revision;
      }

      const capped = handlers.commit({
        schemaVersion: 1,
        projectId: 'project-cap',
        sessionId: 'session-cap',
        operationId: 'operation-257',
        expectedRevision,
        revision: 'opaque:revision-257',
        record: record('project-cap', 'session-cap'),
      });
      expect(capped).toEqual({
        schemaVersion: 1,
        status: 'unavailable',
        code: 'RECEIPT_LIMIT_REACHED',
      });

      // Prior receipt replay and latest stored record remain intact.
      expect(
        handlers.commit({
          schemaVersion: 1,
          projectId: 'project-cap',
          sessionId: 'session-cap',
          operationId: 'operation-1',
          expectedRevision: null,
          revision: 'opaque:revision-1',
          record: record('project-cap', 'session-cap'),
        }),
      ).toEqual({ schemaVersion: 1, status: 'replayed', revision: 'opaque:revision-1' });
      expect(
        handlers.read({ schemaVersion: 1, projectId: 'project-cap', sessionId: 'session-cap' }),
      ).toMatchObject({ status: 'ready', revision: 'opaque:revision-256' });
    } finally {
      store.close();
    }
  });
});
