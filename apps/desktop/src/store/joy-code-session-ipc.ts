import {
  isJoyCodeProjectSessionContract,
  validateJoyCodeProjectSessionRecord,
} from '@joy-media/project-persistence';
import {
  isJoyCodeSessionReceiptLimit,
  type SqliteJoyCodeSessionStore,
} from '@joy-media/project-persistence/desktop';
import type { IpcResult } from '../main/ipc-handlers.js';

export const joyCodeProjectSessionHandlers = {
  read: joyCodeProjectSessionRead,
  commit: joyCodeProjectSessionCommit,
  'inspect-corruption': joyCodeProjectSessionInspectCorruption,
  recover: joyCodeProjectSessionRecover,
};

export type JoyCodeProjectSessionAction = keyof typeof joyCodeProjectSessionHandlers;

export function joyCodeProjectSessionUnavailable(): IpcResult {
  return {
    ok: true,
    data: { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' },
  };
}

function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'SQLITE_BUSY' || code === 'ERR_SQLITE_ERROR') {
    if (/database is locked|SQLITE_BUSY/i.test(error.message)) return true;
  }
  return /database is locked|SQLITE_BUSY/i.test(error.message);
}

const BUSY_BACKOFF_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepBoundedMs(ms: number): void {
  try {
    Atomics.wait(BUSY_BACKOFF_BUFFER, 0, 0, ms);
  } catch {
    /* fallback no-op if Atomics.wait is disallowed on host thread */
  }
}

function runWithSqliteBusyRetry<T>(fn: () => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      if (!isSqliteBusyError(error) || attempt === 3) throw error;
      sleepBoundedMs(25 * (attempt + 1));
    }
  }
  throw lastError;
}

function joyCodeProjectSessionRead(store: SqliteJoyCodeSessionStore, payload: unknown): IpcResult {
  if (
    !isScopedProjectSessionRequest(payload, [
      'schemaVersion',
      'projectId',
      'expectedProjectRevision',
    ])
  )
    return { ok: true, data: { schemaVersion: 1, status: 'invalid-request' } };
  const request = payload as {
    readonly projectId: string;
    readonly expectedProjectRevision: string;
  };
  try {
    const result = runWithSqliteBusyRetry(() =>
      store.readProjectInProjectScope(request.projectId, request.expectedProjectRevision),
    );
    if (result.status === 'project-missing')
      return { ok: true, data: { schemaVersion: 1, status: 'project-missing' } };
    if (result.status === 'stale-project')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          currentProjectRevision: result.currentProjectRevision,
        },
      };
    if (result.status === 'missing')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'missing',
          projectId: request.projectId,
          projectRevision: request.expectedProjectRevision,
          receiptCapacity: result.receiptCapacity,
        },
      };
    if (result.status === 'corrupt')
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
      };
    let value: unknown;
    try {
      value = JSON.parse(result.record.payload);
    } catch {
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
      };
    }
    if (!isJoyCodeProjectSessionContract(value, request.projectId))
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
      };
    return {
      ok: true,
      data: {
        schemaVersion: 1,
        status: 'ready',
        projectId: request.projectId,
        projectRevision: result.projectRevision,
        indexRevision: result.record.revision,
        record: value,
        receiptCapacity: result.receiptCapacity,
      },
    };
  } catch {
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' },
    };
  }
}

function joyCodeProjectSessionCommit(
  store: SqliteJoyCodeSessionStore,
  payload: unknown,
): IpcResult {
  const keys = [
    'schemaVersion',
    'projectId',
    'expectedProjectRevision',
    'expectedIndexRevision',
    'indexRevision',
    'operationId',
    'record',
  ];
  if (!isScopedProjectSessionRequest(payload, keys))
    return { ok: true, data: { schemaVersion: 1, status: 'invalid-request' } };
  const request = payload as {
    readonly projectId: string;
    readonly expectedProjectRevision: string;
    readonly expectedIndexRevision: string | null;
    readonly indexRevision: string;
    readonly operationId: string;
    readonly record: unknown;
  };
  if (
    typeof request.record !== 'object' ||
    request.record === null ||
    Array.isArray(request.record) ||
    typeof (request.record as { activeSessionId?: unknown }).activeSessionId !== 'string'
  )
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'invalid-record', code: 'INVALID_RECORD' },
    };
  const activeSessionId = (request.record as { activeSessionId: string }).activeSessionId;
  const valid = validateJoyCodeProjectSessionRecord(
    request.record,
    request.projectId,
    activeSessionId,
  );
  if (!valid.valid)
    return {
      ok: true,
      data: {
        schemaVersion: 1,
        status: 'invalid-record',
        code: valid.code === 'project-mismatch' ? 'PROJECT_MISMATCH' : 'INVALID_RECORD',
      },
    };
  try {
    const result = runWithSqliteBusyRetry(() =>
      store.commitProject({
        projectId: request.projectId,
        expectedProjectRevision: request.expectedProjectRevision,
        operationId: request.operationId,
        expectedRevision: request.expectedIndexRevision,
        revision: request.indexRevision,
        payload: JSON.stringify(valid.record),
      }),
    );
    if (result.status === 'corrupt')
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' },
      };
    if (result.status === 'project-missing')
      return { ok: true, data: { schemaVersion: 1, status: 'project-missing' } };
    if (result.status === 'stale-project')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale-project',
          currentProjectRevision: result.currentProjectRevision,
        },
      };
    if (result.status === 'stale')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: 'stale',
          currentIndexRevision: result.actualRevision,
        },
      };
    if (result.status === 'conflict')
      return { ok: true, data: { schemaVersion: 1, status: 'conflict' } };
    return {
      ok: true,
      data: {
        schemaVersion: 1,
        status: result.status,
        projectRevision: request.expectedProjectRevision,
        indexRevision: result.revision,
      },
    };
  } catch (error) {
    if (isJoyCodeSessionReceiptLimit(error))
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'unavailable', code: 'RECEIPT_LIMIT_REACHED' },
      };
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' },
    };
  }
}

