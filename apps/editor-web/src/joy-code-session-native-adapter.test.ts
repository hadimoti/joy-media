import { describe, expect, it } from 'vitest';
import {
  createJoyCodeConversation,
  joyCodeConversationKey,
  saveJoyCodeConversation,
} from './joy-code-conversation.js';
import { migrateJoyCodeSessionToAdapter } from './joy-code-session-contract.js';
import { createJoyCodeSessionProject } from './joy-code-session-project.js';
import type { ProjectWriterStorage } from './project-writer.js';
import {
  checkJoyCodeProjectTurnCapacity,
  commitJoyCodeProjectWithExactRetry,
  createDesktopJoyCodeProjectSessionNativeHost,
  createDesktopJoyCodeProjectSessionNativeTransport,
  createDesktopJoyCodeSessionNativeTransport,
  createJoyCodeSessionNativeMigrationAdapter,
  createJoyCodeTurnPersistenceIds,
  hasSufficientReceiptCapacity,
  JOY_CODE_TURN_REQUIRED_RECEIPTS,
  type JoyCodeNativeProjectHead,
  type JoyCodeSessionNativeTransport,
} from './joy-code-session-native-adapter.js';

function storage(initial: Record<string, string> = {}) {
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

function makeHarness(
  options: {
    readonly browserProjectId?: string;
    readonly catalogProjectId?: string;
    readonly mappingVerified?: boolean;
    readonly initialHead?: string;
  } = {},
) {
  const browserProjectId = options.browserProjectId ?? 'project-a';
  const catalogProjectId = options.catalogProjectId ?? browserProjectId;
  const sourceStorage = storage();
  saveJoyCodeConversation(
    sourceStorage,
    browserProjectId,
    createJoyCodeConversation('session-a', '2026-11-24T10:00:00.000Z'),
  );
  let projectRevision = options.initialHead ?? 'head-r1';
  let writerCurrent = true;
  let beforeResolve: (() => void) | undefined;
  const rows = new Map<
    string,
    { projectRevision: string; sessionRevision: string; record: unknown }
  >();
  const receipts = new Map<string, string>();
  const calls: Array<{ kind: 'read' | 'commit'; request: unknown }> = [];
  let beforeCommit: (() => void) | undefined;
  const transport: JoyCodeSessionNativeTransport = {
    async read(request) {
      calls.push({ kind: 'read', request });
      const value = request as {
        projectId: string;
        sessionId: string;
        expectedProjectRevision: string;
      };
      if (value.expectedProjectRevision !== projectRevision)
        return {
          schemaVersion: 1,
          status: 'stale-project',
          projectId: value.projectId,
          sessionId: value.sessionId,
          currentProjectRevision: projectRevision,
        };
      const row = rows.get(`${value.projectId}\u0000${value.sessionId}`);
      return row === undefined
        ? {
            schemaVersion: 1,
            status: 'missing',
            projectId: value.projectId,
            sessionId: value.sessionId,
            projectRevision,
          }
        : {
            schemaVersion: 1,
            status: 'ready',
            projectId: value.projectId,
            sessionId: value.sessionId,
            projectRevision: row.projectRevision,
            sessionRevision: row.sessionRevision,
            record: row.record,
          };
    },
    async commit(request) {
      calls.push({ kind: 'commit', request });
      beforeCommit?.();
      const value = request as {
        projectId: string;
        sessionId: string;
        expectedProjectRevision: string;
        expectedSessionRevision: string | null;
        sessionRevision: string;
        operationId: string;
        record: unknown;
      };
      if (value.expectedProjectRevision !== projectRevision)
        return {
          schemaVersion: 1,
          status: 'stale-project',
          projectId: value.projectId,
          sessionId: value.sessionId,
          currentProjectRevision: projectRevision,
        };
      const key = `${value.projectId}\u0000${value.sessionId}`;
      const bytes = JSON.stringify(value);
      const prior = receipts.get(`${key}\u0000${value.operationId}`);
      if (prior !== undefined) {
        if (prior !== bytes)
          return {
            schemaVersion: 1,
            status: 'conflict',
            projectId: value.projectId,
            sessionId: value.sessionId,
          };
        return {
          schemaVersion: 1,
          status: 'replayed',
          projectId: value.projectId,
          sessionId: value.sessionId,
          projectRevision,
          sessionRevision: rows.get(key)!.sessionRevision,
        };
      }
      const current = rows.get(key);
      if ((current?.sessionRevision ?? null) !== value.expectedSessionRevision)
        return {
          schemaVersion: 1,
          status: 'stale-session',
          projectId: value.projectId,
          sessionId: value.sessionId,
          currentSessionRevision: current?.sessionRevision ?? null,
        };
      receipts.set(`${key}\u0000${value.operationId}`, bytes);
      rows.set(key, {
        projectRevision,
        sessionRevision: value.sessionRevision,
        record: value.record,
      });
      return {
        schemaVersion: 1,
        status: 'committed',
        projectId: value.projectId,
        sessionId: value.sessionId,
        projectRevision,
        sessionRevision: value.sessionRevision,
      };
    },
  };
  const head = (): JoyCodeNativeProjectHead => ({
    browserProjectId,
    catalogProjectId,
    projectRevision,
    ...(options.mappingVerified === undefined ? {} : { mappingVerified: options.mappingVerified }),
  });
  const writer = {
    assertActive() {
      if (!writerCurrent) throw new Error('writer is no longer current');
    },
    guardStorage(storage: ProjectWriterStorage) {
      return {
        getItem(key: string) {
          if (!writerCurrent) throw new Error('writer is no longer current');
          return storage.getItem(key);
        },
        setItem(key: string, value: string) {
          if (!writerCurrent) throw new Error('writer is no longer current');
          storage.setItem(key, value);
        },
      };
    },
  };
  const resolveNativeHead = async () => {
    beforeResolve?.();
    return head();
  };
  const adapter = createJoyCodeSessionNativeMigrationAdapter({
    sourceStorage,
    writer,
    resolveNativeHead,
    transport,
  });
  return {
    browserProjectId,
    sourceStorage,
    adapter,
    calls,
    rows,
    transport,
    resolveNativeHead,
    writer,
    setProjectRevision(value: string) {
      projectRevision = value;
    },
    setWriterCurrent(value: boolean) {
      writerCurrent = value;
    },
    setBeforeCommit(value: (() => void) | undefined) {
      beforeCommit = value;
    },
    setBeforeResolve(value: (() => void) | undefined) {
      beforeResolve = value;
    },
  };
}

describe('native Joy Code session migration adapter', () => {
  it('exposes a project-scoped CAS transport for ordinary index and event-page writes', async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const transport = createDesktopJoyCodeProjectSessionNativeTransport({
      async invoke(channel, payload) {
        calls.push({ channel, payload });
        return { schemaVersion: 1, status: 'committed' };
      },
    });
    const request = {
      schemaVersion: 1 as const,
      projectId: 'project-a',
      expectedProjectRevision: 'head-r1',
      expectedIndexRevision: null,
      indexRevision: 'index-r1',
      operationId: 'session-create-1',
      record: {
        schemaVersion: 3 as const,
        projectId: 'project-a',
        revision: 0,
        activeSessionId: 'session-a',
        sessions: [
          {
            id: 'session-a',
            createdAt: '2026-11-24T10:00:00.000Z',
            updatedAt: '2026-11-24T10:00:00.000Z',
            conversation: {
              version: 1 as const,
              id: 'session-a',
              status: 'draft' as const,
              messages: [],
              updatedAt: '2026-11-24T10:00:00.000Z',
            },
          },
        ],
        events: [],
      },
    };
    await transport.readProject({
      schemaVersion: 1,
      projectId: 'project-a',
      expectedProjectRevision: 'head-r1',
    });
    await transport.commitProject(request);
    expect(calls).toEqual([
      {
        channel: 'desktop.joy-code.project.read',
        payload: {
          schemaVersion: 1,
          projectId: 'project-a',
          expectedProjectRevision: 'head-r1',
        },
      },
      { channel: 'desktop.joy-code.project.commit', payload: request },
    ]);
  });

  it('uses the real versioned Desktop session channels', async () => {
    const calls: unknown[][] = [];
    const transport = createDesktopJoyCodeSessionNativeTransport({
      async invoke(channel, payload) {
        calls.push([channel, payload]);
        return { schemaVersion: 1, status: 'missing' };
      },
    });
    const read = {
      schemaVersion: 1 as const,
      projectId: 'catalog-a',
      sessionId: 'session-a',
      expectedProjectRevision: 'head-r1',
    };

    await transport.read(read);
    await transport.commit({
      ...read,
      expectedSessionRevision: null,
      sessionRevision: 'session-r1',
      operationId: 'migration-op',
      record: {} as never,
    });

    expect(calls.map(([channel]) => channel)).toEqual([
      'desktop.joy-code.session.read',
      'desktop.joy-code.session.commit',
    ]);
    expect(calls[0]?.[1]).toEqual(read);
  });

  it('commits only the validated v3 DTO and verifies native readback while preserving Browser source bytes', async () => {
    const h = makeHarness();
    const original = h.sourceStorage.getItem(joyCodeConversationKey(h.browserProjectId));

    const result = await migrateJoyCodeSessionToAdapter(
      h.sourceStorage,
      h.browserProjectId,
      h.adapter,
    );

    expect(result).toMatchObject({ status: 'committed', sessionCount: 1, revision: 0 });
    expect(h.sourceStorage.getItem(joyCodeConversationKey(h.browserProjectId))).toBe(original);
    const commit = h.calls.find((call) => call.kind === 'commit')!.request as Record<
      string,
      unknown
    >;
    expect(commit).toMatchObject({
      schemaVersion: 1,
      projectId: h.browserProjectId,
      sessionId: 'session-a',
      expectedProjectRevision: 'head-r1',
      expectedSessionRevision: null,
    });
    expect(commit).not.toHaveProperty('source');
    expect(commit).toHaveProperty('record.schemaVersion', 3);
    expect(Object.keys(commit).sort()).toEqual([
      'expectedProjectRevision',
      'expectedSessionRevision',
      'operationId',
      'projectId',
      'record',
      'schemaVersion',
      'sessionId',
      'sessionRevision',
    ]);
    expect(commit).not.toHaveProperty('record.source');
  });

  it('replays the exact native migration after adapter recreation', async () => {
    const h = makeHarness();
    const first = await migrateJoyCodeSessionToAdapter(
      h.sourceStorage,
      h.browserProjectId,
      h.adapter,
    );
    const secondAdapter = createJoyCodeSessionNativeMigrationAdapter({
      sourceStorage: h.sourceStorage,
      writer: h.writer,
      resolveNativeHead: h.resolveNativeHead,
      transport: h.transport,
    });

    const replay = await migrateJoyCodeSessionToAdapter(
      h.sourceStorage,
      h.browserProjectId,
      secondAdapter,
    );

    expect(first.status).toBe('committed');
    expect(replay.status).toBe('replayed');
  });

  it('does not replay an earlier receipt after the exact legacy source bytes change', async () => {
    const h = makeHarness();
    await migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, h.adapter);
    const key = joyCodeConversationKey(h.browserProjectId);
    const original = h.sourceStorage.getItem(key)!;
    const changedBytes = JSON.stringify(JSON.parse(original), null, 2);
    h.sourceStorage.setItem(key, changedBytes);

    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, h.adapter),
    ).rejects.toThrow(/session already exists/i);
    expect(h.sourceStorage.getItem(key)).toBe(changedBytes);
    expect(h.calls.filter((call) => call.kind === 'commit')).toHaveLength(2);
    const firstOperation = (
      h.calls.find((call) => call.kind === 'commit')!.request as { operationId: string }
    ).operationId;
    const secondOperation = (
      h.calls.filter((call) => call.kind === 'commit')[1]!.request as { operationId: string }
    ).operationId;
    expect(secondOperation).not.toBe(firstOperation);
  });

  it('refuses to dispatch when the legacy source changes during head lookup', async () => {
    const h = makeHarness();
    h.setBeforeResolve(() => {
      h.sourceStorage.setItem(joyCodeConversationKey(h.browserProjectId), '{changed}');
    });
    const adapter = createJoyCodeSessionNativeMigrationAdapter({
      sourceStorage: h.sourceStorage,
      writer: h.writer,
      resolveNativeHead: h.resolveNativeHead,
      transport: h.transport,
    });

    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, adapter),
    ).rejects.toThrow(/source.*changed/i);
    expect(h.calls.filter((call) => call.kind === 'commit')).toHaveLength(0);
  });

  it('fails closed when the native head changes between lookup and atomic commit', async () => {
    const h = makeHarness();
    h.setBeforeCommit(() => h.setProjectRevision('head-r2'));

    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, h.adapter),
    ).rejects.toThrow(/stale|receipt|commit/i);
    expect(h.rows.size).toBe(0);
    expect(h.sourceStorage.getItem(joyCodeConversationKey(h.browserProjectId))).not.toBeNull();
  });

  it('rechecks the native head after local hashing and before dispatch', async () => {
    const h = makeHarness();
    let lookupCount = 0;
    h.setBeforeResolve(() => {
      lookupCount += 1;
      if (lookupCount === 2) h.setProjectRevision('head-r2');
    });

    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, h.adapter),
    ).rejects.toThrow(/head.*changed/i);
    expect(h.calls.filter((call) => call.kind === 'commit')).toHaveLength(0);
    expect(h.sourceStorage.getItem(joyCodeConversationKey(h.browserProjectId))).not.toBeNull();
  });

  it('requires explicit verified mapping when Browser and native catalog project ids differ', async () => {
    const h = makeHarness({ browserProjectId: 'browser-id', catalogProjectId: 'catalog-id' });
    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, h.adapter),
    ).rejects.toThrow(/mapping/i);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses when the active writer fence is no longer current', async () => {
    const h = makeHarness();
    h.setWriterCurrent(false);

    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, h.adapter),
    ).rejects.toThrow(/writer.*changed/i);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses dispatch when the owning mount is disposed during head resolution', async () => {
    const h = makeHarness();
    let active = true;
    h.setBeforeResolve(() => {
      active = false;
    });
    const adapter = createJoyCodeSessionNativeMigrationAdapter({
      sourceStorage: h.sourceStorage,
      writer: h.writer,
      isCurrent: () => active,
      resolveNativeHead: h.resolveNativeHead,
      transport: h.transport,
    });

    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, adapter),
    ).rejects.toThrow(/source or active writer changed/i);
    expect(h.calls).toHaveLength(0);
  });

  it('does not report success when readback belongs to another native session', async () => {
    const h = makeHarness();
    const adapter = createJoyCodeSessionNativeMigrationAdapter({
      sourceStorage: h.sourceStorage,
      writer: h.writer,
      resolveNativeHead: h.resolveNativeHead,
      transport: {
        commit: (request) => h.transport.commit(request),
        async read(request) {
          const response = (await h.transport.read(request)) as Record<string, unknown>;
          return { ...response, sessionId: 'other-session' };
        },
      },
    });

    await expect(
      migrateJoyCodeSessionToAdapter(h.sourceStorage, h.browserProjectId, adapter),
    ).rejects.toThrow(/readback/i);
  });

  it('maps v3 record scope only after an explicit verified binding', async () => {
    const h = makeHarness({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      mappingVerified: true,
    });

    const result = await migrateJoyCodeSessionToAdapter(
      h.sourceStorage,
      h.browserProjectId,
      h.adapter,
    );

    expect(result.status).toBe('committed');
    const commit = h.calls.find((call) => call.kind === 'commit')!.request as {
      projectId: string;
      record: { projectId: string };
    };
    expect(commit.projectId).toBe('catalog-id');
    expect(commit.record.projectId).toBe('catalog-id');
  });

  it('rejects an unverified Browser/catalog mapping and surfaces native transport failure', async () => {
    const bridgeCalls: string[] = [];
    const host = createDesktopJoyCodeProjectSessionNativeHost({
      bridge: {
        async invoke(channel) {
          bridgeCalls.push(channel);
          throw new Error('native transport offline');
        },
      },
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1',
        mappingVerified: false,
      }),
    });
    await expect(host.readProject()).rejects.toThrow(/scope could not be verified/i);
    expect(bridgeCalls).toEqual([]);

    const validHost = createDesktopJoyCodeProjectSessionNativeHost({
      bridge: {
        async invoke(channel) {
          bridgeCalls.push(channel);
          throw new Error('native transport offline');
        },
      },
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1',
        mappingVerified: true,
      }),
    });
    await expect(validHost.readProject()).rejects.toThrow(/native transport offline/i);
    expect(bridgeCalls).toEqual(['desktop.joy-code.project.read']);
  });

  it('rechecks the mapping and retries a read when autosave advances the native head', async () => {
    let head = 'head-1';
    const revisions: unknown[] = [];
    const host = createDesktopJoyCodeProjectSessionNativeHost({
      bridge: {
        async invoke(_channel, payload) {
          const request = payload as { expectedProjectRevision: string };
          revisions.push(request.expectedProjectRevision);
          if (head === 'head-1') {
            head = 'head-2';
            return { schemaVersion: 1, status: 'stale-project', currentProjectRevision: head };
          }
          return {
            schemaVersion: 1,
            status: 'missing',
            projectId: 'catalog-id',
            projectRevision: head,
          };
        },
      },
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: head,
        mappingVerified: true,
      }),
    });
    await expect(host.readProject()).resolves.toMatchObject({
      status: 'missing',
      projectRevision: 'head-2',
    });
    expect(revisions).toEqual(['head-1', 'head-2']);
  });

  it('maps project commit records to the verified catalog id and carries index CAS values', async () => {
    let committed: unknown;
    const host = createDesktopJoyCodeProjectSessionNativeHost({
      bridge: {
        async invoke(_channel, payload) {
          committed = payload;
          return { schemaVersion: 1, status: 'committed', indexRevision: 'index-2' };
        },
      },
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1',
        mappingVerified: true,
      }),
    });
    await host.commitProject({
      expectedIndexRevision: 'index-1',
      indexRevision: 'index-2',
      operationId: 'operation-2',
      record: createJoyCodeSessionProject('browser-id', 'session-a', '2026-11-24T00:00:00.000Z'),
    });
    expect(committed).toMatchObject({
      projectId: 'catalog-id',
      expectedIndexRevision: 'index-1',
      indexRevision: 'index-2',
      record: { projectId: 'catalog-id' },
    });
  });

  it('binds corruption recovery to the inspected native head and maps the selected Browser record', async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    let revision = 'head-1';
    const host = createDesktopJoyCodeProjectSessionNativeHost({
      bridge: {
        async invoke(channel, payload) {
          calls.push({ channel, payload });
          return channel.endsWith('inspect-corruption')
            ? { schemaVersion: 1, status: 'corrupt', fingerprint: 'a'.repeat(64) }
            : { schemaVersion: 1, status: 'recovered', indexRevision: 'index-2' };
        },
      },
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: revision,
        mappingVerified: true,
      }),
    });
    const inspected = await host.inspectCorruption();
    expect(inspected).toMatchObject({
      projectRevision: 'head-1',
      result: { status: 'corrupt', fingerprint: 'a'.repeat(64) },
    });
    const request = {
      expectedProjectRevision: 'head-1',
      fingerprint: 'a'.repeat(64),
      indexRevision: 'index-2',
      operationId: 'repair-1',
      record: createJoyCodeSessionProject('browser-id', 'session-a', '2026-11-24T00:00:00.000Z'),
    };
    revision = 'head-2';
    await expect(host.recoverProject(request)).rejects.toThrow(/head changed/i);
    expect(calls).toHaveLength(1);
    revision = 'head-1';
    await host.recoverProject(request);
    expect(calls[1]).toMatchObject({
      channel: 'desktop.joy-code.project.recover',
      payload: {
        projectId: 'catalog-id',
        expectedProjectRevision: 'head-1',
        record: { projectId: 'catalog-id' },
      },
    });
  });

  it('checks receipt capacity for 254 (admit), 255 (decline), 256 (decline), and rejects tampered capacity', async () => {
    expect(JOY_CODE_TURN_REQUIRED_RECEIPTS).toBe(2);
    expect(hasSufficientReceiptCapacity({ used: 254, limit: 256, remaining: 2 })).toBe(true);
    expect(hasSufficientReceiptCapacity({ used: 255, limit: 256, remaining: 1 })).toBe(false);
    expect(hasSufficientReceiptCapacity({ used: 256, limit: 256, remaining: 0 })).toBe(false);
    expect(hasSufficientReceiptCapacity({ used: 255, limit: 256, remaining: 1 }, 1)).toBe(true);
    expect(hasSufficientReceiptCapacity(undefined)).toBe(false);

    // Missing host fails closed
    await expect(checkJoyCodeProjectTurnCapacity(undefined)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });

    const record = createJoyCodeSessionProject(
      'catalog-id',
      'session-a',
      '2026-12-21T00:00:00.000Z',
    );
    const makeHostWithRead = (response: unknown) =>
      createDesktopJoyCodeProjectSessionNativeHost({
        bridge: {
          async invoke() {
            return response;
          },
        },
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        resolveNativeHead: async () => ({
          browserProjectId: 'browser-id',
          catalogProjectId: 'catalog-id',
          projectRevision: 'head-1',
          mappingVerified: true,
        }),
      });

    // 254 used -> admitted (remaining: 2)
    await expect(
      checkJoyCodeProjectTurnCapacity(
        makeHostWithRead({
          schemaVersion: 1,
          status: 'ready',
          projectId: 'catalog-id',
          projectRevision: 'head-1',
          indexRevision: 'idx-254',
          record,
          receiptCapacity: { used: 254, limit: 256, remaining: 2 },
        }),
      ),
    ).resolves.toMatchObject({
      ok: true,
      status: 'ready',
      indexRevision: 'idx-254',
      receiptCapacity: { used: 254, limit: 256, remaining: 2 },
    });

    // 255 used -> declined before dispatch (remaining: 1 < 2)
    await expect(
      checkJoyCodeProjectTurnCapacity(
        makeHostWithRead({
          schemaVersion: 1,
          status: 'ready',
          projectId: 'catalog-id',
          projectRevision: 'head-1',
          indexRevision: 'idx-255',
          record,
          receiptCapacity: { used: 255, limit: 256, remaining: 1 },
        }),
      ),
    ).resolves.toEqual({
      ok: false,
      reason: 'insufficient-capacity',
      receiptCapacity: { used: 255, limit: 256, remaining: 1 },
    });

    // 256 used -> declined before dispatch (remaining: 0)
    await expect(
      checkJoyCodeProjectTurnCapacity(
        makeHostWithRead({
          schemaVersion: 1,
          status: 'ready',
          projectId: 'catalog-id',
          projectRevision: 'head-1',
          indexRevision: 'idx-256',
          record,
          receiptCapacity: { used: 256, limit: 256, remaining: 0 },
        }),
      ),
    ).resolves.toEqual({
      ok: false,
      reason: 'insufficient-capacity',
      receiptCapacity: { used: 256, limit: 256, remaining: 0 },
    });

    // Corrupt / missing-capacity / project-missing fail closed
    await expect(
      checkJoyCodeProjectTurnCapacity(
        makeHostWithRead({ schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' }),
      ),
    ).resolves.toEqual({ ok: false, reason: 'corrupt' });
    await expect(
      checkJoyCodeProjectTurnCapacity(
        makeHostWithRead({ schemaVersion: 1, status: 'project-missing' }),
      ),
    ).resolves.toEqual({ ok: false, reason: 'project-missing' });
    await expect(
      checkJoyCodeProjectTurnCapacity(
        makeHostWithRead({
          schemaVersion: 1,
          status: 'missing',
          projectId: 'catalog-id',
          projectRevision: 'head-1',
        }),
      ),
    ).resolves.toEqual({ ok: false, reason: 'missing-capacity' });

    // Tampered receiptCapacity throws on host.readProject()
    const tamperedHost = makeHostWithRead({
      schemaVersion: 1,
      status: 'missing',
      projectId: 'catalog-id',
      projectRevision: 'head-1',
      receiptCapacity: { used: 256, limit: 256, remaining: 99 },
    });
    await expect(tamperedHost.readProject()).rejects.toThrow(/receipt capacity/i);
  });

  it('assigns stable random message IDs and distinct operation/revision IDs per turn stage', () => {
    let counter = 0;
    const ids = createJoyCodeTurnPersistenceIds({
      randomId: () => `rand-${++counter}`,
    });
    expect(ids.userMessageId).not.toBe(ids.terminalMessageId);
    expect(ids.userOperationId).not.toBe(ids.terminalOperationId);
    expect(ids.userIndexRevision).not.toBe(ids.terminalIndexRevision);
    expect(ids.userOperationId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
    expect(ids.terminalOperationId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
  });

  it('recovers from uncertain commits via re-read or exact retry reusing original revision, operation, and immutable payload', async () => {
    const baseRecord = createJoyCodeSessionProject(
      'browser-id',
      'session-a',
      '2026-12-21T00:00:00.000Z',
    );
    const nextRecord = {
      ...baseRecord,
      revision: 1,
      sessions: [
        {
          ...baseRecord.sessions[0]!,
          conversation: {
            ...baseRecord.sessions[0]!.conversation,
            messages: [
              {
                id: 'msg-user-1',
                role: 'user' as const,
                body: 'Saved user turn',
                createdAt: '2026-12-21T00:00:01.000Z',
              },
            ],
          },
        },
      ],
    };

    // Case 1: Commit succeeded in SQLite, IPC reply lost, AND project head advanced before re-read.
    // Re-read detects committed indexRevision + exact payload -> zero extra commits, zero receipt conflict!
    let head = 'head-1';
    let storedRevision: string | null = null;
    let storedRecord: unknown;
    let commitCalls = 0;
    const hostCommittedThenDropped = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: head,
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel, payload) {
          if (channel === 'desktop.joy-code.project.commit') {
            commitCalls += 1;
            const req = payload as { indexRevision: string; record: unknown };
            storedRevision = req.indexRevision;
            storedRecord = req.record;
            head = 'head-2'; // autosave moved head after commit landed
            throw new Error('ipc channel timeout');
          }
          const req = payload as { expectedProjectRevision: string };
          if (req.expectedProjectRevision !== head) {
            return { schemaVersion: 1, status: 'stale-project', currentProjectRevision: head };
          }
          return {
            schemaVersion: 1,
            status: 'ready',
            projectId: 'catalog-id',
            projectRevision: head,
            indexRevision: storedRevision,
            record: storedRecord,
            receiptCapacity: { used: 1, limit: 256, remaining: 255 },
          };
        },
      },
    });

    const recovered = await commitJoyCodeProjectWithExactRetry({
      host: hostCommittedThenDropped,
      expectedIndexRevision: null,
      indexRevision: 'idx-user-1',
      operationId: 'op-user-1',
      record: nextRecord,
    });
    expect(recovered).toEqual({
      status: 'committed',
      indexRevision: 'idx-user-1',
      recoveredByReadback: true,
      receiptCapacity: { used: 1, limit: 256, remaining: 255 },
    });
    expect(commitCalls).toBe(1);

    // Case 2: Transport threw BEFORE SQLite committed -> re-read sees expectedIndexRevision -> exact retry succeeds
    // reusing exact original operationId, indexRevision, expectedIndexRevision, and payload.
    const seenCommits: Array<Record<string, unknown>> = [];
    let committed = false;
    const hostDroppedBeforeCommit = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1',
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel, payload) {
          if (channel === 'desktop.joy-code.project.commit') {
            seenCommits.push(payload as Record<string, unknown>);
            if (seenCommits.length === 1) throw new Error('transient ipc failure');
            committed = true;
            return {
              schemaVersion: 1,
              status: 'committed',
              projectRevision: 'head-1',
              indexRevision: (payload as { indexRevision: string }).indexRevision,
            };
          }
          return committed
            ? {
                schemaVersion: 1,
                status: 'ready',
                projectId: 'catalog-id',
                projectRevision: 'head-1',
                indexRevision: 'idx-user-2',
                record: (seenCommits[0] as { record: unknown }).record,
                receiptCapacity: { used: 1, limit: 256, remaining: 255 },
              }
            : {
                schemaVersion: 1,
                status: 'missing',
                projectId: 'catalog-id',
                projectRevision: 'head-1',
                receiptCapacity: { used: 0, limit: 256, remaining: 256 },
              };
        },
      },
    });

    const retried = await commitJoyCodeProjectWithExactRetry({
      host: hostDroppedBeforeCommit,
      expectedIndexRevision: null,
      indexRevision: 'idx-user-2',
      operationId: 'op-user-2',
      record: nextRecord,
    });
    expect(retried).toEqual({
      status: 'committed',
      indexRevision: 'idx-user-2',
      recoveredByReadback: false,
    });
    expect(seenCommits).toHaveLength(2);
    expect(seenCommits[1]).toEqual(seenCommits[0]);

    // Case 3: Transport threw and re-read reveals a different writer's revision -> stale (no overwrite)
    const hostStaleAfterDrop = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1',
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel) {
          if (channel === 'desktop.joy-code.project.commit') throw new Error('dropped');
          return {
            schemaVersion: 1,
            status: 'ready',
            projectId: 'catalog-id',
            projectRevision: 'head-1',
            indexRevision: 'idx-other-writer',
            record: { ...baseRecord, projectId: 'catalog-id' },
            receiptCapacity: { used: 5, limit: 256, remaining: 251 },
          };
        },
      },
    });
    await expect(
      commitJoyCodeProjectWithExactRetry({
        host: hostStaleAfterDrop,
        expectedIndexRevision: null,
        indexRevision: 'idx-user-3',
        operationId: 'op-user-3',
        record: nextRecord,
      }),
    ).resolves.toEqual({
      status: 'stale',
      currentIndexRevision: 'idx-other-writer',
    });

    // Case 4: Transport threw and re-read also fails -> uncertain (blocks automatic resubmission)
    const hostDoubleFailure = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1',
        mappingVerified: true,
      }),
      bridge: {
        async invoke() {
          throw new Error('storage disconnected');
        },
      },
    });
    await expect(
      commitJoyCodeProjectWithExactRetry({
        host: hostDoubleFailure,
        expectedIndexRevision: null,
        indexRevision: 'idx-user-4',
        operationId: 'op-user-4',
        record: nextRecord,
      }),
    ).resolves.toEqual({
      status: 'uncertain',
      reason: 'readback-unavailable',
    });

    // Case 5: Scope/writer changes before re-read completes -> uncertain ('scope-changed'), zero retry
    let scopeCurrent = true;
    let retryDispatched = 0;
    const hostScopeLost = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1',
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel) {
          if (channel === 'desktop.joy-code.project.commit') {
            retryDispatched += 1;
            scopeCurrent = false;
            throw new Error('dropped during switch');
          }
          return {
            schemaVersion: 1,
            status: 'missing',
            projectId: 'catalog-id',
            projectRevision: 'head-1',
            receiptCapacity: { used: 0, limit: 256, remaining: 256 },
          };
        },
      },
    });
    await expect(
      commitJoyCodeProjectWithExactRetry({
        host: hostScopeLost,
        expectedIndexRevision: null,
        indexRevision: 'idx-user-5',
        operationId: 'op-user-5',
        record: nextRecord,
        isCurrent: () => scopeCurrent,
      }),
    ).resolves.toEqual({
      status: 'uncertain',
      reason: 'scope-changed',
    });
    expect(retryDispatched).toBe(1);

    // Case 6: Project head changes before uncommitted retry -> stale-project (never reuses operationId across head)
    let fenceHead = 'head-1';
    let fencedCommitCalls = 0;
    const hostHeadChangedBeforeRetry = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: fenceHead,
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel) {
          if (channel === 'desktop.joy-code.project.commit') {
            fencedCommitCalls += 1;
            fenceHead = 'head-2';
            throw new Error('dropped before write');
          }
          return {
            schemaVersion: 1,
            status: 'missing',
            projectId: 'catalog-id',
            projectRevision: fenceHead,
            receiptCapacity: { used: 0, limit: 256, remaining: 256 },
          };
        },
      },
    });
    await expect(
      commitJoyCodeProjectWithExactRetry({
        host: hostHeadChangedBeforeRetry,
        expectedProjectRevision: 'head-1',
        expectedIndexRevision: null,
        indexRevision: 'idx-user-6',
        operationId: 'op-user-6',
        record: nextRecord,
      }),
    ).resolves.toEqual({
      status: 'stale-project',
      currentProjectRevision: 'head-2',
    });
    expect(fencedCommitCalls).toBe(1);

    // Case 7 (BUG-P11-JC-14): Unfenced terminal save retries `stale-project` when concurrent
    // `joy_edit` commits advance the project head without altering session indexRevision.
    let unfencedHead = 'head-10';
    let unfencedAttempts = 0;
    const hostConcurrentJoyEdit = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: unfencedHead,
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel) {
          if (channel === 'desktop.joy-code.project.commit') {
            unfencedAttempts += 1;
            if (unfencedAttempts < 3) {
              unfencedHead = `head-${10 + unfencedAttempts}`;
              return {
                schemaVersion: 1,
                status: 'stale-project',
                currentProjectRevision: unfencedHead,
              };
            }
            return {
              schemaVersion: 1,
              status: 'committed',
              projectRevision: unfencedHead,
              indexRevision: 'idx-term-7',
            };
          }
          return {
            schemaVersion: 1,
            status: 'missing',
            projectId: 'catalog-id',
            projectRevision: unfencedHead,
            receiptCapacity: { used: 0, limit: 256, remaining: 256 },
          };
        },
      },
    });
    await expect(
      commitJoyCodeProjectWithExactRetry({
        host: hostConcurrentJoyEdit,
        expectedIndexRevision: null,
        indexRevision: 'idx-term-7',
        operationId: 'op-term-7',
        record: nextRecord,
      }),
    ).resolves.toEqual({
      status: 'committed',
      indexRevision: 'idx-term-7',
      recoveredByReadback: false,
    });
    expect(unfencedAttempts).toBe(3);

    // Case 8 (S9-ui): Even when resolveNativeHead() stays cached at 'head-1' while concurrent
    // joy_edit commits advance the server head to 'head-4', unfenced chat session reads & commits
    // lazily adopt currentProjectRevision while keeping strict expectedIndexRevision CAS.
    let serverHead = 'head-4';
    const seenReadRevs: string[] = [];
    const seenCommitRevs: string[] = [];
    const decoupledHost = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: 'browser-id',
      catalogProjectId: 'catalog-id',
      resolveNativeHead: async () => ({
        browserProjectId: 'browser-id',
        catalogProjectId: 'catalog-id',
        projectRevision: 'head-1', // deliberately stale renderer cache
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel, payload) {
          const req = payload as { expectedProjectRevision: string };
          if (channel === 'desktop.joy-code.project.read') {
            seenReadRevs.push(req.expectedProjectRevision);
            if (req.expectedProjectRevision !== serverHead) {
              return {
                schemaVersion: 1,
                status: 'stale-project',
                currentProjectRevision: serverHead,
              };
            }
            return {
              schemaVersion: 1,
              status: 'missing',
              projectId: 'catalog-id',
              projectRevision: serverHead,
              receiptCapacity: { used: 0, limit: 256, remaining: 256 },
            };
          }
          seenCommitRevs.push(req.expectedProjectRevision);
          if (req.expectedProjectRevision === 'head-4') {
            serverHead = 'head-5';
            return {
              schemaVersion: 1,
              status: 'stale-project',
              currentProjectRevision: serverHead,
            };
          }
          return {
            schemaVersion: 1,
            status: 'committed',
            projectRevision: serverHead,
            indexRevision: 'idx-decoupled-1',
          };
        },
      },
    });
    await expect(decoupledHost.readProject()).resolves.toMatchObject({
      status: 'missing',
      projectRevision: 'head-4',
    });
    expect(seenReadRevs).toEqual(['head-1', 'head-4']);
    await expect(
      decoupledHost.commitProject({
        expectedIndexRevision: null,
        indexRevision: 'idx-decoupled-1',
        operationId: 'op-decoupled-1',
        record: nextRecord,
      }),
    ).resolves.toMatchObject({
      status: 'committed',
      indexRevision: 'idx-decoupled-1',
    });
    // Reused lazily observed 'head-4', then adopted 'head-5' on concurrent joy_edit bump.
    expect(seenCommitRevs).toEqual(['head-4', 'head-5']);
  });
});
