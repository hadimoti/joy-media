import { request as httpsRequest } from 'node:https';
import type { IncomingMessage } from 'node:http';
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

export interface TelegramBotClientOptions {
  readonly token: string;
  readonly transport?: TelegramHttpTransport;
  readonly requestTimeoutMs?: number;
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
  const baseTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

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
