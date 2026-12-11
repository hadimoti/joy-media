/**
 * Direct user-credential / OAuth / API-key / MCP connector consent & endpoint
 * allowlist contract (EXT-03-T1). Zero JOY-account or JOY-server dependency.
 */

import { assertNotRemovedJoyAccount } from './connections-hub.js';
import { isPrivateOrInternalHost } from './internal-address.js';
import { REDACTED_SECRET_MARKER, redactDiagnosticText, redactDiagnostics } from './secrets.js';
import type { SecretStore } from './types.js';

export type ConnectorAuthScheme = 'oauth' | 'api-key' | 'mcp-token' | 'local-interchange' | 'none';

export type ConnectorConsentErrorCode =
  | 'connector/consent-revoked'
  | 'connector/scope-denied'
  | 'connector/host-denied'
  | 'connector/path-denied'
  | 'connector/insecure-protocol'
  | 'connector/private-host-denied'
  | 'connector/credential-url-denied'
  | 'connector/redirect-denied'
  | 'connector/joy-server-forbidden'
  | 'connector/not-configured'
  | 'connector/network-error'
  | 'connector/timeout';

export class ConnectorConsentError extends Error {
  readonly code: ConnectorConsentErrorCode;
  readonly connectorId: string;
  readonly httpStatus?: number;

  constructor(
    code: ConnectorConsentErrorCode,
    message: string,
    connectorId: string,
    httpStatus?: number,
  ) {
    super(message);
    this.name = 'ConnectorConsentError';
    this.code = code;
    this.connectorId = connectorId;
    if (httpStatus !== undefined) {
      this.httpStatus = httpStatus;
    }
  }
}

export interface ConnectorConsentPolicy {
  readonly connectorId: string;
  readonly authScheme: ConnectorAuthScheme;
  readonly allowedHosts: readonly string[];
  readonly allowedPathPrefixes: readonly string[];
  readonly grantedScopes: readonly string[];
  /**
   * Permits `http://` or `https://` ONLY to literal `127.0.0.1` or `[::1]`
   * local test fixtures (still requiring host + path-prefix allowlist match).
   */
  readonly allowLoopbackFixture?: boolean;
  readonly knownSecrets?: readonly string[];
  readonly secretStore?: SecretStore;
  readonly secretHandleId?: string;
  readonly credentialValue?: string;
  readonly credentialHeaderName?: string;
  readonly credentialPrefix?: string;
  readonly fetchImpl?: typeof fetch;
}

export type ConnectorUrlDecision =
  | {
      readonly allowed: true;
      readonly normalizedUrl: string;
      readonly origin: string;
      readonly host: string;
      readonly hostname: string;
      readonly pathname: string;
      readonly isLoopbackFixture: boolean;
    }
  | {
      readonly allowed: false;
      readonly code: ConnectorConsentErrorCode;
      readonly reason: string;
    };

export interface ConnectorFetchRequest {
  readonly url: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly requiredScope: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly idempotencyKey?: string;
  /** Bounded retries (`0..2`) only on transient `429|502|503|504` / network error with `idempotencyKey`. */
  readonly maxRetries?: number;
}

export interface ConnectorFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly bodyBytes: Uint8Array;
  readonly attempts: number;
  readonly idempotencyKey?: string;
  readonly redactedDiagnostics: readonly string[];
}

export interface ConnectorConsentGuard {
  readonly connectorId: string;
  readonly authScheme: ConnectorAuthScheme;
  readonly requiresJoyAccount: false;
  readonly joyServerDependency: false;
  readonly grantedScopes: readonly string[];
  readonly allowedHosts: readonly string[];
  readonly allowedPathPrefixes: readonly string[];
  readonly allowLoopbackFixture: boolean;
  isRevoked(): boolean;
  getStatus(): 'configured' | 'revoked';
  getRevocationInfo(): {
    readonly revoked: boolean;
    readonly revokedAt?: string;
    readonly reason?: string;
  };
  evaluateUrl(rawUrl: string): ConnectorUrlDecision;
  assertScope(requiredScope: string): void;
  assertAuthorized(
    rawUrl: string,
    requiredScope: string,
  ): Extract<ConnectorUrlDecision, { readonly allowed: true }>;
  redact(text: string): string;
  redactObject<T>(value: T): T;
  executeFetch(request: ConnectorFetchRequest): Promise<ConnectorFetchResponse>;
  revokeConnectorConsent(reason?: string): void;
}

