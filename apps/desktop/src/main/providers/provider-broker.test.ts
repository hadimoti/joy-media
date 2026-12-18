import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_JOY_AGENT_POLICY,
  JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS,
} from '@joy-media/joy-agent-engine';
import { createMemorySecretStore, PROVIDER_REGISTRY } from '@joy-media/provider-sdk';
import { encodeKimiTokenRecord, KIMI_CODE_CLIENT_ID, type KimiTokenRecord } from '../oauth/kimi.js';
import {
  createProviderBroker,
  endpointBindingDigest,
  MAX_AGENT_REQUEST_BYTES,
  MAX_WORKER_REQUEST_BYTES,
  MAX_PROVIDER_SPEECH_WAV_BYTES,
  MAX_RESPONSE_BYTES,
  type BrokerProfile,
  type ProviderFetch,
} from './provider-broker.js';

const KEY = 'sk-test-0123456789abcdef';

function bound(id: string, provider: string, baseUrl: string, modelId = 'model-x'): BrokerProfile {
  const url = new URL(baseUrl);
  return {
    id,
    provider,
    baseUrl,
    modelId,
    secretHandleId: `handle-${id}`,
    bindingDigest: endpointBindingDigest(id, url.origin, url.pathname.replace(/\/+$/, '')),
    bindingSecretDigest: `v-handle-${id}`,
  };
}

function jsonReply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function harness(
  options: {
    profiles?: readonly BrokerProfile[];
    disabled?: readonly string[];
    reply?: (url: string, init: RequestInit) => Response | Promise<Response>;
    keys?: Record<string, string>;
    resolveHost?: (host: string) => Promise<readonly string[]>;
    timeoutMs?: { complete?: number; control?: number };
    now?: () => number;
  } = {},
) {
  const sent: { url: string; init: RequestInit }[] = [];
  const unavailable: string[] = [];
  const secrets = createMemorySecretStore();
  for (const [handle, value] of Object.entries(options.keys ?? {})) {
    void secrets.set(handle, value);
  }
  const profiles = options.profiles ?? [];
  const fetch: ProviderFetch = async (url, init) => {
    sent.push({ url, init });
    return options.reply === undefined ? jsonReply({ choices: [] }) : options.reply(url, init);
  };
  const broker = createProviderBroker({
    store: {
      getProfile: (id) => profiles.find((p) => p.id === id),
      isDisabledLegacy: (id) => (options.disabled ?? []).includes(id),
      markCredentialUnavailable: (id) => unavailable.push(id),
      secretVersion: (handleId) => `v-${handleId}`,
    },
    secrets,
    fetch,
    resolveHost:
      options.resolveHost ?? (async (host) => (host === 'localhost' ? ['127.0.0.1'] : [])),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { broker, sent, unavailable, secrets };
}

function headerOf(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

const CHAT_BODY = { messages: [{ role: 'user', content: 'hi' }], temperature: 0.2 };
/** A request that offers one tool, so a reply may call it. A reply that calls any other tool is refused. */
const READ_FILE = [{ type: 'function', function: { name: 'read_file', parameters: {} } }];

describe('provider broker: profile checks', () => {
  it.each(PROVIDER_REGISTRY.filter((provider) => provider.api === 'chat-completions'))(
    'adds only registry-declared thinking settings for $id',
    async (provider) => {
      const profile = bound(
        `thinking-${provider.id}`,
        provider.id,
        provider.regions[0].baseUrl,
        'fixture-model',
      );
      const { broker, sent } = harness({
        profiles: [profile],
        keys: { [profile.secretHandleId]: KEY },
        reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
      });

      // Capability probes apply probe-only thinking suppression (DeepSeek); real turns do not suppress thinking (6A-04).
      expect(
        await broker.complete({ profileId: profile.id, body: CHAT_BODY, purpose: 'probe' }),
      ).toMatchObject({
        ok: true,
      });

      const probeRequest = JSON.parse(String(sent[0]?.init.body)) as Record<string, unknown>;
      if (provider.id === 'deepseek') {
        expect(probeRequest).toHaveProperty('thinking', { type: 'disabled' });
      } else {
        expect(probeRequest).not.toHaveProperty('thinking');
      }

      expect(
        await broker.complete({ profileId: profile.id, body: CHAT_BODY, purpose: 'turn' }),
      ).toMatchObject({
        ok: true,
      });
      const turnRequest = JSON.parse(String(sent[1]?.init.body)) as Record<string, unknown>;
      expect(turnRequest).not.toHaveProperty('thinking');
    },
  );

  it('sends a chat request to the registry origin with the key, X-Title and the stored model', async () => {
    const p = bound('p1', 'openrouter', 'https://openrouter.ai/api/v1', 'openai/gpt-4o-mini');
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(headerOf(sent[0]!.init, 'authorization')).toBe(`Bearer ${KEY}`);
    expect(headerOf(sent[0]!.init, 'x-title')).toBe('JOY Media');
    expect(headerOf(sent[0]!.init, 'http-referer')).toBeNull();
    expect(sent[0]?.init.redirect).toBe('manual');
    const body = JSON.parse(String(sent[0]?.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'openai/gpt-4o-mini', stream: false, temperature: 0.2 });
  });

  it('uses Kimi Code OAuth for coding endpoints and keeps Moonshot API keys on their own endpoint', async () => {
    const now = Date.UTC(2026, 9, 30);
    const profile = bound('kimi-oauth', 'kimi', 'https://api.kimi.ai/coding/v1', 'kimi-code-model');
    const record: KimiTokenRecord = {
      version: 1,
      clientId: KIMI_CODE_CLIENT_ID,
      accessToken: 'kimi-access-secret',
      refreshToken: 'kimi-refresh-secret',
      accessExpiresAt: now + 3_600_000,
      scope: 'kimi-code',
    };
    const { broker, sent } = harness({
      profiles: [profile],
      keys: { [profile.secretHandleId]: encodeKimiTokenRecord(record) },
      now: () => now,
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });

    expect((await broker.complete({ profileId: profile.id, body: CHAT_BODY })).ok).toBe(true);
    expect(sent[0]?.url).toBe('https://api.kimi.ai/coding/v1/chat/completions');
    expect(headerOf(sent[0]!.init, 'authorization')).toBe('Bearer kimi-access-secret');

    const apiProfile = bound('kimi-api', 'kimi', 'https://api.moonshot.ai/v1', 'kimi-api-model');
    const api = harness({
      profiles: [apiProfile],
      keys: { [apiProfile.secretHandleId]: 'kimi-platform-api-key' },
    });
    expect((await api.broker.complete({ profileId: apiProfile.id, body: CHAT_BODY })).ok).toBe(
      true,
    );
    expect(api.sent[0]?.url).toBe('https://api.moonshot.ai/v1/chat/completions');
    expect(headerOf(api.sent[0]!.init, 'authorization')).toBe('Bearer kimi-platform-api-key');
  });

  it('refreshes Kimi OAuth just before expiry and refuses a reply carrying either saved token', async () => {
    const now = Date.UTC(2026, 9, 30);
    const profile = bound(
      'kimi-refresh',
      'kimi',
      'https://api.kimi.ai/coding/v1',
      'kimi-code-model',
    );
    const record: KimiTokenRecord = {
      version: 1,
      clientId: KIMI_CODE_CLIENT_ID,
      accessToken: 'kimi-old-access',
      refreshToken: 'kimi-old-refresh',
      accessExpiresAt: now + 1,
      scope: 'kimi-code',
    };
    const { broker, sent, secrets } = harness({
      profiles: [profile],
      keys: { [profile.secretHandleId]: encodeKimiTokenRecord(record) },
      now: () => now,
      reply: (url) => {
        if (url === 'https://api.kimi.ai/coding/v1/chat/completions') {
          return jsonReply({
            choices: [
              { message: { role: 'assistant', content: 'kimi-new-access kimi-new-refresh' } },
            ],
          });
        }
        if (url === 'https://auth.kimi.ai/api/oauth/token') {
          return jsonReply({
            access_token: 'kimi-new-access',
            refresh_token: 'kimi-new-refresh',
            expires_in: 3600,
            scope: 'kimi-code',
          });
        }
        throw new Error(`unexpected request to ${url}`);
      },
    });

    const result = await broker.complete({ profileId: profile.id, body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain('kimi-new-access');
    expect(JSON.stringify(result)).not.toContain('kimi-new-refresh');
    expect(sent.map((request) => request.url)).toEqual([
      'https://auth.kimi.ai/api/oauth/token',
      'https://api.kimi.ai/coding/v1/chat/completions',
    ]);
    expect(JSON.parse((await secrets.get(profile.secretHandleId)) ?? '{}')).toMatchObject({
      accessToken: 'kimi-new-access',
      refreshToken: 'kimi-new-refresh',
    });
  });

  it('drops every field the caller is not allowed to choose', async () => {
    const p = bound('p1', 'openai', 'https://api.openai.com/v1', 'gpt-4o-mini');
    const { broker, sent } = harness({ profiles: [p], keys: { [p.secretHandleId]: KEY } });

    await broker.complete({
      profileId: 'p1',
      body: {
        ...CHAT_BODY,
        model: 'attacker-model',
        stream: true,
        url: 'https://evil.example',
        headers: { authorization: 'x' },
        profileId: 'other',
      },
    });

    const body = JSON.parse(String(sent[0]?.init.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'max_completion_tokens',
      'messages',
      'model',
      'stream',
      'temperature',
    ]);
    expect(body.max_completion_tokens).toBe(
      JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['chat-completions'],
    );
    expect(body.model).toBe('gpt-4o-mini');
    expect(body.stream).toBe(false);
  });

  it('refuses a profile whose saved key is not bound to its current endpoint', async () => {
    const good = bound('p1', 'openrouter', 'https://openrouter.ai/api/v1');
    const moved = {
      ...good,
      bindingDigest: endpointBindingDigest('p1', 'https://openrouter.ai', '/v9'),
    };
    const { broker, sent } = harness({ profiles: [moved], keys: { [good.secretHandleId]: KEY } });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'BINDING_MISMATCH' });
    expect(sent).toHaveLength(0);
  });

  it('refuses a profile that was never bound, so an old row must be saved again', async () => {
    const legacy: BrokerProfile = { ...bound('p1', 'openrouter', 'https://openrouter.ai/api/v1') };
    const { bindingDigest: _omit, ...unbound } = legacy;
    const { broker } = harness({ profiles: [unbound], keys: { [legacy.secretHandleId]: KEY } });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'BINDING_MISMATCH',
    });
  });

  it('refuses a disabled legacy profile and an unknown profile before any request', async () => {
    const p = bound('p1', 'kilo', 'https://api.kilo.ai/api/gateway');
    const { broker, sent } = harness({ profiles: [p], disabled: ['p1'] });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROFILE_DISABLED',
    });
    expect(await broker.complete({ profileId: 'missing', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROFILE_NOT_FOUND',
    });
    expect(sent).toHaveLength(0);
  });

  it('marks the profile when its key cannot be read, and never deletes it', async () => {
    const p = bound('p1', 'openrouter', 'https://openrouter.ai/api/v1');
    const { broker, sent, unavailable } = harness({ profiles: [p] });
    const throwing = createProviderBroker({
      store: {
        getProfile: () => p,
        isDisabledLegacy: () => false,
        markCredentialUnavailable: (id) => unavailable.push(id),
        secretVersion: (handleId) => `v-${handleId}`,
      },
      secrets: {
        set: async () => undefined,
        delete: async () => undefined,
        get: async () => {
          throw new Error('DPAPI failure');
        },
        redact: (line: string) => line,
      },
      fetch: async (url, init) => {
        sent.push({ url, init });
        return jsonReply({});
      },
    });

    const result = await throwing.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'CREDENTIAL_UNAVAILABLE' });
    expect(unavailable).toEqual(['p1']);
    expect(sent).toHaveLength(0);
  });

  it('refuses a registry profile whose key is missing', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker, sent } = harness({ profiles: [p] });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'CREDENTIAL_UNAVAILABLE',
    });
    expect(sent).toHaveLength(0);
  });
});

