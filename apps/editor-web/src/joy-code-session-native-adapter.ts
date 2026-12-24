import {
  isJoyCodeSessionReceiptCapacity,
  JOY_CODE_SESSION_RECEIPT_LIMIT,
  validateJoyCodeProjectSessionRecord,
  type BrowserKeyValueStore,
  type JoyCodeProjectSessionContract,
  type JoyCodeSessionReceiptCapacity,
} from '@joy-media/project-persistence';

export { JOY_CODE_SESSION_RECEIPT_LIMIT, type JoyCodeSessionReceiptCapacity };

/** Two-stage saved turns consume one receipt for the user row and one for the terminal row. */
export const JOY_CODE_TURN_REQUIRED_RECEIPTS = 2 as const;
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import { joyCodeConversationKey, parseJoyCodeConversation } from './joy-code-conversation.js';
import type {
  JoyCodeSessionMigrationAdapter,
  JoyCodeSessionMigrationRequest,
} from './joy-code-session-contract.js';

export interface JoyCodeNativeProjectHead {
  readonly browserProjectId: string;
  readonly catalogProjectId: string;
  readonly projectRevision: string;
  /** Required only when the browser source and native catalog use different IDs. */
  readonly mappingVerified?: boolean;
}

export interface JoyCodeSessionNativeReadRequest {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly sessionId: string;
  readonly expectedProjectRevision: string;
}

export interface JoyCodeSessionNativeCommitRequest extends JoyCodeSessionNativeReadRequest {
  readonly expectedSessionRevision: string | null;
  readonly sessionRevision: string;
  readonly operationId: string;
  readonly record: JoyCodeProjectSessionContract;
}

export interface JoyCodeSessionNativeTransport {
  read(request: JoyCodeSessionNativeReadRequest): Promise<unknown>;
  commit(request: JoyCodeSessionNativeCommitRequest): Promise<unknown>;
}

export interface JoyCodeProjectSessionNativeReadRequest {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly expectedProjectRevision: string;
}

export interface JoyCodeProjectSessionNativeCommitRequest extends JoyCodeProjectSessionNativeReadRequest {
  readonly expectedIndexRevision: string | null;
  readonly indexRevision: string;
  readonly operationId: string;
  readonly record: JoyCodeProjectSessionContract;
}

export interface JoyCodeProjectSessionNativeRecoveryRequest extends JoyCodeProjectSessionNativeReadRequest {
  readonly fingerprint: string;
  readonly indexRevision: string;
  readonly operationId: string;
  readonly record: JoyCodeProjectSessionContract;
}

/** Project-wide CAS API for ordinary session-index, lifecycle, and event-page writes. */
export interface JoyCodeProjectSessionNativeTransport {
  readProject(request: JoyCodeProjectSessionNativeReadRequest): Promise<unknown>;
  commitProject(request: JoyCodeProjectSessionNativeCommitRequest): Promise<unknown>;
  inspectCorruption(request: JoyCodeProjectSessionNativeReadRequest): Promise<unknown>;
  recoverProject(request: JoyCodeProjectSessionNativeRecoveryRequest): Promise<unknown>;
}

export interface JoyCodeProjectSessionNativeHost {
  readonly browserProjectId: string;
  readonly catalogProjectId: string;
  readProject(): Promise<unknown>;
  inspectCorruption(): Promise<{ readonly projectRevision: string; readonly result: unknown }>;
  recoverProject(
    request: Omit<JoyCodeProjectSessionNativeRecoveryRequest, 'schemaVersion' | 'projectId'> & {
      readonly assertSourceCurrent?: () => void;
    },
  ): Promise<unknown>;
  commitProject(
    request: Omit<
      JoyCodeProjectSessionNativeCommitRequest,
      'schemaVersion' | 'projectId' | 'expectedProjectRevision'
    > & {
      readonly expectedProjectRevision?: string;
    },
  ): Promise<unknown>;
}

export type JoyCodeProjectSessionNativeReadResult =
  | {
      readonly status: 'ready';
      readonly projectId: string;
      readonly projectRevision: string;
      readonly indexRevision: string | null;
      readonly record: JoyCodeProjectSessionContract;
      readonly receiptCapacity?: JoyCodeSessionReceiptCapacity;
    }
  | {
      readonly status: 'missing';
      readonly projectId: string;
      readonly projectRevision: string;
      readonly receiptCapacity?: JoyCodeSessionReceiptCapacity;
    }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | { readonly status: 'project-missing' }
  | { readonly status: 'corrupt' }
  | { readonly status: 'unavailable' };