const FORBIDDEN_JOY_SERVER_HOSTS = new Set([
  'joy.media',
  'www.joy.media',
  'api.joy.media',
  'accounts.joy.media',
  'auth.joy.media',
  'community.joy.media',
  'joy-community.local',
  'joy-account.local',
]);

const EXTRA_SENSITIVE_QUERY_PARAM =
  /([?&](?:sig|signature|hmac|webhook_secret|auth|auth_token|session_token|code|private_key)=)([^&#\s]+)/gi;
const EXTRA_SENSITIVE_HEADER_VALUE =
  /\b((?:x-joy-signature|x-api-key|x-auth-token|x-access-token|x-secret|authorization|proxy-authorization)\s*[:=]\s*)(?:(?:Bearer|Basic|Token|ApiKey)\s+)?([^\r\n,;]+)/gi;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRANSIENT_RETRY_STATUSES = new Set([429, 502, 503, 504]);

function isRemovedJoyHost(hostname: string): boolean {
  const bare = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  return (
    FORBIDDEN_JOY_SERVER_HOSTS.has(bare) ||
    bare.endsWith('.joy.media') ||
    bare.includes('joy-account') ||
    bare.includes('joy-community')
  );
}

function isLiteralLoopbackFixtureHost(hostname: string, rawAuthority: string): boolean {
  const normalizedHost = hostname.toLowerCase();
  if (normalizedHost !== '127.0.0.1' && normalizedHost !== '[::1]') {
    return false;
  }
  const authorityWithoutPort = rawAuthority.startsWith('[')
    ? rawAuthority.slice(0, rawAuthority.indexOf(']') + 1).toLowerCase()
    : (rawAuthority.split(':')[0] ?? '').toLowerCase();
  return authorityWithoutPort === '127.0.0.1' || authorityWithoutPort === '[::1]';
}

function extractRawAuthority(rawUrl: string): string | undefined {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx === -1) return undefined;
  const rest = rawUrl.slice(schemeIdx + 3);
  const endIdx = rest.search(/[/?#]/);
  return endIdx === -1 ? rest : rest.slice(0, endIdx);
}

function extractRawPath(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx === -1) return '';
  const rest = rawUrl.slice(schemeIdx + 3);
  const slashIdx = rest.indexOf('/');
  if (slashIdx === -1) return '/';
  const afterHost = rest.slice(slashIdx);
  const qIdx = afterHost.search(/[?#]/);
  return qIdx === -1 ? afterHost : afterHost.slice(0, qIdx);
}

function hasUnsafePathSyntax(rawPath: string): boolean {
  if (rawPath.includes('\\') || rawPath.includes('\0')) return true;
  if (/%2e/i.test(rawPath) || /%5c/i.test(rawPath) || /%00/i.test(rawPath)) return true;
  const segments = rawPath.split('/');
  return segments.some((segment) => segment === '..' || segment === '.');
}

function matchesPathPrefix(pathname: string, allowedPrefixes: readonly string[]): boolean {
  if (allowedPrefixes.length === 0) return false;
  for (const rawPrefix of allowedPrefixes) {
    const trimmed = rawPrefix.trim();
    if (trimmed.length === 0 || trimmed.includes('*')) continue;
    if (trimmed === '/') return true;
    const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    const normalizedPrefix = withLead.endsWith('/') ? withLead.slice(0, -1) : withLead;
    if (pathname === normalizedPrefix || pathname.startsWith(`${normalizedPrefix}/`)) {
      return true;
    }
  }
  return false;
}

function isWildcardOrEmpty(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.includes('*');
}

function matchesAllowedHost(url: URL, allowedHosts: readonly string[]): boolean {
  if (allowedHosts.length === 0) return false;
  const targetHost = url.host.toLowerCase();
  const targetHostname = url.hostname.toLowerCase();
  for (const rawAllowed of allowedHosts) {
    const allowed = rawAllowed.trim().toLowerCase();
    if (isWildcardOrEmpty(allowed)) continue;
    if (allowed.includes(':') && !allowed.endsWith(']')) {
      if (targetHost === allowed) return true;
    } else if (allowed.startsWith('[') && allowed.includes(']:')) {
      if (targetHost === allowed) return true;
    } else if (targetHostname === allowed) {
      return true;
    }
  }
  return false;
}

function redactExtraConnectorPatterns(text: string): string {
  let out = text.replace(EXTRA_SENSITIVE_QUERY_PARAM, `$1${REDACTED_SECRET_MARKER}`);
  out = out.replace(EXTRA_SENSITIVE_HEADER_VALUE, (full, prefix: string, value: string) =>
    value.includes(REDACTED_SECRET_MARKER) ? full : `${prefix}${REDACTED_SECRET_MARKER}`,
  );
  return out;
}

export function evaluateConnectorEndpoint(
  rawUrl: string,
  options: {
    readonly connectorId: string;
    readonly allowedHosts: readonly string[];
    readonly allowedPathPrefixes: readonly string[];
    readonly allowLoopbackFixture?: boolean;
    readonly knownSecrets?: readonly string[];
    readonly secretStore?: SecretStore;
  },
): ConnectorUrlDecision {
  const redact = (msg: string): string =>
    redactExtraConnectorPatterns(
      redactDiagnosticText(msg, options.knownSecrets ?? [], options.secretStore),
    );

  try {
    assertNotRemovedJoyAccount(options.connectorId);
  } catch (error) {
    return {
      allowed: false,
      code: 'connector/joy-server-forbidden',
      reason: redact(error instanceof Error ? error.message : String(error)),
    };
  }

  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (trimmed.length === 0 || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
    return {
      allowed: false,
      code: 'connector/host-denied',
      reason: 'Connector URL is empty or contains invalid control characters.',
    };
  }

  const rawAuthority = extractRawAuthority(trimmed);
  if (rawAuthority === undefined) {
    return {
      allowed: false,
      code: 'connector/host-denied',
      reason: 'Connector URL must include scheme and host authority.',
    };
  }
  if (rawAuthority.includes('@')) {
    return {
      allowed: false,
      code: 'connector/credential-url-denied',
      reason: 'Connector URLs containing user:password@host credentials are forbidden.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      allowed: false,
      code: 'connector/host-denied',
      reason: redact(`Malformed connector URL "${trimmed}".`),
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      allowed: false,
      code: 'connector/credential-url-denied',
      reason: 'Connector URLs containing user:password@host credentials are forbidden.',
    };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      allowed: false,
      code: 'connector/insecure-protocol',
      reason: `Unsupported connector protocol "${parsed.protocol}"; only https:// is permitted.`,
    };
  }

  if (isRemovedJoyHost(parsed.hostname)) {
    return {
      allowed: false,
      code: 'connector/joy-server-forbidden',
      reason: `JOY-owned host "${parsed.hostname}" is removed and forbidden for external connectors.`,
    };
  }

  const isLoopbackFixture =
    options.allowLoopbackFixture === true &&
    isLiteralLoopbackFixtureHost(parsed.hostname, rawAuthority);

  if (!isLoopbackFixture) {
    if (isPrivateOrInternalHost(parsed.hostname)) {
      return {
        allowed: false,
        code: 'connector/private-host-denied',
        reason: `Private, loopback, link-local, metadata, or internal DNS host "${parsed.hostname}" is refused.`,
      };
    }
    if (parsed.protocol !== 'https:') {
      return {
        allowed: false,
        code: 'connector/insecure-protocol',
        reason: `Remote connector URL "${parsed.origin}" must use https://.`,
      };
    }
  }

  if (!matchesAllowedHost(parsed, options.allowedHosts)) {
    return {
      allowed: false,
      code: 'connector/host-denied',
      reason: `Host "${parsed.host}" is outside this connector's explicit host allowlist.`,
    };
  }

  const rawPath = extractRawPath(trimmed);
  if (
    hasUnsafePathSyntax(rawPath) ||
    !matchesPathPrefix(parsed.pathname, options.allowedPathPrefixes)
  ) {
    return {
      allowed: false,
      code: 'connector/path-denied',
      reason: `Path "${parsed.pathname}" is outside this connector's allowed path-prefix allowlist.`,
    };
  }

  return {
    allowed: true,
    normalizedUrl: parsed.toString(),
    origin: parsed.origin,
    host: parsed.host.toLowerCase(),
    hostname: parsed.hostname.toLowerCase(),
    pathname: parsed.pathname,
    isLoopbackFixture,
  };
}

export function createConnectorConsentGuard(policy: ConnectorConsentPolicy): ConnectorConsentGuard {
  assertNotRemovedJoyAccount(policy.connectorId);

  for (const scope of policy.grantedScopes) {
    if (isWildcardOrEmpty(scope) || scope.toLowerCase() === 'all') {
      throw new ConnectorConsentError(
        'connector/scope-denied',
        `Wildcard or empty connector scope "${scope}" is forbidden.`,
        policy.connectorId,
      );
    }
  }
  for (const host of policy.allowedHosts) {
    if (isWildcardOrEmpty(host)) {
      throw new ConnectorConsentError(
        'connector/host-denied',
        `Wildcard or empty connector host "${host}" is forbidden.`,
        policy.connectorId,
      );
    }
  }
  if (policy.allowedPathPrefixes.length === 0) {
    throw new ConnectorConsentError(
      'connector/path-denied',
      `Connector "${policy.connectorId}" requires at least one non-empty path prefix.`,
      policy.connectorId,
    );
  }
  for (const prefix of policy.allowedPathPrefixes) {
    if (isWildcardOrEmpty(prefix)) {
      throw new ConnectorConsentError(
        'connector/path-denied',
        `Wildcard or empty connector path prefix "${prefix}" is forbidden.`,
        policy.connectorId,
      );
    }
  }

  const knownSecrets = new Set<string>(policy.knownSecrets ?? []);
  if (policy.credentialValue !== undefined && policy.credentialValue.length > 0) {
    knownSecrets.add(policy.credentialValue);
  }
  const activeControllers = new Set<AbortController>();
  let revoked = false;
  let revokedAt: string | undefined;
  let revocationReason: string | undefined;

  const redact = (text: string): string => {
    const secrets = [...knownSecrets].sort((a, b) => b.length - a.length);
    return redactExtraConnectorPatterns(redactDiagnosticText(text, secrets, policy.secretStore));
  };

  const redactObject = <T>(value: T): T => {
    const secrets = [...knownSecrets].sort((a, b) => b.length - a.length);
    const scrubbed = redactDiagnostics(value, policy.secretStore, secrets);
    return deepApplyExtraRedaction(scrubbed);
  };

  const registerHeadersSecrets = (headers?: Readonly<Record<string, string>>): void => {
    if (!headers) return;
    for (const [k, v] of Object.entries(headers)) {
      if (
        /^(authorization|proxy-authorization|x-api-key|x-auth-token|x-joy-signature|cookie|set-cookie)$/i.test(
          k,
        ) &&
        v.length > 0
      ) {
        knownSecrets.add(v);
        const stripped = v.replace(/^(?:Bearer|Basic|Token|ApiKey)\s+/i, '');
        if (stripped.length > 1) knownSecrets.add(stripped);
      }
    }
  };

  const evaluateUrl = (rawUrl: string): ConnectorUrlDecision =>
    evaluateConnectorEndpoint(rawUrl, {
      connectorId: policy.connectorId,
      allowedHosts: policy.allowedHosts,
      allowedPathPrefixes: policy.allowedPathPrefixes,
      ...(policy.allowLoopbackFixture === undefined
        ? {}
        : { allowLoopbackFixture: policy.allowLoopbackFixture }),
      knownSecrets: [...knownSecrets],
      ...(policy.secretStore === undefined ? {} : { secretStore: policy.secretStore }),
    });

  const assertNotRevoked = (): void => {
    if (revoked) {
      throw new ConnectorConsentError(
        'connector/consent-revoked',
        redact(
          revocationReason ?? `Connector "${policy.connectorId}" consent/token has been revoked.`,
        ),
        policy.connectorId,
      );
    }
  };

  const assertScope = (requiredScope: string): void => {
    assertNotRevoked();
    if (isWildcardOrEmpty(requiredScope) || !policy.grantedScopes.includes(requiredScope)) {
      throw new ConnectorConsentError(
        'connector/scope-denied',
        `Action requires scope "${requiredScope}" which is not granted to "${policy.connectorId}".`,
        policy.connectorId,
      );
    }
  };

  const assertAuthorized = (
    rawUrl: string,
    requiredScope: string,
  ): Extract<ConnectorUrlDecision, { readonly allowed: true }> => {
    assertScope(requiredScope);
    const decision = evaluateUrl(rawUrl);
    if (!decision.allowed) {
      throw new ConnectorConsentError(decision.code, redact(decision.reason), policy.connectorId);
    }
    return decision;
  };

  const revokeConnectorConsent = (reason?: string): void => {
    revoked = true;
    revokedAt ??= new Date().toISOString();
    revocationReason =
      reason !== undefined && reason.trim().length > 0
        ? redact(reason.trim())
        : `Connector "${policy.connectorId}" consent revoked by owner.`;
    const abortError = new ConnectorConsentError(
      'connector/consent-revoked',
      revocationReason,
      policy.connectorId,
    );
    for (const controller of [...activeControllers]) {
      controller.abort(abortError);
    }
    activeControllers.clear();
    if (policy.secretStore !== undefined && policy.secretHandleId !== undefined) {
      void policy.secretStore.delete(policy.secretHandleId).catch(() => undefined);
    }
  };

  const executeFetch = async (request: ConnectorFetchRequest): Promise<ConnectorFetchResponse> => {
    registerHeadersSecrets(request.headers);
    const initialDecision = assertAuthorized(request.url, request.requiredScope);
    const fetchFn = policy.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new ConnectorConsentError(
        'connector/network-error',
        'Fetch transport is unavailable for connector execution.',
        policy.connectorId,
      );
    }

    const boundedRetries =
      request.idempotencyKey !== undefined && request.idempotencyKey.length > 0
        ? Math.max(0, Math.min(2, request.maxRetries ?? 0))
        : 0;

    let attempts = 0;
    while (true) {
      assertNotRevoked();
      if (request.signal?.aborted) {
        throw new ConnectorConsentError(
          'connector/network-error',
          `Connector request cancelled before dispatch.`,
          policy.connectorId,
        );
      }

      attempts += 1;
      const controller = new AbortController();
      activeControllers.add(controller);

      const onCallerAbort = () => {
        controller.abort(request.signal?.reason ?? new Error('Caller aborted request'));
      };
      request.signal?.addEventListener('abort', onCallerAbort, { once: true });

      const timeoutHandle =
        request.timeoutMs !== undefined && request.timeoutMs > 0
          ? setTimeout(() => {
              controller.abort(
                new ConnectorConsentError(
                  'connector/timeout',
                  `Connector request timed out after ${request.timeoutMs}ms.`,
                  policy.connectorId,
                ),
              );
            }, request.timeoutMs)
          : undefined;

      try {
        let currentUrl = initialDecision.normalizedUrl;
        let currentHost = initialDecision.host;
        let currentProtocol = new URL(currentUrl).protocol;
        let redirectCount = 0;

        while (true) {
          assertNotRevoked();
          const outHeaders: Record<string, string> = {
            ...(request.headers ?? {}),
          };
          if (
            policy.credentialValue !== undefined &&
            policy.credentialValue.length > 0 &&
            policy.authScheme !== 'none'
          ) {
            const headerName = policy.credentialHeaderName ?? 'Authorization';
            const prefix =
              policy.credentialPrefix ??
              (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
            if (outHeaders[headerName] === undefined) {
              outHeaders[headerName] = `${prefix}${policy.credentialValue}`;
            }
          }
          if (request.idempotencyKey !== undefined && request.idempotencyKey.length > 0) {
            outHeaders['Idempotency-Key'] = request.idempotencyKey;
          }

          const res = await fetchFn(currentUrl, {
            method: request.method ?? 'GET',
            headers: outHeaders,
            ...(request.body === undefined ? {} : { body: request.body }),
            redirect: 'manual',
            signal: controller.signal,
          });

          assertNotRevoked();

          if (REDIRECT_STATUSES.has(res.status)) {
            const location = res.headers.get('location');
            if (!location) {
              throw new ConnectorConsentError(
                'connector/redirect-denied',
                'Redirect response missing Location header; refusing redirect.',
                policy.connectorId,
                res.status,
              );
            }
            let targetUrl: URL;
            try {
              targetUrl = new URL(location, currentUrl);
            } catch {
              throw new ConnectorConsentError(
                'connector/redirect-denied',
                'Malformed redirect Location URL; refusing redirect.',
                policy.connectorId,
                res.status,
              );
            }
            if (
              targetUrl.host.toLowerCase() !== currentHost ||
              targetUrl.protocol !== currentProtocol
            ) {
              throw new ConnectorConsentError(
                'connector/redirect-denied',
                redact(
                  `Refused cross-host or scheme-changing redirect from ${currentProtocol}//${currentHost} to ${targetUrl.origin}.`,
                ),
                policy.connectorId,
                res.status,
              );
            }
            redirectCount += 1;
            if (redirectCount > 2) {
              throw new ConnectorConsentError(
                'connector/redirect-denied',
                'Too many redirects; refusing further hops.',
                policy.connectorId,
                res.status,
              );
            }
            const nextDecision = evaluateUrl(targetUrl.toString());
            if (!nextDecision.allowed) {
              throw new ConnectorConsentError(
                'connector/redirect-denied',
                redact(`Redirect destination denied: ${nextDecision.reason}`),
                policy.connectorId,
                res.status,
              );
            }
            currentUrl = nextDecision.normalizedUrl;
            currentHost = nextDecision.host;
            currentProtocol = new URL(currentUrl).protocol;
            continue;
          }

          const buf = new Uint8Array(await res.arrayBuffer());
          assertNotRevoked();
          const bodyText = new TextDecoder('utf-8', { fatal: false }).decode(buf);
          const responseHeaders: Record<string, string> = {};
          res.headers.forEach((v, k) => {
            responseHeaders[k.toLowerCase()] = redact(v);
          });

          if (
            !res.ok &&
            TRANSIENT_RETRY_STATUSES.has(res.status) &&
            attempts <= boundedRetries &&
            !revoked &&
            !request.signal?.aborted
          ) {
            break; // Retry outer loop
          }

          return {
            ok: res.ok,
            status: res.status,
            headers: Object.freeze(responseHeaders),
            bodyText: redact(bodyText),
            bodyBytes: buf,
            attempts,
            ...(request.idempotencyKey === undefined
              ? {}
              : { idempotencyKey: request.idempotencyKey }),
            redactedDiagnostics: Object.freeze([
              redact(
                `connector=${policy.connectorId} status=${res.status} attempts=${attempts} url=${currentUrl}`,
              ),
            ]),
          };
        }
      } catch (error) {
        if (revoked) {
          throw new ConnectorConsentError(
            'connector/consent-revoked',
            redact(
              revocationReason ??
                `Connector "${policy.connectorId}" consent was revoked during in-flight request.`,
            ),
            policy.connectorId,
          );
        }
        if (error instanceof ConnectorConsentError) {
          if (
            error.code === 'connector/network-error' &&
            attempts <= boundedRetries &&
            !request.signal?.aborted
          ) {
            continue;
          }
          throw error;
        }
        if (controller.signal.aborted) {
          const reason = controller.signal.reason;
          if (reason instanceof ConnectorConsentError) {
            throw reason;
          }
          throw new ConnectorConsentError(
            'connector/network-error',
            redact(reason instanceof Error ? reason.message : 'Connector request aborted.'),
            policy.connectorId,
          );
        }
        if (attempts <= boundedRetries && !request.signal?.aborted) {
          continue;
        }
        throw new ConnectorConsentError(
          'connector/network-error',
          redact(error instanceof Error ? error.message : String(error)),
          policy.connectorId,
        );
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        request.signal?.removeEventListener('abort', onCallerAbort);
        activeControllers.delete(controller);
      }
    }
  };

  return {
    connectorId: policy.connectorId,
    authScheme: policy.authScheme,
    requiresJoyAccount: false,
    joyServerDependency: false,
    grantedScopes: Object.freeze([...policy.grantedScopes]),
    allowedHosts: Object.freeze([...policy.allowedHosts]),
    allowedPathPrefixes: Object.freeze([...policy.allowedPathPrefixes]),
    allowLoopbackFixture: policy.allowLoopbackFixture === true,
    isRevoked: () => revoked,
    getStatus: () => (revoked ? 'revoked' : 'configured'),
    getRevocationInfo: () => ({
      revoked,
      ...(revokedAt === undefined ? {} : { revokedAt }),
      ...(revocationReason === undefined ? {} : { reason: revocationReason }),
    }),
    evaluateUrl,
    assertScope,
    assertAuthorized,
    redact,
    redactObject,
    executeFetch,
    revokeConnectorConsent,
  };
}

export function revokeConnectorConsent(
  guard: Pick<ConnectorConsentGuard, 'revokeConnectorConsent'>,
  reason?: string,
): void {
  guard.revokeConnectorConsent(reason);
}

function deepApplyExtraRedaction<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return redactExtraConnectorPatterns(value) as unknown as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => deepApplyExtraRedaction(item, seen)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = deepApplyExtraRedaction(v, seen);
  }
  return out as T;
}
