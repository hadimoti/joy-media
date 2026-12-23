import { describe, expect, it } from 'vitest';
import {
  createPairingManager,
  PAIRING_CHALLENGE_TTL_MS,
  PAIRING_START_TOKEN_MAX_LEN,
} from './pairing.js';
import type { TelegramMessage } from './types.js';

function makePrivateStartMessage(
  text: string,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  return {
    message_id: 1,
    date: 1734740000,
    chat: { id: '99887766', type: 'private' },
    from: { id: '99887766', is_bot: false, first_name: 'Filmmaker' },
    text,
    ...overrides,
  };
}

describe('TelegramPairingManager', () => {
  it('generates a <=64-char single-use 5-minute deep-link start challenge and stores only a hashed verifier', () => {
    const nowMs = 1_700_000_000_000;
    const manager = createPairingManager({ now: () => nowMs });

    const created = manager.beginChallenge({ botUsername: 'joy_test_bot' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.startToken.length).toBeGreaterThanOrEqual(24);
    expect(created.startToken.length).toBeLessThanOrEqual(PAIRING_START_TOKEN_MAX_LEN);
    expect(created.startToken).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(created.deepLinkUrl).toBe(`https://t.me/joy_test_bot?start=${created.startToken}`);
    expect(created.expiresAtMs).toBe(nowMs + PAIRING_CHALLENGE_TTL_MS);

    // Internal/public inspection must NEVER contain the plaintext start token
    const snapshot = manager.getStateSnapshot();
    expect(JSON.stringify(snapshot)).not.toContain(created.startToken);
    expect(snapshot.status).toBe('challenge-active');
    expect(snapshot.confirmationCode).toMatch(/^\d{3}-\d{3}$/);
  });

  it('requires desktop confirmation after a valid private /start and rejects replay', () => {
    const nowMs = 1_700_000_000_000;
    const manager = createPairingManager({ now: () => nowMs });
    const created = manager.beginChallenge({ botUsername: 'joy_test_bot' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Step 1: Valid human private /start binds pending sender & consumes start token
    const claim = manager.handleStartMessage(
      makePrivateStartMessage(`/start ${created.startToken}`),
    );
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.confirmationCode).toBe(created.confirmationCode);
    expect(claim.pendingSender).toEqual({
      chatId: '99887766',
      senderId: '99887766',
      senderLabel: 'Filmmaker',
    });

    // Not confirmed yet — zero pairing without desktop confirmation!
    expect(manager.getStateSnapshot().status).toBe('awaiting-confirmation');

    // Replay of the exact same /start token must fail
    const replay = manager.handleStartMessage(
      makePrivateStartMessage(`/start ${created.startToken}`, {
        chat: { id: '11223344', type: 'private' },
        from: { id: '11223344', is_bot: false, first_name: 'Stranger' },
      }),
    );
    expect(replay.ok).toBe(false);

    // Wrong confirmation code on desktop fails
    const badConfirm = manager.confirmPairing(created.challengeId, '000-000');
    expect(badConfirm.ok).toBe(false);

    // Exact confirmation code on desktop succeeds
    const confirmed = manager.confirmPairing(created.challengeId, created.confirmationCode);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.pairing).toMatchObject({
      chatId: '99887766',
      senderId: '99887766',
      senderLabel: 'Filmmaker',
    });
  });

  it('rejects expired start tokens after 5 minutes', () => {
    let nowMs = 1_700_000_000_000;
    const manager = createPairingManager({ now: () => nowMs });
    const created = manager.beginChallenge({ botUsername: 'joy_test_bot' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    nowMs += PAIRING_CHALLENGE_TTL_MS + 1;
    const claim = manager.handleStartMessage(
      makePrivateStartMessage(`/start ${created.startToken}`),
    );
    expect(claim.ok).toBe(false);
    if (!claim.ok) {
      expect(claim.code).toBe('CHALLENGE_EXPIRED');
    }
  });

  it('rejects bots, groups, supergroups, topics, forwards, and non-matching chat/sender IDs', () => {
    const manager = createPairingManager({ now: () => 1_700_000_000_000 });
    const created = manager.beginChallenge({ botUsername: 'joy_test_bot' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const cmd = `/start ${created.startToken}`;

    // Bot sender
    expect(
      manager.handleStartMessage(
        makePrivateStartMessage(cmd, {
          from: { id: '99887766', is_bot: true, first_name: 'OtherBot' },
        }),
      ),
    ).toMatchObject({ ok: false, code: 'INVALID_SENDER' });

    // Group chat
    expect(
      manager.handleStartMessage(
        makePrivateStartMessage(cmd, {
          chat: { id: '-100998877', type: 'group' },
        }),
      ),
    ).toMatchObject({ ok: false, code: 'NON_PRIVATE_CHAT' });

    // Topic message
    expect(
      manager.handleStartMessage(
        makePrivateStartMessage(cmd, {
          message_thread_id: 42,
          is_topic_message: true,
        }),
      ),
    ).toMatchObject({ ok: false, code: 'TOPIC_NOT_ALLOWED' });

    // Forwarded message
    expect(
      manager.handleStartMessage(
        makePrivateStartMessage(cmd, {
          forward_date: 1734739000,
        }),
      ),
    ).toMatchObject({ ok: false, code: 'FORWARDED_NOT_ALLOWED' });

    // Mismatched chatId vs senderId in private DM
    expect(
      manager.handleStartMessage(
        makePrivateStartMessage(cmd, {
          chat: { id: '11111', type: 'private' },
          from: { id: '22222', is_bot: false, first_name: 'Spoof' },
        }),
      ),
    ).toMatchObject({ ok: false, code: 'INVALID_SENDER' });

    // Challenge must still be intact for the real human after invalid sender rejections
    expect(manager.handleStartMessage(makePrivateStartMessage(cmd)).ok).toBe(true);
  });

  it('throttles brute-force invalid start tokens and caps challenge generation rate', () => {
    let nowMs = 1_700_000_000_000;
    const manager = createPairingManager({
      now: () => nowMs,
      maxFailedAttempts: 3,
      maxChallengesPerWindow: 2,
    });

    const c1 = manager.beginChallenge({ botUsername: 'joy_test_bot' });
    expect(c1.ok).toBe(true);

    // 3 invalid guesses trigger throttle
    for (let i = 0; i < 3; i += 1) {
      const attempt = manager.handleStartMessage(makePrivateStartMessage(`/start wrong_${i}`));
      expect(attempt.ok).toBe(false);
    }

    // Even the real token is throttled for that sender during lockout
    if (c1.ok) {
      const blocked = manager.handleStartMessage(
        makePrivateStartMessage(`/start ${c1.startToken}`),
      );
      expect(blocked).toMatchObject({ ok: false, code: 'THROTTLED' });
    }

    // Challenge cap: second succeeds, third is throttled in the same window
    expect(manager.beginChallenge({ botUsername: 'joy_test_bot' }).ok).toBe(true);
    expect(manager.beginChallenge({ botUsername: 'joy_test_bot' })).toMatchObject({
      ok: false,
      code: 'CHALLENGE_RATE_LIMITED',
    });

    // After cooldown window passes, challenge creation works again
    nowMs += 16 * 60 * 1000;
    expect(manager.beginChallenge({ botUsername: 'joy_test_bot' }).ok).toBe(true);
  });

  it('invalidates active challenge and pending confirmation on cancel/reset', () => {
    const manager = createPairingManager({ now: () => 1_700_000_000_000 });
    const created = manager.beginChallenge({ botUsername: 'joy_test_bot' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    manager.cancelPending();
    expect(manager.getStateSnapshot().status).toBe('idle');
    expect(
      manager.handleStartMessage(makePrivateStartMessage(`/start ${created.startToken}`)),
    ).toMatchObject({ ok: false, code: 'NO_ACTIVE_CHALLENGE' });
  });
});
