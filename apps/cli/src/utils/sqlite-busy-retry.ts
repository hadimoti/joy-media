import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** Bounded SQLite busy timeout used across CLI/MCP host handles so lock contention fails promptly. */
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 2_500;

const BUSY_MESSAGE_RE = /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/iu;

/** Returns true when an error represents SQLite lock contention (`SQLITE_BUSY` / `SQLITE_LOCKED`). */
export function isSqliteBusyError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  if (typeof error === 'object') {
    const rec = error as {
      readonly errcode?: unknown;
      readonly code?: unknown;
      readonly errstr?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
    };
    if (rec.errcode === 5 || rec.errcode === 6) return true;
    if (typeof rec.code === 'string' && /^(?:SQLITE_BUSY|SQLITE_LOCKED)$/iu.test(rec.code)) {
      return true;
    }
    if (typeof rec.errstr === 'string' && BUSY_MESSAGE_RE.test(rec.errstr)) return true;
    if (typeof rec.message === 'string' && BUSY_MESSAGE_RE.test(rec.message)) return true;
    if (rec.cause !== undefined && rec.cause !== error && isSqliteBusyError(rec.cause)) return true;
  }
  return typeof error === 'string' && BUSY_MESSAGE_RE.test(error);
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(delayMs: number): void {
  if (delayMs <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, delayMs);
}

/**
 * Runs a synchronous SQLite operation with bounded exponential backoff on transient `SQLITE_BUSY`.
 * Total retry sleep is strictly capped (`maxTotalMs`, default 3000 ms) so calls never stall.
 */
export function runWithSqliteBusyRetrySync<T>(
  fn: () => T,
  options: {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly maxTotalMs?: number;
  } = {},
): T {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const baseDelayMs = Math.max(10, options.baseDelayMs ?? 50);
  const maxTotalMs = Math.max(50, options.maxTotalMs ?? 3_000);
  const deadline = Date.now() + maxTotalMs;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      lastError = error;
      const remaining = deadline - Date.now();
      if (attempt + 1 >= maxAttempts || remaining <= 0) break;
      const delay = Math.min(remaining, baseDelayMs * Math.pow(2, attempt));
      sleepSyncMs(delay);
    }
  }
  throw lastError;
}

/**
 * Runs an async SQLite operation with bounded exponential backoff on transient `SQLITE_BUSY`.
 * Total retry sleep is strictly capped (`maxTotalMs`, default 3000 ms) so calls never stall.
 */
export async function runWithSqliteBusyRetry<T>(
  fn: () => Promise<T> | T,
  options: {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly maxTotalMs?: number;
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const baseDelayMs = Math.max(10, options.baseDelayMs ?? 50);
  const maxTotalMs = Math.max(50, options.maxTotalMs ?? 3_000);
  const deadline = Date.now() + maxTotalMs;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      lastError = error;
      const remaining = deadline - Date.now();
      if (attempt + 1 >= maxAttempts || remaining <= 0) break;
      const delay = Math.min(remaining, baseDelayMs * Math.pow(2, attempt));
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
    }
  }
  throw lastError;
}

/**
 * Switches a SQLite database into WAL journal mode ONLY when it is not already in WAL mode,
 * avoiding redundant exclusive lock acquisition on steady-state opens.
 */
export function ensureWalJournalModeIfNeeded(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA journal_mode').get() as
    { readonly journal_mode?: unknown } | undefined;
  const current = typeof row?.journal_mode === 'string' ? row.journal_mode.toLowerCase() : '';
  if (current !== 'wal') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
}

/**
 * Performs a non-blocking passive WAL checkpoint when a `-wal` sidecar exists and closes the
 * handle cleanly. Never throws and never stalls if another reader is active.
 */
export function checkpointSqliteWalQuietly(sqlitePath: string): void {
  if (!existsSync(sqlitePath) || !existsSync(`${sqlitePath}-wal`)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sqlitePath, { timeout: 1_000 });
    db.exec('PRAGMA busy_timeout = 1000;');
    db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch {
    // Non-blocking cleanup: ignore busy or read-only catalog databases.
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close cleanup errors
    }
  }
}
