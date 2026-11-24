import { describe, expect, it } from 'vitest';
import { SqliteJoyCodeSessionStore } from './joy-code-session-store.js';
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
      body: 'x'.repeat(9_000),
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
});
