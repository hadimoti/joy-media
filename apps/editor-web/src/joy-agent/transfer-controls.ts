export type TransferModality = 'frame' | 'image' | 'audio' | 'video' | 'text' | 'reconstruction-3d';

export type TransferPayloadKind = 'excerpt' | 'full-original' | 'reconstruction-3d';

export interface VisibleTransferRecord {
  readonly recordId: string;
  readonly runId: string;
  readonly host: string;
  readonly modality: TransferModality;
  readonly payloadKind: TransferPayloadKind;
  readonly bytesSent: number;
  readonly remoteBytesSent: number;
  readonly assetIds: readonly string[];
  readonly localOnly: boolean;
  readonly timestamp: string;
}

export type TransferBlockCode =
  | 'RUN_MISMATCH'
  | 'CONSENT_REVOKED'
  | 'FULL_ORIGINAL_OPT_IN_REQUIRED'
  | 'RECONSTRUCTION_LOCAL_ONLY'
  | 'LOCAL_ONLY_POLICY'
  | 'LOCAL_ENDPOINT_HOST_MISMATCH'
  | 'INVALID_TRANSFER_REQUEST'
  | 'EXCERPT_BYTE_LIMIT_EXCEEDED'
  | 'REQUEST_BUDGET_EXCEEDED';

export interface BlockedTransferRecord {
  readonly runId: string;
  readonly host: string;
  readonly modality: TransferModality;
  readonly payloadKind: TransferPayloadKind;
  readonly attemptedBytes: number;
  readonly code: TransferBlockCode;
  readonly reason: string;
  readonly timestamp: string;
}

function isValidPort(portText: string): boolean {
  if (!/^\d{1,5}$/.test(portText)) return false;
  const port = Number(portText);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

function isLoopbackIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  return octets[0] === 127;
}

/**
 * Strictly verifies that an endpoint claiming `isLocalEndpoint: true` targets
 * a real loopback host (`localhost`, `127.0.0.0/8`, `[::1]`) or local worker.
 */
export function isLoopbackOrLocalHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  if (trimmed === 'local://worker' || trimmed === 'local-worker') return true;
  if (trimmed === '::1' || trimmed === '[::1]') return true;
  if (trimmed.startsWith('[::1]:')) {
    return isValidPort(trimmed.slice(6));
  }
  const colonIdx = trimmed.indexOf(':');
  const hostname = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
  if (colonIdx !== -1 && !isValidPort(trimmed.slice(colonIdx + 1))) {
    return false;
  }
  return hostname === 'localhost' || isLoopbackIpv4(hostname);
}

export interface TransferAuthorizationRequest {
  readonly runId: string;
  readonly host: string;
  readonly modality: TransferModality;
  readonly payloadKind: TransferPayloadKind;
  readonly bytes: number;
  readonly assetIds: readonly string[];
  readonly isLocalEndpoint?: boolean;
  readonly now?: string;
}

export type TransferAuthorizationResult =
  | {
      readonly allowed: true;
      readonly record: VisibleTransferRecord;
      readonly totalBytesSent: number;
      readonly totalRemoteBytesSent: number;
    }
  | {
      readonly allowed: false;
      readonly code: BlockedTransferRecord['code'];
      readonly bytesSent: 0;
      readonly reason: string;
    };

export interface TransferControlSummary {
  readonly runId: string;
  readonly projectId: string;
  readonly allowFullOriginalMedia: boolean;
  readonly allowRemoteTransfer: boolean;
  readonly neverSendFramesToRemoteModel: boolean;
  readonly revoked: boolean;
  readonly revocationReason?: string;
  readonly totalBytesSent: number;
  readonly totalRemoteBytesSent: number;
  readonly reconstructionRemoteBytesSent: number;
  readonly hostsContacted: readonly string[];
  readonly excerptTransfers: number;
  readonly fullOriginalTransfers: number;
  readonly blockedAttempts: number;
}

export interface TransferControlGuardOptions {
  readonly runId: string;
  readonly projectId: string;
  readonly allowRemoteTransfer?: boolean;
  readonly neverSendFramesToRemoteModel?: boolean;
  readonly allowFullOriginalMedia?: boolean;
  readonly maxExcerptBytes?: number;
  readonly maxTotalRemoteBytes?: number;
  readonly maxRequests?: number;
}

const DEFAULT_MAX_EXCERPT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_REMOTE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_REQUESTS = 64;