describe('provider broker: replies never carry a credential', () => {
  it('refuses a provider reply that echoes the key, and returns no part of it', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => jsonReply({ choices: [{ message: { content: `your key is ${KEY}` } }] }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('provider broker: the URL the user saw', () => {
  it('refuses a call whose base URL differs from the saved profile, with no request', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker, sent } = harness({ profiles: [p], keys: { [p.secretHandleId]: KEY } });

    expect(
      await broker.complete({ profileId: 'p1', body: CHAT_BODY, baseUrl: 'https://api.x.ai/v2' }),
    ).toMatchObject({ ok: false, code: 'ENDPOINT_REFUSED' });
    expect(sent).toHaveLength(0);
    expect(
      (await broker.complete({ profileId: 'p1', body: CHAT_BODY, baseUrl: 'https://api.x.ai/v1/' }))
        .ok,
    ).toBe(true);
  });
});

describe('provider broker: the session model', () => {
  it('uses the model the session chose, and refuses an unsafe model id', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1', 'grok-3');
    const { broker, sent } = harness({ profiles: [p], keys: { [p.secretHandleId]: KEY } });

    expect(
      (await broker.complete({ profileId: 'p1', body: CHAT_BODY, modelId: 'grok-4' })).ok,
    ).toBe(true);
    expect(JSON.parse(String(sent[0]?.init.body))).toMatchObject({ model: 'grok-4' });

    expect(
      await broker.complete({ profileId: 'p1', body: CHAT_BODY, modelId: 'grok 4\n' }),
    ).toMatchObject({ ok: false, code: 'REQUEST_INVALID' });
    expect(sent).toHaveLength(1);
  });
});

describe('provider broker: local models (D8)', () => {
  const identity = {
    pageId: 'page-1',
    windowGeneration: 'window-1',
    projectId: 'project-1',
    sessionId: 'session-1',
    runId: 'run-1',
    attemptId: 'attempt-1',
    requestId: 'joy-stream-1',
  };
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\r\n\r\n`;

  it('streams safe local text before EOF and returns a tool reply only after successful finish', async () => {
    const profile = bound('local', 'openai-compatible', 'http://127.0.0.1:1234/v1');
    let response: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const { broker, sent } = harness({
      profiles: [profile],
      reply: () =>
        new Response(
          new ReadableStream({
            start: (controller) => {
              response = controller;
            },
          }),
          {
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          },
        ),
    });
    const accept = vi.fn();
    const part = vi.fn();
    const complete = broker.complete({
      profileId: profile.id,
      body: { ...CHAT_BODY, tools: READ_FILE },
      stream: { identity, accept, part },
    });
    const settled = vi.fn();
    void complete.then(settled);
    await vi.waitFor(() => expect(accept).toHaveBeenCalledWith('streaming'));
    const greeting = encoder.encode(chunk({ content: 'سلام', reasoning_content: 'private' }));
    const utf8Boundary = greeting.findIndex((byte) => byte > 127) + 1;
    response!.enqueue(greeting.subarray(0, utf8Boundary));
    response!.enqueue(greeting.subarray(utf8Boundary));
    await vi.waitFor(() =>
      expect(part).toHaveBeenCalledWith(expect.objectContaining({ text: 'سلام' })),
    );
    expect(settled).not.toHaveBeenCalled();
    response!.enqueue(
      encoder.encode(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'tool-1',
              type: 'function',
              function: { name: 'read_file', arguments: '{"id":' },
            },
          ],
        }),
      ),
    );
    response!.enqueue(
      encoder.encode(chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] })),
    );
    response!.enqueue(encoder.encode(chunk({}, 'tool_calls') + 'data: [DONE]\r\n\r\n'));
    response!.close();
    const result = await complete;
    expect(result.ok && JSON.parse(result.data.text)).toMatchObject({
      choices: [
        {
          message: {
            content: 'سلام',
            tool_calls: [{ id: 'tool-1', function: { name: 'read_file', arguments: '{"id":1}' } }],
          },
        },
      ],
    });
    expect(part).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(sent[0]?.init.body))).toHaveProperty('stream', true);
    expect(headerOf(sent[0]!.init, 'authorization')).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it.each([false, true])(
    'accepts a buffered JSON response without retry (saved credential %s)',
    async (keyed) => {
      const profile = bound('local', 'openai-compatible', 'http://127.0.0.1:1234/v1');
      const { broker, sent } = harness({
        profiles: [profile],
        keys: keyed ? { [profile.secretHandleId]: KEY } : {},
        reply: () => jsonReply({ choices: [{ message: { content: 'buffered' } }] }),
      });
      const accept = vi.fn(),
        part = vi.fn();
      expect(
        await broker.complete({
          profileId: profile.id,
          body: CHAT_BODY,
          stream: { identity, accept, part },
        }),
      ).toMatchObject({ ok: true });
      expect(accept).toHaveBeenCalledExactlyOnceWith('buffered');
      expect(part).not.toHaveBeenCalled();
      expect(sent).toHaveLength(1);
      // Both keyless and authenticated Chat Completions request streaming and gracefully accept buffered JSON fallback (6A-04).
      expect(JSON.parse(String(sent[0]?.init.body))).toHaveProperty('stream', true);
    },
  );

  it('rejects a truncated local stream and never retries a tool reply', async () => {
    const profile = bound('local', 'openai-compatible', 'http://127.0.0.1:1234/v1');
    const { broker, sent } = harness({
      profiles: [profile],
      reply: () =>
        new Response(
          chunk({
            tool_calls: [
              { index: 0, id: 'tool-1', function: { name: 'read_file', arguments: '{}' } },
            ],
          }) + chunk({}, 'tool_calls'),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    expect(
      await broker.complete({
        profileId: profile.id,
        body: { ...CHAT_BODY, tools: READ_FILE },
        stream: { identity, accept: vi.fn(), part: vi.fn() },
      }),
    ).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(sent).toHaveLength(1);
  });

  it('sends a loopback custom request with no authorization header when no key is stored', async () => {
    const p = bound('p1', 'openai-compatible', 'http://127.0.0.1:1234/v1', 'local-model');
    const { broker, sent } = harness({ profiles: [p] });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result.ok).toBe(true);
    expect(sent[0]?.url).toBe('http://127.0.0.1:1234/v1/chat/completions');
    expect(headerOf(sent[0]!.init, 'authorization')).toBeNull();
  });

  it('accepts localhost only when every address it resolves to is this computer', async () => {
    const p = bound('p1', 'openai-compatible', 'http://localhost:11434/v1', 'llama3');
    const { broker, sent } = harness({
      profiles: [p],
      resolveHost: async () => ['::1', '127.0.0.1'],
    });
    expect((await broker.complete({ profileId: 'p1', body: CHAT_BODY })).ok).toBe(true);

    const hostile = harness({
      profiles: [p],
      resolveHost: async () => ['203.0.113.7'],
    });
    expect(await hostile.broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'ENDPOINT_REFUSED',
    });
    expect(hostile.sent).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });

  it('refuses IPv6 loopback even when the profile is bound to it', async () => {
    const url = 'http://[::1]:11434/v1';
    const p: BrokerProfile = {
      ...bound('p1', 'openai-compatible', 'http://127.0.0.1:11434/v1'),
      baseUrl: url,
    };
    const { broker, sent } = harness({ profiles: [p] });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'ENDPOINT_REFUSED',
    });
    expect(sent).toHaveLength(0);
  });
});

describe('provider broker: replies and failures', () => {
  it('names the target of a redirect and does not follow it', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'REDIRECT_REFUSED' });
    expect(result.ok === false && result.message).toContain('https://evil.example/steal');
    expect(sent).toHaveLength(1);
  });

  it('reports an auth failure and never echoes the key or the provider body', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => new Response(`bad key ${KEY}`, { status: 401 }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('reports other HTTP errors by status only', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => new Response('upstream body', { status: 503 }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toEqual({
      ok: false,
      code: 'PROVIDER_HTTP_ERROR',
      message: 'The provider returned HTTP 503.',
    });
  });

  it('reports a billing failure with an actionable message', async () => {
    const profile = bound('p1', 'deepseek', 'https://api.deepseek.com');
    const { broker } = harness({
      profiles: [profile],
      keys: { [profile.secretHandleId]: KEY },
      reply: () => new Response('Insufficient Balance', { status: 402 }),
    });

    expect(await broker.complete({ profileId: profile.id, body: CHAT_BODY })).toEqual({
      ok: false,
      code: 'BILLING_REQUIRED',
      message: 'The provider account needs credit to complete this request.',
    });
  });

  it('reports HTTP 429 as a usage limit, not as an incompatible model', async () => {
    const profile = bound('p1', 'openai', 'https://api.openai.com/v1');
    const { broker } = harness({
      profiles: [profile],
      keys: { [profile.secretHandleId]: KEY },
      reply: () => new Response('secret upstream detail', { status: 429 }),
    });

    const result = await broker.complete({ profileId: profile.id, body: CHAT_BODY });

    expect(result).toEqual({
      ok: false,
      code: 'RATE_LIMITED',
      message: 'The provider says the usage limit is reached. Try again later.',
    });
    expect(JSON.stringify(result)).not.toContain('secret upstream detail');
  });

  it('keeps HTTP 500 classified as a provider HTTP error', async () => {
    const profile = bound('p1', 'openai', 'https://api.openai.com/v1');
    const { broker } = harness({
      profiles: [profile],
      keys: { [profile.secretHandleId]: KEY },
      reply: () => new Response('server error', { status: 500 }),
    });

    expect(await broker.complete({ profileId: profile.id, body: CHAT_BODY })).toEqual({
      ok: false,
      code: 'PROVIDER_HTTP_ERROR',
      message: 'The provider returned HTTP 500.',
    });
  });

  it('refuses a reply larger than the limit, announced or streamed', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const announced = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response('x', {
          status: 200,
          headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) },
        }),
    });
    expect(await announced.broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });

    const streamed = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    });
    expect(await streamed.broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
  });

  it('times out a request that never answers', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      timeoutMs: { complete: 20 },
      reply: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'TIMEOUT',
    });
  });

  it('refuses a request body over the limit and an invalid body before any request', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker, sent } = harness({ profiles: [p], keys: { [p.secretHandleId]: KEY } });

    expect(
      await broker.complete({
        profileId: 'p1',
        body: { messages: [{ role: 'user', content: 'x'.repeat(MAX_WORKER_REQUEST_BYTES) }] },
        maxRequestBytes: MAX_WORKER_REQUEST_BYTES,
      }),
    ).toMatchObject({ ok: false, code: 'REQUEST_TOO_LARGE' });
    expect(await broker.complete({ profileId: 'p1', body: { messages: [] } })).toMatchObject({
      ok: false,
      code: 'REQUEST_INVALID',
    });
    expect(sent).toHaveLength(0);
  });

  it('refuses a chat reply that is not JSON', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => new Response('<html>', { status: 200 }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
    });
  });
});

describe('provider broker: Anthropic Messages (Claude)', () => {
  it('converts the request and the reply, so the engine reads one shape', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'msg_1',
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: 'Checking. ' },
            { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
          ],
          usage: { input_tokens: 3, output_tokens: 5 },
        }),
    });

    const result = await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'find x' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'toolu_0',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"y"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'toolu_0', content: 'found y' },
        ],
        tools: [
          {
            type: 'function',
            function: { name: 'lookup', description: 'Find', parameters: { type: 'object' } },
          },
        ],
        tool_choice: 'required',
        max_tokens: 256,
      },
    });

    expect(sent[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(headerOf(sent[0]!.init, 'x-api-key')).toBe(KEY);
    expect(headerOf(sent[0]!.init, 'anthropic-version')).toBe('2023-06-01');
    expect(headerOf(sent[0]!.init, 'authorization')).toBeNull();
    const sentBody = JSON.parse(String(sent[0]?.init.body)) as Record<string, unknown>;
    expect(sentBody).toMatchObject({
      model: 'claude-sonnet-5-5',
      max_tokens: 256,
      system: 'Be brief.',
      tool_choice: { type: 'any' },
      tools: [{ name: 'lookup', description: 'Find', input_schema: { type: 'object' } }],
    });
    expect(sentBody.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'find x' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_0', name: 'lookup', input: { q: 'y' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: 'found y' }],
      },
    ]);

    expect(result.ok).toBe(true);
    const reply = JSON.parse(result.ok ? result.data.text : '') as {
      choices: { message: Record<string, unknown>; finish_reason: string }[];
    };
    expect(reply.choices[0]?.finish_reason).toBe('tool_calls');
    expect(reply.choices[0]?.message).toEqual({
      role: 'assistant',
      content: 'Checking. ',
      tool_calls: [
        { id: 'toolu_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } },
      ],
    });
  });

  it('sends only inline images to Claude and refuses a remote image URL', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const { broker, sent } = harness({ profiles: [p], keys: { [p.secretHandleId]: KEY } });

    const remote = await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
          },
        ],
      },
    });
    expect(remote).toMatchObject({ ok: false, code: 'REQUEST_INVALID' });
    expect(sent).toHaveLength(0);
  });

  it('refuses a reply with no content list', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => jsonReply({ type: 'error' }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
    });
  });
});

describe('provider broker: probe and model lists', () => {
  it('probes a saved profile and reports success without any credential', async () => {
    const p = bound('p1', 'openai', 'https://api.openai.com/v1', 'gpt-4o-mini');
    const { broker, sent } = harness({ profiles: [p], keys: { [p.secretHandleId]: KEY } });

    const report = await broker.probe('p1');

    expect(report).toEqual({ ok: true, modelId: 'gpt-4o-mini' });
    expect(JSON.parse(String(sent[0]?.init.body))).toMatchObject({ max_completion_tokens: 1 });
  });

  it('maps a rejected key to AUTH_FAILED and an unknown profile to a redacted report', async () => {
    const p = bound('p1', 'openai', 'https://api.openai.com/v1', 'gpt-4o-mini');
    const rejected = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => new Response('no', { status: 403 }),
    });
    expect(await rejected.broker.probe('p1')).toMatchObject({
      ok: false,
      modelId: 'gpt-4o-mini',
      errorCode: 'AUTH_FAILED',
    });

    const unknown = harness();
    expect(await unknown.broker.probe('missing')).toMatchObject({
      ok: false,
      modelId: '',
      errorCode: 'PROVIDER_INCOMPATIBLE',
    });
  });

  it('maps a billing failure through the settings probe report', async () => {
    const profile = bound('p1', 'deepseek', 'https://api.deepseek.com', 'fixture-model');
    const { broker } = harness({
      profiles: [profile],
      keys: { [profile.secretHandleId]: KEY },
      reply: () => new Response('Insufficient Balance', { status: 402 }),
    });

    expect(await broker.probe(profile.id)).toEqual({
      ok: false,
      modelId: 'fixture-model',
      errorCode: 'BILLING_REQUIRED',
      message: 'The provider account needs credit to complete this request.',
    });
  });

  it('maps HTTP 429 to RATE_LIMITED in the settings probe, not PROVIDER_INCOMPATIBLE', async () => {
    const profile = bound('p1', 'deepseek', 'https://api.deepseek.com', 'fixture-model');
    const { broker } = harness({
      profiles: [profile],
      keys: { [profile.secretHandleId]: KEY },
      reply: () => new Response('secret upstream detail', { status: 429 }),
    });

    const report = await broker.probe(profile.id);

    expect(report).toEqual({
      ok: false,
      modelId: 'fixture-model',
      errorCode: 'RATE_LIMITED',
      message: 'The provider says the usage limit is reached. Try again later.',
    });
    expect(JSON.stringify(report)).not.toContain('secret upstream detail');
  });

  it('lists models for an unsaved draft, sent once and never returned', async () => {
    const { broker, sent } = harness({
      reply: () => jsonReply({ data: [{ id: 'gpt-4o-mini' }, { id: '' }, { id: 'o3' }] }),
    });

    const result = await broker.listModels({
      draft: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: KEY },
    });

    expect(result).toEqual({
      ok: true,
      data: [
        { id: 'gpt-4o-mini', name: 'gpt-4o-mini' },
        { id: 'o3', name: 'o3' },
      ],
    });
    expect(sent[0]?.url).toBe('https://api.openai.com/v1/models');
    expect(headerOf(sent[0]!.init, 'authorization')).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('refuses a draft pointing at a public custom endpoint, with no request', async () => {
    const { broker, sent } = harness();

    expect(
      await broker.listModels({
        draft: {
          provider: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: KEY,
        },
      }),
    ).toMatchObject({ ok: false, code: 'ENDPOINT_REFUSED' });
    expect(sent).toHaveLength(0);
  });

  it('refuses a consented draft whose name resolves to a private address, with no request', async () => {
    // The harness gives no pin hook, so the check must run on its own (S8).
    const { broker, sent } = harness({ resolveHost: async () => ['127.0.0.1'] });

    expect(
      await broker.listModels({
        draft: {
          provider: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: KEY,
          acknowledgedPublicEndpoint: true,
        },
      }),
    ).toMatchObject({ ok: false, code: 'ENDPOINT_REFUSED' });
    expect(sent).toHaveLength(0);
  });

  it('lists Claude models with the x-api-key header and their display names', async () => {
    const { broker, sent } = harness({
      reply: () =>
        jsonReply({ data: [{ id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' }] }),
    });

    const result = await broker.listModels({
      draft: { provider: 'claude', baseUrl: 'https://api.anthropic.com/v1', apiKey: KEY },
    });

    expect(result).toEqual({
      ok: true,
      data: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
    });
    expect(headerOf(sent[0]!.init, 'x-api-key')).toBe(KEY);
  });

  it('asks for a key before listing Claude models without one', async () => {
    const { broker, sent } = harness();

    expect(
      await broker.listModels({
        draft: {
          provider: 'claude',
          baseUrl: 'https://api.anthropic.com/v1',
          apiKey: 'not-provided',
        },
      }),
    ).toMatchObject({ ok: false, code: 'CREDENTIAL_UNAVAILABLE' });
    expect(sent).toHaveLength(0);
  });
});

describe('provider broker: state a tool call carries back', () => {
  const ASKED = [{ role: 'user', content: 'read it' }];
  const CALL = { id: 'call-g', type: 'function', function: { name: 'read_file', arguments: '{}' } };

  it('sends a function call back with the extra_content it came with, and shows it in no reply', async () => {
    const p1 = bound('p1', 'grok', 'https://api.x.ai/v1');
    const p2 = bound('p2', 'grok', 'https://api.x.ai/v1');
    const replies = [
      jsonReply({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call-g',
                  type: 'function',
                  extra_content: { google: { thought_signature: 'sig-1' } },
                  function: { name: 'read_file', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
      jsonReply({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p1, p2],
      keys: { [p1.secretHandleId]: KEY, [p2.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ choices: [] }),
    });
    const followUp = {
      messages: [
        ...ASKED,
        { role: 'assistant', content: null, tool_calls: [CALL] },
        { role: 'tool', tool_call_id: 'call-g', content: 'file body' },
      ],
    };

    const first = await broker.complete({
      profileId: 'p1',
      body: { messages: ASKED, tools: READ_FILE },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected a reply');
    expect(first.data.text).not.toContain('sig-1');

    await broker.complete({ profileId: 'p1', body: followUp });
    const sameProfile = JSON.parse(String(sent[1]?.init.body));
    expect(sameProfile.messages[1].tool_calls[0]).toEqual({
      id: 'call-g',
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
      extra_content: { google: { thought_signature: 'sig-1' } },
    });

    await broker.complete({ profileId: 'p2', body: followUp });
    const otherProfile = JSON.parse(String(sent[2]?.init.body));
    expect(otherProfile.messages[1].tool_calls[0]).not.toHaveProperty('extra_content');

    // The same call id in another conversation of the same profile is not this conversation's state.
    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [{ role: 'user', content: 'read another file' }, ...followUp.messages.slice(1)],
      },
    });
    const otherConversation = JSON.parse(String(sent[3]?.init.body));
    expect(otherConversation.messages[1].tool_calls[0]).not.toHaveProperty('extra_content');
  });

  it('sends a Claude tool use back after the thinking block it came after, exactly as received', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const thinking = { type: 'thinking', thinking: 'The file is notes.md.', signature: 'sig-2' };
    const toolUse = {
      type: 'tool_use',
      id: 'toolu_t',
      name: 'read_file',
      input: { path: 'notes.md' },
    };
    const replies = [
      jsonReply({
        id: 'msg_2',
        stop_reason: 'tool_use',
        content: [thinking, toolUse],
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
      jsonReply({
        id: 'msg_3',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ id: 'x', stop_reason: 'end_turn', content: [] }),
    });

    const first = await broker.complete({
      profileId: 'p1',
      body: { messages: ASKED, tools: READ_FILE },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected a reply');
    expect(first.data.text).not.toContain('sig-2');

    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'toolu_t',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"notes.md"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'toolu_t', content: 'file body' },
        ],
        max_tokens: 256,
      },
    });
    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].content).toEqual([thinking, toolUse]);
  });

  it('replays a Claude turn with two tool uses exactly as received, in the order it came', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const turn = [
      { type: 'thinking', thinking: 'First, the notes.', signature: 'sig-a' },
      { type: 'text', text: 'Checking the notes.' },
      { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: { path: 'a.md' } },
      { type: 'thinking', thinking: 'Then the index.', signature: 'sig-b' },
      { type: 'tool_use', id: 'toolu_b', name: 'read_file', input: { path: 'b.md' } },
    ];
    const replies = [
      jsonReply({
        id: 'msg_4',
        stop_reason: 'tool_use',
        content: turn,
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
      jsonReply({
        id: 'msg_5',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ id: 'x', stop_reason: 'end_turn', content: [] }),
    });

    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });
    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'toolu_a',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"a.md"}' },
              },
              {
                id: 'toolu_b',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"b.md"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'toolu_a', content: 'a' },
          { role: 'tool', tool_call_id: 'toolu_b', content: 'b' },
        ],
      },
    });
    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].content).toEqual(turn);
  });

  it('keeps nothing from a reply the broker refuses', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const refusedReply = jsonReply({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call-r',
                type: 'function',
                extra_content: { sig: 'refused' },
                function: { name: 'read_file', arguments: '{}' },
              },
              {
                id: 'call-s',
                type: 'function',
                function: { name: 'not_offered', arguments: '{}' },
              },
            ],
          },
        },
      ],
    });
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => (next++ === 0 ? refusedReply : jsonReply({ choices: [] })),
    });

    const refused = await broker.complete({
      profileId: 'p1',
      body: { messages: ASKED, tools: READ_FILE },
    });
    expect(refused).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });

    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call-r', type: 'function', function: { name: 'read_file', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call-r', content: 'x' },
        ],
      },
    });
    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].tool_calls[0]).not.toHaveProperty('extra_content');
  });

  it('keeps the state of the first choice only, the one the engine reads', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const call = (id: string, sig: string) => ({
      id,
      type: 'function',
      extra_content: { sig },
      function: { name: 'read_file', arguments: '{}' },
    });
    const replies = [
      jsonReply({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: { role: 'assistant', content: null, tool_calls: [call('call-0', 'first')] },
          },
          {
            finish_reason: 'tool_calls',
            message: { role: 'assistant', content: null, tool_calls: [call('call-1', 'second')] },
          },
        ],
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ choices: [] }),
    });
    const plainCall = (id: string) => ({
      id,
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
    });

    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });
    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: [plainCall('call-0'), plainCall('call-1')],
          },
          { role: 'tool', tool_call_id: 'call-0', content: 'x' },
          { role: 'tool', tool_call_id: 'call-1', content: 'y' },
        ],
      },
    });
    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].tool_calls[0]).toHaveProperty('extra_content', { sig: 'first' });
    expect(followUp.messages[1].tool_calls[1]).not.toHaveProperty('extra_content');
  });

  it('refuses a request that the state it carries back would push past the limit', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const large = 'x'.repeat(600 * 1024);
    const replies = [
      jsonReply({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call-big',
                  type: 'function',
                  extra_content: { sig: large },
                  function: { name: 'read_file', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ choices: [] }),
    });
    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });

    // Forty copies of a call are small on arrival, but each one carries the 600 KiB state back.
    const repeated = Array.from({ length: 40 }, () => ({
      id: 'call-big',
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
    }));
    const result = await broker.complete({
      profileId: 'p1',
      maxRequestBytes: MAX_WORKER_REQUEST_BYTES,
      body: {
        messages: [
          ...ASKED,
          { role: 'assistant', content: null, tool_calls: repeated },
          { role: 'tool', tool_call_id: 'call-big', content: 'x' },
        ],
      },
    });

    expect(result).toMatchObject({ ok: false, code: 'REQUEST_TOO_LARGE' });
    expect(sent).toHaveLength(1);
  });

  it('refuses a call to a tool the request did not offer, and never passes its name on', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    let body: Record<string, unknown> = {};
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => jsonReply(body),
    });
    const callTo = (name: string) => ({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call-u', type: 'function', function: { name, arguments: '{}' } }],
          },
        },
      ],
    });

    body = callTo('api.private.example');
    const dotted = await broker.complete({
      profileId: 'p1',
      body: { messages: ASKED, tools: READ_FILE },
    });
    expect(dotted).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(dotted)).not.toContain('api.private.example');

    body = callTo('http://127.0.0.1:1234/v1');
    expect(
      await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } }),
    ).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
  });

  it('passes a tool name the request offered, whatever its first character', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call-l',
                    type: 'function',
                    function: { name: '_lookup', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        }),
    });

    const result = await broker.complete({
      profileId: 'p1',
      body: {
        messages: ASKED,
        tools: [{ type: 'function', function: { name: '_lookup', parameters: {} } }],
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a reply');
    expect(JSON.parse(result.data.text).choices[0].message.tool_calls[0].function.name).toBe(
      '_lookup',
    );
  });

  it('drops a finish reason the engine does not read, and passes a standard one on', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    let body: Record<string, unknown> = {};
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => jsonReply(body),
    });

    body = {
      choices: [{ finish_reason: 'tenant_acme', message: { role: 'assistant', content: 'hi' } }],
    };
    const unknown = await broker.complete({ profileId: 'p1', body: CHAT_BODY });
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) throw new Error('expected a reply');
    expect(unknown.data.text).not.toContain('tenant_acme');

    body = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }] };
    const standard = await broker.complete({ profileId: 'p1', body: CHAT_BODY });
    expect(standard.ok).toBe(true);
    if (!standard.ok) throw new Error('expected a reply');
    expect(JSON.parse(standard.data.text).choices[0].finish_reason).toBe('stop');
  });

  it('reads a text answer whose tool_calls is null as an answer with no tool calls', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'plain', tool_calls: null },
            },
          ],
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a reply');
    expect(JSON.parse(result.data.text)).toEqual({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'plain' } }],
    });
  });
});

describe('provider broker: state is kept per call, and bounded', () => {
  const ASKED = [{ role: 'user', content: 'read it' }];

  it('keeps two runs that write the same call id apart, each with the state of its own call', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const reply = (args: string, sig: string) =>
      jsonReply({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_0',
                  type: 'function',
                  extra_content: { sig },
                  function: { name: 'read_file', arguments: args },
                },
              ],
            },
          },
        ],
      });
    const replies = [reply('{"path":"a.md"}', 'sig-a'), reply('{"path":"b.md"}', 'sig-b')];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ choices: [] }),
    });
    const continuation = (args: string) => ({
      messages: [
        ...ASKED,
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_0', type: 'function', function: { name: 'read_file', arguments: args } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_0', content: 'file body' },
      ],
    });

    // Two runs with the same first message: the same history, and the same id from the provider.
    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });
    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });
    await broker.complete({ profileId: 'p1', body: continuation('{"path":"a.md"}') });
    await broker.complete({ profileId: 'p1', body: continuation('{"path":"b.md"}') });

    const firstRun = JSON.parse(String(sent[2]?.init.body));
    const secondRun = JSON.parse(String(sent[3]?.init.body));
    expect(firstRun.messages[1].tool_calls[0]).toHaveProperty('extra_content', { sig: 'sig-a' });
    expect(secondRun.messages[1].tool_calls[0]).toHaveProperty('extra_content', { sig: 'sig-b' });
  });

  it("does not send a call's state with other arguments, even under the same id", async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_0',
                    type: 'function',
                    extra_content: { sig: 'sig-a' },
                    function: { name: 'read_file', arguments: '{"path":"a.md"}' },
                  },
                ],
              },
            },
          ],
        }),
    });

    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });
    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_0',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"other.md"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_0', content: 'x' },
        ],
      },
    });

    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].tool_calls[0]).not.toHaveProperty('extra_content');
  });

  it('does not replay a Claude turn whose tool uses differ from the calls the engine sends back', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const thinking = { type: 'thinking', thinking: 'Two files.', signature: 'sig-t' };
    const first = { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: { path: 'a.md' } };
    const second = { type: 'tool_use', id: 'toolu_b', name: 'read_file', input: { path: 'b.md' } };
    const replies = [
      jsonReply({
        id: 'msg_t',
        stop_reason: 'tool_use',
        content: [thinking, first, second],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ id: 'x', stop_reason: 'end_turn', content: [] }),
    });

    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });
    // The engine sends the first call back as it was, and the second with other arguments.
    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'toolu_a',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"a.md"}' },
              },
              {
                id: 'toolu_b',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"c.md"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'toolu_a', content: 'a' },
          { role: 'tool', tool_call_id: 'toolu_b', content: 'c' },
        ],
      },
    });

    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].content).toEqual([
      { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: { path: 'a.md' } },
      { type: 'tool_use', id: 'toolu_b', name: 'read_file', input: { path: 'c.md' } },
    ]);
  });

  it('keeps a Claude turn once, however many tool uses it holds', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const thinking = { type: 'thinking', thinking: 'x'.repeat(1024 * 1024), signature: 'sig-big' };
    const uses = Array.from({ length: 50 }, (_, index) => ({
      type: 'tool_use',
      id: `toolu_${index}`,
      name: 'read_file',
      input: { index },
    }));
    const replies = [
      jsonReply({
        id: 'msg_b',
        stop_reason: 'tool_use',
        content: [thinking, ...uses],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ id: 'x', stop_reason: 'end_turn', content: [] }),
    });

    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });
    await broker.complete({
      profileId: 'p1',
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: uses.map((use) => ({
              id: use.id,
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify(use.input) },
            })),
          },
          ...uses.map((use) => ({ role: 'tool', tool_call_id: use.id, content: 'ok' })),
        ],
      },
    });

    // Fifty copies of a megabyte would overflow the budget. Charged once, the turn is kept whole.
    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].content[0]).toEqual(thinking);
    expect(followUp.messages[1].content).toHaveLength(51);
  });

  it('refuses a reply with more tool calls than one reply may hold', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const calls = Array.from({ length: 65 }, (_, index) => ({
      id: `call_${index}`,
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
    }));
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: { role: 'assistant', content: null, tool_calls: calls },
            },
          ],
        }),
    });

    expect(
      await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } }),
    ).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
  });

  it('refuses a request whose carried state is more than twice the limit, before the body is built', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const replies = [
      jsonReply({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_big',
                  type: 'function',
                  extra_content: { sig: 'x'.repeat((5 * MAX_WORKER_REQUEST_BYTES) / 2) },
                  function: { name: 'read_file', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ choices: [] }),
    });
    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });

    const result = await broker.complete({
      profileId: 'p1',
      maxRequestBytes: MAX_WORKER_REQUEST_BYTES,
      body: {
        messages: [
          ...ASKED,
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_big',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_big', content: 'x' },
        ],
      },
    });

    expect(result).toMatchObject({ ok: false, code: 'REQUEST_TOO_LARGE' });
    expect(sent).toHaveLength(1);
  });

  it('accepts a Claude continuation whose body and kept turn pass the limit together, when the sent body fits', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const args = { data: 'x'.repeat(20_000) };
    const thinking = { type: 'thinking', thinking: 'y'.repeat(10_000), signature: 'sig-fit' };
    const replies = [
      jsonReply({
        id: 'msg_f',
        stop_reason: 'tool_use',
        content: [thinking, { type: 'tool_use', id: 'toolu_f', name: 'read_file', input: args }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      jsonReply({
        id: 'msg_g',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ id: 'x', stop_reason: 'end_turn', content: [] }),
    });
    const call = {
      id: 'toolu_f',
      type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify(args) },
    };
    const toolMessage = { role: 'tool', tool_call_id: 'toolu_f', content: 'ok' };
    // The call's own arguments are in the body, and again in the kept turn. The turn replaces the call when it is
    // sent, so the sent body fits even though the two together pass the limit.
    const framing = Buffer.byteLength(
      JSON.stringify({
        messages: [
          { role: 'user', content: '' },
          { role: 'assistant', content: null, tool_calls: [call] },
          toolMessage,
        ],
      }),
    );
    const padded = {
      messages: [
        { role: 'user', content: 'p'.repeat(MAX_WORKER_REQUEST_BYTES - 20_000 - framing) },
        { role: 'assistant', content: null, tool_calls: [call] },
        toolMessage,
      ],
    };

    // The first request carries the same first message, so the reply's state belongs to this conversation.
    await broker.complete({
      profileId: 'p1',
      body: { messages: [padded.messages[0]], tools: READ_FILE },
    });
    const result = await broker.complete({
      profileId: 'p1',
      maxRequestBytes: MAX_WORKER_REQUEST_BYTES,
      body: padded,
    });

    expect(result.ok).toBe(true);
    const followUp = JSON.parse(String(sent[1]?.init.body));
    expect(followUp.messages[1].content).toEqual([
      thinking,
      { type: 'tool_use', id: 'toolu_f', name: 'read_file', input: args },
    ]);
  });

  it("refuses a request that only the provider's own fields take past the limit", async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const followUpBody = {
      messages: [
        ...ASKED,
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_fit', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_fit', content: 'x' },
      ],
    };
    // The body and the carried state fit together, with 10 bytes to spare. The state is serialized as its text
    // plus 10 bytes of JSON around it, so the sent body grows past the limit only with the provider's own fields.
    const base = Buffer.byteLength(JSON.stringify(followUpBody));
    const value = { sig: 'x'.repeat(MAX_WORKER_REQUEST_BYTES - base - 20) };
    const replies = [
      jsonReply({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_fit',
                  type: 'function',
                  extra_content: value,
                  function: { name: 'read_file', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
    ];
    let next = 0;
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => replies[next++] ?? jsonReply({ choices: [] }),
    });
    await broker.complete({ profileId: 'p1', body: { messages: ASKED, tools: READ_FILE } });

    const result = await broker.complete({
      profileId: 'p1',
      maxRequestBytes: MAX_WORKER_REQUEST_BYTES,
      body: followUpBody,
    });

    expect(result).toMatchObject({ ok: false, code: 'REQUEST_TOO_LARGE' });
    expect(sent).toHaveLength(1);
  });
});

describe('endpointBindingDigest', () => {
  it('changes when the profile, the origin or the base path changes', () => {
    const base = endpointBindingDigest('p1', 'https://api.x.ai', '/v1');
    expect(endpointBindingDigest('p1', 'https://api.x.ai', '/v1')).toBe(base);
    expect(endpointBindingDigest('p2', 'https://api.x.ai', '/v1')).not.toBe(base);
    expect(endpointBindingDigest('p1', 'https://api.x.ai', '/v2')).not.toBe(base);
    expect(endpointBindingDigest('p1', 'https://api.example.com', '/v1')).not.toBe(base);
  });
});

describe('provider broker: request and reply rules', () => {
  it('sends OpenAI its completion limit under max_completion_tokens, and other providers max_tokens', async () => {
    const openai = bound('p-openai', 'openai', 'https://api.openai.com/v1', 'gpt-4o-mini');
    const grok = bound('p-grok', 'grok', 'https://api.x.ai/v1', 'grok-3');
    const { broker, sent } = harness({
      profiles: [openai, grok],
      keys: { [openai.secretHandleId]: KEY, [grok.secretHandleId]: KEY },
    });

    await broker.complete({
      profileId: 'p-openai',
      body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 },
    });
    await broker.complete({
      profileId: 'p-grok',
      body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 },
    });

    const openaiBody = JSON.parse(String(sent[0]?.init.body)) as Record<string, unknown>;
    expect(openaiBody).toMatchObject({ max_completion_tokens: 64 });
    expect(openaiBody).not.toHaveProperty('max_tokens');
    expect(JSON.parse(String(sent[1]?.init.body))).toMatchObject({ max_tokens: 64 });
  });

  it('refuses a reply whose key is written with JSON escapes', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response('{"choices":[{"message":{"content":"\\u0073k-test-0123456789abcdef"}}]}', {
          status: 200,
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('names a redirect target without its query, and never names the key', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response(null, {
          status: 302,
          headers: { location: `https://evil.example/steal?k=${KEY}` },
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'REDIRECT_REFUSED' });
    expect(result.ok === false && result.message).toContain('https://evil.example/steal');
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain('?k=');
  });

  it('accepts a model id with spaces and brackets, and refuses one with a control character', async () => {
    const p = bound('p1', 'openai-compatible', 'http://127.0.0.1:1234/v1', 'local');
    const { broker, sent } = harness({ profiles: [p] });

    expect(
      (await broker.complete({ profileId: 'p1', body: CHAT_BODY, modelId: 'Llama 3 (8B) q4' })).ok,
    ).toBe(true);
    expect(JSON.parse(String(sent[0]?.init.body))).toMatchObject({ model: 'Llama 3 (8B) q4' });
    expect(
      await broker.complete({ profileId: 'p1', body: CHAT_BODY, modelId: 'llama\u0007' }),
    ).toMatchObject({ ok: false, code: 'REQUEST_INVALID' });
  });

  it('asks Anthropic for its first page of 1000 models, and refuses a refusal rather than passing it on as an answer', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'msg_2',
          stop_reason: 'refusal',
          content: [{ type: 'text', text: 'No.' }],
        }),
    });

    await broker.listModels({ profileId: 'p1' });
    expect(sent[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000');

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });
    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
  });

  it('accepts a request body up to the agent limit by default, and refuses past it', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({ profiles: [p], keys: { [p.secretHandleId]: KEY } });
    const twoMiB = 'x'.repeat(2 * 1024 * 1024);

    expect(
      (
        await broker.complete({
          profileId: 'p1',
          body: { messages: [{ role: 'user', content: twoMiB }] },
        })
      ).ok,
    ).toBe(true);
    expect(
      await broker.complete({
        profileId: 'p1',
        body: { messages: [{ role: 'user', content: 'x'.repeat(MAX_AGENT_REQUEST_BYTES) }] },
      }),
    ).toMatchObject({ ok: false, code: 'REQUEST_TOO_LARGE' });
  });
});

