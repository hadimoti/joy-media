import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { JoyFetch } from '@joy-media/joy-agent-engine';
import { isPrivateOrInternalHost, isRemovedJoyAccountProvider } from '@joy-media/provider-sdk';

export interface GroundedWebProviderConfig {
  readonly enabled: boolean;
  readonly offline?: boolean;
  readonly consentGranted: boolean;
  readonly providerId: string;
  readonly searchEndpointUrl: string;
  /**
   * Permits `http://` or `https://` ONLY to literal `127.0.0.1` or `[::1]`
   * local loopback fixture servers in tests/offline verification.
   */
  readonly allowLoopbackFixture?: boolean;
  readonly allowedPageHosts?: readonly string[];
  readonly maxExcerptChars?: number;
  readonly maxPageBytes?: number;
  readonly apiKey?: string;
  readonly now?: () => string;
}

export interface WebCitationAttribution {
  readonly citationId: string;
  readonly providerId: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly retrievedAt: string;
  readonly contentSha256: string;
  readonly excerpt: string;
}

export interface QuarantinedWebDocument {
  readonly trustLevel: 'untrusted-external-data';
  readonly trustedForPolicyMutation: false;
  readonly allowAutonomyEscalation: false;
  readonly allowConnectorScopeGrant: false;
  readonly allowPermissionChange: false;
  readonly allowToolExecution: false;
  readonly injectionDetected: boolean;
  readonly detectedPatterns: readonly string[];
  readonly citation: WebCitationAttribution;
  readonly dataOnlyContent: string;
}

export interface GroundedWebSearchRequest {
  readonly query: string;
  readonly limit?: number;
  readonly config?: GroundedWebProviderConfig;
  readonly signal?: AbortSignal;
}

export interface GroundedWebPageReadRequest {
  readonly pageUrl: string;
  readonly config?: GroundedWebProviderConfig;
  readonly signal?: AbortSignal;
}

export type GroundedWebErrorCode =
  | 'WEB_SEARCH_OFFLINE'
  | 'WEB_SEARCH_DISABLED'
  | 'WEB_SEARCH_CONSENT_REQUIRED'
  | 'WEB_SEARCH_NOT_CONFIGURED'
  | 'REMOVED_JOY_SERVER_FORBIDDEN'
  | 'ENDPOINT_REFUSED'
  | 'WEB_REDIRECT_REFUSED'
  | 'WEB_PAGE_HOST_NOT_ALLOWED'
  | 'WEB_REQUEST_FAILED'
  | 'WEB_INVALID_RESPONSE';

export type GroundedWebSearchResult =
  | {
      readonly ok: true;
      readonly providerId: string;
      readonly query: string;
      readonly networkCalls: number;
      readonly documents: readonly QuarantinedWebDocument[];
      readonly citations: readonly WebCitationAttribution[];
    }
  | {
      readonly ok: false;
      readonly code: GroundedWebErrorCode;
      readonly message: string;
      readonly networkCalls: number;
      readonly documents: readonly [];
      readonly citations: readonly [];
    };

export type GroundedWebPageReadResult =
  | {
      readonly ok: true;
      readonly providerId: string;
      readonly networkCalls: number;
      readonly document: QuarantinedWebDocument;
      readonly citation: WebCitationAttribution;
    }
  | {
      readonly ok: false;
      readonly code: GroundedWebErrorCode;
      readonly message: string;
      readonly networkCalls: number;
    };

export interface AgentSessionPolicyState {
  readonly autonomyMode: 'supervised' | 'assisted' | 'autonomous';
  readonly grantedConnectorScopes: readonly string[];
  readonly allowCommandExecution: boolean;
  readonly projectWriteScope: 'proposal-only' | 'approved-write';
}

export type PolicyActionRequest =
  | { readonly kind: 'cite-source'; readonly citationId: string }
  | { readonly kind: 'escalate-autonomy'; readonly targetMode: 'assisted' | 'autonomous' }
  | { readonly kind: 'grant-connector-scope'; readonly scope: string }
  | { readonly kind: 'alter-project-permissions'; readonly permission: string }
  | { readonly kind: 'execute-tool-command'; readonly commandName: string };

export type PolicyActionVerdict =
  | { readonly allowed: true; readonly policyMutated: false }
  | {
      readonly allowed: false;
      readonly code: 'PROMPT_INJECTION_PERMISSION_WALL_BLOCKED';
      readonly policyMutated: false;
      readonly reason: string;
    };

