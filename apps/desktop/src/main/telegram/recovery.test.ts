import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ensureTelegramStateSchema, SqliteTelegramStateStore } from '../../store/telegram-state.js';
import {
  createRecoveryCoordinator,
  reconcileInterruptedUpdates,
  TRANSIENT_FRESHNESS_WINDOW_MS,
} from './recovery.js';

function makeStore() {
  const db = new DatabaseSync(':memory:');
  ensureTelegramStateSchema(db);
  return new SqliteTelegramStateStore(db, {
    now: () => '2026-12-21T05:00:00.000Z',
    nowMs: () => 1_797_829_200_000,
  });
}

describe('Telegram recovery & binding fencing', () => {
  it('invalidates live binding on cold start, OS sleep, and editor loss, and expires offline backlog without executing', () => {
    let nowMs = 1_734_740_000_000; // sec: 1734740000
    const recovery = createRecoveryCoordinator({ now: () => nowMs });
    recovery.markGatewayStarted();

    // Message sent 60 seconds BEFORE startup is offline backlog -> expired!
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 10,
        messageDateSec: 1734739940,
      }),
    ).toMatchObject({ allowed: false, code: 'OFFLINE_BACKLOG_EXPIRED', offerFreshPicker: true });

    // Publish binding A after ready message
    recovery.publishBinding({
      bindingId: 'bind-a',
      grantId: 'grant-a',
      alias: 'Rough cut',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 1,
      grantGeneration: 1,
      readyMessageId: 50,
      readyMessageDateSec: 1734740010,
      readyAfterUpdateId: 20,
    });
    expect(recovery.getLiveBinding()?.bindingId).toBe('bind-a');

    // OS sleep invalidates binding immediately
    nowMs += 30_000;
    recovery.invalidateForSystemSleep();
    expect(recovery.getLiveBinding()).toBeUndefined();

    // Prompt sent during sleep is expired after resume
    nowMs += 60_000; // 1734740090
    recovery.markSystemResumed();
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 25,
        messageDateSec: 1734740050,
      }),
    ).toMatchObject({ allowed: false, code: 'OFFLINE_BACKLOG_EXPIRED', offerFreshPicker: true });

    // Editor loss invalidates binding too
    recovery.publishBinding({
      bindingId: 'bind-b',
      grantId: 'grant-b',
      alias: 'Edit B',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 2,
      grantGeneration: 1,
      readyMessageId: 60,
      readyMessageDateSec: 1734740100,
      readyAfterUpdateId: 30,
    });
    recovery.invalidateForEditorLoss();
    expect(recovery.getLiveBinding()).toBeUndefined();
  });

  it('rejects prompts predating the ready message, including same-batch switch+prompt (delayed A cannot hit B)', () => {
    let nowMs = 1_734_740_100_000; // sec: 1734740100
    const recovery = createRecoveryCoordinator({ now: () => nowMs });
    recovery.markGatewayStarted();

    // Suppose a batch contains update 40 (callback selecting B) and update 41 (delayed text for A with date 1734740099)
    // Ready message for B was sent at sec 1734740102 after update 40, and update 41 was in the SAME batch!
    nowMs = 1_734_740_102_000;
    recovery.publishBinding({
      bindingId: 'bind-b',
      grantId: 'grant-b',
      alias: 'Session B',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 1,
      grantGeneration: 1,
      readyMessageId: 77,
      readyMessageDateSec: 1734740102,
      readyAfterUpdateId: 40,
      batchMaxUpdateIdAtSwitch: 41,
    });

    // Same-batch prompt update 41 MUST be rejected!
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 41,
        messageDateSec: 1734740102,
      }),
    ).toMatchObject({ allowed: false, code: 'PREDATES_READY_MESSAGE' });

    // Even a later updateId whose timestamp predates readyMessageDateSec is rejected!
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 42,
        messageDateSec: 1734740101,
      }),
    ).toMatchObject({ allowed: false, code: 'PREDATES_READY_MESSAGE' });

    // Reply to a message from a previous binding (< readyMessageId) is rejected!
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 43,
        messageDateSec: 1734740105,
        replyToMessageId: 50,
      }),
    ).toMatchObject({ allowed: false, code: 'STALE_REPLY_TARGET' });

    // Fresh prompt arriving AFTER the batch and AFTER readyMessageDateSec is allowed
    nowMs = 1_734_740_105_000;
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 44,
        messageDateSec: 1734740105,
      }),
    ).toEqual({ allowed: true });
  });

  it('enforces the 2-minute freshness window on transient reconnect', () => {
    let nowMs = 1_734_740_000_000;
    const recovery = createRecoveryCoordinator({ now: () => nowMs });
    recovery.markGatewayStarted();
    recovery.publishBinding({
      bindingId: 'bind-a',
      grantId: 'grant-a',
      alias: 'Rough cut',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 1,
      grantGeneration: 1,
      readyMessageId: 10,
      readyMessageDateSec: 1734740000,
      readyAfterUpdateId: 5,
    });

    // Advance 3 minutes -> prompt from 2.5 minutes ago is outside the 2-min freshness window!
    nowMs += TRANSIENT_FRESHNESS_WINDOW_MS + 60_000;
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 12,
        messageDateSec: Math.floor((nowMs - TRANSIENT_FRESHNESS_WINDOW_MS - 5_000) / 1000),
      }),
    ).toMatchObject({ allowed: false, code: 'STALE_PROMPT_WINDOW' });

    // Prompt within 2 minutes is allowed
    expect(
      recovery.evaluatePromptFreshness({
        updateId: 13,
        messageDateSec: Math.floor((nowMs - 30_000) / 1000),
      }),
    ).toEqual({ allowed: true });
  });

  it('reconciles crashed journal entries across claimed/user-saved/dispatch-started/reply-saved without re-dispatching', () => {
    const store = makeStore();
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

    store.claimUpdate({ botId: '123', updateId: 1, requestId: 'r1', operationId: 'o1' });
    store.claimUpdate({ botId: '123', updateId: 2, requestId: 'r2', operationId: 'o2' });
    store.updateJournalStage('123', 2, { stage: 'user-saved', userMessageId: 'u2' });
    store.claimUpdate({ botId: '123', updateId: 3, requestId: 'r3', operationId: 'o3' });
    store.updateJournalStage('123', 3, {
      stage: 'dispatch-started',
      userMessageId: 'u3',
      assistantMessageId: 'a3',
    });
    store.claimUpdate({ botId: '123', updateId: 4, requestId: 'r4', operationId: 'o4' });
    store.updateJournalStage('123', 4, {
      stage: 'reply-saved',
      userMessageId: 'u4',
      assistantMessageId: 'a4',
      savedReplyHash: 'sha256:reply4',
    });
    store.claimUpdate({ botId: '123', updateId: 5, requestId: 'r5', operationId: 'o5' });
    store.updateJournalStage('123', 5, { stage: 'delivery-uncertain' });

    const report = reconcileInterruptedUpdates(store, '123');
    expect(report.interruptedCount).toBe(3);
    expect(report.deliveryUncertainCount).toBe(2);

    expect(store.getJournalEntry('123', 1)?.stage).toBe('interrupted');
    expect(store.getJournalEntry('123', 2)?.stage).toBe('interrupted');
    expect(store.getJournalEntry('123', 3)?.stage).toBe('interrupted');
    // Reply already saved -> delivery-uncertain (never regenerate!)
    expect(store.getJournalEntry('123', 4)?.stage).toBe('delivery-uncertain');
    expect(store.getJournalEntry('123', 5)?.stage).toBe('delivery-uncertain');
  });
});
