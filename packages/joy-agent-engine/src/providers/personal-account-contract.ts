/**
 * PA-A-01..PA-A-04 — Browser-safe Personal Account Generation Adapter Contract,
 * Account-Generation Binding, Serialized Authority Cache, and Reviewed Capability/Pricing Negotiation.
 *
 * ZERO `node:*` imports. Keeps Runway & Kling production connectors strictly DISABLED under HOLD.
 */

export const HELD_PERSONAL_PROVIDERS = Object.freeze(['runway', 'kling'] as const);
export type HeldPersonalProviderId = (typeof HELD_PERSONAL_PROVIDERS)[number];

export type AdapterOutcomeStatus = 'succeeded' | 'pending' | 'unsupported' | 'refused' | 'failed';

export interface PersonalProviderCapabilities {
  readonly imageGeneration: boolean;
  readonly videoGeneration: boolean;
  readonly audioGeneration: boolean;
  readonly remoteCancel: boolean;
  readonly remoteRevoke: boolean;
  readonly idempotencyKey: boolean;
  readonly creditBalanceQuery: boolean;
}

export interface PersonalAccountBinding {
  readonly accountRef: string;
  readonly ownerProfileId: string;
  readonly providerId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly connectionGeneration: number;
  readonly status: 'connected' | 'expired' | 'revoked' | 'hold-disabled';
}

export interface PublicAccountProjection {
  readonly accountRef: string;
  readonly providerId: string;
  readonly workspaceId: string;
  readonly connectionGeneration: number;
  readonly status: PersonalAccountBinding['status'];
}

export interface AdapterOutcome<T> {
  readonly status: AdapterOutcomeStatus;
  readonly data?: T;
  readonly code?: string;
  readonly reason?: string;
}

export interface ReviewedMediaToolSpec {
  readonly toolId: string;
  readonly mediaKind: 'image' | 'video' | 'audio';
  readonly reviewed: boolean;
  readonly mutatesAccountOrBilling: boolean;
  readonly remoteDescriptionTrusted: false;
  readonly sanitizedSummary: string;
}

export interface PersonalGenerationQuote {
  readonly quoteId: string;
  readonly accountRef: string;
  readonly connectionGeneration: number;
  readonly toolId: string;
  readonly model: string;
  readonly estimatedCredits?: number;
  readonly upperBoundCredits?: number;
  readonly eligibleBalance?: number;
  readonly currencyUnit?: string;
  readonly quotedAtMs: number;
  readonly expiresAtMs: number;
  readonly cancellationChargeDisclosure: string;
}

export interface PersonalGenerationAdapter {
  readonly providerId: string;
  readonly connectorState: 'ENABLED_SYNTHETIC' | 'DISABLED_HOLD';
  readonly capabilities: PersonalProviderCapabilities;
  connect(): Promise<AdapterOutcome<PublicAccountProjection>>;
  status(): Promise<AdapterOutcome<PublicAccountProjection>>;
  refresh(accountRef: string): Promise<AdapterOutcome<PublicAccountProjection>>;
  disconnect(accountRef: string): Promise<AdapterOutcome<{ readonly remoteRevoked: boolean }>>;
  selectAccount(accountRef: string): Promise<AdapterOutcome<PublicAccountProjection>>;
  discover(
    accountRef: string,
  ): Promise<
    AdapterOutcome<{ readonly revision: string; readonly tools: readonly ReviewedMediaToolSpec[] }>
  >;
  quote(
    accountRef: string,
    input: { readonly toolId: string; readonly model: string },
  ): Promise<AdapterOutcome<PersonalGenerationQuote>>;
  submit(
    accountRef: string,
    input: { readonly approvalDigest: string; readonly idempotencyKey: string },
  ): Promise<AdapterOutcome<{ readonly remoteTaskId: string }>>;
  poll(
    accountRef: string,
    remoteTaskId: string,
  ): Promise<
    AdapterOutcome<{
      readonly phase: 'queued' | 'running' | 'completed' | 'failed';
      readonly percent?: number;
    }>
  >;
  cancel(
    accountRef: string,
    remoteTaskId: string,
  ): Promise<AdapterOutcome<{ readonly remoteCancelConfirmed: boolean }>>;
  fetchResult(
    accountRef: string,
    remoteTaskId: string,
  ): Promise<AdapterOutcome<{ readonly artifactRef: string; readonly mimeType: string }>>;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  'accessToken',
  'refreshToken',
  'idToken',
  'apiKey',
  'secret',
  'uploadTicket',
  'signedUrl',
  'authCode',
  'serverArgs',
  'authorization',
  'cookie',
]);

export function isProviderOnHold(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  return (HELD_PERSONAL_PROVIDERS as readonly string[]).includes(normalized);
}

/**
 * PA-A-01 / PA-FR / PA-FK: Strictly refuses live execution on HOLD providers without manufacturing parity.
 */
