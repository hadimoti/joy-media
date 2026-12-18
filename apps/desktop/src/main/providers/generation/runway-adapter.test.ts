import { describe, expect, it, vi } from 'vitest';
import { createRunwayPersonalAdapter } from './runway-adapter.js';
import type {
  AuthorizedDownloadOutcome,
  BoundPersonalAccountRecord,
  DiscoveredMcpTool,
  McpToolCallOutcome,
  PersonalMcpService,
} from './personal-mcp-service.js';

function makeMockMcpService(overrides: {
  account?: BoundPersonalAccountRecord | undefined;
  tools?: readonly DiscoveredMcpTool[];
  onInvoke?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<McpToolCallOutcome> | McpToolCallOutcome;
  onDownload?: (
    url: string,
    allowedHosts: readonly string[],
  ) => Promise<AuthorizedDownloadOutcome> | AuthorizedDownloadOutcome;
}): PersonalMcpService {
  const defaultAccount: BoundPersonalAccountRecord = {
    accountRefId: 'pa_runway_testacct01',
    providerId: 'runway',
    issuer: 'https://mcp.runwayml.com',
    subject: 'user-1',
    workspaceId: 'ws-personal',
    workspaceLabel: 'Runway Personal',
    connectionGeneration: 1,
    creditClass: 'personal-paid',
    discoveredTools: [
      'list_models',
      'show_plans_and_credits',
      'estimate_cost',
      'generate_video',
      'generate_image',
      'get_task',
      'cancel_task',
    ],
    creditSummary: '632 credits available',
    status: 'connected',
  };
  const account = 'account' in overrides ? overrides.account : defaultAccount;
  const tools: readonly DiscoveredMcpTool[] = overrides.tools ?? [
    { name: 'list_models', description: 'List models' },
    { name: 'show_plans_and_credits', description: 'Show credits' },
    { name: 'estimate_cost', description: 'Estimate credit cost' },
    { name: 'generate_video', description: 'Generate video' },
    { name: 'generate_image', description: 'Generate image' },
    { name: 'get_task', description: 'Get task' },
    { name: 'cancel_task', description: 'Cancel task' },
  ];

  return {
    getBoundAccount: vi.fn((providerId, refId) => {
      if (providerId !== 'runway' || !account) return undefined;
      if (refId && refId !== account.accountRefId) return undefined;
      return account;
    }),
    listAccountTools: vi.fn(async (_p, refId, gen) => {
      if (!account || account.accountRefId !== refId) {
        return { ok: false, code: 'AUTH_REQUIRED', message: 'Not bound.' };
      }
      if (account.connectionGeneration !== gen) {
        return { ok: false, code: 'STALE_CONNECTION_GENERATION', message: 'Stale generation.' };
      }
      return { ok: true, tools };
    }),
    invokeMcpTool: vi.fn(async (_p, _refId, _gen, toolName, args) => {
      if (overrides.onInvoke) return await overrides.onInvoke(toolName, args ?? {});
      return { ok: true, text: '{}', parsed: {}, isError: false };
    }),
    fetchAuthorizedDownload: vi.fn(async (url, allowedHosts) => {
      if (overrides.onDownload) return await overrides.onDownload(url, allowedHosts);
      return {
        ok: true,
        bytes: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        contentType: 'video/mp4',
        finalHost: 'cdn.runwayml.com',
        elapsedMs: 42,
      };
    }),
  } as unknown as PersonalMcpService;
}

