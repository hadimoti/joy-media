import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ASSET_CATALOG_LOCK_WAIT_MS,
  acquireAssetCatalogLock,
  createAssetCatalogLockToken,
} from './asset-catalog-lock.js';
import { getJoyMediaHome } from './joy-media-home.js';
import {
  STOCK_CREDENTIAL_STORAGE_ERROR,
  STOCK_LIBRARY_STORAGE_ERROR,
  toSafeStockErrorMessage,
} from './stock-errors.js';

export { toSafeStockErrorMessage } from './stock-errors.js';

export const STOCK_PROVIDER_IDS = ['pexels', 'pixabay', 'unsplash', 'coverr'] as const;
export type StockProviderId = (typeof STOCK_PROVIDER_IDS)[number];
export type StockMediaKind = 'image' | 'video';
export type StockSearchKind = 'all' | StockMediaKind;

export interface StockProviderMeta {
  readonly id: StockProviderId;
  readonly label: string;
  readonly supports: readonly StockMediaKind[];
  readonly envVar: string;
  readonly docsUrl: string;
  readonly apiOrigin: string;
}

export const STOCK_PROVIDER_META: Readonly<Record<StockProviderId, StockProviderMeta>> = {
  pexels: {
    id: 'pexels',
    label: 'Pexels',
    supports: ['image', 'video'],
    envVar: 'PEXELS_API_KEY',
    docsUrl: 'https://www.pexels.com/api/',
    apiOrigin: 'https://api.pexels.com',
  },
  pixabay: {
    id: 'pixabay',
    label: 'Pixabay',
    supports: ['image', 'video'],
    envVar: 'PIXABAY_API_KEY',
    docsUrl: 'https://pixabay.com/api/docs/',
    apiOrigin: 'https://pixabay.com',
  },
  unsplash: {
    id: 'unsplash',
    label: 'Unsplash',
    supports: ['image'],
    envVar: 'UNSPLASH_ACCESS_KEY',
    docsUrl: 'https://unsplash.com/developers',
    apiOrigin: 'https://api.unsplash.com',
  },
  coverr: {
    id: 'coverr',
    label: 'Coverr',
    supports: ['video'],
    envVar: 'COVERR_API_KEY',
    docsUrl: 'https://coverr.co/api',
    apiOrigin: 'https://api.coverr.co',
  },
};

export interface StockProviderStatus {
  readonly id: StockProviderId;
  readonly label: string;
  readonly supports: readonly StockMediaKind[];
  readonly configured: boolean;
  readonly source: 'stored' | 'env' | 'none';
  readonly docsUrl: string;
}

/** Public metadata safe to cross IPC, MCP, and model boundaries (zero raw signed media URLs or keys). */
export interface PublicStockAssetItem {
  /** Stable identifier: `<provider>:<kind>:<providerAssetId>` (e.g. `pexels:video:12345`). */
  readonly id: string;
  readonly provider: StockProviderId;
  readonly providerAssetId: string;
  readonly kind: StockMediaKind;
  readonly title: string;
  readonly author: string;
  readonly authorUrl?: string;
  readonly sourceUrl?: string;
  readonly thumbnailToken: string;
  readonly thumbnailFallbackToken?: string;
  readonly previewToken: string;
  readonly width: number;
  readonly height: number;
  readonly durationSec?: number;
  readonly mimeType: string;
  readonly tags: readonly string[];
}

export interface StockAssetItem extends PublicStockAssetItem {
  readonly thumbnailUrl: string;
  readonly thumbnailFallbackUrl?: string;
  readonly previewUrl: string;
  readonly downloadUrl: string;
  readonly downloadAlternates?: readonly {
    readonly link: string;
    readonly width: number;
    readonly height: number;
  }[];
  readonly downloadCallbackUrl?: string;
}

export interface StockProviderError {
  readonly provider: StockProviderId;
  readonly message: string;
}

export interface StockSearchResult {
  readonly query: string;
  readonly kind: StockSearchKind;
  readonly page: number;
  readonly items: readonly StockAssetItem[];
  readonly configuredProviders: readonly StockProviderId[];
  readonly providerErrors: readonly StockProviderError[];
}

export interface StockDownloadResult {
  readonly stockId: string;
  readonly provider: StockProviderId;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly kind: StockMediaKind;
  readonly displayName: string;
  readonly mimeType: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs?: number;
  readonly alreadyInLibrary: boolean;
  readonly attributionTracked?: boolean;
  readonly attribution: {
    readonly provider: StockProviderId;
    readonly author: string;
    readonly authorUrl?: string;
    readonly sourceUrl?: string;
  };
}

export interface StockSecretProtector {
  readonly name: string;
  protect(plain: string): string;
  unprotect(cipher: string): string;
}

export interface StockStoreOptions {
  readonly storePath?: string;
  readonly protector?: StockSecretProtector;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface StockFetchOptions extends StockStoreOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly skipDnsCheck?: boolean;
}

const DEFAULT_SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_PREVIEW_TIMEOUT_MS = 15_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 45_000;
const UNSPLASH_CALLBACK_TIMEOUT_MS = 4_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_CACHED_ITEMS = 400;

interface ProviderMediaHostPolicy {
  readonly exactHosts: readonly string[];
  readonly hostSuffixes: readonly string[];
}

/** Provider-scoped media host allowlists (only provider-owned/official media hosts, no shared multi-tenant storage buckets). */
const PROVIDER_MEDIA_HOST_POLICIES: Readonly<Record<StockProviderId, ProviderMediaHostPolicy>> = {
  pexels: {
    exactHosts: ['images.pexels.com', 'videos.pexels.com', 'player.vimeo.com', 'fpdl.vimeocdn.com'],
    hostSuffixes: ['pexels.com', 'vimeocdn.com'],
  },
  pixabay: {
    exactHosts: ['cdn.pixabay.com', 'pixabay.com', 'i.vimeocdn.com'],
    hostSuffixes: ['pixabay.com'],
  },
  unsplash: {
    exactHosts: ['images.unsplash.com', 'plus.unsplash.com'],
    hostSuffixes: [],
  },
  coverr: {
    exactHosts: ['cdn.coverr.co', 'coverr.co'],
    hostSuffixes: ['coverr.co'],
  },
};

const PROVIDER_PUBLIC_PAGE_HOSTS: Readonly<Record<StockProviderId, readonly string[]>> = {
  pexels: ['www.pexels.com', 'pexels.com'],
  pixabay: ['pixabay.com', 'www.pixabay.com'],
  unsplash: ['unsplash.com', 'www.unsplash.com'],
  coverr: ['coverr.co', 'www.coverr.co'],
};

interface StoredStockFile {
  readonly version: 1;
  readonly protector: string;
  readonly keys: Partial<Record<StockProviderId, string>>;
}

const DPAPI_PREAMBLE = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;";
const DPAPI_PROTECT = `${DPAPI_PREAMBLE} $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $protected=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($protected))`;
const DPAPI_UNPROTECT = `${DPAPI_PREAMBLE} $protected=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $bytes=[Security.Cryptography.ProtectedData]::Unprotect($protected,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($bytes))`;

function runWindowsDpapi(script: string, input: string): string {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const psExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { input, encoding: 'utf8', windowsHide: true, timeout: 20_000 },
  );
  if (result.error !== undefined || result.status !== 0 || result.signal !== null) {
    throw new Error('Windows DPAPI protection failed for stock provider key.');
  }
  const out = result.stdout.trim();
  if (!out) throw new Error('Windows DPAPI returned empty output.');
  return out;
}

export function createDefaultStockProtector(): StockSecretProtector {
  if (process.platform === 'win32') {
    return {
      name: 'dpapi-currentuser',
      protect: (plain) =>
        runWindowsDpapi(DPAPI_PROTECT, Buffer.from(plain, 'utf8').toString('base64')),
      unprotect: (cipher) =>
        Buffer.from(runWindowsDpapi(DPAPI_UNPROTECT, cipher), 'base64').toString('utf8'),
    };
  }
  return {
    name: 'restricted-file',
    protect: (plain) => plain,
    unprotect: (cipher) => cipher,
  };
}

export function isStockProviderId(value: string): value is StockProviderId {
  return (STOCK_PROVIDER_IDS as readonly string[]).includes(value);
}

export function getStockProvidersStorePath(override?: string): string {
  return override ? resolve(override) : join(getJoyMediaHome(), 'stock-providers.json');
}

function scrubSecretText(text: string, secrets: readonly string[]): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret.length >= 4) {
      clean = clean.split(secret).join('[REDACTED]');
    }
  }
  return clean;
}