export type JoyCodeProjectReceiptCapacityCheck =
  | {
      readonly ok: true;
      readonly status: 'ready' | 'missing';
      readonly projectRevision: string;
      readonly indexRevision: string | null;
      readonly record?: JoyCodeProjectSessionContract;
      readonly receiptCapacity: JoyCodeSessionReceiptCapacity;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'insufficient-capacity'
        | 'missing-capacity'
        | 'corrupt'
        | 'stale-project'
        | 'project-missing'
        | 'unavailable';
      readonly receiptCapacity?: JoyCodeSessionReceiptCapacity;
      readonly currentProjectRevision?: string;
    };

export interface JoyCodeTurnPersistenceIds {
  readonly turnId: string;
  readonly userMessageId: string;
  readonly terminalMessageId: string;
  readonly userOperationId: string;
  readonly userIndexRevision: string;
  readonly terminalOperationId: string;
  readonly terminalIndexRevision: string;
}

export interface JoyCodeProjectExactCommitOptions {
  readonly host: Pick<
    JoyCodeProjectSessionNativeHost,
    'browserProjectId' | 'catalogProjectId' | 'readProject' | 'commitProject'
  >;
  readonly expectedProjectRevision?: string;
  readonly expectedIndexRevision: string | null;
  readonly indexRevision: string;
  readonly operationId: string;
  readonly record: JoyCodeProjectSessionContract;
  readonly isCurrent?: () => boolean;
}

export type JoyCodeProjectExactCommitResult =
  | {
      readonly status: 'committed' | 'replayed';
      readonly indexRevision: string;
      readonly recoveredByReadback: boolean;
      readonly receiptCapacity?: JoyCodeSessionReceiptCapacity;
    }
  | { readonly status: 'stale'; readonly currentIndexRevision: string | null }
  | { readonly status: 'stale-project'; readonly currentProjectRevision: string }
  | { readonly status: 'conflict' }
  | { readonly status: 'corrupt' }
  | { readonly status: 'project-missing' }
  | { readonly status: 'receipt-limit-reached' }
  | {
      readonly status: 'uncertain';
      readonly reason:
        'scope-changed' | 'readback-unavailable' | 'retry-failed' | 'unexpected-response';
    };

export interface JoyCodeSessionDesktopBridge {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
}

/** Renderer client for the real versioned Desktop IPC channels. */
export function createDesktopJoyCodeSessionNativeTransport(
  bridge: JoyCodeSessionDesktopBridge,
): JoyCodeSessionNativeTransport {
  return {
    read: (request) => bridge.invoke('desktop.joy-code.session.read', request),
    commit: (request) => bridge.invoke('desktop.joy-code.session.commit', request),
  };
}

export function createDesktopJoyCodeProjectSessionNativeTransport(
  bridge: JoyCodeSessionDesktopBridge,
): JoyCodeProjectSessionNativeTransport {
  return {
    readProject: (request) => bridge.invoke('desktop.joy-code.project.read', request),
    commitProject: (request) => bridge.invoke('desktop.joy-code.project.commit', request),
    inspectCorruption: (request) =>
      bridge.invoke('desktop.joy-code.project.inspect-corruption', request),
    recoverProject: (request) => bridge.invoke('desktop.joy-code.project.recover', request),
  };
}

