/** Host-neutral, versioned request handlers for the native Joy Code session store. */
import {
  validateJoyCodeProjectSessionRecord,
  type JoyCodeProjectSessionContract,
} from './joy-code-session-validation.js';
import {
  isJoyCodeSessionReceiptLimit,
  isJoyCodeSessionStoreCorruption,
  type JoyCodeSessionCommitResult,
  type JoyCodeSessionRecord,
} from './joy-code-session-store.js';

export const JOY_CODE_SESSION_NATIVE_API_VERSION = 1 as const;

export interface JoyCodeSessionNativeStore {
  read(projectId: string, sessionId: string): JoyCodeSessionRecord | undefined;
  commit(request: {
    readonly projectId: string;
    readonly sessionId: string;
    readonly operationId: string;
    readonly expectedRevision: string | null;
    readonly revision: string;
    readonly payload: string;
  }): JoyCodeSessionCommitResult;
}

export type JoyCodeSessionNativeReadResponse =
  | { readonly schemaVersion: 1; readonly status: 'missing' }
  | {
      readonly schemaVersion: 1;
      readonly status: 'corrupt';
      readonly code: 'INVALID_STORED_RECORD';
    }
  | {
      readonly schemaVersion: 1;
      readonly status: 'ready';
      readonly projectId: string;
      readonly sessionId: string;
      readonly revision: string;
      readonly record: JoyCodeProjectSessionContract;
    }
  | {
      readonly schemaVersion: 1;
      readonly status: 'invalid-request' | 'unavailable';
      readonly code: 'INVALID_REQUEST' | 'STORAGE_UNAVAILABLE';
    };

export type JoyCodeSessionNativeCommitResponse =
  | {
      readonly schemaVersion: 1;
      readonly status: 'committed' | 'replayed';
      readonly revision: string;
    }
  | { readonly schemaVersion: 1; readonly status: 'stale'; readonly actualRevision: string | null }
  | { readonly schemaVersion: 1; readonly status: 'project-missing' }
  | {
      readonly schemaVersion: 1;
      readonly status: 'stale-project';
      readonly currentProjectRevision: string;
    }
  | { readonly schemaVersion: 1; readonly status: 'conflict' }
  | {
      readonly schemaVersion: 1;
      readonly status: 'invalid-request' | 'invalid-record' | 'unavailable' | 'corrupt';
      readonly code:
        | 'INVALID_REQUEST'
        | 'INVALID_RECORD'
        | 'PROJECT_MISMATCH'
        | 'SESSION_MISSING'
        | 'INVALID_STORED_RECORD'
        | 'RECEIPT_LIMIT_REACHED'
        | 'STORAGE_UNAVAILABLE';
    };

export interface JoyCodeSessionNativeHandlers {
  read(request: unknown): JoyCodeSessionNativeReadResponse;
  commit(request: unknown): JoyCodeSessionNativeCommitResponse;
}

/**
 * Build synchronous handlers around an already project-scoped store. Callers
 * must bind project ownership to trusted native project/head context before
 * exposing these methods through IPC.
 */
