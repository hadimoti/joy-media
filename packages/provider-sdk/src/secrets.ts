import type { SecretHandle, SecretStore } from './types.js';

export const REDACTED_SECRET_MARKER = '***REDACTED***';

export interface KeychainBackend {
  readonly backendName: string;
  isAvailable(): boolean | Promise<boolean>;
  protect(plainText: string): Promise<string> | string;
  unprotect(cipherText: string): Promise<string> | string;
  writeCiphertext(handleId: string, cipherText: string): Promise<void> | void;
  readCiphertext(handleId: string): Promise<string | null | undefined> | string | null | undefined;
  deleteCiphertext(handleId: string): Promise<void> | void;
}

export interface EncryptedSecretStore extends SecretStore {
  readonly backendName: string;
  isRevoked(handleId: string): boolean;
  purgeRedactionCache(): void;
}

export interface NodeAes256GcmStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface NodeAes256GcmKeychainOptions {
  readonly masterKey: Uint8Array | (() => Uint8Array | null | undefined);
  readonly storage?: NodeAes256GcmStorage;
  readonly storageKey?: string;
  readonly backendName?: string;
}

interface NodeCryptoModule {
  randomBytes(size: number): Uint8Array;
  createCipheriv(
    algorithm: 'aes-256-gcm',
    key: Uint8Array,
    iv: Uint8Array,
  ): {
    update(data: Uint8Array): Uint8Array;
    final(): Uint8Array;
    getAuthTag(): Uint8Array;
  };
  createDecipheriv(
    algorithm: 'aes-256-gcm',
    key: Uint8Array,
    iv: Uint8Array,
  ): {
    setAuthTag(tag: Uint8Array): void;
    update(data: Uint8Array): Uint8Array;
    final(): Uint8Array;
  };
}

const storeSecretReaders = new WeakMap<SecretStore, () => Iterable<string>>();

function getNodeCrypto(): NodeCryptoModule | undefined {
  const proc = (
    globalThis as {
      readonly process?: { readonly getBuiltinModule?: (name: string) => unknown };
    }
  ).process;
  const loaded = proc?.getBuiltinModule?.('node:crypto');
  if (
    typeof loaded === 'object' &&
    loaded !== null &&
    typeof (loaded as NodeCryptoModule).randomBytes === 'function' &&
    typeof (loaded as NodeCryptoModule).createCipheriv === 'function' &&
    typeof (loaded as NodeCryptoModule).createDecipheriv === 'function'
  ) {
    return loaded as NodeCryptoModule;
  }
  return undefined;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
  if (encoded.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    throw new Error('Malformed base64 ciphertext segment.');
  }
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(encoded, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  const out = new Uint8Array(first.byteLength + second.byteLength);
  out.set(first, 0);
  out.set(second, first.byteLength);
  return out;
}

/**
 * Node `node:crypto` AES-256-GCM KeychainBackend using a 96-bit CSPRNG IV and
 * 128-bit GCM authentication tag. Fails closed whenever Node crypto or a
 * 256-bit (32-byte) key is unavailable, or when ciphertext is tampered.
 */
export function createNodeAes256GcmKeychainBackend(
  options: NodeAes256GcmKeychainOptions,
): KeychainBackend {
  const backendName = options.backendName ?? 'node-aes256gcm-keychain';
  const storageKey = options.storageKey ?? 'joy-media.aes256gcm-secrets.v1';
  const memoryMap = new Map<string, string>();
  const utf8Encoder = new TextEncoder();
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

  const resolveKey = (): Uint8Array | undefined => {
    const candidate =
      typeof options.masterKey === 'function' ? options.masterKey() : options.masterKey;
    if (!(candidate instanceof Uint8Array) || candidate.byteLength !== 32) {
      return undefined;
    }
    return candidate;
  };

  const readPersistedMap = (): Record<string, string> => {
    if (options.storage === undefined) {
      return Object.fromEntries(memoryMap.entries());
    }
    const raw = options.storage.getItem(storageKey);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Corrupted AES-256-GCM ciphertext vault.');
    }
    const entries: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val !== 'string') {
        throw new Error('Corrupted AES-256-GCM ciphertext entry.');
      }
      entries[key] = val;
    }
    return entries;
  };

  const writePersistedMap = (entries: Record<string, string>): void => {
    if (options.storage === undefined) {
      memoryMap.clear();
      for (const [k, v] of Object.entries(entries)) memoryMap.set(k, v);
      return;
    }
    options.storage.setItem(storageKey, JSON.stringify(entries));
  };

  return {
    backendName,

    isAvailable(): boolean {
      return getNodeCrypto() !== undefined && resolveKey() !== undefined;
    },

    protect(plainText: string): string {
      const nodeCrypto = getNodeCrypto();
      const key = resolveKey();
      if (nodeCrypto === undefined || key === undefined) {
        throw new Error(`Keychain backend '${backendName}' is unavailable.`);
      }
      const iv = nodeCrypto.randomBytes(12);
      if (iv.byteLength !== 12) {
        throw new Error('AES-256-GCM requires a 96-bit IV.');
      }
      const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
      const part1 = cipher.update(utf8Encoder.encode(plainText));
      const part2 = cipher.final();
      const authTag = cipher.getAuthTag();
      if (authTag.byteLength !== 16) {
        throw new Error('AES-256-GCM requires a 128-bit authentication tag.');
      }
      const encrypted = concatBytes(part1, part2);
      return `aes256gcm:v1:${bytesToBase64(iv)}:${bytesToBase64(authTag)}:${bytesToBase64(encrypted)}`;
    },

    unprotect(cipherText: string): string {
      const nodeCrypto = getNodeCrypto();
      const key = resolveKey();
      if (nodeCrypto === undefined || key === undefined) {
        throw new Error(`Keychain backend '${backendName}' is unavailable.`);
      }
      const parts = cipherText.split(':');
      if (parts.length !== 5 || parts[0] !== 'aes256gcm' || parts[1] !== 'v1') {
        throw new Error('Invalid AES-256-GCM ciphertext envelope.');
      }
      const iv = base64ToBytes(parts[2]!);
      const authTag = base64ToBytes(parts[3]!);
      const encrypted = base64ToBytes(parts[4]!);
      if (iv.byteLength !== 12 || authTag.byteLength !== 16) {
        throw new Error('Invalid AES-256-GCM IV or authentication tag length.');
      }
      const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const plainBytes = concatBytes(decipher.update(encrypted), decipher.final());
      return utf8Decoder.decode(plainBytes);
    },

    writeCiphertext(handleId: string, cipherText: string): void {
      const next = readPersistedMap();
      next[handleId] = cipherText;
      writePersistedMap(next);
    },

    readCiphertext(handleId: string): string | null {
      const current = readPersistedMap();
      return current[handleId] ?? null;
    },

    deleteCiphertext(handleId: string): void {
      const next = readPersistedMap();
      delete next[handleId];
      writePersistedMap(next);
    },
  };
}

