import { describe, expect, it, vi } from 'vitest';
import { TelegramBotError, type TelegramBotClient } from './bot-client.js';
import { createPairingManager } from './pairing.js';
import { createRecoveryCoordinator } from './recovery.js';
import { createTelegramRouter, MAX_CALLBACK_DATA_BYTES } from './router.js';
import type { ChannelOutcome, ChannelRequest, TelegramUpdate } from './types.js';

function makePrivateMessageUpdate(
  updateId: number,
  text: string,
  overrides: {
    chatId?: string;
    senderId?: string;
    messageId?: number;
    date?: number;
    photo?: unknown;
    caption?: string;
    replyToMessageId?: number;
  } = {},
): TelegramUpdate {
  const chatId = overrides.chatId ?? '998877';
  const senderId = overrides.senderId ?? chatId;
  return {
    update_id: updateId,
    message: {
      message_id: overrides.messageId ?? updateId,
      date: overrides.date ?? 1734740050,
      chat: { id: chatId, type: 'private' },
      from: { id: senderId, is_bot: false, first_name: 'Hadi' },
      ...(overrides.photo !== undefined ? { photo: overrides.photo } : { text }),
      ...(overrides.caption !== undefined ? { caption: overrides.caption } : {}),
      ...(overrides.replyToMessageId !== undefined
        ? { reply_to_message: { message_id: overrides.replyToMessageId } }
        : {}),
    },
  };
}

function makeCallbackUpdate(
  updateId: number,
  callbackData: string,
  overrides: {
    chatId?: string;
    senderId?: string;
    sourceMessageId?: number;
    inlineMessageId?: string;
  } = {},
): TelegramUpdate {
  const chatId = overrides.chatId ?? '998877';
  const senderId = overrides.senderId ?? chatId;
  return {
    update_id: updateId,
    callback_query: {
      id: `cbq-${updateId}`,
      from: { id: senderId, is_bot: false, first_name: 'Hadi' },
      ...(overrides.inlineMessageId !== undefined
        ? { inline_message_id: overrides.inlineMessageId }
        : {
            message: {
              message_id: overrides.sourceMessageId ?? 500,
              date: 1734740040,
              chat: { id: chatId, type: 'private' },
              from: { id: '123', is_bot: true, first_name: 'JoyBot' },
              text: 'Choose a shared conversation:',
            },
          }),
      data: callbackData,
    },
  };
}