/** Rechecks the verified project mapping and native head before every session operation. */
export function createDesktopJoyCodeProjectSessionNativeHost(options: {
  readonly bridge: JoyCodeSessionDesktopBridge;
  readonly browserProjectId: string;
  readonly catalogProjectId: string;
  readonly resolveNativeHead: () => Promise<JoyCodeNativeProjectHead>;
}): JoyCodeProjectSessionNativeHost {
  const transport = createDesktopJoyCodeProjectSessionNativeTransport(options.bridge);
  // Lazily track the latest server-reported projectRevision so concurrent `joy_edit`
  // timeline advances never stall unfenced chat session reads or commits (`S9-ui`).
  let lastResolvedHeadRevision: string | undefined;
  let serverObservedProjectRevision: string | undefined;
  const resolveHead = async (): Promise<JoyCodeNativeProjectHead> => {
    const head = await options.resolveNativeHead();
    if (
      !isProjectId(head.browserProjectId) ||
      head.browserProjectId !== options.browserProjectId ||
      !isProjectId(head.catalogProjectId) ||
      head.catalogProjectId !== options.catalogProjectId ||
      !isRevision(head.projectRevision) ||
      (head.browserProjectId !== head.catalogProjectId && head.mappingVerified !== true)
    )
      throw new Error('Native Joy Code project scope could not be verified.');
    if (head.projectRevision !== lastResolvedHeadRevision) {
      lastResolvedHeadRevision = head.projectRevision;
      serverObservedProjectRevision = undefined;
    }
    return head;
  };
  return {
    browserProjectId: options.browserProjectId,
    catalogProjectId: options.catalogProjectId,
    async readProject() {
      const read = async () => {
        const head = await resolveHead();
        const response = await transport.readProject({
          schemaVersion: 1,
          projectId: head.catalogProjectId,
          expectedProjectRevision: serverObservedProjectRevision ?? head.projectRevision,
        });
        return { head, response };
      };
      // Autosave or live joy_edit bursts can advance the head between inspecting it and reading
      // the session index (BUG-P11-JC-14 / S9-ui); lazily adopt currentProjectRevision and retry.
      let { head, response } = await read();
      for (
        let retryAttempt = 0;
        isRecord(response) && response.status === 'stale-project' && retryAttempt < 5;
        retryAttempt += 1
      ) {
        if (isRevision(response.currentProjectRevision)) {
          serverObservedProjectRevision = response.currentProjectRevision;
        }
        ({ head, response } = await read());
      }
      if (
        isRecord(response) &&
        (response.status === 'ready' || response.status === 'missing') &&
        (response.projectId !== head.catalogProjectId || !isRevision(response.projectRevision))
      )
        throw new Error('Native Joy Code session readback is outside the verified project head.');
      if (
        isRecord(response) &&
        (response.status === 'ready' || response.status === 'missing') &&
        isRevision(response.projectRevision)
      ) {
        serverObservedProjectRevision =
          response.projectRevision === head.projectRevision ? undefined : response.projectRevision;
      }
      if (
        isRecord(response) &&
        (response.status === 'ready' || response.status === 'missing') &&
        Object.hasOwn(response, 'receiptCapacity') &&
        response.receiptCapacity !== undefined &&
        !isJoyCodeSessionReceiptCapacity(response.receiptCapacity)
      )
        throw new Error('Native Joy Code session receipt capacity is invalid.');
      return response;
    },
    async commitProject(request) {
      const head = await resolveHead();
      if (
        request.expectedProjectRevision !== undefined &&
        head.projectRevision !== request.expectedProjectRevision
      ) {
        return {
          schemaVersion: 1,
          status: 'stale-project',
          currentProjectRevision: head.projectRevision,
        };
      }
      const { expectedProjectRevision, ...commitFields } = request;
      const mappedRecord = mapContractProjectId(request.record, head.catalogProjectId);
      if (expectedProjectRevision !== undefined) {
        return transport.commitProject({
          schemaVersion: 1,
          projectId: head.catalogProjectId,
          expectedProjectRevision: head.projectRevision,
          ...commitFields,
          record: mappedRecord,
        });
      }
      // Unfenced chat session writes keep strict CAS on `expectedIndexRevision` while lazily
      // refreshing `projectRevision` metadata on concurrent `joy_edit` advances (`S9-ui`).
      let targetProjectRevision = serverObservedProjectRevision ?? head.projectRevision;
      let response: unknown;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        response = await transport.commitProject({
          schemaVersion: 1,
          projectId: head.catalogProjectId,
          expectedProjectRevision: targetProjectRevision,
          ...commitFields,
          record: mappedRecord,
        });
        if (
          isRecord(response) &&
          response.status === 'stale-project' &&
          isRevision(response.currentProjectRevision) &&
          response.currentProjectRevision !== targetProjectRevision
        ) {
          serverObservedProjectRevision = response.currentProjectRevision;
          targetProjectRevision = response.currentProjectRevision;
          continue;
        }
        if (
          isRecord(response) &&
          response.status === 'stale-project' &&
          !isRevision(response.currentProjectRevision) &&
          targetProjectRevision !== head.projectRevision
        ) {
          serverObservedProjectRevision = undefined;
          targetProjectRevision = head.projectRevision;
          continue;
        }
        return response;
      }
      return response;
    },
    async inspectCorruption() {
      const head = await resolveHead();
      const result = await transport.inspectCorruption({
        schemaVersion: 1,
        projectId: head.catalogProjectId,
        expectedProjectRevision: head.projectRevision,
      });
      return { projectRevision: head.projectRevision, result };
    },
    async recoverProject(request) {
      const head = await resolveHead();
      if (head.projectRevision !== request.expectedProjectRevision)
        throw new Error('Native project head changed before recovery.');
      if (
        !validateJoyCodeProjectSessionRecord(
          request.record,
          head.browserProjectId,
          request.record.activeSessionId,
        ).valid
      )
        throw new Error('Browser session copy is not valid for this project.');
      request.assertSourceCurrent?.();
      return transport.recoverProject({
        schemaVersion: 1,
        projectId: head.catalogProjectId,
        expectedProjectRevision: head.projectRevision,
        fingerprint: request.fingerprint,
        indexRevision: request.indexRevision,
        operationId: request.operationId,
        record: mapContractProjectId(request.record, head.catalogProjectId),
      });
    },
  };
}

