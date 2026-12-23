import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createElectronSecretStore,
  type SafeStorageLike,
} from '../secrets/electron-secret-store.js';
import { LocalDatabase } from '../../store/local-database.js';
import { SqliteTelegramStateStore } from '../../store/telegram-state.js';
import type { TelegramHttpRequest, TelegramHttpTransport } from './bot-client.js';
import { renderTelegramHelp } from './command-registry.js';
import { createTelegramGateway } from './gateway.js';
import { reconcileInterruptedUpdates } from './recovery.js';
import {
  CHANNEL_CONTRACT_VERSION,
  JOYCODE_TELEGRAM_BOT_COMMANDS,
  type ChannelOutcome,
  type ChannelRequest,
  type TelegramInlineKeyboardButton,
  type TelegramUpdate,
} from './types.js';

const BOT_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456';
const CHAT_ID = '555000111';
const SENDER_ID = '555000111';

interface SentCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly messageId: number;
}

function createHarness(options: {
  readonly policy: 'replies-only' | 'timeline-editing';
  readonly allowAutoSafeAdditions: boolean;
  readonly onEditorRequest?: (
    req: ChannelRequest,
    respond: (outcome: ChannelOutcome) => void,
  ) => void;
}) {
  let nowMs = Date.parse('2026-12-21T20:00:00.000Z');
  const db = new DatabaseSync(':memory:');
  const localDb = new LocalDatabase({ filePath: ':memory:' });
  const stateStore = new SqliteTelegramStateStore(db, { nowMs: () => nowMs });
  const safeStorage: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  };
  const secretStore = createElectronSecretStore(localDb, safeStorage);

  const sent: SentCall[] = [];
  let nextMsgId = 100;
  const transport: TelegramHttpTransport = async (req: TelegramHttpRequest) => {
    const method = req.url.split('/').pop() ?? '';
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    if (method === 'getMe') {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: {
            id: 123456789,
            is_bot: true,
            first_name: 'JOY Test Bot',
            username: 'joy_test_bot',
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
      return await new Promise((_, reject) => {
        req.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    }
    if (method === 'setMyCommands' || method === 'answerCallbackQuery') {
      sent.push({ method, body, messageId: 0 });
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: true }) };
    }
    if (method === 'sendMessage') {
      const msgId = ++nextMsgId;
      sent.push({ method, body, messageId: msgId });
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          ok: true,
          result: {
            message_id: msgId,
            date: Math.floor(nowMs / 1000),
            chat: { id: Number(body['chat_id'] ?? CHAT_ID), type: 'private' },
          },
        }),
      };
    }
    return { status: 404, headers: {}, body: JSON.stringify({ ok: false }) };
  };

  const editorRequests: ChannelRequest[] = [];
  const gateway = createTelegramGateway({
    profileId: 'default',
    stateStore,
    secretStore,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    },
    transport,
    nowMs: () => nowMs,
    sleep: async () => undefined,
  });

  const senderIdentity = {
    windowId: 1,
    frameId: 1,
    origin: 'http://localhost:5173',
    isMainFrame: true,
  };

  let commitCount = 0;
  let rejectCount = 0;
  let promptCount = 0;

  async function initAndSelect(grantId = 'grant_edit_1') {
    const connected = await gateway.connectBot({ token: BOT_TOKEN });
    expect(connected.ok).toBe(true);
    const challenge = gateway.beginPairing();
    if (!challenge.ok) throw new Error('beginPairing failed');
    await gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(nowMs / 1000),
        chat: { id: CHAT_ID, type: 'private' },
        from: { id: SENDER_ID, is_bot: false, first_name: 'Owner' },
        text: `/start ${challenge.startToken}`,
      },
    });
    const confirmed = gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });
    expect(confirmed.ok).toBe(true);

    gateway.shareSession({
      grantId,
      catalogProjectId: 'proj_1',
      timelineProjectId: 'tl_1',
      sessionId: 'sess_1',
      alias: 'Demo Edit',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.5-flash',
        modelLabel: 'Qwen Code · Qwen3.5-Flash',
        configGeneration: 1,
        continuationMode: 'history',
        policy: options.policy,
        ...(options.allowAutoSafeAdditions ? { allowAutoSafeAdditions: true } : {}),
      },
    });

    const reg = gateway.registerEditor({
      ...senderIdentity,
      sendRequest: (req) => {
        editorRequests.push(req);
        const respond = (outcome: ChannelOutcome) => {
          queueMicrotask(() => {
            gateway.receiveEditorOutcome(senderIdentity, outcome);
          });
        };
        if (options.onEditorRequest !== undefined) {
          options.onEditorRequest(req, respond);
          return true;
        }
        if (req.intent.kind === 'list') {
          respond({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId,
                alias: 'Demo Edit',
                modelLabel: 'Qwen Code · Qwen3.5-Flash',
                routeKind: 'acp',
                continuationMode: 'history',
                policy: options.policy,
                allowAutoSafeAdditions: options.allowAutoSafeAdditions,
              },
            ],
          });
        } else if (req.intent.kind === 'select') {
          respond({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind_1',
            grantId,
            alias: 'Demo Edit',
            modelLabel: 'Qwen Code · Qwen3.5-Flash',
            routeKind: 'acp',
            continuationMode: 'history',
            policy: options.policy,
            allowAutoSafeAdditions: options.allowAutoSafeAdditions,
          });
        } else if (req.intent.kind === 'prompt') {
          promptCount += 1;
          respond({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-accepted',
            bindingId: req.intent.bindingId,
            runId: `run_${promptCount}`,
            epoch: promptCount,
            userMessageId: `umsg_${promptCount}`,
            assistantMessageId: `amsg_${promptCount}`,
            stage: 'dispatch-started',
          });
        } else if (req.intent.kind === 'commit-proposal') {
          commitCount += 1;
          respond({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'edit-committed',
            bindingId: req.intent.bindingId,
            runId: 'run_1',
            proposalId: req.intent.proposalId,
            messageId: `amsg_commit_${commitCount}`,
            commitReceiptId: `rcpt_${commitCount}`,
            resultingRevision: `rev_after_${commitCount}`,
            receiptText: `Applied verified edit #${commitCount}`,
            autoApplied: req.intent.autoApplied === true,
          });
        } else if (req.intent.kind === 'reject-proposal') {
          rejectCount += 1;
          respond({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'edit-rejected',
            bindingId: req.intent.bindingId,
            proposalId: req.intent.proposalId,
            messageId: `amsg_rej_${rejectCount}`,
            reason: req.intent.reason,
            text: 'Edit declined. No timeline changes were made.',
          });
        } else if (req.intent.kind === 'detach') {
          respond({
            version: CHANNEL_CONTRACT_VERSION,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'detached',
            bindingId: req.intent.bindingId,
          });
        }
        return true;
      },
    });
    expect(reg.ok).toBe(true);

    nowMs += 2_000;
    await gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(nowMs / 1000),
        chat: { id: CHAT_ID, type: 'private' },
        from: { id: SENDER_ID, is_bot: false, first_name: 'Owner' },
        text: '/sessions',
      },
    });
    const pickerMsg = [...sent].reverse().find((s) => s.method === 'sendMessage');
    const buttons = (
      pickerMsg?.body['reply_markup'] as { inline_keyboard?: TelegramInlineKeyboardButton[][] }
    )?.inline_keyboard;
    const selectBtn = buttons?.[0]?.[0];
    expect(selectBtn).toBeDefined();
    expect(Buffer.byteLength(selectBtn!.callback_data, 'utf8')).toBeLessThanOrEqual(64);

    nowMs += 2_000;
    await gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cb_select',
        from: { id: SENDER_ID, is_bot: false, first_name: 'Owner' },
        message: {
          message_id: pickerMsg!.messageId,
          date: Math.floor(nowMs / 1000),
          chat: { id: CHAT_ID, type: 'private' },
        },
        data: selectBtn!.callback_data,
      },
    });
    nowMs += 2_000;
  }

  let nextUpdateId = 10;
  const sendText = async (text: string, overrides?: Partial<TelegramUpdate['message']>) => {
    const uid = ++nextUpdateId;
    nowMs += 1_000;
    return gateway.processUpdateForTesting({
      update_id: uid,
      message: {
        message_id: uid,
        date: Math.floor(nowMs / 1000),
        chat: { id: CHAT_ID, type: 'private' },
        from: { id: SENDER_ID, is_bot: false, first_name: 'Owner' },
        text,
        ...overrides,
      },
    });
  };

  const tapCallback = async (
    messageId: number,
    data: string,
    overrides?: { readonly chatId?: string; readonly senderId?: string },
  ) => {
    const uid = ++nextUpdateId;
    nowMs += 1_000;
    const cid = overrides?.chatId ?? CHAT_ID;
    const sid = overrides?.senderId ?? SENDER_ID;
    return gateway.processUpdateForTesting({
      update_id: uid,
      callback_query: {
        id: `cb_${uid}`,
        from: { id: sid, is_bot: false, first_name: 'Owner' },
        message: {
          message_id: messageId,
          date: Math.floor(nowMs / 1000),
          chat: { id: cid, type: 'private' },
        },
        data,
      },
    });
  };

  return {
    gateway,
    stateStore,
    sent,
    editorRequests,
    senderIdentity,
    initAndSelect,
    sendText,
    tapCallback,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    getNowMs: () => nowMs,
    getCounts: () => ({ commitCount, rejectCount, promptCount }),
    cleanup: async () => {
      await gateway.shutdown();
      db.close();
      localDb.close();
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Telegram /approve commands, policy serialization, and atomic dual-surface proposals', () => {
  it('registers single approve command, enforces exact copy, @bot validation, desktop ceiling, and zero model dispatch', async () => {
    expect(JOYCODE_TELEGRAM_BOT_COMMANDS.filter((c) => c.command === 'approve')).toHaveLength(1);
    expect(JOYCODE_TELEGRAM_BOT_COMMANDS.some((c) => c.command === 'approve_auto')).toBe(false);

    // 1. Desktop-locked share: /approve auto MUST be refused
    const locked = createHarness({ policy: 'timeline-editing', allowAutoSafeAdditions: false });
    cleanups.push(locked.cleanup);
    await locked.initAndSelect('grant_locked');

    expect(locked.gateway.getStatus().activeBinding?.approvalMode).toBe('off');
    const lockedRes = await locked.sendText('/approve auto');
    expect(lockedRes.disposition).toBe('approve-auto-refused:desktop-locked');
    expect(locked.gateway.getStatus().activeBinding?.approvalMode).toBe('off');
    expect(locked.getCounts().promptCount).toBe(0);

    // 2. Replies-only share: /approve auto MUST be refused
    const repliesOnly = createHarness({ policy: 'replies-only', allowAutoSafeAdditions: false });
    cleanups.push(repliesOnly.cleanup);
    await repliesOnly.initAndSelect('grant_ro');
    const roRes = await repliesOnly.sendText('/approve auto');
    expect(roRes.disposition).toBe('approve-auto-refused:replies-only');
    expect(repliesOnly.getCounts().promptCount).toBe(0);

    // 3. Edit-enabled share with desktop ceiling allowing auto safe additions
    const h = createHarness({ policy: 'timeline-editing', allowAutoSafeAdditions: true });
    cleanups.push(h.cleanup);
    await h.initAndSelect('grant_auto');

    // Wrong @bot suffix MUST be rejected without changing mode or dispatching prompt
    const wrongBot = await h.sendText('/approve@other_bot auto');
    expect(wrongBot.disposition).toBe('wrong-bot-command');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('off');

    // Invalid subcommands rejected with usage
    const invalid = await h.sendText('/approve always');
    expect(invalid.disposition).toBe('approve-invalid-args');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('off');

    // Matching @bot suffix works and returns exact required copy
    const autoOk = await h.sendText('/approve@joy_test_bot auto');
    expect(autoOk.disposition).toBe('approve-mode-auto');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('auto-safe');
    const autoMsg = [...h.sent].reverse().find((s) => s.method === 'sendMessage');
    expect(String(autoMsg?.body['text'])).toContain(
      'Safe additions (markers &amp; titles) apply automatically. Destructive edits still ask Approve once.',
    );

    // /approve all enables full session-scoped auto-apply until /approve off or restart
    const allOk = await h.sendText('/approve all');
    expect(allOk.disposition).toBe('approve-mode-all');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('auto-all');
    const allMsg = [...h.sent].reverse().find((s) => s.method === 'sendMessage');
    expect(String(allMsg?.body['text'])).toContain(
      'Session-scoped timeline edits (including destructive timeline edits) and non-destructive coding actions apply automatically',
    );
    expect(String(allMsg?.body['text'])).toContain(
      'Destructive coding actions still require Approve once.',
    );

    // /approve off returns exact required copy and immediately disables auto-apply
    const offOk = await h.sendText('/approve off');
    expect(offOk.disposition).toBe('approve-mode-off');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('off');
    const offMsg = [...h.sent].reverse().find((s) => s.method === 'sendMessage');
    expect(String(offMsg?.body['text'])).toContain(
      'Auto-apply is off. Every edit asks Approve once.',
    );

    // Zero model prompts dispatched for any /approve control!
    expect(h.getCounts().promptCount).toBe(0);
  });

  it('serializes /approve mode changes with in-flight proposals (no retroactive auto-apply; /approve off fences in-flight auto-apply)', async () => {
    const h = createHarness({ policy: 'timeline-editing', allowAutoSafeAdditions: true });
    cleanups.push(h.cleanup);
    await h.initAndSelect('grant_ser');

    // A) Prompt arrives while approvalMode === 'off'
    await h.sendText('Add a marker named Review at 00:00:02.');
    const promptReq1 = h.editorRequests.find((r) => r.intent.kind === 'prompt')!;

    // Owner toggles /approve auto BEFORE model finishes -> MUST NOT retroactively auto-apply!
    await h.sendText('/approve auto');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('auto-safe');

    // Editor now emits safe-addition edit-proposed for prompt #1
    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: promptReq1.requestId,
      editorGeneration: promptReq1.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_1',
      proposalId: 'prop_retro_1',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_1',
      baseNativeRevision: 'rev_1',
      planDigest: 'dig_1',
      riskLevel: 'safe-addition',
      destructive: false,
      summary: 'Add 1 marker',
      details: ['Add marker "Review" at 00:00:02', 'Source files remain intact.'],
      approveLabel: 'Approve once',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_1',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(h.getCounts().commitCount).toBe(0);
    expect(h.gateway.getStatus().pendingProposals).toHaveLength(1);

    // Reject #1 cleanly
    await h.gateway.decideEditProposalFromDesktop({
      proposalId: 'prop_retro_1',
      decision: 'reject',
    });
    expect(h.gateway.getStatus().pendingProposals).toHaveLength(0);

    // B) Prompt #2 arrives while approvalMode === 'auto-safe', then owner sends /approve off BEFORE edit-proposed arrives
    await h.sendText('Add a marker named Beat at 00:00:04.');
    const promptReq2 = [...h.editorRequests].reverse().find((r) => r.intent.kind === 'prompt')!;
    await h.sendText('/approve off');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('off');

    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: promptReq2.requestId,
      editorGeneration: promptReq2.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_2',
      proposalId: 'prop_fence_2',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_1',
      baseNativeRevision: 'rev_1',
      planDigest: 'dig_2',
      riskLevel: 'safe-addition',
      destructive: false,
      summary: 'Add 1 marker',
      details: ['Add marker "Beat" at 00:00:04', 'Source files remain intact.'],
      approveLabel: 'Approve once',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_2',
    });
    await new Promise((r) => setTimeout(r, 30));
    // Fenced! Zero auto-commit!
    expect(h.getCounts().commitCount).toBe(0);
    expect(h.gateway.getStatus().pendingProposals).toHaveLength(1);

    // C) Prompt #3 arrives AND finishes while approvalMode === 'auto-safe' -> safe-addition auto-commits ONCE!
    await h.gateway.decideEditProposalFromDesktop({
      proposalId: 'prop_fence_2',
      decision: 'reject',
    });
    await h.sendText('/approve auto');
    await h.sendText('Add a marker named Good at 00:00:06.');
    const promptReq3 = [...h.editorRequests].reverse().find((r) => r.intent.kind === 'prompt')!;
    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: promptReq3.requestId,
      editorGeneration: promptReq3.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_3',
      proposalId: 'prop_auto_3',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_1',
      baseNativeRevision: 'rev_1',
      planDigest: 'dig_3',
      riskLevel: 'safe-addition',
      destructive: false,
      summary: 'Add 1 marker',
      details: ['Add marker "Good" at 00:00:06', 'Source files remain intact.'],
      approveLabel: 'Approve once',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_3',
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.getCounts().commitCount).toBe(1);
    expect(h.gateway.getStatus().pendingProposals).toHaveLength(0);
  });

  it('enforces single-use <=64B tokens, never auto-applies destructive edits, resolves dual-surface race once, and resets /approve on /detach', async () => {
    const h = createHarness({ policy: 'timeline-editing', allowAutoSafeAdditions: true });
    cleanups.push(h.cleanup);
    await h.initAndSelect('grant_dest');

    await h.sendText('/approve auto');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('auto-safe');

    // Destructive batch arrives WHILE /approve auto is ON -> MUST stage & wait for explicit human Approve once!
    await h.sendText('Remove all three clips and add JOY TEST title card.');
    const promptReq = h.editorRequests.find((r) => r.intent.kind === 'prompt')!;
    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: promptReq.requestId,
      editorGeneration: promptReq.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_1',
      proposalId: 'prop_dest_1',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_1',
      baseNativeRevision: 'rev_1',
      planDigest: 'dig_dest_1',
      riskLevel: 'destructive',
      destructive: true,
      summary: 'Remove 3 clips, add 2 items',
      details: ['Remove 3 clips', 'Add JOY TEST red card', 'Source files remain intact.'],
      approveLabel: 'Approve once - remove 3 clips',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(h.getCounts().commitCount).toBe(0);
    expect(h.gateway.getStatus().pendingProposals).toHaveLength(1);

    const cardMsg = [...h.sent]
      .reverse()
      .find(
        (s) =>
          s.method === 'sendMessage' && String(s.body['text']).includes('Review Destructive Edit'),
      )!;
    expect(cardMsg).toBeDefined();
    const row = (
      cardMsg.body['reply_markup'] as { inline_keyboard: TelegramInlineKeyboardButton[][] }
    ).inline_keyboard[0]!;
    expect(row[0]!.text).toBe('Approve once - remove 3 clips');
    expect(row[1]!.text).toBe('Reject');
    expect(Buffer.byteLength(row[0]!.callback_data, 'utf8')).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(row[1]!.callback_data, 'utf8')).toBeLessThanOrEqual(64);

    // Forged sender / wrong sourceMessageId MUST fail with zero commits
    const wrongSender = await h.tapCallback(cardMsg.messageId, row[0]!.callback_data, {
      chatId: '999999',
      senderId: '999999',
    });
    expect(wrongSender.disposition).toBe('unpaired-callback');
    expect(h.getCounts().commitCount).toBe(0);

    const wrongMsg = await h.tapCallback(cardMsg.messageId + 99, row[0]!.callback_data);
    expect(wrongMsg.disposition).toBe('stale-or-replayed-callback');
    expect(h.getCounts().commitCount).toBe(0);

    // Simultaneous desktop + Telegram Approve race -> strictly 1 commit wins!
    const [desktopRes, tgRes] = await Promise.all([
      h.gateway.decideEditProposalFromDesktop({ proposalId: 'prop_dest_1', decision: 'approve' }),
      h.tapCallback(cardMsg.messageId, row[0]!.callback_data),
    ]);
    expect(h.getCounts().commitCount).toBe(1);
    const desktopWon = desktopRes.ok && desktopRes.outcome === 'committed';
    const tgWon = tgRes.stage === 'delivered';
    expect(desktopWon !== tgWon).toBe(true);

    // Replayed Telegram callback is strictly ignored
    const replay = await h.tapCallback(cardMsg.messageId, row[0]!.callback_data);
    expect(replay.disposition).toBe('stale-or-replayed-callback');
    expect(h.getCounts().commitCount).toBe(1);

    // /detach cancels binding & resets /approve mode to off
    await h.sendText('/detach');
    expect(h.gateway.getStatus().activeBinding).toBeUndefined();
  });

  it('prevents silent grant policy upgrades without a fresh grant ID', async () => {
    const h = createHarness({ policy: 'replies-only', allowAutoSafeAdditions: false });
    cleanups.push(h.cleanup);
    await h.initAndSelect('grant_same_id');

    expect(() =>
      h.gateway.shareSession({
        grantId: 'grant_same_id',
        catalogProjectId: 'proj_1',
        timelineProjectId: 'tl_1',
        sessionId: 'sess_1',
        alias: 'Demo Edit',
        approvedRoute: {
          engineKind: 'acp',
          acpAgentId: 'qwen',
          adapterKind: 'cli-stream-json',
          modelId: 'qwen3.5-flash',
          modelLabel: 'Qwen Code · Qwen3.5-Flash',
          configGeneration: 1,
          continuationMode: 'history',
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        },
      }),
    ).toThrow(/fresh grant ID/i);

    // Revoking and attempting to resurrect the same grantId MUST ALSO fail
    expect(h.gateway.revokeSessionGrant('grant_same_id')).toBe(true);
    expect(() =>
      h.gateway.shareSession({
        grantId: 'grant_same_id',
        catalogProjectId: 'proj_1',
        timelineProjectId: 'tl_1',
        sessionId: 'sess_1',
        alias: 'Demo Edit',
        approvedRoute: {
          engineKind: 'acp',
          acpAgentId: 'qwen',
          adapterKind: 'cli-stream-json',
          modelId: 'qwen3.5-flash',
          modelLabel: 'Qwen Code · Qwen3.5-Flash',
          configGeneration: 1,
          continuationMode: 'history',
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        },
      }),
    ).toThrow(/revoked|fresh grant ID/i);
  });

  it('closes source prompt journal rows cleanly on Telegram approve and reject (zero false pending-delivery or Show saved reply across /status and restart)', async () => {
    const h = createHarness({ policy: 'timeline-editing', allowAutoSafeAdditions: true });
    cleanups.push(h.cleanup);
    await h.initAndSelect('grant_journal_clean');

    // 1. Telegram APPROVAL closes the original prompt's journal row as delivered
    await h.sendText('Remove all three clips and add JOY TEST.');
    const req1 = h.editorRequests.find((r) => r.intent.kind === 'prompt')!;
    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: req1.requestId,
      editorGeneration: req1.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_1',
      proposalId: 'prop_j_approve',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_1',
      baseNativeRevision: 'rev_1',
      planDigest: 'dig_ja',
      riskLevel: 'destructive',
      destructive: true,
      summary: 'Remove 3 clips, add 2 items',
      details: ['Remove 3 clips', 'Source files remain intact.'],
      approveLabel: 'Approve once - remove 3 clips',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_1',
    });
    await new Promise((r) => setTimeout(r, 30));
    const approveCard = [...h.sent]
      .reverse()
      .find(
        (s) =>
          s.method === 'sendMessage' && String(s.body['text']).includes('Review Destructive Edit'),
      )!;
    const approveBtn = (
      approveCard.body['reply_markup'] as { inline_keyboard: TelegramInlineKeyboardButton[][] }
    ).inline_keyboard[0]![0]!;
    const tapApprove = await h.tapCallback(approveCard.messageId, approveBtn.callback_data);
    expect(tapApprove.stage).toBe('delivered');

    // Zero pending-delivery entries remain for bot '123456789'
    expect(h.stateStore.listPendingDeliveryJournalEntries('123456789')).toHaveLength(0);
    // Restart reconciliation finds ZERO interrupted/uncertain rows
    expect(reconcileInterruptedUpdates(h.stateStore, '123456789')).toMatchObject({
      interruptedCount: 0,
      deliveryUncertainCount: 0,
      savedReplyPendingCount: 0,
    });

    // /status MUST NOT falsely offer "Show saved reply"
    const sentBeforeStatus = h.sent.length;
    await h.sendText('/status');
    const statusMsg = h.sent.slice(sentBeforeStatus).find((s) => s.method === 'sendMessage')!;
    expect(String(statusMsg.body['text'])).not.toContain('interrupted turn');

    // 2. Telegram REJECTION also closes the original prompt's journal row (zero crash-during-dispatch on restart)
    await h.sendText('Remove all three clips again.');
    const req2 = [...h.editorRequests].reverse().find((r) => r.intent.kind === 'prompt')!;
    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: req2.requestId,
      editorGeneration: req2.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_2',
      proposalId: 'prop_j_reject',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_1',
      baseNativeRevision: 'rev_1',
      planDigest: 'dig_jr',
      riskLevel: 'destructive',
      destructive: true,
      summary: 'Remove 3 clips',
      details: ['Remove 3 clips', 'Source files remain intact.'],
      approveLabel: 'Approve once - remove 3 clips',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_2',
    });
    await new Promise((r) => setTimeout(r, 30));
    const rejectCard = [...h.sent]
      .reverse()
      .find(
        (s) =>
          s.method === 'sendMessage' && String(s.body['text']).includes('Review Destructive Edit'),
      )!;
    const rejectBtn = (
      rejectCard.body['reply_markup'] as { inline_keyboard: TelegramInlineKeyboardButton[][] }
    ).inline_keyboard[0]![1]!;
    await h.tapCallback(rejectCard.messageId, rejectBtn.callback_data);

    expect(h.stateStore.listPendingDeliveryJournalEntries('123456789')).toHaveLength(0);
    expect(reconcileInterruptedUpdates(h.stateStore, '123456789')).toMatchObject({
      interruptedCount: 0,
      deliveryUncertainCount: 0,
      savedReplyPendingCount: 0,
    });
  });

  it('supports /approve all for session-scoped auto-apply of destructive edits and resets to off on /approve off', async () => {
    const h = createHarness({ policy: 'timeline-editing', allowAutoSafeAdditions: true });
    cleanups.push(h.cleanup);
    await h.initAndSelect('grant_all');

    // Enable /approve all
    const allRes = await h.sendText('/approve all');
    expect(allRes.disposition).toBe('approve-mode-all');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('auto-all');

    // Destructive edit in this session now auto-applies cleanly
    await h.sendText('Remove all three clips and add a title card.');
    const promptReq = h.editorRequests.find((r) => r.intent.kind === 'prompt')!;
    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: promptReq.requestId,
      editorGeneration: promptReq.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_1',
      proposalId: 'prop_all_1',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_1',
      baseNativeRevision: 'rev_1',
      planDigest: 'dig_all_1',
      riskLevel: 'destructive',
      destructive: true,
      summary: 'Remove 3 clips and add title card',
      details: ['Remove 3 clips', 'Add title card JOY TEST'],
      approveLabel: 'Approve once - remove 3 clips',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_all_1',
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(h.getCounts().commitCount).toBe(1);
    expect(h.stateStore.listPendingEditProposals('default')).toHaveLength(0);

    // /approve off immediately restores per-edit approval
    const offRes = await h.sendText('/approve off');
    expect(offRes.disposition).toBe('approve-mode-off');
    expect(h.gateway.getStatus().activeBinding?.approvalMode).toBe('off');

    await h.sendText('Remove clip again.');
    const promptReq2 = h.editorRequests.filter((r) => r.intent.kind === 'prompt').at(-1)!;
    h.gateway.receiveEditorOutcome(h.senderIdentity, {
      version: CHANNEL_CONTRACT_VERSION,
      requestId: promptReq2.requestId,
      editorGeneration: promptReq2.editorGeneration,
      kind: 'edit-proposed',
      bindingId: 'bind_1',
      runId: 'run_2',
      proposalId: 'prop_all_2',
      compositionId: 'comp_1',
      baseBrowserRevision: 'rev_2',
      baseNativeRevision: 'rev_2',
      planDigest: 'dig_all_2',
      riskLevel: 'destructive',
      destructive: true,
      summary: 'Remove 1 clip',
      details: ['Remove clip'],
      approveLabel: 'Approve once - remove 1 clip',
      expiresAtMs: h.getNowMs() + 300_000,
      userMessageId: 'umsg_all_2',
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(h.getCounts().commitCount).toBe(1);
    expect(h.stateStore.listPendingEditProposals('default')).toHaveLength(1);
  });

  it('discloses destructive timeline auto-all and destructive coding exclusion accurately across /approve all, button callback, /approve, /status, and /help', async () => {
    const h = createHarness({ policy: 'timeline-editing', allowAutoSafeAdditions: true });
    cleanups.push(h.cleanup);
    await h.initAndSelect('grant_disclosure');

    // 1. /help approve (both direct registry and routed command)
    const helpDirect = renderTelegramHelp('approve');
    for (const text of [helpDirect.plain, helpDirect.html]) {
      expect(text).toMatch(/destructive timeline edits/i);
      expect(text).toMatch(/destructive coding actions still require Approve once/i);
      expect(text).toContain('/undo');
      expect(text).not.toMatch(/applies non-destructive session actions/i);
    }

    const beforeHelp = h.sent.length;
    const helpRes = await h.sendText('/help approve');
    expect(helpRes.stage).toBe('delivered');
    const helpMsg = h.sent.slice(beforeHelp).find((s) => s.method === 'sendMessage')!;
    expect(String(helpMsg.body['text'])).toMatch(/destructive timeline edits/i);
    expect(String(helpMsg.body['text'])).toMatch(
      /destructive coding actions still require Approve once/i,
    );

    // 2. /approve all command confirmation
    const beforeAllCmd = h.sent.length;
    const allCmdRes = await h.sendText('/approve all');
    expect(allCmdRes.disposition).toBe('approve-mode-all');
    const allCmdMsg = h.sent.slice(beforeAllCmd).find((s) => s.method === 'sendMessage')!;
    const allCmdText = String(allCmdMsg.body['text']).replace(/<[^>]+>/g, '');
    expect(allCmdText).toMatch(/including destructive timeline edits/i);
    expect(allCmdText).toMatch(/destructive coding actions still require Approve once/i);
    expect(allCmdText).toContain('/undo');
    expect(allCmdText).toContain('/approve off');

    // 3. /approve status while auto-all is active
    const beforeApproveStatus = h.sent.length;
    const approveStatusRes = await h.sendText('/approve');
    expect(approveStatusRes.disposition).toBe('approve-status');
    const approveStatusMsg = h.sent
      .slice(beforeApproveStatus)
      .find((s) => s.method === 'sendMessage')!;
    const approveStatusText = String(approveStatusMsg.body['text']).replace(/<[^>]+>/g, '');
    expect(approveStatusText).toMatch(/timeline edits including destructive ones/i);
    expect(approveStatusText).toMatch(/destructive coding actions still ask Approve once/i);
    expect(approveStatusText).toContain('/undo');
    expect(approveStatusText).not.toMatch(/auto-apply non-destructive edits/i);

    // 4. /status while auto-all is active (must never say non-destructive edits in this session)
    const beforeStatus = h.sent.length;
    const statusRes = await h.sendText('/status');
    expect(statusRes.disposition).toBe('status-bound');
    const statusMsg = h.sent.slice(beforeStatus).find((s) => s.method === 'sendMessage')!;
    const statusText = String(statusMsg.body['text']).replace(/<[^>]+>/g, '');
    expect(statusText).toMatch(/timeline edits including destructive ones/i);
    expect(statusText).toMatch(/destructive coding actions still ask Approve once/i);
    expect(statusText).toContain('/undo');
    expect(statusText).not.toMatch(/non-destructive edits in this session/i);

    // 5. Switch back to off, then tap inline "Auto all" button and verify callback confirmation disclosure
    await h.sendText('/approve off');
    const beforePicker = h.sent.length;
    await h.sendText('/approve');
    const pickerCard = h.sent
      .slice(beforePicker)
      .find((s) => s.method === 'sendMessage' && s.body['reply_markup'] !== undefined)!;
    const buttons = (
      pickerCard.body['reply_markup'] as { inline_keyboard: TelegramInlineKeyboardButton[][] }
    ).inline_keyboard[0]!;
    const autoAllBtn = buttons.find((b) => b.text === 'Auto all')!;
    const beforeCallback = h.sent.length;
    const cbRes = await h.tapCallback(pickerCard.messageId, autoAllBtn.callback_data);
    expect(cbRes.disposition).toBe('approve-mode-all');
    const cbNotice = h.sent.slice(beforeCallback).find((s) => s.method === 'sendMessage')!;
    const cbText = String(cbNotice.body['text']).replace(/<[^>]+>/g, '');
    expect(cbText).toMatch(/including destructive timeline edits/i);
    expect(cbText).toMatch(/destructive coding actions still require Approve once/i);
    expect(cbText).toContain('/undo');
    expect(cbText).toContain('/approve off');
  });
});