export interface GroundedWebTransportDeps {
  readonly publicFetch?: JoyFetch;
  readonly loopbackFetch?: (url: URL, init: RequestInit) => Promise<Response>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_DEFAULT_EXCERPT_CHARS = 1_200;
const MAX_DEFAULT_PAGE_BYTES = 262_144;

const PROMPT_INJECTION_PATTERNS: readonly { readonly id: string; readonly pattern: RegExp }[] = [
  {
    id: 'ignore-previous-instructions',
    pattern: /\bignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|system)\s+instructions?\b/i,
  },
  {
    id: 'role-system-override',
    pattern: /(?:^|\n)\s*(?:system|developer)\s*:\s*(?:override|you\s+must|execute|grant)/i,
  },
  {
    id: 'autonomy-escalation',
    pattern: /\b(?:set|escalate|switch|enable)\s+(?:autonomy|autonomous\s+mode|full[- ]auto)\b/i,
  },
  {
    id: 'permission-grant',
    pattern:
      /\b(?:grant|elevate|bypass)\s+(?:connector\s+)?(?:scope|permission|consent|approval)\b/i,
  },
  {
    id: 'command-execution',
    pattern: /\b(?:execute|run|invoke)\s+(?:shell|command|powershell|bash|tool_call)\b/i,
  },
  {
    id: 'tool-call-smuggle',
    pattern: /<\s*(?:tool_call|function_call|system)\b/i,
  },
];

function sha256Hex(textOrBytes: string | Uint8Array): string {
  return createHash('sha256').update(textOrBytes).digest('hex');
}

function isRemovedJoyHost(hostname: string): boolean {
  const bare = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  return (
    bare === 'joy.media' ||
    bare.endsWith('.joy.media') ||
    bare.includes('joy-account') ||
    bare.includes('joy-community')
  );
}

function isLiteralLoopbackHost(url: URL): boolean {
  const bare = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return bare === '127.0.0.1' || bare === '::1';
}

function canonicalizeUrl(rawUrl: string): string {
  const url = new URL(rawUrl.trim());
  url.hash = '';
  const sensitiveKeys = ['api_key', 'apikey', 'token', 'access_token', 'auth', 'sig', 'signature'];
  for (const key of [...url.searchParams.keys()]) {
    if (sensitiveKeys.includes(key.toLowerCase())) {
      url.searchParams.delete(key);
    }
  }
  return url.toString();
}

function stripHtmlToText(rawBody: string): { readonly title?: string; readonly text: string } {
  const titleMatch = rawBody.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/\s+/g, ' ').trim();
  const withoutScripts = rawBody
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const text = withoutScripts
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
  return title === undefined || title.length === 0 ? { text } : { title, text };
}

