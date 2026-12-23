import { createJoyAgentHostRpcMethods } from './tool-bridge.js';
import { createJoyAgentContextSnapshot, createJoyAgentPagedContext } from './context-snapshot.js';
import { buildJoyCodeResumeContext } from './resume-context.js';
import {
  appendJoyCodePublicHistory,
  type JoyCodePublicEvent,
} from '@joy-media/joy-agent-engine/parts';
import type { JoyCodeProjectSession } from '@joy-media/project-persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_JOY_AGENT_POLICY,
  SUGGEST_ONLY_PERMISSION_POLICY,
} from '@joy-media/joy-agent-engine';
import { DEFAULT_JOY_AGENT_RUN_BUDGET } from './run-budget.js';
import {
  createHostRpcHost,
  HostRpcDiagnosticError,
  type HostRpcJson,
  type HostRpcMethods,
  type HostRpcWireMessage,
} from './host-rpc.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type MainToWorkerMessage,
  type WorkerToMainMessage,
} from './protocol.js';
import {
  PROVIDER_MEDIA_CAPABILITY_PROBE_ACK,
  PROVIDER_TOOL_PROBE_CONTINUATION_TOKEN,
  PROVIDER_TOOL_PROBE_RESULT,
} from './provider-capabilities.js';
import {
  createPrivateObservationPortBind,
  MAX_PRIVATE_OBSERVATION_FIRST_RELEASE_BYTES,
  type PrivateObservationMainToWorkerMessage,
  type PrivateObservationWorkerToMainMessage,
} from './observation-transfer-port-protocol.js';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

type HostHandler = (args: HostRpcJson) => HostRpcJson | Promise<HostRpcJson>;
type ProviderHandler = (
  body: Readonly<Record<string, unknown>>,
  callIndex: number,
  init: RequestInit | undefined,
) => Response | Promise<Response>;

interface MountedWorker {
  readonly output: WorkerToMainMessage[];
  readonly fetcher: ReturnType<typeof vi.fn>;
  send(message: MainToWorkerMessage): void;
  sendRaw(message: unknown): void;
  bindPrivateObservationPort(): MountedPrivateObservationPort;
}

interface MountedPrivateObservationPort {
  readonly output: PrivateObservationWorkerToMainMessage[];
  send(message: PrivateObservationMainToWorkerMessage): void;
  close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function providerResponse(message: Record<string, unknown>, finishReason?: string): Response {
  const choice =
    finishReason === undefined ? { message } : { message, finish_reason: finishReason };
  return new Response(JSON.stringify({ choices: [choice] }), {
    headers: { 'content-type': 'application/json' },
  });
}

function providerToolResponse(id: string, name: string, args: HostRpcJson = {}): Response {
  return providerResponse({
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
}

function providerTextResponse(content: string): Response {
  return providerResponse({ role: 'assistant', content });
}

function parseBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== 'string') throw new Error('Expected JSON request body');
  const value = JSON.parse(init.body) as unknown;
  if (!isRecord(value)) throw new Error('Expected JSON request object');
  return value;
}

function defaultHostMethods(
  handlers: Partial<Record<'read_project_context' | 'validate_proposal', HostHandler>> = {},
): HostRpcMethods {
  const parse = (value: HostRpcJson): HostRpcJson => value;
  return {
    read_project_context: {
      parseArgs: parse,
      execute: handlers.read_project_context ?? (() => ({ domain: 'overview', records: [] })),
      parseResult: parse,
    },
    validate_proposal: {
      parseArgs: parse,
      execute:
        handlers.validate_proposal ??
        (() => ({
          summary: 'Prepared preview',
          baseRevision: 'revision-1',
          changeSetId: 'change-set-1',
          operationDigest: DIGEST_A,
          bindingDigest: DIGEST_B,
          operationCount: 1,
        })),
      parseResult: parse,
    },
  } as HostRpcMethods;
}

/**
 * Mount the real Worker module with a real host-RPC host on the opposite side
 * of the V2 envelope. The test harness intentionally has no editor writer,
 * persistence object, or BYOK credential outside of the Worker configuration.
 */
async function mountedWorker(
  provider: ProviderHandler,
  hostMethods: HostRpcMethods = defaultHostMethods(),
  baseUrl = 'https://provider.example/v1',
  restoredCapability?: 'tool-loop' | 'plan-only',
): Promise<MountedWorker> {
  const output: WorkerToMainMessage[] = [];
  let receive: ((event: MessageEvent<unknown>) => void) | undefined;
  const sendRaw = (message: unknown): void => {
    if (receive === undefined) throw new Error('Worker listener was not mounted');
    receive({ data: message } as MessageEvent<unknown>);
  };
  const host = createHostRpcHost({
    methods: hostMethods,
    transport: {
      postMessage(message: HostRpcWireMessage): void {
        queueMicrotask(() =>
          sendRaw({
            protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
            type: 'host-rpc',
            message,
          }),
        );
      },
    },
  });
  const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    provider(parseBody(init), fetcher.mock.calls.length - 1, init),
  );

