/**
 * Browser-safe direct user-credential / OAuth / API-key / MCP connector consent,
 * host/path-prefix allowlists, immediate revocation, and longest-first secret
 * redaction (EXT-03-T1 / EXT-03-T2). Zero `node:*` imports.
 */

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
  | 'connector/access-denied'
  | 'connector/checksum-mismatch'
  | 'connector/target-exists'
  | 'connector/network-error'
  | 'connector/timeout';

export const REDACTED_CONNECTOR_SECRET = '***REDACTED***';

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

export interface ConnectorUrlDecision {
  readonly allowed: boolean;
  readonly normalizedUrl?: string;
  readonly origin?: string;
  readonly host?: string;
  readonly hostname?: string;
  readonly pathname?: string;
  readonly isLoopbackFixture?: boolean;
  readonly code?: ConnectorConsentErrorCode;
  readonly reason?: string;
}

export interface ConnectorFetchRequest {
  readonly url: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly requiredScope: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly idempotencyKey?: string;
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
  ): {
    readonly allowed: true;
    readonly normalizedUrl: string;
    readonly origin: string;
    readonly host: string;
    readonly hostname: string;
    readonly pathname: string;
    readonly isLoopbackFixture: boolean;
  };
  redact(text: string): string;
  redactObject<T>(value: T): T;
  executeFetch(request: ConnectorFetchRequest): Promise<ConnectorFetchResponse>;
  revokeConnectorConsent(reason?: string): void;
}

export interface ConnectorConsentPolicy {
  readonly connectorId: string;
  readonly authScheme: ConnectorAuthScheme;
  readonly allowedHosts: readonly string[];
  readonly allowedPathPrefixes: readonly string[];
  readonly grantedScopes: readonly string[];
  readonly allowLoopbackFixture?: boolean;
  readonly knownSecrets?: readonly string[];
  readonly credentialValue?: string;
  readonly credentialHeaderName?: string;
  readonly credentialPrefix?: string;
  readonly onRevokeSecret?: () => void;
  readonly fetchImpl?: typeof fetch;
}

const REMOVED_JOY_IDS = new Set(['joy-hosted', 'joy-account', 'joy-community', 'kilo']);
const FORBIDDEN_JOY_HOSTS = new Set([
  'joy.media',
  'www.joy.media',
  'api.joy.media',
  'accounts.joy.media',
  'auth.joy.media',
  'community.joy.media',
  'joy-community.local',
  'joy-account.local',
]);

const TOKEN_PREFIX_PATTERN =
  /\b(?:sk-(?:proj|ant|or|cp|live|test)?-?[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|oauth_[A-Za-z0-9_-]{12,}|sl\.[A-Za-z0-9_-]{12,}|secret_[A-Za-z0-9_-]{12,}|ntn_[A-Za-z0-9_-]{12,})\b/g;
const AUTH_SCHEME_PATTERN =
  /\b(?:(Bearer|Basic|ApiKey)\s+(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9._~+/=-]{4,}=*)|(Token)\s+(?:"[^"\r\n]+"|'[^'\r\n]+'|(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=_-])[A-Za-z0-9._~+/=-]{4,}=*|[A-Za-z0-9]{10,}))/gi;
const BASIC_AUTH_URL_PATTERN = /\b(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi;
const QUERY_PARAM_SECRET_PATTERN =
  /([?&](?:api_key|api-key|apikey|x-api-key|x_api_key|x-auth-token|x_auth_token|key|token|access_token|refresh_token|id_token|client_secret|secret|sig|signature|hmac|webhook_secret|auth|auth_token|session_token|code|private_key)=)([^&#\s]+)/gi;
const KEY_VALUE_ASSIGNMENT_PATTERN =
  /((?:"?(?:x[-_]?joy[-_]?signature|x[-_]?api[-_]?key|api[-_]?key|api[-_]?secret|x[-_]?auth[-_]?token|proxy[-_]?authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|authorization|bearer[-_]?token|private[-_]?key|set[-_]?cookie|cookie|secret|password)"?\s*[:=]\s*)(?:(?:Bearer|Basic|Token|ApiKey)\s+)?)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,}\]]+))/gi;