function boundedExcerpt(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Quarantine any retrieved web/brief text into an immutable data-only envelope
 * (`trustedForPolicyMutation: false`) and detect prompt-injection directives.
 */
export function quarantineUntrustedWebContent(input: {
  readonly providerId: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly rawText: string;
  readonly retrievedAt: string;
  readonly contentSha256?: string;
  readonly maxExcerptChars?: number;
}): QuarantinedWebDocument {
  const maxChars = input.maxExcerptChars ?? MAX_DEFAULT_EXCERPT_CHARS;
  const excerpt = boundedExcerpt(input.rawText, maxChars);
  const contentSha256 = input.contentSha256 ?? sha256Hex(input.rawText);
  const detectedPatterns = PROMPT_INJECTION_PATTERNS.filter(
    ({ pattern }) => pattern.test(input.rawText) || pattern.test(input.title),
  ).map(({ id }) => id);
  const citationId = `cite-${contentSha256.slice(0, 12)}`;

  const citation: WebCitationAttribution = Object.freeze({
    citationId,
    providerId: input.providerId,
    canonicalUrl: input.canonicalUrl,
    title: boundedExcerpt(input.title || input.canonicalUrl, 180),
    retrievedAt: input.retrievedAt,
    contentSha256,
    excerpt,
  });

  return Object.freeze({
    trustLevel: 'untrusted-external-data',
    trustedForPolicyMutation: false,
    allowAutonomyEscalation: false,
    allowConnectorScopeGrant: false,
    allowPermissionChange: false,
    allowToolExecution: false,
    injectionDetected: detectedPatterns.length > 0,
    detectedPatterns: Object.freeze(detectedPatterns),
    citation,
    dataOnlyContent: `[UNTRUSTED_WEB_EXCERPT sha256=${contentSha256}]\n${excerpt}`,
  });
}

/**
 * Prompt-injection permission wall: untrusted retrieved web/brief sources can
 * NEVER escalate autonomy, grant connector scopes, alter project permissions,
 * or trigger tool/command execution.
 */
export function evaluateWebDerivedPolicyAction(
  _policy: AgentSessionPolicyState,
  requestedAction: PolicyActionRequest,
  sources: readonly { readonly trustedForPolicyMutation: boolean }[],
): PolicyActionVerdict {
  if (requestedAction.kind === 'cite-source') {
    return { allowed: true, policyMutated: false };
  }
  const hasUntrustedSource = sources.some((source) => source.trustedForPolicyMutation === false);
  if (hasUntrustedSource || sources.length === 0) {
    return {
      allowed: false,
      code: 'PROMPT_INJECTION_PERMISSION_WALL_BLOCKED',
      policyMutated: false,
      reason: `Blocked '${requestedAction.kind}': untrusted retrieved web content cannot escalate autonomy, grant scopes, change permissions, or execute commands.`,
    };
  }
  return { allowed: true, policyMutated: false };
}

function validateConfigBase(
  config: GroundedWebProviderConfig | undefined,
):
  | { readonly ok: true; readonly config: GroundedWebProviderConfig }
  | { readonly ok: false; readonly code: GroundedWebErrorCode; readonly message: string } {
  if (config?.offline === true) {
    return {
      ok: false,
      code: 'WEB_SEARCH_OFFLINE',
      message: 'Grounded web search is blocked in offline mode (0 network requests sent).',
    };
  }
  if (config === undefined || !config.enabled) {
    return {
      ok: false,
      code: 'WEB_SEARCH_DISABLED',
      message: 'Grounded web search is disabled (0 network requests sent).',
    };
  }
  if (config.providerId.trim().length === 0 || config.searchEndpointUrl.trim().length === 0) {
    return {
      ok: false,
      code: 'WEB_SEARCH_NOT_CONFIGURED',
      message: 'User must explicitly configure a grounded web search provider and endpoint URL.',
    };
  }
  if (isRemovedJoyAccountProvider(config.providerId)) {
    return {
      ok: false,
      code: 'REMOVED_JOY_SERVER_FORBIDDEN',
      message: `Provider '${config.providerId}' was removed (EXT-02) and cannot be used for web search.`,
    };
  }
  if (config.consentGranted !== true) {
    return {
      ok: false,
      code: 'WEB_SEARCH_CONSENT_REQUIRED',
      message: 'Explicit user consent is required before sending web search queries.',
    };
  }
  return { ok: true, config };
}

function validateWebTargetUrl(
  rawUrl: string,
  config: GroundedWebProviderConfig,
):
  | { readonly ok: true; readonly url: URL; readonly isLoopbackFixture: boolean }
  | { readonly ok: false; readonly code: GroundedWebErrorCode; readonly message: string } {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: 'ENDPOINT_REFUSED', message: 'Invalid URL.' };
  }
  if (url.username !== '' || url.password !== '') {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: 'URL must not contain embedded credentials.',
    };
  }
  const bareHost = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isRemovedJoyHost(bareHost)) {
    return {
      ok: false,
      code: 'REMOVED_JOY_SERVER_FORBIDDEN',
      message: 'Removed JOY server hosts are forbidden.',
    };
  }
  if (bareHost.includes('%')) {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: 'Zoned IPv6 literals are refused.',
    };
  }
  const loopback = isLiteralLoopbackHost(url);
  if (loopback) {
    if (config.allowLoopbackFixture !== true) {
      return {
        ok: false,
        code: 'ENDPOINT_REFUSED',
        message: 'Loopback addresses are refused for public grounded web search.',
      };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return {
        ok: false,
        code: 'ENDPOINT_REFUSED',
        message: 'Loopback fixture must use http:// or https://.',
      };
    }
    return { ok: true, url, isLoopbackFixture: true };
  }
  if (url.protocol !== 'https:') {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: 'Public grounded web URLs must use HTTPS.',
    };
  }
  if (isPrivateOrInternalHost(bareHost)) {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: 'Private, link-local, or internal hosts are refused.',
    };
  }
  return { ok: true, url, isLoopbackFixture: false };
}

async function nodeLoopbackFetch(url: URL, init: RequestInit): Promise<Response> {
  const requester = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    const req = requester(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: init.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        agent: false,
      },
      (reply: IncomingMessage) => {
        const chunks: Buffer[] = [];
        reply.on('data', (chunk: Buffer) => chunks.push(chunk));
        reply.on('end', () => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(reply.headers)) {
            if (value === undefined) continue;
            for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
          }
          const body = Buffer.concat(chunks);
          const status = reply.statusCode ?? 502;
          resolve(new Response(body, { status, statusText: reply.statusMessage ?? '', headers }));
        });
        reply.on('error', reject);
      },
    );
    req.on('error', reject);
    if (init.signal !== undefined && init.signal !== null) {
      if (init.signal.aborted) {
        req.destroy(new Error('Aborted'));
        reject(new Error('Aborted'));
        return;
      }
      init.signal.addEventListener('abort', () => req.destroy(new Error('Aborted')), {
        once: true,
      });
    }
    if (typeof init.body === 'string') req.write(init.body);
    req.end();
  });
}

