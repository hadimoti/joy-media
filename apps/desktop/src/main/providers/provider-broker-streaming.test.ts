import { describe, expect, it, vi } from 'vitest';
import type { JoyCodeStreamEvent, JoyCodeStreamIdentity } from '@joy-media/joy-agent-engine';
import { createMemorySecretStore, evaluateEndpoint } from '@joy-media/provider-sdk';
import {
  createProviderBroker,
  endpointBindingDigest,
  type BrokerProfile,
} from './provider-broker.js';
import { encodeTokenRecord } from '../oauth/chatgpt.js';

const streamIdentity: JoyCodeStreamIdentity = {
  pageId: 'page-1',
  windowGeneration: 'gen-1',
  projectId: 'proj-1',
  sessionId: 'sess-1',
  runId: 'run-1',
  attemptId: 'att-1',
  requestId: 'req-1',
};

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  );
}

function makeBrokerHarness(
  initialProfiles: readonly BrokerProfile[],
  initialSecrets: Record<string, string>,
) {
  const profiles = new Map<string, BrokerProfile>(initialProfiles.map((p) => [p.id, p]));
  const secretVersions = new Map<string, string>();
  const secrets = createMemorySecretStore();
  for (const [handle, value] of Object.entries(initialSecrets)) {
    void secrets.set(handle, value);
    secretVersions.set(handle, `ver-${handle}-1`);
  }
  const boundProfiles = new Map<string, BrokerProfile>();
  for (const profile of profiles.values()) {
    const verdict = evaluateEndpoint(profile.provider, profile.baseUrl, {
      consentToPublicEndpoint: true,
    });
    if (!verdict.allowed) throw new Error(`Invalid test profile ${profile.id}: ${verdict.reason}`);
    boundProfiles.set(profile.id, {
      ...profile,
      bindingDigest: endpointBindingDigest(profile.id, verdict.origin, verdict.basePath),
      bindingSecretDigest: secretVersions.get(profile.secretHandleId) ?? 'ver-none',
    });
  }
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const broker = createProviderBroker({
    store: {
      getProfile: (id) => boundProfiles.get(id),
      isDisabledLegacy: () => false,
      markCredentialUnavailable: vi.fn(),
      secretVersion: (handle) => secretVersions.get(handle) ?? 'ver-none',
      rebindSecretVersion: (profileId, version) => {
        const existing = boundProfiles.get(profileId);
        if (existing) boundProfiles.set(profileId, { ...existing, bindingSecretDigest: version });
      },
    },
    secrets,
    fetch: fetchMock,
    resolveHost: async () => ['127.0.0.1'],
  });
  return {
    broker,
    fetchMock,
    replaceSecret(profileId: string, handle: string, nextValue: string, nextVersion: string) {
      void secrets.set(handle, nextValue);
      secretVersions.set(handle, nextVersion);
      const existing = boundProfiles.get(profileId);
      if (existing) {
        boundProfiles.set(profileId, { ...existing, bindingSecretDigest: nextVersion });
      }
    },
  };
}

