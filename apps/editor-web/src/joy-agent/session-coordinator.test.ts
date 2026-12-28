import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { SqliteJoyCodeSessionStore } from '@joy-media/project-persistence/desktop';
import type { JoyCodeProjectSessionContract } from '@joy-media/project-persistence';
import {
  addJoyCodeConversationMessage,
  createJoyCodeConversation,
} from '../joy-code-conversation.js';
import {
  archiveJoyCodeProjectSession,
  createJoyCodeProjectSession,
  createJoyCodeSessionProject,
  joyCodeLocalSessionIndexKey,
  updateJoyCodeSessionConversation,
  updateJoyCodeSessionDraft,
} from '../joy-code-session-project.js';
import {
  createDesktopJoyCodeProjectSessionNativeHost,
  mapContractProjectId,
  type JoyCodeProjectSessionNativeCommitRequest,
  type JoyCodeProjectSessionNativeHost,
} from '../joy-code-session-native-adapter.js';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import { EditorSession } from '../editor-session.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import type { JoyAgentEngineClient } from './engine-client.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type ByokSessionStatus,
  type JoyAgentRunRequest,
} from './protocol.js';
import type { ApprovedAcpConversationRoute, RemoteAcpTurnBroker } from './conversation-turn.js';
import {
  createJoyCodeSessionCoordinator,
  type JoyCodeSessionCoordinator,
} from './session-coordinator.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