/**
 * Excerpt-by-default privacy and egress guard for JOY Media runs (JOY-09).
 *
 * - Remote connections send only bounded selected excerpts by default.
 * - Full original media transfer is refused unless explicitly opted in for the run.
 * - Local/3D reconstruction strictly enforces 0 remote egress bytes.
 * - Revoking consent mid-run immediately blocks any further bytes from leaving.
 */
export class TransferControlGuard {
  readonly runId: string;
  readonly projectId: string;
  #allowRemoteTransfer: boolean;
  #neverSendFramesToRemoteModel: boolean;
  #allowFullOriginalMedia: boolean;
  #optedInAssetIds: ReadonlySet<string> | undefined;
  readonly #maxExcerptBytes: number;
  readonly #maxTotalRemoteBytes: number;
  readonly #maxRequests: number;
  #revoked = false;
  #revocationReason: string | undefined;
  #sequence = 0;
  readonly #records: VisibleTransferRecord[] = [];
  readonly #blocked: BlockedTransferRecord[] = [];

  constructor(options: TransferControlGuardOptions) {
    if (options.runId.trim().length === 0 || options.projectId.trim().length === 0) {
      throw new Error('TransferControlGuard requires non-empty runId and projectId.');
    }
    this.runId = options.runId;
    this.projectId = options.projectId;
    this.#allowRemoteTransfer = options.allowRemoteTransfer ?? true;
    this.#neverSendFramesToRemoteModel = options.neverSendFramesToRemoteModel ?? false;
    this.#allowFullOriginalMedia = options.allowFullOriginalMedia === true;
    this.#maxExcerptBytes = options.maxExcerptBytes ?? DEFAULT_MAX_EXCERPT_BYTES;
    this.#maxTotalRemoteBytes = options.maxTotalRemoteBytes ?? DEFAULT_MAX_TOTAL_REMOTE_BYTES;
    this.#maxRequests = options.maxRequests ?? DEFAULT_MAX_REQUESTS;
  }

  setFullOriginalOptIn(input: {
    readonly enabled: boolean;
    readonly grantedByUser: boolean;
    readonly runId: string;
    readonly assetIds?: readonly string[];
  }): void {
    if (input.runId !== this.runId) {
      throw new Error('Full-original opt-in runId mismatch.');
    }
    if (!input.enabled || !input.grantedByUser) {
      this.#allowFullOriginalMedia = false;
      this.#optedInAssetIds = undefined;
      return;
    }
    if (this.#revoked) {
      throw new Error('Cannot enable full-original egress after consent revocation.');
    }
    if (input.assetIds !== undefined && input.assetIds.length === 0) {
      throw new Error('Full-original asset opt-in cannot specify an empty asset list.');
    }
    this.#allowFullOriginalMedia = true;
    this.#optedInAssetIds = input.assetIds !== undefined ? new Set(input.assetIds) : undefined;
  }

  revokeConsent(reason = 'User revoked transfer consent mid-run.'): void {
    this.#revoked = true;
    this.#revocationReason = reason;
    this.#allowFullOriginalMedia = false;
    this.#optedInAssetIds = undefined;
  }

  isRevoked(): boolean {
    return this.#revoked;
  }

  authorizeAndRecordTransfer(request: TransferAuthorizationRequest): TransferAuthorizationResult {
    const timestamp = request.now ?? new Date().toISOString();
    const isLocal = request.isLocalEndpoint === true;
    const validBytes =
      typeof request.bytes === 'number' && Number.isFinite(request.bytes) && request.bytes >= 0;
    const safeBytes = validBytes ? Math.floor(request.bytes) : 0;

    const block = (
      code: BlockedTransferRecord['code'],
      reason: string,
    ): TransferAuthorizationResult => {
      this.#blocked.push(
        Object.freeze({
          runId: request.runId,
          host: request.host,
          modality: request.modality,
          payloadKind: request.payloadKind,
          attemptedBytes: safeBytes,
          code,
          reason,
          timestamp,
        }),
      );
      return { allowed: false, code, bytesSent: 0, reason };
    };

