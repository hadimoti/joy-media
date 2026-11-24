import type { BrowserAsset } from './control-plane-client.js';

export interface MissingLibraryMediaEntry {
  readonly attempts: number;
  readonly failedAt: number;
  readonly nextRetryAt: number;
}

interface CacheEntry extends MissingLibraryMediaEntry {
  readonly currentAttemptId: number | undefined;
  readonly currentAttemptStartedAt: number | undefined;
  readonly lastFailedAttemptId: number | undefined;
}

export const MISSING_LIBRARY_MEDIA_TTL_MS = 30_000;
export const MISSING_LIBRARY_MEDIA_RETRY_DELAYS_MS = [500, 1_500, 4_000] as const;
export const MAX_MISSING_LIBRARY_MEDIA_ATTEMPTS = MISSING_LIBRARY_MEDIA_RETRY_DELAYS_MS.length + 1;

function opaqueVersion(): string {
  const cryptoApi = globalThis.crypto as Crypto & { randomUUID?: () => string };
  return (
    cryptoApi.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  );
}

export class MissingLibraryMediaCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly urlVersions = new Map<string, string>();
  private nextAttemptId = 0;

  constructor(
    private readonly options: {
      readonly maxEntries?: number;
      readonly ttlMs?: number;
    } = {},
  ) {}

  get(key: string, now = Date.now()): MissingLibraryMediaEntry | undefined {
    const entry = this.readEntry(key, now);
    return entry === undefined || entry.attempts === 0 ? undefined : this.publicEntry(entry);
  }

  beginLibraryAttempt(key: string, now = Date.now()): number {
    const previous = this.readEntry(key, now);
    if (
      previous?.currentAttemptId !== undefined &&
      previous.lastFailedAttemptId !== previous.currentAttemptId &&
      previous.currentAttemptStartedAt !== undefined &&
      now - previous.currentAttemptStartedAt < 10_000
    ) {
      return previous.currentAttemptId;
    }
    const currentAttemptId = ++this.nextAttemptId;
    this.writeEntry(key, {
      attempts: previous?.attempts ?? 0,
      failedAt: previous?.failedAt ?? 0,
      nextRetryAt: previous?.nextRetryAt ?? 0,
      currentAttemptId,
      currentAttemptStartedAt: now,
      lastFailedAttemptId: previous?.lastFailedAttemptId,
    });
    this.bumpUrlVersion(key);
    return currentAttemptId;
  }

  recordFailure(key: string, attemptId?: number, now = Date.now()): MissingLibraryMediaEntry {
    const previous = this.readEntry(key, now);
    if (previous?.lastFailedAttemptId !== undefined && previous.lastFailedAttemptId === attemptId)
      return this.publicEntry(previous);
    if (previous !== undefined && previous.attempts > 0 && now < previous.nextRetryAt)
      return this.publicEntry(previous);
    const attempts = (previous?.attempts ?? 0) + 1;
    const retryDelay =
      attempts >= MAX_MISSING_LIBRARY_MEDIA_ATTEMPTS
        ? (this.options.ttlMs ?? MISSING_LIBRARY_MEDIA_TTL_MS)
        : MISSING_LIBRARY_MEDIA_RETRY_DELAYS_MS[attempts - 1]!;
    const entry: CacheEntry = {
      attempts,
      failedAt: now,
      nextRetryAt: now + retryDelay,
      currentAttemptId: attemptId ?? previous?.currentAttemptId,
      currentAttemptStartedAt: previous?.currentAttemptStartedAt,
      lastFailedAttemptId: attemptId ?? previous?.lastFailedAttemptId,
    };
    this.writeEntry(key, entry);
    return this.publicEntry(entry);
  }

  canTryLibrary(key: string, now = Date.now()): boolean {
    const entry = this.readEntry(key, now);
    return entry === undefined || entry.attempts === 0 || now >= entry.nextRetryAt;
  }

  urlVersion(key: string): string {
    const existing = this.urlVersions.get(key);
    if (existing !== undefined) {
      this.urlVersions.delete(key);
      this.urlVersions.set(key, existing);
      return existing;
    }
    return this.setUrlVersion(key);
  }

  bumpUrlVersion(key: string): string {
    this.urlVersions.delete(key);
    return this.setUrlVersion(key);
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  clearAll(): void {
    this.entries.clear();
    this.urlVersions.clear();
  }

  private readEntry(key: string, now: number): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (
      entry.attempts > 0 &&
      now - entry.failedAt >= (this.options.ttlMs ?? MISSING_LIBRARY_MEDIA_TTL_MS)
    ) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  private writeEntry(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.trim(this.entries);
  }

  private setUrlVersion(key: string): string {
    const version = opaqueVersion();
    this.urlVersions.delete(key);
    this.urlVersions.set(key, version);
    this.trim(this.urlVersions);
    return version;
  }

  private trim<T>(entries: Map<string, T>): void {
    const maxEntries = Math.max(1, this.options.maxEntries ?? 128);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      entries.delete(oldest);
    }
  }

  private publicEntry(entry: CacheEntry): MissingLibraryMediaEntry {
    return {
      attempts: entry.attempts,
      failedAt: entry.failedAt,
      nextRetryAt: entry.nextRetryAt,
    };
  }
}

/** In-memory only: paths and failure state are never persisted or rendered. */
export const missingLibraryMediaCache = new MissingLibraryMediaCache();

/** Identity of the exact library source; changed roots/relinks naturally bypass old misses. */
export function libraryMediaSourceKey(
  asset: Pick<
    BrowserAsset,
    'id' | 'projectId' | 'kind' | 'sha256' | 'bytes' | 'relativePath' | 'descriptor'
  >,
  libraryRoot: string,
): string {
  return JSON.stringify([
    libraryRoot,
    asset.projectId,
    asset.id,
    asset.kind,
    asset.sha256,
    asset.bytes,
    asset.relativePath,
    asset.descriptor.mimeType,
  ]);
}