/**
 * Convenience helper creating an `EncryptedSecretStore` backed by Node
 * `node:crypto` AES-256-GCM authenticated encryption.
 */
export function createNodeAes256GcmSecretStore(
  options: NodeAes256GcmKeychainOptions,
): EncryptedSecretStore {
  return createEncryptedSecretStore(createNodeAes256GcmKeychainBackend(options));
}

export function createSecretHandle(
  providerId: string,
  fieldName: string,
  handleId = `sec_${providerId}_${fieldName}_${Date.now()}`,
): SecretHandle {
  return Object.freeze({ handleId, providerId, fieldName });
}

export function createMemorySecretStore(): SecretStore {
  const secrets = new Map<string, string>();
  const knownSecrets = new Set<string>();

  const store: SecretStore = {
    async set(handleId: string, value: string): Promise<void> {
      secrets.set(handleId, value);
      if (value.length > 0) knownSecrets.add(value);
    },

    async get(handleId: string): Promise<string | null> {
      const value = secrets.get(handleId) ?? null;
      if (value !== null && value.length > 0) knownSecrets.add(value);
      return value;
    },

    async delete(handleId: string): Promise<void> {
      secrets.delete(handleId);
    },

    redact(logLine: string, _providerId: string): string {
      return redactSecretValues(logLine, knownSecrets);
    },
  };
  storeSecretReaders.set(store, () => knownSecrets);
  return store;
}

/**
 * OS-keychain-backed / encrypted secret store adapter. Fails closed if the
 * underlying OS protection layer is unavailable, tracks revoked handles, and
 * keeps previously exposed plaintext values in a volatile-only redaction set
 * so diagnostics emitted before or after deletion never leak raw credentials.
 */
export function createEncryptedSecretStore(backend: KeychainBackend): EncryptedSecretStore {
  const knownSecrets = new Set<string>();
  const revokedHandles = new Set<string>();

  const ensureAvailable = async (operation: string): Promise<void> => {
    const available = await backend.isAvailable();
    if (!available) {
      throw new Error(
        `Keychain backend '${backend.backendName}' is unavailable; refusing plaintext secret ${operation}.`,
      );
    }
  };

  const store: EncryptedSecretStore = {
    backendName: backend.backendName,

    async set(handleId: string, value: string): Promise<void> {
      await ensureAvailable('storage');
      const ciphertext = await backend.protect(value);
      await backend.writeCiphertext(handleId, ciphertext);
      revokedHandles.delete(handleId);
      if (value.length > 0) knownSecrets.add(value);
    },

    async get(handleId: string): Promise<string | null> {
      await ensureAvailable('read');
      if (revokedHandles.has(handleId)) return null;
      const ciphertext = await backend.readCiphertext(handleId);
      if (ciphertext === null || ciphertext === undefined) return null;
      const value = await backend.unprotect(ciphertext);
      if (value.length > 0) knownSecrets.add(value);
      return value;
    },

    async delete(handleId: string): Promise<void> {
      await ensureAvailable('deletion');
      revokedHandles.add(handleId);
      await backend.deleteCiphertext(handleId);
    },

    isRevoked(handleId: string): boolean {
      return revokedHandles.has(handleId);
    },

    purgeRedactionCache(): void {
      knownSecrets.clear();
    },

    redact(logLine: string, _providerId: string): string {
      return redactSecretValues(logLine, knownSecrets);
    },
  };
  storeSecretReaders.set(store, () => knownSecrets);
  return store;
}

