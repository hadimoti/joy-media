/**
 * PA-FR / PA-FK / PA-A / PA-R / PA-K — Native Desktop OAuth 2.1 + PKCE S256 + RFC 7591 DCR
 * and Streamable HTTP MCP Client for Personal AI Media Providers (Runway & Kling).
 *
 * Security & privacy invariants:
 * - Main process exclusively owns OAuth sign-in, token refresh, revocation, and MCP calls.
 * - Uses the user's real existing Chrome profile (never headless, never an unknown/temp profile).
 * - Stores OAuth tokens ONLY via Electron's OS-backed encrypted secret store (DPAPI/Keychain),
 *   failing closed whenever secure storage is unavailable.
 * - Exposes ONLY opaque account references, workspace labels, credit summaries, and reviewed
 *   tool names to the renderer — NEVER tokens, auth codes, upload tickets, or signed URLs.
 */

import { createHash } from 'node:crypto';
import {
  KLING_DEFAULT_ISSUER,
  KLING_MCP_URL,
  RUNWAY_DEFAULT_ISSUER,
  RUNWAY_MCP_URL,
  WANGP_DEFAULT_MCP_URL,
  evaluateEndpoint,
  isLoopbackHostname,
  normalizeWanGpMcpUrl,
} from '@joy-media/provider-sdk';
import {
  createPkcePair,
  randomToken,
  startLoopbackCallback,
  type FetchLike,
} from '@joy-media/provider-oauth';
import type { LocalDatabase } from '../../../store/local-database.js';
import type { ElectronSecretStore } from '../../secrets/electron-secret-store.js';

export type PersonalMcpProviderId = 'runway' | 'kling' | 'wangp';

export const WANGP_AGENT_ID_HEADER = 'X-WanGP-Agent-Id' as const;
export const WANGP_PROJECT_ID_HEADER = 'X-WanGP-Project-Id' as const;

export type StreamableHttpMcpAuthMode = 'none' | 'bearer-token' | 'mcp-oauth';

export interface PersonalMcpProviderConfig {
  readonly providerId: PersonalMcpProviderId;
  readonly displayName: string;
  readonly mcpUrl: string;
  readonly defaultIssuer: string;
  readonly defaultScopes: readonly string[];
  readonly oauthDisclosure: string;
  readonly creditDisclosure: string;
}

export const PERSONAL_MCP_PROVIDERS: Readonly<
  Record<PersonalMcpProviderId, PersonalMcpProviderConfig>
> = Object.freeze({
  runway: {
    providerId: 'runway',
    displayName: 'Runway',
    mcpUrl: RUNWAY_MCP_URL,
    defaultIssuer: RUNWAY_DEFAULT_ISSUER,
    defaultScopes: ['openid', 'api:read_write'],
    oauthDisclosure: 'Chrome OAuth 2.1 + PKCE · tokens stay encrypted in OS storage.',
    creditDisclosure:
      'Uses your personal Runway subscription credits only when you approve generation.',
  },
  kling: {
    providerId: 'kling',
    displayName: 'Kling',
    mcpUrl: KLING_MCP_URL,
    defaultIssuer: KLING_DEFAULT_ISSUER,
    defaultScopes: ['generation.create', 'generation.read', 'account.credit.read'],
    oauthDisclosure: 'Chrome OAuth 2.1 + PKCE · tokens stay encrypted in OS storage.',
    creditDisclosure: 'Uses personal Kling credits only when you approve generation.',
  },
  wangp: {
    providerId: 'wangp',
    displayName: 'WanGP (Local)',
    mcpUrl: WANGP_DEFAULT_MCP_URL,
    defaultIssuer: new URL(WANGP_DEFAULT_MCP_URL).origin,
    defaultScopes: ['mcp'],
    oauthDisclosure:
      'Connects to your own local WanGP MCP v2.1 server (None, Bearer token, or OAuth 2.1 PKCE). Tokens stay encrypted in OS storage.',
    creditDisclosure:
      'Local GPU (0 credits). External tool by DeepBeepMeep under WanGP Community License 2.0.',
  },
});

export const PERSONAL_MCP_PROVIDER_IDS: readonly PersonalMcpProviderId[] = Object.freeze([
  'runway',
  'kling',
  'wangp',
]);

export function isPersonalMcpProviderId(value: unknown): value is PersonalMcpProviderId {
  return value === 'runway' || value === 'kling' || value === 'wangp';
}

export function createWanGpExtraHeaders(
  agentId: string,
  projectId?: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const trimmedAgentId = agentId.trim();
  if (trimmedAgentId.length > 0) {
    headers[WANGP_AGENT_ID_HEADER] = trimmedAgentId;
  }
  const trimmedProjectId = projectId?.trim();
  if (trimmedProjectId && trimmedProjectId.length > 0) {
    headers[WANGP_PROJECT_ID_HEADER] = trimmedProjectId;
  }
  return headers;
}

export function isAllowedOAuthEndpointUrl(candidate: string, allowLoopbackHttp = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.protocol === 'https:') return true;
  if (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
    return true;
  }
  return false;
}

export interface PersonalProviderAccountOptionPublic {
  readonly accountRefId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
  readonly discoveredTools?: readonly string[];
  readonly creditSummary?: string;
}

export interface PersonalProviderAccountEntryPublic {
  readonly providerId: PersonalMcpProviderId;
  readonly displayName: string;
  readonly status:
    'connected' | 'disconnected' | 'reauth-required' | 'unsupported' | 'hold-disabled';
  readonly activeAccountRefId?: string;
  readonly accounts: readonly PersonalProviderAccountOptionPublic[];
  readonly oauthDisclosure: string;
  readonly creditDisclosure: string;
  readonly reason?: string;
}

interface PersistedPersonalAccountMeta {
  readonly accountRefId: string;
  readonly providerId: PersonalMcpProviderId;
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
  readonly discoveredTools: readonly string[];
  readonly creditSummary?: string;
  readonly status: 'connected' | 'reauth-required';
  readonly connectedAt: string;
  readonly lastRefreshedAt: string;
}

interface PersistedPersonalProvidersState {
  readonly version: 1;
  readonly activeByProvider: Partial<Record<PersonalMcpProviderId, string>>;
  readonly accounts: readonly PersistedPersonalAccountMeta[];
}

interface EncryptedPersonalTokenPayload {
  readonly version: 1;
  readonly providerId: PersonalMcpProviderId;
  readonly accountRefId: string;
  readonly clientId: string;
  readonly issuer: string;
  readonly mcpUrl: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly revocationEndpoint?: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs?: number;
  readonly scopes: readonly string[];
}

interface OAuthMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly revocationEndpoint?: string;
  readonly scopesSupported: readonly string[];
}

export interface DiscoveredMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Record<string, unknown>;
}

export interface BoundPersonalAccountRecord {
  readonly accountRefId: string;
  readonly providerId: PersonalMcpProviderId;
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
  readonly discoveredTools: readonly string[];
  readonly creditSummary?: string;
  readonly status: 'connected' | 'reauth-required';
}

export type McpToolCallOutcome =
  | {
      readonly ok: true;
      readonly text: string;
      readonly parsed: unknown;
      readonly isError: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'AUTH_REQUIRED'
        | 'ACCOUNT_REVOKED'
        | 'STALE_CONNECTION_GENERATION'
        | 'RATE_LIMITED'
        | 'NETWORK_OR_TIMEOUT'
        | 'PROVIDER_ERROR';
      readonly message: string;
      readonly statusCode?: number;
      readonly uncertain?: boolean;
    };

export type AuthorizedDownloadOutcome =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly contentType: string;
      readonly finalHost: string;
      readonly elapsedMs: number;
    }
  | {
      readonly ok: false;
      readonly code:
        'HOST_NOT_PINNED' | 'EXPIRED_RESULT' | 'SIZE_EXCEEDED' | 'TIMEOUT' | 'DOWNLOAD_FAILED';
      readonly message: string;
    };

