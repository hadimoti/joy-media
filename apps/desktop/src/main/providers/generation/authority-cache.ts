/**
 * PA-A-03: Account-scoped cached authority invalidation, per-identity refresh
 * serialization, original-account job binding, and late-callback fencing.
 *
 * Ensures:
 * 1. Tools, quotes, approvals, and in-flight callbacks are strictly bound to
 *    `(accountRefId, connectionGeneration)` and invalidated immediately on
 *    disconnect, A/B account switch, refresh, or scope change.
 * 2. Disconnect revokes remotely when supported and ALWAYS clears local
 *    credentials deliberately (even if remote revocation is unsupported/fails).
 * 3. Original jobs remain permanently bound to their originating account;
 *    reconnecting or switching to another account NEVER transfers the debit or
 *    publishes cross-account results.
 */

import type {
  GenerationAdapterResult,
  GenerationCreditQuote,
  GenerationDiscoverySnapshot,
  OpaqueGenerationAccountRef,
} from './adapter-contract.js';
import type {
  createGenerationAccountBindingStore,
  GenerationInvalidationEvent,
  GenerationOAuthTokens,
} from './account-binding.js';

export type GenerationBindingStore = ReturnType<typeof createGenerationAccountBindingStore>;

export interface CachedGenerationApproval {
  readonly approvalDigest: string;
  readonly durableJobId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly quoteId?: string;
  readonly approvedAtMs: number;
}

export interface BoundGenerationJobOwnership {
  readonly durableJobId: string;
  readonly originalAccountRefId: string;
  readonly ownerProfileId: string;
  readonly providerId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly createdAtGeneration: number;
}

export interface CallbackFence {
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  isCurrent(): boolean;
  publish<T>(payload: T):
    | { readonly published: true; readonly data: T }
    | {
        readonly published: false;
        readonly code: 'STALE_CONNECTION_GENERATION' | 'ACCOUNT_MISMATCH';
        readonly reason: string;
      };
}

function cacheKey(accountRefId: string, connectionGeneration: number, itemKey = ''): string {
  return JSON.stringify([accountRefId, connectionGeneration, itemKey]);
}

/**
 * Coordinates cached authority lifetimes (tools, quotes, approvals, callbacks)
 * and original-account job ownership alongside `GenerationBindingStore`.
 */