    if (!validBytes) {
      return block(
        'INVALID_TRANSFER_REQUEST',
        'Transfer byte count must be a non-negative finite number.',
      );
    }
    if (request.runId !== this.runId) {
      return block('RUN_MISMATCH', 'Transfer request runId does not match the active run.');
    }
    if (this.#revoked) {
      return block(
        'CONSENT_REVOKED',
        this.#revocationReason ?? 'Transfer consent was revoked; zero bytes sent.',
      );
    }
    if (isLocal && !isLoopbackOrLocalHost(request.host)) {
      return block(
        'LOCAL_ENDPOINT_HOST_MISMATCH',
        `Host '${request.host}' is not a valid local or loopback endpoint.`,
      );
    }
    if (request.payloadKind === 'reconstruction-3d' || request.modality === 'reconstruction-3d') {
      if (!isLocal) {
        return block(
          'RECONSTRUCTION_LOCAL_ONLY',
          '3D and local reconstruction strictly forbid remote media egress (0 bytes permitted).',
        );
      }
    }
    if (!isLocal && !this.#allowRemoteTransfer) {
      return block('LOCAL_ONLY_POLICY', 'Local-only privacy mode blocks remote transfers.');
    }
    if (
      !isLocal &&
      this.#neverSendFramesToRemoteModel &&
      (request.modality === 'frame' || request.modality === 'image' || request.modality === 'video')
    ) {
      return block(
        'LOCAL_ONLY_POLICY',
        'Policy forbids sending visual frames or media to a remote model.',
      );
    }
    if (request.payloadKind === 'full-original') {
      if (!this.#allowFullOriginalMedia) {
        return block(
          'FULL_ORIGINAL_OPT_IN_REQUIRED',
          'Full original media transfer is refused by default; only selected excerpts may be sent without explicit opt-in.',
        );
      }
      if (
        !Array.isArray(request.assetIds) ||
        request.assetIds.length === 0 ||
        request.assetIds.some((id) => typeof id !== 'string' || id.trim().length === 0)
      ) {
        return block(
          'FULL_ORIGINAL_OPT_IN_REQUIRED',
          'Full original media transfer requires non-empty opted-in asset IDs.',
        );
      }
      if (
        this.#optedInAssetIds !== undefined &&
        request.assetIds.some((id) => !this.#optedInAssetIds!.has(id))
      ) {
        return block(
          'FULL_ORIGINAL_OPT_IN_REQUIRED',
          'Requested original asset ID is outside the explicitly consented scope.',
        );
      }
    }
    if (!isLocal && request.payloadKind === 'excerpt' && safeBytes > this.#maxExcerptBytes) {
      return block(
        'EXCERPT_BYTE_LIMIT_EXCEEDED',
        `Excerpt size (${safeBytes} B) exceeds maximum bounded excerpt size (${this.#maxExcerptBytes} B).`,
      );
    }
    if (!isLocal && this.#records.filter((r) => !r.localOnly).length >= this.#maxRequests) {
      return block('REQUEST_BUDGET_EXCEEDED', 'Run transfer request budget exhausted.');
    }

    const remoteBytesSent = isLocal ? 0 : safeBytes;
    const currentRemote = this.#records.reduce((acc, item) => acc + item.remoteBytesSent, 0);
    if (!isLocal && currentRemote + remoteBytesSent > this.#maxTotalRemoteBytes) {
      return block(
        'EXCERPT_BYTE_LIMIT_EXCEEDED',
        'Transfer exceeds total remote egress byte budget for this run.',
      );
    }

    this.#sequence += 1;
    const record: VisibleTransferRecord = Object.freeze({
      recordId: `${this.runId}-tx-${this.#sequence}`,
      runId: this.runId,
      host: request.host,
      modality: request.modality,
      payloadKind: request.payloadKind,
      bytesSent: safeBytes,
      remoteBytesSent,
      assetIds: Object.freeze([...request.assetIds]),
      localOnly: isLocal,
      timestamp,
    });
    this.#records.push(record);

    const summary = this.getSummary();
    return {
      allowed: true,
      record,
      totalBytesSent: summary.totalBytesSent,
      totalRemoteBytesSent: summary.totalRemoteBytesSent,
    };
  }