function setupRouter(
  options: {
    paired?: boolean;
    dispatchChannel?: (req: ChannelRequest) => Promise<ChannelOutcome>;
    onControlUpdated?: (grantId: string, patch: Record<string, unknown>) => boolean | void;
  } = {},
) {
  let nowMs = 1_734_740_050_000;
  let sentMsgId = 500;
  const sentMessages: Array<{ chatId: string; text: string; replyMarkup?: unknown }> = [];
  const answeredCallbacks: Array<{ callbackQueryId: string; text?: string }> = [];

  const botClient: TelegramBotClient = {
    getMe: vi.fn(),
    getWebhookInfo: vi.fn(),
    getUpdates: vi.fn(),
    sendMessage: vi.fn(async (opts) => {
      sentMessages.push({
        chatId: opts.chatId,
        text: opts.text,
        replyMarkup: opts.replyMarkup,
      });
      return { messageId: ++sentMsgId, date: Math.floor(nowMs / 1000), chatId: opts.chatId };
    }),
    answerCallbackQuery: vi.fn(async (opts) => {
      answeredCallbacks.push({ callbackQueryId: opts.callbackQueryId, text: opts.text });
      return true;
    }),
  };

  const pairing = createPairingManager({ now: () => nowMs });
  const recovery = createRecoveryCoordinator({ now: () => nowMs });
  recovery.markGatewayStarted();

  const dispatchChannel = vi.fn(
    options.dispatchChannel ??
      (async (req: ChannelRequest): Promise<ChannelOutcome> => {
        if (req.intent.kind === 'list') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              { grantId: 'grant-1', alias: 'Rough cut', modelLabel: 'GPT-4o mini' },
              { grantId: 'grant-2', alias: 'Rough cut', modelLabel: 'Claude Sonnet' },
            ],
          };
        }
        if (req.intent.kind === 'select') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: `bind-${req.intent.grantId}`,
            grantId: req.intent.grantId,
            alias: 'Rough cut',
            modelLabel: 'GPT-4o mini',
          };
        }
        if (req.intent.kind === 'status') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'status',
            state: 'idle',
            alias: 'Rough cut',
          };
        }
        if (req.intent.kind === 'detach') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'detached',
            bindingId: req.intent.bindingId,
          };
        }
        if (req.intent.kind === 'stop') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'stopped',
            bindingId: req.intent.bindingId,
            runId: req.intent.runId,
          };
        }
        return {
          version: 1,
          requestId: req.requestId,
          editorGeneration: req.editorGeneration,
          kind: 'prompt-completed',
          bindingId: req.intent.bindingId,
          runId: 'run-1',
          messageId: 'msg-a-1',
          text: 'Trim the opening to 6 seconds.',
          kindDetail: 'answer',
        };
      }),
  );

  let grantGeneration = 1;
  let editorGeneration = 1;
  let activePairing =
    options.paired === false
      ? undefined
      : { profileId: 'default', botId: '123', chatId: '998877', senderId: '998877' };

  const onDetachGrant = vi.fn();

  const router = createTelegramRouter({
    botClient,
    pairing,
    recovery,
    now: () => nowMs,
    onDetachGrant,
    ...(options.onControlUpdated !== undefined
      ? { onControlUpdated: options.onControlUpdated }
      : {}),
    getScope: () => ({
      profileId: 'default',
      botId: '123',
      grantGeneration,
      editorGeneration,
      ...(activePairing !== undefined ? { pairing: activePairing } : {}),
      isTransferAllowed: () => true,
    }),
    dispatchChannel,
  });

  return {
    router,
    botClient,
    pairing,
    recovery,
    dispatchChannel,
    onDetachGrant,
    sentMessages,
    answeredCallbacks,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    setGrantGeneration: (g: number) => {
      grantGeneration = g;
    },
    setEditorGeneration: (e: number) => {
      editorGeneration = e;
    },
    clearPairing: () => {
      activePairing = undefined;
    },
  };
}

