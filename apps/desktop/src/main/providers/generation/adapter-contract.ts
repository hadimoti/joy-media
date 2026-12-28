/**
 * PA-A-01: Dedicated media-generation adapter contract and compatibility boundary.
 *
 * Kept strictly separate from chat provider transport, chat identity, and chat
 * pricing. Main owns account binding, OAuth, and authorized network I/O; this
 * contract carries only opaque local references and normalized outcomes so no
 * raw tokens, signed URLs, authorization codes, or upload tickets can leak into
 * renderer, model, logs, project, queue, or evidence surfaces.
 */

import {
  isSafePathId,
  promptProblem,
  type GenerationErrorCode,
  type GenerationOutcome,
  type GenerationRoute,
} from './types.js';

export const GENERATION_ADAPTER_CONTRACT_VERSION = 1 as const;

export type GenerationMediaKind = 'image' | 'video';

export type GenerationAdapterStatus =
  'succeeded' | 'pending' | 'unsupported' | 'refused' | 'failed';

export type GenerationRefusalCode =
  | 'AUTH_REQUIRED'
  | 'ACCOUNT_REVOKED'
  | 'INELIGIBLE_PLAN'
  | 'INSUFFICIENT_CREDITS'
  | 'UNKNOWN_PRICE_BLOCKED'
  | 'BAD_PROMPT'
  | 'POLICY_REFUSED'
  | 'STALE_CONNECTION_GENERATION'
  | 'ACCOUNT_MISMATCH'
  | 'APPROVAL_REQUIRED';

export type GenerationFailureCode =
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'RESPONSE_INVALID'
  | 'SCHEMA_DRIFT'
  | 'ROUTE_MISSING'
  | 'EXPIRED_RESULT'
  | 'NETWORK_OR_TIMEOUT'
  | 'INTERNAL_ERROR';

export interface GenerationAdapterCapabilities {
  readonly mediaKinds: readonly GenerationMediaKind[];
  readonly supportsOAuth: boolean;
  readonly supportsRefresh: boolean;
  readonly supportsDisconnectRevoke: boolean;
  readonly supportsMultiAccount: boolean;
  readonly supportsCreditQuote: boolean;
  readonly supportsRemoteCancel: boolean;
  readonly supportsDownloadRetry: boolean;
  readonly supportsImageConditioning: boolean;
  readonly supportsIdempotencyKey: boolean;
  readonly supportsLegacyRouteFallback: boolean;
}

export type GenerationCapabilityKey = Exclude<keyof GenerationAdapterCapabilities, 'mediaKinds'>;

export type GenerationAdapterResult<T> =
  | {
      readonly status: 'succeeded';
      readonly data: T;
      readonly route?: GenerationRoute;
    }
  | {
      readonly status: 'pending';
      readonly phase: 'queued' | 'submitting' | 'running' | 'polling' | 'cancelling';
      readonly taskRef?: string;
      readonly progressPercent?: number;
      readonly retryAfterMs?: number;
      readonly message: string;
    }
  | {
      readonly status: 'unsupported';
      readonly capability: GenerationCapabilityKey | 'media-kind';
      readonly reason: string;
    }
  | {
      readonly status: 'refused';
      readonly code: GenerationRefusalCode;
      readonly message: string;
    }
  | {
      readonly status: 'failed';
      readonly code: GenerationFailureCode;
      readonly message: string;
      readonly retryable: boolean;
    };

/**
 * Opaque local binding tying owner profile, provider, issuer, subject,
 * workspace, and monotonic connection generation together. Never holds tokens.
 */
export interface OpaqueGenerationAccountRef {
  readonly accountRefId: string;
  readonly ownerProfileId: string;
  readonly providerId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
  readonly active: boolean;
}

export interface GenerationConnectionStatus {
  readonly providerId: string;
  readonly connected: boolean;
  readonly activeAccount?: OpaqueGenerationAccountRef;
  readonly accounts: readonly OpaqueGenerationAccountRef[];
  readonly requiresReauth: boolean;
  readonly reason?: string;
}

export interface GenerationConnectRequest {
  readonly ownerProfileId: string;
  readonly accountHint?: string;
  readonly signal?: AbortSignal;
}

export interface GenerationAccountRequest {
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly signal?: AbortSignal;
}

