import { createHash } from 'node:crypto';
import { findLeakedCredentials, type SecretStore } from '@joy-media/provider-sdk';
import { TelegramBotError, type TelegramBotClient } from './bot-client.js';
import { formatMarkdownToTelegramHtml, MAX_TELEGRAM_HTML_UTF16 } from './format.js';
import type { TelegramInlineKeyboardButton } from './types.js';

export const FALLBACK_DESKTOP_REPLY = 'View this reply on desktop.';
export const MAX_TELEGRAM_PART_UTF16 = 3_800;

const RAW_BOT_TOKEN_PATTERN = /\b\d{5,15}(?::|%3a)[A-Za-z0-9_-]{20,128}\b/i;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const WINDOWS_PATH_PATTERN = /(?:^|[\s"'`(])[A-Za-z]:[\\/][^\s"'`<>|]+/;
const UNC_PATH_PATTERN = /(?:^|[\s"'`(])\\\\[A-Za-z0-9._-]+\\[^\s"'`<>|]+/;
const POSIX_LOCAL_PATH_PATTERN =
  /(?:^|[\s"'`(])(?:\/Users\/|\/home\/|\/etc\/|\/var\/|\/private\/|\/root\/|\/opt\/|file:\/\/)/i;
const HIDDEN_REASONING_PATTERN =
  /<(?:thinking|system|tool_call|tool_result|internal_prompt|hidden_instruction)\b/i;
const TELEGRAM_API_HOST_PATTERN = /\bapi\.telegram\.org\b/i;

export interface ScreenOutboundOptions {
  readonly secretStore?: SecretStore;
  readonly extraSecrets?: readonly string[];
}

export interface ScreenOutboundResult {
  readonly safe: boolean;
  readonly text: string;
  readonly reason?: string;
}

/**
 * Final outbound screening before any text may leave the device for Telegram.
 * Rejects secrets, bot tokens, private keys, local filesystem paths, and hidden reasoning;
 * substitutes "View this reply on desktop." on any doubt.
 */
export function screenOutboundTelegramText(
  rawText: string,
  options: ScreenOutboundOptions = {},
): ScreenOutboundResult {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'empty-text' };
  }
  const trimmed = rawText.trim();
  const findings = findLeakedCredentials(trimmed, options.secretStore, options.extraSecrets ?? []);
  if (findings.length > 0) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'credential-detected' };
  }
  if (RAW_BOT_TOKEN_PATTERN.test(trimmed) || TELEGRAM_API_HOST_PATTERN.test(trimmed)) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'telegram-secret-detected' };
  }
  if (PRIVATE_KEY_PATTERN.test(trimmed)) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'private-key-detected' };
  }
  if (
    WINDOWS_PATH_PATTERN.test(trimmed) ||
    UNC_PATH_PATTERN.test(trimmed) ||
    POSIX_LOCAL_PATH_PATTERN.test(trimmed)
  ) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'local-path-detected' };
  }
  if (HIDDEN_REASONING_PATTERN.test(trimmed)) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'hidden-reasoning-detected' };
  }
  return { safe: true, text: trimmed };
}