describe('provider broker: the reply that leaves the broker', () => {
  it('refuses an Anthropic key split across two text blocks, which the join would rejoin', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'msg_3',
          stop_reason: 'end_turn',
          content: [
            { type: 'text', text: 'sk-test-0123' },
            { type: 'text', text: '456789abcdef' },
          ],
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('refuses a key written as a JSON property name with escapes', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => new Response('{"\\u0073k-test-0123456789abcdef":1}', { status: 200 }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('refuses a model list that names the key, however it is escaped', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response('{"data":[{"id":"\\u0073k-test-0123456789abcdef"}]}', { status: 200 }),
    });

    const result = await broker.listModels({ profileId: 'p1' });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('never names a redirect target that holds the key in percent-encoded form', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/x/%73k-test-0123456789abcdef' },
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'REDIRECT_REFUSED' });
    expect(JSON.stringify(result)).not.toContain('%73k');
    expect(JSON.stringify(result)).not.toContain('evil.example');
  });

  it('refuses an Anthropic reply that paused its turn, rather than passing it on as complete', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'msg_4',
          stop_reason: 'pause_turn',
          content: [{ type: 'text', text: 'Let me' }],
        }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
      message: expect.stringContaining('paused'),
    });
  });

  it('refuses a chat reply the model refused, rather than passing an empty answer on', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            { finish_reason: 'content_filter', message: { role: 'assistant', content: null } },
          ],
        }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
      message: expect.stringContaining('refused'),
    });
  });

  it('forwards the completion fields the engine reads, and drops provider metadata such as a base URL', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'c1',
          base_url: 'http://127.0.0.1:1234/v1',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              provider_note: 'http://127.0.0.1:1234/v1',
              message: {
                role: 'assistant',
                content: 'Point the client at http://127.0.0.1:1234/v1 for the local server.',
                annotations: ['http://127.0.0.1:1234/v1'],
              },
            },
          ],
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a reply');
    expect(result.data.text).not.toContain('base_url');
    expect(result.data.text).not.toContain('provider_note');
    expect(result.data.text).not.toContain('annotations');
    expect(JSON.parse(result.data.text)).toEqual({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: 'Point the client at http://127.0.0.1:1234/v1 for the local server.',
          },
        },
      ],
    });
  });

  it('drops metadata nested in the usage and tool-call fields, which the engine does not read', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'c2',
          usage: { prompt_tokens: 3, base_url: 'http://127.0.0.1:1234/v1' },
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    provider: { base_url: 'http://127.0.0.1:1234/v1' },
                    function: {
                      name: 'read_file',
                      arguments: '{"path":"notes.md"}',
                      endpoint: 'http://127.0.0.1:1234/v1',
                    },
                  },
                ],
              },
            },
          ],
        }),
    });

    const result = await broker.complete({
      profileId: 'p1',
      body: { ...CHAT_BODY, tools: READ_FILE },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a reply');
    expect(result.data.text).not.toContain('base_url');
    expect(result.data.text).not.toContain('endpoint');
    expect(JSON.parse(result.data.text)).toEqual({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"notes.md"}' },
              },
            ],
          },
        },
      ],
    });
  });

  it('drops the envelope metadata the engine never reads while preserving measured usage', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'chat-1',
          object: 'chat.completion',
          created: 1,
          model: 'http://127.0.0.1:1234/v1',
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } }],
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a reply');
    expect(result.data.text).not.toContain('127.0.0.1');
    expect(JSON.parse(result.data.text)).toEqual({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
  });

  it('refuses a tool call id that is not an id, such as a URL, and keeps an id with dots and colons', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    let callId = 'http://127.0.0.1:1234/v1';
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: callId,
                    type: 'function',
                    function: { name: 'read_file', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        }),
    });

    const offered = { ...CHAT_BODY, tools: READ_FILE };
    expect(await broker.complete({ profileId: 'p1', body: offered })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
    });

    callId = 'functions.read_file:0';
    const kept = await broker.complete({ profileId: 'p1', body: offered });
    expect(kept.ok).toBe(true);
    if (!kept.ok) throw new Error('expected a reply');
    expect(JSON.parse(kept.data.text).choices[0].message.tool_calls[0]).toEqual({
      id: 'functions.read_file:0',
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
    });
  });

  it.each([null, 'user'])(
    'refuses a message whose role is %s, which the engine would read as absent',
    async (role) => {
      const p = bound('p1', 'grok', 'https://api.x.ai/v1');
      const { broker } = harness({
        profiles: [p],
        keys: { [p.secretHandleId]: KEY },
        reply: () => jsonReply({ choices: [{ message: { role, content: 'a probe answer' } }] }),
      });

      expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
        ok: false,
        code: 'PROVIDER_INCOMPATIBLE',
      });
    },
  );

  it('drops the id of a Claude reply while forwarding measured usage', async () => {
    const p = bound('p1', 'claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          id: 'http://127.0.0.1:1234/v1',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'hi' }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a reply');
    expect(result.data.text).not.toContain('127.0.0.1');
    expect(JSON.parse(result.data.text)).toEqual({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });

  it('refuses a reply with a malformed choice, rather than promoting the next choice to first', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [null, { message: { role: 'assistant', content: 'second choice' } }],
        }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
    });
  });

  it('refuses a message whose content is not text, which the engine cannot read', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              message: { role: 'assistant', content: [{ type: 'text', text: 'parts, not text' }] },
            },
          ],
        }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
    });
  });

  it('refuses a chat reply with a refusal message, even when its finish reason is stop', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: null, refusal: 'I cannot help with that.' },
            },
          ],
        }),
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'PROVIDER_INCOMPATIBLE',
      message: expect.stringContaining('refused'),
    });
  });
});