const TOKEN_PREFIX_PATTERN =
  /\b(?:sk-(?:proj|ant|or|cp|live|test)?-?[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|oauth_[A-Za-z0-9_-]{12,})\b/g;
const AUTH_SCHEME_PATTERN =
  /\b(?:(Bearer|Basic|ApiKey)\s+(?:"[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9._~+/=-]{4,}=*)|(Token)\s+(?:"[^"\r\n]+"|'[^'\r\n]+'|(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=_-])[A-Za-z0-9._~+/=-]{4,}=*|[A-Za-z0-9]{10,}))/gi;
const BASIC_AUTH_URL_PATTERN = /\b(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi;
const QUERY_PARAM_SECRET_PATTERN =
  /([?&](?:api_key|api-key|apikey|x-api-key|x_api_key|x-auth-token|x_auth_token|key|token|access_token|refresh_token|id_token|client_secret|secret)=)([^&#\s]+)/gi;
const KEY_VALUE_ASSIGNMENT_PATTERN =
  /((?:"?(?:x[-_]?api[-_]?key|api[-_]?key|api[-_]?secret|x[-_]?auth[-_]?token|proxy[-_]?authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|authorization|bearer[-_]?token|private[-_]?key|set[-_]?cookie|cookie|secret|password)"?\s*[:=]\s*)(?:(?:Bearer|Basic|Token|ApiKey)\s+)?)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,}\]]+))/gi;
const CLI_FLAG_PATTERN =
  /^(-H|--(?:header|api[-_]?key|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|proxy[-_]?authorization|private[-_]?key|cookie|set[-_]?cookie|token|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|bearer|auth(?:orization)?)|-(?:api[-_]?key|token|secret|auth))(?:=(.+))?$/i;
const HEADER_NAME_PATTERN =
  /^(authorization|proxy-authorization|x-api-key|x-auth-token|api-key|cookie|set-cookie)\s*:\s*(.*)$/i;

const STRICT_HANDLE_REGEX = /^sec[-_][a-zA-Z0-9_-]{4,64}$/;
const EXPLICIT_HANDLE_KEYS = new Set(['handleid', 'secrethandle', 'secrethandleid']);

const SENSITIVE_OBJECT_KEYS = new Set([
  'apikey',
  'api-key',
  'api_key',
  'x-api-key',
  'x_api_key',
  'xapikey',
  'x-auth-token',
  'x_auth_token',
  'xauthtoken',
  'proxy-authorization',
  'proxy_authorization',
  'proxyauthorization',
  'private-key',
  'private_key',
  'privatekey',
  'cookie',
  'set-cookie',
  'set_cookie',
  'setcookie',
  'apisecret',
  'api_secret',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'idtoken',
  'id_token',
  'clientsecret',
  'client_secret',
  'authorization',
  'bearertoken',
  'bearer_token',
  'secret',
  'token',
  'password',
]);

function isSensitiveObjectKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_OBJECT_KEYS.has(lower) || SENSITIVE_OBJECT_KEYS.has(lower.replace(/[-_]/g, ''));
}

function isExplicitHandleValue(key: string, value: string): boolean {
  return EXPLICIT_HANDLE_KEYS.has(key.toLowerCase()) && STRICT_HANDLE_REGEX.test(value);
}

function jsonEscapedInner(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function jsonHtmlEscaped(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replaceAll('+', '\\u002b')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
}

export function expandSecretVariants(knownSecrets: Iterable<string>): readonly string[] {
  const variants = new Set<string>();
  for (const secret of knownSecrets) {
    if (typeof secret !== 'string' || secret.length < 2 || secret.trim().length === 0) continue;
    variants.add(secret);
    try {
      const urlEncoded = encodeURIComponent(secret);
      if (urlEncoded.length >= 2) variants.add(urlEncoded);
    } catch {
      // Ignore malformed surrogate sequences safely.
    }
    const jsonEscaped = jsonEscapedInner(secret);
    if (jsonEscaped.length >= 2) variants.add(jsonEscaped);
    const jsonSlashEscaped = jsonEscaped.replaceAll('/', '\\/');
    if (jsonSlashEscaped.length >= 2) variants.add(jsonSlashEscaped);
    const htmlEscaped = jsonHtmlEscaped(secret);
    if (htmlEscaped.length >= 2) variants.add(htmlEscaped);
    const htmlEqEscaped = htmlEscaped.replaceAll('=', '\\u003d');
    if (htmlEqEscaped.length >= 2) variants.add(htmlEqEscaped);
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

interface TextInterval {
  readonly start: number;
  readonly end: number;
}

function findVariantIntervals(text: string, variants: readonly string[]): TextInterval[] {
  const intervals: TextInterval[] = [];
  for (const variant of variants) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(variant, from);
      if (idx === -1) break;
      intervals.push({ start: idx, end: idx + variant.length });
      from = idx + 1;
    }
  }
  return intervals;
}

function inferStoreRedactedIntervals(piece: string, store: SecretStore): TextInterval[] {
  const redacted = store.redact(piece, '*');
  if (redacted === piece) return [];
  const parts = redacted.split(REDACTED_SECRET_MARKER);
  if (parts.length < 2) {
    return [{ start: 0, end: piece.length }];
  }
  const intervals: TextInterval[] = [];
  let pos = 0;
  const firstPart = parts[0]!;
  if (firstPart.length > 0 && piece.startsWith(firstPart)) {
    pos = firstPart.length;
  } else if (firstPart.length > 0) {
    return [{ start: 0, end: piece.length }];
  }
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    let nextIdx: number;
    if (i === parts.length - 1) {
      if (part.length === 0) {
        nextIdx = piece.length;
      } else if (piece.endsWith(part) && piece.length - part.length >= pos) {
        nextIdx = piece.length - part.length;
      } else {
        return [{ start: 0, end: piece.length }];
      }
    } else if (part.length === 0) {
      continue;
    } else {
      nextIdx = piece.indexOf(part, pos);
      if (nextIdx === -1) return [{ start: 0, end: piece.length }];
    }
    if (nextIdx > pos) {
      intervals.push({ start: pos, end: nextIdx });
    }
    pos = nextIdx + part.length;
  }
  return intervals;
}

