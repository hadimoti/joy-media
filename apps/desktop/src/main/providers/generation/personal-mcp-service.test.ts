import { describe, expect, it, vi } from 'vitest';
import {
  createPersonalMcpService,
  createStreamableHttpMcpClient,
  createWanGpExtraHeaders,
  discoverMcpOAuthMetadata,
  PERSONAL_MCP_PROVIDERS,
  PERSONAL_PROVIDERS_SETTING_KEY,
} from './personal-mcp-service.js';
import type { ElectronSecretStore } from '../../secrets/electron-secret-store.js';

function createMemoryDeps() {
  const settings = new Map<string, string>();
  const secrets = new Map<string, string>();
  const database = {
    getSetting: (key: string) => settings.get(key),
    setSetting: (key: string, value: string) => {
      settings.set(key, value);
    },
  };
  const secretStore: ElectronSecretStore = {
    set: async (handleId, secret) => {
      secrets.set(handleId, secret);
    },
    get: async (handleId) => secrets.get(handleId) ?? null,
    delete: async (handleId) => {
      secrets.delete(handleId);
    },
    redact: (text: string) => text,
    revokeSession: async (handleId) => {
      secrets.delete(handleId);
    },
    getRevocationStatus: () => undefined,
    acquireOrReason: async (handleId) => {
      const value = secrets.get(handleId);
      return value !== undefined
        ? { ok: true, secret: value }
        : { ok: false, code: 'CREDENTIAL_UNAVAILABLE', message: 'Missing secret' };
    },
  };
  return { database, secretStore, settings, secrets };
}

