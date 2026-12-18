import { describe, expect, it, vi } from 'vitest';
import { findForbiddenSecretPaths } from './adapter-contract.js';
import {
  createKlingPersonalAdapter,
  KLING_ADAPTER_CAPABILITIES,
  KLING_ALLOWED_DOWNLOAD_HOSTS,
} from './kling-adapter.js';
import type {
  AuthorizedDownloadOutcome,
  BoundPersonalAccountRecord,
  DiscoveredMcpTool,
  McpToolCallOutcome,
  PersonalMcpService,
} from './personal-mcp-service.js';

const DEFAULT_KLING_TOOLS: readonly DiscoveredMcpTool[] = [
  { name: 'who_am_i', description: 'Inspect current Kling user and workspace' },
  { name: 'query_membership_and_credits', description: 'Inspect membership tier and credit pools' },
  {
    name: 'text_to_image',
    description: 'Generate image from prompt',
    inputSchema: {
      type: 'object',
      properties: {
        model_name: { type: 'string', enum: ['kling-v2', 'kolors-v2'] },
        aspect_ratio: { type: 'string', enum: ['16:9', '1:1', '9:16'] },
      },
    },
  },
  {
    name: 'image_to_image',
    description: 'Generate image conditioned on reference image',
    inputSchema: {
      type: 'object',
      properties: {
        model_name: { type: 'string', enum: ['kling-v2'] },
        aspect_ratio: { type: 'string', enum: ['16:9', '1:1'] },
      },
    },
  },
  {
    name: 'text_to_video',
    description: 'Generate video from prompt',
    inputSchema: {
      type: 'object',
      properties: {
        model_name: { type: 'string', enum: ['kling-v2-master', 'kling-v1-6'] },
        duration: { type: 'string', enum: ['5', '10'] },
        aspect_ratio: { type: 'string', enum: ['16:9', '9:16', '1:1'] },
      },
    },
  },
  {
    name: 'image_to_video',
    description: 'Generate video from start image',
    inputSchema: {
      type: 'object',
      properties: {
        model_name: { type: 'string', enum: ['kling-v2-master'] },
        duration: { type: 'string', enum: ['5', '10'] },
      },
    },
  },
  { name: 'query_tasks', description: 'Query Kling task status and outputs' },
  { name: 'file_upload', description: 'Upload user-confirmed image input' },
];

function makeMockMcpService(
  overrides: {
    account?: BoundPersonalAccountRecord | undefined;
    getAccount?: (refId?: string) => BoundPersonalAccountRecord | undefined;
    tools?: readonly DiscoveredMcpTool[];
    onInvoke?: (
      toolName: string,
      args: Record<string, unknown>,
    ) => Promise<McpToolCallOutcome> | McpToolCallOutcome;
    onDownload?: (
      url: string,
      allowedHosts: readonly string[],
      maxBytes: number,
    ) => Promise<AuthorizedDownloadOutcome> | AuthorizedDownloadOutcome;
  } = {},
): {
  readonly service: PersonalMcpService;
  readonly invokeSpy: ReturnType<typeof vi.fn>;
  readonly downloadSpy: ReturnType<typeof vi.fn>;
} {
  const defaultAccount: BoundPersonalAccountRecord = {
    accountRefId: 'pa_kling_testacct01',
    providerId: 'kling',
    issuer: 'https://kling.ai/auth',
    subject: 'kling-user-1',
    workspaceId: 'ws-kling-personal',
    workspaceLabel: 'Kling Personal Pro',
    connectionGeneration: 1,
    creditClass: 'personal-paid',
    discoveredTools: DEFAULT_KLING_TOOLS.map((t) => t.name),
    creditSummary: '420 paid credits available',
    status: 'connected',
  };

  const resolveAccount = (refId?: string): BoundPersonalAccountRecord | undefined => {
    if (overrides.getAccount) return overrides.getAccount(refId);
    const acct = 'account' in overrides ? overrides.account : defaultAccount;
    if (!acct) return undefined;
    if (refId && refId !== acct.accountRefId) return undefined;
    return acct;
  };

  const tools = overrides.tools ?? DEFAULT_KLING_TOOLS;

  const invokeSpy = vi.fn(
    async (
      _providerId: string,
      _refId: string,
      _gen: number,
      toolName: string,
      args?: Record<string, unknown>,
    ) => {
      if (overrides.onInvoke) return await overrides.onInvoke(toolName, args ?? {});
      return { ok: true as const, text: '{}', parsed: {}, isError: false };
    },
  );

  const downloadSpy = vi.fn(
    async (url: string, allowedHosts: readonly string[], maxBytes: number) => {
      if (overrides.onDownload) return await overrides.onDownload(url, allowedHosts, maxBytes);
      return {
        ok: true as const,
        bytes: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        contentType: 'video/mp4',
        finalHost: 'cdn.klingai.com',
        elapsedMs: 37,
      };
    },
  );

  const service = {
    getBoundAccount: vi.fn((providerId: string, refId?: string) => {
      if (providerId !== 'kling') return undefined;
      return resolveAccount(refId);
    }),
    listAccountTools: vi.fn(async (_p: string, refId: string, gen: number) => {
      const acct = resolveAccount(refId);
      if (!acct) {
        return { ok: false, code: 'AUTH_REQUIRED', message: 'Not bound.' };
      }
      if (acct.connectionGeneration !== gen) {
        return { ok: false, code: 'STALE_CONNECTION_GENERATION', message: 'Stale generation.' };
      }
      return { ok: true, tools };
    }),
    invokeMcpTool: invokeSpy,
    fetchAuthorizedDownload: downloadSpy,
  } as unknown as PersonalMcpService;

  return { service, invokeSpy, downloadSpy };
}

