import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPersonalGenerationOrchestrator } from './personal-generation-orchestrator.js';
import type { PersonalMcpGenerationAdapter } from './personal-mcp-adapter-types.js';
import type {
  BoundPersonalAccountRecord,
  PersonalMcpProviderId,
  PersonalMcpService,
} from './personal-mcp-service.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createMemorySettingsDb(rootDir: string) {
  const settings = new Map<string, string>();
  return {
    getSetting: (k: string) => settings.get(k),
    setSetting: (k: string, v: string) => {
      settings.set(k, v);
    },
    getAssetLibraryDirectories: () => [rootDir],
    settings,
  };
}

function makeAdapter(
  providerId: PersonalMcpProviderId,
  overrides?: Partial<PersonalMcpGenerationAdapter>,
): PersonalMcpGenerationAdapter {
  let pollCalls = 0;
  return {
    providerId,
    capabilities: {
      mediaKinds: ['image', 'video'],
      supportsOAuth: true,
      supportsRefresh: true,
      supportsDisconnectRevoke: true,
      supportsMultiAccount: true,
      supportsCreditQuote: true,
      supportsRemoteCancel: providerId === 'runway',
      supportsDownloadRetry: true,
      supportsImageConditioning: true,
      supportsIdempotencyKey: false,
      supportsLegacyRouteFallback: false,
    },
    allowedDownloadHosts: ['cdn.example.com'],
    discover: vi.fn(async ({ accountRefId, connectionGeneration }) => ({
      status: 'succeeded' as const,
      data: {
        providerId,
        accountRefId,
        connectionGeneration,
        discoveredAt: '2026-12-17T00:00:00.000Z',
        models: [
          {
            modelId: providerId === 'runway' ? 'gen4_turbo' : 'kling-v2-1',
            displayName: providerId === 'runway' ? 'Gen-4 Turbo' : 'Kling 2.1',
            mediaKind: 'video' as const,
            supportsImageConditioning: true,
            pricingSource: 'provider-quote' as const,
          },
        ],
        eligibleBalanceKnown: true,
        eligibleBalanceUnits: 100,
        balanceUnitLabel: 'credits',
      },
    })),
    quote: vi.fn(async (req) => ({
      status: 'succeeded' as const,
      data: {
        known: true as const,
        quoteId: `q_${providerId}_1`,
        accountRefId: req.accountRefId,
        connectionGeneration: req.connectionGeneration,
        estimatedCredits: 10,
        upperBoundCredits: 10,
        unitLabel: 'credits',
        quotedAt: '2026-12-17T00:00:00.000Z',
        blocksCharge: false as const,
      },
    })),
    submit: vi.fn(async (req) => ({
      status: 'succeeded' as const,
      data: {
        durableJobId: req.durableJobId,
        accountRefId: req.accountRefId,
        connectionGeneration: req.connectionGeneration,
        providerTaskRef: `${providerId}_task_001`,
        acceptedAt: '2026-12-17T00:00:01.000Z',
        remoteState: 'queued' as const,
      },
    })),
    poll: vi.fn(async (req) => {
      pollCalls += 1;
      if (pollCalls === 1) {
        return {
          status: 'succeeded' as const,
          data: {
            durableJobId: req.durableJobId,
            providerTaskRef: req.providerTaskRef,
            remoteState: 'running' as const,
            progressPercent: 50,
          },
        };
      }
      return {
        status: 'succeeded' as const,
        data: {
          durableJobId: req.durableJobId,
          providerTaskRef: req.providerTaskRef,
          remoteState: 'succeeded' as const,
          progressPercent: 100,
          outputCount: 1,
          resultRefs: [`${providerId}_res_1`],
        },
      };
    }),
    cancel: vi.fn(async (req) =>
      providerId === 'runway'
        ? {
            status: 'succeeded' as const,
            data: {
              durableJobId: req.durableJobId,
              providerTaskRef: req.providerTaskRef,
              disposition: 'remote-cancel-requested' as const,
              creditNote: 'Requested cancel.',
            },
          }
        : {
            status: 'unsupported' as const,
            capability: 'supportsRemoteCancel' as const,
            reason: 'Kling does not support remote cancel.',
          },
    ),
    download: vi.fn(async (req) => ({
      status: 'succeeded' as const,
      data: {
        resultRef: req.resultRef,
        mediaKind: req.mediaKind,
        bytes: new Uint8Array([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
        ]),
        contentType: 'video/mp4',
        finalHost: 'cdn.example.com',
        elapsedMs: 12,
        sha256: 'a'.repeat(64),
        suggestedExtension: '.mp4',
      },
    })),
    ...overrides,
  };
}

