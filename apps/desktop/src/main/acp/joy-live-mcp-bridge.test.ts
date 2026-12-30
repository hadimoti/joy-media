import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDesktopSkillCoordinator,
  DesktopSkillSessionError,
  type DesktopBrowserWindowLike,
} from '../agent-skill-session.js';
import { computeGenerationApprovalDigest } from '../providers/generation/durable-job-queue.js';
import type { GenerationCreditQuote } from '../providers/generation/adapter-contract.js';
import {
  evaluatePaQSpendGate,
  isDestructiveTimelineEdit,
  attachDesktopSkillWindowLifecycle,
  buildLiveProjectHeadInspection,
  createLiveProjectHeadRpcExecutor,
  matchesActiveProjectAlias,
  stageLiveMcpFolderAsset,
  startJoyLiveMcpBridge,
  type JoyLiveMcpBridge,
  type LiveEditorRpcAdapter,
  type LiveProjectHeadLike,
} from './joy-live-mcp-bridge.js';
import { validateJoyProjectV1, validateSpikeProject } from '@joy-media/project-schema';
import { parseFolderRecoveryRequest } from '../../store/project-folder-recovery.js';

function createMockWindow() {
  const win = new EventEmitter() as EventEmitter & {
    webContents: EventEmitter;
    destroyed: boolean;
    isDestroyed: () => boolean;
  };
  win.webContents = new EventEmitter();
  win.destroyed = false;
  win.isDestroyed = () => win.destroyed;
  return win as DesktopBrowserWindowLike & typeof win;
}