export function hasSufficientReceiptCapacity(
  capacity: JoyCodeSessionReceiptCapacity | undefined,
  requiredCommits: number = JOY_CODE_TURN_REQUIRED_RECEIPTS,
): boolean {
  if (
    capacity === undefined ||
    !isJoyCodeSessionReceiptCapacity(capacity) ||
    !Number.isSafeInteger(requiredCommits) ||
    requiredCommits < 1
  ) {
    return false;
  }
  return capacity.remaining >= requiredCommits;
}

export function parseJoyCodeProjectReadResult(
  response: unknown,
  expectedCatalogProjectId?: string,
): JoyCodeProjectSessionNativeReadResult {
  if (!isRecord(response)) return { status: 'unavailable' };
  if (response.schemaVersion !== undefined && response.schemaVersion !== 1)
    return { status: 'unavailable' };
  if (response.status === 'corrupt') return { status: 'corrupt' };
  if (response.status === 'project-missing') return { status: 'project-missing' };
  if (response.status === 'stale-project') {
    return isRevision(response.currentProjectRevision)
      ? { status: 'stale-project', currentProjectRevision: response.currentProjectRevision }
      : { status: 'unavailable' };
  }
  if (response.status !== 'ready' && response.status !== 'missing')
    return { status: 'unavailable' };
  if (
    !isProjectId(response.projectId) ||
    (expectedCatalogProjectId !== undefined && response.projectId !== expectedCatalogProjectId) ||
    !isRevision(response.projectRevision)
  )
    return { status: 'unavailable' };

  let receiptCapacity: JoyCodeSessionReceiptCapacity | undefined;
  if (Object.hasOwn(response, 'receiptCapacity') && response.receiptCapacity !== undefined) {
    if (!isJoyCodeSessionReceiptCapacity(response.receiptCapacity))
      return { status: 'unavailable' };
    receiptCapacity = response.receiptCapacity;
  }

  if (response.status === 'missing') {
    return {
      status: 'missing',
      projectId: response.projectId,
      projectRevision: response.projectRevision,
      ...(receiptCapacity === undefined ? {} : { receiptCapacity }),
    };
  }

  const indexRevision = response.indexRevision;
  if (indexRevision !== null && !isRevision(indexRevision)) return { status: 'corrupt' };
  if (!isRecord(response.record) || typeof response.record.activeSessionId !== 'string')
    return { status: 'corrupt' };
  const valid = validateJoyCodeProjectSessionRecord(
    response.record,
    response.projectId,
    response.record.activeSessionId,
  );
  if (!valid.valid) return { status: 'corrupt' };
  return {
    status: 'ready',
    projectId: response.projectId,
    projectRevision: response.projectRevision,
    indexRevision,
    record: valid.record,
    ...(receiptCapacity === undefined ? {} : { receiptCapacity }),
  };
}

/**
 * Bounded preflight check before admitting a saved turn. Declines when fewer than
 * `requiredCommits` project receipts remain (default 2: user save + terminal save).
 */