export interface GenerationSelectAccountRequest {
  readonly ownerProfileId: string;
  readonly accountRefId: string;
  readonly signal?: AbortSignal;
}

export interface GenerationDiscoveredModel {
  readonly modelId: string;
  readonly displayName: string;
  readonly mediaKind: GenerationMediaKind;
  readonly supportsImageConditioning: boolean;
  readonly aspectRatios?: readonly string[];
  readonly durationsSeconds?: readonly number[];
  readonly allowedResolutions?: readonly string[];
  readonly resolutionBudget?: string;
  readonly isTemplate?: boolean;
  readonly maxQuantity?: number;
  readonly pricingSource: 'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown';
}

export interface GenerationDiscoverySnapshot {
  readonly providerId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly discoveredAt: string;
  readonly models: readonly GenerationDiscoveredModel[];
  readonly eligibleBalanceKnown: boolean;
  readonly eligibleBalanceUnits?: number;
  readonly balanceUnitLabel?: string;
}

export interface GenerationQuoteRequest {
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly mediaKind: GenerationMediaKind;
  readonly modelId: string;
  readonly templateId?: string;
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly quantity?: number;
  readonly durationSeconds?: number;
  readonly aspectRatio?: string;
  readonly resolution?: string;
  readonly fps?: number;
  readonly seed?: number;
  readonly steps?: number;
  readonly loraPreset?: string;
  readonly startImageRef?: string;
  readonly endImageRef?: string;
  readonly referenceAssetRefs?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface GenerationPreflightMeta {
  readonly canvasDimensions?: string;
  readonly windowPlan?: string;
  readonly queueDepth?: number;
}

export type GenerationCreditQuote =
  | {
      readonly known: true;
      readonly quoteId: string;
      readonly accountRefId: string;
      readonly connectionGeneration: number;
      readonly estimatedCredits: number;
      readonly upperBoundCredits?: number;
      readonly unitLabel: string;
      readonly quotedAt: string;
      readonly expiresAt?: string;
      readonly blocksCharge: false;
      readonly pricingSource?: 'provider-quote' | 'provider-upper-bound' | 'free-local' | 'unknown';
      readonly preflightMeta?: GenerationPreflightMeta;
    }
  | {
      readonly known: false;
      readonly accountRefId: string;
      readonly connectionGeneration: number;
      readonly reason: string;
      readonly blocksCharge: true;
    };

export interface GenerationSubmitRequest extends GenerationQuoteRequest {
  readonly durableJobId: string;
  readonly approvalDigest: string;
  readonly idempotencyKey?: string;
  readonly quoteId?: string;
}

export interface GenerationSubmissionReceipt {
  readonly durableJobId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly providerTaskRef: string;
  readonly acceptedAt: string;
  readonly route?: GenerationRoute;
  readonly remoteState: 'queued' | 'running' | 'succeeded';
  readonly immediateOutputCount?: number;
}

export interface GenerationPollRequest {
  readonly durableJobId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly providerTaskRef: string;
  readonly route?: GenerationRoute;
  readonly signal?: AbortSignal;
}

export interface GenerationPollSnapshot {
  readonly durableJobId: string;
  readonly providerTaskRef: string;
  readonly remoteState: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  readonly progressPercent?: number;
  readonly retryAfterMs?: number;
  readonly outputCount?: number;
  readonly message?: string;
}

export interface GenerationCancelRequest {
  readonly durableJobId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly providerTaskRef: string;
  readonly route?: GenerationRoute;
  readonly signal?: AbortSignal;
}

export interface GenerationCancelOutcome {
  readonly durableJobId: string;
  readonly providerTaskRef: string;
  readonly disposition:
    | 'cancelled-before-send'
    | 'remote-cancel-requested'
    | 'remote-cancel-confirmed'
    | 'local-tracking-stopped';
  readonly creditNote: string;
}

export interface GenerationFetchResultRequest {
  readonly durableJobId: string;
  readonly accountRefId: string;
  readonly connectionGeneration: number;
  readonly providerTaskRef: string;
  readonly outputOrdinal?: number;
  readonly route?: GenerationRoute;
  readonly signal?: AbortSignal;
}

export interface GenerationFetchedArtifact {
  readonly durableJobId: string;
  readonly providerTaskRef: string;
  readonly outputOrdinal: number;
  readonly mediaKind: GenerationMediaKind;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly seed?: string;
  readonly route?: GenerationRoute;
}

/**
 * Full PA-A-01 media-generation adapter interface. Every operation returns a
 * normalized `GenerationAdapterResult<T>` without manufacturing parity for
 * unsupported provider features.
 */
export interface MediaGenerationAdapter {
  readonly contractVersion: typeof GENERATION_ADAPTER_CONTRACT_VERSION;
  readonly providerId: string;
  readonly displayName: string;
  /** Strictly separate from chat transport; adapters cannot reuse chat identity as generation auth. */
  readonly authBoundary: 'generation-dedicated';
  readonly capabilities: GenerationAdapterCapabilities;