export function hashScreenedReply(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function segmentGraphemes(text: string): string[] {
  const clusters: string[] = [];
  for (const segment of graphemeSegmenter.segment(text)) {
    clusters.push(segment.segment);
  }
  return clusters;
}

function splitClustersIntoChunks(clusters: readonly string[], bodyLimitUtf16: number): string[] {
  const chunks: string[] = [];
  let index = 0;

  while (index < clusters.length) {
    let chunkLen = 0;
    let end = index;
    let lastParagraphBreak = -1;
    let lastNewlineBreak = -1;
    let lastSpaceBreak = -1;

    while (end < clusters.length) {
      const next = clusters[end]!;
      if (chunkLen + next.length > bodyLimitUtf16) {
        break;
      }
      chunkLen += next.length;
      if (next === '\n') {
        lastNewlineBreak = end + 1;
        if (end > index && clusters[end - 1] === '\n') {
          lastParagraphBreak = end + 1;
        }
      } else if (next === ' ' || next === '\t') {
        lastSpaceBreak = end + 1;
      }
      end += 1;
    }

    if (end === index) {
      // Single grapheme cluster exceeded limit (pathological input); take 1 cluster to guarantee progress.
      end = index + 1;
    } else if (end < clusters.length) {
      const minSoftBreak = index + Math.floor((end - index) * 0.7);
      if (lastParagraphBreak >= minSoftBreak) {
        end = lastParagraphBreak;
      } else if (lastNewlineBreak >= minSoftBreak) {
        end = lastNewlineBreak;
      } else if (lastSpaceBreak >= minSoftBreak) {
        end = lastSpaceBreak;
      }
    }

    chunks.push(clusters.slice(index, end).join(''));
    index = end;
  }

  return chunks;
}

/**
 * Splits a screened reply into plain-text parts at grapheme boundaries (safe for English,
 * Persian ZWNJ/diacritics, and multi-codepoint ZWJ emoji), strictly <= `maxUtf16` (3,800)
 * UTF-16 code units INCLUDING the `[i/N]\n` part label.
 */
export function splitTelegramReplyText(
  text: string,
  maxUtf16 = MAX_TELEGRAM_PART_UTF16,
): readonly string[] {
  if (text.length <= maxUtf16) {
    return [text];
  }
  const clusters = segmentGraphemes(text);
  // Reserve conservative label overhead first, then tighten if part count crosses digit boundary.
  let estimatedTotalDigits = 2;
  for (let pass = 0; pass < 3; pass += 1) {
    const labelReserve =
      `[${'9'.repeat(estimatedTotalDigits)}/${'9'.repeat(estimatedTotalDigits)}]\n`.length;
    const bodyLimit = Math.max(64, maxUtf16 - labelReserve);
    const rawParts = splitClustersIntoChunks(clusters, bodyLimit);
    const total = rawParts.length;
    const actualDigits = String(total).length;
    if (actualDigits <= estimatedTotalDigits || pass === 2) {
      return rawParts.map((body, idx) => `[${idx + 1}/${total}]\n${body}`);
    }
    estimatedTotalDigits = actualDigits;
  }
  return [text.slice(0, maxUtf16)];
}

export interface DeliverReplyInput {
  readonly chatId: string;
  readonly text: string;
  readonly isStillAuthorized: () => boolean;
  readonly onPartAck?: (acknowledgedParts: number, totalParts: number) => void;
  readonly savedReplyButton?: { readonly text: string; readonly callbackData: string };
  readonly signal?: AbortSignal;
}

export type DeliverReplyResult =
  | {
      readonly status: 'delivered';
      readonly acknowledgedParts: number;
      readonly totalParts: number;
      readonly screenedText: string;
      readonly replyHash: string;
      readonly substitutedFallback: boolean;
      readonly lastMessageId: number;
      readonly lastMessageDate: number;
    }
  | {
      readonly status: 'blocked-policy' | 'revoked-mid-delivery' | 'delivery-uncertain' | 'failed';
      readonly acknowledgedParts: number;
      readonly totalParts: number;
      readonly screenedText: string;
      readonly replyHash: string;
      readonly substitutedFallback: boolean;
      readonly reason: string;
      readonly noticeMessageId?: number;
    };

export interface TelegramDeliveryServiceOptions {
  readonly botClient: TelegramBotClient;
  readonly isTransferAllowed: () => boolean;
  readonly secretStore?: SecretStore;
  readonly getExtraSecrets?: () => readonly string[];
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly maxRateLimitRetries?: number;
}

export type SendNoticeResult =
  | { readonly ok: true; readonly messageId: number; readonly date: number }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly redacted?: boolean;
      readonly messageId?: number;
      readonly date?: number;
    };

export interface TelegramDeliveryService {
  deliverReply(input: DeliverReplyInput): Promise<DeliverReplyResult>;
  sendNotice(input: {
    readonly chatId: string;
    readonly text: string;
    readonly html?: string;
    readonly buttons?: readonly (readonly TelegramInlineKeyboardButton[])[];
    readonly signal?: AbortSignal;
  }): Promise<SendNoticeResult>;
  editOrSendNotice?(input: {
    readonly chatId: string;
    readonly messageId?: number;
    readonly text: string;
    readonly html?: string;
    readonly buttons?: readonly (readonly TelegramInlineKeyboardButton[])[];
    readonly signal?: AbortSignal;
  }): Promise<SendNoticeResult>;
  sendTyping?(chatId: string, signal?: AbortSignal): Promise<void>;
}

