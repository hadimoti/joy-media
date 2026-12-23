import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { ensureTelegramStateSchema, SqliteTelegramStateStore } from '../../store/telegram-state.js';
import { TelegramBotError, type TelegramBotClient } from './bot-client.js';
import { createTelegramPoller } from './poller.js';
import type { TelegramUpdate } from './types.js';

function setupPollerTest(startMs = 1_734_740_000_000) {
  let nowMs = startMs;
  const db = new DatabaseSync(':memory:');
  ensureTelegramStateSchema(db);
  const store = new SqliteTelegramStateStore(db, {
    now: () => new Date(nowMs).toISOString(),
    nowMs: () => nowMs,
  });
  store.saveBotConfig({
    profileId: 'default',
    enabled: true,
    paused: false,
    botId: '123',
    botUsername: 'joy_bot',
    botFirstName: 'Joy',
    secretHandleId: 'joy.telegram.bot.default',
    tokenFingerprint: 'fp-1',
  });
  return {
    store,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    nowMs: () => nowMs,
  };
}

describe('TelegramPoller', () => {
  it('refuses to poll and stops cleanly when a webhook is already configured (never deletes it)', async () => {
    const { store, nowMs } = setupPollerTest();
    const onFatalStop = vi.fn();
    const botClient: TelegramBotClient = {
      getMe: vi.fn(),
      getWebhookInfo: vi.fn(async () => ({
        url: 'https://other-service.example/hook',
        hasCustomCertificate: false,
        pendingUpdateCount: 3,
      })),
      getUpdates: vi.fn(),
      sendMessage: vi.fn(),
      answerCallbackQuery: vi.fn(),
    };

    const poller = createTelegramPoller({
      profileId: 'default',
      botId: '123',
      botClient,
      stateStore: store,
      nowMs,
      onUpdate: vi.fn(),
      onFatalStop,
    });

    const started = await poller.start();
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.code).toBe('WEBHOOK_PRESENT');
    }
    expect(botClient.getUpdates).not.toHaveBeenCalled();
    expect(onFatalStop).toHaveBeenCalledWith(expect.objectContaining({ code: 'WEBHOOK_PRESENT' }));
  });

  it('stops on 401, 403, and 409 without fighting another poller', async () => {
    for (const [code, status] of [
      ['UNAUTHORIZED', 401],
      ['FORBIDDEN', 403],
      ['CONFLICT', 409],
    ] as const) {
      const { store, nowMs } = setupPollerTest();
      const onFatalStop = vi.fn();
      const botClient: TelegramBotClient = {
        getMe: vi.fn(),
        getWebhookInfo: vi.fn(async () => ({
          url: '',
          hasCustomCertificate: false,
          pendingUpdateCount: 0,
        })),
        getUpdates: vi.fn(async () => {
          throw new TelegramBotError({ code, httpStatus: status, message: `Fatal ${code}` });
        }),
        sendMessage: vi.fn(),
        answerCallbackQuery: vi.fn(),
      };

      const poller = createTelegramPoller({
        profileId: 'default',
        botId: '123',
        botClient,
        stateStore: store,
        nowMs,
        onUpdate: vi.fn(),
        onFatalStop,
        sleep: async () => undefined,
      });

      const started = await poller.start();
      expect(started.ok).toBe(true);
      await poller.waitUntilIdle();
      expect(poller.isRunning()).toBe(false);
      expect(botClient.getUpdates).toHaveBeenCalledTimes(1);
      expect(onFatalStop).toHaveBeenCalledWith(expect.objectContaining({ code }));
    }
  });

  it('respects 429 retry_after and applies backoff+jitter on transient network errors', async () => {
    const { store, nowMs } = setupPollerTest();
    const slept: number[] = [];
    let pollCalls = 0;

    const pollerBox: { current?: ReturnType<typeof createTelegramPoller> } = {};
    const botClient: TelegramBotClient = {
      getMe: vi.fn(),
      getWebhookInfo: vi.fn(async () => ({
        url: '',
        hasCustomCertificate: false,
        pendingUpdateCount: 0,
      })),
      getUpdates: vi.fn(async () => {
        pollCalls += 1;
        if (pollCalls === 1) {
          throw new TelegramBotError({
            code: 'RATE_LIMITED',
            httpStatus: 429,
            retryAfterSeconds: 4,
            message: 'Rate limited',
          });
        }
        if (pollCalls === 2) {
          throw new TelegramBotError({ code: 'NETWORK', message: 'Temporary outage' });
        }
        pollerBox.current?.stop();
        return [];
      }),
      sendMessage: vi.fn(),
      answerCallbackQuery: vi.fn(),
    };

    const poller = createTelegramPoller({
      profileId: 'default',
      botId: '123',
      botClient,
      stateStore: store,
      nowMs,
      onUpdate: vi.fn(),
      sleep: async (ms) => {
        slept.push(ms);
      },
      jitterFactor: () => 0.5,
    });
    pollerBox.current = poller;

    await poller.start();
    await poller.waitUntilIdle();

    expect(slept[0]).toBe(4_000);
    expect(slept[1]).toBeGreaterThanOrEqual(500);
    expect(pollCalls).toBe(3);
  });

  it('deduplicates, orders out-of-order batches, persists dispositions transactionally, and handles lower update_id after prolonged silence', async () => {
    const { store, advanceMs, nowMs } = setupPollerTest();
    // Simulate a stale high offset from 8 days ago
    store.recordUpdateAndAdvanceOffset({
      profileId: 'default',
      botId: '123',
      updateId: 900_000,
      requestId: 'old-r',
      operationId: 'old-o',
      stage: 'delivered',
      disposition: 'ok',
    });
    advanceMs(8 * 24 * 60 * 60 * 1000);

    const seenOffsets: Array<number | undefined> = [];
    const processed: number[] = [];
    const pollerBox: { current?: ReturnType<typeof createTelegramPoller> } = {};

    const batch: TelegramUpdate[] = [
      {
        update_id: 12,
        message: {
          message_id: 2,
          date: 1735430002,
          chat: { id: '55', type: 'private' },
          text: 'b',
        },
      },
      {
        update_id: 10,
        message: {
          message_id: 1,
          date: 1735430000,
          chat: { id: '55', type: 'private' },
          text: 'a',
        },
      },
      {
        update_id: 10,
        message: {
          message_id: 1,
          date: 1735430000,
          chat: { id: '55', type: 'private' },
          text: 'dup',
        },
      },
    ];

    let pollCalls = 0;
    const botClient: TelegramBotClient = {
      getMe: vi.fn(),
      getWebhookInfo: vi.fn(async () => ({
        url: '',
        hasCustomCertificate: false,
        pendingUpdateCount: 0,
      })),
      getUpdates: vi.fn(async (opts) => {
        seenOffsets.push(opts?.offset);
        pollCalls += 1;
        if (pollCalls === 1) {
          return batch;
        }
        pollerBox.current?.stop();
        return [];
      }),
      sendMessage: vi.fn(),
      answerCallbackQuery: vi.fn(),
    };

    const poller = createTelegramPoller({
      profileId: 'default',
      botId: '123',
      botClient,
      stateStore: store,
      nowMs,
      onUpdate: async (update) => {
        processed.push(update.update_id);
        return {
          requestId: `req-${update.update_id}`,
          operationId: `op-${update.update_id}`,
          stage: 'delivered',
          disposition: 'handled',
        };
      },
      sleep: async () => undefined,
    });
    pollerBox.current = poller;

    await poller.start();
    await poller.waitUntilIdle();

    // After >24h silence, poller drops stale high offset (900001) so lower update_ids (10, 12) are received!
    expect(seenOffsets[0]).toBeUndefined();
    // Processed in ascending update_id order, duplicate update_id=10 processed once!
    expect(processed).toEqual([10, 12]);
    // Offset reinitialized cleanly to 13
    expect(store.getBotConfig('default')?.nextOffset).toBe(13);
  });

  it('fences stale poll generations when restarted', async () => {
    const { store, nowMs } = setupPollerTest();
    let resolveFirstPoll: ((updates: readonly TelegramUpdate[]) => void) | undefined;
    let pollNumber = 0;

    const botClient: TelegramBotClient = {
      getMe: vi.fn(),
      getWebhookInfo: vi.fn(async () => ({
        url: '',
        hasCustomCertificate: false,
        pendingUpdateCount: 0,
      })),
      getUpdates: vi.fn(async () => {
        pollNumber += 1;
        if (pollNumber === 1) {
          return await new Promise<readonly TelegramUpdate[]>((resolve) => {
            resolveFirstPoll = resolve;
          });
        }
        return [];
      }),
      sendMessage: vi.fn(),
      answerCallbackQuery: vi.fn(),
    };

    const onUpdate = vi.fn(async () => ({
      requestId: 'r1',
      operationId: 'o1',
      stage: 'delivered' as const,
    }));

    const poller = createTelegramPoller({
      profileId: 'default',
      botId: '123',
      botClient,
      stateStore: store,
      nowMs,
      onUpdate,
      sleep: async () => undefined,
    });

    await poller.start();
    const gen1 = poller.getGeneration();
    poller.stop();
    expect(poller.getGeneration()).toBeGreaterThan(gen1);

    // Late resolution from the aborted generation MUST be ignored!
    resolveFirstPoll?.([
      {
        update_id: 99,
        message: {
          message_id: 9,
          date: 1734740099,
          chat: { id: '55', type: 'private' },
          text: 'stale',
        },
      },
    ]);
    await poller.waitUntilIdle();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(store.getBotConfig('default')?.nextOffset).toBeUndefined();
  });

  it('R5: omits stale high offset after continuous empty polling without clearing unresolved journal, receives lower ID once, and handles legacy rows lacking last_update_at', async () => {
    const { store, nowMs, advanceMs } = setupPollerTest();
    // Seed an unresolved journal entry + high offset 900001
    store.claimUpdate({ botId: '123', updateId: 899_999, requestId: 'req-u', operationId: 'op-u' });
    store.updateJournalStage('123', 899_999, { stage: 'delivery-uncertain' });
    store.setNextOffset('default', 900_001);
    const initialLastUpdateAt = store.getBotConfig('default')?.lastUpdateAt;
    expect(initialLastUpdateAt).toBeDefined();

    // Simulate Telegram Bot API server that discards updates below supplied offset!
    const serverQueue: TelegramUpdate[] = [];
    const offsetsSeen: Array<number | undefined> = [];
    const processed: number[] = [];
    let pollStep = 0;
    const pollerBox: { current?: ReturnType<typeof createTelegramPoller> } = {};

    const botClient: TelegramBotClient = {
      getMe: vi.fn(),
      getWebhookInfo: vi.fn(async () => ({
        url: '',
        hasCustomCertificate: false,
        pendingUpdateCount: 0,
      })),
      getUpdates: vi.fn(async (opts) => {
        offsetsSeen.push(opts?.offset);
        pollStep += 1;
        // Simulate 8 days (192 hours) of continuous empty polls (1h each)
        if (pollStep <= 192) {
          advanceMs(60 * 60 * 1000);
          return [];
        }
        // After 8 days, Telegram resequences and delivers fresh lower update_id = 42
        if (pollStep === 193) {
          serverQueue.push({
            update_id: 42,
            message: {
              message_id: 42,
              date: Math.floor(nowMs() / 1000),
              chat: { id: '55', type: 'private' },
              text: 'fresh lower id',
            },
          });
        }
        // Server discards updates strictly below supplied offset
        const eligible = serverQueue.filter(
          (u) => opts?.offset === undefined || u.update_id >= opts.offset,
        );
        serverQueue.length = 0;
        if (pollStep >= 194) {
          pollerBox.current?.stop();
        }
        return eligible;
      }),
      sendMessage: vi.fn(),
      answerCallbackQuery: vi.fn(),
    };

    const poller = createTelegramPoller({
      profileId: 'default',
      botId: '123',
      botClient,
      stateStore: store,
      nowMs,
      onUpdate: async (update) => {
        processed.push(update.update_id);
        return {
          requestId: `req-${update.update_id}`,
          operationId: `op-${update.update_id}`,
          stage: 'delivered',
          disposition: 'handled',
        };
      },
      sleep: async () => undefined,
    });
    pollerBox.current = poller;

    await poller.start();
    await poller.waitUntilIdle();

    // First poll used 900001, but after >24h of empty polls the stale offset was omitted BEFORE update 42 arrived!
    expect(offsetsSeen[0]).toBe(900_001);
    expect(offsetsSeen[192]).toBeUndefined();
    // Fresh lower ID 42 was handled once and acknowledged via offset 43 on the very next poll!
    expect(processed).toEqual([42]);
    expect(offsetsSeen[193]).toBe(43);
    expect(store.getBotConfig('default')?.nextOffset).toBe(43);
    // Unresolved journal entry survived the stale-offset reset intact!
    expect(store.getJournalEntry('123', 899_999)?.stage).toBe('delivery-uncertain');

    // Legacy row lacking last_update_at: simulate directly via fresh DB
    const legacyDb = new DatabaseSync(':memory:');
    ensureTelegramStateSchema(legacyDb);
    const legacyStore = new SqliteTelegramStateStore(legacyDb, { nowMs });
    legacyStore.saveBotConfig({
      profileId: 'default',
      enabled: true,
      paused: false,
      botId: '123',
      botUsername: 'joy_bot',
      botFirstName: 'Joy',
      secretHandleId: 'joy.telegram.bot.default',
      tokenFingerprint: 'fp-1',
    });
    legacyDb
      .prepare(
        'UPDATE telegram_bot_config SET next_offset = 500000, last_update_at = NULL WHERE profile_id = ?',
      )
      .run('default');
    const legacyOffsets: Array<number | undefined> = [];
    const legacyBox: { current?: ReturnType<typeof createTelegramPoller> } = {};
    const legacyPoller = createTelegramPoller({
      profileId: 'default',
      botId: '123',
      botClient: {
        getMe: vi.fn(),
        getWebhookInfo: vi.fn(async () => ({
          url: '',
          hasCustomCertificate: false,
          pendingUpdateCount: 0,
        })),
        getUpdates: vi.fn(async (opts) => {
          legacyOffsets.push(opts?.offset);
          legacyBox.current?.stop();
          return [];
        }),
        sendMessage: vi.fn(),
        answerCallbackQuery: vi.fn(),
      },
      stateStore: legacyStore,
      nowMs,
      onUpdate: vi.fn(),
      sleep: async () => undefined,
    });
    legacyBox.current = legacyPoller;
    await legacyPoller.start();
    await legacyPoller.waitUntilIdle();
    expect(legacyOffsets[0]).toBeUndefined();
  });
});