describe('KlingPersonalAdapter (PA-K-01 / PA-K-02 / PA-K-03)', () => {
  it('exports truthful capability flags and pinned Kling download hosts', () => {
    expect(KLING_ADAPTER_CAPABILITIES).toEqual({
      mediaKinds: ['image', 'video'],
      supportsOAuth: true,
      supportsRefresh: true,
      supportsDisconnectRevoke: true,
      supportsMultiAccount: true,
      supportsCreditQuote: true,
      supportsRemoteCancel: false,
      supportsDownloadRetry: true,
      supportsImageConditioning: true,
      supportsIdempotencyKey: false,
      supportsLegacyRouteFallback: false,
    });

    for (const requiredHost of [
      'klingai.com',
      'kling.ai',
      'kwaicdn.com',
      'kwimgs.com',
      'ksyun.com',
      'aliyuncs.com',
      'cloudfront.net',
      'amazonaws.com',
      'storage.googleapis.com',
    ]) {
      expect(KLING_ALLOWED_DOWNLOAD_HOSTS).toContain(requiredHost);
    }
  });

  it('PA-K-01 & PA-K-03: discovers personal paid credits (excluding bonus/free/off-peak), and completes text-to-image & text-to-video quote/submit/poll/download behind opaque kl_res_* handles', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

    const { service, invokeSpy } = makeMockMcpService({
      onInvoke(toolName, args) {
        if (toolName === 'who_am_i') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: { user_id: 'u_kling_1', workspace_type: 'personal', username: 'creator' },
          };
        }
        if (toolName === 'query_membership_and_credits') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              workspace_type: 'personal',
              membership_tier: 'pro',
              paid_credits: 420,
              free_credits: 66,
              bonus_credits: 150,
              off_peak_credits: 300,
              pricing: {
                'kling-v2': { text_to_image: 4, image_to_image: 6 },
                'kling-v2-master': { '5s': 35, '10s': 70 },
                'kling-v1-6': { '5s': 20, '10s': 40 },
              },
            },
          };
        }
        if (toolName === 'text_to_image') {
          expect(args.model_name).toBe('kling-v2');
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: { data: { task_id: 'kl_img_task_001' } },
          };
        }
        if (toolName === 'text_to_video') {
          expect(args.model_name).toBe('kling-v2-master');
          expect(args.duration).toBe('5');
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: { generation_id: 'kl_vid_task_002' },
          };
        }
        if (toolName === 'query_tasks' && args.task_id === 'kl_img_task_001') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              tasks: [
                {
                  task_id: 'kl_img_task_001',
                  task_status: 'succeed',
                  progress: 100,
                  task_result: {
                    images: [
                      { url: 'https://s1.kwimgs.com/signed/frame.png?sig=TOP_SECRET_IMG_SIG' },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (toolName === 'query_tasks' && args.task_id === 'kl_vid_task_002') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              data: {
                task_id: 'kl_vid_task_002',
                task_status: 'succeed',
                progress: 1,
                task_result: {
                  videos: [
                    { url: 'https://v1.kwaicdn.com/signed/clip.mp4?sig=TOP_SECRET_VID_SIG' },
                  ],
                },
              },
            },
          };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
      onDownload(url) {
        if (url.includes('kwimgs.com')) {
          return {
            ok: true,
            bytes: pngBytes,
            contentType: 'image/png',
            finalHost: 's1.kwimgs.com',
            elapsedMs: 18,
          };
        }
        return {
          ok: true,
          bytes: mp4Bytes,
          contentType: 'video/mp4',
          finalHost: 'v1.kwaicdn.com',
          elapsedMs: 55,
        };
      },
    });

    const adapter = createKlingPersonalAdapter({
      mcpService: service,
      now: () => 1_750_000_000_000,
    });
    expect(adapter.providerId).toBe('kling');

    // 1. Discover — counts strictly personal paid_credits (420), NOT free/bonus/off-peak!
    const disc = await adapter.discover({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
    });
    expect(disc.status).toBe('succeeded');
    if (disc.status !== 'succeeded') return;
    expect(disc.data.eligibleBalanceKnown).toBe(true);
    expect(disc.data.eligibleBalanceUnits).toBe(420);
    expect(disc.data.models.map((m) => m.modelId)).toEqual(
      expect.arrayContaining(['kling-v2', 'kolors-v2', 'kling-v2-master', 'kling-v1-6']),
    );
    expect(findForbiddenSecretPaths(disc)).toEqual([]);

    // 2. Text-to-image quote -> submit -> poll -> download
    const imgQuote = await adapter.quote({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'image',
      modelId: 'kling-v2',
      prompt: 'Studio ceramic cup in warm morning light',
      aspectRatio: '16:9',
    });
    expect(imgQuote.status).toBe('succeeded');
    if (imgQuote.status !== 'succeeded' || !imgQuote.data.known) return;
    expect(imgQuote.data.estimatedCredits).toBe(4);
    expect(imgQuote.data.blocksCharge).toBe(false);
    expect(imgQuote.data.quoteId).toMatch(/^klq_/u);

    const imgSub = await adapter.submit({
      durableJobId: 'job-kl-img-1',
      approvalDigest: 'a'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'image',
      modelId: 'kling-v2',
      prompt: 'Studio ceramic cup in warm morning light',
      aspectRatio: '16:9',
      quoteId: imgQuote.data.quoteId,
    });
    expect(imgSub.status).toBe('succeeded');
    if (imgSub.status !== 'succeeded') return;
    expect(imgSub.data.providerTaskRef).toBe('kl_img_task_001');

    const imgPoll = await adapter.poll({
      durableJobId: 'job-kl-img-1',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'kl_img_task_001',
    });
    expect(imgPoll.status).toBe('succeeded');
    if (imgPoll.status !== 'succeeded') return;
    expect(imgPoll.data.remoteState).toBe('succeeded');
    expect(imgPoll.data.resultRefs).toHaveLength(1);
    expect(imgPoll.data.resultRefs![0]).toMatch(/^kl_res_/u);
    expect(JSON.stringify(imgPoll.data)).not.toContain('TOP_SECRET_IMG_SIG');
    expect(JSON.stringify(imgPoll.data)).not.toContain('https://');
    expect(findForbiddenSecretPaths(imgPoll)).toEqual([]);

    const imgDl = await adapter.download({
      durableJobId: 'job-kl-img-1',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      resultRef: imgPoll.data.resultRefs![0]!,
      mediaKind: 'image',
    });
    expect(imgDl.status).toBe('succeeded');
    if (imgDl.status !== 'succeeded') return;
    expect(imgDl.data.suggestedExtension).toBe('.png');
    expect(imgDl.data.finalHost).toBe('s1.kwimgs.com');
    expect(imgDl.data.sha256).toHaveLength(64);
    expect(imgDl.data.bytes).toEqual(pngBytes);

    // 3. Text-to-video quote -> submit -> poll -> download
    const vidQuote = await adapter.quote({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'Slow dolly pan across sunlit studio desk',
      durationSeconds: 5,
      aspectRatio: '16:9',
    });
    expect(vidQuote.status).toBe('succeeded');
    if (vidQuote.status !== 'succeeded' || !vidQuote.data.known) return;
    expect(vidQuote.data.estimatedCredits).toBe(35);

    const vidSub = await adapter.submit({
      durableJobId: 'job-kl-vid-1',
      approvalDigest: 'b'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'Slow dolly pan across sunlit studio desk',
      durationSeconds: 5,
      aspectRatio: '16:9',
      quoteId: vidQuote.data.quoteId,
    });
    expect(vidSub.status).toBe('succeeded');
    if (vidSub.status !== 'succeeded') return;
    expect(vidSub.data.providerTaskRef).toBe('kl_vid_task_002');

    const vidPoll = await adapter.poll({
      durableJobId: 'job-kl-vid-1',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'kl_vid_task_002',
    });
    expect(vidPoll.status).toBe('succeeded');
    if (vidPoll.status !== 'succeeded') return;
    expect(vidPoll.data.remoteState).toBe('succeeded');
    expect(vidPoll.data.resultRefs![0]).toMatch(/^kl_res_/u);
    expect(JSON.stringify(vidPoll.data)).not.toContain('TOP_SECRET_VID_SIG');
    expect(JSON.stringify(vidPoll.data)).not.toContain('https://');

    const vidDl = await adapter.download({
      durableJobId: 'job-kl-vid-1',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      resultRef: vidPoll.data.resultRefs![0]!,
      mediaKind: 'video',
    });
    expect(vidDl.status).toBe('succeeded');
    if (vidDl.status !== 'succeeded') return;
    expect(vidDl.data.suggestedExtension).toBe('.mp4');
    expect(vidDl.data.finalHost).toBe('v1.kwaicdn.com');
    expect(vidDl.data.bytes).toEqual(mp4Bytes);

    // Verify real Kling MCP tool names were invoked
    const calledTools = invokeSpy.mock.calls.map((c) => c[3]);
    expect(calledTools).toEqual(
      expect.arrayContaining([
        'who_am_i',
        'query_membership_and_credits',
        'text_to_image',
        'text_to_video',
        'query_tasks',
      ]),
    );
  });

  it('PA-K-03: supports image-to-video conditioning via file_upload + image_to_video without leaking upload tickets', async () => {
    const { service, invokeSpy } = makeMockMcpService({
      onInvoke(toolName, args) {
        if (toolName === 'who_am_i') {
          return { ok: true, isError: false, text: '', parsed: { workspace_type: 'personal' } };
        }
        if (toolName === 'query_membership_and_credits') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              membership_tier: 'pro',
              paid_credits: 200,
              pricing: { 'kling-v2-master': { image_to_video: 40 } },
            },
          };
        }
        if (toolName === 'file_upload') {
          expect(args.asset_ref).toBe('local_asset_ref_01');
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: { file_id: 'kling_upload_ticket_SECRET_999' },
          };
        }
        if (toolName === 'image_to_video') {
          expect(args.image).toBe('kling_upload_ticket_SECRET_999');
          return { ok: true, isError: false, text: '', parsed: { task_id: 'kl_i2v_task_77' } };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });

    const adapter = createKlingPersonalAdapter({
      mcpService: service,
      now: () => 1_750_000_000_000,
    });
    const q = await adapter.quote({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'Animate camera drift',
      referenceAssetRefs: ['local_asset_ref_01'],
    });
    expect(q.status).toBe('succeeded');
    if (q.status !== 'succeeded' || !q.data.known) return;
    expect(q.data.estimatedCredits).toBe(40);

    const sub = await adapter.submit({
      durableJobId: 'job-kl-i2v-1',
      approvalDigest: 'c'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'Animate camera drift',
      referenceAssetRefs: ['local_asset_ref_01'],
      quoteId: q.data.quoteId,
    });
    expect(sub.status).toBe('succeeded');
    expect(JSON.stringify(sub)).not.toContain('kling_upload_ticket_SECRET_999');
    expect(invokeSpy.mock.calls.map((c) => c[3])).toEqual(
      expect.arrayContaining(['file_upload', 'image_to_video']),
    );
  });

  it('PA-K-02: enforces Kling credit eligibility — refuses free, trial, team, bonus-only, off-peak-only, and unclassified aggregate balances with INELIGIBLE_PLAN', async () => {
    const ineligiblePayloads: ReadonlyArray<{
      readonly label: string;
      readonly whoAmI?: Record<string, unknown>;
      readonly credits: Record<string, unknown>;
    }> = [
      {
        label: 'free tier with free_credits only',
        credits: { plan: 'free', free_credits: 66, paid_credits: 0 },
      },
      {
        label: 'trial plan with trial_credits only',
        credits: { membership_tier: 'trial', trial_credits: 100 },
      },
      {
        label: 'team workspace / team benefits',
        whoAmI: { workspace_type: 'team', team_name: 'Agency Team' },
        credits: { workspace_type: 'team', team_credits: 2000 },
      },
      {
        label: 'bonus-only pool in pools array',
        credits: {
          pools: [
            { type: 'bonus', balance: 500 },
            { type: 'off_peak', balance: 300 },
          ],
        },
      },
      {
        label: 'off-peak credits only',
        credits: { off_peak_credits: 400 },
      },
      {
        label: 'explicit mcp_eligible false flag',
        credits: { mcp_eligible: false, paid_credits: 200 },
      },
    ];

    for (const tc of ineligiblePayloads) {
      const { service } = makeMockMcpService({
        onInvoke(toolName) {
          if (toolName === 'who_am_i') {
            return {
              ok: true,
              isError: false,
              text: '',
              parsed: tc.whoAmI ?? { workspace_type: 'personal' },
            };
          }
          if (toolName === 'query_membership_and_credits') {
            return { ok: true, isError: false, text: '', parsed: tc.credits };
          }
          return { ok: true, isError: false, text: '{}', parsed: {} };
        },
      });
      const adapter = createKlingPersonalAdapter({ mcpService: service });
      const disc = await adapter.discover({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
      });
      expect(disc, tc.label).toMatchObject({ status: 'refused', code: 'INELIGIBLE_PLAN' });

      const quote = await adapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'video',
        modelId: 'kling-v2-master',
        prompt: 'Should be blocked',
      });
      expect(quote, tc.label).toMatchObject({ status: 'refused', code: 'INELIGIBLE_PLAN' });
    }

    // Unclassified aggregate balance (`total_credits: 500` without personal paid verification)
    const { service: ambiguousSvc } = makeMockMcpService({
      onInvoke(toolName) {
        if (toolName === 'who_am_i') {
          return { ok: true, isError: false, text: '', parsed: { user_id: 'u1' } };
        }
        if (toolName === 'query_membership_and_credits') {
          return { ok: true, isError: false, text: '', parsed: { total_credits: 500 } };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });
    const ambiguousAdapter = createKlingPersonalAdapter({ mcpService: ambiguousSvc });
    const ambDisc = await ambiguousAdapter.discover({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
    });
    expect(ambDisc.status).toBe('succeeded');
    if (ambDisc.status === 'succeeded') {
      expect(ambDisc.data.eligibleBalanceKnown).toBe(false);
      expect(ambDisc.data.eligibleBalanceUnits).toBeUndefined();
    }
    const ambQuote = await ambiguousAdapter.quote({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'Aggregate balance must not pass',
    });
    expect(ambQuote).toMatchObject({ status: 'refused', code: 'INELIGIBLE_PLAN' });
  });

  it('PA-K-02: refuses exhausted personal paid balance with INSUFFICIENT_CREDITS even when bonus/off-peak pools have large balances, and refuses unpriced models with UNKNOWN_PRICE_BLOCKED', async () => {
    const { service } = makeMockMcpService({
      onInvoke(toolName) {
        if (toolName === 'who_am_i') {
          return { ok: true, isError: false, text: '', parsed: { workspace_type: 'personal' } };
        }
        if (toolName === 'query_membership_and_credits') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              membership_tier: 'pro',
              pools: [
                { type: 'personal_paid', balance: 10 },
                { type: 'bonus', balance: 999 },
                { type: 'off_peak', balance: 500 },
              ],
              pricing: {
                'kling-v2-master': { '5s': 35 },
              },
            },
          };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });

    const adapter = createKlingPersonalAdapter({ mcpService: service });

    // 1. Unsupported model
    expect(
      await adapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'video',
        modelId: 'nonexistent-kling-model',
        prompt: 'hello',
      }),
    ).toMatchObject({ status: 'unsupported', capability: 'media-kind' });

    // 2. Exhausted paid credits (10 paid < 35 required; 999 bonus + 500 off_peak MUST be ignored!)
    expect(
      await adapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'video',
        modelId: 'kling-v2-master',
        prompt: 'hello',
        durationSeconds: 5,
      }),
    ).toMatchObject({ status: 'refused', code: 'INSUFFICIENT_CREDITS' });

    // 3. Unknown pricing for requested duration (10s not in pricing table) -> UNKNOWN_PRICE_BLOCKED
    expect(
      await adapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'video',
        modelId: 'kling-v2-master',
        prompt: 'hello',
        durationSeconds: 10,
      }),
    ).toMatchObject({ status: 'refused', code: 'UNKNOWN_PRICE_BLOCKED' });

    // 4. Unknown pricing for unpriced model (kolors-v2 has no pricing entry & no estimate tool) -> UNKNOWN_PRICE_BLOCKED
    expect(
      await adapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'image',
        modelId: 'kolors-v2',
        prompt: 'hello',
      }),
    ).toMatchObject({ status: 'refused', code: 'UNKNOWN_PRICE_BLOCKED' });
  });

  it('PA-K-02: handles disconnected session, revoked account, stale connection generation, and bound-account creditClass=ineligible', async () => {
    // 1. Disconnected
    const { service: discSvc } = makeMockMcpService({ account: undefined });
    const discAdapter = createKlingPersonalAdapter({ mcpService: discSvc });
    expect(
      await discAdapter.discover({ accountRefId: 'pa_kling_testacct01', connectionGeneration: 1 }),
    ).toMatchObject({ status: 'refused', code: 'AUTH_REQUIRED' });

    // 2. Revoked account
    const { service: revSvc } = makeMockMcpService({
      account: {
        accountRefId: 'pa_kling_testacct01',
        providerId: 'kling',
        issuer: 'https://kling.ai/auth',
        subject: 'u',
        workspaceId: 'w',
        workspaceLabel: 'Kling',
        connectionGeneration: 1,
        creditClass: 'personal-paid',
        discoveredTools: [],
        status: 'reauth-required',
      },
    });
    const revAdapter = createKlingPersonalAdapter({ mcpService: revSvc });
    expect(
      await revAdapter.discover({ accountRefId: 'pa_kling_testacct01', connectionGeneration: 1 }),
    ).toMatchObject({ status: 'refused', code: 'ACCOUNT_REVOKED' });

    // 3. Stale connection generation
    const { service: staleSvc } = makeMockMcpService();
    const staleAdapter = createKlingPersonalAdapter({ mcpService: staleSvc });
    expect(
      await staleAdapter.discover({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 42,
      }),
    ).toMatchObject({ status: 'refused', code: 'STALE_CONNECTION_GENERATION' });

    // 4. Bound account already classified as ineligible
    const { service: ineligSvc } = makeMockMcpService({
      account: {
        accountRefId: 'pa_kling_testacct01',
        providerId: 'kling',
        issuer: 'https://kling.ai/auth',
        subject: 'u',
        workspaceId: 'w',
        workspaceLabel: 'Kling Team',
        connectionGeneration: 1,
        creditClass: 'ineligible',
        discoveredTools: [],
        status: 'connected',
      },
    });
    const ineligAdapter = createKlingPersonalAdapter({ mcpService: ineligSvc });
    expect(
      await ineligAdapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'image',
        modelId: 'kling-v2',
        prompt: 'test',
      }),
    ).toMatchObject({ status: 'refused', code: 'INELIGIBLE_PLAN' });
  });

  it('PA-K-02: handles schema drift, uncertain submit (strictly zero retries), truthful unsupported cancel (never invokes logout), expired results, stale generation downloads, unpinned download hosts, and zero token leakage', async () => {
    let currentGen = 1;
    let pollMode:
      'mystery' | 'no-url' | 'unpinned-host' | 'valid-expired-http' | 'valid-gen-check' = 'mystery';

    const { service, invokeSpy, downloadSpy } = makeMockMcpService({
      getAccount: (refId) =>
        refId === 'pa_kling_testacct01'
          ? {
              accountRefId: 'pa_kling_testacct01',
              providerId: 'kling',
              issuer: 'https://kling.ai/auth',
              subject: 'u1',
              workspaceId: 'ws1',
              workspaceLabel: 'Kling Personal',
              connectionGeneration: currentGen,
              creditClass: 'personal-paid',
              discoveredTools: DEFAULT_KLING_TOOLS.map((t) => t.name),
              status: 'connected',
            }
          : undefined,
      onInvoke(toolName) {
        if (toolName === 'text_to_video') {
          return {
            ok: false,
            code: 'NETWORK_OR_TIMEOUT',
            message:
              'Upstream timeout Bearer kling_secret_bearer_XYZ https://kling.ai/internal?access_token=LEAKED_TOKEN',
            uncertain: true,
          };
        }
        if (toolName === 'text_to_image') {
          // Schema drift: succeeds with no task_id / generation_id
          return {
            ok: true,
            isError: false,
            text: '{"unexpected":true}',
            parsed: { unexpected: true },
          };
        }
        if (toolName === 'query_tasks') {
          if (pollMode === 'mystery') {
            return {
              ok: true,
              isError: false,
              text: '',
              parsed: { task_status: 'UNKNOWN_PHASE_99' },
            };
          }
          if (pollMode === 'no-url') {
            return {
              ok: true,
              isError: false,
              text: '',
              parsed: { task_status: 'succeed', task_result: {} },
            };
          }
          if (pollMode === 'unpinned-host') {
            return {
              ok: true,
              isError: false,
              text: '',
              parsed: {
                task_id: 'kl_task_evil',
                task_status: 'succeed',
                task_result: { videos: [{ url: 'https://evil.attacker.com/fake.mp4?sig=123' }] },
              },
            };
          }
          if (pollMode === 'valid-expired-http') {
            return {
              ok: true,
              isError: false,
              text: '',
              parsed: {
                task_id: 'kl_task_exp',
                task_status: 'succeed',
                task_result: { videos: [{ url: 'https://cdn.klingai.com/expired.mp4?sig=OLD' }] },
              },
            };
          }
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              task_id: 'kl_task_gen',
              task_status: 'succeed',
              task_result: {
                videos: [{ url: 'https://cdn.klingai.com/gen1.mp4?sig=GEN1_SECRET' }],
              },
            },
          };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
      onDownload(url) {
        if (url.includes('expired.mp4')) {
          return { ok: false, code: 'EXPIRED_RESULT', message: 'Signed URL expired (HTTP 410).' };
        }
        return {
          ok: true,
          bytes: new Uint8Array([1, 2, 3, 4]),
          contentType: 'video/mp4',
          finalHost: 'cdn.klingai.com',
          elapsedMs: 12,
        };
      },
    });

    const adapter = createKlingPersonalAdapter({ mcpService: service });

    // 1. Missing approvalDigest refuses before any MCP call
    const noApproval = await adapter.submit({
      durableJobId: 'job-no-approval',
      approvalDigest: '',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'test',
    });
    expect(noApproval).toMatchObject({ status: 'refused', code: 'APPROVAL_REQUIRED' });
    expect(invokeSpy).not.toHaveBeenCalled();

    // 2. Uncertain submit — MUST NOT retry (exactly 1 invoke) and MUST redact leaked tokens/URLs!
    const uncertain = await adapter.submit({
      durableJobId: 'job-kl-uncertain',
      approvalDigest: 'd'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'test',
    });
    expect(uncertain).toMatchObject({
      status: 'failed',
      code: 'NETWORK_OR_TIMEOUT',
      retryable: false,
    });
    expect(invokeSpy).toHaveBeenCalledTimes(1);
    const uncertainStr = JSON.stringify(uncertain);
    expect(uncertainStr).not.toContain('kling_secret_bearer_XYZ');
    expect(uncertainStr).not.toContain('LEAKED_TOKEN');
    expect(uncertainStr).not.toContain('https://kling.ai/internal');

    // 3. Schema drift on submit (missing task_id)
    const driftSub = await adapter.submit({
      durableJobId: 'job-kl-drift-sub',
      approvalDigest: 'e'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'image',
      modelId: 'kling-v2',
      prompt: 'test',
    });
    expect(driftSub).toMatchObject({ status: 'failed', code: 'SCHEMA_DRIFT', retryable: false });

    // 4. Schema drift on poll (unrecognized state & succeed with no URL)
    pollMode = 'mystery';
    expect(
      await adapter.poll({
        durableJobId: 'job-kl-drift-poll',
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        providerTaskRef: 'kl_task_1',
      }),
    ).toMatchObject({ status: 'failed', code: 'SCHEMA_DRIFT', retryable: false });

    pollMode = 'no-url';
    expect(
      await adapter.poll({
        durableJobId: 'job-kl-drift-nourl',
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        providerTaskRef: 'kl_task_1',
      }),
    ).toMatchObject({ status: 'failed', code: 'SCHEMA_DRIFT', retryable: false });

    // 5. Truthful unsupported cancel (MUST NOT invoke any MCP tool such as `logout`!)
    const callsBeforeCancel = invokeSpy.mock.calls.length;
    const cancelRes = await adapter.cancel({
      durableJobId: 'job-kl-cancel',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'kl_task_1',
    });
    expect(cancelRes).toMatchObject({
      status: 'unsupported',
      capability: 'supportsRemoteCancel',
    });
    if (cancelRes.status === 'unsupported') {
      expect(cancelRes.reason).toMatch(/remote.*cancel/iu);
    }
    expect(invokeSpy.mock.calls.length).toBe(callsBeforeCancel);

    // 6. Unpinned download host is rejected BEFORE fetchAuthorizedDownload is called!
    pollMode = 'unpinned-host';
    const evilPoll = await adapter.poll({
      durableJobId: 'job-kl-evil',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'kl_task_evil',
    });
    expect(evilPoll.status).toBe('succeeded');
    if (evilPoll.status === 'succeeded') {
      const evilDl = await adapter.download({
        durableJobId: 'job-kl-evil',
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        resultRef: evilPoll.data.resultRefs![0]!,
        mediaKind: 'video',
      });
      expect(evilDl).toMatchObject({
        status: 'failed',
        code: 'RESPONSE_INVALID',
        retryable: false,
      });
      expect(downloadSpy).not.toHaveBeenCalled();
    }

    // 7. Expired result (missing handle AND HTTP 410 EXPIRED_RESULT)
    expect(
      await adapter.download({
        durableJobId: 'job-kl-missing',
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        resultRef: 'kl_res_nonexistent',
        mediaKind: 'video',
      }),
    ).toMatchObject({ status: 'failed', code: 'EXPIRED_RESULT', retryable: false });

    pollMode = 'valid-expired-http';
    const expPoll = await adapter.poll({
      durableJobId: 'job-kl-exp',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'kl_task_exp',
    });
    expect(expPoll.status).toBe('succeeded');
    if (expPoll.status === 'succeeded') {
      const expDl = await adapter.download({
        durableJobId: 'job-kl-exp',
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        resultRef: expPoll.data.resultRefs![0]!,
        mediaKind: 'video',
      });
      expect(expDl).toMatchObject({ status: 'failed', code: 'EXPIRED_RESULT', retryable: false });
    }

    // 8. Stale connection generation prevents reusing a gen-1 `kl_res_*` handle after reconnect to gen-2!
    pollMode = 'valid-gen-check';
    const gen1Poll = await adapter.poll({
      durableJobId: 'job-kl-gen',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'kl_task_gen',
    });
    expect(gen1Poll.status).toBe('succeeded');
    if (gen1Poll.status === 'succeeded') {
      const gen1Ref = gen1Poll.data.resultRefs![0]!;
      currentGen = 2;

      // Calling with old generation 1 -> STALE_CONNECTION_GENERATION
      expect(
        await adapter.download({
          durableJobId: 'job-kl-gen',
          accountRefId: 'pa_kling_testacct01',
          connectionGeneration: 1,
          resultRef: gen1Ref,
          mediaKind: 'video',
        }),
      ).toMatchObject({ status: 'refused', code: 'STALE_CONNECTION_GENERATION' });

      // Calling with new generation 2 against gen-1 handle -> ACCOUNT_MISMATCH
      expect(
        await adapter.download({
          durableJobId: 'job-kl-gen',
          accountRefId: 'pa_kling_testacct01',
          connectionGeneration: 2,
          resultRef: gen1Ref,
          mediaKind: 'video',
        }),
      ).toMatchObject({ status: 'refused', code: 'ACCOUNT_MISMATCH' });
    }
  });

  it('PA-K-02: enforces expired quote refusal, media-kind mismatch, missing conditioning tool, missing query_tasks, rate-limited non-retryable submit, subdomain-spoof/HTTP host blocking, and file_upload failure gating', async () => {
    let clockMs = 1_750_000_000_000;
    let failUpload = false;
    let pollUrl = 'https://kling.ai.evil.com/spoof.mp4?sig=BAD';

    const { service, invokeSpy, downloadSpy } = makeMockMcpService({
      tools: [...DEFAULT_KLING_TOOLS.filter((t) => t.name !== 'image_to_image')],
      onInvoke(toolName) {
        if (toolName === 'who_am_i') {
          return { ok: true, isError: false, text: '', parsed: { workspace_type: 'personal' } };
        }
        if (toolName === 'query_membership_and_credits') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              membership_tier: 'pro',
              paid_credits: 500,
              pricing: {
                'kling-v2': { text_to_image: 4 },
                'kling-v2-master': { '5s': 35, image_to_video: 40 },
              },
            },
          };
        }
        if (toolName === 'file_upload') {
          if (failUpload) {
            return {
              ok: true,
              isError: true,
              text: 'content moderation rejected uploaded frame',
              parsed: {},
            };
          }
          return { ok: true, isError: false, text: '', parsed: { file_id: 'up_1' } };
        }
        if (toolName === 'text_to_video') {
          return {
            ok: false,
            code: 'RATE_LIMITED',
            message: 'HTTP 429 QPS limit exceeded',
            statusCode: 429,
          };
        }
        if (toolName === 'query_tasks') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              task_id: 'kl_spoof_1',
              task_status: 'succeed',
              task_result: { videos: [{ url: pollUrl }] },
            },
          };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });

    const adapter = createKlingPersonalAdapter({ mcpService: service, now: () => clockMs });

    // 1. Media-kind mismatch (image model requested for video)
    expect(
      await adapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'video',
        modelId: 'kling-v2',
        prompt: 'mismatch',
      }),
    ).toMatchObject({ status: 'unsupported', capability: 'media-kind' });

    // 2. Missing image_to_image conditioning tool -> unsupported
    expect(
      await adapter.quote({
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        mediaKind: 'image',
        modelId: 'kling-v2',
        prompt: 'edit image',
        referenceAssetRefs: ['ref_1'],
      }),
    ).toMatchObject({ status: 'unsupported', capability: 'supportsImageConditioning' });

    // 3. Expired quote cannot be submitted
    const q = await adapter.quote({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'valid video',
      durationSeconds: 5,
    });
    expect(q.status).toBe('succeeded');
    if (q.status === 'succeeded' && q.data.known) {
      clockMs += 6 * 60_000; // past 5-minute TTL
      expect(
        await adapter.submit({
          durableJobId: 'job-expired-q',
          approvalDigest: 'f'.repeat(64),
          accountRefId: 'pa_kling_testacct01',
          connectionGeneration: 1,
          mediaKind: 'video',
          modelId: 'kling-v2-master',
          prompt: 'valid video',
          durationSeconds: 5,
          quoteId: q.data.quoteId,
        }),
      ).toMatchObject({ status: 'refused', code: 'UNKNOWN_PRICE_BLOCKED' });
    }

    // 4. Rate-limited submit MUST have retryable: false (never auto-retry chargeable submit)
    const rlSub = await adapter.submit({
      durableJobId: 'job-kl-rl',
      approvalDigest: 'f'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'rate limited test',
    });
    expect(rlSub).toMatchObject({ status: 'failed', code: 'RATE_LIMITED', retryable: false });

    // 5. file_upload policy refusal blocks billable image_to_video call completely
    failUpload = true;
    const callsBeforeUploadFail = invokeSpy.mock.calls.length;
    const uploadFailSub = await adapter.submit({
      durableJobId: 'job-kl-upload-fail',
      approvalDigest: 'f'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'kling-v2-master',
      prompt: 'animate image',
      referenceAssetRefs: ['ref_bad'],
    });
    expect(uploadFailSub).toMatchObject({ status: 'refused', code: 'POLICY_REFUSED' });
    const toolsCalledAfter = invokeSpy.mock.calls.slice(callsBeforeUploadFail).map((c) => c[3]);
    expect(toolsCalledAfter).toEqual(['file_upload']);

    // 6. Subdomain spoof (`kling.ai.evil.com`) and non-HTTPS (`http://kling.ai/...`) rejected before download
    for (const badUrl of [
      'https://kling.ai.evil.com/spoof.mp4?sig=BAD',
      'http://kling.ai/insecure.mp4',
    ]) {
      pollUrl = badUrl;
      const p = await adapter.poll({
        durableJobId: 'job-kl-spoof',
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        providerTaskRef: 'kl_spoof_1',
      });
      expect(p.status).toBe('succeeded');
      if (p.status === 'succeeded') {
        const dl = await adapter.download({
          durableJobId: 'job-kl-spoof',
          accountRefId: 'pa_kling_testacct01',
          connectionGeneration: 1,
          resultRef: p.data.resultRefs![0]!,
          mediaKind: 'video',
        });
        expect(dl, badUrl).toMatchObject({
          status: 'failed',
          code: 'RESPONSE_INVALID',
          retryable: false,
        });
      }
    }
    expect(downloadSpy).not.toHaveBeenCalled();

    // 7. Missing `query_tasks` tool fails closed with SCHEMA_DRIFT
    const { service: noPollSvc } = makeMockMcpService({
      tools: DEFAULT_KLING_TOOLS.filter((t) => t.name !== 'query_tasks'),
    });
    const noPollAdapter = createKlingPersonalAdapter({ mcpService: noPollSvc });
    expect(
      await noPollAdapter.poll({
        durableJobId: 'job-kl-nopoll',
        accountRefId: 'pa_kling_testacct01',
        connectionGeneration: 1,
        providerTaskRef: 'kl_task_1',
      }),
    ).toMatchObject({ status: 'failed', code: 'SCHEMA_DRIFT', retryable: false });
  });

  it('supports real Kling MCP 1.3.6 who_am_i.availableModels + NORMAL availableRemainCredits + QUEUING flow', async () => {
    const liveTools: readonly DiscoveredMcpTool[] = [
      { name: 'who_am_i', description: 'User & availableModels' },
      { name: 'query_membership_and_credits', description: 'Credits' },
      {
        name: 'text_to_image',
        description: 'Generate image',
        inputSchema: {
          type: 'object',
          properties: { model: { type: 'string' }, arguments: { type: 'array' } },
        },
      },
      {
        name: 'text_to_video',
        description: 'Generate video',
        inputSchema: {
          type: 'object',
          properties: { model: { type: 'string' }, arguments: { type: 'array' } },
        },
      },
      {
        name: 'query_tasks',
        description: 'Query tasks',
        inputSchema: { type: 'object', properties: { generationId: { type: 'string' } } },
      },
    ];
    const { service } = makeMockMcpService({
      tools: liveTools,
      onInvoke(toolName) {
        if (toolName === 'who_am_i') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              user: { userId: 86521925 },
              mcpVersion: '1.3.6',
              availableModels: {
                text_to_image: {
                  defaultModel: 'kling-image-v4_0',
                  models: [
                    {
                      model: 'kling-image-v4_0',
                      alias: 'Kling Image 4.0',
                      arguments: [{ name: 'aspect_ratio', allowedValues: ['16:9', '1:1'] }],
                    },
                  ],
                },
                text_to_video: {
                  defaultModel: 'kling-video-v4_5_preview',
                  models: [
                    {
                      model: 'kling-video-v4_5_preview',
                      alias: 'Kling Video 4.5 Preview',
                      arguments: [{ name: 'duration', allowedValues: ['5', '10'] }],
                    },
                  ],
                },
              },
            },
          };
        }
        if (toolName === 'query_membership_and_credits') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              userId: 86521925,
              membershipType: 'NORMAL',
              membershipTypeDescription: 'NORMAL',
              availableRemainCredits: 66,
            },
          };
        }
        if (toolName === 'text_to_image') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              generationId: 'gen_live_123456',
              status: 'QUEUING',
              model: 'kling-image-v4_0',
              creditsConsumed: 4,
            },
          };
        }
        if (toolName === 'query_tasks') {
          return {
            ok: true,
            isError: false,
            text: '',
            parsed: {
              generationId: 'gen_live_123456',
              status: 'COMPLETED',
              works: [
                {
                  status: 'COMPLETED',
                  contentType: 'image',
                  url: 'https://s15-kling.klingai.com/out.png?sig=abc',
                },
              ],
            },
          };
        }
        return { ok: true, isError: false, text: '{}', parsed: {} };
      },
    });

    const adapter = createKlingPersonalAdapter({
      mcpService: service,
      now: () => 1_700_000_000_000,
    });
    const disc = await adapter.discover({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
    });
    expect(disc.status).toBe('succeeded');
    if (disc.status !== 'succeeded') return;
    expect(disc.data.eligibleBalanceKnown).toBe(true);
    expect(disc.data.eligibleBalanceUnits).toBe(66);
    expect(disc.data.models.map((m) => m.modelId)).toEqual([
      'kling-image-v4_0',
      'kling-video-v4_5_preview',
    ]);

    const quote = await adapter.quote({
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'image',
      modelId: 'kling-image-v4_0',
      prompt: 'Obsidian studio cube',
    });
    expect(quote.status).toBe('succeeded');
    if (quote.status !== 'succeeded' || !quote.data.known) return;
    expect(quote.data.estimatedCredits).toBe(4);

    const sub = await adapter.submit({
      durableJobId: 'job-kl-live-1',
      approvalDigest: 'd'.repeat(64),
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      mediaKind: 'image',
      modelId: 'kling-image-v4_0',
      prompt: 'Obsidian studio cube',
      quoteId: quote.data.quoteId,
    });
    expect(sub.status).toBe('succeeded');
    if (sub.status !== 'succeeded') return;
    expect(sub.data.providerTaskRef).toBe('gen_live_123456');

    const poll = await adapter.poll({
      durableJobId: 'job-kl-live-1',
      accountRefId: 'pa_kling_testacct01',
      connectionGeneration: 1,
      providerTaskRef: 'gen_live_123456',
    });
    expect(poll.status).toBe('succeeded');
    if (poll.status !== 'succeeded') return;
    expect(poll.data.remoteState).toBe('succeeded');
    expect(poll.data.resultRefs?.length).toBe(1);
  });
});
