import { describe, expect, it } from 'vitest';
import {
  createJoyCodeConversation,
  joyCodeConversationKey,
  loadJoyCodeConversation,
  saveJoyCodeConversation,
} from './joy-code-conversation.js';
import {
  appendJoyCodeSessionEvent,
  createBrowserJoyCodeSessionMigrationAdapter,
  joyCodeProjectSessionRecordKey,
  migrateJoyCodeSessionToAdapter,
  projectJoyCodeSessionDiagnostic,
  readJoyCodeProjectSessionMirror,
  type JoyCodeSessionMigrationAdapter,
  type JoyCodeSessionMigrationRequest,
} from './joy-code-session-contract.js';
import { joyCodeHistoryKey } from './joy-code-history.js';

function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial));
  return {
    entries,
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
  };
}

function migrationAdapter(): JoyCodeSessionMigrationAdapter & {
  readonly requests: JoyCodeSessionMigrationRequest[];
} {
  const requests: JoyCodeSessionMigrationRequest[] = [];
  const committed = new Map<string, string>();
  return {
    requests,
    async commitMigration(request) {
      const key = `${request.projectId}\u0000${request.migrationId}`;
      const bytes = JSON.stringify(request);
      const existing = committed.get(key);
      if (existing !== undefined) {
        if (existing !== bytes) throw new Error('JOY_CODE_SESSION_MIGRATION_CONFLICT');
        requests.push(request);
        return 'replayed';
      }
      committed.set(key, bytes);
      requests.push(request);
      return 'committed';
    },
  };
}

