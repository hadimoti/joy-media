import { describe, expect, it, vi } from 'vitest';
import {
  createBrowserAgentToolCatalog,
  runBoundedToolExchange,
  type BrowserAgentHostCall,
  type JoyAgentHostToolName,
} from './bounded-tool-loop.js';
import type { HostRpcHandlerContext, HostRpcJson, HostRpcMethod } from './host-rpc.js';
import {
  createJoyAgentHostRpcMethodsForSnapshot,
  type JoyAgentGenerationToolAdapter,
} from './tool-bridge.js';
import * as agentTools from '@joy-media/agent-tools';
import { createInMemoryProjectMediaSink } from '@joy-media/provider-sdk';
import { filterAssetLibrary, type AssetLibraryItem } from '../asset-library-state.js';
import {
  acquireMediaToProjectStorage,
  assetLibraryItemToSearchCandidate,
  evaluateConceptRetrievalAccuracy,
  searchLocalFirstMedia,
  searchStockMedia,
  selectClipsByConcept,
  type LocalConceptClip,
} from './generated-media-tools.js';

describe('local media search', () => {
  it('finds an owned asset by ID or sort name even when a display name exists', () => {
    const items: readonly AssetLibraryItem[] = [
      {
        asset: {
          id: 'synthetic-clip-42',
          projectId: 'synthetic-project',
          kind: 'video',
          displayName: 'Sunrise',
          sortName: 'Morning footage',
          sha256: 'a'.repeat(64),
          bytes: 1,
          descriptor: { mimeType: 'video/mp4' },
          cloudBacked: false,
          createdAt: 1,
        },
        derivatives: [],
      },
    ];
    const search = (query: string) =>
      filterAssetLibrary(items, 'video', 'browse', query, 'all', 'name');
    expect(search('CLIP-42')).toEqual(items);
    expect(search('morning')).toEqual(items);
    expect(search('sunrise')).toEqual(items);
    expect(search('missing')).toEqual([]);
    expect(search('clip-42 morning sunrise')).toEqual(items);
  });
});

// ---------------------------------------------------------------------------
// Stub model helpers (same shape as bounded-tool-loop.test.ts)
// ---------------------------------------------------------------------------

type Batch = readonly (readonly [id: string, name: string, args: unknown])[];

const response = (message: unknown): string => JSON.stringify({ choices: [{ message }] });

const call = (id: string, name: string, args: unknown) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

const picture = { kind: 'image', prompt: 'A red kettle on a white table', aspect: '1:1' };
const video = { kind: 'video', prompt: 'A slow pan across the kettle', aspect: '16:9', seconds: 4 };

const contextBatch: Batch = [['context', 'read_project_context', { domain: 'overview' }]];

/** Runs a scripted stub model. Each batch is one provider reply with tool calls. */
async function runScenario(batches: readonly Batch[], callHost: BrowserAgentHostCall) {
  const requests: (readonly unknown[])[] = [];
  let step = 0;
  const outcome = await runBoundedToolExchange(
    [],
    async (messages) => {
      requests.push(structuredClone(messages));
      const batch = batches[step];
      step += 1;
      if (batch === undefined) return response({ role: 'assistant', content: 'Finished.' });
      return response({ tool_calls: batch.map(([id, name, args]) => call(id, name, args)) });
    },
    callHost,
    {
      allowedToolNames: ['read_project_context', 'generate_media', 'attach_generated_media'],
    },
  );
  return { outcome, requests };
}

/** Every tool message the model has seen by the final request, parsed. */
function toolResults(messages: readonly unknown[] | undefined): Record<string, unknown>[] {
  return (messages ?? [])
    .filter(
      (item): item is { readonly role: string; readonly content: string } =>
        item !== null &&
        typeof item === 'object' &&
        (item as { readonly role?: unknown }).role === 'tool',
    )
    .map((item) => JSON.parse(item.content) as Record<string, unknown>);
}

function generationHost(
  generate: (args: HostRpcJson) => HostRpcJson = (args) => {
    const kind = (args as { readonly kind?: unknown }).kind === 'video' ? 'video' : 'image';
    return { ok: true, jobId: `job-${kind}`, kind, status: 'completed' };
  },
) {
  return vi.fn(async (method: JoyAgentHostToolName, args: HostRpcJson) => {
    if (method === 'read_project_context') return { domain: 'overview', records: [] };
    if (method === 'generate_media') return generate(args);
    throw new Error(`unexpected host call ${method}`);
  });
}