function isTelegramHtmlParseError(error: unknown): boolean {
  return (
    error instanceof TelegramBotError && error.code === 'API_ERROR' && error.httpStatus === 400
  );
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createTelegramDeliveryService(
  options: TelegramDeliveryServiceOptions,
): TelegramDeliveryService {
  const sleep = options.sleep ?? defaultSleep;
  const maxRateLimitRetries = options.maxRateLimitRetries ?? 2;

  return {
    async deliverReply(input: DeliverReplyInput): Promise<DeliverReplyResult> {
      const screened = screenOutboundTelegramText(input.text, {
        ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
        extraSecrets: options.getExtraSecrets?.() ?? [],
      });
      const replyHash = hashScreenedReply(screened.text);
      const parts = splitTelegramReplyText(screened.text);
      const totalParts = parts.length;
      const substitutedFallback = !screened.safe;

      if (!options.isTransferAllowed()) {
        return {
          status: 'blocked-policy',
          acknowledgedParts: 0,
          totalParts,
          screenedText: screened.text,
          replyHash,
          substitutedFallback,
          reason: 'Transfer policy blocks outbound Telegram delivery.',
        };
      }

      let acknowledgedParts = 0;
      let lastMessageId = 0;
      let lastMessageDate = 0;

      for (let idx = 0; idx < totalParts; idx += 1) {
        if (!options.isTransferAllowed()) {
          return {
            status: 'blocked-policy',
            acknowledgedParts,
            totalParts,
            screenedText: screened.text,
            replyHash,
            substitutedFallback,
            reason: 'Transfer policy revoked before sending next part.',
          };
        }
        if (!input.isStillAuthorized()) {
          return {
            status: 'revoked-mid-delivery',
            acknowledgedParts,
            totalParts,
            screenedText: screened.text,
            replyHash,
            substitutedFallback,
            reason: 'Session authorization was revoked before delivery completed.',
          };
        }

        const partText = parts[idx]!;
        const formattedHtml = formatMarkdownToTelegramHtml(partText);
        let useHtml = formattedHtml.length <= MAX_TELEGRAM_HTML_UTF16;
        let sent = false;
        let rateLimitAttempts = 0;

        while (!sent) {
          try {
            const receipt = await options.botClient.sendMessage({
              chatId: input.chatId,
              text: useHtml ? formattedHtml : partText,
              ...(useHtml ? { parseMode: 'HTML' as const } : {}),
              ...(input.signal !== undefined ? { signal: input.signal } : {}),
            });
            acknowledgedParts = idx + 1;
            lastMessageId = receipt.messageId;
            lastMessageDate = receipt.date;
            input.onPartAck?.(acknowledgedParts, totalParts);
            sent = true;
          } catch (error) {
            // Hermes pattern: deterministic HTTP 400 parse rejection retries ONCE as plain text
            // (never retries ambiguous network/timeout errors!).
            if (useHtml && isTelegramHtmlParseError(error)) {
              useHtml = false;
              continue;
            }
            if (error instanceof TelegramBotError && error.code === 'RATE_LIMITED') {
              rateLimitAttempts += 1;
              if (rateLimitAttempts > maxRateLimitRetries) {
                return {
                  status: 'delivery-uncertain',
                  acknowledgedParts,
                  totalParts,
                  screenedText: screened.text,
                  replyHash,
                  substitutedFallback,
                  reason: 'Telegram rate limit persisted during reply delivery.',
                };
              }
              const waitMs = Math.max(1_000, (error.retryAfterSeconds ?? 2) * 1_000);
              try {
                await sleep(waitMs, input.signal);
              } catch {
                return {
                  status: 'failed',
                  acknowledgedParts,
                  totalParts,
                  screenedText: screened.text,
                  replyHash,
                  substitutedFallback,
                  reason: 'Delivery aborted while waiting for rate limit.',
                };
              }
              if (!options.isTransferAllowed() || !input.isStillAuthorized()) {
                return {
                  status: 'revoked-mid-delivery',
                  acknowledgedParts,
                  totalParts,
                  screenedText: screened.text,
                  replyHash,
                  substitutedFallback,
                  reason: 'Authorization changed while waiting for rate limit.',
                };
              }
              continue;
            }

            if (
              error instanceof TelegramBotError &&
              (error.code === 'UNAUTHORIZED' ||
                error.code === 'FORBIDDEN' ||
                error.code === 'ABORTED')
            ) {
              return {
                status: 'failed',
                acknowledgedParts,
                totalParts,
                screenedText: screened.text,
                replyHash,
                substitutedFallback,
                reason: error.message,
              };
            }

            // Ambiguous send failure (e.g. NETWORK timeout/reset): NEVER blindly retry!
            // Offer an explicit "Show saved reply" button if provided and still authorized.
            let noticeMessageId: number | undefined;
            if (
              input.savedReplyButton !== undefined &&
              options.isTransferAllowed() &&
              input.isStillAuthorized()
            ) {
              try {
                const noticeReceipt = await options.botClient.sendMessage({
                  chatId: input.chatId,
                  text: 'Reply saved on desktop, but Telegram delivery could not be confirmed.',
                  replyMarkup: {
                    inline_keyboard: [
                      [
                        {
                          text: input.savedReplyButton.text,
                          callback_data: input.savedReplyButton.callbackData,
                        },
                      ],
                    ],
                  },
                  ...(input.signal !== undefined ? { signal: input.signal } : {}),
                });
                noticeMessageId = noticeReceipt.messageId;
              } catch {
                // Best-effort notice; status remains delivery-uncertain.
              }
            }

            return {
              status: 'delivery-uncertain',
              acknowledgedParts,
              totalParts,
              screenedText: screened.text,
              replyHash,
              substitutedFallback,
              reason: 'Telegram delivery could not be confirmed without risking duplicate sends.',
              ...(noticeMessageId !== undefined ? { noticeMessageId } : {}),
            };
          }
        }
      }

      return {
        status: 'delivered',
        acknowledgedParts,
        totalParts,
        screenedText: screened.text,
        replyHash,
        substitutedFallback,
        lastMessageId,
        lastMessageDate,
      };
    },

    async sendNotice(input) {
      if (!options.isTransferAllowed()) {
        return { ok: false, reason: 'Transfer policy blocks outbound Telegram messages.' };
      }
      const screened = screenOutboundTelegramText(input.text, {
        ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
        extraSecrets: options.getExtraSecrets?.() ?? [],
      });
      const hasInteractiveButtons =
        input.buttons !== undefined && input.buttons.some((row) => row.length > 0);
      // Fail closed: if outbound screening hid the message details, NEVER attach interactive buttons
      // (e.g. Approve once / Confirm Undo) to a redacted desktop-only fallback notice.
      const effectiveButtons = screened.safe ? input.buttons : undefined;
      const canUseHtml =
        screened.safe &&
        input.html !== undefined &&
        input.html.trim().length > 0 &&
        input.html.length <= MAX_TELEGRAM_HTML_UTF16;
      const sendPlain = async () =>
        options.botClient.sendMessage({
          chatId: input.chatId,
          text: screened.text,
          ...(effectiveButtons !== undefined
            ? { replyMarkup: { inline_keyboard: effectiveButtons } }
            : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
      try {
        const receipt = canUseHtml
          ? await options.botClient.sendMessage({
              chatId: input.chatId,
              text: input.html!,
              parseMode: 'HTML',
              ...(effectiveButtons !== undefined
                ? { replyMarkup: { inline_keyboard: effectiveButtons } }
                : {}),
              ...(input.signal !== undefined ? { signal: input.signal } : {}),
            })
          : await sendPlain();
        if (!screened.safe && hasInteractiveButtons) {
          return {
            ok: false,
            redacted: true,
            messageId: receipt.messageId,
            date: receipt.date,
            reason:
              'Outbound action details were redacted for safety; approval buttons were withheld. Review on desktop.',
          };
        }
        return { ok: true, messageId: receipt.messageId, date: receipt.date };
      } catch (error) {
        if (canUseHtml && isTelegramHtmlParseError(error)) {
          try {
            const fallbackReceipt = await sendPlain();
            return { ok: true, messageId: fallbackReceipt.messageId, date: fallbackReceipt.date };
          } catch (fallbackError) {
            return {
              ok: false,
              reason:
                fallbackError instanceof Error
                  ? fallbackError.message
                  : 'Failed to send Telegram notice.',
            };
          }
        }
        return {
          ok: false,
          reason: error instanceof Error ? error.message : 'Failed to send Telegram notice.',
        };
      }
    },

    async editOrSendNotice(input) {
      if (!options.isTransferAllowed()) {
        return { ok: false, reason: 'Transfer policy blocks outbound Telegram messages.' };
      }
      const screened = screenOutboundTelegramText(input.text, {
        ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
        extraSecrets: options.getExtraSecrets?.() ?? [],
      });
      const hasInteractiveButtons =
        input.buttons !== undefined && input.buttons.some((row) => row.length > 0);
      const effectiveButtons = screened.safe ? input.buttons : undefined;
      const canUseHtml =
        screened.safe &&
        input.html !== undefined &&
        input.html.trim().length > 0 &&
        input.html.length <= MAX_TELEGRAM_HTML_UTF16;

      if (input.messageId !== undefined && options.botClient.editMessageText !== undefined) {
        try {
          const edited = await options.botClient.editMessageText({
            chatId: input.chatId,
            messageId: input.messageId,
            text: canUseHtml ? input.html! : screened.text,
            ...(canUseHtml ? { parseMode: 'HTML' as const } : {}),
            ...(effectiveButtons !== undefined
              ? { replyMarkup: { inline_keyboard: effectiveButtons } }
              : {}),
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
          });
          if (!screened.safe && hasInteractiveButtons) {
            return {
              ok: false,
              redacted: true,
              messageId: edited.messageId,
              date: edited.date,
              reason:
                'Outbound action details were redacted for safety; interactive controls were withheld.',
            };
          }
          return { ok: true, messageId: edited.messageId, date: edited.date };
        } catch {
          // Fall back cleanly to plain sendMessage on edit failure (e.g. message deleted/unchanged/HTML reject).
        }
      }

      const sendPlain = async () =>
        options.botClient.sendMessage({
          chatId: input.chatId,
          text: screened.text,
          ...(effectiveButtons !== undefined
            ? { replyMarkup: { inline_keyboard: effectiveButtons } }
            : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
      try {
        const receipt = canUseHtml
          ? await options.botClient.sendMessage({
              chatId: input.chatId,
              text: input.html!,
              parseMode: 'HTML',
              ...(effectiveButtons !== undefined
                ? { replyMarkup: { inline_keyboard: effectiveButtons } }
                : {}),
              ...(input.signal !== undefined ? { signal: input.signal } : {}),
            })
          : await sendPlain();
        if (!screened.safe && hasInteractiveButtons) {
          return {
            ok: false,
            redacted: true,
            messageId: receipt.messageId,
            date: receipt.date,
            reason:
              'Outbound action details were redacted for safety; interactive controls were withheld.',
          };
        }
        return { ok: true, messageId: receipt.messageId, date: receipt.date };
      } catch (error) {
        if (canUseHtml && isTelegramHtmlParseError(error)) {
          try {
            const fallbackReceipt = await sendPlain();
            return { ok: true, messageId: fallbackReceipt.messageId, date: fallbackReceipt.date };
          } catch {
            // Fall through.
          }
        }
        return {
          ok: false,
          reason: error instanceof Error ? error.message : 'Failed to update Telegram notice.',
        };
      }
    },

    async sendTyping(chatId, signal) {
      if (!options.isTransferAllowed() || options.botClient.sendChatAction === undefined) return;
      try {
        await options.botClient.sendChatAction({
          chatId,
          action: 'typing',
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch {
        // Best-effort typing indicator.
      }
    },
  };
}