describe('Joy Code project session lifecycle contract', () => {
  it('commits a guarded v3 mirror and bounded replay receipt in one project row', async () => {
    const projectId = 'project-browser-adapter';
    const storage = memoryStorage();
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('thread-browser-adapter', '2026-11-24T10:00:00.000Z'),
    );
    const adapter = createBrowserJoyCodeSessionMigrationAdapter(storage);

    const first = await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);
    const replay = await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);
    const rawRecord = storage.getItem(joyCodeProjectSessionRecordKey(projectId));

    expect(first.status).toBe('committed');
    expect(replay.status).toBe('replayed');
    expect(rawRecord).not.toBeNull();
    expect(JSON.parse(rawRecord!)).toMatchObject({
      schemaVersion: 1,
      mode: 'migration-mirror',
      projectId,
      contract: { schemaVersion: 3, projectId },
      migrationReceipts: [{ schemaVersion: 1 }],
    });
    expect(
      [...storage.entries].filter(([key]) => key.includes('joy-code-project-sessions.v3')),
    ).toHaveLength(1);
    expect(readJoyCodeProjectSessionMirror(storage, projectId).status).toBe('ready');
    expect(loadJoyCodeConversation(storage, projectId)?.id).toBe('thread-browser-adapter');
  });

  it('refuses a stale source compare and preserves the updated legacy source', async () => {
    const projectId = 'project-stale-adapter';
    const storage = memoryStorage();
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('thread-stale-adapter', '2026-11-24T10:00:00.000Z'),
    );
    let request: JoyCodeSessionMigrationRequest | undefined;
    const capture: JoyCodeSessionMigrationAdapter = {
      async commitMigration(value) {
        request = value;
        return 'committed';
      },
    };
    await migrateJoyCodeSessionToAdapter(storage, projectId, capture);
    storage.setItem(joyCodeConversationKey(projectId), '{updated source bytes}');
    const updated = storage.getItem(joyCodeConversationKey(projectId));

    await expect(
      createBrowserJoyCodeSessionMigrationAdapter(storage).commitMigration(request!),
    ).rejects.toThrow(/source.*changed/i);
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(updated);
    expect(storage.getItem(joyCodeProjectSessionRecordKey(projectId))).toBeNull();
  });

  it('rechecks legacy source immediately before staging the project row', async () => {
    const projectId = 'project-source-race';
    const storage = memoryStorage();
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('thread-source-race', '2026-11-24T10:00:00.000Z'),
    );
    const original = storage.getItem(joyCodeConversationKey(projectId))!;
    let request: JoyCodeSessionMigrationRequest | undefined;
    await migrateJoyCodeSessionToAdapter(storage, projectId, {
      async commitMigration(value) {
        request = value;
        return 'committed';
      },
    });
    let sourceReads = 0;
    const racingStorage = {
      getItem(key: string) {
        if (key === joyCodeConversationKey(projectId)) {
          sourceReads += 1;
          return sourceReads === 1 ? original : '{changed during adapter preparation}';
        }
        return storage.getItem(key);
      },
      setItem(key: string, value: string) {
        storage.setItem(key, value);
      },
    };

    await expect(
      createBrowserJoyCodeSessionMigrationAdapter(racingStorage).commitMigration(request!),
    ).rejects.toThrow(/source.*changed/i);
    expect(sourceReads).toBe(2);
    expect(storage.getItem(joyCodeProjectSessionRecordKey(projectId))).toBeNull();
  });

  it('does not overwrite a project row that appears during migration preparation', async () => {
    const projectId = 'project-row-race';
    const storage = memoryStorage();
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('thread-row-race', '2026-11-24T10:00:00.000Z'),
    );
    let request: JoyCodeSessionMigrationRequest | undefined;
    await migrateJoyCodeSessionToAdapter(storage, projectId, {
      async commitMigration(value) {
        request = value;
        return 'committed';
      },
    });
    const key = joyCodeProjectSessionRecordKey(projectId);
    let rowReads = 0;
    const racingStorage = {
      getItem(requestedKey: string) {
        if (requestedKey === key) {
          rowReads += 1;
          return rowReads === 1 ? null : '{other writer staged row}';
        }
        return storage.getItem(requestedKey);
      },
      setItem(writeKey: string, value: string) {
        storage.setItem(writeKey, value);
      },
    };

    await expect(
      createBrowserJoyCodeSessionMigrationAdapter(racingStorage).commitMigration(request!),
    ).rejects.toThrow(/project session row changed/i);
    expect(rowReads).toBe(2);
    expect(storage.getItem(key)).toBeNull();
  });

  it('rejects a duplicate migration ID whose payload does not match its receipt', async () => {
    const projectId = 'project-conflict';
    const storage = memoryStorage();
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('thread-conflict', '2026-11-24T10:00:00.000Z'),
    );
    let request: JoyCodeSessionMigrationRequest | undefined;
    const capture: JoyCodeSessionMigrationAdapter = {
      async commitMigration(value) {
        request = value;
        return 'committed';
      },
    };
    await migrateJoyCodeSessionToAdapter(storage, projectId, capture);
    const adapter = createBrowserJoyCodeSessionMigrationAdapter(storage);
    await adapter.commitMigration(request!);
    const originalRow = storage.getItem(joyCodeProjectSessionRecordKey(projectId));
    const modified: JoyCodeSessionMigrationRequest = {
      ...request!,
      contract: {
        ...request!.contract,
        sessions: request!.contract.sessions.map((session) => ({ ...session, title: 'changed' })),
      },
    };

    await expect(adapter.commitMigration(modified)).rejects.toThrow(/MIGRATION_CONFLICT/);
    expect(storage.getItem(joyCodeProjectSessionRecordKey(projectId))).toBe(originalRow);
  });

  it('retains corrupt project row and legacy source instead of overwriting it', async () => {
    const projectId = 'project-corrupt-row';
    const source = createJoyCodeConversation('thread-corrupt-row', '2026-11-24T10:00:00.000Z');
    const rawSource = JSON.stringify(source);
    const corruptRow = '{broken v3 row';
    const storage = memoryStorage({
      [joyCodeConversationKey(projectId)]: rawSource,
      [joyCodeProjectSessionRecordKey(projectId)]: corruptRow,
    });
    const adapter = createBrowserJoyCodeSessionMigrationAdapter(storage);

    await expect(migrateJoyCodeSessionToAdapter(storage, projectId, adapter)).rejects.toThrow(
      /invalid.*project session row/i,
    );
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(rawSource);
    expect(storage.getItem(joyCodeProjectSessionRecordKey(projectId))).toBe(corruptRow);
  });

  it('preserves source and reports a storage-full write without creating a row', async () => {
    const projectId = 'project-quota';
    const storage = memoryStorage();
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('thread-quota', '2026-11-24T10:00:00.000Z'),
    );
    const original = storage.getItem(joyCodeConversationKey(projectId));
    const blockedStorage = {
      getItem: storage.getItem,
      setItem(key: string, value: string) {
        if (key === joyCodeProjectSessionRecordKey(projectId))
          throw new Error('QuotaExceededError');
        storage.setItem(key, value);
      },
    };

    await expect(
      migrateJoyCodeSessionToAdapter(
        blockedStorage,
        projectId,
        createBrowserJoyCodeSessionMigrationAdapter(blockedStorage),
      ),
    ).rejects.toThrow(/storage.*write/i);
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(original);
    expect(storage.getItem(joyCodeProjectSessionRecordKey(projectId))).toBeNull();
  });

  it('requires exact readback before reporting a successful commit', async () => {
    const projectId = 'project-readback';
    const storage = memoryStorage();
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('thread-readback', '2026-11-24T10:00:00.000Z'),
    );
    const original = storage.getItem(joyCodeConversationKey(projectId));
    const alteredReadback = {
      getItem: storage.getItem,
      setItem(key: string, value: string) {
        storage.setItem(
          key,
          key === joyCodeProjectSessionRecordKey(projectId) ? `${value} ` : value,
        );
      },
    };

    await expect(
      migrateJoyCodeSessionToAdapter(
        alteredReadback,
        projectId,
        createBrowserJoyCodeSessionMigrationAdapter(alteredReadback),
      ),
    ).rejects.toThrow(/readback mismatch/i);
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(original);
  });

  it('prepares a project-scoped versioned migration without writing or deleting browser records', async () => {
    const projectId = 'project-a';
    const conversation = createJoyCodeConversation('thread-a', '2026-11-24T10:00:00.000Z');
    const storage = memoryStorage();
    saveJoyCodeConversation(storage, projectId, conversation);
    storage.setItem(
      joyCodeHistoryKey(projectId),
      JSON.stringify([
        {
          id: 'legacy-thread',
          title: 'Legacy task',
          createdAt: '2026-11-20T10:00:00.000Z',
          updatedAt: '2026-11-20T11:00:00.000Z',
          status: 'completed',
          messages: [],
        },
      ]),
    );
    const before = new Map(storage.entries);
    const adapter = migrationAdapter();

    const result = await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);

    expect(result.status).toBe('committed');
    const request = adapter.requests[0]!;
    expect(request.projectId).toBe(projectId);
    expect(request.source.raw).toBe(before.get(joyCodeConversationKey(projectId)));
    expect(request.contract.schemaVersion).toBe(3);
    expect(request.contract.projectId).toBe(projectId);
    expect(request.contract.sessions.map((session) => session.id)).toEqual([
      'thread-a',
      'legacy-thread',
    ]);
    expect(request.contract.activeSessionId).toBe('thread-a');
    expect([...storage.entries]).toEqual([...before]);
  });

  it('drops only foreign-project entity hints from the read-only migration projection', async () => {
    const projectId = 'project-filtered-reference';
    const storage = memoryStorage();
    saveJoyCodeConversation(storage, projectId, {
      ...createJoyCodeConversation('thread-filtered-reference', '2026-11-24T10:00:00.000Z'),
      recentEntityReferences: [
        {
          version: 1,
          projectId: 'project-other',
          executionId: 'execution-1',
          resultRevision: 'revision-1',
          entityId: 'clip-1',
          entityKind: 'visual-text',
          label: 'Text layer',
        },
      ],
    });
    const original = storage.getItem(joyCodeConversationKey(projectId));
    const adapter = migrationAdapter();

    const result = await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);

    expect(result.status).toBe('committed');
    expect(adapter.requests[0]!.contract.sessions[0]!.conversation.recentEntityReferences).toEqual(
      [],
    );
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(original);
  });

  it('replays the exact migration request after an interrupted adapter boundary and preserves v1 bytes', async () => {
    const projectId = 'project-replay';
    const storage = memoryStorage();
    const conversation = createJoyCodeConversation('thread-replay', '2026-11-24T10:00:00.000Z');
    saveJoyCodeConversation(storage, projectId, conversation);
    const original = storage.getItem(joyCodeConversationKey(projectId));
    let failOnce = true;
    const requests: JoyCodeSessionMigrationRequest[] = [];
    const committed = new Map<string, string>();
    const adapter: JoyCodeSessionMigrationAdapter = {
      async commitMigration(request) {
        const key = `${request.projectId}\u0000${request.migrationId}`;
        const bytes = JSON.stringify(request);
        const current = committed.get(key);
        if (current !== undefined && current !== bytes)
          throw new Error('JOY_CODE_SESSION_MIGRATION_CONFLICT');
        committed.set(key, bytes);
        requests.push(request);
        if (failOnce) {
          failOnce = false;
          throw new Error('simulated interruption after adapter commit');
        }
        return current === undefined ? 'committed' : 'replayed';
      },
    };

    await expect(migrateJoyCodeSessionToAdapter(storage, projectId, adapter)).rejects.toThrow(
      /simulated interruption/,
    );
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(original);
    const replay = await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);

    expect(replay.status).toBe('replayed');
    expect(requests[0]).toEqual(requests[1]);
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(original);
  });

  it('does not call the adapter or rewrite an invalid source conversation', async () => {
    const projectId = 'project-invalid';
    const raw = '{malformed readable source';
    const storage = memoryStorage({ [joyCodeConversationKey(projectId)]: raw });
    let calls = 0;
    const adapter: JoyCodeSessionMigrationAdapter = {
      async commitMigration() {
        calls += 1;
        return 'committed';
      },
    };

    const result = await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);

    expect(result.status).toBe('source-invalid');
    expect(calls).toBe(0);
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(raw);
  });

  it('requires exact project and session scope for approved events and rejects unknown sessions', async () => {
    const storage = memoryStorage();
    const projectId = 'project-events';
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('session-events', '2026-11-24T10:00:00.000Z'),
    );
    const adapter = migrationAdapter();
    await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);
    const contract = adapter.requests[0]!.contract;
    const approved = {
      schemaVersion: 1 as const,
      id: 'event-approved-1',
      projectId,
      sessionId: 'session-events',
      sequence: 1,
      revision: 1,
      at: '2026-11-24T10:05:00.000Z',
      kind: 'plan.approved' as const,
      summaryCode: 'text-edit' as const,
      runId: 'run-1',
      baseRevision: 'local-revision:v1:project-events:timeline=1',
      operationCount: 1,
      artifactRefs: [{ id: 'artifact-1', kind: 'creative' as const }],
    };

    const next = appendJoyCodeSessionEvent(contract, projectId, approved);

    expect(next.revision).toBe(1);
    expect(next.events[0]).toEqual(approved);
    expect(appendJoyCodeSessionEvent(next, projectId, approved)).toBe(next);
    expect(() =>
      appendJoyCodeSessionEvent(next, projectId, { ...approved, operationCount: 2 }),
    ).toThrow(/EVENT_CONFLICT/);
    expect(() => appendJoyCodeSessionEvent(contract, 'project-other', approved)).toThrow(
      /project scope/i,
    );
    expect(() =>
      appendJoyCodeSessionEvent(contract, projectId, { ...approved, sessionId: 'missing' }),
    ).toThrow(/unknown session/i);
    expect(() =>
      appendJoyCodeSessionEvent(contract, projectId, { ...approved, prompt: 'secret' } as never),
    ).toThrow(/unsupported event fields/i);
  });

  it('projects only aggregate allowlisted diagnostics, excluding message, secret, and path values', async () => {
    const projectId = 'project-diagnostic';
    const storage = memoryStorage();
    const conversation = {
      ...createJoyCodeConversation('session-diagnostic', '2026-11-24T10:00:00.000Z'),
      messages: [
        {
          id: 'message-secret',
          role: 'user' as const,
          createdAt: '2026-11-24T10:01:00.000Z',
          body: 'prompt-secret API_KEY=secret C:\\private\\project.json',
        },
      ],
    };
    saveJoyCodeConversation(storage, projectId, conversation);
    const adapter = migrationAdapter();
    await migrateJoyCodeSessionToAdapter(storage, projectId, adapter);
    const contract = adapter.requests[0]!.contract;
    const event = {
      schemaVersion: 1 as const,
      id: 'event-diagnostic',
      projectId,
      sessionId: 'session-diagnostic',
      sequence: 1,
      revision: 1,
      at: '2026-11-24T10:05:00.000Z',
      kind: 'plan.approved' as const,
      summaryCode: 'text-edit' as const,
      runId: 'run-diagnostic',
      baseRevision: 'local-revision:v1:project-diagnostic:timeline=1',
      operationCount: 1,
      artifactRefs: [{ id: 'artifact-diagnostic', kind: 'creative' as const }],
    };
    const withEvent = appendJoyCodeSessionEvent(contract, projectId, event);

    const diagnostic = projectJoyCodeSessionDiagnostic(withEvent);
    const serialized = JSON.stringify(diagnostic);

    expect(diagnostic).toMatchObject({
      schemaVersion: 1,
      status: 'ready',
      sessionCount: 1,
      messageCount: 1,
      eventCount: 1,
      artifactReferenceCount: 1,
    });
    expect(serialized).not.toMatch(
      /prompt-secret|API_KEY|private|project-diagnostic|run-diagnostic|event-diagnostic|artifact-diagnostic/,
    );
  });
});