function fakeWriter(fence = 1) {
  let active = true;
  return {
    fence,
    assertActive() {
      if (!active) throw new Error('project writer is no longer active');
    },
    revoke() {
      active = false;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeNativeHost(options: {
  readonly browserProjectId: string;
  readonly catalogProjectId?: string;
  initialRecord?: JoyCodeProjectSessionContract;
  initialIndexRevision?: string | null;
  onCommit?: (
    request: Omit<
      JoyCodeProjectSessionNativeCommitRequest,
      'schemaVersion' | 'projectId' | 'expectedProjectRevision'
    >,
  ) => Promise<unknown> | unknown;
}) {
  const catalogProjectId = options.catalogProjectId ?? options.browserProjectId;
  let storedRecord =
    options.initialRecord === undefined
      ? undefined
      : mapContractProjectId(options.initialRecord, catalogProjectId);
  let indexRevision = options.initialIndexRevision ?? (storedRecord ? 'index-1' : null);
  const commits: Array<
    Omit<
      JoyCodeProjectSessionNativeCommitRequest,
      'schemaVersion' | 'projectId' | 'expectedProjectRevision'
    >
  > = [];
  const host: JoyCodeProjectSessionNativeHost = {
    browserProjectId: options.browserProjectId,
    catalogProjectId,
    async readProject() {
      if (storedRecord === undefined) {
        return {
          schemaVersion: 1,
          status: 'missing',
          projectId: catalogProjectId,
          projectRevision: 'head-1',
        };
      }
      return {
        schemaVersion: 1,
        status: 'ready',
        projectId: catalogProjectId,
        projectRevision: 'head-1',
        indexRevision,
        record: storedRecord,
      };
    },
    async inspectCorruption() {
      throw new Error('not used');
    },
    async recoverProject() {
      throw new Error('not used');
    },
    async commitProject(request) {
      commits.push(request);
      if (options.onCommit !== undefined) {
        return await options.onCommit(request);
      }
      if (request.expectedIndexRevision !== indexRevision) {
        return { schemaVersion: 1, status: 'stale', currentIndexRevision: indexRevision };
      }
      storedRecord = request.record;
      indexRevision = request.indexRevision;
      return { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision };
    },
  };
  return {
    host,
    commits,
    getStoredRecord: () => storedRecord,
    getIndexRevision: () => indexRevision,
  };
}

describe('JoyCodeSessionCoordinator', () => {
  it('survives subscriber detach/reattach (dock remount) with one writer and intact turn lease', async () => {
    const storage = memoryStorage();
    const writer = fakeWriter(11);
    const native = createFakeNativeHost({ browserProjectId: 'proj-a', catalogProjectId: 'cat-a' });
    const hostFactory = vi.fn(async () => native.host);

    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      storage,
      writer,
      initialSessionId: 'session-1',
      nativeProjectSessionHostFactory: hostFactory,
    });
    await coordinator.waitForNativeReady();
    await coordinator.flushNativeCommits();

    // Simulate panel mount 1 subscribing, starting a turn, then unmounting (dock remount).
    const events1: string[] = [];
    const unsub1 = coordinator.subscribe(() => {
      events1.push(coordinator.getSnapshot().activeSessionId);
    });
    const scope = coordinator.getVerifiedScope('session-1');
    expect(scope).toBeDefined();
    const started = coordinator.beginTurn(scope!, 'desktop', 'req-remount-1', { runId: 'run-1' });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error('expected turn lease');

    const userAppend = coordinator.append(started.lease, {
      id: 'msg-u1',
      role: 'user',
      body: 'Keep going while hidden',
    });
    expect(userAppend.ok).toBe(true);

    // Panel unmounts — coordinator stays alive; no second native host factory call!
    unsub1();
    expect(coordinator.isLeaseCurrent(started.lease)).toBe(true);

    const assistantAppend = coordinator.append(started.lease, {
      id: 'msg-a1',
      role: 'assistant',
      body: 'Reply persisted while dock was hidden',
    });
    expect(assistantAppend.ok).toBe(true);
    if (assistantAppend.ok) await assistantAppend.committed;
    expect(coordinator.finish(started.lease, 'completed').ok).toBe(true);

    // Panel remounts and subscribes to the same coordinator.
    const unsub2 = coordinator.subscribe(() => {});
    const snap = coordinator.getSnapshot();
    expect(hostFactory).toHaveBeenCalledTimes(1);
    expect(snap.activeConversation.messages.map((m) => m.body)).toEqual([
      'Keep going while hidden',
      'Reply persisted while dock was hidden',
    ]);
    expect(
      native.getStoredRecord()?.sessions.find((s) => s.id === 'session-1')?.conversation.messages,
    ).toHaveLength(2);
    unsub2();
    coordinator.dispose();
  });

  it('admits only one winner for two simultaneous submissions and rejects remote without cancelling desktop work', async () => {
    const storage = memoryStorage();
    const writer = fakeWriter(2);
    const native = createFakeNativeHost({ browserProjectId: 'proj-a', catalogProjectId: 'cat-a' });
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      storage,
      writer,
      initialSessionId: 'session-1',
      nativeProjectSessionHostFactory: async () => native.host,
    });
    await coordinator.waitForNativeReady();
    await coordinator.flushNativeCommits();

    const scope = coordinator.getVerifiedScope('session-1')!;
    const desktop = coordinator.beginTurn(scope, 'desktop', 'req-desk', { runId: 'run-desk' });
    const remote = coordinator.beginTurn(scope, 'remote', 'req-phone', { runId: 'run-phone' });

    expect(desktop.ok).toBe(true);
    expect(remote).toMatchObject({ ok: false, reason: 'busy' });
    if (!desktop.ok) throw new Error('expected desktop winner');

    // Remote cannot cancel desktop turn.
    expect(coordinator.cancel(desktop.lease, { origin: 'remote' })).toEqual({
      ok: false,
      reason: 'origin-mismatch',
    });
    expect(coordinator.isLeaseCurrent(desktop.lease)).toBe(true);

    // Remote cannot switch sessions while desktop turn is active.
    const selectDuringTurn = await coordinator.select(scope, 'session-1', 'remote');
    expect(selectDuringTurn).toEqual({ ok: false, reason: 'busy' });

    expect(coordinator.finish(desktop.lease, 'completed').ok).toBe(true);
    coordinator.dispose();
  });

  it('prevents cross-project append even when two projects share the identical session ID and after project/writer switch', async () => {
    const storage = memoryStorage();
    const writerA = fakeWriter(1);
    const writerB = fakeWriter(2);
    const nativeA = createFakeNativeHost({ browserProjectId: 'proj-a', catalogProjectId: 'cat-a' });
    const nativeB = createFakeNativeHost({ browserProjectId: 'proj-b', catalogProjectId: 'cat-b' });

    const coordA = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      storage,
      writer: writerA,
      initialSessionId: 'identical-session-id',
      nativeProjectSessionHostFactory: async () => nativeA.host,
    });
    const coordB = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-b',
      catalogProjectId: 'cat-b',
      storage,
      writer: writerB,
      initialSessionId: 'identical-session-id',
      nativeProjectSessionHostFactory: async () => nativeB.host,
    });
    await Promise.all([coordA.waitForNativeReady(), coordB.waitForNativeReady()]);
    await Promise.all([coordA.flushNativeCommits(), coordB.flushNativeCommits()]);

    const scopeA = coordA.getVerifiedScope('identical-session-id')!;
    const turnA = coordA.beginTurn(scopeA, 'desktop', 'req-a', { runId: 'run-a' });
    if (!turnA.ok) throw new Error('expected turnA');

    // Trying to use Project A's lease on Project B (same session ID!) is rejected.
    const crossAppend = coordB.append(turnA.lease, {
      role: 'assistant',
      body: 'STALE FROM PROJECT A',
    });
    expect(crossAppend).toMatchObject({ ok: false });
    expect(coordB.getSnapshot().activeConversation.messages).toHaveLength(0);

    // Simulate project/writer switch: writer A is revoked and coordA is disposed.
    writerA.revoke();
    const lateAfterWriterLoss = coordA.append(turnA.lease, {
      role: 'assistant',
      body: 'LATE AFTER WRITER LOSS',
    });
    expect(lateAfterWriterLoss).toEqual({ ok: false, reason: 'writer-inactive' });
    expect(coordA.getSnapshot().activeConversation.messages).toHaveLength(0);

    coordA.dispose();
    const lateAfterDispose = coordA.append(turnA.lease, {
      role: 'assistant',
      body: 'LATE AFTER DISPOSE',
    });
    expect(lateAfterDispose).toEqual({ ok: false, reason: 'disposed' });
    expect(coordB.getSnapshot().activeConversation.messages).toHaveLength(0);
    coordB.dispose();
  });

  it('preserves exact outgoing draft typed during native session activation and blocks cross-session turns while switching', async () => {
    const storage = memoryStorage();
    const writer = fakeWriter(3);
    const initial = createJoyCodeProjectSession(
      createJoyCodeSessionProject('proj-a', 'session-a', '2026-12-21T00:00:00.000Z'),
      'session-b',
      '2026-12-21T00:01:00.000Z',
      'ev-b',
    );
    // Start on session-a
    const seeded: JoyCodeProjectSessionContract = { ...initial, activeSessionId: 'session-a' };

    const gate = deferred<void>();
    const switchCommitStarted = deferred<void>();
    let commitCount = 0;
    const native = createFakeNativeHost({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      initialRecord: seeded,
      initialIndexRevision: 'index-1',
      onCommit: async (request) => {
        commitCount += 1;
        if (commitCount === 1) {
          switchCommitStarted.resolve();
          await gate.promise;
        }
        return { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision };
      },
    });

    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      storage,
      writer,
      nativeProjectSessionHostFactory: async () => native.host,
    });
    await coordinator.waitForNativeReady();

    coordinator.noteDraftInput('initial draft on A');
    const scope = coordinator.getVerifiedScope('session-a')!;
    const selectPromise = coordinator.select(scope, 'session-b', 'desktop');
    await switchCommitStarted.promise;

    // While switching: transitioning is true, cross-session turn is rejected, and user types more!
    expect(coordinator.getSnapshot().transitioning).toBe(true);
    const duringSwitch = coordinator.beginTurn(
      coordinator.getVerifiedScope('session-b')!,
      'remote',
      'req-during-switch',
    );
    expect(duringSwitch).toEqual({ ok: false, reason: 'switching' });

    coordinator.noteDraftInput('typed during activation');
    gate.resolve();
    const selectResult = await selectPromise;
    expect(selectResult).toMatchObject({ ok: true, activeSessionId: 'session-b' });

    const snap = coordinator.getSnapshot();
    expect(snap.activeSessionId).toBe('session-b');
    expect(snap.contract.sessions.find((s) => s.id === 'session-a')?.draft).toBe(
      'typed during activation',
    );
    const savedLocal = JSON.parse(
      storage.getItem(joyCodeLocalSessionIndexKey('proj-a'))!,
    ) as JoyCodeProjectSessionContract;
    expect(savedLocal.sessions.find((s) => s.id === 'session-a')?.draft).toBe(
      'typed during activation',
    );
    // Second native commit carried the outgoing draft safely to native store too.
    expect(native.commits).toHaveLength(2);
    expect(native.commits[1]?.record.sessions.find((s) => s.id === 'session-a')?.draft).toBe(
      'typed during activation',
    );
    coordinator.dispose();
  });

  it('refuses remote select on archived session or desktop pending approval without mutating draft or cancelling', async () => {
    const storage = memoryStorage();
    const writer = fakeWriter(4);
    let seeded = createJoyCodeSessionProject('proj-a', 'session-a', '2026-12-21T00:00:00.000Z');
    seeded = createJoyCodeProjectSession(seeded, 'session-b', '2026-12-21T00:01:00.000Z', 'ev-b');
    seeded = archiveJoyCodeProjectSession(seeded, 'session-a', '2026-12-21T00:02:00.000Z', 'ev-ar');
    // activeSessionId is session-b, session-a is archived.

    const native = createFakeNativeHost({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      initialRecord: seeded,
      initialIndexRevision: 'index-1',
    });
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      storage,
      writer,
      nativeProjectSessionHostFactory: async () => native.host,
    });
    await coordinator.waitForNativeReady();

    coordinator.noteDraftInput('unfinished desktop draft');
    const scope = coordinator.getVerifiedScope('session-b')!;

    // Remote cannot restore an archived session.
    const archivedResult = await coordinator.select(scope, 'session-a', 'remote');
    expect(archivedResult).toEqual({ ok: false, reason: 'archived' });
    expect(coordinator.getSnapshot().activeSessionId).toBe('session-b');
    expect(coordinator.getLiveDraft().text).toBe('unfinished desktop draft');

    // Remote returns busy when desktop has a pending approval or attachment intake.
    coordinator.setDesktopAttentionState({
      hasPendingApproval: true,
      hasPendingPreview: false,
      hasActiveAttachmentIntake: false,
    });
    const busyTurn = coordinator.beginTurn(scope, 'remote', 'req-while-approval');
    expect(busyTurn).toEqual({ ok: false, reason: 'busy' });
    expect(coordinator.getLiveDraft().text).toBe('unfinished desktop draft');
    coordinator.dispose();
  });

  it('denies admission when native writes are blocked', async () => {
    const storage = memoryStorage();
    const writer = fakeWriter(5);
    const seeded = createJoyCodeSessionProject('proj-a', 'session-a', '2026-12-21T00:00:00.000Z');
    const native = createFakeNativeHost({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      initialRecord: seeded,
      initialIndexRevision: 'index-1',
      onCommit: async () => ({
        schemaVersion: 1,
        status: 'unavailable',
        code: 'RECEIPT_LIMIT_REACHED',
      }),
    });
    const coordinator: JoyCodeSessionCoordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-a',
      catalogProjectId: 'cat-a',
      storage,
      writer,
      nativeProjectSessionHostFactory: async () => native.host,
    });
    await coordinator.waitForNativeReady();

    // Trigger a blocked commit.
    const scope = coordinator.getVerifiedScope('session-a')!;
    const turn1 = coordinator.beginTurn(scope, 'desktop', 'req-1');
    if (!turn1.ok) throw new Error('expected first turn before block');
    const app1 = coordinator.append(turn1.lease, { role: 'user', body: 'Trigger limit' });
    expect(app1.ok).toBe(true);
    if (app1.ok) {
      const committed = await app1.committed;
      expect(committed.ok).toBe(false);
    }
    coordinator.finish(turn1.lease, 'completed');

    expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(true);
    expect(coordinator.getSnapshot().persistenceNotice).toContain('256-receipt project limit');

    // Subsequent turns and selects must be denied when native writes are blocked.
    const nextScope = coordinator.getVerifiedScope('session-a')!;
    expect(coordinator.beginTurn(nextScope, 'desktop', 'req-2')).toEqual({
      ok: false,
      reason: 'native-writes-blocked',
    });
    expect(coordinator.beginTurn(nextScope, 'remote', 'req-3')).toEqual({
      ok: false,
      reason: 'native-writes-blocked',
    });
    expect(await coordinator.select(nextScope, 'session-a', 'remote')).toEqual({
      ok: false,
      reason: 'native-writes-blocked',
    });
    coordinator.dispose();
  });

  describe('Milestone A — durable remote text turns with capacity & exact retry', () => {
    function createRealSqliteNativeFixture(options: {
      readonly browserProjectId: string;
      readonly catalogProjectId: string;
      readonly initialRecord: JoyCodeProjectSessionContract;
      readonly prefillReceipts?: number;
      readonly projectRevision?: string;
    }) {
      const projectRevision = options.projectRevision ?? 'head-1';
      const db = new DatabaseSync(':memory:');
      db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
      db.prepare('INSERT INTO project_heads VALUES (?, ?)').run(
        options.catalogProjectId,
        projectRevision,
      );
      const store = new SqliteJoyCodeSessionStore(db);

      const seededCatalogRecord = mapContractProjectId(
        options.initialRecord,
        options.catalogProjectId,
      );
      let currentIndexRevision: string | null = null;
      const totalSeedCommits = Math.max(1, options.prefillReceipts ?? 1);
      for (let i = 0; i < totalSeedCommits; i += 1) {
        const nextRev = `seed-idx-${i + 1}`;
        const commit = store.commitProject({
          projectId: options.catalogProjectId,
          expectedProjectRevision: projectRevision,
          expectedRevision: currentIndexRevision,
          revision: nextRev,
          operationId: `seed-op-${i + 1}`,
          payload: JSON.stringify(seededCatalogRecord),
        });
        if (commit.status !== 'committed') throw new Error(`Seed commit failed: ${commit.status}`);
        currentIndexRevision = nextRev;
      }

      let commitInterceptor:
        | ((
            request: JoyCodeProjectSessionNativeCommitRequest,
            perform: () => unknown,
          ) => Promise<unknown>)
        | undefined;
      const commitLog: JoyCodeProjectSessionNativeCommitRequest[] = [];

      const host = createDesktopJoyCodeProjectSessionNativeHost({
        browserProjectId: options.browserProjectId,
        catalogProjectId: options.catalogProjectId,
        resolveNativeHead: async () => ({
          browserProjectId: options.browserProjectId,
          catalogProjectId: options.catalogProjectId,
          projectRevision,
          mappingVerified: true,
        }),
        bridge: {
          async invoke(channel, body) {
            if (channel === 'desktop.joy-code.project.read') {
              const read = store.readProjectInProjectScope(
                options.catalogProjectId,
                projectRevision,
              );
              if (read.status === 'missing') {
                return {
                  schemaVersion: 1,
                  status: 'missing',
                  projectId: options.catalogProjectId,
                  projectRevision,
                  receiptCapacity: read.receiptCapacity,
                };
              }
              if (read.status === 'ready') {
                return {
                  schemaVersion: 1,
                  status: 'ready',
                  projectId: options.catalogProjectId,
                  projectRevision,
                  indexRevision: read.record.revision,
                  record: JSON.parse(read.record.payload),
                  receiptCapacity: read.receiptCapacity,
                };
              }
              return { schemaVersion: 1, status: read.status };
            }
            const request = body as JoyCodeProjectSessionNativeCommitRequest;
            commitLog.push(request);
            const perform = () => {
              const res = store.commitProject({
                projectId: request.projectId,
                expectedProjectRevision: request.expectedProjectRevision,
                expectedRevision: request.expectedIndexRevision,
                revision: request.indexRevision,
                operationId: request.operationId,
                payload: JSON.stringify(request.record),
              });
              return {
                schemaVersion: 1,
                status: res.status,
                ...(res.status === 'committed' || res.status === 'replayed'
                  ? { indexRevision: res.revision }
                  : {}),
                ...(res.status === 'stale' ? { currentIndexRevision: res.actualRevision } : {}),
              };
            };
            if (commitInterceptor !== undefined) {
              return await commitInterceptor(request, perform);
            }
            return perform();
          },
        },
      });

      return {
        host,
        store,
        db,
        commitLog,
        setCommitInterceptor(
          fn:
            | ((
                request: JoyCodeProjectSessionNativeCommitRequest,
                perform: () => unknown,
              ) => Promise<unknown>)
            | undefined,
        ) {
          commitInterceptor = fn;
        },
        readStored() {
          const read = store.readProjectInProjectScope(options.catalogProjectId, projectRevision);
          return read.status === 'ready'
            ? {
                indexRevision: read.record.revision,
                receiptCapacity: read.receiptCapacity,
                record: JSON.parse(read.record.payload) as JoyCodeProjectSessionContract,
              }
            : undefined;
        },
        close() {
          store.close();
          db.close();
        },
      };
    }

    function createFakeEngineClient(options: {
      readonly replyText: string;
      readonly onStartRun?: (request: Omit<JoyAgentRunRequest, 'runEpoch'>, host: unknown) => void;
    }) {
      const captured: Array<{
        readonly request: Omit<JoyAgentRunRequest, 'runEpoch'>;
        readonly host: unknown;
      }> = [];
      const status: ByokSessionStatus = {
        provider: 'openai-compatible',
        modelId: 'local-fixture',
        capability: 'tool-loop',
      };
      const client: JoyAgentEngineClient = {
        async configure() {
          return status;
        },
        async testConnection() {
          return status;
        },
        async probeMediaCapabilities() {
          return {
            modelId: status.modelId,
            image: 'unavailable',
            audio: 'unavailable',
            video: 'unavailable',
            modalities: [],
          };
        },
        getConfiguredProfileId: () => 'profile-local',
        getStatus: () => status,
        getMediaCapabilities: () => undefined,
        startRun(request, host) {
          captured.push({ request, host });
          options.onStartRun?.(request, host);
          const run = { runId: request.runId, epoch: 1 };
          const iterator = (async function* () {
            yield {
              protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
              runId: request.runId,
              runEpoch: 1,
              seq: 1,
              at: '2026-12-21T01:00:00.000Z',
              phase: 'completed' as const,
              result: { kind: 'answer' as const, text: options.replyText },
            };
          })();
          return Object.assign(iterator, { run });
        },
        async cancel() {},
        clear() {},
        dispose() {},
        async registerObservationReviewLease() {
          return undefined;
        },
        async sendApprovedImageObservation() {
          throw new Error('not used');
        },
      };
      return { client, captured };
    }

    it('runs a hidden-panel follow-up saving user before dispatch, passing desktop clue without draft/tools, and surviving reopen', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const writer = fakeWriter(20);
      const at = '2026-12-21T00:00:00.000Z';
      let conv = createJoyCodeConversation('session-film', at);
      conv = addJoyCodeConversationMessage(conv, {
        id: 'desk-u1',
        role: 'user',
        body: 'Our opener is the blue door.',
        createdAt: at,
      });
      conv = addJoyCodeConversationMessage(conv, {
        id: 'desk-a1',
        role: 'assistant',
        body: 'Noted: opener is the blue door.',
        createdAt: '2026-12-21T00:00:05.000Z',
      });
      let seeded = createJoyCodeSessionProject(project.id, 'session-film', at);
      seeded = updateJoyCodeSessionConversation(seeded, conv);
      seeded = updateJoyCodeSessionDraft(seeded, 'SECRET DESKTOP DRAFT DO NOT SEND');

      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-film',
        initialRecord: seeded,
      });

      const stages: string[] = [];
      let userSavedBeforeDispatch = false;
      const engine = createFakeEngineClient({
        replyText: 'Try cutting the blue door opener to six seconds.',
        onStartRun: () => {
          // Verify user row is ALREADY durably saved in SQLite before model dispatch!
          const storedNow = sqlite.readStored();
          const savedMessages =
            storedNow?.record.sessions.find((s) => s.id === 'session-film')?.conversation
              .messages ?? [];
          userSavedBeforeDispatch = savedMessages.some((m) => m.body === 'Shorten that opener.');
        },
      });

      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-film',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        expect(coordinator.getSnapshot().receiptCapacity).toEqual({
          used: 1,
          limit: 256,
          remaining: 255,
        });

        // No React panel mounted (dock hidden). Run remote text turn through coordinator.
        const scope = coordinator.getVerifiedScope('session-film')!;
        const outcome = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'remote-req-1',
          prompt: 'Shorten that opener.',
          editorSession,
          engineClient: engine.client,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: {
            provider: 'openai-compatible',
            profileId: 'profile-local',
            modelId: 'local-fixture',
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          activeConnectionRoute: {
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          acpSelection: null,
          onStage: (ev) => stages.push(ev.stage),
        });

        expect(outcome.ok).toBe(true);
        if (!outcome.ok) throw new Error(outcome.message);
        expect(outcome.text).toBe('Try cutting the blue door opener to six seconds.');
        expect(userSavedBeforeDispatch).toBe(true);
        expect(stages).toEqual(['user-saved', 'dispatch-started', 'reply-saved']);

        // Verify provider request: plan-only, zero tool host, includes blue door clue, zero draft, zero duplicate prompt.
        expect(engine.captured).toHaveLength(1);
        const call = engine.captured[0]!;
        expect(call.request.taskKind).toBe('joy-code');
        expect(call.request.mode).toBe('plan-only');
        expect(call.host).toBeUndefined();
        const serializedContext = JSON.stringify(call.request.context ?? {});
        expect(serializedContext).toContain('Our opener is the blue door.');
        expect(serializedContext).not.toContain('SECRET DESKTOP DRAFT DO NOT SEND');
        expect(serializedContext).not.toContain('Shorten that opener.');

        // Desktop draft preserved intact!
        expect(coordinator.getLiveDraft().text).toBe('SECRET DESKTOP DRAFT DO NOT SEND');

        // Reopen project with a brand-new coordinator: exact 2 new rows survive in SQLite.
        coordinator.dispose();
        const reopened = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-film',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await reopened.waitForNativeReady();
        const reopenedMessages = reopened.getSnapshot().activeConversation.messages;
        expect(reopenedMessages.map((m) => m.body)).toEqual([
          'Our opener is the blue door.',
          'Noted: opener is the blue door.',
          'Shorten that opener.',
          'Try cutting the blue door opener to six seconds.',
        ]);
        expect(reopened.getSnapshot().activeDraft).toBe('SECRET DESKTOP DRAFT DO NOT SEND');
        expect(reopened.getSnapshot().receiptCapacity).toEqual({
          used: 3,
          limit: 256,
          remaining: 253,
        });
        reopened.dispose();
      } finally {
        sqlite.close();
      }
    });

    it('admits at 254 used receipts and declines pre-dispatch at 255 and 256 with zero model calls', async () => {
      for (const usedReceipts of [254, 255, 256] as const) {
        const storage = memoryStorage();
        const project = buildReferenceSpikeProject();
        const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
        const writer = fakeWriter(30 + usedReceipts);
        const seeded = createJoyCodeSessionProject(
          project.id,
          'session-cap',
          '2026-12-21T00:00:00.000Z',
        );
        const sqlite = createRealSqliteNativeFixture({
          browserProjectId: project.id,
          catalogProjectId: `catalog-cap-${usedReceipts}`,
          initialRecord: seeded,
          prefillReceipts: usedReceipts,
        });
        const engine = createFakeEngineClient({ replyText: 'Capacity reply' });
        try {
          const coordinator = createJoyCodeSessionCoordinator({
            browserProjectId: project.id,
            catalogProjectId: `catalog-cap-${usedReceipts}`,
            storage,
            writer,
            nativeProjectSessionHostFactory: async () => sqlite.host,
          });
          await coordinator.waitForNativeReady();
          const scope = coordinator.getVerifiedScope('session-cap')!;
          const result = await coordinator.runRemoteTextTurn({
            scope,
            requestId: `req-cap-${usedReceipts}`,
            prompt: 'Check capacity',
            editorSession,
            engineClient: engine.client,
            settings: DEFAULT_AGENT_POLICY,
            approvedRoute: {
              provider: 'openai-compatible',
              profileId: 'profile-local',
              modelId: 'local-fixture',
              category: 'local-endpoint',
              routeKind: 'local-loopback',
              baseUrl: 'http://127.0.0.1:8080/v1',
            },
            activeConnectionRoute: {
              category: 'local-endpoint',
              routeKind: 'local-loopback',
              baseUrl: 'http://127.0.0.1:8080/v1',
            },
            acpSelection: null,
          });
          if (usedReceipts === 254) {
            expect(result.ok).toBe(true);
            expect(engine.captured).toHaveLength(1);
            expect(sqlite.readStored()?.receiptCapacity).toEqual({
              used: 256,
              limit: 256,
              remaining: 0,
            });
          } else {
            expect(result).toMatchObject({
              ok: false,
              reason: 'insufficient-receipt-capacity',
              userSaved: false,
              terminalSaved: false,
              providerCalled: false,
            });
            expect(engine.captured).toHaveLength(0);
            expect(sqlite.commitLog).toHaveLength(0);
          }
          coordinator.dispose();
        } finally {
          sqlite.close();
        }
      }
    });

    it('recovers from transport uncertainty on user and terminal commits via exact retry without duplicate rows or dispatches', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const writer = fakeWriter(40);
      const seeded = createJoyCodeSessionProject(
        project.id,
        'session-retry',
        '2026-12-21T00:00:00.000Z',
      );
      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-retry',
        initialRecord: seeded,
      });

      // Stage 1: first attempt commits in SQLite, then throws transport error -> readback recovers without duplicate write.
      // Stage 2: first attempt throws BEFORE SQLite commit -> exact retry succeeds with identical operationId/indexRevision.
      let callIndex = 0;
      sqlite.setCommitInterceptor(async (_request, perform) => {
        callIndex += 1;
        if (callIndex === 1) {
          perform(); // Actually committed in SQLite!
          throw new Error('IPC reply lost after commit');
        }
        if (callIndex === 2) {
          throw new Error('Transient transport failure before commit');
        }
        return perform();
      });

      const engine = createFakeEngineClient({ replyText: 'Saved exactly once.' });
      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-retry',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        const scope = coordinator.getVerifiedScope('session-retry')!;
        const outcome = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-retry-1',
          prompt: 'Retry safely',
          editorSession,
          engineClient: engine.client,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: {
            provider: 'openai-compatible',
            profileId: 'profile-local',
            modelId: 'local-fixture',
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          activeConnectionRoute: {
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          acpSelection: null,
        });

        expect(outcome.ok).toBe(true);
        expect(engine.captured).toHaveLength(1);
        // Stage 2 retry reused the EXACT same operationId and indexRevision.
        expect(sqlite.commitLog).toHaveLength(3);
        expect(sqlite.commitLog[1]!.operationId).toBe(sqlite.commitLog[2]!.operationId);
        expect(sqlite.commitLog[1]!.indexRevision).toBe(sqlite.commitLog[2]!.indexRevision);
        // Exactly 2 new messages and 2 new receipts (1 seed + 2 turn = 3 total).
        const stored = sqlite.readStored()!;
        expect(stored.receiptCapacity.used).toBe(3);
        expect(
          stored.record.sessions
            .find((s) => s.id === 'session-retry')
            ?.conversation.messages.map((m) => m.body),
        ).toEqual(['Retry safely', 'Saved exactly once.']);
        coordinator.dispose();
      } finally {
        sqlite.close();
      }
    });

    it('surfaces a visible recovery notice and blocks auto-resubmission when terminal save fails on stale writer', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const writer = fakeWriter(50);
      const seeded = createJoyCodeSessionProject(
        project.id,
        'session-term-fail',
        '2026-12-21T00:00:00.000Z',
      );
      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-term-fail',
        initialRecord: seeded,
      });

      let commitsSeen = 0;
      sqlite.setCommitInterceptor(async (_request, perform) => {
        commitsSeen += 1;
        if (commitsSeen === 1) return perform(); // Stage 1 user row commits cleanly.
        return { schemaVersion: 1, status: 'stale', currentIndexRevision: 'competing-writer-rev' };
      });

      const engine = createFakeEngineClient({ replyText: 'Reply that failed to save.' });
      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-term-fail',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        const scope = coordinator.getVerifiedScope('session-term-fail')!;
        const outcome = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-term-fail',
          prompt: 'Do not auto-resubmit',
          editorSession,
          engineClient: engine.client,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: {
            provider: 'openai-compatible',
            profileId: 'profile-local',
            modelId: 'local-fixture',
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          activeConnectionRoute: {
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          acpSelection: null,
        });

        expect(outcome).toMatchObject({
          ok: false,
          reason: 'terminal-save-failed',
          userSaved: true,
          terminalSaved: false,
          providerCalled: true,
          autoResubmitBlocked: true,
        });
        expect(engine.captured).toHaveLength(1);
        const snap = coordinator.getSnapshot();
        expect(snap.nativeWritesBlocked).toBe(true);
        expect(snap.autoResubmitBlocked).toBe(true);
        expect(snap.recoveryNotice).toBeTruthy();
        expect(snap.persistenceNotice).toBe(snap.recoveryNotice);
        // Subsequent automatic resubmission must be denied.
        expect(
          await coordinator.runRemoteTextTurn({
            scope: coordinator.getVerifiedScope('session-term-fail')!,
            requestId: 'req-term-fail-2',
            prompt: 'Retry automatically',
            editorSession,
            engineClient: engine.client,
            settings: DEFAULT_AGENT_POLICY,
            approvedRoute: {
              provider: 'openai-compatible',
              profileId: 'profile-local',
              modelId: 'local-fixture',
              category: 'local-endpoint',
              routeKind: 'local-loopback',
              baseUrl: 'http://127.0.0.1:8080/v1',
            },
            acpSelection: null,
          }),
        ).toMatchObject({
          ok: false,
          reason: 'native-writes-blocked',
          providerCalled: false,
        });
        expect(engine.captured).toHaveLength(1);
        coordinator.dispose();
      } finally {
        sqlite.close();
      }
    });

    it('holds the turn lease while Stage 2 unwinds after cancel so a second submission cannot interleave CAS', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const writer = fakeWriter(60);
      const seeded = createJoyCodeSessionProject(
        project.id,
        'session-drain',
        '2026-12-21T00:00:00.000Z',
      );
      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-drain',
        initialRecord: seeded,
      });

      const dispatchEntered = deferred<void>();
      const stage2Started = deferred<void>();
      const releaseStage2 = deferred<void>();
      let commitCount = 0;
      sqlite.setCommitInterceptor(async (_request, perform) => {
        commitCount += 1;
        if (commitCount === 2) {
          // Stage 2 interruption commit paused to test concurrent Turn 2 rejection!
          stage2Started.resolve();
          await releaseStage2.promise;
        }
        return perform();
      });

      const status: ByokSessionStatus = {
        provider: 'openai-compatible',
        modelId: 'local-fixture',
        capability: 'tool-loop',
      };
      const engineClient: JoyAgentEngineClient = {
        async configure() {
          return status;
        },
        async testConnection() {
          return status;
        },
        async probeMediaCapabilities() {
          return {
            modelId: status.modelId,
            image: 'unavailable',
            audio: 'unavailable',
            video: 'unavailable',
            modalities: [],
          };
        },
        getConfiguredProfileId: () => 'profile-local',
        getStatus: () => status,
        getMediaCapabilities: () => undefined,
        startRun(request) {
          dispatchEntered.resolve();
          const cancelledDeferred = deferred<void>();
          const iterator = (async function* () {
            await cancelledDeferred.promise;
            yield {
              protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
              runId: request.runId,
              runEpoch: 1,
              seq: 1,
              at: '2026-12-21T01:00:00.000Z',
              phase: 'cancelled' as const,
            };
          })();
          cancelCurrent = () => cancelledDeferred.resolve();
          return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
        },
        async cancel() {
          cancelCurrent?.();
        },
        clear() {},
        dispose() {},
        async registerObservationReviewLease() {
          return undefined;
        },
        async sendApprovedImageObservation() {
          throw new Error('not used');
        },
      };
      let cancelCurrent: (() => void) | undefined;

      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-drain',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        const scope = coordinator.getVerifiedScope('session-drain')!;
        const approvedRoute = {
          provider: 'openai-compatible' as const,
          profileId: 'profile-local',
          modelId: 'local-fixture',
          category: 'local-endpoint' as const,
          routeKind: 'local-loopback' as const,
          baseUrl: 'http://127.0.0.1:8080/v1',
        };
        const activeConnectionRoute = {
          category: 'local-endpoint' as const,
          routeKind: 'local-loopback' as const,
          baseUrl: 'http://127.0.0.1:8080/v1',
        };

        const turn1Promise = coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-drain-1',
          prompt: 'Turn 1 to be cancelled',
          editorSession,
          engineClient,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute,
          activeConnectionRoute,
          acpSelection: null,
        });
        await dispatchEntered.promise;

        const activeLease = coordinator.getSnapshot().activeTurn;
        expect(activeLease).toBeDefined();
        const cancelResult = coordinator.cancel(activeLease!, { origin: 'remote' });
        expect(cancelResult.ok).toBe(true);

        // Wait until Stage 2 interruption commit is actively in flight.
        await stage2Started.promise;

        // Lease MUST still be held while Stage 2 unwinds; Turn 2 (remote or desktop) is rejected!
        expect(coordinator.getSnapshot().activeTurn?.leaseId).toBe(activeLease!.leaseId);
        const turn2DuringDrain = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-drain-2',
          prompt: 'Turn 2 must wait',
          editorSession,
          engineClient,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute,
          activeConnectionRoute,
          acpSelection: null,
        });
        expect(turn2DuringDrain).toMatchObject({
          ok: false,
          reason: 'busy',
          userSaved: false,
          providerCalled: false,
        });
        expect(coordinator.beginTurn(scope, 'desktop', 'desk-during-drain')).toMatchObject({
          ok: false,
          reason: 'busy',
        });

        // Release Stage 2: Turn 1 finishes cleanly and releases lease without CAS corruption.
        releaseStage2.resolve();
        const turn1Outcome = await turn1Promise;
        expect(turn1Outcome).toMatchObject({
          ok: false,
          reason: 'turn-cancelled',
          userSaved: true,
          terminalSaved: true,
        });
        expect(coordinator.getSnapshot().activeTurn).toBeUndefined();
        expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(false);
        expect(
          sqlite
            .readStored()
            ?.record.sessions.find((s) => s.id === 'session-drain')
            ?.conversation.messages.map((m) => m.body),
        ).toEqual(['Turn 1 to be cancelled', 'JOY run was interrupted before completion.']);
        coordinator.dispose();
      } finally {
        sqlite.close();
      }
    });

    it('fails closed before Stage 1 with zero saved rows and zero consumed receipts on same-modelId provider or connection mismatch', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const writer = fakeWriter(70);
      const seeded = createJoyCodeSessionProject(
        project.id,
        'session-route-pin',
        '2026-12-21T00:00:00.000Z',
      );
      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-route-pin',
        initialRecord: seeded,
      });
      const engine = createFakeEngineClient({ replyText: 'Should never run' });

      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-route-pin',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        const scope = coordinator.getVerifiedScope('session-route-pin')!;

        // 1. Same modelId ('local-fixture'), but different pinned provider ('anthropic' vs 'openai-compatible').
        const providerMismatch = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-mismatch-provider',
          prompt: 'Do not save on provider mismatch',
          editorSession,
          engineClient: engine.client,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: {
            provider: 'anthropic',
            modelId: 'local-fixture',
            connectionId: 'conn-local',
          },
          activeConnectionRoute: {
            connectionId: 'conn-local',
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          acpSelection: null,
        });
        expect(providerMismatch).toMatchObject({
          ok: false,
          reason: 'turn-refused',
          code: 'MODEL_MISMATCH',
          userSaved: false,
          terminalSaved: false,
          providerCalled: false,
        });

        // 2. Same modelId & provider, but different connectionId ('conn-approved' vs 'conn-other').
        const connectionMismatch = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-mismatch-conn',
          prompt: 'Do not save on connection mismatch',
          editorSession,
          engineClient: engine.client,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: {
            provider: 'openai-compatible',
            modelId: 'local-fixture',
            connectionId: 'conn-approved',
          },
          activeConnectionRoute: {
            connectionId: 'conn-other',
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          acpSelection: null,
        });
        expect(connectionMismatch).toMatchObject({
          ok: false,
          reason: 'turn-refused',
          code: 'MODEL_MISMATCH',
          userSaved: false,
          terminalSaved: false,
          providerCalled: false,
        });

        // Zero provider calls, zero native commits, zero saved rows, zero consumed receipts!
        expect(engine.captured).toHaveLength(0);
        expect(sqlite.commitLog).toHaveLength(0);
        const stored = sqlite.readStored()!;
        expect(stored.receiptCapacity.used).toBe(1);
        expect(
          stored.record.sessions.find((s) => s.id === 'session-route-pin')?.conversation.messages,
        ).toHaveLength(0);
        coordinator.dispose();
      } finally {
        sqlite.close();
      }
    });

    it('runs remote ACP exact & history turns with zero provider engine, atomic Stage 1/2 CAS persistence, drift refusal, cancel drain, and autoResubmitBlocked on ambiguous failure', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const writer = fakeWriter(80);
      const base = createJoyCodeSessionProject(
        project.id,
        'session-acp',
        '2026-12-21T00:00:00.000Z',
      );
      const seeded = updateJoyCodeSessionDraft(
        updateJoyCodeSessionConversation(
          base,
          addJoyCodeConversationMessage(
            addJoyCodeConversationMessage(base.sessions[0]!.conversation, {
              id: 'seed-u1',
              role: 'user',
              body: 'Our project fact is cedar-42.',
              createdAt: '2026-12-21T00:00:01.000Z',
            }),
            {
              id: 'seed-a1',
              role: 'assistant',
              body: 'Remembered cedar-42.',
              createdAt: '2026-12-21T00:00:02.000Z',
            },
          ),
        ),
        'Desktop unsent draft untouched',
      );
      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-acp',
        initialRecord: seeded,
      });

      let liveAcpSelection: {
        readonly agentId: string;
        readonly modelOptionId?: string;
        readonly reasoningEffort?: string;
      } | null = {
        agentId: 'qwen',
        modelOptionId: 'qwen3.8-flash',
      };

      const exactRoute: ApprovedAcpConversationRoute = {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        configGeneration: 1,
        bindingRefId: 'bindref-exact-1',
        bindingRevision: 1,
        continuationMode: 'exact',
        policy: 'replies-only',
      };
      const historyRoute: ApprovedAcpConversationRoute = {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        configGeneration: 1,
        continuationMode: 'history',
        policy: 'replies-only',
      };
      const auth = {
        requestId: 'req-acp-coord-1',
        editorGeneration: 1,
        grantGeneration: 1,
        grantId: 'grant-acp-1',
        bindingId: 'bind-acp-1',
        catalogProjectId: 'catalog-acp',
        timelineProjectId: project.id,
        conversationId: 'session-acp',
      };

      const capturedExecutes: Parameters<RemoteAcpTurnBroker['execute']>[0][] = [];
      const broker: RemoteAcpTurnBroker = {
        execute: vi.fn<RemoteAcpTurnBroker['execute']>(async (req) => {
          capturedExecutes.push(req);
          return {
            ok: true,
            text:
              req.historyContextText !== undefined
                ? 'History reply: cedar-42'
                : 'Exact reply: cedar-42',
            kindDetail: 'answer',
            continuationMode: req.historyContextText !== undefined ? 'history' : 'exact',
            bindingRefId: 'bindref-exact-1',
            bindingRevision: 2,
            usageKind: 'unknown',
          };
        }),
        cancel: vi.fn(async () => ({ cancelled: true })),
      };

      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-acp',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        const scope = coordinator.getVerifiedScope('session-acp')!;

        // 1. Pre-flight ACP model drift refuses BEFORE Stage 1 (0 broker calls, 0 receipts burned)
        liveAcpSelection = { agentId: 'qwen', modelOptionId: 'qwen4-max' };
        const drifted = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-acp-drift',
          prompt: 'Should refuse before Stage 1',
          editorSession,
          engineClient: undefined,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: exactRoute,
          getAcpSelection: () => liveAcpSelection,
          acpBroker: broker,
          acpAuthorization: auth,
        });
        expect(drifted).toMatchObject({
          ok: false,
          reason: 'turn-refused',
          code: 'MODEL_MISMATCH',
          userSaved: false,
          terminalSaved: false,
          providerCalled: false,
        });
        expect(capturedExecutes).toHaveLength(0);
        expect(sqlite.commitLog).toHaveLength(0);

        // 2. Exact ACP turn succeeds with ZERO engineClient, preserving Stage 1 -> dispatch-started -> Stage 2 and draft
        liveAcpSelection = { agentId: 'qwen', modelOptionId: 'qwen3.8-flash' };
        const stages: string[] = [];
        const exactOutcome = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-acp-coord-1',
          prompt: 'Recall fact via exact',
          editorSession,
          engineClient: undefined,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: exactRoute,
          getAcpSelection: () => liveAcpSelection,
          acpBroker: broker,
          acpAuthorization: auth,
          onStage: (s) => stages.push(s.stage),
        });
        expect(exactOutcome.ok).toBe(true);
        expect(stages).toEqual(['user-saved', 'dispatch-started', 'reply-saved']);
        expect(capturedExecutes).toHaveLength(1);
        expect(capturedExecutes[0]!.historyContextText).toBeUndefined();
        expect(coordinator.getSnapshot().activeDraft).toBe('Desktop unsent draft untouched');

        // 3. History ACP turn includes screened prior turns and omits unsent draft
        const historyOutcome = await coordinator.runRemoteTextTurn({
          scope: coordinator.getVerifiedScope('session-acp')!,
          requestId: 'req-acp-coord-2',
          prompt: 'Recall fact via history',
          editorSession,
          engineClient: undefined,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: historyRoute,
          getAcpSelection: () => liveAcpSelection,
          acpBroker: broker,
          acpAuthorization: { ...auth, requestId: 'req-acp-coord-2' },
        });
        expect(historyOutcome.ok).toBe(true);
        expect(capturedExecutes).toHaveLength(2);
        expect(capturedExecutes[1]!.historyContextText).toContain('Our project fact is cedar-42.');
        expect(capturedExecutes[1]!.historyContextText).not.toContain('Desktop unsent draft');

        // 4. Ambiguous broker failure after dispatch marks autoResubmitBlocked: true
        const crashBroker: RemoteAcpTurnBroker = {
          execute: vi.fn<RemoteAcpTurnBroker['execute']>(async () => ({
            ok: false,
            code: 'INTERNAL_ERROR',
            message: 'Child exited after upstream dispatch.',
            dispatchStarted: true,
          })),
          cancel: vi.fn(async () => ({ cancelled: false })),
        };
        const crashOutcome = await coordinator.runRemoteTextTurn({
          scope: coordinator.getVerifiedScope('session-acp')!,
          requestId: 'req-acp-crash',
          prompt: 'Ambiguous failure test',
          editorSession,
          engineClient: undefined,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: exactRoute,
          getAcpSelection: () => liveAcpSelection,
          acpBroker: crashBroker,
          acpAuthorization: { ...auth, requestId: 'req-acp-crash' },
        });
        expect(crashOutcome).toMatchObject({
          ok: false,
          reason: 'turn-failed',
          userSaved: true,
          terminalSaved: true,
          providerCalled: true,
          autoResubmitBlocked: true,
        });

        coordinator.dispose();
      } finally {
        sqlite.close();
      }
    });

    it('BUG-P11-JC-14: recovers cleanly from burst stale-project and transient STORAGE_UNAVAILABLE during concurrent joy_edit commits without showing a conflict banner', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const writer = fakeWriter(60);
      const seeded = createJoyCodeSessionProject(
        project.id,
        'session-jc14',
        '2026-12-24T00:00:00.000Z',
      );
      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-jc14',
        initialRecord: seeded,
      });

      let stage2Intercepts = 0;
      let autoCommitIntercepts = 0;
      let commitsTotal = 0;
      sqlite.setCommitInterceptor(async (_request, perform) => {
        commitsTotal += 1;
        // Commit #1 = Stage 1 user row -> allow cleanly.
        if (commitsTotal === 1) return perform();
        // Stage 2 terminal save: simulate 2 consecutive stale-project responses from concurrent joy_edit.
        if (stage2Intercepts < 2) {
          stage2Intercepts += 1;
          return {
            schemaVersion: 1,
            status: 'stale-project',
            currentProjectRevision: `proj-rev-live-${stage2Intercepts}`,
          };
        }
        // Subsequent auto-commit: simulate 1 stale-project + 1 transient STORAGE_UNAVAILABLE.
        if (commitsTotal >= 5 && autoCommitIntercepts === 0) {
          autoCommitIntercepts += 1;
          return {
            schemaVersion: 1,
            status: 'stale-project',
            currentProjectRevision: 'proj-rev-live-3',
          };
        }
        if (commitsTotal >= 6 && autoCommitIntercepts === 1) {
          autoCommitIntercepts += 1;
          return { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' };
        }
        return perform();
      });

      const engine = createFakeEngineClient({
        replyText: 'Saved after concurrent joy_edit commits.',
      });
      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-jc14',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        const scope = coordinator.getVerifiedScope('session-jc14')!;
        const outcome = await coordinator.runRemoteTextTurn({
          scope,
          requestId: 'req-jc14',
          prompt: 'Run concurrent edits',
          editorSession,
          engineClient: engine.client,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: {
            provider: 'openai-compatible',
            profileId: 'profile-local',
            modelId: 'local-fixture',
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          activeConnectionRoute: {
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            baseUrl: 'http://127.0.0.1:8080/v1',
          },
          acpSelection: null,
        });
        expect(outcome.ok).toBe(true);
        expect(stage2Intercepts).toBe(2);
        expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(false);
        expect(coordinator.getSnapshot().persistenceNotice).toBeUndefined();

        const leaseRes = coordinator.beginTurn(scope, 'desktop', 'req-post-turn-append');
        expect(leaseRes.ok).toBe(true);
        if (leaseRes.ok) {
          const appended = coordinator.append(leaseRes.lease, {
            role: 'assistant',
            body: 'Post-turn status saved cleanly',
          });
          expect(appended.ok).toBe(true);
          if (appended.ok) {
            const commitRes = await appended.committed;
            expect(commitRes.ok).toBe(true);
          }
          coordinator.finish(leaseRes.lease, 'completed');
        }
        expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(false);
        expect(coordinator.getSnapshot().persistenceNotice).toBeUndefined();
        coordinator.dispose();
      } finally {
        sqlite.close();
      }
    });

    it('BUG-P11-JC-17: Reload session clears nativeWritesBlocked deadlock immediately without failing re-commit and unblocks New session and Send message', async () => {
      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const writer = fakeWriter(61);
      const seeded = createJoyCodeSessionProject(
        project.id,
        'session-jc17',
        '2026-12-24T00:00:00.000Z',
      );
      const sqlite = createRealSqliteNativeFixture({
        browserProjectId: project.id,
        catalogProjectId: 'catalog-jc17',
        initialRecord: seeded,
      });

      let blockCommits = true;
      sqlite.setCommitInterceptor(async (_request, perform) => {
        if (blockCommits) {
          return {
            schemaVersion: 1,
            status: 'stale',
            currentIndexRevision: 'competing-writer-rev',
          };
        }
        return perform();
      });

      try {
        const coordinator = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'catalog-jc17',
          storage,
          writer,
          nativeProjectSessionHostFactory: async () => sqlite.host,
        });
        await coordinator.waitForNativeReady();
        const scope = coordinator.getVerifiedScope('session-jc17')!;

        // Trigger a genuine competing-writer save conflict with unsaved local message.
        const leaseRes = coordinator.beginTurn(scope, 'desktop', 'req-jc17-conflict');
        expect(leaseRes.ok).toBe(true);
        if (leaseRes.ok) {
          const appended = coordinator.append(leaseRes.lease, {
            role: 'assistant',
            body: 'Unsaved reply during conflict',
          });
          if (appended.ok) {
            const res = await appended.committed;
            expect(res.ok).toBe(false);
          }
          coordinator.finish(leaseRes.lease, 'completed');
        }
        expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(true);

        // Even while commits are still failing, clicking Reload session MUST accept the
        // authoritative native snapshot and clear the deadlock instead of re-blocking!
        const reloaded = await coordinator.reloadNativeSessions();
        expect(reloaded.ok).toBe(true);
        expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(false);
        expect(coordinator.getSnapshot().persistenceNotice).toBeUndefined();

        // Once commits succeed again, New session and Retry save both work cleanly.
        blockCommits = false;
        const freshScope = coordinator.getVerifiedScope()!;
        const created = await coordinator.createSession(freshScope, 'desktop');
        expect(created.ok).toBe(true);
        expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(false);

        const retried = await coordinator.retryNativeSync();
        expect(retried.ok).toBe(true);
        expect(coordinator.getSnapshot().nativeWritesBlocked).toBe(false);
        coordinator.dispose();
      } finally {
        sqlite.close();
      }
    });
  });
});