export function createAccountScopedAuthorityCache() {
  const toolsByAccountGen = new Map<string, GenerationDiscoverySnapshot>();
  const quotesByAccountGen = new Map<string, GenerationCreditQuote>();
  const approvalsByAccountGen = new Map<string, CachedGenerationApproval>();
  const validGenerationByAccount = new Map<string, number>();
  const activeAccountByOwnerProvider = new Map<string, string>();
  const jobOwnershipById = new Map<string, BoundGenerationJobOwnership>();
  const invalidationLog: Array<{
    readonly reason: GenerationInvalidationEvent['reason'] | 'scope-change';
    readonly accountRefId: string;
    readonly clearedTools: number;
    readonly clearedQuotes: number;
    readonly clearedApprovals: number;
  }> = [];

  const ownerProviderKey = (ownerProfileId: string, providerId: string) =>
    `${ownerProfileId}::${providerId}`;

  function clearCachesForAccount(accountRefId: string): {
    readonly clearedTools: number;
    readonly clearedQuotes: number;
    readonly clearedApprovals: number;
  } {
    const prefix = `[${JSON.stringify(accountRefId)},`;
    let clearedTools = 0;
    let clearedQuotes = 0;
    let clearedApprovals = 0;
    for (const key of [...toolsByAccountGen.keys()]) {
      if (key.startsWith(prefix)) {
        toolsByAccountGen.delete(key);
        clearedTools += 1;
      }
    }
    for (const key of [...quotesByAccountGen.keys()]) {
      if (key.startsWith(prefix)) {
        quotesByAccountGen.delete(key);
        clearedQuotes += 1;
      }
    }
    for (const key of [...approvalsByAccountGen.keys()]) {
      if (key.startsWith(prefix)) {
        approvalsByAccountGen.delete(key);
        clearedApprovals += 1;
      }
    }
    return { clearedTools, clearedQuotes, clearedApprovals };
  }

  function invalidateForEvent(event: GenerationInvalidationEvent): void {
    const cleared = clearCachesForAccount(event.accountRefId);
    if (event.reason === 'disconnect') {
      validGenerationByAccount.delete(event.accountRefId);
      const opKey = ownerProviderKey(event.ownerProfileId, event.providerId);
      if (activeAccountByOwnerProvider.get(opKey) === event.accountRefId) {
        activeAccountByOwnerProvider.delete(opKey);
      }
    } else if (event.reason === 'switch') {
      validGenerationByAccount.set(event.accountRefId, event.nextGeneration);
    } else {
      validGenerationByAccount.set(event.accountRefId, event.nextGeneration);
      activeAccountByOwnerProvider.set(
        ownerProviderKey(event.ownerProfileId, event.providerId),
        event.accountRefId,
      );
    }
    invalidationLog.push({
      reason: event.reason,
      accountRefId: event.accountRefId,
      ...cleared,
    });
  }

  function invalidateOnScopeChange(accountRefId: string, nextGeneration: number): void {
    const cleared = clearCachesForAccount(accountRefId);
    validGenerationByAccount.set(accountRefId, nextGeneration);
    invalidationLog.push({
      reason: 'scope-change',
      accountRefId,
      ...cleared,
    });
  }

  function isGenerationCurrent(accountRefId: string, connectionGeneration: number): boolean {
    return validGenerationByAccount.get(accountRefId) === connectionGeneration;
  }

  return {
    invalidateForEvent,
    invalidateOnScopeChange,

    recordActiveAccount(account: OpaqueGenerationAccountRef): void {
      validGenerationByAccount.set(account.accountRefId, account.connectionGeneration);
      activeAccountByOwnerProvider.set(
        ownerProviderKey(account.ownerProfileId, account.providerId),
        account.accountRefId,
      );
    },

    cacheDiscovery(snapshot: GenerationDiscoverySnapshot): boolean {
      if (!isGenerationCurrent(snapshot.accountRefId, snapshot.connectionGeneration)) {
        return false;
      }
      toolsByAccountGen.set(
        cacheKey(snapshot.accountRefId, snapshot.connectionGeneration),
        snapshot,
      );
      return true;
    },

    readDiscovery(
      accountRefId: string,
      connectionGeneration: number,
    ): GenerationDiscoverySnapshot | undefined {
      if (!isGenerationCurrent(accountRefId, connectionGeneration)) return undefined;
      return toolsByAccountGen.get(cacheKey(accountRefId, connectionGeneration));
    },

    cacheQuote(quote: GenerationCreditQuote): boolean {
      if (!isGenerationCurrent(quote.accountRefId, quote.connectionGeneration)) return false;
      const itemId = quote.known ? quote.quoteId : 'unknown';
      quotesByAccountGen.set(
        cacheKey(quote.accountRefId, quote.connectionGeneration, itemId),
        quote,
      );
      return true;
    },

    readQuote(
      accountRefId: string,
      connectionGeneration: number,
      quoteId: string,
    ): GenerationCreditQuote | undefined {
      if (!isGenerationCurrent(accountRefId, connectionGeneration)) return undefined;
      return quotesByAccountGen.get(cacheKey(accountRefId, connectionGeneration, quoteId));
    },

    cacheApproval(approval: CachedGenerationApproval): boolean {
      if (!isGenerationCurrent(approval.accountRefId, approval.connectionGeneration)) return false;
      approvalsByAccountGen.set(
        cacheKey(approval.accountRefId, approval.connectionGeneration, approval.approvalDigest),
        approval,
      );
      return true;
    },

    readApproval(
      accountRefId: string,
      connectionGeneration: number,
      approvalDigest: string,
    ): CachedGenerationApproval | undefined {
      if (!isGenerationCurrent(accountRefId, connectionGeneration)) return undefined;
      return approvalsByAccountGen.get(
        cacheKey(accountRefId, connectionGeneration, approvalDigest),
      );
    },

    /**
     * Create a fence for an in-flight provider callback. Late callbacks arriving
     * after A/B switch, refresh, disconnect, or scope change cannot publish
     * cross-account results.
     */
    registerCallbackFence(
      ownerProfileId: string,
      providerId: string,
      accountRefId: string,
      connectionGeneration: number,
    ): CallbackFence {
      const opKey = ownerProviderKey(ownerProfileId, providerId);
      const checkCurrent = () => {
        if (activeAccountByOwnerProvider.get(opKey) !== accountRefId) {
          return {
            ok: false as const,
            code: 'ACCOUNT_MISMATCH' as const,
            reason: 'Active account switched; late callback cannot publish cross-account result.',
          };
        }
        if (!isGenerationCurrent(accountRefId, connectionGeneration)) {
          return {
            ok: false as const,
            code: 'STALE_CONNECTION_GENERATION' as const,
            reason: 'Account connection generation invalidated before callback settled.',
          };
        }
        return { ok: true as const };
      };
      return {
        accountRefId,
        connectionGeneration,
        isCurrent: () => checkCurrent().ok,
        publish<T>(payload: T) {
          const check = checkCurrent();
          if (!check.ok) {
            return { published: false as const, code: check.code, reason: check.reason };
          }
          return { published: true as const, data: payload };
        },
      };
    },

    /** Permanently record a durable job's originating account identity. */
    bindJobToOriginalAccount(
      durableJobId: string,
      account: OpaqueGenerationAccountRef,
    ): BoundGenerationJobOwnership {
      const existing = jobOwnershipById.get(durableJobId);
      if (existing !== undefined) return existing;
      const binding: BoundGenerationJobOwnership = {
        durableJobId,
        originalAccountRefId: account.accountRefId,
        ownerProfileId: account.ownerProfileId,
        providerId: account.providerId,
        issuer: account.issuer,
        subject: account.subject,
        workspaceId: account.workspaceId,
        createdAtGeneration: account.connectionGeneration,
      };
      jobOwnershipById.set(durableJobId, binding);
      return binding;
    },

    /**
     * Verify whether a currently connected account may resume/reconcile an
     * existing durable job. Reconnecting a DIFFERENT account is always refused
     * so debits and results can never transfer across accounts.
     */
    authorizeJobResumption(
      durableJobId: string,
      candidateAccount: OpaqueGenerationAccountRef,
    ):
      | { readonly allowed: true; readonly ownership: BoundGenerationJobOwnership }
      | { readonly allowed: false; readonly code: 'ACCOUNT_MISMATCH'; readonly reason: string } {
      const ownership = jobOwnershipById.get(durableJobId);
      if (!ownership) {
        return {
          allowed: false,
          code: 'ACCOUNT_MISMATCH',
          reason: `Job "${durableJobId}" has no recorded originating account binding.`,
        };
      }
      if (
        ownership.originalAccountRefId !== candidateAccount.accountRefId ||
        ownership.ownerProfileId !== candidateAccount.ownerProfileId ||
        ownership.providerId !== candidateAccount.providerId ||
        ownership.issuer !== candidateAccount.issuer ||
        ownership.subject !== candidateAccount.subject ||
        ownership.workspaceId !== candidateAccount.workspaceId
      ) {
        return {
          allowed: false,
          code: 'ACCOUNT_MISMATCH',
          reason:
            'Job stays bound to its original account. Reconnect the original account to resume; another account cannot assume the debit.',
        };
      }
      return { allowed: true, ownership };
    },

    /**
     * Disconnect an account deliberately: attempt remote revocation when
     * supported, ALWAYS clear local vault secrets, and purge all cached authority.
     */
    async disconnectAndRevoke(input: {
      readonly store: GenerationBindingStore;
      readonly accountRefId: string;
      readonly connectionGeneration: number;
      readonly supportsRemoteRevoke: boolean;
      readonly revokeRemotely?: (tokens: GenerationOAuthTokens) => Promise<boolean>;
    }): Promise<GenerationAdapterResult<{ readonly revokedRemotely: boolean }>> {
      const result = await input.store.disconnectAccount(
        input.accountRefId,
        input.connectionGeneration,
        input.supportsRemoteRevoke ? input.revokeRemotely : undefined,
      );
      clearCachesForAccount(input.accountRefId);
      validGenerationByAccount.delete(input.accountRefId);
      return result;
    },

    getInvalidationLog: () => [...invalidationLog],
  };
}
