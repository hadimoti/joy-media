import { createHash } from 'node:crypto';

/**
 * Provider state that a tool call must carry back on its next request: the `extra_content` a Chat Completions
 * provider attaches to a function call (Gemini 3 puts a thought signature there), and the Claude content of the turn
 * a tool use came in. The provider sends it with the reply. The broker keeps it here and sends it back only with the
 * same call, in the same conversation: an entry is found by profile, call id, the history the request that produced
 * the reply carried (see historyDigests) and the call itself (see callFingerprint). It is never part of a reply, so the
 * Worker and the editor never see it. It is kept in memory only.
 */

/** How long a call's state is kept. A tool loop finishes well inside this. */
export const CONTINUATION_LIFETIME_MS = 60 * 60 * 1000;
/** The most calls kept at once. The oldest is dropped first. */
export const CONTINUATION_MAX_ENTRIES = 512;
/** The most state kept at once, in serialized bytes. The oldest is dropped first. */
export const CONTINUATION_MAX_RETAINED_BYTES = 32 * 1024 * 1024;

const LIFETIME_MS = CONTINUATION_LIFETIME_MS;
const MAX_ENTRIES = CONTINUATION_MAX_ENTRIES;
const MAX_RETAINED_BYTES = CONTINUATION_MAX_RETAINED_BYTES;

/** Explicit reason why private continuation is unavailable (`6A-07`). */
export type ContinuationInvalidationReason =
  | 'expired'
  | 'evicted'
  | 'account-replaced'
  | 'restarted'
  | 'missing';

export type ContinuationRecallOutcome =
  | {
      readonly found: true;
      readonly state: RetainedState;
    }
  | {
      readonly found: false;
      readonly reason: ContinuationInvalidationReason;
      readonly recoveryAction: 'start-clean-public-continuation';
    };

/** Where a call's state is kept: the profile it was sent to, its id, the history before it, and the call itself. */
export interface CallScope {
  readonly profileId: string;
  readonly callId: string;
  /** The digest of the messages before the call (see historyDigests). */
  readonly history: string;
  /** The call as the provider wrote it (see callFingerprint). */
  readonly call: string;
  /** Credential/account generation binding: switching accounts or replacing credentials invalidates cached continuation. */
  readonly credentialGeneration?: string | undefined;
  /** Optional state namespace so per-call extra_content and turn reasoning_content never collide. */
  readonly kind?: 'extra_content' | 'reasoning_content' | 'anthropic_turn' | undefined;
}

interface Entry {
  readonly profileId: string;
  readonly credentialGeneration: string;
  readonly value: unknown;
  readonly storedAt: number;
  /** The bytes the value takes when it is sent back. */
  readonly bytes: number;
  /** The bytes the entry holds: its value and its key. Both count toward the budget. */
  readonly retained: number;
}

/** The state a call was given, with its size in bytes as it is sent back. */
export interface RetainedState {
  readonly value: unknown;
  readonly bytes: number;
}

const MAX_INVALIDATION_TOMBSTONES = 1024;

export class ContinuationState {
  readonly #entries = new Map<string, Entry>();
  readonly #invalidated = new Map<string, ContinuationInvalidationReason>();
  readonly #accountGenerations = new Map<string, string>();
  readonly #now: () => number;
  #retainedBytes = 0;
  #restarted = false;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Keeps the state of a call. A later reply with the same call in the same conversation replaces it. */
  remember(scope: CallScope, value: unknown): void {
    if (value === undefined) return;
    const gen = scope.credentialGeneration ?? '';
    const priorGen = this.#accountGenerations.get(scope.profileId);
    if (priorGen !== undefined && priorGen !== gen) {
      this.invalidateAccount(scope.profileId, priorGen);
    }
    this.#accountGenerations.set(scope.profileId, gen);
    this.#restarted = false;

    const key = keyOf(scope);
    this.#invalidated.delete(key);
    this.#drop(key);
    const bytes = Buffer.byteLength(JSON.stringify(value));
    const retained = bytes + Buffer.byteLength(key);
    this.#entries.set(key, {
      profileId: scope.profileId,
      credentialGeneration: gen,
      value,
      storedAt: this.#now(),
      bytes,
      retained,
    });
    this.#retainedBytes += retained;
    this.#expire();
    while (this.#entries.size > MAX_ENTRIES || this.#retainedBytes > MAX_RETAINED_BYTES) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#drop(oldest.value, 'evicted');
    }
  }

  /** The state kept for this call in this conversation, or undefined when none is kept. */
  recall(scope: CallScope): RetainedState | undefined {
    const outcome = this.recallWithStatus(scope);
    return outcome.found ? outcome.state : undefined;
  }

  /**
   * Recalls private continuation with explicit invalidation reason so callers
   * recover cleanly from verified public state without replaying side effects (`6A-07`).
   */
  recallWithStatus(scope: CallScope): ContinuationRecallOutcome {
    this.#expire();
    const key = keyOf(scope);
    const entry = this.#entries.get(key);
    if (entry !== undefined) {
      return { found: true, state: { value: entry.value, bytes: entry.bytes } };
    }
    const recordedReason = this.#invalidated.get(key);
    if (recordedReason !== undefined) {
      return {
        found: false,
        reason: recordedReason,
        recoveryAction: 'start-clean-public-continuation',
      };
    }
    const gen = scope.credentialGeneration ?? '';
    const knownGen = this.#accountGenerations.get(scope.profileId);
    if (knownGen !== undefined && knownGen !== gen) {
      return {
        found: false,
        reason: 'account-replaced',
        recoveryAction: 'start-clean-public-continuation',
      };
    }
    if (this.#restarted) {
      return {
        found: false,
        reason: 'restarted',
        recoveryAction: 'start-clean-public-continuation',
      };
    }
    return {
      found: false,
      reason: 'missing',
      recoveryAction: 'start-clean-public-continuation',
    };
  }

  /** Explicitly invalidates every retained entry for an account/profile on replacement or sign-out (`6A-07`). */
  invalidateAccount(profileId: string, onlyGeneration?: string): number {
    let removed = 0;
    for (const [key, entry] of [...this.#entries.entries()]) {
      if (entry.profileId !== profileId) continue;
      if (onlyGeneration !== undefined && entry.credentialGeneration !== onlyGeneration) continue;
      this.#drop(key, 'account-replaced');
      removed += 1;
    }
    return removed;
  }

  /** Explicit in-memory reset on broker/process restart (`6A-07`). */
  resetOnRestart(): void {
    for (const key of [...this.#entries.keys()]) {
      this.#drop(key, 'restarted');
    }
    this.#accountGenerations.clear();
    this.#restarted = true;
  }

  /** Bounded in-memory telemetry (never exposes private continuation payloads). */
  stats(): {
    readonly inMemoryOnly: true;
    readonly entryCount: number;
    readonly retainedBytes: number;
    readonly maxEntries: number;
    readonly maxRetainedBytes: number;
    readonly lifetimeMs: number;
  } {
    this.#expire();
    return Object.freeze({
      inMemoryOnly: true as const,
      entryCount: this.#entries.size,
      retainedBytes: this.#retainedBytes,
      maxEntries: MAX_ENTRIES,
      maxRetainedBytes: MAX_RETAINED_BYTES,
      lifetimeMs: LIFETIME_MS,
    });
  }

  #drop(key: string, reason?: ContinuationInvalidationReason): void {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    this.#retainedBytes -= entry.retained;
    this.#entries.delete(key);
    if (reason !== undefined) {
      this.#invalidated.delete(key);
      this.#invalidated.set(key, reason);
      while (this.#invalidated.size > MAX_INVALIDATION_TOMBSTONES) {
        const oldest = this.#invalidated.keys().next();
        if (oldest.done) break;
        this.#invalidated.delete(oldest.value);
      }
    }
  }

  /** Entries are kept in the order they were stored, so the expired ones are at the front. */
  #expire(): void {
    const cutoff = this.#now() - LIFETIME_MS;
    for (const [key, entry] of this.#entries) {
      if (entry.storedAt >= cutoff) break;
      this.#drop(key, 'expired');
    }
  }
}

