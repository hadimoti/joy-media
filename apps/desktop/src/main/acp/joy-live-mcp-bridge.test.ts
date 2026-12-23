import { EventEmitter } from 'node:events';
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
  startJoyLiveMcpBridge,
  type JoyLiveMcpBridge,
  type LiveEditorRpcAdapter,
  type LiveProjectHeadLike,
} from './joy-live-mcp-bridge.js';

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
      version: '1.2.2',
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

    // Simulate win.loadURL(): Chromium emits did-start-loading (retiring pre-load binding) then did-finish-load.
    win.webContents.emit('did-start-loading');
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
    const unrelatedLoad = vi.fn();
    const unrelatedFinish = vi.fn();
    const unrelatedGone = vi.fn();
    win.on('closed', unrelatedClosed);
    win.webContents.on('did-start-loading', unrelatedLoad);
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
      load: win.webContents.listenerCount('did-start-loading') - 1,
      finish: win.webContents.listenerCount('did-finish-load') - 1,
      gone: win.webContents.listenerCount('render-process-gone') - 1,
      active: coordinator.getWindowBinding(17)?.active,
    });

    expect(ownedCounts()).toEqual({ close: 2, load: 1, finish: 1, gone: 1, active: true });

    for (let i = 0; i < 25; i += 1) {
      lifecycle.setActiveProjectId(`disposable-${i}`);
    }
    expect(ownedCounts()).toEqual({ close: 2, load: 1, finish: 1, gone: 1, active: true });
    expect(coordinator.getWindowBinding(17)?.projectId).toBe('disposable-24');

    for (let i = 0; i < 6; i += 1) {
      win.webContents.emit('did-start-loading');
      expect(ownedCounts()).toEqual({ close: 1, load: 0, finish: 1, gone: 0, active: false });
      win.webContents.emit('did-finish-load');
      expect(ownedCounts()).toEqual({ close: 2, load: 1, finish: 1, gone: 1, active: true });
    }

    // Crash invalidates active binding and detaches coordinator listeners; reload re-binds cleanly.
    win.webContents.emit('render-process-gone');
    expect(ownedCounts()).toEqual({ close: 1, load: 0, finish: 1, gone: 0, active: false });
    win.webContents.emit('did-finish-load');
    expect(ownedCounts()).toEqual({ close: 2, load: 1, finish: 1, gone: 1, active: true });

    // Window close detaches ALL owned listeners and blocks any late rebind attempts.
    win.emit('closed');
    expect(ownedCounts()).toEqual({ close: 0, load: 0, finish: 0, gone: 0, active: false });

    lifecycle.setActiveProjectId('late-project-after-close');
    lifecycle.rebindIfAllowed();
    win.webContents.emit('did-finish-load');
    expect(ownedCounts()).toEqual({ close: 0, load: 0, finish: 0, gone: 0, active: false });

    // Unrelated listeners were never touched and fired normally.
    expect(unrelatedLoad).toHaveBeenCalledTimes(6);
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
    expect(win2.webContents.listenerCount('did-start-loading')).toBe(0);
    expect(win2.webContents.listenerCount('did-finish-load')).toBe(0);
    expect(win2.webContents.listenerCount('render-process-gone')).toBe(0);
    expect(coordinator.getWindowBinding(18)?.active).toBe(false);
  });
});