  getTransferRecords(): readonly VisibleTransferRecord[] {
    return Object.freeze([...this.#records]);
  }

  getBlockedAttempts(): readonly BlockedTransferRecord[] {
    return Object.freeze([...this.#blocked]);
  }

  getSummary(): TransferControlSummary {
    const totalBytesSent = this.#records.reduce((sum, item) => sum + item.bytesSent, 0);
    const totalRemoteBytesSent = this.#records.reduce((sum, item) => sum + item.remoteBytesSent, 0);
    const reconstructionRemoteBytesSent = this.#records
      .filter(
        (item) => item.payloadKind === 'reconstruction-3d' || item.modality === 'reconstruction-3d',
      )
      .reduce((sum, item) => sum + item.remoteBytesSent, 0);
    const hostsContacted = [
      ...new Set(this.#records.filter((r) => !r.localOnly).map((r) => r.host)),
    ];

    return Object.freeze({
      runId: this.runId,
      projectId: this.projectId,
      allowFullOriginalMedia: this.#allowFullOriginalMedia,
      allowRemoteTransfer: this.#allowRemoteTransfer,
      neverSendFramesToRemoteModel: this.#neverSendFramesToRemoteModel,
      revoked: this.#revoked,
      ...(this.#revocationReason === undefined ? {} : { revocationReason: this.#revocationReason }),
      totalBytesSent,
      totalRemoteBytesSent,
      reconstructionRemoteBytesSent,
      hostsContacted: Object.freeze(hostsContacted),
      excerptTransfers: this.#records.filter((r) => r.payloadKind === 'excerpt').length,
      fullOriginalTransfers: this.#records.filter((r) => r.payloadKind === 'full-original').length,
      blockedAttempts: this.#blocked.length,
    });
  }
}

export type UsageRouteKind = 'disabled' | 'local' | 'subscription' | 'paid' | 'unknown';

export interface UsageLedgerEntry {
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly lastRequestId: string;
  readonly connectionId: string;
  readonly routeKind: UsageRouteKind;
  readonly capability: string;
  readonly modelId: string;
  readonly billable: boolean | null;
  readonly estimatedCostUsd: number | null;
  readonly attempts: number;
  readonly retryAttempts: number;
  readonly outcome: 'skipped-disabled' | 'succeeded' | 'failed' | 'cancelled';
  readonly fingerprint: string;
  readonly updatedAt: string;
}

export interface RunUsageSummary {
  readonly runId: string;
  readonly billableJobs: number;
  readonly disabledOrLocalJobs: number;
  readonly subscriptionJobs: number;
  readonly unknownJobs: number;
  readonly totalAttempts: number;
  readonly retryAttempts: number;
  readonly estimatedCostUsd: number | null;
  readonly records: readonly UsageLedgerEntry[];
}

export class UsageLedgerConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT' as const;
  constructor(idempotencyKey: string) {
    super(
      `Usage ledger idempotency key '${idempotencyKey}' was reused with a different request fingerprint.`,
    );
    this.name = 'UsageLedgerConflictError';
  }
}

export interface UsageLedgerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const AGENT_RUN_USAGE_LEDGER_KEY = 'joy-media.agent-run-usage-ledger.v1';

/**
 * Idempotent per-run cost and usage ledger (OF-034).
 *
 * - Disabled and local routes always record 0 billable jobs and $0.00 cost.
 * - Paid routes record 1 billable job per unique `(runId, idempotencyKey)`.
 * - Retrying an existing request keeps `billableJobs` at exactly 1 while
 *   counting retry attempts separately.
 */
export class AgentRunUsageLedger {
  readonly #records = new Map<string, UsageLedgerEntry>();
  readonly #storage: UsageLedgerStorage | undefined;

  constructor(storage?: UsageLedgerStorage) {
    this.#storage = storage;
    if (storage !== undefined) {
      const raw = storage.getItem(AGENT_RUN_USAGE_LEDGER_KEY);
      if (raw !== null) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (isUsageLedgerEntry(item)) {
                this.#records.set(entryKey(item.runId, item.idempotencyKey), item);
              }
            }
          }
        } catch {
          // Malformed persisted usage cache is ignored cleanly rather than inflating counts.
        }
      }
    }
  }

  recordJobDispatch(input: {
    readonly runId: string;
    readonly requestId: string;
    readonly idempotencyKey: string;
    readonly connectionId: string;
    readonly routeKind: UsageRouteKind;
    readonly capability: string;
    readonly modelId: string;
    readonly estimatedCostUsd: number;
    readonly outcome: UsageLedgerEntry['outcome'];
    readonly now?: string;
  }): UsageLedgerEntry {
    if (!Number.isFinite(input.estimatedCostUsd) || input.estimatedCostUsd < 0) {
      throw new RangeError('estimatedCostUsd must be a non-negative finite number.');
    }
    const key = entryKey(input.runId, input.idempotencyKey);
    const billable =
      input.routeKind === 'unknown'
        ? null
        : input.routeKind === 'paid' && input.outcome !== 'skipped-disabled';
    const effectiveCost = billable === null ? null : billable ? input.estimatedCostUsd : 0;
    const fingerprint = `${input.connectionId}|${input.routeKind}|${input.capability}|${input.modelId}|${effectiveCost === null ? 'unknown' : effectiveCost.toFixed(6)}`;
    const now = input.now ?? new Date().toISOString();

    const existing = this.#records.get(key);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new UsageLedgerConflictError(input.idempotencyKey);
      }
      const retried: UsageLedgerEntry = Object.freeze({
        ...existing,
        lastRequestId: input.requestId,
        attempts: existing.attempts + 1,
        retryAttempts: existing.retryAttempts + 1,
        outcome: input.outcome,
        updatedAt: now,
      });
      this.commitRecordAtomically(key, retried);
      return retried;
    }