// ---------------------------------------------------------------------------
// Loop: schema, budget and refusals
// ---------------------------------------------------------------------------

describe('generate_media in the bounded tool loop', () => {
  it('is absent from the default catalog and strict about its fields when allowed', () => {
    const defaultCatalog = createBrowserAgentToolCatalog(
      agentTools.createModelVisibleJoyCodeProposalParameters(),
    );
    expect(defaultCatalog.allowedToolNames).not.toContain('generate_media');
    expect(defaultCatalog.allowedToolNames).not.toContain('attach_generated_media');

    const catalog = createBrowserAgentToolCatalog(undefined, [
      'read_project_context',
      'generate_media',
      'attach_generated_media',
    ]);
    const generate = catalog.tools.find((tool) => tool.function.name === 'generate_media');
    expect(generate?.function.parameters).toMatchObject({
      additionalProperties: false,
      required: ['kind', 'prompt', 'aspect'],
      properties: {
        kind: { enum: ['image', 'video'] },
        aspect: { enum: ['1:1', '4:3', '3:4', '16:9', '9:16'] },
        seconds: { minimum: 1, maximum: 15 },
      },
    });
    expect(Object.keys((generate?.function.parameters.properties ?? {}) as object)).not.toContain(
      'provider',
    );
  });

  it('refuses pictures past the per-run cap of 4 without calling the host', async () => {
    const host = generationHost();
    const { requests } = await runScenario(
      [
        contextBatch,
        [
          ['p1', 'generate_media', picture],
          ['p2', 'generate_media', picture],
          ['p3', 'generate_media', picture],
          ['p4', 'generate_media', picture],
          ['p5', 'generate_media', picture],
        ],
      ],
      host,
    );

    expect(host.mock.calls.filter(([method]) => method === 'generate_media')).toHaveLength(4);
    const results = toolResults(requests.at(-1));
    expect(results.slice(1, 5).every((result) => result.ok === true)).toBe(true);
    // results[0] is the context read; results[5] is the fifth picture.
    expect(results[5]).toMatchObject({
      ok: false,
      code: 'JOY_AGENT_GENERATION_BUDGET_EXCEEDED',
      message: expect.stringContaining('4 image allowances'),
    });
  });

  it('allows one video per run, counted separately from pictures', async () => {
    const host = generationHost();
    const { requests } = await runScenario(
      [
        contextBatch,
        [
          ['v1', 'generate_media', video],
          ['v2', 'generate_media', video],
        ],
      ],
      host,
    );

    expect(host.mock.calls.filter(([method]) => method === 'generate_media')).toHaveLength(1);
    expect(toolResults(requests.at(-1))[2]).toMatchObject({
      ok: false,
      code: 'JOY_AGENT_GENERATION_BUDGET_EXCEEDED',
      message: expect.stringContaining('1 video allowance'),
    });
  });

  it('refuses malformed requests before any card is raised and does not charge them', async () => {
    const host = generationHost();
    const { requests } = await runScenario(
      [
        contextBatch,
        [
          ['bad-seconds', 'generate_media', { ...picture, seconds: 3 }],
          ['empty-prompt', 'generate_media', { ...picture, prompt: '   ' }],
          ['too-long-video', 'generate_media', { ...video, seconds: 16 }],
          ['bad-aspect', 'generate_media', { ...picture, aspect: '2:1' }],
          ['good', 'generate_media', picture],
        ],
      ],
      host,
    );

    expect(host.mock.calls.filter(([method]) => method === 'generate_media')).toHaveLength(1);
    const results = toolResults(requests.at(-1));
    expect(results.slice(1, 5).map((result) => result.code)).toEqual([
      'JOY_AGENT_INVALID_GENERATION_REQUEST',
      'JOY_AGENT_INVALID_GENERATION_REQUEST',
      'JOY_AGENT_INVALID_GENERATION_REQUEST',
      'JOY_AGENT_INVALID_GENERATION_REQUEST',
    ]);
    expect(results[5]).toMatchObject({ ok: true, jobId: 'job-image' });
  });

  it('passes a readable decline back verbatim and counts each declined card against the run', async () => {
    const declined = {
      ok: false,
      code: 'JOY_AGENT_GENERATION_DECLINED',
      message: 'The user declined the cost card. JOY made no provider request and created nothing.',
    };
    const host = generationHost(() => declined);
    const { outcome, requests } = await runScenario(
      [
        contextBatch,
        [
          ['p1', 'generate_media', picture],
          ['p2', 'generate_media', picture],
          ['p3', 'generate_media', picture],
          ['p4', 'generate_media', picture],
          ['p5', 'generate_media', picture],
        ],
      ],
      host,
    );

    expect(outcome).toEqual({ kind: 'answer', text: 'Finished.' });
    expect(toolResults(requests.at(-1))[1]).toEqual(declined);
    // Four declined cards used the allowance; the fifth request was refused without a card.
    expect(host.mock.calls.filter(([method]) => method === 'generate_media')).toHaveLength(4);
    expect(toolResults(requests.at(-1))[5]).toMatchObject({
      code: 'JOY_AGENT_GENERATION_BUDGET_EXCEEDED',
    });
  });

  it('ends the run when the host accepts a terminal generation handoff', async () => {
    const host = generationHost(() => ({
      ok: true,
      terminal: 'generation',
      requestId: 'generation-request-1',
      kind: 'image',
    }));
    const { outcome } = await runScenario(
      [contextBatch, [['handoff', 'generate_media', picture]]],
      host,
    );

    expect(outcome).toEqual({
      kind: 'generation',
      requestId: 'generation-request-1',
      mediaKind: 'image',
    });
    expect(host.mock.calls.filter(([method]) => method === 'generate_media')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Host bridge: approval order, job result and attach gating
// ---------------------------------------------------------------------------

function handlerContext(): HostRpcHandlerContext {
  return {
    run: { runId: 'run-1', epoch: 1 },
    requestId: 'request-1',
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 1_000,
  };
}

const prepared = () => ({
  summary: 'unused',
  baseRevision: 'revision-1',
  changeSetId: 'change-set-1',
  operationDigest: 'a'.repeat(64),
  bindingDigest: 'b'.repeat(64),
  operationCount: 1,
});

function bridgeMethods(generation: JoyAgentGenerationToolAdapter) {
  return createJoyAgentHostRpcMethodsForSnapshot(
    { projectId: 'project-1', revision: 'revision-1' },
    () => prepared(),
    undefined,
    undefined,
    undefined,
    undefined,
    generation,
  );
}

type Method = HostRpcMethod<HostRpcJson, HostRpcJson>;

function methodFor(
  generation: JoyAgentGenerationToolAdapter,
  name: 'generate_media' | 'attach_generated_media',
): Method {
  return bridgeMethods(generation)[name] as unknown as Method;
}

async function invoke(method: Method, args: HostRpcJson, context = handlerContext()) {
  return method.parseResult(await method.execute(method.parseArgs(args), context));
}

describe('generate_media host bridge', () => {
  it('returns an enqueued request without waiting for approval or job completion', async () => {
    const requestApproval = vi.fn(async () => false);
    const start = vi.fn(() => 'job-1');
    const awaitJob = vi.fn(async () => ({
      jobId: 'job-1',
      kind: 'image' as const,
      status: 'completed' as const,
    }));
    const enqueue = vi.fn(() => 'generation-request-1');
    const method = methodFor(
      {
        requestApproval,
        start,
        awaitJob,
        enqueue,
        attach: vi.fn(() => ({ assetId: 'a', placed: false })),
      },
      'generate_media',
    );

    const result = await invoke(method, picture);

    expect(enqueue).toHaveBeenCalledWith(picture, expect.anything());
    expect(requestApproval).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(awaitJob).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      terminal: 'generation',
      requestId: 'generation-request-1',
      kind: 'image',
    });
  });

  it('does not start a provider job unless the cost card is allowed', async () => {
    const requestApproval = vi.fn(async () => false);
    const start = vi.fn(() => 'job-1');
    const awaitJob = vi.fn(async () => ({
      jobId: 'job-1',
      kind: 'image' as const,
      status: 'completed' as const,
    }));
    const attach = vi.fn(() => ({ assetId: 'generated-a', placed: false }));
    const method = methodFor({ requestApproval, start, awaitJob, attach }, 'generate_media');

    const result = await invoke(method, picture);

    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image' }),
      expect.anything(),
    );
    expect(start).not.toHaveBeenCalled();
    expect(awaitJob).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      code: 'JOY_AGENT_GENERATION_DECLINED',
      message: expect.stringContaining('declined the cost card'),
    });
  });

  it('shows the card for every request, starts only after Allow, and returns the job result', async () => {
    const order: string[] = [];
    const requestApproval = vi.fn(async () => {
      order.push('approve');
      return true;
    });
    const start = vi.fn(() => {
      order.push('start');
      return 'job-1';
    });
    const awaitJob = vi.fn(async () => {
      order.push('await');
      return { jobId: 'job-1', kind: 'image' as const, status: 'completed' as const };
    });
    const method = methodFor(
      { requestApproval, start, awaitJob, attach: vi.fn(() => ({ assetId: 'a', placed: false })) },
      'generate_media',
    );

    const result = await invoke(method, picture);

    expect(order).toEqual(['approve', 'start', 'await']);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: picture.prompt }),
      expect.anything(),
    );
    expect(result).toEqual({ ok: true, jobId: 'job-1', kind: 'image', status: 'completed' });
  });

  it('reports a failed job as a readable refusal and never lets it be attached', async () => {
    const attach = vi.fn(() => ({ assetId: 'a', placed: true }));
    const methods = bridgeMethods({
      requestApproval: async () => true,
      start: () => 'job-1',
      awaitJob: async () => ({ jobId: 'job-1', kind: 'image', status: 'failed' }),
      attach,
    });

    const result = await invoke(methods.generate_media as unknown as Method, picture);
    expect(result).toMatchObject({
      ok: false,
      status: 'failed',
      code: 'JOY_AGENT_GENERATION_FAILED',
    });

    expect(
      await invoke(methods.attach_generated_media as unknown as Method, {
        jobId: 'job-1',
        target: 'library',
      }),
    ).toMatchObject({ ok: false, code: 'JOY_AGENT_GENERATION_JOB_UNAVAILABLE' });
    expect(attach).not.toHaveBeenCalled();
  });

  it('turns a start failure into a readable refusal, not a crash', async () => {
    const method = methodFor(
      {
        requestApproval: async () => true,
        start: () => {
          throw new Error('provider unreachable');
        },
        awaitJob: vi.fn(),
        attach: vi.fn(),
      },
      'generate_media',
    );

    expect(await invoke(method, picture)).toEqual({
      ok: false,
      code: 'JOY_AGENT_GENERATION_FAILED',
      message: 'The generation job could not be completed. Nothing was attached.',
    });
  });

  it('attaches only a job this run completed, through the adapter', async () => {
    const attach = vi.fn(() => ({ assetId: 'generated-abc', placed: true }));
    const generation: JoyAgentGenerationToolAdapter = {
      requestApproval: async () => true,
      start: () => 'job-7',
      awaitJob: async () => ({ jobId: 'job-7', kind: 'image', status: 'completed' }),
      attach,
    };
    const methods = bridgeMethods(generation);
    const generate = methods.generate_media as unknown as Method;
    const attachMethod = methods.attach_generated_media as unknown as Method;

    // Not produced by this run yet: refused without touching the library.
    expect(await invoke(attachMethod, { jobId: 'job-7', target: 'library' })).toMatchObject({
      ok: false,
      code: 'JOY_AGENT_GENERATION_JOB_UNAVAILABLE',
    });
    expect(attach).not.toHaveBeenCalled();

    await invoke(generate, picture);
    expect(
      await invoke(attachMethod, { jobId: 'job-7', target: 'timeline', atSeconds: 2, track: 'V2' }),
    ).toEqual({ ok: true, assetId: 'generated-abc', placed: true });
    expect(attach).toHaveBeenCalledWith(
      { jobId: 'job-7', target: 'timeline', atSeconds: 2, track: 'V2' },
      expect.anything(),
    );

    // An id the run never saw is refused even after a completed job.
    expect(await invoke(attachMethod, { jobId: 'job-99', target: 'library' })).toMatchObject({
      ok: false,
      code: 'JOY_AGENT_GENERATION_JOB_UNAVAILABLE',
    });
  });

  it('allows a completed job from a prior run when the adapter confirms it', async () => {
    const attach = vi.fn(() => ({ assetId: 'generated-prior-run', placed: false }));
    const canAttachCompletedJob = vi.fn(async (jobId: string) => jobId === 'job-from-prior-run');
    const method = methodFor(
      {
        requestApproval: async () => true,
        start: () => 'job-current-run',
        awaitJob: async () => ({
          jobId: 'job-current-run',
          kind: 'image',
          status: 'completed',
        }),
        canAttachCompletedJob,
        attach,
      },
      'attach_generated_media',
    );

    expect(await invoke(method, { jobId: 'job-from-prior-run', target: 'library' })).toEqual({
      ok: true,
      assetId: 'generated-prior-run',
      placed: false,
    });
    expect(canAttachCompletedJob).toHaveBeenCalledWith('job-from-prior-run', expect.anything());
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['false', async () => false],
    ['absent', undefined],
  ] as const)(
    'refuses a cross-run attach when canAttachCompletedJob is %s',
    async (_label, guard) => {
      const attach = vi.fn(() => ({ assetId: 'unexpected', placed: false }));
      const method = methodFor(
        {
          requestApproval: async () => true,
          start: () => 'job-current-run',
          awaitJob: async () => ({
            jobId: 'job-current-run',
            kind: 'image',
            status: 'completed',
          }),
          ...(guard === undefined ? {} : { canAttachCompletedJob: guard }),
          attach,
        },
        'attach_generated_media',
      );

      expect(
        await invoke(method, { jobId: 'job-from-prior-run', target: 'library' }),
      ).toMatchObject({
        ok: false,
        code: 'JOY_AGENT_GENERATION_JOB_UNAVAILABLE',
      });
      expect(attach).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed arguments in the host parser before the adapter runs', () => {
    const requestApproval = vi.fn(async () => true);
    const method = methodFor(
      { requestApproval, start: vi.fn(), awaitJob: vi.fn(), attach: vi.fn() },
      'generate_media',
    );
    const attachMethod = methodFor(
      { requestApproval, start: vi.fn(), awaitJob: vi.fn(), attach: vi.fn() },
      'attach_generated_media',
    );

    expect(() => method.parseArgs({ ...picture, seconds: 3 })).toThrow();
    expect(() => method.parseArgs({ ...picture, prompt: 'x'.repeat(2_001) })).toThrow();
    expect(() => method.parseArgs({ ...picture, extra: true })).toThrow();
    expect(() =>
      attachMethod.parseArgs({ jobId: 'job-1', target: 'library', track: 'V1' }),
    ).toThrow();
    expect(() =>
      attachMethod.parseArgs({ jobId: 'job-1', target: 'timeline', atSeconds: -1 }),
    ).toThrow();
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it('does not turn a cancelled wait into a result', async () => {
    const controller = new AbortController();
    const method = methodFor(
      {
        requestApproval: async () => true,
        start: () => 'job-1',
        awaitJob: async () => {
          controller.abort();
          throw new Error('aborted');
        },
        attach: vi.fn(),
      },
      'generate_media',
    );

    await expect(
      method.execute(method.parseArgs(picture), { ...handlerContext(), signal: controller.signal }),
    ).rejects.toThrow();
  });
});