/**
 * The digest of each prefix of a conversation: entry `n` is the digest of its first `n` messages. A reply's state is
 * kept under the digest of the messages its request carried, and sent back only where a later request has those same
 * messages before the call. Two conversations never share state, and a probe never shares it with a chat.
 */
export function historyDigests(messages: readonly unknown[]): readonly string[] {
  const running = createHash('sha256');
  const digests = [running.copy().digest('hex')];
  for (const message of messages) {
    // A newline ends each message: JSON never writes one raw, so the boundary is unambiguous.
    running.update(`${JSON.stringify(message)}\n`);
    digests.push(running.copy().digest('hex'));
  }
  return digests;
}

/**
 * The call as the provider wrote it, as a fixed-size digest of its tool name and its arguments text. A call with other
 * arguments is another call, so it never receives this state, even when a second run writes the same id. The digest
 * keeps every key the same size, however large the arguments are.
 */
export function callFingerprint(name: string, argumentsText: string): string {
  return createHash('sha256')
    .update(JSON.stringify([name, argumentsText]))
    .digest('hex');
}

export interface PublicContinuationRecoveryNotice {
  readonly invalidatedReason: ContinuationInvalidationReason;
  readonly recoveryState: 'recovered-from-public-state';
  readonly preservedReceiptIds: readonly string[];
  readonly replayedSideEffects: 0;
  readonly containsPrivateContinuation: false;
  readonly notice: string;
}

/**
 * Builds a sanitized, log/UI-safe recovery notice when private continuation is
 * unavailable due to expiry, eviction, account replacement, or restart (`6A-07`).
 * Never includes private provider signatures, thinking blocks, or credentials,
 * and never replays previously committed edits.
 */
export function buildPublicContinuationRecoveryNotice(input: {
  readonly outcome: Extract<ContinuationRecallOutcome, { readonly found: false }>;
  readonly preservedReceiptIds: readonly string[];
}): PublicContinuationRecoveryNotice {
  const receiptIds = Object.freeze(
    [...new Set(input.preservedReceiptIds.map((id) => id.trim()).filter(Boolean))],
  );
  const reasonLabel =
    input.outcome.reason === 'account-replaced'
      ? 'Account or credentials changed'
      : input.outcome.reason === 'expired'
        ? 'Provider continuation expired'
        : input.outcome.reason === 'evicted'
          ? 'Provider continuation cache rotated'
          : input.outcome.reason === 'restarted'
            ? 'Session resumed after restart'
            : 'Starting fresh continuation';
  return Object.freeze({
    invalidatedReason: input.outcome.reason,
    recoveryState: 'recovered-from-public-state' as const,
    preservedReceiptIds: receiptIds,
    replayedSideEffects: 0 as const,
    containsPrivateContinuation: false as const,
    notice:
      receiptIds.length > 0
        ? `${reasonLabel}. Continuing from verified public state (${receiptIds.length} saved edit receipt${receiptIds.length === 1 ? '' : 's'} preserved; no edits replayed).`
        : `${reasonLabel}. Continuing cleanly from verified public state.`,
  });
}

function keyOf(scope: CallScope): string {
  return [
    scope.profileId,
    scope.callId,
    scope.history,
    scope.call,
    scope.credentialGeneration ?? '',
    scope.kind ?? '',
  ].join('\u0000');
}