const SENSITIVE_KEYS = new Set([
  'apikey',
  'api-key',
  'api_key',
  'x-api-key',
  'x-auth-token',
  'x-joy-signature',
  'proxy-authorization',
  'private-key',
  'cookie',
  'set-cookie',
  'api-secret',
  'access_token',
  'refresh_token',
  'id_token',
  'client_secret',
  'authorization',
  'bearer_token',
  'secret',
  'token',
  'password',
  'hmacsecret',
  'hmac_secret',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRANSIENT_RETRY_STATUSES = new Set([429, 502, 503, 504]);

function isRemovedJoyConnector(connectorId: string): boolean {
  const normalized = connectorId.trim().toLowerCase();
  return (
    REMOVED_JOY_IDS.has(normalized) ||
    normalized.startsWith('joy-account') ||
    normalized.startsWith('joy-community')
  );
}

function isRemovedJoyHost(hostname: string): boolean {
  const bare = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  return (
    FORBIDDEN_JOY_HOSTS.has(bare) ||
    bare.endsWith('.joy.media') ||
    bare.includes('joy-account') ||
    bare.includes('joy-community')
  );
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const numbers = parts.map(Number);
  if (numbers.some((part) => part > 255)) return false;
  const [first = -1, second = -1] = numbers;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    first >= 224
  );
}

function ipv6Groups(text: string): number[] | undefined {
  const sides = text.split('::');
  if (sides.length > 2) return undefined;
  const parse = (side: string, endsAddress: boolean): number[] | undefined => {
    if (side === '') return [];
    const pieces = side.split(':');
    const groups: number[] = [];
    for (const [index, piece] of pieces.entries()) {
      const dotted =
        endsAddress && index === pieces.length - 1
          ? /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(piece)
          : null;
      if (dotted !== null) {
        const octets = dotted.slice(1).map(Number);
        if (octets.some((octet) => octet > 255)) return undefined;
        groups.push(octets[0]! * 256 + octets[1]!, octets[2]! * 256 + octets[3]!);
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        groups.push(Number.parseInt(piece, 16));
      } else {
        return undefined;
      }
    }
    return groups;
  };
  if (sides.length === 1) {
    const whole = parse(text, true);
    return whole?.length === 8 ? whole : undefined;
  }
  const head = parse(sides[0] ?? '', false);
  const tail = parse(sides[1] ?? '', true);
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  return missing < 1 ? undefined : [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isPrivateIpv6(host: string): boolean {
  if (host === '::' || host === '::1') return true;
  if (/^f[cd]/i.test(host) || /^fe[89a-f]/i.test(host) || /^ff/i.test(host)) return true;
  const dotted = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (dotted?.[1] !== undefined) return isPrivateIpv4(dotted[1]);
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mapped?.[1] !== undefined && mapped[2] !== undefined) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const groups = ipv6Groups(host);
  if (groups === undefined) return false;
  const leading = (count: number) => groups.slice(0, count).every((g) => g === 0);
  const embedded = () => {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  };
  if (leading(5) && groups[5] === 0xffff) return embedded();
  if (leading(4) && groups[4] === 0xffff && groups[5] === 0) return embedded();
  if (groups[0] === 0x64 && groups[1] === 0xff9b) {
    if (groups[2] === 1) return true;
    if (groups.slice(2, 6).every((g) => g === 0)) return embedded();
  }
  if (leading(6) || groups[0] === 0x2002) return true;
  if ((groups[4] === 0 || groups[4] === 0x0200) && groups[5] === 0x5efe) return embedded();
  return false;
}

export function isPrivateOrInternalConnectorHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.azure.internal' ||
    host === '100.100.100.200'
  ) {
    return true;
  }
  if (host.endsWith('.internal') || host.endsWith('.local')) return true;
  return host.includes(':') ? isPrivateIpv6(host) : isPrivateIpv4(host);
}