export interface PersonalMcpServiceDeps {
  readonly database: Pick<LocalDatabase, 'getSetting' | 'setSetting'>;
  readonly secretStore: ElectronSecretStore;
  readonly isSecureStorageAvailable: () => boolean;
  readonly openAuthorizationUrl: (
    authorizationUrl: string,
    expectedAuthorizationEndpoint: string,
  ) => Promise<void>;
  readonly onCallbackReceived?: () => void;
  /** Optional dynamic MCP URL resolver (e.g. WanGP configured port `:7866/mcp`). */
  readonly getProviderMcpUrl?: (providerId: PersonalMcpProviderId) => string | undefined;
  /** Optional dynamic LAN bridge opt-in resolver for WanGP endpoint validation. */
  readonly getProviderAllowLan?: (providerId: PersonalMcpProviderId) => boolean | undefined;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  readonly callbackTimeoutMs?: number;
}

export const PERSONAL_PROVIDERS_SETTING_KEY = 'joy-media.personal-providers.v1';

function secretHandleFor(providerId: PersonalMcpProviderId, accountRefId: string): string {
  return `joy.pa.oauth.v1:${providerId}:${accountRefId}`;
}

function stableRefId(
  providerId: PersonalMcpProviderId,
  issuer: string,
  subject: string,
  workspaceId: string,
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([providerId, issuer, subject, workspaceId]))
    .digest('hex')
    .slice(0, 20);
  return `pa_${providerId}_${hash}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asNonEmptyId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function sanitizePublicText(raw: string, maxLen = 180): string {
  const cleaned = raw
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [redacted]')
    .replaceAll(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/gu, '[redacted-jwt]')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function parseJsonOrSsePayload(contentType: string, rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (contentType.toLowerCase().includes('text/event-stream') || trimmed.startsWith('data:')) {
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        const piece = line.slice(5).trim();
        if (piece && piece !== '[DONE]') dataLines.push(piece);
      }
    }
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(dataLines[i]!);
      } catch {
        /* try earlier frame */
      }
    }
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export interface DiscoverMcpOAuthMetadataOptions {
  /** Allow `http://127.0.0.1[:port]` / `http://localhost[:port]` OAuth endpoints (WanGP local `--mcp-auth`). Non-loopback always requires HTTPS. */
  readonly allowLoopbackHttp?: boolean | undefined;
}