function applyIntervals(text: string, intervals: readonly TextInterval[]): string {
  if (intervals.length === 0) return text;
  const sorted = [...intervals].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: { start: number; end: number }[] = [];
  for (const current of sorted) {
    const last = merged.at(-1);
    if (last === undefined || current.start > last.end) {
      merged.push({ start: current.start, end: current.end });
    } else if (current.end > last.end) {
      last.end = current.end;
    }
  }
  let out = '';
  let cursor = 0;
  for (const span of merged) {
    out += text.slice(cursor, span.start);
    out += REDACTED_SECRET_MARKER;
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Redacts all raw, URL-encoded, and JSON-escaped variants of known secrets
 * longest-first without clobbering existing redaction markers.
 */
export function redactSecretValues(text: string, knownSecrets: Iterable<string>): string {
  const variants = expandSecretVariants(knownSecrets);
  if (variants.length === 0 || text.length === 0) return text;
  const pieces = text.split(REDACTED_SECRET_MARKER);
  return pieces
    .map((piece) =>
      piece.length === 0 ? piece : applyIntervals(piece, findVariantIntervals(piece, variants)),
    )
    .join(REDACTED_SECRET_MARKER);
}

function redactCombinedSecrets(
  text: string,
  knownSecrets: readonly string[],
  store?: SecretStore,
): string {
  if (text.length === 0) return text;
  const reader = store === undefined ? undefined : storeSecretReaders.get(store);
  if (reader !== undefined) {
    return redactSecretValues(text, [...reader(), ...knownSecrets]);
  }
  const extraVariants = expandSecretVariants(knownSecrets);
  if (store === undefined) {
    return redactSecretValues(text, extraVariants);
  }
  const pieces = text.split(REDACTED_SECRET_MARKER);
  return pieces
    .map((piece) => {
      if (piece.length === 0) return piece;
      const intervals = [
        ...findVariantIntervals(piece, extraVariants),
        ...inferStoreRedactedIntervals(piece, store),
      ];
      return applyIntervals(piece, intervals);
    })
    .join(REDACTED_SECRET_MARKER);
}

function matchesKnownSecrets(
  text: string,
  extraVariants: readonly string[],
  store?: SecretStore,
): boolean {
  if (text.length === 0) return false;
  for (const variant of extraVariants) {
    if (text.includes(variant)) return true;
  }
  const reader = store === undefined ? undefined : storeSecretReaders.get(store);
  if (reader !== undefined) {
    for (const variant of expandSecretVariants(reader())) {
      if (text.includes(variant)) return true;
    }
    return false;
  }
  return store !== undefined && store.redact(text, '*') !== text;
}

/**
 * Scrubs both known secret values (raw, URL-encoded, JSON-escaped, sorted longest-first
 * across both store and explicit secrets) and common credential patterns (Bearer/Basic/Token/ApiKey
 * auth schemes, API key prefixes, URL userinfo, query-parameter tokens, and JSON/KV secrets).
 */
export function redactDiagnosticText(
  text: string,
  knownSecrets: readonly string[] = [],
  store?: SecretStore,
): string {
  let result = redactCombinedSecrets(text, knownSecrets, store);
  result = result.replace(BASIC_AUTH_URL_PATTERN, `$1${REDACTED_SECRET_MARKER}@`);
  result = result.replace(QUERY_PARAM_SECRET_PATTERN, `$1${REDACTED_SECRET_MARKER}`);
  result = result.replace(AUTH_SCHEME_PATTERN, (full, scheme1?: string, scheme2?: string) => {
    const scheme = scheme1 ?? scheme2 ?? 'Bearer';
    return full.includes(REDACTED_SECRET_MARKER) ? full : `${scheme} ${REDACTED_SECRET_MARKER}`;
  });
  result = result.replace(
    KEY_VALUE_ASSIGNMENT_PATTERN,
    (
      full,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined,
    ) => {
      if (doubleQuoted !== undefined) {
        return doubleQuoted === REDACTED_SECRET_MARKER
          ? full
          : `${prefix}"${REDACTED_SECRET_MARKER}"`;
      }
      if (singleQuoted !== undefined) {
        return singleQuoted === REDACTED_SECRET_MARKER
          ? full
          : `${prefix}'${REDACTED_SECRET_MARKER}'`;
      }
      if (bare !== undefined) {
        return bare === REDACTED_SECRET_MARKER ? full : `${prefix}${REDACTED_SECRET_MARKER}`;
      }
      return full;
    },
  );
  result = result.replace(TOKEN_PREFIX_PATTERN, REDACTED_SECRET_MARKER);
  return result;
}

/**
 * Recursively redacts strings, nested objects, arrays, and Error instances for safe
 * logs, diagnostics, exports, and GBrain/project payloads.
 */
export function redactDiagnostics<T>(
  value: T,
  store?: SecretStore,
  extraSecrets: readonly string[] = [],
  seen: WeakSet<object> = new WeakSet<object>(),
): T {
  if (typeof value === 'string') {
    return redactDiagnosticText(value, extraSecrets, store) as unknown as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(value);
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactDiagnosticText(value.message, extraSecrets, store),
    };
    if (typeof value.stack === 'string') {
      out.stack = redactDiagnosticText(value.stack, extraSecrets, store);
    }
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactKeyValue(k, v, store, extraSecrets, seen);
    }
    return out as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDiagnostics(item, store, extraSecrets, seen)) as unknown as T;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = redactKeyValue(key, entry, store, extraSecrets, seen);
  }
  return result as unknown as T;
}

