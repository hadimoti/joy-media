import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findLeakedCredentials, type SecretStore } from '@joy-media/provider-sdk';
import { TelegramBotError, type TelegramBotClient } from './bot-client.js';
import {
  escapeTelegramHtml,
  formatMarkdownToTelegramHtml,
  MAX_TELEGRAM_HTML_UTF16,
} from './format.js';
import type { TelegramInlineKeyboardButton, VerifiedExportPathRef } from './types.js';

export type { VerifiedExportPathRef } from './types.js';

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
  /**
   * Verified export outputs from the current active turn. ONLY these exact verified
   * paths may be replaced with their sanitized basename (e.g. `` `video.mp4` ``)
   * before fail-closed local path screening runs.
   */
  readonly verifiedExports?: readonly VerifiedExportPathRef[];
}

export interface ScreenOutboundResult {
  readonly safe: boolean;
  readonly text: string;
  readonly reason?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeExportBasenameForDisplay(rawName: string): string {
  const leaf = rawName.split(/[\\/]/).pop() ?? '';
  let cleaned = '';
  for (let i = 0; i < leaf.length; i += 1) {
    const ch = leaf[i]!;
    const code = leaf.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    if (ch === '`' || ch === '"' || ch === "'" || ch === '<' || ch === '>' || ch === '|') {
      continue;
    }
    cleaned += ch;
  }
  const trimmed = cleaned.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..') {
    return 'export.mp4';
  }
  return trimmed.slice(0, 180);
}

function isAbsoluteExportPath(candidate: string): boolean {
  if (candidate.length < 4 || candidate.includes('\0')) return false;
  if (/^[A-Za-z]:[\\/]/.test(candidate)) return true;
  if (candidate.startsWith('/') && !candidate.startsWith('//')) return true;
  return false;
}

function encodeFileUrlSegment(segment: string): string {
  return encodeURI(segment).replaceAll('?', '%3F').replaceAll('#', '%23');
}

function buildCrossPlatformFileUrlVariants(rawPath: string, isWindowsDrive: boolean): string[] {
  const urls: string[] = [];
  if (isWindowsDrive) {
    const normalized = rawPath.replaceAll('\\', '/');
    const drive = normalized.slice(0, 2);
    const rest = normalized.slice(2).replace(/^\/+/, '');
    const encodedRest = rest.split('/').map(encodeFileUrlSegment).join('/');
    urls.push(`file:///${drive}/${encodedRest}`);
    urls.push(`file:///${drive}/${rest}`);
    if (process.platform === 'win32') {
      try {
        const nativeUrl = pathToFileURL(rawPath).href;
        urls.push(nativeUrl);
        urls.push(decodeURI(nativeUrl));
      } catch {
        // Ignore malformed file URL conversion.
      }
    }
    return urls;
  }
  if (rawPath.startsWith('/') && !rawPath.startsWith('//')) {
    const encodedPath = rawPath.split('/').map(encodeFileUrlSegment).join('/');
    urls.push(`file://${encodedPath}`);
    urls.push(`file://${rawPath}`);
    if (process.platform !== 'win32') {
      try {
        const nativeUrl = pathToFileURL(rawPath).href;
        urls.push(nativeUrl);
        urls.push(decodeURI(nativeUrl));
      } catch {
        // Ignore malformed file URL conversion.
      }
    }
  }
  return urls;
}

/**
 * Replaces ONLY exact occurrences of known verified export paths from the current turn
 * with their sanitized basename (e.g. `` `project15-v123-final.mp4` ``), preserving
 * surrounding text while leaving all other local paths untouched so fail-closed
 * screening still blocks arbitrary or sensitive paths.
 */
