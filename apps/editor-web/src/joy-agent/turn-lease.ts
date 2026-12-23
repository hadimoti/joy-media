export type JoyCodeTurnOrigin = 'desktop' | 'remote';

export type JoyCodeTurnOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted';

/**
 * Verified project/session authority scope. Derived from the verified native
 * host (or verified local browser project in browser-only mode) — never from
 * arbitrary caller strings or display titles.
 */
export interface JoyCodeSessionScope {
  readonly catalogProjectId: string;
  readonly browserProjectId: string;
  readonly sessionId: string;
  readonly scopeEpoch: number;
  readonly writerFence?: number;
  readonly nativeHostId?: string;
}

export interface JoyCodeTurnLease {
  readonly leaseId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly origin: JoyCodeTurnOrigin;
  readonly requestId: string;
  readonly scope: JoyCodeSessionScope;
  readonly acquiredAt: string;
}

export type JoyCodeTurnLeaseDenyReason =
  'invalid-scope' | 'invalid-request' | 'busy' | 'switching' | 'disposed';

export type JoyCodeTurnLeaseAcquireResult =
  | { readonly ok: true; readonly lease: JoyCodeTurnLease }
  | {
      readonly ok: false;
      readonly reason: JoyCodeTurnLeaseDenyReason;
      readonly activeLease?: JoyCodeTurnLease;
    };

export type JoyCodeTurnLeaseReleaseResult =
  | { readonly ok: true; readonly lease: JoyCodeTurnLease; readonly outcome: JoyCodeTurnOutcome }
  | { readonly ok: false; readonly reason: 'stale-lease' | 'origin-mismatch' };

export interface JoyCodeTurnLeaseAcquireInput {
  readonly scope: JoyCodeSessionScope;
  readonly origin: JoyCodeTurnOrigin;
  readonly requestId: string;
  readonly runId?: string;
  readonly now?: string;
}

export interface JoyCodeTurnLeaseRegistry {
  acquire(input: JoyCodeTurnLeaseAcquireInput): JoyCodeTurnLeaseAcquireResult;
  isCurrent(lease: JoyCodeTurnLease): boolean;
  getActiveForProject(
    catalogProjectId: string,
    browserProjectId: string,
  ): JoyCodeTurnLease | undefined;
  getActiveForScope(scope: JoyCodeSessionScope): JoyCodeTurnLease | undefined;
  setSwitching(catalogProjectId: string, browserProjectId: string, switching: boolean): void;
  isSwitching(catalogProjectId: string, browserProjectId: string): boolean;
  finish(lease: JoyCodeTurnLease, outcome: JoyCodeTurnOutcome): JoyCodeTurnLeaseReleaseResult;
  cancel(
    lease: JoyCodeTurnLease,
    options?: { readonly origin?: JoyCodeTurnOrigin },
  ): JoyCodeTurnLeaseReleaseResult;
  invalidateProject(catalogProjectId: string, browserProjectId: string): void;
  dispose(): void;
}

export function resolvedProjectScopeKey(
  catalogProjectId: string,
  browserProjectId: string,
): string {
  return `${catalogProjectId}\u0000${browserProjectId}`;
}

export function resolvedSessionScopeKey(
  scope: Pick<JoyCodeSessionScope, 'catalogProjectId' | 'browserProjectId' | 'sessionId'>,
): string {
  return `${scope.catalogProjectId}\u0000${scope.browserProjectId}\u0000${scope.sessionId}`;
}

export function isValidJoyCodeSessionScope(value: unknown): value is JoyCodeSessionScope {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<JoyCodeSessionScope>;
  return (
    typeof candidate.catalogProjectId === 'string' &&
    candidate.catalogProjectId.length > 0 &&
    typeof candidate.browserProjectId === 'string' &&
    candidate.browserProjectId.length > 0 &&
    typeof candidate.sessionId === 'string' &&
    candidate.sessionId.length > 0 &&
    typeof candidate.scopeEpoch === 'number' &&
    Number.isSafeInteger(candidate.scopeEpoch) &&
    candidate.scopeEpoch >= 0 &&
    (candidate.writerFence === undefined ||
      (typeof candidate.writerFence === 'number' &&
        Number.isSafeInteger(candidate.writerFence) &&
        candidate.writerFence >= 0)) &&
    (candidate.nativeHostId === undefined ||
      (typeof candidate.nativeHostId === 'string' && candidate.nativeHostId.length > 0))
  );
}

export function sameJoyCodeSessionScope(
  left: JoyCodeSessionScope,
  right: JoyCodeSessionScope,
): boolean {
  return (
    left.catalogProjectId === right.catalogProjectId &&
    left.browserProjectId === right.browserProjectId &&
    left.sessionId === right.sessionId &&
    left.scopeEpoch === right.scopeEpoch &&
    left.writerFence === right.writerFence &&
    left.nativeHostId === right.nativeHostId
  );
}

/**
 * Serializes turn admission per resolved project and session.
 *
 * - Identical session IDs in different projects occupy distinct keys.
 * - Pending switches on a project block cross-session execution until settled.
 * - Release/cancel are strictly guarded by owning leaseId, runId, and monotonic epoch.
 */