  connect(
    request: GenerationConnectRequest,
  ): Promise<GenerationAdapterResult<GenerationConnectionStatus>>;
  status(
    ownerProfileId: string,
    signal?: AbortSignal,
  ): Promise<GenerationAdapterResult<GenerationConnectionStatus>>;
  refresh(
    request: GenerationAccountRequest,
  ): Promise<GenerationAdapterResult<OpaqueGenerationAccountRef>>;
  disconnect(
    request: GenerationAccountRequest,
  ): Promise<GenerationAdapterResult<{ readonly revokedRemotely: boolean }>>;
  selectAccount(
    request: GenerationSelectAccountRequest,
  ): Promise<GenerationAdapterResult<GenerationConnectionStatus>>;
  discover(
    request: GenerationAccountRequest,
  ): Promise<GenerationAdapterResult<GenerationDiscoverySnapshot>>;
  quote(request: GenerationQuoteRequest): Promise<GenerationAdapterResult<GenerationCreditQuote>>;
  submit(
    request: GenerationSubmitRequest,
  ): Promise<GenerationAdapterResult<GenerationSubmissionReceipt>>;
  poll(request: GenerationPollRequest): Promise<GenerationAdapterResult<GenerationPollSnapshot>>;
  cancel(
    request: GenerationCancelRequest,
  ): Promise<GenerationAdapterResult<GenerationCancelOutcome>>;
  fetchResult(
    request: GenerationFetchResultRequest,
  ): Promise<GenerationAdapterResult<GenerationFetchedArtifact>>;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  'accesstoken',
  'refreshtoken',
  'apikey',
  'authorization',
  'authcode',
  'authorizationcode',
  'clientsecret',
  'signedurl',
  'uploadticket',
  'cookie',
  'sessioncookie',
]);

/**
 * Fail-closed check ensuring adapter outputs contain no raw credentials,
 * OAuth codes, upload tickets, or signed download URLs before crossing IPC or
 * persistence boundaries.
 */
export function findForbiddenSecretPaths(value: unknown, prefix = ''): readonly string[] {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return [];
  const findings: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      findings.push(...findForbiddenSecretPaths(item, `${prefix}[${index}]`));
    });
    return findings;
  }
  for (const [key, entry] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      findings.push(path);
      continue;
    }
    findings.push(...findForbiddenSecretPaths(entry, path));
  }
  return findings;
}

export function unsupportedCapabilityResult(
  capability: GenerationCapabilityKey | 'media-kind',
  reason: string,
): GenerationAdapterResult<never> {
  return { status: 'unsupported', capability, reason };
}

/**
 * Translate a legacy `GenerationOutcome<T>` (`types.ts`) into the normalized
 * PA-A-01 `GenerationAdapterResult<T>` envelope without losing error semantics.
 */
export function adaptLegacyGenerationOutcome<T>(
  outcome: GenerationOutcome<T>,
  route?: GenerationRoute,
): GenerationAdapterResult<T> {
  if (outcome.ok) {
    return {
      status: 'succeeded',
      data: outcome.data,
      ...(route === undefined ? {} : { route }),
    };
  }
  const code: GenerationErrorCode = outcome.code;
  switch (code) {
    case 'AUTH':
      return { status: 'refused', code: 'AUTH_REQUIRED', message: outcome.message };
    case 'NOT_ALLOWED':
      return { status: 'refused', code: 'INELIGIBLE_PLAN', message: outcome.message };
    case 'BAD_PROMPT':
      return { status: 'refused', code: 'BAD_PROMPT', message: outcome.message };
    case 'REJECTED':
      return { status: 'refused', code: 'POLICY_REFUSED', message: outcome.message };
    case 'QUOTA':
      return {
        status: 'failed',
        code: 'QUOTA_EXCEEDED',
        message: outcome.message,
        retryable: false,
      };
    case 'ROUTE_MISSING':
      return {
        status: 'failed',
        code: 'ROUTE_MISSING',
        message: outcome.message,
        retryable: true,
      };
    case 'RESPONSE_INVALID':
      return {
        status: 'failed',
        code: 'RESPONSE_INVALID',
        message: outcome.message,
        retryable: false,
      };
  }
}