function expandSecretsLongestFirst(knownSecrets: Iterable<string>): readonly string[] {
  const variants = new Set<string>();
  for (const secret of knownSecrets) {
    if (typeof secret !== 'string' || secret.length < 2 || secret.trim().length === 0) continue;
    variants.add(secret);
    try {
      const urlEnc = encodeURIComponent(secret);
      if (urlEnc.length >= 2) variants.add(urlEnc);
    } catch {
      // Ignore invalid surrogate sequences.
    }
    const jsonEsc = JSON.stringify(secret).slice(1, -1);
    if (jsonEsc.length >= 2) {
      variants.add(jsonEsc);
      variants.add(jsonEsc.replaceAll('/', '\\/'));
    }
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

export function redactConnectorText(text: string, knownSecrets: readonly string[] = []): string {
  if (text.length === 0) return text;
  const variants = expandSecretsLongestFirst(knownSecrets);
  let out = text;
  if (variants.length > 0) {
    const pieces = out.split(REDACTED_CONNECTOR_SECRET);
    out = pieces
      .map((piece) => {
        if (piece.length === 0) return piece;
        const intervals: Array<{ start: number; end: number }> = [];
        for (const variant of variants) {
          let from = 0;
          while (from < piece.length) {
            const idx = piece.indexOf(variant, from);
            if (idx === -1) break;
            intervals.push({ start: idx, end: idx + variant.length });
            from = idx + 1;
          }
        }
        if (intervals.length === 0) return piece;
        intervals.sort((a, b) => a.start - b.start || b.end - a.end);
        const merged: Array<{ start: number; end: number }> = [];
        for (const span of intervals) {
          const prev = merged.at(-1);
          if (prev === undefined || span.start > prev.end) {
            merged.push({ ...span });
          } else if (span.end > prev.end) {
            prev.end = span.end;
          }
        }
        let rebuilt = '';
        let cursor = 0;
        for (const span of merged) {
          rebuilt += piece.slice(cursor, span.start) + REDACTED_CONNECTOR_SECRET;
          cursor = span.end;
        }
        return rebuilt + piece.slice(cursor);
      })
      .join(REDACTED_CONNECTOR_SECRET);
  }
  out = out.replace(BASIC_AUTH_URL_PATTERN, `$1${REDACTED_CONNECTOR_SECRET}@`);
  out = out.replace(QUERY_PARAM_SECRET_PATTERN, `$1${REDACTED_CONNECTOR_SECRET}`);
  out = out.replace(AUTH_SCHEME_PATTERN, (full, s1?: string, s2?: string) =>
    full.includes(REDACTED_CONNECTOR_SECRET)
      ? full
      : `${s1 ?? s2 ?? 'Bearer'} ${REDACTED_CONNECTOR_SECRET}`,
  );
  out = out.replace(
    KEY_VALUE_ASSIGNMENT_PATTERN,
    (
      full,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bare: string | undefined,
    ) => {
      if (dq !== undefined) {
        return dq === REDACTED_CONNECTOR_SECRET ? full : `${prefix}"${REDACTED_CONNECTOR_SECRET}"`;
      }
      if (sq !== undefined) {
        return sq === REDACTED_CONNECTOR_SECRET ? full : `${prefix}'${REDACTED_CONNECTOR_SECRET}'`;
      }
      if (bare !== undefined) {
        return bare === REDACTED_CONNECTOR_SECRET ? full : `${prefix}${REDACTED_CONNECTOR_SECRET}`;
      }
      return full;
    },
  );
  out = out.replace(TOKEN_PREFIX_PATTERN, REDACTED_CONNECTOR_SECRET);
  return out;
}

export function redactConnectorDiagnostics<T>(
  value: T,
  knownSecrets: readonly string[] = [],
  seen = new WeakSet<object>(),
): T {
  if (typeof value === 'string') {
    return redactConnectorText(value, knownSecrets) as unknown as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return '[Circular]' as unknown as T;
  seen.add(value);
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactConnectorText(value.message, knownSecrets),
    };
    if (typeof value.stack === 'string') {
      out.stack = redactConnectorText(value.stack, knownSecrets);
    }
    return out as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactConnectorDiagnostics(item, knownSecrets, seen),
    ) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase().replace(/[-_]/g, '');
    if (
      (SENSITIVE_KEYS.has(key.toLowerCase()) || SENSITIVE_KEYS.has(normalizedKey)) &&
      typeof entry === 'string' &&
      entry.length > 0 &&
      entry !== REDACTED_CONNECTOR_SECRET
    ) {
      out[key] = REDACTED_CONNECTOR_SECRET;
    } else {
      out[key] = redactConnectorDiagnostics(entry, knownSecrets, seen);
    }
  }
  return out as T;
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

function isLiteralLoopbackFixtureHost(hostname: string, rawAuthority: string): boolean {
  const norm = hostname.toLowerCase();
  if (norm !== '127.0.0.1' && norm !== '[::1]') return false;
  const authHost = rawAuthority.startsWith('[')
    ? rawAuthority.slice(0, rawAuthority.indexOf(']') + 1).toLowerCase()
    : (rawAuthority.split(':')[0] ?? '').toLowerCase();
  return authHost === '127.0.0.1' || authHost === '[::1]';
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

function matchesPathPrefix(pathname: string, allowedPrefixes: readonly string[]): boolean {
  if (allowedPrefixes.length === 0) return false;
  for (const rawPrefix of allowedPrefixes) {
    const trimmed = rawPrefix.trim();
    if (trimmed.length === 0 || trimmed.includes('*')) continue;
    if (trimmed === '/') return true;
    const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    const clean = withLead.endsWith('/') ? withLead.slice(0, -1) : withLead;
    if (pathname === clean || pathname.startsWith(`${clean}/`)) return true;
  }
  return false;
}

export function evaluateConnectorEndpoint(
  rawUrl: string,
  options: {
    readonly connectorId: string;
    readonly allowedHosts: readonly string[];
    readonly allowedPathPrefixes: readonly string[];
    readonly allowLoopbackFixture?: boolean;
    readonly knownSecrets?: readonly string[];
  },
): ConnectorUrlDecision {
  const redact = (msg: string) => redactConnectorText(msg, options.knownSecrets ?? []);
  if (isRemovedJoyConnector(options.connectorId)) {
    return {
      allowed: false,
      code: 'connector/joy-server-forbidden',
      reason: `Connector '${options.connectorId}' is removed (EXT-02); JOY-owned accounts/servers are forbidden.`,
    };
  }
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (trimmed.length === 0 || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
    return {
      allowed: false,
      code: 'connector/host-denied',
      reason: 'Malformed or empty connector URL.',
    };
  }
  const rawAuthority = extractRawAuthority(trimmed);
  if (rawAuthority === undefined) {
    return {
      allowed: false,
      code: 'connector/host-denied',
      reason: 'Connector URL missing scheme/host.',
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
      reason: `JOY-owned host "${parsed.hostname}" is removed and forbidden.`,
    };
  }
  const isLoopbackFixture =
    options.allowLoopbackFixture === true &&
    isLiteralLoopbackFixtureHost(parsed.hostname, rawAuthority);
  if (!isLoopbackFixture) {
    if (isPrivateOrInternalConnectorHost(parsed.hostname)) {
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
  const unsafePath =
    rawPath.includes('\\') ||
    rawPath.includes('\0') ||
    /%2e|%5c|%00/i.test(rawPath) ||
    rawPath.split('/').some((seg) => seg === '..' || seg === '.');
  if (unsafePath || !matchesPathPrefix(parsed.pathname, options.allowedPathPrefixes)) {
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
  if (isRemovedJoyConnector(policy.connectorId)) {
    throw new ConnectorConsentError(
      'connector/joy-server-forbidden',
      `Connector '${policy.connectorId}' is removed (EXT-02); JOY accounts/servers are forbidden.`,
      policy.connectorId,
    );
  }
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

  const redact = (text: string): string => redactConnectorText(text, [...knownSecrets]);
  const redactObject = <T>(value: T): T => redactConnectorDiagnostics(value, [...knownSecrets]);

  const registerHeaderSecrets = (headers?: Readonly<Record<string, string>>): void => {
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

  const assertAuthorized = (rawUrl: string, requiredScope: string) => {
    assertScope(requiredScope);
    const decision = evaluateUrl(rawUrl);
    if (!decision.allowed) {
      throw new ConnectorConsentError(
        decision.code ?? 'connector/host-denied',
        redact(decision.reason ?? 'Connector endpoint denied.'),
        policy.connectorId,
      );
    }
    return decision as {
      readonly allowed: true;
      readonly normalizedUrl: string;
      readonly origin: string;
      readonly host: string;
      readonly hostname: string;
      readonly pathname: string;
      readonly isLoopbackFixture: boolean;
    };
  };

  const revokeConnectorConsent = (reason?: string): void => {
    revoked = true;
    revokedAt ??= new Date().toISOString();
    revocationReason =
      reason !== undefined && reason.trim().length > 0
        ? redact(reason.trim())
        : `Connector "${policy.connectorId}" consent revoked by owner.`;
    const err = new ConnectorConsentError(
      'connector/consent-revoked',
      revocationReason,
      policy.connectorId,
    );
    for (const controller of [...activeControllers]) {
      controller.abort(err);
    }
    activeControllers.clear();
    policy.onRevokeSecret?.();
  };

  const executeFetch = async (request: ConnectorFetchRequest): Promise<ConnectorFetchResponse> => {
    registerHeaderSecrets(request.headers);
    const initialDecision = assertAuthorized(request.url, request.requiredScope);
    const fetchFn = policy.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new ConnectorConsentError(
        'connector/network-error',
        'Fetch transport is unavailable.',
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
          'Connector request cancelled before dispatch.',
          policy.connectorId,
        );
      }
      attempts += 1;
      const controller = new AbortController();
      activeControllers.add(controller);
      const onCallerAbort = () =>
        controller.abort(request.signal?.reason ?? new Error('Caller aborted'));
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
          const outHeaders: Record<string, string> = { ...(request.headers ?? {}) };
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
                'Redirect response missing Location header.',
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
                'Malformed redirect Location URL.',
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
                redact(`Refused cross-host or scheme-changing redirect to ${targetUrl.origin}.`),
                policy.connectorId,
                res.status,
              );
            }
            redirectCount += 1;
            if (redirectCount > 2) {
              throw new ConnectorConsentError(
                'connector/redirect-denied',
                'Too many redirects.',
                policy.connectorId,
                res.status,
              );
            }
            const nextDecision = evaluateUrl(targetUrl.toString());
            if (
              !nextDecision.allowed ||
              nextDecision.normalizedUrl === undefined ||
              nextDecision.host === undefined
            ) {
              throw new ConnectorConsentError(
                'connector/redirect-denied',
                redact(`Redirect destination denied: ${nextDecision.reason ?? 'invalid'}`),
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
            break;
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
            redact(revocationReason ?? `Connector "${policy.connectorId}" consent revoked.`),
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
          if (reason instanceof ConnectorConsentError) throw reason;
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