export function sanitizeVerifiedExportPaths(
  rawText: string,
  verifiedExports?: readonly VerifiedExportPathRef[],
  options?: { readonly wrapBackticks?: boolean; readonly htmlMode?: boolean },
): string {
  if (
    typeof rawText !== 'string' ||
    rawText.length === 0 ||
    verifiedExports === undefined ||
    verifiedExports.length === 0
  ) {
    return rawText;
  }
  const htmlMode = options?.htmlMode === true;
  const wrapBackticks = options?.wrapBackticks !== false && !htmlMode;

  interface PathReplacement {
    readonly variant: string;
    readonly baseName: string;
    readonly caseInsensitive: boolean;
  }

  const replacements: PathReplacement[] = [];
  const seen = new Set<string>();

  for (const item of verifiedExports) {
    if (typeof item.canonicalOutputPath !== 'string') continue;
    const rawPath = item.canonicalOutputPath.trim();
    if (!isAbsoluteExportPath(rawPath)) continue;
    const fallbackLeaf = rawPath.split(/[\\/]/).pop() ?? path.basename(rawPath);
    const cleanBaseName = sanitizeExportBasenameForDisplay(
      item.fileName && item.fileName.trim().length > 0 ? item.fileName : fallbackLeaf,
    );
    const replacementBase = htmlMode ? escapeTelegramHtml(cleanBaseName) : cleanBaseName;
    const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(rawPath);
    const rawVariants: string[] = [rawPath];
    if (rawPath.includes('\\')) {
      rawVariants.push(rawPath.replaceAll('\\', '/'));
    }
    if (isWindowsDrive && rawPath.includes('/')) {
      rawVariants.push(rawPath.replaceAll('/', '\\'));
    }
    for (const urlVariant of buildCrossPlatformFileUrlVariants(rawPath, isWindowsDrive)) {
      rawVariants.push(urlVariant);
    }

    const variants: string[] = [];
    for (const v of rawVariants) {
      variants.push(v);
      if (htmlMode) {
        const htmlEscaped = escapeTelegramHtml(v);
        if (htmlEscaped !== v) {
          variants.push(htmlEscaped);
        }
        const quoteEscaped = htmlEscaped.replaceAll('"', '&quot;').replaceAll("'", '&#39;');
        if (quoteEscaped !== htmlEscaped) {
          variants.push(quoteEscaped);
        }
      }
    }

    for (const variant of variants) {
      if (variant.length < 4) continue;
      const dedupeKey = isWindowsDrive ? variant.toLowerCase() : variant;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      replacements.push({
        variant,
        baseName: replacementBase,
        caseInsensitive: isWindowsDrive || variant.toLowerCase().startsWith('file://'),
      });
    }
  }

  if (replacements.length === 0) {
    return rawText;
  }

  // Longest variants first so `file:///...` and HTML-escaped variants match before inner substrings.
  replacements.sort((a, b) => b.variant.length - a.variant.length);

  let result = rawText;
  for (const { variant, baseName, caseInsensitive } of replacements) {
    const flags = caseInsensitive ? 'gi' : 'g';
    // Match exact whole path only:
    // - Preceded by start of string or whitespace / opening quote / backtick / paren / bracket / markdown `*` / HTML `>`
    // - NOT followed by additional path/filename continuation chars (except trailing sentence punctuation)
    const pattern = new RegExp(
      `(^|[\\s"'(\\[{\`*>])(\`?)${escapeRegExp(variant)}(\`?)(?=$|[\\s"')\\]}\`,;!?*<]|\\.(?=$|[\\s"')\\]}\`,;!?*<]))`,
      flags,
    );
    result = result.replace(
      pattern,
      (_match, lead: string, openTick: string, closeTick: string) => {
        if (!wrapBackticks || lead === '`' || (openTick === '`' && closeTick === '`')) {
          return `${lead}${openTick}${baseName}${closeTick}`;
        }
        return `${lead}\`${baseName}\``;
      },
    );
  }
  return result;
}

function decodeBasicHtmlEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|#39|#x27);/gi, (match, entity: string) => {
    switch (entity.toLowerCase()) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case '#39':
      case '#x27':
        return "'";
      default:
        return match;
    }
  });
}