function joyCodeProjectSessionInspectCorruption(
  store: SqliteJoyCodeSessionStore,
  payload: unknown,
): IpcResult {
  if (
    !isScopedProjectSessionRequest(payload, [
      'schemaVersion',
      'projectId',
      'expectedProjectRevision',
    ])
  )
    return { ok: true, data: { schemaVersion: 1, status: 'invalid-request' } };
  const request = payload as {
    readonly projectId: string;
    readonly expectedProjectRevision: string;
  };
  try {
    return {
      ok: true,
      data: {
        schemaVersion: 1,
        ...store.inspectProjectCorruption(request.projectId, request.expectedProjectRevision),
      },
    };
  } catch {
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' },
    };
  }
}

function joyCodeProjectSessionRecover(
  store: SqliteJoyCodeSessionStore,
  payload: unknown,
): IpcResult {
  if (
    !isScopedProjectSessionRequest(payload, [
      'schemaVersion',
      'projectId',
      'expectedProjectRevision',
      'fingerprint',
      'operationId',
      'indexRevision',
      'record',
    ])
  )
    return { ok: true, data: { schemaVersion: 1, status: 'invalid-request' } };
  const request = payload as {
    readonly projectId: string;
    readonly expectedProjectRevision: string;
    readonly fingerprint: unknown;
    readonly operationId: string;
    readonly indexRevision: string;
    readonly record: unknown;
  };
  if (
    typeof request.fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(request.fingerprint) ||
    typeof request.record !== 'object' ||
    request.record === null ||
    Array.isArray(request.record) ||
    typeof (request.record as { activeSessionId?: unknown }).activeSessionId !== 'string'
  )
    return { ok: true, data: { schemaVersion: 1, status: 'invalid-request' } };
  const valid = validateJoyCodeProjectSessionRecord(
    request.record,
    request.projectId,
    (request.record as { activeSessionId: string }).activeSessionId,
  );
  if (!valid.valid)
    return {
      ok: true,
      data: {
        schemaVersion: 1,
        status: 'invalid-record',
        code: valid.code === 'project-mismatch' ? 'PROJECT_MISMATCH' : 'INVALID_RECORD',
      },
    };
  try {
    const result = store.recoverProject({
      projectId: request.projectId,
      expectedProjectRevision: request.expectedProjectRevision,
      fingerprint: request.fingerprint,
      operationId: request.operationId,
      revision: request.indexRevision,
      payload: JSON.stringify(valid.record),
    });
    if (result.status === 'recovered' || result.status === 'replayed')
      return {
        ok: true,
        data: {
          schemaVersion: 1,
          status: result.status,
          indexRevision: result.revision,
          projectRevision: request.expectedProjectRevision,
        },
      };
    return { ok: true, data: { schemaVersion: 1, ...result } };
  } catch (error) {
    if (isJoyCodeSessionReceiptLimit(error))
      return {
        ok: true,
        data: { schemaVersion: 1, status: 'unavailable', code: 'RECEIPT_LIMIT_REACHED' },
      };
    return {
      ok: true,
      data: { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' },
    };
  }
}

function isScopedProjectSessionRequest(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(candidate, key)) ||
    candidate.schemaVersion !== 1 ||
    !isSessionId(candidate.projectId) ||
    !isSessionRevision(candidate.expectedProjectRevision)
  )
    return false;
  if (
    'expectedIndexRevision' in candidate &&
    candidate.expectedIndexRevision !== null &&
    !isSessionRevision(candidate.expectedIndexRevision)
  )
    return false;
  if ('indexRevision' in candidate && !isSessionRevision(candidate.indexRevision)) return false;
  if ('operationId' in candidate && !isSessionId(candidate.operationId)) return false;
  return true;
}

export function isSessionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
    !/(?:api[_-]?key|secret|token|password|credential|private[_-]?key|bearer|sk-|AIza)/i.test(value)
  );
}

export function isSessionRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value) &&
    !/(?:api[_-]?key|secret|token|password|credential|private[_-]?key|bearer|sk-|AIza)/i.test(value)
  );
}
