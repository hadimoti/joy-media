import { randomBytes } from 'node:crypto';
import type {
  SqliteTelegramStateStore,
  TelegramBotConfigRecord,
  TelegramJournalStage,
  TelegramReconciliationState,
  TelegramSavedOutcomeKind,
} from '../../store/telegram-state.js';
import { TelegramBotError, type TelegramBotClient } from './bot-client.js';
import type { TelegramUpdate } from './types.js';

/** Telegram retains pending updates for at most 24 hours and can resequence IDs after prolonged silence. */
export const STALE_OFFSET_SILENCE_MS = 24 * 60 * 60 * 1000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export type PollerFatalStopCode = 'WEBHOOK_PRESENT' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'CONFLICT';

export interface PollerFatalStopEvent {
  readonly code: PollerFatalStopCode;
  readonly message: string;
}

export interface PollerUpdateDisposition {
  readonly requestId: string;
  readonly operationId: string;
  readonly stage: TelegramJournalStage;
  readonly disposition?: string;
  readonly catalogProjectId?: string;
  readonly timelineProjectId?: string;
  readonly sessionId?: string;
  readonly userMessageId?: string;
  readonly assistantMessageId?: string;
  readonly terminalOperationId?: string;
  readonly commitReceiptId?: string;
  readonly savedOutcomeKind?: TelegramSavedOutcomeKind;
  readonly reconciliationState?: TelegramReconciliationState;
  readonly autoResubmitBlocked?: boolean;
  readonly bindingId?: string;
  readonly grantId?: string;
  readonly acknowledgedParts?: number;
  readonly totalParts?: number;
  readonly savedReplyHash?: string;
}

export interface PollerUpdateContext {
  readonly batchMaxUpdateId: number;
  readonly generation: number;
}

export interface TelegramPollerOptions {
  readonly profileId: string;
  readonly botId: string;
  readonly botClient: TelegramBotClient;
  readonly stateStore: SqliteTelegramStateStore;
  readonly onUpdate: (
    update: TelegramUpdate,
    context: PollerUpdateContext,
  ) => Promise<PollerUpdateDisposition>;
  readonly onFatalStop?: (event: PollerFatalStopEvent) => void;
  /** Optional heartbeat hook called each poll cycle (e.g., to renew the leased owner lock). */
  readonly onPollHeartbeat?: () => boolean;
  readonly longPollTimeoutSeconds?: number;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Deterministic test hook in [0, 1] for backoff jitter. Defaults to Math.random. */
  readonly jitterFactor?: () => number;
}

