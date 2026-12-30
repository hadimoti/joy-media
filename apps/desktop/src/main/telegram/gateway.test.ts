import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { LocalDatabase } from '../../store/local-database.js';
import { SqliteTelegramStateStore } from '../../store/telegram-state.js';
import {
  createElectronSecretStore,
  type SafeStorageLike,
} from '../secrets/electron-secret-store.js';
import type { TelegramHttpResponse, TelegramHttpTransport } from './bot-client.js';
import {
  createTelegramGateway,
  isSafeStorageStrongEnough,
  type ActiveRemoteAcpRunRef,
  type TelegramSafeStorageLike,
} from './gateway.js';
import type { ChannelOutcome, ChannelRequest } from './types.js';

const TOKEN_A = '123456789:AAFakeTokenA_0123456789abcdefghijkLMN';
const TOKEN_B = '987654321:BBFakeTokenB_9876543210zyxwvutsrqPON';

function jsonRes(body: unknown, status = 200): TelegramHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function makeFakeSafeStorage(
  options: {
    available?: boolean;
    backend?: string;
  } = {},
): TelegramSafeStorageLike {
  const available = options.available ?? true;
  return {
    isEncryptionAvailable: () => available,
    ...(options.backend !== undefined ? { getSelectedStorageBackend: () => options.backend! } : {}),
    encryptString: (plainText) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted) => encrypted.toString('utf8').replace(/^enc:/, ''),
  };
}

