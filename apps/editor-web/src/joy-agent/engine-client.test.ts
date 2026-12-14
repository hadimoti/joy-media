import { describe, expect, it, vi } from 'vitest';
import { createJoyAgentEngineClient } from './engine-client.js';
import type { HostRpcMethods } from './host-rpc.js';
import { JOY_AGENT_PROTOCOL_VERSION, type MainToWorkerMessage } from './protocol.js';

const digest = 'a'.repeat(64);

class FakeWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly messages: unknown[] = [];
  terminated = false;
  private modelId = '';
  private provider: 'openrouter' | 'openai-compatible' = 'openrouter';

  constructor(
    private readonly testResultDelayMs = 0,
    private readonly testCapability: 'tool-loop' | 'plan-only' | 'incompatible' = 'tool-loop',
  ) {}

  postMessage(message: unknown): void {
    this.messages.push(message);
    if (!isMainMessage(message)) return;
    if (message.type === 'configure')
      queueMicrotask(() =>
        this.emit({
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          type: 'configured',
          status: {
            provider: message.config.provider,
            modelId: message.config.modelId,
            capability: message.restoredCapability ?? 'untested',
          },
        }),
      );
    if (message.type === 'configure') {
      this.modelId = message.config.modelId;
      this.provider = message.config.provider === 'openrouter' ? 'openrouter' : 'openai-compatible';
    }
    if (message.type === 'test') {
      const emitResult = () =>
        this.emit({
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          type: 'test-result',
          status: {
            provider: this.provider,
            modelId: this.modelId || 'model',
            capability: this.testCapability,
            ...(this.testCapability === 'incompatible' ? { message: 'provider unavailable' } : {}),
          },
        });
      if (this.testResultDelayMs > 0) setTimeout(emitResult, this.testResultDelayMs);
      else queueMicrotask(emitResult);
    }
    if (message.type === 'probe-media-capabilities')
      queueMicrotask(() =>
        this.emit({
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          type: 'media-capability-result',
          requestId: message.requestId,
          report: {
            modelId: this.modelId,
            image: 'supported',
            audio: 'unavailable',
            video: 'supported',
            modalities: ['image', 'video'],
          },
        }),
      );
  }

  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }

  terminate(): void {
    this.terminated = true;
  }
}