describe('TelegramRouter', () => {
  it('blocks strangers with zero session metadata disclosure and handles /start pairing only', async () => {
    const { router, pairing, sentMessages, dispatchChannel } = setupRouter({ paired: false });

    // Stranger asking for /sessions gets zero session data and zero editor calls
    const res = await router.handleUpdate(
      makePrivateMessageUpdate(1, '/sessions', { chatId: '11111', senderId: '11111' }),
    );
    expect(res.stage).toBe('rejected');
    expect(dispatchChannel).not.toHaveBeenCalled();
    expect(sentMessages[0]?.text).not.toContain('Rough cut');

    // Valid /start challenge works for pairing without listing sessions
    const challenge = pairing.beginChallenge({ botUsername: 'joy_bot' });
    expect(challenge.ok).toBe(true);
    if (!challenge.ok) return;

    const startRes = await router.handleUpdate(
      makePrivateMessageUpdate(2, `/start ${challenge.startToken}`, {
        chatId: '22222',
        senderId: '22222',
      }),
    );
    expect(startRes.stage).toBe('delivered');
    expect(sentMessages.at(-1)?.text).toContain(challenge.confirmationCode);
    expect(dispatchChannel).not.toHaveBeenCalled();
  });

  it('lists shared sessions with opaque <=64-byte single-use expiring buttons and refuses raw IDs or title matching', async () => {
    const { router, sentMessages, answeredCallbacks, dispatchChannel, recovery } = setupRouter();

    // Passing a raw ID or title argument to /resume must be refused (no direct lookup!)
    await router.handleUpdate(makePrivateMessageUpdate(1, '/resume Rough cut'));
    expect(dispatchChannel).not.toHaveBeenCalledWith(
      expect.objectContaining({ intent: expect.objectContaining({ kind: 'select' }) }),
    );

    // /sessions returns opaque callback buttons within 64-byte limit
    await router.handleUpdate(makePrivateMessageUpdate(2, '/sessions'));
    const pickerMsg = sentMessages.at(-1)!;
    const markup = pickerMsg.replyMarkup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(markup.inline_keyboard).toHaveLength(2);
    const firstBtn = markup.inline_keyboard[0]![0]!;
    const secondBtn = markup.inline_keyboard[1]![0]!;
    expect(Buffer.byteLength(firstBtn.callback_data, 'utf8')).toBeLessThanOrEqual(
      MAX_CALLBACK_DATA_BYTES,
    );
    // Opaque: must NOT leak raw grantId in callback_data
    expect(firstBtn.callback_data).not.toContain('grant-1');
    expect(firstBtn.callback_data).not.toBe(secondBtn.callback_data);

    // Tap first button -> answers callback query, selects via ChannelRequest, sends Ready message, publishes binding
    const sourceMessageId = 500 + sentMessages.length;
    const tapRes = await router.handleUpdate(
      makeCallbackUpdate(3, firstBtn.callback_data, { sourceMessageId }),
    );
    expect(tapRes.stage).toBe('delivered');
    expect(answeredCallbacks).toHaveLength(1);
    expect(recovery.getLiveBinding()?.grantId).toBe('grant-1');
    expect(sentMessages.at(-1)?.text).toContain('<b>Connected · Rough cut</b>');

    // Replay of the SAME button or sibling button from that picker is rejected!
    const replayRes = await router.handleUpdate(
      makeCallbackUpdate(4, firstBtn.callback_data, { sourceMessageId }),
    );
    expect(replayRes.stage).toBe('rejected');
    const siblingRes = await router.handleUpdate(
      makeCallbackUpdate(5, secondBtn.callback_data, { sourceMessageId }),
    );
    expect(siblingRes.stage).toBe('rejected');
  });

  it('rejects inline-only callbacks, mismatched senders, expired buttons, and stale generations', async () => {
    const { router, sentMessages, advanceMs, setGrantGeneration, dispatchChannel } = setupRouter();

    await router.handleUpdate(makePrivateMessageUpdate(1, '/sessions'));
    const markup = sentMessages.at(-1)!.replyMarkup as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    const cbData = markup.inline_keyboard[0]![0]!.callback_data;

    // Inline-only callback (no private chat message)
    expect(
      (await router.handleUpdate(makeCallbackUpdate(2, cbData, { inlineMessageId: 'inl-1' })))
        .stage,
    ).toBe('rejected');

    // Wrong sender trying to click button
    expect(
      (
        await router.handleUpdate(
          makeCallbackUpdate(3, cbData, {
            chatId: '11111',
            senderId: '11111',
            sourceMessageId: 501,
          }),
        )
      ).stage,
    ).toBe('rejected');

    // Grant generation bumped -> old button rejected!
    setGrantGeneration(2);
    expect(
      (await router.handleUpdate(makeCallbackUpdate(4, cbData, { sourceMessageId: 501 }))).stage,
    ).toBe('rejected');

    // Fresh list + button expiry after 5 minutes
    await router.handleUpdate(makePrivateMessageUpdate(5, '/sessions'));
    const freshCb = (
      sentMessages.at(-1)!.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    advanceMs(6 * 60 * 1000);
    expect(
      (await router.handleUpdate(makeCallbackUpdate(6, freshCb, { sourceMessageId: 502 }))).stage,
    ).toBe('rejected');

    expect(dispatchChannel).not.toHaveBeenCalledWith(
      expect.objectContaining({ intent: expect.objectContaining({ kind: 'select' }) }),
    );
  });

  it('replies "Finish this on desktop first." when editor refuses switch due to DESKTOP_BUSY', async () => {
    const { router, sentMessages, recovery } = setupRouter({
      dispatchChannel: async (req) => {
        if (req.intent.kind === 'list') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [{ grantId: 'grant-1', alias: 'Rough cut', modelLabel: 'GPT-4o mini' }],
          };
        }
        return {
          version: 1,
          requestId: req.requestId,
          editorGeneration: req.editorGeneration,
          kind: 'refused',
          code: 'DESKTOP_BUSY',
          message: 'Desktop edit or approval in progress.',
        };
      },
    });

    await router.handleUpdate(makePrivateMessageUpdate(1, '/sessions'));
    const cbData = (
      sentMessages.at(-1)!.replyMarkup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!.callback_data;
    await router.handleUpdate(makeCallbackUpdate(2, cbData, { sourceMessageId: 501 }));

    expect(recovery.getLiveBinding()).toBeUndefined();
    expect(sentMessages.at(-1)?.text).toContain('Finish this on desktop first.');
  });

  it('rejects unknown slash commands, unsupported media, and secret-like prompt text without calling the model', async () => {
    const { router, sentMessages, recovery, dispatchChannel } = setupRouter();
    recovery.publishBinding({
      bindingId: 'bind-1',
      grantId: 'grant-1',
      alias: 'Rough cut',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 1,
      grantGeneration: 1,
      readyMessageId: 10,
      readyMessageDateSec: 1734740040,
      readyAfterUpdateId: 0,
    });

    // Unknown slash command (/apply) must NEVER fall through to prompt!
    const unknownCmd = await router.handleUpdate(makePrivateMessageUpdate(1, '/apply all edits'));
    expect(unknownCmd.stage).toBe('rejected');

    // Unsupported media (photo with caption) must NEVER fall through to prompt!
    const mediaMsg = await router.handleUpdate(
      makePrivateMessageUpdate(2, '', { photo: true, caption: 'Shorten this clip' }),
    );
    expect(mediaMsg.stage).toBe('rejected');

    // Secret-like input in prompt is rejected before dispatch!
    const secretPrompt = await router.handleUpdate(
      makePrivateMessageUpdate(3, 'My API key is sk-proj-secret1234567890abcdef'),
    );
    expect(secretPrompt.stage).toBe('rejected');

    expect(dispatchChannel).not.toHaveBeenCalled();
    expect(sentMessages.length).toBeGreaterThanOrEqual(3);
  });

  it('supports /status, /help, /detach, and scoped /stop (refusing to stop desktop runs)', async () => {
    const { router, sentMessages, recovery, dispatchChannel, onDetachGrant } = setupRouter();

    // /help costs zero editor/model calls
    await router.handleUpdate(makePrivateMessageUpdate(1, '/help'));
    expect(dispatchChannel).not.toHaveBeenCalled();
    expect(sentMessages.at(-1)?.text).toContain('/sessions');

    // /status with no active binding costs zero model calls
    await router.handleUpdate(makePrivateMessageUpdate(2, '/status'));
    expect(dispatchChannel).not.toHaveBeenCalled();

    // Bind a session and test /stop with no owned phone run (must NOT send stop to cancel a desktop run!)
    recovery.publishBinding({
      bindingId: 'bind-1',
      grantId: 'grant-1',
      alias: 'Rough cut',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 1,
      grantGeneration: 1,
      readyMessageId: 10,
      readyMessageDateSec: 1734740040,
      readyAfterUpdateId: 2,
    });
    await router.handleUpdate(makePrivateMessageUpdate(3, '/stop'));
    expect(dispatchChannel).not.toHaveBeenCalledWith(
      expect.objectContaining({ intent: expect.objectContaining({ kind: 'stop' }) }),
    );

    // Register an active phone-owned run -> /stop dispatches scoped stop with runId + epoch
    recovery.setActiveRun({ runId: 'run-phone-1', epoch: 7, updateId: 10 });
    await router.handleUpdate(makePrivateMessageUpdate(4, '/stop'));
    expect(dispatchChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: { kind: 'stop', bindingId: 'bind-1', runId: 'run-phone-1', epoch: 7 },
      }),
    );

    // /detach clears live binding, invokes onDetachGrant(binding.grantId), and confirms Remote Control stopped
    await router.handleUpdate(makePrivateMessageUpdate(5, '/detach'));
    expect(recovery.getLiveBinding()).toBeUndefined();
    expect(onDetachGrant).toHaveBeenCalledExactlyOnceWith('grant-1');
    expect(sentMessages.at(-1)?.text).toContain('Stopped Remote Control for <b>Rough cut</b>');

    // Second /detach with no attached binding does not re-invoke onDetachGrant
    await router.handleUpdate(makePrivateMessageUpdate(6, '/detach'));
    expect(onDetachGrant).toHaveBeenCalledTimes(1);
    expect(sentMessages.at(-1)?.text).toContain('No conversation is currently attached.');
  });

  it('delivers exact saved reply via "Show saved reply" button without regenerating on ambiguous send failure', async () => {
    const { router, botClient, sentMessages, recovery, dispatchChannel } = setupRouter();
    recovery.publishBinding({
      bindingId: 'bind-1',
      grantId: 'grant-1',
      alias: 'Rough cut',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 1,
      grantGeneration: 1,
      readyMessageId: 10,
      readyMessageDateSec: 1734740040,
      readyAfterUpdateId: 0,
    });

    // Fail the FIRST sendMessage call with an ambiguous NETWORK error, then succeed on notice & retrieval
    (botClient.sendMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new TelegramBotError({ code: 'NETWORK', message: 'connection reset' }),
    );

    const promptRes = await router.handleUpdate(
      makePrivateMessageUpdate(1, 'Shorten that opener.'),
    );
    expect(promptRes.stage).toBe('delivery-uncertain');
    expect(dispatchChannel).toHaveBeenCalledTimes(1);

    const noticeMsg = sentMessages.at(-1)!;
    const noticeMsgId = 500 + sentMessages.length;
    const showBtn = (
      noticeMsg.replyMarkup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard[0]![0]!;
    expect(showBtn.text).toBe('Show saved reply');

    // Tapping "Show saved reply" delivers the exact saved reply with ZERO second model dispatch!
    const retrieveRes = await router.handleUpdate(
      makeCallbackUpdate(2, showBtn.callback_data, { sourceMessageId: noticeMsgId }),
    );
    expect(retrieveRes.stage).toBe('delivered');
    expect(sentMessages.at(-1)?.text).toBe('Trim the opening to 6 seconds.');
    expect(dispatchChannel).toHaveBeenCalledTimes(1);

    // Replay of the same retrieval button is rejected
    const replay = await router.handleUpdate(
      makeCallbackUpdate(3, showBtn.callback_data, { sourceMessageId: noticeMsgId }),
    );
    expect(replay.stage).toBe('rejected');
  });

  it('Priority 2: reports phone-safe alias, ACP agent/model label, continuation mode, and replies-only scope on /sessions, Ready, and /status', async () => {
    const { router, sentMessages, recovery } = setupRouter({
      dispatchChannel: async (req) => {
        if (req.intent.kind === 'list') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'session-list',
            sessions: [
              {
                grantId: 'grant-acp-exact',
                alias: 'Color Pass',
                modelLabel: 'Qwen Code · Qwen3.8-Flash',
                routeKind: 'acp',
                continuationMode: 'exact',
              },
              {
                grantId: 'grant-acp-history',
                alias: 'Story Notes',
                modelLabel: 'Claude Code · Default',
                routeKind: 'acp',
                continuationMode: 'history',
              },
            ],
          };
        }
        if (req.intent.kind === 'select') {
          const isExact = req.intent.grantId === 'grant-acp-exact';
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'selected',
            bindingId: `bind-${req.intent.grantId}`,
            grantId: req.intent.grantId,
            alias: isExact ? 'Color Pass' : 'Story Notes',
            modelLabel: isExact ? 'Qwen Code · Qwen3.8-Flash' : 'Claude Code · Default',
            routeKind: 'acp',
            continuationMode: isExact ? 'exact' : 'history',
          };
        }
        return {
          version: 1,
          requestId: req.requestId,
          editorGeneration: req.editorGeneration,
          kind: 'detached',
          bindingId: 'bind-grant-acp-exact',
        };
      },
    });

    await router.handleUpdate(makePrivateMessageUpdate(1, '/sessions'));
    const picker = sentMessages.at(-1)!;
    const pickerMarkup = picker.replyMarkup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(picker.text).toContain('<b>Shared Conversations</b>');
    expect(picker.text).toContain('Select a conversation to continue:');
    expect(picker.text).not.toContain('replies-only');
    expect(pickerMarkup.inline_keyboard[0]![0]!.text).toContain('Color Pass');
    expect(pickerMarkup.inline_keyboard[0]![0]!.text).toContain('Qwen Code · Qwen3.8-Flash');
    expect(pickerMarkup.inline_keyboard[0]![0]!.text).toContain('Exact');
    expect(pickerMarkup.inline_keyboard[1]![0]!.text).toContain('Story Notes');
    expect(pickerMarkup.inline_keyboard[1]![0]!.text).toContain('Claude Code · Default');
    expect(pickerMarkup.inline_keyboard[1]![0]!.text).toContain('History');

    // Select Exact ACP session -> Ready message + /status report continuation mode & scope
    const sourceMessageId = 500 + sentMessages.length;
    await router.handleUpdate(
      makeCallbackUpdate(2, pickerMarkup.inline_keyboard[0]![0]!.callback_data, {
        sourceMessageId,
      }),
    );
    const readyText = sentMessages.at(-1)!.text;
    expect(readyText).toContain('<b>Connected · Color Pass</b>');
    expect(readyText).toContain('• <b>Engine:</b> Qwen Code · Qwen3.8-Flash');
    expect(readyText).toContain('• <b>Mode:</b> Exact agent resume');
    expect(readyText).toContain('• <b>Approval:</b> Review every edit');
    expect(recovery.getLiveBinding()?.continuationMode).toBe('exact');

    await router.handleUpdate(makePrivateMessageUpdate(3, '/status'));
    const statusText = sentMessages.at(-1)!.text;
    expect(statusText).toContain('<b>Status · Color Pass</b>');
    expect(statusText).toContain('• <b>State:</b> Ready');
    expect(statusText).toContain('• <b>Engine:</b> Qwen Code · Qwen3.8-Flash');
    expect(statusText).toContain('• <b>Mode:</b> Exact agent resume');
    expect(statusText).toContain('• <b>Approval:</b> Off (review every edit)');

    // Switch to History ACP session -> Ready & /status report Saved JoyCode history
    await router.handleUpdate(makePrivateMessageUpdate(4, '/resume'));
    const picker2 = sentMessages.at(-1)!;
    const picker2Markup = picker2.replyMarkup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    await router.handleUpdate(
      makeCallbackUpdate(5, picker2Markup.inline_keyboard[1]![0]!.callback_data, {
        sourceMessageId: 500 + sentMessages.length,
      }),
    );
    expect(sentMessages.at(-1)!.text).toContain('• <b>Mode:</b> Saved JoyCode history');
    await router.handleUpdate(makePrivateMessageUpdate(6, '/status'));
    expect(sentMessages.at(-1)!.text).toContain('• <b>Mode:</b> Saved JoyCode history');
  });

  it('refuses to dispatch rename-rollback when renameRollbackToken is missing even if previousDesktopTitle is present', async () => {
    let nextRenameOutcome: Partial<Extract<ChannelOutcome, { readonly kind: 'control-result' }>> = {
      previousDesktopTitle: 'Different Desktop Title',
    };
    const { router, sentMessages, recovery, dispatchChannel } = setupRouter({
      onControlUpdated: () => false,
      dispatchChannel: async (req) => {
        if (req.intent.kind === 'control' && req.intent.action === 'rename') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'control-result',
            bindingId: req.intent.bindingId,
            action: 'rename',
            text: `Renamed conversation to "${req.intent.value}".`,
            updatedAlias: req.intent.value ?? 'Renamed',
            ...nextRenameOutcome,
          };
        }
        if (req.intent.kind === 'control' && req.intent.action === 'rename-rollback') {
          return {
            version: 1,
            requestId: req.requestId,
            editorGeneration: req.editorGeneration,
            kind: 'control-result',
            bindingId: req.intent.bindingId,
            action: 'rename-rollback',
            text: 'Reverted desktop conversation title.',
            rollbackStatus: 'reverted',
          };
        }
        throw new Error(`Unexpected intent: ${JSON.stringify(req.intent)}`);
      },
    });

    recovery.publishBinding({
      bindingId: 'bind-1',
      grantId: 'grant-1',
      alias: 'Shared Alias',
      modelLabel: 'GPT-4o mini',
      editorGeneration: 1,
      grantGeneration: 1,
      readyMessageId: 10,
      readyMessageDateSec: 1734740040,
      readyAfterUpdateId: 0,
    });

    // 1. previousDesktopTitle present, renameRollbackToken omitted -> MUST NOT dispatch rename-rollback
    const missingTokenRes = await router.handleUpdate(
      makePrivateMessageUpdate(1, '/title Attempt Without Token'),
    );
    expect(missingTokenRes.stage).toBe('rejected');
    expect(missingTokenRes.disposition).toBe('title-persist-failed-rollback-unavailable');
    expect(dispatchChannel).toHaveBeenCalledTimes(1);
    expect(dispatchChannel).not.toHaveBeenCalledWith(
      expect.objectContaining({
        intent: expect.objectContaining({ kind: 'control', action: 'rename-rollback' }),
      }),
    );
    expect(sentMessages.at(-1)?.text).toContain('prior desktop title was unavailable');

    // 2. previousDesktopTitle === null (untitled session), renameRollbackToken omitted -> MUST NOT dispatch
    nextRenameOutcome = {
      previousDesktopTitle: null,
    };
    const untitledMissingTokenRes = await router.handleUpdate(
      makePrivateMessageUpdate(2, '/title Untitled Without Token'),
    );
    expect(untitledMissingTokenRes.stage).toBe('rejected');
    expect(untitledMissingTokenRes.disposition).toBe('title-persist-failed-rollback-unavailable');
    expect(dispatchChannel).toHaveBeenCalledTimes(2);
    expect(dispatchChannel).not.toHaveBeenCalledWith(
      expect.objectContaining({
        intent: expect.objectContaining({ kind: 'control', action: 'rename-rollback' }),
      }),
    );

    // 3. previousDesktopTitle present, renameRollbackToken empty string -> rejected as invalid outcome, MUST NOT dispatch rollback
    nextRenameOutcome = {
      previousDesktopTitle: 'Different Desktop Title',
      renameRollbackToken: '',
    };
    const emptyTokenRes = await router.handleUpdate(
      makePrivateMessageUpdate(3, '/title Attempt Empty Token'),
    );
    expect(emptyTokenRes.stage).toBe('rejected');
    expect(emptyTokenRes.disposition).toBe('title-failed');
    expect(dispatchChannel).toHaveBeenCalledTimes(3);
    expect(dispatchChannel).not.toHaveBeenCalledWith(
      expect.objectContaining({
        intent: expect.objectContaining({ kind: 'control', action: 'rename-rollback' }),
      }),
    );

    // 4. Positive control: valid renameRollbackToken present -> dispatches rename-rollback with token
    nextRenameOutcome = {
      previousDesktopTitle: 'Different Desktop Title',
      renameRollbackToken: 'ren-valid-tok-1',
    };
    const withTokenRes = await router.handleUpdate(
      makePrivateMessageUpdate(4, '/title Attempt With Token'),
    );
    expect(withTokenRes.stage).toBe('rejected');
    expect(withTokenRes.disposition).toBe('title-persist-failed');
    expect(dispatchChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: expect.objectContaining({
          kind: 'control',
          bindingId: 'bind-1',
          action: 'rename-rollback',
          previousValue: 'Different Desktop Title',
          expectedValue: 'Attempt With Token',
          rollbackToken: 'ren-valid-tok-1',
        }),
      }),
    );
  });

  it('delivers trusted screened hostSummary on both immediate and async refusal paths while keeping untrusted INTERNAL_ERROR messages generic and escaping HTML', async () => {
    const partialSummary =
      'Partial edit: modified x.js; failed y.js (patch_file failed: STALE_FILE; not modified). Targeted check passed: `node --test green.test.js` (exit 0).';
    const failureSummary =
      'No workspace files were modified. Unresolved failing check(s): `node --test` (full, cwd=., exited 1).';
    const htmlSummary =
      'Partial edit: modified <x>&y.js; failed z.js (patch_file failed: STALE_FILE; not modified).';

    for (const mode of ['sync', 'async'] as const) {
      for (const [label, summary, expectedSub] of [
        ['partial', partialSummary, 'y.js'],
        ['failure', failureSummary, 'node --test'],
        ['html-escape', htmlSummary, '&lt;x&gt;&amp;y.js'],
      ] as const) {
        let reqId = '';
        const makeRefusal = (): ChannelOutcome => ({
          version: 1,
          requestId: reqId,
          editorGeneration: 1,
          kind: 'refused',
          code: 'INTERNAL_ERROR',
          message: 'Unable to complete this turn right now. Check Joy Code on desktop.',
          hostSummary: summary,
        });
        const { router, sentMessages, recovery } = setupRouter({
          dispatchChannel: async (req) => {
            reqId = req.requestId;
            return mode === 'sync'
              ? makeRefusal()
              : {
                  version: 1,
                  requestId: reqId,
                  editorGeneration: 1,
                  kind: 'prompt-accepted',
                  bindingId: 'bind-1',
                  runId: 'run-1',
                  epoch: 1,
                  userMessageId: 'u_1',
                  assistantMessageId: 'a_1',
                  stage: 'dispatch-started',
                };
          },
        });
        recovery.publishBinding({
          bindingId: 'bind-1',
          grantId: 'grant-1',
          alias: 'Rough cut',
          modelLabel: 'Qwen Code',
          editorGeneration: 1,
          grantGeneration: 1,
          readyMessageId: 10,
          readyMessageDateSec: 1734740040,
          readyAfterUpdateId: 0,
        });
        let res: { readonly disposition?: string } | undefined = await router.handleUpdate(
          makePrivateMessageUpdate(1, `Check ${label}`),
        );
        if (mode === 'async') {
          res = await router.handleAsyncTurnOutcome(makeRefusal());
        }
        expect(res?.disposition).toContain('refused:INTERNAL_ERROR');
        expect(sentMessages.at(-1)?.text).toContain(expectedSub);
        if (label === 'html-escape') {
          expect(sentMessages.at(-1)?.text).not.toContain('<x>');
        }
      }

      // Untrusted INTERNAL_ERROR without typed hostSummary MUST stay generic even if message mimics a prefix or contains raw errors
      for (const untrustedMsg of [
        'TypeError: secret stack trace at /Users/hadi/app.ts:12',
        partialSummary,
        'Tests are now passing.',
      ]) {
        let reqId = '';
        const makeUntrustedRefusal = (): ChannelOutcome => ({
          version: 1,
          requestId: reqId,
          editorGeneration: 1,
          kind: 'refused',
          code: 'INTERNAL_ERROR',
          message: untrustedMsg,
        });
        const { router, sentMessages, recovery } = setupRouter({
          dispatchChannel: async (req) => {
            reqId = req.requestId;
            return mode === 'sync'
              ? makeUntrustedRefusal()
              : {
                  version: 1,
                  requestId: reqId,
                  editorGeneration: 1,
                  kind: 'prompt-accepted',
                  bindingId: 'bind-1',
                  runId: 'run-1',
                  epoch: 1,
                  userMessageId: 'u_1',
                  assistantMessageId: 'a_1',
                  stage: 'dispatch-started',
                };
          },
        });
        recovery.publishBinding({
          bindingId: 'bind-1',
          grantId: 'grant-1',
          alias: 'Rough cut',
          modelLabel: 'Qwen Code',
          editorGeneration: 1,
          grantGeneration: 1,
          readyMessageId: 10,
          readyMessageDateSec: 1734740040,
          readyAfterUpdateId: 0,
        });
        let res: { readonly disposition?: string } | undefined = await router.handleUpdate(
          makePrivateMessageUpdate(1, 'Check untrusted'),
        );
        if (mode === 'async') {
          res = await router.handleAsyncTurnOutcome(makeUntrustedRefusal());
        }
        expect(res?.disposition).toContain('refused:INTERNAL_ERROR');
        expect(sentMessages.at(-1)?.text).toBe(
          'Could not complete that request right now. Check JOY Media on desktop.',
        );
      }
    }
  });
});
