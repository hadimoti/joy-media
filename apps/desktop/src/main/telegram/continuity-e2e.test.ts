import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type { JoyCodeProjectSessionContract } from '@joy-media/project-persistence';
import {
  createFolderProject,
  SqliteJoyCodeSessionStore,
} from '@joy-media/project-persistence/desktop';
import { joyCodeProjectSessionHandlers } from '../../store/joy-code-session-ipc.js';
import { LocalDatabase } from '../../store/local-database.js';
import { createProjectFolderWorkerRuntime } from '../../store/project-folder-worker.js';
import { SqliteTelegramStateStore } from '../../store/telegram-state.js';
import {
  createElectronSecretStore,
  type SafeStorageLike,
} from '../secrets/electron-secret-store.js';
import type { TelegramHttpResponse, TelegramHttpTransport } from './bot-client.js';
import { createTelegramGateway, type TelegramSafeStorageLike } from './gateway.js';

const NOW = '2026-12-21T01:00:00.000Z';
const SYNTHETIC_TOKEN = '555444333:AAFakeRealPersistenceToken_0123456789abcdef';

function jsonRes(body: unknown, status = 200): TelegramHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function makeFakeSafeStorage(): TelegramSafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi-stub',
    encryptString: (plainText) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted) => encrypted.toString('utf8').replace(/^enc:/, ''),
  };
}

function makeSeedContract(projectId: string): JoyCodeProjectSessionContract {
  return {
    schemaVersion: 3,
    projectId,
    revision: 1,
    activeSessionId: 'session-a',
    sessions: [
      {
        id: 'session-a',
        title: 'Rough cut',
        createdAt: NOW,
        updatedAt: NOW,
        draft: 'Keep the title subtle...',
        conversation: {
          version: 1,
          id: 'session-a',
          status: 'completed',
          updatedAt: NOW,
          messages: [
            {
              id: 'msg-desk-u1',
              role: 'user',
              body: 'Our opener is the blue door',
              createdAt: NOW,
            },
            {
              id: 'msg-desk-a1',
              role: 'assistant',
              body: 'Noted the blue door opener.',
              createdAt: NOW,
            },
          ],
        },
      },
      {
        id: 'session-b',
        title: 'Rough cut',
        createdAt: NOW,
        updatedAt: NOW,
        draft: 'Unshared same-title draft',
        conversation: {
          version: 1,
          id: 'session-b',
          status: 'completed',
          updatedAt: NOW,
          messages: [
            {
              id: 'msg-desk-b-u1',
              role: 'user',
              body: 'UNSHARED_SAME_TITLE_SECRET_7744',
              createdAt: NOW,
            },
            {
              id: 'msg-desk-b-a1',
              role: 'assistant',
              body: 'Private note for session B only.',
              createdAt: NOW,
            },
          ],
        },
      },
    ],
    events: [],
  };
}

interface RealPersistenceDriver {
  readonly projectId: string;
  readonly projectRevision: string;
  readonly read: () => Promise<{
    readonly status: string;
    readonly indexRevision?: string;
    readonly record?: JoyCodeProjectSessionContract;
  }>;
  readonly commit: (input: {
    readonly expectedIndexRevision: string | null;
    readonly indexRevision: string;
    readonly operationId: string;
    readonly record: JoyCodeProjectSessionContract;
  }) => Promise<{ readonly status: string; readonly indexRevision?: string }>;
  readonly reopenAndRead: () => Promise<{
    readonly status: string;
    readonly indexRevision?: string;
    readonly record?: JoyCodeProjectSessionContract;
  }>;
  readonly cleanup: () => Promise<void>;
}

async function createRealCatalogPersistence(dir: string): Promise<RealPersistenceDriver> {
  const dbPath = path.join(dir, 'catalog.sqlite');
  const projectId = 'catalog-real-p1';
  const projectRevision = 'catalog-head-1';
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
  db.prepare('INSERT INTO project_heads VALUES (?, ?)').run(projectId, projectRevision);
  const store = new SqliteJoyCodeSessionStore(db);

  const readFromStore = (targetStore: SqliteJoyCodeSessionStore) => {
    const res = joyCodeProjectSessionHandlers.read(targetStore, {
      schemaVersion: 1,
      projectId,
      expectedProjectRevision: projectRevision,
    });
    if (!res.ok) throw new Error(JSON.stringify(res));
    return res.data as {
      status: string;
      indexRevision?: string;
      record?: JoyCodeProjectSessionContract;
    };
  };

  return {
    projectId,
    projectRevision,
    read: async () => readFromStore(store),
    commit: async (input) => {
      const res = joyCodeProjectSessionHandlers.commit(store, {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
        expectedIndexRevision: input.expectedIndexRevision,
        indexRevision: input.indexRevision,
        operationId: input.operationId,
        record: input.record,
      });
      if (!res.ok) throw new Error(JSON.stringify(res));
      return res.data as { status: string; indexRevision?: string };
    },
    reopenAndRead: async () => {
      const reopenedDb = new DatabaseSync(dbPath);
      try {
        return readFromStore(new SqliteJoyCodeSessionStore(reopenedDb));
      } finally {
        reopenedDb.close();
      }
    },
    cleanup: async () => {
      db.close();
    },
  };
}