function screenOutboundTelegramHtml(
  rawHtml: string,
  options: ScreenOutboundOptions,
): { readonly safe: true; readonly html: string } | { readonly safe: false } {
  if (typeof rawHtml !== 'string' || rawHtml.trim().length === 0) {
    return { safe: false };
  }
  const candidateHtml = sanitizeVerifiedExportPaths(rawHtml.trim(), options.verifiedExports, {
    wrapBackticks: false,
    htmlMode: true,
  });
  if (candidateHtml.length === 0 || candidateHtml.length > MAX_TELEGRAM_HTML_UTF16) {
    return { safe: false };
  }
  const screenOpts: ScreenOutboundOptions = {
    ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
    ...(options.extraSecrets !== undefined ? { extraSecrets: options.extraSecrets } : {}),
  };
  const decodedWhole = decodeBasicHtmlEntities(candidateHtml);
  if (!screenOutboundTelegramText(decodedWhole, screenOpts).safe) {
    return { safe: false };
  }
  const strippedDecoded = decodeBasicHtmlEntities(candidateHtml.replace(/<[^>]+>/g, ' '));
  if (!screenOutboundTelegramText(strippedDecoded, screenOpts).safe) {
    return { safe: false };
  }
  return { safe: true, html: candidateHtml };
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
  if (HIDDEN_REASONING_PATTERN.test(trimmed)) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'hidden-reasoning-detected' };
  }
  const candidate = sanitizeVerifiedExportPaths(trimmed, options.verifiedExports);
  if (
    WINDOWS_PATH_PATTERN.test(candidate) ||
    UNC_PATH_PATTERN.test(candidate) ||
    POSIX_LOCAL_PATH_PATTERN.test(candidate)
  ) {
    return { safe: false, text: FALLBACK_DESKTOP_REPLY, reason: 'local-path-detected' };
  }
  return { safe: true, text: candidate };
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
  readonly verifiedExports?: readonly VerifiedExportPathRef[];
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
  readonly getVerifiedExports?: () => readonly VerifiedExportPathRef[];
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
    readonly verifiedExports?: readonly VerifiedExportPathRef[];
    readonly signal?: AbortSignal;
  }): Promise<SendNoticeResult>;
  editOrSendNotice?(input: {
    readonly chatId: string;
    readonly messageId?: number;
    readonly text: string;
    readonly html?: string;
    readonly buttons?: readonly (readonly TelegramInlineKeyboardButton[])[];
    readonly verifiedExports?: readonly VerifiedExportPathRef[];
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

  const mergeVerifiedExports = (
    perCall?: readonly VerifiedExportPathRef[],
  ): readonly VerifiedExportPathRef[] | undefined => {
    const base = options.getVerifiedExports?.() ?? [];
    if (base.length === 0 && (perCall === undefined || perCall.length === 0)) {
      return undefined;
    }
    return perCall !== undefined && perCall.length > 0 ? [...base, ...perCall] : base;
  };

  return {
    async deliverReply(input: DeliverReplyInput): Promise<DeliverReplyResult> {
      const verifiedExports = mergeVerifiedExports(input.verifiedExports);
      const screened = screenOutboundTelegramText(input.text, {
        ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
        extraSecrets: options.getExtraSecrets?.() ?? [],
        ...(verifiedExports !== undefined ? { verifiedExports } : {}),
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
      const verifiedExports = mergeVerifiedExports(input.verifiedExports);
      const screenOpts: ScreenOutboundOptions = {
        ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
        extraSecrets: options.getExtraSecrets?.() ?? [],
        ...(verifiedExports !== undefined ? { verifiedExports } : {}),
      };
      const screened = screenOutboundTelegramText(input.text, screenOpts);
      const screenedHtml =
        screened.safe && input.html !== undefined
          ? screenOutboundTelegramHtml(input.html, screenOpts)
          : { safe: false as const };
      const safeHtml = screenedHtml.safe ? screenedHtml.html : undefined;
      const hasInteractiveButtons =
        input.buttons !== undefined && input.buttons.some((row) => row.length > 0);
      // Fail closed: if outbound screening hid the message details, NEVER attach interactive buttons
      // (e.g. Approve once / Confirm Undo) to a redacted desktop-only fallback notice.
      const effectiveButtons = screened.safe ? input.buttons : undefined;
      const canUseHtml = screened.safe && safeHtml !== undefined;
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
              text: safeHtml!,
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
      const verifiedExports = mergeVerifiedExports(input.verifiedExports);
      const screenOpts: ScreenOutboundOptions = {
        ...(options.secretStore !== undefined ? { secretStore: options.secretStore } : {}),
        extraSecrets: options.getExtraSecrets?.() ?? [],
        ...(verifiedExports !== undefined ? { verifiedExports } : {}),
      };
      const screened = screenOutboundTelegramText(input.text, screenOpts);
      const screenedHtml =
        screened.safe && input.html !== undefined
          ? screenOutboundTelegramHtml(input.html, screenOpts)
          : { safe: false as const };
      const safeHtml = screenedHtml.safe ? screenedHtml.html : undefined;
      const hasInteractiveButtons =
        input.buttons !== undefined && input.buttons.some((row) => row.length > 0);
      const effectiveButtons = screened.safe ? input.buttons : undefined;
      const canUseHtml = screened.safe && safeHtml !== undefined;

      if (input.messageId !== undefined && options.botClient.editMessageText !== undefined) {
        try {
          const edited = await options.botClient.editMessageText({
            chatId: input.chatId,
            messageId: input.messageId,
            text: canUseHtml ? safeHtml! : screened.text,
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
              text: safeHtml!,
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
