import { describe, expect, it, vi } from 'vitest';
import { createMemorySecretStore } from '@joy-media/provider-sdk';
import {
  createProviderBroker,
  endpointBindingDigest,
  type BrokerProfile,
} from './provider-broker.js';

function boundStrata(
  id: string,
  baseUrl: string,
  overrides: Partial<BrokerProfile> = {},
): BrokerProfile {
  const url = new URL(baseUrl);
  return {
    id,
    provider: 'strata',
    baseUrl,
    modelId: 'nemochonk-95b',
    secretHandleId: `handle-${id}`,
    bindingDigest: endpointBindingDigest(id, url.origin, url.pathname.replace(/\/+$/, '')),
    bindingSecretDigest: `v-handle-${id}`,
    ...overrides,
  };
}

function jsonReply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeHarness(options: {
  profile: BrokerProfile;
  apiKey?: string;
  reply: (url: string, init: RequestInit) => Response | Promise<Response>;
  timeoutMs?: { complete?: number; control?: number; strataComplete?: number; strataIdle?: number };
}) {
  const sent: { url: string; init: RequestInit }[] = [];
  const secrets = createMemorySecretStore();
  if (options.apiKey !== undefined) {
    void secrets.set(options.profile.secretHandleId, options.apiKey);
  }
  const broker = createProviderBroker({
    store: {
      getProfile: (id) => (id === options.profile.id ? options.profile : undefined),
      isDisabledLegacy: () => false,
      markCredentialUnavailable: () => undefined,
      secretVersion: (handleId) => `v-${handleId}`,
    },
    secrets,
    fetch: async (url, init) => {
      sent.push({ url, init });
      return options.reply(url, init);
    },
    resolveHost: async (host) => (host === 'localhost' ? ['127.0.0.1'] : []),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return { broker, sent };
}

const STREAM_IDENTITY = {
  pageId: 'page-1',
  windowGeneration: 'window-1',
  projectId: 'project-1',
  sessionId: 'session-1',
  runId: 'run-1',
  attemptId: 'attempt-1',
  requestId: 'req-1',
};

const READ_TOOL = [{ type: 'function', function: { name: 'joy_read', parameters: {} } }];

describe('provider broker: strata-local adapter', () => {
  it('uses strata-local 16K default ceiling and dynamically scales up to 32,768 when model advertises higher limit.output', async () => {
    const defaultProfile = boundStrata('strata-default', 'http://127.0.0.1:8080/v1');
    const defaultHarness = makeHarness({
      profile: defaultProfile,
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });
    expect(
      (
        await defaultHarness.broker.complete({
          profileId: defaultProfile.id,
          body: { messages: [{ role: 'user', content: 'hi' }] },
        })
      ).ok,
    ).toBe(true);
    expect(JSON.parse(String(defaultHarness.sent[0]?.init.body))).toMatchObject({
      max_tokens: 16_384,
      model: 'nemochonk-95b',
    });

    const largeProfile = boundStrata('strata-large', 'http://127.0.0.1:8080/v1', {
      maxOutputTokens: 65_536,
    });
    const largeHarness = makeHarness({
      profile: largeProfile,
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });
    expect(
      (
        await largeHarness.broker.complete({
          profileId: largeProfile.id,
          body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 32_768 },
        })
      ).ok,
    ).toBe(true);
    expect(JSON.parse(String(largeHarness.sent[0]?.init.body))).toMatchObject({
      max_tokens: 32_768,
    });
  });

  it('maps probe to reasoning_effort=none with max_tokens<=16, off to none, and effort+budget on turns', async () => {
    const profile = boundStrata('strata-effort', 'http://127.0.0.1:8080/v1', {
      reasoningBudgetTokens: 2048,
    });
    const { broker, sent } = makeHarness({
      profile,
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });

    await broker.complete({
      profileId: profile.id,
      purpose: 'probe',
      body: { messages: [{ role: 'user', content: 'ping' }], max_tokens: 512 },
    });
    await broker.complete({
      profileId: profile.id,
      body: { messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'off' },
    });
    await broker.complete({
      profileId: profile.id,
      body: { messages: [{ role: 'user', content: 'plan' }], reasoning_effort: 'high' },
    });
    await broker.complete({
      profileId: profile.id,
      body: {
        messages: [{ role: 'user', content: 'plan' }],
        reasoning_effort: 'low',
        reasoning_budget_tokens: 512,
      },
    });

    const probeBody = JSON.parse(String(sent[0]?.init.body)) as Record<string, unknown>;
    expect(probeBody.reasoning_effort).toBe('none');
    expect(probeBody.max_tokens).toBe(16);

    const offBody = JSON.parse(String(sent[1]?.init.body)) as Record<string, unknown>;
    expect(offBody.reasoning_effort).toBe('none');
    expect(offBody).not.toHaveProperty('reasoning_budget_tokens');

    const highBody = JSON.parse(String(sent[2]?.init.body)) as Record<string, unknown>;
    expect(highBody.reasoning_effort).toBe('high');
    expect(highBody.reasoning_budget_tokens).toBe(2048);

    const lowBody = JSON.parse(String(sent[3]?.init.body)) as Record<string, unknown>;
    expect(lowBody.reasoning_effort).toBe('low');
    expect(lowBody.reasoning_budget_tokens).toBe(2048);
  });

  it('preserves reasoning_content across streamed tool-call continuations for Strata KV cache hits', async () => {
    const profile = boundStrata('strata-kv', 'http://127.0.0.1:8080/v1');
    let callIndex = 0;
    const chunk = (delta: unknown, finishReason: string | null = null) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

    const { broker, sent } = makeHarness({
      profile,
      reply: () => {
        callIndex += 1;
        if (callIndex === 1) {
          return new Response(
            chunk({ reasoning_content: 'thinking-step-1' }) +
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_strata_1',
                    type: 'function',
                    function: { name: 'joy_read', arguments: '{}' },
                  },
                ],
              }) +
              chunk({}, 'tool_calls') +
              'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return jsonReply({ choices: [{ message: { role: 'assistant', content: 'done' } }] });
      },
    });

    const first = await broker.complete({
      profileId: profile.id,
      body: { messages: [{ role: 'user', content: 'inspect' }], tools: READ_TOOL },
      stream: { identity: STREAM_IDENTITY, accept: vi.fn(), part: vi.fn() },
    });
    expect(first.ok).toBe(true);
    const firstMsg = first.ok ? JSON.parse(first.data.text).choices[0].message : undefined;
    expect(firstMsg).not.toHaveProperty('reasoning_content');

    const second = await broker.complete({
      profileId: profile.id,
      body: {
        messages: [
          { role: 'user', content: 'inspect' },
          firstMsg,
          { role: 'tool', tool_call_id: 'call_strata_1', content: '{"ok":true}' },
        ],
        tools: READ_TOOL,
      },
    });
    expect(second.ok).toBe(true);
    const secondPayload = JSON.parse(String(sent[1]?.init.body));
    expect(secondPayload.messages[1].reasoning_content).toBe('thinking-step-1');
  });

  it('enforces allowExplicitLanBridge for RFC1918 LAN Strata addresses', async () => {
    const refusedProfile = boundStrata('strata-lan-no', 'http://10.99.99.2:8080/v1', {
      allowExplicitLanBridge: false,
    });
    const refused = makeHarness({
      profile: refusedProfile,
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });
    expect(
      await refused.broker.complete({
        profileId: refusedProfile.id,
        body: { messages: [{ role: 'user', content: 'hi' }] },
      }),
    ).toMatchObject({ ok: false, code: 'ENDPOINT_REFUSED' });
    expect(refused.sent).toHaveLength(0);

    const allowedProfile = boundStrata('strata-lan-yes', 'http://10.99.99.2:8080/v1', {
      allowExplicitLanBridge: true,
    });
    const allowed = makeHarness({
      profile: allowedProfile,
      reply: () => jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
    });
    expect(
      await allowed.broker.complete({
        profileId: allowedProfile.id,
        body: { messages: [{ role: 'user', content: 'hi' }] },
      }),
    ).toMatchObject({ ok: true });
    expect(allowed.sent).toHaveLength(1);
  });

  it('resets Strata SSE stream idle timer on comment keep-alives', async () => {
    const profile = boundStrata('strata-keepalive', 'http://127.0.0.1:8080/v1');
    const encoder = new TextEncoder();
    const { broker } = makeHarness({
      profile,
      timeoutMs: { strataComplete: 80, strataIdle: 80 },
      reply: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(() => controller.enqueue(encoder.encode(': keep-alive\n\n')), 40);
              setTimeout(() => controller.enqueue(encoder.encode(': keep-alive\n\n')), 80);
              setTimeout(() => {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      choices: [{ index: 0, delta: { content: 'alive' }, finish_reason: null }],
                    })}\n\n` +
                      `data: ${JSON.stringify({
                        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                      })}\n\n` +
                      'data: [DONE]\n\n',
                  ),
                );
                controller.close();
              }, 120);
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    });

    const result = await broker.complete({
      profileId: profile.id,
      body: { messages: [{ role: 'user', content: 'wait' }] },
      stream: { identity: STREAM_IDENTITY, accept: vi.fn(), part: vi.fn() },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(JSON.parse(result.data.text).choices[0].message.content).toBe('alive');
    }
  });

  it('falls back to DPAPI local-bridge Strata API key when profile secret is placeholder not-provided', async () => {
    const profile = boundStrata('strata-fallback', 'http://127.0.0.1:8080/v1');
    const sent: { url: string; init: RequestInit }[] = [];
    const secrets = createMemorySecretStore();
    await secrets.set(profile.secretHandleId, 'not-provided');
    const broker = createProviderBroker({
      store: {
        getProfile: (id) => (id === profile.id ? profile : undefined),
        isDisabledLegacy: () => false,
        markCredentialUnavailable: () => undefined,
        secretVersion: (handleId) => `v-${handleId}`,
      },
      secrets,
      getStrataApiKeyFallback: async () => 'dpapi-strata-secret-123',
      fetch: async (url, init) => {
        sent.push({ url, init });
        return jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
      },
      resolveHost: async () => ['127.0.0.1'],
    });

    const res = await broker.complete({
      profileId: profile.id,
      body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.ok).toBe(true);
    const headers = new Headers(sent[0]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer dpapi-strata-secret-123');
  });

  it('enforces local-only privacy mode: blocks LAN Strata bridge while allowing loopback Strata', async () => {
    const lanProfile = boundStrata('strata-lan', 'http://192.168.1.50:8080/v1', {
      allowExplicitLanBridge: true,
    });
    const loopProfile = boundStrata('strata-loop', 'http://127.0.0.1:8080/v1');
    const secrets = createMemorySecretStore();
    const broker = createProviderBroker({
      store: {
        getProfile: (id) =>
          id === lanProfile.id ? lanProfile : id === loopProfile.id ? loopProfile : undefined,
        isDisabledLegacy: () => false,
        markCredentialUnavailable: () => undefined,
        secretVersion: (handleId) => `v-${handleId}`,
      },
      secrets,
      isLocalOnly: () => true,
      fetch: async () =>
        jsonReply({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
      resolveHost: async () => ['127.0.0.1'],
    });

    const lanRes = await broker.complete({
      profileId: lanProfile.id,
      body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(lanRes.ok).toBe(false);
    if (!lanRes.ok) {
      expect(lanRes.code).toBe('ENDPOINT_REFUSED');
      expect(lanRes.message).toMatch(/local-only/i);
    }

    const loopRes = await broker.complete({
      profileId: loopProfile.id,
      body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(loopRes.ok).toBe(true);
  });
});