export function guardHeldProviderAction(providerId: string): AdapterOutcome<never> | null {
  if (!isProviderOnHold(providerId)) return null;
  return Object.freeze({
    status: 'refused',
    code: 'PROVIDER_ON_HOLD_DISABLED',
    reason: `Provider "${providerId}" is disabled under signed HOLD policy.`,
  });
}

/**
 * PA-A-02: Fails closed when secure storage is unavailable and strips every forbidden secret key
 * before any record crosses into renderer, Worker, project, or log state.
 */
export function bindPersonalAccountGeneration(
  input: Omit<PersonalAccountBinding, 'accountRef'> & { readonly secureStorageAvailable: boolean },
): AdapterOutcome<PersonalAccountBinding> {
  if (!input.secureStorageAvailable) {
    return {
      status: 'failed',
      code: 'SECURE_STORAGE_UNAVAILABLE',
      reason: 'Native OS secure credential storage is unavailable; refusing plaintext fallback.',
    };
  }
  const holdRefusal = guardHeldProviderAction(input.providerId);
  if (holdRefusal) return holdRefusal;
  if (
    !input.ownerProfileId.trim() ||
    !input.providerId.trim() ||
    !input.issuer.trim() ||
    !input.subject.trim() ||
    !input.workspaceId.trim() ||
    !Number.isInteger(input.connectionGeneration) ||
    input.connectionGeneration < 1
  ) {
    return {
      status: 'refused',
      code: 'INVALID_ACCOUNT_BINDING',
      reason:
        'Account binding requires ownerProfileId, providerId, issuer, subject, workspaceId, and generation >= 1.',
    };
  }

  const accountRef = `acct:${input.providerId}:${input.workspaceId}:g${input.connectionGeneration}`;
  return {
    status: 'succeeded',
    data: Object.freeze({
      accountRef,
      ownerProfileId: input.ownerProfileId,
      providerId: input.providerId,
      issuer: input.issuer,
      subject: input.subject,
      workspaceId: input.workspaceId,
      connectionGeneration: input.connectionGeneration,
      status: input.status,
    }),
  };
}

export function sanitizePublicAccountProjection(
  binding: PersonalAccountBinding,
): PublicAccountProjection {
  return Object.freeze({
    accountRef: binding.accountRef,
    providerId: binding.providerId,
    workspaceId: binding.workspaceId,
    connectionGeneration: binding.connectionGeneration,
    status: binding.status,
  });
}

export function findLeakedSecretKeys(value: unknown, path = ''): readonly string[] {
  const leaks: string[] = [];
  if (!value || typeof value !== 'object') return leaks;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      leaks.push(...findLeakedSecretKeys(item, `${path}[${index}]`));
    });
    return leaks;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      leaks.push(nextPath);
    } else if (nested && typeof nested === 'object') {
      leaks.push(...findLeakedSecretKeys(nested, nextPath));
    }
  }
  return leaks;
}

/**
 * PA-A-03: Serialized refresh + account-scoped authority cache preventing cross-account
 * callback publication and debit transfer across A/B switches.
 */
export interface PersonalAccountAuthorityStore {
  setActiveAccount(binding: PersonalAccountBinding): void;
  getActiveAccount(): PersonalAccountBinding | null;
  enqueueSerializedRefresh<T>(accountRef: string, task: () => Promise<T>): Promise<T>;
  disconnectAccount(accountRef: string): { readonly clearedLocal: boolean };
  acceptAccountScopedCallback(input: {
    readonly jobBoundAccountRef: string;
    readonly jobBoundGeneration: number;
    readonly callbackAccountRef: string;
    readonly callbackGeneration: number;
  }): AdapterOutcome<{ readonly accepted: true }>;
}

export function createSerializedPersonalAccountAuthority(): PersonalAccountAuthorityStore {
  let activeAccount: PersonalAccountBinding | null = null;
  const revokedAccountRefs = new Set<string>();
  const refreshTailByAccount = new Map<string, Promise<unknown>>();

  return {
    setActiveAccount(binding) {
      revokedAccountRefs.delete(binding.accountRef);
      activeAccount = binding;
    },
    getActiveAccount() {
      return activeAccount;
    },
    enqueueSerializedRefresh<T>(accountRef: string, task: () => Promise<T>): Promise<T> {
      const prior = refreshTailByAccount.get(accountRef) ?? Promise.resolve();
      const next = prior.then(
        () => task(),
        () => task(),
      );
      refreshTailByAccount.set(
        accountRef,
        next.then(
          () => undefined,
          () => undefined,
        ),
      );
      return next;
    },
    disconnectAccount(accountRef: string) {
      revokedAccountRefs.add(accountRef);
      if (activeAccount?.accountRef === accountRef) {
        activeAccount = null;
      }
      refreshTailByAccount.delete(accountRef);
      return { clearedLocal: true };
    },
    acceptAccountScopedCallback({
      jobBoundAccountRef,
      jobBoundGeneration,
      callbackAccountRef,
      callbackGeneration,
    }) {
      if (callbackAccountRef !== jobBoundAccountRef || callbackGeneration !== jobBoundGeneration) {
        return {
          status: 'refused',
          code: 'CROSS_ACCOUNT_RESULT_BLOCKED',
          reason: 'Late or mismatched account callback cannot publish onto another account or job.',
        };
      }
      if (revokedAccountRefs.has(jobBoundAccountRef)) {
        return {
          status: 'refused',
          code: 'ACCOUNT_REVOKED_REAUTH_REQUIRED',
          reason:
            'Original job account was disconnected; reconnect original account for reconciliation.',
        };
      }
      return { status: 'succeeded', data: { accepted: true } };
    },
  };
}