export function toPublicStockAssetItem(
  item: StockAssetItem,
  secrets: readonly string[] = [],
): PublicStockAssetItem {
  const scrub = (value: string) => scrubSecretText(value, secrets);
  const authorUrl =
    item.authorUrl !== undefined
      ? sanitizePublicAttributionUrl(item.provider, scrub(item.authorUrl))
      : undefined;
  const sourceUrl =
    item.sourceUrl !== undefined
      ? sanitizePublicAttributionUrl(item.provider, scrub(item.sourceUrl))
      : undefined;
  return {
    id: item.id,
    provider: item.provider,
    providerAssetId: item.providerAssetId,
    kind: item.kind,
    title: scrub(item.title),
    author: scrub(item.author),
    ...(authorUrl !== undefined ? { authorUrl } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    thumbnailToken: item.thumbnailToken,
    ...(item.thumbnailFallbackToken !== undefined
      ? { thumbnailFallbackToken: item.thumbnailFallbackToken }
      : {}),
    previewToken: item.previewToken,
    width: item.width,
    height: item.height,
    ...(item.durationSec !== undefined ? { durationSec: item.durationSec } : {}),
    mimeType: item.mimeType,
    tags: item.tags.map(scrub),
  };
}

// Per-path in-memory plaintext cache keyed by mtimeMs so Desktop UI avoids spawning DPAPI repeatedly.
const decryptedStoreCache = new Map<
  string,
  {
    readonly mtimeMs: number;
    readonly protectorName: string;
    readonly keys: Partial<Record<StockProviderId, string>>;
  }
>();

interface SessionPreviewBinding {
  readonly url: string;
  readonly provider: StockProviderId;
  readonly kind: StockMediaKind;
}

const sessionItemCache = new Map<string, StockAssetItem>();
const sessionPreviewTokens = new Map<string, SessionPreviewBinding>();
const sessionPreviewUrlToToken = new Map<string, string>();

function registerPreviewToken(
  url: string,
  provider: StockProviderId,
  kind: StockMediaKind,
  refresh = false,
): string {
  const cacheKey = JSON.stringify([url, provider, kind]);
  const existing = sessionPreviewUrlToToken.get(cacheKey);
  if (existing !== undefined) {
    const binding = sessionPreviewTokens.get(existing);
    if (binding !== undefined) {
      // Keep refreshed entries safe from evictions as the rest of the same page is registered.
      if (refresh) {
        sessionPreviewTokens.delete(existing);
        sessionPreviewTokens.set(existing, binding);
      }
      return existing;
    }
  }
  const token = randomUUID();
  sessionPreviewTokens.set(token, { url, provider, kind });
  sessionPreviewUrlToToken.set(cacheKey, token);
  while (sessionPreviewTokens.size > MAX_CACHED_ITEMS * 3) {
    const oldest = sessionPreviewTokens.keys().next().value;
    if (oldest === undefined) break;
    const binding = sessionPreviewTokens.get(oldest);
    sessionPreviewTokens.delete(oldest);
    if (binding)
      sessionPreviewUrlToToken.delete(
        JSON.stringify([binding.url, binding.provider, binding.kind]),
      );
  }
  return token;
}

function rememberSessionItems(items: readonly StockAssetItem[]): void {
  for (const item of items) {
    sessionItemCache.set(item.id, item);
  }
  while (sessionItemCache.size > MAX_CACHED_ITEMS) {
    const oldest = sessionItemCache.keys().next().value;
    if (oldest === undefined) break;
    sessionItemCache.delete(oldest);
  }
}

export function resolveStockPreviewToken(token: string): SessionPreviewBinding | undefined {
  if (!/^[0-9a-f-]{36}$/i.test(token)) return undefined;
  return sessionPreviewTokens.get(token);
}

export function getCachedStockAsset(stockId: string): StockAssetItem | undefined {
  return sessionItemCache.get(stockId);
}

function parseStrictHttpsUrl(rawUrl: string): URL | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  if (parsed.port !== '' && parsed.port !== '443') return undefined;
  if (parsed.username || parsed.password) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || isIP(host) !== 0 || host.includes(':')) {
    return undefined;
  }
  return parsed;
}

export function isAllowedStockApiUrl(provider: StockProviderId, rawUrl: string): boolean {
  const parsed = parseStrictHttpsUrl(rawUrl);
  if (!parsed) return false;
  return parsed.origin === STOCK_PROVIDER_META[provider].apiOrigin;
}

export function isAllowedUnsplashDownloadCallback(
  rawUrl: string,
  expectedPhotoId?: string,
): boolean {
  const parsed = parseStrictHttpsUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.origin !== 'https://api.unsplash.com') return false;
  const match = /^\/photos\/([A-Za-z0-9_-]{1,128})\/download$/.exec(parsed.pathname);
  if (!match) return false;
  if (expectedPhotoId !== undefined && match[1] !== expectedPhotoId) return false;
  return true;
}

export function isAllowedStockMediaUrl(rawUrl: string, provider?: StockProviderId): boolean {
  const parsed = parseStrictHttpsUrl(rawUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  const providersToCheck: readonly StockProviderId[] =
    provider !== undefined ? [provider] : STOCK_PROVIDER_IDS;
  return providersToCheck.some((id) => {
    const policy = PROVIDER_MEDIA_HOST_POLICIES[id];
    return (
      policy.exactHosts.includes(host) ||
      policy.hostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
    );
  });
}

/** Validates and strips query/fragment from public provider attribution links so credentials/trackers never piggyback. */
export function sanitizePublicAttributionUrl(
  provider: StockProviderId,
  rawUrl: unknown,
): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const parsed = parseStrictHttpsUrl(rawUrl);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!PROVIDER_PUBLIC_PAGE_HOSTS[provider].includes(host)) return undefined;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function expandIpv6Groups(ip: string): number[] | undefined {
  const lower = ip.toLowerCase().trim();
  const zoneIdx = lower.indexOf('%');
  const cleaned = zoneIdx >= 0 ? lower.slice(0, zoneIdx) : lower;
  const parts = cleaned.split('::');
  if (parts.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (token.includes('.')) {
        const octets = token.split('.').map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return undefined;
        }
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };
  const left = parseSide(parts[0] ?? '');
  const right = parts.length === 2 ? parseSide(parts[1] ?? '') : [];
  if (!left || !right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && missing !== 0) return undefined;
  if (parts.length === 2 && missing < 0) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** RFC 6890 complete IPv4 and IPv6 special/private/reserved address filter. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  const family = isIP(normalized);
  if (family === 4) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b, c] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true; // 0/8, 10/8, 127/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
    if (a === 169 && b === 254) return true; // 169.254/16 Link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 Private
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24, 192.0.2/24 TEST-NET-1
    if (a === 192 && b === 88 && c === 99) return true; // 192.88.99/24 6to4 relay
    if (a === 192 && b === 168) return true; // 192.168/16 Private
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 Benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100/24 TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113/24 TEST-NET-3
    if (a >= 224) return true; // 224/4 Multicast & 240/4 Reserved
    return false;
  }
  if (family === 6) {
    const g = expandIpv6Groups(normalized);
    if (!g || g.length !== 8) return true;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: and ::1
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped ::ffff:0:0/96, IPv4-compatible ::/96, NAT64 64:ff9b::/96, or Local-Use NAT64 64:ff9b:1::/48
    const isMapped = allZeroPrefix && g[5] === 0xffff;
    const isCompat = allZeroPrefix && g[5] === 0;
    const isNat64 =
      g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    const isLocalNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1;
    if (isLocalNat64) return true;
    if (isMapped || isCompat || isNat64) {
      const v4 = `${(g[6]! >> 8) & 0xff}.${g[6]! & 0xff}.${(g[7]! >> 8) & 0xff}.${g[7]! & 0xff}`;
      return isPrivateOrReservedIp(v4);
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 Discard
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
    if (g[0] === 0x2001 && g[1]! <= 0x0001) return true; // 2001::/23 Teredo/IETF
    if (g[0] === 0x2002) return true; // 2002::/16 6to4
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-local
    if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 Site-local
    if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    return false;
  }
  return true;
}

async function resolvePublicAddressBounded(
  hostname: string,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<{ readonly address: string; readonly family: 4 | 6 }> {
  const remaining = Math.max(1, deadlineMs - Date.now());
  if (signal.aborted || remaining <= 0) {
    throw new Error('Stock request timed out.');
  }
  const records = await new Promise<Array<{ address: string; family: number }>>(
    (resolvePromise, rejectPromise) => {
      const onAbort = () => rejectPromise(new Error('Stock request timed out.'));
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(new Error('Stock request timed out.'));
      }, remaining);
      dnsLookup(hostname, { all: true }).then(
        (res) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolvePromise(res);
        },
        () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          rejectPromise(new Error('Network request failed.'));
        },
      );
    },
  );
  if (records.length === 0) {
    throw new Error('Network request failed.');
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('Blocked stock request resolving to a private or reserved network address.');
    }
  }
  const chosen = records.find((r) => r.family === 4) ?? records[0]!;
  return { address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

/** Shared non-blocking lock matching Desktop's 60s stale-PID catalog lock protocol. */
async function withSharedExclusiveLock<T>(
  lockPath: string,
  work: () => Promise<T> | T,
): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true });
  const ownerToken = createAssetCatalogLockToken();
  let acquired = false;
  const ok = await acquireAssetCatalogLock({
    lockPath,
    lockWaitMs: ASSET_CATALOG_LOCK_WAIT_MS,
    ownerToken,
    onAcquired: () => {
      acquired = true;
    },
    writeOwnerToken: (handle, token) => handle.writeFile(token),
  });
  if (!ok) {
    throw new Error('Storage is busy; retry shortly.');
  }
  try {
    return await work();
  } finally {
    if (acquired) {
      try {
        if (existsSync(lockPath) && readFileSync(lockPath, 'utf8') === ownerToken) {
          unlinkSync(lockPath);
        }
      } catch {
        // Ignore cleanup errors if already unlinked.
      }
    }
  }
}

function readStoredFileRaw(storePath: string): { file?: StoredStockFile; mtimeMs: number } {
  if (!existsSync(storePath)) return { mtimeMs: 0 };
  let mtimeMs: number;
  let parsed: unknown;
  try {
    mtimeMs = statSync(storePath).mtimeMs;
    parsed = JSON.parse(readFileSync(storePath, 'utf8'));
  } catch {
    throw new Error('Stock provider settings file is corrupted.');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    typeof (parsed as { protector?: unknown }).protector !== 'string' ||
    typeof (parsed as { keys?: unknown }).keys !== 'object' ||
    (parsed as { keys?: unknown }).keys === null
  ) {
    throw new Error('Stock provider settings file has an invalid format.');
  }
  return { file: parsed as StoredStockFile, mtimeMs };
}

function loadDecryptedStoredKeys(
  options: StockStoreOptions = {},
): Partial<Record<StockProviderId, string>> {
  const storePath = getStockProvidersStorePath(options.storePath);
  const protector = options.protector ?? createDefaultStockProtector();
  const { file, mtimeMs } = readStoredFileRaw(storePath);
  if (file === undefined) {
    decryptedStoreCache.delete(storePath);
    return {};
  }
  const cached = decryptedStoreCache.get(storePath);
  if (
    cached !== undefined &&
    cached.mtimeMs === mtimeMs &&
    cached.protectorName === protector.name
  ) {
    return cached.keys;
  }
  if (file.protector !== protector.name) {
    throw new Error('Stock provider settings were encrypted with an incompatible protector.');
  }
  const decrypted: Partial<Record<StockProviderId, string>> = {};
  for (const id of STOCK_PROVIDER_IDS) {
    const cipher = file.keys[id];
    if (typeof cipher === 'string' && cipher.trim().length > 0) {
      try {
        const plain = protector.unprotect(cipher).trim();
        if (plain.length > 0) decrypted[id] = plain;
      } catch {
        // Ignore a single undecryptable entry instead of breaking other providers.
      }
    }
  }
  decryptedStoreCache.set(storePath, { mtimeMs, protectorName: protector.name, keys: decrypted });
  return decrypted;
}

