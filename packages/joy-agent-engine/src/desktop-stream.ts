import { ChatCompletionStreamAdapter } from './chat-completion-stream-adapter.js';
import type { JoyCodeStreamEvent, JoyCodeStreamIdentity } from './joy-code-stream-contract.js';

export * from './joy-code-stream-contract.js';

const MAX_PUBLISHED_EVENTS = 1024;
const MAX_PUBLIC_TEXT_BYTES = 64 * 1024;

/** Bridges a local Chat Completions response back to the existing private worker reply format. */
export async function readDesktopChatStream(
  body: ReadableStream<Uint8Array>,
  identity: JoyCodeStreamIdentity,
  allowedTools: ReadonlySet<string>,
  signal: AbortSignal,
  publish: (event: Extract<JoyCodeStreamEvent, { type: 'accepted' | 'part' }>) => void,
  onUsage?: (event: Extract<JoyCodeStreamEvent, { type: 'usage' }>) => void,
): Promise<string> {
  const reader = body.getReader();
  const parts: string[] = [];
  let capturedUsage: Extract<JoyCodeStreamEvent, { type: 'usage' }> | undefined;
  let textBytes = 0;
  const encoder = new TextEncoder();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  const adapter = new ChatCompletionStreamAdapter(identity, (event) => {
    signal.throwIfAborted();
    if (event.type === 'part') {
      textBytes += encoder.encode(event.text).length;
      if (parts.length >= MAX_PUBLISHED_EVENTS || textBytes > MAX_PUBLIC_TEXT_BYTES)
        throw new Error('Public stream limit exceeded');
      parts.push(event.text);
    }
    if (event.type === 'usage') {
      capturedUsage = event;
      onUsage?.(event);
    }
    if (event.type === 'part' || event.type === 'accepted') publish(event);
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    adapter.start();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      adapter.push(value);
    }
    const calls = adapter.end({
      validate(_toolId, args) {
        if (typeof args !== 'object' || args === null || Array.isArray(args))
          throw new Error('Invalid tool arguments');
        return args;
      },
      permitted: (toolId) => allowedTools.has(toolId),
      current: () => !signal.aborted,
    });
    const toolCalls = calls.map(({ callId, toolId, arguments: args }) => ({
      id: callId,
      type: 'function',
      function: { name: toolId, arguments: JSON.stringify(args) },
    }));
    const usage =
      capturedUsage?.accuracy === 'measured' &&
      capturedUsage.inputTokens !== undefined &&
      capturedUsage.outputTokens !== undefined &&
      capturedUsage.totalTokens !== undefined
        ? {
            prompt_tokens: capturedUsage.inputTokens,
            completion_tokens: capturedUsage.outputTokens,
            total_tokens: capturedUsage.totalTokens,
          }
        : undefined;
    return JSON.stringify({
      choices: [
        {
          finish_reason: toolCalls.length === 0 ? 'stop' : 'tool_calls',
          message: {
            role: 'assistant',
            content: parts.join('') || null,
            ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
          },
        },
      ],
      ...(usage === undefined ? {} : { usage }),
    });
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