function redactKeyValue(
  key: string,
  value: unknown,
  store: SecretStore | undefined,
  extraSecrets: readonly string[],
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string' && isExplicitHandleValue(key, value)) {
    const variants = expandSecretVariants(extraSecrets);
    if (!matchesKnownSecrets(value, variants, store)) {
      return value;
    }
  }
  if (
    isSensitiveObjectKey(key) &&
    typeof value === 'string' &&
    value.length > 0 &&
    value !== REDACTED_SECRET_MARKER
  ) {
    return REDACTED_SECRET_MARKER;
  }
  return redactDiagnostics(value, store, extraSecrets, seen);
}

function scrubHeaderValue(
  rawHeader: string,
  store: SecretStore | undefined,
  extraSecrets: readonly string[],
): string {
  const match = HEADER_NAME_PATTERN.exec(rawHeader.trim());
  if (match) {
    const headerName = match[1]!;
    return `${headerName}: ${REDACTED_SECRET_MARKER}`;
  }
  return redactDiagnosticText(rawHeader, extraSecrets, store);
}

/** Scrubs sensitive flags, headers, and inline secrets from subprocess argument arrays. */
export function scrubProcessArgs(
  args: readonly string[],
  store?: SecretStore,
  extraSecrets: readonly string[] = [],
): readonly string[] {
  const scrubbed: string[] = [];
  let nextMode: 'none' | 'secret' | 'header' = 'none';
  for (const arg of args) {
    if (nextMode === 'secret') {
      scrubbed.push(REDACTED_SECRET_MARKER);
      nextMode = 'none';
      continue;
    }
    if (nextMode === 'header') {
      scrubbed.push(scrubHeaderValue(arg, store, extraSecrets));
      nextMode = 'none';
      continue;
    }
    const match = CLI_FLAG_PATTERN.exec(arg);
    if (match) {
      const flag = match[1]!;
      const inlineVal = match[2];
      const isHeaderFlag = flag === '-H' || flag.toLowerCase() === '--header';
      if (inlineVal !== undefined) {
        scrubbed.push(
          isHeaderFlag
            ? `${flag}=${scrubHeaderValue(inlineVal, store, extraSecrets)}`
            : `${flag}=${REDACTED_SECRET_MARKER}`,
        );
      } else {
        scrubbed.push(flag);
        nextMode = isHeaderFlag ? 'header' : 'secret';
      }
      continue;
    }
    scrubbed.push(redactDiagnosticText(arg, extraSecrets, store));
  }
  return scrubbed;
}

/**
 * Inspects any candidate project, export, log, or checkpoint payload for leaked
 * credentials. Returns descriptive findings without returning any raw secret.
 */
