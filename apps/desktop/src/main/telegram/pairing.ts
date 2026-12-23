import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { isPositiveTelegramId, TELEGRAM_DEEP_LINK_HOST, type TelegramMessage } from './types.js';

const HTTPS_SCHEME = 'https:';

export const PAIRING_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const PAIRING_START_TOKEN_MAX_LEN = 64;
export const DEFAULT_MAX_FAILED_ATTEMPTS = 5;
export const DEFAULT_LOCKOUT_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_CHALLENGES_PER_WINDOW = 5;
export const DEFAULT_CHALLENGE_WINDOW_MS = 15 * 60 * 1000;

const BOT_USERNAME_PATTERN = /^[A-Za-z0-9_]{3,64}$/;
const START_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface PendingPairingSender {
  readonly chatId: string;
  readonly senderId: string;
  readonly senderLabel: string;
}

export interface ConfirmedPairingRecord {
  readonly chatId: string;
  readonly senderId: string;
  readonly senderLabel: string;
  readonly confirmedAtMs: number;
}

export interface PairingChallengeSnapshot {
  readonly status: 'idle' | 'challenge-active' | 'awaiting-confirmation';
  readonly challengeId?: string;
  readonly confirmationCode?: string;
  readonly expiresAtMs?: number;
  readonly pendingSender?: PendingPairingSender;
}

export type BeginChallengeResult =
  | {
      readonly ok: true;
      readonly challengeId: string;
      readonly startToken: string;
      readonly deepLinkUrl: string;
      readonly confirmationCode: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly ok: false;
      readonly code: 'INVALID_BOT_USERNAME' | 'CHALLENGE_RATE_LIMITED';
      readonly message: string;
    };

export type StartClaimErrorCode =
  | 'NO_ACTIVE_CHALLENGE'
  | 'CHALLENGE_EXPIRED'
  | 'INVALID_SENDER'
  | 'NON_PRIVATE_CHAT'
  | 'TOPIC_NOT_ALLOWED'
  | 'FORWARDED_NOT_ALLOWED'
  | 'INVALID_START_PAYLOAD'
  | 'TOKEN_MISMATCH'
  | 'THROTTLED';

export type HandleStartMessageResult =
  | {
      readonly ok: true;
      readonly challengeId: string;
      readonly confirmationCode: string;
      readonly pendingSender: PendingPairingSender;
    }
  | {
      readonly ok: false;
      readonly code: StartClaimErrorCode;
      readonly message: string;
    };

export type ConfirmPairingResult =
  | {
      readonly ok: true;
      readonly pairing: ConfirmedPairingRecord;
    }
  | {
      readonly ok: false;
      readonly code: 'NO_PENDING_PAIRING' | 'CHALLENGE_EXPIRED' | 'CODE_MISMATCH';
      readonly message: string;
    };

export interface PairingManagerOptions {
  readonly now?: () => number;
  readonly maxFailedAttempts?: number;
  readonly lockoutMs?: number;
  readonly maxChallengesPerWindow?: number;
  readonly challengeWindowMs?: number;
  /** Called whenever a challenge is claimed (`awaiting-confirmation`) or expires asynchronously. */
  readonly onChallengeChange?: (snapshot: PairingChallengeSnapshot) => void;
}

export interface TelegramPairingManager {
  beginChallenge(input: { readonly botUsername: string }): BeginChallengeResult;
  handleStartMessage(message: TelegramMessage): HandleStartMessageResult;
  confirmPairing(challengeId: string, confirmationCode: string): ConfirmPairingResult;
  cancelPending(): void;
  getStateSnapshot(): PairingChallengeSnapshot;
  dispose(): void;
}

interface InternalChallenge {
  readonly challengeId: string;
  /** SHA-256 hex digest of the start token; plaintext token is never retained. */
  verifierHashHex: string | undefined;
  readonly confirmationCode: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  status: 'challenge-active' | 'awaiting-confirmation';
  pendingSender?: PendingPairingSender;
}