async function writeStoredFileAtomicLocked(
  storePath: string,
  mutate: (existing: StoredStockFile | undefined) => StoredStockFile | undefined,
): Promise<void> {
  const lockPath = `${storePath}.lock`;
  await withSharedExclusiveLock(lockPath, () => {
    const existing = readStoredFileRaw(storePath).file;
    const next = mutate(existing);
    if (!next) return;
    const dir = dirname(storePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeStockFileAtomically(storePath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    decryptedStoreCache.delete(storePath);
  }).catch((error: unknown) => {
    throw new Error(toSafeStockErrorMessage(error, STOCK_CREDENTIAL_STORAGE_ERROR));
  });
}

export async function setStockProviderKey(
  provider: StockProviderId,
  apiKey: string,
  options: StockStoreOptions = {},
): Promise<StockProviderStatus> {
  const cleaned = apiKey.trim();
  if (!cleaned) {
    throw new Error(`API key for ${STOCK_PROVIDER_META[provider].label} must not be empty.`);
  }
  if (/[\r\n\0]/.test(cleaned)) {
    throw new Error('API key contains invalid control characters.');
  }
  const storePath = getStockProvidersStorePath(options.storePath);
  const protector = options.protector ?? createDefaultStockProtector();
  const encryptedValue = protector.protect(cleaned);
  await writeStoredFileAtomicLocked(storePath, (existing) => {
    const nextKeys: Partial<Record<StockProviderId, string>> =
      existing && existing.protector === protector.name ? { ...existing.keys } : {};
    nextKeys[provider] = encryptedValue;
    return {
      version: 1,
      protector: protector.name,
      keys: nextKeys,
    };
  });
  return {
    id: provider,
    label: STOCK_PROVIDER_META[provider].label,
    supports: STOCK_PROVIDER_META[provider].supports,
    configured: true,
    source: 'stored',
    docsUrl: STOCK_PROVIDER_META[provider].docsUrl,
  };
}

export async function removeStockProviderKey(
  provider: StockProviderId,
  options: StockStoreOptions = {},
): Promise<StockProviderStatus> {
  const storePath = getStockProvidersStorePath(options.storePath);
  const protector = options.protector ?? createDefaultStockProtector();
  await writeStoredFileAtomicLocked(storePath, (existing) => {
    if (!existing || !(provider in existing.keys)) return undefined;
    const nextKeys: Partial<Record<StockProviderId, string>> = { ...existing.keys };
    delete nextKeys[provider];
    return {
      version: 1,
      protector: existing.protector || protector.name,
      keys: nextKeys,
    };
  });
  return listStockProvidersStatus(options).find((entry) => entry.id === provider)!;
}

export function resolveStockProviderKey(
  provider: StockProviderId,
  options: StockStoreOptions = {},
): { readonly key?: string; readonly source: 'stored' | 'env' | 'none' } {
  const env = options.env ?? process.env;
  let storedKey: string | undefined;
  try {
    storedKey = loadDecryptedStoredKeys(options)[provider];
  } catch {
    storedKey = undefined;
  }
  if (storedKey) return { key: storedKey, source: 'stored' };
  const envKey = env[STOCK_PROVIDER_META[provider].envVar]?.trim();
  if (envKey) return { key: envKey, source: 'env' };
  return { source: 'none' };
}

function collectAllActiveSecrets(options: StockStoreOptions = {}): string[] {
  const secrets: string[] = [];
  for (const id of STOCK_PROVIDER_IDS) {
    const key = resolveStockProviderKey(id, options).key;
    if (key) secrets.push(key);
  }
  return secrets;
}

export function listStockProvidersStatus(options: StockStoreOptions = {}): StockProviderStatus[] {
  return STOCK_PROVIDER_IDS.map((id) => {
    const meta = STOCK_PROVIDER_META[id];
    const resolved = resolveStockProviderKey(id, options);
    return {
      id,
      label: meta.label,
      supports: meta.supports,
      configured: resolved.key !== undefined,
      source: resolved.source,
      docsUrl: meta.docsUrl,
    };
  });
}

async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const contentLength = Number(response.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Stock response exceeded maximum allowed size.');
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        if (signal.aborted || Date.now() > deadlineMs) {
          await reader.cancel().catch(() => undefined);
          throw new Error('Stock request timed out.');
        }
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error('Stock response exceeded maximum allowed size.');
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    totalBytes = buf.length;
    if (totalBytes > maxBytes) {
      throw new Error('Stock response exceeded maximum allowed size.');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, totalBytes);
}

/**
 * Performs a single HTTPS request pinned directly to the already-validated public IP address
 * (eliminating DNS rebinding TOCTOU between validation and TCP connect) with end-to-end abort & byte cap.
 */
function executePinnedHttpsGet(params: {
  readonly parsedUrl: URL;
  readonly pinned: { readonly address: string; readonly family: 4 | 6 };
  readonly headers?: Record<string, string>;
  readonly maxBytes: number;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly contentType: string;
  readonly location?: string;
  readonly body: Buffer;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (params.signal.aborted || Date.now() > params.deadlineMs) {
      rejectPromise(new Error('Stock request timed out.'));
      return;
    }
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      params.signal.removeEventListener('abort', onAbort);
      rejectPromise(err);
    };
    const finishOk = (value: {
      readonly status: number;
      readonly ok: boolean;
      readonly contentType: string;
      readonly location?: string;
      readonly body: Buffer;
    }) => {
      if (settled) return;
      settled = true;
      params.signal.removeEventListener('abort', onAbort);
      resolvePromise(value);
    };

    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: params.parsedUrl.hostname,
        servername: params.parsedUrl.hostname,
        port: 443,
        path: `${params.parsedUrl.pathname}${params.parsedUrl.search}`,
        method: 'GET',
        headers: {
          'user-agent': 'JOY-Media/1.1.4',
          ...(params.headers ?? {}),
        },
        lookup: (_host, opts, callback) => {
          if (typeof opts === 'object' && opts !== null && opts.all) {
            callback(null, [{ address: params.pinned.address, family: params.pinned.family }]);
          } else {
            callback(null, params.pinned.address, params.pinned.family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        const locationHeader = res.headers.location;
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;

        if (status >= 300 && status < 400) {
          res.resume();
          res.destroy();
          finishOk({
            status,
            ok: false,
            contentType,
            ...(location !== undefined ? { location } : {}),
            body: Buffer.alloc(0),
          });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          res.destroy();
          finishOk({ status, ok: false, contentType, body: Buffer.alloc(0) });
          return;
        }

        const contentLength = Number(res.headers['content-length'] || '0');
        if (Number.isFinite(contentLength) && contentLength > params.maxBytes) {
          res.destroy();
          finishErr(new Error('Stock response exceeded maximum allowed size.'));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          if (params.signal.aborted || Date.now() > params.deadlineMs) {
            res.destroy();
            finishErr(new Error('Stock request timed out.'));
            return;
          }
          total += chunk.length;
          if (total > params.maxBytes) {
            res.destroy();
            finishErr(new Error('Stock response exceeded maximum allowed size.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finishOk({
            status,
            ok: true,
            contentType,
            body: Buffer.concat(chunks, total),
          });
        });
        res.on('error', () => {
          finishErr(
            new Error(
              params.signal.aborted ? 'Stock request timed out.' : 'Network request failed.',
            ),
          );
        });
      },
    );

    const onAbort = () => {
      req.destroy();
      finishErr(new Error('Stock request timed out.'));
    };
    params.signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', () => {
      finishErr(
        new Error(params.signal.aborted ? 'Stock request timed out.' : 'Network request failed.'),
      );
    });
    req.end();
  });
}

