import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  DeferredCapabilityError,
} from '@joy-media/joy-agent-engine';
import { createDefaultLocalBridgesConfig } from '@joy-media/provider-sdk';
import { writeCliLocalBridgesConfig, type BridgeFetch } from '../commands/bridges-cmd.js';
import { agentTimeoutMs, createCliHostEnginePort } from './joy-agent.js';
import { createAgentLocalVisualTools } from './local-visual-tools.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function mcpOk(id: number | undefined, payload: unknown): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('6B.2-01 CLI JoyHostEnginePort integration', () => {
  it('binds CLI execution onto the unified budget/permission policy and refuses deferred capabilities', async () => {
    expect(agentTimeoutMs()).toBe(DEFAULT_JOY_AGENT_POLICY.activeTimeMs);
    expect(CEILING_JOY_AGENT_POLICY.activeTimeMs).toBe(600_000);

    const observedContexts: Array<{
      readonly host: string;
      readonly enginePath: string;
      readonly maxExchanges: number;
      readonly executionMode: string;
    }> = [];
    const runner = vi.fn(async (_input: { readonly prompt: string }, ctx) => {
      observedContexts.push({
        host: ctx.host,
        enginePath: ctx.enginePath,
        maxExchanges: ctx.policy.maxExchanges,
        executionMode: ctx.permissionPolicy.executionMode,
      });
      return { ok: true };
    });

    const port = createCliHostEnginePort<{ readonly prompt: string }, { readonly ok: boolean }>({
      runCurrentHost: runner,
      runCommonEngine: runner,
    });

    const res = await port.execute({
      input: { prompt: 'Trim clip' },
      executionMode: 'preview-and-approve',
      budgetPolicy: { maxExchanges: 64 },
    });
    expect(res.output).toEqual({ ok: true });
    expect(observedContexts).toEqual([
      {
        host: 'cli',
        enginePath: 'current-host',
        maxExchanges: 64,
        executionMode: 'preview-and-approve',
      },
    ]);

    await expect(
      port.execute({
        input: { prompt: 'Spawn autonomous subagent' },
        requestedCapabilities: ['autonomous-subagents'],
      }),
    ).rejects.toThrow(DeferredCapabilityError);
  });
});

describe('P1-3 & P2-1 CLI local-visual-tools privacy & output path', () => {
  it('refuses off-device LAN WanGP bridge in local-only mode and never hits the network', async () => {
    const dir = makeTempDir('joy-cli-priv-lan-');
    const configPath = join(dir, 'local-bridges.json');
    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      {
        ...cfg,
        wangp: {
          ...cfg.wangp,
          enabled: true,
          mcpUrl: 'http://192.168.1.50:8000/mcp',
          allowLan: true,
        },
      },
      configPath,
    );

    const fetchSpy = vi.fn<BridgeFetch>();
    const tools = createAgentLocalVisualTools({
      libraryDirectory: join(dir, 'library'),
      configPath,
      privacyMode: 'local-only',
      fetchFn: fetchSpy,
    });

    const modelsRes = await tools.listLocalVisualModels!({});
    const genRes = await tools.generateLocalVisual!({ mediaKind: 'image', prompt: 'sunset' });
    const statusRes = await tools.getLocalVisualStatus!({ action: 'list' });

    for (const res of [modelsRes, genRes, statusRes]) {
      expect(res).toMatchObject({
        ok: false,
        code: 'PRIVACY_LOCAL_ONLY_BLOCKED',
      });
      expect(String((res as { error: string }).error)).toContain(
        'Local-only privacy mode blocks off-device LAN WanGP bridge',
      );
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Non-local-only mode still allows explicit LAN bridge.
    const lanAllowedTools = createAgentLocalVisualTools({
      libraryDirectory: join(dir, 'library'),
      configPath,
      privacyMode: 'ask-before-remote',
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { arguments?: Record<string, unknown> };
        };
        if (body.method === 'initialize') return mcpOk(body.id, { protocolVersion: '2025-03-26' });
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        if (body.params?.arguments?.action === 'list_jobs') {
          return mcpOk(body.id, { jobs: [{ job_id: 'lan-job-1' }] });
        }
        return new Response('unexpected', { status: 500 });
      },
    });
    expect(await lanAllowedTools.getLocalVisualStatus!({ action: 'list' })).toMatchObject({
      ok: true,
      action: 'list',
      jobs: [{ job_id: 'lan-job-1' }],
    });
  });

  it('allows loopback WanGP in local-only mode and writes to <library>/generated/ (no double generated/generated)', async () => {
    const dir = makeTempDir('joy-cli-priv-loop-');
    const configPath = join(dir, 'local-bridges.json');
    const libraryDir = join(dir, 'new-library');
    const cfg = createDefaultLocalBridgesConfig();
    writeCliLocalBridgesConfig(
      {
        ...cfg,
        wangp: {
          ...cfg.wangp,
          enabled: true,
          mcpUrl: 'http://127.0.0.1:8000/mcp',
          allowLan: false,
        },
      },
      configPath,
    );

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngSha = createHash('sha256').update(pngBytes).digest('hex');

    const tools = createAgentLocalVisualTools({
      libraryDirectory: libraryDir,
      configPath,
      privacyMode: 'local-only',
      fetchFn: async (url, init) => {
        if (url === 'http://127.0.0.1:8000/dl/out.png') {
          return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === 'initialize') return mcpOk(body.id, { protocolVersion: '2025-03-26' });
        if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
        if (body.params?.name === 'wangp_validate') return mcpOk(body.id, { valid: true });
        if (body.params?.name === 'wangp_generate') return mcpOk(body.id, { job_id: 'loop-1' });
        if (body.params?.arguments?.action === 'get_job') {
          return mcpOk(body.id, {
            status: 'done',
            gallery_items: [{ role: 'final', media_id: 'm1', filename: 'out.png' }],
          });
        }
        if (body.params?.arguments?.action === 'create_file_download') {
          return mcpOk(body.id, { download_url: '/dl/out.png', sha256: pngSha });
        }
        if (body.params?.arguments?.action === 'list_jobs') {
          return mcpOk(body.id, { jobs: [] });
        }
        return new Response('unexpected', { status: 500 });
      },
    });

    expect(await tools.getLocalVisualStatus!({ action: 'list' })).toMatchObject({
      ok: true,
      action: 'list',
    });

    const genRes = (await tools.generateLocalVisual!({
      mediaKind: 'image',
      prompt: 'minimalist cube',
    })) as { ok: boolean; outputPath?: string };
    expect(genRes.ok).toBe(true);
    expect(genRes.outputPath).toBeDefined();
    const outPath = genRes.outputPath!;
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath).equals(pngBytes)).toBe(true);
    expect(dirname(outPath).endsWith(join('new-library', 'generated'))).toBe(true);
    expect(outPath).not.toContain(join('generated', 'generated'));
  });
});