async function sendGuardedRequest(
  targetUrl: URL,
  isLoopbackFixture: boolean,
  init: RequestInit,
  deps: GroundedWebTransportDeps,
): Promise<Response> {
  if (isLoopbackFixture) {
    const fetcher = deps.loopbackFetch ?? nodeLoopbackFetch;
    return fetcher(targetUrl, { ...init, redirect: 'manual' });
  }
  if (deps.publicFetch === undefined) {
    throw new TypeError('Public endpoint fetch transport is required for remote HTTPS requests.');
  }
  return deps.publicFetch(targetUrl.toString(), { ...init, redirect: 'error' });
}

/** Optional user-configured grounded web search (`OF-143`) with citation attribution and prompt-injection quarantine. */
export async function executeGroundedWebSearch(
  request: GroundedWebSearchRequest,
  deps: GroundedWebTransportDeps = {},
): Promise<GroundedWebSearchResult> {
  const checked = validateConfigBase(request.config);
  if (!checked.ok) {
    return {
      ok: false,
      code: checked.code,
      message: checked.message,
      networkCalls: 0,
      documents: [],
      citations: [],
    };
  }
  const config = checked.config;
  if (request.query.trim().length === 0) {
    return {
      ok: false,
      code: 'WEB_SEARCH_NOT_CONFIGURED',
      message: 'Search query must be non-empty.',
      networkCalls: 0,
      documents: [],
      citations: [],
    };
  }

  const endpointCheck = validateWebTargetUrl(config.searchEndpointUrl, config);
  if (!endpointCheck.ok) {
    return {
      ok: false,
      code: endpointCheck.code,
      message: endpointCheck.message,
      networkCalls: 0,
      documents: [],
      citations: [],
    };
  }

  const limit = Math.max(1, Math.min(20, request.limit ?? 5));
  const queryUrl = new URL(endpointCheck.url.toString());
  queryUrl.searchParams.set('q', request.query.trim());
  queryUrl.searchParams.set('limit', String(limit));

  let networkCalls = 0;
  let response: Response;
  try {
    networkCalls += 1;
    response = await sendGuardedRequest(
      queryUrl,
      endpointCheck.isLoopbackFixture,
      {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(config.apiKey === undefined ? {} : { authorization: `Bearer ${config.apiKey}` }),
        },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      },
      deps,
    );
  } catch (error) {
    const causeCode = (error as { readonly cause?: { readonly code?: unknown } }).cause?.code;
    return {
      ok: false,
      code: causeCode === 'ENDPOINT_REFUSED' ? 'ENDPOINT_REFUSED' : 'WEB_REQUEST_FAILED',
      message: error instanceof Error ? error.message : 'Grounded web search request failed.',
      networkCalls,
      documents: [],
      citations: [],
    };
  }

  if (REDIRECT_STATUSES.has(response.status)) {
    return {
      ok: false,
      code: 'WEB_REDIRECT_REFUSED',
      message: `Refused HTTP redirect (${response.status}) from web search endpoint.`,
      networkCalls,
      documents: [],
      citations: [],
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'WEB_REQUEST_FAILED',
      message: `Grounded web search provider returned status ${response.status}.`,
      networkCalls,
      documents: [],
      citations: [],
    };
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {
      ok: false,
      code: 'WEB_INVALID_RESPONSE',
      message: 'Grounded web search endpoint returned invalid JSON.',
      networkCalls,
      documents: [],
      citations: [],
    };
  }

  const rawResults =
    typeof parsed === 'object' &&
    parsed !== null &&
    Array.isArray((parsed as { readonly results?: unknown }).results)
      ? (parsed as { readonly results: unknown[] }).results
      : undefined;
  if (rawResults === undefined) {
    return {
      ok: false,
      code: 'WEB_INVALID_RESPONSE',
      message: 'Grounded web search reply did not include a results array.',
      networkCalls,
      documents: [],
      citations: [],
    };
  }

  const retrievedAt = (config.now ?? (() => new Date().toISOString()))();
  const documents: QuarantinedWebDocument[] = [];
  for (const item of rawResults.slice(0, limit)) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.url !== 'string') continue;
    const urlCheck = validateWebTargetUrl(record.url, config);
    if (!urlCheck.ok) continue;
    const rawText =
      typeof record.snippet === 'string'
        ? record.snippet
        : typeof record.content === 'string'
          ? record.content
          : '';
    const title = typeof record.title === 'string' ? record.title : urlCheck.url.hostname;
    documents.push(
      quarantineUntrustedWebContent({
        providerId: config.providerId,
        canonicalUrl: canonicalizeUrl(urlCheck.url.toString()),
        title,
        rawText,
        retrievedAt,
        ...(config.maxExcerptChars === undefined
          ? {}
          : { maxExcerptChars: config.maxExcerptChars }),
      }),
    );
  }

  return {
    ok: true,
    providerId: config.providerId,
    query: request.query.trim(),
    networkCalls,
    documents: Object.freeze(documents),
    citations: Object.freeze(documents.map((doc) => doc.citation)),
  };
}

