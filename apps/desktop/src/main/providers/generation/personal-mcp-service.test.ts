import { describe, expect, it, vi } from 'vitest';
import {
  createPersonalMcpService,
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
});
