import { randomBytes } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  ALLOWED_TELEGRAM_API_METHODS,
  isPositiveTelegramId,
  isValidBotTokenFormat,
  normalizeTelegramNumericId,
  stripTelegramSecrets,
  TELEGRAM_API_HOST,
  type TelegramApiMethod,
  type TelegramBotCommand,
  type TelegramBotProfile,
  type TelegramCallbackQuery,
  type TelegramChat,
  type TelegramInlineKeyboardMarkup,
  type TelegramMessage,
  type TelegramSentMessage,
  type TelegramUpdate,
  type TelegramUser,
  type TelegramWebhookInfo,
} from './types.js';

const HTTPS_SCHEME = 'https:';
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 180_000;
export const MAX_TELEGRAM_CAPTION_UTF16 = 1_024;

export type TelegramBotErrorCode =
  | 'INVALID_TOKEN'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'REDIRECT_REJECTED'
  | 'ABORTED'
  | 'NETWORK'
  | 'INVALID_RESPONSE'
  | 'API_ERROR';

export interface TelegramBotErrorOptions {
  readonly code: TelegramBotErrorCode;
  readonly message: string;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
}

export class TelegramBotError extends Error {
  readonly code: TelegramBotErrorCode;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;

  constructor(options: TelegramBotErrorOptions) {
    super(options.message);
    this.name = 'TelegramBotError';
    this.code = options.code;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface TelegramHttpRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

export interface TelegramHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export type TelegramHttpTransport = (request: TelegramHttpRequest) => Promise<TelegramHttpResponse>;

export interface TelegramMultipartField {
  readonly name: string;
  readonly value: string;
}

export interface TelegramMultipartFilePart {
  readonly fieldName: 'video' | 'document';
  readonly filePath: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

export interface TelegramMultipartHttpRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly boundary: string;
  readonly fields: readonly TelegramMultipartField[];
  readonly file: TelegramMultipartFilePart;
  readonly contentLength: number;
  /**
   * Produces a fresh Node Readable stream of the multipart/form-data payload using
   * `fs.createReadStream` for the file bytes (zero full-file RAM buffering).
   */
  readonly createBodyStream: () => Readable;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

export type TelegramMultipartTransport = (
  request: TelegramMultipartHttpRequest,
) => Promise<TelegramHttpResponse>;

export interface TelegramBotClientOptions {
  readonly token: string;
  readonly transport?: TelegramHttpTransport;
  readonly multipartTransport?: TelegramMultipartTransport;
  readonly requestTimeoutMs?: number;
  readonly uploadTimeoutMs?: number;
}

export interface GetUpdatesOptions {
  readonly offset?: number;
  readonly limit?: number;
  readonly timeoutSeconds?: number;
  readonly signal?: AbortSignal;
}

export interface SendMessageOptions {
  readonly chatId: string;
  readonly text: string;
  readonly parseMode?: 'HTML' | 'MarkdownV2';
  readonly replyMarkup?: TelegramInlineKeyboardMarkup;
  readonly signal?: AbortSignal;
}

export interface SendVideoStreamOptions {
  readonly chatId: string;
  readonly filePath: string;
  readonly fileName?: string;
  readonly contentType?: string;
  readonly caption?: string;
  readonly parseMode?: 'HTML' | 'MarkdownV2';
  readonly width?: number;
  readonly height?: number;
  readonly durationSec?: number;
  readonly supportsStreaming?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SendDocumentStreamOptions {
  readonly chatId: string;
  readonly filePath: string;
  readonly fileName?: string;
  readonly contentType?: string;
  readonly caption?: string;
  readonly parseMode?: 'HTML' | 'MarkdownV2';
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AnswerCallbackQueryOptions {
  readonly callbackQueryId: string;
  readonly text?: string;
  readonly showAlert?: boolean;
  readonly signal?: AbortSignal;
}

export interface EditMessageTextOptions {
  readonly chatId: string;
  readonly messageId: number;
  readonly text: string;
  readonly parseMode?: 'HTML' | 'MarkdownV2';
  readonly replyMarkup?: TelegramInlineKeyboardMarkup;
  readonly signal?: AbortSignal;
}

export interface SendChatActionOptions {
  readonly chatId: string;
  readonly action: 'typing';
  readonly signal?: AbortSignal;
}

export interface TelegramBotClient {
  getMe(signal?: AbortSignal): Promise<TelegramBotProfile>;
  getWebhookInfo(signal?: AbortSignal): Promise<TelegramWebhookInfo>;
  getUpdates(options?: GetUpdatesOptions): Promise<readonly TelegramUpdate[]>;
  sendMessage(options: SendMessageOptions): Promise<TelegramSentMessage>;
  sendVideoStream?(options: SendVideoStreamOptions): Promise<TelegramSentMessage>;
  sendDocumentStream?(options: SendDocumentStreamOptions): Promise<TelegramSentMessage>;
  editMessageText?(options: EditMessageTextOptions): Promise<TelegramSentMessage>;
  sendChatAction?(options: SendChatActionOptions): Promise<boolean>;
  answerCallbackQuery(options: AnswerCallbackQueryOptions): Promise<boolean>;
  setMyCommands?(commands: readonly TelegramBotCommand[], signal?: AbortSignal): Promise<boolean>;
}

function buildBotApiUrl(token: string, method: TelegramApiMethod): URL {
  if (!ALLOWED_TELEGRAM_API_METHODS.has(method)) {
    throw new TelegramBotError({
      code: 'API_ERROR',
      message: 'Unsupported Telegram Bot API method.',
    });
  }
  const url = new URL(`${HTTPS_SCHEME}//${TELEGRAM_API_HOST}`);
  url.pathname = `/bot${token}/${method}`;
  return url;
}

function assertStrictTelegramTarget(url: URL): void {
  if (
    url.protocol !== HTTPS_SCHEME ||
    url.hostname !== TELEGRAM_API_HOST ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new TelegramBotError({
      code: 'API_ERROR',
      message: 'Refused outbound request outside the fixed Telegram Bot API host.',
    });
  }
}

/**
 * Default Node HTTPS transport strictly restricted to `api.telegram.org` over HTTPS:443,
 * never following redirects, with bounded response buffering and abort handling.
 */
export function defaultTelegramHttpsTransport(
  request: TelegramHttpRequest,
): Promise<TelegramHttpResponse> {
  const target = new URL(request.url);
  assertStrictTelegramTarget(target);

  return new Promise<TelegramHttpResponse>((resolve, reject) => {
    const bodyBuffer = Buffer.from(request.body, 'utf8');
    const headers: Record<string, string> = {
      ...request.headers,
      'content-length': String(bodyBuffer.byteLength),
    };

    let activeReply: IncomingMessage | undefined;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (request.signal !== undefined) {
        request.signal.removeEventListener('abort', onAbort);
      }
      fn();
    };

    const req = httpsRequest(
      {
        protocol: HTTPS_SCHEME,
        hostname: TELEGRAM_API_HOST,
        port: 443,
        path: `${target.pathname}${target.search}`,
        method: request.method,
        headers,
        servername: TELEGRAM_API_HOST,
        // Avoid reusing stale half-open keep-alive sockets across VPN/NAT drops.
        agent: false,
      },
      (reply) => {
        activeReply = reply;
        const status = reply.statusCode ?? 0;
        const responseHeaders: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(reply.headers)) {
          responseHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
        }
        if (REDIRECT_STATUSES.has(status)) {
          reply.resume();
          finish(() => resolve({ status, headers: responseHeaders, body: '' }));
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        reply.on('data', (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            reply.destroy(new Error('Response body exceeded maximum allowed size.'));
            return;
          }
          chunks.push(chunk);
        });
        reply.on('end', () => {
          finish(() =>
            resolve({
              status,
              headers: responseHeaders,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        });
        reply.on('error', (error) => {
          finish(() => reject(error));
        });
      },
    );

    const onAbort = (): void => {
      const reason =
        request.signal?.reason instanceof Error
          ? request.signal.reason
          : new DOMException('The operation was aborted.', 'AbortError');
      activeReply?.destroy(reason);
      req.destroy(reason);
      finish(() => reject(reason));
    };

    const timer = setTimeout(() => {
      const timeoutError = new Error('Telegram Bot API request timed out.');
      activeReply?.destroy(timeoutError);
      req.destroy(timeoutError);
      finish(() => reject(timeoutError));
    }, request.timeoutMs);

    req.setTimeout(request.timeoutMs, () => {
      const timeoutError = new Error('Telegram Bot API socket timed out.');
      activeReply?.destroy(timeoutError);
      req.destroy(timeoutError);
      finish(() => reject(timeoutError));
    });

    req.on('error', (error) => {
      finish(() => reject(error));
    });

    if (request.signal !== undefined) {
      if (request.signal.aborted) {
        onAbort();
        return;
      }
      request.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.write(bodyBuffer);
    req.end();
  });
}

function sanitizeMultipartFilename(rawName: string, fallback: string): string {
  const leaf = rawName.split(/[\\/]/).pop() ?? '';
  let out = '';
  for (let i = 0; i < leaf.length; i += 1) {
    const ch = leaf[i]!;
    const code = leaf.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    if (ch === '"' || ch === '\\' || ch === '/' || ch === ';') continue;
    out += ch;
  }
  const trimmed = out.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..') return fallback;
  return trimmed.slice(0, 180);
}

function sanitizeMultipartContentType(rawType: string | undefined, fallback: string): string {
  const trimmed = (rawType ?? '').trim();
  if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(trimmed)) {
    return trimmed;
  }
  return fallback;
}

function sanitizeTelegramCaption(
  rawCaption: string | undefined,
  token: string,
): string | undefined {
  if (typeof rawCaption !== 'string') return undefined;
  let cleaned = '';
  for (let i = 0; i < rawCaption.length; i += 1) {
    const code = rawCaption.charCodeAt(i);
    if (code === 0) continue;
    cleaned += rawCaption[i]!;
  }
  const scrubbed = stripTelegramSecrets(cleaned.trim(), [token]);
  if (scrubbed.length === 0) return undefined;
  if (scrubbed.length <= MAX_TELEGRAM_CAPTION_UTF16) return scrubbed;
  let end = MAX_TELEGRAM_CAPTION_UTF16;
  const lastCode = scrubbed.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return scrubbed.slice(0, end);
}

function buildMultipartFraming(
  boundary: string,
  fields: readonly TelegramMultipartField[],
  file: TelegramMultipartFilePart,
): {
  readonly prefix: Buffer;
  readonly suffix: Buffer;
  readonly contentLength: number;
} {
  const parts: string[] = [];
  for (const field of fields) {
    parts.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${field.name}"\r\n\r\n` +
        `${field.value}\r\n`,
    );
  }
  parts.push(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${file.fieldName}"; filename="${file.fileName}"\r\n` +
      `Content-Type: ${file.contentType}\r\n\r\n`,
  );
  const prefix = Buffer.from(parts.join(''), 'utf8');
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    prefix,
    suffix,
    contentLength: prefix.byteLength + file.sizeBytes + suffix.byteLength,
  };
}

function createMultipartFileBodyStream(
  prefix: Buffer,
  file: TelegramMultipartFilePart,
  suffix: Buffer,
): Readable {
  async function* generateChunks(): AsyncGenerator<Buffer> {
    yield prefix;
    if (file.sizeBytes > 0) {
      const fileStream = createReadStream(file.filePath, {
        start: 0,
        end: file.sizeBytes - 1,
        highWaterMark: 64 * 1024,
      });
      let streamedBytes = 0;
      try {
        for await (const chunk of fileStream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          streamedBytes += buf.byteLength;
          yield buf;
        }
        if (streamedBytes !== file.sizeBytes) {
          throw new Error('Source file changed size during streaming upload.');
        }
      } finally {
        fileStream.destroy();
      }
    }
    yield suffix;
  }

  return Readable.from(generateChunks());
}

/**
 * Default streaming HTTPS multipart transport strictly restricted to `api.telegram.org:443`,
 * `agent: false`, no redirects, 180s upload timeout, and zero full-file RAM buffering.
 */
export function defaultTelegramMultipartHttpsTransport(
  request: TelegramMultipartHttpRequest,
): Promise<TelegramHttpResponse> {
  const target = new URL(request.url);
  assertStrictTelegramTarget(target);

  return new Promise<TelegramHttpResponse>((resolve, reject) => {
    const headers: Record<string, string> = {
      ...request.headers,
      'content-length': String(request.contentLength),
    };

    let activeReply: IncomingMessage | undefined;
    let bodyStream: Readable | undefined;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (request.signal !== undefined) {
        request.signal.removeEventListener('abort', onAbort);
      }
      fn();
    };

    const req = httpsRequest(
      {
        protocol: HTTPS_SCHEME,
        hostname: TELEGRAM_API_HOST,
        port: 443,
        path: `${target.pathname}${target.search}`,
        method: request.method,
        headers,
        servername: TELEGRAM_API_HOST,
        agent: false,
      },
      (reply) => {
        activeReply = reply;
        const status = reply.statusCode ?? 0;
        const responseHeaders: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(reply.headers)) {
          responseHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
        }
        if (REDIRECT_STATUSES.has(status)) {
          reply.resume();
          finish(() => resolve({ status, headers: responseHeaders, body: '' }));
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        reply.on('data', (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            reply.destroy(new Error('Response body exceeded maximum allowed size.'));
            return;
          }
          chunks.push(chunk);
        });
        reply.on('end', () => {
          finish(() =>
            resolve({
              status,
              headers: responseHeaders,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        });
        reply.on('error', (error) => {
          finish(() => reject(error));
        });
      },
    );

    const onAbort = (): void => {
      const reason =
        request.signal?.reason instanceof Error
          ? request.signal.reason
          : new DOMException('The operation was aborted.', 'AbortError');
      bodyStream?.destroy(reason);
      activeReply?.destroy(reason);
      req.destroy(reason);
      finish(() => reject(reason));
    };

    const timer = setTimeout(() => {
      const timeoutError = new Error('Telegram Bot API upload timed out.');
      bodyStream?.destroy(timeoutError);
      activeReply?.destroy(timeoutError);
      req.destroy(timeoutError);
      finish(() => reject(timeoutError));
    }, request.timeoutMs);

    req.setTimeout(request.timeoutMs, () => {
      const timeoutError = new Error('Telegram Bot API upload socket timed out.');
      bodyStream?.destroy(timeoutError);
      activeReply?.destroy(timeoutError);
      req.destroy(timeoutError);
      finish(() => reject(timeoutError));
    });

    req.on('error', (error) => {
      bodyStream?.destroy(error);
      finish(() => reject(error));
    });

    if (request.signal !== undefined) {
      if (request.signal.aborted) {
        onAbort();
        return;
      }
      request.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      bodyStream = request.createBodyStream();
    } catch (error) {
      req.destroy(error instanceof Error ? error : new Error('Failed to open upload stream.'));
      finish(() => reject(error));
      return;
    }

    bodyStream.on('error', (error) => {
      req.destroy(error);
      finish(() => reject(error));
    });
    bodyStream.pipe(req);
  });
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return false;
}

function sanitizeErrorMessage(raw: string, token: string): string {
  const scrubbed = stripTelegramSecrets(raw, [token]);
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 300)}...` : scrubbed;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.ceil(value);
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseTelegramUser(value: unknown): TelegramUser | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const id = normalizeTelegramNumericId(raw.id);
  if (id === undefined || typeof raw.is_bot !== 'boolean') return undefined;
  return {
    id,
    is_bot: raw.is_bot,
    ...(typeof raw.first_name === 'string' ? { first_name: raw.first_name } : {}),
    ...(typeof raw.username === 'string' ? { username: raw.username } : {}),
  };
}

function parseTelegramChat(value: unknown): TelegramChat | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const id = normalizeTelegramNumericId(raw.id);
  if (id === undefined || typeof raw.type !== 'string') return undefined;
  return {
    id,
    type: raw.type,
    ...(typeof raw.is_forum === 'boolean' ? { is_forum: raw.is_forum } : {}),
  };
}

function parseTelegramMessage(value: unknown): TelegramMessage | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  if (
    typeof raw.message_id !== 'number' ||
    !Number.isSafeInteger(raw.message_id) ||
    typeof raw.date !== 'number' ||
    !Number.isSafeInteger(raw.date)
  ) {
    return undefined;
  }
  const chat = parseTelegramChat(raw.chat);
  if (!chat) return undefined;
  const from = raw.from !== undefined ? parseTelegramUser(raw.from) : undefined;
  const replyRaw = asRecord(raw.reply_to_message);
  const replyToMessage =
    replyRaw && typeof replyRaw.message_id === 'number' && Number.isSafeInteger(replyRaw.message_id)
      ? { message_id: replyRaw.message_id }
      : undefined;

  return {
    message_id: raw.message_id,
    date: raw.date,
    chat,
    ...(from !== undefined ? { from } : {}),
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
    ...(typeof raw.caption === 'string' ? { caption: raw.caption } : {}),
    ...(typeof raw.message_thread_id === 'number'
      ? { message_thread_id: raw.message_thread_id }
      : {}),
    ...(typeof raw.is_topic_message === 'boolean'
      ? { is_topic_message: raw.is_topic_message }
      : {}),
    ...(raw.forward_origin !== undefined ? { forward_origin: true } : {}),
    ...(raw.forward_from !== undefined ? { forward_from: true } : {}),
    ...(raw.forward_from_chat !== undefined ? { forward_from_chat: true } : {}),
    ...(typeof raw.forward_date === 'number' ? { forward_date: raw.forward_date } : {}),
    ...(typeof raw.forward_sender_name === 'string'
      ? { forward_sender_name: raw.forward_sender_name }
      : {}),
    ...(replyToMessage !== undefined ? { reply_to_message: replyToMessage } : {}),
    ...(raw.photo !== undefined ? { photo: true } : {}),
    ...(raw.document !== undefined ? { document: true } : {}),
    ...(raw.audio !== undefined ? { audio: true } : {}),
    ...(raw.voice !== undefined ? { voice: true } : {}),
    ...(raw.video !== undefined ? { video: true } : {}),
    ...(raw.video_note !== undefined ? { video_note: true } : {}),
    ...(raw.sticker !== undefined ? { sticker: true } : {}),
    ...(raw.animation !== undefined ? { animation: true } : {}),
    ...(raw.contact !== undefined ? { contact: true } : {}),
    ...(raw.location !== undefined ? { location: true } : {}),
    ...(raw.venue !== undefined ? { venue: true } : {}),
    ...(raw.poll !== undefined ? { poll: true } : {}),
    ...(raw.dice !== undefined ? { dice: true } : {}),
  };
}

function parseTelegramCallbackQuery(value: unknown): TelegramCallbackQuery | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== 'string' || raw.id.length === 0) return undefined;
  const from = parseTelegramUser(raw.from);
  if (!from) return undefined;
  const message = raw.message !== undefined ? parseTelegramMessage(raw.message) : undefined;
  return {
    id: raw.id,
    from,
    ...(message !== undefined ? { message } : {}),
    ...(typeof raw.inline_message_id === 'string'
      ? { inline_message_id: raw.inline_message_id }
      : {}),
    ...(typeof raw.data === 'string' ? { data: raw.data } : {}),
  };
}

function parseTelegramUpdate(value: unknown): TelegramUpdate | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.update_id !== 'number' || !Number.isSafeInteger(raw.update_id)) {
    return undefined;
  }
  const message = raw.message !== undefined ? parseTelegramMessage(raw.message) : undefined;
  const editedMessage =
    raw.edited_message !== undefined ? parseTelegramMessage(raw.edited_message) : undefined;
  const channelPost =
    raw.channel_post !== undefined ? parseTelegramMessage(raw.channel_post) : undefined;
  const callbackQuery =
    raw.callback_query !== undefined ? parseTelegramCallbackQuery(raw.callback_query) : undefined;
  return {
    update_id: raw.update_id,
    ...(message !== undefined ? { message } : {}),
    ...(editedMessage !== undefined ? { edited_message: editedMessage } : {}),
    ...(channelPost !== undefined ? { channel_post: channelPost } : {}),
    ...(callbackQuery !== undefined ? { callback_query: callbackQuery } : {}),
  };
}

export function createTelegramBotClient(options: TelegramBotClientOptions): TelegramBotClient {
  const token = options.token.trim();
  if (!isValidBotTokenFormat(token)) {
    throw new TelegramBotError({
      code: 'INVALID_TOKEN',
      message: 'Bot token format is invalid.',
    });
  }
  const transport = options.transport ?? defaultTelegramHttpsTransport;
  const multipartTransport = options.multipartTransport ?? defaultTelegramMultipartHttpsTransport;
  const baseTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const baseUploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

  function parseApiEnvelope(method: TelegramApiMethod, response: TelegramHttpResponse): unknown {
    if (REDIRECT_STATUSES.has(response.status)) {
      throw new TelegramBotError({
        code: 'REDIRECT_REJECTED',
        httpStatus: response.status,
        message: `Telegram ${method} rejected unexpected HTTP redirect (${response.status}).`,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new TelegramBotError({
        code: 'INVALID_RESPONSE',
        httpStatus: response.status,
        message: `Telegram ${method} returned non-JSON response (HTTP ${response.status}).`,
      });
    }

    const envelope = asRecord(parsed);
    if (!envelope || typeof envelope.ok !== 'boolean') {
      throw new TelegramBotError({
        code: 'INVALID_RESPONSE',
        httpStatus: response.status,
        message: `Telegram ${method} returned malformed API envelope.`,
      });
    }

    if (!envelope.ok) {
      const errorCode =
        typeof envelope.error_code === 'number' ? envelope.error_code : response.status;
      const rawDescription =
        typeof envelope.description === 'string' ? envelope.description : `HTTP ${response.status}`;
      const description = sanitizeErrorMessage(rawDescription, token);
      const params = asRecord(envelope.parameters);
      const retryAfterSeconds = parsePositiveInt(params?.retry_after);

      if (errorCode === 401) {
        throw new TelegramBotError({
          code: 'UNAUTHORIZED',
          httpStatus: 401,
          message: `Telegram authentication failed: ${description}`,
        });
      }
      if (errorCode === 403) {
        throw new TelegramBotError({
          code: 'FORBIDDEN',
          httpStatus: 403,
          message: `Telegram access forbidden: ${description}`,
        });
      }
      if (errorCode === 409) {
        throw new TelegramBotError({
          code: 'CONFLICT',
          httpStatus: 409,
          message: `Telegram polling conflict: ${description}`,
        });
      }
      if (errorCode === 429) {
        throw new TelegramBotError({
          code: 'RATE_LIMITED',
          httpStatus: 429,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          message: `Telegram rate limit exceeded: ${description}`,
        });
      }
      throw new TelegramBotError({
        code: 'API_ERROR',
        httpStatus: errorCode,
        message: `Telegram ${method} error (${errorCode}): ${description}`,
      });
    }

    return envelope.result;
  }

  async function callApi(
    method: TelegramApiMethod,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = baseTimeoutMs,
  ): Promise<unknown> {
    const url = buildBotApiUrl(token, method);
    assertStrictTelegramTarget(url);

    let response: TelegramHttpResponse;
    try {
      response = await transport({
        url: url.toString(),
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs,
      });
    } catch (error) {
      if (isAbortLikeError(error, signal)) {
        throw new TelegramBotError({
          code: 'ABORTED',
          message: `Telegram ${method} request was aborted.`,
        });
      }
      const rawMessage = error instanceof Error ? error.message : 'Network error';
      throw new TelegramBotError({
        code: 'NETWORK',
        message: `Telegram ${method} request failed: ${sanitizeErrorMessage(rawMessage, token)}`,
      });
    }

    return parseApiEnvelope(method, response);
  }

  async function callMultipartApi(
    method: 'sendVideo' | 'sendDocument',
    fields: readonly TelegramMultipartField[],
    fileInput: {
      readonly fieldName: 'video' | 'document';
      readonly filePath: string;
      readonly fileName?: string;
      readonly contentType?: string;
      readonly fallbackFileName: string;
      readonly fallbackContentType: string;
    },
    signal?: AbortSignal,
    timeoutMs = baseUploadTimeoutMs,
  ): Promise<TelegramSentMessage> {
    const url = buildBotApiUrl(token, method);
    assertStrictTelegramTarget(url);

    if (typeof fileInput.filePath !== 'string' || fileInput.filePath.trim().length === 0) {
      throw new TelegramBotError({
        code: 'API_ERROR',
        message: `Refused ${method} with empty file path.`,
      });
    }
    let fileStat;
    try {
      fileStat = lstatSync(fileInput.filePath);
    } catch {
      throw new TelegramBotError({
        code: 'API_ERROR',
        message: `Refused ${method}: file is unavailable.`,
      });
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0) {
      throw new TelegramBotError({
        code: 'API_ERROR',
        message: `Refused ${method}: target must be a non-empty regular file.`,
      });
    }

    const boundary = `----JoyTelegramBoundary${randomBytes(16).toString('hex')}`;
    const filePart: TelegramMultipartFilePart = {
      fieldName: fileInput.fieldName,
      filePath: fileInput.filePath,
      fileName: sanitizeMultipartFilename(
        fileInput.fileName ?? path.basename(fileInput.filePath),
        fileInput.fallbackFileName,
      ),
      contentType: sanitizeMultipartContentType(
        fileInput.contentType,
        fileInput.fallbackContentType,
      ),
      sizeBytes: fileStat.size,
    };
    const framing = buildMultipartFraming(boundary, fields, filePart);

    let response: TelegramHttpResponse;
    try {
      response = await multipartTransport({
        url: url.toString(),
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          accept: 'application/json',
        },
        boundary,
        fields,
        file: filePart,
        contentLength: framing.contentLength,
        createBodyStream: () =>
          createMultipartFileBodyStream(framing.prefix, filePart, framing.suffix),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs,
      });
    } catch (error) {
      if (isAbortLikeError(error, signal)) {
        throw new TelegramBotError({
          code: 'ABORTED',
          message: `Telegram ${method} upload was aborted.`,
        });
      }
      const rawMessage = error instanceof Error ? error.message : 'Network error';
      throw new TelegramBotError({
        code: 'NETWORK',
        message: `Telegram ${method} upload failed: ${sanitizeErrorMessage(rawMessage, token)}`,
      });
    }

    const result = asRecord(parseApiEnvelope(method, response));
    const chat = result ? parseTelegramChat(result.chat) : undefined;
    if (
      !result ||
      typeof result.message_id !== 'number' ||
      !Number.isSafeInteger(result.message_id) ||
      typeof result.date !== 'number' ||
      !Number.isSafeInteger(result.date) ||
      !chat
    ) {
      throw new TelegramBotError({
        code: 'INVALID_RESPONSE',
        message: `Telegram ${method} returned invalid message receipt.`,
      });
    }
    return {
      messageId: result.message_id,
      date: result.date,
      chatId: chat.id,
    };
  }

  return {
    async getMe(signal?: AbortSignal): Promise<TelegramBotProfile> {
      const result = asRecord(await callApi('getMe', {}, signal));
      const id = result ? normalizeTelegramNumericId(result.id) : undefined;
      if (
        !result ||
        id === undefined ||
        !isPositiveTelegramId(id) ||
        typeof result.is_bot !== 'boolean' ||
        typeof result.first_name !== 'string'
      ) {
        throw new TelegramBotError({
          code: 'INVALID_RESPONSE',
          message: 'Telegram getMe returned invalid bot profile.',
        });
      }
      return {
        id,
        isBot: result.is_bot,
        firstName: result.first_name,
        ...(typeof result.username === 'string' && result.username.length > 0
          ? { username: result.username }
          : {}),
      };
    },

    async getWebhookInfo(signal?: AbortSignal): Promise<TelegramWebhookInfo> {
      const result = asRecord(await callApi('getWebhookInfo', {}, signal));
      if (
        !result ||
        typeof result.url !== 'string' ||
        typeof result.has_custom_certificate !== 'boolean' ||
        typeof result.pending_update_count !== 'number'
      ) {
        throw new TelegramBotError({
          code: 'INVALID_RESPONSE',
          message: 'Telegram getWebhookInfo returned invalid payload.',
        });
      }
      return {
        url: result.url,
        hasCustomCertificate: result.has_custom_certificate,
        pendingUpdateCount: result.pending_update_count,
      };
    },

    async getUpdates(opts: GetUpdatesOptions = {}): Promise<readonly TelegramUpdate[]> {
      const timeoutSeconds = Math.max(0, Math.min(50, Math.floor(opts.timeoutSeconds ?? 25)));
      const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 50)));
      const payload: Record<string, unknown> = {
        timeout: timeoutSeconds,
        limit,
        allowed_updates: ['message', 'callback_query'],
      };
      if (opts.offset !== undefined && Number.isSafeInteger(opts.offset)) {
        payload.offset = opts.offset;
      }
      const result = await callApi(
        'getUpdates',
        payload,
        opts.signal,
        Math.max(baseTimeoutMs, (timeoutSeconds + 15) * 1000),
      );
      if (!Array.isArray(result)) {
        throw new TelegramBotError({
          code: 'INVALID_RESPONSE',
          message: 'Telegram getUpdates returned non-array result.',
        });
      }
      const updates: TelegramUpdate[] = [];
      for (const item of result) {
        const parsed = parseTelegramUpdate(item);
        if (parsed !== undefined) updates.push(parsed);
      }
      return updates;
    },

    async sendMessage(opts: SendMessageOptions): Promise<TelegramSentMessage> {
      if (!isPositiveTelegramId(opts.chatId)) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Refused sendMessage to non-private or non-canonical chat ID.',
        });
      }
      if (typeof opts.text !== 'string' || opts.text.length === 0) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Refused empty Telegram message.',
        });
      }
      // Always disable web page previews; attach parse_mode only when explicitly requested.
      const payload: Record<string, unknown> = {
        chat_id: opts.chatId,
        text: opts.text,
        disable_web_page_preview: true,
      };
      if (opts.parseMode !== undefined) {
        payload.parse_mode = opts.parseMode;
      }
      if (opts.replyMarkup !== undefined) {
        payload.reply_markup = opts.replyMarkup;
      }
      const result = asRecord(await callApi('sendMessage', payload, opts.signal));
      const chat = result ? parseTelegramChat(result.chat) : undefined;
      if (
        !result ||
        typeof result.message_id !== 'number' ||
        !Number.isSafeInteger(result.message_id) ||
        typeof result.date !== 'number' ||
        !Number.isSafeInteger(result.date) ||
        !chat
      ) {
        throw new TelegramBotError({
          code: 'INVALID_RESPONSE',
          message: 'Telegram sendMessage returned invalid message receipt.',
        });
      }
      return {
        messageId: result.message_id,
        date: result.date,
        chatId: chat.id,
      };
    },

    async sendVideoStream(opts: SendVideoStreamOptions): Promise<TelegramSentMessage> {
      if (!isPositiveTelegramId(opts.chatId)) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Refused sendVideo to non-private or non-canonical chat ID.',
        });
      }
      const fields: TelegramMultipartField[] = [
        { name: 'chat_id', value: opts.chatId },
        { name: 'supports_streaming', value: opts.supportsStreaming === false ? 'false' : 'true' },
      ];
      if (
        typeof opts.width === 'number' &&
        Number.isFinite(opts.width) &&
        Math.round(opts.width) > 0
      ) {
        fields.push({ name: 'width', value: String(Math.round(opts.width)) });
      }
      if (
        typeof opts.height === 'number' &&
        Number.isFinite(opts.height) &&
        Math.round(opts.height) > 0
      ) {
        fields.push({ name: 'height', value: String(Math.round(opts.height)) });
      }
      if (
        typeof opts.durationSec === 'number' &&
        Number.isFinite(opts.durationSec) &&
        opts.durationSec > 0
      ) {
        fields.push({ name: 'duration', value: String(Math.max(1, Math.round(opts.durationSec))) });
      }
      const safeCaption = sanitizeTelegramCaption(opts.caption, token);
      if (safeCaption !== undefined) {
        fields.push({ name: 'caption', value: safeCaption });
        if (opts.parseMode !== undefined) {
          fields.push({ name: 'parse_mode', value: opts.parseMode });
        }
      }
      return callMultipartApi(
        'sendVideo',
        fields,
        {
          fieldName: 'video',
          filePath: opts.filePath,
          ...(opts.fileName !== undefined ? { fileName: opts.fileName } : {}),
          ...(opts.contentType !== undefined ? { contentType: opts.contentType } : {}),
          fallbackFileName: 'export.mp4',
          fallbackContentType: 'video/mp4',
        },
        opts.signal,
        opts.timeoutMs ?? baseUploadTimeoutMs,
      );
    },

    async sendDocumentStream(opts: SendDocumentStreamOptions): Promise<TelegramSentMessage> {
      if (!isPositiveTelegramId(opts.chatId)) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Refused sendDocument to non-private or non-canonical chat ID.',
        });
      }
      const fields: TelegramMultipartField[] = [{ name: 'chat_id', value: opts.chatId }];
      const safeCaption = sanitizeTelegramCaption(opts.caption, token);
      if (safeCaption !== undefined) {
        fields.push({ name: 'caption', value: safeCaption });
        if (opts.parseMode !== undefined) {
          fields.push({ name: 'parse_mode', value: opts.parseMode });
        }
      }
      return callMultipartApi(
        'sendDocument',
        fields,
        {
          fieldName: 'document',
          filePath: opts.filePath,
          ...(opts.fileName !== undefined ? { fileName: opts.fileName } : {}),
          ...(opts.contentType !== undefined ? { contentType: opts.contentType } : {}),
          fallbackFileName: 'document.bin',
          fallbackContentType: 'application/octet-stream',
        },
        opts.signal,
        opts.timeoutMs ?? baseUploadTimeoutMs,
      );
    },

    async editMessageText(opts: EditMessageTextOptions): Promise<TelegramSentMessage> {
      if (!isPositiveTelegramId(opts.chatId)) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Refused editMessageText to non-private or non-canonical chat ID.',
        });
      }
      if (!Number.isSafeInteger(opts.messageId) || opts.messageId < 1) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Invalid message_id for editMessageText.',
        });
      }
      if (typeof opts.text !== 'string' || opts.text.length === 0) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Refused empty Telegram editMessageText.',
        });
      }
      const payload: Record<string, unknown> = {
        chat_id: opts.chatId,
        message_id: opts.messageId,
        text: opts.text,
        disable_web_page_preview: true,
      };
      if (opts.parseMode !== undefined) {
        payload.parse_mode = opts.parseMode;
      }
      if (opts.replyMarkup !== undefined) {
        payload.reply_markup = opts.replyMarkup;
      }
      const result = asRecord(await callApi('editMessageText', payload, opts.signal));
      const chat = result ? parseTelegramChat(result.chat) : undefined;
      return {
        messageId:
          result && typeof result.message_id === 'number' && Number.isSafeInteger(result.message_id)
            ? result.message_id
            : opts.messageId,
        date:
          result && typeof result.date === 'number' && Number.isSafeInteger(result.date)
            ? result.date
            : Math.floor(Date.now() / 1000),
        chatId: chat?.id ?? opts.chatId,
      };
    },

    async sendChatAction(opts: SendChatActionOptions): Promise<boolean> {
      if (!isPositiveTelegramId(opts.chatId)) return false;
      const result = await callApi(
        'sendChatAction',
        { chat_id: opts.chatId, action: opts.action },
        opts.signal,
      );
      return result === true;
    },

    async answerCallbackQuery(opts: AnswerCallbackQueryOptions): Promise<boolean> {
      if (typeof opts.callbackQueryId !== 'string' || opts.callbackQueryId.length === 0) {
        throw new TelegramBotError({
          code: 'API_ERROR',
          message: 'Invalid callback_query_id.',
        });
      }
      const payload: Record<string, unknown> = {
        callback_query_id: opts.callbackQueryId,
      };
      if (opts.text !== undefined) {
        payload.text = opts.text.slice(0, 200);
      }
      if (opts.showAlert === true) {
        payload.show_alert = true;
      }
      const result = await callApi('answerCallbackQuery', payload, opts.signal);
      return result === true;
    },

    async setMyCommands(
      commands: readonly TelegramBotCommand[],
      signal?: AbortSignal,
    ): Promise<boolean> {
      const result = await callApi(
        'setMyCommands',
        {
          commands: commands.map((c) => ({ command: c.command, description: c.description })),
          scope: { type: 'all_private_chats' },
        },
        signal,
      );
      return result === true;
    },
  };
}