async function createRealFolderPersistence(dir: string): Promise<RealPersistenceDriver> {
  const catalogPath = path.join(dir, 'catalog.sqlite');
  const projectsRoot = path.join(dir, 'projects');
  fs.mkdirSync(projectsRoot, { recursive: true });
  const projectId = 'folder-real-p1';
  const empty = createEmptyEditorProject({
    projectId,
    title: 'Real .joyproj Continuity',
    now: NOW,
    width: 320,
    height: 180,
    fps: 30,
  });
  const created = await createFolderProject({
    catalogPath,
    projectsRoot,
    title: 'Real .joyproj Continuity',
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
  const projectRevision = created.value.revision;

  let seq = 0;
  let runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });

  const callWorker = async (
    targetRuntime: ReturnType<typeof createProjectFolderWorkerRuntime>,
    action: 'read' | 'commit',
    request: Record<string, unknown>,
  ) => {
    const response = await targetRuntime.dispatch({
      version: 1,
      requestId: `folder-e2e-${++seq}`,
      projectId,
      operation: 'joy-code.project-session',
      payload: { action, request },
    });
    if (!response?.ok) throw new Error(`Folder worker failed: ${JSON.stringify(response)}`);
    const wrapped = response.value as {
      kind: 'bound' | 'unbound';
      value?: { ok: boolean; data: unknown };
    };
    if (wrapped.kind !== 'bound' || !wrapped.value?.ok) {
      throw new Error(`Unexpected folder worker envelope: ${JSON.stringify(wrapped)}`);
    }
    return wrapped.value.data as {
      status: string;
      indexRevision?: string;
      record?: JoyCodeProjectSessionContract;
    };
  };

  const shutdownWorker = async (
    targetRuntime: ReturnType<typeof createProjectFolderWorkerRuntime>,
  ) => {
    await targetRuntime.dispatch({
      version: 1,
      requestId: `folder-e2e-${++seq}`,
      projectId,
      operation: 'shutdown',
      payload: {},
    });
  };

  return {
    projectId,
    projectRevision,
    read: async () =>
      callWorker(runtime, 'read', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
      }),
    commit: async (input) =>
      callWorker(runtime, 'commit', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
        expectedIndexRevision: input.expectedIndexRevision,
        indexRevision: input.indexRevision,
        operationId: input.operationId,
        record: input.record,
      }),
    reopenAndRead: async () => {
      await shutdownWorker(runtime);
      runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
      return callWorker(runtime, 'read', {
        schemaVersion: 1,
        projectId,
        expectedProjectRevision: projectRevision,
      });
    },
    cleanup: async () => {
      await shutdownWorker(runtime);
    },
  };
}

