import { describe, expect, it, vi } from 'vitest';
import { createDefaultStrataBridgeConfig } from '@joy-media/provider-sdk';
import {
  controlStrataModel,
  createStrataGpuHandoffCoordinator,
  inspectStrataBridge,
  type StrataFetch,
} from './strata-bridge.js';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('strata-bridge: inspectStrataBridge', () => {
  it('fails closed on refused endpoints without calling fetch or leaking API keys', async () => {
    const fetchFn = vi.fn<StrataFetch>();
    const secret = 'sk-strata-super-secret';

    const lanRefused = await inspectStrataBridge({
      baseUrl: 'http://192.168.1.50:8080/v1',
      apiKey: secret,
      allowLan: false,
      fetchFn,
    });
    expect(lanRefused.ok).toBe(false);
    expect(lanRefused.ok === false && lanRefused.code).toBe('ENDPOINT_REFUSED');
    expect(JSON.stringify(lanRefused)).not.toContain(secret);

    const metadataRefused = await inspectStrataBridge({
      baseUrl: 'http://169.254.169.254:8080/v1',
      apiKey: secret,
      allowLan: true,
      fetchFn,
    });
    expect(metadataRefused.ok).toBe(false);
    expect(metadataRefused.ok === false && metadataRefused.code).toBe('ENDPOINT_REFUSED');

    const publicRefused = await inspectStrataBridge({
      baseUrl: 'https://example.com/v1',
      apiKey: secret,
      allowLan: true,
      fetchFn,
    });
    expect(publicRefused.ok).toBe(false);
    expect(publicRefused.ok === false && publicRefused.code).toBe('ENDPOINT_REFUSED');

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('parses loaded state, rich model metadata, and /props capabilities', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetchFn: StrataFetch = async (url, init) => {
      calls.push({ url, auth: new Headers(init.headers).get('authorization') });
      if (url === 'http://127.0.0.1:8080/health') {
        return json({ status: 'ok', loaded: true });
      }
      if (url === 'http://127.0.0.1:8080/v1/models') {
        return json({
          data: [
            {
              id: 'nemochonk-95b',
              name: 'NemoChonk 95B',
              context_length: 65_536,
              limit: { output: 32_768 },
              modalities: ['text', 'image'],
            },
            {
              id: 'qwen-meta',
              meta: { n_ctx: 32_768, llamaswap: { max_output_tokens: 16_384 } },
              modalities: { vision: true, text: true },
            },
          ],
        });
      }
      if (url === 'http://127.0.0.1:8080/props') {
        return json({
          chat_template_caps: {
            supports_tools: true,
            supports_parallel_tool_calls: true,
            supports_vision: true,
          },
          is_sleeping: false,
        });
      }
      return new Response('not found', { status: 404 });
    };

    const result = await inspectStrataBridge({
      baseUrl: 'http://127.0.0.1:8080',
      apiKey: 'strata-secret-key',
      fetchFn,
    });

    expect(result).toEqual({
      ok: true,
      loaded: true,
      origin: 'http://127.0.0.1:8080',
      baseUrl: 'http://127.0.0.1:8080/v1',
      healthStatus: 'ok',
      models: [
        {
          id: 'nemochonk-95b',
          name: 'NemoChonk 95B',
          contextLength: 65_536,
          maxOutputTokens: 32_768,
          modalities: ['text', 'image'],
        },
        {
          id: 'qwen-meta',
          name: 'qwen-meta',
          contextLength: 32_768,
          maxOutputTokens: 16_384,
          modalities: ['vision', 'text'],
        },
      ],
      capabilities: {
        supportsTools: true,
        supportsParallelToolCalls: true,
        supportsVision: true,
        isSleeping: false,
      },
    });
    expect(calls.every((c) => c.auth === 'Bearer strata-secret-key')).toBe(true);
  });

  it('falls back to /v1/status on /health 404 and reports unloaded / lazy state', async () => {
    const urls: string[] = [];
    const fetchFn: StrataFetch = async (url) => {
      urls.push(url);
      if (url.endsWith('/health')) return new Response('missing', { status: 404 });
      if (url.endsWith('/v1/status')) return json({ status: 'lazy', loaded: false });
      if (url.endsWith('/v1/models'))
        return json({ data: [{ id: 'muse-30b', max_model_len: 16384 }] });
      if (url.endsWith('/props')) return json({ is_sleeping: true, chat_template_caps: {} });
      return new Response('', { status: 404 });
    };

    const result = await inspectStrataBridge({
      baseUrl: 'http://10.99.99.2:8080/v1',
      allowLan: true,
      fetchFn,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.loaded).toBe(false);
      expect(result.capabilities.isSleeping).toBe(true);
      expect(result.models[0]).toMatchObject({ id: 'muse-30b', contextLength: 16384 });
    }
    expect(urls).toContain('http://10.99.99.2:8080/health');
    expect(urls).toContain('http://10.99.99.2:8080/v1/status');
  });
});

describe('strata-bridge: controlStrataModel', () => {
  it('calls /v1/load, /v1/unload?wait=1, and /v1/vram with expected payloads', async () => {
    const recorded: {
      url: string;
      method: string | undefined;
      body: unknown;
      auth: string | null;
    }[] = [];
    const fetchFn: StrataFetch = async (url, init) => {
      recorded.push({
        url,
        method: init.method,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        auth: new Headers(init.headers).get('authorization'),
      });
      return json({ message: 'done' });
    };

    expect(
      await controlStrataModel({
        baseUrl: 'http://127.0.0.1:8080/v1',
        apiKey: 'k-test',
        action: 'unload',
        waitSeconds: 20,
        fetchFn,
      }),
    ).toMatchObject({ ok: true, action: 'unload', status: 200 });

    expect(
      await controlStrataModel({
        baseUrl: 'http://127.0.0.1:8080/v1',
        action: 'load',
        fetchFn,
      }),
    ).toMatchObject({ ok: true, action: 'load' });

    expect(
      await controlStrataModel({
        baseUrl: 'http://127.0.0.1:8080/v1',
        action: 'vram-shrink',
        reserveMib: 12_000,
        fetchFn,
      }),
    ).toMatchObject({ ok: true, action: 'vram-shrink' });

    expect(
      await controlStrataModel({
        baseUrl: 'http://127.0.0.1:8080/v1',
        action: 'vram-restore',
        fetchFn,
      }),
    ).toMatchObject({ ok: true, action: 'vram-restore' });

    expect(recorded).toEqual([
      {
        url: 'http://127.0.0.1:8080/v1/unload?wait=1',
        method: 'POST',
        body: { wait_seconds: 20 },
        auth: 'Bearer k-test',
      },
      {
        url: 'http://127.0.0.1:8080/v1/load',
        method: 'POST',
        body: {},
        auth: null,
      },
      {
        url: 'http://127.0.0.1:8080/v1/vram',
        method: 'POST',
        body: { reserve_mib: 12_000 },
        auth: null,
      },
      {
        url: 'http://127.0.0.1:8080/v1/vram',
        method: 'POST',
        body: { reserve_mib: null },
        auth: null,
      },
    ]);
  });

  it('handles 409 Conflict gracefully as busy without throwing', async () => {
    const result = await controlStrataModel({
      baseUrl: 'http://127.0.0.1:8080/v1',
      action: 'unload',
      fetchFn: async () => json({ error: 'active generation' }, 409),
    });
    expect(result).toMatchObject({
      ok: false,
      busy: true,
      code: 'BUSY',
      status: 409,
    });
  });

  it('rejects invalid reserveMib for vram-shrink and refuses disallowed endpoints', async () => {
    const fetchFn = vi.fn<StrataFetch>();
    expect(
      await controlStrataModel({
        baseUrl: 'http://127.0.0.1:8080/v1',
        action: 'vram-shrink',
        reserveMib: 0,
        fetchFn,
      }),
    ).toMatchObject({ ok: false, busy: false, code: 'INVALID_ARGUMENT' });

    expect(
      await controlStrataModel({
        baseUrl: 'http://192.168.0.10:8080/v1',
        action: 'load',
        allowLan: false,
        fetchFn,
      }),
    ).toMatchObject({ ok: false, busy: false, code: 'ENDPOINT_REFUSED' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('strata-bridge: createStrataGpuHandoffCoordinator', () => {
  it('is a no-op when disabled or in keep-loaded mode', async () => {
    const controlModel = vi.fn();
    const disabled = createStrataGpuHandoffCoordinator({
      getConfig: () => ({ ...createDefaultStrataBridgeConfig(), enabled: false }),
      controlModel,
    });
    const restoreDisabled = await disabled.prepareForVisualGeneration();
    await restoreDisabled();

    const keepLoaded = createStrataGpuHandoffCoordinator({
      getConfig: () => ({
        ...createDefaultStrataBridgeConfig(),
        enabled: true,
        gpuCoexistenceMode: 'keep-loaded',
      }),
      controlModel,
    });
    const restoreKeep = await keepLoaded.prepareForVisualGeneration();
    await restoreKeep();

    expect(controlModel).not.toHaveBeenCalled();
  });

  it('unloads before visual generation and restores once on callback (swallowing restore errors)', async () => {
    const actions: string[] = [];
    const logs: string[] = [];
    const coordinator = createStrataGpuHandoffCoordinator({
      getConfig: () => ({
        ...createDefaultStrataBridgeConfig(),
        enabled: true,
        gpuCoexistenceMode: 'unload-during-visual',
      }),
      getApiKey: () => 'secret-k',
      logger: (msg) => logs.push(msg),
      controlModel: async (options) => {
        actions.push(options.action);
        if (options.action === 'load') {
          throw new Error('server restarted during load');
        }
        return { ok: true, action: options.action, status: 200 };
      },
    });

    const restore = await coordinator.prepareForVisualGeneration();
    expect(actions).toEqual(['unload']);
    await expect(restore()).resolves.toBeUndefined();
    await expect(restore()).resolves.toBeUndefined();
    expect(actions).toEqual(['unload', 'load']);
    expect(logs.some((m) => m.includes('restore'))).toBe(true);
  });

  it('shrinks and restores VRAM in elastic-vram mode', async () => {
    const calls: { action: string; reserveMib?: number | undefined }[] = [];
    const coordinator = createStrataGpuHandoffCoordinator({
      getConfig: () => ({
        ...createDefaultStrataBridgeConfig(),
        enabled: true,
        gpuCoexistenceMode: 'elastic-vram',
        elasticReserveMib: 14_000,
      }),
      controlModel: async (options) => {
        calls.push({ action: options.action, reserveMib: options.reserveMib });
        return { ok: true, action: options.action, status: 200 };
      },
    });

    const restore = await coordinator.prepareForVisualGeneration();
    await restore();
    expect(calls).toEqual([
      { action: 'vram-shrink', reserveMib: 14_000 },
      { action: 'vram-restore', reserveMib: undefined },
    ]);
  });

  it('skips restore if unload returns busy (409)', async () => {
    const actions: string[] = [];
    const logs: string[] = [];
    const coordinator = createStrataGpuHandoffCoordinator({
      getConfig: () => ({
        ...createDefaultStrataBridgeConfig(),
        enabled: true,
        gpuCoexistenceMode: 'unload-during-visual',
      }),
      logger: (msg) => logs.push(msg),
      controlModel: async (options) => {
        actions.push(options.action);
        return {
          ok: false,
          busy: true,
          action: options.action,
          status: 409,
          code: 'BUSY',
          message: 'busy',
        };
      },
    });

    const restore = await coordinator.prepareForVisualGeneration();
    await restore();
    expect(actions).toEqual(['unload']);
    expect(logs).toHaveLength(1);
  });
});
