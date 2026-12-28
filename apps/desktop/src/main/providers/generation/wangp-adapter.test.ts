import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpaqueFileRef } from '../../../file-boundary.js';
import { createFileRegistry } from '../../file-registry.js';
import { createWanGpPersonalAdapter, WANGP_ADAPTER_CAPABILITIES } from './wangp-adapter.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function mcpJsonResponse(id: number | undefined, result: unknown, sessionId = 'wgp-sess-1') {
  return new Response(JSON.stringify(id === undefined ? {} : { jsonrpc: '2.0', id, result }), {
    status: id === undefined ? 202 : 200,
    headers: {
      'Content-Type': 'application/json',
      'mcp-session-id': sessionId,
    },
  });
}

function mcpToolResult(id: number, payload: unknown, isError = false) {
  return mcpJsonResponse(id, {
    isError,
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload),
      },
    ],
  });
}

describe('WanGpPersonalAdapter (cleanroom MCP v2.1)', () => {
  it('enforces endpoint policy before any network call (blocks public, IMDS, and unapproved LAN)', async () => {
    const fetchMock = vi.fn(async () => new Response('should not be called', { status: 500 }));
    const blockedUrls = [
      { mcpUrl: 'https://evil.example.com/mcp', allowLan: true },
      { mcpUrl: 'http://169.254.169.254/latest/meta-data', allowLan: true },
      { mcpUrl: 'http://192.168.1.25:8000/mcp', allowLan: false },
    ];
    for (const cfg of blockedUrls) {
      const adapter = createWanGpPersonalAdapter({
        mcpUrl: cfg.mcpUrl,
        allowLan: cfg.allowLan,
        agentId: 'joy-agent-uuid-1',
        fetch: fetchMock as never,
      });
      const res = await adapter.discover({ accountRefId: 'local_wangp', connectionGeneration: 1 });
      expect(res.status).toBe('refused');
      if (res.status === 'refused') expect(res.code).toBe('POLICY_REFUSED');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Explicitly opted-in RFC1918 LAN bridge is permitted.
    const lanFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (rpc.method === 'initialize')
        return mcpJsonResponse(rpc.id, { protocolVersion: '2025-03-26' });
      if (rpc.method === 'notifications/initialized') return mcpJsonResponse(undefined, null);
      if (rpc.method === 'tools/call') return mcpToolResult(rpc.id!, { models: [] });
      return new Response('nope', { status: 404 });
    });
    const lanAdapter = createWanGpPersonalAdapter({
      mcpUrl: 'http://10.99.99.2:8000/mcp',
      allowLan: true,
      agentId: 'joy-agent-uuid-1',
      fetch: lanFetch as never,
    });
    const lanRes = await lanAdapter.discover({
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
    });
    expect(lanRes.status).toBe('succeeded');
  });

  it('discovers local video/image models and templates with 0-credit free-local pricing and isolation headers', async () => {
    expect(WANGP_ADAPTER_CAPABILITIES.supportsImageConditioning).toBe(true);
    expect(WANGP_ADAPTER_CAPABILITIES.supportsRemoteCancel).toBe(true);
    const seenHeaders: Array<Record<string, string>> = [];

    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      const rpc = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: { name?: string };
      };
      if (rpc.method === 'initialize')
        return mcpJsonResponse(rpc.id, { protocolVersion: '2025-03-26' });
      if (rpc.method === 'notifications/initialized') return mcpJsonResponse(undefined, null);
      if (rpc.params?.name === 'wangp_models') {
        return mcpToolResult(rpc.id!, {
          models: [
            {
              model_type: 'wan22_i2v_14b',
              display_name: 'Wan 2.2 I2V 14B',
              media_kind: 'video',
              image_to_video: true,
              allowed_resolutions: ['720x1280', '1280x720'],
              resolution_budget: '16GB VRAM',
            },
            {
              model_type: 'flux2_dev',
              display_name: 'FLUX.2 Dev',
              media_kind: 'image',
              allowed_resolutions: ['1024x1024'],
            },
          ],
        });
      }
      if (rpc.params?.name === 'wangp_templates') {
        return mcpToolResult(rpc.id!, {
          gen_video: [{ id: 'reel_fast_9x16', label: 'Fast Reel 9:16', i2v: true }],
          gen_image: [{ id: 'keyart_square', label: 'Square Keyart' }],
        });
      }
      return new Response('nope', { status: 404 });
    });

    const adapter = createWanGpPersonalAdapter({
      mcpUrl: 'http://127.0.0.1:8000',
      agentId: 'joy-inst-1234',
      projectId: 'proj-alpha',
      authMode: 'bearer-token',
      getBearerToken: () => 'local-secret-xyz',
      fetch: fetchMock as never,
    });
    const res = await adapter.discover({ accountRefId: 'local_wangp', connectionGeneration: 1 });
    expect(res.status).toBe('succeeded');
    if (res.status !== 'succeeded') return;

    expect(res.data.eligibleBalanceKnown).toBe(true);
    expect(res.data.eligibleBalanceUnits).toBe(0);
    expect(res.data.balanceUnitLabel).toBe('local GPU (0 credits)');
    expect(res.data.models.map((m) => m.modelId)).toEqual([
      'wan22_i2v_14b',
      'flux2_dev',
      'reel_fast_9x16',
      'keyart_square',
    ]);
    expect(res.data.models[0]?.supportsImageConditioning).toBe(true);
    expect(res.data.models[0]?.allowedResolutions).toEqual(['720x1280', '1280x720']);
    expect(res.data.models[0]?.resolutionBudget).toBe('16GB VRAM');
    expect(res.data.models.every((m) => m.pricingSource === 'free-local')).toBe(true);
    expect(res.data.models[2]?.isTemplate).toBe(true);

    // Headers include stable agent UUID, project isolation, and Bearer token.
    expect(seenHeaders[0]?.['X-WanGP-Agent-Id']).toBe('joy-inst-1234');
    expect(seenHeaders[0]?.['X-WanGP-Project-Id']).toBe('proj-alpha');
    expect(seenHeaders[0]?.Authorization).toBe('Bearer local-secret-xyz');
  });

  it('quotes via wangp_validate (0-credit valid vs structured refusal on missing checkpoint)', async () => {
    let validFlag = true;
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: { settings?: Record<string, unknown> } };
      };
      if (rpc.method === 'initialize')
        return mcpJsonResponse(rpc.id, { protocolVersion: '2025-03-26' });
      if (rpc.method === 'notifications/initialized') return mcpJsonResponse(undefined, null);
      if (rpc.params?.name === 'wangp_validate') {
        if (validFlag) {
          return mcpToolResult(rpc.id!, {
            valid: true,
            canvas_dimensions: '720x1280',
            window_plan: '1 window (81 frames)',
            queue_count: 2,
          });
        }
        return mcpToolResult(rpc.id!, {
          valid: false,
          error: 'Checkpoint missing in offline mode',
          missing_checkpoints: ['wan22_i2v_14b.safetensors'],
        });
      }
      return new Response('nope', { status: 404 });
    });

    const adapter = createWanGpPersonalAdapter({
      mcpUrl: 'http://127.0.0.1:8000/mcp',
      agentId: 'joy-inst-1234',
      fetch: fetchMock as never,
    });

    const okRes = await adapter.quote({
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'wan22_i2v_14b',
      prompt: 'Neon city rain',
      aspectRatio: '9:16',
      durationSeconds: 4,
      fps: 24,
      seed: 42,
      negativePrompt: 'blurry',
      steps: 20,
    });
    expect(okRes.status).toBe('succeeded');
    if (okRes.status === 'succeeded' && okRes.data.known) {
      expect(okRes.data.estimatedCredits).toBe(0);
      expect(okRes.data.blocksCharge).toBe(false);
      expect(okRes.data.unitLabel).toBe('local GPU (0 credits)');
      expect(okRes.data.pricingSource).toBe('free-local');
      expect(okRes.data.preflightMeta).toEqual({
        canvasDimensions: '720x1280',
        windowPlan: '1 window (81 frames)',
        queueDepth: 2,
      });
    }

    validFlag = false;
    const badRes = await adapter.quote({
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'wan22_i2v_14b',
      prompt: 'Neon city rain',
    });
    expect(badRes.status).toBe('refused');
    if (badRes.status === 'refused') {
      expect(badRes.code).toBe('POLICY_REFUSED');
      expect(badRes.message).toContain('wan22_i2v_14b.safetensors');
    }
  });

  it('stages I2V start/end/reference files strictly via FileRegistry + 3-layer guard and blocks raw/unknown refs', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'joy-wangp-i2v-'));
    tempDirs.push(rootDir);
    const startFile = path.join(rootDir, 'start.png');
    const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await fs.writeFile(startFile, imageBytes);
    const expectedSha = createHash('sha256').update(imageBytes).digest('hex');

    const registry = createFileRegistry();
    const startRef = registry.registerSelection(startFile, 'start.png');
    const refMap = new Map<string, OpaqueFileRef>([[startRef.id, startRef]]);

    let uploadedPutBody: Uint8Array | undefined;
    let submittedSettings: Record<string, unknown> | undefined;

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:8000/uploads/ticket-1' && init?.method === 'PUT') {
        uploadedPutBody = new Uint8Array(init.body as Uint8Array);
        return new Response('', { status: 200 });
      }
      const rpc = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: {
            action?: string;
            arguments?: Record<string, unknown>;
            settings?: Record<string, unknown>;
          };
        };
      };
      if (rpc.method === 'initialize')
        return mcpJsonResponse(rpc.id, { protocolVersion: '2025-03-26' });
      if (rpc.method === 'notifications/initialized') return mcpJsonResponse(undefined, null);
      if (
        rpc.params?.name === 'wangp_session' &&
        rpc.params.arguments?.action === 'create_file_upload'
      ) {
        expect(rpc.params.arguments.arguments?.sha256).toBe(expectedSha);
        expect(rpc.params.arguments.arguments?.size_bytes).toBe(imageBytes.byteLength);
        return mcpToolResult(rpc.id!, {
          upload_url: '/uploads/ticket-1',
          document_ref: '@documents/start.png',
        });
      }
      if (rpc.params?.name === 'wangp_generate') {
        submittedSettings = rpc.params.arguments?.settings;
        return mcpToolResult(rpc.id!, { job_id: 'wgp_job_901' });
      }
      return new Response('nope', { status: 404 });
    });

    const adapter = createWanGpPersonalAdapter({
      mcpUrl: 'http://127.0.0.1:8000/mcp',
      agentId: 'joy-inst-1234',
      fileRegistry: registry,
      resolveOpaqueRef: (id) => refMap.get(id),
      allowedInputRoots: [rootDir],
      fetch: fetchMock as never,
    });

    // Raw filesystem path MUST be refused (never resolved directly).
    const rawRefused = await adapter.submit({
      durableJobId: 'job-raw',
      approvalDigest: 'd'.repeat(64),
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'wan22_i2v_14b',
      prompt: 'Move camera forward',
      startImageRef: startFile,
    });
    expect(rawRefused.status).toBe('refused');

    // Valid opaque ref succeeds: PUTs exact bytes and binds image_start.
    const okSub = await adapter.submit({
      durableJobId: 'job-i2v',
      approvalDigest: 'd'.repeat(64),
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'wan22_i2v_14b',
      prompt: 'Move camera forward',
      startImageRef: startRef.id,
    });
    expect(okSub.status).toBe('succeeded');
    expect(uploadedPutBody).toEqual(imageBytes);
    expect(submittedSettings?.image_start).toBe('@documents/start.png');
  });

  it('supports standalone sync fallback when wait:false is rejected, polls progress, filters role="final", and cancels cleanly', async () => {
    let syncResolve!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      syncResolve = resolve;
    });
    let waitTrueCalled = false;

    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: { wait?: boolean; action?: string; arguments?: Record<string, unknown> };
        };
      };
      if (rpc.method === 'initialize')
        return mcpJsonResponse(rpc.id, { protocolVersion: '2025-03-26' });
      if (rpc.method === 'notifications/initialized') return mcpJsonResponse(undefined, null);
      if (rpc.params?.name === 'wangp_generate') {
        if (rpc.params.arguments?.wait === false) {
          return mcpToolResult(
            rpc.id!,
            'Async jobs require --mcp-webui or --mcp-async; wait must be true',
            true,
          );
        }
        waitTrueCalled = true;
        await syncGate;
        return mcpToolResult(rpc.id!, {
          status: 'done',
          gallery_items: [
            { role: 'intermediate', media_id: 'mid_preview_1' },
            { role: 'final', media_id: 'final_clip_42', filename: 'out.mp4' },
          ],
        });
      }
      if (rpc.params?.name === 'wangp_session' && rpc.params.arguments?.action === 'get_job') {
        return mcpToolResult(rpc.id!, {
          status: 'running',
          progress: { current_step: 15, total_steps: 30, phase: 'denoising' },
        });
      }
      if (rpc.params?.name === 'wangp_session' && rpc.params.arguments?.action === 'cancel_job') {
        return mcpToolResult(rpc.id!, { cancelled: true });
      }
      return new Response('nope', { status: 404 });
    });

    const adapter = createWanGpPersonalAdapter({
      mcpUrl: 'http://127.0.0.1:7866/mcp',
      agentId: 'joy-inst-1234',
      fetch: fetchMock as never,
    });

    const sub = await adapter.submit({
      durableJobId: 'job-sync-1',
      approvalDigest: 'a'.repeat(64),
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      mediaKind: 'video',
      modelId: 'ltx25_22b',
      prompt: 'Ocean waves',
    });
    expect(sub.status).toBe('succeeded');
    if (sub.status !== 'succeeded') return;
    expect(sub.data.remoteState).toBe('running');
    expect(sub.data.providerTaskRef).toBe('wangp_sync_job-sync-1');

    // Immediately non-blocking poll reports running before background finishes.
    const midPoll = await adapter.poll({
      durableJobId: 'job-sync-1',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      providerTaskRef: sub.data.providerTaskRef,
    });
    expect(midPoll.status).toBe('succeeded');
    if (midPoll.status === 'succeeded') expect(midPoll.data.remoteState).toBe('running');

    // Release sync task and verify only role="final" gallery item is extracted.
    syncResolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(waitTrueCalled).toBe(true);

    const donePoll = await adapter.poll({
      durableJobId: 'job-sync-1',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      providerTaskRef: sub.data.providerTaskRef,
    });
    expect(donePoll.status).toBe('succeeded');
    if (donePoll.status === 'succeeded') {
      expect(donePoll.data.remoteState).toBe('succeeded');
      expect(donePoll.data.resultRefs).toHaveLength(1);
    }

    // Standard async poll maps step/total_steps -> progressPercent and cancel invokes cancel_job.
    const asyncPoll = await adapter.poll({
      durableJobId: 'job-async-1',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      providerTaskRef: 'remote_99',
    });
    expect(asyncPoll.status).toBe('succeeded');
    if (asyncPoll.status === 'succeeded') {
      expect(asyncPoll.data.progressPercent).toBe(50);
    }
    const cancelRes = await adapter.cancel({
      durableJobId: 'job-async-1',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      providerTaskRef: 'remote_99',
    });
    expect(cancelRes.status).toBe('succeeded');
  });

  it('downloads relative URLs pinned to origin, verifies SHA-256, and blocks cross-origin redirects & hash mismatches', async () => {
    const validBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const validSha = createHash('sha256').update(validBytes).digest('hex');
    let mode: 'ok' | 'bad-sha' | 'cross-origin-redirect' = 'ok';

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:8000/downloads/final_clip_42') {
        if (mode === 'cross-origin-redirect') {
          return new Response('', {
            status: 302,
            headers: { Location: 'https://evil.example.com/steal.mp4' },
          });
        }
        return new Response(validBytes, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validBytes.byteLength) },
        });
      }
      const rpc = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: { action?: string } };
      };
      if (rpc.method === 'initialize')
        return mcpJsonResponse(rpc.id, { protocolVersion: '2025-03-26' });
      if (rpc.method === 'notifications/initialized') return mcpJsonResponse(undefined, null);
      if (rpc.params?.name === 'wangp_session' && rpc.params.arguments?.action === 'get_job') {
        return mcpToolResult(rpc.id!, {
          status: 'done',
          gallery_items: [
            { role: 'preview', media_id: 'prev_1' },
            { role: 'final', media_id: 'final_clip_42', filename: 'final.mp4' },
          ],
        });
      }
      if (
        rpc.params?.name === 'wangp_session' &&
        rpc.params.arguments?.action === 'create_file_download'
      ) {
        return mcpToolResult(rpc.id!, {
          download_url: '/downloads/final_clip_42',
          sha256: mode === 'bad-sha' ? '0'.repeat(64) : validSha,
        });
      }
      return new Response('nope', { status: 404 });
    });

    const adapter = createWanGpPersonalAdapter({
      mcpUrl: 'http://127.0.0.1:8000/mcp',
      agentId: 'joy-inst-1234',
      fetch: fetchMock as never,
    });

    const polled = await adapter.poll({
      durableJobId: 'job-dl',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      providerTaskRef: 'remote_dl',
    });
    expect(polled.status).toBe('succeeded');
    if (polled.status !== 'succeeded') return;
    const ref = polled.data.resultRefs![0]!;

    const okDl = await adapter.download({
      durableJobId: 'job-dl',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      resultRef: ref,
      mediaKind: 'video',
    });
    expect(okDl.status).toBe('succeeded');
    if (okDl.status === 'succeeded') {
      expect(okDl.data.sha256).toBe(validSha);
      expect(okDl.data.finalHost).toBe('127.0.0.1');
      expect(okDl.data.suggestedExtension).toBe('.mp4');
    }

    mode = 'cross-origin-redirect';
    const redirDl = await adapter.download({
      durableJobId: 'job-dl',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      resultRef: ref,
      mediaKind: 'video',
    });
    expect(redirDl.status).toBe('refused');

    mode = 'bad-sha';
    const badShaDl = await adapter.download({
      durableJobId: 'job-dl',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      resultRef: ref,
      mediaKind: 'video',
    });
    expect(badShaDl.status).toBe('failed');
  });

  it('derives allowedDownloadHosts dynamically for configured LAN host and re-hydrates missing resultVault entry via get_job', async () => {
    const payload = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const validSha = createHash('sha256').update(payload).digest('hex');

    const lanAdapter = createWanGpPersonalAdapter({
      agentId: 'test-agent-lan',
      mcpUrl: 'http://192.168.1.50:7866/mcp',
      allowLan: true,
      fetch: async () => new Response('', { status: 404 }),
    });
    expect(lanAdapter.allowedDownloadHosts).toEqual(['192.168.1.50']);

    const loopAdapter = createWanGpPersonalAdapter({
      agentId: 'test-agent-rehydrate',
      mcpUrl: 'http://127.0.0.1:7866/mcp',
      fetch: async (input, init) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:7866/mcp') {
          const rpc = JSON.parse(String(init?.body)) as {
            id?: number;
            method: string;
            params?: { name?: string; arguments?: Record<string, unknown> };
          };
          if (rpc.method === 'notifications/initialized') return new Response('', { status: 202 });
          if (rpc.method === 'initialize') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: { protocolVersion: '2025-03-26', capabilities: {} },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (rpc.method === 'tools/call' && rpc.params?.arguments?.action === 'get_job') {
            expect((rpc.params.arguments.arguments as Record<string, unknown>)?.job_id).toBe(
              'remote_job_99',
            );
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        status: 'completed',
                        gallery_items: [
                          { role: 'final', media_id: 'media_99', filename: 'out.mp4' },
                        ],
                      }),
                    },
                  ],
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (
            rpc.method === 'tools/call' &&
            rpc.params?.arguments?.action === 'create_file_download'
          ) {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        download_url: 'http://127.0.0.1:7866/files/out.mp4',
                        sha256: validSha,
                      }),
                    },
                  ],
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        if (url === 'http://127.0.0.1:7866/files/out.mp4') {
          return new Response(payload, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(loopAdapter.allowedDownloadHosts).toEqual(['127.0.0.1', 'localhost']);

    // Simulate post-restart missing resultVault entry -> re-hydrated via get_job(providerTaskRef)
    const dl = await loopAdapter.download({
      durableJobId: 'job-rehydrate-1',
      accountRefId: 'local_wangp',
      connectionGeneration: 1,
      resultRef: 'wgp_res_job-rehydrate-1_0_deadbeef0123',
      providerTaskRef: 'remote_job_99',
      mediaKind: 'video',
    });
    expect(dl.status).toBe('succeeded');
    if (dl.status === 'succeeded') {
      expect(dl.data.sha256).toBe(validSha);
    }
  });
});