describe('Real SQLite catalog and .joyproj Telegram continuity end-to-end', () => {
  it.each(['catalog', 'folder'] as const)(
    'runs full desktop -> Telegram -> reopened %s SQLite persistence continuity and clean disconnect rollback',
    async (mode) => {
      const tempDir = fs.mkdtempSync(path.join(tmpdir(), `joy-tg-real-${mode}-`));
      const driver =
        mode === 'catalog'
          ? await createRealCatalogPersistence(tempDir)
          : await createRealFolderPersistence(tempDir);

      const gatewayDbPath = path.join(tempDir, 'desktop-gateway.sqlite');
      const localDb = new LocalDatabase({ filePath: gatewayDbPath });
      const stateDb = new DatabaseSync(path.join(tempDir, 'telegram-state.sqlite'));
      let nowMs = 1_734_740_000_000;
      const stateStore = new SqliteTelegramStateStore(stateDb, {
        now: () => new Date(nowMs).toISOString(),
        nowMs: () => nowMs,
      });
      const safeStorage = makeFakeSafeStorage();
      const secretStore = createElectronSecretStore(localDb, safeStorage as SafeStorageLike);

      const sentMessages: Array<{
        messageId: number;
        chatId: string;
        text: string;
        replyMarkup?: unknown;
      }> = [];
      let sentMsgId = 100;
      const statusEvents: Array<{ pairing: { challenge: { status: string } } }> = [];

      const transport: TelegramHttpTransport = vi.fn(async (req) => {
        const body = JSON.parse(req.body) as Record<string, unknown>;
        if (req.url.endsWith('/getMe')) {
          return jsonRes({
            ok: true,
            result: {
              id: 555444333,
              is_bot: true,
              first_name: 'JoyRealBot',
              username: 'joy_real_bot',
            },
          });
        }
        if (req.url.endsWith('/getWebhookInfo')) {
          return jsonRes({
            ok: true,
            result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
          });
        }
        if (req.url.endsWith('/getUpdates')) {
          return await new Promise<TelegramHttpResponse>((_, reject) => {
            req.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        if (req.url.endsWith('/sendMessage')) {
          const messageId = ++sentMsgId;
          sentMessages.push({
            messageId,
            chatId: String(body['chat_id']),
            text: String(body['text']),
            replyMarkup: body['reply_markup'],
          });
          return jsonRes({
            ok: true,
            result: {
              message_id: messageId,
              date: Math.floor(nowMs / 1000),
              chat: { id: Number(body['chat_id']), type: 'private' },
            },
          });
        }
        if (req.url.endsWith('/answerCallbackQuery')) {
          return jsonRes({ ok: true, result: true });
        }
        return jsonRes({ ok: false, error_code: 404, description: 'unexpected method' }, 404);
      });

      const gateway = createTelegramGateway({
        profileId: 'default',
        stateStore,
        secretStore,
        safeStorage,
        transport,
        onStatusChange: (status) => statusEvents.push(status),
        nowMs: () => nowMs,
        sleep: async () => undefined,
        initialLocalOnly: false,
      });

      const projectKey = {
        catalogProjectId: driver.projectId,
        timelineProjectId: `tl-${driver.projectId}`,
      };

      try {
        // 1. Persist initial desktop project record with two same-title sessions (A and unshared B)
        const seeded = await driver.commit({
          expectedIndexRevision: null,
          indexRevision: 'idx-1',
          operationId: 'op-seed-1',
          record: makeSeedContract(driver.projectId),
        });
        expect(seeded.status).toBe('committed');

        // 2. Connect bot, pair via /start (verifying R3 status push), and confirm on desktop
        expect((await gateway.connectBot({ token: SYNTHETIC_TOKEN })).ok).toBe(true);
        const challenge = gateway.beginPairing();
        if (!challenge.ok) throw new Error(challenge.message);

        await gateway.processUpdateForTesting({
          update_id: 1,
          message: {
            message_id: 1,
            date: Math.floor(nowMs / 1000),
            chat: { id: '4242', type: 'private' },
            from: { id: '4242', is_bot: false, first_name: 'Hadi', username: 'hadi_owner' },
            text: `/start ${challenge.startToken}`,
          },
        });
        expect(
          statusEvents.some((s) => s.pairing.challenge.status === 'awaiting-confirmation'),
        ).toBe(true);
        expect(
          gateway.confirmPairing({
            challengeId: challenge.challengeId,
            confirmationCode: challenge.confirmationCode,
          }).ok,
        ).toBe(true);

        // 3. Share ONLY session A (leaving same-title session B unshared)
        const grantRecord = gateway.shareSession({
          grantId: `grant-real-${mode}-1`,
          catalogProjectId: projectKey.catalogProjectId,
          timelineProjectId: projectKey.timelineProjectId,
          sessionId: 'session-a',
          alias: 'Rough cut',
          approvedRoute: {
            profileId: 'profile-1',
            connectionId: 'profile-1',
            provider: 'openai-compatible',
            modelId: 'gpt-test',
            modelLabel: 'gpt-test',
          },
        });
        expect(grantRecord.grantId).toBe(`grant-real-${mode}-1`);

        // 4. Register editor bridge wired to REAL catalog/folder persistence & capture model calls
        const capturedModelInputs: string[] = [];
        const sender = {
          windowId: 10,
          frameId: 1,
          origin: 'joy-media-app://renderer',
          isMainFrame: true,
        };
        gateway.registerEditor({
          ...sender,
          sendRequest: (req) => {
            if (req.intent.kind === 'list') {
              const active = gateway.listSessionGrants(projectKey);
              gateway.receiveEditorOutcome(sender, {
                version: 1,
                requestId: req.requestId,
                editorGeneration: req.editorGeneration,
                kind: 'session-list',
                sessions: active.map((g) => ({
                  grantId: g.grantId,
                  alias: g.alias,
                  modelLabel: g.approvedRoute.modelLabel,
                })),
              });
              return;
            }
            if (req.intent.kind === 'select') {
              const targetGrantId = req.intent.grantId;
              const grant = gateway
                .listSessionGrants(projectKey)
                .find((g) => g.grantId === targetGrantId);
              if (!grant) {
                gateway.receiveEditorOutcome(sender, {
                  version: 1,
                  requestId: req.requestId,
                  editorGeneration: req.editorGeneration,
                  kind: 'refused',
                  code: 'GRANT_NOT_FOUND',
                  message: 'Grant not found.',
                });
                return;
              }
              gateway.receiveEditorOutcome(sender, {
                version: 1,
                requestId: req.requestId,
                editorGeneration: req.editorGeneration,
                kind: 'selected',
                bindingId: `bind-${grant.grantId}`,
                grantId: grant.grantId,
                alias: grant.alias,
                modelLabel: grant.approvedRoute.modelLabel,
              });
              return;
            }
            if (req.intent.kind === 'prompt') {
              const promptText = req.intent.text;
              const bindingId = req.intent.bindingId;
              gateway.receiveEditorOutcome(sender, {
                version: 1,
                requestId: req.requestId,
                editorGeneration: req.editorGeneration,
                kind: 'prompt-accepted',
                bindingId,
                runId: 'run-real-1',
                epoch: 1,
                userMessageId: 'msg-phone-u1',
                assistantMessageId: 'msg-phone-a1',
                stage: 'dispatch-started',
              });
              void (async () => {
                const loaded = await driver.read();
                if (loaded.status !== 'ready' || !loaded.record || !loaded.indexRevision) {
                  throw new Error('Expected persisted project record');
                }
                const targetSession = loaded.record.sessions.find((s) => s.id === 'session-a');
                if (!targetSession) throw new Error('Missing shared session-a');

                // Stage 1: commit user prompt through real SQLite / .joyproj worker
                const stage1Messages = [
                  ...targetSession.conversation.messages,
                  {
                    id: 'msg-phone-u1',
                    role: 'user' as const,
                    body: promptText,
                    createdAt: '2026-12-21T01:05:00.000Z',
                  },
                ];
                const stage1Record: JoyCodeProjectSessionContract = {
                  ...loaded.record,
                  revision: loaded.record.revision + 1,
                  sessions: loaded.record.sessions.map((s) =>
                    s.id === 'session-a'
                      ? {
                          ...s,
                          updatedAt: '2026-12-21T01:05:00.000Z',
                          conversation: {
                            ...s.conversation,
                            status: 'planning' as const,
                            updatedAt: '2026-12-21T01:05:00.000Z',
                            messages: stage1Messages,
                          },
                        }
                      : s,
                  ),
                };
                const c1 = await driver.commit({
                  expectedIndexRevision: loaded.indexRevision,
                  indexRevision: 'idx-2',
                  operationId: 'op-phone-stage1',
                  record: stage1Record,
                });
                expect(c1.status).toBe('committed');

                // Model double inspects ONLY shared session A's committed messages (no draft, no session B)
                const contextPayload = JSON.stringify(stage1Messages);
                capturedModelInputs.push(contextPayload);
                const replyText = 'Cut the blue door opener to six seconds.';

                // Stage 2: commit assistant reply through real SQLite / .joyproj worker
                const stage2Record: JoyCodeProjectSessionContract = {
                  ...stage1Record,
                  revision: stage1Record.revision + 1,
                  sessions: stage1Record.sessions.map((s) =>
                    s.id === 'session-a'
                      ? {
                          ...s,
                          updatedAt: '2026-12-21T01:06:00.000Z',
                          conversation: {
                            ...s.conversation,
                            status: 'completed',
                            updatedAt: '2026-12-21T01:06:00.000Z',
                            messages: [
                              ...stage1Messages,
                              {
                                id: 'msg-phone-a1',
                                role: 'assistant' as const,
                                body: replyText,
                                createdAt: '2026-12-21T01:06:00.000Z',
                              },
                            ],
                          },
                        }
                      : s,
                  ),
                };
                const c2 = await driver.commit({
                  expectedIndexRevision: 'idx-2',
                  indexRevision: 'idx-3',
                  operationId: 'op-phone-stage2',
                  record: stage2Record,
                });
                expect(c2.status).toBe('committed');

                gateway.receiveEditorOutcome(sender, {
                  version: 1,
                  requestId: req.requestId,
                  editorGeneration: req.editorGeneration,
                  kind: 'prompt-completed',
                  bindingId,
                  runId: 'run-real-1',
                  messageId: 'msg-phone-a1',
                  text: replyText,
                  kindDetail: 'answer',
                });
              })();
            }
          },
        });

        // 5. Phone lists sessions, clicks opaque button for session A, sends prompt
        await gateway.processUpdateForTesting({
          update_id: 2,
          message: {
            message_id: 2,
            date: Math.floor(nowMs / 1000),
            chat: { id: '4242', type: 'private' },
            from: { id: '4242', is_bot: false, first_name: 'Hadi' },
            text: '/sessions',
          },
        });
        const listMsg = sentMessages.at(-1);
        const keyboard = (
          listMsg?.replyMarkup as {
            inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
          }
        )?.inline_keyboard;
        expect(keyboard).toHaveLength(1);
        expect(keyboard?.[0]?.[0]?.text).toBe('Rough cut · gpt-test');
        const callbackData = keyboard?.[0]?.[0]?.callback_data ?? '';
        expect(callbackData).toBeTruthy();

        await gateway.processUpdateForTesting({
          update_id: 3,
          callback_query: {
            id: 'cbq-real-1',
            from: { id: '4242', is_bot: false, first_name: 'Hadi' },
            message: {
              message_id: listMsg?.messageId ?? 101,
              date: Math.floor(nowMs / 1000),
              chat: { id: '4242', type: 'private' },
              from: { id: '555444333', is_bot: true, first_name: 'JoyRealBot' },
              text: listMsg?.text ?? 'Choose',
            },
            data: callbackData,
          },
        });

        nowMs += 2_000;
        await gateway.processUpdateForTesting({
          update_id: 4,
          message: {
            message_id: 4,
            date: Math.floor(nowMs / 1000),
            chat: { id: '4242', type: 'private' },
            from: { id: '4242', is_bot: false, first_name: 'Hadi' },
            text: 'Shorten that opener.',
          },
        });

        await vi.waitFor(() =>
          expect(
            sentMessages.some((m) => m.text === 'Cut the blue door opener to six seconds.'),
          ).toBe(true),
        );

        // 6. Verify single model dispatch, blue door present, ZERO leak of unshared same-title B or draft or token
        expect(capturedModelInputs).toHaveLength(1);
        expect(capturedModelInputs[0]).toContain('Our opener is the blue door');
        expect(capturedModelInputs[0]).not.toContain('UNSHARED_SAME_TITLE_SECRET_7744');
        expect(capturedModelInputs[0]).not.toContain('Keep the title subtle');
        for (const msg of sentMessages) {
          expect(msg.text).not.toContain(SYNTHETIC_TOKEN);
          expect(msg.text).not.toContain('UNSHARED_SAME_TITLE_SECRET_7744');
        }

        // 7. Reopen persistence directly from disk (catalog SQLite or .joyproj folder worker) and verify continuity
        const reopened = await driver.reopenAndRead();
        expect(reopened.status).toBe('ready');
        const reopenedA = reopened.record?.sessions.find((s) => s.id === 'session-a');
        expect(reopenedA?.draft).toBe('Keep the title subtle...');
        expect(reopenedA?.conversation.messages.map((m) => m.body)).toEqual([
          'Our opener is the blue door',
          'Noted the blue door opener.',
          'Shorten that opener.',
          'Cut the blue door opener to six seconds.',
        ]);

        // 8. Disconnect Telegram: zero poller, zero secret, zero grants, zero callbacks; desktop history intact
        await gateway.disconnect();
        const postDisconnect = gateway.getStatus();
        expect(postDisconnect.enabled).toBe(false);
        expect(postDisconnect.polling).toBe(false);
        expect(postDisconnect.activeGrantCount).toBe(0);
        expect(gateway.listSessionGrants(projectKey)).toEqual([]);
        expect(stateStore.getBotConfig('default')?.enabled).toBe(false);
        expect(stateStore.getActivePairing('default', '555444333')).toBeUndefined();

        const afterDisconnect = await driver.reopenAndRead();
        expect(afterDisconnect.status).toBe('ready');
        expect(
          afterDisconnect.record?.sessions.find((s) => s.id === 'session-a')?.conversation.messages,
        ).toHaveLength(4);
      } finally {
        await gateway.shutdown();
        stateDb.close();
        localDb.close();
        await driver.cleanup();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});
