import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  controlStrataVram,
  handleBridgesCommand,
  probeStrataServer,
  probeWanGpServer,
  readCliLocalBridgesConfig,
  type BridgeFetch,
} from './bridges-cmd.js';

const tempDirs: string[] = [];

function makeTempConfigPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'joy-bridges-cmd-'));
  tempDirs.push(dir);
  return join(dir, 'local-bridges.json');
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runWithJson(fn: () => Promise<number>): Promise<{
  code: number;
  json: Record<string, unknown>;
}> {
  const chunks: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    chunks.push(parts.map(String).join(' '));
  });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await fn();
    const raw = chunks.join('\n').trim();
    return { code, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
  } finally {
    logSpy.mockRestore();
    writeSpy.mockRestore();
  }
}

describe('bridges-cmd', () => {
  it('returns default disabled config on status when local-bridges.json does not exist', async () => {
    const configPath = makeTempConfigPath();
    const res = await runWithJson(() =>
      handleBridgesCommand(['status'], { json: true }, { configPath }),
    );
    expect(res.code).toBe(0);
    expect(res.json.ok).toBe(true);
    expect(res.json.configExists).toBe(false);
    expect((res.json.strata as Record<string, unknown>).baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect((res.json.wangp as Record<string, unknown>).mcpUrl).toBe('http://127.0.0.1:8000/mcp');
  });

  it('persists strata settings with URL normalization, effort, coexistence, and timeout', async () => {
    const configPath = makeTempConfigPath();
    const res = await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'strata'],
        {
          json: true,
          baseUrl: 'http://127.0.0.1:8080',
          coexistence: 'elastic-vram',
          effort: 'high',
          timeoutMs: 300_000,
        },
        { configPath },
      ),
    );
    expect(res.code).toBe(0);
    expect(res.json.ok).toBe(true);
    const saved = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const strata = saved.strata as Record<string, unknown>;
    expect(strata.enabled).toBe(true);
    expect(strata.baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(strata.gpuCoexistenceMode).toBe('elastic-vram');
    expect(strata.defaultEffort).toBe('high');
    expect(strata.timeoutMs).toBe(300_000);
  });

  it('enforces LAN opt-in for RFC1918 addresses and refuses 169.254.169.254', async () => {
    const configPath = makeTempConfigPath();
    const denied = await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'strata'],
        { json: true, baseUrl: 'http://10.99.99.2:8080' },
        { configPath },
      ),
    );
    expect(denied.code).toBe(2);
    expect(denied.json.ok).toBe(false);

    const allowed = await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'strata'],
        { json: true, baseUrl: 'http://10.99.99.2:8080', allowLan: true },
        { configPath },
      ),
    );
    expect(allowed.code).toBe(0);
    expect(allowed.json.ok).toBe(true);
    expect(readCliLocalBridgesConfig(configPath).config.strata.allowLan).toBe(true);

    const imds = await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'wangp'],
        { json: true, baseUrl: 'http://169.254.169.254:8000', allowLan: true },
        { configPath },
      ),
    );
    expect(imds.code).toBe(2);
    expect(imds.json.ok).toBe(false);

    const disabledLan = await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'strata'],
        { json: true, baseUrl: 'http://127.0.0.1:8080/v1', noAllowLan: true },
        { configPath },
      ),
    );
    expect(disabledLan.code).toBe(0);
    expect(readCliLocalBridgesConfig(configPath).config.strata.allowLan).toBe(false);
  });

  it('persists wangp MCP URL normalization and auth mode', async () => {
    const configPath = makeTempConfigPath();
    const res = await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'wangp'],
        { json: true, baseUrl: 'http://127.0.0.1:7866', auth: 'bearer-token' },
        { configPath },
      ),
    );
    expect(res.code).toBe(0);
    const loaded = readCliLocalBridgesConfig(configPath).config.wangp;
    expect(loaded.enabled).toBe(true);
    expect(loaded.mcpUrl).toBe('http://127.0.0.1:7866/mcp');
    expect(loaded.authMode).toBe('bearer-token');
  });

  it('rejects invalid coexistence, effort, auth, and conflicting flags', async () => {
    const configPath = makeTempConfigPath();
    expect(
      (
        await runWithJson(() =>
          handleBridgesCommand(
            ['set', 'strata'],
            { json: true, coexistence: 'bogus' },
            { configPath },
          ),
        )
      ).code,
    ).toBe(2);
    expect(
      (
        await runWithJson(() =>
          handleBridgesCommand(['set', 'strata'], { json: true, effort: 'ultra' }, { configPath }),
        )
      ).code,
    ).toBe(2);
    expect(
      (
        await runWithJson(() =>
          handleBridgesCommand(['set', 'wangp'], { json: true, auth: 'basic' }, { configPath }),
        )
      ).code,
    ).toBe(2);
    expect(
      (
        await runWithJson(() =>
          handleBridgesCommand(
            ['set', 'strata'],
            { json: true, allowLan: true, noAllowLan: true },
            { configPath },
          ),
        )
      ).code,
    ).toBe(2);
  });

  it('probes Strata and WanGP health with status --probe and handles VRAM 409 busy', async () => {
    const configPath = makeTempConfigPath();
    await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'strata'],
        { json: true, baseUrl: 'http://127.0.0.1:8080/v1' },
        { configPath },
      ),
    );
    await runWithJson(() =>
      handleBridgesCommand(
        ['set', 'wangp'],
        { json: true, baseUrl: 'http://127.0.0.1:8000/mcp' },
        { configPath },
      ),
    );

    const mockFetch: BridgeFetch = async (url, init) => {
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', loaded: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'nemochonk-95b', context_length: 65536, limit: { output: 16384 } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/props')) {
        return new Response(
          JSON.stringify({ chat_template_caps: { supports_tools: true, supports_vision: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/unload?wait=1')) {
        return new Response('{}', { status: 409 });
      }
      if (url === 'http://127.0.0.1:8000/mcp') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26' },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' },
            },
          );
        }
        if (body.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (body.params?.name === 'wangp_models') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      models: [{ id: 'wan2.2-t2v', display_name: 'Wan 2.2 T2V', kind: 'video' }],
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.params?.name === 'wangp_templates') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ gen_image: [{ id: 'flux-fast', label: 'FLUX Fast' }] }),
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      return new Response('not found', { status: 404 });
    };

    const statusRes = await runWithJson(() =>
      handleBridgesCommand(
        ['status'],
        { json: true, probe: true },
        { configPath, fetchFn: mockFetch },
      ),
    );
    expect(statusRes.code).toBe(0);
    const probes = statusRes.json.probes as {
      strata: {
        ok: boolean;
        loaded: boolean;
        models: unknown[];
        capabilities: { supportsTools: boolean; supportsVision: boolean };
      };
      wangp: { ok: boolean; modelCount: number; templateCount: number };
    };
    expect(probes.strata.ok).toBe(true);
    expect(probes.strata.loaded).toBe(true);
    expect(probes.strata.models).toHaveLength(1);
    expect(probes.strata.capabilities.supportsTools).toBe(true);
    expect(probes.strata.capabilities.supportsVision).toBe(true);
    expect(probes.wangp.ok).toBe(true);
    expect(probes.wangp.modelCount).toBe(1);
    expect(probes.wangp.templateCount).toBe(1);

    const busyRes = await controlStrataVram(
      { baseUrl: 'http://127.0.0.1:8080/v1', allowLan: false, elasticReserveMib: 12_000 },
      'unload',
      { fetchFn: mockFetch },
    );
    expect(busyRes.ok).toBe(false);
    expect(busyRes.busy).toBe(true);

    // Direct helper smoke check with SSE payload
    const sseProbe = await probeWanGpServer(
      { mcpUrl: 'http://127.0.0.1:8000/mcp', allowLan: false, authMode: 'none' },
      {
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            id?: number;
            method: string;
            params?: { name?: string };
          };
          if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
          const result =
            body.method === 'initialize'
              ? { protocolVersion: '2025-03-26' }
              : {
                  content: [
                    {
                      type: 'text',
                      text:
                        body.params?.name === 'wangp_models'
                          ? JSON.stringify({ models: [{ id: 'ltx-2.3', kind: 'video' }] })
                          : JSON.stringify({}),
                    },
                  ],
                };
          return new Response(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`,
            {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        },
      },
    );
    expect(sseProbe.ok).toBe(true);
    expect(sseProbe.modelCount).toBe(1);

    // Direct probeStrataServer endpoint refusal check
    const refused = await probeStrataServer({
      baseUrl: 'https://example.com/v1',
      allowLan: false,
    });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('ENDPOINT_REFUSED');
  });
});