    const created: UsageLedgerEntry = Object.freeze({
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      lastRequestId: input.requestId,
      connectionId: input.connectionId,
      routeKind: input.routeKind,
      capability: input.capability,
      modelId: input.modelId,
      billable,
      estimatedCostUsd: effectiveCost,
      attempts: 1,
      retryAttempts: 0,
      outcome: input.outcome,
      fingerprint,
      updatedAt: now,
    });
    this.commitRecordAtomically(key, created);
    return created;
  }

  getRunSummary(runId: string): RunUsageSummary {
    const records = [...this.#records.values()].filter((item) => item.runId === runId);
    const billableJobs = records.filter((item) => item.billable).length;
    const disabledOrLocalJobs = records.filter(
      (item) => item.routeKind === 'disabled' || item.routeKind === 'local',
    ).length;
    const subscriptionJobs = records.filter((item) => item.routeKind === 'subscription').length;
    const unknownJobs = records.filter((item) => item.routeKind === 'unknown').length;
    const totalAttempts = records.reduce((sum, item) => sum + item.attempts, 0);
    const retryAttempts = records.reduce((sum, item) => sum + item.retryAttempts, 0);
    const estimatedCostUsd =
      unknownJobs > 0
        ? null
        : Number(
            records
              .reduce((sum, item) => sum + (item.billable ? (item.estimatedCostUsd ?? 0) : 0), 0)
              .toFixed(6),
          );

    return Object.freeze({
      runId,
      billableJobs,
      disabledOrLocalJobs,
      subscriptionJobs,
      unknownJobs,
      totalAttempts,
      retryAttempts,
      estimatedCostUsd,
      records: Object.freeze(records),
    });
  }

  private commitRecordAtomically(key: string, entry: UsageLedgerEntry): void {
    const previous = this.#records.get(key);
    this.#records.set(key, entry);
    try {
      if (this.#storage !== undefined) {
        this.#storage.setItem(
          AGENT_RUN_USAGE_LEDGER_KEY,
          JSON.stringify([...this.#records.values()]),
        );
      }
    } catch (error) {
      if (previous === undefined) {
        this.#records.delete(key);
      } else {
        this.#records.set(key, previous);
      }
      throw error;
    }
  }
}

function entryKey(runId: string, idempotencyKey: string): string {
  return `${runId}\0${idempotencyKey}`;
}

function isUsageLedgerEntry(value: unknown): value is UsageLedgerEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Partial<UsageLedgerEntry>;
  return (
    typeof r.runId === 'string' &&
    r.runId.length > 0 &&
    typeof r.idempotencyKey === 'string' &&
    r.idempotencyKey.length > 0 &&
    typeof r.lastRequestId === 'string' &&
    r.lastRequestId.length > 0 &&
    typeof r.connectionId === 'string' &&
    r.connectionId.length > 0 &&
    (r.routeKind === 'disabled' ||
      r.routeKind === 'local' ||
      r.routeKind === 'subscription' ||
      r.routeKind === 'paid' ||
      r.routeKind === 'unknown') &&
    typeof r.capability === 'string' &&
    r.capability.length > 0 &&
    typeof r.modelId === 'string' &&
    (r.routeKind === 'unknown'
      ? r.billable === null && r.estimatedCostUsd === null
      : typeof r.billable === 'boolean' &&
        typeof r.estimatedCostUsd === 'number' &&
        Number.isFinite(r.estimatedCostUsd) &&
        r.estimatedCostUsd >= 0) &&
    typeof r.attempts === 'number' &&
    Number.isSafeInteger(r.attempts) &&
    r.attempts >= 1 &&
    typeof r.retryAttempts === 'number' &&
    Number.isSafeInteger(r.retryAttempts) &&
    r.retryAttempts >= 0 &&
    (r.outcome === 'skipped-disabled' ||
      r.outcome === 'succeeded' ||
      r.outcome === 'failed' ||
      r.outcome === 'cancelled') &&
    typeof r.fingerprint === 'string' &&
    r.fingerprint.length > 0 &&
    typeof r.updatedAt === 'string' &&
    r.updatedAt.length > 0
  );
}