async function rpcCall(
  bridge: JoyLiveMcpBridge,
  body: Record<string, unknown>,
  tokenOverride?: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(bridge.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(tokenOverride === '' ? {} : { authorization: `Bearer ${tokenOverride ?? bridge.token}` }),
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

function parseToolPayload(rpcJson: Record<string, unknown>): {
  isError: boolean;
  data: Record<string, unknown>;
} {
  const result = rpcJson['result'] as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  return {
    isError: result.isError === true,
    data: JSON.parse(result.content?.[0]?.text ?? '{}') as Record<string, unknown>,
  };
}

describe('JoyLiveMcpBridge (WP-1.1)', () => {
  const bridges: JoyLiveMcpBridge[] = [];

  afterEach(async () => {
    while (bridges.length > 0) {
      await bridges.pop()!.close();
    }
  });

  function createHarness(options?: {
    policy?: 'staged-proposal' | 'auto-apply-reversible';
    approvedDigests?: Set<string>;
    rpcOverrides?: Partial<LiveEditorRpcAdapter>;
  }) {
    const coordinator = createDesktopSkillCoordinator();
    const win = createMockWindow();
    coordinator.bindWindow({
      windowId: 101,
      title: 'JOY Media — Demo Edit',
      projectId: 'proj-live-1',
      workspaceState: 'Writable',
      browserWindow: win,
    });

    const appliedEdits: Array<Record<string, unknown>> = [];
    const submittedGen: Array<Record<string, unknown>> = [];
    const spendBlocked: Array<{ providerId: string; code: string; reason: string }> = [];

    const rpc: LiveEditorRpcAdapter = {
      inspectProject: vi.fn(async () => ({
        projectId: 'proj-live-1',
        revision: 'rev-live-3',
        unsaved: true,
        clipsCount: 4,
      })),
      discoverTargets: vi.fn(async () => ({ projectId: 'proj-live-1', clips: [] })),
      applyEdit: vi.fn(async (args) => {
        appliedEdits.push(args);
        return {
          ok: true,
          projectId: 'proj-live-1',
          revision: `rev-live-${3 + appliedEdits.length}`,
          undoableTransactions: 1,
        };
      }),
      undoEdit: vi.fn(async () => ({ ok: true, revision: 'rev-live-3' })),
      writeHtmlScene: vi.fn(async (args) => ({ ok: true, sceneId: args['sceneId'] ?? 'scene-1' })),
      submitApprovedPersonalGeneration: vi.fn(async (req) => {
        submittedGen.push(req as unknown as Record<string, unknown>);
        return { ok: true, durableJobId: req.durableJobId, phase: 'queued' };
      }),
      ...options?.rpcOverrides,
    };

    return { coordinator, win, rpc, appliedEdits, submittedGen, spendBlocked };
  }

  it('binds on 127.0.0.1 with 256-bit bearer token auth and serves initialize + tools/list', async () => {
    const { coordinator, rpc } = createHarness();
    const bridge = await startJoyLiveMcpBridge({ coordinator, rpc });
    bridges.push(bridge);

    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(bridge.token).toMatch(/^[0-9a-f]{64}$/);

    // Reject missing or wrong bearer token
    const unauth = await rpcCall(bridge, { jsonrpc: '2.0', id: 1, method: 'initialize' }, '');
    expect(unauth.status).toBe(401);
    const wrongToken = await rpcCall(
      bridge,
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      '0'.repeat(64),
    );
    expect(wrongToken.status).toBe(401);

    // Authorized handshake and tool discovery
    const init = await rpcCall(bridge, { jsonrpc: '2.0', id: 2, method: 'initialize' });
    expect(init.status).toBe(200);
    expect((init.json['result'] as Record<string, unknown>)['serverInfo']).toEqual({
      name: 'joy-media-live',
      version: '1.2.5',
    });

    const list = await rpcCall(bridge, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = (
      (list.json['result'] as Record<string, unknown>)['tools'] as Array<{
        name: string;
      }>
    ).map((t) => t.name);
    expect(tools).toEqual(
      expect.arrayContaining([
        'joy_project_inspect',
        'joy_edit',
        'joy_scene_write_html',
        'joy_personal_generation_quote',
        'joy_personal_generation_submit',
      ]),
    );
  });

  it('stages timeline edits by default (staged-proposal), applies reversible edits under auto-apply-reversible, and always stages destructive edits', async () => {
    const { coordinator, rpc, appliedEdits } = createHarness();
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc,
      writeApprovalPolicy: 'staged-proposal',
    });
    bridges.push(bridge);

    // 1. Default staged-proposal: reversible joy_edit is staged, NOT immediately applied
    const stagedResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: { operation: { kind: 'trim_clip', clipId: 'c1', durationUs: 2_000_000 } },
      },
    });
    const staged = parseToolPayload(stagedResp.json);
    expect(staged.isError).toBe(false);
    expect(staged.data['staged']).toBe(true);
    expect(staged.data['requiresApproval']).toBe(true);
    expect(appliedEdits).toHaveLength(0);

    // Approving the staged proposal allows applying it as 1 undoable transaction
    const proposalId = String(staged.data['proposalId']);
    expect(bridge.approveProposal(proposalId)).toBe(true);
    const approvedResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          approvedProposalId: proposalId,
          operation: { kind: 'trim_clip', clipId: 'c1', durationUs: 2_000_000 },
        },
      },
    });
    const applied = parseToolPayload(approvedResp.json);
    expect(applied.isError).toBe(false);
    expect(applied.data['undoableTransactions']).toBe(1);
    expect(appliedEdits).toHaveLength(1);

    // 2. Switching to auto-apply-reversible applies reversible edits directly
    bridge.setWriteApprovalPolicy('auto-apply-reversible');
    const autoResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: { operation: { kind: 'move_clip', clipId: 'c1', startUs: 500_000 } },
      },
    });
    expect(parseToolPayload(autoResp.json).data['ok']).toBe(true);
    expect(appliedEdits).toHaveLength(2);

    // 3. Destructive timeline edits STILL stage even under auto-apply-reversible
    expect(
      isDestructiveTimelineEdit('joy_edit', { operation: { kind: 'delete_track', trackId: 't1' } }),
    ).toBe(true);
    const destructiveResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: { operation: { kind: 'delete_track', trackId: 't1' } },
      },
    });
    const destPayload = parseToolPayload(destructiveResp.json);
    expect(destPayload.data['staged']).toBe(true);
    expect(destPayload.data['destructive']).toBe(true);
    expect(appliedEdits).toHaveLength(2);
  });

  it('enforces PA-Q spend block on unquoted/unapproved Runway and Kling submissions, and allows valid operator-approved quotes', async () => {
    const approvedDigests = new Set<string>();
    const { coordinator, rpc, submittedGen, spendBlocked } = createHarness();
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc,
      isSpendDigestApproved: (digest) => approvedDigests.has(digest),
      onSpendBlocked: (info) => spendBlocked.push(info),
    });
    bridges.push(bridge);

    // Unquoted Runway submit -> blocked
    const unquoted = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_submit',
        arguments: {
          providerId: 'runway',
          modelId: 'gen4_turbo',
          mediaKind: 'video',
          prompt: 'Aerial sunrise over mountains',
        },
      },
    });
    const unquotedPayload = parseToolPayload(unquoted.json);
    expect(unquotedPayload.isError).toBe(true);
    expect(unquotedPayload.data['code']).toBe('UNKNOWN_PRICE_BLOCKED');
    expect(unquotedPayload.data['blocked']).toBe(true);
    expect(submittedGen).toHaveLength(0);

    // Unknown-price Kling quote -> blocked
    const unknownQuote: GenerationCreditQuote = {
      known: false,
      accountRefId: 'acc-kling-1',
      connectionGeneration: 2,
      reason: 'Pricing endpoint unavailable',
      blocksCharge: true,
    };
    const unknownRes = evaluatePaQSpendGate({
      providerId: 'kling',
      projectId: 'proj-live-1',
      durableJobId: 'job-k1',
      accountRefId: 'acc-kling-1',
      connectionGeneration: 2,
      modelId: 'kling-v2',
      mediaKind: 'video',
      prompt: 'Neon street rain',
      quote: unknownQuote,
    });
    expect(unknownRes.allowed).toBe(false);
    expect(unknownRes.code).toBe('UNKNOWN_PRICE_BLOCKED');

    // Valid quote without operator approval -> blocked
    const validQuote: GenerationCreditQuote = {
      known: true,
      quoteId: 'q-runway-42',
      accountRefId: 'acc-rw-1',
      connectionGeneration: 3,
      estimatedCredits: 25,
      unitLabel: 'credits',
      quotedAt: '2026-12-18T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      blocksCharge: false,
    };
    const digest = computeGenerationApprovalDigest({
      durableJobId: 'job-rw-1',
      projectId: 'proj-live-1',
      approvedRootId: 'default',
      providerId: 'runway',
      accountRefId: 'acc-rw-1',
      connectionGeneration: 3,
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'Aerial sunrise over mountains',
      opaqueInputAssetRefs: [],
      quantity: 1,
      quoteId: 'q-runway-42',
      estimatedCredits: 25,
    });

    const unapprovedResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_submit',
        arguments: {
          providerId: 'runway',
          durableJobId: 'job-rw-1',
          accountRefId: 'acc-rw-1',
          connectionGeneration: 3,
          modelId: 'gen4_turbo',
          mediaKind: 'video',
          prompt: 'Aerial sunrise over mountains',
          quote: validQuote,
          approvalDigest: digest,
        },
      },
    });
    expect(parseToolPayload(unapprovedResp.json).isError).toBe(true);
    expect(parseToolPayload(unapprovedResp.json).data['code']).toBe('PA_Q_SPEND_APPROVAL_REQUIRED');
    expect(submittedGen).toHaveLength(0);
    expect(spendBlocked.length).toBeGreaterThanOrEqual(2);

    // Operator approves exact digest -> succeeds
    approvedDigests.add(digest);
    const approvedResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_submit',
        arguments: {
          providerId: 'runway',
          durableJobId: 'job-rw-1',
          accountRefId: 'acc-rw-1',
          connectionGeneration: 3,
          modelId: 'gen4_turbo',
          mediaKind: 'video',
          prompt: 'Aerial sunrise over mountains',
          quote: validQuote,
          approvalDigest: digest,
        },
      },
    });
    const okPayload = parseToolPayload(approvedResp.json);
    expect(okPayload.isError).toBe(false);
    expect(okPayload.data['durableJobId']).toBe('job-rw-1');
    expect(submittedGen).toHaveLength(1);
  });

  it('binds extended params and startAssetId/referenceAssetIds in evaluatePaQSpendGate and aligns WanGP defaults to local_wangp/gen=1', async () => {
    const validQuote: GenerationCreditQuote = {
      known: true,
      quoteId: 'q-ext-1',
      accountRefId: 'acc-ext',
      connectionGeneration: 2,
      estimatedCredits: 12,
      unitLabel: 'credits',
      quotedAt: '2026-12-28T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      blocksCharge: false,
    };
    const extDigest = computeGenerationApprovalDigest({
      durableJobId: 'job-ext-1',
      projectId: 'proj-live-1',
      approvedRootId: 'root-a',
      providerId: 'runway',
      accountRefId: 'acc-ext',
      connectionGeneration: 2,
      modelId: 'gen4_turbo',
      mediaKind: 'video',
      prompt: 'City flyover',
      opaqueInputAssetRefs: ['start:asset_start_1', 'asset_ref_2'],
      quantity: 1,
      resolution: '1280x720',
      fps: 24,
      seed: 123,
      steps: 25,
      templateId: 'tpl_cinematic',
      negativePrompt: 'jitter',
      loraPreset: 'film:0.4',
      quoteId: 'q-ext-1',
      estimatedCredits: 12,
    });
    expect(
      evaluatePaQSpendGate(
        {
          providerId: 'runway',
          projectId: 'proj-live-1',
          durableJobId: 'job-ext-1',
          approvedRootId: 'root-a',
          accountRefId: 'acc-ext',
          connectionGeneration: 2,
          modelId: 'gen4_turbo',
          mediaKind: 'video',
          prompt: 'City flyover',
          startAssetId: 'asset_start_1',
          referenceAssetIds: ['asset_ref_2'],
          resolution: '1280x720',
          fps: 24,
          seed: 123,
          steps: 25,
          templateId: 'tpl_cinematic',
          negativePrompt: 'jitter',
          loraPreset: 'film:0.4',
          quote: validQuote,
          approvalDigest: extDigest,
        },
        { isSpendDigestApproved: (d) => d === extDigest },
      ).allowed,
    ).toBe(true);

    // Changing seed or loraPreset invalidates the PA-Q digest
    expect(
      evaluatePaQSpendGate(
        {
          providerId: 'runway',
          projectId: 'proj-live-1',
          durableJobId: 'job-ext-1',
          approvedRootId: 'root-a',
          accountRefId: 'acc-ext',
          connectionGeneration: 2,
          modelId: 'gen4_turbo',
          mediaKind: 'video',
          prompt: 'City flyover',
          startAssetId: 'asset_start_1',
          referenceAssetIds: ['asset_ref_2'],
          resolution: '1280x720',
          fps: 24,
          seed: 999,
          steps: 25,
          templateId: 'tpl_cinematic',
          negativePrompt: 'jitter',
          loraPreset: 'film:0.4',
          quote: validQuote,
          approvalDigest: extDigest,
        },
        { isSpendDigestApproved: (d) => d === extDigest },
      ).allowed,
    ).toBe(false);

    // Omitted WanGP defaults align with resolveAccountBinding('wangp') -> local_wangp / 1
    const captured: Record<string, unknown>[] = [];
    const { coordinator, rpc } = createHarness({
      rpcOverrides: {
        submitApprovedPersonalGeneration: vi.fn(async (req) => {
          captured.push(req as unknown as Record<string, unknown>);
          return { ok: true, durableJobId: req.durableJobId };
        }),
      },
    });
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc,
      writeApprovalPolicy: 'auto-apply-reversible',
    });
    bridges.push(bridge);
    const resp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_submit',
        arguments: {
          providerId: 'wangp',
          modelId: 'wan22_i2v_14b',
          mediaKind: 'video',
          prompt: 'Ocean waves',
        },
      },
    });
    expect(parseToolPayload(resp.json).isError).toBe(false);
    expect(captured[0]?.['accountRefId']).toBe('local_wangp');
    expect(captured[0]?.['connectionGeneration']).toBe(1);

    // Tool schemas expose approvedRootId and loraPreset on both quote and submit
    const listResp = await rpcCall(bridge, { jsonrpc: '2.0', id: 24, method: 'tools/list' });
    const toolDefs = (listResp.json['result'] as Record<string, unknown>)['tools'] as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
    for (const toolName of ['joy_personal_generation_quote', 'joy_personal_generation_submit']) {
      const props = toolDefs.find((t) => t.name === toolName)?.inputSchema?.properties ?? {};
      expect(props).toHaveProperty('approvedRootId');
      expect(props).toHaveProperty('loraPreset');
    }

    // defaultApprovedRootId resolves omitted approvedRootId to match pre-quoted defaultLibraryRoot + loraPreset digest
    const defaultRoot = 'C:\\JoyMedia\\Library';
    const defaultDigest = computeGenerationApprovalDigest({
      durableJobId: 'job-default-root-1',
      projectId: 'proj-live-1',
      approvedRootId: defaultRoot,
      providerId: 'kling',
      accountRefId: 'acc-ext',
      connectionGeneration: 2,
      modelId: 'kling-v2-1',
      mediaKind: 'video',
      prompt: 'Night street',
      opaqueInputAssetRefs: [],
      quantity: 1,
      loraPreset: 'noir:0.6',
      quoteId: 'q-ext-1',
      estimatedCredits: 12,
    });
    const submittedWithDefaultRoot: Record<string, unknown>[] = [];
    const bridgeWithDefaultRoot = await startJoyLiveMcpBridge({
      coordinator,
      rpc: {
        ...rpc,
        submitApprovedPersonalGeneration: vi.fn(async (req) => {
          submittedWithDefaultRoot.push(req as unknown as Record<string, unknown>);
          return { ok: true, durableJobId: req.durableJobId };
        }),
      },
      writeApprovalPolicy: 'auto-apply-reversible',
      defaultApprovedRootId: () => defaultRoot,
      isSpendDigestApproved: (d, p) => p === 'kling' && d === defaultDigest,
    });
    bridges.push(bridgeWithDefaultRoot);
    const defaultSubmitResp = await rpcCall(bridgeWithDefaultRoot, {
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_submit',
        arguments: {
          providerId: 'kling',
          durableJobId: 'job-default-root-1',
          accountRefId: 'acc-ext',
          connectionGeneration: 2,
          modelId: 'kling-v2-1',
          mediaKind: 'video',
          prompt: 'Night street',
          loraPreset: 'noir:0.6',
          quote: validQuote,
          approvalDigest: defaultDigest,
        },
      },
    });
    expect(parseToolPayload(defaultSubmitResp.json).isError).toBe(false);
    expect(submittedWithDefaultRoot).toHaveLength(1);
    expect(submittedWithDefaultRoot[0]?.['loraPreset']).toBe('noir:0.6');
  });

  it('returns PROJECT_SESSION_CLOSED when window closes mid-call and REVISION_CONFLICT on stale CAS revision', async () => {
    const { coordinator, win, rpc } = createHarness({
      rpcOverrides: {
        inspectProject: vi.fn(
          (_args, signal) =>
            new Promise<Record<string, unknown>>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('aborted')));
            }),
        ),
        applyEdit: vi.fn(async () => {
          throw new DesktopSkillSessionError('REVISION_CONFLICT', 'Stale revision', {
            currentRevision: 'rev-99',
          });
        }),
      },
    });
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc,
      writeApprovalPolicy: 'auto-apply-reversible',
    });
    bridges.push(bridge);

    // CAS revision conflict transitions workspace to Conflict
    const conflictResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: { operation: { kind: 'trim_clip', clipId: 'c1' } },
      },
    });
    const conflictPayload = parseToolPayload(conflictResp.json);
    expect(conflictPayload.isError).toBe(true);
    expect(conflictPayload.data['code']).toBe('REVISION_CONFLICT');
    expect(coordinator.getWindowBinding(101)?.workspaceState).toBe('Conflict');

    // Window closes mid-request -> deterministic PROJECT_SESSION_CLOSED
    const inflight = rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: {} },
    });
    setTimeout(() => {
      win.destroyed = true;
      win.emit('closed');
    }, 30);
    const closedPayload = parseToolPayload((await inflight).json);
    expect(closedPayload.isError).toBe(true);
    expect(closedPayload.data['code']).toBe('PROJECT_SESSION_CLOSED');
  });

  it('recovers Conflict to Writable on joy_project_inspect without promoting Observed windows, and aborts on HTTP disconnect', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const win = createMockWindow();
    coordinator.bindWindow({
      windowId: 202,
      title: 'JOY Media — Observed',
      projectId: 'proj-obs-1',
      workspaceState: 'Observed',
      browserWindow: win,
    });
    let observedAbort = false;
    let signalSeen!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      signalSeen = resolveStarted;
    });
    const rpc: LiveEditorRpcAdapter = {
      inspectProject: vi.fn(async (_args, signal) => {
        if (signal.aborted) observedAbort = true;
        return { ok: true, projectId: 'proj-obs-1', revision: 'rev-obs-1' };
      }),
      discoverTargets: vi.fn(async () => ({ projectId: 'proj-obs-1', clips: [] })),
      applyEdit: vi.fn(async () => ({ ok: true, revision: 'rev-obs-2' })),
      undoEdit: vi.fn(async () => ({ ok: true, revision: 'rev-obs-1' })),
      writeHtmlScene: vi.fn(
        async (_args, signal) =>
          new Promise<Record<string, unknown>>((_resolve, reject) => {
            signalSeen();
            signal.addEventListener('abort', () => {
              observedAbort = true;
              reject(new Error('client disconnected'));
            });
          }),
      ),
      submitApprovedPersonalGeneration: vi.fn(async (req) => ({
        ok: true,
        durableJobId: req.durableJobId,
        phase: 'queued',
      })),
    };
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc,
      writeApprovalPolicy: 'staged-proposal',
    });
    bridges.push(bridge);
    bridge.setProposalApprovalHandler(
      (_proposal, approvalSignal) =>
        new Promise((resolveVerdict) => {
          signalSeen();
          approvalSignal.addEventListener('abort', () => {
            observedAbort = true;
            resolveVerdict('deferred');
          });
        }),
    );

    // Observed (read-only) window must NEVER be promoted to Writable by joy_project_inspect.
    const obsInspect = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: {} },
    });
    expect(parseToolPayload(obsInspect.json).isError).toBe(false);
    expect(coordinator.getWindowBinding(202)?.workspaceState).toBe('Observed');

    // Wrong expectedProjectId must not recover Conflict -> Writable.
    coordinator.setWorkspaceState(202, 'Conflict');
    expect(coordinator.recoverConflictToWritable(202, 'wrong-project')).toBe(false);
    expect(coordinator.getWindowBinding(202)?.workspaceState).toBe('Conflict');

    // Matching joy_project_inspect recovers Conflict -> Writable.
    const conflictInspect = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: {} },
    });
    expect(parseToolPayload(conflictInspect.json).isError).toBe(false);
    expect(coordinator.getWindowBinding(202)?.workspaceState).toBe('Writable');

    // HTTP client disconnect mid-request aborts via res.on('close') even though req body already ended.
    const ac = new AbortController();
    const fetchPromise = fetch(bridge.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: { name: 'joy_scene_write_html', arguments: { sceneId: 's1', html: '<div/>' } },
      }),
      signal: ac.signal,
    }).catch(() => undefined);
    await started;
    ac.abort();
    await fetchPromise;
    await new Promise((r) => setTimeout(r, 40));
    expect(observedAbort).toBe(true);
  });

  it('re-binds coordinator after initial loadURL did-start-loading/did-finish-load and enriches inspectProject from project head (BUG-13)', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const win = createMockWindow() as ReturnType<typeof createMockWindow> & {
      getTitle: () => string;
    };
    win.getTitle = () => 'JOY Media';

    const lifecycle = attachDesktopSkillWindowLifecycle({
      coordinator,
      windowId: 77,
      browserWindow: win,
      initialProjectId: 'local-editor-project',
      isAllowedLoadedPage: () => true,
    });

    // Simulate subframe <iframe srcdoc> mount: raw did-start-loading + subframe/in-place navigation must NOT unbind.
    win.webContents.emit('did-start-loading');
    win.webContents.emit('did-start-navigation', {}, 'about:srcdoc', false, false);
    win.webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html#scene',
      true,
      true,
    );
    expect(coordinator.getActiveWindowBinding()?.projectId).toBe('local-editor-project');

    // Simulate win.loadURL(): top-level main-frame did-start-navigation retires pre-load binding, then did-finish-load re-binds.
    win.webContents.emit(
      'did-start-navigation',
      {},
      'joy-media-app://renderer/index.html',
      false,
      true,
    );
    expect(coordinator.getActiveWindowBinding()).toBeUndefined();
    win.webContents.emit('did-finish-load');
    expect(coordinator.getActiveWindowBinding()?.projectId).toBe('local-editor-project');

    // Updating to the opened .joyproj projectId re-binds cleanly; repeating same projectId is a no-op.
    lifecycle.setActiveProjectId('qa-v121-live');
    expect(coordinator.getActiveWindowBinding()?.projectId).toBe('qa-v121-live');

    const headSnapshot = await buildLiveProjectHeadInspection({
      projectId: 'qa-v121-live',
      title: 'JOY Media',
      workspaceState: 'Writable',
      projectsRoot: 'C:/Projects',
      readHead: async () => ({
        projectId: 'qa-v121-live',
        revision: 'rev-42',
        bundle: {
          visual: {
            title: 'qa-v121-live',
            assets: {
              'asset-v1': { kind: 'video', displayName: 'Aerial skyline.mp4' },
              'asset-a1': { kind: 'audio', displayName: '01 servo movement.wav' },
            },
          },
          timeline: {
            rootCompositionId: 'comp-main',
            compositions: {
              'comp-main': {
                id: 'comp-main',
                name: 'Main Timeline',
                width: 1920,
                height: 1080,
                frameRate: { num: 30, den: 1 },
                durationUs: 23_613_333,
                tracks: [
                  {
                    id: 'V1',
                    name: 'V1',
                    family: 'visual',
                    clips: [
                      {
                        id: 'clip-v1',
                        kind: 'video',
                        assetId: 'asset-v1',
                        startUs: 0,
                        durationUs: 11_000_000,
                      },
                    ],
                  },
                  {
                    id: 'A1',
                    name: 'A1',
                    family: 'audio',
                    clips: [
                      {
                        id: 'clip-a1',
                        kind: 'video',
                        assetId: 'asset-a1',
                        startUs: 0,
                        durationUs: 23_613_333,
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      }),
    });

    expect(headSnapshot['revision']).toBe('rev-42');
    expect(headSnapshot['clipsCount']).toBe(2);
    expect(headSnapshot['tracksCount']).toBe(2);

    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc: {
        inspectProject: async () => headSnapshot,
        discoverTargets: async () => headSnapshot,
        applyEdit: async () => ({ ok: false }),
        undoEdit: async () => ({ ok: false }),
      },
    });
    bridges.push(bridge);

    // Even if an external LLM guesses a different projectId on read-only joy_project_inspect, inspect active window cleanly.
    const resp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: { projectId: 'guessed-project-id' } },
    });
    const payload = parseToolPayload(resp.json);
    expect(payload.isError).toBe(false);
    expect(payload.data['projectId']).toBe('qa-v121-live');
    expect(payload.data['clipsCount']).toBe(2);
  });

  it('serves Streamable HTTP GET /mcp SSE + DELETE /mcp, interactive proposal approval, rich text/fade inspection, and authored durationUs (BUG-QA-03, BUG-QA-04)', async () => {
    const { coordinator, rpc, appliedEdits } = createHarness({ policy: 'staged-proposal' });
    let capturedProposalSummary = '';
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      writeApprovalPolicy: 'staged-proposal',
      rpc,
      ...({
        requestProposalApproval: async (proposal: { summary: string }) => {
          capturedProposalSummary = proposal.summary;
          return 'approved';
        },
      } as Record<string, unknown>),
    });
    bridges.push(bridge);

    // BUG-QA-03c: GET /mcp returns 200 text/event-stream instead of 405 Method Not Allowed
    const sseController = new AbortController();
    const getRes = await fetch(bridge.url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${bridge.token}`,
        accept: 'text/event-stream',
      },
      signal: sseController.signal,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toContain('text/event-stream');
    sseController.abort();

    const delRes = await fetch(bridge.url, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${bridge.token}` },
    });
    expect(delRes.status).toBe(204);

    // BUG-QA-03a: Under staged-proposal with interactive approval handler, joy_edit executes once approved!
    const editRes = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId: 'proj-live-1',
          operation: { kind: 'timeline.addTrack', name: 'V2 Text', family: 'visual' },
        },
      },
    });
    const editPayload = parseToolPayload(editRes.json);
    expect(editPayload.isError).toBe(false);
    expect(capturedProposalSummary).toContain('timeline.addTrack');
    expect(appliedEdits).toHaveLength(1);

    // BUG-QA-04a & BUG-QA-04b: buildLiveProjectHeadInspection reads joy.clipObjects + universalTimeline,
    // exposes text/spans/styles/transform/animations, and reports authored clip end (22s) instead of stale 60s!
    const inspection = await buildLiveProjectHeadInspection({
      projectId: 'hadii-p5',
      title: 'JOY Media',
      workspaceState: 'Writable',
      projectsRoot: 'C:/Projects',
      readHead: async () => ({
        projectId: 'hadii-p5',
        revision: '6a9c830f',
        bundle: {
          visual: {
            title: 'hadii-p5-smaller-room-loop',
            rootCompositionId: 'root',
            assets: {
              'a-v1': { kind: 'video', displayName: 'p5-hero-3d.mp4' },
            },
            pluginData: {
              'joy.clipObjects': {
                'clip-b4': 'obj-b4',
              },
            },
            visualObjects: {
              'obj-b4': {
                id: 'obj-b4',
                kind: 'text',
                templateId: 'bold-stack',
                textDocument: {
                  version: 1,
                  blocks: [
                    {
                      id: 'b1',
                      runs: [
                        { text: 'Master ' },
                        {
                          text: 'stillness.',
                          style: { fill: { kind: 'solid', color: '#F6C453' } },
                        },
                      ],
                    },
                  ],
                },
                textStyle: {
                  fontFamily: 'Inter',
                  fontSizePx: 64,
                  fontWeight: 800,
                  fill: { kind: 'solid', color: '#F5F0E8' },
                },
                transform: {
                  position: { x: 484, y: 385 },
                  scale: { x: 0.8, y: 0.8 },
                  opacity: 1,
                },
              },
            },
            propertyAnimations: [
              {
                id: 'anim-fade',
                binding: { ownerKind: 'visual-object', ownerId: 'obj-b4', property: 'opacity' },
                keyframes: [
                  { timeUs: 12_000_000, value: 0, interpolation: 'ease-out' },
                  { timeUs: 12_400_000, value: 1, interpolation: 'linear' },
                ],
              },
            ],
          },
          timeline: {
            rootCompositionId: 'root',
            compositions: {
              root: {
                id: 'root',
                name: 'Main Sequence',
                width: 1080,
                height: 1920,
                frameRate: { num: 30, den: 1 },
                durationUs: 60_000_000,
                tracks: [
                  {
                    id: 'V1',
                    name: 'V1',
                    family: 'visual',
                    clips: [
                      {
                        id: 'clip-v1',
                        kind: 'video',
                        assetId: 'a-v1',
                        startUs: 0,
                        durationUs: 22_000_000,
                      },
                    ],
                  },
                  {
                    id: 'V2',
                    name: 'V2 Text',
                    family: 'visual',
                    clips: [
                      {
                        id: 'clip-b4',
                        kind: 'video',
                        startUs: 12_000_000,
                        durationUs: 4_000_000,
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      }),
    });

    expect(inspection['durationUs']).toBe(22_000_000);
    expect(inspection['canvasDurationUs']).toBe(60_000_000);
    const tracks = inspection['tracks'] as Array<{ clips: Array<Record<string, unknown>> }>;
    const beat4Clip = tracks[1]!.clips[0]!;
    expect(beat4Clip['kind']).toBe('text');
    expect(beat4Clip['objectId']).toBe('obj-b4');
    expect(beat4Clip['text']).toBe('Master stillness.');
    expect(beat4Clip['textStyle']).toMatchObject({ fontFamily: 'Inter', fontWeight: 800 });
    expect(beat4Clip['animations']).toEqual([
      expect.objectContaining({
        property: 'opacity',
        keyframes: expect.arrayContaining([
          expect.objectContaining({ timeUs: 12_000_000, value: 0 }),
        ]),
      }),
    ]);

    // BUG-QA-03b: createLiveProjectHeadRpcExecutor applies media.import, composition.setDuration,
    // timeline.addTrack, text.insertTemplate, text.setContent, timeline.trimClip, motion.setKeyframe, and undoEdit!
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const tmpDir = mkdtempSync(join(tmpdir(), 'joy-live-exec-'));
    try {
      const sampleWav = join(tmpDir, 'p5-soundbed.wav');
      writeFileSync(sampleWav, Buffer.from('RIFF-fake-wav-bytes'));
      let currentHead: LiveProjectHeadLike = {
        projectId: 'proj-live-1',
        revision: 'rev-1',
        bundle: {
          visual: {
            title: 'Live Exec Demo',
            rootCompositionId: 'root',
            assets: {},
            visualObjects: {},
            compositions: {
              root: {
                id: 'root',
                width: 1080,
                height: 1920,
                durationUs: 60_000_000,
                tracks: [{ id: 'V1', name: 'V1', family: 'visual', clips: [] }],
              },
            },
          },
          timeline: {
            rootCompositionId: 'root',
            compositions: {
              root: {
                id: 'root',
                width: 1080,
                height: 1920,
                durationUs: 60_000_000,
                tracks: [{ id: 'V1', name: 'V1', family: 'visual', clips: [] }],
              },
            },
          },
        },
      };
      let revSeq = 1;
      const committedRevs: string[] = [];
      const execRpc = createLiveProjectHeadRpcExecutor({
        coordinator,
        projectsRoot: tmpDir,
        heads: {
          readHead: async () => currentHead,
          commit: async (req) => {
            revSeq += 1;
            const nextRev = `rev-${revSeq}`;
            currentHead = {
              projectId: req.projectId,
              revision: nextRev,
              ...(req.bundle != null
                ? { bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']> }
                : {}),
            };
            return { resultingRevision: nextRev };
          },
        },
        resolveProjectFolderRoot: () => tmpDir,
        onHeadCommitted: ({ revision }) => committedRevs.push(revision),
      });

      const controller = new AbortController();
      await execRpc.applyEdit(
        { operation: { kind: 'setCompositionDuration', durationUs: 24_000_000 } },
        controller.signal,
      );
      await execRpc.applyEdit(
        { operation: { kind: 'addTrack', trackId: 'A1', name: 'A1', family: 'audio' } },
        controller.signal,
      );
      const imported = await execRpc.applyEdit(
        {
          operation: {
            kind: 'importMedia',
            filePath: sampleWav,
            trackId: 'A1',
            startUs: 0,
            durationUs: 24_000_000,
          },
        },
        controller.signal,
      );
      expect(imported['ok']).toBe(true);
      expect(imported['assetId']).toBeDefined();

      const insertedText = await execRpc.applyEdit(
        {
          operation: {
            kind: 'text.insertTemplate',
            trackId: 'V1',
            content: 'Funding is a smaller room.',
            startUs: 0,
            durationUs: 5_000_000,
          },
        },
        controller.signal,
      );
      const textClipId = String(insertedText['clipId']);
      await execRpc.applyEdit(
        {
          operation: {
            kind: 'timeline.trimClip',
            clipId: textClipId,
            newStartUs: 0,
            newEndUs: 3_500_000,
          },
        },
        controller.signal,
      );
      await execRpc.applyEdit(
        {
          operation: {
            kind: 'motion.setKeyframe',
            clipId: textClipId,
            property: 'opacity',
            timeUs: 0,
            value: 0,
          },
        },
        controller.signal,
      );

      const liveView = await execRpc.inspectProject({}, controller.signal);
      expect(liveView['durationUs']).toBe(24_000_000);
      expect(liveView['tracksCount']).toBe(2);
      expect(liveView['clipsCount']).toBe(2);
      expect(committedRevs).toHaveLength(6);

      const undone = await execRpc.undoEdit({}, controller.signal);
      expect(undone['ok']).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports marker.add, timeline.addMarker, marker.remove, and exposes markers in joy_project_inspect (V122-17)', async () => {
    const controller = new AbortController();
    const coordinator = createDesktopSkillCoordinator();
    coordinator.bindWindow({
      windowId: 101,
      title: 'JOY Media — Marker Test',
      projectId: 'proj-markers',
      workspaceState: 'Writable',
      browserWindow: createMockWindow(),
    });
    let currentHead: LiveProjectHeadLike = {
      projectId: 'proj-markers',
      revision: 'rev-1',
      bundle: {
        visual: {
          title: 'Marker Test',
          rootCompositionId: 'root',
          markers: [],
          assets: {},
          visualObjects: {},
          compositions: {
            root: {
              id: 'root',
              width: 1080,
              height: 1920,
              frameRate: { num: 30, den: 1 },
              durationUs: 30_000_000,
              tracks: [],
            },
          },
        },
        timeline: {
          rootCompositionId: 'root',
          compositions: {
            root: {
              id: 'root',
              name: 'Main',
              width: 1080,
              height: 1920,
              frameRate: { num: 30, den: 1 },
              durationUs: 30_000_000,
              tracks: [],
            },
          },
        },
      },
    };
    const execRpc = createLiveProjectHeadRpcExecutor({
      coordinator,
      projectsRoot: null,
      heads: {
        readHead: async () => currentHead,
        commit: async (req) => {
          const rev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
          currentHead = {
            projectId: req.projectId,
            revision: rev,
            bundle: req.bundle as Record<string, unknown>,
          };
          return { resultingRevision: rev };
        },
      },
    });
    const added = await execRpc.applyEdit(
      {
        operation: {
          kind: 'timeline.addMarker',
          timeSec: 5,
          label: 'QA-Test',
        },
      },
      controller.signal,
    );
    expect(added['ok']).toBe(true);
    expect(added['operationKind']).toBe('marker.add');
    const markerId = String(added['markerId']);
    const inspected = await execRpc.inspectProject({}, controller.signal);
    expect(inspected['supportedOperations']).toContain('marker.add');
    expect(inspected['supportedOperations']).toContain('timeline.addMarker');
    expect(inspected['markers']).toEqual([
      expect.objectContaining({
        id: markerId,
        timeUs: 5_000_000,
        label: 'QA-Test',
        kind: 'marker',
      }),
    ]);

    const addedByType = await execRpc.applyEdit(
      {
        operation: {
          type: 'timeline.addMarker',
          timeUs: 8_000_000,
          label: 'Alias-Test',
        },
      },
      controller.signal,
    );
    expect(addedByType['ok']).toBe(true);
    expect(addedByType['operationKind']).toBe('marker.add');
    const removedAlias = await execRpc.applyEdit(
      { operation: { kind: 'marker.remove', markerId: String(addedByType['markerId']) } },
      controller.signal,
    );
    expect(removedAlias['ok']).toBe(true);

    const removed = await execRpc.applyEdit(
      { operation: { kind: 'marker.remove', markerId } },
      controller.signal,
    );
    expect(removed['ok']).toBe(true);
    const afterRemove = await execRpc.inspectProject({}, controller.signal);
    expect(afterRemove['markers']).toEqual([]);
  });

  it('bounds BrowserWindow/WebContents listeners across 20+ project switches, 5+ reloads, crash, dispose, and close while preserving unrelated listeners', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const win = createMockWindow() as ReturnType<typeof createMockWindow> & {
      getTitle: () => string;
    };
    win.getTitle = () => 'JOY Media';

    const unrelatedClosed = vi.fn();
    const unrelatedNav = vi.fn();
    const unrelatedFinish = vi.fn();
    const unrelatedGone = vi.fn();
    win.on('closed', unrelatedClosed);
    win.webContents.on('did-start-navigation', unrelatedNav);
    win.webContents.on('did-finish-load', unrelatedFinish);
    win.webContents.on('render-process-gone', unrelatedGone);

    const lifecycle = attachDesktopSkillWindowLifecycle({
      coordinator,
      windowId: 17,
      browserWindow: win,
      isAllowedLoadedPage: () => true,
    });

    const ownedCounts = () => ({
      close: win.listenerCount('closed') - 1,
      nav: win.webContents.listenerCount('did-start-navigation') - 1,
      finish: win.webContents.listenerCount('did-finish-load') - 1,
      gone: win.webContents.listenerCount('render-process-gone') - 1,
      active: coordinator.getWindowBinding(17)?.active,
    });

    expect(ownedCounts()).toEqual({ close: 2, nav: 1, finish: 1, gone: 1, active: true });

    for (let i = 0; i < 25; i += 1) {
      lifecycle.setActiveProjectId(`disposable-${i}`);
    }
    expect(ownedCounts()).toEqual({ close: 2, nav: 1, finish: 1, gone: 1, active: true });
    expect(coordinator.getWindowBinding(17)?.projectId).toBe('disposable-24');

    for (let i = 0; i < 6; i += 1) {
      win.webContents.emit(
        'did-start-navigation',
        {},
        'joy-media-app://renderer/index.html',
        false,
        true,
      );
      expect(ownedCounts()).toEqual({ close: 1, nav: 0, finish: 1, gone: 0, active: false });
      win.webContents.emit('did-finish-load');
      expect(ownedCounts()).toEqual({ close: 2, nav: 1, finish: 1, gone: 1, active: true });
    }

    // Crash invalidates active binding and detaches coordinator listeners; reload re-binds cleanly.
    win.webContents.emit('render-process-gone');
    expect(ownedCounts()).toEqual({ close: 1, nav: 0, finish: 1, gone: 0, active: false });
    win.webContents.emit('did-finish-load');
    expect(ownedCounts()).toEqual({ close: 2, nav: 1, finish: 1, gone: 1, active: true });

    // Window close detaches ALL owned listeners and blocks any late rebind attempts.
    win.emit('closed');
    expect(ownedCounts()).toEqual({ close: 0, nav: 0, finish: 0, gone: 0, active: false });

    lifecycle.setActiveProjectId('late-project-after-close');
    lifecycle.rebindIfAllowed();
    win.webContents.emit('did-finish-load');
    expect(ownedCounts()).toEqual({ close: 0, nav: 0, finish: 0, gone: 0, active: false });

    // Unrelated listeners were never touched and fired normally.
    expect(unrelatedNav).toHaveBeenCalledTimes(6);
    expect(unrelatedFinish).toHaveBeenCalledTimes(8);
    expect(unrelatedGone).toHaveBeenCalledTimes(1);
    expect(unrelatedClosed).toHaveBeenCalledTimes(1);

    // Explicit dispose() also detaches all owned listeners cleanly before window close.
    const win2 = createMockWindow() as ReturnType<typeof createMockWindow> & {
      getTitle: () => string;
    };
    win2.getTitle = () => 'JOY Media';
    const lifecycle2 = attachDesktopSkillWindowLifecycle({
      coordinator,
      windowId: 18,
      browserWindow: win2,
      isAllowedLoadedPage: () => true,
    });
    expect(win2.listenerCount('closed')).toBe(2);
    expect(win2.webContents.listenerCount('did-finish-load')).toBe(1);
    lifecycle2.dispose();
    lifecycle2.dispose();
    expect(win2.listenerCount('closed')).toBe(0);
    expect(win2.webContents.listenerCount('did-start-navigation')).toBe(0);
    expect(win2.webContents.listenerCount('did-finish-load')).toBe(0);
    expect(win2.webContents.listenerCount('render-process-gone')).toBe(0);
    expect(win2.webContents.listenerCount('destroyed')).toBe(0);
    expect(coordinator.getWindowBinding(18)?.active).toBe(false);
  });

  it('BUG-P11-JC-11 & BUG-P11-JC-09: stages media.import into .joyproj/assets/<sha256>.bin + joy_folder_assets, writes AssetRecordV1 bytes/descriptor, returns consistent receipt, and notifies mediaImported', async () => {
    const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');

    const tmpRoot = mkdtempSync(join(tmpdir(), 'joy-live-p11-jc11-'));
    try {
      const folderRoot = join(tmpRoot, 'hadii-p11-v123-not-that-candle-26934de2879f0335.joyproj');
      const sourceWav = join(tmpRoot, 'v123-music-ambience-a1.wav');
      writeFileSync(sourceWav, Buffer.from('RIFF....WAVEfmt audio-bytes-for-jc11'));

      // Seed a realistic .joyproj SQLite with joy_folder_assets table
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(folderRoot, 'assets'), { recursive: true });
      const sqlitePath = join(folderRoot, 'project.sqlite');
      const seedDb = new DatabaseSync(sqlitePath);
      seedDb.exec(
        'CREATE TABLE joy_folder_assets (asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, relative_path TEXT NOT NULL, mime_type TEXT)',
      );
      seedDb.close();

      const coordinator = createDesktopSkillCoordinator();
      coordinator.bindWindow({
        windowId: 111,
        title: 'JOY Media — hadii-p11-v123-not-that-candle',
        projectId: 'd4babffe-3657-4669-a29f-54446afa8308',
        workspaceState: 'Writable',
        browserWindow: createMockWindow(),
      });

      let currentHead: LiveProjectHeadLike = {
        projectId: 'd4babffe-3657-4669-a29f-54446afa8308',
        revision: 'rev-1',
        bundle: {
          visual: {
            schemaVersion: 1,
            id: 'd4babffe-3657-4669-a29f-54446afa8308',
            title: 'hadii-p11-v123-not-that-candle',
            rootCompositionId: 'root',
            assets: {},
            visualObjects: {},
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                frameRate: { num: 30, den: 1 },
                durationUs: 24_000_000,
                tracks: [
                  {
                    id: 'track-0',
                    kind: 'video',
                    family: 'visual',
                    name: 'Visual 1',
                    order: 1,
                    enabled: true,
                    locked: false,
                    clips: [],
                  },
                  {
                    id: 'track-1',
                    kind: 'video',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    locked: false,
                    clips: [],
                  },
                ],
              },
            },
          },
          timeline: {
            schemaVersion: 0,
            id: 'd4babffe-3657-4669-a29f-54446afa8308',
            title: 'hadii-p11-v123-not-that-candle',
            rootCompositionId: 'root',
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                frameRate: { num: 30, den: 1 },
                durationUs: 24_000_000,
                tracks: [
                  {
                    id: 'track-0',
                    kind: 'video',
                    family: 'visual',
                    name: 'Visual 1',
                    order: 1,
                    enabled: true,
                    clips: [],
                  },
                  {
                    id: 'track-1',
                    kind: 'video',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    clips: [],
                  },
                ],
              },
            },
          },
        },
      };

      const commitEvents: Array<{
        projectId: string;
        revision: string;
        mediaImported?: boolean | undefined;
      }> = [];
      const execRpc = createLiveProjectHeadRpcExecutor({
        coordinator,
        projectsRoot: tmpRoot,
        heads: {
          readHead: async (pid) => (pid === currentHead.projectId ? currentHead : undefined),
          commit: async (req) => {
            const nextRev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
            currentHead = {
              projectId: req.projectId,
              revision: nextRev,
              bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']>,
            };
            return { resultingRevision: nextRev };
          },
        },
        resolveProjectFolderRoot: (pid) => (pid === currentHead.projectId ? folderRoot : undefined),
        onHeadCommitted: (ev) => commitEvents.push(ev),
      });

      const controller = new AbortController();
      // Pass project title/slug instead of UUID (BUG-P11-JC-09)
      const receipt = await execRpc.applyEdit(
        {
          projectId: 'hadii-p11-v123-not-that-candle',
          operation: {
            kind: 'media.import',
            filePath: sourceWav,
            trackId: 'track-1',
            startUs: 0,
            durationUs: 10_000_000,
          },
        },
        controller.signal,
      );

      expect(receipt['ok']).toBe(true);
      expect(receipt['projectId']).toBe('d4babffe-3657-4669-a29f-54446afa8308');
      expect(receipt['assetId']).toMatch(/^folder-import-[a-f0-9]{32}$/u);
      expect(receipt['clipId']).toMatch(/^clip-/);
      expect(receipt['trackId']).toBe('track-1');
      expect(receipt['revision']).toBe('rev-2');
      expect(typeof receipt['stagedPath']).toBe('string');
      expect(String(receipt['stagedPath'])).toContain(
        join('assets', `${String(receipt['sha256'])}.bin`),
      );
      expect(existsSync(String(receipt['stagedPath']))).toBe(true);
      expect(commitEvents).toEqual([
        {
          projectId: 'd4babffe-3657-4669-a29f-54446afa8308',
          revision: 'rev-2',
          mediaImported: true,
        },
      ]);

      // Verify joy_folder_assets row was written with exact relative_path
      const verifyDb = new DatabaseSync(sqlitePath);
      const rows = verifyDb
        .prepare(
          'SELECT asset_id, kind, sha256, bytes, relative_path, mime_type FROM joy_folder_assets',
        )
        .all() as Array<Record<string, unknown>>;
      verifyDb.close();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        asset_id: receipt['assetId'],
        kind: 'audio',
        sha256: receipt['sha256'],
        relative_path: `assets/${String(receipt['sha256'])}.bin`,
        mime_type: 'audio/wav',
      });

      // Verify AssetRecordV1 uses `bytes` + `descriptor` (not legacy `byteLength`)
      const assetRecord = (
        currentHead.bundle!.visual!['assets'] as Record<string, Record<string, unknown>>
      )[String(receipt['assetId'])]!;
      expect(assetRecord['bytes']).toBe(receipt['bytes']);
      expect(assetRecord['descriptor']).toMatchObject({
        mimeType: 'audio/wav',
        durationUs: 10_000_000,
      });

      // Unrelated projectId still fails closed with actionable activeProjectId hint (BUG-P11-JC-09)
      const badProj = await execRpc.applyEdit(
        {
          projectId: 'unrelated-other-project',
          operation: { kind: 'composition.setDuration', durationUs: 5_000_000 },
        },
        controller.signal,
      );
      expect(badProj['ok']).toBe(false);
      expect(badProj['code']).toBe('PROJECT_NOT_FOUND');
      expect(badProj['activeProjectId']).toBe('d4babffe-3657-4669-a29f-54446afa8308');
      expect(String(badProj['message'])).toContain('d4babffe-3657-4669-a29f-54446afa8308');

      // Verify stageLiveMcpFolderAsset atomic begin-import -> append -> finish stream helper
      const calls: string[] = [];
      const token = 'a'.repeat(48);
      const streamed = await stageLiveMcpFolderAsset({
        projectId: currentHead.projectId,
        expectedRevision: 'rev-2',
        assetId: String(receipt['assetId']),
        kind: 'audio',
        displayName: 'v123-music-ambience-a1.wav',
        mimeType: 'audio/wav',
        sha256: String(receipt['sha256']),
        bytes: Number(receipt['bytes']),
        filePath: sourceWav,
        folderRoot,
        restoreStream: async (_pid, req, mode) => {
          expect(mode).toBe('import');
          expect(parseFolderRecoveryRequest(req)).toBeDefined();
          calls.push(req.action);
          if (req.action === 'begin-import') {
            return {
              kind: 'begun',
              token,
              revision: 'rev-2',
              sha256: req.sha256,
              bytes: req.bytes,
              assetId: req.assetId,
            };
          }
          if (req.action === 'append') {
            return {
              kind: 'appended',
              nextOffset: req.offset + Buffer.from(req.dataBase64, 'base64').byteLength,
            };
          }
          if (req.action === 'finish') {
            return {
              kind: 'added',
              revision: 'rev-2',
              sha256: receipt['sha256'],
              bytes: receipt['bytes'],
              assetId: receipt['assetId'],
            };
          }
          return { kind: 'discarded' };
        },
      });
      expect(streamed.ok).toBe(true);
      expect(calls).toEqual(['begin-import', 'append', 'finish']);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('BUG-P11-JC-13: text.insertTemplate and text.setContent emit schema-valid flat transform + textStyle and pass validateJoyProjectV1/validateSpikeProject', async () => {
    const coordinator = createDesktopSkillCoordinator();
    coordinator.bindWindow({
      windowId: 112,
      title: 'JOY Media — Text Validation',
      projectId: 'proj-text-valid',
      workspaceState: 'Writable',
      browserWindow: createMockWindow(),
    });

    let currentHead: LiveProjectHeadLike = {
      projectId: 'proj-text-valid',
      revision: 'rev-1',
      bundle: {
        visual: {
          schemaVersion: 1,
          id: 'proj-text-valid',
          title: 'Text Validation',
          rootCompositionId: 'root',
          assets: {},
          visualObjects: {},
          variables: {},
          markers: [],
          captionDocuments: {},
          pluginData: {},
          compositions: {
            root: {
              id: 'root',
              name: 'Main',
              width: 1080,
              height: 1920,
              pixelAspectRatio: { num: 1, den: 1 },
              frameRate: { num: 30, den: 1 },
              durationUs: 24_000_000,
              tracks: [
                {
                  id: 'track-v3',
                  kind: 'video',
                  family: 'visual',
                  name: 'V3 - Mode B Cards',
                  order: 2,
                  enabled: true,
                  locked: false,
                  clips: [],
                },
              ],
            },
          },
        },
        timeline: {
          schemaVersion: 0,
          id: 'proj-text-valid',
          title: 'Text Validation',
          rootCompositionId: 'root',
          compositions: {
            root: {
              id: 'root',
              name: 'Main',
              width: 1080,
              height: 1920,
              frameRate: { num: 30, den: 1 },
              durationUs: 24_000_000,
              tracks: [
                {
                  id: 'track-v3',
                  kind: 'video',
                  family: 'visual',
                  name: 'V3 - Mode B Cards',
                  order: 2,
                  enabled: true,
                  clips: [],
                },
              ],
            },
          },
        },
      },
    };

    const execRpc = createLiveProjectHeadRpcExecutor({
      coordinator,
      projectsRoot: null,
      heads: {
        readHead: async () => currentHead,
        commit: async (req) => {
          const bundle = req.bundle as { visual: unknown; timeline: unknown };
          expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
          expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
          const nextRev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
          currentHead = {
            projectId: req.projectId,
            revision: nextRev,
            bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']>,
          };
          return { resultingRevision: nextRev };
        },
      },
    });

    const controller = new AbortController();
    const inserted = await execRpc.applyEdit(
      {
        operation: {
          kind: 'text.insertTemplate',
          trackId: 'track-v3',
          templateId: 'clean-title',
          content: 'NOT THAT CANDLE',
          startUs: 0,
          durationUs: 3_500_000,
          xPx: 540,
          yPx: 320,
          fontFamily: 'Inter',
          fontWeight: 800,
          fontSizePx: 72,
          color: '#F5F0E8',
          maxWidthPx: 880,
          accentWord: 'CANDLE',
          accentColor: '#E5A93B',
        },
      },
      controller.signal,
    );
    expect(inserted['ok']).toBe(true);
    const objectId = String(inserted['objectId']);
    const visualObj = (
      currentHead.bundle!.visual!['visualObjects'] as Record<string, Record<string, unknown>>
    )[objectId]!;
    expect(visualObj['transform']).toEqual({
      x: 540,
      y: 272,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      anchorX: 0.5,
      anchorY: 0.5,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    });
    expect(visualObj['textStyle']).toMatchObject({
      fontFamily: 'Inter Variable',
      fontSizePx: 72,
      maxWidth: 880,
      fontWeight: 800,
      italic: false,
      tracking: 0,
      blendMode: 'normal',
      opacity: 1,
      fill: { kind: 'solid', color: '#F5F0E8' },
    });
    const textDoc = visualObj['textDocument'] as {
      blocks: Array<{ runs: Array<{ text: string; style?: { highlightColor?: string } }> }>;
    };
    expect(
      textDoc.blocks[0]!.runs.some(
        (r) => r.text === 'CANDLE' && r.style?.highlightColor === '#E5A93B',
      ),
    ).toBe(true);

    const updated = await execRpc.applyEdit(
      {
        operation: {
          kind: 'text.setContent',
          objectId,
          content: 'WAIT FOR THE SPARK',
          xPx: 540,
          yPx: 1320,
          maxWidthPx: 900,
          accentWord: 'SPARK',
          accentColor: '#FFAA00',
        },
      },
      controller.signal,
    );
    expect(updated['ok']).toBe(true);
    const updatedObj = (
      currentHead.bundle!.visual!['visualObjects'] as Record<string, Record<string, unknown>>
    )[objectId]!;
    expect((updatedObj['transform'] as Record<string, unknown>)['y']).toBe(1272);
    expect((updatedObj['transform'] as Record<string, unknown>)['position']).toBeUndefined();
  });

  it('BUG-P11-JC-12: stamps audio tracks & clips with kind="audio" and keeps A1 (Audio 1) ordered above A2', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const tmpDir = mkdtempSync(join(tmpdir(), 'joy-live-p11-jc12-'));
    try {
      const a1Wav = join(tmpDir, 'music-a1.wav');
      const a2Wav = join(tmpDir, 'foley-a2.wav');
      writeFileSync(a1Wav, Buffer.from('RIFF....WAVEfmt a1'));
      writeFileSync(a2Wav, Buffer.from('RIFF....WAVEfmt a2'));

      const coordinator = createDesktopSkillCoordinator();
      coordinator.bindWindow({
        windowId: 113,
        title: 'JOY Media — Audio Track Ordering',
        projectId: 'proj-audio-order',
        workspaceState: 'Writable',
        browserWindow: createMockWindow(),
      });

      let currentHead: LiveProjectHeadLike = {
        projectId: 'proj-audio-order',
        revision: 'rev-1',
        bundle: {
          visual: {
            schemaVersion: 1,
            id: 'proj-audio-order',
            title: 'Audio Track Ordering',
            rootCompositionId: 'root',
            assets: {},
            visualObjects: {},
            variables: {},
            markers: [],
            captionDocuments: {},
            pluginData: {},
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                pixelAspectRatio: { num: 1, den: 1 },
                frameRate: { num: 30, den: 1 },
                durationUs: 24_000_000,
                tracks: [
                  {
                    id: 'track-0',
                    kind: 'video',
                    family: 'visual',
                    name: 'Visual 1',
                    order: 1,
                    enabled: true,
                    locked: false,
                    clips: [],
                  },
                  {
                    id: 'track-1',
                    kind: 'video',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    locked: false,
                    clips: [],
                  },
                ],
              },
            },
          },
          timeline: {
            schemaVersion: 0,
            id: 'proj-audio-order',
            title: 'Audio Track Ordering',
            rootCompositionId: 'root',
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                frameRate: { num: 30, den: 1 },
                durationUs: 24_000_000,
                tracks: [
                  {
                    id: 'track-0',
                    kind: 'video',
                    family: 'visual',
                    name: 'Visual 1',
                    order: 1,
                    enabled: true,
                    clips: [],
                  },
                  {
                    id: 'track-1',
                    kind: 'video',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    clips: [],
                  },
                ],
              },
            },
          },
        },
      };

      const execRpc = createLiveProjectHeadRpcExecutor({
        coordinator,
        projectsRoot: null,
        heads: {
          readHead: async () => currentHead,
          commit: async (req) => {
            const bundle = req.bundle as { visual: unknown; timeline: unknown };
            expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
            expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
            const nextRev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
            currentHead = {
              projectId: req.projectId,
              revision: nextRev,
              bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']>,
            };
            return { resultingRevision: nextRev };
          },
        },
      });

      const controller = new AbortController();
      await execRpc.applyEdit(
        {
          operation: {
            kind: 'timeline.addTrack',
            trackId: 'track-a2',
            name: 'A2 - Foley',
            family: 'audio',
          },
        },
        controller.signal,
      );
      await execRpc.applyEdit(
        {
          operation: {
            kind: 'media.import',
            filePath: a1Wav,
            trackId: 'track-1',
            startUs: 0,
            durationUs: 5_000_000,
          },
        },
        controller.signal,
      );
      await execRpc.applyEdit(
        {
          operation: {
            kind: 'media.import',
            filePath: a2Wav,
            trackId: 'track-a2',
            startUs: 0,
            durationUs: 5_000_000,
          },
        },
        controller.signal,
      );

      const tlTracks = (
        currentHead.bundle!.timeline!['compositions'] as Record<string, Record<string, unknown>>
      )['root']!['tracks'] as Array<Record<string, unknown>>;
      const visTracks = (
        currentHead.bundle!.visual!['compositions'] as Record<string, Record<string, unknown>>
      )['root']!['tracks'] as Array<Record<string, unknown>>;
      const tlA1 = tlTracks.find((t) => t['id'] === 'track-1')!;
      const tlA2 = tlTracks.find((t) => t['id'] === 'track-a2')!;
      const visA1 = visTracks.find((t) => t['id'] === 'track-1')!;
      const visA2 = visTracks.find((t) => t['id'] === 'track-a2')!;
      // v0 SpikeProject / @joy-media/commands requires track.kind='video' with family='audio'
      expect(tlA1['kind']).toBe('video');
      expect(tlA1['family']).toBe('audio');
      expect(tlA2['kind']).toBe('video');
      expect(tlA2['family']).toBe('audio');
      // v1 JoyProjectV1 uses track.kind='audio' with family='audio'
      expect(visA1['kind']).toBe('audio');
      expect(visA1['family']).toBe('audio');
      expect(visA2['kind']).toBe('audio');
      expect(visA2['family']).toBe('audio');
      // BUG-P14-JC-08: Audio tracks append in ascending order (A1=0, A2=1) without bumping A1.
      expect(Number(tlA1['order'])).toBe(0);
      expect(Number(tlA2['order'])).toBe(1);
      expect(Number(visA1['order'])).toBe(0);
      expect(Number(visA2['order'])).toBe(1);
      // Persisted wire format keeps clip.kind='video' discriminant while universalTimeline,
      // visual.assets, and joy_project_inspect project true kind='audio' (aligned with v0/v1 schema).
      expect((tlA1['clips'] as Array<Record<string, unknown>>)[0]!['kind']).toBe('video');
      expect((tlA2['clips'] as Array<Record<string, unknown>>)[0]!['kind']).toBe('video');
      const universalItems = (
        currentHead.bundle!.visual!['universalTimeline'] as {
          items: Array<Record<string, unknown>>;
        }
      ).items;
      expect(universalItems.every((i) => i['elementKind'] === 'audio')).toBe(true);
      const inspected = await execRpc.inspectProject({}, controller.signal);
      const inspectedTracks = inspected['tracks'] as Array<{
        id: string;
        family: string;
        clips: Array<{ kind: string }>;
      }>;
      expect(inspectedTracks.find((t) => t.id === 'track-1')!.family).toBe('audio');
      expect(inspectedTracks.find((t) => t.id === 'track-a2')!.family).toBe('audio');
      expect(inspectedTracks.find((t) => t.id === 'track-1')!.clips[0]!.kind).toBe('audio');
      expect(inspectedTracks.find((t) => t.id === 'track-a2')!.clips[0]!.kind).toBe('audio');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('BUG-P11-JC-09: matchesActiveProjectAlias resolves title/slug aliases while rejecting unrelated project IDs', () => {
    expect(
      matchesActiveProjectAlias('hadii-p11-v123-not-that-candle', [
        'JOY Media — hadii-p11-v123-not-that-candle',
      ]),
    ).toBe(true);
    expect(
      matchesActiveProjectAlias('hadii-p11-v123-not-that-candle', [
        'hadii-p11-v123-not-that-candle-26934de2879f0335.joyproj',
      ]),
    ).toBe(true);
    expect(
      matchesActiveProjectAlias('other-project-id', ['JOY Media — hadii-p11-v123-not-that-candle']),
    ).toBe(false);
    // Distinct 16-hex folder-hash suffixes must never alias across sibling projects with the same stem
    expect(
      matchesActiveProjectAlias('my-film-2222222222222222.joyproj', [
        'my-film-1111111111111111.joyproj',
      ]),
    ).toBe(false);
    expect(
      matchesActiveProjectAlias('my-film-2222222222222222', ['my-film-1111111111111111.joyproj']),
    ).toBe(false);
    expect(
      matchesActiveProjectAlias('my-film-1111111111111111.joyproj', [
        'my-film-1111111111111111.joyproj',
      ]),
    ).toBe(true);
    expect(
      matchesActiveProjectAlias('my-film-1111111111111111', ['my-film-1111111111111111.joyproj']),
    ).toBe(true);
  });

  it('BUG-P11-JC-11: live media.import passes real parseFolderRecoveryRequest, sanitizes displayName, rejects 0-byte files, and reuses existing assets idempotently', async () => {
    const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const tmpRoot = mkdtempSync(join(tmpdir(), 'joy-live-p11-jc11-recovery-'));
    try {
      const folderRoot = join(tmpRoot, 'recovery-check-1111111111111111.joyproj');
      mkdirSync(join(folderRoot, 'assets'), { recursive: true });
      const sourceWav = join(tmpRoot, 'clip.wav');
      const emptyWav = join(tmpRoot, 'empty.wav');
      const wavBytes = Buffer.from('RIFF....WAVEfmt live-recovery-check');
      writeFileSync(sourceWav, wavBytes);
      writeFileSync(emptyWav, Buffer.alloc(0));

      const coordinator = createDesktopSkillCoordinator();
      coordinator.bindWindow({
        windowId: 114,
        title: 'JOY Media — Recovery Check',
        projectId: 'proj-recovery-check',
        workspaceState: 'Writable',
        browserWindow: createMockWindow(),
      });

      let currentHead: LiveProjectHeadLike = {
        projectId: 'proj-recovery-check',
        revision: 'rev-1',
        bundle: {
          visual: {
            schemaVersion: 1,
            id: 'proj-recovery-check',
            title: 'Recovery Check',
            rootCompositionId: 'root',
            assets: {},
            visualObjects: {},
            variables: {},
            markers: [],
            captionDocuments: {},
            pluginData: {},
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                pixelAspectRatio: { num: 1, den: 1 },
                frameRate: { num: 30, den: 1 },
                durationUs: 10_000_000,
                tracks: [
                  {
                    id: 'track-a1',
                    kind: 'audio',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    locked: false,
                    clips: [],
                  },
                ],
              },
            },
          },
          timeline: {
            schemaVersion: 0,
            id: 'proj-recovery-check',
            title: 'Recovery Check',
            rootCompositionId: 'root',
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                frameRate: { num: 30, den: 1 },
                durationUs: 10_000_000,
                tracks: [
                  {
                    id: 'track-a1',
                    kind: 'audio',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    clips: [],
                  },
                ],
              },
            },
          },
        },
      };

      const stageCalls: Array<{ action: string; assetId?: string; displayName?: string }> = [];
      let stageFolderAssetInvocations = 0;

      const execRpc = createLiveProjectHeadRpcExecutor({
        coordinator,
        projectsRoot: tmpRoot,
        resolveProjectFolderRoot: () => folderRoot,
        stageFolderAsset: async (input) => {
          stageFolderAssetInvocations++;
          return stageLiveMcpFolderAsset({
            ...input,
            restoreStream: async (_pid, req, mode) => {
              expect(mode).toBe('import');
              // Must pass the real IPC schema validator used by ProjectFolderRecovery!
              const parsed = parseFolderRecoveryRequest(req);
              expect(parsed).toBeDefined();
              stageCalls.push({
                action: req.action,
                ...(req.action === 'begin-import'
                  ? { assetId: req.assetId, displayName: req.displayName }
                  : {}),
              });
              const token = 'b'.repeat(48);
              if (req.action === 'begin-import') {
                // Real savedIdentity rejects duplicate assetId in head.bundle.visual.assets
                const existingAssets = currentHead.bundle!.visual!['assets'] as Record<
                  string,
                  unknown
                >;
                expect(Object.hasOwn(existingAssets, req.assetId)).toBe(false);
                return {
                  kind: 'begun',
                  token,
                  revision: req.expectedRevision,
                  sha256: req.sha256,
                  bytes: req.bytes,
                  assetId: req.assetId,
                };
              }
              if (req.action === 'append') {
                return {
                  kind: 'appended',
                  nextOffset: req.offset + Buffer.from(req.dataBase64, 'base64').byteLength,
                };
              }
              if (req.action === 'finish') {
                writeFileSync(join(folderRoot, 'assets', `${input.sha256}.bin`), wavBytes);
                return {
                  kind: 'added',
                  revision: input.expectedRevision,
                  sha256: input.sha256,
                  bytes: input.bytes,
                  assetId: input.assetId,
                };
              }
              return { kind: 'discarded' };
            },
          });
        },
        heads: {
          readHead: async () => currentHead,
          commit: async (req) => {
            const bundle = req.bundle as { visual: unknown; timeline: unknown };
            expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
            expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
            const nextRev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
            currentHead = {
              projectId: req.projectId,
              revision: nextRev,
              bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']>,
            };
            return { resultingRevision: nextRev };
          },
        },
      });

      const controller = new AbortController();

      // 0-byte file must be rejected before calling stageFolderAsset
      await expect(
        execRpc.applyEdit(
          {
            operation: {
              kind: 'media.import',
              filePath: emptyWav,
              trackId: 'track-a1',
            },
          },
          controller.signal,
        ),
      ).rejects.toThrow(/empty|0 bytes/i);
      expect(stageFolderAssetInvocations).toBe(0);

      // First import with dirty displayName (slashes, NUL, >255 chars) must sanitize & pass parseFolderRecoveryRequest
      const dirtyDisplayName = `nested/path\\${'a'.repeat(300)}\u0000.wav`;
      const first = await execRpc.applyEdit(
        {
          operation: {
            kind: 'media.import',
            filePath: sourceWav,
            displayName: dirtyDisplayName,
            trackId: 'track-a1',
            startUs: 0,
            durationUs: 2_000_000,
          },
        },
        controller.signal,
      );
      expect(first['ok']).toBe(true);
      expect(String(first['assetId'])).toMatch(/^folder-import-[a-f0-9]{32}$/u);
      expect(stageFolderAssetInvocations).toBe(1);
      expect(stageCalls.map((c) => c.action)).toEqual(['begin-import', 'append', 'finish']);
      expect(stageCalls[0]!.displayName!.length).toBeLessThanOrEqual(255);
      expect(stageCalls[0]!.displayName!).not.toMatch(/[\\/]/u);
      expect(stageCalls[0]!.displayName!.includes('\0')).toBe(false);
      expect(existsSync(String(first['stagedPath']))).toBe(true);

      // Second import of identical file must reuse existing assetId without re-calling stageFolderAsset
      const second = await execRpc.applyEdit(
        {
          operation: {
            kind: 'media.import',
            filePath: sourceWav,
            trackId: 'track-a1',
            startUs: 2_000_000,
            durationUs: 2_000_000,
          },
        },
        controller.signal,
      );
      expect(second['ok']).toBe(true);
      expect(second['assetId']).toBe(first['assetId']);
      expect(stageFolderAssetInvocations).toBe(1);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('BUG-P11-JC-13: aligns portrait 9:16 placementPreset Y with prepared-title, clamps xPx/yPx to ±100_000, and resolves joy-project-<sha256> projectFonts', async () => {
    const coordinator = createDesktopSkillCoordinator();
    coordinator.bindWindow({
      windowId: 115,
      title: 'JOY Media — Text Preset Bounds',
      projectId: 'proj-text-bounds',
      workspaceState: 'Writable',
      browserWindow: createMockWindow(),
    });

    const fontSha = 'c'.repeat(64);
    const projectFontFamily = `joy-project-${fontSha}`;
    let currentHead: LiveProjectHeadLike = {
      projectId: 'proj-text-bounds',
      revision: 'rev-1',
      bundle: {
        visual: {
          schemaVersion: 1,
          id: 'proj-text-bounds',
          title: 'Text Preset Bounds',
          rootCompositionId: 'root',
          assets: {
            'asset-font-1': {
              id: 'asset-font-1',
              kind: 'other',
              displayName: 'Custom.ttf',
              sha256: fontSha,
              bytes: 1024,
              descriptor: { mimeType: 'font/ttf' },
            },
          },
          projectFonts: {
            'font-custom': {
              id: 'font-custom',
              assetId: 'asset-font-1',
              sha256: fontSha,
              family: 'Custom Display',
            },
          },
          visualObjects: {},
          variables: {},
          markers: [],
          captionDocuments: {},
          pluginData: {},
          compositions: {
            root: {
              id: 'root',
              name: 'Main',
              width: 1080,
              height: 1920,
              pixelAspectRatio: { num: 1, den: 1 },
              frameRate: { num: 30, den: 1 },
              durationUs: 15_000_000,
              tracks: [
                {
                  id: 'track-v1',
                  kind: 'video',
                  family: 'visual',
                  name: 'V1',
                  order: 0,
                  enabled: true,
                  locked: false,
                  clips: [],
                },
              ],
            },
          },
        },
        timeline: {
          schemaVersion: 0,
          id: 'proj-text-bounds',
          title: 'Text Preset Bounds',
          rootCompositionId: 'root',
          compositions: {
            root: {
              id: 'root',
              name: 'Main',
              width: 1080,
              height: 1920,
              frameRate: { num: 30, den: 1 },
              durationUs: 15_000_000,
              tracks: [
                {
                  id: 'track-v1',
                  kind: 'video',
                  family: 'visual',
                  name: 'V1',
                  order: 0,
                  enabled: true,
                  clips: [],
                },
              ],
            },
          },
        },
      },
    };

    const execRpc = createLiveProjectHeadRpcExecutor({
      coordinator,
      projectsRoot: null,
      heads: {
        readHead: async () => currentHead,
        commit: async (req) => {
          const bundle = req.bundle as { visual: unknown; timeline: unknown };
          expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
          expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
          const nextRev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
          currentHead = {
            projectId: req.projectId,
            revision: nextRev,
            bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']>,
          };
          return { resultingRevision: nextRev };
        },
      },
    });

    const controller = new AbortController();
    const expectedPresets: ReadonlyArray<readonly [string, number]> = [
      ['top', 240],
      ['upper', 320],
      ['center', 960],
      ['lower-third', 1320],
      ['bottom', 1360],
    ];
    for (const [preset, expectedY] of expectedPresets) {
      const res = await execRpc.applyEdit(
        {
          operation: {
            kind: 'text.insertTemplate',
            trackId: 'track-v1',
            content: `Preset ${preset}`,
            placementPreset: preset,
            fontFamily: projectFontFamily,
            startUs: 0,
            durationUs: 1_000_000,
          },
        },
        controller.signal,
      );
      expect(res['ok']).toBe(true);
      const obj = (
        currentHead.bundle!.visual!['visualObjects'] as Record<string, Record<string, unknown>>
      )[String(res['objectId'])]!;
      expect((obj['transform'] as Record<string, unknown>)['y']).toBe(expectedY);
      expect((obj['textStyle'] as Record<string, unknown>)['fontFamily']).toBe(projectFontFamily);
    }

    // Out-of-range xPx / yPx must clamp to ±100_000 and still pass validateJoyProjectV1
    const clamped = await execRpc.applyEdit(
      {
        operation: {
          kind: 'text.insertTemplate',
          trackId: 'track-v1',
          content: 'Clamped',
          xPx: 250_000,
          yPx: -250_000,
          startUs: 0,
          durationUs: 1_000_000,
        },
      },
      controller.signal,
    );
    expect(clamped['ok']).toBe(true);
    const clampedObj = (
      currentHead.bundle!.visual!['visualObjects'] as Record<string, Record<string, unknown>>
    )[String(clamped['objectId'])]!;
    expect((clampedObj['transform'] as Record<string, unknown>)['x']).toBe(100_000);
    expect((clampedObj['transform'] as Record<string, unknown>)['y']).toBe(-100_000);
  });

  it('P0-1, P1-3 & P2-1: supports schema-valid PropertyAnimationV2 motion keyframes, timeline.splitClip, text.setStyle with highlightSpans, and inspect parity', async () => {
    const coordinator = createDesktopSkillCoordinator();
    coordinator.bindWindow({
      windowId: 116,
      title: 'JOY Media — Motion Split Style Parity',
      projectId: 'proj-motion-split',
      workspaceState: 'Writable',
      browserWindow: createMockWindow(),
    });

    let currentHead: LiveProjectHeadLike = {
      projectId: 'proj-motion-split',
      revision: 'rev-1',
      bundle: {
        visual: {
          schemaVersion: 1,
          id: 'proj-motion-split',
          title: 'Motion Split Style Parity',
          rootCompositionId: 'root',
          assets: {
            'asset-video-1': {
              id: 'asset-video-1',
              kind: 'video',
              displayName: 'shot-01.mp4',
              sha256: 'd'.repeat(64),
              bytes: 4096,
              descriptor: { mimeType: 'video/mp4', durationUs: 6_000_000 },
            },
          },
          visualObjects: {
            'media-controller-clip-hero': {
              id: 'media-controller-clip-hero',
              kind: 'image',
              assetId: 'asset-video-1',
              transform: {
                x: 540,
                y: 960,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                opacity: 1,
                crop: { left: 0, top: 0, right: 0, bottom: 0 },
              },
            },
          },
          variables: {},
          markers: [],
          captionDocuments: {},
          pluginData: {},
          compositions: {
            root: {
              id: 'root',
              name: 'Main',
              width: 1080,
              height: 1920,
              pixelAspectRatio: { num: 1, den: 1 },
              frameRate: { num: 30, den: 1 },
              durationUs: 10_000_000,
              tracks: [
                {
                  id: 'track-v1',
                  kind: 'video',
                  family: 'visual',
                  name: 'V1',
                  order: 1,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      id: 'clip-hero',
                      kind: 'video',
                      assetId: 'asset-video-1',
                      startUs: 1_000_000,
                      durationUs: 4_000_000,
                      sourceInUs: 500_000,
                    },
                  ],
                },
                {
                  id: 'track-a1',
                  kind: 'audio',
                  family: 'audio',
                  name: 'Audio 1',
                  order: 0,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      id: 'clip-audio-unlinked',
                      kind: 'video',
                      assetId: 'missing-audio-asset',
                      startUs: 0,
                      durationUs: 2_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
          universalTimeline: {
            schemaVersion: 1,
            items: [
              {
                id: 'clip-hero',
                compositionId: 'root',
                trackId: 'track-v1',
                elementKind: 'video',
                startUs: 1_000_000,
                durationUs: 4_000_000,
                sourceInUs: 500_000,
                source: { kind: 'asset', id: 'asset-video-1' },
                withinTrackOrder: 0,
              },
            ],
          },
        },
        timeline: {
          schemaVersion: 0,
          id: 'proj-motion-split',
          title: 'Motion Split Style Parity',
          rootCompositionId: 'root',
          compositions: {
            root: {
              id: 'root',
              name: 'Main',
              width: 1080,
              height: 1920,
              frameRate: { num: 30, den: 1 },
              durationUs: 10_000_000,
              tracks: [
                {
                  id: 'track-v1',
                  kind: 'video',
                  family: 'visual',
                  name: 'V1',
                  order: 1,
                  enabled: true,
                  clips: [
                    {
                      id: 'clip-hero',
                      kind: 'video',
                      assetId: 'asset-video-1',
                      startUs: 1_000_000,
                      durationUs: 4_000_000,
                      sourceInUs: 500_000,
                    },
                  ],
                },
                {
                  id: 'track-a1',
                  kind: 'video',
                  family: 'audio',
                  name: 'Audio 1',
                  order: 0,
                  enabled: true,
                  clips: [
                    {
                      id: 'clip-audio-unlinked',
                      kind: 'video',
                      assetId: 'missing-audio-asset',
                      startUs: 0,
                      durationUs: 2_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    };

    const execRpc = createLiveProjectHeadRpcExecutor({
      coordinator,
      projectsRoot: null,
      heads: {
        readHead: async () => currentHead,
        commit: async (req) => {
          const bundle = req.bundle as { visual: unknown; timeline: unknown };
          expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
          expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
          const nextRev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
          currentHead = {
            projectId: req.projectId,
            revision: nextRev,
            bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']>,
          };
          return { resultingRevision: nextRev };
        },
      },
    });

    const controller = new AbortController();

    // 1. Canonical MCP motion.setKeyframe payload (with binding + key + bezier)
    const kf1 = await execRpc.applyEdit(
      {
        operation: {
          kind: 'motion.setKeyframe',
          binding: {
            ownerKind: 'visual-object',
            ownerId: 'media-controller-clip-hero',
            propertyId: 'opacity',
            timeDomain: 'composition',
          },
          key: {
            kind: 'scalar',
            timeUs: 1_000_000,
            value: 0,
            interpolation: 'bezier',
            bezier: { x1: 0.25, y1: 0.1, x2: 0.25, y2: 1 },
          },
        },
      },
      controller.signal,
    );
    expect(kf1['ok']).toBe(true);

    // 2. Shorthand flat motion.setKeyframe resolving clipId -> media-controller-<clipId> + ease-out -> eased
    const kf2 = await execRpc.applyEdit(
      {
        operation: {
          kind: 'motion.setKeyframe',
          clipId: 'clip-hero',
          property: 'opacity',
          timeUs: 2_500_000,
          value: 1,
          interpolation: 'ease-out',
        },
      },
      controller.signal,
    );
    expect(kf2['ok']).toBe(true);
    expect(kf2['ownerId']).toBe('media-controller-clip-hero');

    const propAnims = currentHead.bundle!.visual!['propertyAnimations'] as Record<
      string,
      Record<string, unknown>
    >;
    expect(Array.isArray(propAnims)).toBe(false);
    const opacityKey = 'visual-object::media-controller-clip-hero::opacity::composition';
    expect(propAnims[opacityKey]).toBeDefined();
    const opacityKeyframes = (
      (propAnims[opacityKey]!['value'] as Record<string, unknown>)['curve'] as {
        keyframes: Array<Record<string, unknown>>;
      }
    ).keyframes;
    expect(opacityKeyframes).toEqual([
      {
        timeUs: 1_000_000,
        value: 0,
        interpolation: 'bezier',
        bezier: { x1: 0.25, y1: 0.1, x2: 0.25, y2: 1 },
      },
      {
        timeUs: 2_500_000,
        value: 1,
        interpolation: 'eased',
      },
    ]);

    // 3. Inspection parity: visualObjectId, animations, audio fallback kind, visualObjects clip binding
    const inspected = await execRpc.inspectProject({}, controller.signal);
    const inspectedTracks = inspected['tracks'] as Array<{
      id: string;
      clips: Array<Record<string, unknown>>;
    }>;
    const heroClip = inspectedTracks.find((t) => t.id === 'track-v1')!.clips[0]!;
    expect(heroClip['visualObjectId']).toBe('media-controller-clip-hero');
    expect(heroClip['animations']).toHaveLength(1);
    const unlinkedAudioClip = inspectedTracks.find((t) => t.id === 'track-a1')!.clips[0]!;
    expect(unlinkedAudioClip['kind']).toBe('audio');
    const inspectedVOs = inspected['visualObjects'] as Array<Record<string, unknown>>;
    const heroVO = inspectedVOs.find((vo) => vo['id'] === 'media-controller-clip-hero')!;
    expect(heroVO).toMatchObject({
      id: 'media-controller-clip-hero',
      clipId: 'clip-hero',
      trackId: 'track-v1',
      startUs: 1_000_000,
      durationUs: 4_000_000,
    });
    expect(heroVO['animations']).toHaveLength(1);

    // 4. Remove both keyframes -> map entry deleted so normalizeCurveV1 never sees empty array
    await execRpc.applyEdit(
      {
        operation: {
          kind: 'motion.removeKeyframe',
          clipId: 'clip-hero',
          property: 'opacity',
          timeUs: 1_000_000,
        },
      },
      controller.signal,
    );
    await execRpc.applyEdit(
      {
        operation: {
          kind: 'motion.removeKeyframe',
          binding: {
            ownerKind: 'visual-object',
            ownerId: 'media-controller-clip-hero',
            propertyId: 'opacity',
            timeDomain: 'composition',
          },
          timeUs: 2_500_000,
        },
      },
      controller.signal,
    );
    expect(
      Object.keys(currentHead.bundle!.visual!['propertyAnimations'] as Record<string, unknown>),
    ).toEqual([]);

    // 5. timeline.splitClip splits clip cleanly across timeline, visual, and universalTimeline
    const split = await execRpc.applyEdit(
      {
        operation: {
          kind: 'timeline.splitClip',
          clipId: 'clip-hero',
          atUs: 2_500_000,
          newClipId: 'clip-hero-part2',
        },
      },
      controller.signal,
    );
    expect(split['ok']).toBe(true);
    expect(split['newClipId']).toBe('clip-hero-part2');
    const tlV1Clips = (
      (currentHead.bundle!.timeline!['compositions'] as Record<string, Record<string, unknown>>)[
        'root'
      ]!['tracks'] as Array<Record<string, unknown>>
    ).find((t) => t['id'] === 'track-v1')!['clips'] as Array<Record<string, unknown>>;
    expect(tlV1Clips).toHaveLength(2);
    expect(tlV1Clips[0]).toMatchObject({
      id: 'clip-hero',
      startUs: 1_000_000,
      durationUs: 1_500_000,
      sourceInUs: 500_000,
    });
    expect(tlV1Clips[1]).toMatchObject({
      id: 'clip-hero-part2',
      startUs: 2_500_000,
      durationUs: 2_500_000,
      sourceInUs: 2_000_000,
    });

    // 6. text.insertTemplate + text.setStyle with highlightSpans
    const insertedText = await execRpc.applyEdit(
      {
        operation: {
          kind: 'text.insertTemplate',
          trackId: 'track-v1',
          content: 'IGNITE THE FRAME NOW',
          startUs: 0,
          durationUs: 2_000_000,
        },
      },
      controller.signal,
    );
    expect(insertedText['ok']).toBe(true);
    const textObjId = String(insertedText['objectId']);
    const styled = await execRpc.applyEdit(
      {
        operation: {
          kind: 'text.setStyle',
          objectId: textObjId,
          fontSizePx: 84,
          fontWeight: 900,
          color: '#FFFFFF',
          highlightSpans: [{ word: 'FRAME', color: '#E5A93B' }],
        },
      },
      controller.signal,
    );
    expect(styled['ok']).toBe(true);
    expect(styled['operationKind']).toBe('text.setStyle');
    const styledObj = (
      currentHead.bundle!.visual!['visualObjects'] as Record<string, Record<string, unknown>>
    )[textObjId]!;
    expect((styledObj['textStyle'] as Record<string, unknown>)['fontSizePx']).toBe(84);
    const styledBlocks = (
      styledObj['textDocument'] as {
        blocks: Array<{ runs: Array<{ text: string; style?: { highlightColor?: string } }> }>;
      }
    ).blocks;
    expect(
      styledBlocks[0]!.runs.some(
        (r) => r.text === 'FRAME' && r.style?.highlightColor === '#E5A93B',
      ),
    ).toBe(true);
  });

  it('S1, S4, S6, S7 & P3-3: executes atomic batched joy_edit operations[] in 1 readHead/1 commit/1 undo, supports zero-blocking importLocalFile, joy_render, compact header, and joy.timeline.clipObjects.v1', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createHash } = await import('node:crypto');

    const tmpRoot = mkdtempSync(join(tmpdir(), 'joy-live-s1-batch-'));
    try {
      const folderRoot = join(tmpRoot, 'batch-proj-aaaaaaaaaaaaaaaa.joyproj');
      mkdirSync(join(folderRoot, 'assets'), { recursive: true });
      const wavPath = join(tmpRoot, 'score.wav');
      const wavBytes = Buffer.from('RIFF....WAVEfmt batched-speed-test');
      const wavSha = createHash('sha256').update(wavBytes).digest('hex');
      writeFileSync(wavPath, wavBytes);

      const coordinator = createDesktopSkillCoordinator();
      coordinator.bindWindow({
        windowId: 201,
        title: 'JOY Media — Batch Speed',
        projectId: 'proj-batch-speed',
        workspaceState: 'Writable',
        browserWindow: createMockWindow(),
      });

      let currentHead: LiveProjectHeadLike = {
        projectId: 'proj-batch-speed',
        revision: 'rev-1',
        bundle: {
          visual: {
            schemaVersion: 1,
            id: 'proj-batch-speed',
            title: 'Batch Speed',
            rootCompositionId: 'root',
            assets: {},
            visualObjects: {
              'legacy-text-obj': {
                id: 'legacy-text-obj',
                kind: 'text',
                text: 'Legacy Clip Map',
                transform: {
                  x: 540,
                  y: 960,
                  scaleX: 1,
                  scaleY: 1,
                  rotationDeg: 0,
                  opacity: 1,
                  crop: { left: 0, top: 0, right: 0, bottom: 0 },
                },
              },
            },
            variables: {},
            markers: [],
            captionDocuments: {},
            pluginData: {
              'joy.timeline.clipObjects.v1': {
                'legacy-clip-1': 'legacy-text-obj',
              },
            },
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                pixelAspectRatio: { num: 1, den: 1 },
                frameRate: { num: 30, den: 1 },
                durationUs: 10_000_000,
                tracks: [
                  {
                    id: 'track-v1',
                    kind: 'video',
                    family: 'visual',
                    name: 'V1',
                    order: 1,
                    enabled: true,
                    locked: false,
                    clips: [
                      {
                        id: 'legacy-clip-1',
                        kind: 'video',
                        assetId: 'joy.text:clean-title',
                        startUs: 0,
                        durationUs: 1_000_000,
                        sourceInUs: 0,
                      },
                    ],
                  },
                ],
              },
            },
          },
          timeline: {
            schemaVersion: 0,
            id: 'proj-batch-speed',
            title: 'Batch Speed',
            rootCompositionId: 'root',
            compositions: {
              root: {
                id: 'root',
                name: 'Main',
                width: 1080,
                height: 1920,
                frameRate: { num: 30, den: 1 },
                durationUs: 10_000_000,
                tracks: [
                  {
                    id: 'track-v1',
                    kind: 'video',
                    family: 'visual',
                    name: 'V1',
                    order: 1,
                    enabled: true,
                    locked: false,
                    clips: [
                      {
                        id: 'legacy-clip-1',
                        kind: 'video',
                        assetId: 'joy.text:clean-title',
                        startUs: 0,
                        durationUs: 1_000_000,
                        sourceInUs: 0,
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      };

      let readCount = 0;
      let commitCount = 0;
      let notifyCount = 0;
      let importLocalFileCalls = 0;
      let legacyStageCalls = 0;

      const execRpc = createLiveProjectHeadRpcExecutor({
        coordinator,
        projectsRoot: tmpRoot,
        resolveProjectFolderRoot: () => folderRoot,
        importLocalFile: async (input) => {
          importLocalFileCalls += 1;
          const dest = join(folderRoot, 'assets', `${wavSha}.bin`);
          writeFileSync(dest, wavBytes);
          return {
            ok: true,
            assetId: input.assetId,
            sha256: wavSha,
            bytes: wavBytes.byteLength,
            stagedPath: dest,
          };
        },
        stageFolderAsset: async () => {
          legacyStageCalls += 1;
          return { ok: true };
        },
        runHeadlessRender: async (input) => ({
          outputPath: input.outputPath,
          durationSec: 24,
          bytes: 1_048_576,
          width: input.width ?? 1080,
          height: input.height ?? 1920,
          fps: input.fps ?? 30,
        }),
        onHeadCommitted: () => {
          notifyCount += 1;
        },
        heads: {
          readHead: async () => {
            readCount += 1;
            return currentHead;
          },
          commit: async (req) => {
            commitCount += 1;
            const bundle = req.bundle as { visual: unknown; timeline: unknown };
            expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
            expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
            const nextRev = `rev-${Number(currentHead.revision.split('-')[1]) + 1}`;
            currentHead = {
              projectId: req.projectId,
              revision: nextRev,
              bundle: req.bundle as NonNullable<LiveProjectHeadLike['bundle']>,
            };
            return { resultingRevision: nextRev };
          },
        },
      });

      const controller = new AbortController();

      // Verify P3-3: joy.timeline.clipObjects.v1 is resolved in inspectProject
      const initialInspect = await execRpc.inspectProject({}, controller.signal);
      const v1Clips = (
        initialInspect['tracks'] as Array<{ id: string; clips: Array<Record<string, unknown>> }>
      ).find((t) => t.id === 'track-v1')!.clips;
      expect(v1Clips[0]!['visualObjectId']).toBe('legacy-text-obj');

      // Reset counters before measuring the 10-op atomic batch
      readCount = 0;
      commitCount = 0;
      notifyCount = 0;

      const batchRes = await execRpc.applyEdit(
        {
          idempotencyKey: 'batch-10-ops',
          operations: [
            { kind: 'composition.setDuration', durationUs: 24_000_000 },
            { kind: 'timeline.addTrack', trackId: 'track-a1', name: 'A1', family: 'audio' },
            {
              kind: 'media.import',
              filePath: wavPath,
              trackId: 'track-a1',
              startUs: 0,
              durationUs: 12_000_000,
            },
            {
              kind: 'text.insertTemplate',
              trackId: 'track-v1',
              content: 'Card 1',
              startUs: 1_000_000,
              durationUs: 3_000_000,
              placementPreset: 'upper',
            },
            {
              kind: 'text.insertTemplate',
              trackId: 'track-v1',
              content: 'Card 2',
              startUs: 4_000_000,
              durationUs: 3_000_000,
              placementPreset: 'center',
            },
            {
              kind: 'text.insertTemplate',
              trackId: 'track-v1',
              content: 'Card 3',
              startUs: 7_000_000,
              durationUs: 3_000_000,
              placementPreset: 'lower-third',
            },
            {
              kind: 'text.insertTemplate',
              trackId: 'track-v1',
              content: 'Card 4',
              startUs: 10_000_000,
              durationUs: 3_000_000,
              placementPreset: 'bottom',
            },
            {
              kind: 'text.insertTemplate',
              trackId: 'track-v1',
              content: 'Card 5',
              startUs: 13_000_000,
              durationUs: 3_000_000,
              placementPreset: 'top',
            },
            {
              kind: 'motion.setKeyframe',
              objectId: 'legacy-text-obj',
              propertyId: 'opacity',
              timeUs: 0,
              value: 1,
            },
            { kind: 'marker.add', timeUs: 12_000_000, label: 'Midpoint' },
          ],
        },
        controller.signal,
      );

      expect(batchRes['ok']).toBe(true);
      expect(batchRes['appliedCount']).toBe(10);
      expect(batchRes['operationKind']).toBe('batch');
      expect((batchRes['results'] as unknown[]).length).toBe(10);
      // Exactly 1 readHead, 1 commit, 1 notification, 1 fast worker import, 0 legacy base64 chunk stages
      expect(readCount).toBe(1);
      expect(commitCount).toBe(1);
      expect(notifyCount).toBe(1);
      expect(importLocalFileCalls).toBe(1);
      expect(legacyStageCalls).toBe(0);

      // Atomic rollback on mid-batch error: 0 commits!
      const commitsBeforeFail = commitCount;
      await expect(
        execRpc.applyEdit(
          {
            operations: [
              { kind: 'marker.add', timeUs: 5_000_000, label: 'Should rollback' },
              { kind: 'timeline.removeClip', clipId: 'nonexistent-clip' },
            ],
          },
          controller.signal,
        ),
      ).rejects.toThrow(/not found/i);
      expect(commitCount).toBe(commitsBeforeFail);

      // Bounds validation: 0 ops, >32 ops, and ambiguous dual operation+operations rejected (P3-2)
      await expect(execRpc.applyEdit({ operations: [] }, controller.signal)).rejects.toThrow(
        /between 1 and 32/i,
      );
      await expect(
        execRpc.applyEdit(
          {
            operation: { kind: 'marker.add', timeUs: 1000 },
            operations: [{ kind: 'marker.add', timeUs: 2000 }],
          },
          controller.signal,
        ),
      ).rejects.toThrow(/not both/i);
      await expect(
        execRpc.applyEdit(
          {
            operations: Array.from({ length: 33 }, (_, i) => ({
              kind: 'marker.add',
              timeUs: i * 1000,
            })),
          },
          controller.signal,
        ),
      ).rejects.toThrow(/between 1 and 32/i);

      // Single undo reverts the ENTIRE 10-op batch atomically!
      const undone = await execRpc.undoEdit({}, controller.signal);
      expect(undone['ok']).toBe(true);
      expect((currentHead.bundle!.visual!['markers'] as unknown[]).length).toBe(0);

      // P3-1: Importing then re-importing identical file reuses existing asset without calling importLocalFile twice
      await execRpc.applyEdit(
        {
          operation: {
            kind: 'timeline.addTrack',
            trackId: 'track-a1-reuse',
            name: 'A1 Reuse',
            family: 'audio',
          },
        },
        controller.signal,
      );
      const callsBeforeFirst = importLocalFileCalls;
      const firstImport = await execRpc.applyEdit(
        {
          operation: {
            kind: 'media.import',
            filePath: wavPath,
            trackId: 'track-a1-reuse',
            startUs: 0,
            durationUs: 5_000_000,
          },
        },
        controller.signal,
      );
      expect(firstImport['ok']).toBe(true);
      expect(importLocalFileCalls).toBe(callsBeforeFirst + 1);
      const secondImport = await execRpc.applyEdit(
        {
          operation: {
            kind: 'media.import',
            filePath: wavPath,
            trackId: 'track-a1-reuse',
            startUs: 5_000_000,
            durationUs: 5_000_000,
          },
        },
        controller.signal,
      );
      expect(secondImport['ok']).toBe(true);
      expect(secondImport['assetId']).toBe(firstImport['assetId']);
      expect(importLocalFileCalls).toBe(callsBeforeFirst + 1);

      // Live MCP HTTP server exposes joy_render + compact header + validates outputPath safely
      const bridge = await startJoyLiveMcpBridge({
        coordinator,
        rpc: execRpc,
        writeApprovalPolicy: 'auto-apply-reversible',
      });
      try {
        const listRes = await rpcCall(bridge, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
        const tools = (listRes.json['result'] as { tools: Array<{ name: string }> }).tools;
        expect(tools.some((t) => t.name === 'joy_render')).toBe(true);

        const compact = await bridge.getCompactProjectHeader?.();
        expect(compact?.header).toContain('[JOY Live Project Header]');
        expect(compact?.header).toContain('projectId=proj-batch-speed');
        expect(compact?.header).toContain('operations:[...]');

        const badRender = await rpcCall(bridge, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'joy_render',
            arguments: { outputPath: 'relative/output.mp4' },
          },
        });
        expect((badRender.json['result'] as { isError?: boolean }).isError).toBe(true);

        const outMp4 = join(tmpRoot, 'final-render.mp4');
        const goodRender = await rpcCall(bridge, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'joy_render',
            arguments: { outputPath: outMp4, profile: 'encode' },
          },
        });
        const renderContent = JSON.parse(
          (goodRender.json['result'] as { content: Array<{ text: string }> }).content[0]!.text,
        ) as Record<string, unknown>;
        expect(renderContent).toMatchObject({
          ok: true,
          outputPath: outMp4,
          durationSec: 24,
          bytes: 1_048_576,
          width: 1080,
          height: 1920,
          fps: 30,
        });
      } finally {
        await bridge.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('BUG-P12-JC-01..04: emits valid catalog templateId + joy.timelineElementKinds, converts clip timeDomain + preserves eased interpolation, chains outputRef->ownerRef, and centers numeric yPx', async () => {
    const projectId = 'proj-p12-fixes';
    let currentHead = {
      projectId,
      revision: 'rev-0',
      bundle: {
        timeline: {
          id: projectId,
          rootCompositionId: 'comp-main',
          compositions: {
            'comp-main': {
              id: 'comp-main',
              width: 1080,
              height: 1920,
              frameRate: { num: 30, den: 1 },
              durationUs: 24_000_000,
              tracks: [
                {
                  id: 'track-0',
                  kind: 'video',
                  family: 'visual',
                  name: 'V1',
                  order: 0,
                  enabled: true,
                  clips: [],
                },
              ],
            },
          },
        },
        visual: {
          schemaVersion: 1,
          id: projectId,
          title: 'P12 Fixes',
          updatedAt: '2026-12-24T00:00:00.000Z',
          rootCompositionId: 'comp-main',
          compositions: {
            'comp-main': {
              id: 'comp-main',
              name: 'Main',
              width: 1080,
              height: 1920,
              pixelAspectRatio: { num: 1, den: 1 },
              frameRate: { num: 30, den: 1 },
              durationUs: 24_000_000,
              tracks: [
                {
                  id: 'track-0',
                  kind: 'video',
                  family: 'visual',
                  name: 'V1',
                  order: 0,
                  enabled: true,
                  clips: [],
                },
              ],
            },
          },
          assets: {},
          visualObjects: {},
          variables: {},
          markers: [],
          captionDocuments: {},
          pluginData: {},
          universalTimeline: { items: [] },
        },
      },
    };

    const coordinator = createDesktopSkillCoordinator();
    coordinator.bindWindow({
      windowId: 202,
      title: 'JOY Media — P12 Fixes',
      projectId,
      workspaceState: 'Writable',
      browserWindow: createMockWindow(),
    });
    const execRpc = createLiveProjectHeadRpcExecutor({
      coordinator,
      projectsRoot: 'E:\\tmp',
      resolveProjectFolderRoot: () => 'E:\\tmp\\p12-fixes.joyproj',
      heads: {
        readHead: async () => currentHead as LiveProjectHeadLike,
        commit: async (req) => {
          const bundle = req.bundle as { visual: unknown; timeline: unknown };
          expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
          expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
          currentHead = {
            ...currentHead,
            revision: 'rev-1',
            bundle: req.bundle as typeof currentHead.bundle,
          };
          return { resultingRevision: 'rev-1' };
        },
      },
    });

    const controller = new AbortController();
    const res = await execRpc.applyEdit(
      {
        idempotencyKey: 'p12-batch-fix',
        operations: [
          {
            id: 'add-v3',
            kind: 'timeline.addTrack',
            trackId: 'track-v3',
            name: 'V3',
            family: 'visual',
          },
          {
            id: 'card-b1',
            kind: 'text.insertTemplate',
            trackId: 'track-v3',
            content: 'You already decided.',
            startUs: 0,
            durationUs: 2_400_000,
            xPx: 540,
            yPx: 300,
            fontSizePx: 74,
            outputRef: { kind: 'visual-object', ref: 'b1' },
          },
          {
            id: 'card-b4',
            kind: 'text.insertTemplate',
            trackId: 'track-v3',
            templateId: 'nonexistent-template-alias',
            content: 'Execute the\nsentence.',
            startUs: 12_450_000,
            durationUs: 4_150_000,
            xPx: 540,
            yPx: 1350,
            fontSizePx: 70,
            accentWord: 'sentence.',
            accentColor: '#16C784',
            outputRef: { kind: 'visual-object', ref: 'b4' },
          },
          {
            id: 'card-top-anchor',
            kind: 'text.insertTemplate',
            trackId: 'track-v3',
            content: 'Top anchored',
            startUs: 20_000_000,
            durationUs: 2_000_000,
            xPx: 540,
            yPx: 300,
            anchorY: 'top',
          },
          {
            id: 'kf-b4-in',
            dependsOn: ['card-b4'],
            kind: 'motion.setKeyframe',
            binding: {
              ownerKind: 'visual-object',
              ownerRef: { kind: 'visual-object', ref: 'b4' },
              propertyId: 'opacity',
              timeDomain: 'clip',
            },
            key: { kind: 'scalar', timeUs: 200_000, value: 1, interpolation: 'eased' },
          },
        ],
      },
      controller.signal,
    );

    expect(res['ok']).toBe(true);
    const results = res['results'] as Array<Record<string, unknown>>;
    const b1ClipId = String(results[1]!['clipId']);
    const b1ObjId = String(results[1]!['objectId']);
    const b4ClipId = String(results[2]!['clipId']);
    const b4ObjId = String(results[2]!['objectId']);
    const topObjId = String(results[3]!['objectId']);

    const visual = currentHead.bundle.visual as Record<string, unknown>;
    const pd = visual['pluginData'] as Record<string, Record<string, string>>;
    const tlTracks = (
      currentHead.bundle.timeline.compositions['comp-main'].tracks as Array<{
        id: string;
        clips: Array<{ id: string; assetId: string }>;
      }>
    ).find((t) => t.id === 'track-v3')!.clips;

    // BUG-P12-JC-01/02: valid catalog templateId (never hero-title) + joy.timelineElementKinds['text']
    expect(tlTracks.find((c) => c.id === b1ClipId)?.assetId).toBe('joy.text:clean-title');
    expect(tlTracks.find((c) => c.id === b4ClipId)?.assetId).toBe('joy.text:highlight-word');
    expect(pd['joy.timelineElementKinds']?.[b1ClipId]).toBe('text');
    expect(pd['joy.timelineElementKinds']?.[b4ClipId]).toBe('text');

    // BUG-P12-JC-04: numeric yPx centers vertically by default, while anchorY:'top' preserves raw yPx
    const objs = visual['visualObjects'] as Record<string, { transform: { y: number } }>;
    expect(objs[b1ObjId]!.transform.y).toBeLessThan(270);
    expect(objs[b1ObjId]!.transform.y).toBeGreaterThan(235);
    expect(objs[b4ObjId]!.transform.y).toBeLessThan(1285);
    expect(objs[b4ObjId]!.transform.y).toBeGreaterThan(1245);
    expect(objs[topObjId]!.transform.y).toBe(300);

    // BUG-P12-JC-03 + outputRef->ownerRef: clip-local 200_000 on clip@12_450_000 -> composition 12_650_000 with eased interpolation
    const anims = visual['propertyAnimations'] as Record<
      string,
      {
        binding: { timeDomain: string };
        value: {
          curve: { keyframes: Array<{ timeUs: number; value: number; interpolation: string }> };
        };
      }
    >;
    const b4Anim = Object.values(anims).find((a) => JSON.stringify(a).includes(b4ObjId));
    expect(b4Anim).toBeDefined();
    expect(b4Anim!.binding.timeDomain).toBe('composition');
    expect(b4Anim!.value.curve.keyframes).toEqual([
      { timeUs: 12_650_000, value: 1, interpolation: 'eased' },
    ]);

    // Carbon review P2: duplicate operation id in Live MCP operations[] must reject cleanly
    await expect(
      execRpc.applyEdit(
        {
          idempotencyKey: 'dup-op-id-reject',
          operations: [
            { id: 'dup-1', kind: 'marker.add', timeUs: 1_000_000, label: 'First' },
            { id: 'dup-1', kind: 'marker.add', timeUs: 2_000_000, label: 'Second' },
          ],
        },
        controller.signal,
      ),
    ).rejects.toThrow(/Duplicate operation id/i);
  });

  it('BUG-P14-JC-04..08: persists openfilm-0.1 scene documents, cleans up orphaned visualObjects on timeline.removeClip, supports multi-step joy_undo, handles joy_scene_write_html over HTTP MCP, and appends audio tracks at maxAudioOrder + 1', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'joy-p14-fixes-'));
    try {
      const sceneDir = join(tmpRoot, 'v123-captions-scene');
      mkdirSync(sceneDir, { recursive: true });
      const largeCss = `/* ${'a'.repeat(600 * 1024)} */\n.caption { color: #f2c94c; }`;
      writeFileSync(join(sceneDir, 'styles.css'), largeCss, 'utf8');
      writeFileSync(
        join(sceneDir, 'scene.json'),
        JSON.stringify({ id: 'v123-captions', title: 'V123 Captions', fps: 30 }),
        'utf8',
      );
      writeFileSync(
        join(sceneDir, 'index.html'),
        '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Price of Noise</h1></body></html>',
        'utf8',
      );

      const projectId = 'proj-p14-jc';
      let revCounter = 0;
      let currentHead = {
        projectId,
        revision: 'rev-0',
        bundle: {
          timeline: {
            id: projectId,
            rootCompositionId: 'comp-main',
            compositions: {
              'comp-main': {
                id: 'comp-main',
                width: 1080,
                height: 1920,
                frameRate: { num: 30, den: 1 },
                durationUs: 10_000_000,
                tracks: [
                  {
                    id: 'track-v1',
                    kind: 'video',
                    family: 'visual',
                    name: 'V1',
                    order: 0,
                    enabled: true,
                    clips: [],
                  },
                  {
                    id: 'track-a1',
                    kind: 'video',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    clips: [],
                  },
                ],
              },
            },
          },
          visual: {
            schemaVersion: 1,
            id: projectId,
            title: 'P14 Fixes',
            updatedAt: '2026-12-25T00:00:00.000Z',
            rootCompositionId: 'comp-main',
            compositions: {
              'comp-main': {
                id: 'comp-main',
                name: 'Main',
                width: 1080,
                height: 1920,
                pixelAspectRatio: { num: 1, den: 1 },
                frameRate: { num: 30, den: 1 },
                durationUs: 10_000_000,
                tracks: [
                  {
                    id: 'track-v1',
                    kind: 'video',
                    family: 'visual',
                    name: 'V1',
                    order: 0,
                    enabled: true,
                    clips: [],
                  },
                  {
                    id: 'track-a1',
                    kind: 'audio',
                    family: 'audio',
                    name: 'Audio 1',
                    order: 0,
                    enabled: true,
                    clips: [],
                  },
                ],
              },
            },
            timelineTrackDeck: {
              schemaVersion: 1,
              rows: [
                {
                  compositionId: 'comp-main',
                  trackId: 'track-v1',
                  family: 'visual',
                  name: 'V1',
                  order: 0,
                  enabled: true,
                  locked: false,
                },
                {
                  compositionId: 'comp-main',
                  trackId: 'track-a1',
                  family: 'audio',
                  name: 'Audio 1',
                  order: 0,
                  enabled: true,
                  locked: false,
                },
              ],
            },
            assets: {},
            visualObjects: {},
            variables: {},
            markers: [],
            captionDocuments: {},
            pluginData: {},
            universalTimeline: { schemaVersion: 1, items: [] },
          },
        },
      };

      const coordinator = createDesktopSkillCoordinator();
      coordinator.bindWindow({
        windowId: 214,
        title: 'JOY Media — P14 Fixes',
        projectId,
        workspaceState: 'Writable',
        browserWindow: createMockWindow(),
      });

      const execRpc = createLiveProjectHeadRpcExecutor({
        coordinator,
        projectsRoot: tmpRoot,
        resolveProjectFolderRoot: () => join(tmpRoot, 'p14.joyproj'),
        heads: {
          readHead: async () => currentHead as LiveProjectHeadLike,
          commit: async (req) => {
            const bundle = req.bundle as { visual: unknown; timeline: unknown };
            expect(validateJoyProjectV1(bundle.visual)).toEqual([]);
            expect(validateSpikeProject(bundle.timeline as never)).toEqual([]);
            revCounter += 1;
            const nextRev = `rev-${revCounter}`;
            currentHead = {
              ...currentHead,
              revision: nextRev,
              bundle: req.bundle as typeof currentHead.bundle,
            };
            return { resultingRevision: nextRev };
          },
        },
      });
      const controller = new AbortController();

      // BUG-P14-JC-04: scene.importAndPlace fails closed when missing both html and path
      await expect(
        execRpc.applyEdit(
          { operation: { kind: 'scene.importAndPlace', title: 'Missing source' } },
          controller.signal,
        ),
      ).rejects.toThrow(/requires non-empty inline "html" or a valid/i);

      // BUG-P14-JC-04: scene.importAndPlace via `path` alias reads scene.json + >512KB sidecar CSS
      // and persists a complete openfilm-0.1 record in visual.agentHtmlScenes.
      const edit1 = await execRpc.applyEdit(
        {
          idempotencyKey: 'p14-scene-import',
          operation: {
            kind: 'scene.importAndPlace',
            path: sceneDir,
            startUs: 0,
            durationUs: 5_000_000,
          },
        },
        controller.signal,
      );
      expect(edit1['ok']).toBe(true);
      const sceneClipId = String(edit1['clipId']);
      const sceneObjectId = String(edit1['objectId']);
      const sceneId = String(edit1['sceneId']);
      expect(sceneId).toBe('v123-captions');
      const visualAfterImport = currentHead.bundle.visual as Record<string, unknown>;
      const storedScenes = visualAfterImport['agentHtmlScenes'] as Record<
        string,
        {
          runtime: string;
          entryPath: string;
          inlineFiles: Record<string, string>;
        }
      >;
      expect(storedScenes['v123-captions']?.runtime).toBe('openfilm-0.1');
      expect(storedScenes['v123-captions']?.inlineFiles['index.html']).toContain('Price of Noise');
      expect(storedScenes['v123-captions']?.inlineFiles['styles.css']?.length).toBeGreaterThan(
        600 * 1024,
      );

      // BUG-P14-JC-08: timeline.addTrack({ family: "audio" }) appends at maxAudioOrder + 1
      // across timeline, visual, and timelineTrackDeck without bumping Audio 1 from order 0.
      const edit2 = await execRpc.applyEdit(
        {
          idempotencyKey: 'p14-add-a2',
          operation: {
            kind: 'timeline.addTrack',
            trackId: 'track-a2',
            name: 'Audio 2',
            family: 'audio',
          },
        },
        controller.signal,
      );
      expect(edit2['ok']).toBe(true);
      expect(edit2['order']).toBe(1);
      const tlTracks = currentHead.bundle.timeline.compositions['comp-main'].tracks;
      const visTracks = currentHead.bundle.visual.compositions['comp-main'].tracks;
      const deckRows = currentHead.bundle.visual.timelineTrackDeck.rows;
      expect(tlTracks.find((t) => t.id === 'track-a1')?.order).toBe(0);
      expect(tlTracks.find((t) => t.id === 'track-a2')?.order).toBe(1);
      expect(visTracks.find((t) => t.id === 'track-a1')?.order).toBe(0);
      expect(visTracks.find((t) => t.id === 'track-a2')?.order).toBe(1);
      expect(deckRows.find((r) => r.trackId === 'track-a1')?.order).toBe(0);
      expect(deckRows.find((r) => r.trackId === 'track-a2')?.order).toBe(1);

      // BUG-P14-JC-05: timeline.removeClip cleans up unreferenced html-scene visualObject + clipObjects
      const edit3 = await execRpc.applyEdit(
        {
          idempotencyKey: 'p14-remove-scene-clip',
          operation: { kind: 'timeline.removeClip', clipId: sceneClipId },
        },
        controller.signal,
      );
      expect(edit3['ok']).toBe(true);
      expect(edit3['removedObjectIds']).toEqual([sceneObjectId]);
      expect(
        Object.hasOwn(
          currentHead.bundle.visual.visualObjects as Record<string, unknown>,
          sceneObjectId,
        ),
      ).toBe(false);
      expect(
        Object.hasOwn(
          (currentHead.bundle.visual.pluginData as Record<string, Record<string, string>>)[
            'joy.clipObjects'
          ] ?? {},
          sceneClipId,
        ),
      ).toBe(false);

      // BUG-P14-JC-06: Sequential joy_undo calls unwind edit3 -> edit2 -> edit1 cleanly
      // across newly minted undo revisions (never NOTHING_TO_UNDO after 1 revert).
      const undo1 = await execRpc.undoEdit({}, controller.signal);
      expect(undo1['ok']).toBe(true);
      expect(
        Object.hasOwn(
          currentHead.bundle.visual.visualObjects as Record<string, unknown>,
          sceneObjectId,
        ),
      ).toBe(true);
      const undo2 = await execRpc.undoEdit({}, controller.signal);
      expect(undo2['ok']).toBe(true);
      expect(
        currentHead.bundle.timeline.compositions['comp-main'].tracks.some(
          (t) => t.id === 'track-a2',
        ),
      ).toBe(false);
      const undo3 = await execRpc.undoEdit({}, controller.signal);
      expect(undo3['ok']).toBe(true);
      expect(
        Object.hasOwn(
          currentHead.bundle.visual.visualObjects as Record<string, unknown>,
          sceneObjectId,
        ),
      ).toBe(false);
      const undo4 = await execRpc.undoEdit({}, controller.signal);
      expect(undo4).toMatchObject({ ok: false, code: 'NOTHING_TO_UNDO' });

      // BUG-P14-JC-07: joy_scene_write_html over HTTP MCP executes writeHtmlScene cleanly
      // (never falls through to joy_edit's "requires operation or operations" error).
      const bridge = await startJoyLiveMcpBridge({
        coordinator,
        rpc: execRpc,
        writeApprovalPolicy: 'auto-apply-reversible',
      });
      try {
        const writeRes = await rpcCall(bridge, {
          jsonrpc: '2.0',
          id: 77,
          method: 'tools/call',
          params: {
            name: 'joy_scene_write_html',
            arguments: {
              sceneId: 'hero-3d-scene',
              title: 'Hero 3D Scene',
              html: '<!doctype html><html><body><canvas id="gl"></canvas></body></html>',
              width: 1080,
              height: 1920,
              fps: 30,
              durationUs: 6_000_000,
            },
          },
        });
        expect((writeRes.json['result'] as { isError?: boolean }).isError).not.toBe(true);
        const writePayload = JSON.parse(
          (writeRes.json['result'] as { content: Array<{ text: string }> }).content[0]!.text,
        ) as Record<string, unknown>;
        expect(writePayload).toMatchObject({
          ok: true,
          operationKind: 'joy_scene_write_html',
          sceneId: 'hero-3d-scene',
          title: 'Hero 3D Scene',
          contentRevision: 1,
        });
        const scenesAfterWrite = (currentHead.bundle.visual as Record<string, unknown>)[
          'agentHtmlScenes'
        ] as Record<string, { runtime: string; contentRevision: number }>;
        expect(scenesAfterWrite['hero-3d-scene']?.runtime).toBe('openfilm-0.1');
        expect(scenesAfterWrite['hero-3d-scene']?.contentRevision).toBe(1);

        // Updating the same sceneId increments contentRevision in-place without duplicating clips
        const updateRes = await rpcCall(bridge, {
          jsonrpc: '2.0',
          id: 78,
          method: 'tools/call',
          params: {
            name: 'joy_scene_write_html',
            arguments: {
              sceneId: 'hero-3d-scene',
              title: 'Hero 3D Scene v2',
              html: '<!doctype html><html><body><canvas id="gl2"></canvas></body></html>',
            },
          },
        });
        const updatePayload = JSON.parse(
          (updateRes.json['result'] as { content: Array<{ text: string }> }).content[0]!.text,
        ) as Record<string, unknown>;
        expect(updatePayload).toMatchObject({
          ok: true,
          sceneId: 'hero-3d-scene',
          contentRevision: 2,
        });
        const scenesAfterUpdate = (currentHead.bundle.visual as Record<string, unknown>)[
          'agentHtmlScenes'
        ] as Record<string, { durationUs: number; fps: number; contentRevision: number }>;
        expect(scenesAfterUpdate['hero-3d-scene']?.durationUs).toBe(6_000_000);
        expect(scenesAfterUpdate['hero-3d-scene']?.contentRevision).toBe(2);

        const htmlObjs = Object.values(
          currentHead.bundle.visual.visualObjects as Record<
            string,
            { id: string; kind: string; agentSceneId?: string }
          >,
        ).filter((o) => o.kind === 'html-scene' && o.agentSceneId === 'hero-3d-scene');
        expect(htmlObjs).toHaveLength(1);

        // Carbon P0 #2: visualObject.remove is classified destructive, and once approved it prunes
        // universalTimeline.items & clip bindings cleanly without dangling references
        const stagedRemoveRes = await rpcCall(bridge, {
          jsonrpc: '2.0',
          id: 79,
          method: 'tools/call',
          params: {
            name: 'joy_edit',
            arguments: {
              operation: {
                kind: 'visualObject.remove',
                objectId: htmlObjs[0]!.id,
              },
            },
          },
        });
        const stagedRemovePayload = JSON.parse(
          (stagedRemoveRes.json['result'] as { content: Array<{ text: string }> }).content[0]!.text,
        ) as Record<string, unknown>;
        expect(stagedRemovePayload).toMatchObject({ staged: true, destructive: true });
        const approvedProposalId = String(stagedRemovePayload['proposalId']);
        bridge.approveProposal(approvedProposalId);

        const removeObjRes = await rpcCall(bridge, {
          jsonrpc: '2.0',
          id: 80,
          method: 'tools/call',
          params: {
            name: 'joy_edit',
            arguments: {
              approvedProposalId,
              operation: {
                kind: 'visualObject.remove',
                objectId: htmlObjs[0]!.id,
              },
            },
          },
        });
        const removeObjPayload = JSON.parse(
          (removeObjRes.json['result'] as { content: Array<{ text: string }> }).content[0]!.text,
        ) as Record<string, unknown>;
        expect(removeObjPayload).toMatchObject({ ok: true, operationKind: 'visualObject.remove' });
        const utItems =
          (
            currentHead.bundle.visual.universalTimeline as {
              items?: Array<{ source?: { kind?: string; id?: string } }>;
            }
          )?.items ?? [];
        expect(utItems.some((item) => item.source?.id === htmlObjs[0]!.id)).toBe(false);
        expect(Object.hasOwn(currentHead.bundle.visual.visualObjects, htmlObjs[0]!.id)).toBe(false);
      } finally {
        await bridge.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('BUG-P15-JC-02 & CLI-V123-07: exposes joy_capabilities with _meta support and compact grounding on joy_project_inspect', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const win = createMockWindow();
    coordinator.bindWindow({
      windowId: 505,
      projectId: 'proj-live-cap',
      title: 'JOY Media — Compact Test',
      workspaceState: 'Writable',
      browserWindow: win,
    });
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc: {
        inspectProject: async () => ({
          ok: true,
          projectId: 'proj-live-cap',
          revision: 'rev-7',
          width: 1080,
          height: 1920,
          frameRate: { num: 30, den: 1 },
          durationUs: 6_000_000,
          tracks: [
            {
              id: 'track-0',
              name: 'V1',
              family: 'visual',
              clipsCount: 1,
              clips: [
                {
                  id: 'clip-fa',
                  kind: 'text',
                  startUs: 0,
                  durationUs: 3_000_000,
                  text: 'داستان کوتاه آغاز می\u200cشود',
                },
              ],
            },
          ],
          markers: [{ id: 'm1', timeUs: 1_500_000, label: 'Beat' }],
        }),
        discoverTargets: async () => ({ ok: true }),
        applyEdit: async () => ({ ok: true }),
        undoEdit: async () => ({ ok: true }),
      },
    });
    try {
      const listRes = await rpcCall(bridge, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const toolNames = (listRes.json['result'] as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(toolNames).toContain('joy_capabilities');

      const capRes = await rpcCall(bridge, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'joy_capabilities',
          arguments: {},
          _meta: { progressToken: 'tok-1' },
        },
      });
      const capPayload = JSON.parse(
        (capRes.json['result'] as { content: Array<{ text: string }> }).content[0]!.text,
      ) as Record<string, unknown>;
      expect(capPayload).toMatchObject({
        ok: true,
        joyVersion: '1.2.5',
        mcpProtocolVersions: ['2025-03-26'],
        activeWindow: { windowId: 505, projectId: 'proj-live-cap' },
        renderProfiles: ['encode', 'master', 'draft'],
        capabilities: {
          supports3dScenes: true,
          supportsHtmlScenes: true,
          maxBatchOperations: 32,
          maxUndoDepth: 32,
        },
      });
      expect(capPayload['supportedOperations']).toEqual(
        expect.arrayContaining([
          'visualObject.remove',
          'timeline.addTrack',
          'scene.importAndPlace',
        ]),
      );

      const inspectRes = await rpcCall(bridge, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'joy_project_inspect',
          arguments: { compact: true, budgetTier: '4k' },
          _meta: { progressToken: 'tok-2' },
        },
      });
      const inspectPayload = JSON.parse(
        (inspectRes.json['result'] as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { compactGrounding?: string };
      expect(typeof inspectPayload.compactGrounding).toBe('string');
      expect(inspectPayload.compactGrounding).toContain('[TIMELINE GROUNDED');
      expect(inspectPayload.compactGrounding).toContain('می\u200cشود');
      expect(Buffer.byteLength(inspectPayload.compactGrounding!, 'utf8')).toBeLessThanOrEqual(560);
    } finally {
      await bridge.close();
    }
  });

  it('Wave G 2C: routes 0-credit local WanGP through write-approval policy and exposes joy_personal_generation_status', async () => {
    const statusCalls: Array<Record<string, unknown>> = [];
    const { coordinator, rpc, submittedGen } = createHarness({
      policy: 'auto-apply-reversible',
      rpcOverrides: {
        getPersonalGenerationStatus: vi.fn(async (args) => {
          statusCalls.push(args);
          if (args['action'] === 'list') {
            return { ok: true, jobs: [{ jobId: 'wgp-1', status: 'running', progressPercent: 45 }] };
          }
          if (args['action'] === 'cancel') {
            return { ok: true, jobId: args['jobId'], status: 'cancelled' };
          }
          return {
            ok: true,
            jobId: args['jobId'],
            status: 'done',
            phase: 'imported',
            progressPercent: 100,
            libraryAssetId: 'asset-gen-42',
          };
        }),
      },
    });
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc,
      writeApprovalPolicy: 'auto-apply-reversible',
      isSpendDigestApproved: () => false,
    });
    bridges.push(bridge);

    // Tool listing advertises joy_personal_generation_status
    const listRes = await rpcCall(bridge, { jsonrpc: '2.0', id: 100, method: 'tools/list' });
    const toolNames = (listRes.json['result'] as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(toolNames).toContain('joy_personal_generation_status');

    // Local 0-credit WanGP succeeds without PA-Q paid-credit approval under auto-apply-reversible
    const wangpRes = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_submit',
        arguments: {
          providerId: 'wangp',
          modelId: 'wan2.2-i2v',
          mediaKind: 'video',
          prompt: 'Slow dolly shot across obsidian sculpture',
          startAssetId: 'asset-start-1',
          referenceAssetIds: ['asset-ref-1'],
          seed: 7,
          steps: 24,
          negativePrompt: 'blurry, flicker',
          awaitCompletion: true,
        },
      },
    });
    const wangpPayload = parseToolPayload(wangpRes.json);
    expect(wangpPayload.isError).toBe(false);
    expect(submittedGen).toHaveLength(1);
    expect(submittedGen[0]).toMatchObject({
      providerId: 'wangp',
      startAssetId: 'asset-start-1',
      referenceAssetIds: ['asset-ref-1'],
      seed: 7,
      steps: 24,
      negativePrompt: 'blurry, flicker',
      awaitCompletion: true,
    });

    // Under staged-proposal policy, local WanGP stages instead of blocking on PA-Q spend
    bridge.setWriteApprovalPolicy('staged-proposal');
    const stagedRes = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_submit',
        arguments: {
          providerId: 'wangp',
          modelId: 'flux-dev',
          mediaKind: 'image',
          prompt: 'Minimal title background',
        },
      },
    });
    const stagedPayload = parseToolPayload(stagedRes.json);
    expect(stagedPayload.isError).toBe(false);
    expect(stagedPayload.data['staged']).toBe(true);
    expect(submittedGen).toHaveLength(1);

    // Status poll, list, and cancel work via joy_personal_generation_status
    const getRes = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 103,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_status',
        arguments: { jobId: 'wgp-1' },
      },
    });
    expect(parseToolPayload(getRes.json).data).toMatchObject({
      ok: true,
      jobId: 'wgp-1',
      status: 'done',
      libraryAssetId: 'asset-gen-42',
    });

    const listJobsRes = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: { name: 'joy_personal_generation_status', arguments: {} },
    });
    expect(parseToolPayload(listJobsRes.json).data['jobs']).toHaveLength(1);

    const cancelRes = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 105,
      method: 'tools/call',
      params: {
        name: 'joy_personal_generation_status',
        arguments: { jobId: 'wgp-1', action: 'cancel' },
      },
    });
    expect(parseToolPayload(cancelRes.json).data['status']).toBe('cancelled');
    expect(statusCalls.map((c) => c['action'])).toEqual(['get', 'list', 'cancel']);
  });

  it('recovers WORKSPACE_CONFLICT back to Writable after valid joy_project_inspect and serializes concurrent writes per window', async () => {
    const { coordinator, rpc, appliedEdits } = createHarness();
    coordinator.setWorkspaceState(101, 'Conflict');
    const bridge = await startJoyLiveMcpBridge({
      coordinator,
      rpc,
      writeApprovalPolicy: 'auto-apply-reversible',
    });
    bridges.push(bridge);

    // Before re-inspect, writes fail with WORKSPACE_CONFLICT
    const blocked = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: { name: 'joy_edit', arguments: { operation: { kind: 'trim_clip', clipId: 'c1' } } },
    });
    expect(parseToolPayload(blocked.json).isError).toBe(true);
    expect(parseToolPayload(blocked.json).data['code']).toBe('WORKSPACE_CONFLICT');

    // Valid head read from joy_project_inspect restores Writable state
    const inspectResp = await rpcCall(bridge, {
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: {} },
    });
    expect(parseToolPayload(inspectResp.json).isError).toBe(false);
    expect(coordinator.getWindowBinding(101)?.workspaceState).toBe('Writable');

    // Concurrent requireWritable operations serialize strictly in FIFO order
    const order: string[] = [];
    const runWrite = (id: string, delayMs: number) =>
      coordinator.runWindowBoundOperation({
        windowId: 101,
        projectId: 'proj-live-1',
        requestId: `req-${id}`,
        requireWritable: true,
        run: async () => {
          order.push(`start-${id}`);
          await new Promise((r) => setTimeout(r, delayMs));
          order.push(`end-${id}`);
          return id;
        },
      });
    const [a, b] = await Promise.all([runWrite('a', 30), runWrite('b', 5)]);
    expect([a, b]).toEqual(['a', 'b']);
    expect(order).toEqual(['start-a', 'end-a', 'start-b', 'end-b']);
    expect(appliedEdits).toHaveLength(0);
  });

  it('rejects UNC, unknown/sqlite extensions, secret/state dirs, and blockedRoots in media.import', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'joy-import-sec-'));
    try {
      const blockedDir = join(tempDir, 'userData');
      const joyStateDir = join(tempDir, '.joy-media');
      mkdirSync(blockedDir, { recursive: true });
      mkdirSync(joyStateDir, { recursive: true });
      const sqliteFile = join(tempDir, 'notes.sqlite');
      const envFile = join(tempDir, '.env');
      const txtFile = join(tempDir, 'readme.txt');
      const blockedVideo = join(blockedDir, 'secret.mp4');
      const stateVideo = join(joyStateDir, 'cache.mp4');
      writeFileSync(sqliteFile, 'fake-sqlite');
      writeFileSync(envFile, 'SECRET=1');
      writeFileSync(txtFile, 'plain-text');
      writeFileSync(blockedVideo, 'fake-mp4');
      writeFileSync(stateVideo, 'fake-mp4');

      const coordinator = createDesktopSkillCoordinator();
      const win = createMockWindow();
      coordinator.bindWindow({
        windowId: 202,
        title: 'JOY Media — Security Test',
        projectId: 'proj-sec-1',
        workspaceState: 'Writable',
        browserWindow: win,
      });

      const executor = createLiveProjectHeadRpcExecutor({
        coordinator,
        projectsRoot: tempDir,
        blockedRoots: [blockedDir],
        heads: {
          readHead: async () => ({
            projectId: 'proj-sec-1',
            revision: 'rev-1',
            bundle: {
              timeline: {
                rootCompositionId: 'comp-1',
                compositions: {
                  'comp-1': {
                    name: 'Main',
                    width: 1080,
                    height: 1920,
                    frameRate: { num: 30, den: 1 },
                    durationUs: 5_000_000,
                    tracks: [{ id: 't-v1', name: 'V1', family: 'visual', order: 0, clips: [] }],
                  },
                },
              },
              visual: { visualObjects: {}, assets: {} },
            },
          }),
          commit: async () => ({ resultingRevision: 'rev-2' }),
        },
      });

      const controller = new AbortController();
      const badPaths = [
        '\\\\server\\share\\video.mp4',
        '//server/share/video.mp4',
        sqliteFile,
        envFile,
        txtFile,
        blockedVideo,
        stateVideo,
      ];
      for (const filePath of badPaths) {
        await expect(
          executor.applyEdit(
            {
              projectId: 'proj-sec-1',
              expectedRevision: 'rev-1',
              operation: { kind: 'media.import', filePath },
            },
            controller.signal,
          ),
        ).rejects.toThrow();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('projects captions, scenes, and kind/offset/limit filtering in discoverTargets', async () => {
    const coordinator = createDesktopSkillCoordinator();
    const win = createMockWindow();
    coordinator.bindWindow({
      windowId: 303,
      title: 'JOY Media — Targets Test',
      projectId: 'proj-tgt-1',
      workspaceState: 'Writable',
      browserWindow: win,
    });
    const executor = createLiveProjectHeadRpcExecutor({
      coordinator,
      projectsRoot: null,
      heads: {
        readHead: async () => ({
          projectId: 'proj-tgt-1',
          revision: 'rev-1',
          bundle: {
            timeline: {
              rootCompositionId: 'comp-1',
              compositions: {
                'comp-1': {
                  name: 'Main',
                  width: 1080,
                  height: 1920,
                  frameRate: { num: 30, den: 1 },
                  durationUs: 5_000_000,
                  tracks: [
                    {
                      id: 't-v1',
                      name: 'V1',
                      family: 'visual',
                      order: 0,
                      clips: [
                        { id: 'c1', kind: 'video', startUs: 0, durationUs: 1_000_000 },
                        { id: 'c2', kind: 'caption', startUs: 1_000_000, durationUs: 1_000_000 },
                        { id: 'c3', kind: 'subtitle', startUs: 2_000_000, durationUs: 1_000_000 },
                      ],
                    },
                  ],
                },
              },
            },
            visual: {
              visualObjects: {
                'sc-1': { kind: 'html-scene' },
                'tx-1': { kind: 'text', text: 'Hello' },
              },
              assets: {},
            },
          },
        }),
        commit: async () => ({ resultingRevision: 'rev-2' }),
      },
    });
    const controller = new AbortController();
    const result = await executor.discoverTargets(
      { kind: 'captions', offset: 1, limit: 1 },
      controller.signal,
    );
    expect(result['captions']).toHaveLength(1);
    expect((result['captions'] as Array<{ id: string }>)[0]?.id).toBe('c3');
    expect(result['totals']).toMatchObject({
      clips: 3,
      captions: 2,
      scenes: 1,
      tracks: 1,
      visualObjects: 2,
    });
  });
});