export async function discoverMcpOAuthMetadata(
  config: PersonalMcpProviderConfig,
  fetchFn: FetchLike,
  options: DiscoverMcpOAuthMetadataOptions = {},
): Promise<OAuthMetadata> {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const mcpUrl = new URL(config.mcpUrl);
  let issuer = config.defaultIssuer;

  // Step 1: RFC 9728 Protected Resource Metadata
  const prmCandidates = [
    `${mcpUrl.origin}/.well-known/oauth-protected-resource${mcpUrl.pathname}`,
    `${mcpUrl.origin}/.well-known/oauth-protected-resource`,
  ];
  let prmScopes: string[] = [];
  for (const candidate of prmCandidates) {
    try {
      const res = await fetchFn(candidate, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const body = (await res.json()) as unknown;
      if (isRecord(body)) {
        const servers = body.authorization_servers;
        if (
          Array.isArray(servers) &&
          typeof servers[0] === 'string' &&
          isAllowedOAuthEndpointUrl(servers[0], allowLoopbackHttp)
        ) {
          issuer = servers[0].replace(/\/+$/u, '');
        }
        if (Array.isArray(body.scopes_supported)) {
          prmScopes = body.scopes_supported.filter((s): s is string => typeof s === 'string');
        }
        break;
      }
    } catch {
      /* try next candidate */
    }
  }

  // Step 2: RFC 8414 Authorization Server Metadata (supports path-inserted issuer paths)
  const issuerUrl = new URL(issuer);
  const issuerPath = issuerUrl.pathname.replace(/\/+$/u, '');
  const asCandidates = issuerPath
    ? [
        `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        `${issuer}/.well-known/oauth-authorization-server`,
        `${issuer}/.well-known/openid-configuration`,
      ]
    : [
        `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
        `${issuerUrl.origin}/.well-known/openid-configuration`,
      ];

  for (const candidate of asCandidates) {
    try {
      const res = await fetchFn(candidate, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const body = (await res.json()) as unknown;
      if (!isRecord(body)) continue;
      const authorizationEndpoint = asNonEmptyString(body.authorization_endpoint);
      const tokenEndpoint = asNonEmptyString(body.token_endpoint);
      if (!authorizationEndpoint || !tokenEndpoint) continue;
      if (
        !isAllowedOAuthEndpointUrl(authorizationEndpoint, allowLoopbackHttp) ||
        !isAllowedOAuthEndpointUrl(tokenEndpoint, allowLoopbackHttp)
      ) {
        throw new Error(`Refused non-HTTPS OAuth endpoints from ${config.displayName}`);
      }
      const methods = Array.isArray(body.code_challenge_methods_supported)
        ? body.code_challenge_methods_supported
        : [];
      if (methods.length > 0 && !methods.includes('S256')) {
        throw new Error(`${config.displayName} OAuth server does not advertise PKCE S256.`);
      }
      const scopesSupported = Array.isArray(body.scopes_supported)
        ? body.scopes_supported.filter((s): s is string => typeof s === 'string')
        : prmScopes.length > 0
          ? prmScopes
          : [...config.defaultScopes];
      const registrationEndpoint = asNonEmptyString(body.registration_endpoint);
      const revocationEndpoint = asNonEmptyString(body.revocation_endpoint);
      return {
        issuer: asNonEmptyString(body.issuer) ?? issuer,
        authorizationEndpoint,
        tokenEndpoint,
        ...(registrationEndpoint &&
        isAllowedOAuthEndpointUrl(registrationEndpoint, allowLoopbackHttp)
          ? { registrationEndpoint }
          : {}),
        ...(revocationEndpoint && isAllowedOAuthEndpointUrl(revocationEndpoint, allowLoopbackHttp)
          ? { revocationEndpoint }
          : {}),
        scopesSupported,
      };
    } catch (error) {
      if (error instanceof Error && /Refused non-HTTPS|PKCE S256/u.test(error.message)) {
        throw error;
      }
    }
  }

  throw new Error(
    `Could not discover OAuth 2.1 authorization metadata for ${config.displayName} (${config.mcpUrl}).`,
  );
}

export async function registerDynamicPublicClient(
  registrationEndpoint: string,
  redirectUri: string,
  scopes: readonly string[],
  fetchFn: FetchLike,
): Promise<string> {
  const response = await fetchFn(registrationEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: 'JOY Media Desktop',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(scopes.length > 0 ? { scope: scopes.join(' ') } : {}),
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Dynamic OAuth client registration failed (HTTP ${response.status}): ${sanitizePublicText(text, 120)}`,
    );
  }
  const parsed = JSON.parse(text) as unknown;
  const clientId = isRecord(parsed) ? asNonEmptyString(parsed.client_id) : undefined;
  if (!clientId) {
    throw new Error('Dynamic OAuth client registration succeeded without a client_id.');
  }
  return clientId;
}

export interface McpHttpError extends Error {
  readonly statusCode: number;
}

function createMcpHttpError(message: string, statusCode: number): McpHttpError {
  const err = new Error(message) as McpHttpError;
  Object.defineProperty(err, 'statusCode', { value: statusCode, enumerable: true });
  return err;
}

export interface StreamableHttpMcpClientOptions {
  readonly mcpUrl: string;
  readonly getAuthHeaders?:
    | (() => Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>)
    | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly fetchFn: FetchLike;
  /**
   * Optional HTTP 401 recovery callback (e.g. re-registering a WanGP RFC 7591 DCR client and
   * refreshing credentials after a server restart). When it returns `true`, the request is retried once.
   */
  readonly onUnauthorized?: (() => Promise<boolean> | boolean) | undefined;
  readonly clientInfo?: { readonly name: string; readonly version: string } | undefined;
}

export interface StreamableHttpMcpClientHandle {
  initialize(): Promise<void>;
  listTools(): Promise<readonly DiscoveredMcpTool[]>;
  callToolDetailed(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ readonly text: string; readonly parsed: unknown; readonly isError: boolean }>;
  callTool(name: string, args?: Record<string, unknown>): Promise<string>;
  getSessionId(): string | undefined;
}

export function createStreamableHttpMcpClient(
  options: StreamableHttpMcpClientOptions,
): StreamableHttpMcpClientHandle {
  let sessionId: string | undefined;
  let nextId = 1;
  const clientInfo = options.clientInfo ?? { name: 'JOY Media Desktop', version: '1.2.5' };

  async function rpc(
    method: string,
    params?: Record<string, unknown>,
    isNotification = false,
    allowUnauthorizedRetry = true,
  ): Promise<unknown> {
    const id = isNotification ? undefined : nextId++;
    const authHeaders = options.getAuthHeaders ? await options.getAuthHeaders() : undefined;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(options.extraHeaders ?? {}),
      ...(authHeaders ?? {}),
    };
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    const payload = isNotification
      ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
      : { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };

    const res = await options.fetchFn(options.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession) sessionId = returnedSession;
    const rawText = await res.text();
    if (res.status === 401 && allowUnauthorizedRetry && options.onUnauthorized) {
      const recovered = await options.onUnauthorized();
      if (recovered) {
        sessionId = undefined;
        return rpc(method, params, isNotification, false);
      }
    }
    if (!res.ok) {
      throw createMcpHttpError(
        `MCP ${method} failed (HTTP ${res.status}): ${sanitizePublicText(rawText, 120)}`,
        res.status,
      );
    }
    if (isNotification) return null;
    const decoded = parseJsonOrSsePayload(res.headers.get('content-type') ?? '', rawText);
    if (isRecord(decoded) && isRecord(decoded.error)) {
      const msg = asNonEmptyString(decoded.error.message) ?? 'MCP JSON-RPC error';
      throw new Error(`MCP ${method} error: ${sanitizePublicText(msg, 120)}`);
    }
    return isRecord(decoded) ? decoded.result : decoded;
  }

  return {
    async initialize(): Promise<void> {
      await rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo,
      });
      try {
        await rpc('notifications/initialized', undefined, true);
      } catch {
        /* some MCP servers do not require or acknowledge notifications/initialized */
      }
    },

    async listTools(): Promise<readonly DiscoveredMcpTool[]> {
      const tools: DiscoveredMcpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 8; page += 1) {
        const result = await rpc('tools/list', cursor ? { cursor } : {});
        if (!isRecord(result) || !Array.isArray(result.tools)) break;
        for (const item of result.tools) {
          if (!isRecord(item)) continue;
          const name = asNonEmptyString(item.name);
          if (!name) continue;
          tools.push({
            name,
            description: sanitizePublicText(asNonEmptyString(item.description) ?? '', 140),
            ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
          });
        }
        cursor = asNonEmptyString(result.nextCursor);
        if (!cursor) break;
      }
      return tools;
    },

    async callToolDetailed(
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<{ readonly text: string; readonly parsed: unknown; readonly isError: boolean }> {
      const result = await rpc('tools/call', { name, arguments: args });
      if (!isRecord(result)) return { text: '', parsed: result, isError: false };
      const isError = result.isError === true;
      let text = '';
      if (Array.isArray(result.content)) {
        const parts: string[] = [];
        for (const entry of result.content) {
          if (isRecord(entry) && typeof entry.text === 'string') {
            parts.push(entry.text);
          }
        }
        if (parts.length > 0) text = parts.join('\n');
      }
      if (!text && result.structuredContent !== undefined) {
        text = JSON.stringify(result.structuredContent);
      }
      if (!text) {
        text = JSON.stringify(result);
      }
      let parsed: unknown = result.structuredContent;
      if (parsed === undefined) {
        try {
          parsed = JSON.parse(text);
        } catch {
          const match = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/u);
          if (match) {
            try {
              parsed = JSON.parse(match[0]);
            } catch {
              parsed = undefined;
            }
          }
        }
      }
      return { text, parsed, isError };
    },

    async callTool(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const res = await this.callToolDetailed(name, args);
      return res.text;
    },

    getSessionId(): string | undefined {
      return sessionId;
    },
  };
}

class StreamableHttpMcpClient {
  private readonly inner: StreamableHttpMcpClientHandle;

  constructor(mcpUrl: string, accessToken: string, fetchFn: FetchLike) {
    this.inner = createStreamableHttpMcpClient({
      mcpUrl,
      fetchFn,
      getAuthHeaders: () => ({ Authorization: `Bearer ${accessToken}` }),
    });
  }

  initialize(): Promise<void> {
    return this.inner.initialize();
  }

  listTools(): Promise<readonly DiscoveredMcpTool[]> {
    return this.inner.listTools();
  }

  callToolDetailed(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ readonly text: string; readonly parsed: unknown; readonly isError: boolean }> {
    return this.inner.callToolDetailed(name, args);
  }

  callTool(name: string, args: Record<string, unknown> = {}): Promise<string> {
    return this.inner.callTool(name, args);
  }
}

export interface WanGpMcpClientOptions {
  readonly mcpUrl: string;
  readonly authMode: StreamableHttpMcpAuthMode;
  readonly agentId: string;
  readonly projectId?: string | undefined;
  readonly getBearerToken?: (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly getOAuthAccessToken?:
    (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly onUnauthorized?: (() => Promise<boolean> | boolean) | undefined;
  readonly fetchFn: FetchLike;
}

/**
 * Convenience factory constructing a WanGP Streamable HTTP MCP v2.1 client supporting
 * `none` (keyless loopback), `bearer-token`, and `mcp-oauth` auth modes with
 * `X-WanGP-Agent-Id` and optional `X-WanGP-Project-Id` isolation headers.
 */
export function createWanGpMcpClient(
  options: WanGpMcpClientOptions,
): StreamableHttpMcpClientHandle {
  const extraHeaders = createWanGpExtraHeaders(options.agentId, options.projectId);
  return createStreamableHttpMcpClient({
    mcpUrl: options.mcpUrl,
    extraHeaders,
    fetchFn: options.fetchFn,
    onUnauthorized: options.authMode === 'mcp-oauth' ? options.onUnauthorized : undefined,
    getAuthHeaders: async (): Promise<Record<string, string>> => {
      if (options.authMode === 'none') return {};
      if (options.authMode === 'bearer-token') {
        const token = (await options.getBearerToken?.())?.trim();
        return token ? { Authorization: `Bearer ${token}` } : {};
      }
      const token = (await options.getOAuthAccessToken?.())?.trim();
      return token ? { Authorization: `Bearer ${token}` } : {};
    },
  });
}

function extractIdentitySummary(
  providerId: PersonalMcpProviderId,
  whoamiRaw: string,
  workspacesRaw: string,
  creditsRaw: string,
): {
  readonly subject: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
  readonly creditSummary?: string;
} {
  const tryParse = (txt: string): Record<string, unknown> | undefined => {
    try {
      const p = JSON.parse(txt) as unknown;
      return isRecord(p) ? p : undefined;
    } catch {
      return undefined;
    }
  };

  const who = tryParse(whoamiRaw);
  const ws = tryParse(workspacesRaw);
  const cred = tryParse(creditsRaw);

  const whoTeam = isRecord(who?.team)
    ? who.team
    : Array.isArray(who?.teams) && isRecord(who.teams[0])
      ? who.teams[0]
      : undefined;
  const whoUser = isRecord(who?.user) ? who.user : undefined;
  const whoAccount = isRecord(who?.account) ? who.account : undefined;
  const whoData = isRecord(who?.data) ? who.data : undefined;
  const credData = isRecord(cred?.data) ? cred.data : undefined;

  const emailMatch = `${whoamiRaw}\n${workspacesRaw}`.match(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u,
  );
  const textIdMatch = `${whoamiRaw}\n${workspacesRaw}`.match(
    /(?:"(?:user_?id|team_?id|workspace_?id|account_?id|id)"\s*:\s*"?([A-Za-z0-9_-]{4,})"?|\b(?:user|team|workspace|account)[\s._-]+id\s*[:=]\s*([A-Za-z0-9_-]{4,}))/iu,
  );
  const extractedTextId = textIdMatch?.[1] ?? textIdMatch?.[2];
  const subject =
    asNonEmptyId(who?.id) ??
    asNonEmptyId(who?.user_id) ??
    asNonEmptyId(who?.userId) ??
    asNonEmptyId(whoUser?.id) ??
    asNonEmptyId(whoUser?.userId) ??
    asNonEmptyId(whoAccount?.id) ??
    asNonEmptyId(whoData?.userId) ??
    asNonEmptyId(whoData?.id) ??
    asNonEmptyId(cred?.userId) ??
    asNonEmptyId(cred?.user_id) ??
    asNonEmptyId(credData?.userId) ??
    asNonEmptyId(whoTeam?.id) ??
    asNonEmptyString(who?.email) ??
    asNonEmptyString(who?.username) ??
    emailMatch?.[0] ??
    extractedTextId ??
    `${providerId}-personal-user`;

  const workspaceName =
    asNonEmptyString(who?.workspace_name) ??
    asNonEmptyString(who?.workspaceName) ??
    asNonEmptyString(who?.team_name) ??
    asNonEmptyString(whoTeam?.name) ??
    asNonEmptyString(who?.name) ??
    asNonEmptyString(who?.username) ??
    asNonEmptyString(ws?.name) ??
    emailMatch?.[0] ??
    `${PERSONAL_MCP_PROVIDERS[providerId].displayName} Personal`;

  const workspaceId =
    asNonEmptyId(who?.workspace_id) ??
    asNonEmptyId(who?.workspaceId) ??
    asNonEmptyId(who?.team_id) ??
    asNonEmptyId(whoTeam?.id) ??
    asNonEmptyId(ws?.id) ??
    subject;

  const combinedText = `${whoamiRaw}\n${workspacesRaw}\n${creditsRaw}`;
  const isTeamOnly =
    whoTeam?.isPersonal === false ||
    (/\bteam\s+workspace\b/iu.test(combinedText) && !/\bpersonal\b/iu.test(combinedText));
  const creditNumberMatch = creditsRaw.match(
    /(?:paid[_\s-]*credits?|availableRemainCredits|available_remain_credits|credits?|balance|remaining)[^0-9]{0,20}([0-9]+(?:\.[0-9]+)?)/iu,
  );
  const creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown' = isTeamOnly
    ? 'ineligible'
    : creditNumberMatch ||
        cred !== undefined ||
        /standard|pro|max|member|paid|credit|normal/iu.test(combinedText)
      ? 'personal-paid'
      : 'unknown';

  const creditSummary = creditNumberMatch
    ? `${creditNumberMatch[1]} credits available`
    : creditsRaw.trim()
      ? sanitizePublicText(creditsRaw, 90)
      : undefined;

  return {
    subject,
    workspaceId,
    workspaceLabel: sanitizePublicText(workspaceName, 64),
    creditClass,
    ...(creditSummary ? { creditSummary } : {}),
  };
}

export function createPersonalMcpService(deps: PersonalMcpServiceDeps) {
  const fetchFn: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? (() => Date.now());
  const inflightConnect = new Map<
    PersonalMcpProviderId,
    Promise<PersonalProviderAccountEntryPublic>
  >();
  const inflightRefresh = new Map<string, Promise<PersonalProviderAccountEntryPublic>>();
  const inflightTokenRefresh = new Map<string, Promise<EncryptedPersonalTokenPayload | null>>();
  const toolCache = new Map<string, readonly DiscoveredMcpTool[]>();

  function cacheKeyFor(accountRefId: string, connectionGeneration: number): string {
    return `${accountRefId}:gen:${connectionGeneration}`;
  }

  function invalidateAccountCache(accountRefId: string): void {
    for (const key of [...toolCache.keys()]) {
      if (key.startsWith(`${accountRefId}:`)) {
        toolCache.delete(key);
      }
    }
  }

  async function acquireValidTokenPayload(
    providerId: PersonalMcpProviderId,
    accountRefId: string,
    expectedConnectionGeneration: number,
  ): Promise<
    | {
        readonly ok: true;
        readonly payload: EncryptedPersonalTokenPayload;
        readonly meta: PersistedPersonalAccountMeta;
      }
    | {
        readonly ok: false;
        readonly code: 'AUTH_REQUIRED' | 'ACCOUNT_REVOKED' | 'STALE_CONNECTION_GENERATION';
        readonly message: string;
      }
  > {
    if (!deps.isSecureStorageAvailable()) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        message: 'OS-backed secure storage is unavailable.',
      };
    }
    const current = loadState();
    const meta = current.accounts.find(
      (a) => a.providerId === providerId && a.accountRefId === accountRefId,
    );
    if (!meta) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        message: 'Bound personal provider account not found.',
      };
    }
    if (meta.connectionGeneration !== expectedConnectionGeneration) {
      return {
        ok: false,
        code: 'STALE_CONNECTION_GENERATION',
        message: 'Account connection generation changed; re-verify account before continuing.',
      };
    }
    if (meta.status === 'reauth-required') {
      return {
        ok: false,
        code: 'ACCOUNT_REVOKED',
        message: 'Account session requires reauthentication.',
      };
    }
    const handle = secretHandleFor(providerId, accountRefId);
    const acquired = await deps.secretStore.acquireOrReason(handle);
    if (!acquired.ok) {
      const updated: PersistedPersonalProvidersState = {
        ...current,
        accounts: current.accounts.map((a) =>
          a.accountRefId === accountRefId ? { ...a, status: 'reauth-required' as const } : a,
        ),
      };
      saveState(updated);
      invalidateAccountCache(accountRefId);
      return {
        ok: false,
        code:
          acquired.code === 'SESSION_REVOKED' || acquired.code === 'CREDENTIAL_DELETED'
            ? 'ACCOUNT_REVOKED'
            : 'AUTH_REQUIRED',
        message: 'Stored credentials are unavailable; please reconnect your account.',
      };
    }

    let payload = JSON.parse(acquired.secret) as EncryptedPersonalTokenPayload;
    const isNearExpiry = payload.expiresAtMs !== undefined && payload.expiresAtMs - now() < 120_000;

    if (isNearExpiry && payload.refreshToken) {
      const refreshKey = `${providerId}:${accountRefId}`;
      let pending = inflightTokenRefresh.get(refreshKey);
      if (!pending) {
        pending = (async (): Promise<EncryptedPersonalTokenPayload | null> => {
          const refreshBody = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: payload.refreshToken!,
            client_id: payload.clientId,
            resource: payload.mcpUrl,
          });
          const res = await fetchFn(payload.tokenEndpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: refreshBody.toString(),
          });
          if (!res.ok) return null;
          const refreshedJson = (await res.json()) as unknown;
          if (!isRecord(refreshedJson) || !asNonEmptyString(refreshedJson.access_token)) {
            return null;
          }
          const nextExpiresIn =
            typeof refreshedJson.expires_in === 'number' ? refreshedJson.expires_in : undefined;
          const nextPayload: EncryptedPersonalTokenPayload = {
            ...payload,
            accessToken: asNonEmptyString(refreshedJson.access_token)!,
            ...(asNonEmptyString(refreshedJson.refresh_token)
              ? { refreshToken: asNonEmptyString(refreshedJson.refresh_token)! }
              : {}),
            ...(nextExpiresIn !== undefined ? { expiresAtMs: now() + nextExpiresIn * 1000 } : {}),
          };
          await deps.secretStore.set(handle, JSON.stringify(nextPayload));
          return nextPayload;
        })().finally(() => {
          inflightTokenRefresh.delete(refreshKey);
        });
        inflightTokenRefresh.set(refreshKey, pending);
      }
      const refreshed = await pending;
      if (!refreshed) {
        const latest = loadState();
        saveState({
          ...latest,
          accounts: latest.accounts.map((a) =>
            a.accountRefId === accountRefId ? { ...a, status: 'reauth-required' as const } : a,
          ),
        });
        invalidateAccountCache(accountRefId);
        return {
          ok: false,
          code: 'ACCOUNT_REVOKED',
          message: 'Session expired; please reconnect.',
        };
      }
      payload = refreshed;
    }

    return { ok: true, payload, meta };
  }

  function loadState(): PersistedPersonalProvidersState {
    const raw = deps.database.getSetting(PERSONAL_PROVIDERS_SETTING_KEY);
    if (!raw) return { version: 1, activeByProvider: {}, accounts: [] };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed) && parsed.version === 1 && Array.isArray(parsed.accounts)) {
        return {
          version: 1,
          activeByProvider: isRecord(parsed.activeByProvider)
            ? (parsed.activeByProvider as Partial<Record<PersonalMcpProviderId, string>>)
            : {},
          accounts: parsed.accounts as PersistedPersonalAccountMeta[],
        };
      }
    } catch {
      /* corrupted metadata resets to empty disconnected view */
    }
    return { version: 1, activeByProvider: {}, accounts: [] };
  }

  function saveState(state: PersistedPersonalProvidersState): void {
    deps.database.setSetting(PERSONAL_PROVIDERS_SETTING_KEY, JSON.stringify(state));
  }

  function projectProvider(
    providerId: PersonalMcpProviderId,
    state: PersistedPersonalProvidersState,
    reason?: string,
  ): PersonalProviderAccountEntryPublic {
    const cfg = PERSONAL_MCP_PROVIDERS[providerId];
    const providerAccounts = state.accounts.filter((a) => a.providerId === providerId);
    const activeRefId = state.activeByProvider[providerId] ?? providerAccounts[0]?.accountRefId;
    const active = providerAccounts.find((a) => a.accountRefId === activeRefId);
    const status: PersonalProviderAccountEntryPublic['status'] = !active
      ? 'disconnected'
      : active.status === 'reauth-required'
        ? 'reauth-required'
        : 'connected';

    const derivedReason =
      reason ??
      (active
        ? [
            active.creditSummary,
            active.discoveredTools.length > 0
              ? `${active.discoveredTools.length} MCP tools discovered`
              : undefined,
          ]
            .filter(Boolean)
            .join(' · ') || undefined
        : undefined);

    return {
      providerId,
      displayName: cfg.displayName,
      status,
      ...(activeRefId ? { activeAccountRefId: activeRefId } : {}),
      accounts: providerAccounts.map((a) => ({
        accountRefId: a.accountRefId,
        workspaceLabel: a.workspaceLabel,
        connectionGeneration: a.connectionGeneration,
        creditClass: a.creditClass,
        discoveredTools: a.discoveredTools,
        ...(a.creditSummary ? { creditSummary: a.creditSummary } : {}),
      })),
      oauthDisclosure: cfg.oauthDisclosure,
      creditDisclosure: cfg.creditDisclosure,
      ...(derivedReason ? { reason: derivedReason } : {}),
    };
  }

  async function discoverAccountFromMcp(
    providerId: PersonalMcpProviderId,
    mcpUrl: string,
    accessToken: string,
  ): Promise<{
    readonly tools: readonly DiscoveredMcpTool[];
    readonly identity: ReturnType<typeof extractIdentitySummary>;
  }> {
    const client = new StreamableHttpMcpClient(mcpUrl, accessToken, fetchFn);
    await client.initialize();
    const tools = await client.listTools();
    const toolNames = new Set(tools.map((t) => t.name));

    let whoamiRaw = '';
    let workspacesRaw = '';
    let creditsRaw = '';

    // Strictly call ONLY non-billable read-only identity & credit inspection tools.
    const whoTool = ['whoami', 'who_am_i', 'get_user', 'account_info'].find((n) =>
      toolNames.has(n),
    );
    if (whoTool) {
      try {
        whoamiRaw = await client.callTool(whoTool, {});
      } catch {
        /* non-fatal */
      }
    }
    const wsTool = ['list_workspaces', 'get_workspace'].find((n) => toolNames.has(n));
    if (wsTool) {
      try {
        workspacesRaw = await client.callTool(wsTool, {});
      } catch {
        /* non-fatal */
      }
    }
    const creditTool = [
      'show_plans_and_credits',
      'query_membership_and_credits',
      'get_credits',
      'account_credits',
    ].find((n) => toolNames.has(n));
    if (creditTool) {
      try {
        creditsRaw = await client.callTool(creditTool, {});
      } catch {
        /* non-fatal */
      }
    }

    return {
      tools,
      identity: extractIdentitySummary(providerId, whoamiRaw, workspacesRaw, creditsRaw),
    };
  }

  function resolveProviderConfig(providerId: PersonalMcpProviderId): PersonalMcpProviderConfig {
    const base = PERSONAL_MCP_PROVIDERS[providerId];
    if (providerId !== 'wangp') return base;
    const rawConfigured = deps.getProviderMcpUrl?.('wangp')?.trim();
    if (!rawConfigured) return base;
    const normalized = normalizeWanGpMcpUrl(rawConfigured);
    const allowLan = deps.getProviderAllowLan?.('wangp') === true;
    const verdict = evaluateEndpoint('wangp', normalized, {
      allowExplicitLanBridge: allowLan,
    });
    if (!verdict.allowed) {
      throw new Error(verdict.reason);
    }
    return {
      ...base,
      mcpUrl: normalized,
      defaultIssuer: verdict.origin,
    };
  }

  async function attemptWanGpDcrRecoveryForPayload(
    accountRefId: string,
    tokenPayload: EncryptedPersonalTokenPayload,
  ): Promise<EncryptedPersonalTokenPayload | undefined> {
    try {
      const handle = secretHandleFor('wangp', accountRefId);
      const regEndpoint =
        tokenPayload.registrationEndpoint ??
        (
          await discoverMcpOAuthMetadata(
            {
              ...PERSONAL_MCP_PROVIDERS.wangp,
              mcpUrl: tokenPayload.mcpUrl,
              defaultIssuer: tokenPayload.issuer,
            },
            fetchFn,
            { allowLoopbackHttp: true },
          )
        ).registrationEndpoint;
      if (!regEndpoint) return undefined;
      const nextClientId = await registerDynamicPublicClient(
        regEndpoint,
        'http://127.0.0.1/callback',
        tokenPayload.scopes,
        fetchFn,
      );
      let nextPayload: EncryptedPersonalTokenPayload = {
        ...tokenPayload,
        clientId: nextClientId,
        registrationEndpoint: regEndpoint,
      };
      if (tokenPayload.refreshToken) {
        const refreshBody = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokenPayload.refreshToken,
          client_id: nextClientId,
          resource: tokenPayload.mcpUrl,
        });
        const refreshRes = await fetchFn(tokenPayload.tokenEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: refreshBody.toString(),
        });
        if (!refreshRes.ok) {
          await deps.secretStore.set(handle, JSON.stringify(nextPayload));
          return undefined;
        }
        const refreshedJson = (await refreshRes.json()) as unknown;
        if (!isRecord(refreshedJson) || !asNonEmptyString(refreshedJson.access_token)) {
          await deps.secretStore.set(handle, JSON.stringify(nextPayload));
          return undefined;
        }
        const nextExpiresIn =
          typeof refreshedJson.expires_in === 'number' ? refreshedJson.expires_in : undefined;
        nextPayload = {
          ...nextPayload,
          accessToken: asNonEmptyString(refreshedJson.access_token)!,
          ...(asNonEmptyString(refreshedJson.refresh_token)
            ? { refreshToken: asNonEmptyString(refreshedJson.refresh_token)! }
            : {}),
          ...(nextExpiresIn !== undefined ? { expiresAtMs: now() + nextExpiresIn * 1000 } : {}),
        };
        await deps.secretStore.set(handle, JSON.stringify(nextPayload));
        return nextPayload;
      }
      await deps.secretStore.set(handle, JSON.stringify(nextPayload));
      return undefined;
    } catch {
      return undefined;
    }
  }

  async function runConnectFlow(
    providerId: PersonalMcpProviderId,
  ): Promise<PersonalProviderAccountEntryPublic> {
    if (!deps.isSecureStorageAvailable()) {
      throw new Error(
        'OS-backed encrypted secure storage is unavailable; refusing to store credentials in plaintext.',
      );
    }

    const cfg = resolveProviderConfig(providerId);
    const allowLoopbackHttp = providerId === 'wangp';
    const metadata = await discoverMcpOAuthMetadata(cfg, fetchFn, { allowLoopbackHttp });
    const pkce = createPkcePair();
    const stateToken = randomToken();

    const loopback = await startLoopbackCallback({
      path: '/callback',
      expectedState: stateToken,
      port: 0,
      ...(deps.callbackTimeoutMs !== undefined ? { timeoutMs: deps.callbackTimeoutMs } : {}),
    });

    try {
      const scopes =
        metadata.scopesSupported.length > 0 ? metadata.scopesSupported : cfg.defaultScopes;
      if (!metadata.registrationEndpoint) {
        throw new Error(
          `${cfg.displayName} OAuth server does not advertise dynamic client registration.`,
        );
      }
      const clientId = await registerDynamicPublicClient(
        metadata.registrationEndpoint,
        loopback.redirectUri,
        scopes,
        fetchFn,
      );

      const authUrl = new URL(metadata.authorizationEndpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', loopback.redirectUri);
      authUrl.searchParams.set('code_challenge', pkce.challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', stateToken);
      if (scopes.length > 0) {
        authUrl.searchParams.set('scope', scopes.join(' '));
      }
      authUrl.searchParams.set('resource', cfg.mcpUrl);

      await deps.openAuthorizationUrl(authUrl.toString(), metadata.authorizationEndpoint);
      const code = await loopback.code;
      deps.onCallbackReceived?.();

      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: loopback.redirectUri,
        client_id: clientId,
        code_verifier: pkce.verifier,
        resource: cfg.mcpUrl,
      });

      const tokenRes = await fetchFn(metadata.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: tokenBody.toString(),
      });
      const tokenText = await tokenRes.text();
      if (!tokenRes.ok) {
        throw new Error(
          `${cfg.displayName} token exchange failed (HTTP ${tokenRes.status}): ${sanitizePublicText(tokenText, 120)}`,
        );
      }
      const tokenJson = JSON.parse(tokenText) as unknown;
      if (!isRecord(tokenJson)) {
        throw new Error(`${cfg.displayName} returned an invalid token payload.`);
      }
      const accessToken = asNonEmptyString(tokenJson.access_token);
      if (!accessToken) {
        throw new Error(`${cfg.displayName} token response did not include access_token.`);
      }
      const refreshToken = asNonEmptyString(tokenJson.refresh_token);
      const expiresIn =
        typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in)
          ? tokenJson.expires_in
          : undefined;
      const expiresAtMs = expiresIn !== undefined ? now() + expiresIn * 1000 : undefined;

      // Immediately perform non-billable MCP initialize + tools/list + identity discovery.
      const discovered = await discoverAccountFromMcp(providerId, cfg.mcpUrl, accessToken);

      const accountRefId = stableRefId(
        providerId,
        metadata.issuer,
        discovered.identity.subject,
        discovered.identity.workspaceId,
      );

      const current = loadState();
      const existing = current.accounts.find((a) => a.accountRefId === accountRefId);
      const nextGeneration = (existing?.connectionGeneration ?? 0) + 1;
      const nowIso = new Date(now()).toISOString();

      const encryptedPayload: EncryptedPersonalTokenPayload = {
        version: 1,
        providerId,
        accountRefId,
        clientId,
        issuer: metadata.issuer,
        mcpUrl: cfg.mcpUrl,
        tokenEndpoint: metadata.tokenEndpoint,
        ...(metadata.registrationEndpoint
          ? { registrationEndpoint: metadata.registrationEndpoint }
          : {}),
        ...(metadata.revocationEndpoint ? { revocationEndpoint: metadata.revocationEndpoint } : {}),
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        scopes,
      };
      await deps.secretStore.set(
        secretHandleFor(providerId, accountRefId),
        JSON.stringify(encryptedPayload),
      );

      const nextMeta: PersistedPersonalAccountMeta = {
        accountRefId,
        providerId,
        issuer: metadata.issuer,
        subject: discovered.identity.subject,
        workspaceId: discovered.identity.workspaceId,
        workspaceLabel: discovered.identity.workspaceLabel,
        connectionGeneration: nextGeneration,
        creditClass: discovered.identity.creditClass,
        discoveredTools: discovered.tools.map((t) => t.name),
        ...(discovered.identity.creditSummary
          ? { creditSummary: discovered.identity.creditSummary }
          : {}),
        status: 'connected',
        connectedAt: existing?.connectedAt ?? nowIso,
        lastRefreshedAt: nowIso,
      };

      const nextAccounts = [
        ...current.accounts.filter((a) => a.accountRefId !== accountRefId),
        nextMeta,
      ];
      const nextState: PersistedPersonalProvidersState = {
        version: 1,
        activeByProvider: {
          ...current.activeByProvider,
          [providerId]: accountRefId,
        },
        accounts: nextAccounts,
      };
      saveState(nextState);
      return projectProvider(providerId, nextState);
    } finally {
      loopback.close();
      await loopback.closed;
    }
  }

  async function runRefreshFlow(
    providerId: PersonalMcpProviderId,
    accountRefId: string,
  ): Promise<PersonalProviderAccountEntryPublic> {
    if (!deps.isSecureStorageAvailable()) {
      throw new Error('OS-backed secure storage is unavailable.');
    }
    const current = loadState();
    const meta = current.accounts.find(
      (a) => a.providerId === providerId && a.accountRefId === accountRefId,
    );
    if (!meta) {
      throw new Error('Bound personal account not found.');
    }
    const handle = secretHandleFor(providerId, accountRefId);
    const acquired = await deps.secretStore.acquireOrReason(handle);
    if (!acquired.ok) {
      const updated: PersistedPersonalProvidersState = {
        ...current,
        accounts: current.accounts.map((a) =>
          a.accountRefId === accountRefId ? { ...a, status: 'reauth-required' as const } : a,
        ),
      };
      saveState(updated);
      return projectProvider(
        providerId,
        updated,
        'Stored credentials unavailable; please reconnect.',
      );
    }

    let payload = JSON.parse(acquired.secret) as EncryptedPersonalTokenPayload;
    const isNearExpiry = payload.expiresAtMs !== undefined && payload.expiresAtMs - now() < 120_000;

    if (isNearExpiry && payload.refreshToken) {
      const refreshBody = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: payload.refreshToken,
        client_id: payload.clientId,
        resource: payload.mcpUrl,
      });
      const res = await fetchFn(payload.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: refreshBody.toString(),
      });
      if (!res.ok) {
        const updated: PersistedPersonalProvidersState = {
          ...current,
          accounts: current.accounts.map((a) =>
            a.accountRefId === accountRefId ? { ...a, status: 'reauth-required' as const } : a,
          ),
        };
        saveState(updated);
        return projectProvider(providerId, updated, 'Session expired; please reconnect.');
      }
      const refreshedJson = (await res.json()) as unknown;
      if (isRecord(refreshedJson) && asNonEmptyString(refreshedJson.access_token)) {
        const nextExpiresIn =
          typeof refreshedJson.expires_in === 'number' ? refreshedJson.expires_in : undefined;
        payload = {
          ...payload,
          accessToken: asNonEmptyString(refreshedJson.access_token)!,
          ...(asNonEmptyString(refreshedJson.refresh_token)
            ? { refreshToken: asNonEmptyString(refreshedJson.refresh_token)! }
            : {}),
          ...(nextExpiresIn !== undefined ? { expiresAtMs: now() + nextExpiresIn * 1000 } : {}),
        };
        await deps.secretStore.set(handle, JSON.stringify(payload));
      }
    }

    const discovered = await discoverAccountFromMcp(
      providerId,
      payload.mcpUrl,
      payload.accessToken,
    );
    const nowIso = new Date(now()).toISOString();
    const updated: PersistedPersonalProvidersState = {
      ...current,
      accounts: current.accounts.map((a) =>
        a.accountRefId === accountRefId
          ? {
              ...a,
              ...(discovered.identity.subject !== `${providerId}-personal-user`
                ? { subject: discovered.identity.subject }
                : {}),
              ...(discovered.identity.workspaceId !== `${providerId}-personal-user`
                ? { workspaceId: discovered.identity.workspaceId }
                : {}),
              workspaceLabel: discovered.identity.workspaceLabel,
              creditClass: discovered.identity.creditClass,
              discoveredTools: discovered.tools.map((t) => t.name),
              ...(discovered.identity.creditSummary
                ? { creditSummary: discovered.identity.creditSummary }
                : {}),
              status: 'connected' as const,
              lastRefreshedAt: nowIso,
            }
          : a,
      ),
    };
    saveState(updated);
    return projectProvider(providerId, updated);
  }

  return {
    list(): readonly PersonalProviderAccountEntryPublic[] {
      const state = loadState();
      return PERSONAL_MCP_PROVIDER_IDS.map((id) => projectProvider(id, state));
    },

    connect(providerId: PersonalMcpProviderId): Promise<PersonalProviderAccountEntryPublic> {
      const existing = inflightConnect.get(providerId);
      if (existing) return existing;
      const promise = runConnectFlow(providerId).finally(() => {
        inflightConnect.delete(providerId);
      });
      inflightConnect.set(providerId, promise);
      return promise;
    },

    refresh(
      providerId: PersonalMcpProviderId,
      accountRefId: string,
    ): Promise<PersonalProviderAccountEntryPublic> {
      const key = `${providerId}:${accountRefId}`;
      const existing = inflightRefresh.get(key);
      if (existing) return existing;
      const promise = runRefreshFlow(providerId, accountRefId).finally(() => {
        inflightRefresh.delete(key);
      });
      inflightRefresh.set(key, promise);
      return promise;
    },

    reconnect(
      providerId: PersonalMcpProviderId,
      _accountRefId: string,
    ): Promise<PersonalProviderAccountEntryPublic> {
      return this.connect(providerId);
    },

    switchAccount(
      providerId: PersonalMcpProviderId,
      accountRefId: string,
    ): PersonalProviderAccountEntryPublic {
      const current = loadState();
      const target = current.accounts.find(
        (a) => a.providerId === providerId && a.accountRefId === accountRefId,
      );
      if (!target) {
        throw new Error('Selected personal account does not exist.');
      }
      const nextState: PersistedPersonalProvidersState = {
        ...current,
        activeByProvider: {
          ...current.activeByProvider,
          [providerId]: accountRefId,
        },
      };
      saveState(nextState);
      return projectProvider(providerId, nextState);
    },

    async disconnect(
      providerId: PersonalMcpProviderId,
      accountRefId: string,
    ): Promise<PersonalProviderAccountEntryPublic> {
      const handle = secretHandleFor(providerId, accountRefId);
      try {
        const acquired = await deps.secretStore.acquireOrReason(handle);
        if (acquired.ok) {
          const payload = JSON.parse(acquired.secret) as EncryptedPersonalTokenPayload;
          if (payload.revocationEndpoint) {
            const revokeBody = new URLSearchParams({
              token: payload.refreshToken ?? payload.accessToken,
              client_id: payload.clientId,
            });
            await fetchFn(payload.revocationEndpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: revokeBody.toString(),
            }).catch(() => undefined);
          }
        }
      } catch {
        /* always proceed to wipe local credentials */
      }
      await deps.secretStore.revokeSession(handle).catch(() => undefined);
      await deps.secretStore.delete(handle).catch(() => undefined);
      invalidateAccountCache(accountRefId);

      const current = loadState();
      const remaining = current.accounts.filter((a) => a.accountRefId !== accountRefId);
      const nextActive = remaining.find((a) => a.providerId === providerId)?.accountRefId;
      const nextActiveMap = { ...current.activeByProvider };
      if (nextActive) {
        nextActiveMap[providerId] = nextActive;
      } else {
        delete nextActiveMap[providerId];
      }
      const nextState: PersistedPersonalProvidersState = {
        version: 1,
        activeByProvider: nextActiveMap,
        accounts: remaining,
      };
      saveState(nextState);
      return projectProvider(providerId, nextState, 'Disconnected and local credentials removed.');
    },

    getBoundAccount(
      providerId: PersonalMcpProviderId,
      accountRefId?: string,
    ): BoundPersonalAccountRecord | undefined {
      const state = loadState();
      const targetRef = accountRefId ?? state.activeByProvider[providerId];
      const meta = targetRef
        ? state.accounts.find((a) => a.providerId === providerId && a.accountRefId === targetRef)
        : state.accounts.find((a) => a.providerId === providerId);
      if (!meta) return undefined;
      return {
        accountRefId: meta.accountRefId,
        providerId: meta.providerId,
        issuer: meta.issuer,
        subject: meta.subject,
        workspaceId: meta.workspaceId,
        workspaceLabel: meta.workspaceLabel,
        connectionGeneration: meta.connectionGeneration,
        creditClass: meta.creditClass,
        discoveredTools: meta.discoveredTools,
        ...(meta.creditSummary ? { creditSummary: meta.creditSummary } : {}),
        status: meta.status,
      };
    },

    async listAccountTools(
      providerId: PersonalMcpProviderId,
      accountRefId: string,
      expectedConnectionGeneration: number,
    ): Promise<
      | { readonly ok: true; readonly tools: readonly DiscoveredMcpTool[] }
      | {
          readonly ok: false;
          readonly code:
            | 'AUTH_REQUIRED'
            | 'ACCOUNT_REVOKED'
            | 'STALE_CONNECTION_GENERATION'
            | 'NETWORK_OR_TIMEOUT';
          readonly message: string;
        }
    > {
      const tokenResult = await acquireValidTokenPayload(
        providerId,
        accountRefId,
        expectedConnectionGeneration,
      );
      if (!tokenResult.ok) return tokenResult;
      const key = cacheKeyFor(accountRefId, expectedConnectionGeneration);
      const cached = toolCache.get(key);
      if (cached) return { ok: true, tools: cached };
      try {
        const client = new StreamableHttpMcpClient(
          tokenResult.payload.mcpUrl,
          tokenResult.payload.accessToken,
          fetchFn,
        );
        await client.initialize();
        const tools = await client.listTools();
        toolCache.set(key, tools);
        return { ok: true, tools };
      } catch (err) {
        return {
          ok: false,
          code: 'NETWORK_OR_TIMEOUT',
          message: sanitizePublicText(err instanceof Error ? err.message : String(err), 160),
        };
      }
    },

    async invokeMcpTool(
      providerId: PersonalMcpProviderId,
      accountRefId: string,
      expectedConnectionGeneration: number,
      toolName: string,
      args: Record<string, unknown> = {},
    ): Promise<McpToolCallOutcome> {
      const tokenResult = await acquireValidTokenPayload(
        providerId,
        accountRefId,
        expectedConnectionGeneration,
      );
      if (!tokenResult.ok) return tokenResult;
      let activeTokenPayload = tokenResult.payload;
      const attemptWanGpDcrRecovery = async (): Promise<boolean> => {
        if (providerId !== 'wangp') return false;
        const recovered = await attemptWanGpDcrRecoveryForPayload(accountRefId, activeTokenPayload);
        if (!recovered) return false;
        activeTokenPayload = recovered;
        return true;
      };
      try {
        const client = createStreamableHttpMcpClient({
          mcpUrl: activeTokenPayload.mcpUrl,
          fetchFn,
          getAuthHeaders: () => ({ Authorization: `Bearer ${activeTokenPayload.accessToken}` }),
          onUnauthorized: providerId === 'wangp' ? attemptWanGpDcrRecovery : undefined,
        });
        await client.initialize();
        const call = await client.callToolDetailed(toolName, args);
        return { ok: true, text: call.text, parsed: call.parsed, isError: call.isError };
      } catch (err) {
        const msg = sanitizePublicText(err instanceof Error ? err.message : String(err), 160);
        if (/HTTP 401|HTTP 403|unauthorized|revoked/iu.test(msg)) {
          const latest = loadState();
          saveState({
            ...latest,
            accounts: latest.accounts.map((a) =>
              a.accountRefId === accountRefId ? { ...a, status: 'reauth-required' as const } : a,
            ),
          });
          invalidateAccountCache(accountRefId);
          return { ok: false, code: 'ACCOUNT_REVOKED', message: msg, statusCode: 401 };
        }
        if (/HTTP 429|rate limit/iu.test(msg)) {
          return { ok: false, code: 'RATE_LIMITED', message: msg, statusCode: 429 };
        }
        const isNetwork = /timeout|abort|ECONN|ENOTFOUND|network|fetch failed/iu.test(msg);
        return {
          ok: false,
          code: isNetwork ? 'NETWORK_OR_TIMEOUT' : 'PROVIDER_ERROR',
          message: msg,
          uncertain: isNetwork,
        };
      }
    },

    async getValidAccessToken(providerId: PersonalMcpProviderId): Promise<string | undefined> {
      const state = loadState();
      const targetRef = state.activeByProvider[providerId];
      const meta = targetRef
        ? state.accounts.find((a) => a.providerId === providerId && a.accountRefId === targetRef)
        : state.accounts.find((a) => a.providerId === providerId);
      if (!meta) return undefined;
      const tokenResult = await acquireValidTokenPayload(
        providerId,
        meta.accountRefId,
        meta.connectionGeneration,
      );
      return tokenResult.ok ? tokenResult.payload.accessToken : undefined;
    },

    async recoverUnauthorized(providerId: PersonalMcpProviderId): Promise<boolean> {
      if (providerId !== 'wangp' || !deps.isSecureStorageAvailable()) return false;
      const state = loadState();
      const targetRef = state.activeByProvider[providerId];
      const meta = targetRef
        ? state.accounts.find((a) => a.providerId === providerId && a.accountRefId === targetRef)
        : state.accounts.find((a) => a.providerId === providerId);
      if (!meta) return false;
      const handle = secretHandleFor(providerId, meta.accountRefId);
      const acquired = await deps.secretStore.acquireOrReason(handle);
      if (!acquired.ok) return false;
      let payload: EncryptedPersonalTokenPayload;
      try {
        payload = JSON.parse(acquired.secret) as EncryptedPersonalTokenPayload;
      } catch {
        return false;
      }
      const recovered = await attemptWanGpDcrRecoveryForPayload(meta.accountRefId, payload);
      return recovered !== undefined;
    },

    async fetchAuthorizedDownload(
      rawUrl: string,
      allowedHostSuffixes: readonly string[],
      maxBytes: number,
      timeoutMs: number,
      signal?: AbortSignal,
    ): Promise<AuthorizedDownloadOutcome> {
      const started = now();
      const validatePinnedHttpsUrl = (
        candidate: string,
      ):
        | { readonly ok: true; readonly url: URL; readonly host: string }
        | { readonly ok: false; readonly message: string } => {
        let parsed: URL;
        try {
          parsed = new URL(candidate);
        } catch {
          return { ok: false, message: 'Invalid result download URL.' };
        }
        if (parsed.protocol !== 'https:') {
          return { ok: false, message: 'Download URL must use HTTPS.' };
        }
        const candidateHost = parsed.hostname.toLowerCase();
        const allowed = allowedHostSuffixes.some(
          (suffix) => candidateHost === suffix || candidateHost.endsWith(`.${suffix}`),
        );
        if (!allowed) {
          return {
            ok: false,
            message: `Download host '${candidateHost}' is not in the provider's pinned download host list.`,
          };
        }
        return { ok: true, url: parsed, host: candidateHost };
      };

      const initialCheck = validatePinnedHttpsUrl(rawUrl);
      if (!initialCheck.ok) {
        return { ok: false, code: 'HOST_NOT_PINNED', message: initialCheck.message };
      }

      let currentUrl = initialCheck.url;
      let host = initialCheck.host;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1_000, timeoutMs));
      const onExternalAbort = () => controller.abort();
      signal?.addEventListener('abort', onExternalAbort, { once: true });
      try {
        const MAX_REDIRECTS = 3;
        let res: Response | undefined;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
          res = await fetchFn(currentUrl.toString(), {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
          });
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location');
            if (!location || hop === MAX_REDIRECTS) {
              return {
                ok: false,
                code: 'HOST_NOT_PINNED',
                message: 'Download redirect limit exceeded or missing redirect target.',
              };
            }
            const resolvedNext = new URL(location, currentUrl).toString();
            const nextCheck = validatePinnedHttpsUrl(resolvedNext);
            if (!nextCheck.ok) {
              return { ok: false, code: 'HOST_NOT_PINNED', message: nextCheck.message };
            }
            currentUrl = nextCheck.url;
            host = nextCheck.host;
            continue;
          }
          break;
        }
        if (!res) {
          return {
            ok: false,
            code: 'DOWNLOAD_FAILED',
            message: 'No response received during download.',
          };
        }
        if (res.status === 403 || res.status === 404 || res.status === 410) {
          return {
            ok: false,
            code: 'EXPIRED_RESULT',
            message: `Provider asset URL expired or unavailable (HTTP ${res.status}).`,
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            code: 'DOWNLOAD_FAILED',
            message: `Download failed with HTTP ${res.status}.`,
          };
        }
        const contentLenHeader = res.headers.get('content-length');
        if (contentLenHeader) {
          const declared = Number(contentLenHeader);
          if (Number.isFinite(declared) && declared > maxBytes) {
            return {
              ok: false,
              code: 'SIZE_EXCEEDED',
              message: `Download exceeds maximum allowed byte budget (${maxBytes} bytes).`,
            };
          }
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > maxBytes) {
          return {
            ok: false,
            code: 'SIZE_EXCEEDED',
            message: `Downloaded payload (${buf.byteLength} bytes) exceeds cap (${maxBytes} bytes).`,
          };
        }
        return {
          ok: true,
          bytes: buf,
          contentType: res.headers.get('content-type') ?? 'application/octet-stream',
          finalHost: host,
          elapsedMs: Math.max(0, now() - started),
        };
      } catch (err) {
        const isAbort = controller.signal.aborted;
        return {
          ok: false,
          code: isAbort ? 'TIMEOUT' : 'DOWNLOAD_FAILED',
          message: sanitizePublicText(err instanceof Error ? err.message : String(err), 140),
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export type PersonalMcpService = ReturnType<typeof createPersonalMcpService>;