export interface LegacyMiniMaxCompatibilityPorts {
  readonly accountRef: OpaqueGenerationAccountRef;
  readonly runImage?: (
    route: GenerationRoute,
    prompt: string,
    signal?: AbortSignal,
  ) => Promise<GenerationOutcome<{ readonly mimeType: string; readonly bytes: Uint8Array }>>;
  readonly startVideo?: (
    route: GenerationRoute,
    prompt: string,
    signal?: AbortSignal,
  ) => Promise<GenerationOutcome<{ readonly taskId: string }>>;
  readonly pollVideo?: (
    route: GenerationRoute,
    taskId: string,
    signal?: AbortSignal,
  ) => Promise<
    GenerationOutcome<
      | { readonly state: 'pending'; readonly message?: string }
      | { readonly state: 'ready'; readonly fileId: string }
      | { readonly state: 'failed'; readonly message: string }
    >
  >;
  readonly downloadVideo?: (
    route: GenerationRoute,
    fileId: string,
    signal?: AbortSignal,
  ) => Promise<GenerationOutcome<{ readonly mimeType: string; readonly bytes: Uint8Array }>>;
}

export const MINIMAX_COMPATIBILITY_CAPABILITIES: GenerationAdapterCapabilities = Object.freeze({
  mediaKinds: ['image', 'video'] as const,
  supportsOAuth: false,
  supportsRefresh: false,
  supportsDisconnectRevoke: false,
  supportsMultiAccount: false,
  supportsCreditQuote: false,
  supportsRemoteCancel: false,
  supportsDownloadRetry: true,
  supportsImageConditioning: false,
  supportsIdempotencyKey: false,
  supportsLegacyRouteFallback: true,
});

/**
 * Additive compatibility adapter preserving MiniMax current/legacy generation
 * routes behind the PA-A-01 contract without mutating legacy handlers or
 * fabricating unsupported OAuth/quote/remote-cancel capabilities.
 */
