import { describe, expect, it } from 'vitest';
import {
  readDesktopAnthropicStream,
  readDesktopChatGptStream,
  readDesktopChatStreamWithContinuation,
  type JoyCodeStreamEvent,
} from './desktop-stream.js';

const identity = {
  pageId: 'page-1',
  windowGeneration: 'gen-1',
  projectId: 'proj-1',
  sessionId: 'sess-1',
  runId: 'run-1',
  attemptId: 'att-1',
  requestId: 'req-1',
};

const encode = (text: string) => new TextEncoder().encode(text);

function chunkedStream(chunks: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

function makeScreener(secret: string) {
  let pending = '';
  return {
    push(text: string): string {
      pending += text;
      if (pending.includes(secret)) throw new Error('CREDENTIAL_LEAK');
      const hold = Math.min(pending.length, Math.max(0, secret.length - 1));
      const out = pending.slice(0, pending.length - hold);
      pending = pending.slice(pending.length - hold);
      return out;
    },
    flush(): string {
      if (pending.includes(secret)) throw new Error('CREDENTIAL_LEAK');
      const out = pending;
      pending = '';
      return out;
    },
  };
}

describe('desktop streaming adapters conformance (6A-04)', () => {
  it('streams Chat Completions with Kimi colon call IDs, split UTF-8 Persian text, Gemini extra_content, and DeepSeek reasoning_content privately', async () => {
    const persianBytes = encode('سلام دنیا');
    const splitA = persianBytes.slice(0, 5);
    const splitB = persianBytes.slice(5);
    const framePrefix = encode('data: {"choices":[{"index":0,"delta":{"content":"');
    const frameSuffix = encode('"},"finish_reason":null}]}\n\n');

    const reasoningFrame =
      'data: ' +
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { reasoning_content: 'private-chain-of-thought' },
            finish_reason: null,
          },
        ],
      }) +
      '\n\n';
    const toolFrame1 =
      'data: ' +
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'functions.timeline_trim:0',
                  type: 'function',
                  extra_content: { google: { thought_signature: 'sig-gemini-123' } },
                  function: { name: 'timeline_trim', arguments: '{"clipId":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }) +
      '\n\n';
    const toolFrame2 =
      'data: ' +
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '"clip-1"}' } }] },
            finish_reason: null,
          },
        ],
      }) +
      '\n\n';
    const finishFrame =
      'data: ' +
      JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
      }) +
      '\n\ndata: [DONE]\n\n';

    const published: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>[] = [];
    let usageEvent: Extract<JoyCodeStreamEvent, { type: 'usage' }> | undefined;

    const result = await readDesktopChatStreamWithContinuation(
      chunkedStream([
        framePrefix,
        splitA,
        splitB,
        frameSuffix,
        reasoningFrame,
        toolFrame1,
        toolFrame2,
        finishFrame,
      ]),
      identity,
      new Set(['timeline_trim']),
      new AbortController().signal,
      (event) => published.push(event),
      (usage) => {
        usageEvent = usage;
      },
    );

    const serializedPublic = JSON.stringify(published);
    expect(serializedPublic).toContain('سلام دنیا');
    expect(serializedPublic).not.toContain('private-chain-of-thought');
    expect(serializedPublic).not.toContain('sig-gemini-123');
    expect(serializedPublic).not.toContain('clip-1');

    expect(result.continuation.reasoningContent).toBe('private-chain-of-thought');
    expect(result.continuation.extraContentByCallId['functions.timeline_trim:0']).toEqual({
      google: { thought_signature: 'sig-gemini-123' },
    });
    expect(usageEvent).toMatchObject({
      type: 'usage',
      accuracy: 'measured',
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
    });

    const parsed = JSON.parse(result.text);
    expect(parsed.choices[0].message.tool_calls).toEqual([
      {
        id: 'functions.timeline_trim:0',
        type: 'function',
        function: { name: 'timeline_trim', arguments: '{"clipId":"clip-1"}' },
      },
    ]);
  });

  it('streams Anthropic Messages preserving exact ordered thinking, signature, redacted_thinking, text, and tool_use blocks privately', async () => {
    const sse = [
      'event: message_start\ndata: ' +
        JSON.stringify({
          type: 'message_start',
          message: { id: 'msg_01', usage: { input_tokens: 200 } },
        }) +
        '\n\n',
      'event: content_block_start\ndata: ' +
        JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '' },
        }) +
        '\n\n',
      'event: content_block_delta\ndata: ' +
        JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'secret thought step' },
        }) +
        '\n\n',
      'event: content_block_delta\ndata: ' +
        JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig_abc_123' },
        }) +
        '\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: ' +
        JSON.stringify({
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'redacted_thinking', data: 'opaque-blob-xyz' },
        }) +
        '\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Trimming now."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      'event: content_block_start\ndata: ' +
        JSON.stringify({
          type: 'content_block_start',
          index: 3,
          content_block: { type: 'tool_use', id: 'toolu_01', name: 'edit_clip', input: {} },
        }) +
        '\n\n',
      'event: content_block_delta\ndata: ' +
        JSON.stringify({
          type: 'content_block_delta',
          index: 3,
          delta: { type: 'input_json_delta', partial_json: '{"ms":' },
        }) +
        '\n\n',
      'event: content_block_delta\ndata: ' +
        JSON.stringify({
          type: 'content_block_delta',
          index: 3,
          delta: { type: 'input_json_delta', partial_json: '500}' },
        }) +
        '\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":3}\n\n',
      'event: content_block_start\ndata: ' +
        JSON.stringify({
          type: 'content_block_start',
          index: 4,
          content_block: { type: 'tool_use', id: 'toolu_02', name: 'read_state', input: {} },
        }) +
        '\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":4}\n\n',
      'event: message_delta\ndata: ' +
        JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 75 },
        }) +
        '\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];

    const published: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>[] = [];
    let usageEvent: Extract<JoyCodeStreamEvent, { type: 'usage' }> | undefined;

    const result = await readDesktopAnthropicStream(
      chunkedStream(sse),
      identity,
      'claude-sonnet-4-5',
      new Set(['edit_clip', 'read_state']),
      new AbortController().signal,
      (event) => published.push(event),
      (usage) => {
        usageEvent = usage;
      },
      makeScreener('sk-ant-secret-999'),
    );

    const publicJson = JSON.stringify(published);
    expect(publicJson).toContain('Trimming now.');
    expect(publicJson).not.toContain('secret thought step');
    expect(publicJson).not.toContain('sig_abc_123');
    expect(publicJson).not.toContain('opaque-blob-xyz');
    expect(publicJson).not.toContain('500');

    expect(result.anthropicBlocks).toEqual([
      { type: 'thinking', thinking: 'secret thought step', signature: 'sig_abc_123' },
      { type: 'redacted_thinking', data: 'opaque-blob-xyz' },
      { type: 'text', text: 'Trimming now.' },
      { type: 'tool_use', id: 'toolu_01', name: 'edit_clip', input: { ms: 500 } },
      { type: 'tool_use', id: 'toolu_02', name: 'read_state', input: {} },
    ]);
    expect(usageEvent).toMatchObject({
      accuracy: 'measured',
      inputTokens: 200,
      outputTokens: 75,
      totalTokens: 275,
    });
    const normalized = JSON.parse(result.text);
    expect(normalized.choices[0].finish_reason).toBe('tool_calls');
    expect(normalized.choices[0].message.tool_calls).toHaveLength(2);
    expect(result.text).not.toContain('sig_abc_123');
    expect(result.text).not.toContain('secret thought step');
  });

  it('refuses Anthropic streaming when a secret is split across text_delta chunks before leaking it', async () => {
    const published: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>[] = [];
    const sse = [
      'data: {"type":"message_start","message":{"id":"m1"}}\n\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Key is sk-ant-sec"}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ret-999!"}}\n\n',
      'data: {"type":"content_block_stop","index":0}\n\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'data: {"type":"message_stop"}\n\n',
    ];
    await expect(
      readDesktopAnthropicStream(
        chunkedStream(sse),
        identity,
        'claude-sonnet-4-5',
        new Set(),
        new AbortController().signal,
        (event) => published.push(event),
        undefined,
        makeScreener('sk-ant-secret-999'),
      ),
    ).rejects.toThrow('CREDENTIAL_LEAK');
    expect(JSON.stringify(published)).not.toContain('sk-ant-sec');
    expect(JSON.stringify(published)).not.toContain('ret-999');
  });

  it('streams ChatGPT Responses incrementally with ProviderSseDecoder and PrivateToolAssembly and refuses incomplete/plan-limit turns', async () => {
    const published: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>[] = [];
    let usageEvent: Extract<JoyCodeStreamEvent, { type: 'usage' }> | undefined;
    const sse = [
      'data: {"type":"response.output_text.delta","delta":"Working on "}\n\n',
      'data: {"type":"response.output_text.delta","delta":"the cut."}\n\n',
      'data: ' +
        JSON.stringify({
          type: 'response.output_item.added',
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_gpt_1', name: 'edit_clip' },
        }) +
        '\n\n',
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"clip\\":"}\n\n',
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"\\"v1\\"}"}\n\n',
      'data: ' +
        JSON.stringify({
          type: 'response.output_item.done',
          item: {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_gpt_1',
            name: 'edit_clip',
            arguments: '{"clip":"v1"}',
          },
        }) +
        '\n\n',
      'data: ' +
        JSON.stringify({
          type: 'response.completed',
          response: {
            output: [],
            usage: { input_tokens: 90, output_tokens: 30, total_tokens: 120 },
          },
        }) +
        '\n\n',
    ];
    const result = await readDesktopChatGptStream(
      chunkedStream(sse),
      identity,
      new Set(['edit_clip']),
      new AbortController().signal,
      (event) => published.push(event),
      (usage) => {
        usageEvent = usage;
      },
      makeScreener('oauth-access-token'),
    );
    expect(result.kind).toBe('completed');
    if (result.kind !== 'completed') throw new Error('expected completed');
    const parsed = JSON.parse(result.text);
    expect(parsed.choices[0].message).toEqual({
      role: 'assistant',
      content: 'Working on the cut.',
      tool_calls: [
        {
          id: 'call_gpt_1',
          type: 'function',
          function: { name: 'edit_clip', arguments: '{"clip":"v1"}' },
        },
      ],
    });
    expect(JSON.stringify(published)).not.toContain('\\"v1\\"');
    expect(usageEvent).toMatchObject({
      accuracy: 'measured',
      inputTokens: 90,
      outputTokens: 30,
      totalTokens: 120,
    });

    const planLimit = await readDesktopChatGptStream(
      chunkedStream([
        'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        'data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n',
      ]),
      identity,
      new Set(['edit_clip']),
      new AbortController().signal,
      () => undefined,
    );
    expect(planLimit).toEqual({ kind: 'plan-limit' });

    const truncated = await readDesktopChatGptStream(
      chunkedStream(['data: {"type":"response.output_text.delta","delta":"cut off"}\n\n']),
      identity,
      new Set(['edit_clip']),
      new AbortController().signal,
      () => undefined,
    );
    expect(truncated).toEqual({ kind: 'interrupted' });
  });
});
