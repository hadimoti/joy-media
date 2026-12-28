import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { normalizeByokSessionConfig } from '@joy-media/joy-agent-engine';
import {
  BUILTIN_PROVIDERS,
  createModelFromConfig,
  createProviderTransport,
  discoverStrataModelId,
  resolveAgentConfig,
  resolveProviderSettings,
  type ProviderTraffic,
} from './provider.js';
import type { HttpsRequest } from './public-endpoint-fetch.js';

const CHAT_REPLY = JSON.stringify({
  id: 'chatcmpl-test',
  object: 'chat.completion',
  created: 1,
  model: 'local-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

/** Stands in for https.request: it records each call, answers with a chat reply, or fails with the given error. No socket opens. */
function fakeHttps(fail?: Error) {
  const calls: Record<string, unknown>[] = [];
  const request = vi.fn(
    (options: Record<string, unknown>, onResponse: (res: IncomingMessage) => void) => {
      calls.push(options);
      const req = new EventEmitter();
      return Object.assign(req, {
        write: (): boolean => true,
        destroy: (): void => undefined,
        end: (): void => {
          if (fail !== undefined) {
            req.emit('error', fail);
            return;
          }
          const res = Readable.from([Buffer.from(CHAT_REPLY)]);
          Object.assign(res, {
            statusCode: 200,
            statusMessage: 'OK',
            headers: { 'content-type': 'application/json' },
          });
          onResponse(res as unknown as IncomingMessage);
        },
      });
    },
  );
  return { request: request as unknown as HttpsRequest, mock: request, calls };
}

function okFetch() {
  return vi.fn(
    async () =>
      new Response(CHAT_REPLY, { status: 200, headers: { 'content-type': 'application/json' } }),
  );
}

const PUBLIC_CUSTOM = normalizeByokSessionConfig({
  provider: 'custom',
  baseUrl: 'https://api.example.com/v1',
  modelId: 'local-model',
  apiKey: 'sk-test-not-a-real-key',
  consentToPublicEndpoint: true,
});

const LOOPBACK_CUSTOM = normalizeByokSessionConfig({
  provider: 'custom',
  baseUrl: 'http://127.0.0.1:1234/v1',
  modelId: 'local-model',
  apiKey: 'local-key',
});

// The CLI passes the owner's consent for a registry provider's public URL, so the engine accepts it.
const REGISTRY = normalizeByokSessionConfig({
  provider: 'openai-compatible',
  baseUrl: 'https://api.openai.com/v1',
  modelId: 'gpt-4o',
  apiKey: 'sk-test-not-a-real-key',
  consentToPublicEndpoint: true,
});

describe('the provider transport for a public custom endpoint', () => {
  it('sends the model request through the vetted transport and never through the global fetch', async () => {
    const globalFetch = okFetch();
    const https = fakeHttps();
    const resolveHost = vi.fn(async (_hostname: string) => ['93.184.216.34']);
    const traffic: ProviderTraffic = { requests: 0 };
    const model = createModelFromConfig(PUBLIC_CUSTOM, traffic, {
      fetch: globalFetch,
      request: https.request,
      resolveHost,
    });

    const result = await generateText({ model, prompt: 'Say hello.', maxRetries: 0 });

    expect(result.text).toBe('ok');
    expect(resolveHost).toHaveBeenCalledWith('api.example.com');
    expect(https.mock).toHaveBeenCalledTimes(1);
    expect(https.calls[0]).toMatchObject({
      hostname: 'api.example.com',
      path: '/v1/chat/completions',
      servername: 'api.example.com',
    });
    expect(globalFetch).not.toHaveBeenCalled();
    expect(traffic.requests).toBe(1);
  });

  it('records the refusal and never falls back to the global fetch when the name resolves privately', async () => {
    const globalFetch = okFetch();
    const https = fakeHttps();
    const traffic: ProviderTraffic = { requests: 0 };
    const model = createModelFromConfig(PUBLIC_CUSTOM, traffic, {
      fetch: globalFetch,
      request: https.request,
      resolveHost: async () => ['10.0.0.7'],
    });

    await expect(generateText({ model, prompt: 'Say hello.', maxRetries: 0 })).rejects.toThrow();

    expect(globalFetch).not.toHaveBeenCalled();
    expect(https.mock).not.toHaveBeenCalled();
    expect(traffic.networkErrorCode).toBe('ENDPOINT_REFUSED');
  });

  it('records the connection error code when the public endpoint cannot be reached', async () => {
    const globalFetch = okFetch();
    const https = fakeHttps(
      Object.assign(new Error('connect ECONNREFUSED 93.184.216.34:443'), { code: 'ECONNREFUSED' }),
    );
    const traffic: ProviderTraffic = { requests: 0 };
    const model = createModelFromConfig(PUBLIC_CUSTOM, traffic, {
      fetch: globalFetch,
      request: https.request,
      resolveHost: async () => ['93.184.216.34'],
    });

    await expect(generateText({ model, prompt: 'Say hello.', maxRetries: 0 })).rejects.toThrow();

    expect(globalFetch).not.toHaveBeenCalled();
    expect(traffic.networkErrorCode).toBe('ECONNREFUSED');
  });

  it('keeps the global fetch and resolves nothing for a loopback endpoint', async () => {
    const globalFetch = okFetch();
    const https = fakeHttps();
    const resolveHost = vi.fn(async (_hostname: string) => ['93.184.216.34']);
    const transport = createProviderTransport(LOOPBACK_CUSTOM, {
      fetch: globalFetch,
      request: https.request,
      resolveHost,
    });

    await transport('http://127.0.0.1:1234/v1/models', {});

    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(resolveHost).not.toHaveBeenCalled();
    expect(https.mock).not.toHaveBeenCalled();
  });

  it('keeps the global fetch and resolves nothing for a registry endpoint', async () => {
    const globalFetch = okFetch();
    const https = fakeHttps();
    const resolveHost = vi.fn(async (_hostname: string) => ['93.184.216.34']);
    const transport = createProviderTransport(REGISTRY, {
      fetch: globalFetch,
      request: https.request,
      resolveHost,
    });

    await transport('https://api.openai.com/v1/models', {});

    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(resolveHost).not.toHaveBeenCalled();
    expect(https.mock).not.toHaveBeenCalled();
  });
});

describe('CLI strata builtin provider', () => {
  it('exposes strata in BUILTIN_PROVIDERS with loopback default and STRATA_API_KEY', () => {
    expect(BUILTIN_PROVIDERS.strata).toEqual({
      kind: 'custom',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: '',
      envKey: 'STRATA_API_KEY',
    });
  });

  it('reads local-bridges.json URL and allows keyless loopback or auto-discovered model', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'joy-cli-strata-'));
    const prevHome = process.env.JOY_MEDIA_HOME;
    const prevKey = process.env.STRATA_API_KEY;
    try {
      process.env.JOY_MEDIA_HOME = tempHome;
      delete process.env.STRATA_API_KEY;
      writeFileSync(
        join(tempHome, 'local-bridges.json'),
        JSON.stringify({
          version: 1,
          strata: {
            enabled: true,
            baseUrl: 'http://127.0.0.1:8088',
            allowLan: false,
            defaultModelId: '',
          },
          wangp: { enabled: false, mcpUrl: 'http://127.0.0.1:8000/mcp' },
        }),
        'utf8',
      );

      const settings = resolveProviderSettings({ provider: 'strata', model: 'explicit-model' });
      expect(settings).toMatchObject({
        providerName: 'strata',
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:8088/v1',
        modelId: 'explicit-model',
        apiKey: undefined,
        apiKeySource: 'none',
        local: true,
      });

      const fetchFn = vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: 'nemochonk-95b' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      expect(await discoverStrataModelId({ baseUrl: 'http://127.0.0.1:8088', fetchFn })).toBe(
        'nemochonk-95b',
      );

      const resolved = await resolveAgentConfig({ provider: 'strata' }, undefined, { fetchFn });
      expect(resolved).toMatchObject({
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:8088/v1',
        modelId: 'nemochonk-95b',
        apiKey: '',
      });
    } finally {
      if (prevHome === undefined) delete process.env.JOY_MEDIA_HOME;
      else process.env.JOY_MEDIA_HOME = prevHome;
      if (prevKey === undefined) delete process.env.STRATA_API_KEY;
      else process.env.STRATA_API_KEY = prevKey;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('marks opted-in Strata LAN bridge as local: false while still allowing keyless access (P1-1)', () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'joy-cli-strata-lan-'));
    const prevHome = process.env.JOY_MEDIA_HOME;
    const prevKey = process.env.STRATA_API_KEY;
    try {
      process.env.JOY_MEDIA_HOME = tempHome;
      delete process.env.STRATA_API_KEY;
      writeFileSync(
        join(tempHome, 'local-bridges.json'),
        JSON.stringify({
          version: 1,
          strata: {
            enabled: true,
            baseUrl: 'http://10.99.99.2:8080',
            allowLan: true,
            defaultModelId: 'lan-model',
          },
          wangp: { enabled: false, mcpUrl: 'http://127.0.0.1:8000/mcp' },
        }),
        'utf8',
      );

      const settings = resolveProviderSettings({ provider: 'strata' });
      expect(settings).toMatchObject({
        providerName: 'strata',
        baseUrl: 'http://10.99.99.2:8080/v1',
        modelId: 'lan-model',
        apiKey: undefined,
        apiKeySource: 'none',
        local: false,
      });
    } finally {
      if (prevHome === undefined) delete process.env.JOY_MEDIA_HOME;
      else process.env.JOY_MEDIA_HOME = prevHome;
      if (prevKey === undefined) delete process.env.STRATA_API_KEY;
      else process.env.STRATA_API_KEY = prevKey;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