async function fetchBoundedStockBytes(params: {
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly validateUrl: (candidate: string, hop: number) => boolean;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly fetchImpl?: typeof fetch;
  readonly enforceDns: boolean;
  readonly allowRedirects: boolean;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly contentType: string;
  readonly body: Buffer;
}> {
  if (params.signal?.aborted) {
    throw new Error('Stock request was canceled.');
  }
  const deadlineMs = Date.now() + params.timeoutMs;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  params.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  let currentUrl = params.url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (params.signal?.aborted) {
        throw new Error('Stock request was canceled.');
      }
      if (!params.validateUrl(currentUrl, hop)) {
        throw new Error('Blocked stock request to disallowed destination.');
      }
      const parsedUrl = parseStrictHttpsUrl(currentUrl);
      if (!parsedUrl) {
        throw new Error('Blocked stock request to disallowed destination.');
      }
      if (Date.now() > deadlineMs) {
        throw new Error('Stock request timed out.');
      }

      // Live traffic uses pinned node:https with DNS resolution bounded by the same AbortSignal.
      if (params.fetchImpl === undefined) {
        const pinned = params.enforceDns
          ? await resolvePublicAddressBounded(parsedUrl.hostname, deadlineMs, controller.signal)
          : { address: parsedUrl.hostname, family: 4 as const };
        const res = await executePinnedHttpsGet({
          parsedUrl,
          pinned,
          ...(hop === 0 && params.headers !== undefined ? { headers: params.headers } : {}),
          maxBytes: params.maxBytes,
          deadlineMs,
          signal: controller.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          if (!params.allowRedirects) {
            throw new Error('Unexpected redirect from stock API.');
          }
          if (!res.location) {
            throw new Error('Redirect response missing Location header.');
          }
          currentUrl = new URL(res.location, currentUrl).toString();
          continue;
        }
        return {
          status: res.status,
          ok: res.ok,
          contentType: res.contentType,
          body: res.body,
        };
      }

      // Injected fetchImpl path (used by unit tests).
      let response: Response;
      try {
        const reqInit: RequestInit = {
          method: 'GET',
          ...(hop === 0 && params.headers !== undefined ? { headers: params.headers } : {}),
          redirect: 'manual',
          signal: controller.signal,
        };
        response = await params.fetchImpl(currentUrl, reqInit);
      } catch {
        throw new Error(
          params.signal?.aborted
            ? 'Stock request was canceled.'
            : controller.signal.aborted
              ? 'Stock request timed out.'
              : 'Network request failed.',
        );
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!params.allowRedirects) {
          throw new Error('Unexpected redirect from stock API.');
        }
        if (!location) {
          throw new Error('Redirect response missing Location header.');
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { status: response.status, ok: false, contentType, body: Buffer.alloc(0) };
      }

      const body = await readBoundedResponseBuffer(
        response,
        params.maxBytes,
        deadlineMs,
        controller.signal,
      );
      return { status: response.status, ok: true, contentType, body };
    }
    throw new Error('Too many redirects while fetching stock media.');
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** Fetches an approved session preview token (image/MP4) with end-to-end deadline, 20 MiB cap, and exact MIME check. */
export async function fetchStockPreviewByToken(
  token: string,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly skipDnsCheck?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ readonly body: Buffer; readonly contentType: string }> {
  const binding = resolveStockPreviewToken(token);
  if (!binding) {
    throw new Error('Preview token is unknown or expired.');
  }
  const result = await fetchBoundedStockBytes({
    url: binding.url,
    validateUrl: (candidate) => isAllowedStockMediaUrl(candidate, binding.provider),
    maxBytes: MAX_PREVIEW_BYTES,
    timeoutMs: options.timeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    enforceDns: options.skipDnsCheck !== true && options.fetchImpl === undefined,
    allowRedirects: true,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (!result.ok || result.body.length === 0) throw new Error('Preview media is unavailable.');
  const detected = detectMimeFromBuffer(result.body);
  if (!detected) throw new Error('Preview response was not a recognized image or video.');
  if (!isDeclaredContentTypeExactMatch(result.contentType, detected, binding.kind)) {
    throw new Error('Preview response content type did not match its media bytes.');
  }
  return { body: result.body, contentType: detected };
}

class StockProviderHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function fetchProviderJson(
  provider: StockProviderId,
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
  enforceDns: boolean,
  signal?: AbortSignal,
): Promise<unknown> {
  const result = await fetchBoundedStockBytes({
    url,
    headers,
    validateUrl: (candidate, hop) => hop === 0 && isAllowedStockApiUrl(provider, candidate),
    maxBytes: MAX_JSON_BYTES,
    timeoutMs,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    enforceDns,
    allowRedirects: false,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) {
      throw new StockProviderHttpError(result.status, 'Invalid or unauthorized API key.');
    }
    if (result.status === 429) {
      throw new StockProviderHttpError(result.status, 'Rate limit reached. Try again shortly.');
    }
    throw new StockProviderHttpError(
      result.status,
      `Stock provider returned HTTP ${result.status}.`,
    );
  }
  try {
    return JSON.parse(result.body.toString('utf8')) as unknown;
  } catch {
    throw new Error('Stock provider returned malformed JSON.');
  }
}

function pickBestPexelsVideoFile(
  files: ReadonlyArray<{
    readonly link?: string;
    readonly file_type?: string;
    readonly width?: number;
    readonly height?: number;
  }>,
  preferPreview: boolean,
): { readonly link: string; readonly width: number; readonly height: number } | undefined {
  const mp4s = files
    .filter(
      (f) =>
        typeof f.link === 'string' &&
        isAllowedStockMediaUrl(f.link, 'pexels') &&
        (!f.file_type || f.file_type === 'video/mp4'),
    )
    .map((f) => ({
      link: f.link!,
      width: Number(f.width) || 1280,
      height: Number(f.height) || 720,
    }));
  if (mp4s.length === 0) return undefined;
  if (preferPreview) {
    const sorted = [...mp4s].sort((a, b) => a.width - b.width);
    return sorted.find((f) => f.width >= 480) ?? sorted[0];
  }
  const hd = mp4s
    .filter((f) => Math.max(f.width, f.height) <= 1920 && Math.min(f.width, f.height) <= 1080)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  if (hd.length > 0) return hd[0];
  return [...mp4s].sort((a, b) => a.width - b.width)[0];
}

function parsePexelsPhoto(
  raw: Record<string, unknown>,
  secrets: readonly string[],
): StockAssetItem | undefined {
  const idNum = raw.id;
  const src = raw.src as Record<string, unknown> | undefined;
  const downloadUrl = String(src?.large2x || src?.original || src?.large || '');
  const thumbnailUrl = String(src?.medium || src?.small || downloadUrl);
  const previewUrl = String(src?.large || downloadUrl);
  if (
    !idNum ||
    !downloadUrl ||
    !isAllowedStockMediaUrl(downloadUrl, 'pexels') ||
    !isAllowedStockMediaUrl(thumbnailUrl, 'pexels') ||
    !isAllowedStockMediaUrl(previewUrl, 'pexels')
  ) {
    return undefined;
  }
  const authorUrl = sanitizePublicAttributionUrl('pexels', raw.photographer_url);
  const sourceUrl = sanitizePublicAttributionUrl('pexels', raw.url);
  return {
    id: `pexels:image:${idNum}`,
    provider: 'pexels',
    providerAssetId: String(idNum),
    kind: 'image',
    title: scrubSecretText(
      String(raw.alt || `Pexels Photo ${idNum}`).trim() || `Pexels Photo ${idNum}`,
      secrets,
    ),
    author: scrubSecretText(String(raw.photographer || 'Pexels Creator'), secrets),
    ...(authorUrl !== undefined ? { authorUrl } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    thumbnailToken: registerPreviewToken(thumbnailUrl, 'pexels', 'image'),
    previewToken: registerPreviewToken(previewUrl, 'pexels', 'image'),
    thumbnailUrl,
    previewUrl,
    downloadUrl,
    width: Number(raw.width) || 1920,
    height: Number(raw.height) || 1080,
    mimeType: 'image/jpeg',
    tags: ['pexels', 'stock', 'image'],
  };
}

function parsePexelsVideo(
  raw: Record<string, unknown>,
  secrets: readonly string[],
): StockAssetItem | undefined {
  const idNum = raw.id;
  const files = Array.isArray(raw.video_files)
    ? (raw.video_files as Array<Record<string, unknown>>)
    : [];
  const best = pickBestPexelsVideoFile(files, false);
  const alternates = best
    ? files
        .map((f) => ({
          link: String(f.link || ''),
          width: Number(f.width),
          height: Number(f.height),
          fileType: f.file_type,
        }))
        .filter(
          (f) =>
            (!f.fileType || f.fileType === 'video/mp4') &&
            isAllowedStockMediaUrl(f.link, 'pexels') &&
            Number.isFinite(f.width) &&
            Number.isFinite(f.height) &&
            f.width > 0 &&
            f.height > 0 &&
            f.width * f.height < best.width * best.height,
        )
        .sort((a, b) => b.width * b.height - a.width * a.height)
        .slice(0, 2)
    : [];
  const preview = pickBestPexelsVideoFile(files, true);
  const thumb = String(raw.image || '');
  const previewUrl = preview?.link || best?.link || '';
  if (
    !idNum ||
    !best ||
    !thumb ||
    !isAllowedStockMediaUrl(best.link, 'pexels') ||
    !isAllowedStockMediaUrl(previewUrl, 'pexels') ||
    !isAllowedStockMediaUrl(thumb, 'pexels')
  ) {
    return undefined;
  }
  const user = raw.user as Record<string, unknown> | undefined;
  const slugTitle =
    typeof raw.url === 'string'
      ? raw.url.replace(/\/+$/, '').split('/').pop()?.replace(/-\d+$/, '').replace(/-/g, ' ')
      : undefined;
  const authorUrl = sanitizePublicAttributionUrl('pexels', user?.url);
  const sourceUrl = sanitizePublicAttributionUrl('pexels', raw.url);
  return {
    id: `pexels:video:${idNum}`,
    provider: 'pexels',
    providerAssetId: String(idNum),
    kind: 'video',
    title: scrubSecretText(
      slugTitle ? slugTitle.charAt(0).toUpperCase() + slugTitle.slice(1) : `Pexels Video ${idNum}`,
      secrets,
    ),
    author: scrubSecretText(String(user?.name || 'Pexels Creator'), secrets),
    ...(authorUrl !== undefined ? { authorUrl } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    thumbnailToken: registerPreviewToken(thumb, 'pexels', 'image'),
    previewToken: registerPreviewToken(previewUrl, 'pexels', 'video'),
    thumbnailUrl: thumb,
    previewUrl,
    downloadUrl: best.link,
    downloadAlternates: alternates,
    width: best.width,
    height: best.height,
    ...(Number(raw.duration) > 0 ? { durationSec: Number(raw.duration) } : {}),
    mimeType: 'video/mp4',
    tags: ['pexels', 'stock', 'video'],
  };
}

function parsePixabayPhoto(
  raw: Record<string, unknown>,
  secrets: readonly string[],
): StockAssetItem | undefined {
  const idNum = raw.id;
  const downloadUrl = String(raw.largeImageURL || raw.webformatURL || '');
  const thumbnailUrl = String(raw.webformatURL || raw.previewURL || downloadUrl);
  if (
    !idNum ||
    !downloadUrl ||
    !isAllowedStockMediaUrl(downloadUrl, 'pixabay') ||
    !isAllowedStockMediaUrl(thumbnailUrl, 'pixabay')
  ) {
    return undefined;
  }
  const tagList = String(raw.tags || '')
    .split(',')
    .map((t) => scrubSecretText(t.trim(), secrets))
    .filter(Boolean);
  const sourceUrl = sanitizePublicAttributionUrl('pixabay', raw.pageURL);
  return {
    id: `pixabay:image:${idNum}`,
    provider: 'pixabay',
    providerAssetId: String(idNum),
    kind: 'image',
    title: tagList.slice(0, 3).join(', ') || `Pixabay Photo ${idNum}`,
    author: scrubSecretText(String(raw.user || 'Pixabay Creator'), secrets),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    thumbnailToken: registerPreviewToken(thumbnailUrl, 'pixabay', 'image'),
    previewToken: registerPreviewToken(downloadUrl, 'pixabay', 'image'),
    thumbnailUrl,
    previewUrl: downloadUrl,
    downloadUrl,
    width: Number(raw.imageWidth) || Number(raw.webformatWidth) || 1920,
    height: Number(raw.imageHeight) || Number(raw.webformatHeight) || 1080,
    mimeType: 'image/jpeg',
    tags: ['pixabay', 'stock', ...tagList.slice(0, 5)],
  };
}

function parsePixabayVideo(
  raw: Record<string, unknown>,
  secrets: readonly string[],
): StockAssetItem | undefined {
  const idNum = raw.id;
  const videos = raw.videos as Record<string, Record<string, unknown> | undefined> | undefined;
  const best = videos?.large?.url
    ? videos.large
    : videos?.medium?.url
      ? videos.medium
      : videos?.small;
  const preview = videos?.tiny?.url ? videos.tiny : videos?.small?.url ? videos.small : best;
  const downloadUrl = String(best?.url || '');
  const previewUrl = String(preview?.url || downloadUrl);
  const thumbnailUrl = String(
    videos?.medium?.thumbnail ||
      videos?.small?.thumbnail ||
      videos?.tiny?.thumbnail ||
      videos?.large?.thumbnail ||
      '',
  );
  if (
    !idNum ||
    !downloadUrl ||
    !thumbnailUrl ||
    !isAllowedStockMediaUrl(downloadUrl, 'pixabay') ||
    !isAllowedStockMediaUrl(previewUrl, 'pixabay') ||
    !isAllowedStockMediaUrl(thumbnailUrl, 'pixabay')
  ) {
    return undefined;
  }
  const tagList = String(raw.tags || '')
    .split(',')
    .map((t) => scrubSecretText(t.trim(), secrets))
    .filter(Boolean);
  const sourceUrl = sanitizePublicAttributionUrl('pixabay', raw.pageURL);
  return {
    id: `pixabay:video:${idNum}`,
    provider: 'pixabay',
    providerAssetId: String(idNum),
    kind: 'video',
    title: tagList.slice(0, 3).join(', ') || `Pixabay Video ${idNum}`,
    author: scrubSecretText(String(raw.user || 'Pixabay Creator'), secrets),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    thumbnailToken: registerPreviewToken(thumbnailUrl, 'pixabay', 'image'),
    previewToken: registerPreviewToken(previewUrl, 'pixabay', 'video'),
    thumbnailUrl,
    previewUrl,
    downloadUrl,
    width: Number(best?.width) || 1920,
    height: Number(best?.height) || 1080,
    ...(Number(raw.duration) > 0 ? { durationSec: Number(raw.duration) } : {}),
    mimeType: 'video/mp4',
    tags: ['pixabay', 'stock', ...tagList.slice(0, 5)],
  };
}

function parseUnsplashPhoto(
  raw: Record<string, unknown>,
  secrets: readonly string[],
): StockAssetItem | undefined {
  const idStr = raw.id;
  const urls = raw.urls as Record<string, unknown> | undefined;
  const links = raw.links as Record<string, unknown> | undefined;
  const user = raw.user as Record<string, unknown> | undefined;
  const downloadUrl = String(urls?.regular || urls?.full || '');
  const thumbnailUrl = String(urls?.small || urls?.thumb || downloadUrl);
  if (
    !idStr ||
    !downloadUrl ||
    !isAllowedStockMediaUrl(downloadUrl, 'unsplash') ||
    !isAllowedStockMediaUrl(thumbnailUrl, 'unsplash')
  ) {
    return undefined;
  }
  const title = scrubSecretText(
    String(raw.alt_description || raw.description || `Unsplash Photo ${idStr}`).trim(),
    secrets,
  );
  const userLinks = user?.links as Record<string, unknown> | undefined;
  const authorUrl = sanitizePublicAttributionUrl('unsplash', userLinks?.html);
  const sourceUrl = sanitizePublicAttributionUrl('unsplash', links?.html);
  const callbackRaw = typeof links?.download_location === 'string' ? links.download_location : '';
  const downloadCallbackUrl = isAllowedUnsplashDownloadCallback(callbackRaw, String(idStr))
    ? callbackRaw
    : undefined;
  return {
    id: `unsplash:image:${idStr}`,
    provider: 'unsplash',
    providerAssetId: String(idStr),
    kind: 'image',
    title: title.length > 80 ? `${title.slice(0, 77)}...` : title,
    author: scrubSecretText(String(user?.name || 'Unsplash Photographer'), secrets),
    ...(authorUrl !== undefined ? { authorUrl } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    thumbnailToken: registerPreviewToken(thumbnailUrl, 'unsplash', 'image'),
    previewToken: registerPreviewToken(downloadUrl, 'unsplash', 'image'),
    thumbnailUrl,
    previewUrl: downloadUrl,
    downloadUrl,
    ...(downloadCallbackUrl !== undefined ? { downloadCallbackUrl } : {}),
    width: Number(raw.width) || 1920,
    height: Number(raw.height) || 1080,
    mimeType: 'image/jpeg',
    tags: ['unsplash', 'stock', 'image'],
  };
}

function parseCoverrVideo(
  raw: Record<string, unknown>,
  secrets: readonly string[],
): StockAssetItem | undefined {
  const idStr = raw.id;
  const urls = raw.urls as Record<string, unknown> | undefined;
  const downloadUrl = String(urls?.mp4_download || urls?.mp4 || '');
  const previewUrl = String(urls?.mp4_preview || urls?.mp4 || downloadUrl);
  const thumbnail = typeof raw.thumbnail === 'string' ? raw.thumbnail : '';
  const poster = typeof raw.poster === 'string' ? raw.poster : '';
  const safeThumbnail = isAllowedStockMediaUrl(thumbnail, 'coverr') ? thumbnail : '';
  const safePoster = isAllowedStockMediaUrl(poster, 'coverr') ? poster : '';
  const thumbnailUrl = safePoster || safeThumbnail;
  if (
    !idStr ||
    !downloadUrl ||
    !thumbnailUrl ||
    !isAllowedStockMediaUrl(downloadUrl, 'coverr') ||
    !isAllowedStockMediaUrl(previewUrl, 'coverr') ||
    !isAllowedStockMediaUrl(thumbnailUrl, 'coverr')
  ) {
    return undefined;
  }
  const tagList = Array.isArray(raw.tags)
    ? raw.tags.map((t) => scrubSecretText(String(t).trim(), secrets)).filter(Boolean)
    : [];
  return {
    id: `coverr:video:${idStr}`,
    provider: 'coverr',
    providerAssetId: String(idStr),
    kind: 'video',
    title: scrubSecretText(String(raw.title || `Coverr Video ${idStr}`).trim(), secrets),
    author: 'Coverr',
    sourceUrl:
      typeof raw.playback_id === 'string'
        ? `https://coverr.co/videos/${encodeURIComponent(String(idStr))}`
        : 'https://coverr.co',
    thumbnailToken: registerPreviewToken(thumbnailUrl, 'coverr', 'image'),
    ...(safeThumbnail && safeThumbnail !== thumbnailUrl
      ? {
          thumbnailFallbackToken: registerPreviewToken(safeThumbnail, 'coverr', 'image'),
          thumbnailFallbackUrl: safeThumbnail,
        }
      : {}),
    previewToken: registerPreviewToken(previewUrl, 'coverr', 'video'),
    thumbnailUrl,
    previewUrl,
    downloadUrl,
    width: Number(raw.max_width) || 1920,
    height: Number(raw.max_height) || 1080,
    ...(Number(raw.duration) > 0 ? { durationSec: Number(raw.duration) } : {}),
    mimeType: 'video/mp4',
    tags: ['coverr', 'stock', 'video', ...tagList.slice(0, 5)],
  };
}

async function searchSingleProvider(
  provider: StockProviderId,
  apiKey: string,
  query: string,
  kind: StockSearchKind,
  perProviderLimit: number,
  page: number,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
  enforceDns: boolean,
  secrets: readonly string[],
  signal?: AbortSignal,
  onBatch?: (hasMore: boolean) => void,
): Promise<StockAssetItem[]> {
  const q = encodeURIComponent(query);
  const limit = Math.max(1, Math.min(30, perProviderLimit));
  const items: StockAssetItem[] = [];
  const noteBatch = (json: unknown, raw: unknown[] | undefined, size: number) => {
    if (onBatch === undefined) return;
    if (!Array.isArray(raw)) throw new Error('Invalid stock provider search response.');
    const data = json as {
      total_results?: number;
      totalHits?: number;
      total_pages?: number;
      pages?: number;
      next_page?: string;
    };
    // Coverr uses zero-based page indices, while our internal page number starts at one.
    const pages = provider === 'coverr' ? data.pages : data.total_pages;
    const total = provider === 'pixabay' ? data.totalHits : data.total_results;
    if (raw.length === 0) onBatch(false);
    else if (typeof pages === 'number' && Number.isSafeInteger(pages)) onBatch(page < pages);
    else if (provider === 'pexels' && typeof data.next_page === 'string') onBatch(true);
    else if (typeof total === 'number' && Number.isSafeInteger(total)) onBatch(page * size < total);
    else onBatch(raw.length >= size);
  };

  if (provider === 'pexels') {
    const wantImages = kind === 'all' || kind === 'image';
    const wantVideos = kind === 'all' || kind === 'video';
    const half = wantImages && wantVideos ? Math.max(1, Math.ceil(limit / 2)) : limit;
    const tasks: Promise<StockAssetItem[]>[] = [];
    if (wantImages) {
      tasks.push(
        fetchProviderJson(
          'pexels',
          `https://api.pexels.com/v1/search?query=${q}&per_page=${half}&page=${page}`,
          { Authorization: apiKey },
          fetchImpl,
          timeoutMs,
          enforceDns,
          signal,
        ).then((json) => {
          const photos = (json as { photos?: unknown[] })?.photos;
          noteBatch(json, photos, half);
          return Array.isArray(photos)
            ? photos
                .map((p) => parsePexelsPhoto(p as Record<string, unknown>, secrets))
                .filter((x): x is StockAssetItem => x !== undefined)
            : [];
        }),
      );
    }
    if (wantVideos) {
      tasks.push(
        fetchProviderJson(
          'pexels',
          `https://api.pexels.com/videos/search?query=${q}&per_page=${half}&page=${page}`,
          { Authorization: apiKey },
          fetchImpl,
          timeoutMs,
          enforceDns,
          signal,
        ).then((json) => {
          const videos = (json as { videos?: unknown[] })?.videos;
          noteBatch(json, videos, half);
          return Array.isArray(videos)
            ? videos
                .map((v) => parsePexelsVideo(v as Record<string, unknown>, secrets))
                .filter((x): x is StockAssetItem => x !== undefined)
            : [];
        }),
      );
    }
    const settled = await Promise.all(tasks);
    for (const batch of settled) items.push(...batch);
    return onBatch === undefined ? items.slice(0, limit) : items;
  }

  if (provider === 'pixabay') {
    const wantImages = kind === 'all' || kind === 'image';
    const wantVideos = kind === 'all' || kind === 'video';
    const half = Math.max(3, wantImages && wantVideos ? Math.ceil(limit / 2) : limit);
    const tasks: Promise<StockAssetItem[]>[] = [];
    if (wantImages) {
      tasks.push(
        fetchProviderJson(
          'pixabay',
          `https://pixabay.com/api/?key=${encodeURIComponent(apiKey)}&q=${q}&image_type=photo&safesearch=true&per_page=${half}&page=${page}`,
          {},
          fetchImpl,
          timeoutMs,
          enforceDns,
          signal,
        ).then((json) => {
          const hits = (json as { hits?: unknown[] })?.hits;
          noteBatch(json, hits, half);
          return Array.isArray(hits)
            ? hits
                .map((h) => parsePixabayPhoto(h as Record<string, unknown>, secrets))
                .filter((x): x is StockAssetItem => x !== undefined)
            : [];
        }),
      );
    }
    if (wantVideos) {
      tasks.push(
        fetchProviderJson(
          'pixabay',
          `https://pixabay.com/api/videos/?key=${encodeURIComponent(apiKey)}&q=${q}&safesearch=true&per_page=${half}&page=${page}`,
          {},
          fetchImpl,
          timeoutMs,
          enforceDns,
          signal,
        ).then((json) => {
          const hits = (json as { hits?: unknown[] })?.hits;
          noteBatch(json, hits, half);
          return Array.isArray(hits)
            ? hits
                .map((h) => parsePixabayVideo(h as Record<string, unknown>, secrets))
                .filter((x): x is StockAssetItem => x !== undefined)
            : [];
        }),
      );
    }
    const settled = await Promise.all(tasks);
    for (const batch of settled) items.push(...batch);
    return onBatch === undefined ? items.slice(0, limit) : items;
  }

  if (provider === 'unsplash') {
    if (kind === 'video') return [];
    const json = await fetchProviderJson(
      'unsplash',
      `https://api.unsplash.com/search/photos?query=${q}&per_page=${limit}&page=${page}`,
      { Authorization: `Client-ID ${apiKey}`, 'Accept-Version': 'v1' },
      fetchImpl,
      timeoutMs,
      enforceDns,
      signal,
    );
    const results = (json as { results?: unknown[] })?.results;
    noteBatch(json, results, limit);
    return Array.isArray(results)
      ? results
          .map((r) => parseUnsplashPhoto(r as Record<string, unknown>, secrets))
          .filter((x): x is StockAssetItem => x !== undefined)
      : [];
  }

  if (kind === 'image') return [];
  const json = await fetchProviderJson(
    'coverr',
    `https://api.coverr.co/videos?query=${q}&urls=true&page_size=${limit}&page=${page - 1}`,
    { Authorization: `Bearer ${apiKey}` },
    fetchImpl,
    timeoutMs,
    enforceDns,
    signal,
  );
  const hits = (json as { hits?: unknown[] })?.hits;
  noteBatch(json, hits, limit);
  return Array.isArray(hits)
    ? hits
        .map((h) => parseCoverrVideo(h as Record<string, unknown>, secrets))
        .filter((x): x is StockAssetItem => x !== undefined)
    : [];
}

function interleaveBatches<T>(batches: readonly (readonly T[])[], limit: number): T[] {
  const out: T[] = [];
  let index = 0;
  while (out.length < limit) {
    let added = false;
    for (const batch of batches) {
      if (index < batch.length) {
        out.push(batch[index]!);
        added = true;
        if (out.length >= limit) break;
      }
    }
    if (!added) break;
    index++;
  }
  return out;
}

export async function searchStockAssets(
  params: {
    readonly query: string;
    readonly kind?: StockSearchKind;
    readonly provider?: 'all' | StockProviderId;
    readonly limit?: number;
    readonly page?: number;
  },
  options: StockFetchOptions = {},
): Promise<StockSearchResult> {
  const query = params.query.trim();
  const kind: StockSearchKind = params.kind ?? 'all';
  const page = Math.max(1, Math.floor(params.page ?? 1));
  const limit = Math.max(1, Math.min(48, Math.floor(params.limit ?? 18)));
  const enforceDns = options.skipDnsCheck !== true && options.fetchImpl === undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;

  const targetProviders: StockProviderId[] =
    params.provider && params.provider !== 'all' ? [params.provider] : [...STOCK_PROVIDER_IDS];

  const configuredProviders: StockProviderId[] = [];
  const activeProviders: Array<{ id: StockProviderId; key: string }> = [];
  const allSecrets: string[] = [];

  for (const id of STOCK_PROVIDER_IDS) {
    const resolved = resolveStockProviderKey(id, options);
    if (resolved.key !== undefined) {
      configuredProviders.push(id);
      allSecrets.push(resolved.key);
      if (
        targetProviders.includes(id) &&
        (kind === 'all' || STOCK_PROVIDER_META[id].supports.includes(kind))
      ) {
        activeProviders.push({ id, key: resolved.key });
      }
    }
  }

  if (!query || activeProviders.length === 0) {
    return { query, kind, page, items: [], configuredProviders, providerErrors: [] };
  }

  const perProvider = Math.max(4, Math.ceil(limit / activeProviders.length));
  const settled = await Promise.allSettled(
    activeProviders.map(({ id, key }) =>
      searchSingleProvider(
        id,
        key,
        query,
        kind,
        perProvider,
        page,
        options.fetchImpl,
        timeoutMs,
        enforceDns,
        allSecrets,
        options.signal,
      ).then((items) => ({ id, items })),
    ),
  );

  const batches: StockAssetItem[][] = [];
  const providerErrors: StockProviderError[] = [];

  settled.forEach((entry, idx) => {
    const providerId = activeProviders[idx]!.id;
    if (entry.status === 'fulfilled') {
      batches.push(entry.value.items);
    } else {
      providerErrors.push({
        provider: providerId,
        message: toSafeStockErrorMessage(entry.reason, 'Stock provider request failed.'),
      });
    }
  });

  const items = interleaveBatches(batches, limit);
  rememberSessionItems(items);
  return { query, kind, page, items, configuredProviders, providerErrors };
}

interface StockSearchPageParams {
  readonly query: string;
  readonly kind?: StockSearchKind;
  readonly provider?: 'all' | StockProviderId;
  readonly limit?: number;
  readonly searchId: string;
  readonly cursor?: string;
}

interface StockSearchStream {
  readonly provider: StockProviderId;
  readonly kind: StockMediaKind;
  items: StockAssetItem[];
  offset: number;
  nextPage: number | undefined;
  error?: string;
}

interface StockSearchSession {
  readonly id: string;
  readonly request: string;
  readonly expiresAt: number;
  readonly controller: AbortController;
  readonly streams: StockSearchStream[];
  readonly seen: Set<string>;
  turn: number;
  page: number;
  cursor?: string;
  pending: boolean;
  replay?: { cursor: string; result: StockCursorPage };
}

type StockCursorPage = StockSearchResult & { readonly nextCursor?: string };

const STOCK_CURSOR_TTL_MS = 10 * 60 * 1000;
const STOCK_CURSOR_MAX_OWNERS = 16;

// Buffered and replayed pages can outlive their entries in the shared preview token cache.
// Reissue from the provider parser's validated, private URLs immediately before delivery.
function refreshStockPageItems(items: readonly StockAssetItem[]): StockAssetItem[] {
  const refreshed = items.map((item) => ({
    ...item,
    thumbnailToken: registerPreviewToken(item.thumbnailUrl, item.provider, 'image', true),
    previewToken: registerPreviewToken(item.previewUrl, item.provider, item.kind, true),
    ...(item.thumbnailFallbackUrl === undefined
      ? {}
      : {
          thumbnailFallbackToken: registerPreviewToken(
            item.thumbnailFallbackUrl,
            item.provider,
            'image',
            true,
          ),
        }),
  }));
  rememberSessionItems(refreshed);
  return refreshed;
}

/** Desktop-only sessions. CLI and Joy Code continue to use searchStockAssets. */
export function createStockSearchPager(options: StockFetchOptions = {}, now = Date.now) {
  const sessions = new Map<string, StockSearchSession>();

  function cancel(owner: string, searchId: string): boolean {
    const session = sessions.get(owner);
    if (session?.id !== searchId) return false;
    session.controller.abort();
    sessions.delete(owner);
    return true;
  }

  async function search(owner: string, params: StockSearchPageParams): Promise<StockCursorPage> {
    const query = params.query.trim();
    const kind = params.kind ?? 'all';
    const provider = params.provider ?? 'all';
    const limit = Math.max(1, Math.min(48, Math.floor(params.limit ?? 18)));
    const request = JSON.stringify([query, kind, provider, limit]);
    const timestamp = now();
    for (const [key, active] of sessions) {
      if (active.expiresAt <= timestamp) cancel(key, active.id);
    }

    let session = sessions.get(owner);
    if (params.cursor !== undefined) {
      if (session?.id !== params.searchId || session.request !== request) {
        throw new Error('Stock search expired. Search again to see more results.');
      }
      if (session.replay?.cursor === params.cursor) {
        const result = session.replay.result;
        return { ...result, items: refreshStockPageItems(result.items) };
      }
      if (session.cursor !== params.cursor) {
        throw new Error('Stock search expired. Search again to see more results.');
      }
      if (session.pending) throw new Error('Stock search is already loading.');
    } else {
      if (session !== undefined) cancel(owner, session.id);
      if (sessions.size >= STOCK_CURSOR_MAX_OWNERS) throw new Error('Too many stock searches.');
    }

    const keys = new Map<StockProviderId, string>();
    for (const id of STOCK_PROVIDER_IDS) {
      const key = resolveStockProviderKey(id, options).key;
      if (key !== undefined) keys.set(id, key);
    }

    if (params.cursor === undefined) {
      const streams = [...keys.keys()]
        .filter((id) => query && (provider === 'all' || id === provider))
        .flatMap((id) =>
          STOCK_PROVIDER_META[id].supports
            .filter((mediaKind) => kind === 'all' || kind === mediaKind)
            .map((mediaKind) => ({
              provider: id,
              kind: mediaKind,
              items: [],
              offset: 0,
              nextPage: 1,
            })),
        );
      session = {
        id: params.searchId,
        request,
        expiresAt: timestamp + STOCK_CURSOR_TTL_MS,
        streams,
        controller: new AbortController(),
        seen: new Set(),
        turn: 0,
        page: 0,
        pending: false,
      };
      sessions.set(owner, session);
    }
    const active = session!;
    active.pending = true;
    try {
      const items: StockAssetItem[] = [];
      const drain = () => {
        while (items.length < limit) {
          let pendingStreams = 0;
          for (let count = 0; count < active.streams.length && items.length < limit; count++) {
            const stream = active.streams[active.turn]!;
            active.turn = (active.turn + 1) % active.streams.length;
            const item = stream.items[stream.offset];
            if (item === undefined) continue;
            stream.offset++;
            pendingStreams++;
            if (!active.seen.has(item.id)) {
              active.seen.add(item.id);
              items.push(item);
            }
          }
          if (pendingStreams === 0) break;
        }
      };
      drain();

      const signal = active.controller.signal;
      if (items.length < limit) {
        const batchSize = Math.max(4, Math.ceil(limit / active.streams.length));
        const needingBatch = active.streams.filter((stream) => stream.nextPage !== undefined);
        const secrets = [...keys.values()];
        await Promise.all(
          needingBatch.map(async (stream) => {
            const key = keys.get(stream.provider);
            const page = stream.nextPage!;
            if (key === undefined) {
              stream.nextPage = undefined;
              stream.error = `No API key configured for ${STOCK_PROVIDER_META[stream.provider].label}.`;
              return;
            }
            try {
              let hasMore = false;
              const batch = await searchSingleProvider(
                stream.provider,
                key,
                query,
                stream.kind,
                batchSize,
                page,
                options.fetchImpl,
                options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
                options.skipDnsCheck !== true && options.fetchImpl === undefined,
                secrets,
                signal,
                (value) => {
                  hasMore = value;
                },
              );
              if (signal.aborted) return;
              stream.items = batch;
              stream.offset = 0;
              stream.nextPage = hasMore ? page + 1 : undefined;
              delete stream.error;
            } catch (error) {
              if (signal.aborted) return;
              stream.error = toSafeStockErrorMessage(error, 'Stock provider request failed.');
              if (
                error instanceof StockProviderHttpError &&
                error.status >= 400 &&
                error.status < 500 &&
                ![408, 425, 429].includes(error.status)
              ) {
                stream.nextPage = undefined;
              }
            }
          }),
        );
        signal.throwIfAborted();
        drain();
      }

      signal.throwIfAborted();
      if (active.expiresAt <= now()) {
        cancel(owner, active.id);
        throw new Error('Stock search expired. Search again to see more results.');
      }

      const hasMore = active.streams.some(
        (stream) => stream.offset < stream.items.length || stream.nextPage !== undefined,
      );
      const nextCursor = hasMore ? randomUUID() : undefined;
      const errors = new Map<StockProviderId, string>();
      for (const stream of active.streams) {
        if (stream.error !== undefined) errors.set(stream.provider, stream.error);
      }
      const result: StockCursorPage = {
        query,
        kind,
        page: ++active.page,
        items: refreshStockPageItems(items),
        configuredProviders: [...keys.keys()],
        providerErrors: [...errors].map(([provider, message]) => ({ provider, message })),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
      if (nextCursor === undefined) delete active.cursor;
      else active.cursor = nextCursor;
      if (params.cursor !== undefined) active.replay = { cursor: params.cursor, result };
      else if (nextCursor === undefined) sessions.delete(owner);
      return result;
    } finally {
      active.pending = false;
    }
  }

  return { search, cancel };
}

export async function testStockProviderKey(
  provider: StockProviderId,
  options: StockFetchOptions & { readonly overrideKey?: string } = {},
): Promise<{ readonly ok: boolean; readonly provider: StockProviderId; readonly message: string }> {
  const key = options.overrideKey?.trim() || resolveStockProviderKey(provider, options).key;
  if (!key) {
    return { ok: false, provider, message: 'No API key configured.' };
  }
  const enforceDns = options.skipDnsCheck !== true && options.fetchImpl === undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const defaultKind: StockSearchKind = STOCK_PROVIDER_META[provider].supports[0]!;
  try {
    const items = await searchSingleProvider(
      provider,
      key,
      'nature',
      defaultKind,
      3,
      1,
      options.fetchImpl,
      timeoutMs,
      enforceDns,
      [key],
      options.signal,
    );
    return {
      ok: true,
      provider,
      message: `Connected (${items.length} sample result${items.length === 1 ? '' : 's'}).`,
    };
  } catch (error) {
    return {
      ok: false,
      provider,
      message: toSafeStockErrorMessage(error, 'Stock provider request failed.'),
    };
  }
}

export function parseStockAssetId(stockId: string): {
  readonly provider: StockProviderId;
  readonly kind: StockMediaKind;
  readonly providerAssetId: string;
} {
  const parts = stockId.trim().split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid stock asset ID. Expected <provider>:<image|video>:<id>.');
  }
  const [provider, kind, providerAssetId] = parts;
  if (!provider || !isStockProviderId(provider)) {
    throw new Error('Unsupported stock provider in stock asset ID.');
  }
  if (kind !== 'image' && kind !== 'video') {
    throw new Error('Unsupported media kind in stock asset ID.');
  }
  if (!providerAssetId || !/^[A-Za-z0-9_-]{1,128}$/.test(providerAssetId)) {
    throw new Error('Invalid provider asset ID.');
  }
  return { provider, kind, providerAssetId };
}

/** Resolve a stockId from session cache or fetch its metadata directly from the provider API. */
export async function resolveStockAssetItem(
  stockId: string,
  options: StockFetchOptions = {},
): Promise<StockAssetItem> {
  const cached = sessionItemCache.get(stockId);
  if (cached !== undefined) return cached;

  const { provider, kind, providerAssetId } = parseStockAssetId(stockId);
  const { key } = resolveStockProviderKey(provider, options);
  if (!key) {
    throw new Error(`No API key configured for ${STOCK_PROVIDER_META[provider].label}.`);
  }
  const enforceDns = options.skipDnsCheck !== true && options.fetchImpl === undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const secrets = collectAllActiveSecrets(options);
  let item: StockAssetItem | undefined;

  if (provider === 'pexels') {
    const url =
      kind === 'image'
        ? `https://api.pexels.com/v1/photos/${encodeURIComponent(providerAssetId)}`
        : `https://api.pexels.com/videos/videos/${encodeURIComponent(providerAssetId)}`;
    const json = (await fetchProviderJson(
      'pexels',
      url,
      { Authorization: key },
      options.fetchImpl,
      timeoutMs,
      enforceDns,
      options.signal,
    )) as Record<string, unknown>;
    item = kind === 'image' ? parsePexelsPhoto(json, secrets) : parsePexelsVideo(json, secrets);
  } else if (provider === 'pixabay') {
    const base = kind === 'image' ? 'https://pixabay.com/api/' : 'https://pixabay.com/api/videos/';
    const json = (await fetchProviderJson(
      'pixabay',
      `${base}?key=${encodeURIComponent(key)}&id=${encodeURIComponent(providerAssetId)}`,
      {},
      options.fetchImpl,
      timeoutMs,
      enforceDns,
      options.signal,
    )) as { hits?: unknown[] };
    const hit = Array.isArray(json.hits)
      ? (json.hits[0] as Record<string, unknown> | undefined)
      : undefined;
    if (hit)
      item = kind === 'image' ? parsePixabayPhoto(hit, secrets) : parsePixabayVideo(hit, secrets);
  } else if (provider === 'unsplash') {
    const json = (await fetchProviderJson(
      'unsplash',
      `https://api.unsplash.com/photos/${encodeURIComponent(providerAssetId)}`,
      { Authorization: `Client-ID ${key}`, 'Accept-Version': 'v1' },
      options.fetchImpl,
      timeoutMs,
      enforceDns,
      options.signal,
    )) as Record<string, unknown>;
    item = parseUnsplashPhoto(json, secrets);
  } else if (provider === 'coverr') {
    const json = (await fetchProviderJson(
      'coverr',
      `https://api.coverr.co/videos/${encodeURIComponent(providerAssetId)}?urls=true`,
      { Authorization: `Bearer ${key}` },
      options.fetchImpl,
      timeoutMs,
      enforceDns,
      options.signal,
    )) as Record<string, unknown>;
    item = parseCoverrVideo(json, secrets);
  }

  if (!item) {
    throw new Error('Requested stock asset could not be found.');
  }
  rememberSessionItems([item]);
  return item;
}

const VALID_MP4_SECOND_BOXES = new Set([
  'moov',
  'mdat',
  'free',
  'skip',
  'wide',
  'pdin',
  'meta',
  'uuid',
]);

/** Strict container-structure magic-byte validator (rejects truncated headers & unrecognized payloads). */
export function detectMimeFromBuffer(buf: Buffer): string | undefined {
  // JPEG: SOI (FF D8 FF) + EOI (FF D9)
  if (
    buf.length >= 6 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff &&
    buf.indexOf(Buffer.from([0xff, 0xd9]), 3) >= 3
  ) {
    return 'image/jpeg';
  }
  // PNG: 8-byte signature + IHDR chunk + IEND chunk
  if (
    buf.length >= 33 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.subarray(12, 16).toString('ascii') === 'IHDR' &&
    buf.indexOf(Buffer.from('IEND', 'ascii'), 16) > 16
  ) {
    return 'image/png';
  }
  // WebP: RIFF <size> WEBP with complete payload
  if (
    buf.length >= 20 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const riffSize = buf.readUInt32LE(4);
    if (riffSize >= 12 && riffSize + 8 <= buf.length) {
      return 'image/webp';
    }
  }
  // MP4 / ISO BMFF: valid `ftyp` box followed by a valid second top-level BMFF box
  if (buf.length >= 20 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const ftypSize = buf.readUInt32BE(0);
    if (ftypSize >= 12 && ftypSize + 8 <= buf.length) {
      const nextBoxType = buf.subarray(ftypSize + 4, ftypSize + 8).toString('ascii');
      if (VALID_MP4_SECOND_BOXES.has(nextBoxType)) {
        return 'video/mp4';
      }
    }
  }
  // WebM / EBML: signature + Segment (18 53 80 67)
  if (
    buf.length >= 16 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3 &&
    buf.indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67]), 4) >= 4
  ) {
    return 'video/webm';
  }
  return undefined;
}

function normalizeMime(raw: string): string {
  const mime = raw.split(';')[0]?.trim().toLowerCase() || '';
  return mime === 'image/jpg' ? 'image/jpeg' : mime;
}

function isDeclaredContentTypeExactMatch(
  declared: string,
  detected: string,
  kind: StockMediaKind,
): boolean {
  const expectedPrefix = kind === 'image' ? 'image/' : 'video/';
  if (!detected.startsWith(expectedPrefix)) return false;
  const norm = normalizeMime(declared);
  if (!norm || norm === 'application/octet-stream' || norm === 'binary/octet-stream') {
    return true;
  }
  return norm === detected;
}

interface CatalogAssetRecord {
  readonly id: string;
  readonly projectId: string;
  readonly kind: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly descriptor: Record<string, unknown>;
  readonly tags: readonly string[];
  readonly createdAt: number;
  readonly cloudBacked: boolean;
  readonly relativePath: string;
  readonly displayName: string;
  readonly sortName: string;
  readonly internal?: boolean;
}

interface CatalogFileShape {
  version: number;
  generatedAt: string;
  counts: { total: number; image: number; video: number; audio: number };
  assets: CatalogAssetRecord[];
}

function defaultAssetLibraryDir(): string {
  return process.env.JOY_MEDIA_ASSET_LIBRARY?.trim() || join(homedir(), 'joy-media-assets');
}

function readConfinedRegularTarget(libraryDir: string, targetPath: string) {
  const resolvedRoot = realpathSync(libraryDir);
  const resolvedParent = realpathSync(dirname(targetPath));
  const relParent = relative(resolvedRoot, resolvedParent);
  if (isAbsolute(relParent) || relParent === '..' || relParent.startsWith(`..${sep}`)) {
    throw new Error('Asset library destination escapes library root.');
  }
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) {
    throw new Error('Refusing to use non-regular file or symlink in asset library.');
  }
  return stat;
}

function saveVerifiedStockOriginal(
  libraryDir: string,
  relativePath: string,
  data: Buffer,
  sha256: string,
): string {
  try {
    const absolutePath = join(libraryDir, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    const existing = readConfinedRegularTarget(libraryDir, absolutePath);
    if (existing !== undefined) {
      if (existing.size !== data.length) {
        throw new Error('Existing content-addressed asset has unexpected checksum.');
      }
      const existingHash = createHash('sha256').update(readFileSync(absolutePath)).digest('hex');
      if (existingHash !== sha256) {
        throw new Error('Existing content-addressed asset has unexpected checksum.');
      }
    } else {
      writeStockFileAtomically(absolutePath, data);
    }
    return absolutePath;
  } catch (error) {
    throw new Error(toSafeStockErrorMessage(error, STOCK_LIBRARY_STORAGE_ERROR));
  }
}

function writeStockFileAtomically(path: string, data: Buffer | string, mode?: number): void {
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, data, { flag: 'wx', mode });
    renameSync(tmpPath, path);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup after a failed write.
    }
    throw error;
  }
}

function isInternalCatalogEntry(entry: CatalogAssetRecord): boolean {
  if (entry.internal === true) return true;
  return (
    Array.isArray(entry.tags) && entry.tags.some((t) => t === 'joy-internal' || t === 'internal')
  );
}

async function upsertLibraryCatalogLocked(
  libraryDir: string,
  entry: CatalogAssetRecord,
  data: Buffer,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const catalogPath = join(libraryDir, 'catalog.json');
  const lockPath = `${catalogPath}.lock`;
  return withSharedExclusiveLock(lockPath, () => {
    if (signal?.aborted) throw new Error('Stock request was canceled.');
    let catalog: CatalogFileShape = {
      version: 1,
      generatedAt: new Date().toISOString(),
      counts: { total: 0, image: 0, video: 0, audio: 0 },
      assets: [],
    };
    if (existsSync(catalogPath)) {
      const st = lstatSync(catalogPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('Asset catalog path is not a regular file.');
      }
      const parsed = JSON.parse(readFileSync(catalogPath, 'utf8')) as Partial<CatalogFileShape>;
      if (!Array.isArray(parsed.assets)) {
        throw new Error('Asset catalog does not contain a valid assets array.');
      }
      catalog = {
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        generatedAt: new Date().toISOString(),
        counts: { total: 0, image: 0, video: 0, audio: 0 },
        assets: [...parsed.assets],
      };
    }
    // Only count visible user entries as alreadyInLibrary; promote hidden internal entries cleanly!
    const existingVisibleIdx = catalog.assets.findIndex(
      (a) => (a.id === entry.id || a.sha256 === entry.sha256) && !isInternalCatalogEntry(a),
    );
    const alreadyInLibrary = existingVisibleIdx >= 0;
    if (!alreadyInLibrary) {
      catalog.assets = catalog.assets.filter(
        (a) => !(a.id === entry.id || a.sha256 === entry.sha256),
      );
      catalog.assets.unshift(entry);
    }
    catalog.generatedAt = new Date().toISOString();
    catalog.counts = {
      total: catalog.assets.length,
      image: catalog.assets.filter((a) => a.kind === 'image').length,
      video: catalog.assets.filter((a) => a.kind === 'video').length,
      audio: catalog.assets.filter((a) => a.kind === 'audio').length,
    };
    // Saving and catalog publication run synchronously under the same lock after
    // the cancellation check, so a queued canceled import cannot leave a blob.
    saveVerifiedStockOriginal(libraryDir, entry.relativePath, data, entry.sha256);
    writeStockFileAtomically(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
    return alreadyInLibrary;
  });
}

/**
 * Downloads a verified cloud stock image/video into the local Asset Library (`joylib-<sha256>`)
 * and atomically updates `catalog.json` under `<library>/catalog.json.lock`.
 */
export async function downloadStockAssetToLibrary(
  input: {
    readonly stockId?: string;
    readonly item?: StockAssetItem;
    readonly libraryDirectory?: string;
  },
  options: StockFetchOptions = {},
): Promise<StockDownloadResult> {
  if (options.signal?.aborted) {
    throw new Error('Stock request was canceled.');
  }
  const enforceDns = options.skipDnsCheck !== true && options.fetchImpl === undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const item =
    input.item ?? (input.stockId ? await resolveStockAssetItem(input.stockId, options) : undefined);
  if (!item) throw new Error('Either stockId or item is required to download a stock asset.');

  // Trigger Unsplash download tracking with strict origin/path validation; always report boolean status for Unsplash.
  let attributionTracked: boolean | undefined;
  if (item.provider === 'unsplash') {
    attributionTracked = false;
    if (
      item.downloadCallbackUrl &&
      isAllowedUnsplashDownloadCallback(item.downloadCallbackUrl, item.providerAssetId)
    ) {
      const unsplashKey = resolveStockProviderKey('unsplash', options).key;
      if (unsplashKey) {
        try {
          const cbRes = await fetchBoundedStockBytes({
            url: item.downloadCallbackUrl,
            headers: { Authorization: `Client-ID ${unsplashKey}`, 'Accept-Version': 'v1' },
            validateUrl: (candidate, hop) =>
              hop === 0 && isAllowedUnsplashDownloadCallback(candidate, item.providerAssetId),
            maxBytes: 64 * 1024,
            timeoutMs: UNSPLASH_CALLBACK_TIMEOUT_MS,
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
            enforceDns,
            allowRedirects: false,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          });
          attributionTracked = cbRes.ok;
        } catch {
          attributionTracked = false;
        }
      }
    }
  }

  let selected = { link: item.downloadUrl, width: item.width, height: item.height };
  let downloadRes: Awaited<ReturnType<typeof fetchBoundedStockBytes>> | undefined;
  const candidates = [
    selected,
    ...(item.provider === 'pexels' && item.kind === 'video' ? (item.downloadAlternates ?? []) : []),
  ].slice(0, 3);
  for (const candidate of candidates) {
    try {
      downloadRes = await fetchBoundedStockBytes({
        url: candidate.link,
        validateUrl: (candidate) => isAllowedStockMediaUrl(candidate, item.provider),
        maxBytes: MAX_DOWNLOAD_BYTES,
        timeoutMs,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        enforceDns,
        allowRedirects: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      selected = candidate;
      break;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== 'Stock response exceeded maximum allowed size.' ||
        candidate === candidates[candidates.length - 1]
      )
        throw error;
    }
  }
  if (!downloadRes) throw new Error('Stock response exceeded maximum allowed size.');
  if (options.signal?.aborted) {
    throw new Error('Stock request was canceled.');
  }
  if (!downloadRes.ok) {
    throw new Error(`Failed to download stock asset (HTTP ${downloadRes.status}).`);
  }
  const data = downloadRes.body;
  if (data.length === 0) {
    throw new Error('Downloaded stock file was empty.');
  }

  const detectedMime = detectMimeFromBuffer(data);
  if (!detectedMime) {
    throw new Error('Downloaded stock payload is not a recognized image or video container.');
  }
  if (!isDeclaredContentTypeExactMatch(downloadRes.contentType, detectedMime, item.kind)) {
    throw new Error('Downloaded stock payload content type did not match its media bytes.');
  }

  const sha256 = createHash('sha256').update(data).digest('hex');
  const assetId = `joylib-${sha256}`;
  const subDir = item.kind === 'image' ? 'images' : 'video';
  const relativePath = `${subDir}/${assetId}`;
  const libraryDir = resolve(input.libraryDirectory || defaultAssetLibraryDir());
  const absolutePath = join(libraryDir, relativePath);

  const durationUs =
    item.kind === 'video' && item.durationSec !== undefined && item.durationSec > 0
      ? Math.round(item.durationSec * 1_000_000)
      : undefined;

  const displayName =
    item.title.trim() || `${STOCK_PROVIDER_META[item.provider].label} ${item.providerAssetId}`;
  const catalogEntry: CatalogAssetRecord = {
    id: assetId,
    projectId: 'joy-media-stock-library',
    kind: item.kind,
    sha256,
    bytes: data.length,
    descriptor: {
      width: selected.width,
      height: selected.height,
      mimeType: detectedMime,
      ...(durationUs !== undefined ? { durationUs } : {}),
    },
    tags: [
      'joy-media-library',
      `category-${item.kind === 'video' ? 'clips' : 'creative-elements'}`,
      `stock-${item.provider}`,
      ...item.tags.filter((t) => t !== 'stock' && t !== item.provider).slice(0, 6),
    ],
    createdAt: Date.now(),
    cloudBacked: false,
    relativePath,
    displayName,
    sortName: displayName.toLowerCase(),
  };

  const alreadyInLibrary = await upsertLibraryCatalogLocked(
    libraryDir,
    catalogEntry,
    data,
    options.signal,
  ).catch((error: unknown) => {
    throw new Error(toSafeStockErrorMessage(error, STOCK_LIBRARY_STORAGE_ERROR));
  });

  return {
    stockId: item.id,
    provider: item.provider,
    assetId,
    sha256,
    bytes: data.length,
    kind: item.kind,
    displayName,
    mimeType: detectedMime,
    relativePath,
    absolutePath,
    width: selected.width,
    height: selected.height,
    ...(durationUs !== undefined ? { durationUs } : {}),
    alreadyInLibrary,
    ...(attributionTracked !== undefined ? { attributionTracked } : {}),
    attribution: {
      provider: item.provider,
      author: item.author,
      ...(item.authorUrl !== undefined ? { authorUrl: item.authorUrl } : {}),
      ...(item.sourceUrl !== undefined ? { sourceUrl: item.sourceUrl } : {}),
    },
  };
}