export function createJoyCodeSessionNativeHandlers(
  store: JoyCodeSessionNativeStore,
): JoyCodeSessionNativeHandlers {
  return {
    read(request) {
      if (!isReadRequest(request))
        return { schemaVersion: 1, status: 'invalid-request', code: 'INVALID_REQUEST' };
      let stored: JoyCodeSessionRecord | undefined;
      try {
        stored = store.read(request.projectId, request.sessionId);
      } catch (error) {
        if (isJoyCodeSessionStoreCorruption(error))
          return { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' };
        return { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' };
      }
      if (stored === undefined) return { schemaVersion: 1, status: 'missing' };

      let value: unknown;
      try {
        value = JSON.parse(stored.payload);
      } catch {
        return { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' };
      }
      const validation = validateJoyCodeProjectSessionRecord(
        value,
        request.projectId,
        request.sessionId,
      );
      if (!validation.valid)
        return { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' };
      return {
        schemaVersion: 1,
        status: 'ready',
        projectId: request.projectId,
        sessionId: request.sessionId,
        revision: stored.revision,
        record: validation.record,
      };
    },
    commit(request) {
      if (!isCommitRequest(request))
        return { schemaVersion: 1, status: 'invalid-request', code: 'INVALID_REQUEST' };
      const validation = validateJoyCodeProjectSessionRecord(
        request.record,
        request.projectId,
        request.sessionId,
      );
      if (!validation.valid)
        return {
          schemaVersion: 1,
          status: 'invalid-record',
          code:
            validation.code === 'project-mismatch'
              ? 'PROJECT_MISMATCH'
              : validation.code === 'session-missing'
                ? 'SESSION_MISSING'
                : 'INVALID_RECORD',
        };

      let payload: string;
      try {
        payload = JSON.stringify(validation.record);
      } catch {
        return { schemaVersion: 1, status: 'invalid-record', code: 'INVALID_RECORD' };
      }
      if (byteLength(payload) > 2 * 1024 * 1024)
        return { schemaVersion: 1, status: 'invalid-record', code: 'INVALID_RECORD' };

      try {
        const result = store.commit({
          projectId: request.projectId,
          sessionId: request.sessionId,
          operationId: request.operationId,
          expectedRevision: request.expectedRevision,
          revision: request.revision,
          payload,
        });
        return toCommitResponse(result);
      } catch (error) {
        if (isJoyCodeSessionStoreCorruption(error))
          return { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' };
        if (isJoyCodeSessionReceiptLimit(error))
          return { schemaVersion: 1, status: 'unavailable', code: 'RECEIPT_LIMIT_REACHED' };
        return { schemaVersion: 1, status: 'unavailable', code: 'STORAGE_UNAVAILABLE' };
      }
    },
  };
}

function toCommitResponse(result: JoyCodeSessionCommitResult): JoyCodeSessionNativeCommitResponse {
  switch (result.status) {
    case 'committed':
    case 'replayed':
      return { schemaVersion: 1, status: result.status, revision: result.revision };
    case 'stale':
      return { schemaVersion: 1, status: 'stale', actualRevision: result.actualRevision };
    case 'conflict':
      return { schemaVersion: 1, status: 'conflict' };
    case 'project-missing':
      return { schemaVersion: 1, status: 'project-missing' };
    case 'stale-project':
      return {
        schemaVersion: 1,
        status: 'stale-project',
        currentProjectRevision: result.currentProjectRevision,
      };
  }
}

function isReadRequest(
  value: unknown,
): value is { schemaVersion: 1; projectId: string; sessionId: string } {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['schemaVersion', 'projectId', 'sessionId']) &&
    value.schemaVersion === JOY_CODE_SESSION_NATIVE_API_VERSION &&
    isSafeScopeId(value.projectId) &&
    isSafeScopeId(value.sessionId)
  );
}

function isCommitRequest(value: unknown): value is {
  schemaVersion: 1;
  projectId: string;
  sessionId: string;
  operationId: string;
  expectedRevision: string | null;
  revision: string;
  record: unknown;
} {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      'schemaVersion',
      'projectId',
      'sessionId',
      'operationId',
      'expectedRevision',
      'revision',
      'record',
    ]) &&
    value.schemaVersion === JOY_CODE_SESSION_NATIVE_API_VERSION &&
    isSafeScopeId(value.projectId) &&
    isSafeScopeId(value.sessionId) &&
    isSafeOperationId(value.operationId) &&
    (value.expectedRevision === null || isSafeRevision(value.expectedRevision)) &&
    isSafeRevision(value.revision)
  );
}

function isSafeScopeId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function isSafeOperationId(value: unknown): value is string {
  return (
    isSafeScopeId(value) &&
    !/(?:bearer\s+|api[_-]?key|secret|token|password|credential|private[_-]?key|sk-|AIza)/i.test(
      value,
    )
  );
}

function isSafeRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value) &&
    !/(?:api[_-]?key|secret|token|password|credential|private[_-]?key|bearer|sk-|AIza)/i.test(value)
  );
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