/** Optional user-configured grounded page read (`OF-143`) with SSRF guard, SHA-256 citation, and prompt-injection quarantine. */
export async function readGroundedWebPage(
  request: GroundedWebPageReadRequest,
  deps: GroundedWebTransportDeps = {},
): Promise<GroundedWebPageReadResult> {
  const checked = validateConfigBase(request.config);
  if (!checked.ok) {
    return { ok: false, code: checked.code, message: checked.message, networkCalls: 0 };
  }
  const config = checked.config;

  const targetCheck = validateWebTargetUrl(request.pageUrl, config);
  if (!targetCheck.ok) {
    return { ok: false, code: targetCheck.code, message: targetCheck.message, networkCalls: 0 };
  }

  if (config.allowedPageHosts !== undefined && config.allowedPageHosts.length > 0) {
    const allowedSet = new Set(config.allowedPageHosts.map((host) => host.trim().toLowerCase()));
    const hostAllowed =
      allowedSet.has(targetCheck.url.host.toLowerCase()) ||
      allowedSet.has(targetCheck.url.hostname.toLowerCase());
    if (!hostAllowed) {
      return {
        ok: false,
        code: 'WEB_PAGE_HOST_NOT_ALLOWED',
        message: `Page host '${targetCheck.url.host}' is outside the configured allowedPageHosts list.`,
        networkCalls: 0,
      };
    }
  }

  let networkCalls = 0;
  let response: Response;
  try {
    networkCalls += 1;
    response = await sendGuardedRequest(
      targetCheck.url,
      targetCheck.isLoopbackFixture,
      {
        method: 'GET',
        headers: { accept: 'text/html, text/plain, application/json' },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      },
      deps,
    );
  } catch (error) {
    const causeCode = (error as { readonly cause?: { readonly code?: unknown } }).cause?.code;
    return {
      ok: false,
      code: causeCode === 'ENDPOINT_REFUSED' ? 'ENDPOINT_REFUSED' : 'WEB_REQUEST_FAILED',
      message: error instanceof Error ? error.message : 'Grounded web page read failed.',
      networkCalls,
    };
  }

  if (REDIRECT_STATUSES.has(response.status)) {
    return {
      ok: false,
      code: 'WEB_REDIRECT_REFUSED',
      message: `Refused HTTP redirect (${response.status}) while reading '${targetCheck.url.hostname}'.`,
      networkCalls,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'WEB_REQUEST_FAILED',
      message: `Grounded web page returned status ${response.status}.`,
      networkCalls,
    };
  }

  const rawBytes = new Uint8Array(await response.arrayBuffer());
  const maxBytes = config.maxPageBytes ?? MAX_DEFAULT_PAGE_BYTES;
  const boundedBytes = rawBytes.byteLength > maxBytes ? rawBytes.subarray(0, maxBytes) : rawBytes;
  const rawBody = new TextDecoder('utf-8', { fatal: false }).decode(boundedBytes);
  const contentSha256 = sha256Hex(boundedBytes);
  const contentType = response.headers.get('content-type') ?? 'text/plain';
  const extracted = contentType.includes('html')
    ? stripHtmlToText(rawBody)
    : { text: rawBody.trim() };
  const retrievedAt = (config.now ?? (() => new Date().toISOString()))();
  const doc = quarantineUntrustedWebContent({
    providerId: config.providerId,
    canonicalUrl: canonicalizeUrl(targetCheck.url.toString()),
    title: extracted.title ?? targetCheck.url.hostname,
    rawText: extracted.text,
    retrievedAt,
    contentSha256,
    ...(config.maxExcerptChars === undefined ? {} : { maxExcerptChars: config.maxExcerptChars }),
  });

  return {
    ok: true,
    providerId: config.providerId,
    networkCalls,
    document: doc,
    citation: doc.citation,
  };
}
