import { useEffect, useState } from 'react';
import type { SpeechModelStatus } from './SpeechGenerationPanel.js';

/** How often the engine status is read again. The call is a local lookup of what the worker last reported. */
export const SPEECH_STATUS_POLL_MS = 4_000;

export interface SpeechStatusSource {
  speechStatus(): Promise<{ readonly models: readonly SpeechModelStatus[] }>;
}

const ACTIVE_SPEECH_MODEL_RE = /download|install|warm|load|prepar|pend|progress|busy|run/iu;
const WORKER_PENDING_REASON_CODES: ReadonlySet<string> = new Set([
  'WORKER_UNAVAILABLE',
  'CURRENT_WORKER_HELLO_NOT_CONFIRMED',
  'WORKER_LIVENESS_UNKNOWN',
  'WORKER_NOT_LIVE',
]);

function shouldPollSpeechModelStatus(models: readonly SpeechModelStatus[]): boolean {
  return models.some(
    (model) =>
      model.state === 'unavailable' ||
      model.state === 'last-observed' ||
      (model.reasonCode !== undefined && WORKER_PENDING_REASON_CODES.has(model.reasonCode)) ||
      ACTIVE_SPEECH_MODEL_RE.test(model.state) ||
      (model.reasonCode !== undefined && ACTIVE_SPEECH_MODEL_RE.test(model.reasonCode)),
  );
}

/**
 * The local speech engines and whether each is ready. Reads once on project open
 * and polls on `pollMs` while waiting for the live local Worker hello handshake
 * or an active download/install/warmup, then stops once settled so idle sessions
 * do not trigger perpetual background IPC reads.
 */
export function useSpeechModelStatus(
  source: SpeechStatusSource,
  resetKey: unknown,
  pollMs: number = SPEECH_STATUS_POLL_MS,
): readonly SpeechModelStatus[] {
  const [models, setModels] = useState<readonly SpeechModelStatus[]>([]);
  useEffect(() => {
    let active = true;
    let warned = false;
    let latestRequest = 0;
    let latestApplied = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopPolling = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const ensurePolling = () => {
      if (active && timer === undefined) {
        timer = setInterval(read, pollMs);
      }
    };
    const read = (): void => {
      const request = ++latestRequest;
      let pending: ReturnType<SpeechStatusSource['speechStatus']>;
      try {
        pending = source.speechStatus();
      } catch (error) {
        pending = Promise.reject(error);
      }
      void pending.then(
        (result) => {
          // A slow earlier read must not overwrite what a later read already showed.
          if (!active || request < latestApplied) return;
          latestApplied = request;
          if (shouldPollSpeechModelStatus(result.models)) {
            ensurePolling();
          } else {
            stopPolling();
          }
          setModels((previous) =>
            previous.length === result.models.length &&
            previous.every((model, index) => {
              const next = result.models[index];
              return (
                next !== undefined &&
                model.modelId === next.modelId &&
                model.state === next.state &&
                model.reasonCode === next.reasonCode &&
                model.lastObservedState === next.lastObservedState &&
                model.lastObservedAt === next.lastObservedAt
              );
            })
              ? previous
              : result.models,
          );
        },
        (error: unknown) => {
          // Keep what is shown; stop periodic retries once settled or surface once.
          if (!warned) {
            warned = true;
            console.warn('Speech engine status could not be read; retrying.', error);
          }
          stopPolling();
        },
      );
    };
    read();
    return () => {
      active = false;
      stopPolling();
    };
    // The source object is stable for the app's lifetime; only a new project restarts the polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey, pollMs]);
  return models;
}