function makeMcp(): PersonalMcpService {
  const accounts: Partial<Record<PersonalMcpProviderId, BoundPersonalAccountRecord>> = {
    runway: {
      accountRefId: 'pa_runway_acct1',
      providerId: 'runway',
      issuer: 'https://mcp.runwayml.com',
      subject: 'user-r',
      workspaceId: 'ws-r',
      workspaceLabel: 'Runway Personal',
      connectionGeneration: 1,
      creditClass: 'personal-paid',
      discoveredTools: ['list_models', 'estimate_cost', 'generate_video', 'get_task'],
      creditSummary: '632 credits available',
      status: 'connected',
    },
    kling: {
      accountRefId: 'pa_kling_acct1',
      providerId: 'kling',
      issuer: 'https://kling.ai/auth',
      subject: 'user-k',
      workspaceId: 'ws-k',
      workspaceLabel: 'Kling Personal',
      connectionGeneration: 1,
      creditClass: 'personal-paid',
      discoveredTools: ['text_to_video', 'query_tasks', 'query_membership_and_credits'],
      creditSummary: '66.0 credits available',
      status: 'connected',
    },
  };
  return {
    getBoundAccount: vi.fn((providerId: PersonalMcpProviderId) => accounts[providerId]),
  } as unknown as PersonalMcpService;
}