interface FailureBucket {
  count: number;
  lockedUntilMs: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqualHex(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex');
  const right = Buffer.from(rightHex, 'hex');
  if (left.byteLength === 0 || left.byteLength !== right.byteLength) return false;
  return timingSafeEqual(left, right);
}

function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.byteLength === 0 || a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function generateConfirmationCode(): string {
  const left = String(randomInt(0, 1000)).padStart(3, '0');
  const right = String(randomInt(0, 1000)).padStart(3, '0');
  return `${left}-${right}`;
}

function sanitizeSenderLabel(firstName?: string): string {
  if (typeof firstName !== 'string') return 'Telegram user';
  const cleaned = firstName
    .replace(/[\r\n\t\0]/g, ' ')
    .trim()
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : 'Telegram user';
}

function isForwardedMessage(message: TelegramMessage): boolean {
  return (
    message.forward_origin !== undefined ||
    message.forward_from !== undefined ||
    message.forward_from_chat !== undefined ||
    message.forward_date !== undefined ||
    message.forward_sender_name !== undefined
  );
}

function isTopicMessage(message: TelegramMessage): boolean {
  return (
    message.message_thread_id !== undefined ||
    message.is_topic_message === true ||
    message.chat.is_forum === true
  );
}

/**
 * Validates that an inbound Telegram message is from a real human in a direct private DM
 * (no bots, no groups/channels, no forum topics, no forwards, canonical matching IDs).
 */
export function validatePrivateHumanMessage(message: TelegramMessage):
  | {
      readonly ok: true;
      readonly chatId: string;
      readonly senderId: string;
      readonly senderLabel: string;
    }
  | {
      readonly ok: false;
      readonly code:
        'NON_PRIVATE_CHAT' | 'TOPIC_NOT_ALLOWED' | 'FORWARDED_NOT_ALLOWED' | 'INVALID_SENDER';
      readonly message: string;
    } {
  if (message.chat.type !== 'private') {
    return {
      ok: false,
      code: 'NON_PRIVATE_CHAT',
      message: 'Only direct private chats are allowed.',
    };
  }
  if (isTopicMessage(message)) {
    return {
      ok: false,
      code: 'TOPIC_NOT_ALLOWED',
      message: 'Topic or forum thread messages are not allowed.',
    };
  }
  if (isForwardedMessage(message)) {
    return {
      ok: false,
      code: 'FORWARDED_NOT_ALLOWED',
      message: 'Forwarded messages are not allowed.',
    };
  }
  if (!message.from || message.from.is_bot) {
    return {
      ok: false,
      code: 'INVALID_SENDER',
      message: 'Bot or anonymous senders are not allowed.',
    };
  }
  if (
    !isPositiveTelegramId(message.chat.id) ||
    !isPositiveTelegramId(message.from.id) ||
    message.chat.id !== message.from.id
  ) {
    return {
      ok: false,
      code: 'INVALID_SENDER',
      message: 'Sender and private chat identifiers must be valid matching decimal IDs.',
    };
  }
  return {
    ok: true,
    chatId: message.chat.id,
    senderId: message.from.id,
    senderLabel: sanitizeSenderLabel(message.from.first_name),
  };
}

export function createPairingManager(options: PairingManagerOptions = {}): TelegramPairingManager {
  const now = options.now ?? (() => Date.now());
  const maxFailedAttempts = options.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS;
  const lockoutMs = options.lockoutMs ?? DEFAULT_LOCKOUT_MS;
  const maxChallengesPerWindow =
    options.maxChallengesPerWindow ?? DEFAULT_MAX_CHALLENGES_PER_WINDOW;
  const challengeWindowMs = options.challengeWindowMs ?? DEFAULT_CHALLENGE_WINDOW_MS;

  let activeChallenge: InternalChallenge | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const challengeTimestamps: number[] = [];
  const senderFailures = new Map<string, FailureBucket>();
  let globalFailures: FailureBucket = { count: 0, lockedUntilMs: 0 };

  function clearExpiryTimer(): void {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  }

  function snapshotCurrentChallenge(): PairingChallengeSnapshot {
    if (activeChallenge === undefined) {
      return { status: 'idle' };
    }
    return {
      status: activeChallenge.status,
      challengeId: activeChallenge.challengeId,
      confirmationCode: activeChallenge.confirmationCode,
      expiresAtMs: activeChallenge.expiresAtMs,
      ...(activeChallenge.pendingSender !== undefined
        ? { pendingSender: activeChallenge.pendingSender }
        : {}),
    };
  }

  function scheduleExpiryTimer(challengeId: string, delayMs: number): void {
    clearExpiryTimer();
    const timer = setTimeout(
      () => {
        if (expiryTimer === timer) {
          expiryTimer = undefined;
        }
        if (activeChallenge !== undefined && activeChallenge.challengeId === challengeId) {
          const currentMs = now();
          if (currentMs > activeChallenge.expiresAtMs) {
            activeChallenge = undefined;
            options.onChallengeChange?.({ status: 'idle' });
          } else {
            // Reschedule if using a synthetic clock that hasn't crossed expiresAtMs yet.
            scheduleExpiryTimer(
              challengeId,
              Math.max(1, activeChallenge.expiresAtMs - currentMs + 1),
            );
          }
        }
      },
      Math.max(1, delayMs),
    );
    timer.unref?.();
    expiryTimer = timer;
  }

  function pruneExpiredChallenge(currentMs: number): boolean {
    if (activeChallenge !== undefined && currentMs > activeChallenge.expiresAtMs) {
      clearExpiryTimer();
      activeChallenge = undefined;
      return true;
    }
    return false;
  }

  function isThrottled(senderKey: string, currentMs: number): boolean {
    if (globalFailures.lockedUntilMs > currentMs) return true;
    const bucket = senderFailures.get(senderKey);
    if (bucket !== undefined && bucket.lockedUntilMs > currentMs) return true;
    return false;
  }

  function recordFailure(senderKey: string, currentMs: number): void {
    const existing = senderFailures.get(senderKey) ?? { count: 0, lockedUntilMs: 0 };
    if (existing.lockedUntilMs > 0 && existing.lockedUntilMs <= currentMs) {
      existing.count = 0;
      existing.lockedUntilMs = 0;
    }
    existing.count += 1;
    if (existing.count >= maxFailedAttempts) {
      existing.lockedUntilMs = currentMs + lockoutMs;
    }
    senderFailures.set(senderKey, existing);

    if (globalFailures.lockedUntilMs > 0 && globalFailures.lockedUntilMs <= currentMs) {
      globalFailures = { count: 0, lockedUntilMs: 0 };
    }
    globalFailures.count += 1;
    if (globalFailures.count >= maxFailedAttempts * 3) {
      globalFailures.lockedUntilMs = currentMs + lockoutMs;
    }
  }

  return {
    beginChallenge({ botUsername }): BeginChallengeResult {
      const cleanedUsername = botUsername.trim().replace(/^@/, '');
      if (!BOT_USERNAME_PATTERN.test(cleanedUsername)) {
        return {
          ok: false,
          code: 'INVALID_BOT_USERNAME',
          message: 'Bot username is invalid for deep-link pairing.',
        };
      }
      const currentMs = now();
      while (
        challengeTimestamps.length > 0 &&
        currentMs - challengeTimestamps[0]! >= challengeWindowMs
      ) {
        challengeTimestamps.shift();
      }
      if (challengeTimestamps.length >= maxChallengesPerWindow) {
        return {
          ok: false,
          code: 'CHALLENGE_RATE_LIMITED',
          message: 'Too many pairing links requested recently. Wait a few minutes and try again.',
        };
      }
      challengeTimestamps.push(currentMs);

      const challengeId = `pair_${randomBytes(12).toString('base64url')}`;
      // 24 random bytes -> 32 base64url chars (well within Telegram's 64-char deep-link limit).
      const startToken = randomBytes(24).toString('base64url');
      const confirmationCode = generateConfirmationCode();
      const expiresAtMs = currentMs + PAIRING_CHALLENGE_TTL_MS;

      // Replace any previous outstanding challenge (cap = 1 active challenge).
      activeChallenge = {
        challengeId,
        verifierHashHex: sha256Hex(startToken),
        confirmationCode,
        createdAtMs: currentMs,
        expiresAtMs,
        status: 'challenge-active',
      };
      scheduleExpiryTimer(challengeId, PAIRING_CHALLENGE_TTL_MS + 1);

      const deepLinkUrl = `${HTTPS_SCHEME}//${TELEGRAM_DEEP_LINK_HOST}/${cleanedUsername}?start=${startToken}`;
      return {
        ok: true,
        challengeId,
        startToken,
        deepLinkUrl,
        confirmationCode,
        expiresAtMs,
      };
    },

    handleStartMessage(message: TelegramMessage): HandleStartMessageResult {
      const senderCheck = validatePrivateHumanMessage(message);
      if (!senderCheck.ok) {
        return senderCheck;
      }
      const currentMs = now();
      if (isThrottled(senderCheck.senderId, currentMs)) {
        return {
          ok: false,
          code: 'THROTTLED',
          message: 'Too many failed pairing attempts. Try again later.',
        };
      }

      const rawText = (message.text ?? '').trim();
      const match = /^\/start(?:\s+(\S+))?$/.exec(rawText);
      const tokenCandidate = match?.[1];
      if (!tokenCandidate || !START_TOKEN_PATTERN.test(tokenCandidate)) {
        recordFailure(senderCheck.senderId, currentMs);
        return {
          ok: false,
          code: 'INVALID_START_PAYLOAD',
          message: 'A valid pairing link from desktop is required.',
        };
      }

      if (activeChallenge === undefined) {
        recordFailure(senderCheck.senderId, currentMs);
        return {
          ok: false,
          code: 'NO_ACTIVE_CHALLENGE',
          message: 'No active pairing challenge is open on desktop.',
        };
      }

      if (currentMs > activeChallenge.expiresAtMs) {
        clearExpiryTimer();
        activeChallenge = undefined;
        options.onChallengeChange?.({ status: 'idle' });
        return {
          ok: false,
          code: 'CHALLENGE_EXPIRED',
          message: 'This pairing link has expired. Create a new link on desktop.',
        };
      }

      if (
        activeChallenge.status !== 'challenge-active' ||
        activeChallenge.verifierHashHex === undefined
      ) {
        recordFailure(senderCheck.senderId, currentMs);
        return {
          ok: false,
          code: 'NO_ACTIVE_CHALLENGE',
          message: 'This pairing link has already been used.',
        };
      }

      const candidateHash = sha256Hex(tokenCandidate);
      if (!safeEqualHex(activeChallenge.verifierHashHex, candidateHash)) {
        recordFailure(senderCheck.senderId, currentMs);
        return {
          ok: false,
          code: 'TOKEN_MISMATCH',
          message: 'Pairing link is invalid or no longer active.',
        };
      }

      // Single-use: wipe verifier immediately on first valid claim!
      activeChallenge.verifierHashHex = undefined;
      activeChallenge.status = 'awaiting-confirmation';
      activeChallenge.pendingSender = {
        chatId: senderCheck.chatId,
        senderId: senderCheck.senderId,
        senderLabel: senderCheck.senderLabel,
      };
      senderFailures.delete(senderCheck.senderId);
      options.onChallengeChange?.(snapshotCurrentChallenge());

      return {
        ok: true,
        challengeId: activeChallenge.challengeId,
        confirmationCode: activeChallenge.confirmationCode,
        pendingSender: activeChallenge.pendingSender,
      };
    },

    confirmPairing(challengeId: string, confirmationCode: string): ConfirmPairingResult {
      const currentMs = now();
      if (activeChallenge === undefined || activeChallenge.challengeId !== challengeId) {
        return {
          ok: false,
          code: 'NO_PENDING_PAIRING',
          message: 'No matching pairing request is awaiting confirmation.',
        };
      }
      if (currentMs > activeChallenge.expiresAtMs) {
        clearExpiryTimer();
        activeChallenge = undefined;
        options.onChallengeChange?.({ status: 'idle' });
        return {
          ok: false,
          code: 'CHALLENGE_EXPIRED',
          message: 'Pairing confirmation window expired. Start pairing again.',
        };
      }
      if (
        activeChallenge.status !== 'awaiting-confirmation' ||
        activeChallenge.pendingSender === undefined
      ) {
        return {
          ok: false,
          code: 'NO_PENDING_PAIRING',
          message: 'Waiting for Telegram Start confirmation before desktop approval.',
        };
      }
      if (!safeEqualText(activeChallenge.confirmationCode, confirmationCode.trim())) {
        return {
          ok: false,
          code: 'CODE_MISMATCH',
          message: 'Confirmation code does not match.',
        };
      }
      const pending = activeChallenge.pendingSender;
      clearExpiryTimer();
      activeChallenge = undefined;
      return {
        ok: true,
        pairing: {
          chatId: pending.chatId,
          senderId: pending.senderId,
          senderLabel: pending.senderLabel,
          confirmedAtMs: currentMs,
        },
      };
    },

    cancelPending(): void {
      clearExpiryTimer();
      activeChallenge = undefined;
    },

    getStateSnapshot(): PairingChallengeSnapshot {
      pruneExpiredChallenge(now());
      return snapshotCurrentChallenge();
    },

    dispose(): void {
      clearExpiryTimer();
      activeChallenge = undefined;
    },
  };
}
