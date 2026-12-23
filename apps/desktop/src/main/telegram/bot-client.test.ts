import { describe, expect, it, vi } from 'vitest';
import {
  createTelegramBotClient,
  TelegramBotError,
  type TelegramHttpRequest,
  type TelegramHttpResponse,
  type TelegramHttpTransport,
} from './bot-client.js';

const SYNTHETIC_TOKEN = '123456789:AAFakeTokenValue_0123456789abcdefXYZ';

function jsonResponse(body: unknown, status = 200): TelegramHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

describe('TelegramBotClient', () => {
  it('calls only api.telegram.org over HTTPS with fixed allowlisted methods', async () => {
    const requests: TelegramHttpRequest[] = [];
    const transport: TelegramHttpTransport = vi.fn(async (req) => {
      requests.push(req);
      if (req.url.endsWith('/getMe')) {
        return jsonResponse({
          ok: true,
          result: { id: 123456789, is_bot: true, first_name: 'JoyBot', username: 'joy_test_bot' },
        });
      }
      if (req.url.endsWith('/getWebhookInfo')) {
        return jsonResponse({
          ok: true,
          result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
        });
      }
      return jsonResponse({ ok: true, result: [] });
    });

    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });
    const me = await client.getMe();
    expect(me).toEqual({
      id: '123456789',
      isBot: true,
      firstName: 'JoyBot',
      username: 'joy_test_bot',
    });

    const webhook = await client.getWebhookInfo();
    expect(webhook).toEqual({
      url: '',
      hasCustomCertificate: false,
      pendingUpdateCount: 0,
    });

    expect(requests).toHaveLength(2);
    for (const req of requests) {
      const parsed = new URL(req.url);
      expect(parsed.protocol).toBe('https:');
      expect(parsed.hostname).toBe('api.telegram.org');
      expect(parsed.port).toBe('');
      expect(req.method).toBe('POST');
    }
  });

  it('rejects malformed bot tokens without making any network call', () => {
    const transport: TelegramHttpTransport = vi.fn();
    expect(() => createTelegramBotClient({ token: 'not-a-valid-token', transport })).toThrow(
      TelegramBotError,
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects HTTP redirects without following them and never leaks token in error', async () => {
    const transport: TelegramHttpTransport = vi.fn(async () => ({
      status: 302,
      headers: { location: 'https://evil.example/steal' },
      body: '',
    }));

    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });
    let caught: unknown;
    try {
      await client.getMe();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TelegramBotError);
    const err = caught as TelegramBotError;
    expect(err.code).toBe('REDIRECT_REJECTED');
    expect(err.message).not.toContain(SYNTHETIC_TOKEN);
    expect(err.message).not.toContain(encodeURIComponent(SYNTHETIC_TOKEN));
    expect(err.message).not.toContain('api.telegram.org');
  });

  it('strips raw and URL-encoded tokens and Bot API URLs from transport errors', async () => {
    const encoded = encodeURIComponent(SYNTHETIC_TOKEN);
    const transport: TelegramHttpTransport = vi.fn(async () => {
      throw new Error(
        `connect ECONNREFUSED https://api.telegram.org/bot${SYNTHETIC_TOKEN}/getUpdates token=${encoded}`,
      );
    });

    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });
    let caught: unknown;
    try {
      await client.getUpdates({ offset: 1, timeoutSeconds: 10 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TelegramBotError);
    const err = caught as TelegramBotError;
    expect(err.code).toBe('NETWORK');
    expect(err.message).not.toContain(SYNTHETIC_TOKEN);
    expect(err.message).not.toContain(encoded);
    expect(err.message).not.toContain('api.telegram.org');
    expect(err.message).not.toContain('AAFakeTokenValue');
  });

  it('maps 401, 403, 409, and 429 retry_after to structured TelegramBotError codes', async () => {
    const responses: TelegramHttpResponse[] = [
      jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401),
      jsonResponse({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked' }, 403),
      jsonResponse(
        { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates' },
        409,
      ),
      jsonResponse(
        {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 17',
          parameters: { retry_after: 17 },
        },
        429,
      ),
    ];
    let index = 0;
    const transport: TelegramHttpTransport = vi.fn(async () => responses[index++]!);
    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });

    await expect(client.getMe()).rejects.toMatchObject({ code: 'UNAUTHORIZED', httpStatus: 401 });
    await expect(client.getMe()).rejects.toMatchObject({ code: 'FORBIDDEN', httpStatus: 403 });
    await expect(client.getUpdates({})).rejects.toMatchObject({
      code: 'CONFLICT',
      httpStatus: 409,
    });
    await expect(client.sendMessage({ chatId: '12345', text: 'hi' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryAfterSeconds: 17,
    });
  });

  it('enforces plain text (no parse_mode) and disable_web_page_preview on sendMessage', async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const transport: TelegramHttpTransport = vi.fn(async (req) => {
      sentBodies.push(JSON.parse(req.body) as Record<string, unknown>);
      return jsonResponse({
        ok: true,
        result: { message_id: 77, date: 1734740000, chat: { id: 987654321, type: 'private' } },
      });
    });

    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });
    const sent = await client.sendMessage({
      chatId: '987654321',
      text: 'Hello plain text',
      replyMarkup: {
        inline_keyboard: [[{ text: 'Rough cut', callback_data: 's:abc123' }]],
      },
    });

    expect(sent).toEqual({
      messageId: 77,
      date: 1734740000,
      chatId: '987654321',
    });
    expect(sentBodies[0]).toMatchObject({
      chat_id: '987654321',
      text: 'Hello plain text',
      disable_web_page_preview: true,
    });
    expect(sentBodies[0]).not.toHaveProperty('parse_mode');

    await client.sendMessage({
      chatId: '987654321',
      text: '<b>Formatted</b>',
      parseMode: 'HTML',
    });
    expect(sentBodies[1]).toMatchObject({
      chat_id: '987654321',
      text: '<b>Formatted</b>',
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  });

  it('rejects non-positive chat IDs on sendMessage and validates answerCallbackQuery', async () => {
    const transport: TelegramHttpTransport = vi.fn(async () =>
      jsonResponse({ ok: true, result: true }),
    );
    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });

    await expect(client.sendMessage({ chatId: '-10012345', text: 'group' })).rejects.toThrow();
    await expect(client.sendMessage({ chatId: 'not-numeric', text: 'bad' })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();

    await expect(
      client.answerCallbackQuery({ callbackQueryId: 'cbq-1', text: 'Done' }),
    ).resolves.toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('normalizes numeric Telegram IDs to canonical decimal strings in getUpdates', async () => {
    const transport: TelegramHttpTransport = vi.fn(async () =>
      jsonResponse({
        ok: true,
        result: [
          {
            update_id: 500,
            message: {
              message_id: 10,
              date: 1734740010,
              chat: { id: 44556677, type: 'private' },
              from: { id: 44556677, is_bot: false, first_name: 'Hadi' },
              text: 'Hello',
            },
          },
        ],
      }),
    );

    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });
    const updates = await client.getUpdates({ offset: 500, timeoutSeconds: 5 });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.message?.chat.id).toBe('44556677');
    expect(updates[0]?.message?.from?.id).toBe('44556677');
  });

  it('propagates abort signal as ABORTED TelegramBotError', async () => {
    const controller = new AbortController();
    const transport: TelegramHttpTransport = vi.fn(async (req) => {
      if (req.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return jsonResponse({ ok: true, result: [] });
    });
    const client = createTelegramBotClient({ token: SYNTHETIC_TOKEN, transport });
    controller.abort();

    await expect(client.getUpdates({ signal: controller.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    });
  });
});