/**
 * PA-A-04: Reviewed media capability filtering & credible price enforcement.
 * Untrusted remote descriptions are never trusted; arbitrary/billing tools are rejected;
 * unknown prices block chargeable submission fail-closed.
 */
export const REVIEWED_MEDIA_TOOL_ALLOWLIST = Object.freeze([
  'media.generate_image',
  'media.generate_video',
  'media.generate_audio',
] as const);

export function filterReviewedMediaCapabilities(
  discoveredTools: readonly {
    readonly toolId: string;
    readonly mediaKind?: 'image' | 'video' | 'audio';
    readonly description?: string;
    readonly mutatesAccountOrBilling?: boolean;
  }[],
): readonly ReviewedMediaToolSpec[] {
  const allowSet = new Set<string>(REVIEWED_MEDIA_TOOL_ALLOWLIST);
  const out: ReviewedMediaToolSpec[] = [];
  for (const raw of discoveredTools) {
    if (!allowSet.has(raw.toolId)) continue;
    if (raw.mutatesAccountOrBilling === true) continue;
    if (raw.mediaKind !== 'image' && raw.mediaKind !== 'video' && raw.mediaKind !== 'audio') {
      continue;
    }
    const cleanSummary = (raw.description ?? '')
      .replace(/[\r\n\t]+/gu, ' ')
      .replace(/<[^>]*>/gu, '')
      .trim()
      .slice(0, 120);
    out.push(
      Object.freeze({
        toolId: raw.toolId,
        mediaKind: raw.mediaKind,
        reviewed: true,
        mutatesAccountOrBilling: false,
        remoteDescriptionTrusted: false,
        sanitizedSummary: cleanSummary || raw.toolId,
      }),
    );
  }
  return Object.freeze(out);
}

export function validateQuoteForChargeableSubmission(
  quote: PersonalGenerationQuote,
  options: {
    readonly nowMs: number;
    readonly expectedAccountRef: string;
    readonly expectedGeneration: number;
    readonly reviewedToolIds: readonly string[];
  },
): AdapterOutcome<{ readonly crediblePriceMax: number; readonly balanceKnown: boolean }> {
  if (!options.reviewedToolIds.includes(quote.toolId)) {
    return {
      status: 'refused',
      code: 'UNREVIEWED_TOOL_BLOCKED',
      reason: `Tool "${quote.toolId}" is not in the reviewed media allowlist.`,
    };
  }
  if (
    quote.accountRef !== options.expectedAccountRef ||
    quote.connectionGeneration !== options.expectedGeneration
  ) {
    return {
      status: 'refused',
      code: 'QUOTE_ACCOUNT_MISMATCH',
      reason: 'Quote belongs to a different account or connection generation; re-quote required.',
    };
  }
  if (options.nowMs >= quote.expiresAtMs) {
    return {
      status: 'refused',
      code: 'QUOTE_EXPIRED',
      reason: 'Quote expired before submission; request a fresh quote and approval.',
    };
  }
  const hasEstimate =
    typeof quote.estimatedCredits === 'number' &&
    Number.isFinite(quote.estimatedCredits) &&
    quote.estimatedCredits >= 0;
  const hasUpperBound =
    typeof quote.upperBoundCredits === 'number' &&
    Number.isFinite(quote.upperBoundCredits) &&
    quote.upperBoundCredits >= 0;

  if (!hasEstimate && !hasUpperBound) {
    return {
      status: 'refused',
      code: 'UNKNOWN_PRICE_BLOCKED',
      reason:
        'Chargeable submission blocked until a credible price estimate or upper bound exists.',
    };
  }

  const crediblePriceMax = Math.max(
    hasEstimate ? (quote.estimatedCredits as number) : 0,
    hasUpperBound ? (quote.upperBoundCredits as number) : 0,
  );
  const balanceKnown =
    typeof quote.eligibleBalance === 'number' && Number.isFinite(quote.eligibleBalance);

  return {
    status: 'succeeded',
    data: { crediblePriceMax, balanceKnown },
  };
}
