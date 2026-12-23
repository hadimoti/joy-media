import { describe, expect, it } from 'vitest';
import {
  CHANNEL_CONTRACT_VERSION,
  isPositiveTelegramId,
  isValidBotTokenFormat,
  isValidChannelOutcome,
  isValidChannelRequest,
  normalizeTelegramNumericId,
  stripTelegramSecrets,
  telegramSecretHandleForProfile,
} from './types.js';

describe('Telegram channel contract validators and secret stripping', () => {
  it('validates canonical positive decimal Telegram IDs and rejects malformed/negative values', () => {
    expect(isPositiveTelegramId('123456789')).toBe(true);
    expect(isPositiveTelegramId('9007199254740993')).toBe(true);
    expect(isPositiveTelegramId('0')).toBe(false);
    expect(isPositiveTelegramId('01234')).toBe(false);
    expect(isPositiveTelegramId('-100123456')).toBe(false);
    expect(isPositiveTelegramId('123 456')).toBe(false);
    expect(isPositiveTelegramId(123456)).toBe(false);
    expect(normalizeTelegramNumericId(123456)).toBe('123456');
    expect(normalizeTelegramNumericId(-100999)).toBe('-100999');
    expect(normalizeTelegramNumericId(Number.NaN)).toBeUndefined();
  });

  it('validates BotFather token format and profile secret handle isolation', () => {
    expect(isValidBotTokenFormat('123456789:AAFakeTokenValue_0123456789abcdefXYZ')).toBe(true);
    expect(isValidBotTokenFormat('short:abc')).toBe(false);
    expect(isValidBotTokenFormat('not-a-token')).toBe(false);
    expect(telegramSecretHandleForProfile('default')).toBe('joy.telegram.bot.default');
    expect(() => telegramSecretHandleForProfile('../escape')).toThrow();
  });

  it('validates closed ChannelRequest v1 shapes and rejects unknown fields or invalid intents', () => {
    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-1',
        editorGeneration: 1,
        grantGeneration: 1,
        intent: { kind: 'list' },
      }),
    ).toBe(true);

    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-2',
        editorGeneration: 2,
        grantGeneration: 1,
        intent: { kind: 'stop', bindingId: 'bind-1', runId: 'run-1', epoch: 3 },
      }),
    ).toBe(true);

    // Extra recipient field must be rejected!
    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-3',
        editorGeneration: 1,
        grantGeneration: 1,
        intent: { kind: 'list' },
        chatId: '999',
      }),
    ).toBe(false);

    // Unknown intent kind rejected
    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-4',
        editorGeneration: 1,
        grantGeneration: 1,
        intent: { kind: 'apply-edit' },
      }),
    ).toBe(false);

    // rename-rollback requires a non-empty rollbackToken (1..128 chars)
    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-rb-ok',
        editorGeneration: 1,
        grantGeneration: 1,
        intent: {
          kind: 'control',
          bindingId: 'bind-1',
          action: 'rename-rollback',
          previousValue: 'Prior Title',
          expectedValue: 'Attempted Title',
          rollbackToken: 'ren-tok-1',
        },
      }),
    ).toBe(true);

    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-rb-missing',
        editorGeneration: 1,
        grantGeneration: 1,
        intent: {
          kind: 'control',
          bindingId: 'bind-1',
          action: 'rename-rollback',
          previousValue: 'Prior Title',
          expectedValue: 'Attempted Title',
        },
      }),
    ).toBe(false);

    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-rb-empty',
        editorGeneration: 1,
        grantGeneration: 1,
        intent: {
          kind: 'control',
          bindingId: 'bind-1',
          action: 'rename-rollback',
          rollbackToken: '',
        },
      }),
    ).toBe(false);

    expect(
      isValidChannelRequest({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-rb-too-long',
        editorGeneration: 1,
        grantGeneration: 1,
        intent: {
          kind: 'control',
          bindingId: 'bind-1',
          action: 'rename-rollback',
          rollbackToken: 't'.repeat(129),
        },
      }),
    ).toBe(false);
  });

  it('validates closed ChannelOutcome v1 shapes and rejects invalid refusal codes or extra fields', () => {
    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-1',
        editorGeneration: 1,
        kind: 'selected',
        bindingId: 'bind-1',
        grantId: 'grant-1',
        alias: 'Rough cut',
        modelLabel: 'GPT-4o mini',
      }),
    ).toBe(true);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-2',
        editorGeneration: 1,
        kind: 'refused',
        code: 'DESKTOP_BUSY',
        message: 'Busy',
      }),
    ).toBe(true);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-3',
        editorGeneration: 1,
        kind: 'refused',
        code: 'ARBITRARY_CODE',
        message: 'No',
      }),
    ).toBe(false);

    // Editor must NEVER be able to smuggle a recipient field in an outcome
    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-4',
        editorGeneration: 1,
        kind: 'detached',
        bindingId: 'bind-1',
        chatId: '12345',
      }),
    ).toBe(false);

    // Priority 2: ACP routeKind + continuationMode accepted on session-list and selected, unknown keys rejected
    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-acp-list',
        editorGeneration: 1,
        kind: 'session-list',
        sessions: [
          {
            grantId: 'grant-acp-1',
            alias: 'Color Pass',
            modelLabel: 'Qwen Code · Qwen3.8-Flash',
            routeKind: 'acp',
            continuationMode: 'exact',
          },
          {
            grantId: 'grant-acp-2',
            alias: 'Story Notes',
            modelLabel: 'Claude Code · Default',
            routeKind: 'acp',
            continuationMode: 'history',
          },
        ],
      }),
    ).toBe(true);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-acp-select',
        editorGeneration: 1,
        kind: 'selected',
        bindingId: 'bind-acp-1',
        grantId: 'grant-acp-1',
        alias: 'Color Pass',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        routeKind: 'acp',
        continuationMode: 'exact',
      }),
    ).toBe(true);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-acp-bad-mode',
        editorGeneration: 1,
        kind: 'selected',
        bindingId: 'bind-acp-1',
        grantId: 'grant-acp-1',
        alias: 'Color Pass',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        routeKind: 'acp',
        continuationMode: 'raw-shell',
      }),
    ).toBe(false);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-acp-extra-key',
        editorGeneration: 1,
        kind: 'selected',
        bindingId: 'bind-acp-1',
        grantId: 'grant-acp-1',
        alias: 'Color Pass',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        routeKind: 'acp',
        continuationMode: 'exact',
        upstreamSessionId: 'secret-upstream-123',
      }),
    ).toBe(false);
  });

  it('strips raw and URL-encoded bot tokens and Telegram API URLs from diagnostics', () => {
    const token = '123456789:AAFakeTokenValue_0123456789abcdefXYZ';
    const encoded = encodeURIComponent(token);
    const input = `GET https://api.telegram.org/bot${token}/getUpdates failed (enc=${encoded})`;
    const scrubbed = stripTelegramSecrets(input, [token]);
    expect(scrubbed).not.toContain(token);
    expect(scrubbed).not.toContain(encoded);
    expect(scrubbed).not.toContain('api.telegram.org');
    expect(scrubbed).not.toContain('AAFakeTokenValue');
  });

  it('validates bounded single-line trusted hostSummary on refused INTERNAL_ERROR outcomes and rejects untrusted/secret/path/multiline payloads', () => {
    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-host-ok-1',
        editorGeneration: 1,
        kind: 'refused',
        code: 'INTERNAL_ERROR',
        message: 'Unable to complete this turn right now.',
        hostSummary:
          'Partial edit: modified x.js; failed y.js (patch_file failed: STALE_FILE; not modified). Targeted check passed: `node --test green.test.js` (exit 0).',
      }),
    ).toBe(true);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-host-ok-2',
        editorGeneration: 1,
        kind: 'refused',
        code: 'INTERNAL_ERROR',
        message: 'Unable to complete this turn right now.',
        hostSummary:
          'No workspace files were modified. Unresolved failing check(s): `node --test` (full, cwd=., exited 1).',
      }),
    ).toBe(true);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-host-ok-3',
        editorGeneration: 1,
        kind: 'refused',
        code: 'INTERNAL_ERROR',
        message: 'Unable to complete this turn right now.',
        hostSummary:
          'Targeted verification passed: `node --test green.test.js` (exit 0, 1/1 passed; full suite not run). Updated x.js.',
      }),
    ).toBe(true);

    expect(
      isValidChannelOutcome({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: 'req-host-ok-4',
        editorGeneration: 1,
        kind: 'refused',
        code: 'INTERNAL_ERROR',
        message: 'Unable to complete this turn right now.',
        hostSummary:
          'Verification passed with skips: `node --test` (exit 0, 1 passed, 1 skipped, 0 failed). Updated x.js.',
      }),
    ).toBe(true);

    // Rejects arbitrary error text, model text, multiline, absolute paths, secrets, stack frames, or non-INTERNAL_ERROR code
    for (const badOutcome of [
      { code: 'INTERNAL_ERROR', hostSummary: 'TypeError: raw crash' },
      { code: 'INTERNAL_ERROR', hostSummary: 'All tests passed.' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: line1\nline2' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: modified D:\\Users\\example\\x.js' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: modified D:/Users/example/secret.txt' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: modified /opt/secret/key' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: modified /private/etc/passwd' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: modified /root/.ssh/id_rsa' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: file:///etc/passwd' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: -----BEGIN RSA PRIVATE KEY-----' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: <thinking>internal</thinking>' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: api.telegram.org' },
      { code: 'INTERNAL_ERROR', hostSummary: 'Partial edit: tab\tchar' },
      {
        code: 'INTERNAL_ERROR',
        hostSummary: 'Partial edit: token 123456789:AAFakeTokenValue_0123456789abcdefXYZ',
      },
      { code: 'INTERNAL_ERROR', hostSummary: 'Verification failed at runLoop (coding-loop.ts:1)' },
      { code: 'INTERNAL_ERROR', hostSummary: `Partial edit: ${'x'.repeat(400)}` },
      { code: 'DESKTOP_BUSY', hostSummary: 'Partial edit: modified x.js.' },
    ]) {
      expect(
        isValidChannelOutcome({
          version: CHANNEL_CONTRACT_VERSION,
          requestId: 'req-host-bad',
          editorGeneration: 1,
          kind: 'refused',
          message: 'Generic',
          ...badOutcome,
        }),
        `expected rejection for ${JSON.stringify(badOutcome)}`,
      ).toBe(false);
    }
  });
});
