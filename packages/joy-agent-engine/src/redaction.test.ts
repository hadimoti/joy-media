import { describe, expect, it } from 'vitest';
import {
  classifyJoyAgentError,
  joyAgentErrorMessage,
  redactUnknownValue,
  toSafeJoyAgentError,
} from './redaction.js';

describe('JOY Agent redaction', () => {
  it('projects secrets and provider diagnostics out of arbitrary values', () => {
    const value = {
      apiKey: 'not-a-real-key',
      accessToken: 'SYNTHETIC_ACCESS_TOKEN_DO_NOT_USE',
      refresh_token: 'SYNTHETIC_REFRESH_TOKEN_DO_NOT_USE',
      clientSecret: 'SYNTHETIC_CLIENT_SECRET_DO_NOT_USE',
      password: 'SYNTHETIC_PASSWORD_DO_NOT_USE',
      authorization: 'Bearer sentinel',
      endpoint: 'https://provider.invalid/v1',
      prompt: 'private user text',
      nested: { selector: '#private', reason: 'safe' },
    };
    expect(redactUnknownValue(value)).toEqual({
      apiKey: '[Redacted]',
      accessToken: '[Redacted]',
      refresh_token: '[Redacted]',
      clientSecret: '[Redacted]',
      password: '[Redacted]',
      authorization: '[Redacted]',
      endpoint: '[Redacted]',
      prompt: '[Redacted]',
      nested: { selector: '[Redacted]', reason: 'safe' },
    });
  });

  it('handles circular values and hostile getters without throwing', () => {
    const value: Record<string, unknown> = { name: 'provider failure' };
    value.self = value;
    Object.defineProperty(value, 'throws', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
    expect(() => redactUnknownValue(value)).not.toThrow();
    const projected = redactUnknownValue(value) as Record<string, unknown>;
    expect(projected.self).toBe('[Circular]');
  });

  it('maps errors to stable safe codes without preserving provider data', () => {
    const safe = toSafeJoyAgentError(new Error('401 provider rejected private response body'));
    expect(safe).toEqual({ code: 'JOY_AGENT_AUTH_FAILED', retryable: false });
    expect(Object.keys(safe)).toEqual(['code', 'retryable']);
  });

  it.each([
    [new Error('HTTP 402: payment required'), 'JOY_AGENT_BILLING_REQUIRED'],
    [new Error('Insufficient Balance'), 'JOY_AGENT_BILLING_REQUIRED'],
    [{ statusCode: 402, message: 'request failed' }, 'JOY_AGENT_BILLING_REQUIRED'],
    [
      {
        statusCode: 500,
        message: 'Internal Server Error',
        responseBody: '{"error":"Insufficient Balance"}',
      },
      'JOY_AGENT_BILLING_REQUIRED',
    ],
    [
      { statusCode: 401, message: 'unauthorized', responseBody: 'Insufficient Balance' },
      'JOY_AGENT_AUTH_FAILED',
    ],
    [new Error('HTTP 401: unauthorized'), 'JOY_AGENT_AUTH_FAILED'],
    [new Error('HTTP 429: too many requests'), 'JOY_AGENT_RATE_LIMITED'],
    [{ statusCode: 429, message: 'request failed' }, 'JOY_AGENT_RATE_LIMITED'],
    [{ status: '429', message: 'request failed' }, 'JOY_AGENT_RATE_LIMITED'],
    [
      { statusCode: 500, message: 'Internal Server Error', responseBody: 'rate limit exceeded' },
      'JOY_AGENT_RATE_LIMITED',
    ],
    [new Error('HTTP 500: internal server error'), 'JOY_AGENT_PROVIDER_INCOMPATIBLE'],
  ] as const)('classifies provider errors without moving existing codes', (error, code) => {
    expect(classifyJoyAgentError(error)).toBe(code);
  });

  it('marks a provider rate limit as retryable, unlike an incompatible provider', () => {
    expect(toSafeJoyAgentError(new Error('HTTP 429: too many requests'))).toEqual({
      code: 'JOY_AGENT_RATE_LIMITED',
      retryable: true,
    });
    expect(toSafeJoyAgentError(new Error('HTTP 500: internal server error'))).toEqual({
      code: 'JOY_AGENT_PROVIDER_INCOMPATIBLE',
      retryable: false,
    });
  });

  it('keeps an empty answer that ran out of room as its own code, and retryable', () => {
    expect(toSafeJoyAgentError(new Error('JOY_AGENT_EMPTY_ANSWER'))).toEqual({
      code: 'JOY_AGENT_EMPTY_ANSWER',
      retryable: true,
    });
  });

  it('reports that the provider account needs credit and does not mark billing retryable', () => {
    expect(joyAgentErrorMessage('JOY_AGENT_BILLING_REQUIRED')).toBe(
      'The provider account needs credit to complete this request.',
    );
    expect(toSafeJoyAgentError(new Error('HTTP 402: Insufficient Balance'))).toEqual({
      code: 'JOY_AGENT_BILLING_REQUIRED',
      retryable: false,
    });
  });

  it('redacts external-agent MCP + Desktop diagnostic bundles with zero surviving secret substrings and preserves non-secret metadata', () => {
    const syntheticApiKey = 'sk-test-kit04-9f8e7d6c5b4a3210FAKE';
    const syntheticBearer = 'SYNTHETIC_OAUTH_BEARER_TOKEN_KIT04';
    const syntheticHeaderKey = 'SYNTHETIC_X_API_KEY_VALUE_KIT04';
    const syntheticCookie = 'joy_session=SYNTHETIC_COOKIE_SECRET_KIT04; HttpOnly';
    const syntheticMcpEnvToken = 'SYNTHETIC_MCP_ENV_SECRET_KIT04';
    const syntheticPrompt = 'Private creator script prompt — استودیو جوی‌مدیا';

    const diagnosticBundle = {
      schemaVersion: 1,
      clientInfo: { name: 'joy-codex-app', version: '1.1.4' },
      serverInfo: { name: 'joy-media', version: '1.1.4' },
      projectId: 'proj-kit04-clean',
      revision: 'rev-0006',
      paidNetworkCalls: 0,
      offlineMode: true,
      bearerToken: syntheticBearer,
      'x-api-key': syntheticHeaderKey,
      cookie: syntheticCookie,
      mcpEnv: {
        OPENAI_API_KEY: syntheticApiKey,
        MCP_BEARER_TOKEN: syntheticMcpEnvToken,
      },
      headers: {
        authorization: `Bearer ${syntheticBearer}`,
        'x-api-key': syntheticHeaderKey,
      },
      prompt: syntheticPrompt,
      stderrLog: `retry failed with Authorization: Bearer ${syntheticBearer} and api_key=${syntheticApiKey} using x-api-key: ${syntheticHeaderKey}`,
      desktopState: {
        windowId: 104,
        title: 'JOY Media — KIT-04',
        workspaceState: 'Writable',
        uiShellDirection: 'ltr',
        totalTokens: 128,
      },
    };

    const redacted = redactUnknownValue(diagnosticBundle) as Record<string, unknown>;
    const serialized = JSON.stringify(redacted);

    expect(redacted.bearerToken).toBe('[Redacted]');
    expect(redacted['x-api-key']).toBe('[Redacted]');
    expect(redacted.cookie).toBe('[Redacted]');
    expect(redacted.mcpEnv).toBe('[Redacted]');
    expect(redacted.headers).toBe('[Redacted]');
    expect(redacted.prompt).toBe('[Redacted]');
    expect(redacted.paidNetworkCalls).toBe(0);
    expect(redacted.desktopState).toEqual({
      windowId: 104,
      title: 'JOY Media — KIT-04',
      workspaceState: 'Writable',
      uiShellDirection: 'ltr',
      totalTokens: 128,
    });

    for (const secret of [
      syntheticApiKey,
      syntheticBearer,
      syntheticHeaderKey,
      syntheticCookie,
      'SYNTHETIC_COOKIE_SECRET_KIT04',
      syntheticMcpEnvToken,
      syntheticPrompt,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