export function createMiniMaxCompatibilityAdapter(
  ports: LegacyMiniMaxCompatibilityPorts,
): MediaGenerationAdapter {
  const cachedImmediateImages = new Map<
    string,
    { readonly mimeType: string; readonly bytes: Uint8Array; readonly route: GenerationRoute }
  >();
  const videoFileIds = new Map<
    string,
    { readonly fileId: string; readonly route: GenerationRoute }
  >();

  const verifyAccount = (accountRefId: string, connectionGeneration: number) => {
    if (accountRefId !== ports.accountRef.accountRefId) {
      return {
        status: 'refused' as const,
        code: 'ACCOUNT_MISMATCH' as const,
        message: 'This generation request belongs to a different account binding.',
      };
    }
    if (connectionGeneration !== ports.accountRef.connectionGeneration) {
      return {
        status: 'refused' as const,
        code: 'STALE_CONNECTION_GENERATION' as const,
        message: 'The account connection changed. Reconfirm before continuing.',
      };
    }
    return undefined;
  };

  async function tryCurrentThenLegacy<T>(
    runner: (route: GenerationRoute) => Promise<GenerationOutcome<T>>,
    preferredRoute?: GenerationRoute,
  ): Promise<{ readonly outcome: GenerationOutcome<T>; readonly route: GenerationRoute }> {
    const routes: readonly GenerationRoute[] =
      preferredRoute === 'legacy' ? ['legacy'] : ['current', 'legacy'];
    let last: { readonly outcome: GenerationOutcome<T>; readonly route: GenerationRoute } = {
      outcome: { ok: false, code: 'ROUTE_MISSING', message: 'No generation route configured.' },
      route: routes[0]!,
    };
    for (const route of routes) {
      const outcome = await runner(route);
      last = { outcome, route };
      if (outcome.ok || outcome.code !== 'ROUTE_MISSING') return last;
    }
    return last;
  }

  return {
    contractVersion: GENERATION_ADAPTER_CONTRACT_VERSION,
    providerId: 'minimax',
    displayName: 'MiniMax (Legacy Compatibility)',
    authBoundary: 'generation-dedicated',
    capabilities: MINIMAX_COMPATIBILITY_CAPABILITIES,

    async connect() {
      return unsupportedCapabilityResult(
        'supportsOAuth',
        'MiniMax compatibility uses an existing API-key profile rather than OAuth connect.',
      );
    },

    async status(ownerProfileId) {
      const matchesOwner = ports.accountRef.ownerProfileId === ownerProfileId;
      return {
        status: 'succeeded',
        data: {
          providerId: 'minimax',
          connected: matchesOwner && ports.accountRef.active,
          ...(matchesOwner ? { activeAccount: ports.accountRef } : {}),
          accounts: matchesOwner ? [ports.accountRef] : [],
          requiresReauth: false,
        },
      };
    },

    async refresh() {
      return unsupportedCapabilityResult(
        'supportsRefresh',
        'API-key compatibility profiles do not support token refresh.',
      );
    },

    async disconnect() {
      return unsupportedCapabilityResult(
        'supportsDisconnectRevoke',
        'API-key compatibility profiles are removed in profile settings rather than OAuth revoke.',
      );
    },

    async selectAccount() {
      return unsupportedCapabilityResult(
        'supportsMultiAccount',
        'MiniMax compatibility binds a single profile at a time.',
      );
    },

    async discover(request) {
      const guard = verifyAccount(request.accountRefId, request.connectionGeneration);
      if (guard) return guard;
      return {
        status: 'succeeded',
        data: {
          providerId: 'minimax',
          accountRefId: ports.accountRef.accountRefId,
          connectionGeneration: ports.accountRef.connectionGeneration,
          discoveredAt: new Date().toISOString(),
          eligibleBalanceKnown: false,
          models: [
            {
              modelId: 'image-01',
              displayName: 'MiniMax Image',
              mediaKind: 'image',
              supportsImageConditioning: false,
              pricingSource: 'unknown',
            },
            {
              modelId: 'MiniMax-Hailuo-2.3',
              displayName: 'MiniMax Hailuo Video',
              mediaKind: 'video',
              supportsImageConditioning: false,
              pricingSource: 'unknown',
            },
          ],
        },
      };
    },

    async quote(request) {
      const guard = verifyAccount(request.accountRefId, request.connectionGeneration);
      if (guard) return guard;
      return unsupportedCapabilityResult(
        'supportsCreditQuote',
        'MiniMax API-key compatibility does not provide pre-flight credit quotes.',
      );
    },

    async submit(request) {
      const guard = verifyAccount(request.accountRefId, request.connectionGeneration);
      if (guard) return guard;
      const problem = promptProblem(request.prompt, 2000);
      if (problem !== undefined) {
        return { status: 'refused', code: 'BAD_PROMPT', message: problem };
      }
      if (request.mediaKind === 'image') {
        if (!ports.runImage) {
          return unsupportedCapabilityResult('media-kind', 'Image generation is not configured.');
        }
        const { outcome, route } = await tryCurrentThenLegacy((r) =>
          ports.runImage!(r, request.prompt, request.signal),
        );
        if (!outcome.ok) return adaptLegacyGenerationOutcome(outcome, route);
        const taskRef = `mm-img-${request.durableJobId}`;
        cachedImmediateImages.set(taskRef, { ...outcome.data, route });
        return {
          status: 'succeeded',
          route,
          data: {
            durableJobId: request.durableJobId,
            accountRefId: request.accountRefId,
            connectionGeneration: request.connectionGeneration,
            providerTaskRef: taskRef,
            acceptedAt: new Date().toISOString(),
            route,
            remoteState: 'succeeded',
            immediateOutputCount: 1,
          },
        };
      }
      if (!ports.startVideo) {
        return unsupportedCapabilityResult('media-kind', 'Video generation is not configured.');
      }
      const { outcome, route } = await tryCurrentThenLegacy((r) =>
        ports.startVideo!(r, request.prompt, request.signal),
      );
      if (!outcome.ok) return adaptLegacyGenerationOutcome(outcome, route);
      if (!isSafePathId(outcome.data.taskId)) {
        return {
          status: 'failed',
          code: 'RESPONSE_INVALID',
          message: 'Provider returned an unsafe task identifier.',
          retryable: false,
        };
      }
      return {
        status: 'succeeded',
        route,
        data: {
          durableJobId: request.durableJobId,
          accountRefId: request.accountRefId,
          connectionGeneration: request.connectionGeneration,
          providerTaskRef: outcome.data.taskId,
          acceptedAt: new Date().toISOString(),
          route,
          remoteState: 'queued',
        },
      };
    },

    async poll(request) {
      const guard = verifyAccount(request.accountRefId, request.connectionGeneration);
      if (guard) return guard;
      const immediate = cachedImmediateImages.get(request.providerTaskRef);
      if (immediate !== undefined) {
        return {
          status: 'succeeded',
          route: immediate.route,
          data: {
            durableJobId: request.durableJobId,
            providerTaskRef: request.providerTaskRef,
            remoteState: 'succeeded',
            outputCount: 1,
          },
        };
      }
      if (!ports.pollVideo) {
        return unsupportedCapabilityResult('media-kind', 'Video polling is not configured.');
      }
      const route = request.route ?? 'current';
      const outcome = await ports.pollVideo(route, request.providerTaskRef, request.signal);
      if (!outcome.ok) return adaptLegacyGenerationOutcome(outcome, route);
      if (outcome.data.state === 'pending') {
        return {
          status: 'pending',
          phase: 'polling',
          taskRef: request.providerTaskRef,
          message: outcome.data.message ?? 'Waiting for provider video generation.',
        };
      }
      if (outcome.data.state === 'failed') {
        return {
          status: 'failed',
          code: 'INTERNAL_ERROR',
          message: outcome.data.message,
          retryable: false,
        };
      }
      if (!isSafePathId(outcome.data.fileId)) {
        return {
          status: 'failed',
          code: 'RESPONSE_INVALID',
          message: 'Provider returned an unsafe file identifier.',
          retryable: false,
        };
      }
      videoFileIds.set(request.providerTaskRef, { fileId: outcome.data.fileId, route });
      return {
        status: 'succeeded',
        route,
        data: {
          durableJobId: request.durableJobId,
          providerTaskRef: request.providerTaskRef,
          remoteState: 'succeeded',
          outputCount: 1,
        },
      };
    },

    async cancel(request) {
      const guard = verifyAccount(request.accountRefId, request.connectionGeneration);
      if (guard) return guard;
      return unsupportedCapabilityResult(
        'supportsRemoteCancel',
        'Legacy MiniMax generation routes do not expose remote job cancellation; stop local tracking instead.',
      );
    },

    async fetchResult(request) {
      const guard = verifyAccount(request.accountRefId, request.connectionGeneration);
      if (guard) return guard;
      const immediate = cachedImmediateImages.get(request.providerTaskRef);
      if (immediate !== undefined) {
        return {
          status: 'succeeded',
          route: immediate.route,
          data: {
            durableJobId: request.durableJobId,
            providerTaskRef: request.providerTaskRef,
            outputOrdinal: request.outputOrdinal ?? 0,
            mediaKind: 'image',
            mimeType: immediate.mimeType,
            bytes: immediate.bytes,
            route: immediate.route,
          },
        };
      }
      const videoRef = videoFileIds.get(request.providerTaskRef);
      if (!videoRef || !ports.downloadVideo) {
        return {
          status: 'failed',
          code: 'EXPIRED_RESULT',
          message: 'Generated media reference is unavailable or has expired.',
          retryable: false,
        };
      }
      const outcome = await ports.downloadVideo(videoRef.route, videoRef.fileId, request.signal);
      if (!outcome.ok) return adaptLegacyGenerationOutcome(outcome, videoRef.route);
      return {
        status: 'succeeded',
        route: videoRef.route,
        data: {
          durableJobId: request.durableJobId,
          providerTaskRef: request.providerTaskRef,
          outputOrdinal: request.outputOrdinal ?? 0,
          mediaKind: 'video',
          mimeType: outcome.data.mimeType,
          bytes: outcome.data.bytes,
          route: videoRef.route,
        },
      };
    },
  };
}