describe('personal-mcp-service (Runway & Kling OAuth 2.1 + PKCE + DCR + MCP)', () => {
  it('discovers RFC 9728 + RFC 8414 metadata for both root (Runway) and path-inserted (Kling) issuers', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === 'https://kling.ai/.well-known/oauth-protected-resource/mcp') {
        return new Response(
          JSON.stringify({
            resource: 'https://kling.ai/mcp',
            authorization_servers: ['https://kling.ai/auth'],
            scopes_supported: ['generation.create', 'generation.read', 'account.credit.read'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://kling.ai/.well-known/oauth-authorization-server/auth') {
        return new Response(
          JSON.stringify({
            issuer: 'https://kling.ai/auth',
            authorization_endpoint: 'https://kling.ai/auth/authorize',
            token_endpoint: 'https://kling.ai/auth/token',
            registration_endpoint: 'https://kling.ai/auth/register',
            revocation_endpoint: 'https://kling.ai/auth/revoke',
            code_challenge_methods_supported: ['S256'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const meta = await discoverMcpOAuthMetadata(PERSONAL_MCP_PROVIDERS.kling, fetchMock as never);
    expect(meta.issuer).toBe('https://kling.ai/auth');
    expect(meta.authorizationEndpoint).toBe('https://kling.ai/auth/authorize');
    expect(meta.registrationEndpoint).toBe('https://kling.ai/auth/register');
    expect(meta.revocationEndpoint).toBe('https://kling.ai/auth/revoke');
  });

  it('fails closed when OS secure storage is unavailable', async () => {
    const { database, secretStore } = createMemoryDeps();
    const service = createPersonalMcpService({
      database,
      secretStore,
      isSecureStorageAvailable: () => false,
      openAuthorizationUrl: vi.fn(async () => undefined),
    });
    await expect(service.connect('runway')).rejects.toThrow(/secure storage/i);
  });

  it('completes OAuth 2.1 + PKCE + DCR + MCP discovery, keeps tokens only in vault, and revokes on disconnect', async () => {
    const { database, secretStore, settings, secrets } = createMemoryDeps();
    let revokedCalls = 0;

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://mcp.runwayml.com/.well-known/oauth-protected-resource/mcp') {
        return new Response(
          JSON.stringify({
            resource: 'https://mcp.runwayml.com/mcp',
            authorization_servers: ['https://mcp.runwayml.com'],
            scopes_supported: ['openid', 'api:read_write'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://mcp.runwayml.com/.well-known/oauth-authorization-server') {
        return new Response(
          JSON.stringify({
            issuer: 'https://mcp.runwayml.com',
            authorization_endpoint: 'https://mcp.runwayml.com/authorize',
            token_endpoint: 'https://mcp.runwayml.com/token',
            registration_endpoint: 'https://mcp.runwayml.com/register',
            revocation_endpoint: 'https://mcp.runwayml.com/revoke',
            code_challenge_methods_supported: ['S256'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://mcp.runwayml.com/register') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          token_endpoint_auth_method: string;
        };
        expect(body.token_endpoint_auth_method).toBe('none');
        return new Response(JSON.stringify({ client_id: 'mcp_reg_test_123' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://mcp.runwayml.com/token') {
        return new Response(
          JSON.stringify({
            access_token: 'rw_access_secret_token_xyz',
            refresh_token: 'rw_refresh_secret_token_abc',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://mcp.runwayml.com/revoke') {
        revokedCalls += 1;
        return new Response('', { status: 200 });
      }
      if (url === 'https://mcp.runwayml.com/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (rpc.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { protocolVersion: '2025-03-26' },
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' },
            },
          );
        }
        if (rpc.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (rpc.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [
                  { name: 'whoami', description: 'Inspect current user' },
                  { name: 'show_plans_and_credits', description: 'Check balance' },
                  { name: 'generate_video', description: 'Generate video' },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (rpc.method === 'tools/call' && rpc.params?.name === 'whoami') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ id: 'usr_459', username: 'hadimoti459' }),
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (rpc.method === 'tools/call' && rpc.params?.name === 'show_plans_and_credits') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [{ type: 'text', text: 'Personal Pro plan: 2250 credits remaining' }],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      return new Response('not found', { status: 404 });
    });

    const service = createPersonalMcpService({
      database,
      secretStore,
      isSecureStorageAvailable: () => true,
      fetch: fetchMock as never,
      openAuthorizationUrl: async (authorizationUrl, expectedEndpoint) => {
        expect(expectedEndpoint).toBe('https://mcp.runwayml.com/authorize');
        const parsed = new URL(authorizationUrl);
        expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        // Simulate Chrome completing the loopback callback
        const cb = await fetch(
          `${redirectUri}?code=auth_code_999&state=${encodeURIComponent(state)}`,
        );
        expect(cb.status).toBe(200);
      },
    });

    const connected = await service.connect('runway');
    expect(connected.status).toBe('connected');
    expect(connected.accounts).toHaveLength(1);
    expect(connected.accounts[0]!.workspaceLabel).toBe('hadimoti459');
    expect(connected.accounts[0]!.creditClass).toBe('personal-paid');
    expect(connected.accounts[0]!.discoveredTools).toContain('generate_video');

    // Verify ZERO tokens leaked into public projection or database settings
    const rawSettings = settings.get(PERSONAL_PROVIDERS_SETTING_KEY) ?? '';
    expect(rawSettings).not.toContain('rw_access_secret_token_xyz');
    expect(rawSettings).not.toContain('rw_refresh_secret_token_abc');
    expect(JSON.stringify(connected)).not.toContain('rw_access_secret_token_xyz');
    expect(secrets.size).toBe(1);

    // Disconnect revokes remote token and deletes encrypted secret
    const disconnected = await service.disconnect('runway', connected.accounts[0]!.accountRefId);
    expect(disconnected.status).toBe('disconnected');
    expect(revokedCalls).toBe(1);
    expect(secrets.size).toBe(0);
  });

  it('supports keyless loopback, bearer-token, X-WanGP headers, loopback HTTP OAuth discovery, and 401 DCR re-registration for WanGP', async () => {
    // 1. Loopback HTTP OAuth discovery allowed ONLY when allowLoopbackHttp is true
    const oauthFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:8000/.well-known/oauth-protected-resource/mcp') {
        return new Response(
          JSON.stringify({
            resource: 'http://127.0.0.1:8000/mcp',
            authorization_servers: ['http://127.0.0.1:8000'],
            scopes_supported: ['mcp'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8000/.well-known/oauth-authorization-server') {
        return new Response(
          JSON.stringify({
            issuer: 'http://127.0.0.1:8000',
            authorization_endpoint: 'http://127.0.0.1:8000/authorize',
            token_endpoint: 'http://127.0.0.1:8000/token',
            registration_endpoint: 'http://127.0.0.1:8000/register',
            code_challenge_methods_supported: ['S256'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    await expect(
      discoverMcpOAuthMetadata(PERSONAL_MCP_PROVIDERS.wangp, oauthFetch as never),
    ).rejects.toThrow(/non-HTTPS|Could not discover/i);

    const localMeta = await discoverMcpOAuthMetadata(
      PERSONAL_MCP_PROVIDERS.wangp,
      oauthFetch as never,
      { allowLoopbackHttp: true },
    );
    expect(localMeta.authorizationEndpoint).toBe('http://127.0.0.1:8000/authorize');

    // Non-loopback HTTP MUST still be refused even when allowLoopbackHttp is true
    const remoteHttpFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            issuer: 'http://10.99.99.2:8000',
            authorization_endpoint: 'http://10.99.99.2:8000/authorize',
            token_endpoint: 'http://10.99.99.2:8000/token',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    await expect(
      discoverMcpOAuthMetadata(
        {
          ...PERSONAL_MCP_PROVIDERS.wangp,
          mcpUrl: 'http://10.99.99.2:8000/mcp',
          defaultIssuer: 'http://10.99.99.2:8000',
        },
        remoteHttpFetch as never,
        { allowLoopbackHttp: true },
      ),
    ).rejects.toThrow(/non-HTTPS/i);

    // 2. Keyless client omits Authorization header and sends X-WanGP-* headers + handles 401 retry
    let authAttempts = 0;
    const seenAuth: Array<string | undefined> = [];
    const seenAgentIds: Array<string | undefined> = [];
    const clientFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth.push(headers.Authorization);
      seenAgentIds.push(headers['X-WanGP-Agent-Id']);
      const rpc = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        authAttempts += 1;
        if (authAttempts === 1) return new Response('unauthorized', { status: 401 });
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('', { status: 202 });
    });

    let recovered = false;
    const client = createStreamableHttpMcpClient({
      mcpUrl: 'http://127.0.0.1:8000/mcp',
      extraHeaders: createWanGpExtraHeaders('joy-uuid-1', 'proj-1'),
      fetchFn: clientFetch as never,
      onUnauthorized: async () => {
        recovered = true;
        return true;
      },
    });
    await client.initialize();
    expect(recovered).toBe(true);
    expect(authAttempts).toBe(2);
    expect(seenAuth[0]).toBeUndefined();
    expect(seenAgentIds[0]).toBe('joy-uuid-1');

    // 3. WanGP auto re-registers DCR client on 401 across server restarts
    const { database, secretStore } = createMemoryDeps();
    let dcrRegistrations = 0;
    let currentAccess = 'wgp_tok_v1';
    let mcpFailOnce = false;
    const restartFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:8000/.well-known/oauth-protected-resource/mcp') {
        return new Response(
          JSON.stringify({
            resource: 'http://127.0.0.1:8000/mcp',
            authorization_servers: ['http://127.0.0.1:8000'],
            scopes_supported: ['mcp'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8000/.well-known/oauth-authorization-server') {
        return new Response(
          JSON.stringify({
            issuer: 'http://127.0.0.1:8000',
            authorization_endpoint: 'http://127.0.0.1:8000/authorize',
            token_endpoint: 'http://127.0.0.1:8000/token',
            registration_endpoint: 'http://127.0.0.1:8000/register',
            code_challenge_methods_supported: ['S256'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8000/register') {
        dcrRegistrations += 1;
        return new Response(JSON.stringify({ client_id: `wgp_client_${dcrRegistrations}` }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:8000/token') {
        const bodyStr = String(init?.body ?? '');
        if (bodyStr.includes('refresh_token')) {
          expect(bodyStr).toContain('client_id=wgp_client_2');
          currentAccess = 'wgp_tok_v2';
        }
        return new Response(
          JSON.stringify({
            access_token: currentAccess,
            refresh_token: 'wgp_refresh_1',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8000/mcp') {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const rpc = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
        if (mcpFailOnce && headers.Authorization === 'Bearer wgp_tok_v1') {
          mcpFailOnce = false;
          return new Response('stale client registration', { status: 401 });
        }
        if (rpc.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { protocolVersion: '2025-03-26' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (rpc.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { tools: [{ name: 'wangp_models', description: 'List models' }] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (rpc.method === 'tools/call') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: '{"models":[]}' }] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('', { status: 202 });
      }
      return new Response('not found', { status: 404 });
    });

    const wgpService = createPersonalMcpService({
      database,
      secretStore,
      isSecureStorageAvailable: () => true,
      fetch: restartFetch as never,
      openAuthorizationUrl: async (authorizationUrl) => {
        const parsed = new URL(authorizationUrl);
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        await fetch(`${redirectUri}?code=wgp_code_1&state=${encodeURIComponent(state)}`);
      },
    });
    const wgpConn = await wgpService.connect('wangp');
    expect(wgpConn.status).toBe('connected');
    expect(dcrRegistrations).toBe(1);

    mcpFailOnce = true;
    const callRes = await wgpService.invokeMcpTool(
      'wangp',
      wgpConn.accounts[0]!.accountRefId,
      wgpConn.accounts[0]!.connectionGeneration,
      'wangp_models',
      { action: 'search' },
    );
    expect(callRes.ok).toBe(true);
    expect(dcrRegistrations).toBe(2);
  });

  it('uses getProviderMcpUrl for dynamic WanGP port, refreshes via getValidAccessToken, and recovers 401 via recoverUnauthorized', async () => {
    const { database, secretStore } = createMemoryDeps();
    const base = 'http://127.0.0.1:7866';
    let clockMs = Date.parse('2026-12-28T00:00:00.000Z');
    let dcrCalls = 0;
    let refreshCalls = 0;

    const dynamicFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === `${base}/.well-known/oauth-protected-resource/mcp`) {
        return new Response(
          JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === `${base}/.well-known/oauth-authorization-server`) {
        return new Response(
          JSON.stringify({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            code_challenge_methods_supported: ['S256'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === `${base}/register`) {
        dcrCalls += 1;
        return new Response(JSON.stringify({ client_id: `dyn_wgp_${dcrCalls}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === `${base}/token`) {
        refreshCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: `tok_${refreshCalls}`,
            refresh_token: `ref_${refreshCalls}`,
            expires_in: 300,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === `${base}/mcp`) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { protocolVersion: '2025-03-26', capabilities: {}, tools: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const service = createPersonalMcpService({
      database,
      secretStore,
      isSecureStorageAvailable: () => true,
      getProviderMcpUrl: (id) => (id === 'wangp' ? `${base}/mcp` : undefined),
      fetch: dynamicFetch as never,
      now: () => clockMs,
      openAuthorizationUrl: async (authorizationUrl) => {
        const parsed = new URL(authorizationUrl);
        expect(parsed.origin).toBe(base);
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        await fetch(`${redirectUri}?code=code_7866&state=${encodeURIComponent(state)}`);
      },
    });

    const connected = await service.connect('wangp');
    expect(connected.status).toBe('connected');
    expect(dcrCalls).toBe(1);
    expect(await service.getValidAccessToken('wangp')).toBe('tok_1');

    // Advance past near-expiry threshold -> automatic refresh
    clockMs += 200_000;
    expect(await service.getValidAccessToken('wangp')).toBe('tok_2');

    // Simulate HTTP 401 -> recoverUnauthorized triggers DCR + refresh
    expect(await service.recoverUnauthorized('wangp')).toBe(true);
    expect(dcrCalls).toBe(2);
    expect(await service.getValidAccessToken('wangp')).toBe('tok_3');
  });
});