describe('AI-05-T1 own media first (OF-084), local concept retrieval (OM3) & stock acquisition (OF-142)', () => {
  const pngPayload = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 11, 22, 33, 44,
  ]);
  const mp4Payload = new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 9, 8,
  ]);

  it('OF-084: prioritizes owned local media and licensed offline audio with zero silent paid fallback', async () => {
    const ownedCandidate = assetLibraryItemToSearchCandidate({
      asset: {
        id: 'owned-oven-01',
        projectId: 'proj-1',
        kind: 'video',
        displayName: 'Wood Fired Pizza Oven Flames',
        sha256: '1'.repeat(64),
        bytes: 4096,
        descriptor: { mimeType: 'video/mp4', width: 1920, height: 1080, durationUs: 5_000_000 },
        cloudBacked: false,
        createdAt: 10,
      },
      derivatives: [],
    });

    const offlineOnly = await searchLocalFirstMedia({
      query: 'pizza oven warm',
      networkDisabled: true,
      includeOnline: true,
      localAssets: [ownedCandidate],
      offlineAudioCatalog: [
        {
          assetId: 'offline-audio-01',
          sourceKind: 'licensed-offline-audio',
          kind: 'audio',
          title: 'Warm Brick Oven Ambience',
          tags: ['pizza', 'oven', 'ambience'],
          mimeType: 'audio/wav',
          sha256: '2'.repeat(64),
          bytes: 8192,
          durationUs: 12_000_000,
          license: 'CC0-1.0-Offline',
        },
      ],
      onlineRoute: {
        configured: true,
        enabled: true,
        consentGranted: true,
        providerId: 'pexels',
        endpointUrl: 'http://127.0.0.1:9001/stock',
        allowLoopbackFixture: true,
      },
    });

    expect(offlineOnly.externalNetworkCalls).toBe(0);
    expect(offlineOnly.onlineRouteStatus).toMatchObject({
      requested: true,
      executed: false,
      code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      fallbackBlocked: true,
    });
    expect(offlineOnly.hits.map((h) => h.provenance.sourceKind)).toEqual([
      'project-owned',
      'licensed-offline-audio',
    ]);
    expect(offlineOnly.hits[0]?.provenance).toMatchObject({
      assetId: 'owned-oven-01',
      license: 'project-owned',
      sha256: '1'.repeat(64),
    });

    // Unconfigured online route refuses without fallback even when network is enabled.
    const spyFetch = vi.fn();
    const unconfiguredOnline = await searchLocalFirstMedia({
      query: 'pizza oven',
      networkDisabled: false,
      includeOnline: true,
      localAssets: [ownedCandidate],
      onlineRoute: {
        configured: false,
        enabled: false,
        consentGranted: false,
        providerId: 'pexels',
        endpointUrl: 'https://api.pexels.com/v1/videos/search',
      },
      fetchImpl: spyFetch as unknown as typeof fetch,
    });
    expect(spyFetch).not.toHaveBeenCalled();
    expect(unconfiguredOnline.onlineRouteStatus).toMatchObject({
      executed: false,
      code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
    });
  });

  it('OM3: retrieves top-3 clips across 5 annotated concepts and verifies real in-bounds motion', () => {
    const fps = { num: 24, den: 1 } as const;
    const motionSamplesFor = (activeStartUs: number, activeEndUs: number) => [
      { timeUs: 500_000, motionScore: 0.0, lumaDelta: 0.0 },
      { timeUs: activeStartUs + 250_000, motionScore: 0.62, lumaDelta: 0.14 },
      {
        timeUs: Math.min(activeEndUs - 100_000, activeStartUs + 750_000),
        motionScore: 0.74,
        lumaDelta: 0.18,
      },
    ];

    const clips: readonly LocalConceptClip[] = [
      {
        assetId: 'clip-dough',
        title: 'Bakery Prep Morning',
        tags: ['dough', 'hands', 'flour'],
        durationUs: 10_000_000,
        frameRate: fps,
        motionSamples: motionSamplesFor(2_000_000, 4_500_000),
        intervals: [
          {
            intervalId: 'int-static-dough',
            startUs: 0,
            durationUs: 1_000_000,
            concepts: ['chef kneading sourdough'],
          },
          {
            intervalId: 'int-kneading',
            startUs: 2_000_000,
            durationUs: 2_500_000,
            concepts: ['chef kneading sourdough', 'flour dusting'],
          },
          {
            intervalId: 'int-oob-knead',
            startUs: 9_000_000,
            durationUs: 3_000_000,
            concepts: ['chef kneading sourdough'],
          },
        ],
      },
      {
        assetId: 'clip-oven',
        title: 'Brick Oven Hearth',
        tags: ['fire', 'pizza', 'hearth'],
        durationUs: 10_000_000,
        frameRate: fps,
        motionSamples: [
          { timeUs: 1_200_000, motionScore: 0.81, lumaDelta: 0.22 },
          { timeUs: 5_500_000, motionScore: 0.55, lumaDelta: 0.12 },
        ],
        intervals: [
          {
            intervalId: 'int-flames',
            startUs: 1_000_000,
            durationUs: 2_000_000,
            concepts: ['brick oven flames', 'wood fire glow'],
          },
          {
            intervalId: 'int-basil',
            startUs: 5_000_000,
            durationUs: 2_000_000,
            concepts: ['fresh basil garnish', 'finishing drizzle'],
          },
        ],
      },
      {
        assetId: 'clip-espresso',
        title: 'Cafe Barista Counter',
        tags: ['coffee', 'steam', 'barista'],
        durationUs: 8_000_000,
        frameRate: fps,
        motionSamples: [{ timeUs: 3_200_000, motionScore: 0.69, lumaDelta: 0.15 }],
        intervals: [
          {
            intervalId: 'int-espresso',
            startUs: 3_000_000,
            durationUs: 2_000_000,
            concepts: ['espresso steam close-up', 'crema pour'],
          },
        ],
      },
      {
        assetId: 'clip-delivery',
        title: 'Evening Street Delivery',
        tags: ['scooter', 'night', 'city'],
        durationUs: 9_000_000,
        frameRate: fps,
        motionSamples: [{ timeUs: 4_500_000, motionScore: 0.88, lumaDelta: 0.27 }],
        intervals: [
          {
            intervalId: 'int-scooter',
            startUs: 4_000_000,
            durationUs: 2_500_000,
            concepts: ['delivery scooter night', 'neon street ride'],
          },
        ],
      },
    ];

    const report = evaluateConceptRetrievalAccuracy(
      [
        { queryId: 'c1', query: 'chef kneading sourdough', expectedIntervalIds: ['int-kneading'] },
        { queryId: 'c2', query: 'brick oven flames', expectedIntervalIds: ['int-flames'] },
        { queryId: 'c3', query: 'fresh basil garnish', expectedIntervalIds: ['int-basil'] },
        { queryId: 'c4', query: 'espresso steam close-up', expectedIntervalIds: ['int-espresso'] },
        { queryId: 'c5', query: 'delivery scooter night', expectedIntervalIds: ['int-scooter'] },
      ],
      clips,
      3,
    );

    expect(report.queryCount).toBe(5);
    expect(report.topKAccuracy).toBe(1);
    expect(report.allResultsInBounds).toBe(true);
    expect(report.allResultsMotionVerified).toBe(true);

    const kneadHits = selectClipsByConcept({ query: 'chef kneading sourdough', clips, topK: 3 });
    expect(kneadHits.map((item) => item.intervalId)).toEqual(['int-kneading']);
    expect(kneadHits[0]?.verifiedMotionScore).toBeGreaterThan(0);
    expect(kneadHits[0]?.verifiedFrameDelta).toBeGreaterThan(0);
  });

  it('OF-142: searches stills/footage by orientation, acquires atomically with SHA-256, and refuses revoked or unreachable items', async () => {
    const fetchStub: typeof fetch = vi.fn(async (input) => {
      const url = input.toString();
      if (url.includes('/search')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                sourceItemId: 'still-landscape-1',
                mediaKind: 'still',
                title: 'Mountain Horizon Still',
                width: 1920,
                height: 1080,
                mimeType: 'image/png',
                downloadUrl: 'http://127.0.0.1:9001/media/still-1.png',
                license: 'CC0-1.0',
                attribution: 'Fixture Photographer',
              },
              {
                sourceItemId: 'still-portrait-2',
                mediaKind: 'still',
                title: 'Vertical Alley',
                width: 1080,
                height: 1920,
                mimeType: 'image/png',
                downloadUrl: 'http://127.0.0.1:9001/media/still-2.png',
                license: 'CC0-1.0',
              },
              {
                sourceItemId: 'clip-landscape-3',
                mediaKind: 'footage',
                title: 'River Drone Shot',
                width: 1920,
                height: 1080,
                durationUs: 4_000_000,
                mimeType: 'video/mp4',
                downloadUrl: 'http://127.0.0.1:9001/media/clip-3.mp4',
                license: 'Pexels-Fixture',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/media/still-1.png')) {
        return new Response(pngPayload, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url.endsWith('/media/clip-3.mp4')) {
        return new Response(mp4Payload, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      if (url.endsWith('/media/revoked.png')) {
        return new Response('forbidden', { status: 403 });
      }
      return new Response('not found', { status: 404 });
    });

    const route = {
      configured: true,
      enabled: true,
      consentGranted: true,
      providerId: 'fixture-stock',
      endpointUrl: 'http://127.0.0.1:9001/search',
      allowLoopbackFixture: true,
    } as const;

    const stillSearch = await searchStockMedia({
      query: 'mountain',
      mediaKind: 'still',
      orientation: 'landscape',
      route,
      fetchImpl: fetchStub,
    });
    expect(stillSearch.ok).toBe(true);
    if (!stillSearch.ok) throw new Error('expected ok');
    expect(stillSearch.items).toHaveLength(1);
    expect(stillSearch.items[0]?.sourceItemId).toBe('still-landscape-1');

    const footageSearch = await searchStockMedia({
      query: 'river',
      mediaKind: 'footage',
      orientation: 'landscape',
      route,
      fetchImpl: fetchStub,
    });
    expect(footageSearch.ok).toBe(true);
    if (!footageSearch.ok) throw new Error('expected ok');
    expect(footageSearch.items).toHaveLength(1);
    expect(footageSearch.items[0]?.sourceItemId).toBe('clip-landscape-3');

    const sink = createInMemoryProjectMediaSink();
    const acquiredStill = await acquireMediaToProjectStorage({
      item: stillSearch.items[0]!,
      storageSink: sink,
      allowLoopbackFixture: true,
      fetchImpl: fetchStub,
      now: () => '2026-12-10T12:00:00.000Z',
    });
    expect(acquiredStill).toMatchObject({
      ok: true,
      mediaKind: 'still',
      orientation: 'landscape',
      storageWritten: true,
      provenance: {
        providerId: 'fixture-stock',
        sourceItemId: 'still-landscape-1',
        license: 'CC0-1.0',
        attribution: 'Fixture Photographer',
        acquiredAt: '2026-12-10T12:00:00.000Z',
      },
    });
    expect(sink.files.size).toBe(1);

    const revoked = await acquireMediaToProjectStorage({
      item: {
        ...stillSearch.items[0]!,
        sourceItemId: 'revoked-still',
        downloadUrl: 'http://127.0.0.1:9001/media/revoked.png',
      },
      storageSink: sink,
      allowLoopbackFixture: true,
      fetchImpl: fetchStub,
    });
    expect(revoked).toMatchObject({
      ok: false,
      code: 'MEDIA_LICENSE_REVOKED',
      httpStatus: 403,
      storageWritten: false,
    });

    const unreachable = await acquireMediaToProjectStorage({
      item: {
        ...stillSearch.items[0]!,
        sourceItemId: 'missing-still',
        downloadUrl: 'http://127.0.0.1:9001/media/missing.png',
      },
      storageSink: sink,
      allowLoopbackFixture: true,
      fetchImpl: fetchStub,
    });
    expect(unreachable).toMatchObject({
      ok: false,
      code: 'MEDIA_SOURCE_UNREACHABLE',
      httpStatus: 404,
      storageWritten: false,
    });
    expect(sink.files.size).toBe(1);

    // Unsanitized providerId is sanitized to a single slug segment and sensitive query params are scrubbed.
    const dirtyProvider = await acquireMediaToProjectStorage({
      item: {
        ...stillSearch.items[0]!,
        providerId: '../../Evil Provider!!',
        sourceItemId: 'dirty-1',
        downloadUrl: 'http://127.0.0.1:9001/media/still-1.png?token=secret-tok&width=1920',
      },
      storageSink: sink,
      allowLoopbackFixture: true,
      fetchImpl: fetchStub,
    });
    expect(dirtyProvider.ok).toBe(true);
    if (!dirtyProvider.ok) throw new Error('expected dirtyProvider ok');
    expect(dirtyProvider.storagePath).toMatch(/^media\/acquired\/evil-provider-[a-f0-9]{12}\.png$/);
    expect(dirtyProvider.provenance.sourceUrl).toBe(
      'http://127.0.0.1:9001/media/still-1.png?width=1920',
    );

    // kind: 'all' searches both footage and still routes and joy-community hosts are refused.
    const mergedOnline = await searchLocalFirstMedia({
      query: 'mountain river',
      kind: 'all',
      localAssets: [],
      onlineRoute: route,
      fetchImpl: fetchStub,
    });
    expect(mergedOnline.onlineRouteStatus).toMatchObject({ executed: true, count: 3 });

    const refusedCommunity = await searchStockMedia({
      query: 'pizza',
      mediaKind: 'still',
      route: {
        ...route,
        endpointUrl: 'https://joy-community.example.com/search',
      },
      fetchImpl: fetchStub,
    });
    expect(refusedCommunity).toMatchObject({
      ok: false,
      code: 'ENDPOINT_REFUSED',
      networkCalls: 0,
    });
  });
});