function setupGatewayHarness(
  options: {
    safeStorage?: TelegramSafeStorageLike;
    localOnly?: boolean;
    transport?: TelegramHttpTransport;
    startMs?: number;
    onStatusChange?: (
      status: ReturnType<ReturnType<typeof createTelegramGateway>['getStatus']>,
    ) => void;
    onCancelRemoteAcpRun?: (run: ActiveRemoteAcpRunRef) => void | Promise<void>;
  } = {},
) {
  let nowMs = options.startMs ?? 1_734_740_000_000;
  const localDb = new LocalDatabase({ filePath: ':memory:' });
  const stateDb = new DatabaseSync(':memory:');
  const stateStore = new SqliteTelegramStateStore(stateDb, {
    now: () => new Date(nowMs).toISOString(),
    nowMs: () => nowMs,
  });
  const safeStorage = options.safeStorage ?? makeFakeSafeStorage();
  const secretStore = createElectronSecretStore(localDb, safeStorage as SafeStorageLike);

  const sentMessages: Array<{ chatId: string; text: string; replyMarkup?: unknown }> = [];
  let sentMsgId = 100;
  let queuedUpdates: unknown[] = [];

  const defaultTransport: TelegramHttpTransport = vi.fn(async (req) => {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    if (req.url.endsWith('/getMe')) {
      const isB = req.url.includes(TOKEN_B);
      return jsonRes({
        ok: true,
        result: {
          id: isB ? 987654321 : 123456789,
          is_bot: true,
          first_name: isB ? 'JoyBotB' : 'JoyBotA',
          username: isB ? 'joy_bot_b' : 'joy_bot_a',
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
      const batch = queuedUpdates;
      queuedUpdates = [];
      if (batch.length === 0) {
        // Wait until aborted so the poller doesn't spin in unit tests
        return await new Promise<TelegramHttpResponse>((_, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      return jsonRes({ ok: true, result: batch });
    }
    if (req.url.endsWith('/sendMessage')) {
      sentMessages.push({
        chatId: String(body.chat_id),
        text: String(body.text),
        replyMarkup: body.reply_markup,
      });
      return jsonRes({
        ok: true,
        result: {
          message_id: ++sentMsgId,
          date: Math.floor(nowMs / 1000),
          chat: { id: Number(body.chat_id), type: 'private' },
        },
      });
    }
    if (req.url.endsWith('/answerCallbackQuery')) {
      return jsonRes({ ok: true, result: true });
    }
    return jsonRes({ ok: false, error_code: 404, description: 'Not found' }, 404);
  });

  const transport = options.transport ?? defaultTransport;
  const gateway = createTelegramGateway({
    profileId: 'default',
    stateStore,
    secretStore,
    safeStorage,
    transport,
    initialLocalOnly: options.localOnly ?? false,
    nowMs: () => nowMs,
    sleep: async () => undefined,
    ...(options.onStatusChange ? { onStatusChange: options.onStatusChange } : {}),
    ...(options.onCancelRemoteAcpRun ? { onCancelRemoteAcpRun: options.onCancelRemoteAcpRun } : {}),
  });

  return {
    gateway,
    localDb,
    stateStore,
    secretStore,
    transport,
    sentMessages,
    pushUpdates: (updates: unknown[]) => {
      queuedUpdates.push(...updates);
    },
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    getNowMs: () => nowMs,
  };
}

describe('TelegramGateway', () => {
  it('stays OFF by default with zero network calls on construction and startIfEnabled', async () => {
    const { gateway, transport } = setupGatewayHarness();
    expect(gateway.getStatus()).toMatchObject({
      enabled: false,
      connected: false,
      polling: false,
    });
    await gateway.startIfEnabled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('fails closed when OS encryption is unavailable or Linux safeStorage backend is basic_text', async () => {
    const unavailable = setupGatewayHarness({
      safeStorage: makeFakeSafeStorage({ available: false }),
    });
    const res1 = await unavailable.gateway.connectBot({ token: TOKEN_A });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.code).toBe('ENCRYPTION_UNAVAILABLE');
    expect(unavailable.transport).not.toHaveBeenCalled();

    const basicText = setupGatewayHarness({
      safeStorage: makeFakeSafeStorage({ available: true, backend: 'basic_text' }),
    });
    const res2 = await basicText.gateway.connectBot({ token: TOKEN_A });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe('ENCRYPTION_UNAVAILABLE');
    expect(basicText.transport).not.toHaveBeenCalled();
  });

  it('supports kwallet6/gnome_libsecret on Linux and surfaces actionable remediation for basic_text', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    try {
      for (const backend of ['kwallet6', 'gnome_libsecret']) {
        const storage = makeFakeSafeStorage({ available: true, backend });
        expect(isSafeStorageStrongEnough(storage)).toBe(true);
        const h = setupGatewayHarness({ safeStorage: storage });
        const connected = await h.gateway.connectBot({ token: TOKEN_A });
        expect(connected.ok).toBe(true);
        await h.gateway.shutdown();
      }

      const basicTextStorage = makeFakeSafeStorage({ available: true, backend: 'basic_text' });
      expect(isSafeStorageStrongEnough(basicTextStorage)).toBe(false);
      const basicText = setupGatewayHarness({ safeStorage: basicTextStorage });
      const res = await basicText.gateway.connectBot({ token: TOKEN_A });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('ENCRYPTION_UNAVAILABLE');
        expect(res.message).toMatch(/Linux/i);
        expect(res.message).toMatch(/basic_text/);
        expect(res.message).toMatch(/libsecret/i);
        expect(res.message).toMatch(/gnome-keyring/i);
        expect(res.message).toMatch(/kwallet6/i);
        expect(res.message).toMatch(/--password-store=gnome-libsecret/);
        expect(res.message).toMatch(/--password-store=kwallet6/);
      }
      expect(basicText.transport).not.toHaveBeenCalled();

      // Verify startIfEnabled also reports Linux remediation and stays stopped when keyring degrades.
      const hStart = setupGatewayHarness({
        safeStorage: makeFakeSafeStorage({ available: true, backend: 'kwallet6' }),
      });
      expect((await hStart.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);
      await hStart.gateway.shutdown();

      const degradedTransport = vi.fn<TelegramHttpTransport>();
      const restarted = createTelegramGateway({
        profileId: 'default',
        stateStore: hStart.stateStore,
        secretStore: hStart.secretStore,
        safeStorage: basicTextStorage,
        transport: degradedTransport,
        nowMs: hStart.getNowMs,
        sleep: async () => undefined,
      });
      await restarted.startIfEnabled();
      expect(restarted.getStatus().polling).toBe(false);
      expect(restarted.getStatus().lastError?.code).toBe('ENCRYPTION_UNAVAILABLE');
      expect(restarted.getStatus().lastError?.message).toMatch(/kwallet6/);
      expect(restarted.getStatus().lastError?.message).toMatch(/--password-store/);
      expect(degradedTransport).not.toHaveBeenCalled();
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('refuses a bot that already has a webhook configured and never leaks the token', async () => {
    const { gateway } = setupGatewayHarness({
      transport: vi.fn(async (req) => {
        if (req.url.endsWith('/getMe')) {
          return jsonRes({
            ok: true,
            result: { id: 123456789, is_bot: true, first_name: 'JoyBot', username: 'joy_bot' },
          });
        }
        return jsonRes({
          ok: true,
          result: {
            url: 'https://other.example/webhook',
            has_custom_certificate: false,
            pending_update_count: 1,
          },
        });
      }),
    });

    const res = await gateway.connectBot({ token: TOKEN_A });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('WEBHOOK_PRESENT');
      expect(res.message).not.toContain(TOKEN_A);
      expect(res.message).not.toContain(encodeURIComponent(TOKEN_A));
    }
    expect(JSON.stringify(gateway.getStatus())).not.toContain(TOKEN_A);
  });

  it('rejects untrusted frames, subframes, and untrusted origins for editor registration and outcomes', async () => {
    const { gateway } = setupGatewayHarness();

    expect(
      gateway.registerEditor({
        windowId: 1,
        frameId: 2,
        origin: 'https://evil.example',
        isMainFrame: true,
        sendRequest: vi.fn(),
      }),
    ).toMatchObject({ ok: false, code: 'UNTRUSTED_FRAME' });

    expect(
      gateway.registerEditor({
        windowId: 1,
        frameId: 2,
        origin: 'joy-media-app://renderer',
        isMainFrame: false,
        sendRequest: vi.fn(),
      }),
    ).toMatchObject({ ok: false, code: 'UNTRUSTED_FRAME' });

    const reg = gateway.registerEditor({
      windowId: 1,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
      sendRequest: vi.fn(),
    });
    expect(reg.ok).toBe(true);

    // Unmatched or spoofed outcome from another window/frame is rejected!
    const accepted = gateway.receiveEditorOutcome(
      { windowId: 99, frameId: 1, origin: 'joy-media-app://renderer', isMainFrame: true },
      {
        version: 1,
        requestId: 'req-unknown',
        editorGeneration: 1,
        kind: 'session-list',
        sessions: [],
      },
    );
    expect(accepted).toBe(false);
  });

  it('enforces exclusive bot ownership across duplicate instances and reclaims cleanly after crash lease expiry', async () => {
    const h1 = setupGatewayHarness();
    const res1 = await h1.gateway.connectBot({ token: TOKEN_A });
    expect(res1.ok).toBe(true);

    // Live second gateway pointing at the same profile stateStore cannot steal unexpired ownership!
    const gateway2 = createTelegramGateway({
      profileId: 'default',
      stateStore: h1.stateStore,
      secretStore: h1.secretStore,
      safeStorage: makeFakeSafeStorage(),
      transport: h1.transport,
      nowMs: h1.getNowMs,
      sleep: async () => undefined,
    });
    const res2 = await gateway2.connectBot({ token: TOKEN_A });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe('BOT_ALREADY_OWNED');

    // Simulate crash (no shutdown() called on h1): after lease TTL expires, relaunched instance reclaims!
    h1.advanceMs(65_000);
    const res3 = await gateway2.connectBot({ token: TOKEN_A });
    expect(res3.ok).toBe(true);

    await gateway2.shutdown();
    await h1.gateway.shutdown();
  });

  it('supports two-phase async prompt-accepted -> /status + /stop responsiveness -> deferred prompt-completed delivery', async () => {
    const { gateway, stateStore, sentMessages, getNowMs, advanceMs } = setupGatewayHarness();
    expect((await gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    const sender = {
      windowId: 7,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
    };
    let capturedPromptRequest: ChannelRequest | undefined;
    const stopCalls: ChannelRequest[] = [];

    gateway.registerEditor({
      ...sender,
      sendRequest: (req) => {
        if (req.intent.kind === 'list') {
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [{ grantId: 'grant-1', alias: 'Rough cut', modelLabel: 'GPT-4o mini' }],
          });
        } else if (req.intent.kind === 'select') {
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind-1',
            grantId: req.intent.grantId,
            alias: 'Rough cut',
            modelLabel: 'GPT-4o mini',
          });
        } else if (req.intent.kind === 'prompt') {
          capturedPromptRequest = req;
          // Return prompt-accepted immediately so poller stays free for /status and /stop!
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-accepted',
            bindingId: 'bind-1',
            runId: 'run-async-1',
            epoch: 4,
            userMessageId: 'msg-u-async',
            assistantMessageId: 'msg-a-async',
            stage: 'dispatch-started',
          });
        } else if (req.intent.kind === 'stop') {
          stopCalls.push(req);
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'stopped',
            bindingId: req.intent.bindingId,
            runId: req.intent.runId,
          });
        }
      },
    });

    // Pair + confirm
    const challenge = gateway.beginPairing();
    if (!challenge.ok) throw new Error('expected challenge');
    await gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });

    // Select session
    await gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const pickerMsgId = 100 + sentMessages.length;
    const cbData = (
      sentMessages.at(-1)!.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-3',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose',
        },
        data: cbData,
      },
    });

    // 1. Send prompt -> returns immediately with dispatch-started (non-blocking!)
    advanceMs(2_000);
    const promptDisp = await gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: 'Shorten the blue door opener.',
      },
    });
    expect(promptDisp.stage).toBe('dispatch-started');
    expect(capturedPromptRequest).toBeDefined();

    // 2. While turn is in flight, /status immediately responds with "Running a reply"!
    await gateway.processUpdateForTesting({
      update_id: 5,
      message: {
        message_id: 5,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/status',
      },
    });
    expect(sentMessages.at(-1)?.text).toContain('Running a task');

    // 3. Deferred prompt-completed arrives later from trusted editor -> delivers reply & marks journal delivered!
    const acceptedAsync = gateway.receiveEditorOutcome(sender, {
      version: 1,
      requestId: capturedPromptRequest!.requestId,
      editorGeneration: capturedPromptRequest!.editorGeneration,
      kind: 'prompt-completed',
      bindingId: 'bind-1',
      runId: 'run-async-1',
      messageId: 'msg-a-async',
      text: 'Opening trimmed to 6 seconds in the plan.',
      kindDetail: 'answer',
    });
    expect(acceptedAsync).toBe(true);

    await vi.waitFor(() => {
      expect(sentMessages.at(-1)?.text).toBe('Opening trimmed to 6 seconds in the plan.');
      expect(stateStore.getJournalEntry('123456789', 4)?.stage).toBe('delivered');
    });

    // 4. Start a second async prompt and prove /stop cancels it while in flight!
    advanceMs(2_000);
    await gateway.processUpdateForTesting({
      update_id: 6,
      message: {
        message_id: 6,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: 'Second follow-up.',
      },
    });
    await gateway.processUpdateForTesting({
      update_id: 7,
      message: {
        message_id: 7,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/stop',
      },
    });
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]?.intent).toEqual({
      kind: 'stop',
      bindingId: 'bind-1',
      runId: 'run-async-1',
      epoch: 4,
    });

    await gateway.shutdown();
  });

  it('revokes old pairing & grants on token replacement and wipes credentials/grants cleanly on disconnect', async () => {
    const { gateway, stateStore, secretStore, getNowMs } = setupGatewayHarness();
    const connectedA = await gateway.connectBot({ token: TOKEN_A });
    expect(connectedA.ok).toBe(true);

    // Pair a user via desktop challenge + Telegram /start + desktop confirm
    const challenge = gateway.beginPairing();
    expect(challenge.ok).toBe(true);
    if (!challenge.ok) return;

    await gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    const confirmed = gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });
    expect(confirmed.ok).toBe(true);

    gateway.shareSession({
      grantId: 'grant-a',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-a',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        modelLabel: 'GPT-4o mini',
      },
    });
    expect(stateStore.listActiveGrants('default')).toHaveLength(1);

    // Token replacement revokes old pairing & grants!
    const connectedB = await gateway.connectBot({ token: TOKEN_B });
    expect(connectedB.ok).toBe(true);
    expect(stateStore.getActivePairing('default', '123456789')).toBeUndefined();
    expect(stateStore.getActivePairing('default', '987654321')).toBeUndefined();
    expect(stateStore.listActiveGrants('default')).toEqual([]);

    // Status snapshot must NEVER contain either token (raw or encoded)
    const statusJson = JSON.stringify(gateway.getStatus());
    expect(statusJson).not.toContain(TOKEN_A);
    expect(statusJson).not.toContain(TOKEN_B);
    expect(statusJson).not.toContain(encodeURIComponent(TOKEN_B));

    // Full disconnect deletes token from secretStore & disables bot
    await gateway.disconnect();
    expect(gateway.getStatus()).toMatchObject({
      enabled: false,
      connected: false,
      polling: false,
    });
    expect(await secretStore.get('joy.telegram.bot.default')).toBeNull();
  });

  it('runs a full paired round-trip through validated ChannelRequest/ChannelOutcome and stops traffic on local-only policy', async () => {
    const { gateway, sentMessages, getNowMs, advanceMs } = setupGatewayHarness();
    expect((await gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    // Register trusted main-frame editor
    const editorRequests: ChannelRequest[] = [];
    const reg = gateway.registerEditor({
      windowId: 7,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
      sendRequest: (req) => {
        editorRequests.push(req);
        let outcome: ChannelOutcome;
        if (req.intent.kind === 'list') {
          outcome = {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [{ grantId: 'grant-1', alias: 'Rough cut', modelLabel: 'GPT-4o mini' }],
          };
        } else if (req.intent.kind === 'select') {
          outcome = {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind-1',
            grantId: req.intent.grantId,
            alias: 'Rough cut',
            modelLabel: 'GPT-4o mini',
          };
        } else {
          outcome = {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-completed',
            bindingId: 'bind-1',
            runId: 'run-1',
            messageId: 'msg-a-1',
            text: 'Cut the blue door opener to six seconds.',
            kindDetail: 'answer',
          };
        }
        gateway.receiveEditorOutcome(
          { windowId: 7, frameId: 1, origin: 'joy-media-app://renderer', isMainFrame: true },
          outcome,
        );
      },
    });
    expect(reg.ok).toBe(true);

    // Pair + confirm + share
    const challenge = gateway.beginPairing();
    expect(challenge.ok).toBe(true);
    if (!challenge.ok) return;
    await gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    expect(
      gateway.confirmPairing({
        challengeId: challenge.challengeId,
        confirmationCode: challenge.confirmationCode,
      }).ok,
    ).toBe(true);

    // /sessions -> tap button -> send follow-up
    await gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const pickerMsgId = 100 + sentMessages.length;
    const cbData = (
      sentMessages.at(-1)!.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;

    await gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-3',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose',
        },
        data: cbData,
      },
    });

    advanceMs(2_000);
    await gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: 'Shorten that opener.',
      },
    });

    expect(sentMessages.at(-1)?.text).toBe('Cut the blue door opener to six seconds.');
    expect(editorRequests.map((r) => r.intent.kind)).toEqual(['list', 'select', 'prompt']);

    // Enabling local-only policy immediately stops polling & blocks outbound traffic
    gateway.setLocalOnlyPolicy(true);
    expect(gateway.getStatus().polling).toBe(false);
    expect(gateway.getStatus().localOnly).toBe(true);

    await gateway.shutdown();
  });

  it('persists localOnly across gateway restart so startIfEnabled makes zero transport calls', async () => {
    const h = setupGatewayHarness();
    expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);
    h.gateway.setLocalOnlyPolicy(true);
    await h.gateway.shutdown();

    // Simulate desktop restart with a fresh gateway on the same SQLite stateStore & secretStore
    const restartTransport = vi.fn<TelegramHttpTransport>();
    const restarted = createTelegramGateway({
      profileId: 'default',
      stateStore: h.stateStore,
      secretStore: h.secretStore,
      safeStorage: makeFakeSafeStorage(),
      transport: restartTransport,
      nowMs: h.getNowMs,
      sleep: async () => undefined,
    });

    expect(restarted.getStatus().localOnly).toBe(true);
    await restarted.startIfEnabled();
    expect(restarted.getStatus().polling).toBe(false);
    expect(restartTransport).not.toHaveBeenCalled();
  });

  it('handles same-tick user-saved -> dispatch-started -> prompt-completed without dropping outcomes or regressing journal stage', async () => {
    const { gateway, stateStore, sentMessages, getNowMs, advanceMs } = setupGatewayHarness();
    expect((await gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    const sender = {
      windowId: 9,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
    };

    gateway.registerEditor({
      ...sender,
      sendRequest: (req) => {
        if (req.intent.kind === 'list') {
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [{ grantId: 'grant-1', alias: 'Rough cut', modelLabel: 'GPT-4o mini' }],
          });
        } else if (req.intent.kind === 'select') {
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind-1',
            grantId: req.intent.grantId,
            alias: 'Rough cut',
            modelLabel: 'GPT-4o mini',
          });
        } else if (req.intent.kind === 'prompt') {
          // Emit ALL THREE outcomes synchronously in the exact same tick!
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-accepted',
            bindingId: 'bind-1',
            runId: 'run-sametick-1',
            epoch: 2,
            userMessageId: 'msg-u-st',
            assistantMessageId: 'msg-a-st',
            stage: 'user-saved',
          });
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-accepted',
            bindingId: 'bind-1',
            runId: 'run-sametick-1',
            epoch: 2,
            userMessageId: 'msg-u-st',
            assistantMessageId: 'msg-a-st',
            stage: 'dispatch-started',
          });
          gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-completed',
            bindingId: 'bind-1',
            runId: 'run-sametick-1',
            messageId: 'msg-a-st',
            text: 'Same-tick reply delivered cleanly.',
            kindDetail: 'answer',
          });
        }
      },
    });

    const challenge = gateway.beginPairing();
    if (!challenge.ok) throw new Error('expected challenge');
    await gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });
    await gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const pickerMsgId = 100 + sentMessages.length;
    const cbData = (
      sentMessages.at(-1)!.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-3',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose',
        },
        data: cbData,
      },
    });

    advanceMs(2_000);
    const disp = await gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: 'Same-tick test prompt.',
      },
    });

    // Simulate poller advancing offset with the returned disposition right after handleUpdate
    stateStore.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '123456789',
      updateId: 4,
      requestId: disp.requestId,
      operationId: disp.operationId,
      stage: disp.stage,
      ...(disp.disposition !== undefined ? { disposition: disp.disposition } : {}),
    });

    await vi.waitFor(() => {
      expect(sentMessages.at(-1)?.text).toBe('Same-tick reply delivered cleanly.');
      expect(stateStore.getJournalEntry('123456789', 4)?.stage).toBe('delivered');
    });

    // Even a late poller disposition with an earlier stage must never regress 'delivered'!
    stateStore.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '123456789',
      updateId: 4,
      requestId: disp.requestId,
      operationId: disp.operationId,
      stage: 'user-saved',
      disposition: 'prompt-in-flight',
    });
    expect(stateStore.getJournalEntry('123456789', 4)?.stage).toBe('delivered');

    await gateway.shutdown();
  });

  it('rolls enabled back to false if poller startup fails during connectBot', async () => {
    let webhookCalls = 0;
    const { gateway, stateStore } = setupGatewayHarness({
      transport: vi.fn(async (req) => {
        if (req.url.endsWith('/getMe')) {
          return jsonRes({
            ok: true,
            result: { id: 123456789, is_bot: true, first_name: 'JoyBotA', username: 'joy_bot_a' },
          });
        }
        if (req.url.endsWith('/getWebhookInfo')) {
          webhookCalls += 1;
          // 1st call (connectBot precheck) succeeds; 2nd call (poller start) detects webhook appeared!
          return jsonRes({
            ok: true,
            result: {
              url: webhookCalls === 1 ? '' : 'https://other.example/hook',
              has_custom_certificate: false,
              pending_update_count: 0,
            },
          });
        }
        return jsonRes({ ok: true, result: [] });
      }),
    });

    const res = await gateway.connectBot({ token: TOKEN_A });
    expect(res.ok).toBe(false);
    expect(stateStore.getBotConfig('default')?.enabled).toBe(false);
    expect(gateway.getStatus().enabled).toBe(false);
  });

  it('R1: revokes grants atomically on unpair/replacement/re-pair, suppresses mid-turn delivery on revoke, and lets B share freshly', async () => {
    const h = setupGatewayHarness();
    expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    const sender = {
      windowId: 12,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
    };
    const project = { catalogProjectId: 'cat-1', timelineProjectId: 'tl-1' };
    let pendingPromptReq: ChannelRequest | undefined;
    const modelSelectCalls: string[] = [];

    h.gateway.registerEditor({
      ...sender,
      sendRequest: (req) => {
        if (req.intent.kind === 'list') {
          const active = h.gateway.listSessionGrants(project);
          h.gateway.receiveEditorOutcome(sender, {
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
        } else if (req.intent.kind === 'select') {
          const targetGrantId = req.intent.grantId;
          modelSelectCalls.push(targetGrantId);
          const found = h.gateway
            .listSessionGrants(project)
            .find((g) => g.grantId === targetGrantId);
          if (!found) {
            h.gateway.receiveEditorOutcome(sender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'refused',
              code: 'GRANT_NOT_FOUND',
              message: 'Grant not found.',
            });
            return;
          }
          h.gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: `bind-${found.grantId}`,
            grantId: found.grantId,
            alias: found.alias,
            modelLabel: found.approvedRoute.modelLabel,
          });
        } else if (req.intent.kind === 'prompt') {
          pendingPromptReq = req;
          h.gateway.receiveEditorOutcome(sender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'prompt-accepted',
            bindingId: req.intent.bindingId,
            runId: 'run-r1-1',
            epoch: 1,
            userMessageId: 'u-r1-1',
            assistantMessageId: 'a-r1-1',
            stage: 'dispatch-started',
          });
        }
      },
    });

    const pairAccount = async (userId: string, updateId: number) => {
      const c = h.gateway.beginPairing();
      expect(c.ok).toBe(true);
      if (!c.ok) throw new Error('expected challenge');
      await h.gateway.processUpdateForTesting({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: userId, type: 'private' },
          from: { id: userId, is_bot: false, first_name: `User${userId}` },
          text: `/start ${c.startToken}`,
        },
      });
      const confirmed = h.gateway.confirmPairing({
        challengeId: c.challengeId,
        confirmationCode: c.confirmationCode,
      });
      expect(confirmed.ok).toBe(true);
    };

    // Pair A, share two sessions, start a turn on grant-a1
    await pairAccount('111', 1);
    const route = {
      connectionId: 'conn-1',
      profileId: 'conn-1',
      provider: 'openai',
      modelId: 'gpt-test',
      modelLabel: 'GPT Test',
    };
    h.gateway.shareSession({
      ...project,
      grantId: 'grant-a1',
      sessionId: 'sess-a1',
      alias: 'Secret A1',
      approvedRoute: route,
    });
    h.gateway.shareSession({
      ...project,
      grantId: 'grant-a2',
      sessionId: 'sess-a2',
      alias: 'Secret A2',
      approvedRoute: route,
    });
    expect(h.gateway.listSessionGrants(project)).toHaveLength(2);

    // Revoking unrelated session grant-a2 leaves grant-a1 intact
    expect(h.gateway.revokeSessionGrant('grant-a2')).toBe(true);
    expect(h.gateway.listSessionGrants(project).map((g) => g.grantId)).toEqual(['grant-a1']);

    // A lists & selects grant-a1, starts an in-flight turn
    await h.gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '111', type: 'private' },
        from: { id: '111', is_bot: false, first_name: 'User111' },
        text: '/sessions',
      },
    });
    const pickerMsgId = 100 + h.sentMessages.length;
    const cbDataA = (
      h.sentMessages.at(-1)!.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await h.gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-a',
        from: { id: '111', is_bot: false, first_name: 'User111' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '111', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose',
        },
        data: cbDataA,
      },
    });
    h.advanceMs(2_000);
    await h.gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '111', type: 'private' },
        from: { id: '111', is_bot: false, first_name: 'User111' },
        text: 'Private question from A',
      },
    });
    expect(pendingPromptReq).toBeDefined();

    // Revoke A during the in-flight turn!
    const sentBeforeRevoke = h.sentMessages.length;
    expect(h.gateway.revokePairing()).toBe(true);
    expect(h.gateway.listSessionGrants(project)).toEqual([]);

    // Late completion outcome from A's in-flight turn MUST be dropped (zero delivery!)
    const lateAccepted = h.gateway.receiveEditorOutcome(sender, {
      version: 1,
      requestId: pendingPromptReq!.requestId,
      editorGeneration: pendingPromptReq!.editorGeneration,
      kind: 'prompt-completed',
      bindingId: 'bind-grant-a1',
      runId: 'run-r1-1',
      messageId: 'a-r1-1',
      text: 'Private answer meant only for A',
      kindDetail: 'answer',
    });
    expect(lateAccepted).toBe(false);
    expect(h.sentMessages.length).toBe(sentBeforeRevoke);

    // Pair B on the same bot: B gets ZERO previous aliases and cannot select A's callback
    h.advanceMs(600_000);
    await pairAccount('222', 5);
    expect(h.gateway.listSessionGrants(project)).toEqual([]);

    await h.gateway.processUpdateForTesting({
      update_id: 6,
      message: {
        message_id: 6,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '222', type: 'private' },
        from: { id: '222', is_bot: false, first_name: 'User222' },
        text: '/sessions',
      },
    });
    expect(h.sentMessages.at(-1)?.text).not.toContain('Secret A1');
    expect(h.sentMessages.at(-1)?.text).toContain('<b>No Shared Conversations</b>');

    // Replaying A's old callback button as B must be rejected with zero select dispatch
    const selectsBeforeReplay = modelSelectCalls.length;
    await h.gateway.processUpdateForTesting({
      update_id: 7,
      callback_query: {
        id: 'cbq-replay-b',
        from: { id: '222', is_bot: false, first_name: 'User222' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '222', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose',
        },
        data: cbDataA,
      },
    });
    expect(modelSelectCalls.length).toBe(selectsBeforeReplay);

    // Fresh share to B works cleanly
    h.gateway.shareSession({
      ...project,
      grantId: 'grant-b1',
      sessionId: 'sess-b1',
      alias: 'Fresh B1',
      approvedRoute: route,
    });
    expect(h.gateway.listSessionGrants(project).map((g) => g.grantId)).toEqual(['grant-b1']);

    await h.gateway.shutdown();
  });

  it('R3: publishes sanitized status events on Start claim, expiry, cancel, supersede, and confirm without reopening settings', async () => {
    const events: Array<{ status: string; confirmed: boolean; challengeId?: string }> = [];
    let nowMs = 1_734_740_000_000;
    const localDb = new LocalDatabase({ filePath: ':memory:' });
    const stateDb = new DatabaseSync(':memory:');
    const stateStore = new SqliteTelegramStateStore(stateDb, {
      now: () => new Date(nowMs).toISOString(),
      nowMs: () => nowMs,
    });
    const safeStorage = makeFakeSafeStorage();
    const secretStore = createElectronSecretStore(localDb, safeStorage as SafeStorageLike);
    let queuedUpdates: unknown[] = [];
    const sent: Array<{ text: string }> = [];
    const transport: TelegramHttpTransport = vi.fn(async (req) => {
      if (req.url.endsWith('/getMe')) {
        return jsonRes({
          ok: true,
          result: { id: 123456789, is_bot: true, first_name: 'JoyBotA', username: 'joy_bot_a' },
        });
      }
      if (req.url.endsWith('/getWebhookInfo')) {
        return jsonRes({
          ok: true,
          result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
        });
      }
      if (req.url.endsWith('/getUpdates')) {
        const batch = queuedUpdates;
        queuedUpdates = [];
        if (batch.length === 0) {
          return await new Promise<TelegramHttpResponse>((_, reject) => {
            req.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        return jsonRes({ ok: true, result: batch });
      }
      if (req.url.endsWith('/sendMessage')) {
        const body = JSON.parse(req.body) as { chat_id: string; text: string };
        sent.push({ text: body.text });
        return jsonRes({
          ok: true,
          result: {
            message_id: 101,
            date: Math.floor(nowMs / 1000),
            chat: { id: Number(body.chat_id), type: 'private' },
          },
        });
      }
      return jsonRes({ ok: true, result: true });
    });

    const gateway = createTelegramGateway({
      profileId: 'default',
      stateStore,
      secretStore,
      safeStorage,
      transport,
      nowMs: () => nowMs,
      sleep: async () => undefined,
      onStatusChange: (s) => {
        expect(JSON.stringify(s)).not.toContain(TOKEN_A);
        events.push({
          status: s.pairing.challenge.status,
          confirmed: s.pairing.confirmed,
          ...(s.pairing.challenge.challengeId !== undefined
            ? { challengeId: s.pairing.challenge.challengeId }
            : {}),
        });
      },
    });

    try {
      expect((await gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);
      gateway.pause();
      const c1 = gateway.beginPairing();
      expect(c1.ok).toBe(true);
      if (!c1.ok) return;

      // Supersede c1 with c2; replaying c1 must NOT claim or emit awaiting-confirmation
      const c2 = gateway.beginPairing();
      expect(c2.ok).toBe(true);
      if (!c2.ok) return;
      queuedUpdates.push({
        update_id: 1,
        message: {
          message_id: 1,
          date: Math.floor(nowMs / 1000),
          chat: { id: 111, type: 'private' },
          from: { id: 111, is_bot: false, first_name: 'Hadi' },
          text: `/start ${c1.startToken}`,
        },
      });
      events.splice(0);
      await gateway.resume();
      await vi.waitFor(() => expect(sent.length).toBe(1));
      expect(gateway.getStatus().pairing.challenge.status).toBe('challenge-active');
      expect(events.some((e) => e.status === 'awaiting-confirmation')).toBe(false);

      // Pause and queue valid Start for c2 -> poller receives Start -> status listener immediately hears awaiting-confirmation!
      gateway.pause();
      queuedUpdates.push({
        update_id: 2,
        message: {
          message_id: 2,
          date: Math.floor(nowMs / 1000),
          chat: { id: 111, type: 'private' },
          from: { id: 111, is_bot: false, first_name: 'Hadi' },
          text: `/start ${c2.startToken}`,
        },
      });
      events.splice(0);
      await gateway.resume();
      await vi.waitFor(() => expect(sent.length).toBe(2));
      expect(gateway.getStatus().pairing.challenge.status).toBe('awaiting-confirmation');
      expect(gateway.getStatus().pairing.confirmed).toBe(false);
      expect(events.some((e) => e.status === 'awaiting-confirmation' && !e.confirmed)).toBe(true);

      // Cancel clears challenge and emits idle
      events.splice(0);
      gateway.cancelPairing();
      expect(gateway.getStatus().pairing.challenge.status).toBe('idle');
      expect(events.at(-1)?.status).toBe('idle');

      // Expiry clears challenge and emits idle without granting access
      const c3 = gateway.beginPairing();
      expect(c3.ok).toBe(true);
      if (!c3.ok) return;
      nowMs += 6 * 60 * 1000;
      events.splice(0);
      expect(
        gateway.confirmPairing({
          challengeId: c3.challengeId,
          confirmationCode: c3.confirmationCode,
        }).ok,
      ).toBe(false);
      expect(gateway.getStatus().pairing.challenge.status).toBe('idle');
      expect(gateway.getStatus().pairing.confirmed).toBe(false);
      expect(events.some((e) => e.status === 'idle')).toBe(true);
    } finally {
      await gateway.shutdown();
    }
  });

  it('R6: tracks policy suspension separately from manual pause, enables explicit single-poller Resume after leaving local-only, preserves manual pause across restarts/wake, and never enables disconnected bots', async () => {
    // 1. Disconnected bot stays disabled across local-only toggle
    const disconnectedHarness = setupGatewayHarness();
    disconnectedHarness.gateway.setLocalOnlyPolicy(true);
    disconnectedHarness.gateway.setLocalOnlyPolicy(false);
    expect(disconnectedHarness.gateway.getStatus()).toMatchObject({
      enabled: false,
      paused: false,
      polling: false,
      localOnly: false,
    });
    expect(disconnectedHarness.transport).not.toHaveBeenCalled();

    // 2. Running bot stops on local-only, becomes explicitly resumable on clear, and concurrent Resume starts one poller
    let getUpdatesCount = 0;
    const h = setupGatewayHarness({
      transport: vi.fn(async (req) => {
        if (req.url.endsWith('/getMe')) {
          return jsonRes({
            ok: true,
            result: { id: 123456789, is_bot: true, first_name: 'JoyBotA', username: 'joy_bot_a' },
          });
        }
        if (req.url.endsWith('/getWebhookInfo')) {
          return jsonRes({
            ok: true,
            result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
          });
        }
        if (req.url.endsWith('/getUpdates')) {
          getUpdatesCount += 1;
          return await new Promise<TelegramHttpResponse>((_, reject) => {
            req.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        return jsonRes({ ok: true, result: true });
      }),
    });

    try {
      expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);
      expect(h.gateway.getStatus()).toMatchObject({ enabled: true, polling: true, paused: false });
      const callsBeforeBlock = (h.transport as ReturnType<typeof vi.fn>).mock.calls.length;

      // Enable local-only -> stops polling and marks policy suspension; zero Bot API calls while blocked
      h.gateway.setLocalOnlyPolicy(true);
      h.gateway.setLocalOnlyPolicy(true); // idempotent repeat
      expect(h.gateway.getStatus()).toMatchObject({
        enabled: true,
        localOnly: true,
        polling: false,
        paused: true,
        pauseReason: 'local-only',
      });
      expect((await h.gateway.resume()).ok).toBe(false);
      expect((h.transport as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeBlock);

      // Clear local-only -> stays explicitly resumable (`paused: true, pauseReason: 'local-only'`), zero implicit polls
      h.gateway.setLocalOnlyPolicy(false);
      h.gateway.setLocalOnlyPolicy(false); // idempotent repeat
      expect(h.gateway.getStatus()).toMatchObject({
        enabled: true,
        localOnly: false,
        polling: false,
        paused: true,
        pauseReason: 'local-only',
      });
      expect((h.transport as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeBlock);

      // System wake while policy-paused must NOT silently start polling
      await h.gateway.onSystemResume();
      expect(h.gateway.getStatus().polling).toBe(false);

      // Deliberate concurrent Resume starts EXACTLY ONE poller
      const updatesBeforeResume = getUpdatesCount;
      const [r1, r2] = await Promise.all([h.gateway.resume(), h.gateway.resume()]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(h.gateway.getStatus()).toMatchObject({
        enabled: true,
        localOnly: false,
        polling: true,
        paused: false,
      });
      expect(getUpdatesCount - updatesBeforeResume).toBe(1);

      // Manual pause survives local-only ON -> OFF and restart without auto-starting
      h.gateway.pause();
      expect(h.gateway.getStatus()).toMatchObject({
        paused: true,
        pauseReason: 'manual',
        polling: false,
      });
      h.gateway.setLocalOnlyPolicy(true);
      h.gateway.setLocalOnlyPolicy(false);
      expect(h.gateway.getStatus()).toMatchObject({
        enabled: true,
        localOnly: false,
        paused: true,
        pauseReason: 'manual',
        polling: false,
      });
      await h.gateway.shutdown();

      const restartTransport = vi.fn<TelegramHttpTransport>();
      const restarted = createTelegramGateway({
        profileId: 'default',
        stateStore: h.stateStore,
        secretStore: h.secretStore,
        safeStorage: makeFakeSafeStorage(),
        transport: restartTransport,
        nowMs: h.getNowMs,
        sleep: async () => undefined,
      });
      await restarted.startIfEnabled();
      expect(restarted.getStatus()).toMatchObject({
        enabled: true,
        paused: true,
        pauseReason: 'manual',
        polling: false,
      });
      expect(restartTransport).not.toHaveBeenCalled();
    } finally {
      await h.gateway.shutdown();
    }
  });

  it('Priority 1: clears timer and resolves NOT_REGISTERED immediately when sendRequest returns false or throws Object has been destroyed', async () => {
    vi.useFakeTimers();
    try {
      const h = setupGatewayHarness();
      expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

      const challenge = h.gateway.beginPairing();
      if (!challenge.ok) throw new Error('expected challenge');
      await h.gateway.processUpdateForTesting({
        update_id: 1,
        message: {
          message_id: 1,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '555666', is_bot: false, first_name: 'Hadi' },
          text: `/start ${challenge.startToken}`,
        },
      });
      h.gateway.confirmPairing({
        challengeId: challenge.challengeId,
        confirmationCode: challenge.confirmationCode,
      });

      // Case 1: sendRequest returns false (retired/destroyed frame)
      h.gateway.registerEditor({
        windowId: 11,
        frameId: 1,
        origin: 'joy-media-app://renderer',
        isMainFrame: true,
        sendRequest: () => false,
      });
      const disp1 = await h.gateway.processUpdateForTesting({
        update_id: 2,
        message: {
          message_id: 2,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '555666', is_bot: false, first_name: 'Hadi' },
          text: '/sessions',
        },
      });
      expect(disp1.stage).toBe('rejected');
      expect(h.gateway.getStatus().editorRegistered).toBe(false);

      // Case 2: sendRequest throws Electron TypeError('Object has been destroyed')
      h.gateway.registerEditor({
        windowId: 12,
        frameId: 1,
        origin: 'joy-media-app://renderer',
        isMainFrame: true,
        sendRequest: () => {
          throw new TypeError('Object has been destroyed');
        },
      });
      const disp2 = await h.gateway.processUpdateForTesting({
        update_id: 3,
        message: {
          message_id: 3,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '555666', is_bot: false, first_name: 'Hadi' },
          text: '/sessions',
        },
      });
      expect(disp2.stage).toBe('rejected');
      expect(h.gateway.getStatus().editorRegistered).toBe(false);
      await h.gateway.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Priority 1: unregisters cleanly on shutdown with pending poll & editor request and reopens with no duplicate poller or stale lock', async () => {
    const h = setupGatewayHarness();
    expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    const challenge = h.gateway.beginPairing();
    if (!challenge.ok) throw new Error('expected challenge');
    await h.gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    h.gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });

    let requestSent = false;
    h.gateway.registerEditor({
      windowId: 21,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
      sendRequest: () => {
        requestSent = true;
        return true;
      },
    });

    // Repeated/mismatched unregister for an old window must NOT disturb window 21
    h.gateway.unregisterEditor(99);
    expect(h.gateway.getStatus().editorRegistered).toBe(true);

    const pendingUpdatePromise = h.gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    expect(requestSent).toBe(true);

    // Clean shutdown aborts poll, rejects pending request immediately (no hang!), and releases owner lock
    await h.gateway.shutdown();
    const settled = await pendingUpdatePromise;
    expect(settled.stage).toBe('rejected');
    expect(h.gateway.getStatus().polling).toBe(false);
    expect(h.gateway.getStatus().editorRegistered).toBe(false);
    expect(h.stateStore.getBotConfig('default')?.ownerLockId).toBeUndefined();

    // Clean restart immediately acquires ownership without duplicate poller or stale lock
    const reopened = createTelegramGateway({
      profileId: 'default',
      stateStore: h.stateStore,
      secretStore: h.secretStore,
      safeStorage: makeFakeSafeStorage(),
      transport: h.transport,
      nowMs: h.getNowMs,
      sleep: async () => undefined,
    });
    await reopened.startIfEnabled();
    expect(reopened.getStatus().polling).toBe(true);
    await reopened.shutdown();
  });

  it('Priority 2: authorizes single-use expiring remote ACP execution, rejects forged/substituted/replayed/exact-with-history requests, and cancels active remote runs on revocation', async () => {
    const cancelledRuns: ActiveRemoteAcpRunRef[] = [];
    const h = setupGatewayHarness({
      onCancelRemoteAcpRun: (run) => {
        cancelledRuns.push(run);
      },
    });
    expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    const challenge = h.gateway.beginPairing();
    if (!challenge.ok) throw new Error('expected challenge');
    await h.gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    h.gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });

    // Share one ACP exact grant and one provider grant
    const acpGrant = h.gateway.shareSession({
      grantId: 'grant-acp-exact',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-acp-1',
      alias: 'Qwen Pass',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        configGeneration: 1,
        continuationMode: 'exact',
        bindingRefId: 'bind-ref-1',
        bindingRevision: 1,
        policy: 'replies-only',
      },
    });
    expect(acpGrant.status).toBe('active');
    h.gateway.shareSession({
      grantId: 'grant-provider-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-prov-1',
      alias: 'OpenAI Chat',
      approvedRoute: {
        engineKind: 'provider',
        connectionId: 'conn-1',
        profileId: 'conn-1',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        modelLabel: 'GPT-4o mini',
      },
    });

    const sentRequests: ChannelRequest[] = [];
    const editorSender = {
      windowId: 41,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
    };
    const reg = h.gateway.registerEditor({
      ...editorSender,
      sendRequest: (req) => {
        sentRequests.push(req);
        if (req.intent.kind === 'list') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId: 'grant-acp-exact',
                alias: 'Qwen Pass',
                modelLabel: 'Qwen Code · Qwen3.8-Flash',
                routeKind: 'acp',
                continuationMode: 'exact',
              },
              {
                grantId: 'grant-provider-1',
                alias: 'OpenAI Chat',
                modelLabel: 'GPT-4o mini',
                routeKind: 'provider',
              },
            ],
          });
        } else if (req.intent.kind === 'select') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: `bind-${req.intent.grantId}`,
            grantId: req.intent.grantId,
            alias: req.intent.grantId === 'grant-acp-exact' ? 'Qwen Pass' : 'OpenAI Chat',
            modelLabel:
              req.intent.grantId === 'grant-acp-exact'
                ? 'Qwen Code · Qwen3.8-Flash'
                : 'GPT-4o mini',
            routeKind: req.intent.grantId === 'grant-acp-exact' ? 'acp' : 'provider',
            ...(req.intent.grantId === 'grant-acp-exact'
              ? { continuationMode: 'exact' as const }
              : {}),
          });
        }
        return true;
      },
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) throw new Error('expected reg ok');
    const grantGen = h.gateway.getStatus().grantGeneration;

    // Bind the ACP session via /sessions + button tap
    await h.gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const pickerMarkup = h.sentMessages.at(-1)?.replyMarkup as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    const pickerMsgId = 100 + h.sentMessages.length;
    await h.gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-acp-1',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose a shared conversation:',
        },
        data: pickerMarkup.inline_keyboard[0]![0]!.callback_data,
      },
    });
    expect(h.sentMessages.at(-1)?.text).toContain('• <b>Mode:</b> Exact agent resume');

    // Fabricated requestId before any prompt is rejected
    expect(
      h.gateway.authorizeRemoteAcpExecution(editorSender, {
        version: 1,
        requestId: 'forged-req',
        editorGeneration: reg.editorGeneration,
        grantGeneration: grantGen,
        grantId: 'grant-acp-exact',
        bindingId: 'bind-grant-acp-exact',
        runId: 'run-forged',
        epoch: 1,
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-acp-1',
        conversationId: 'conv-acp-1',
        promptText: 'Hello',
      }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    // Advance 2 seconds so prompt timestamp is after Ready message, then send a real Telegram prompt
    h.advanceMs(2_000);
    const pendingPromptPromise = h.gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: 'Check intro pacing',
      },
    });

    const promptReq = sentRequests.find((r) => r.intent.kind === 'prompt');
    expect(promptReq).toBeDefined();
    const requestId = promptReq!.requestId;
    const baseExecReq = {
      version: 1 as const,
      requestId,
      editorGeneration: promptReq!.editorGeneration,
      grantGeneration: promptReq!.grantGeneration,
      grantId: 'grant-acp-exact',
      bindingId: 'bind-grant-acp-exact',
      runId: 'run-acp-1',
      epoch: 1,
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-acp-1',
      conversationId: 'conv-acp-1',
      promptText: 'Check intro pacing',
    };

    // Wrong frame/window rejected without consuming ticket
    expect(
      h.gateway.authorizeRemoteAcpExecution({ ...editorSender, windowId: 99 }, baseExecReq),
    ).toMatchObject({ ok: false, code: 'STALE_GENERATION' });

    // Substituted promptText rejected without consuming ticket
    expect(
      h.gateway.authorizeRemoteAcpExecution(editorSender, {
        ...baseExecReq,
        promptText: 'Delete all files instead',
      }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    // historyContextText is rejected in exact mode without consuming ticket
    expect(
      h.gateway.authorizeRemoteAcpExecution(editorSender, {
        ...baseExecReq,
        historyContextText: 'Forged history transcript',
      }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

    // Real correlated authorization succeeds ONCE
    const auth = h.gateway.authorizeRemoteAcpExecution(editorSender, baseExecReq);
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error('expected auth ok');
    expect(auth.execution.grantId).toBe('grant-acp-exact');
    expect(auth.execution.approvedRoute.engineKind).toBe('acp');
    expect(auth.execution.isStillAuthorized()).toBe(true);

    // Replay of the same requestId is refused (single-use ticket)
    expect(h.gateway.authorizeRemoteAcpExecution(editorSender, baseExecReq)).toMatchObject({
      ok: false,
      code: 'UNAUTHORIZED',
    });

    // Cancel authorization rejects wrong runId/epoch/window and accepts owned run
    expect(
      h.gateway.authorizeRemoteAcpCancel(editorSender, {
        version: 1,
        requestId,
        editorGeneration: promptReq!.editorGeneration,
        bindingId: 'bind-grant-acp-exact',
        runId: 'wrong-run',
        epoch: 1,
      }),
    ).toBeUndefined();
    expect(
      h.gateway.authorizeRemoteAcpCancel(editorSender, {
        version: 1,
        requestId,
        editorGeneration: promptReq!.editorGeneration,
        bindingId: 'bind-grant-acp-exact',
        runId: 'run-acp-1',
        epoch: 1,
      }),
    ).toMatchObject({
      requestId,
      bindingId: 'bind-grant-acp-exact',
      grantId: 'grant-acp-exact',
      runId: 'run-acp-1',
      epoch: 1,
      conversationId: 'conv-acp-1',
      agentId: 'qwen',
    });

    // Revoking the grant flips isStillAuthorized() to false AND fires onCancelRemoteAcpRun
    expect(h.gateway.revokeSessionGrant('grant-acp-exact')).toBe(true);
    expect(auth.execution.isStillAuthorized()).toBe(false);
    expect(cancelledRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId,
          bindingId: 'bind-grant-acp-exact',
          grantId: 'grant-acp-exact',
          runId: 'run-acp-1',
          epoch: 1,
          conversationId: 'conv-acp-1',
          agentId: 'qwen',
        }),
      ]),
    );

    h.gateway.completeRemoteAcpExecution(requestId);
    h.gateway.receiveEditorOutcome(editorSender, {
      version: 1,
      requestId,
      editorGeneration: promptReq!.editorGeneration,
      kind: 'refused',
      code: 'GRANT_REVOKED',
      message: 'Session share was revoked.',
    });
    await pendingPromptPromise;

    // Expired ticket (> 90s) is rejected
    h.gateway.shareSession({
      grantId: 'grant-acp-exp',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-acp-exp',
      alias: 'Expiring Pass',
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
    h.gateway.unregisterEditor(41);
    const sent2: ChannelRequest[] = [];
    const reg2 = h.gateway.registerEditor({
      ...editorSender,
      sendRequest: (req) => {
        sent2.push(req);
        if (req.intent.kind === 'list') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId: 'grant-acp-exp',
                alias: 'Expiring Pass',
                modelLabel: 'Qwen Code · Qwen3.8-Flash',
                routeKind: 'acp',
                continuationMode: 'history',
              },
            ],
          });
        } else if (req.intent.kind === 'select') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind-exp',
            grantId: 'grant-acp-exp',
            alias: 'Expiring Pass',
            modelLabel: 'Qwen Code · Qwen3.8-Flash',
            routeKind: 'acp',
            continuationMode: 'history',
          });
        }
        return true;
      },
    });
    expect(reg2.ok).toBe(true);
    await h.gateway.processUpdateForTesting({
      update_id: 6,
      message: {
        message_id: 6,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const expMarkup = h.sentMessages.at(-1)?.replyMarkup as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    const expPickerMsgId = 100 + h.sentMessages.length;
    await h.gateway.processUpdateForTesting({
      update_id: 7,
      callback_query: {
        id: 'cbq-acp-exp',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: expPickerMsgId,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose a shared conversation:',
        },
        data: expMarkup.inline_keyboard[0]![0]!.callback_data,
      },
    });
    h.advanceMs(2_000);
    const expPromptPromise = h.gateway.processUpdateForTesting({
      update_id: 8,
      message: {
        message_id: 8,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: 'Summarize notes',
      },
    });
    const expReq = sent2.find((r) => r.intent.kind === 'prompt')!;
    h.advanceMs(95_000);
    expect(
      h.gateway.authorizeRemoteAcpExecution(editorSender, {
        version: 1,
        requestId: expReq.requestId,
        editorGeneration: expReq.editorGeneration,
        grantGeneration: expReq.grantGeneration,
        grantId: 'grant-acp-exp',
        bindingId: 'bind-exp',
        runId: 'run-exp-1',
        epoch: 1,
        catalogProjectId: 'cat-1',
        timelineProjectId: 'tl-1',
        sessionId: 'sess-acp-exp',
        conversationId: 'conv-acp-exp',
        promptText: 'Summarize notes',
      }),
    ).toMatchObject({ ok: false, code: 'STALE_GENERATION' });

    await h.gateway.shutdown();
    await expPromptPromise;
  });

  it('P2-1 & Nit-2: promotes history ACP grant to exact in place without detaching live binding and cancels active runs unconditionally on revokeSessionGrant', async () => {
    const cancelledRuns: ActiveRemoteAcpRunRef[] = [];
    const h = setupGatewayHarness({
      onCancelRemoteAcpRun: (run) => {
        cancelledRuns.push(run);
      },
    });
    expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    const challenge = h.gateway.beginPairing();
    if (!challenge.ok) throw new Error('expected challenge');
    await h.gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    h.gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });

    h.gateway.shareSession({
      grantId: 'grant-acp-hist',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-hist-1',
      alias: 'Legacy Thread',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen4-max',
        modelLabel: 'Qwen Code · Qwen4-Max',
        configGeneration: 1,
        continuationMode: 'history',
        policy: 'replies-only',
      },
    });

    const sentRequests: ChannelRequest[] = [];
    const editorSender = {
      windowId: 55,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
    };
    const reg = h.gateway.registerEditor({
      ...editorSender,
      sendRequest: (req) => {
        sentRequests.push(req);
        if (req.intent.kind === 'list') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId: 'grant-acp-hist',
                alias: 'Legacy Thread',
                modelLabel: 'Qwen Code · Qwen4-Max',
                routeKind: 'acp',
                continuationMode: 'history',
              },
            ],
          });
        } else if (req.intent.kind === 'select') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind-hist-1',
            grantId: 'grant-acp-hist',
            alias: 'Legacy Thread',
            modelLabel: 'Qwen Code · Qwen4-Max',
            routeKind: 'acp',
            continuationMode: 'history',
          });
        }
        return true;
      },
    });
    expect(reg.ok).toBe(true);

    // Select history session
    await h.gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const cbData = (
      h.sentMessages.at(-1)?.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    const pickerMsgId = 100 + h.sentMessages.length;
    await h.gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-hist-1',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Choose a shared conversation:',
        },
        data: cbData,
      },
    });
    const genBefore = h.gateway.getStatus().grantGeneration;
    expect(h.gateway.getStatus().activeBinding?.bindingId).toBe('bind-hist-1');

    // Promote history grant to exact in place -> grantGeneration unchanged, live binding still attached, /status reports Exact agent resume!
    const promoted = h.gateway.promoteAcpGrantToExact('grant-acp-hist', {
      bindingRefId: 'bind-ref-promoted',
      bindingRevision: 1,
    });
    expect(promoted?.approvedRoute).toMatchObject({
      engineKind: 'acp',
      continuationMode: 'exact',
      bindingRefId: 'bind-ref-promoted',
      bindingRevision: 1,
    });
    expect(h.gateway.getStatus().grantGeneration).toBe(genBefore);
    expect(h.gateway.getStatus().activeBinding?.bindingId).toBe('bind-hist-1');

    await h.gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/status',
      },
    });
    expect(h.sentMessages.at(-1)?.text).toContain('• <b>Mode:</b> Exact agent resume');

    // Turn #2 after promotion authorizes in exact mode (rejects historyContextText) and revoking grant cancels active run unconditionally
    h.advanceMs(2_000);
    const turn2 = h.gateway.processUpdateForTesting({
      update_id: 5,
      message: {
        message_id: 5,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: 'Follow-up after promotion',
      },
    });
    const req2 = sentRequests.find((r) => r.intent.kind === 'prompt')!;
    const auth2 = h.gateway.authorizeRemoteAcpExecution(editorSender, {
      version: 1,
      requestId: req2.requestId,
      editorGeneration: req2.editorGeneration,
      grantGeneration: req2.grantGeneration,
      grantId: 'grant-acp-hist',
      bindingId: 'bind-hist-1',
      runId: 'run-hist-2',
      epoch: 1,
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-hist-1',
      conversationId: 'conv-hist-1',
      promptText: 'Follow-up after promotion',
    });
    expect(auth2.ok).toBe(true);
    if (!auth2.ok) throw new Error('expected auth2 ok');
    expect(auth2.execution.approvedRoute.continuationMode).toBe('exact');
    expect(auth2.execution.approvedRoute.bindingRefId).toBe('bind-ref-promoted');

    expect(h.gateway.revokeSessionGrant('grant-acp-hist')).toBe(true);
    expect(
      cancelledRuns.some((r) => r.runId === 'run-hist-2' && r.grantId === 'grant-acp-hist'),
    ).toBe(true);

    await h.gateway.shutdown();
    await turn2;
  });

  it('/detach revokes the active session grant in SQLite, bumps grantGeneration, emits updated status, and clears the binding', async () => {
    const statusUpdates: Array<ReturnType<ReturnType<typeof createTelegramGateway>['getStatus']>> =
      [];
    const h = setupGatewayHarness({
      onStatusChange: (s) => statusUpdates.push(s),
    });
    expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);

    const challenge = h.gateway.beginPairing();
    if (!challenge.ok) throw new Error('expected challenge');
    await h.gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    h.gateway.confirmPairing({
      challengeId: challenge.challengeId,
      confirmationCode: challenge.confirmationCode,
    });

    h.gateway.shareSession({
      grantId: 'grant-detach-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-detach-1',
      alias: 'Intro Edit',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen4-max',
        modelLabel: 'Qwen Code · Qwen4-Max',
        configGeneration: 1,
        continuationMode: 'exact',
        bindingRefId: 'bind-ref-detach',
        bindingRevision: 1,
        policy: 'replies-only',
      },
    });

    const editorSender = {
      windowId: 77,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
    };
    h.gateway.registerEditor({
      ...editorSender,
      sendRequest: (req) => {
        if (req.intent.kind === 'list') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId: 'grant-detach-1',
                alias: 'Intro Edit',
                modelLabel: 'Qwen Code · Qwen4-Max',
                routeKind: 'acp',
                continuationMode: 'exact',
              },
            ],
          });
        } else if (req.intent.kind === 'select') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: 'bind-detach-1',
            grantId: 'grant-detach-1',
            alias: 'Intro Edit',
            modelLabel: 'Qwen Code · Qwen4-Max',
            routeKind: 'acp',
            continuationMode: 'exact',
          });
        } else if (req.intent.kind === 'detach') {
          h.gateway.receiveEditorOutcome(editorSender, {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'detached',
            bindingId: req.intent.bindingId,
          });
        }
        return true;
      },
    });

    // Bind via /sessions + button
    await h.gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const cbData = (
      h.sentMessages.at(-1)?.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    const pickerMsgId = 100 + h.sentMessages.length;
    await h.gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-detach-1',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: pickerMsgId,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Shared Conversations',
        },
        data: cbData,
      },
    });
    const genBefore = h.gateway.getStatus().grantGeneration;
    expect(h.gateway.getStatus().activeGrantCount).toBe(1);
    expect(h.gateway.getStatus().activeBinding?.grantId).toBe('grant-detach-1');
    statusUpdates.length = 0;

    // Send /detach from Telegram -> revokes grant in SQLite, bumps grantGeneration, clears binding, emits status
    await h.gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/detach',
      },
    });

    expect(h.stateStore.getSessionGrant('grant-detach-1')?.status).toBe('revoked');
    expect(h.gateway.listSessionGrants()).toEqual([]);
    const afterStatus = h.gateway.getStatus();
    expect(afterStatus.grantGeneration).toBeGreaterThan(genBefore);
    expect(afterStatus.activeGrantCount).toBe(0);
    expect(afterStatus.activeBinding).toBeUndefined();
    expect(statusUpdates.at(-1)).toMatchObject({
      grantGeneration: afterStatus.grantGeneration,
      activeGrantCount: 0,
    });
    expect(h.sentMessages.at(-1)?.text).toContain('Stopped Remote Control for <b>Intro Edit</b>');

    await h.gateway.shutdown();
  });

  it('Fix 4 (/title persistence): persists rename on exact grant across cold restart, keeps unrelated grants unchanged, and rolls back desktop title on persist failure', async () => {
    const h = setupGatewayHarness();
    expect((await h.gateway.connectBot({ token: TOKEN_A })).ok).toBe(true);
    const challenge = h.gateway.beginPairing();
    expect(challenge.ok).toBe(true);
    if (!challenge.ok) return;
    await h.gateway.processUpdateForTesting({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: `/start ${challenge.startToken}`,
      },
    });
    expect(
      h.gateway.confirmPairing({
        challengeId: challenge.challengeId,
        confirmationCode: challenge.confirmationCode,
      }).ok,
    ).toBe(true);

    const g1 = h.gateway.shareSession({
      grantId: 'grant-title-1',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-1',
      alias: 'Original A',
      approvedRoute: {
        engineKind: 'provider',
        provider: 'openai',
        profileId: 'prof-1',
        modelId: 'gpt-4o-mini',
        modelLabel: 'GPT-4o mini',
        connectionId: 'conn-1',
      },
    })!;
    const g2 = h.gateway.shareSession({
      grantId: 'grant-title-2',
      catalogProjectId: 'cat-1',
      timelineProjectId: 'tl-1',
      sessionId: 'sess-2',
      alias: 'Unrelated B',
      approvedRoute: {
        engineKind: 'provider',
        provider: 'openai',
        profileId: 'prof-1',
        modelId: 'gpt-4o-mini',
        modelLabel: 'GPT-4o mini',
        connectionId: 'conn-1',
      },
    })!;
    expect(g1.alias).toBe('Original A');
    expect(g2.alias).toBe('Unrelated B');

    let desktopTitle = 'Original A';
    let desktopRenameVersion = 0;
    let stagedRollback:
      | {
          readonly token: string;
          readonly previousDesktopTitle: string;
          readonly appliedDesktopTitle: string;
          readonly appliedVersion: number;
        }
      | undefined;
    let failNextRollback = false;
    let omitPriorTitleOnNextRename = false;
    const editorSender = {
      windowId: 1,
      frameId: 1,
      origin: 'joy-media-app://renderer',
      isMainFrame: true,
    };
    const registerEditorOn = (gw: typeof h.gateway) => {
      const reg = gw.registerEditor({
        ...editorSender,
        sendRequest: (req) => {
          if (req.intent.kind === 'list') {
            const list = gw.listSessionGrants();
            gw.receiveEditorOutcome(editorSender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'session-list',
              sessions: list.map((item) => ({
                grantId: item.grantId,
                alias: item.alias,
                modelLabel: item.approvedRoute.modelLabel,
              })),
            });
          } else if (req.intent.kind === 'select') {
            const selectedGrantId = req.intent.grantId;
            const target = gw.listSessionGrants().find((item) => item.grantId === selectedGrantId)!;
            gw.receiveEditorOutcome(editorSender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'selected',
              bindingId: `bind-${target.grantId}`,
              grantId: target.grantId,
              alias: target.alias,
              modelLabel: target.approvedRoute.modelLabel,
            });
          } else if (req.intent.kind === 'control' && req.intent.action === 'rename') {
            const prevDesktopTitle = desktopTitle;
            desktopTitle = req.intent.value ?? desktopTitle;
            desktopRenameVersion += 1;
            const token = `ren-${desktopRenameVersion}`;
            stagedRollback = {
              token,
              previousDesktopTitle: prevDesktopTitle,
              appliedDesktopTitle: desktopTitle,
              appliedVersion: desktopRenameVersion,
            };
            const omitMeta = omitPriorTitleOnNextRename;
            omitPriorTitleOnNextRename = false;
            gw.receiveEditorOutcome(editorSender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: req.intent.bindingId,
              action: 'rename',
              text: `Renamed conversation to "${desktopTitle}".`,
              updatedAlias: desktopTitle,
              ...(!omitMeta
                ? { previousDesktopTitle: prevDesktopTitle, renameRollbackToken: token }
                : {}),
            });
          } else if (req.intent.kind === 'control' && req.intent.action === 'rename-rollback') {
            const currentStaged = stagedRollback;
            if (
              currentStaged === undefined ||
              typeof req.intent.rollbackToken !== 'string' ||
              req.intent.rollbackToken.length === 0 ||
              req.intent.rollbackToken !== currentStaged.token
            ) {
              gw.receiveEditorOutcome(editorSender, {
                version: 1,
                requestId: req.requestId,
                editorGeneration: req.editorGeneration,
                kind: 'refused',
                code: 'STALE_GENERATION',
                message: 'No matching rename rollback token.',
              });
              return true;
            }
            stagedRollback = undefined;
            if (failNextRollback) {
              failNextRollback = false;
              gw.receiveEditorOutcome(editorSender, {
                version: 1,
                requestId: req.requestId,
                editorGeneration: req.editorGeneration,
                kind: 'refused',
                code: 'DESKTOP_BUSY',
                message: 'Desktop session busy during rollback.',
              });
              return true;
            }
            const expected = req.intent.expectedValue ?? currentStaged.appliedDesktopTitle;
            const stillCurrent =
              desktopTitle === expected &&
              desktopTitle === currentStaged.appliedDesktopTitle &&
              desktopRenameVersion === currentStaged.appliedVersion;
            if (!stillCurrent) {
              gw.receiveEditorOutcome(editorSender, {
                version: 1,
                requestId: req.requestId,
                editorGeneration: req.editorGeneration,
                kind: 'control-result',
                bindingId: req.intent.bindingId,
                action: 'rename-rollback',
                text: 'Kept newer desktop conversation title.',
                rollbackStatus: 'skipped-newer-rename',
              });
              return true;
            }
            desktopTitle = currentStaged.previousDesktopTitle;
            desktopRenameVersion += 1;
            gw.receiveEditorOutcome(editorSender, {
              version: 1,
              requestId: req.requestId,
              editorGeneration: req.editorGeneration,
              kind: 'control-result',
              bindingId: req.intent.bindingId,
              action: 'rename-rollback',
              text: 'Reverted desktop conversation title.',
              rollbackStatus: 'reverted',
            });
          }
          return true;
        },
      });
      expect(reg.ok).toBe(true);
    };
    registerEditorOn(h.gateway);

    await h.gateway.processUpdateForTesting({
      update_id: 2,
      message: {
        message_id: 2,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const cbData = (
      h.sentMessages.at(-1)?.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await h.gateway.processUpdateForTesting({
      update_id: 3,
      callback_query: {
        id: 'cbq-title-1',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: 100 + h.sentMessages.length,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Shared Conversations',
        },
        data: cbData,
      },
    });

    await h.gateway.processUpdateForTesting({
      update_id: 4,
      message: {
        message_id: 4,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/title Persisted Name',
      },
    });
    expect(desktopTitle).toBe('Persisted Name');
    expect(h.stateStore.getSessionGrant('grant-title-1')?.alias).toBe('Persisted Name');
    expect(h.stateStore.getSessionGrant('grant-title-2')?.alias).toBe('Unrelated B');

    // Cold restart with a brand new gateway instance reading the same SQLite store
    await h.gateway.shutdown();
    const restartedSent: Array<{ text: string; replyMarkup?: unknown }> = [];
    let restartedMsgId = 200;
    const gw2 = createTelegramGateway({
      profileId: 'default',
      stateStore: h.stateStore,
      secretStore: h.secretStore,
      safeStorage: makeFakeSafeStorage({ available: true }),
      nowMs: h.getNowMs,
      sleep: async () => undefined,
      transport: vi.fn(async (req) => {
        const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
        if (req.url.endsWith('/getMe')) {
          return jsonRes({
            ok: true,
            result: { id: 123456789, is_bot: true, first_name: 'JoyBotA', username: 'joy_a_bot' },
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
          restartedSent.push({ text: String(body.text), replyMarkup: body.reply_markup });
          return jsonRes({
            ok: true,
            result: {
              message_id: ++restartedMsgId,
              date: Math.floor(h.getNowMs() / 1000),
              chat: { id: Number(body.chat_id), type: 'private' },
            },
          });
        }
        if (req.url.endsWith('/answerCallbackQuery') || req.url.endsWith('/setMyCommands')) {
          return jsonRes({ ok: true, result: true });
        }
        return jsonRes({ ok: true, result: true });
      }),
    });
    await gw2.startIfEnabled();
    registerEditorOn(gw2);
    await gw2.processUpdateForTesting({
      update_id: 5,
      message: {
        message_id: 5,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/sessions',
      },
    });
    const labelsAfterRestart = (
      restartedSent.at(-1)?.replyMarkup as { inline_keyboard: Array<Array<{ text: string }>> }
    ).inline_keyboard
      .flat()
      .map((b) => b.text);
    expect(labelsAfterRestart.some((l) => l.includes('Persisted Name'))).toBe(true);
    expect(labelsAfterRestart.some((l) => l.includes('Unrelated B'))).toBe(true);

    // Failure path: if grant persistence fails, desktop title is rolled back and no false success is sent!
    const cbData2 = (
      restartedSent.at(-1)?.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await gw2.processUpdateForTesting({
      update_id: 6,
      callback_query: {
        id: 'cbq-title-2',
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        message: {
          message_id: 200 + restartedSent.length,
          date: Math.floor(h.getNowMs() / 1000),
          chat: { id: '555666', type: 'private' },
          from: { id: '123456789', is_bot: true, first_name: 'JoyBotA' },
          text: 'Shared Conversations',
        },
        data: cbData2,
      },
    });
    // 1. Divergent-title rollback regression: desktop title differs from shared grant alias!
    // When updateGrantAlias fails, desktop MUST restore its actual prior title ("Different desktop title"),
    // NOT the old Telegram grant alias ("Persisted Name"), while grant alias stays "Persisted Name".
    desktopTitle = 'Different desktop title';
    desktopRenameVersion += 1;
    const spyDivergent = vi.spyOn(h.stateStore, 'updateGrantAlias').mockReturnValueOnce(undefined);
    const divergentRes = await gw2.processUpdateForTesting({
      update_id: 7,
      message: {
        message_id: 7,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/title Should Rollback',
      },
    });
    spyDivergent.mockRestore();
    expect(divergentRes.disposition).toBe('title-persist-failed');
    expect(desktopTitle).toBe('Different desktop title');
    expect(restartedSent.at(-1)?.text).toContain('Unable to persist the renamed title');
    expect(h.stateStore.getSessionGrant('grant-title-1')?.alias).toBe('Persisted Name');
    expect(h.stateStore.getSessionGrant('grant-title-2')?.alias).toBe('Unrelated B');

    // 2. Newer desktop rename during recovery: NEVER overwrite a newer desktop title!
    const spyNewer = vi.spyOn(h.stateStore, 'updateGrantAlias').mockImplementationOnce(() => {
      desktopTitle = 'Newer Desktop Rename';
      desktopRenameVersion += 1;
      return undefined;
    });
    const newerRes = await gw2.processUpdateForTesting({
      update_id: 8,
      message: {
        message_id: 8,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/title Stale Attempt',
      },
    });
    spyNewer.mockRestore();
    expect(newerRes.disposition).toBe('title-persist-failed-newer-desktop-title-kept');
    expect(desktopTitle).toBe('Newer Desktop Rename');
    expect(restartedSent.at(-1)?.text).toContain('Kept the newer desktop conversation title');
    expect(h.stateStore.getSessionGrant('grant-title-1')?.alias).toBe('Persisted Name');
    expect(h.stateStore.getSessionGrant('grant-title-2')?.alias).toBe('Unrelated B');

    // 3. Rollback failure itself: report honestly when reverting the desktop title fails!
    failNextRollback = true;
    const spyRollbackFail = vi
      .spyOn(h.stateStore, 'updateGrantAlias')
      .mockReturnValueOnce(undefined);
    const rbFailRes = await gw2.processUpdateForTesting({
      update_id: 9,
      message: {
        message_id: 9,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/title Rollback Fails',
      },
    });
    spyRollbackFail.mockRestore();
    expect(rbFailRes.disposition).toBe('title-persist-and-rollback-failed');
    expect(restartedSent.at(-1)?.text).toContain('reverting the desktop conversation title failed');
    expect(h.stateStore.getSessionGrant('grant-title-1')?.alias).toBe('Persisted Name');
    expect(h.stateStore.getSessionGrant('grant-title-2')?.alias).toBe('Unrelated B');

    // 4. Missing rollback metadata: NEVER fall back to overwriting desktop with the old Telegram alias!
    desktopTitle = 'Distinct Title Without Meta';
    desktopRenameVersion += 1;
    omitPriorTitleOnNextRename = true;
    const spyNoMeta = vi.spyOn(h.stateStore, 'updateGrantAlias').mockReturnValueOnce(undefined);
    const noMetaRes = await gw2.processUpdateForTesting({
      update_id: 10,
      message: {
        message_id: 10,
        date: Math.floor(h.getNowMs() / 1000),
        chat: { id: '555666', type: 'private' },
        from: { id: '555666', is_bot: false, first_name: 'Hadi' },
        text: '/title No Meta Attempt',
      },
    });
    spyNoMeta.mockRestore();
    expect(noMetaRes.disposition).toBe('title-persist-failed-rollback-unavailable');
    expect(desktopTitle).toBe('No Meta Attempt');
    expect(desktopTitle).not.toBe('Persisted Name');
    expect(restartedSent.at(-1)?.text).toContain('prior desktop title was unavailable');
    expect(h.stateStore.getSessionGrant('grant-title-1')?.alias).toBe('Persisted Name');
    expect(h.stateStore.getSessionGrant('grant-title-2')?.alias).toBe('Unrelated B');
    await gw2.shutdown();
  });
});