function isMainMessage(value: unknown): value is MainToWorkerMessage {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function event(runId: string, runEpoch: number, seq: number, phase: string, extra: object = {}) {
  return {
    protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
    type: 'event' as const,
    event: {
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      runId,
      runEpoch,
      seq,
      at: '2026-09-05T00:00:00.000Z',
      phase,
      ...extra,
    },
  };
}

const hostMethods: HostRpcMethods = {
  read_project_context: {
    parseArgs: (value) => value,
    execute: () => ({ projectId: 'project-1', revision: 'revision-1' }),
    parseResult: (value) => value,
  },
};

async function configuredClient(): Promise<{
  readonly worker: FakeWorker;
  readonly client: ReturnType<typeof createJoyAgentEngineClient>;
}> {
  const worker = new FakeWorker();
  const client = createJoyAgentEngineClient(() => worker as unknown as Worker);
  await client.configure({
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'model',
    profileId: 'profile-test',
  });
  return { worker, client };
}

describe('JOY Agent Engine client V2 lifecycle', () => {
  it('restores only the current desktop authentication receipt and ignores stale ChatGPT replies', async () => {
    const config = {
      provider: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'fixture-model',
      profileId: 'oauth-profile',
      slot: 'workhorse',
    } as const;
    const binding = 'b'.repeat(64);
    const receipt = { binding, capability: 'tool-loop', authentication: 'chatgpt-oauth' };
    const invoke = vi.fn(async (_channel, request: Record<string, unknown>) =>
      request.profileId === config.profileId ? receipt : { binding, capability: 'tool-loop' },
    );
    vi.stubGlobal('window', { joyDesktop: { invoke } });
    const engine = createJoyAgentEngineClient(() => new FakeWorker() as unknown as Worker);
    try {
      await expect(engine.configure(config)).resolves.toMatchObject({
        capability: 'tool-loop',
        desktopAuthentication: { kind: 'chatgpt-oauth', profileId: config.profileId },
      });
      invoke.mockResolvedValueOnce({ binding, capability: 'incompatible' });
      await expect(engine.testConnection()).resolves.not.toHaveProperty('desktopAuthentication');
      invoke.mockRejectedValueOnce(new Error('metadata unavailable'));
      await expect(engine.configure(config)).resolves.not.toHaveProperty('desktopAuthentication');

      let release!: () => void;
      invoke.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return receipt;
      });
      const stale = engine.configure(config);
      const rejected = expect(stale).rejects.toThrow('superseded');
      await engine.configure({ ...config, profileId: 'api-key-profile' });
      release();
      await rejected;
      expect(engine.getConfiguredProfileId?.()).toBe('api-key-profile');
      expect(engine.getStatus()).not.toHaveProperty('desktopAuthentication');
      engine.clear();
      expect(engine.getStatus()).toBeUndefined();
    } finally {
      engine.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('saves an explicit desktop probe and configures a fresh client from its exact receipt', async () => {
    const config = {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'fixture-model',
      profileId: 'fixture-profile',
      slot: 'workhorse',
    } as const;
    const binding = 'b'.repeat(64);
    let saved: unknown;
    const invoke = vi.fn(async (_channel, request: Record<string, unknown>) => {
      if (request.profileId !== config.profileId) return null;
      if (request.binding === binding && typeof request.requestId === 'string') {
        saved = 'tool-loop';
        return { binding, capability: saved };
      }
      return { binding, capability: saved };
    });
    vi.stubGlobal('window', { joyDesktop: { invoke } });
    const first = new FakeWorker();
    const second = new FakeWorker();
    const original = createJoyAgentEngineClient(() => first as unknown as Worker);
    const restored = createJoyAgentEngineClient(() => second as unknown as Worker);
    try {
      await expect(original.configure(config)).resolves.toMatchObject({ capability: 'untested' });
      await expect(original.testConnection()).resolves.toMatchObject({ capability: 'tool-loop' });
      expect(invoke).toHaveBeenLastCalledWith('desktop.agent-capability', {
        profileId: config.profileId,
        baseUrl: config.baseUrl,
        modelId: config.modelId,
        binding,
        requestId: expect.stringMatching(/^workhorse-probe-/),
      });
      original.dispose();
      await expect(restored.configure(config)).resolves.toMatchObject({ capability: 'tool-loop' });
      expect(
        second.messages.filter(
          (message) =>
            isMainMessage(message) && (message.type === 'configure' || message.type === 'test'),
        ),
      ).toEqual([expect.objectContaining({ type: 'configure', restoredCapability: 'tool-loop' })]);
      await expect(restored.configure({ ...config, profileId: 'other' })).resolves.toMatchObject({
        capability: 'untested',
      });
    } finally {
      original.dispose();
      restored.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('tracks only the configured profile identity and clears it on disconnect', async () => {
    const { client } = await configuredClient();
    expect(client.getConfiguredProfileId?.()).toBe('profile-test');
    await client.configure({
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'other',
      profileId: 'profile-next',
    });
    expect(client.getConfiguredProfileId?.()).toBe('profile-next');
    client.clear();
    expect(client.getConfiguredProfileId?.()).toBeUndefined();
  });

  it.each([false, true])(
    'bounds the watchdog from run start with stock activity %s',
    async (active) => {
      const { worker, client } = await configuredClient();
      vi.useFakeTimers();
      try {
        const cancelled = vi.fn();
        const iterator = client.startRun(
          { runId: 'clock', mode: 'tool-loop', prompt: 'inspect', baseRevision: 'revision-1' },
          {
            methods: { ...hostMethods, stock_search: hostMethods.read_project_context! },
            allowedToolNames: ['read_project_context', 'stock_search', 'stock_import'],
            onCancelled: cancelled,
          },
        );
        await vi.advanceTimersByTimeAsync(30_000);
        if (active)
          worker.emit({
            protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
            type: 'host-rpc',
            message: {
              protocolVersion: 1,
              type: 'host-rpc-request',
              requestId: 'rpc-1',
              runId: 'clock',
              runEpoch: 1,
              method: 'stock_search',
              arguments: { query: 'night' },
              deadlineMs: 100,
            },
          });
        await vi.advanceTimersByTimeAsync(active ? 150_499 : 30_499);
        expect(cancelled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(cancelled).toHaveBeenCalledTimes(1);
        await expect(iterator.next()).rejects.toThrow('JOY_AGENT_TIMEOUT');
      } finally {
        client.clear();
        vi.useRealTimers();
      }
    },
  );

  it('mints an epoch, strips structured context, and routes only matching host RPC', async () => {
    const { worker, client } = await configuredClient();
    const cancelled = vi.fn();
    const iterator = client.startRun(
      {
        runId: 'run-1',
        taskKind: 'joy-code',
        prompt: 'trim it',
        baseRevision: 'revision-1',
        mode: 'tool-loop',
        context: { shouldNeverReachWorker: true },
        // UI/request data never gets to choose the provider-visible catalog.
        allowedToolNames: ['read_project_context', 'media_describe'],
      },
      {
        methods: hostMethods,
        allowedToolNames: ['read_project_context'],
        onCancelled: cancelled,
      },
    );
    const run = worker.messages.find(
      (message): message is Extract<MainToWorkerMessage, { type: 'run' }> =>
        isMainMessage(message) && message.type === 'run',
    );
    expect(run?.request).toMatchObject({
      runId: 'run-1',
      runEpoch: 1,
      mode: 'tool-loop',
      allowedToolNames: ['read_project_context'],
    });
    expect(run?.request.context).toBeUndefined();

    worker.emit({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'host-rpc',
      message: {
        protocolVersion: 1,
        type: 'host-rpc-request',
        requestId: 'rpc-1',
        runId: 'run-1',
        runEpoch: 1,
        method: 'read_project_context',
        arguments: {},
        deadlineMs: 100,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const response = worker.messages.at(-1) as Extract<MainToWorkerMessage, { type: 'host-rpc' }>;
    expect(response).toMatchObject({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'host-rpc',
      message: {
        type: 'host-rpc-response',
        runId: 'run-1',
        runEpoch: 1,
        ok: true,
        result: { projectId: 'project-1' },
      },
    });

    const next = iterator.next();
    worker.emit(
      event('run-1', 1, 1, 'previewing', {
        proposal: {
          summary: 'Trim the intro',
          baseRevision: 'revision-1',
          changeSetId: 'change-set-1',
          operationDigest: digest,
          bindingDigest: 'b'.repeat(64),
          operationCount: 1,
        },
      }),
    );
    expect((await next).value).toMatchObject({ phase: 'previewing', runEpoch: 1 });
    worker.emit({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'run-finished',
      runId: 'run-1',
      runEpoch: 1,
    });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    await client.cancel('run-1');
    expect(cancelled).toHaveBeenCalledOnce();
    expect(worker.messages.at(-1)).toMatchObject({ type: 'cancel', runId: 'run-1', runEpoch: 1 });
  });

  it('ignores stale events and finishes from a prior epoch when a run id is reused', async () => {
    const { worker, client } = await configuredClient();
    const first = client.startRun(
      { runId: 'reused', prompt: 'first', mode: 'tool-loop' },
      { methods: hostMethods },
    );
    await client.cancel('reused');
    await expect(first.next()).resolves.toMatchObject({ done: true });
    const second = client.startRun(
      { runId: 'reused', prompt: 'second', mode: 'tool-loop' },
      { methods: hostMethods },
    );
    const pending = second.next();
    worker.emit(event('reused', 1, 99, 'failed', { errorCode: 'JOY_AGENT_ABORTED' }));
    worker.emit({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'run-finished',
      runId: 'reused',
      runEpoch: 1,
    });
    worker.emit(event('reused', 2, 1, 'thinking'));
    expect((await pending).value).toMatchObject({ runEpoch: 2, phase: 'thinking' });
  });

  it('closes a cancelled run iterator without synthesizing a terminal event', async () => {
    const { worker, client } = await configuredClient();
    const iterator = client.startRun({
      runId: 'eventless-cancel',
      prompt: 'brief',
      mode: 'plan-only',
    });
    const waiting = iterator.next();

    await client.cancel('eventless-cancel');

    await expect(waiting).resolves.toEqual({ done: true, value: undefined });
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'cancel',
      runId: 'eventless-cancel',
      runEpoch: 1,
    });
  });

  it('fails active work with an actionable reconnect error for invalid cached Worker data', async () => {
    const { worker, client } = await configuredClient();
    const iterator = client.startRun(
      { runId: 'run-1', prompt: 'edit', mode: 'tool-loop' },
      { methods: hostMethods },
    );
    const pending = iterator.next();
    worker.emit({ protocolVersion: 1, type: 'event', event: {} });
    await expect(pending).rejects.toThrow('Reconnect the model and reload this page');
    expect(worker.terminated).toBe(true);
  });

  it('configures and tests one Worker-backed session', async () => {
    const { worker, client } = await configuredClient();
    await expect(client.testConnection()).resolves.toMatchObject({ capability: 'tool-loop' });
    expect(
      worker.messages.filter((message) => isMainMessage(message) && message.type === 'configure'),
    ).toHaveLength(1);
    expect(
      worker.messages.filter(
        (message) => isMainMessage(message) && message.type === 'probe-media-capabilities',
      ),
    ).toHaveLength(0);
  });

  it.each(['joy-hosted', 'kilo'] as const)(
    'rejects retired %s configuration before creating a Worker',
    async (provider) => {
      let workerFactoryCalls = 0;
      const client = createJoyAgentEngineClient(() => {
        workerFactoryCalls += 1;
        return new FakeWorker() as unknown as Worker;
      });

      await expect(
        client.configure({
          provider,
          baseUrl: 'https://legacy.example/v1',
          modelId: 'retired-model',
          profileId: 'profile-test',
        } as never),
      ).rejects.toThrow('Provider is not supported by the editor');
      expect(workerFactoryCalls).toBe(0);
    },
  );

  it('rejects Dual-Brain configuration and keeps the single-worker contract', async () => {
    let workerFactoryCalls = 0;
    const client = createJoyAgentEngineClient(() => {
      workerFactoryCalls += 1;
      return new FakeWorker() as unknown as Worker;
    });

    await expect(
      client.configure({
        mode: 'dual-brain',
        workhorse: {
          provider: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          modelId: 'openrouter/free',
          profileId: 'profile-test',
        },
        creative: {
          provider: 'openai-compatible',
          baseUrl: 'https://custom.example/v1',
          modelId: 'creative-model',
          profileId: 'profile-test',
        },
      } as never),
    ).rejects.toThrow('Provider is not supported by the editor');
    expect(workerFactoryCalls).toBe(0);
  });

  it('runs a media capability probe only when explicitly requested and keeps it session-only', async () => {
    const { worker, client } = await configuredClient();

    expect(client.getMediaCapabilities()).toBeUndefined();
    await client.testConnection();
    expect(client.getMediaCapabilities()).toBeUndefined();

    await expect(client.probeMediaCapabilities()).resolves.toEqual({
      modelId: 'model',
      image: 'supported',
      audio: 'unavailable',
      video: 'supported',
      modalities: ['image', 'video'],
    });
    expect(client.getMediaCapabilities()).toEqual({
      modelId: 'model',
      image: 'supported',
      audio: 'unavailable',
      video: 'supported',
      modalities: ['image', 'video'],
    });
    expect(
      worker.messages.filter(
        (message) => isMainMessage(message) && message.type === 'probe-media-capabilities',
      ),
    ).toHaveLength(1);

    client.clear();
    expect(client.getMediaCapabilities()).toBeUndefined();
  });

  it('rejects a hostile media report before it can become client state', async () => {
    const { worker, client } = await configuredClient();
    const pending = client.probeMediaCapabilities();
    worker.emit({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'media-capability-result',
      requestId: 'media-probe-1',
      report: {
        modelId: 'model',
        image: 'supported',
        audio: 'unavailable',
        video: 'unavailable',
        modalities: ['image'],
        profileId: 'profile-test',
      },
    });

    await expect(pending).rejects.toThrow('Reconnect the model and reload this page');
    expect(client.getMediaCapabilities()).toBeUndefined();
    expect(worker.terminated).toBe(true);
  });

  it('notifies a plan-only lifecycle hook only when the connection is cleared or reconfigured', async () => {
    const { worker, client } = await configuredClient();
    const onConnectionCleared = vi.fn();
    const first = client.startRun(
      { runId: 'plan-only-clear', prompt: 'summarize the project', mode: 'plan-only' },
      undefined,
      { onConnectionCleared },
    );
    worker.emit(event('plan-only-clear', 1, 1, 'thinking'));

    client.clear();

    // A queued event belongs to the cleared connection and must never leak to
    // a later consumer after teardown.
    await expect(first.next()).resolves.toMatchObject({ done: true });
    expect(onConnectionCleared).toHaveBeenCalledOnce();
    expect(worker.terminated).toBe(true);

    const replacementWorker = new FakeWorker();
    const replacementClient = createJoyAgentEngineClient(
      () => replacementWorker as unknown as Worker,
    );
    await replacementClient.configure({
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'model',
      profileId: 'profile-test',
    });
    const reconfigured = vi.fn();
    const second = replacementClient.startRun(
      { runId: 'plan-only-reconfigure', prompt: 'summarize the project', mode: 'plan-only' },
      undefined,
      { onConnectionCleared: reconfigured },
    );
    const pendingSecond = second.next();

    await replacementClient.configure({
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'model-next',
      profileId: 'profile-test',
    });

    await expect(pendingSecond).resolves.toMatchObject({ done: true });
    expect(reconfigured).toHaveBeenCalledOnce();

    const untouched = vi.fn();
    const third = replacementClient.startRun(
      { runId: 'plan-only-cancel', prompt: 'summarize the project', mode: 'plan-only' },
      undefined,
      { onConnectionCleared: untouched },
    );
    const pendingThird = third.next();
    await replacementClient.cancel('plan-only-cancel');
    await expect(pendingThird).resolves.toMatchObject({ done: true });
    expect(untouched).not.toHaveBeenCalled();

    const failureHook = vi.fn();
    const fourth = replacementClient.startRun(
      { runId: 'plan-only-worker-failure', prompt: 'summarize the project', mode: 'plan-only' },
      undefined,
      { onConnectionCleared: failureHook },
    );
    const pendingFourth = fourth.next();
    replacementWorker.onerror?.();
    await expect(pendingFourth).rejects.toThrow('JOY Agent service failed');
    expect(failureHook).not.toHaveBeenCalled();
  });

  it('does not preempt the Worker’s bounded connection result', async () => {
    vi.useFakeTimers();
    try {
      const worker = new FakeWorker(15_000);
      const client = createJoyAgentEngineClient(() => worker as unknown as Worker);
      const configured = client.configure({
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'model',
        profileId: 'profile-test',
      });
      await vi.runAllTicks();
      await configured;

      const status = client.testConnection();
      await vi.advanceTimersByTimeAsync(15_000);

      await expect(status).resolves.toMatchObject({ capability: 'tool-loop' });
      expect(worker.terminated).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