describe('PersonalGenerationOrchestrator (PA-Q / PA-V)', () => {
  it('completes quote -> approval -> single submit -> poll -> verified download -> automatic Library import -> restart persistence with duplicate-approval protection', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-'));
    tempDirs.push(rootDir);
    const db = createMemorySettingsDb(rootDir);
    const runway = makeAdapter('runway');
    const kling = makeAdapter('kling');

    const orch = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: { runway, kling },
      probeMedia: vi.fn(async () => ({
        ok: true as const,
        width: 1280,
        height: 720,
        durationSec: 5,
      })),
      defaultLibraryRoot: () => rootDir,
      pollIntervalMsOverride: 1,
    });

    const quoted = await orch.quote({
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'runway',
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'Studio light sweep',
      durationSeconds: 5,
    });
    expect(quoted.quote.known).toBe(true);

    // Tampered prompt after approval MUST fail closed!
    await expect(
      orch.submitApproved({
        durableJobId: quoted.durableJobId,
        projectId: 'proj-1',
        approvedRootId: rootDir,
        providerId: 'runway',
        accountRefId: quoted.accountRefId,
        connectionGeneration: quoted.connectionGeneration,
        modelId: quoted.modelId,
        mediaKind: quoted.mediaKind,
        prompt: 'TAMPERED PROMPT',
        durationSeconds: 5,
        quoteId: quoted.quote.known ? quoted.quote.quoteId : undefined,
        estimatedCredits: quoted.quote.known ? quoted.quote.estimatedCredits : undefined,
        blocksCharge: false,
        approvalDigest: quoted.approvalDigest,
      }),
    ).rejects.toThrow(/Approval digest mismatch/i);

    const finished = await orch.submitApproved(
      {
        durableJobId: quoted.durableJobId,
        projectId: 'proj-1',
        approvedRootId: rootDir,
        providerId: 'runway',
        accountRefId: quoted.accountRefId,
        connectionGeneration: quoted.connectionGeneration,
        modelId: quoted.modelId,
        mediaKind: quoted.mediaKind,
        prompt: quoted.prompt,
        durationSeconds: 5,
        quoteId: quoted.quote.known ? quoted.quote.quoteId : undefined,
        estimatedCredits: quoted.quote.known ? quoted.quote.estimatedCredits : undefined,
        blocksCharge: false,
        approvalDigest: quoted.approvalDigest,
      },
      { awaitCompletion: true },
    );

    expect(finished.phase).toBe('completed');
    expect(finished.importedOutputs).toHaveLength(1);
    expect(finished.importedOutputs[0]?.width).toBe(1280);
    expect(finished.importedOutputs[0]?.durationSec).toBe(5);
    const stat = await fs.stat(finished.importedOutputs[0]!.localPath);
    expect(stat.size).toBeGreaterThan(0);

    // Duplicate approval callback MUST NOT resubmit or double-import!
    const dup = await orch.submitApproved({
      durableJobId: quoted.durableJobId,
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'runway',
      accountRefId: quoted.accountRefId,
      connectionGeneration: quoted.connectionGeneration,
      modelId: quoted.modelId,
      mediaKind: quoted.mediaKind,
      prompt: quoted.prompt,
      durationSeconds: 5,
      quoteId: quoted.quote.known ? quoted.quote.quoteId : undefined,
      estimatedCredits: quoted.quote.known ? quoted.quote.estimatedCredits : undefined,
      blocksCharge: false,
      approvalDigest: quoted.approvalDigest,
    });
    expect(dup.durableJobId).toBe(finished.durableJobId);
    expect(runway.submit).toHaveBeenCalledTimes(1);

    // Survives restart intact with exact imported output provenance!
    const restarted = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: { runway, kling },
      probeMedia: vi.fn(async () => ({ ok: true as const })),
      defaultLibraryRoot: () => rootDir,
    });
    expect(restarted.getJob(finished.durableJobId)?.importedOutputs).toHaveLength(1);
    expect(restarted.getJob(finished.durableJobId)?.phase).toBe('completed');
  });

  it('fences uncertain-send without blind retry and separates Kling unsupported remote-cancel from local stop-tracking', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-fail-'));
    tempDirs.push(rootDir);
    const db = createMemorySettingsDb(rootDir);
    const runway = makeAdapter('runway', {
      submit: vi.fn(async () => ({
        status: 'failed' as const,
        code: 'NETWORK_OR_TIMEOUT' as const,
        message: 'Connection reset during submit.',
        retryable: false,
      })),
    });
    const kling = makeAdapter('kling');

    const orch = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: { runway, kling },
      probeMedia: vi.fn(async () => ({ ok: true as const })),
      defaultLibraryRoot: () => rootDir,
      pollIntervalMsOverride: 1000,
    });

    const rq = await orch.quote({
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'runway',
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'Uncertain submit test',
    });
    const uncertain = await orch.submitApproved({
      durableJobId: rq.durableJobId,
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'runway',
      accountRefId: rq.accountRefId,
      connectionGeneration: rq.connectionGeneration,
      modelId: rq.modelId,
      mediaKind: rq.mediaKind,
      prompt: rq.prompt,
      quoteId: rq.quote.known ? rq.quote.quoteId : undefined,
      estimatedCredits: rq.quote.known ? rq.quote.estimatedCredits : undefined,
      blocksCharge: false,
      approvalDigest: rq.approvalDigest,
    });
    expect(uncertain.phase).toBe('uncertain-send');

    // Reconcile MUST NOT auto-resubmit an uncertain-send job!
    const reconciled = await orch.reconcileJob(uncertain.durableJobId);
    expect(reconciled.phase).toBe('uncertain-send');
    expect(runway.submit).toHaveBeenCalledTimes(1);

    // Kling unsupported remote cancel transitions cleanly to stop-tracking
    const kq = await orch.quote({
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'kling',
      modelId: 'kling-v2-1',
      mediaKind: 'video',
      prompt: 'Kling stop tracking test',
    });
    const kJob = await orch.submitApproved({
      durableJobId: kq.durableJobId,
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'kling',
      accountRefId: kq.accountRefId,
      connectionGeneration: kq.connectionGeneration,
      modelId: kq.modelId,
      mediaKind: kq.mediaKind,
      prompt: kq.prompt,
      quoteId: kq.quote.known ? kq.quote.quoteId : undefined,
      estimatedCredits: kq.quote.known ? kq.quote.estimatedCredits : undefined,
      blocksCharge: false,
      approvalDigest: kq.approvalDigest,
    });
    const stopped = await orch.cancelOrStop(kJob.durableJobId, 'cancel');
    expect(stopped.lifecycle.cancellationState).toBe('stop-tracking');
    expect(stopped.lifecycle.impliesRefund).toBe(false);
  });

  it('runs 0-credit local WanGP jobs without OAuth, bypasses paid-credit block, coordinates GPU handoff restore once, and imports via probeMedia', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-wgp-'));
    tempDirs.push(rootDir);
    const db = createMemorySettingsDb(rootDir);
    const runway = makeAdapter('runway');
    const kling = makeAdapter('kling');
    const wangp = makeAdapter('wangp', {
      quote: vi.fn(async (req) => ({
        status: 'succeeded' as const,
        data: {
          known: true as const,
          quoteId: 'q_wangp_local',
          accountRefId: req.accountRefId,
          connectionGeneration: req.connectionGeneration,
          estimatedCredits: 0,
          upperBoundCredits: 0,
          unitLabel: 'local GPU (0 credits)',
          quotedAt: '2026-12-28T00:00:00.000Z',
          blocksCharge: false as const,
          pricingSource: 'free-local' as const,
        },
      })),
    });

    const events: string[] = [];
    const restoreFn = vi.fn(async () => {
      events.push('gpu-restore');
    });
    const prepareFn = vi.fn(async () => {
      events.push('gpu-prepare');
      return restoreFn;
    });

    const origSubmit = wangp.submit;
    const wrappedWangp: PersonalMcpGenerationAdapter = {
      ...wangp,
      submit: vi.fn(async (req) => {
        events.push('wangp-submit');
        return origSubmit(req);
      }),
    };

    const probeMedia = vi.fn(async () => ({
      ok: true as const,
      width: 720,
      height: 1280,
      durationSec: 4,
    }));

    const orch = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: { runway, kling, wangp: wrappedWangp },
      probeMedia,
      localGpuHandoff: { prepareForVisualGeneration: prepareFn },
      defaultLibraryRoot: () => rootDir,
      pollIntervalMsOverride: 1,
    });

    const quoted = await orch.quote({
      projectId: 'proj-local',
      approvedRootId: rootDir,
      providerId: 'wangp',
      modelId: 'wan22_i2v_14b',
      mediaKind: 'video',
      prompt: 'Rain on neon glass',
      aspectRatio: '9:16',
      seed: 7,
      startImageRef: 'opaque_start_ref_1',
    });
    expect(quoted.accountRefId).toBe('local_wangp');
    expect(quoted.quote.known && quoted.quote.estimatedCredits).toBe(0);

    const finished = await orch.submitApproved(
      {
        durableJobId: quoted.durableJobId,
        projectId: 'proj-local',
        approvedRootId: rootDir,
        providerId: 'wangp',
        accountRefId: quoted.accountRefId,
        connectionGeneration: quoted.connectionGeneration,
        modelId: quoted.modelId,
        mediaKind: quoted.mediaKind,
        prompt: quoted.prompt,
        aspectRatio: quoted.aspectRatio,
        seed: quoted.seed,
        startImageRef: quoted.startImageRef,
        quoteId: quoted.quote.known ? quoted.quote.quoteId : undefined,
        estimatedCredits: 0,
        pricingSource: 'free-local',
        blocksCharge: false,
        approvalDigest: quoted.approvalDigest,
      },
      { awaitCompletion: true },
    );

    expect(finished.phase).toBe('completed');
    expect(finished.unitLabel).toBe('local GPU (0 credits)');
    expect(finished.importedOutputs).toHaveLength(1);
    expect(probeMedia).toHaveBeenCalledTimes(1);
    expect(prepareFn).toHaveBeenCalledTimes(1);
    expect(restoreFn).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['gpu-prepare', 'wangp-submit', 'gpu-restore']);

    // Paid Runway submission with blocksCharge: true MUST still be refused fail-closed!
    await expect(
      orch.submitApproved({
        durableJobId: 'pajob_paid_blocked',
        projectId: 'proj-1',
        approvedRootId: rootDir,
        providerId: 'runway',
        accountRefId: 'pa_runway_acct1',
        connectionGeneration: 1,
        modelId: 'gen4_turbo',
        mediaKind: 'video',
        prompt: 'Paid clip',
        blocksCharge: true,
        approvalDigest: 'a'.repeat(64),
      }),
    ).rejects.toThrow(/blocksCharge|blocks charge/i);
  });

  it('PA-Q fail-closed: rejects unquoted, unknown-price, omitted/spoofed blocksCharge, tampered extended params, and expired quotes for Runway/Kling', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-paq-'));
    tempDirs.push(rootDir);
    const db = createMemorySettingsDb(rootDir);
    let clockMs = Date.parse('2026-12-28T00:00:00.000Z');
    const runway = makeAdapter('runway');
    const kling = makeAdapter('kling', {
      quote: vi.fn(async (req) => ({
        status: 'succeeded' as const,
        data: {
          known: false as const,
          accountRefId: req.accountRefId,
          connectionGeneration: req.connectionGeneration,
          reason: 'Price unavailable',
          blocksCharge: true as const,
        },
      })),
    });

    const orch = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: { runway, kling },
      probeMedia: vi.fn(async () => ({ ok: true as const })),
      defaultLibraryRoot: () => rootDir,
      pollIntervalMsOverride: 1,
      now: () => clockMs,
    });

    const { computeGenerationApprovalDigest } = await import('./durable-job-queue.js');

    // 1. Unquoted Runway submission (even with a valid self-computed digest) MUST be rejected!
    const forgedDigest = computeGenerationApprovalDigest({
      durableJobId: 'pajob_unquoted',
      projectId: 'proj-1',
      approvedRootId: rootDir,
      accountRefId: 'pa_runway_acct1',
      connectionGeneration: 1,
      providerId: 'runway',
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'Forged unquoted call',
      opaqueInputAssetRefs: [],
      quantity: 1,
      quoteId: 'q_fake',
      estimatedCredits: 0,
    });
    await expect(
      orch.submitApproved({
        durableJobId: 'pajob_unquoted',
        projectId: 'proj-1',
        approvedRootId: rootDir,
        providerId: 'runway',
        accountRefId: 'pa_runway_acct1',
        connectionGeneration: 1,
        modelId: 'gen4_turbo',
        mediaKind: 'video',
        prompt: 'Forged unquoted call',
        quoteId: 'q_fake',
        estimatedCredits: 0,
        blocksCharge: false,
        approvalDigest: forgedDigest,
      }),
    ).rejects.toThrow(/missing or expired Main-issued quote/i);

    // 2. Unknown-price Kling quote MUST be rejected even with matching approvalDigest!
    const unknownKling = await orch.quote({
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'kling',
      modelId: 'kling-v2-1',
      mediaKind: 'video',
      prompt: 'Unknown price Kling',
    });
    await expect(
      orch.submitApproved({
        durableJobId: unknownKling.durableJobId,
        projectId: 'proj-1',
        approvedRootId: unknownKling.approvedRootId,
        providerId: 'kling',
        accountRefId: unknownKling.accountRefId,
        connectionGeneration: unknownKling.connectionGeneration,
        modelId: unknownKling.modelId,
        mediaKind: unknownKling.mediaKind,
        prompt: unknownKling.prompt,
        blocksCharge: false,
        approvalDigest: unknownKling.approvalDigest,
      }),
    ).rejects.toThrow(/does not authorize charge/i);

    // 3. Omitted blocksCharge on a valid Runway quote MUST be rejected!
    const rq = await orch.quote({
      projectId: 'proj-1',
      approvedRootId: rootDir,
      providerId: 'runway',
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'Valid quote',
      resolution: '1280x720',
      fps: 24,
      seed: 42,
      steps: 20,
      templateId: 'tpl_a',
      negativePrompt: 'blur',
      loraPreset: 'cinematic:0.5',
    });
    await expect(
      orch.submitApproved({
        durableJobId: rq.durableJobId,
        projectId: 'proj-1',
        approvedRootId: rq.approvedRootId,
        providerId: 'runway',
        accountRefId: rq.accountRefId,
        connectionGeneration: rq.connectionGeneration,
        modelId: rq.modelId,
        mediaKind: rq.mediaKind,
        prompt: rq.prompt,
        resolution: '1280x720',
        fps: 24,
        seed: 42,
        steps: 20,
        templateId: 'tpl_a',
        negativePrompt: 'blur',
        loraPreset: 'cinematic:0.5',
        quoteId: rq.quote.known ? rq.quote.quoteId : undefined,
        estimatedCredits: rq.quote.known ? rq.quote.estimatedCredits : undefined,
        approvalDigest: rq.approvalDigest,
      }),
    ).rejects.toThrow(/blocksCharge=false/i);

    // 4. Tampering with extended params (e.g. seed) MUST fail digest verification!
    await expect(
      orch.submitApproved({
        durableJobId: rq.durableJobId,
        projectId: 'proj-1',
        approvedRootId: rq.approvedRootId,
        providerId: 'runway',
        accountRefId: rq.accountRefId,
        connectionGeneration: rq.connectionGeneration,
        modelId: rq.modelId,
        mediaKind: rq.mediaKind,
        prompt: rq.prompt,
        resolution: '1280x720',
        fps: 24,
        seed: 99,
        steps: 20,
        templateId: 'tpl_a',
        negativePrompt: 'blur',
        loraPreset: 'cinematic:0.5',
        quoteId: rq.quote.known ? rq.quote.quoteId : undefined,
        estimatedCredits: rq.quote.known ? rq.quote.estimatedCredits : undefined,
        blocksCharge: false,
        approvalDigest: rq.approvalDigest,
      }),
    ).rejects.toThrow(/Approval digest mismatch/i);

    // 5. Expired quote (> 15 min) MUST be rejected!
    clockMs += 16 * 60 * 1000;
    await expect(
      orch.submitApproved({
        durableJobId: rq.durableJobId,
        projectId: 'proj-1',
        approvedRootId: rq.approvedRootId,
        providerId: 'runway',
        accountRefId: rq.accountRefId,
        connectionGeneration: rq.connectionGeneration,
        modelId: rq.modelId,
        mediaKind: rq.mediaKind,
        prompt: rq.prompt,
        resolution: '1280x720',
        fps: 24,
        seed: 42,
        steps: 20,
        templateId: 'tpl_a',
        negativePrompt: 'blur',
        loraPreset: 'cinematic:0.5',
        quoteId: rq.quote.known ? rq.quote.quoteId : undefined,
        estimatedCredits: rq.quote.known ? rq.quote.estimatedCredits : undefined,
        blocksCharge: false,
        approvalDigest: rq.approvalDigest,
      }),
    ).rejects.toThrow(/missing or expired Main-issued quote/i);
  });

  it('enforces local-only privacy mode: blocks remote Runway/Kling and LAN WanGP, allows loopback WanGP', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-local-'));
    tempDirs.push(rootDir);
    const db = createMemorySettingsDb(rootDir);
    let wanGpUrl = 'http://192.168.1.50:7866/mcp';
    let allowLan = true;

    const orch = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: {
        runway: makeAdapter('runway'),
        kling: makeAdapter('kling'),
        wangp: makeAdapter('wangp'),
      },
      probeMedia: vi.fn(async () => ({ ok: true as const })),
      defaultLibraryRoot: () => rootDir,
      isLocalOnly: () => true,
      getWanGpEndpoint: () => ({ mcpUrl: wanGpUrl, allowLan }),
    });

    await expect(orch.discover('runway')).rejects.toThrow(/Local-only privacy mode/i);
    await expect(orch.discover('kling')).rejects.toThrow(/Local-only privacy mode/i);
    await expect(orch.discover('wangp')).rejects.toThrow(/loopback WanGP/i);

    wanGpUrl = 'http://127.0.0.1:7866/mcp';
    allowLan = false;
    const snap = await orch.discover('wangp');
    expect(snap.providerId).toBe('wangp');
  });

  it('rejects UNC, arbitrary absolute, and .joyproj approvedRootId values without creating directories', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-root-'));
    const unapprovedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-unapproved-'));
    tempDirs.push(rootDir, unapprovedDir);
    const db = createMemorySettingsDb(rootDir);
    const runway = makeAdapter('runway');

    const orch = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: { runway, kling: makeAdapter('kling') },
      probeMedia: vi.fn(async () => ({ ok: true as const })),
      defaultLibraryRoot: () => rootDir,
    });

    const badRoots = [
      '\\\\attacker\\share\\evil',
      '//attacker/share/evil',
      unapprovedDir,
      path.join(rootDir, 'demo.joyproj'),
    ];
    for (const badRoot of badRoots) {
      await expect(
        orch.quote({
          projectId: 'proj-1',
          approvedRootId: badRoot,
          providerId: 'runway',
          modelId: 'gen4_turbo',
          mediaKind: 'video',
          prompt: 'Should be refused',
        }),
      ).rejects.toThrow(/unapproved generation output root/i);
    }
    expect(runway.quote).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(unapprovedDir, 'generated'))).rejects.toThrow();

    // Omitted or 'default' approvedRootId resolves to defaultLibraryRoot()
    const okQuote = await orch.quote({
      projectId: 'proj-1',
      approvedRootId: 'default',
      providerId: 'runway',
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'Allowed default root',
    });
    expect(okQuote.approvedRootId).toBe(rootDir);
  });

  it('enforces local-only privacy mode inside cancelOrStop before remote cancel calls', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-pa-orch-cancel-local-'));
    tempDirs.push(rootDir);
    const db = createMemorySettingsDb(rootDir);
    let localOnly = false;
    const runway = makeAdapter('runway', {
      poll: vi.fn(async (req) => ({
        status: 'succeeded' as const,
        data: {
          durableJobId: req.durableJobId,
          providerTaskRef: req.providerTaskRef,
          remoteState: 'running' as const,
          progressPercent: 10,
        },
      })),
    });

    const orch = createPersonalGenerationOrchestrator({
      database: db,
      mcpService: makeMcp(),
      adapters: { runway, kling: makeAdapter('kling') },
      probeMedia: vi.fn(async () => ({ ok: true as const })),
      defaultLibraryRoot: () => rootDir,
      isLocalOnly: () => localOnly,
      pollIntervalMsOverride: 5_000,
    });

    const quoted = await orch.quote({
      projectId: 'proj-1',
      providerId: 'runway',
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'Running remote job',
    });
    const job = await orch.submitApproved({
      durableJobId: quoted.durableJobId,
      projectId: 'proj-1',
      approvedRootId: quoted.approvedRootId,
      providerId: 'runway',
      accountRefId: quoted.accountRefId,
      connectionGeneration: quoted.connectionGeneration,
      modelId: quoted.modelId,
      mediaKind: quoted.mediaKind,
      prompt: quoted.prompt,
      quoteId: quoted.quote.known ? quoted.quote.quoteId : undefined,
      estimatedCredits: quoted.quote.known ? quoted.quote.estimatedCredits : undefined,
      blocksCharge: false,
      approvalDigest: quoted.approvalDigest,
    });
    expect(job.providerTaskRef).toBeTruthy();

    localOnly = true;
    await expect(orch.cancelOrStop(job.durableJobId, 'cancel')).rejects.toThrow(
      /Local-only privacy mode/i,
    );
    expect(runway.cancel).not.toHaveBeenCalled();

    // Local stop-tracking remains permitted without contacting the remote provider
    const stopped = await orch.cancelOrStop(job.durableJobId, 'stop-tracking');
    expect(stopped.lifecycle.cancellationState).toBe('stop-tracking');
    expect(runway.cancel).not.toHaveBeenCalled();
  });
});