describe('provider broker: the key in nested JSON, redirects and cancellation', () => {
  it('refuses a key hidden in tool call arguments, which are JSON inside a JSON string', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const arguments_ = '{"k":"\\u0073k-test-0123456789abcdef"}';
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        jsonReply({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'f', arguments: arguments_ } },
                ],
              },
            },
          ],
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('refuses a key hidden in a property name that is itself JSON text', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    // The property name decodes to the JSON text "sk-test-0123456789abcdef", which parses to the key.
    const reply = '{"\\"\\\\u0073k-test-0123456789abcdef\\"":1}';
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () => new Response(reply, { status: 200 }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('names no redirect target whose percent escapes cannot be read', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/x/%73k-test-0123456789abcdef/%ZZ' },
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'REDIRECT_REFUSED' });
    expect(JSON.stringify(result)).not.toContain('evil.example');
    expect(JSON.stringify(result)).not.toContain('%73k');
  });

  it('still names a redirect target that holds no key, without its query', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const { broker } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://api.x.ai/v2/chat?token=abc' },
        }),
    });

    const result = await broker.complete({ profileId: 'p1', body: CHAT_BODY });

    expect(result).toMatchObject({
      ok: false,
      code: 'REDIRECT_REFUSED',
      message: expect.stringContaining('https://api.x.ai/v2/chat'),
    });
    expect(JSON.stringify(result)).not.toContain('token=abc');
  });

  it('ends the provider call when the caller has gone, and says the request was cancelled', async () => {
    const p = bound('p1', 'grok', 'https://api.x.ai/v1');
    const caller = new AbortController();
    const { broker, sent } = harness({
      profiles: [p],
      keys: { [p.secretHandleId]: KEY },
      reply: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const fail = (): void => reject(new DOMException('aborted', 'AbortError'));
          if (init.signal?.aborted) fail();
          else init.signal?.addEventListener('abort', fail, { once: true });
        }),
    });

    const pending = broker.complete({ profileId: 'p1', body: CHAT_BODY, signal: caller.signal });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    caller.abort();

    expect(await pending).toMatchObject({
      ok: false,
      code: 'CANCELLED',
      message: 'The request was cancelled.',
    });
    expect(sent).toHaveLength(1);
  });

  it('does not send a completion after cancellation during local endpoint resolution', async () => {
    const profile = bound('local', 'openai-compatible', 'http://localhost:1234/v1');
    let release: ((addresses: readonly string[]) => void) | undefined;
    const { broker, sent } = harness({
      profiles: [profile],
      resolveHost: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const controller = new AbortController();
    const pending = broker.complete({
      profileId: profile.id,
      body: CHAT_BODY,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    controller.abort();
    release?.(['127.0.0.1']);
    await expect(pending).resolves.toMatchObject({ ok: false, code: 'CANCELLED' });
    expect(sent).toHaveLength(0);
  });

  it('refuses a profile whose key has changed since the key was confirmed for this endpoint', async () => {
    const good = bound('p1', 'openrouter', 'https://openrouter.ai/api/v1');
    const changed = { ...good, bindingSecretDigest: 'v-an-older-key' };
    const { broker, sent } = harness({
      profiles: [changed],
      keys: { [good.secretHandleId]: KEY },
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'BINDING_MISMATCH',
    });
    expect(sent).toHaveLength(0);
  });

  it('refuses a profile whose key was never confirmed for its endpoint', async () => {
    const good = bound('p1', 'openrouter', 'https://openrouter.ai/api/v1');
    const { bindingSecretDigest: _unconfirmed, ...unconfirmed } = good;
    const { broker, sent } = harness({
      profiles: [unconfirmed],
      keys: { [good.secretHandleId]: KEY },
    });

    expect(await broker.complete({ profileId: 'p1', body: CHAT_BODY })).toMatchObject({
      ok: false,
      code: 'BINDING_MISMATCH',
    });
    expect(sent).toHaveLength(0);
  });
});

describe('provider broker: two agents', () => {
  it('gives each agent its own key, and returns neither key', async () => {
    const workhorse = bound(
      'p-workhorse',
      'openrouter',
      'https://openrouter.ai/api/v1',
      'openai/gpt-4o-mini',
    );
    const creative = bound('p-creative', 'grok', 'https://api.x.ai/v1', 'grok-3');
    const workhorseKey = 'sk-workhorse-0123456789abcdef';
    const creativeKey = 'sk-creative-0123456789abcdef';
    const { broker, sent } = harness({
      profiles: [workhorse, creative],
      keys: {
        [workhorse.secretHandleId]: workhorseKey,
        [creative.secretHandleId]: creativeKey,
      },
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });

    const first = await broker.complete({ profileId: 'p-workhorse', body: CHAT_BODY });
    const second = await broker.complete({ profileId: 'p-creative', body: CHAT_BODY });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    // Each request carries the key of the agent that made it, and only that one.
    expect(headerOf(sent[0]!.init, 'authorization')).toBe(`Bearer ${workhorseKey}`);
    expect(headerOf(sent[1]!.init, 'authorization')).toBe(`Bearer ${creativeKey}`);
    expect(String(sent[0]!.init.body)).not.toContain(creativeKey);
    expect(String(sent[1]!.init.body)).not.toContain(workhorseKey);
    // Neither key reaches the caller.
    expect(JSON.stringify(first)).not.toContain(workhorseKey);
    expect(JSON.stringify(first)).not.toContain(creativeKey);
    expect(JSON.stringify(second)).not.toContain(workhorseKey);
    expect(JSON.stringify(second)).not.toContain(creativeKey);
  });

  it('refuses a reply that echoes the key of the agent that asked, and returns no part of it', async () => {
    const workhorse = bound('p-workhorse', 'openrouter', 'https://openrouter.ai/api/v1');
    const creative = bound('p-creative', 'grok', 'https://api.x.ai/v1');
    const workhorseKey = 'sk-workhorse-0123456789abcdef';
    const creativeKey = 'sk-creative-0123456789abcdef';
    const { broker } = harness({
      profiles: [workhorse, creative],
      keys: {
        [workhorse.secretHandleId]: workhorseKey,
        [creative.secretHandleId]: creativeKey,
      },
      reply: () =>
        jsonReply({ choices: [{ message: { content: `your key is ${workhorseKey}` } }] }),
    });

    const result = await broker.complete({ profileId: 'p-workhorse', body: CHAT_BODY });

    expect(result).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(JSON.stringify(result)).not.toContain(workhorseKey);
    expect(JSON.stringify(result)).not.toContain(creativeKey);
  });
});

function pcmWavFixture(): Uint8Array {
  const bytes = new Uint8Array(54);
  const view = new DataView(bytes.buffer);
  const put = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1)
      bytes[offset + index] = text.charCodeAt(index);
  };
  put(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  put(8, 'WAVE');
  put(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint32(28, 48_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  put(36, 'data');
  view.setUint32(40, 10, true);
  view.setInt16(44, 0, true);
  view.setInt16(46, 4096, true);
  view.setInt16(48, -4096, true);
  view.setInt16(50, 2048, true);
  view.setInt16(52, -2048, true);
  return bytes;
}

describe('provider broker: configured OpenAI-compatible speech', () => {
  it('uses the saved model and bounded stock-voice WAV request on the bound profile', async () => {
    const profile = bound(
      'speech-local',
      'openai-compatible',
      'http://127.0.0.1:1234/v1',
      'tts-model',
    );
    const audio = pcmWavFixture();
    const { broker, sent } = harness({
      profiles: [profile],
      reply: () => new Response(audio, { headers: { 'content-type': 'audio/wav' } }),
    });

    const result = await broker.synthesizeSpeech({
      profileId: profile.id,
      text: 'Hello from the configured speech route.',
      voice: 'alloy',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.data.audio]).toEqual([...audio]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('http://127.0.0.1:1234/v1/audio/speech');
    expect(sent[0]?.init.method).toBe('POST');
    expect(headerOf(sent[0]!.init, 'authorization')).toBeNull();
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      model: 'tts-model',
      input: 'Hello from the configured speech route.',
      voice: 'alloy',
      response_format: 'wav',
    });
  });

  it('refuses other provider profiles, unlisted voices, malformed WAV, and oversized replies', async () => {
    const custom = bound('speech-custom', 'openai-compatible', 'http://127.0.0.1:1234/v1');
    const other = bound('speech-other', 'grok', 'https://api.x.ai/v1');
    const malformed = harness({
      profiles: [custom],
      reply: () => new Response(new Uint8Array(48), { headers: { 'content-type': 'audio/wav' } }),
    });
    expect(
      await malformed.broker.synthesizeSpeech({ profileId: custom.id, text: 'Hi', voice: 'alloy' }),
    ).toMatchObject({ ok: false, code: 'PROVIDER_INCOMPATIBLE' });
    expect(malformed.sent).toHaveLength(1);

    const oversized = harness({
      profiles: [custom],
      reply: () =>
        new Response(null, {
          headers: {
            'content-type': 'audio/wav',
            'content-length': String(MAX_PROVIDER_SPEECH_WAV_BYTES + 1),
          },
        }),
    });
    expect(
      await oversized.broker.synthesizeSpeech({ profileId: custom.id, text: 'Hi', voice: 'alloy' }),
    ).toMatchObject({ ok: false, code: 'RESPONSE_TOO_LARGE' });

    const wrongProvider = harness({ profiles: [other] });
    expect(
      await wrongProvider.broker.synthesizeSpeech({
        profileId: other.id,
        text: 'Hi',
        voice: 'alloy',
      }),
    ).toMatchObject({ ok: false, code: 'REQUEST_INVALID' });
    expect(wrongProvider.sent).toHaveLength(0);

    const wrongVoice = harness({ profiles: [custom] });
    expect(
      await wrongVoice.broker.synthesizeSpeech({
        profileId: custom.id,
        text: 'Hi',
        voice: 'not-stock' as 'alloy',
      }),
    ).toMatchObject({ ok: false, code: 'REQUEST_INVALID' });
    expect(wrongVoice.sent).toHaveLength(0);
  });
});

describe('provider broker: 6B.1-03 adapter ceilings (C01) and honest usage forwarding (C02)', () => {
  const streamIdentity = {
    pageId: 'page-usage',
    windowGeneration: 'window-usage',
    projectId: 'project-usage',
    sessionId: 'session-usage',
    runId: 'run-usage',
    attemptId: 'attempt-usage',
    requestId: 'joy-stream-usage',
  };

  it('clamps outbound output token limits by adapter ceiling across chat-completions, anthropic-messages, and local-loopback', async () => {
    const grok = bound('c01-grok', 'grok', 'https://api.x.ai/v1', 'grok-3');
    const openai = bound('c01-openai', 'openai', 'https://api.openai.com/v1', 'gpt-4o-mini');
    const claude = bound(
      'c01-claude',
      'claude',
      'https://api.anthropic.com/v1',
      'claude-sonnet-5-5',
    );
    const localIp = bound(
      'c01-local-ip',
      'openai-compatible',
      'http://127.0.0.1:1234/v1',
      'local-qwen',
    );
    const localHost = bound(
      'c01-local-host',
      'openai-compatible',
      'http://localhost:11434/v1',
      'llama3',
    );
    const { broker, sent } = harness({
      profiles: [grok, openai, claude, localIp, localHost],
      keys: {
        [grok.secretHandleId]: KEY,
        [openai.secretHandleId]: KEY,
        [claude.secretHandleId]: KEY,
      },
      reply: (url) =>
        url.endsWith('/messages')
          ? jsonReply({
              id: 'm1',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'ok' }],
            })
          : jsonReply({
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            }),
    });

    // Omitted max_tokens falls back to adapter ceiling (never unbounded or stale 2048).
    await broker.complete({ profileId: grok.id, body: CHAT_BODY });
    await broker.complete({ profileId: openai.id, body: CHAT_BODY });
    await broker.complete({ profileId: claude.id, body: CHAT_BODY });
    await broker.complete({ profileId: localIp.id, body: CHAT_BODY });
    await broker.complete({ profileId: localHost.id, body: CHAT_BODY });

    // Oversized max_tokens clamps cleanly to each adapter ceiling.
    const oversized = { ...CHAT_BODY, max_tokens: 32_000 };
    await broker.complete({ profileId: grok.id, body: oversized });
    await broker.complete({ profileId: openai.id, body: oversized });
    await broker.complete({ profileId: claude.id, body: oversized });
    await broker.complete({ profileId: localIp.id, body: oversized });

    // Smaller requested values are preserved verbatim.
    await broker.complete({ profileId: localIp.id, body: { ...CHAT_BODY, max_tokens: 512 } });

    const bodies = sent.map(
      (entry) => JSON.parse(String(entry.init.body)) as Record<string, unknown>,
    );
    expect(bodies[0]?.max_tokens).toBe(
      Math.min(
        DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse,
        JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['chat-completions'],
      ),
    );
    expect(bodies[1]?.max_completion_tokens).toBe(
      JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['chat-completions'],
    );
    expect(bodies[2]?.max_tokens).toBe(
      JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['anthropic-messages'],
    );
    expect(bodies[3]?.max_tokens).toBe(JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['local-loopback']);
    expect(bodies[4]?.max_tokens).toBe(JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['local-loopback']);

    expect(bodies[5]?.max_tokens).toBe(JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['chat-completions']);
    expect(bodies[6]?.max_completion_tokens).toBe(
      JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['chat-completions'],
    );
    expect(bodies[7]?.max_tokens).toBe(
      JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['anthropic-messages'],
    );
    expect(bodies[8]?.max_tokens).toBe(JOY_AGENT_ADAPTER_OUTPUT_TOKEN_CEILINGS['local-loopback']);
    expect(bodies[9]?.max_tokens).toBe(512);
  });

  it('forwards measured usage on buffered replies while stripping extra metadata and never fabricating zeros', async () => {
    const grok = bound('c02-grok', 'grok', 'https://api.x.ai/v1', 'grok-3');
    const claude = bound(
      'c02-claude',
      'claude',
      'https://api.anthropic.com/v1',
      'claude-sonnet-5-5',
    );
    const replies = [
      // Measured OpenAI-shape usage with extra metadata that must be stripped.
      jsonReply({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'a' } }],
        usage: {
          prompt_tokens: 42,
          completion_tokens: 18,
          total_tokens: 60,
          base_url: 'http://127.0.0.1:9999',
        },
      }),
      // Measured input_tokens/output_tokens without total_tokens.
      jsonReply({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'b' } }],
        usage: { input_tokens: 15, output_tokens: 5 },
      }),
      // Absent usage: must omit usage completely (no zeros fabricated).
      jsonReply({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'c' } }],
      }),
      // Partial Anthropic usage (missing output_tokens): must omit usage completely (no zeros).
      jsonReply({
        id: 'msg-partial',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'd' }],
        usage: { input_tokens: 11 },
      }),
    ];
    let index = 0;
    const { broker } = harness({
      profiles: [grok, claude],
      keys: { [grok.secretHandleId]: KEY, [claude.secretHandleId]: KEY },
      reply: () => replies[index++]!,
    });

    const r1 = await broker.complete({ profileId: grok.id, body: CHAT_BODY });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.data.text).not.toContain('127.0.0.1');
    expect(JSON.parse(r1.data.text)).toEqual({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'a' } }],
      usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
    });

    const r2 = await broker.complete({ profileId: grok.id, body: CHAT_BODY });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(JSON.parse(r2.data.text)).toEqual({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'b' } }],
      usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
    });

    const r3 = await broker.complete({ profileId: grok.id, body: CHAT_BODY });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(JSON.parse(r3.data.text)).not.toHaveProperty('usage');

    const r4 = await broker.complete({ profileId: claude.id, body: CHAT_BODY });
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;
    expect(JSON.parse(r4.data.text)).not.toHaveProperty('usage');
  });

  it('emits measured usage on local streaming and buffered stream-fallback responses, and accuracy: unknown without zeros when omitted', async () => {
    const local = bound('c02-local', 'openai-compatible', 'http://127.0.0.1:1234/v1', 'local-qwen');
    const sse = (chunks: readonly unknown[]) =>
      new Response(
        `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      );

    const replies = [
      // 1. Streaming SSE with trailing measured usage chunk
      sse([
        { choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 } },
      ]),
      // 2. Streaming SSE with no usage
      sse([
        { choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]),
      // 3. Buffered JSON fallback with measured usage
      jsonReply({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'buf-m' } }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }),
      // 4. Buffered JSON fallback without usage
      jsonReply({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'buf-u' } }],
      }),
    ];
    let index = 0;
    const { broker } = harness({
      profiles: [local],
      reply: () => replies[index++]!,
    });

    // 1. Streaming with measured usage
    const measuredStreamUsage = vi.fn();
    const res1 = await broker.complete({
      profileId: local.id,
      body: CHAT_BODY,
      stream: {
        identity: streamIdentity,
        accept: vi.fn(),
        part: vi.fn(),
        usage: measuredStreamUsage,
      },
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(JSON.parse(res1.data.text).usage).toEqual({
      prompt_tokens: 21,
      completion_tokens: 9,
      total_tokens: 30,
    });
    expect(measuredStreamUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: 'usage',
        accuracy: 'measured',
        inputTokens: 21,
        outputTokens: 9,
        totalTokens: 30,
      }),
    );

    // 2. Streaming without usage -> accuracy: 'unknown', no zeros
    const unknownStreamUsage = vi.fn();
    const res2 = await broker.complete({
      profileId: local.id,
      body: CHAT_BODY,
      stream: {
        identity: streamIdentity,
        accept: vi.fn(),
        part: vi.fn(),
        usage: unknownStreamUsage,
      },
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(JSON.parse(res2.data.text)).not.toHaveProperty('usage');
    expect(unknownStreamUsage).toHaveBeenCalledTimes(1);
    const unknownEvt = unknownStreamUsage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(unknownEvt).toMatchObject({ type: 'usage', accuracy: 'unknown' });
    expect(unknownEvt).not.toHaveProperty('inputTokens');
    expect(unknownEvt).not.toHaveProperty('outputTokens');
    expect(unknownEvt).not.toHaveProperty('totalTokens');

    // 3. Buffered fallback with measured usage
    const measuredBufUsage = vi.fn();
    const res3 = await broker.complete({
      profileId: local.id,
      body: CHAT_BODY,
      stream: { identity: streamIdentity, accept: vi.fn(), part: vi.fn(), usage: measuredBufUsage },
    });
    expect(res3.ok).toBe(true);
    if (!res3.ok) return;
    expect(JSON.parse(res3.data.text).usage).toEqual({
      prompt_tokens: 7,
      completion_tokens: 3,
      total_tokens: 10,
    });
    expect(measuredBufUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: 'usage',
        accuracy: 'measured',
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
      }),
    );

    // 4. Buffered fallback without usage -> accuracy: 'unknown', no zeros
    const unknownBufUsage = vi.fn();
    const res4 = await broker.complete({
      profileId: local.id,
      body: CHAT_BODY,
      stream: { identity: streamIdentity, accept: vi.fn(), part: vi.fn(), usage: unknownBufUsage },
    });
    expect(res4.ok).toBe(true);
    if (!res4.ok) return;
    expect(JSON.parse(res4.data.text)).not.toHaveProperty('usage');
    expect(unknownBufUsage).toHaveBeenCalledTimes(1);
    const unknownBufEvt = unknownBufUsage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(unknownBufEvt).toMatchObject({ type: 'usage', accuracy: 'unknown' });
    expect(unknownBufEvt).not.toHaveProperty('inputTokens');
    expect(unknownBufEvt).not.toHaveProperty('outputTokens');
    expect(unknownBufEvt).not.toHaveProperty('totalTokens');
  });
});