export interface TelegramPoller {
  start(): Promise<
    | { readonly ok: true; readonly generation: number }
    | { readonly ok: false; readonly code: PollerFatalStopCode; readonly message: string }
  >;
  stop(): void;
  isRunning(): boolean;
  getGeneration(): number;
  waitUntilIdle(): Promise<void>;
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

function isFatalPollerError(error: unknown): error is TelegramBotError & {
  readonly code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'CONFLICT';
} {
  return (
    error instanceof TelegramBotError &&
    (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN' || error.code === 'CONFLICT')
  );
}

export function createTelegramPoller(options: TelegramPollerOptions): TelegramPoller {
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const jitterFactor = options.jitterFactor ?? (() => Math.random());
  const pollTimeoutSec = options.longPollTimeoutSeconds ?? 25;

  let generation = 0;
  let running = false;
  let activeAbort: AbortController | undefined;
  let activeLoopPromise: Promise<void> | undefined;

  function stop(): void {
    generation += 1;
    running = false;
    activeAbort?.abort();
    activeAbort = undefined;
  }

  function isOffsetStaleFromSilence(config: TelegramBotConfigRecord | undefined): boolean {
    if (config?.nextOffset === undefined) return false;
    // Rows lacking a trustworthy actual-update timestamp fail safe so stale offsets are omitted.
    if (config.lastUpdateAt === undefined) return true;
    const lastUpdateMs = Date.parse(config.lastUpdateAt);
    if (!Number.isFinite(lastUpdateMs)) return true;
    return nowMs() - lastUpdateMs >= STALE_OFFSET_SILENCE_MS;
  }

  async function runLoop(myGeneration: number, signal: AbortSignal): Promise<void> {
    let consecutiveFailures = 0;

    while (running && generation === myGeneration && !signal.aborted) {
      if (options.onPollHeartbeat && !options.onPollHeartbeat()) {
        const event: PollerFatalStopEvent = {
          code: 'CONFLICT',
          message: 'Lost exclusive bot ownership lease; stopping poller.',
        };
        stop();
        options.onFatalStop?.(event);
        return;
      }
      options.stateStore.pruneExpiredJournal();
      let config = options.stateStore.getBotConfig(options.profileId);
      if (isOffsetStaleFromSilence(config)) {
        // Clear stale high offset after prolonged update inactivity (>24h) before EVERY request
        // (startup, wake, or continuous empty polling) without clearing the update journal.
        options.stateStore.setNextOffset(options.profileId, undefined);
        config = options.stateStore.getBotConfig(options.profileId);
      }
      const currentOffset = config?.nextOffset;

      let updates: readonly TelegramUpdate[];
      try {
        updates = await options.botClient.getUpdates({
          ...(currentOffset !== undefined ? { offset: currentOffset } : {}),
          timeoutSeconds: pollTimeoutSec,
          signal,
        });
        consecutiveFailures = 0;
      } catch (error) {
        if (generation !== myGeneration || signal.aborted) {
          return;
        }
        if (error instanceof TelegramBotError && error.code === 'ABORTED') {
          return;
        }
        if (isFatalPollerError(error)) {
          const event: PollerFatalStopEvent = {
            code: error.code,
            message: error.message,
          };
          stop();
          options.onFatalStop?.(event);
          return;
        }

        let delayMs: number;
        if (error instanceof TelegramBotError && error.code === 'RATE_LIMITED') {
          delayMs = Math.max(1_000, (error.retryAfterSeconds ?? 3) * 1_000);
        } else {
          consecutiveFailures += 1;
          const exp = Math.min(
            MAX_BACKOFF_MS,
            BASE_BACKOFF_MS * Math.pow(2, consecutiveFailures - 1),
          );
          const jitter = Math.floor(exp * 0.25 * Math.max(0, Math.min(1, jitterFactor())));
          delayMs = exp + jitter;
        }

        try {
          await sleep(delayMs, signal);
        } catch {
          return;
        }
        continue;
      }

      // Generation fence right after await!
      if (generation !== myGeneration || signal.aborted) {
        return;
      }

      if (updates.length === 0) {
        options.stateStore.touchPollTimestamp(options.profileId);
        continue;
      }

      // Sort ascending by update_id and deduplicate within batch.
      const uniqueSorted: TelegramUpdate[] = [];
      const seenInBatch = new Set<number>();
      for (const item of [...updates].sort((a, b) => a.update_id - b.update_id)) {
        if (!seenInBatch.has(item.update_id)) {
          seenInBatch.add(item.update_id);
          uniqueSorted.push(item);
        }
      }

      const batchMaxUpdateId = uniqueSorted[uniqueSorted.length - 1]!.update_id;

      // Handle lower update_id sequence reset if Telegram reinitialized IDs after prolonged idle.
      if (currentOffset !== undefined && batchMaxUpdateId < currentOffset) {
        options.stateStore.setNextOffset(options.profileId, undefined);
      }

      for (const update of uniqueSorted) {
        if (generation !== myGeneration || signal.aborted) {
          return;
        }

        const existing = options.stateStore.getJournalEntry(options.botId, update.update_id);
        if (existing !== undefined) {
          // Already durably journaled: advance offset without re-executing!
          options.stateStore.setNextOffset(options.profileId, update.update_id + 1);
          continue;
        }

        let disposition: PollerUpdateDisposition;
        try {
          disposition = await options.onUpdate(update, {
            batchMaxUpdateId,
            generation: myGeneration,
          });
        } catch {
          disposition = {
            requestId: `req_${randomBytes(8).toString('base64url')}`,
            operationId: `op_${randomBytes(8).toString('base64url')}`,
            stage: 'rejected',
            disposition: 'handler-error',
          };
        }

        // Fence again before advancing offset!
        if (generation !== myGeneration || signal.aborted) {
          return;
        }

        options.stateStore.recordUpdateAndAdvanceOffset({
          profileId: options.profileId,
          botId: options.botId,
          updateId: update.update_id,
          requestId: disposition.requestId,
          operationId: disposition.operationId,
          ...(disposition.catalogProjectId !== undefined
            ? { catalogProjectId: disposition.catalogProjectId }
            : {}),
          ...(disposition.timelineProjectId !== undefined
            ? { timelineProjectId: disposition.timelineProjectId }
            : {}),
          ...(disposition.sessionId !== undefined ? { sessionId: disposition.sessionId } : {}),
          stage: disposition.stage,
          ...(disposition.disposition !== undefined
            ? { disposition: disposition.disposition }
            : {}),
          ...(disposition.userMessageId !== undefined
            ? { userMessageId: disposition.userMessageId }
            : {}),
          ...(disposition.assistantMessageId !== undefined
            ? { assistantMessageId: disposition.assistantMessageId }
            : {}),
          ...(disposition.terminalOperationId !== undefined
            ? { terminalOperationId: disposition.terminalOperationId }
            : {}),
          ...(disposition.commitReceiptId !== undefined
            ? { commitReceiptId: disposition.commitReceiptId }
            : {}),
          ...(disposition.savedOutcomeKind !== undefined
            ? { savedOutcomeKind: disposition.savedOutcomeKind }
            : {}),
          ...(disposition.reconciliationState !== undefined
            ? { reconciliationState: disposition.reconciliationState }
            : {}),
          ...(disposition.autoResubmitBlocked !== undefined
            ? { autoResubmitBlocked: disposition.autoResubmitBlocked }
            : {}),
          ...(disposition.bindingId !== undefined ? { bindingId: disposition.bindingId } : {}),
          ...(disposition.grantId !== undefined ? { grantId: disposition.grantId } : {}),
          ...(disposition.acknowledgedParts !== undefined
            ? { acknowledgedParts: disposition.acknowledgedParts }
            : {}),
          ...(disposition.totalParts !== undefined ? { totalParts: disposition.totalParts } : {}),
          ...(disposition.savedReplyHash !== undefined
            ? { savedReplyHash: disposition.savedReplyHash }
            : {}),
        });
      }
    }
  }

  return {
    async start() {
      // Abort and invalidate any prior poll generation before starting a new one.
      stop();
      const myGeneration = ++generation;
      const abortController = new AbortController();
      activeAbort = abortController;

      // Verify webhook absence before polling; NEVER delete an existing webhook!
      let webhookUrl: string;
      try {
        const info = await options.botClient.getWebhookInfo(abortController.signal);
        webhookUrl = info.url.trim();
      } catch (error) {
        if (generation !== myGeneration || abortController.signal.aborted) {
          return { ok: false, code: 'CONFLICT', message: 'Poller startup superseded.' };
        }
        const code: PollerFatalStopCode =
          error instanceof TelegramBotError && error.code === 'UNAUTHORIZED'
            ? 'UNAUTHORIZED'
            : error instanceof TelegramBotError && error.code === 'FORBIDDEN'
              ? 'FORBIDDEN'
              : 'CONFLICT';
        const message =
          error instanceof Error ? error.message : 'Unable to verify bot webhook state.';
        options.onFatalStop?.({ code, message });
        return { ok: false, code, message };
      }

      if (generation !== myGeneration || abortController.signal.aborted) {
        return { ok: false, code: 'CONFLICT', message: 'Poller startup superseded.' };
      }

      if (webhookUrl.length > 0) {
        const event: PollerFatalStopEvent = {
          code: 'WEBHOOK_PRESENT',
          message:
            'This bot already has a webhook configured. Use a dedicated BotFather bot; JOY will not delete an existing webhook.',
        };
        stop();
        options.onFatalStop?.(event);
        return { ok: false, code: event.code, message: event.message };
      }

      running = true;
      activeLoopPromise = runLoop(myGeneration, abortController.signal).finally(() => {
        if (generation === myGeneration) {
          running = false;
        }
      });

      return { ok: true, generation: myGeneration };
    },

    stop,

    isRunning(): boolean {
      return running;
    },

    getGeneration(): number {
      return generation;
    },

    async waitUntilIdle(): Promise<void> {
      await activeLoopPromise;
    },
  };
}
