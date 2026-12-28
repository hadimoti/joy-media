import { describe, expect, it, vi } from 'vitest';
import {
  FALLBACK_DESKTOP_REPLY,
  MAX_TELEGRAM_PART_UTF16,
  sanitizeVerifiedExportPaths,
  screenOutboundTelegramText,
  splitTelegramReplyText,
  createTelegramDeliveryService,
} from './delivery.js';
import { TelegramBotError, type TelegramBotClient } from './bot-client.js';

describe('screenOutboundTelegramText', () => {
  it('allows normal safe English, Persian, and emoji replies', () => {
    const safe = 'Cut the opening shot to 6 seconds. سکانس اول را کوتاه کن 🎬';
    const result = screenOutboundTelegramText(safe);
    expect(result.safe).toBe(true);
    expect(result.text).toBe(safe);
  });

  it('substitutes exact fallback on secrets, tokens, private keys, local paths, and hidden reasoning', () => {
    const unsafeSamples = [
      'Use token 123456789:AAFakeTokenValue_0123456789abcdefXYZ to connect',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
      'Open D:\\Users\\example\\Desktop\\secret.joyproj on disk',
      'Open D:/Users/example/Desktop/secret.joyproj on disk',
      'Check D:/footage/private-clip.mov',
      'Check /Users/example/Documents/private.txt for notes',
      'See /home/admin/.ssh/id_rsa',
      'File at file:///D:/Users/example/secret.mp4',
      'Key is sk-proj-abcdef0123456789abcdef012345',
      '<thinking>internal chain of thought</thinking> Final answer',
    ];
    for (const sample of unsafeSamples) {
      const result = screenOutboundTelegramText(sample, {
        extraSecrets: ['123456789:AAFakeTokenValue_0123456789abcdefXYZ'],
      });
      expect(result.safe).toBe(false);
      expect(result.text).toBe(FALLBACK_DESKTOP_REPLY);
    }
  });

  it('replaces ONLY exact verified export paths with their basename while keeping arbitrary or sensitive local paths 100% fail-closed', () => {
    const verified = [
      {
        canonicalOutputPath: 'E:\\Exports\\project15-v123-final.mp4',
        fileName: 'project15-v123-final.mp4',
      },
    ];

    // Exact Windows path, forward-slash path, lowercase drive, backticked, bold, and file:/// URL
    const summaryReply = [
      'Render complete! Exported 1080x1920 30fps master to E:\\Exports\\project15-v123-final.mp4.',
      'Also checked `e:/Exports/project15-v123-final.mp4` and **E:\\Exports\\project15-v123-final.mp4**.',
      'Link: (file:///E:/Exports/project15-v123-final.mp4)',
    ].join('\n');

    const screened = screenOutboundTelegramText(summaryReply, { verifiedExports: verified });
    expect(screened.safe).toBe(true);
    expect(screened.text).toContain('Render complete! Exported 1080x1920 30fps master');
    expect(screened.text).toContain('`project15-v123-final.mp4`');
    expect(screened.text).not.toContain('E:\\Exports');
    expect(screened.text).not.toContain('e:/Exports');
    expect(screened.text).not.toContain('file:///');

    // Arbitrary local path alongside a verified export MUST STILL fail closed!
    const mixedWithArbitrary = screenOutboundTelegramText(
      'Exported E:\\Exports\\project15-v123-final.mp4 from source D:\\Private\\raw-footage.mov',
      { verifiedExports: verified },
    );
    expect(mixedWithArbitrary.safe).toBe(false);
    expect(mixedWithArbitrary.text).toBe(FALLBACK_DESKTOP_REPLY);

    // Prefix/suffix extension spoofing MUST NOT be replaced and MUST fail closed!
    const suffixSpoof = screenOutboundTelegramText(
      'Check E:\\Exports\\project15-v123-final.mp4.bak or E:\\Exports\\project15-v123-final.mp4\\secret.txt',
      { verifiedExports: verified },
    );
    expect(suffixSpoof.safe).toBe(false);
    expect(suffixSpoof.text).toBe(FALLBACK_DESKTOP_REPLY);

    // Secrets alongside a verified export MUST STILL fail closed!
    const secretAlongsideVerified = screenOutboundTelegramText(
      'Saved E:\\Exports\\project15-v123-final.mp4 with key sk-proj-abcdef0123456789abcdef012345',
      { verifiedExports: verified },
    );
    expect(secretAlongsideVerified.safe).toBe(false);
    expect(secretAlongsideVerified.text).toBe(FALLBACK_DESKTOP_REPLY);

    // HTML mode preserves <code> wrapper cleanly without injecting backticks
    expect(
      sanitizeVerifiedExportPaths(
        '<b>Saved</b> <code>E:\\Exports\\project15-v123-final.mp4</code>',
        verified,
        { wrapBackticks: false },
      ),
    ).toBe('<b>Saved</b> <code>project15-v123-final.mp4</code>');

    // Cross-platform POSIX verified export paths + file:/// URLs work identically on Windows & Linux
    const posixVerified = [
      {
        canonicalOutputPath: '/home/creator/Exports/reel cut v123.mp4',
        fileName: '',
      },
    ];
    const posixScreened = screenOutboundTelegramText(
      [
        'Exported to /home/creator/Exports/reel cut v123.mp4.',
        'Link: (file:///home/creator/Exports/reel%20cut%20v123.mp4)',
      ].join('\n'),
      { verifiedExports: posixVerified },
    );
    expect(posixScreened.safe).toBe(true);
    expect(posixScreened.text).toContain('`reel cut v123.mp4`');
    expect(posixScreened.text).not.toContain('/home/creator');
    expect(posixScreened.text).not.toContain('file:///');
  });
});