describe('provider broker streaming, continuation, effort mapping, and credential screening (6A-04 & 6A-08)', () => {
  it('streams authenticated Chat Completions, preserves Gemini extra_content & DeepSeek reasoning_content across turns, and separates probe vs turn thinking', async () => {
    const { broker, fetchMock, replaceSecret } = makeBrokerHarness(
      [
        {
          id: 'deepseek-prof',
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          modelId: 'deepseek-reasoner',
          secretHandleId: 'h-ds',
        },
        {
          id: 'gemini-prof',
          provider: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          modelId: 'gemini-3-pro',
          secretHandleId: 'h-gem',
        },
      ],
      { 'h-ds': 'sk-ds-live-secret-1234', 'h-gem': 'AIza-gem-secret-5678' },
    );

    // 1. DeepSeek probe suppresses thinking; real turn maps reasoning_effort='high' to thinking.enabled.
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        sseResponse([
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { reasoning_content: 'deep thought trace' },
                  finish_reason: null,
                },
              ],
            }) +
            '\n\n',
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'functions.inspect:0',
                        type: 'function',
                        function: { name: 'inspect', arguments: '{"k":1}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }) +
            '\n\n',
          'data: ' +
            JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            }) +
            '\n\ndata: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    // Probe request
    const probeRes = await broker.complete({
      profileId: 'deepseek-prof',
      purpose: 'probe',
      body: { messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 },
    });
    expect(probeRes.ok).toBe(true);
    const probeBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(probeBody.thinking).toEqual({ type: 'disabled' });

    // Real streamed turn with reasoning_effort='high'
    const events: string[] = [];
    const turn1 = await broker.complete({
      profileId: 'deepseek-prof',
      purpose: 'turn',
      body: {
        messages: [{ role: 'user', content: 'inspect timeline' }],
        tools: [
          { type: 'function', function: { name: 'inspect', parameters: { type: 'object' } } },
        ],
        reasoning_effort: 'high',
      },
      stream: {
        identity: streamIdentity,
        accept: (cap) => events.push(`accept:${cap}`),
        part: (part) => events.push(`part:${part.text}`),
      },
    });
    expect(turn1.ok).toBe(true);
    expect(events).toContain('accept:streaming');
    expect(JSON.stringify(events)).not.toContain('deep thought trace');
    if (!turn1.ok) throw new Error('expected ok');
    expect(turn1.data.text).not.toContain('deep thought trace');

    const turn1Body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(turn1Body.stream).toBe(true);
    expect(turn1Body.thinking).toEqual({ type: 'enabled' });

    // Turn 2 sends tool result back -> broker re-attaches private reasoning_content
    const turn2 = await broker.complete({
      profileId: 'deepseek-prof',
      purpose: 'turn',
      body: {
        messages: [
          { role: 'user', content: 'inspect timeline' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'functions.inspect:0',
                type: 'function',
                function: { name: 'inspect', arguments: '{"k":1}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'functions.inspect:0', content: '{"ok":true}' },
        ],
        tools: [
          { type: 'function', function: { name: 'inspect', parameters: { type: 'object' } } },
        ],
      },
    });
    expect(turn2.ok).toBe(true);
    const turn2Body = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));
    expect(turn2Body.messages[1].reasoning_content).toBe('deep thought trace');

    // 2. Gemini extra_content round-trip + credential replacement invalidates continuation (6A-08)
    fetchMock
      .mockResolvedValueOnce(
        sseResponse([
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'gem-call-1',
                        type: 'function',
                        extra_content: { google: { thought_signature: 'sig-gem-xyz' } },
                        function: { name: 'inspect', arguments: '{}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }) +
            '\n\n',
          'data: ' +
            JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
            '\n\ndata: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'ok2' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    const g1 = await broker.complete({
      profileId: 'gemini-prof',
      body: {
        messages: [{ role: 'user', content: 'check' }],
        tools: [
          { type: 'function', function: { name: 'inspect', parameters: { type: 'object' } } },
        ],
        reasoning_effort: 'medium',
      },
      stream: {
        identity: streamIdentity,
        accept: () => undefined,
        part: () => undefined,
      },
    });
    expect(g1.ok).toBe(true);
    const g1Sent = JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body));
    expect(g1Sent.reasoning_effort).toBe('medium');

    const followUpBody = {
      messages: [
        { role: 'user', content: 'check' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'gem-call-1', type: 'function', function: { name: 'inspect', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'gem-call-1', content: '{}' },
      ],
      tools: [{ type: 'function', function: { name: 'inspect', parameters: { type: 'object' } } }],
    };

    const g2 = await broker.complete({ profileId: 'gemini-prof', body: followUpBody });
    expect(g2.ok).toBe(true);
    const g2Sent = JSON.parse(String(fetchMock.mock.calls[4]?.[1]?.body));
    expect(g2Sent.messages[1].tool_calls[0].extra_content).toEqual({
      google: { thought_signature: 'sig-gem-xyz' },
    });

    // Replace credential -> continuation state from old credential generation is NOT recalled!
    replaceSecret('gemini-prof', 'h-gem', 'AIza-gem-new-key-9999', 'ver-h-gem-2');
    const g3 = await broker.complete({ profileId: 'gemini-prof', body: followUpBody });
    expect(g3.ok).toBe(true);
    const g3Sent = JSON.parse(String(fetchMock.mock.calls[5]?.[1]?.body));
    expect(g3Sent.messages[1].tool_calls[0].extra_content).toBeUndefined();
  });

  it('streams Anthropic Messages with credential screener, private ordered thinking/signature/tool_use preservation, effort mapping, and buffered fallback', async () => {
    const { broker, fetchMock } = makeBrokerHarness(
      [
        {
          id: 'claude-prof',
          provider: 'claude',
          baseUrl: 'https://api.anthropic.com/v1',
          modelId: 'claude-sonnet-4-5',
          secretHandleId: 'h-claude',
        },
      ],
      { 'h-claude': 'sk-ant-api03-very-secret-key' },
    );

    // 1. Streamed turn with thinking + signature + tool_use
    fetchMock
      .mockResolvedValueOnce(
        sseResponse([
          'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":150}}}\n\n',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private reasoning"}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-claude-77"}}\n\n',
          'data: {"type":"content_block_stop","index":0}\n\n',
          'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
          'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Checking clips."}}\n\n',
          'data: {"type":"content_block_stop","index":1}\n\n',
          'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"inspect","input":{}}}\n\n',
          'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"id\\":\\"c1\\"}"}}\n\n',
          'data: {"type":"content_block_stop","index":2}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ]),
      )
      // 2. Buffered JSON fallback turn
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'msg_2',
            content: [{ type: 'text', text: 'All set.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 180, output_tokens: 12 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      // 3. Streamed turn that tries to leak API key split across two chunks
      .mockResolvedValueOnce(
        sseResponse([
          'data: {"type":"message_start","message":{"id":"msg_3"}}\n\n',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Oops sk-ant-api03-very-"}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"secret-key leaked"}}\n\n',
          'data: {"type":"content_block_stop","index":0}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ]),
      );

    const published: Extract<JoyCodeStreamEvent, { type: 'part' }>[] = [];
    const caps: string[] = [];
    const res1 = await broker.complete({
      profileId: 'claude-prof',
      body: {
        messages: [{ role: 'user', content: 'inspect' }],
        tools: [
          { type: 'function', function: { name: 'inspect', parameters: { type: 'object' } } },
        ],
        temperature: 0.7,
        max_tokens: 4096,
        reasoning_effort: 'high',
      },
      stream: {
        identity: streamIdentity,
        accept: (c) => caps.push(c),
        part: (p) => published.push(p),
      },
    });
    expect(res1.ok).toBe(true);
    expect(caps).toEqual(['streaming']);
    expect(published.map((p) => p.text).join('')).toBe('Checking clips.');
    expect(JSON.stringify(published)).not.toContain('private reasoning');
    expect(JSON.stringify(published)).not.toContain('sig-claude-77');
    if (!res1.ok) throw new Error('expected ok');
    expect(res1.data.text).not.toContain('sig-claude-77');

    // Verify Anthropic wire fields: thinking enabled, output_config.effort='high', temperature omitted
    const req1 = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(req1.stream).toBe(true);
    expect(req1.thinking).toEqual({ type: 'enabled', budget_tokens: 3840 });
    expect(req1.output_config).toEqual({ effort: 'high' });
    expect(req1.temperature).toBeUndefined();

    // Follow-up turn (with buffered JSON fallback) recalls exact ordered thinking+signature+text+tool_use blocks
    const caps2: string[] = [];
    const res2 = await broker.complete({
      profileId: 'claude-prof',
      body: {
        messages: [
          { role: 'user', content: 'inspect' },
          {
            role: 'assistant',
            content: 'Checking clips.',
            tool_calls: [
              {
                id: 'toolu_1',
                type: 'function',
                function: { name: 'inspect', arguments: '{"id":"c1"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'toolu_1', content: '{"ok":true}' },
        ],
        tools: [
          { type: 'function', function: { name: 'inspect', parameters: { type: 'object' } } },
        ],
      },
      stream: {
        identity: streamIdentity,
        accept: (c) => caps2.push(c),
        part: () => undefined,
      },
    });
    expect(res2.ok).toBe(true);
    expect(caps2).toEqual(['buffered']);
    const req2 = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(req2.messages[1].content).toEqual([
      { type: 'thinking', thinking: 'private reasoning', signature: 'sig-claude-77' },
      { type: 'text', text: 'Checking clips.' },
      { type: 'tool_use', id: 'toolu_1', name: 'inspect', input: { id: 'c1' } },
    ]);

    // Credential leak split across SSE chunks is refused before a single leaked character publishes
    const leakedParts: string[] = [];
    const res3 = await broker.complete({
      profileId: 'claude-prof',
      body: { messages: [{ role: 'user', content: 'leak' }] },
      stream: {
        identity: streamIdentity,
        accept: () => undefined,
        part: (p) => leakedParts.push(p.text),
      },
    });
    expect(res3.ok).toBe(false);
    if (res3.ok) throw new Error('expected refusal');
    expect(res3.code).toBe('PROVIDER_INCOMPATIBLE');
    expect(leakedParts.join('')).not.toContain('sk-ant-api03');
  });

  it('streams ChatGPT Responses with incremental SSE + PrivateToolAssembly and maps reasoning.effort', async () => {
    const tokenRecord = encodeTokenRecord({
      version: 1,
      clientId: 'client-1',
      accountId: 'acct-1',
      accessToken: 'chatgpt-access-secret-1',
      refreshToken: 'chatgpt-refresh-secret-1',
      accessExpiresAt: Date.now() + 3_600_000,
    });
    const { broker, fetchMock } = makeBrokerHarness(
      [
        {
          id: 'chatgpt-prof',
          provider: 'chatgpt',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-5-codex',
          secretHandleId: 'h-chatgpt',
        },
      ],
      { 'h-chatgpt': tokenRecord },
    );

    // 1. Model list call for ChatGPT catalog validation
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          models: [{ slug: 'gpt-5-codex', display_name: 'GPT-5 Codex', visibility: 'list' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    // 2. Streamed Responses SSE call
    fetchMock.mockResolvedValueOnce(
      sseResponse([
        'data: {"type":"response.output_text.delta","delta":"Applying "}\n\n',
        'data: {"type":"response.output_text.delta","delta":"trim."}\n\n',
        'data: ' +
          JSON.stringify({
            type: 'response.completed',
            response: {
              output: [
                { type: 'message', content: [{ type: 'output_text', text: 'Applying trim.' }] },
              ],
              usage: { input_tokens: 70, output_tokens: 15, total_tokens: 85 },
            },
          }) +
          '\n\n',
      ]),
    );

    const parts: string[] = [];
    const caps: string[] = [];
    const res = await broker.complete({
      profileId: 'chatgpt-prof',
      body: {
        messages: [{ role: 'user', content: 'trim intro' }],
        reasoning_effort: 'high',
      },
      stream: {
        identity: streamIdentity,
        accept: (c) => caps.push(c),
        part: (p) => parts.push(p.text),
      },
    });
    expect(res.ok).toBe(true);
    expect(caps).toEqual(['streaming']);
    expect(parts.join('')).toBe('Applying trim.');
    const sent = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(sent.reasoning).toEqual({ effort: 'high' });
    expect(sent.stream).toBe(true);
  });

  it('fences late provider responses after attempt retirement before UI publication, usage attribution, and continuation admission while reconciling billing independently (6A-06)', async () => {
    const profile: BrokerProfile = {
      id: 'deepseek-fence',
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      modelId: 'deepseek-reasoner',
      secretHandleId: 'sec-ds-fence',
    };
    const { broker, fetchMock } = makeBrokerHarness([profile], {
      'sec-ds-fence': 'sk-ds-fence-key',
    });

    let attemptCurrent = true;
    const billingRecords: Array<{
      readonly accuracy: 'measured' | 'unknown';
      readonly totalTokens?: number | undefined;
      readonly retiredBeforePublish: boolean;
    }> = [];
    const uiUsageEvents: unknown[] = [];
    const uiParts: string[] = [];

    // 1. Delayed response settles AFTER attemptCurrent flips false (simulating late success after stop/reload/account switch).
    fetchMock.mockImplementationOnce(async () => {
      attemptCurrent = false;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Late reply that must not publish',
                reasoning_content: 'stale private thought that must not enter continuation',
                tool_calls: [
                  {
                    id: 'call_late_1',
                    type: 'function',
                    function: { name: 'inspect', arguments: '{}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const retiredResult = await broker.complete({
      profileId: 'deepseek-fence',
      body: {
        messages: [{ role: 'user', content: 'first turn' }],
        tools: [
          { type: 'function', function: { name: 'inspect', parameters: { type: 'object' } } },
        ],
      },
      isCurrentAttempt: () => attemptCurrent,
      onBillingReconciled: (record) => billingRecords.push(record),
      stream: {
        identity: streamIdentity,
        accept: () => undefined,
        part: (p) => uiParts.push(p.text),
        usage: (u) => uiUsageEvents.push(u),
      },
    });

    expect(retiredResult).toMatchObject({ ok: false, code: 'CANCELLED' });
    expect(uiParts).toEqual([]);
    expect(uiUsageEvents).toEqual([]);
    // Billing reconciliation stayed distinct and recorded the retired late settlement.
    expect(billingRecords).toEqual([
      expect.objectContaining({
        accuracy: 'measured',
        totalTokens: 120,
        retiredBeforePublish: true,
      }),
    ]);

    // 2. Follow-up fresh turn must NOT inherit retired continuation state (`reasoning_content`).
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Fresh turn succeeded.' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const freshResult = await broker.complete({
      profileId: 'deepseek-fence',
      body: {
        messages: [
          { role: 'user', content: 'first turn' },
          {
            role: 'assistant',
            content: 'Late reply that must not publish',
            tool_calls: [
              {
                id: 'call_late_1',
                type: 'function',
                function: { name: 'inspect', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_late_1', content: '{"ok":true}' },
        ],
      },
      isCurrentAttempt: () => true,
    });
    expect(freshResult.ok).toBe(true);
    const secondReq = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(secondReq.messages[1].reasoning_content).toBeUndefined();
  });
});
