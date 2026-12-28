import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTelegramBotClient,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  MAX_TELEGRAM_CAPTION_UTF16,
  TelegramBotError,
  type TelegramHttpRequest,
  type TelegramHttpResponse,
  type TelegramHttpTransport,
  type TelegramMultipartHttpRequest,
  type TelegramMultipartTransport,
} from './bot-client.js';

const SYNTHETIC_TOKEN = '123456789:AAFakeTokenValue_0123456789abcdefXYZ';
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'joy-tg-bot-client-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows cleanup lag.
    }
  }
});

async function drainReadable(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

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

  it('streams sendVideo and sendDocument multipart/form-data over api.telegram.org with 180s timeout, exact content-length, and sanitized caption <= 1024', async () => {
    const dir = makeTempDir();
    const mp4Path = path.join(dir, 'project15-final.mp4');
    const mp4Bytes = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0xde, 0xad, 0xbe,
      0xef,
    ]);
    writeFileSync(mp4Path, mp4Bytes);

    const captured: Array<{
      req: TelegramMultipartHttpRequest;
      payload: Buffer;
    }> = [];

    const multipartTransport: TelegramMultipartTransport = vi.fn(async (req) => {
      const payload = await drainReadable(req.createBodyStream());
      captured.push({ req, payload });
      return jsonResponse({
        ok: true,
        result: {
          message_id: 800 + captured.length,
          date: 1734740500,
          chat: { id: 987654321, type: 'private' },
        },
      });
    });

    const client = createTelegramBotClient({
      token: SYNTHETIC_TOKEN,
      transport: vi.fn(),
      multipartTransport,
    });

    // Caption > 1024 chars with a surrogate pair straddling the boundary AND a leaked token
    const longCaption = `Export ok token=${SYNTHETIC_TOKEN} ${'A'.repeat(1015)}🎬EXTRA`;
    const videoReceipt = await client.sendVideoStream!({
      chatId: '987654321',
      filePath: mp4Path,
      fileName: 'project15"\r\n-final.mp4',
      width: 1080,
      height: 1920,
      durationSec: 12.4,
      caption: longCaption,
    });

    expect(videoReceipt).toEqual({
      messageId: 801,
      date: 1734740500,
      chatId: '987654321',
    });
    expect(captured).toHaveLength(1);
    const vid = captured[0]!;
    const parsedUrl = new URL(vid.req.url);
    expect(parsedUrl.protocol).toBe('https:');
    expect(parsedUrl.hostname).toBe('api.telegram.org');
    expect(parsedUrl.pathname).toBe(`/bot${SYNTHETIC_TOKEN}/sendVideo`);
    expect(vid.req.timeoutMs).toBe(DEFAULT_UPLOAD_TIMEOUT_MS);
    expect(vid.req.contentLength).toBe(vid.payload.byteLength);
    expect(vid.req.headers['content-type']).toBe(
      `multipart/form-data; boundary=${vid.req.boundary}`,
    );
    expect(vid.req.file.fieldName).toBe('video');
    expect(vid.req.file.contentType).toBe('video/mp4');
    // CRLF and quotes stripped from header filename
    expect(vid.req.file.fileName).toBe('project15-final.mp4');

    const fieldMap = new Map(vid.req.fields.map((f) => [f.name, f.value]));
    expect(fieldMap.get('chat_id')).toBe('987654321');
    expect(fieldMap.get('supports_streaming')).toBe('true');
    expect(fieldMap.get('width')).toBe('1080');
    expect(fieldMap.get('height')).toBe('1920');
    expect(fieldMap.get('duration')).toBe('12');
    const sentCaption = fieldMap.get('caption') ?? '';
    expect(sentCaption.length).toBeLessThanOrEqual(MAX_TELEGRAM_CAPTION_UTF16);
    expect(sentCaption).not.toContain(SYNTHETIC_TOKEN);
    // Exact file bytes present inside streamed multipart body
    expect(vid.payload.indexOf(mp4Bytes)).toBeGreaterThan(0);

    // sendDocumentStream
    const docReceipt = await client.sendDocumentStream!({
      chatId: '987654321',
      filePath: mp4Path,
      fileName: 'project15-master.mp4',
      contentType: 'video/mp4',
      caption: 'Master file',
    });
    expect(docReceipt.messageId).toBe(802);
    expect(new URL(captured[1]!.req.url).pathname).toBe(`/bot${SYNTHETIC_TOKEN}/sendDocument`);
    expect(captured[1]!.req.file.fieldName).toBe('document');
    expect(captured[1]!.payload.byteLength).toBe(captured[1]!.req.contentLength);
    expect(captured[1]!.payload.indexOf(mp4Bytes)).toBeGreaterThan(0);
  });

  it('rejects redirects, non-private chat IDs, and missing/empty files on sendVideoStream without leaking tokens', async () => {
    const dir = makeTempDir();
    const emptyFile = path.join(dir, 'empty.mp4');
    writeFileSync(emptyFile, Buffer.alloc(0));
    const validFile = path.join(dir, 'valid.mp4');
    writeFileSync(validFile, Buffer.from('mp4bytes'));

    const multipartTransport: TelegramMultipartTransport = vi.fn(async () => ({
      status: 302,
      headers: { location: 'https://evil.example/upload' },
      body: '',
    }));
    const client = createTelegramBotClient({
      token: SYNTHETIC_TOKEN,
      transport: vi.fn(),
      multipartTransport,
    });

    await expect(
      client.sendVideoStream!({ chatId: '-1001234', filePath: validFile }),
    ).rejects.toMatchObject({ code: 'API_ERROR' });
    await expect(
      client.sendVideoStream!({ chatId: '987654321', filePath: emptyFile }),
    ).rejects.toMatchObject({ code: 'API_ERROR' });
    await expect(
      client.sendVideoStream!({ chatId: '987654321', filePath: path.join(dir, 'missing.mp4') }),
    ).rejects.toMatchObject({ code: 'API_ERROR' });
    expect(multipartTransport).not.toHaveBeenCalled();

    let caught: unknown;
    try {
      await client.sendVideoStream!({ chatId: '987654321', filePath: validFile });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TelegramBotError);
    expect((caught as TelegramBotError).code).toBe('REDIRECT_REJECTED');
    expect((caught as TelegramBotError).message).not.toContain(SYNTHETIC_TOKEN);
  });
});