describe('splitTelegramReplyText', () => {
  it('returns a single chunk without labels when within limit', () => {
    const parts = splitTelegramReplyText('Short reply.');
    expect(parts).toEqual(['Short reply.']);
  });

  it('splits long English, Persian (with ZWNJ), and ZWJ emoji text at grapheme boundaries within 3,800 UTF-16 units including part labels', () => {
    const familyEmoji = '👨‍👩‍👧‍👦'; // 11 UTF-16 code units, 1 grapheme cluster
    const persianChunk = 'تدوین\u200Cسکانس '; // Persian with ZWNJ
    const mixed = `${familyEmoji.repeat(400)}\n${persianChunk.repeat(450)}${'A'.repeat(2000)}`;

    const parts = splitTelegramReplyText(mixed);
    expect(parts.length).toBeGreaterThanOrEqual(3);

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      expect(part.length).toBeLessThanOrEqual(MAX_TELEGRAM_PART_UTF16);
      expect(part.startsWith(`[${i + 1}/${parts.length}]\n`)).toBe(true);
      // Verify no lone surrogates (no broken UTF-16 pairs or split ZWJ emoji)
      for (let c = 0; c < part.length; c += 1) {
        const code = part.charCodeAt(c);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = part.charCodeAt(c + 1);
          expect(next).toBeGreaterThanOrEqual(0xdc00);
          expect(next).toBeLessThanOrEqual(0xdfff);
        }
      }
    }

    // Reassembled body (without labels) preserves every single familyEmoji intact
    const rejoined = parts.map((p) => p.replace(/^\[\d+\/\d+\]\n/, '')).join('');
    const emojiMatches = rejoined.match(/👨‍👩‍👧‍👦/g) ?? [];
    expect(emojiMatches).toHaveLength(400);
  });
});