describe('RunwayPersonalAdapter (PA-R-01 / PA-R-02 / PA-R-03)', () => {
  it('discovers models & balance, quotes exact cost, submits approved video job, polls to completion, and downloads behind opaque ref without leaking signed URLs', async () => {
    const mcp = makeMockMcpService({
      onInvoke(toolName, args) {
        if (toolName === 'list_models') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              models: [
                {
                  id: 'gen4_turbo',
                  displayName: 'Gen-4 Turbo',
                  type: 'video',
                  durations: [5, 10],
                  ratios: ['1280:720', '720:1280'],
                  supportsImageConditioning: true,
                },
                {
                  id: 'gen4_image',
                  displayName: 'Gen-4 Image',
                  type: 'image',
                  ratios: ['1280:720'],
                },
              ],
            },
          };
        }
        if (toolName === 'show_plans_and_credits') {
          return { ok: true, isError: false, text: '632 credits', parsed: { credits: 632 } };
        }
        if (toolName === 'estimate_cost') {
          const inner = (args.arguments ?? args) as Record<string, unknown>;
          expect(inner.model).toBe('gen4_turbo');
          return { ok: true, isError: false, text: '25 credits', parsed: { credits: 25 } };
        }
        if (toolName === 'generate_video') {
          return { ok: true, isError: false, text: '', parsed: { id: 'rw_task_abc12345' } };
        }
        if (toolName === 'get_task') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              id: 'rw_task_abc12345',
              status: 'SUCCEEDED',
              progress: 1,
              output: ['https://cdn.runwayml.com/signed/secret-video.mp4?sig=SENSITIVE'],
            },
          };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });

    const adapter = createRunwayPersonalAdapter({ mcpService: mcp, now: () => 1_700_000_000_000 });
    const disc = await adapter.discover({
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
    });
    expect(disc.status).toBe('succeeded');
    if (disc.status !== 'succeeded') return;
    expect(disc.data.models.map((m) => m.modelId)).toEqual(['gen4_turbo', 'gen4_image']);
    expect(disc.data.eligibleBalanceUnits).toBe(632);

    const quote = await adapter.quote({
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'gen4_turbo',
      prompt: 'A quiet studio test bar sweep',
      durationSeconds: 5,
      aspectRatio: '1280:720',
    });
    expect(quote.status).toBe('succeeded');
    if (quote.status !== 'succeeded' || !quote.data.known) return;
    expect(quote.data.estimatedCredits).toBe(25);
    expect(quote.data.blocksCharge).toBe(false);

    const sub = await adapter.submit({
      durableJobId: 'job-rw-1',
      approvalDigest: 'a'.repeat(64),
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'gen4_turbo',
      prompt: 'A quiet studio test bar sweep',
      durationSeconds: 5,
      aspectRatio: '1280:720',
      quoteId: quote.data.quoteId,
    });
    expect(sub.status).toBe('succeeded');
    if (sub.status !== 'succeeded') return;
    expect(sub.data.providerTaskRef).toBe('rw_task_abc12345');

    const poll = await adapter.poll({
      durableJobId: 'job-rw-1',
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'rw_task_abc12345',
    });
    expect(poll.status).toBe('succeeded');
    if (poll.status !== 'succeeded') return;
    expect(poll.data.remoteState).toBe('succeeded');
    expect(poll.data.resultRefs).toHaveLength(1);
    // Signed URL MUST NEVER appear in the public poll snapshot or opaque resultRef!
    expect(JSON.stringify(poll.data)).not.toContain('SENSITIVE');
    expect(JSON.stringify(poll.data)).not.toContain('https://');

    const dl = await adapter.download({
      durableJobId: 'job-rw-1',
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      resultRef: poll.data.resultRefs![0]!,
      mediaKind: 'video',
    });
    expect(dl.status).toBe('succeeded');
    if (dl.status !== 'succeeded') return;
    expect(dl.data.suggestedExtension).toBe('.mp4');
    expect(dl.data.sha256).toHaveLength(64);
  });

  it('covers PA-R-02 failure & eligibility matrix: disconnected, revoked, stale generation, ineligible plan, unsupported model, exhausted balance, schema drift, uncertain submit, expired result, and unsupported cancel', async () => {
    // 1. Disconnected session
    const discAdapter = createRunwayPersonalAdapter({
      mcpService: makeMockMcpService({ account: undefined }),
    });
    const discRes = await discAdapter.discover({
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
    });
    expect(discRes).toMatchObject({ status: 'refused', code: 'AUTH_REQUIRED' });

    // 2. Revoked account
    const revAdapter = createRunwayPersonalAdapter({
      mcpService: makeMockMcpService({
        account: {
          accountRefId: 'pa_runway_testacct01',
          providerId: 'runway',
          issuer: 'https://mcp.runwayml.com',
          subject: 'u',
          workspaceId: 'w',
          workspaceLabel: 'Runway',
          connectionGeneration: 1,
          creditClass: 'personal-paid',
          discoveredTools: [],
          status: 'reauth-required',
        },
      }),
    });
    expect(
      await revAdapter.discover({ accountRefId: 'pa_runway_testacct01', connectionGeneration: 1 }),
    ).toMatchObject({
      status: 'refused',
      code: 'ACCOUNT_REVOKED',
    });

    // 3. Ineligible workspace plan
    const ineligAdapter = createRunwayPersonalAdapter({
      mcpService: makeMockMcpService({
        account: {
          accountRefId: 'pa_runway_testacct01',
          providerId: 'runway',
          issuer: 'https://mcp.runwayml.com',
          subject: 'u',
          workspaceId: 'w',
          workspaceLabel: 'Team Plan',
          connectionGeneration: 1,
          creditClass: 'ineligible',
          discoveredTools: [],
          status: 'connected',
        },
      }),
    });
    expect(
      await ineligAdapter.discover({
        accountRefId: 'pa_runway_testacct01',
        connectionGeneration: 1,
      }),
    ).toMatchObject({
      status: 'refused',
      code: 'INELIGIBLE_PLAN',
    });

    // 4. Stale connection generation
    const staleAdapter = createRunwayPersonalAdapter({ mcpService: makeMockMcpService({}) });
    expect(
      await staleAdapter.discover({
        accountRefId: 'pa_runway_testacct01',
        connectionGeneration: 99,
      }),
    ).toMatchObject({
      status: 'refused',
      code: 'STALE_CONNECTION_GENERATION',
    });

    // 5. Unsupported model & exhausted balance
    const lowBalMcp = makeMockMcpService({
      onInvoke(toolName) {
        if (toolName === 'list_models') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: { models: [{ id: 'gen4_turbo', type: 'video' }] },
          };
        }
        if (toolName === 'show_plans_and_credits') {
          return { ok: true, isError: false, text: '5 credits', parsed: { credits: 5 } };
        }
        if (toolName === 'estimate_cost') {
          return { ok: true, isError: false, text: '25 credits', parsed: { credits: 25 } };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });
    const lowBalAdapter = createRunwayPersonalAdapter({ mcpService: lowBalMcp });
    expect(
      await lowBalAdapter.quote({
        accountRefId: 'pa_runway_testacct01',
        connectionGeneration: 1,
        mediaKind: 'video',
        modelId: 'nonexistent_model',
        prompt: 'hello',
      }),
    ).toMatchObject({ status: 'unsupported' });
    expect(
      await lowBalAdapter.quote({
        accountRefId: 'pa_runway_testacct01',
        connectionGeneration: 1,
        mediaKind: 'video',
        modelId: 'gen4_turbo',
        prompt: 'hello',
      }),
    ).toMatchObject({ status: 'refused', code: 'INSUFFICIENT_CREDITS' });

    // 6. Schema drift on poll & uncertain submit (retryable MUST be false!)
    const driftMcp = makeMockMcpService({
      tools: [
        { name: 'generate_video', description: 'gen' },
        { name: 'get_task', description: 'poll' },
      ],
      onInvoke(toolName) {
        if (toolName === 'generate_video') {
          return {
            ok: false,
            code: 'NETWORK_OR_TIMEOUT',
            message: 'Socket hang up',
            uncertain: true,
          };
        }
        return { ok: true, isError: false, text: '', parsed: { status: 'MYSTERY_STATE' } };
      },
    });
    const driftAdapter = createRunwayPersonalAdapter({ mcpService: driftMcp });
    const uncertainSub = await driftAdapter.submit({
      durableJobId: 'job-uncertain',
      approvalDigest: 'b'.repeat(64),
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'gen4_turbo',
      prompt: 'test',
    });
    expect(uncertainSub).toMatchObject({
      status: 'failed',
      code: 'NETWORK_OR_TIMEOUT',
      retryable: false,
    });
    expect(
      await driftAdapter.poll({
        durableJobId: 'job-uncertain',
        accountRefId: 'pa_runway_testacct01',
        connectionGeneration: 1,
        providerTaskRef: 'rw_task_1',
      }),
    ).toMatchObject({ status: 'failed', code: 'SCHEMA_DRIFT' });

    // 7. Unsupported remote cancel stays truthfully unsupported
    expect(
      await driftAdapter.cancel({
        durableJobId: 'job-uncertain',
        accountRefId: 'pa_runway_testacct01',
        connectionGeneration: 1,
        providerTaskRef: 'rw_task_1',
      }),
    ).toMatchObject({ status: 'unsupported', capability: 'supportsRemoteCancel' });

    // 8. Expired download result
    expect(
      await driftAdapter.download({
        durableJobId: 'job-uncertain',
        accountRefId: 'pa_runway_testacct01',
        connectionGeneration: 1,
        resultRef: 'rw_res_missing',
        mediaKind: 'video',
      }),
    ).toMatchObject({ status: 'failed', code: 'EXPIRED_RESULT', retryable: false });
  });

  it('redacts bearer tokens, JWTs, and signed URLs from upstream Runway errors and task failures (PA-R-02)', async () => {
    const secretPayload =
      'Error with Bearer SECRET_TOKEN_12345 at https://cdn.runwayml.com/x.mp4?X-Amz-Signature=deadbeef&token=abc';
    const mcp = makeMockMcpService({
      onInvoke(toolName) {
        if (toolName === 'list_models') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: { models: [{ id: 'gen4_turbo', type: 'video' }] },
          };
        }
        if (toolName === 'show_plans_and_credits') {
          return { ok: true, isError: false, text: '100 credits', parsed: { credits: 100 } };
        }
        if (toolName === 'estimate_cost') {
          return {
            ok: true,
            isError: true,
            text: `Policy refused: ${secretPayload}`,
            parsed: undefined,
          };
        }
        if (toolName === 'generate_video') {
          return {
            ok: true,
            isError: true,
            text: `Submit failed: ${secretPayload}`,
            parsed: undefined,
          };
        }
        if (toolName === 'get_task') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: { id: 'rw_fail_1', status: 'FAILED', failure: secretPayload },
          };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });
    const adapter = createRunwayPersonalAdapter({ mcpService: mcp });
    const q = await adapter.quote({
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'gen4_turbo',
      prompt: 'test',
    });
    expect(JSON.stringify(q)).not.toContain('SECRET_TOKEN_12345');
    expect(JSON.stringify(q)).not.toContain('deadbeef');

    const sub = await adapter.submit({
      durableJobId: 'job-redact',
      approvalDigest: 'c'.repeat(64),
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'gen4_turbo',
      prompt: 'test',
    });
    expect(JSON.stringify(sub)).not.toContain('SECRET_TOKEN_12345');
    expect(JSON.stringify(sub)).not.toContain('deadbeef');

    const poll = await adapter.poll({
      durableJobId: 'job-redact',
      accountRefId: 'pa_runway_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'rw_fail_1',
    });
    expect(poll.status).toBe('succeeded');
    expect(JSON.stringify(poll)).not.toContain('SECRET_TOKEN_12345');
    expect(JSON.stringify(poll)).not.toContain('deadbeef');
  });
});