export function createJoyCodeTurnLeaseRegistry(): JoyCodeTurnLeaseRegistry {
  let disposed = false;
  let nextEpoch = 0;
  let nextLeaseSerial = 0;
  const activeByProject = new Map<string, JoyCodeTurnLease>();
  const activeByScope = new Map<string, JoyCodeTurnLease>();
  const switchingProjects = new Set<string>();

  const matchesActive = (lease: JoyCodeTurnLease): boolean => {
    if (disposed || !isValidJoyCodeSessionScope(lease.scope)) return false;
    const projectKey = resolvedProjectScopeKey(
      lease.scope.catalogProjectId,
      lease.scope.browserProjectId,
    );
    const scopeKey = resolvedSessionScopeKey(lease.scope);
    const projectActive = activeByProject.get(projectKey);
    const scopeActive = activeByScope.get(scopeKey);
    return (
      projectActive !== undefined &&
      scopeActive === projectActive &&
      projectActive.leaseId === lease.leaseId &&
      projectActive.runId === lease.runId &&
      projectActive.epoch === lease.epoch &&
      sameJoyCodeSessionScope(projectActive.scope, lease.scope)
    );
  };

  const releaseChecked = (
    lease: JoyCodeTurnLease,
    outcome: JoyCodeTurnOutcome,
  ): JoyCodeTurnLeaseReleaseResult => {
    if (!matchesActive(lease)) return Object.freeze({ ok: false, reason: 'stale-lease' as const });
    const projectKey = resolvedProjectScopeKey(
      lease.scope.catalogProjectId,
      lease.scope.browserProjectId,
    );
    const scopeKey = resolvedSessionScopeKey(lease.scope);
    activeByProject.delete(projectKey);
    activeByScope.delete(scopeKey);
    return Object.freeze({ ok: true, lease, outcome });
  };

  return {
    acquire(input) {
      if (disposed) return Object.freeze({ ok: false, reason: 'disposed' as const });
      if (!isValidJoyCodeSessionScope(input.scope))
        return Object.freeze({ ok: false, reason: 'invalid-scope' as const });
      if (typeof input.requestId !== 'string' || input.requestId.trim().length === 0)
        return Object.freeze({ ok: false, reason: 'invalid-request' as const });

      const projectKey = resolvedProjectScopeKey(
        input.scope.catalogProjectId,
        input.scope.browserProjectId,
      );
      if (switchingProjects.has(projectKey))
        return Object.freeze({ ok: false, reason: 'switching' as const });

      const scopeKey = resolvedSessionScopeKey(input.scope);
      const existing = activeByScope.get(scopeKey) ?? activeByProject.get(projectKey);
      if (existing !== undefined) {
        return Object.freeze({
          ok: false,
          reason: 'busy' as const,
          activeLease: existing,
        });
      }

      nextEpoch += 1;
      nextLeaseSerial += 1;
      const frozenScope: JoyCodeSessionScope = Object.freeze({
        catalogProjectId: input.scope.catalogProjectId,
        browserProjectId: input.scope.browserProjectId,
        sessionId: input.scope.sessionId,
        scopeEpoch: input.scope.scopeEpoch,
        ...(input.scope.writerFence === undefined ? {} : { writerFence: input.scope.writerFence }),
        ...(input.scope.nativeHostId === undefined
          ? {}
          : { nativeHostId: input.scope.nativeHostId }),
      });
      const lease: JoyCodeTurnLease = Object.freeze({
        leaseId: `lease-${nextLeaseSerial}-${nextEpoch}`,
        runId: input.runId ?? `run-${nextLeaseSerial}-${nextEpoch}`,
        epoch: nextEpoch,
        origin: input.origin,
        requestId: input.requestId,
        scope: frozenScope,
        acquiredAt: input.now ?? new Date().toISOString(),
      });
      activeByProject.set(projectKey, lease);
      activeByScope.set(scopeKey, lease);
      return Object.freeze({ ok: true, lease });
    },

    isCurrent(lease) {
      if (disposed || !isValidJoyCodeSessionScope(lease.scope)) return false;
      const projectKey = resolvedProjectScopeKey(
        lease.scope.catalogProjectId,
        lease.scope.browserProjectId,
      );
      if (switchingProjects.has(projectKey)) return false;
      return matchesActive(lease);
    },

    getActiveForProject(catalogProjectId, browserProjectId) {
      if (disposed) return undefined;
      return activeByProject.get(resolvedProjectScopeKey(catalogProjectId, browserProjectId));
    },

    getActiveForScope(scope) {
      if (disposed || !isValidJoyCodeSessionScope(scope)) return undefined;
      return activeByScope.get(resolvedSessionScopeKey(scope));
    },

    setSwitching(catalogProjectId, browserProjectId, switching) {
      if (disposed) return;
      const projectKey = resolvedProjectScopeKey(catalogProjectId, browserProjectId);
      if (switching) switchingProjects.add(projectKey);
      else switchingProjects.delete(projectKey);
    },

    isSwitching(catalogProjectId, browserProjectId) {
      if (disposed) return false;
      return switchingProjects.has(resolvedProjectScopeKey(catalogProjectId, browserProjectId));
    },

    finish(lease, outcome) {
      return releaseChecked(lease, outcome);
    },

    cancel(lease, options) {
      if (!matchesActive(lease))
        return Object.freeze({ ok: false, reason: 'stale-lease' as const });
      if (options?.origin === 'remote' && lease.origin !== 'remote')
        return Object.freeze({ ok: false, reason: 'origin-mismatch' as const });
      return releaseChecked(lease, 'cancelled');
    },

    invalidateProject(catalogProjectId, browserProjectId) {
      const projectKey = resolvedProjectScopeKey(catalogProjectId, browserProjectId);
      switchingProjects.delete(projectKey);
      const active = activeByProject.get(projectKey);
      if (active !== undefined) {
        activeByProject.delete(projectKey);
        activeByScope.delete(resolvedSessionScopeKey(active.scope));
      }
    },

    dispose() {
      disposed = true;
      activeByProject.clear();
      activeByScope.clear();
      switchingProjects.clear();
    },
  };
}