  vi.stubGlobal(
    'addEventListener',
    (_type: string, listener: (event: MessageEvent<unknown>) => void) => {
      receive = listener;
    },
  );
  // The desktop side answers each provider request the way the broker would: the fake provider sees
  // the endpoint and body, and the worker gets the reply text or a code. No key is involved here.
  const answerProviderRequest = async (
    request: Extract<WorkerToMainMessage, { readonly type: 'provider-request' }>,
  ): Promise<void> => {
    const response = await fetcher(`${request.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request.body),
    });
    const result = response.ok
      ? { ok: true as const, text: await response.text() }
      : {
          ok: false as const,
          code:
            response.status === 401 || response.status === 403
              ? 'AUTH_FAILED'
              : response.status === 402
                ? 'BILLING_REQUIRED'
                : response.status === 429
                  ? 'RATE_LIMITED'
                  : 'PROVIDER_HTTP_ERROR',
          message:
            response.status === 402
              ? 'The provider account needs credit to complete this request.'
              : response.status === 429
                ? 'The provider says the usage limit is reached. Try again later.'
                : 'The provider returned an error.',
        };
    receive?.({
      data: {
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'provider-response',
        requestId: request.requestId,
        result,
      },
    } as MessageEvent<unknown>);
  };
  vi.stubGlobal('postMessage', (message: WorkerToMainMessage) => {
    output.push(message);
    if (
      message.type === 'host-rpc' &&
      (message.message.type === 'host-rpc-request' || message.message.type === 'host-rpc-cancel')
    ) {
      host.receive(message.message);
    }
    if (message.type === 'provider-request') void answerProviderRequest(message);
  });
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('close', vi.fn());
  await import('./engine.worker.js');

  const send = (message: MainToWorkerMessage): void => sendRaw(message);
  send({
    protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
    type: 'configure',
    config: {
      provider: 'openai-compatible',
      baseUrl,
      modelId: 'fixture-model',
      profileId: 'profile-test',
    },
    ...(restoredCapability === undefined ? {} : { restoredCapability }),
  });
  await vi.waitFor(() =>
    expect(output).toContainEqual(
      expect.objectContaining({ type: 'configured', protocolVersion: JOY_AGENT_PROTOCOL_VERSION }),
    ),
  );
  const bindPrivateObservationPort = (): MountedPrivateObservationPort => {
    const channel = new MessageChannel();
    const privateOutput: PrivateObservationWorkerToMainMessage[] = [];
    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const message = event.data;
      if (typeof message === 'object' && message !== null)
        privateOutput.push(message as PrivateObservationWorkerToMainMessage);
    };
    channel.port1.start();
    if (receive === undefined) throw new Error('Worker listener was not mounted');
    receive({
      data: createPrivateObservationPortBind(1),
      ports: [channel.port2],
    } as unknown as MessageEvent<unknown>);
    return {
      output: privateOutput,
      send(message: PrivateObservationMainToWorkerMessage): void {
        channel.port1.postMessage(message);
      },
      close(): void {
        channel.port1.close();
      },
    };
  };
  return { output, fetcher, send, sendRaw, bindPrivateObservationPort };
}

async function verifyStructuredConnection(worker: MountedWorker): Promise<void> {
  worker.send({ protocolVersion: JOY_AGENT_PROTOCOL_VERSION, type: 'test' });
  await vi.waitFor(() =>
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'test-result',
        status: expect.objectContaining({ capability: 'tool-loop' }),
      }),
    ),
  );
}

async function waitForMediaCapabilityReport(
  worker: MountedWorker,
  requestId = 'media-probe-1',
): Promise<Extract<WorkerToMainMessage, { type: 'media-capability-result' }>['report']> {
  await vi.waitFor(() =>
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'media-capability-result',
        requestId,
      }),
    ),
  );
  const result = worker.output.find(
    (message): message is Extract<WorkerToMainMessage, { type: 'media-capability-result' }> =>
      message.type === 'media-capability-result' && message.requestId === requestId,
  );
  if (result === undefined) throw new Error('Expected a media capability result');
  return result.report;
}

function run(
  worker: MountedWorker,
  request: Omit<Extract<MainToWorkerMessage, { type: 'run' }>['request'], 'runEpoch'> & {
    readonly runEpoch?: number;
  },
): void {
  worker.send({
    protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
    type: 'run',
    request: { ...request, runEpoch: request.runEpoch ?? 1 },
  });
}

async function waitForRunFinished(
  worker: MountedWorker,
  runId: string,
  runEpoch: number,
): Promise<void> {
  await vi.waitFor(() =>
    expect(worker.output).toContainEqual({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'run-finished',
      runId,
      runEpoch,
    }),
  );
}

// A model answers the probe's continuation with the token only when the probe asked for it, as a real model must.
function continuationAnswer(body: unknown): string {
  return JSON.stringify(body).includes(PROVIDER_TOOL_PROBE_CONTINUATION_TOKEN)
    ? PROVIDER_TOOL_PROBE_CONTINUATION_TOKEN
    : 'Done.';
}

function structuredProvider(exchange: ProviderHandler): ProviderHandler {
  return (body, index, init) => {
    if (index === 0) return providerToolResponse('probe-1', 'joy_probe');
    if (index === 1) return providerTextResponse(continuationAnswer(body));
    if (index === 2) return providerTextResponse('plan-only probe ready');
    return exchange(body, index - 3, init);
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('JOY Agent Engine Worker V2', () => {
  it('starts a new worker with the verified mode without probing the synthetic provider again', async () => {
    const original = await mountedWorker(structuredProvider(() => providerTextResponse('unused')));
    await verifyStructuredConnection(original);
    expect(original.fetcher).toHaveBeenCalledTimes(3);
    vi.resetModules();
    const restored = await mountedWorker(
      () => providerTextResponse('Restored connection is usable.'),
      defaultHostMethods(),
      undefined,
      'tool-loop',
    );
    expect(restored.output).toContainEqual(
      expect.objectContaining({
        type: 'configured',
        status: expect.objectContaining({ capability: 'tool-loop' }),
      }),
    );
    expect(restored.fetcher).not.toHaveBeenCalled();
    run(restored, { runId: 'restored-session', runEpoch: 1, prompt: 'Use the saved connection.' });
    await waitForRunFinished(restored, 'restored-session', 1);
    expect(restored.fetcher).toHaveBeenCalledTimes(1);
  });

  it('requires a named, schema-valid probe continuation and a distinct no-tools plan probe', async () => {
    const bodies: Record<string, unknown>[] = [];
    const worker = await mountedWorker(
      structuredProvider((body) => {
        bodies.push(body);
        return providerTextResponse('unused');
      }),
    );

    await verifyStructuredConnection(worker);

    const requests = worker.fetcher.mock.calls.map(([, init]) => parseBody(init));
    expect(requests).toHaveLength(3);
    const [initialRequest, continuationRequest, planOnlyRequest] = requests;
    if (
      initialRequest === undefined ||
      continuationRequest === undefined ||
      planOnlyRequest === undefined
    ) {
      throw new Error('Expected the full provider capability probe');
    }
    expect(initialRequest).toMatchObject({
      tool_choice: 'auto',
      tools: [
        expect.objectContaining({ function: expect.objectContaining({ name: 'joy_probe' }) }),
      ],
    });
    expect(continuationRequest).toMatchObject({ tool_choice: 'none' });
    const continuationMessages = continuationRequest.messages as Record<string, unknown>[];
    expect(continuationMessages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'probe-1',
      content: PROVIDER_TOOL_PROBE_RESULT,
    });
    expect(continuationMessages.some((message) => message.role === 'assistant')).toBe(true);
    expect(planOnlyRequest.tools).toBeUndefined();
    expect(planOnlyRequest.tool_choice).toBeUndefined();
    expect(JSON.stringify(worker.output)).not.toContain('fixture-only');
    expect(bodies).toHaveLength(0);
  });

  it('maps a provider billing failure to a safe, actionable run event', async () => {
    const worker = await mountedWorker(
      structuredProvider(() => new Response('Insufficient Balance', { status: 402 })),
    );
    await verifyStructuredConnection(worker);

    run(worker, {
      runId: 'billing-required',
      prompt: 'Prepare a brief.',
      mode: 'plan-only',
    });
    await waitForRunFinished(worker, 'billing-required', 1);

    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'billing-required',
          phase: 'failed',
          errorCode: 'JOY_AGENT_BILLING_REQUIRED',
          message: 'The provider account needs credit to complete this request.',
        }),
      }),
    );
    expect(JSON.stringify(worker.output)).not.toContain('Insufficient Balance');
  });

  it('asks for the continuation token in the probe itself, and forces no named tool', async () => {
    const probeBodies: unknown[] = [];
    const worker = await mountedWorker((body, index, init) => {
      if (index < 3) probeBodies.push(body);
      return structuredProvider(() => providerTextResponse('unused'))(body, index, init);
    });

    await verifyStructuredConnection(worker);

    expect(probeBodies[0]).toMatchObject({ tool_choice: 'auto' });
    expect(JSON.stringify(probeBodies[0])).toContain(PROVIDER_TOOL_PROBE_CONTINUATION_TOKEN);
  });

  it('accepts a probe whose tool call id has dots and colons, as Kimi writes it', async () => {
    const worker = await mountedWorker((body, index, init) => {
      if (index === 0) return providerToolResponse('functions.joy_probe:0', 'joy_probe');
      return structuredProvider(() => providerTextResponse('unused'))(body, index, init);
    });

    await verifyStructuredConnection(worker);
  });

  it('reports plan-only when the model answers the continuation without the token', async () => {
    const worker = await mountedWorker((body, index, init) => {
      if (index === 0) return providerToolResponse('probe-1', 'joy_probe');
      if (index === 1) return providerTextResponse('Done.');
      return structuredProvider(() => providerTextResponse('unused'))(body, index, init);
    });

    worker.send({ protocolVersion: JOY_AGENT_PROTOCOL_VERSION, type: 'test' });

    await vi.waitFor(() =>
      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'test-result',
          status: expect.objectContaining({ capability: 'plan-only' }),
        }),
      ),
    );
  });

  it('reports a provider usage limit as rate-limited, not as a network failure', async () => {
    const worker = await mountedWorker(() => new Response('{"error":"quota"}', { status: 429 }));

    worker.send({ protocolVersion: JOY_AGENT_PROTOCOL_VERSION, type: 'test' });

    await vi.waitFor(() =>
      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'test-result',
          status: {
            provider: 'openai-compatible',
            modelId: 'fixture-model',
            capability: 'incompatible',
            message: 'The provider says the usage limit is reached. Try again later.',
            reason: 'rate-limited',
          },
        }),
      ),
    );
    expect(JSON.stringify(worker.output)).not.toContain('CORS or network error');
  });

  it('gives each probe call its own deadline, so three replies of 16 seconds each all count', async () => {
    const [first, second, third] = [
      providerToolResponse('probe-1', 'joy_probe'),
      providerTextResponse(PROVIDER_TOOL_PROBE_CONTINUATION_TOKEN),
      providerTextResponse('plan-only probe ready'),
    ];
    // The three calls take 48 s together, more than one deadline, and each one is within its own.
    const worker = await mountedWorker(
      (_body, index) =>
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(index === 0 ? first : index === 1 ? second : third), 16_000);
        }),
    );
    vi.useFakeTimers();
    worker.send({ protocolVersion: JOY_AGENT_PROTOCOL_VERSION, type: 'test' });

    await vi.advanceTimersByTimeAsync(48_000);
    await Promise.resolve();

    expect(worker.output).toContainEqual(
      expect.objectContaining({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'test-result',
        status: expect.objectContaining({ capability: 'tool-loop' }),
      }),
    );
  });

  it('bounds a connection probe even when the provider ignores the abort signal', async () => {
    const worker = await mountedWorker(() => new Promise<Response>(() => undefined));
    vi.useFakeTimers();
    worker.send({ protocolVersion: JOY_AGENT_PROTOCOL_VERSION, type: 'test' });

    // Nothing has timed out at 44 s: the deadline is 45 s, not the 15 s of an earlier build.
    await vi.advanceTimersByTimeAsync(44_000);
    expect(worker.output).not.toContainEqual(expect.objectContaining({ type: 'test-result' }));
    await vi.advanceTimersByTimeAsync(1_001);
    await Promise.resolve();

    expect(worker.output).toContainEqual(
      expect.objectContaining({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'test-result',
        status: expect.objectContaining({
          capability: 'incompatible',
          message: 'Connection timed out',
        }),
      }),
    );
    expect(worker.fetcher).toHaveBeenCalledTimes(1);
  });

  it('only probes synthetic media after the explicit request and records partial support', async () => {
    const providerBodies: Record<string, unknown>[] = [];
    const worker = await mountedWorker((body) => {
      providerBodies.push(body);
      const content = (body.messages as readonly Record<string, unknown>[])[0]?.content;
      if (!Array.isArray(content)) throw new Error('Expected an explicit multimodal content array');
      const media = content[1] as Record<string, unknown> | undefined;
      if (media?.type === 'image_url')
        return providerResponse({
          role: 'assistant',
          content: PROVIDER_MEDIA_CAPABILITY_PROBE_ACK,
        });
      if (media?.type === 'input_audio')
        return providerResponse({
          role: 'assistant',
          content: PROVIDER_MEDIA_CAPABILITY_PROBE_ACK,
        });
      if (media?.type === 'video_url')
        return providerResponse({ role: 'assistant', content: 'Video input is unavailable.' });
      throw new Error('Unexpected synthetic media type');
    });

    // Configuration itself made zero provider calls; the tool-loop readiness
    // check remains its own, separately invoked probe.
    expect(worker.fetcher).not.toHaveBeenCalled();
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'probe-media-capabilities',
      requestId: 'media-probe-1',
    });

    await expect(waitForMediaCapabilityReport(worker)).resolves.toEqual({
      modelId: 'fixture-model',
      image: 'supported',
      audio: 'supported',
      video: 'unavailable',
      modalities: ['image', 'audio'],
    });
    expect(providerBodies).toHaveLength(3);
    for (const body of providerBodies) {
      expect(body).toMatchObject({ model: 'fixture-model', max_tokens: 1024 });
      expect(body.tools).toBeUndefined();
      expect(body.tool_choice).toBeUndefined();
      const content = (body.messages as readonly Record<string, unknown>[])[0]?.content;
      expect(Array.isArray(content)).toBe(true);
    }
    // A provider request is the Worker's transport to the broker, so it alone carries the probe body.
    // Every other message, the events and results included, must stay free of fixture media.
    const serializedOutput = JSON.stringify(
      worker.output.filter((message) => message.type !== 'provider-request'),
    );
    expect(serializedOutput).not.toContain('fixture-only');
    expect(serializedOutput).not.toContain('data:image');
    expect(serializedOutput).not.toContain('data:video');
    expect(serializedOutput).not.toContain(PROVIDER_MEDIA_CAPABILITY_PROBE_ACK);
  });

  it('rejects a hostile private image request above the first-release cap before requesting evidence', async () => {
    const worker = await mountedWorker(
      structuredProvider((body, _index, init) => {
        const content = (body.messages as readonly Record<string, unknown>[])[0]?.content;
        if (Array.isArray(content))
          return providerResponse({
            role: 'assistant',
            content: PROVIDER_MEDIA_CAPABILITY_PROBE_ACK,
          });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }),
    );
    await verifyStructuredConnection(worker);
    const port = worker.bindPrivateObservationPort();
    const authority = {
      projectId: 'project-1',
      revision: 'revision-1',
      run: { runId: 'private-review-run', epoch: 1 },
      modelId: 'fixture-model',
      promptPolicyDigest: 'policy-1',
    } as const;
    const range = { domain: 'source' as const, startUs: 0, endUs: 1_000_000 };
    const evidenceIds = ['frame-1'] as const;
    const expiresAtMs = Date.now() + 60_000;

    await vi.waitFor(() =>
      expect(port.output).toContainEqual(
        expect.objectContaining({ type: 'session-ready', sessionEpoch: 1 }),
      ),
    );
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'probe-media-capabilities',
      requestId: 'private-port-image-capability',
    });
    await expect(
      waitForMediaCapabilityReport(worker, 'private-port-image-capability'),
    ).resolves.toMatchObject({
      image: 'supported',
    });

    run(worker, { runId: authority.run.runId, prompt: 'hold this run', mode: 'plan-only' });
    await vi.waitFor(() => expect(worker.fetcher).toHaveBeenCalledTimes(7));
    port.send({
      type: 'register-review-lease',
      requestId: 'private-lease-request',
      sessionEpoch: 1,
      authority,
      manifestId: 'manifest-1',
      range,
      evidenceIds,
      expiresAtMs,
    });
    await vi.waitFor(() =>
      expect(port.output).toContainEqual(
        expect.objectContaining({ type: 'lease-registered', requestId: 'private-lease-request' }),
      ),
    );
    const lease = port.output.find(
      (
        message,
      ): message is Extract<
        PrivateObservationWorkerToMainMessage,
        { readonly type: 'lease-registered' }
      > => message.type === 'lease-registered' && message.requestId === 'private-lease-request',
    );
    if (lease === undefined) throw new Error('Expected a private review lease');

    port.send({
      type: 'start',
      transferId: 'hostile-private-transfer',
      sessionEpoch: 1,
      leaseId: lease.leaseId,
      authority,
      range,
      evidenceIds,
      maxBytes: MAX_PRIVATE_OBSERVATION_FIRST_RELEASE_BYTES + 1,
      expiresAtMs,
      prompt: 'review approved evidence',
    });
    await vi.waitFor(() =>
      expect(port.output).toContainEqual(
        expect.objectContaining({
          type: 'result',
          transferId: 'hostile-private-transfer',
          result: { ok: false, code: 'invalid-request' },
        }),
      ),
    );
    expect(port.output.some((message) => message.type === 'need-evidence')).toBe(false);
    expect(worker.fetcher).toHaveBeenCalledTimes(7);

    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'cancel',
      runId: authority.run.runId,
      runEpoch: authority.run.epoch,
    });
    await waitForRunFinished(worker, authority.run.runId, authority.run.epoch);
    port.close();
  });

  it('completes private image review when encoded base64 JSON exceeds raw evidence maxBytes', async () => {
    const worker = await mountedWorker(
      structuredProvider((body, _index, init) => {
        const content = (body.messages as readonly Record<string, unknown>[])[0]?.content;
        if (Array.isArray(content)) {
          const textPart = content[0] as { readonly text?: string } | undefined;
          const answer = textPart?.text?.includes(PROVIDER_MEDIA_CAPABILITY_PROBE_ACK)
            ? PROVIDER_MEDIA_CAPABILITY_PROBE_ACK
            : 'Frame review observed clean frames.';
          return providerResponse({ role: 'assistant', content: answer });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }),
    );
    await verifyStructuredConnection(worker);
    const port = worker.bindPrivateObservationPort();
    const authority = {
      projectId: 'project-1',
      revision: 'revision-1',
      run: { runId: 'private-review-budget-run', epoch: 1 },
      modelId: 'fixture-model',
      promptPolicyDigest: 'policy-1',
    } as const;
    const range = { domain: 'composition' as const, startUs: 0, endUs: 1_000_000 };
    const evidenceIds = ['qc-contact-1'] as const;
    const expiresAtMs = Date.now() + 60_000;

    await vi.waitFor(() =>
      expect(port.output).toContainEqual(
        expect.objectContaining({ type: 'session-ready', sessionEpoch: 1 }),
      ),
    );
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'probe-media-capabilities',
      requestId: 'private-port-budget-capability',
    });
    await expect(
      waitForMediaCapabilityReport(worker, 'private-port-budget-capability'),
    ).resolves.toMatchObject({
      image: 'supported',
    });

    run(worker, { runId: authority.run.runId, prompt: 'hold this run', mode: 'plan-only' });
    await vi.waitFor(() => expect(worker.fetcher).toHaveBeenCalledTimes(7));
    port.send({
      type: 'register-review-lease',
      requestId: 'private-budget-lease',
      sessionEpoch: 1,
      authority,
      manifestId: 'manifest-budget',
      range,
      evidenceIds,
      expiresAtMs,
    });
    await vi.waitFor(() =>
      expect(port.output).toContainEqual(
        expect.objectContaining({ type: 'lease-registered', requestId: 'private-budget-lease' }),
      ),
    );
    const lease = port.output.find(
      (
        message,
      ): message is Extract<
        PrivateObservationWorkerToMainMessage,
        { readonly type: 'lease-registered' }
      > => message.type === 'lease-registered' && message.requestId === 'private-budget-lease',
    );
    if (lease === undefined) throw new Error('Expected a private review lease');

    const rawBytes = new Uint8Array(4_096).fill(0xab);
    port.send({
      type: 'start',
      transferId: 'private-budget-transfer',
      sessionEpoch: 1,
      leaseId: lease.leaseId,
      authority,
      range,
      evidenceIds,
      maxBytes: rawBytes.byteLength,
      expiresAtMs,
      prompt: 'Review the supplied contact sheet.',
    });
    await vi.waitFor(() =>
      expect(port.output).toContainEqual(
        expect.objectContaining({
          type: 'need-evidence',
          transferId: 'private-budget-transfer',
        }),
      ),
    );
    port.send({
      type: 'evidence',
      transferId: 'private-budget-transfer',
      sessionEpoch: 1,
      evidence: [{ evidenceId: 'qc-contact-1', mimeType: 'image/jpeg', data: rawBytes.buffer }],
    });
    await vi.waitFor(() =>
      expect(port.output).toContainEqual(
        expect.objectContaining({
          type: 'result',
          transferId: 'private-budget-transfer',
          result: expect.objectContaining({
            ok: true,
            analysis: {
              text: 'Frame review observed clean frames.',
              submittedEvidenceIds: ['qc-contact-1'],
            },
          }),
        }),
      ),
    );

    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'cancel',
      runId: authority.run.runId,
      runEpoch: authority.run.epoch,
    });
    await waitForRunFinished(worker, authority.run.runId, authority.run.epoch);
    port.close();
  });

  it('fails closed for hostile media responses without exposing provider data', async () => {
    const secret = 'sk-owner-secret-must-not-appear';
    const worker = await mountedWorker((body) => {
      const content = (body.messages as readonly Record<string, unknown>[])[0]?.content;
      const media = Array.isArray(content)
        ? (content[1] as Record<string, unknown> | undefined)
        : undefined;
      if (media?.type === 'image_url')
        return providerResponse({
          role: 'assistant',
          content: PROVIDER_MEDIA_CAPABILITY_PROBE_ACK,
        });
      if (media?.type === 'input_audio')
        return providerResponse({
          role: 'assistant',
          content: PROVIDER_MEDIA_CAPABILITY_PROBE_ACK,
          tool_calls: [],
          apiKey: secret,
        });
      return new Response('{"choices":', { headers: { 'content-type': 'application/json' } });
    });

    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'probe-media-capabilities',
      requestId: 'hostile-media',
    });

    await expect(waitForMediaCapabilityReport(worker, 'hostile-media')).resolves.toEqual({
      modelId: 'fixture-model',
      image: 'supported',
      audio: 'unavailable',
      video: 'unavailable',
      modalities: ['image'],
    });
    expect(JSON.stringify(worker.output)).not.toContain(secret);
    expect(JSON.stringify(worker.output)).not.toContain('"choices"');
  });

  it('bounds explicit media probes even if every provider request ignores abort', async () => {
    const worker = await mountedWorker(() => new Promise<Response>(() => undefined));
    vi.useFakeTimers();
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'probe-media-capabilities',
      requestId: 'media-timeout',
    });

    await vi.advanceTimersByTimeAsync(20_001);
    await Promise.resolve();

    expect(await waitForMediaCapabilityReport(worker, 'media-timeout')).toEqual({
      modelId: 'fixture-model',
      image: 'unavailable',
      audio: 'unavailable',
      video: 'unavailable',
      modalities: [],
    });
    expect(worker.fetcher).toHaveBeenCalledTimes(3);
  });

  it('cancels a stale media probe when its configured model session is replaced', async () => {
    const worker = await mountedWorker(
      (_body, _index, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'probe-media-capabilities',
      requestId: 'stale-media',
    });
    await vi.waitFor(() => expect(worker.fetcher).toHaveBeenCalledTimes(3));
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'configure',
      config: {
        provider: 'openai-compatible',
        baseUrl: 'https://provider.example/v1',
        modelId: 'replacement-model',
        profileId: 'profile-test',
      },
    });

    await vi.waitFor(() =>
      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'error',
          requestId: 'stale-media',
          code: 'JOY_AGENT_ABORTED',
        }),
      ),
    );
    expect(
      worker.output.some(
        (message) =>
          message.type === 'media-capability-result' && message.requestId === 'stale-media',
      ),
    ).toBe(false);
  });

  it('rejects injected structured context and sends only prompt plus host-RPC facts to the provider', async () => {
    const providerBodies: Record<string, unknown>[] = [];
    const worker = await mountedWorker(
      structuredProvider((body) => {
        providerBodies.push(body);
        if (providerBodies.length === 1)
          return providerTextResponse(JSON.stringify({ summary: 'A safe answer' }));
        throw new Error('Unexpected structured provider request');
      }),
    );
    await verifyStructuredConnection(worker);

    worker.sendRaw({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'run',
      request: {
        runId: 'blocked-context',
        runEpoch: 1,
        prompt: 'edit',
        mode: 'tool-loop',
        context: { privateMarker: 'TOP_SECRET_CONTEXT' },
      },
    });
    await Promise.resolve();
    expect(worker.fetcher).toHaveBeenCalledTimes(3);

    run(worker, {
      runId: 'no-context',
      runEpoch: 4,
      prompt: 'Answer without editing',
      mode: 'tool-loop',
    });
    await waitForRunFinished(worker, 'no-context', 4);
    expect(providerBodies).toHaveLength(1);
    const providerBody = providerBodies[0];
    if (providerBody === undefined) throw new Error('Expected structured provider request');
    expect(JSON.stringify(providerBody)).not.toContain('TOP_SECRET_CONTEXT');
    const messages = providerBody.messages as Record<string, unknown>[];
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'Answer without editing' });
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'no-context',
          runEpoch: 4,
          phase: 'completed',
          result: { kind: 'answer', text: 'A safe answer' },
        }),
      }),
    );
  });

  it('uses host RPC for read → canonical repair → opaque prepared preview and preserves the outer epoch', async () => {
    let validationAttempts = 0;
    const validateArgs: HostRpcJson[] = [];
    const worker = await mountedWorker(
      structuredProvider((_body, exchangeIndex) => {
        if (exchangeIndex === 0)
          return providerToolResponse('read-1', 'read_project_context', { domain: 'overview' });
        if (exchangeIndex === 1)
          return providerToolResponse('invalid-1', 'validate_proposal', {
            summary: 'Caption pass',
            operations: [{ kind: 'caption.setBurnIn', enabled: 'yes' }],
          });
        if (exchangeIndex === 2)
          return providerToolResponse('repair-1', 'validate_proposal', {
            summary: 'Caption pass',
            operations: [{ kind: 'caption.setBurnIn', enabled: true }],
          });
        throw new Error(`Unexpected exchange ${exchangeIndex}`);
      }),
      defaultHostMethods({
        read_project_context: () => ({
          domain: 'overview',
          revision: 'revision-42',
          records: [{ id: 'track-1', title: 'Captions' }],
        }),
        validate_proposal: (args) => {
          validateArgs.push(args);
          validationAttempts += 1;
          if (validationAttempts === 1) {
            throw new HostRpcDiagnosticError({
              code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
              retryable: true,
              operation: 'caption.setBurnIn',
              field: 'enabled',
              facts: { requiredType: 'boolean' },
            });
          }
          return {
            summary: 'Caption pass',
            baseRevision: 'revision-42',
            changeSetId: 'prepared-change-42',
            operationDigest: DIGEST_A,
            bindingDigest: DIGEST_B,
            operationCount: 1,
          };
        },
      }),
    );
    await verifyStructuredConnection(worker);

    run(worker, {
      runId: 'semantic-preview',
      runEpoch: 7,
      prompt: 'Make captions readable',
      baseRevision: 'revision-42',
      mode: 'tool-loop',
    });
    await waitForRunFinished(worker, 'semantic-preview', 7);

    expect(validationAttempts).toBe(2);
    expect(validateArgs).toHaveLength(2);
    const proposalEvent = worker.output.find(
      (message) =>
        message.type === 'event' &&
        message.event.runId === 'semantic-preview' &&
        message.event.phase === 'previewing' &&
        message.event.proposal !== undefined,
    );
    if (proposalEvent?.type !== 'event' || proposalEvent.event.proposal === undefined)
      throw new Error('Expected opaque prepared proposal');
    expect(proposalEvent.event).toMatchObject({ runEpoch: 7, phase: 'previewing' });
    expect(proposalEvent.event.proposal).toEqual({
      summary: 'Caption pass',
      baseRevision: 'revision-42',
      changeSetId: 'prepared-change-42',
      operationDigest: DIGEST_A,
      bindingDigest: DIGEST_B,
      operationCount: 1,
    });
    expect('operations' in proposalEvent.event.proposal).toBe(false);
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({ phase: 'awaiting-approval', runEpoch: 7 }),
      }),
    );
    expect(JSON.stringify(worker.output)).not.toContain('fixture-only');
  });

  it('continues a structured run when the system clock moves backwards', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const worker = await mountedWorker(
        structuredProvider((_body, index) => {
          if (index === 0) {
            clock.mockReturnValue(now - 1_000);
            return providerToolResponse('clock-read', 'read_project_context', {
              domain: 'overview',
            });
          }
          return providerToolResponse('clock-preview', 'validate_proposal', {
            summary: 'Caption pass',
            operations: [{ kind: 'caption.setBurnIn', enabled: true }],
          });
        }),
      );
      await verifyStructuredConnection(worker);
      run(worker, {
        runId: 'clock-rollback',
        runEpoch: 1,
        prompt: 'Update captions',
        mode: 'tool-loop',
      });
      await waitForRunFinished(worker, 'clock-rollback', 1);
      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({ runId: 'clock-rollback', phase: 'awaiting-approval' }),
        }),
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('uses the exact host-approved observation catalog and marks its reads as inspecting', async () => {
    let advertisedNames: unknown;
    const parse = (value: HostRpcJson): HostRpcJson => value;
    const worker = await mountedWorker(
      structuredProvider((body, exchangeIndex) => {
        if (exchangeIndex === 0) {
          advertisedNames = (
            body.tools as { readonly function?: { readonly name?: unknown } }[]
          ).map((tool) => tool.function?.name);
          return providerToolResponse('read-observation-context', 'read_project_context', {
            domain: 'overview',
          });
        }
        if (exchangeIndex === 1)
          return providerToolResponse('describe-observation-asset', 'media_describe', {
            assetId: 'asset-1',
          });
        if (exchangeIndex === 2)
          return providerTextResponse(JSON.stringify({ summary: 'The intro is ready to review.' }));
        throw new Error(`Unexpected observation exchange ${exchangeIndex}`);
      }),
      {
        ...defaultHostMethods(),
        media_describe: {
          parseArgs: parse,
          execute: () => ({
            assetId: 'asset-1',
            assetDigest: DIGEST_A,
            kind: 'video',
            durationUs: 1_000_000,
            streamCount: 1,
            transcriptAvailable: false,
          }),
          parseResult: parse,
        },
      },
    );
    await verifyStructuredConnection(worker);

    run(worker, {
      runId: 'observation-catalog',
      runEpoch: 8,
      prompt: 'Inspect the intro before suggesting edits',
      mode: 'tool-loop',
      allowedToolNames: ['read_project_context', 'media_describe'],
    });
    await waitForRunFinished(worker, 'observation-catalog', 8);

    expect(advertisedNames).toEqual(['read_project_context', 'media_describe']);
    expect(
      worker.output.filter(
        (message) =>
          message.type === 'event' &&
          message.event.runId === 'observation-catalog' &&
          message.event.phase === 'inspecting',
      ),
    ).toHaveLength(2);
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'observation-catalog',
          phase: 'completed',
          result: { kind: 'answer', text: 'The intro is ready to review.' },
        }),
      }),
    );
  });

  it('permits non-mutating answer and clarification results with zero edit operations', async () => {
    const worker = await mountedWorker(
      structuredProvider((_body, exchangeIndex) =>
        exchangeIndex === 0
          ? providerTextResponse(JSON.stringify({ summary: 'The timeline is ready to review.' }))
          : providerTextResponse(JSON.stringify({ question: 'Which clip should be shorter?' })),
      ),
    );
    await verifyStructuredConnection(worker);

    run(worker, { runId: 'answer', runEpoch: 1, prompt: 'What can improve?', mode: 'tool-loop' });
    await waitForRunFinished(worker, 'answer', 1);
    run(worker, { runId: 'clarify', runEpoch: 3, prompt: 'Make it better', mode: 'tool-loop' });
    await waitForRunFinished(worker, 'clarify', 3);

    const completed = worker.output.filter(
      (message) => message.type === 'event' && message.event.phase === 'completed',
    );
    expect(completed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({
            result: { kind: 'answer', text: 'The timeline is ready to review.' },
          }),
        }),
        expect.objectContaining({
          event: expect.objectContaining({
            result: { kind: 'clarification', question: 'Which clip should be shorter?' },
          }),
        }),
      ]),
    );
    expect(
      worker.output.some(
        (message) => message.type === 'event' && message.event.proposal !== undefined,
      ),
    ).toBe(false);
  });

  it.each(['plan-only', 'tool-loop'] as const)(
    'reports a %s reply that ran out of output room as JOY_AGENT_EMPTY_ANSWER',
    async (mode) => {
      const worker = await mountedWorker(
        structuredProvider(() => providerResponse({ role: 'assistant', content: null }, 'length')),
      );
      await verifyStructuredConnection(worker);

      run(worker, { runId: `room-${mode}`, runEpoch: 4, prompt: 'Summarize', mode });
      await waitForRunFinished(worker, `room-${mode}`, 4);

      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({
            runId: `room-${mode}`,
            phase: 'failed',
            errorCode: 'JOY_AGENT_EMPTY_ANSWER',
            message: 'The model used its output room without sending an answer',
          }),
        }),
      );
    },
  );

  it.each([
    {
      status: 401,
      errorCode: 'JOY_AGENT_AUTH_FAILED',
      message: 'Provider authentication failed',
    },
    {
      status: 429,
      errorCode: 'JOY_AGENT_RATE_LIMITED',
      message: 'The provider says the usage limit is reached. Try again later.',
    },
    {
      status: 503,
      errorCode: 'JOY_AGENT_PROVIDER_UNAVAILABLE',
      message: 'The provider returned a server error. Try again later.',
    },
  ])(
    'maps synthetic HTTP $status to a safe typed run failure without retrying',
    async ({ status, errorCode, message }) => {
      const secretMarker = 'provider-body-secret-sentinel';
      const worker = await mountedWorker(
        structuredProvider(() => new Response(secretMarker, { status })),
      );
      await verifyStructuredConnection(worker);
      const callsBeforeRun = worker.fetcher.mock.calls.length;
      const requestsBeforeRun = worker.output.filter(
        (entry) => entry.type === 'provider-request',
      ).length;

      run(worker, {
        runId: `provider-${status}`,
        runEpoch: 12,
        prompt: 'Preserve this unsent draft sentinel',
        mode: 'tool-loop',
      });
      await waitForRunFinished(worker, `provider-${status}`, 12);

      expect(worker.fetcher.mock.calls.length - callsBeforeRun).toBe(1);
      expect(
        worker.output.filter((entry) => entry.type === 'provider-request').length -
          requestsBeforeRun,
      ).toBe(1);
      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({
            runId: `provider-${status}`,
            phase: 'failed',
            errorCode,
            message,
          }),
        }),
      );
      expect(worker.output.some((entry) => entry.type === 'event' && entry.event.proposal)).toBe(
        false,
      );
      expect(JSON.stringify(worker.output)).not.toContain(secretMarker);
      const runEvents = worker.output.filter((entry) => entry.type === 'event');
      expect(JSON.stringify(runEvents)).not.toContain('Preserve this unsent draft sentinel');
    },
  );

  it.each([
    [25_000, false],
    [45_000, false],
    [25_000, true],
  ] as const)(
    'bounds three consecutive stock clips with %i ms downloads after eight reads, repairing batch %s',
    async (downloadMs, repair) => {
      const ids = ['pexels:video:101', 'pexels:video:102', 'pexels:image:103'];
      const operations = ids.map((_, i) => ({
        kind: 'timeline.insertExistingAsset',
        id: 'place-' + i,
        compositionId: 'root',
        targetTrackId: 'footage',
        assetId: 'asset-' + i,
        startUs: i * 3_000_000,
        durationUs: 3_000_000,
        dependsOn: [],
      }));
      const group = (name: string, inputs: HostRpcJson[], prefix = name) =>
        providerResponse({
          role: 'assistant',
          content: null,
          tool_calls: inputs.map((input, i) => ({
            id: prefix + '-' + i,
            type: 'function',
            function: { name, arguments: JSON.stringify(input) },
          })),
        });

      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const search = vi.fn(async () => {
        await wait(11_000);
        return { ok: true, items: ids.map((id) => ({ id })) };
      });
      const download = vi.fn(async (args: { stockId: string }) => {
        await wait(downloadMs);
        const i = ids.findIndex((stockId) => args.stockId === stockId);
        return { ok: i >= 0, assetId: 'asset-' + i };
      });
      const validate = vi.fn((_args: HostRpcJson) => ({
        summary: 'Preserve the title and add three clips',
        baseRevision: 'revision-42',
        changeSetId: 'stock-preview',
        operationDigest: DIGEST_A,
        bindingDigest: DIGEST_B,
        operationCount: 3,
      }));
      const worker = await mountedWorker(
        structuredProvider(async (body, index) => {
          await wait(6_000);
          if (index === 0)
            return providerToolResponse('overview', 'read_project_context', { domain: 'overview' });
          if (index === 1)
            return group(
              'read_project_context',
              ['tracks', 'clips', 'titles'].map((domain) => ({ domain })),
            );
          if (index === 2)
            return group(
              'stock_search',
              ['night street', 'night traffic', 'night walking', 'portrait'].map((query, i) => ({
                query,
                kind: i === 3 ? 'image' : 'video',
                provider: 'pexels',
              })),
            );
          if (repair && index === 3)
            return group(
              'stock_import',
              ids.map((id) => ({ id })),
              'bad',
            );
          if (index === (repair ? 4 : 3)) {
            if (repair) {
              const replies = (body.messages as { content: string }[]).slice(-3);
              for (const reply of replies)
                expect(JSON.parse(reply.content)).toMatchObject({
                  ok: false,
                  code: 'JOY_AGENT_RPC_INVALID_REQUEST',
                  field: 'stockId',
                  repairable: true,
                });
            }
            return group(
              'stock_import',
              ids.map((stockId) => ({ stockId })),
            );
          }
          if (index === (repair ? 5 : 4))
            return providerToolResponse('proposal', 'validate_proposal', {
              summary: 'Add three clips',
              operations,
            });
          throw new Error('Unexpected extra turn');
        }),
        {
          ...createJoyAgentHostRpcMethods({
            context: createJoyAgentPagedContext({
              projectId: 'project-1',
              revision: 'revision-42',
            }),
            stock: { search, importStock: download },
          }),
          ...defaultHostMethods({
            read_project_context: () => ({
              revision: 'revision-42',
              records: [{ id: 'title-existing' }, { id: 'footage' }],
            }),
            validate_proposal: validate,
          }),
        },
      );
      await verifyStructuredConnection(worker);
      vi.useFakeTimers();
      run(worker, {
        runId: 'stock-budget',
        runEpoch: 7,
        baseRevision: 'revision-42',
        prompt:
          'Keep the title and place two night street videos then one portrait, three seconds each.',
        mode: 'tool-loop',
        budgetPolicy: { activeTimeMs: 180_000 },
        allowedToolNames: [
          'read_project_context',
          'stock_search',
          'stock_import',
          'validate_proposal',
        ],
      });
      // The complete run takes 149 s or 209 s. The third slow download
      // must stop at 180 s despite remaining inside its 75 s RPC allowance.
      const expires = downloadMs === 45_000;
      await vi.advanceTimersByTimeAsync(expires ? 179_999 : repair ? 155_001 : 149_001);
      if (expires) {
        expect(download).toHaveBeenCalledTimes(3);
        expect(
          worker.output.some((m) => m.type === 'run-finished' && m.runId === 'stock-budget'),
        ).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      await waitForRunFinished(worker, 'stock-budget', 7);
      const phases = worker.output.flatMap((m) =>
        m.type === 'event' && m.event.runId === 'stock-budget'
          ? [{ phase: m.event.phase, seq: m.event.seq, code: m.event.errorCode }]
          : [],
      );
      if (expires) {
        expect(phases.at(-1)).toMatchObject({ phase: 'failed', code: 'JOY_AGENT_TIMEOUT' });
        expect(validate).not.toHaveBeenCalled();
        return;
      }
      expect(phases.at(-1)).toEqual({
        phase: 'awaiting-approval',
        seq: repair ? 19 : 16,
        code: undefined,
      });
      expect(search).toHaveBeenCalledTimes(4);
      expect(download).toHaveBeenCalledTimes(3);
      expect(validate).toHaveBeenCalledExactlyOnceWith(
        { summary: 'Add three clips', operations },
        expect.anything(),
      );
    },
  );

  it('stops the batch after a malformed stock result without retrying an executed import', async () => {
    const download = vi.fn(() => ({ assetId: 'already-saved' }));
    const provider = vi.fn((_body: unknown, index: number) => {
      if (index === 0)
        return providerToolResponse('read', 'read_project_context', { domain: 'overview' });
      if (index === 1)
        return providerResponse({
          role: 'assistant',
          content: null,
          tool_calls: [1, 2].map((i) => ({
            id: 'download-' + i,
            type: 'function',
            function: {
              name: 'stock_import',
              arguments: JSON.stringify({ stockId: 'pexels:video:' + i }),
            },
          })),
        });
      return providerTextResponse('Unexpected repair');
    });
    const worker = await mountedWorker(structuredProvider(provider), {
      ...createJoyAgentHostRpcMethods({
        context: createJoyAgentPagedContext({ projectId: 'project-1', revision: 'revision-42' }),
        stock: { search: () => ({ ok: true }), importStock: download },
      }),
      ...defaultHostMethods(),
    });
    await verifyStructuredConnection(worker);
    run(worker, {
      runId: 'stock-result',
      runEpoch: 7,
      mode: 'tool-loop',
      prompt: 'Add clips',
      allowedToolNames: [
        'read_project_context',
        'stock_search',
        'stock_import',
        'validate_proposal',
      ],
    });
    await waitForRunFinished(worker, 'stock-result', 7);
    expect(download).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'stock-result',
          phase: 'failed',
          errorCode: 'JOY_AGENT_INVALID_PROPOSAL',
        }),
      }),
    );
  });

  it('reports an oversized tool batch as a tool limit without dispatching', async () => {
    const worker = await mountedWorker(
      structuredProvider(() =>
        providerResponse({
          role: 'assistant',
          content: null,
          tool_calls: Array.from({ length: DEFAULT_JOY_AGENT_POLICY.maxToolCalls + 1 }, (_, i) => ({
            id: 'call-' + i,
            type: 'function',
            function: { name: 'read_project_context', arguments: '{}' },
          })),
        }),
      ),
    );
    await verifyStructuredConnection(worker);
    run(worker, { runId: 'limit', runEpoch: 7, prompt: 'Summarize', mode: 'tool-loop' });
    await waitForRunFinished(worker, 'limit', 7);
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'limit',
          phase: 'failed',
          seq: 3,
          errorCode: 'JOY_AGENT_TOOL_LIMIT',
        }),
      }),
    );
  });

  it.each([
    // An empty reply that says stop keeps its existing code. The tool loop still reports it as a
    // network failure; that is a candidate for a later change, not part of this one.
    { mode: 'plan-only' as const, code: 'JOY_AGENT_INVALID_PROPOSAL' },
    { mode: 'tool-loop' as const, code: 'JOY_AGENT_CORS_OR_NETWORK' },
  ])('keeps the existing code for an empty $mode reply that says stop', async ({ mode, code }) => {
    const worker = await mountedWorker(
      structuredProvider(() => providerResponse({ role: 'assistant', content: null }, 'stop')),
    );
    await verifyStructuredConnection(worker);

    run(worker, { runId: `stop-${mode}`, runEpoch: 7, prompt: 'Summarize', mode });
    await waitForRunFinished(worker, `stop-${mode}`, 7);

    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: `stop-${mode}`,
          phase: 'failed',
          errorCode: code,
        }),
      }),
    );
    expect(JSON.stringify(worker.output)).not.toContain('JOY_AGENT_EMPTY_ANSWER');
  });

  it('leaves a reply that has tool calls alone, even when finish_reason is length', async () => {
    const worker = await mountedWorker(
      structuredProvider((_body, exchangeIndex) =>
        exchangeIndex === 0
          ? providerResponse(
              {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'read-length',
                    type: 'function',
                    function: {
                      name: 'read_project_context',
                      arguments: JSON.stringify({ domain: 'overview' }),
                    },
                  },
                ],
              },
              'length',
            )
          : providerTextResponse(JSON.stringify({ summary: 'The overview is ready.' })),
      ),
    );
    await verifyStructuredConnection(worker);

    run(worker, {
      runId: 'tool-length',
      runEpoch: 5,
      prompt: 'Read the overview',
      mode: 'tool-loop',
    });
    await waitForRunFinished(worker, 'tool-length', 5);

    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'tool-length',
          phase: 'completed',
          result: { kind: 'answer', text: 'The overview is ready.' },
        }),
      }),
    );
    expect(JSON.stringify(worker.output)).not.toContain('JOY_AGENT_EMPTY_ANSWER');
  });

  it.each([
    { baseUrl: 'https://api.minimax.io/v1', budget: 16384 },
    { baseUrl: 'https://provider.example/v1', budget: 16384 },
    { baseUrl: 'https://api.anthropic.com/v1', budget: 8192 },
    { baseUrl: 'http://127.0.0.1:11434/v1', budget: 4096 },
  ])(
    'sends max_tokens $budget on the main answer call for $baseUrl',
    async ({ baseUrl, budget }) => {
      const worker = await mountedWorker(
        structuredProvider(() => providerTextResponse(JSON.stringify({ summary: 'Ready.' }))),
        defaultHostMethods(),
        baseUrl,
      );
      await verifyStructuredConnection(worker);

      run(worker, {
        runId: `budget-${budget}`,
        runEpoch: 6,
        prompt: 'Summarize',
        mode: 'plan-only',
      });
      await waitForRunFinished(worker, `budget-${budget}`, 6);

      // The main call is the one whose first message is the system instruction; the probes have none.
      const mainBodies = worker.fetcher.mock.calls
        .map((call) => parseBody(call[1] as RequestInit | undefined))
        .filter((body) => {
          const messages = body.messages;
          return Array.isArray(messages) && isRecord(messages[0]) && messages[0].role === 'system';
        });
      expect(mainBodies).toHaveLength(1);
      expect(mainBodies[0]?.max_tokens).toBe(budget);
    },
  );

  it('emits JOY_AGENT_PERMISSION_DENIED in Suggest mode without invoking edit host tools (6B.1-03)', async () => {
    const validate = vi.fn(() => {
      throw new Error('validate_proposal must not be invoked in Suggest mode');
    });
    const worker = await mountedWorker(
      structuredProvider((_body, exchangeIndex) => {
        if (exchangeIndex === 0) {
          return providerToolResponse('read-1', 'read_project_context', { domain: 'overview' });
        }
        return providerToolResponse('edit-1', 'validate_proposal', {
          summary: 'Attempt disallowed edit',
          operations: [],
        });
      }),
      defaultHostMethods({ validate_proposal: validate }),
    );
    await verifyStructuredConnection(worker);

    run(worker, {
      runId: 'suggest-denied',
      runEpoch: 1,
      prompt: 'Edit timeline',
      mode: 'tool-loop',
      permissionPolicy: SUGGEST_ONLY_PERMISSION_POLICY,
    });
    await waitForRunFinished(worker, 'suggest-denied', 1);

    expect(validate).not.toHaveBeenCalled();
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'suggest-denied',
          phase: 'failed',
          errorCode: 'JOY_AGENT_PERMISSION_DENIED',
        }),
      }),
    );
  });

  it('propagates honest measured usage when provider reports counters (6B.1-03)', async () => {
    const measuredWorker = await mountedWorker(
      structuredProvider(
        () =>
          new Response(
            JSON.stringify({
              choices: [
                { message: { role: 'assistant', content: JSON.stringify({ summary: 'Done.' }) } },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    await verifyStructuredConnection(measuredWorker);
    run(measuredWorker, { runId: 'usage-measured', runEpoch: 1, prompt: 'Hi', mode: 'plan-only' });
    await waitForRunFinished(measuredWorker, 'usage-measured', 1);
    expect(measuredWorker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'usage-measured',
          phase: 'completed',
          usage: { accuracy: 'measured', inputTokens: 120, outputTokens: 45, totalTokens: 165 },
        }),
      }),
    );
  });

  it('propagates unknown usage without fabricating zero counters when provider omits usage (6B.1-03)', async () => {
    const unknownWorker = await mountedWorker(
      structuredProvider(() => providerTextResponse(JSON.stringify({ summary: 'No usage.' }))),
    );
    await verifyStructuredConnection(unknownWorker);
    run(unknownWorker, { runId: 'usage-unknown', runEpoch: 1, prompt: 'Hi', mode: 'plan-only' });
    await waitForRunFinished(unknownWorker, 'usage-unknown', 1);
    expect(unknownWorker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'usage-unknown',
          phase: 'completed',
          usage: { accuracy: 'unknown' },
        }),
      }),
    );
  });

  it('emits JOY_AGENT_IDLE_TIMEOUT when a run stalls past idleTimeoutMs (6B.1-03)', async () => {
    const worker = await mountedWorker(
      structuredProvider(
        () =>
          new Promise<Response>(() => {
            // Deliberately stalls until idle timeout fires
          }),
      ),
    );
    await verifyStructuredConnection(worker);
    vi.useFakeTimers();
    try {
      run(worker, {
        runId: 'idle-stall',
        runEpoch: 1,
        prompt: 'Wait forever',
        mode: 'plan-only',
        budgetPolicy: { idleTimeoutMs: 5_000, activeTimeMs: 300_000 },
      });
      await vi.advanceTimersByTimeAsync(5_050);
      await waitForRunFinished(worker, 'idle-stall', 1);
      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({
            runId: 'idle-stall',
            phase: 'failed',
            errorCode: 'JOY_AGENT_IDLE_TIMEOUT',
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['URL', 'https://provider.example.invalid/private-result'],
    ['credential', 'sk-abcdefghijklmnopqrst'],
  ])(
    'rejects a provider-derived %s-shaped result before it reaches the UI',
    async (_kind, unsafe) => {
      const worker = await mountedWorker(
        structuredProvider((_body, exchangeIndex) => {
          expect(exchangeIndex).toBe(0);
          return providerTextResponse(unsafe);
        }),
      );
      await verifyStructuredConnection(worker);

      run(worker, {
        runId: `unsafe-${_kind.toLowerCase()}`,
        runEpoch: 9,
        prompt: 'Give a safe answer',
        mode: 'plan-only',
      });
      await waitForRunFinished(worker, `unsafe-${_kind.toLowerCase()}`, 9);

      expect(worker.output).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({
            runId: `unsafe-${_kind.toLowerCase()}`,
            runEpoch: 9,
            phase: 'failed',
            errorCode: 'JOY_AGENT_INVALID_PROPOSAL',
          }),
        }),
      );
      expect(
        worker.output.some(
          (message) =>
            message.type === 'event' &&
            message.event.runId === `unsafe-${_kind.toLowerCase()}` &&
            message.event.phase === 'completed',
        ),
      ).toBe(false);
      expect(JSON.stringify(worker.output)).not.toContain(unsafe);
    },
  );

  it('cancels an in-flight provider turn, cancels the matching host epoch, and closes the run', async () => {
    let exchangeCalls = 0;
    const worker = await mountedWorker(
      structuredProvider((_body, exchangeIndex, init) => {
        exchangeCalls += 1;
        if (exchangeIndex === 0)
          return providerToolResponse('read-before-cancel', 'read_project_context', {
            domain: 'overview',
          });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }),
    );
    await verifyStructuredConnection(worker);

    run(worker, { runId: 'cancel-me', runEpoch: 5, prompt: 'Edit', mode: 'tool-loop' });
    await vi.waitFor(() => expect(exchangeCalls).toBe(2));
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'cancel',
      runId: 'cancel-me',
      runEpoch: 5,
    });
    await waitForRunFinished(worker, 'cancel-me', 5);

    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'cancel-me',
          runEpoch: 5,
          phase: 'cancelled',
          errorCode: 'JOY_AGENT_ABORTED',
        }),
      }),
    );
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'host-rpc',
        message: expect.objectContaining({
          type: 'host-rpc-cancel',
          runId: 'cancel-me',
          runEpoch: 5,
        }),
      }),
    );
    // The desktop call that was in flight is ended by name, so its reply cannot land after the cancel.
    const requests = worker.output.filter(
      (message): message is Extract<WorkerToMainMessage, { type: 'provider-request' }> =>
        message.type === 'provider-request',
    );
    expect(worker.output).toContainEqual({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'provider-cancel',
      requestId: requests[requests.length - 1]?.requestId,
    });
  });

  it('turns an expired host-RPC deadline into a bounded timeout failure', async () => {
    const worker = await mountedWorker(
      structuredProvider((_body, exchangeIndex) => {
        if (exchangeIndex === 0)
          return providerToolResponse('read-timeout', 'read_project_context', {
            domain: 'overview',
          });
        throw new Error('The host call should stop the exchange before another provider call');
      }),
      defaultHostMethods({
        read_project_context: () => new Promise<HostRpcJson>(() => undefined),
      }),
    );
    await verifyStructuredConnection(worker);

    vi.useFakeTimers();
    run(worker, { runId: 'timeout', runEpoch: 2, prompt: 'Inspect', mode: 'tool-loop' });
    await vi.advanceTimersByTimeAsync(15_001);
    await Promise.resolve();
    await Promise.resolve();

    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'timeout',
          runEpoch: 2,
          phase: 'failed',
          errorCode: 'JOY_AGENT_TIMEOUT',
        }),
      }),
    );
    expect(worker.output).toContainEqual({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'run-finished',
      runId: 'timeout',
      runEpoch: 2,
    });
  });

  it('fails closed with an actionable V2 reload message for a stale V1 envelope', async () => {
    const worker = await mountedWorker(() => providerTextResponse('unused'));
    worker.sendRaw({
      protocolVersion: 1,
      type: 'run',
      request: { runId: 'legacy', prompt: 'edit', mode: 'tool-loop' },
    });

    await vi.waitFor(() =>
      expect(worker.output).toContainEqual({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'error',
        code: 'JOY_AGENT_PROTOCOL_MISMATCH',
        message: 'JOY Agent Engine updated. Reconnect the model and reload this page.',
      }),
    );
    expect(worker.fetcher).not.toHaveBeenCalled();
  });
});

describe('private observation run revocation', () => {
  async function fixture(holdImages = false) {
    const pendingRuns = new Map<string, (response: Response) => void>();
    const pendingImages: Array<(response: Response) => void> = [];
    const worker = await mountedWorker(
      structuredProvider((body) => {
        const content = (body.messages as readonly Record<string, unknown>[])[0]?.content;
        if (Array.isArray(content)) {
          const text = (content[0] as { readonly text?: string } | undefined)?.text ?? '';
          if (text.includes(PROVIDER_MEDIA_CAPABILITY_PROBE_ACK))
            return providerTextResponse(PROVIDER_MEDIA_CAPABILITY_PROBE_ACK);
          if (holdImages) return new Promise<Response>((resolve) => pendingImages.push(resolve));
          return providerTextResponse('Approved synthetic image reviewed.');
        }
        const prompt = (body.messages as readonly Record<string, unknown>[])[1]?.content;
        if (typeof prompt !== 'string') throw new Error('Expected synthetic hold prompt');
        return new Promise<Response>((resolve) => pendingRuns.set(prompt.split('\n')[0]!, resolve));
      }),
    );
    await verifyStructuredConnection(worker);
    const port = worker.bindPrivateObservationPort();
    worker.send({
      protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
      type: 'probe-media-capabilities',
      requestId: 'revocation-image-probe',
    });
    await expect(
      waitForMediaCapabilityReport(worker, 'revocation-image-probe'),
    ).resolves.toMatchObject({
      image: 'supported',
    });
    let sequence = 0;
    const barrier = async () => {
      const requestId = `barrier-${++sequence}`;
      port.send({
        type: 'register-review-lease',
        requestId,
        sessionEpoch: 1,
        authority: {
          projectId: 'project-1',
          revision: 'revision-1',
          run: { runId: 'nonexistent-barrier-run', epoch: 1 },
          modelId: 'fixture-model',
          promptPolicyDigest: 'policy-1',
        },
        manifestId: 'barrier-manifest',
        range: { domain: 'source', startUs: 0, endUs: 1_000_000 },
        evidenceIds: ['frame-1'],
        expiresAtMs: Date.now() + 60_000,
      });
      await vi.waitFor(() =>
        expect(port.output).toContainEqual(
          expect.objectContaining({ type: 'lease-rejected', requestId }),
        ),
      );
    };
    const begin = async (
      runId: string,
      epoch = 1,
      leaseDurationMs = 60_000,
      budgetPolicy?: { readonly activeTimeMs?: number },
    ) => {
      const prompt = `${runId}-${epoch}`;
      run(worker, {
        runId,
        runEpoch: epoch,
        prompt,
        mode: 'plan-only',
        ...(budgetPolicy === undefined ? {} : { budgetPolicy }),
      });
      await vi.waitFor(() => expect(pendingRuns.has(prompt)).toBe(true));
      const heldAtMs = Date.now();
      const authority = {
        projectId: 'project-1',
        revision: 'revision-1',
        run: { runId, epoch },
        modelId: 'fixture-model',
        promptPolicyDigest: 'policy-1',
      } as const;
      const requestId = `lease-${++sequence}`;
      const scope = {
        authority,
        range: { domain: 'source' as const, startUs: 0, endUs: 1_000_000 },
        evidenceIds: ['frame-1'],
        expiresAtMs: Date.now() + leaseDurationMs,
      };
      port.send({
        type: 'register-review-lease',
        requestId,
        sessionEpoch: 1,
        manifestId: 'manifest-1',
        ...scope,
      });
      await vi.waitFor(() =>
        expect(port.output).toContainEqual(
          expect.objectContaining({ type: 'lease-registered', requestId }),
        ),
      );
      const lease = port.output.find(
        (
          message,
        ): message is Extract<
          PrivateObservationWorkerToMainMessage,
          { type: 'lease-registered' }
        > => message.type === 'lease-registered' && message.requestId === requestId,
      );
      if (lease === undefined) throw new Error('Expected synthetic review lease');
      return { ...scope, leaseId: lease.leaseId, prompt, heldAtMs };
    };
    type Scope = Awaited<ReturnType<typeof begin>>;
    const start = (scope: Scope, transferId: string) => {
      port.send({
        type: 'start',
        transferId,
        sessionEpoch: 1,
        leaseId: scope.leaseId,
        authority: scope.authority,
        range: scope.range,
        evidenceIds: scope.evidenceIds,
        maxBytes: 1024,
        expiresAtMs: scope.expiresAtMs,
        prompt: 'Review this approved synthetic image.',
      });
    };
    const evidence = (transferId: string) => {
      port.send({
        type: 'evidence',
        transferId,
        sessionEpoch: 1,
        evidence: [
          {
            evidenceId: 'frame-1',
            mimeType: 'image/jpeg',
            data: new Uint8Array(16).fill(0xab).buffer,
          },
        ],
      });
    };
    const cancel = (scope: Scope) => {
      worker.send({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'cancel',
        runId: scope.authority.run.runId,
        runEpoch: scope.authority.run.epoch,
      });
    };
    const finish = async (scope: Scope, mode: 'cancel' | 'complete' | 'fail') => {
      if (mode === 'cancel') cancel(scope);
      else
        pendingRuns.get(scope.prompt)?.(
          providerTextResponse(mode === 'fail' ? '' : 'Synthetic run completed.'),
        );
      await waitForRunFinished(worker, scope.authority.run.runId, scope.authority.run.epoch);
    };
    const needEvidence = async (transferId: string) => {
      await vi.waitFor(() =>
        expect(port.output).toContainEqual(
          expect.objectContaining({ type: 'need-evidence', transferId }),
        ),
      );
    };
    const result = async (transferId: string, expected: Record<string, unknown>) => {
      await vi.waitFor(() =>
        expect(port.output).toContainEqual(
          expect.objectContaining({
            type: 'result',
            transferId,
            result: expect.objectContaining(expected),
          }),
        ),
      );
      const results = port.output.filter(
        (message) => message.type === 'result' && message.transferId === transferId,
      );
      expect(results).toHaveLength(1);
    };
    const close = () => {
      worker.send({ protocolVersion: JOY_AGENT_PROTOCOL_VERSION, type: 'dispose' });
      port.close();
    };
    const completeImage = () =>
      pendingImages.shift()?.(providerTextResponse('Late synthetic image result.'));
    return {
      worker,
      port,
      barrier,
      begin,
      start,
      evidence,
      cancel,
      finish,
      needEvidence,
      result,
      close,
      completeImage,
    };
  }

  it.each(['cancel', 'fail'] as const)(
    'revokes an unused lease on run %s before any late media request',
    async (mode) => {
      const f = await fixture();
      try {
        const scope = await f.begin('lease-run');
        await f.finish(scope, mode);
        const callsBefore = f.worker.fetcher.mock.calls.length;
        f.start(scope, 'late-start');
        await f.barrier();
        expect(f.port.output).not.toContainEqual(
          expect.objectContaining({ type: 'need-evidence', transferId: 'late-start' }),
        );
        await f.result('late-start', { ok: false, code: 'consent-denied' });
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore);
      } finally {
        f.close();
      }
    },
  );

  it.each(['cancel', 'fail'] as const)(
    'revokes a waiting transfer on run %s and ignores delayed image bytes',
    async (mode) => {
      const f = await fixture();
      try {
        const scope = await f.begin('evidence-run');
        f.start(scope, 'late-evidence');
        await f.needEvidence('late-evidence');
        await f.finish(scope, mode);
        const callsBefore = f.worker.fetcher.mock.calls.length;
        f.evidence('late-evidence');
        await f.barrier();
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore);
        await f.result('late-evidence', { ok: false, code: 'cancelled' });
      } finally {
        f.close();
      }
    },
  );

  it.each(['before-start', 'before-evidence', 'during-provider'] as const)(
    'preserves an already-issued review across successful completion %s',
    async (stage) => {
      const f = await fixture(stage === 'during-provider');
      try {
        const scope = await f.begin('answered-run');
        if (stage === 'before-start') await f.finish(scope, 'complete');
        f.start(scope, 'retained-review');
        await f.needEvidence('retained-review');
        if (stage === 'before-evidence') await f.finish(scope, 'complete');
        const callsBefore = f.worker.fetcher.mock.calls.length;
        f.evidence('retained-review');
        await f.barrier();
        if (stage === 'during-provider') {
          await f.finish(scope, 'complete');
          f.completeImage();
        }
        await f.result('retained-review', { ok: true });
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore + 1);
        // Successful completion does not mint a fresh lease or make the old one replayable.
        f.start(scope, 'retained-replay');
        await f.result('retained-replay', { ok: false, code: 'consent-denied' });
        f.port.send({
          type: 'register-review-lease',
          requestId: 'post-answer-new-lease',
          sessionEpoch: 1,
          authority: scope.authority,
          manifestId: 'manifest-1',
          range: scope.range,
          evidenceIds: scope.evidenceIds,
          expiresAtMs: scope.expiresAtMs,
        });
        await f.barrier();
        expect(f.port.output).toContainEqual(
          expect.objectContaining({ type: 'lease-rejected', requestId: 'post-answer-new-lease' }),
        );
      } finally {
        f.close();
      }
    },
  );

  it.each(['before-start', 'before-evidence', 'during-provider'] as const)(
    'honors an exact-epoch cancellation after completion %s',
    async (stage) => {
      const f = await fixture(stage === 'during-provider');
      try {
        const scope = await f.begin('completed-cancel-run');
        if (stage !== 'before-start') {
          f.start(scope, 'completed-cancel-transfer');
          await f.needEvidence('completed-cancel-transfer');
        }
        if (stage === 'during-provider') {
          f.evidence('completed-cancel-transfer');
          await f.barrier();
        }
        await f.finish(scope, 'complete');
        const callsBefore = f.worker.fetcher.mock.calls.length;
        // Exercise the Worker protocol defensively; the public client may have removed its queue.
        f.cancel(scope);
        if (stage === 'before-start') f.start(scope, 'completed-cancel-transfer');
        else if (stage === 'before-evidence') f.evidence('completed-cancel-transfer');
        else f.completeImage();
        await f.barrier();
        await f.result('completed-cancel-transfer', {
          ok: false,
          code: stage === 'before-start' ? 'consent-denied' : 'cancelled',
        });
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore);
      } finally {
        f.close();
      }
    },
  );

  it('honors the private UI cancellation path after a successful answer', async () => {
    const f = await fixture();
    try {
      const scope = await f.begin('private-cancel-run');
      f.start(scope, 'private-cancel-transfer');
      await f.needEvidence('private-cancel-transfer');
      await f.finish(scope, 'complete');
      const callsBefore = f.worker.fetcher.mock.calls.length;
      f.port.send({ type: 'cancel', transferId: 'private-cancel-transfer', sessionEpoch: 1 });
      f.evidence('private-cancel-transfer');
      await f.barrier();
      await f.result('private-cancel-transfer', { ok: false, code: 'cancelled' });
      expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore);
    } finally {
      f.close();
    }
  });

  it.each(['cancel', 'fail'] as const)(
    'aborts the in-flight image provider call on run %s and ignores its late reply',
    async (mode) => {
      const f = await fixture(true);
      try {
        const scope = await f.begin('provider-run');
        f.start(scope, 'provider-transfer');
        await f.needEvidence('provider-transfer');
        const callsBefore = f.worker.fetcher.mock.calls.length;
        f.evidence('provider-transfer');
        await f.barrier();
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore + 1);
        const providerRequest = f.worker.output
          .filter((message) => message.type === 'provider-request')
          .at(-1);
        if (providerRequest === undefined) throw new Error('Expected synthetic image request');
        await f.finish(scope, mode);
        await f.barrier();
        expect(f.worker.output).toContainEqual({
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          type: 'provider-cancel',
          requestId: providerRequest.requestId,
        });
        f.completeImage();
        await f.barrier();
        await f.result('provider-transfer', { ok: false, code: 'cancelled' });
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore + 1);
      } finally {
        f.close();
      }
    },
  );

  it.each(['consent', 'run', 'completed-consent'] as const)(
    'refuses a delayed provider reply past the %s deadline before timers run',
    async (deadline) => {
      const f = await fixture(true);
      const clock = vi.spyOn(Date, 'now');
      try {
        const runLimitMs = 60_000;
        const scope = await f.begin(
          'late-reply-run',
          1,
          deadline === 'run' ? runLimitMs * 2 : 10_000,
          deadline === 'run' ? { activeTimeMs: runLimitMs } : undefined,
        );
        f.start(scope, 'expired-provider-transfer');
        await f.needEvidence('expired-provider-transfer');
        const callsBefore = f.worker.fetcher.mock.calls.length;
        f.evidence('expired-provider-transfer');
        await f.barrier();
        if (deadline === 'completed-consent') await f.finish(scope, 'complete');
        clock.mockReturnValue(
          deadline === 'run' ? scope.heldAtMs + runLimitMs + 1 : scope.expiresAtMs + 1,
        );
        f.completeImage();
        await f.result('expired-provider-transfer', { ok: false, code: 'cancelled' });
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore + 1);
      } finally {
        clock.mockRestore();
        f.close();
      }
    },
  );

  it('does not dispatch when the run deadline passes during evidence preparation', async () => {
    const f = await fixture();
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    let encoder: { mockRestore(): void } | undefined;
    try {
      const runLimitMs = 60_000;
      const scope = await f.begin('preparation-deadline-run', 1, runLimitMs * 2, {
        activeTimeMs: runLimitMs,
      });
      f.start(scope, 'preparation-deadline-transfer');
      await f.needEvidence('preparation-deadline-transfer');
      const before = f.worker.fetcher.mock.calls.length;
      const now = Date.now();
      const encode = TextEncoder.prototype.encode;
      clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      encoder = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(function (
        this: TextEncoder,
        input?: string,
      ) {
        // Encoding is synchronous: the deadline can pass before its timer runs.
        clock!.mockReturnValue(scope.heldAtMs + runLimitMs + 1);
        return encode.call(this, input);
      });
      f.evidence('preparation-deadline-transfer');
      await f.barrier();
      expect(f.worker.fetcher).toHaveBeenCalledTimes(before);
      await f.result('preparation-deadline-transfer', { ok: false, code: 'cancelled' });
    } finally {
      encoder?.mockRestore();
      clock?.mockRestore();
      f.close();
    }
  });

  it('expires observation authority on monotonic elapsed time after the wall clock rolls back', async () => {
    const f = await fixture();
    let wall: ReturnType<typeof vi.spyOn> | undefined;
    let monotonic: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const runLimitMs = 60_000;
      const scope = await f.begin('monotonic-deadline-run', 1, runLimitMs * 2, {
        activeTimeMs: runLimitMs,
      });
      f.start(scope, 'monotonic-deadline-transfer');
      await f.needEvidence('monotonic-deadline-transfer');
      const before = f.worker.fetcher.mock.calls.length;
      const elapsed = performance.now();
      wall = vi.spyOn(Date, 'now').mockReturnValue(scope.heldAtMs - 1_000);
      monotonic = vi.spyOn(performance, 'now').mockReturnValue(elapsed + runLimitMs + 1);
      f.evidence('monotonic-deadline-transfer');
      await f.barrier();
      expect(f.worker.fetcher).toHaveBeenCalledTimes(before);
      await f.result('monotonic-deadline-transfer', { ok: false, code: 'cancelled' });
    } finally {
      monotonic?.mockRestore();
      wall?.mockRestore();
      f.close();
    }
  });

  it('does not extend a completed review lease when the wall clock rolls back', async () => {
    const f = await fixture();
    let wall: ReturnType<typeof vi.spyOn> | undefined;
    let monotonic: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const scope = await f.begin('completed-lease-clock-rollback', 1, 10_000);
      await f.finish(scope, 'complete');
      const elapsed = performance.now();
      wall = vi.spyOn(Date, 'now').mockReturnValue(scope.heldAtMs - 1_000);
      monotonic = vi.spyOn(performance, 'now').mockReturnValue(elapsed + 10_001);
      f.start(scope, 'expired-completed-lease');
      await f.result('expired-completed-lease', { ok: false, code: 'consent-denied' });
    } finally {
      monotonic?.mockRestore();
      wall?.mockRestore();
      f.close();
    }
  });

  it('expires a lease issued after a forward clock jump even if the clock rolls back', async () => {
    const f = await fixture();
    let wall: ReturnType<typeof vi.spyOn> | undefined;
    let monotonic: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const scope = await f.begin('forward-then-rollback', 1, 50_000);
      const forward = scope.heldAtMs + 20_000;
      const elapsed = performance.now();
      wall = vi.spyOn(Date, 'now').mockReturnValue(forward);
      monotonic = vi.spyOn(performance, 'now').mockReturnValue(elapsed);
      const expiresAtMs = forward + 10_000;
      f.port.send({
        type: 'register-review-lease',
        requestId: 'forward-lease',
        sessionEpoch: 1,
        authority: scope.authority,
        manifestId: 'manifest-1',
        range: scope.range,
        evidenceIds: scope.evidenceIds,
        expiresAtMs,
      });
      await vi.waitFor(() =>
        expect(f.port.output).toContainEqual(
          expect.objectContaining({ type: 'lease-registered', requestId: 'forward-lease' }),
        ),
      );
      const registered = f.port.output.find(
        (message) => message.type === 'lease-registered' && message.requestId === 'forward-lease',
      );
      if (registered?.type !== 'lease-registered') throw new Error('Expected review lease');
      await f.finish(scope, 'complete');
      wall.mockReturnValue(scope.heldAtMs - 1_000);
      monotonic.mockReturnValue(elapsed + 10_001);
      f.start({ ...scope, expiresAtMs, leaseId: registered.leaseId }, 'forward-lease-expired');
      await f.result('forward-lease-expired', { ok: false, code: 'consent-denied' });
    } finally {
      monotonic?.mockRestore();
      wall?.mockRestore();
      f.close();
    }
  });

  it('refuses expired evidence even before the scheduled expiry timer runs', async () => {
    const f = await fixture();
    const clock = vi.spyOn(Date, 'now');
    try {
      const scope = await f.begin('expiry-run', 1, 10_000);
      f.start(scope, 'expired-transfer');
      await f.needEvidence('expired-transfer');
      const callsBefore = f.worker.fetcher.mock.calls.length;
      clock.mockReturnValue(scope.expiresAtMs + 1);
      f.evidence('expired-transfer');
      await f.result('expired-transfer', { ok: false, code: 'cancelled' });
      expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore);
    } finally {
      clock.mockRestore();
      f.close();
    }
  });

  it('keeps an unrelated live run authorized when another run is cancelled', async () => {
    const f = await fixture();
    try {
      const stopped = await f.begin('stopped-run');
      const live = await f.begin('live-run');
      f.start(stopped, 'stopped-transfer');
      f.start(live, 'live-transfer');
      await f.barrier();
      await f.finish(stopped, 'cancel');
      const callsBefore = f.worker.fetcher.mock.calls.length;
      f.evidence('stopped-transfer');
      f.evidence('live-transfer');
      await f.result('live-transfer', { ok: true });
      await f.result('stopped-transfer', { ok: false, code: 'cancelled' });
      expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore + 1);
    } finally {
      f.close();
    }
  });

  it.each(['running', 'completed'] as const)(
    'revokes a %s old epoch on same-ID replacement without cancelling the new one',
    async (state) => {
      const f = await fixture();
      try {
        const oldScope = await f.begin('reused-run', 1);
        if (state === 'completed') await f.finish(oldScope, 'complete');
        const newScope = await f.begin('reused-run', 2);
        await waitForRunFinished(f.worker, 'reused-run', 1);
        const callsBefore = f.worker.fetcher.mock.calls.length;
        f.start(oldScope, 'old-epoch-transfer');
        f.start(newScope, 'new-epoch-transfer');
        await f.needEvidence('new-epoch-transfer');
        await f.result('old-epoch-transfer', { ok: false, code: 'consent-denied' });
        f.cancel(oldScope);
        f.evidence('new-epoch-transfer');
        await f.result('new-epoch-transfer', { ok: true });
        expect(f.worker.fetcher).toHaveBeenCalledTimes(callsBefore + 1);
      } finally {
        f.close();
      }
    },
  );
});

describe('Plan-only conversation continuity and no-tool guarantees (Task 2)', () => {
  it('delivers project A clue exactly once in the real provider request at the 60,000-byte ceiling with zero tools', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const readProjectContext = vi.fn(() => ({ domain: 'overview', records: [] }));
    const validateProposal = vi.fn(() => ({
      summary: 'should never run',
      baseRevision: 'revision-1',
      changeSetId: 'cs-1',
      operationDigest: DIGEST_A,
      bindingDigest: DIGEST_B,
      operationCount: 1,
    }));

    const worker = await mountedWorker(
      (body) => {
        capturedBodies.push(body);
        return providerTextResponse('Cut the blue door opener to six seconds.');
      },
      defaultHostMethods({
        read_project_context: readProjectContext,
        validate_proposal: validateProposal,
      }),
      undefined,
      'plan-only',
    );

    const publicEventsA: JoyCodePublicEvent[] = [
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'shared-session',
        runId: 'prior-run-1',
        attemptId: 'attempt-1',
        type: 'start',
        sequence: 0,
        messageId: 'pub-a-1',
        at: '2026-12-21T01:01:00.000Z',
      },
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'shared-session',
        runId: 'prior-run-1',
        attemptId: 'attempt-1',
        type: 'part',
        sequence: 1,
        part: { version: 1, kind: 'text', text: 'Noted the calm blue door pacing.' },
      },
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'shared-session',
        runId: 'prior-run-1',
        attemptId: 'attempt-1',
        type: 'terminal',
        sequence: 2,
        status: 'completed',
      },
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'shared-session',
        runId: 'prior-run-interrupted',
        attemptId: 'attempt-2',
        type: 'start',
        sequence: 0,
        messageId: 'pub-a-interrupted',
        at: '2026-12-21T01:02:00.000Z',
      },
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'shared-session',
        runId: 'prior-run-interrupted',
        attemptId: 'attempt-2',
        type: 'part',
        sequence: 1,
        part: { version: 1, kind: 'text', text: 'Partial broken reply that must not leak' },
      },
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'shared-session',
        runId: 'prior-run-interrupted',
        attemptId: 'attempt-2',
        type: 'terminal',
        sequence: 2,
        status: 'interrupted',
      },
    ];

    const publicHistoryA = appendJoyCodePublicHistory(undefined, publicEventsA);
    const sessionA: JoyCodeProjectSession = {
      id: 'shared-session',
      createdAt: '2026-12-21T01:00:00.000Z',
      updatedAt: '2026-12-21T01:02:00.000Z',
      draft: 'Unsent desktop draft about green gate',
      ...(publicHistoryA === undefined ? {} : { publicHistory: publicHistoryA }),
      conversation: {
        version: 1,
        id: 'shared-session',
        status: 'completed',
        updatedAt: '2026-12-21T01:02:00.000Z',
        messages: [
          {
            id: 'legacy-u1',
            role: 'user',
            body: 'Our opener is the blue door',
            createdAt: '2026-12-21T01:00:00.000Z',
          },
          {
            id: 'legacy-u1',
            role: 'user',
            body: 'Our opener is the blue door',
            createdAt: '2026-12-21T01:00:01.000Z',
          },
          {
            id: 'legacy-fail',
            role: 'assistant',
            body: 'Old failure message text',
            createdAt: '2026-12-21T01:01:30.000Z',
            failureKey: 'network',
          },
        ],
      },
    };

    const resume = buildJoyCodeResumeContext({
      projectId: 'project-a',
      session: sessionA,
      currentPrompt: 'Shorten that opener.',
    });

    const snapshot = createJoyAgentContextSnapshot({
      projectId: 'project-a',
      revision: 'rev-1',
      clips: Array.from({ length: 200 }, (_, i) => ({
        id: `clip-${i}`,
        trackId: 'track-1',
        startUs: i * 1_000_000,
        durationUs: 1_000_000,
      })),
      visualObjects: Array.from({ length: 200 }, (_, i) => ({
        id: `vo-${i}`,
        kind: 'text',
        text: 'م'.repeat(420),
        animatedProperties: ['opacity'],
      })),
      assets: Array.from({ length: 128 }, (_, i) => ({
        id: `asset-${i}`,
        kind: 'video',
        displayName: `Asset ${i}`,
      })),
      conversation: resume.messages,
    });

    expect(new TextEncoder().encode(JSON.stringify(snapshot)).byteLength).toBeLessThanOrEqual(
      60_000,
    );

    run(worker, {
      runId: 'plan-only-follow-up',
      runEpoch: 1,
      taskKind: 'joy-code',
      mode: 'plan-only',
      baseRevision: 'rev-1',
      prompt: 'Shorten that opener.',
      context: snapshot,
    });

    await waitForRunFinished(worker, 'plan-only-follow-up', 1);

    expect(capturedBodies).toHaveLength(1);
    const providerBody = capturedBodies[0]!;
    expect(providerBody.tools).toBeUndefined();
    const serialized = JSON.stringify(providerBody);
    expect(serialized.match(/Our opener is the blue door/g)).toHaveLength(1);
    expect(serialized).toContain('Noted the calm blue door pacing.');
    expect(serialized.match(/Shorten that opener\./g)).toHaveLength(1);
    expect(serialized).not.toContain('Unsent desktop draft');
    expect(serialized).not.toContain('Partial broken reply');
    expect(serialized).not.toContain('Old failure message text');
    expect(readProjectContext).not.toHaveBeenCalled();
    expect(validateProposal).not.toHaveBeenCalled();
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'plan-only-follow-up',
          phase: 'completed',
          result: { kind: 'answer', text: 'Cut the blue door opener to six seconds.' },
        }),
      }),
    );
  });

  it('refuses edit operations returned by a provider during a plan-only turn and executes zero host tools', async () => {
    const validateProposal = vi.fn(() => ({
      summary: 'forbidden',
      baseRevision: 'rev-1',
      changeSetId: 'cs-forbidden',
      operationDigest: DIGEST_A,
      bindingDigest: DIGEST_B,
      operationCount: 1,
    }));

    const worker = await mountedWorker(
      () =>
        providerTextResponse(
          JSON.stringify({
            operations: [{ kind: 'timeline.trimClip', clipId: 'clip-1', durationUs: 1000 }],
          }),
        ),
      defaultHostMethods({ validate_proposal: validateProposal }),
      undefined,
      'plan-only',
    );

    run(worker, {
      runId: 'plan-only-edit-refusal',
      runEpoch: 1,
      taskKind: 'joy-code',
      mode: 'plan-only',
      baseRevision: 'rev-1',
      prompt: '/apply trim clip-1 right now',
      context: createJoyAgentContextSnapshot({ projectId: 'project-a', revision: 'rev-1' }),
    });

    await waitForRunFinished(worker, 'plan-only-edit-refusal', 1);

    expect(validateProposal).not.toHaveBeenCalled();
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'plan-only-edit-refusal',
          phase: 'failed',
          errorCode: 'JOY_AGENT_INVALID_PROPOSAL',
        }),
      }),
    );
  });

  it('enforces 4K and 8K serialized messages+tools+max_tokens budgets across tool exchanges and asks for a smaller task when nothing fits', async () => {
    const capturedBodies: Array<{
      readonly runId: string;
      readonly inputBytes: number;
      readonly maxTokens: number;
      readonly systemText: string;
      readonly toolNames: readonly string[];
    }> = [];
    let currentRun = '';
    let step = 0;

    const worker = await mountedWorker(
      (body) => {
        const inputBytes = Buffer.byteLength(
          JSON.stringify({ messages: body.messages, ...(body.tools ? { tools: body.tools } : {}) }),
          'utf8',
        );
        const maxTokens = typeof body.max_tokens === 'number' ? body.max_tokens : 0;
        const msgs = Array.isArray(body.messages)
          ? (body.messages as Array<{ content?: string }>)
          : [];
        const tools = Array.isArray(body.tools)
          ? (body.tools as Array<{ function?: { name?: string } }>).map(
              (t) => t.function?.name ?? '',
            )
          : [];
        capturedBodies.push({
          runId: currentRun,
          inputBytes,
          maxTokens,
          systemText: typeof msgs[0]?.content === 'string' ? msgs[0].content : '',
          toolNames: tools,
        });
        if (step++ === 0) {
          return providerToolResponse('read-big', 'read_project_context', { domain: 'overview' });
        }
        return providerTextResponse('Done inspecting within budget.');
      },
      defaultHostMethods({
        // Return a large ~8 KB tool payload on exchange 2 to verify per-exchange compaction on 4K!
        read_project_context: () => ({
          domain: 'overview',
          notes: 'clip-summary '.repeat(600),
        }),
      }),
      'http://127.0.0.1:8080/v1',
      'tool-loop',
    );

    // 1. 4K folding lamp 3D request: shrinks unnecessary scopes FIRST, retains 3D skill guidance,
    // reconciles max_tokens < 4096, and stays strictly within 4,096 tokens across BOTH exchanges!
    currentRun = 'budget-4k-lamp';
    step = 0;
    run(worker, {
      runId: 'budget-4k-lamp',
      runEpoch: 1,
      taskKind: '3d',
      mode: 'tool-loop',
      baseRevision: 'rev-1',
      contextWindowTokens: 4_096,
      prompt: 'Place the folding lamp 3D scene using cam-side and anim-0 with clamp playback.',
      allowedToolNames: ['read_project_context', 'update_plan_steps', 'validate_proposal'],
      allowedOperationKinds: [
        'scene.placeScene',
        'scene.placePreset',
        'scene.importAndPlace',
        'timeline.trimClip',
        'timeline.moveClip',
      ],
      compactSkillDirectory: 'Skills: scene-3d-direction(3d).',
      activeSkillBody:
        '[scene-3d-direction@v1] Use scene.placeScene with verified camera and animation take. Prefer clamp for final pose hold.',
    });
    await waitForRunFinished(worker, 'budget-4k-lamp', 1);

    const lampCalls = capturedBodies.filter((c) => c.runId === 'budget-4k-lamp');
    expect(lampCalls.length).toBe(2);
    for (const call of lampCalls) {
      expect(call.maxTokens).toBeLessThanOrEqual(768);
      expect(call.maxTokens).toBeGreaterThanOrEqual(384);
      expect(Math.ceil(call.inputBytes / 4) + call.maxTokens).toBeLessThanOrEqual(4_096);
      expect(call.systemText).toContain('Active creative guidance');
      expect(call.systemText).toContain('scene-3d-direction');
    }

    // 2. 8K read-only QC inspection: fits strictly within 8,192 tokens with reconciled max_tokens.
    currentRun = 'budget-8k-qc';
    step = 0;
    run(worker, {
      runId: 'budget-8k-qc',
      runEpoch: 1,
      taskKind: 'joy-code',
      mode: 'tool-loop',
      baseRevision: 'rev-1',
      contextWindowTokens: 8_192,
      prompt: 'Inspect this clip for mistakes, do not add a title.',
      allowedToolNames: [
        'read_project_context',
        'update_plan_steps',
        'qc_report_read',
        'media_frames_view',
        'media_contact_sheet',
      ],
      allowedOperationKinds: [],
    });
    await waitForRunFinished(worker, 'budget-8k-qc', 1);

    const qcCalls = capturedBodies.filter((c) => c.runId === 'budget-8k-qc');
    expect(qcCalls.length).toBe(2);
    for (const call of qcCalls) {
      expect(call.maxTokens).toBeLessThanOrEqual(1_536);
      expect(Math.ceil(call.inputBytes / 4) + call.maxTokens).toBeLessThanOrEqual(8_192);
      expect(call.toolNames).not.toContain('validate_proposal');
      expect(call.toolNames).not.toContain('qc_repair_run');
    }

    // 3. Impossible oversized prompt on 1,024-token budget: ZERO provider calls shipped;
    // returns clean completed answer asking for a smaller task.
    currentRun = 'budget-overflow';
    step = 0;
    run(worker, {
      runId: 'budget-overflow',
      runEpoch: 1,
      taskKind: 'joy-code',
      mode: 'tool-loop',
      baseRevision: 'rev-1',
      contextWindowTokens: 1_024,
      prompt: 'Create a detailed multi-scene reel. '.repeat(220),
      allowedToolNames: ['read_project_context', 'update_plan_steps', 'validate_proposal'],
      allowedOperationKinds: ['timeline.trimClip'],
    });
    await waitForRunFinished(worker, 'budget-overflow', 1);

    expect(capturedBodies.filter((c) => c.runId === 'budget-overflow')).toHaveLength(0);
    expect(worker.output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          runId: 'budget-overflow',
          phase: 'completed',
          result: expect.objectContaining({
            kind: 'answer',
            text: expect.stringMatching(/smaller, focused task/i),
          }),
        }),
      }),
    );
  });

  it('drops assistant+tool turn groups atomically during 4K Pass-2 compaction without orphaning role: tool messages', async () => {
    const multiTurnRoles: string[][] = [];
    let multiStep = 0;
    const multiWorker = await mountedWorker(
      (body) => {
        const msgs = Array.isArray(body.messages)
          ? (body.messages as Array<{ role?: string }>)
          : [];
        multiTurnRoles.push(msgs.map((m) => String(m.role ?? '')));
        if (multiStep < 5) {
          return providerToolResponse(`call-${multiStep++}`, 'read_project_context', {
            domain: 'overview',
          });
        }
        return providerTextResponse('Completed multi-turn inspection cleanly.');
      },
      defaultHostMethods({
        read_project_context: () => ({
          domain: 'overview',
          notes: 'timeline-item-detail '.repeat(260),
        }),
      }),
      'http://127.0.0.1:8080/v1',
      'tool-loop',
    );
    run(multiWorker, {
      runId: 'budget-multiturn-order',
      runEpoch: 1,
      taskKind: 'joy-code',
      mode: 'tool-loop',
      baseRevision: 'rev-1',
      contextWindowTokens: 4_096,
      prompt: 'Inspect the timeline across multiple domains.',
      allowedToolNames: ['read_project_context'],
      allowedOperationKinds: [],
    });
    await waitForRunFinished(multiWorker, 'budget-multiturn-order', 1);
    expect(multiTurnRoles.length).toBeGreaterThanOrEqual(2);
    for (const roles of multiTurnRoles) {
      expect(roles[0]).toBe('system');
      expect(roles[1]).toBe('user');
      for (let i = 1; i < roles.length; i += 1) {
        if (roles[i] === 'tool') {
          expect(roles[i - 1] === 'assistant' || roles[i - 1] === 'tool').toBe(true);
        }
      }
    }
  });
});
