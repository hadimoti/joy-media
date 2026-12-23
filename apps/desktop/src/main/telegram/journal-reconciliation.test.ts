import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../../store/local-database.js';
import { reconcileJournalWithProjectStore, type InspectProjectSessionFn } from './recovery.js';
import { createTelegramGateway } from './gateway.js';
import { createElectronSecretStore } from '../secrets/electron-secret-store.js';
import type { TelegramHttpTransport } from './bot-client.js';
import type { ChannelRequest } from './types.js';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('Phase 1 Finding 4: durable journal & project-store reconciliation', () => {
  const dirs: string[] = [];
  const dbs: LocalDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()?.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function setupStore() {
    const dir = mkdtempSync(join(tmpdir(), 'joy-journal-reconcile-'));
    dirs.push(dir);
    const db = new LocalDatabase({ filePath: join(dir, 'local.sqlite3') });
    dbs.push(db);
    const store = db.telegramState;
    store.saveBotConfig({
      profileId: 'prof-1',
      enabled: true,
      paused: false,
      botId: '123456',
      botUsername: 'joymedia_test_bot',
      botFirstName: 'JoyTest',
      secretHandleId: 'joy.telegram.bot.prof-1',
      tokenFingerprint: 'sha256:test',
    });
    store.savePairing({
      profileId: 'prof-1',
      botId: '123456',
      chatId: '999001',
      senderId: '999001',
      senderLabel: '@tester',
    });
    const grant = store.saveSessionGrant({
      grantId: 'grant-1',
      profileId: 'prof-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      alias: 'Alpha',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        configGeneration: 1,
        continuationMode: 'history',
        policy: 'replies-only',
      },
    });
    return { dir, db, store, grant };
  }

  it('reconciles the exact preserved pilot 851415917 failure shape (saved user+assistant rows after interrupted dispatch)', async () => {
    const { store, grant } = setupStore();

    // Reproduce exact pre-fix state of update 851415917:
    // prompt was claimed, user-saved, dispatch-started, then /detach or crash happened before reply-saved/delivery.
    store.claimUpdate({
      botId: '123456',
      updateId: 851415917,
      requestId: 'req-851415917',
      operationId: 'op-851415917',
      catalogProjectId: grant.catalogProjectId,
      timelineProjectId: grant.timelineProjectId,
      sessionId: grant.sessionId,
      bindingId: 'bind-1',
      grantId: grant.grantId,
    });
    store.updateJournalStage('123456', 851415917, {
      stage: 'dispatch-started',
      userMessageId: 'msg-user-851415917',
      assistantMessageId: 'msg-asst-851415917',
    });

    const persistedAnswer = 'Your codeword is PINE-4021 and it was saved durably.';
    const inspect: InspectProjectSessionFn = async (scope) => {
      if (scope.catalogProjectId !== 'cat-1' || scope.sessionId !== 'sess-1') {
        return { status: 'session-missing' };
      }
      return {
        status: 'found',
        messages: [
          { id: 'msg-user-851415917', role: 'user', body: 'What is my codeword?' },
          { id: 'msg-asst-851415917', role: 'assistant', body: persistedAnswer },
        ],
      };
    };

    // Case A: Grant is still active -> reconciles to `pending-delivery` with exact SHA-256 hash (NOT misleading crash-during-dispatch!)
    const report1 = await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      inspectProjectSession: inspect,
    });
    expect(report1.savedReplyPendingCount).toBe(1);
    const after1 = store.getJournalEntry('123456', 851415917)!;
    expect(after1.stage).toBe('delivery-uncertain');
    expect(after1.reconciliationState).toBe('pending-delivery');
    expect(after1.savedOutcomeKind).toBe('answer');
    expect(after1.savedReplyHash).toBe(sha256(persistedAnswer));

    // Repeated restart must be 100% idempotent.
    const report2 = await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      inspectProjectSession: inspect,
    });
    expect(report2.savedReplyPendingCount).toBe(1);
    expect(store.getJournalEntry('123456', 851415917)?.savedReplyHash).toBe(
      sha256(persistedAnswer),
    );

    // Case B: Once the grant is revoked (as happened after /detach), reconciliation transitions to
    // `saved-answer` (`reconciled-saved-answer-revoked`) and removes it from pending-delivery!
    store.revokeSessionGrant('prof-1', grant.grantId);
    const report3 = await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      inspectProjectSession: inspect,
    });
    expect(report3.savedReplyPendingCount).toBe(0);
    const afterRevoke = store.getJournalEntry('123456', 851415917)!;
    expect(afterRevoke.stage).toBe('interrupted');
    expect(afterRevoke.reconciliationState).toBe('saved-answer');
    expect(afterRevoke.disposition).toBe('reconciled-saved-answer-revoked');
    expect(afterRevoke.savedReplyHash).toBe(sha256(persistedAnswer));
    expect(store.listPendingDeliveryJournalEntries('123456', grant.grantId)).toHaveLength(0);
  });

  it('distinguishes every crash boundary without guessing by timestamp/text and reconciles closed .joyproj folders on reopen', async () => {
    const { store, grant } = setupStore();

    // 1. Crash after claimed (no user row) -> never-started
    store.claimUpdate({
      botId: '123456',
      updateId: 10,
      requestId: 'r10',
      operationId: 'o10',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      grantId: grant.grantId,
    });

    // 2. Crash after user-saved -> never-started
    store.claimUpdate({
      botId: '123456',
      updateId: 11,
      requestId: 'r11',
      operationId: 'o11',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      grantId: grant.grantId,
    });
    store.updateJournalStage('123456', 11, { stage: 'user-saved', userMessageId: 'u11' });

    // 3. Crash during dispatch (user saved, assistant NOT saved, unrelated decoy assistant exists!) -> attempted-unknown
    store.claimUpdate({
      botId: '123456',
      updateId: 12,
      requestId: 'r12',
      operationId: 'o12',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      grantId: grant.grantId,
    });
    store.updateJournalStage('123456', 12, {
      stage: 'dispatch-started',
      userMessageId: 'u12',
      assistantMessageId: 'a12-missing',
    });

    // 4. Crash after Stage 2 saved interruption -> saved-interruption (never pending-delivery!)
    store.claimUpdate({
      botId: '123456',
      updateId: 13,
      requestId: 'r13',
      operationId: 'o13',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      grantId: grant.grantId,
    });
    store.updateJournalStage('123456', 13, {
      stage: 'reply-saved',
      userMessageId: 'u13',
      assistantMessageId: 'a13-interrupted',
      savedOutcomeKind: 'interruption',
    });

    // 5. Crash after Stage 2 saved refusal -> saved-refusal (never pending-delivery!)
    store.claimUpdate({
      botId: '123456',
      updateId: 14,
      requestId: 'r14',
      operationId: 'o14',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      grantId: grant.grantId,
    });
    store.updateJournalStage('123456', 14, {
      stage: 'reply-saved',
      userMessageId: 'u14',
      assistantMessageId: 'a14-refusal',
      savedOutcomeKind: 'refusal',
    });

    // 6. Crash mid-delivery (1 of 2 parts acked) -> delivery-uncertain
    store.claimUpdate({
      botId: '123456',
      updateId: 15,
      requestId: 'r15',
      operationId: 'o15',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      grantId: grant.grantId,
    });
    store.updateJournalStage('123456', 15, {
      stage: 'reply-saved',
      userMessageId: 'u15',
      assistantMessageId: 'a15-partial',
      acknowledgedParts: 1,
      totalParts: 2,
    });

    // 7. Closed .joyproj folder project unavailable at cold startup -> deferred-project-unavailable
    const folderGrant = store.saveSessionGrant({
      grantId: 'grant-folder',
      profileId: 'prof-1',
      catalogProjectId: 'folder-proj-1',
      timelineProjectId: 'tl-folder-1',
      sessionId: 'sess-folder-1',
      alias: 'FolderClip',
      approvedRoute: grant.approvedRoute,
    });
    store.claimUpdate({
      botId: '123456',
      updateId: 16,
      requestId: 'r16',
      operationId: 'o16',
      catalogProjectId: 'folder-proj-1',
      timelineProjectId: 'tl-folder-1',
      sessionId: 'sess-folder-1',
      grantId: folderGrant.grantId,
    });
    store.updateJournalStage('123456', 16, {
      stage: 'dispatch-started',
      userMessageId: 'u16',
      assistantMessageId: 'a16',
    });

    let folderProjectOpen = false;
    const inspect: InspectProjectSessionFn = async ({ catalogProjectId }) => {
      if (catalogProjectId === 'folder-proj-1') {
        if (!folderProjectOpen) return { status: 'unavailable' };
        return {
          status: 'found',
          messages: [
            { id: 'u16', role: 'user', body: 'Folder prompt' },
            { id: 'a16', role: 'assistant', body: 'Folder saved answer' },
          ],
        };
      }
      return {
        status: 'found',
        messages: [
          { id: 'u11', role: 'user', body: 'P11' },
          { id: 'u12', role: 'user', body: 'P12' },
          // Unrelated decoy assistant message ID must NEVER satisfy u12/a12-missing!
          { id: 'a999-decoy', role: 'assistant', body: 'Decoy answer at same time' },
          { id: 'u13', role: 'user', body: 'P13' },
          {
            id: 'a13-interrupted',
            role: 'assistant',
            body: 'JOY run was interrupted before completion.',
          },
          { id: 'u14', role: 'user', body: 'P14' },
          { id: 'a14-refusal', role: 'assistant', body: 'Refused by policy.' },
          { id: 'u15', role: 'user', body: 'P15' },
          { id: 'a15-partial', role: 'assistant', body: 'Long two-part answer' },
        ],
      };
    };

    const r1 = await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      inspectProjectSession: inspect,
    });
    expect(r1.deferredUnavailableCount).toBe(1);
    expect(store.getJournalEntry('123456', 10)?.reconciliationState).toBe('never-started');
    expect(store.getJournalEntry('123456', 11)?.reconciliationState).toBe('never-started');
    expect(store.getJournalEntry('123456', 12)?.reconciliationState).toBe('attempted-unknown');
    expect(store.getJournalEntry('123456', 12)?.autoResubmitBlocked).toBe(true);
    expect(store.getJournalEntry('123456', 12)?.savedReplyHash).toBeUndefined();
    expect(store.getJournalEntry('123456', 13)?.reconciliationState).toBe('saved-interruption');
    expect(store.getJournalEntry('123456', 14)?.reconciliationState).toBe('saved-refusal');
    expect(store.getJournalEntry('123456', 15)?.reconciliationState).toBe('delivery-uncertain');
    expect(store.getJournalEntry('123456', 16)?.reconciliationState).toBe(
      'deferred-project-unavailable',
    );

    // Now the `.joyproj` folder project opens -> deferred reconciliation confirms saved answer!
    folderProjectOpen = true;
    const r2 = await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      inspectProjectSession: inspect,
      projectScope: { catalogProjectId: 'folder-proj-1' },
    });
    expect(r2.savedReplyPendingCount).toBe(1);
    const entry16 = store.getJournalEntry('123456', 16)!;
    expect(entry16.reconciliationState).toBe('pending-delivery');
    expect(entry16.savedReplyHash).toBe(sha256('Folder saved answer'));
  });

  it('records late reply-saved after /detach without delivering to Telegram, and offers Show saved reply via /status only for active grants', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-journal-gateway-'));
    dirs.push(dir);
    const db = new LocalDatabase({ filePath: join(dir, 'local.sqlite3') });
    dbs.push(db);

    const sentMessages: Array<{ readonly text: string; readonly replyMarkup?: unknown }> = [];
    let msgIdSeq = 100;
    const transport: TelegramHttpTransport = async (req) => {
      const method = req.url.split('/').pop() ?? '';
      const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
      if (method === 'getMe') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            result: {
              id: 123456,
              is_bot: true,
              first_name: 'JoyBot',
              username: 'joymedia_test_bot',
            },
          }),
        };
      }
      if (method === 'getWebhookInfo') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
          }),
        };
      }
      if (method === 'getUpdates') {
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: [] }) };
      }
      if (method === 'sendMessage') {
        sentMessages.push({
          text: String(body['text'] ?? ''),
          replyMarkup: body['reply_markup'],
        });
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            ok: true,
            result: {
              message_id: ++msgIdSeq,
              date: Math.floor(Date.now() / 1000),
              chat: { id: Number(body['chat_id']), type: 'private' },
            },
          }),
        };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: true }) };
    };

    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    };
    const secretStore = createElectronSecretStore(db, safeStorage);

    const persistedMessages: Array<{ id: string; role: 'user' | 'assistant'; body: string }> = [
      { id: 'u-recover', role: 'user', body: 'Saved prompt before crash' },
      { id: 'a-recover', role: 'assistant', body: 'EXACT_RECOVERED_ANSWER_99' },
    ];

    let nowSec = Math.floor(Date.now() / 1000);
    const gateway = createTelegramGateway({
      profileId: 'prof-1',
      stateStore: db.telegramState,
      secretStore,
      safeStorage,
      transport,
      nowMs: () => nowSec * 1000,
      inspectProjectSession: async () => ({ status: 'found', messages: persistedMessages }),
    });

    try {
      const connected = await gateway.connectBot({
        token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345',
      });
      expect(connected.ok).toBe(true);
      db.telegramState.savePairing({
        profileId: 'prof-1',
        botId: '123456',
        chatId: '777001',
        senderId: '777001',
        senderLabel: '@owner',
      });
      const grant = gateway.shareSession({
        grantId: 'grant-rec',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        alias: 'Alpha',
        approvedRoute: {
          engineKind: 'acp',
          acpAgentId: 'qwen',
          adapterKind: 'cli-stream-json',
          modelId: 'qwen3.8-flash',
          modelLabel: 'Qwen Code · Qwen3.8-Flash',
          configGeneration: 1,
          continuationMode: 'history',
          policy: 'replies-only',
        },
      });

      const sender = {
        windowId: 1,
        frameId: 1,
        origin: 'http://localhost:5173',
        isMainFrame: true,
      };
      let lastPromptReqId = '';
      const reg = gateway.registerEditor({
        ...sender,
        sendRequest: (req: ChannelRequest) => {
          if (req.intent.kind === 'list') {
            gateway.receiveEditorOutcome(sender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'session-list',
              sessions: [
                { grantId: grant.grantId, alias: 'Alpha', modelLabel: 'Qwen Code · Qwen3.8-Flash' },
              ],
            });
          } else if (req.intent.kind === 'select') {
            gateway.receiveEditorOutcome(sender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'selected',
              bindingId: 'bind-rec',
              grantId: grant.grantId,
              alias: 'Alpha',
              modelLabel: 'Qwen Code · Qwen3.8-Flash',
            });
          } else if (req.intent.kind === 'prompt') {
            lastPromptReqId = req.requestId;
            gateway.receiveEditorOutcome(sender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'prompt-accepted',
              bindingId: 'bind-rec',
              runId: 'run-live',
              epoch: 1,
              userMessageId: 'u-live',
              assistantMessageId: 'a-live',
              stage: 'dispatch-started',
            });
          } else if (req.intent.kind === 'detach') {
            gateway.receiveEditorOutcome(sender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'detached',
              bindingId: 'bind-rec',
            });
          }
          return true;
        },
      });
      expect(reg.ok).toBe(true);
      const editorGen = reg.ok ? reg.editorGeneration : 1;

      // Seed a recovered pending-delivery row for grant-rec BEFORE /status.
      db.telegramState.claimUpdate({
        botId: '123456',
        updateId: 500,
        requestId: 'req-old',
        operationId: 'op-old',
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-1',
        grantId: grant.grantId,
      });
      db.telegramState.updateJournalStage('123456', 500, {
        stage: 'dispatch-started',
        userMessageId: 'u-recover',
        assistantMessageId: 'a-recover',
      });
      await gateway.reconcileProjectJournal({ catalogProjectId: 'cat-1' });
      expect(db.telegramState.getJournalEntry('123456', 500)?.reconciliationState).toBe(
        'pending-delivery',
      );

      // Select session via /sessions + callback
      nowSec += 5;
      await gateway.processUpdateForTesting({
        update_id: 501,
        message: {
          message_id: 1,
          date: nowSec,
          chat: { id: '777001', type: 'private' },
          from: { id: '777001', is_bot: false },
          text: '/sessions',
        },
      });
      const pickerMarkup = sentMessages.at(-1)?.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      };
      const selectToken = pickerMarkup.inline_keyboard[0]![0]!.callback_data;
      const pickerMsgId = msgIdSeq;
      nowSec += 1;
      await gateway.processUpdateForTesting({
        update_id: 502,
        callback_query: {
          id: 'cb-1',
          from: { id: '777001', is_bot: false },
          message: {
            message_id: pickerMsgId,
            date: nowSec,
            chat: { id: '777001', type: 'private' },
          },
          data: selectToken,
        },
      });

      // /status offers authorized Show saved reply button for update 500
      nowSec += 1;
      await gateway.processUpdateForTesting({
        update_id: 503,
        message: {
          message_id: 2,
          date: nowSec,
          chat: { id: '777001', type: 'private' },
          from: { id: '777001', is_bot: false },
          text: '/status',
        },
      });
      const statusMsg = sentMessages.at(-1)!;
      const statusMarkup = statusMsg.replyMarkup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      };
      expect(statusMarkup?.inline_keyboard?.[0]?.[0]?.text).toBe('Show saved reply');
      const showToken = statusMarkup.inline_keyboard[0]![0]!.callback_data;
      const statusMsgId = msgIdSeq;

      // Tapping Show saved reply delivers the persisted answer (no model call!) and marks update 500 delivered.
      nowSec += 1;
      await gateway.processUpdateForTesting({
        update_id: 504,
        callback_query: {
          id: 'cb-2',
          from: { id: '777001', is_bot: false },
          message: {
            message_id: statusMsgId,
            date: nowSec,
            chat: { id: '777001', type: 'private' },
          },
          data: showToken,
        },
      });
      expect(sentMessages.some((m) => m.text.includes('EXACT_RECOVERED_ANSWER_99'))).toBe(true);
      expect(db.telegramState.getJournalEntry('123456', 500)?.stage).toBe('delivered');
      expect(db.telegramState.getJournalEntry('123456', 500)?.reconciliationState).toBe(
        'delivered',
      );

      // Now start a live prompt (update 505), immediately /detach (update 506), and then let the
      // renderer report late `reply-saved` -> journal records `saved-after-detach` + `saved-answer`
      // while ZERO reply is delivered to Telegram!
      nowSec += 2;
      await gateway.processUpdateForTesting({
        update_id: 505,
        message: {
          message_id: 3,
          date: nowSec,
          chat: { id: '777001', type: 'private' },
          from: { id: '777001', is_bot: false },
          text: 'Tell me something right before detach',
        },
      });
      expect(lastPromptReqId.length).toBeGreaterThan(0);

      const beforeDetachCount = sentMessages.length;
      nowSec += 1;
      await gateway.processUpdateForTesting({
        update_id: 506,
        message: {
          message_id: 4,
          date: nowSec,
          chat: { id: '777001', type: 'private' },
          from: { id: '777001', is_bot: false },
          text: '/detach',
        },
      });
      // /detach sent exactly 1 detach notice
      expect(sentMessages.length).toBe(beforeDetachCount + 1);

      const acceptedLateSave = gateway.receiveEditorOutcome(sender, {
        version: 1,
        requestId: lastPromptReqId,
        editorGeneration: editorGen,
        kind: 'prompt-accepted',
        bindingId: 'bind-rec',
        runId: 'run-live',
        epoch: 1,
        userMessageId: 'u-live',
        assistantMessageId: 'a-live',
        stage: 'reply-saved',
        savedOutcomeKind: 'answer',
        savedReplyHash: sha256('Saved after detach'),
      });
      expect(acceptedLateSave).toBe(true);
      // ZERO additional Telegram messages sent to the detached chat!
      expect(sentMessages.length).toBe(beforeDetachCount + 1);
      const j505 = db.telegramState.getJournalEntry('123456', 505)!;
      expect(j505.stage).toBe('interrupted');
      expect(j505.disposition).toBe('saved-after-detach');
      expect(j505.assistantMessageId).toBe('a-live');
      expect(j505.savedOutcomeKind).toBe('answer');
      expect(j505.reconciliationState).toBe('saved-answer');
      expect(j505.savedReplyHash).toBe(sha256('Saved after detach'));
    } finally {
      await gateway.shutdown();
    }
  });

  it('Fix 3 (False crash records): ordinary project reads exclude active claims and unrelated projects while preserving true cold-start recovery', async () => {
    const { store } = setupStore();

    // Active turn in p1 right after claimUpdate, interleaved with ordinary project read on p1 & unrelated p2
    store.claimUpdate({
      botId: '123456',
      updateId: 801,
      requestId: 'r801',
      operationId: 'o801',
      catalogProjectId: 'p1',
      timelineProjectId: 't1',
      sessionId: 's1',
    });
    await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      projectScope: { catalogProjectId: 'p1' },
      inspectProjectSession: async () => ({ status: 'session-missing' }),
    });
    await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      projectScope: { catalogProjectId: 'p2' },
      inspectProjectSession: async () => ({ status: 'session-missing' }),
    });
    expect(store.getJournalEntry('123456', 801)?.stage).toBe('claimed');

    store.updateJournalStage('123456', 801, { stage: 'user-saved', userMessageId: 'u801' });
    store.updateJournalStage('123456', 801, { stage: 'dispatch-started' });
    store.updateJournalStage('123456', 801, { stage: 'reply-saved', assistantMessageId: 'a801' });
    const finalRow = store.updateJournalStage('123456', 801, {
      stage: 'delivered',
      disposition: 'delivered',
      acknowledgedParts: 1,
      totalParts: 1,
      reconciliationState: 'delivered',
    })!;
    expect(finalRow.stage).toBe('delivered');
    expect(finalRow.disposition).toBe('delivered');
    expect(finalRow.reconciliationState).toBe('delivered');
    expect(finalRow.acknowledgedParts).toBe(1);

    // Positive control: true cold-start crash sweep (unscoped) STILL fences orphaned claims cleanly
    // AND terminal stage protection does not overwrite reconciliationState with contradictory 'delivered'.
    store.claimUpdate({
      botId: '123456',
      updateId: 802,
      requestId: 'r802',
      operationId: 'o802',
      catalogProjectId: 'p1',
      timelineProjectId: 't1',
      sessionId: 's1',
    });
    const coldReport = await reconcileJournalWithProjectStore(store, '123456', {
      profileId: 'prof-1',
      inspectProjectSession: async () => ({ status: 'session-missing' }),
    });
    expect(coldReport.interruptedCount).toBe(1);
    const crashed = store.getJournalEntry('123456', 802)!;
    expect(crashed.stage).toBe('interrupted');
    expect(crashed.disposition).toBe('crash-before-save');
    expect(crashed.reconciliationState).toBe('never-started');

    const regressed = store.updateJournalStage('123456', 802, {
      stage: 'delivered',
      disposition: 'delivered',
      acknowledgedParts: 1,
      totalParts: 1,
      reconciliationState: 'delivered',
    })!;
    expect(regressed.stage).toBe('interrupted');
    expect(regressed.disposition).toBe('crash-before-save');
    expect(regressed.reconciliationState).toBe('never-started');
    expect(regressed.acknowledgedParts).toBe(0);
  });
});