describe('TelegramDeliveryService', () => {
  function makeFakeBotClient(overrides: Partial<TelegramBotClient> = {}): TelegramBotClient {
    let msgId = 100;
    return {
      getMe: vi.fn(),
      getWebhookInfo: vi.fn(),
      getUpdates: vi.fn(),
      answerCallbackQuery: vi.fn(async () => true),
      sendMessage: vi.fn(async (opts) => ({
        messageId: ++msgId,
        date: 1734740100,
        chatId: opts.chatId,
      })),
      ...overrides,
    };
  }

  it('blocks outbound delivery when transfer policy is local-only or revoked', async () => {
    const bot = makeFakeBotClient();
    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => false,
    });

    const res = await delivery.deliverReply({
      chatId: '998877',
      text: 'Hello',
      isStillAuthorized: () => true,
    });
    expect(res.status).toBe('blocked-policy');
    expect(bot.sendMessage).not.toHaveBeenCalled();
  });

  it('tracks per-part acks and stops immediately if authorization is revoked after part 1', async () => {
    let authorized = true;
    const sentTexts: string[] = [];
    const bot = makeFakeBotClient({
      sendMessage: vi.fn(async (opts) => {
        sentTexts.push(opts.text);
        // Revoke authorization immediately after part 1 succeeds
        authorized = false;
        return { messageId: 200 + sentTexts.length, date: 1734740100, chatId: opts.chatId };
      }),
    });
    const onPartAck = vi.fn();
    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => true,
    });

    const longReply = 'Word '.repeat(1200);
    const res = await delivery.deliverReply({
      chatId: '998877',
      text: longReply,
      isStillAuthorized: () => authorized,
      onPartAck,
    });

    expect(res.status).toBe('revoked-mid-delivery');
    expect(res.acknowledgedParts).toBe(1);
    expect(res.totalParts).toBeGreaterThan(1);
    expect(sentTexts).toHaveLength(1);
    expect(onPartAck).toHaveBeenCalledWith(1, res.totalParts);
  });

  it('does NOT blindly retry an ambiguous network failure; marks delivery-uncertain and offers Show saved reply', async () => {
    let calls = 0;
    const bot = makeFakeBotClient({
      sendMessage: vi.fn(async (opts) => {
        calls += 1;
        if (calls === 1) {
          // Ambiguous network error on part 1 — server may or may not have received it!
          throw new TelegramBotError({ code: 'NETWORK', message: 'socket hang up' });
        }
        return { messageId: 300, date: 1734740200, chatId: opts.chatId };
      }),
    });
    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => true,
    });

    const res = await delivery.deliverReply({
      chatId: '998877',
      text: 'The blue door opens at six seconds.',
      isStillAuthorized: () => true,
      savedReplyButton: { text: 'Show saved reply', callbackData: 'r:opaque_handle_1' },
    });

    expect(res.status).toBe('delivery-uncertain');
    expect(res.acknowledgedParts).toBe(0);
    // Must NOT have blindly retried the ambiguous reply send!
    // Only 1 attempt for the reply (plus optional 1 notice with Show saved reply button).
    expect(calls).toBeLessThanOrEqual(2);
    if (calls === 2) {
      const secondCall = (bot.sendMessage as ReturnType<typeof vi.fn>).mock.calls[1]?.[0];
      expect(secondCall.replyMarkup?.inline_keyboard?.[0]?.[0]).toEqual({
        text: 'Show saved reply',
        callback_data: 'r:opaque_handle_1',
      });
    }
  });

  it('respects 429 retry_after before retrying a provably unaccepted rate-limited send', async () => {
    let attempt = 0;
    const sleptMs: number[] = [];
    const bot = makeFakeBotClient({
      sendMessage: vi.fn(async (opts) => {
        attempt += 1;
        if (attempt === 1) {
          throw new TelegramBotError({
            code: 'RATE_LIMITED',
            httpStatus: 429,
            retryAfterSeconds: 3,
            message: 'Too Many Requests',
          });
        }
        return { messageId: 401, date: 1734740300, chatId: opts.chatId };
      }),
    });

    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => true,
      sleep: async (ms) => {
        sleptMs.push(ms);
      },
    });

    const res = await delivery.deliverReply({
      chatId: '998877',
      text: 'Rate limited reply',
      isStillAuthorized: () => true,
    });

    expect(res.status).toBe('delivered');
    expect(sleptMs).toEqual([3_000]);
    expect(attempt).toBe(2);
  });

  it('formats Markdown replies as Telegram HTML and falls back once to plain text on HTTP 400 parse errors', async () => {
    const sentCalls: Array<{ text: string; parseMode?: string }> = [];
    let attempt = 0;
    const bot = makeFakeBotClient({
      sendMessage: vi.fn(async (opts) => {
        attempt += 1;
        sentCalls.push({
          text: opts.text,
          ...(opts.parseMode !== undefined ? { parseMode: opts.parseMode } : {}),
        });
        if (attempt === 1) {
          throw new TelegramBotError({
            code: 'API_ERROR',
            httpStatus: 400,
            message: 'Bad Request: can not parse entities',
          });
        }
        return { messageId: 500 + attempt, date: 1734740400, chatId: opts.chatId };
      }),
    });

    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => true,
    });

    const res = await delivery.deliverReply({
      chatId: '998877',
      text: '## Notes\n- Trim **intro** to `6s`',
      isStillAuthorized: () => true,
    });

    expect(res.status).toBe('delivered');
    expect(sentCalls).toEqual([
      { text: '<b>Notes</b>\n• Trim <b>intro</b> to <code>6s</code>', parseMode: 'HTML' },
      { text: '## Notes\n- Trim **intro** to `6s`' },
    ]);

    // sendNotice also sends HTML and falls back to plain text on HTTP 400
    sentCalls.length = 0;
    attempt = 0;
    const noticeRes = await delivery.sendNotice({
      chatId: '998877',
      text: 'Status · Ready',
      html: '<b>Status · Ready</b>',
    });
    expect(noticeRes.ok).toBe(true);
    expect(sentCalls).toEqual([
      { text: '<b>Status · Ready</b>', parseMode: 'HTML' },
      { text: 'Status · Ready' },
    ]);
  });

  it('Fix 2 (Hidden approval details): strips inline buttons and fails closed when action details are redacted, while clean approval cards succeed', async () => {
    const sentPayloads: Array<{ text: string; replyMarkup?: unknown }> = [];
    const bot = makeFakeBotClient({
      sendMessage: vi.fn(async (opts) => {
        sentPayloads.push({ text: opts.text, replyMarkup: opts.replyMarkup });
        return { messageId: 600 + sentPayloads.length, date: 1734740500, chatId: opts.chatId };
      }),
    });
    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => true,
    });

    const buttons = [
      [
        { text: 'Approve once', callback_data: 'ca:1' },
        { text: 'Deny', callback_data: 'cd:1' },
      ],
    ];

    // Positive control: clean card sends full details + Approve once buttons and returns ok: true
    const cleanRes = await delivery.sendNotice({
      chatId: '998877',
      text: 'Review Coding Action · Demo\nRun: node --test\nTap Approve once or Deny.',
      buttons,
    });
    expect(cleanRes.ok).toBe(true);
    expect(sentPayloads[0]?.text).toContain('Run: node --test');
    expect(sentPayloads[0]?.replyMarkup).toEqual({ inline_keyboard: buttons });

    // Redacted body: MUST withhold inline buttons and return ok: false, redacted: true
    const redactedRes = await delivery.sendNotice({
      chatId: '998877',
      text: 'Review Coding Action · Demo\nCommand: echo sk-proj-abcdef0123456789abcdef012345\nTap Approve once or Deny.',
      buttons,
    });
    expect(redactedRes.ok).toBe(false);
    if (!redactedRes.ok) {
      expect(redactedRes.redacted).toBe(true);
    }
    expect(sentPayloads[1]?.text).toBe(FALLBACK_DESKTOP_REPLY);
    expect(sentPayloads[1]?.replyMarkup).toBeUndefined();
  });

  it('deliverReply preserves Joy Code summary when verifiedExports is supplied via options or per-call input', async () => {
    const sentTexts: string[] = [];
    const bot = makeFakeBotClient({
      sendMessage: vi.fn(async (opts) => {
        sentTexts.push(opts.text);
        return { messageId: 700 + sentTexts.length, date: 1734740600, chatId: opts.chatId };
      }),
    });
    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => true,
      getVerifiedExports: () => [
        {
          canonicalOutputPath: 'E:\\Exports\\reel-v123.mp4',
          fileName: 'reel-v123.mp4',
        },
      ],
    });

    const res = await delivery.deliverReply({
      chatId: '998877',
      text: 'All 4 scenes rendered cleanly to E:\\Exports\\reel-v123.mp4 (1080x1920, 30fps).',
      isStillAuthorized: () => true,
    });
    expect(res.status).toBe('delivered');
    expect(res.substitutedFallback).toBe(false);
    expect(res.screenedText).toContain('`reel-v123.mp4`');
    expect(res.screenedText).not.toContain('E:\\Exports');
    expect(sentTexts[0]).toContain('reel-v123.mp4');
    expect(sentTexts[0]).not.toBe(FALLBACK_DESKTOP_REPLY);
  });

  it('P2-1a: sanitizes HTML-escaped verified export paths containing & in sendNotice and editOrSendNotice, and falls back to plain text if HTML still contains an unverified local path', async () => {
    const sentPayloads: Array<{ method: string; text: string; parseMode?: string }> = [];
    const bot = makeFakeBotClient({
      sendMessage: vi.fn(async (opts) => {
        sentPayloads.push({
          method: 'sendMessage',
          text: opts.text,
          ...(opts.parseMode !== undefined ? { parseMode: opts.parseMode } : {}),
        });
        return { messageId: 800 + sentPayloads.length, date: 1734740700, chatId: opts.chatId };
      }),
      editMessageText: vi.fn(async (opts) => {
        sentPayloads.push({
          method: 'editMessageText',
          text: opts.text,
          ...(opts.parseMode !== undefined ? { parseMode: opts.parseMode } : {}),
        });
        return { messageId: opts.messageId, date: 1734740700, chatId: opts.chatId };
      }),
    });

    const verified = [
      {
        canonicalOutputPath: 'E:\\R&D\\exports\\cut&final.mp4',
        fileName: 'cut&final.mp4',
      },
    ];
    const delivery = createTelegramDeliveryService({
      botClient: bot,
      isTransferAllowed: () => true,
      getVerifiedExports: () => verified,
    });

    // 1. sendNotice with HTML-escaped path `E:\R&amp;D\exports\cut&amp;final.mp4` -> replaced cleanly with HTML-escaped basename `cut&amp;final.mp4`!
    const noticeRes = await delivery.sendNotice({
      chatId: '998877',
      text: 'Saved E:\\R&D\\exports\\cut&final.mp4 cleanly.',
      html: '<b>Saved</b> <code>E:\\R&amp;D\\exports\\cut&amp;final.mp4</code> cleanly.',
    });
    expect(noticeRes.ok).toBe(true);
    expect(sentPayloads[0]).toEqual({
      method: 'sendMessage',
      text: '<b>Saved</b> <code>cut&amp;final.mp4</code> cleanly.',
      parseMode: 'HTML',
    });

    // 2. editOrSendNotice with HTML-escaped `&amp;` verified export path -> replaced cleanly!
    const editRes = await delivery.editOrSendNotice!({
      chatId: '998877',
      messageId: 801,
      text: 'Updated E:\\R&D\\exports\\cut&final.mp4 cleanly.',
      html: '<b>Updated</b> <code>E:\\R&amp;D\\exports\\cut&amp;final.mp4</code> cleanly.',
    });
    expect(editRes.ok).toBe(true);
    expect(sentPayloads[1]).toEqual({
      method: 'editMessageText',
      text: '<b>Updated</b> <code>cut&amp;final.mp4</code> cleanly.',
      parseMode: 'HTML',
    });

    // 3. If HTML smuggles an unverified local path (even HTML-escaped `&amp;` inside `<code>`!) while plain text is clean -> MUST fall back to plain text with NO parseMode: 'HTML'!
    const leakRes = await delivery.sendNotice({
      chatId: '998877',
      text: 'Export finished cleanly.',
      html: '<b>Export finished</b> <code>D:\\R&amp;D\\unverified\\secret.mp4</code>',
    });
    expect(leakRes.ok).toBe(true);
    expect(sentPayloads[2]).toEqual({
      method: 'sendMessage',
      text: 'Export finished cleanly.',
    });
    expect(sentPayloads[2]?.parseMode).toBeUndefined();
    expect(sentPayloads[2]?.text).not.toContain('D:\\');
  });
});