export function findLeakedCredentials(
  payload: unknown,
  store?: SecretStore,
  extraSecrets: readonly string[] = [],
): readonly string[] {
  const findings: string[] = [];
  const seen = new WeakSet<object>();
  const extraVariants = expandSecretVariants(extraSecrets);

  const scanText = (text: string, path: string): void => {
    if (matchesKnownSecrets(text, extraVariants, store)) {
      findings.push(`${path}: matched stored or explicit secret material`);
    }
    for (const match of text.matchAll(AUTH_SCHEME_PATTERN)) {
      if (!match[0].includes(REDACTED_SECRET_MARKER)) {
        findings.push(`${path}: matched authorization scheme token`);
        break;
      }
    }
    for (const match of text.matchAll(BASIC_AUTH_URL_PATTERN)) {
      if (match[2] !== REDACTED_SECRET_MARKER) {
        findings.push(`${path}: matched basic-auth URL`);
        break;
      }
    }
    for (const match of text.matchAll(QUERY_PARAM_SECRET_PATTERN)) {
      if (match[2] !== REDACTED_SECRET_MARKER) {
        findings.push(`${path}: matched query-param token`);
        break;
      }
    }
    if (TOKEN_PREFIX_PATTERN.test(text)) findings.push(`${path}: matched provider key prefix`);
    TOKEN_PREFIX_PATTERN.lastIndex = 0;
    for (const kvMatch of text.matchAll(KEY_VALUE_ASSIGNMENT_PATTERN)) {
      const assigned = kvMatch[2] ?? kvMatch[3] ?? kvMatch[4] ?? '';
      if (assigned.length > 0 && assigned !== REDACTED_SECRET_MARKER) {
        findings.push(`${path}: matched key-value credential assignment`);
        break;
      }
    }
  };

  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      scanText(node, path);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`);
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const childPath = `${path}.${key}`;
      if (typeof value === 'string' && isExplicitHandleValue(key, value)) {
        if (matchesKnownSecrets(value, extraVariants, store) || TOKEN_PREFIX_PATTERN.test(value)) {
          TOKEN_PREFIX_PATTERN.lastIndex = 0;
          findings.push(`${childPath}: handle field leaked credential material`);
        }
        TOKEN_PREFIX_PATTERN.lastIndex = 0;
        continue;
      }
      if (
        isSensitiveObjectKey(key) &&
        typeof value === 'string' &&
        value.length > 0 &&
        value !== REDACTED_SECRET_MARKER
      ) {
        findings.push(`${childPath}: sensitive field carries non-redacted value`);
      }
      walk(value, childPath);
    }
  };

  walk(payload, '$');
  return findings;
}

export type CredentialKind = 'api-key' | 'oauth' | 'cli-session' | 'local';
export type CredentialStatus = 'active' | 'expired' | 'logged-out' | 'deleted';

export interface StoredConnectionCredentialMeta {
  readonly connectionId: string;
  readonly providerId: string;
  readonly handleId: string;
  readonly kind: CredentialKind;
  readonly status: CredentialStatus;
  readonly sessionEpoch: number;
  readonly expiresAtMs?: number;
  readonly revokedAt?: string;
  readonly updatedAt: string;
}

export interface ConnectionCredentialStateStore {
  readAll(): readonly StoredConnectionCredentialMeta[];
  writeAll(records: readonly StoredConnectionCredentialMeta[]): void;
}

export function createMemoryCredentialStateStore(): ConnectionCredentialStateStore {
  let records: StoredConnectionCredentialMeta[] = [];
  return {
    readAll: () => records,
    writeAll: (next) => {
      records = next.map((item) => Object.freeze({ ...item }));
    },
  };
}

export function createStorageCredentialStateStore(
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void },
  storageKey = 'joy-media.connection-credentials.v1',
): ConnectionCredentialStateStore {
  const parseStoredRecords = (raw: string): StoredConnectionCredentialMeta[] => {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Credential state storage is not an array; refusing destructive reset.');
    }
    const valid: StoredConnectionCredentialMeta[] = [];
    for (const item of parsed) {
      if (!isStoredCredentialMeta(item)) {
        throw new Error(
          'Credential state storage contains an invalid record; refusing destructive reset.',
        );
      }
      valid.push(item);
    }
    return valid;
  };

  return {
    readAll(): readonly StoredConnectionCredentialMeta[] {
      const raw = storage.getItem(storageKey);
      if (raw === null) return [];
      try {
        return parseStoredRecords(raw);
      } catch (error) {
        throw new Error(
          `Corrupted credential state storage at '${storageKey}'; failing closed to preserve revocation state (${
            error instanceof Error ? error.message : 'parse error'
          }).`,
        );
      }
    },
    writeAll(records: readonly StoredConnectionCredentialMeta[]): void {
      // Never wipe existing corrupted storage tombstones on write without successful read validation.
      const existingRaw = storage.getItem(storageKey);
      if (existingRaw !== null) {
        parseStoredRecords(existingRaw);
      }
      // Metadata only — fail closed if any record is malformed or accidentally holds secret material.
      const sanitized = records.map((item) => {
        const record: StoredConnectionCredentialMeta = Object.freeze({
          connectionId: item.connectionId,
          providerId: item.providerId,
          handleId: item.handleId,
          kind: item.kind,
          status: item.status,
          sessionEpoch: item.sessionEpoch,
          ...(item.expiresAtMs === undefined ? {} : { expiresAtMs: item.expiresAtMs }),
          ...(item.revokedAt === undefined ? {} : { revokedAt: item.revokedAt }),
          updatedAt: item.updatedAt,
        });
        if (!isStoredCredentialMeta(record)) {
          throw new Error('Refusing to persist invalid credential metadata record.');
        }
        return record;
      });
      if (findLeakedCredentials(sanitized).length > 0) {
        throw new Error('Refusing to persist credential state containing secret material.');
      }
      storage.setItem(storageKey, JSON.stringify(sanitized));
    },
  };
}

function isStoredCredentialMeta(value: unknown): value is StoredConnectionCredentialMeta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Partial<StoredConnectionCredentialMeta>;
  return (
    typeof r.connectionId === 'string' &&
    r.connectionId.length > 0 &&
    typeof r.providerId === 'string' &&
    r.providerId.length > 0 &&
    typeof r.handleId === 'string' &&
    r.handleId.length > 0 &&
    (r.kind === 'api-key' ||
      r.kind === 'oauth' ||
      r.kind === 'cli-session' ||
      r.kind === 'local') &&
    (r.status === 'active' ||
      r.status === 'expired' ||
      r.status === 'logged-out' ||
      r.status === 'deleted') &&
    typeof r.sessionEpoch === 'number' &&
    Number.isSafeInteger(r.sessionEpoch) &&
    r.sessionEpoch >= 1 &&
    (r.expiresAtMs === undefined ||
      (typeof r.expiresAtMs === 'number' &&
        Number.isFinite(r.expiresAtMs) &&
        r.expiresAtMs >= 0)) &&
    (r.revokedAt === undefined || (typeof r.revokedAt === 'string' && r.revokedAt.length > 0)) &&
    typeof r.updatedAt === 'string' &&
    r.updatedAt.length > 0
  );
}

export type AcquireCredentialResult =
  | {
      readonly ok: true;
      readonly secret: string;
      readonly meta: StoredConnectionCredentialMeta;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'CREDENTIAL_NOT_FOUND'
        | 'SESSION_REVOKED'
        | 'CREDENTIAL_DELETED'
        | 'TOKEN_EXPIRED'
        | 'CREDENTIAL_UNAVAILABLE';
      readonly message: string;
      readonly meta?: StoredConnectionCredentialMeta;
    };

export interface LogoutConnectionResult {
  readonly connectionId: string;
  readonly loggedOut: boolean;
  readonly remoteRevoked: boolean;
  readonly remoteRevocationError?: string;
  readonly meta?: StoredConnectionCredentialMeta;
}

export interface DeleteCredentialResult {
  readonly connectionId: string;
  readonly deleted: boolean;
  readonly handleId?: string;
  readonly meta?: StoredConnectionCredentialMeta;
}

export interface ConnectionCredentialManager {
  registerCredential(input: {
    readonly connectionId: string;
    readonly providerId: string;
    readonly kind: CredentialKind;
    readonly secretValue: string;
    readonly handleId?: string;
    readonly expiresAtMs?: number;
  }): Promise<StoredConnectionCredentialMeta>;
  getMetadata(connectionId: string): StoredConnectionCredentialMeta | undefined;
  acquireCredential(connectionId: string): Promise<AcquireCredentialResult>;
  logoutConnection(
    connectionId: string,
    options?: { readonly revokeRemote?: (secret: string | null) => Promise<void> },
  ): Promise<LogoutConnectionResult>;
  deleteConnectionCredentials(connectionId: string): Promise<DeleteCredentialResult>;
}

/**
 * Coordinates SecretStore encryption/deletion with persisted non-secret
 * lifecycle metadata (`active`, `expired`, `logged-out`, `deleted`). Reading
 * directly from `stateStore` on every acquire ensures a freshly restarted
 * process or secondary manager instance cannot reuse an expired, logged-out,
 * or deleted session token.
 */
export function createConnectionCredentialManager(deps: {
  readonly secretStore: SecretStore;
  readonly stateStore: ConnectionCredentialStateStore;
  readonly now?: () => number;
}): ConnectionCredentialManager {
  const nowMs = deps.now ?? Date.now;

  const upsert = (next: StoredConnectionCredentialMeta): void => {
    const remaining = deps.stateStore
      .readAll()
      .filter((item) => item.connectionId !== next.connectionId);
    deps.stateStore.writeAll([next, ...remaining]);
  };

  return {
    async registerCredential(input) {
      if (
        input.expiresAtMs !== undefined &&
        (!Number.isFinite(input.expiresAtMs) || input.expiresAtMs < 0)
      ) {
        throw new RangeError('expiresAtMs must be a non-negative finite number.');
      }
      const existing = deps.stateStore
        .readAll()
        .find((item) => item.connectionId === input.connectionId);
      const handleId =
        input.handleId ?? existing?.handleId ?? `sec_${input.providerId}_${input.connectionId}`;
      await deps.secretStore.set(handleId, input.secretValue);
      const next: StoredConnectionCredentialMeta = Object.freeze({
        connectionId: input.connectionId,
        providerId: input.providerId,
        handleId,
        kind: input.kind,
        status: 'active',
        sessionEpoch: (existing?.sessionEpoch ?? 0) + 1,
        ...(input.expiresAtMs === undefined ? {} : { expiresAtMs: input.expiresAtMs }),
        updatedAt: new Date(nowMs()).toISOString(),
      });
      upsert(next);
      return next;
    },

    getMetadata(connectionId) {
      return deps.stateStore.readAll().find((item) => item.connectionId === connectionId);
    },

    async acquireCredential(connectionId) {
      let allMeta: readonly StoredConnectionCredentialMeta[];
      try {
        allMeta = deps.stateStore.readAll();
      } catch {
        return {
          ok: false,
          code: 'CREDENTIAL_UNAVAILABLE',
          message: 'Stored credential state is corrupted; re-authentication required.',
        };
      }
      const meta = allMeta.find((item) => item.connectionId === connectionId);
      if (meta === undefined) {
        return {
          ok: false,
          code: 'CREDENTIAL_NOT_FOUND',
          message: 'No credential is configured for this connection.',
        };
      }
      if (meta.status === 'logged-out') {
        return {
          ok: false,
          code: 'SESSION_REVOKED',
          message: 'Session was logged out and revoked. Sign in again to reconnect.',
          meta,
        };
      }
      if (meta.status === 'deleted') {
        return {
          ok: false,
          code: 'CREDENTIAL_DELETED',
          message: 'Stored credentials for this connection were deleted.',
          meta,
        };
      }
      if (
        meta.status === 'expired' ||
        (meta.expiresAtMs !== undefined && nowMs() >= meta.expiresAtMs)
      ) {
        const expiredMeta: StoredConnectionCredentialMeta = Object.freeze({
          ...meta,
          status: 'expired',
          updatedAt: new Date(nowMs()).toISOString(),
        });
        upsert(expiredMeta);
        return {
          ok: false,
          code: 'TOKEN_EXPIRED',
          message: 'The saved access token has expired. Sign in again to reconnect.',
          meta: expiredMeta,
        };
      }
      try {
        const secret = await deps.secretStore.get(meta.handleId);
        if (secret === null) {
          return {
            ok: false,
            code: 'CREDENTIAL_UNAVAILABLE',
            message: 'Stored credential could not be retrieved from the secret store.',
            meta,
          };
        }
        return { ok: true, secret, meta };
      } catch {
        return {
          ok: false,
          code: 'CREDENTIAL_UNAVAILABLE',
          message: 'Encrypted credential backend is unavailable or ciphertext failed verification.',
          meta,
        };
      }
    },

    async logoutConnection(connectionId, options) {
      const meta = deps.stateStore.readAll().find((item) => item.connectionId === connectionId);
      if (meta === undefined) {
        return { connectionId, loggedOut: false, remoteRevoked: false };
      }
      const volatileSecret = options?.revokeRemote
        ? await deps.secretStore.get(meta.handleId).catch(() => null)
        : null;
      const timestamp = new Date(nowMs()).toISOString();
      const updated: StoredConnectionCredentialMeta = Object.freeze({
        connectionId: meta.connectionId,
        providerId: meta.providerId,
        handleId: meta.handleId,
        kind: meta.kind,
        status: 'logged-out',
        sessionEpoch: meta.sessionEpoch + 1,
        revokedAt: timestamp,
        updatedAt: timestamp,
      });
      // Invalidate persisted session metadata and secret handle immediately so concurrent
      // callers or newly spawned processes cannot reuse the token during remote revocation.
      upsert(updated);
      await deps.secretStore.delete(meta.handleId);

      let remoteRevoked = false;
      let remoteRevocationError: string | undefined;
      if (options?.revokeRemote) {
        try {
          await options.revokeRemote(volatileSecret);
          remoteRevoked = true;
        } catch (error) {
          remoteRevocationError = redactDiagnosticText(
            error instanceof Error ? error.message : 'Remote revocation failed.',
            volatileSecret ? [volatileSecret] : [],
            deps.secretStore,
          );
        }
      }
      return {
        connectionId,
        loggedOut: true,
        remoteRevoked,
        ...(remoteRevocationError === undefined ? {} : { remoteRevocationError }),
        meta: updated,
      };
    },

    async deleteConnectionCredentials(connectionId) {
      const meta = deps.stateStore.readAll().find((item) => item.connectionId === connectionId);
      if (meta === undefined) {
        return { connectionId, deleted: false };
      }
      await deps.secretStore.delete(meta.handleId);
      const timestamp = new Date(nowMs()).toISOString();
      const updated: StoredConnectionCredentialMeta = Object.freeze({
        connectionId: meta.connectionId,
        providerId: meta.providerId,
        handleId: meta.handleId,
        kind: meta.kind,
        status: 'deleted',
        sessionEpoch: meta.sessionEpoch + 1,
        revokedAt: timestamp,
        updatedAt: timestamp,
      });
      upsert(updated);
      return { connectionId, deleted: true, handleId: meta.handleId, meta: updated };
    },
  };
}

export async function logoutConnection(
  manager: ConnectionCredentialManager,
  connectionId: string,
  options?: { readonly revokeRemote?: (secret: string | null) => Promise<void> },
): Promise<LogoutConnectionResult> {
  return manager.logoutConnection(connectionId, options);
}

export async function deleteConnectionCredentials(
  manager: ConnectionCredentialManager,
  connectionId: string,
): Promise<DeleteCredentialResult> {
  return manager.deleteConnectionCredentials(connectionId);
}
