// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REGISTRY_PROVIDER_IDS } from '@joy-media/provider-sdk';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  isMainToWorkerMessage,
  isWorkerToMainMessage,
  type JoyAgentProviderId,
} from './protocol.js';
import {
  createJoyAgentEngineClient,
  createSingleWorkerEngineClient,
  normalizeSessionConfig,
  type JoyAgentCancelAcknowledgement,
} from './engine-client.js';
import { extractProviderUsage } from './bounded-tool-loop.js';
import {
  requestAgentCompletion,
  requestAgentCompletionStream,
} from '../desktop-client.js';
import { providerLabel } from '../provider-labels.js';
import type { AgentCancelAcknowledgement } from './provider-call.js';

class MockWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly posted: unknown[] = [];
  terminated = false;

  postMessage(message: unknown): void {
    this.posted.push(message);
    const msg = message as Record<string, unknown>;
    if (msg.type === 'configure') {
      const cfg = msg.config as Record<string, unknown>;
      queueMicrotask(() => {
        this.emit({
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          type: 'configured',
          status: {
            provider: cfg.provider,
            ...(cfg.providerId !== undefined ? { providerId: cfg.providerId } : {}),
            ...(cfg.profileName !== undefined ? { profileName: cfg.profileName } : {}),
            modelId: cfg.modelId,
            ...(cfg.reasoningEffort !== undefined ? { reasoningEffort: cfg.reasoningEffort } : {}),
            capability: (msg.restoredCapability as string | undefined) ?? 'tool-loop',
          },
        });
      });
    }
  }

  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe('Phase 6A conformance: identity, effort, binding freeze, cancel acks, and 6B.1-03 audit fixes', () => {
  afterEach(() => {
    delete window.joyDesktop;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('preserves all 10 registry provider IDs plus custom/local independently of transport across protocol and UI labels (6A-08)', () => {
    const allIds: readonly JoyAgentProviderId[] = [
      ...REGISTRY_PROVIDER_IDS,
      'openai-compatible',
      'custom',
    ];
    expect(REGISTRY_PROVIDER_IDS).toHaveLength(10);

    for (const providerId of allIds) {
      const transport = providerId === 'openrouter' ? 'openrouter' : 'openai-compatible';
      const config = normalizeSessionConfig({
        provider: transport,
        providerId,
        profileName: `My ${providerId}`,
        baseUrl: 'https://api.example.com/v1',
        modelId: 'model-1',
        profileId: `prof-${providerId}`,
        reasoningEffort: 'high',
      });
      expect(config.providerId).toBe(providerId);
      expect(config.profileName).toBe(`My ${providerId}`);
      expect(config.reasoningEffort).toBe('high');

      expect(
        isMainToWorkerMessage({
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          type: 'configure',
          config,
        }),
      ).toBe(true);

      expect(
        isWorkerToMainMessage({
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          type: 'configured',
          status: {
            provider: transport,
            providerId,
            profileName: `My ${providerId}`,
            modelId: 'model-1',
            reasoningEffort: 'high',
            capability: 'tool-loop',
          },
        }),
      ).toBe(true);

      expect(providerLabel(providerId).length).toBeGreaterThan(0);
    }
    expect(providerLabel('openai-compatible')).toBe('Custom / Local');
    expect(providerLabel('custom')).toBe('Custom / Local');
  });

  it('freezes active run binding against mid-flight configure/model/slot/effort/account changes (6A-08)', async () => {
    const workers: MockWorker[] = [];
    const providerCalls: Array<{ profileId: string; modelId: string }> = [];
    const client = createJoyAgentEngineClient(
      () => {
        const w = new MockWorker();
        workers.push(w);
        return w as unknown as Worker;
      },
      async (req) => {
        providerCalls.push({ profileId: req.profileId, modelId: req.modelId });
        return new Promise<string>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    );

    const status1 = await client.configure({
      provider: 'openai-compatible',
      providerId: 'claude',
      profileName: 'Work Claude',
      baseUrl: 'https://api.anthropic.com/v1',
      modelId: 'claude-sonnet-4-5',
      profileId: 'prof-claude',
      reasoningEffort: 'medium',
    });
    expect(status1).toMatchObject({
      provider: 'openai-compatible',
      providerId: 'claude',
      profileName: 'Work Claude',
      modelId: 'claude-sonnet-4-5',
      reasoningEffort: 'medium',
    });

    const iter = client.startRun({ runId: 'run-freeze-1', prompt: 'cut intro', mode: 'plan-only' });
    const worker1 = workers[0]!;
    worker1.emit({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'provider-request',
      requestId: 'req-1',
      profileId: 'prof-claude',
      baseUrl: 'https://api.anthropic.com/v1',
      modelId: 'claude-sonnet-4-5',
      body: { messages: [{ role: 'user', content: 'cut intro' }] },
      run: { runId: 'run-freeze-1', epoch: 1 },
    });
    expect(providerCalls).toEqual([{ profileId: 'prof-claude', modelId: 'claude-sonnet-4-5' }]);

    // Mid-flight model/account change terminates the old worker and revokes the old run cleanly;
    // the new session never inherits or mixes the old run's binding.
    const status2 = await client.configure({
      provider: 'openai-compatible',
      providerId: 'deepseek',
      profileName: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      modelId: 'deepseek-reasoner',
      profileId: 'prof-deepseek',
      reasoningEffort: 'high',
    });
    expect(worker1.terminated).toBe(true);
    expect(status2).toMatchObject({
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
      reasoningEffort: 'high',
    });
    await expect(iter.next()).resolves.toEqual({ value: undefined, done: true });
  });

  it('consumes and propagates versioned cancellation acknowledgements in desktop-client and engine-client and keeps unknown IDs honest (6A-05)', async () => {
    const cancelInvocations: unknown[] = [];
    let streamListener: ((event: unknown) => void) | undefined;
    window.joyDesktop = {
      channels: [
        'desktop.agent.request',
        'desktop.agent.cancel-v1',
        'desktop.agent.stream-v1.start',
        'desktop.agent.stream-v1.cancel',
      ],
      invoke: vi.fn(async (channel: string, payload: unknown) => {
        if (channel === 'desktop.agent.cancel-v1' || channel === 'desktop.agent.stream-v1.cancel') {
          cancelInvocations.push({ channel, payload });
          return { version: 1, match: 'active', abortDispatched: true };
        }
        return new Promise(() => undefined);
      }),
      onAgentStreamV1: (listener: (event: unknown) => void) => {
        streamListener = listener;
        return () => {
          streamListener = undefined;
        };
      },
    } as unknown as NonNullable<typeof window.joyDesktop>;

    // 1. Direct buffered requestAgentCompletion propagates versioned cancel-v1 ack
    const directAcks: AgentCancelAcknowledgement[] = [];
    const directAbort = new AbortController();
    const directPromise = requestAgentCompletion({
      profileId: 'p1',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-5',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      signal: directAbort.signal,
      onCancelAck: (ack) => directAcks.push(ack),
    });
    directAbort.abort();
    await expect(directPromise).rejects.toThrow('The request was cancelled.');
    await vi.waitFor(() => expect(directAcks).toHaveLength(1));
    expect(directAcks[0]).toEqual({ version: 1, match: 'active', abortDispatched: true });

    // 2. Streamed requestAgentCompletionStream propagates versioned stream-v1.cancel ack
    const streamAcks: AgentCancelAcknowledgement[] = [];
    const streamAbort = new AbortController();
    const streamPromise = requestAgentCompletionStream(
      {
        profileId: 'p1',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-5',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        signal: streamAbort.signal,
        onCancelAck: (ack) => streamAcks.push(ack),
      },
      {
        pageId: 'page-1',
        windowGeneration: 'gen-1',
        projectId: 'proj-1',
        sessionId: 'sess-1',
        runId: 'run-1',
        attemptId: 'att-1',
      },
      () => undefined,
    );
    await vi.waitFor(() => expect(streamListener).toBeDefined());
    streamAbort.abort();
    await expect(streamPromise).rejects.toThrow('The request was cancelled.');
    await vi.waitFor(() => expect(streamAcks).toHaveLength(1));
    expect(streamAcks[0]).toEqual({ version: 1, match: 'active', abortDispatched: true });
    expect(cancelInvocations).toHaveLength(2);

    // 3. engine-client cancelWithAck & onCancelAck propagate active ack <500ms and keep unknown IDs honest
    const worker = new MockWorker();
    const receivedAcks: JoyAgentCancelAcknowledgement[] = [];
    const client = createSingleWorkerEngineClient(
      () => worker as unknown as Worker,
      (req) =>
        new Promise<string>((_resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => {
              req.onCancelAck?.({ version: 1, match: 'active', abortDispatched: true });
              reject(new Error('cancelled'));
            },
            { once: true },
          );
        }),
    );
    await client.configure({
      provider: 'openai-compatible',
      providerId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-5',
      profileId: 'p1',
    });

    const unknownAck = await client.cancelWithAck!('unknown-run-id');
    expect(unknownAck).toMatchObject({
      version: 1,
      runId: 'unknown-run-id',
      match: 'unknown',
      abortDispatched: false,
    });

    client.startRun(
      { runId: 'run-stop-1', prompt: 'edit', mode: 'plan-only' },
      undefined,
      { onCancelAck: (ack) => receivedAcks.push(ack) },
    );
    worker.emit({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'provider-request',
      requestId: 'pr-1',
      profileId: 'p1',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-5',
      body: { messages: [{ role: 'user', content: 'edit' }] },
      run: { runId: 'run-stop-1', epoch: 1 },
    });

    const activeAck = await client.cancelWithAck!('run-stop-1');
    expect(activeAck).toMatchObject({
      version: 1,
      runId: 'run-stop-1',
      match: 'active',
      abortDispatched: true,
    });
    expect(activeAck.acknowledgedAtMs - activeAck.requestedAtMs).toBeLessThan(500);
    expect(receivedAcks).toHaveLength(1);
    expect(receivedAcks[0]).toEqual(activeAck);
  });

  it('honors budgetPolicy.activeTimeMs up to 600s on the main-thread watchdog and never zero-fills partial usage (6B.1-03 audit)', async () => {
    // 1. extractProviderUsage never fabricates zeros when only total_tokens or one side is present
    expect(extractProviderUsage({ usage: { total_tokens: 500 } })).toEqual({ accuracy: 'unknown' });
    expect(extractProviderUsage({ usage: { prompt_tokens: 100 } })).toEqual({ accuracy: 'unknown' });
    expect(extractProviderUsage({ usage: { completion_tokens: 50 } })).toEqual({
      accuracy: 'unknown',
    });
    expect(
      extractProviderUsage({ usage: { prompt_tokens: 120, completion_tokens: 30 } }),
    ).toEqual({
      accuracy: 'measured',
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
    });

    // 2. Main-thread watchdog respects budgetPolicy.activeTimeMs (e.g. 600_000 ms for 64-exchange runs)
    vi.useFakeTimers();
    const worker = new MockWorker();
    const client = createSingleWorkerEngineClient(() => worker as unknown as Worker);
    const cfgPromise = client.configure({
      provider: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-5',
      profileId: 'p1',
    });
    await vi.runAllTicks();
    await cfgPromise;

    const iter = client.startRun({
      runId: 'run-600s',
      prompt: 'long task',
      mode: 'plan-only',
      budgetPolicy: { maxExchanges: 64, activeTimeMs: 600_000 },
    });

    let failed: Error | undefined;
    const pendingNext = iter.next().catch((err: unknown) => {
      failed = err as Error;
    });

    // At 305s (past default 300.5s), run MUST still be alive!
    await vi.advanceTimersByTimeAsync(305_000);
    expect(failed).toBeUndefined();
    expect(worker.terminated).toBe(false);

    // Past 600.5s ceiling, watchdog fires cleanly
    await vi.advanceTimersByTimeAsync(296_000);
    await pendingNext;
    expect(failed?.message).toContain('JOY_AGENT_TIMEOUT');
  });
});