export async function checkJoyCodeProjectTurnCapacity(
  host: Pick<JoyCodeProjectSessionNativeHost, 'readProject' | 'catalogProjectId'> | undefined,
  requiredCommits: number = JOY_CODE_TURN_REQUIRED_RECEIPTS,
): Promise<JoyCodeProjectReceiptCapacityCheck> {
  if (host === undefined) return { ok: false, reason: 'unavailable' };
  let raw: unknown;
  try {
    raw = await host.readProject();
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  const parsed = parseJoyCodeProjectReadResult(raw, host.catalogProjectId);
  if (parsed.status === 'corrupt') return { ok: false, reason: 'corrupt' };
  if (parsed.status === 'project-missing') return { ok: false, reason: 'project-missing' };
  if (parsed.status === 'stale-project') {
    return {
      ok: false,
      reason: 'stale-project',
      currentProjectRevision: parsed.currentProjectRevision,
    };
  }
  if (parsed.status === 'unavailable') return { ok: false, reason: 'unavailable' };
  if (parsed.receiptCapacity === undefined) return { ok: false, reason: 'missing-capacity' };
  if (!hasSufficientReceiptCapacity(parsed.receiptCapacity, requiredCommits)) {
    return {
      ok: false,
      reason: 'insufficient-capacity',
      receiptCapacity: parsed.receiptCapacity,
    };
  }
  return {
    ok: true,
    status: parsed.status,
    projectRevision: parsed.projectRevision,
    indexRevision: parsed.status === 'ready' ? parsed.indexRevision : null,
    ...(parsed.status === 'ready' ? { record: parsed.record } : {}),
    receiptCapacity: parsed.receiptCapacity,
  };
}

/** Assign stable random message IDs and distinct CAS operation/revision IDs per turn stage. */
export function createJoyCodeTurnPersistenceIds(
  options: {
    readonly randomId?: () => string;
    readonly turnId?: string;
  } = {},
): JoyCodeTurnPersistenceIds {
  const nextToken = (): string => {
    const raw =
      options.randomId?.() ??
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(16)}-${Array.from({ length: 16 }, () =>
        Math.floor(Math.random() * 16).toString(16),
      ).join('')}`;
    const sanitized = raw.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64);
    return sanitized.length > 0 ? sanitized : `${Date.now().toString(16)}`;
  };
  const turnId = options.turnId ?? `turn-${nextToken()}`;
  return {
    turnId,
    userMessageId: `msg-user-${nextToken()}`,
    terminalMessageId: `msg-reply-${nextToken()}`,
    userOperationId: `op-turn-user-${nextToken()}`,
    userIndexRevision: `idx-turn-user-${nextToken()}`,
    terminalOperationId: `op-turn-terminal-${nextToken()}`,
    terminalIndexRevision: `idx-turn-terminal-${nextToken()}`,
  };
}

/**
 * Commits a project session snapshot and, on an uncertain transport outcome, re-reads
 * the authoritative native state before attempting at most one exact idempotent retry
 * reusing the original revision, operation ID, and immutable payload.
 */
export async function commitJoyCodeProjectWithExactRetry(
  options: JoyCodeProjectExactCommitOptions,
): Promise<JoyCodeProjectExactCommitResult> {
  if (options.isCurrent !== undefined && options.isCurrent() !== true) {
    return { status: 'uncertain', reason: 'scope-changed' };
  }
  const expectedCatalogRecord = mapContractProjectId(options.record, options.host.catalogProjectId);
  const expectedStablePayload = stableJson(expectedCatalogRecord);
  const baseRequest = {
    expectedIndexRevision: options.expectedIndexRevision,
    indexRevision: options.indexRevision,
    operationId: options.operationId,
    record: options.record,
    ...(options.expectedProjectRevision === undefined
      ? {}
      : { expectedProjectRevision: options.expectedProjectRevision }),
  };

  const classifyResponse = (response: unknown): JoyCodeProjectExactCommitResult | undefined => {
    if (!isRecord(response)) return undefined;
    if (response.schemaVersion !== undefined && response.schemaVersion !== 1) return undefined;
    if (
      (response.status === 'committed' || response.status === 'replayed') &&
      response.indexRevision === options.indexRevision
    ) {
      return {
        status: response.status,
        indexRevision: options.indexRevision,
        recoveredByReadback: false,
      };
    }
    if (response.status === 'stale') {
      const current = response.currentIndexRevision;
      return {
        status: 'stale',
        currentIndexRevision: current === null || isRevision(current) ? current : null,
      };
    }
    if (response.status === 'stale-project' && isRevision(response.currentProjectRevision)) {
      return {
        status: 'stale-project',
        currentProjectRevision: response.currentProjectRevision,
      };
    }
    if (response.status === 'conflict') return { status: 'conflict' };
    if (response.status === 'corrupt') return { status: 'corrupt' };
    if (response.status === 'project-missing') return { status: 'project-missing' };
    if (response.status === 'unavailable' && response.code === 'RECEIPT_LIMIT_REACHED') {
      return { status: 'receipt-limit-reached' };
    }
    return undefined;
  };

  // BUG-P11-JC-14: When the caller did NOT fence a specific projectRevision (e.g. Stage 2
  // terminal turn save after concurrent `joy_edit` commits), retry `stale-project` against the
  // fresh project head without changing indexRevision CAS semantics. When `expectedProjectRevision`
  // IS pinned by the caller, stay strictly fail-closed on `stale-project`.
  const maxStaleProjectAttempts = options.expectedProjectRevision === undefined ? 4 : 1;
  try {
    for (let attempt = 0; attempt < maxStaleProjectAttempts; attempt += 1) {
      if (attempt > 0 && options.isCurrent !== undefined && options.isCurrent() !== true) {
        return { status: 'uncertain', reason: 'scope-changed' };
      }
      const first = await options.host.commitProject(baseRequest);
      const classified = classifyResponse(first);
      if (classified !== undefined) {
        if (
          classified.status === 'stale-project' &&
          options.expectedProjectRevision === undefined &&
          attempt + 1 < maxStaleProjectAttempts
        ) {
          continue;
        }
        return classified;
      }
      break;
    }
  } catch {
    // Transport dropped or timed out; reconcile via authoritative native readback below.
  }

  if (options.isCurrent !== undefined && options.isCurrent() !== true) {
    return { status: 'uncertain', reason: 'scope-changed' };
  }
  let readRaw: unknown;
  try {
    readRaw = await options.host.readProject();
  } catch {
    return { status: 'uncertain', reason: 'readback-unavailable' };
  }
  const read = parseJoyCodeProjectReadResult(readRaw, options.host.catalogProjectId);
  if (read.status === 'corrupt') return { status: 'corrupt' };
  if (read.status === 'project-missing') return { status: 'project-missing' };
  if (read.status === 'stale-project') {
    return { status: 'stale-project', currentProjectRevision: read.currentProjectRevision };
  }
  if (read.status === 'unavailable') {
    return { status: 'uncertain', reason: 'readback-unavailable' };
  }

  if (
    read.status === 'ready' &&
    read.indexRevision === options.indexRevision &&
    stableJson(read.record) === expectedStablePayload
  ) {
    return {
      status: 'committed',
      indexRevision: options.indexRevision,
      recoveredByReadback: true,
      ...(read.receiptCapacity === undefined ? {} : { receiptCapacity: read.receiptCapacity }),
    };
  }

  const observedIndexRevision = read.status === 'ready' ? read.indexRevision : null;
  if (observedIndexRevision !== options.expectedIndexRevision) {
    return { status: 'stale', currentIndexRevision: observedIndexRevision };
  }

  if (options.isCurrent !== undefined && options.isCurrent() !== true) {
    return { status: 'uncertain', reason: 'scope-changed' };
  }
  if (
    options.expectedProjectRevision !== undefined &&
    read.projectRevision !== options.expectedProjectRevision
  ) {
    return { status: 'stale-project', currentProjectRevision: read.projectRevision };
  }

  try {
    const retry = await options.host.commitProject(
      options.expectedProjectRevision === undefined
        ? baseRequest
        : { ...baseRequest, expectedProjectRevision: options.expectedProjectRevision },
    );
    const classified = classifyResponse(retry);
    if (classified !== undefined) return classified;
    return { status: 'uncertain', reason: 'unexpected-response' };
  } catch {
    return { status: 'uncertain', reason: 'retry-failed' };
  }
}

export interface JoyCodeSessionNativeMigrationAdapterOptions {
  /** The adapter wraps this Browser storage in the active writer capability. */
  readonly sourceStorage: BrowserKeyValueStore;
  readonly writer: Pick<ProjectWriterHandle, 'assertActive' | 'guardStorage'>;
  /** False after the owning mount is disposed or its project scope is superseded. */
  readonly isCurrent?: () => boolean;
  /** Returns the current committed native head and the verified browser-to-catalog binding. */
  readonly resolveNativeHead: (browserProjectId: string) => Promise<JoyCodeNativeProjectHead>;
  readonly transport: JoyCodeSessionNativeTransport;
}

/**
 * Migrates one validated legacy conversation into the native project/session row.
 * Browser bytes are used only for exact local compare-and-set; they are never sent
 * over IPC or overwritten by this adapter.
 */
export function createJoyCodeSessionNativeMigrationAdapter(
  options: JoyCodeSessionNativeMigrationAdapterOptions,
): JoyCodeSessionMigrationAdapter {
  const guardedStorage = options.writer.guardStorage(
    options.sourceStorage as BrowserKeyValueStore & ProjectWriterStorage,
  );
  return {
    async commitMigration(request) {
      const sourceKey = joyCodeConversationKey(request.projectId);
      if (
        request.schemaVersion !== 1 ||
        request.source.key !== sourceKey ||
        typeof request.source.raw !== 'string' ||
        !isMigrationRequest(request)
      )
        throw new Error('Joy Code migration request is outside its verified source scope.');

      assertExactSource(options, guardedStorage, sourceKey, request.source.raw);
      let nativeHead: JoyCodeNativeProjectHead;
      try {
        nativeHead = await options.resolveNativeHead(request.projectId);
      } catch {
        throw new Error('Could not verify the current native project head.');
      }
      if (
        nativeHead.browserProjectId !== request.projectId ||
        !isProjectId(nativeHead.catalogProjectId) ||
        !isRevision(nativeHead.projectRevision)
      )
        throw new Error('The native project head response does not match this Browser project.');
      if (nativeHead.catalogProjectId !== request.projectId && nativeHead.mappingVerified !== true)
        throw new Error('A verified Browser-to-catalog project mapping is required.');

      const nativeRecord = mapContractProjectId(request.contract, nativeHead.catalogProjectId);
      const sessionId = nativeRecord.activeSessionId;
      const validation = validateJoyCodeProjectSessionRecord(
        nativeRecord,
        nativeHead.catalogProjectId,
        sessionId,
      );
      if (!validation.valid)
        throw new Error('The migrated Joy Code session failed native scope validation.');

      const sourceDigest = await sha256Hex(request.source.raw);
      const operationId = `joy-code-migrate-${await sha256Hex(
        `${request.migrationId}\u0000${sourceDigest}`,
      )}`;
      const sessionRevision = `joy-code-session-${await sha256Hex(
        `${request.migrationId}\u0000${stableJson(nativeRecord)}`,
      )}`;
      let dispatchHead: JoyCodeNativeProjectHead;
      try {
        dispatchHead = await options.resolveNativeHead(request.projectId);
      } catch {
        throw new Error('Could not recheck the native project head before migration dispatch.');
      }
      if (
        dispatchHead.browserProjectId !== request.projectId ||
        dispatchHead.catalogProjectId !== nativeHead.catalogProjectId ||
        dispatchHead.projectRevision !== nativeHead.projectRevision ||
        (dispatchHead.catalogProjectId !== request.projectId &&
          dispatchHead.mappingVerified !== true)
      )
        throw new Error(
          'The native project head or project mapping changed before migration dispatch.',
        );
      const commitRequest: JoyCodeSessionNativeCommitRequest = {
        schemaVersion: 1,
        projectId: nativeHead.catalogProjectId,
        sessionId,
        expectedProjectRevision: nativeHead.projectRevision,
        expectedSessionRevision: null,
        sessionRevision,
        operationId,
        record: validation.record,
      };

      // The last source/writer check and bridge invocation share one synchronous
      // continuation. The main process also fences this commit on the head revision.
      assertExactSource(options, guardedStorage, sourceKey, request.source.raw);
      let rawCommit: unknown;
      try {
        rawCommit = options.transport.commit(commitRequest);
      } catch {
        throw new Error('The native Joy Code migration could not be dispatched.');
      }
      let commit: unknown;
      try {
        commit = await rawCommit;
      } catch {
        throw new Error('The native Joy Code migration receipt is unknown.');
      }
      const outcome = parseCommitOutcome(commit, commitRequest);
      if (outcome === 'stale-project')
        throw new Error('The native project head changed before the session migration committed.');
      if (outcome === 'stale-session')
        throw new Error('A native Joy Code session already exists; migration was not applied.');
      if (outcome === 'conflict')
        throw new Error('The native Joy Code migration receipt conflicts with this source.');
      if (outcome === undefined)
        throw new Error('The native Joy Code migration receipt could not be verified.');

      assertExactSource(options, guardedStorage, sourceKey, request.source.raw);
      let rawReadback: unknown;
      try {
        rawReadback = await options.transport.read({
          schemaVersion: 1,
          projectId: commitRequest.projectId,
          sessionId,
          expectedProjectRevision: nativeHead.projectRevision,
        });
      } catch {
        throw new Error('The native Joy Code migration readback is unavailable.');
      }
      assertExactSource(options, guardedStorage, sourceKey, request.source.raw);
      if (!isVerifiedReadback(rawReadback, commitRequest))
        throw new Error(
          'The native Joy Code migration readback does not match the committed session.',
        );
      return outcome;
    },
  };
}

export function createDesktopJoyCodeSessionNativeMigrationAdapter(
  options: Omit<JoyCodeSessionNativeMigrationAdapterOptions, 'transport'> & {
    readonly bridge: JoyCodeSessionDesktopBridge;
  },
): JoyCodeSessionMigrationAdapter {
  const { bridge, ...adapterOptions } = options;
  return createJoyCodeSessionNativeMigrationAdapter({
    ...adapterOptions,
    transport: createDesktopJoyCodeSessionNativeTransport(bridge),
  });
}

function isMigrationRequest(value: JoyCodeSessionMigrationRequest): boolean {
  const conversation = parseJoyCodeConversation(value.source.raw);
  return (
    conversation !== undefined &&
    value.migrationId === `joy-code-session-v1-v3:${conversation.id}` &&
    value.contract.projectId === value.projectId &&
    value.contract.revision === 0 &&
    value.contract.events.length === 0 &&
    value.contract.activeSessionId === conversation.id &&
    value.contract.sessions.some((session) => session.id === conversation.id) &&
    validateJoyCodeProjectSessionRecord(value.contract, value.projectId, conversation.id).valid
  );
}

function assertExactSource(
  options: JoyCodeSessionNativeMigrationAdapterOptions,
  storage: BrowserKeyValueStore,
  sourceKey: string,
  expectedRaw: string,
): void {
  try {
    options.writer.assertActive();
    if (options.isCurrent !== undefined && options.isCurrent() !== true)
      throw new Error('operation is no longer current');
    if (storage.getItem(sourceKey) !== expectedRaw) throw new Error('source changed');
  } catch {
    throw new Error('The Browser source or active writer changed before native migration.');
  }
}

export function mapContractProjectId(
  contract: JoyCodeProjectSessionContract,
  projectId: string,
): JoyCodeProjectSessionContract {
  if (contract.projectId === projectId) return contract;
  return {
    ...contract,
    projectId,
    events: contract.events.map((event) => ({ ...event, projectId })),
    sessions: contract.sessions.map((session) => ({
      ...session,
      ...(session.publicHistory === undefined
        ? {}
        : {
            publicHistory: {
              ...session.publicHistory,
              checkpoint: { ...session.publicHistory.checkpoint, projectId },
              events: session.publicHistory.events.map((event) => ({ ...event, projectId })),
            },
          }),
      conversation: {
        ...session.conversation,
        ...(session.conversation.recentEntityReferences === undefined
          ? {}
          : {
              recentEntityReferences: session.conversation.recentEntityReferences.map(
                (reference) => ({ ...reference, projectId }),
              ),
            }),
      },
    })),
  };
}

function parseCommitOutcome(
  value: unknown,
  request: JoyCodeSessionNativeCommitRequest,
): 'committed' | 'replayed' | 'stale-project' | 'stale-session' | 'conflict' | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1) return undefined;
  if (value.projectId !== request.projectId || value.sessionId !== request.sessionId) {
    if (value.status === 'stale-project' && isRevision(value.currentProjectRevision))
      return 'stale-project';
    return undefined;
  }
  if (value.status === 'committed' || value.status === 'replayed') {
    return value.projectRevision === request.expectedProjectRevision &&
      value.sessionRevision === request.sessionRevision
      ? value.status
      : undefined;
  }
  if (value.status === 'stale-project' && isRevision(value.currentProjectRevision))
    return 'stale-project';
  if (value.status === 'stale-session') return 'stale-session';
  if (value.status === 'conflict') return 'conflict';
  return undefined;
}

function isVerifiedReadback(value: unknown, request: JoyCodeSessionNativeCommitRequest): boolean {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.status !== 'ready' ||
    value.projectId !== request.projectId ||
    value.sessionId !== request.sessionId ||
    value.projectRevision !== request.expectedProjectRevision ||
    value.sessionRevision !== request.sessionRevision
  )
    return false;
  const validation = validateJoyCodeProjectSessionRecord(
    value.record,
    request.projectId,
    request.sessionId,
  );
  return validation.valid && stableJson(validation.record) === stableJson(request.record);
}

function isProjectId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function isRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!isRecord(value)) return JSON.stringify(value);
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

async function sha256Hex(value: string): Promise<string> {
  if (globalThis.crypto?.subtle === undefined)
    throw new Error('Native Joy Code migration requires SHA-256 support.');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
