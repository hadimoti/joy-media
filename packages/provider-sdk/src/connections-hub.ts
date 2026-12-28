import {
  CUSTOM_PROVIDER_AUTH,
  LOCAL_BRIDGE_AUTH,
  STRATA_PROVIDER_ID,
  WANGP_PROVIDER_ID,
  evaluateEndpoint,
  findRegistryProvider,
  generationSupport,
  isCustomProviderId,
  isLocalBridgeProviderId,
} from './registry.js';
import {
  findLeakedCredentials,
  redactDiagnosticText,
  type ConnectionCredentialManager,
} from './secrets.js';
import type { SecretStore } from './types.js';

export const HUB_MODALITY_CAPABILITIES = [
  'text',
  'speech',
  'music_sfx',
  'image',
  'video',
  'search',
] as const;

export type HubModalityCapability = (typeof HUB_MODALITY_CAPABILITIES)[number];

export type ConnectionCategory = 'api-key' | 'subscription-oauth' | 'local-endpoint';

export type ConnectionRouteKind =
  'api-key' | 'oauth' | 'cli-session' | 'local-loopback' | 'local-worker';

export type EffortTier = 'auto' | 'low' | 'medium' | 'high';

export type ConnectionAuthState =
  | 'connected'
  | 'unconfigured'
  | 'expired'
  | 'invalid-key'
  | 'credit-exhausted'
  | 'quota-exhausted'
  | 'cancelled'
  | 'logged-out'
  | 'deleted'
  | 'unavailable';

export type ConnectionFailureCode =
  | 'TOKEN_EXPIRED'
  | 'INVALID_KEY'
  | 'CREDIT_EXHAUSTED'
  | 'QUOTA_EXHAUSTED'
  | 'CANCELLED'
  | 'SESSION_LOGGED_OUT'
  | 'CREDENTIAL_DELETED'
  | 'NOT_CONFIGURED'
  | 'ENDPOINT_REFUSED'
  | 'NETWORK_ERROR'
  | 'UNAVAILABLE';

export const REMOVED_JOY_ACCOUNT_PROVIDERS = [
  'joy-hosted',
  'joy-account',
  'joy-community',
  'kilo',
] as const;

export function isRemovedJoyAccountProvider(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  return (
    (REMOVED_JOY_ACCOUNT_PROVIDERS as readonly string[]).includes(normalized) ||
    normalized.startsWith('joy-account') ||
    normalized.startsWith('joy-community')
  );
}

export function assertNotRemovedJoyAccount(providerId: string): void {
  if (isRemovedJoyAccountProvider(providerId)) {
    throw new Error(
      `Provider '${providerId}' was removed (EXT-02); JOY-owned accounts and Community sign-in are not permitted.`,
    );
  }
}

export type ModalityUnavailableCode =
  | 'NOT_SUPPORTED_BY_ROUTE'
  | 'CHATGPT_SIGNIN_NO_IMAGE_VIDEO'
  | 'NOT_CONFIGURED'
  | 'TOKEN_EXPIRED'
  | 'INVALID_KEY'
  | 'CREDIT_EXHAUSTED'
  | 'QUOTA_EXHAUSTED'
  | 'CANCELLED'
  | 'SESSION_LOGGED_OUT'
  | 'CREDENTIAL_DELETED'
  | 'LOCAL_ONLY_POLICY'
  | 'EXPLICIT_OPT_IN_REQUIRED'
  | 'OFFLINE_OR_UNREACHABLE';

export type ModalityCapabilityEntry =
  | {
      readonly capability: HubModalityCapability;
      readonly supported: true;
      readonly routeLabel: string;
      readonly modelId: string;
      readonly localOnly: boolean;
      readonly billable: boolean;
    }
  | {
      readonly capability: HubModalityCapability;
      readonly supported: false;
      readonly reasonCode: ModalityUnavailableCode;
      readonly reason: string;
    };

export interface ConnectionFailureDetail {
  readonly code: ConnectionFailureCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface ConnectionEntitlement {
  readonly planLabel: string;
  readonly billingModel: 'byok-metered' | 'subscription-included' | 'free-local';
  readonly separateBillingNotice?: string;
}

export interface ConnectionTermsEvidence {
  readonly source: string;
  readonly sourceDate: string;
  readonly riskNotice: string;
  readonly permitted: boolean;
}

export interface ConnectionDataEgressDisclosure {
  readonly dataLeavesProject: boolean;
  readonly destinationHost?: string;
  readonly defaultPayloadScope: 'excerpt-only' | 'none-local';
  readonly summary: string;
}

export interface HubConnectionDescriptor {
  readonly id: string;
  readonly category: ConnectionCategory;
  readonly routeKind: ConnectionRouteKind;
  readonly providerId: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly availableModels: readonly string[];
  readonly effort: EffortTier;
  readonly authState: ConnectionAuthState;
  readonly failureReason?: ConnectionFailureDetail;
  readonly credentialBoundary: string;
  readonly entitlement: ConnectionEntitlement;
  readonly termsEvidence: ConnectionTermsEvidence;
  readonly dataEgressDisclosure: ConnectionDataEgressDisclosure;
  readonly billable: boolean;
  readonly localOnly: boolean;
  readonly advertisedCapabilities: readonly HubModalityCapability[];
  readonly capabilities: Readonly<Record<HubModalityCapability, ModalityCapabilityEntry>>;
}

export interface HubConnectionInput {
  readonly id: string;
  readonly category: ConnectionCategory;
  readonly routeKind: ConnectionRouteKind;
  readonly providerId: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly availableModels?: readonly string[];
  readonly effort?: EffortTier;
  readonly authState?: ConnectionAuthState;
  readonly failureReason?: ConnectionFailureDetail;
  readonly credentialBoundary?: string;
  readonly entitlement?: Partial<ConnectionEntitlement>;
  readonly termsEvidence?: Partial<ConnectionTermsEvidence>;
  readonly acknowledgedPublicEndpoint?: boolean;
  readonly allowExplicitLanBridge?: boolean;
  readonly advertisedCapabilities?: readonly HubModalityCapability[];
  readonly unavailableReasons?: Readonly<
    Partial<
      Record<
        HubModalityCapability,
        { readonly code: ModalityUnavailableCode; readonly reason: string }
      >
    >
  >;
}

export interface CategorizedConnections {
  readonly apiKey: readonly HubConnectionDescriptor[];
  readonly subscriptionOAuth: readonly HubConnectionDescriptor[];
  readonly localEndpoint: readonly HubConnectionDescriptor[];
}

const VALID_ROUTE_KINDS_BY_CATEGORY: Readonly<
  Record<ConnectionCategory, readonly ConnectionRouteKind[]>
> = {
  'api-key': ['api-key'],
  'subscription-oauth': ['oauth', 'cli-session'],
  'local-endpoint': ['local-loopback', 'local-worker'],
};

export function createConnectionDescriptor(input: HubConnectionInput): HubConnectionDescriptor {
  assertNotRemovedJoyAccount(input.providerId);

  const allowedRoutes = VALID_ROUTE_KINDS_BY_CATEGORY[input.category];
  if (!allowedRoutes.includes(input.routeKind)) {
    throw new Error(
      `Invalid connection category/routeKind combination ('${input.category}', '${input.routeKind}') for '${input.id}'.`,
    );
  }

  const isLocalRuntimeRoute =
    input.routeKind === 'local-loopback' || input.routeKind === 'local-worker';
  const localWorker = input.routeKind === 'local-worker' && input.baseUrl === 'local://worker';
  const localCliSession =
    input.routeKind === 'cli-session' && /^local:\/\/[a-z0-9-]+$/i.test(input.baseUrl);
  let destinationHost: string | undefined;
  let isLanBridge = false;

  if (!localWorker && !localCliSession) {
    const endpointProvider =
      input.routeKind === 'cli-session' ||
      (input.category === 'local-endpoint' && !isLocalBridgeProviderId(input.providerId))
        ? 'openai-compatible'
        : input.providerId;
    const verdict = evaluateEndpoint(endpointProvider, input.baseUrl, {
      consentToPublicEndpoint: input.acknowledgedPublicEndpoint === true,
      allowExplicitLanBridge: input.allowExplicitLanBridge === true,
    });
    if (!verdict.allowed) {
      throw new Error(`Refused connection endpoint for '${input.id}': ${verdict.reason}`);
    }
    destinationHost = new URL(input.baseUrl).host;
    isLanBridge = verdict.kind === 'lan-bridge';
    if (isLocalRuntimeRoute && verdict.kind !== 'loopback' && verdict.kind !== 'lan-bridge') {
      throw new Error(
        `Local endpoint connection '${input.id}' must target a loopback host or local://worker.`,
      );
    }
  } else if (localWorker) {
    destinationHost = 'localhost';
  } else {
    destinationHost = input.providerId;
  }

  const localOnly = isLocalRuntimeRoute && !isLanBridge;

  const registryRow = findRegistryProvider(input.providerId);
  const authState: ConnectionAuthState = input.authState ?? 'connected';
  const billable = input.category === 'api-key' && !localOnly;
  const effort: EffortTier = input.effort ?? 'auto';

  const credentialBoundary =
    input.credentialBoundary ??
    (input.routeKind === 'api-key'
      ? 'OS-keychain encrypted API key handle; never written to project files or logs.'
      : input.routeKind === 'oauth'
        ? 'Third-party OAuth token record in OS keychain; JOY Media never receives a password.'
        : input.routeKind === 'cli-session'
          ? 'External signed-in CLI session via typed local stdio; credentials stay inside the CLI tool.'
          : 'Local loopback/worker execution; zero remote credentials required.');

  const entitlement: ConnectionEntitlement = {
    planLabel:
      input.entitlement?.planLabel ??
      (input.category === 'local-endpoint'
        ? 'Local offline runtime'
        : input.category === 'subscription-oauth'
          ? 'Third-party subscription / signed-in session'
          : 'API key (metered BYOK)'),
    billingModel:
      input.entitlement?.billingModel ??
      (input.category === 'local-endpoint'
        ? 'free-local'
        : input.category === 'subscription-oauth'
          ? 'subscription-included'
          : 'byok-metered'),
    ...(input.entitlement?.separateBillingNotice
      ? { separateBillingNotice: input.entitlement.separateBillingNotice }
      : input.providerId === 'chatgpt'
        ? { separateBillingNotice: 'An OpenAI API key is billed separately from ChatGPT.' }
        : {}),
  };

  const termsEvidence: ConnectionTermsEvidence = {
    source:
      input.termsEvidence?.source ??
      registryRow?.auth.source ??
      (isLocalBridgeProviderId(input.providerId)
        ? LOCAL_BRIDGE_AUTH.source
        : isCustomProviderId(input.providerId)
          ? CUSTOM_PROVIDER_AUTH.source
          : `${input.displayName} route declaration`),
    sourceDate:
      input.termsEvidence?.sourceDate ??
      registryRow?.auth.sourceDate ??
      (isLocalBridgeProviderId(input.providerId) ? LOCAL_BRIDGE_AUTH.sourceDate : '2026-12-09'),
    riskNotice:
      input.termsEvidence?.riskNotice ??
      (input.routeKind === 'oauth' || input.routeKind === 'cli-session'
        ? 'Sign-in uses a third-party app/session route and the provider may change or revoke it at any time. An API key is the dependable fallback when explicitly chosen.'
        : (registryRow?.auth.note ??
          (isLocalBridgeProviderId(input.providerId)
            ? LOCAL_BRIDGE_AUTH.note
            : CUSTOM_PROVIDER_AUTH.note))),
    permitted: input.termsEvidence?.permitted ?? true,
  };

  const dataEgressDisclosure: ConnectionDataEgressDisclosure = localOnly
    ? {
        dataLeavesProject: false,
        destinationHost,
        defaultPayloadScope: 'none-local',
        summary: 'Runs locally on this device; project media and prompts do not leave this PC.',
      }
    : isLanBridge
      ? {
          dataLeavesProject: true,
          ...(destinationHost === undefined ? {} : { destinationHost }),
          defaultPayloadScope: 'excerpt-only',
          summary: `Sends data over your local network (LAN) to ${destinationHost ?? input.baseUrl}. Data leaves this device.`,
        }
      : {
          dataLeavesProject: true,
          ...(destinationHost === undefined ? {} : { destinationHost }),
          defaultPayloadScope: 'excerpt-only',
          summary: `Sends only bounded excerpts by default to ${destinationHost ?? input.baseUrl}. Full originals require explicit per-run consent.`,
        };

  const defaultAdvertised: readonly HubModalityCapability[] =
    input.advertisedCapabilities ?? defaultCapabilitiesForRoute(input.providerId, input.routeKind);

  const capabilities = buildCapabilitiesMap({
    providerId: input.providerId,
    routeKind: input.routeKind,
    displayName: input.displayName,
    modelId: input.modelId,
    localOnly,
    billable,
    authState,
    failureReason: input.failureReason,
    advertised: defaultAdvertised,
    unavailableReasons: input.unavailableReasons,
  });

  const models = input.availableModels
    ? [...new Set([input.modelId, ...input.availableModels].filter((m) => m.trim().length > 0))]
    : input.modelId.trim().length > 0
      ? [input.modelId]
      : [];

  return Object.freeze({
    id: input.id,
    category: input.category,
    routeKind: input.routeKind,
    providerId: input.providerId,
    displayName: input.displayName,
    baseUrl: input.baseUrl,
    modelId: input.modelId,
    availableModels: Object.freeze(models),
    effort,
    authState,
    ...(input.failureReason === undefined ? {} : { failureReason: input.failureReason }),
    credentialBoundary,
    entitlement: Object.freeze(entitlement),
    termsEvidence: Object.freeze(termsEvidence),
    dataEgressDisclosure: Object.freeze(dataEgressDisclosure),
    billable,
    localOnly,
    advertisedCapabilities: Object.freeze([...defaultAdvertised]),
    capabilities,
  });
}

function defaultCapabilitiesForRoute(
  providerId: string,
  routeKind: ConnectionRouteKind,
): readonly HubModalityCapability[] {
  if (routeKind === 'local-worker') return ['text', 'speech'];
  if (providerId === WANGP_PROVIDER_ID) return ['image', 'video'];
  if (providerId === STRATA_PROVIDER_ID) return ['text'];
  if (providerId === 'minimax') return ['text', 'image', 'video'];
  if (providerId === 'openai') return ['text', 'speech', 'image'];
  return ['text'];
}

function buildCapabilitiesMap(input: {
  readonly providerId: string;
  readonly routeKind: ConnectionRouteKind;
  readonly displayName: string;
  readonly modelId: string;
  readonly localOnly: boolean;
  readonly billable: boolean;
  readonly authState: ConnectionAuthState;
  readonly failureReason?: ConnectionFailureDetail | undefined;
  readonly advertised: readonly HubModalityCapability[];
  readonly unavailableReasons?:
    | Readonly<
        Partial<
          Record<
            HubModalityCapability,
            { readonly code: ModalityUnavailableCode; readonly reason: string }
          >
        >
      >
    | undefined;
}): Readonly<Record<HubModalityCapability, ModalityCapabilityEntry>> {
  const entries = {} as Record<HubModalityCapability, ModalityCapabilityEntry>;
  const authBlockedReason = unavailableReasonForAuthState(input.authState, input.failureReason);

  for (const capability of HUB_MODALITY_CAPABILITIES) {
    if (authBlockedReason !== undefined) {
      entries[capability] = Object.freeze({
        capability,
        supported: false,
        reasonCode: authBlockedReason.code,
        reason: authBlockedReason.reason,
      });
      continue;
    }

    if (
      input.providerId === 'chatgpt' &&
      (capability === 'image' || capability === 'video') &&
      !generationSupport('chatgpt', capability).supported
    ) {
      entries[capability] = Object.freeze({
        capability,
        supported: false,
        reasonCode: 'CHATGPT_SIGNIN_NO_IMAGE_VIDEO',
        reason: generationSupport('chatgpt', capability).supported
          ? ''
          : (
              generationSupport('chatgpt', capability) as {
                readonly supported: false;
                readonly reason: string;
              }
            ).reason,
      });
      continue;
    }

    const explicitUnavailable = input.unavailableReasons?.[capability];
    if (explicitUnavailable !== undefined) {
      entries[capability] = Object.freeze({
        capability,
        supported: false,
        reasonCode: explicitUnavailable.code,
        reason: explicitUnavailable.reason,
      });
      continue;
    }

    if (!input.advertised.includes(capability)) {
      entries[capability] = Object.freeze({
        capability,
        supported: false,
        reasonCode: 'NOT_SUPPORTED_BY_ROUTE',
        reason: `${input.displayName} does not expose '${capability}' on the ${input.routeKind} route.`,
      });
      continue;
    }

    entries[capability] = Object.freeze({
      capability,
      supported: true,
      routeLabel: `${input.displayName} (${input.routeKind})`,
      modelId: input.modelId,
      localOnly: input.localOnly,
      billable: input.billable,
    });
  }

  return Object.freeze(entries);
}

function unavailableReasonForAuthState(
  authState: ConnectionAuthState,
  failureReason?: ConnectionFailureDetail,
): { readonly code: ModalityUnavailableCode; readonly reason: string } | undefined {
  switch (authState) {
    case 'connected':
      return undefined;
    case 'unconfigured':
      return {
        code: 'NOT_CONFIGURED',
        reason: failureReason?.message ?? 'Connection is not configured.',
      };
    case 'expired':
      return {
        code: 'TOKEN_EXPIRED',
        reason: failureReason?.message ?? 'Saved access token expired. Sign in again.',
      };
    case 'invalid-key':
      return {
        code: 'INVALID_KEY',
        reason: failureReason?.message ?? 'API key or credential was rejected.',
      };
    case 'credit-exhausted':
      return {
        code: 'CREDIT_EXHAUSTED',
        reason: failureReason?.message ?? 'Provider account credit is exhausted.',
      };
    case 'quota-exhausted':
      return {
        code: 'QUOTA_EXHAUSTED',
        reason: failureReason?.message ?? 'Provider quota or rate limit was reached.',
      };
    case 'cancelled':
      return {
        code: 'CANCELLED',
        reason: failureReason?.message ?? 'Authentication was cancelled.',
      };
    case 'logged-out':
      return {
        code: 'SESSION_LOGGED_OUT',
        reason: failureReason?.message ?? 'Connection was logged out and revoked.',
      };
    case 'deleted':
      return {
        code: 'CREDENTIAL_DELETED',
        reason: failureReason?.message ?? 'Stored connection credentials were deleted.',
      };
    case 'unavailable':
    default:
      return {
        code: 'OFFLINE_OR_UNREACHABLE',
        reason: failureReason?.message ?? 'Route is offline or unavailable.',
      };
  }
}

export function categorizeConnections(
  connections: readonly HubConnectionDescriptor[],
): CategorizedConnections {
  return Object.freeze({
    apiKey: Object.freeze(connections.filter((c) => c.category === 'api-key')),
    subscriptionOAuth: Object.freeze(
      connections.filter((c) => c.category === 'subscription-oauth'),
    ),
    localEndpoint: Object.freeze(connections.filter((c) => c.category === 'local-endpoint')),
  });
}

export function classifyConnectionError(
  input: {
    readonly httpStatus?: number;
    readonly code?: string;
    readonly message?: string;
  },
  store?: SecretStore,
): ConnectionFailureDetail & { readonly authState: ConnectionAuthState } {
  const code = input.code?.toUpperCase() ?? '';
  const rawMessage = input.message ?? '';
  const safeMessage = redactDiagnosticText(rawMessage, [], store);

  if (code === 'CANCELLED' || code === 'ABORT_ERR' || /cancelled|aborted/i.test(safeMessage)) {
    return {
      code: 'CANCELLED',
      authState: 'cancelled',
      message: safeMessage || 'Connection sign-in or request was cancelled.',
      retryable: true,
    };
  }
  if (code === 'SESSION_REVOKED' || code === 'SESSION_LOGGED_OUT') {
    return {
      code: 'SESSION_LOGGED_OUT',
      authState: 'logged-out',
      message: safeMessage || 'Session was logged out and revoked.',
      retryable: false,
    };
  }
  if (code === 'CREDENTIAL_DELETED') {
    return {
      code: 'CREDENTIAL_DELETED',
      authState: 'deleted',
      message: safeMessage || 'Connection credentials were deleted.',
      retryable: false,
    };
  }
  if (
    code === 'SIGN_IN_REQUIRED' ||
    code === 'TOKEN_EXPIRED' ||
    /expired|invalid_grant/i.test(safeMessage)
  ) {
    return {
      code: 'TOKEN_EXPIRED',
      authState: 'expired',
      message: safeMessage || 'The saved access token has expired. Sign in again to reconnect.',
      retryable: true,
    };
  }
  if (input.httpStatus === 402 || code === 'BILLING_REQUIRED' || code === 'CREDIT_EXHAUSTED') {
    return {
      code: 'CREDIT_EXHAUSTED',
      authState: 'credit-exhausted',
      message: safeMessage || 'Provider credit is exhausted.',
      retryable: false,
    };
  }
  if (
    input.httpStatus === 429 ||
    code === 'RATE_LIMITED' ||
    code === 'PLAN_LIMIT_REACHED' ||
    code === 'QUOTA_EXHAUSTED'
  ) {
    return {
      code: 'QUOTA_EXHAUSTED',
      authState: 'quota-exhausted',
      message: safeMessage || 'Provider quota or usage limit was reached.',
      retryable: true,
    };
  }
  if (
    input.httpStatus === 401 ||
    input.httpStatus === 403 ||
    code === 'AUTH_FAILED' ||
    code === 'INVALID_KEY'
  ) {
    return {
      code: 'INVALID_KEY',
      authState: 'invalid-key',
      message: safeMessage || 'Provider rejected the API key or credential.',
      retryable: false,
    };
  }
  if (code === 'ENDPOINT_REFUSED' || code === 'BASE_URL_REFUSED' || code === 'BASE_URL_INSECURE') {
    return {
      code: 'ENDPOINT_REFUSED',
      authState: 'unavailable',
      message: safeMessage || 'Endpoint policy refused the connection address.',
      retryable: false,
    };
  }
  if (code === 'NOT_CONFIGURED') {
    return {
      code: 'NOT_CONFIGURED',
      authState: 'unconfigured',
      message: safeMessage || 'Connection is not configured.',
      retryable: false,
    };
  }
  return {
    code: 'UNAVAILABLE',
    authState: 'unavailable',
    message: safeMessage || 'Provider route is currently unavailable.',
    retryable: true,
  };
}

export interface ModalityMatrixItem {
  readonly capability: HubModalityCapability;
  readonly available: boolean;
  readonly activeRoutes: readonly {
    readonly connectionId: string;
    readonly displayName: string;
    readonly routeKind: ConnectionRouteKind;
    readonly modelId: string;
    readonly localOnly: boolean;
    readonly billable: boolean;
  }[];
  readonly unavailableReasons: readonly {
    readonly connectionId: string;
    readonly displayName: string;
    readonly reasonCode: ModalityUnavailableCode;
    readonly reason: string;
  }[];
}

export function inspectModalityCapabilities(
  connections: readonly HubConnectionDescriptor[],
): Readonly<Record<HubModalityCapability, ModalityMatrixItem>> {
  const matrix = {} as Record<HubModalityCapability, ModalityMatrixItem>;
  for (const capability of HUB_MODALITY_CAPABILITIES) {
    const activeRoutes: ModalityMatrixItem['activeRoutes'][number][] = [];
    const unavailableReasons: ModalityMatrixItem['unavailableReasons'][number][] = [];

    for (const connection of connections) {
      const entry = connection.capabilities[capability];
      if (entry.supported) {
        activeRoutes.push({
          connectionId: connection.id,
          displayName: connection.displayName,
          routeKind: connection.routeKind,
          modelId: entry.modelId,
          localOnly: entry.localOnly,
          billable: entry.billable,
        });
      } else {
        unavailableReasons.push({
          connectionId: connection.id,
          displayName: connection.displayName,
          reasonCode: entry.reasonCode,
          reason: entry.reason,
        });
      }
    }

    matrix[capability] = Object.freeze({
      capability,
      available: activeRoutes.length > 0,
      activeRoutes: Object.freeze(activeRoutes),
      unavailableReasons: Object.freeze(unavailableReasons),
    });
  }
  return Object.freeze(matrix);
}

export interface ModalityRouteRequest {
  readonly capability: HubModalityCapability;
  readonly preferredConnectionId?: string;
  /**
   * Must be explicitly true to select a billed/paid BYOK route. Local and
   * subscription routes NEVER silently fall back to a billed route.
   */
  readonly allowPaidRoute?: boolean;
  /**
   * When an existing local or subscription route is registered for this modality
   * but unavailable/failed, paid fallback remains blocked unless explicitly opted in.
   */
  readonly allowPaidFallback?: boolean;
  readonly allowRemoteEgress?: boolean;
  readonly requireLocal?: boolean;
}

export type ModalityRouteResolution =
  | {
      readonly ok: true;
      readonly connection: HubConnectionDescriptor;
      readonly capability: HubModalityCapability;
      readonly billable: boolean;
      readonly localOnly: boolean;
      readonly fallbackUsed: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'NO_SUCH_CONNECTION'
        | 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK'
        | 'PAID_ROUTE_OPT_IN_REQUIRED'
        | 'LOCAL_ONLY_POLICY'
        | 'CAPABILITY_UNAVAILABLE';
      readonly reason: string;
      readonly fallbackBlocked: true;
      readonly candidatePaidRouteIds: readonly string[];
    };

/**
 * Deterministic capability router across the 6 modalities. Strictly refuses
 * silent fallback from an unavailable, failed, or unconfigured local or
 * subscription route to a billed/paid route.
 */
export function routeModalityCapability(
  connections: readonly HubConnectionDescriptor[],
  request: ModalityRouteRequest,
): ModalityRouteResolution {
  const paidCandidates = connections
    .filter(
      (c) =>
        c.billable && c.authState === 'connected' && c.capabilities[request.capability].supported,
    )
    .map((c) => c.id);

  if (request.preferredConnectionId !== undefined) {
    const preferred = connections.find((c) => c.id === request.preferredConnectionId);
    if (preferred === undefined) {
      return {
        ok: false,
        code: 'NO_SUCH_CONNECTION',
        reason: `Connection '${request.preferredConnectionId}' was not found; silent fallback is blocked.`,
        fallbackBlocked: true,
        candidatePaidRouteIds: paidCandidates,
      };
    }
    if (request.requireLocal && !preferred.localOnly) {
      return {
        ok: false,
        code: 'LOCAL_ONLY_POLICY',
        reason: `Connection '${preferred.displayName}' sends data remotely while local-only execution is required.`,
        fallbackBlocked: true,
        candidatePaidRouteIds: paidCandidates,
      };
    }
    if (!preferred.localOnly && request.allowRemoteEgress === false) {
      return {
        ok: false,
        code: 'LOCAL_ONLY_POLICY',
        reason: `Remote egress is disabled; refusing connection '${preferred.displayName}'.`,
        fallbackBlocked: true,
        candidatePaidRouteIds: paidCandidates,
      };
    }
    const cap = preferred.capabilities[request.capability];
    if (!cap.supported) {
      const code =
        !preferred.billable && paidCandidates.length > 0
          ? 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK'
          : 'CAPABILITY_UNAVAILABLE';
      return {
        ok: false,
        code,
        reason: `${cap.reason} Silent fallback to other routes is forbidden.`,
        fallbackBlocked: true,
        candidatePaidRouteIds: paidCandidates,
      };
    }
    if (preferred.billable && request.allowPaidRoute !== true) {
      return {
        ok: false,
        code: 'PAID_ROUTE_OPT_IN_REQUIRED',
        reason: `Connection '${preferred.displayName}' is a billed route and requires explicit paid-route authorization.`,
        fallbackBlocked: true,
        candidatePaidRouteIds: paidCandidates,
      };
    }
    return {
      ok: true,
      connection: preferred,
      capability: request.capability,
      billable: preferred.billable,
      localOnly: preferred.localOnly,
      fallbackUsed: false,
    };
  }

  // No preferred connection specified: inspect eligible routes, preferring non-billable local then subscription.
  const eligible = connections.filter((c) => {
    if (!c.capabilities[request.capability].supported) return false;
    if (request.requireLocal && !c.localOnly) return false;
    if (!c.localOnly && request.allowRemoteEgress === false) return false;
    return true;
  });

  const nonBillable = eligible
    .filter((c) => !c.billable)
    .sort((a, b) => Number(b.localOnly) - Number(a.localOnly));

  if (nonBillable.length > 0) {
    const selected = nonBillable[0]!;
    return {
      ok: true,
      connection: selected,
      capability: request.capability,
      billable: false,
      localOnly: selected.localOnly,
      fallbackUsed: false,
    };
  }

  // Inspect whether any registered local or subscription route natively covers this capability,
  // even if currently expired, logged-out, or offline. Such routes MUST NEVER silently fall back to paid routes.
  const nonBillableRegisteredForCapability = connections.some(
    (c) =>
      !c.billable &&
      c.advertisedCapabilities.includes(request.capability) &&
      !(
        c.providerId === 'chatgpt' &&
        (request.capability === 'image' || request.capability === 'video')
      ),
  );

  // Non-billable routes are unavailable/unconfigured/blocked. NEVER fall back silently to paid routes!
  if (
    paidCandidates.length > 0 &&
    (request.allowPaidRoute !== true ||
      (nonBillableRegisteredForCapability && request.allowPaidFallback !== true))
  ) {
    return {
      ok: false,
      code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      reason: `No local or subscription route can execute '${request.capability}'. Silent fallback to paid routes (${paidCandidates.join(', ')}) is blocked unless explicitly authorized.`,
      fallbackBlocked: true,
      candidatePaidRouteIds: paidCandidates,
    };
  }

  const paidEligible = eligible.filter((c) => c.billable);
  if (
    paidEligible.length > 0 &&
    request.allowPaidRoute === true &&
    (!nonBillableRegisteredForCapability || request.allowPaidFallback === true)
  ) {
    const selected = paidEligible[0]!;
    return {
      ok: true,
      connection: selected,
      capability: request.capability,
      billable: true,
      localOnly: selected.localOnly,
      fallbackUsed: nonBillableRegisteredForCapability,
    };
  }

  return {
    ok: false,
    code: 'CAPABILITY_UNAVAILABLE',
    reason: `No configured connection can execute '${request.capability}'.`,
    fallbackBlocked: true,
    candidatePaidRouteIds: paidCandidates,
  };
}

export interface PersistedConnectionSelection {
  readonly connectionId: string;
  readonly modelId: string;
  readonly effort: EffortTier;
  readonly authState?: ConnectionAuthState;
  readonly failureReason?: ConnectionFailureDetail;
}

export interface ConnectionsHubSnapshot {
  readonly version: 1;
  readonly selectedConnectionId?: string;
  readonly selections: Readonly<Record<string, PersistedConnectionSelection>>;
  readonly corrupted?: true;
  readonly diagnostic?: string;
}

export interface ConnectionsHubStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const CONNECTIONS_HUB_STORAGE_KEY = 'joy-media.connections-hub.v1';

export function saveConnectionsHubSnapshot(
  storage: ConnectionsHubStorage,
  snapshot: ConnectionsHubSnapshot,
  store?: SecretStore,
): void {
  const leaks = findLeakedCredentials(snapshot, store);
  if (leaks.length > 0) {
    throw new Error(`Refusing to persist Connections Hub snapshot with credentials: ${leaks[0]}`);
  }
  storage.setItem(CONNECTIONS_HUB_STORAGE_KEY, JSON.stringify(snapshot));
}

export function loadConnectionsHubSnapshot(storage: ConnectionsHubStorage): ConnectionsHubSnapshot {
  const raw = storage.getItem(CONNECTIONS_HUB_STORAGE_KEY);
  if (raw === null) return { version: 1, selections: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        version: 1,
        selections: {},
        corrupted: true,
        diagnostic:
          'Corrupted Connections Hub snapshot root value; failing closed to empty selection.',
      };
    }
    const obj = parsed as Partial<ConnectionsHubSnapshot>;
    if (
      obj.version !== 1 ||
      typeof obj.selections !== 'object' ||
      obj.selections === null ||
      Array.isArray(obj.selections)
    ) {
      return {
        version: 1,
        selections: {},
        corrupted: true,
        diagnostic:
          'Corrupted Connections Hub snapshot version or selections map; failing closed to empty selection.',
      };
    }
    const selections: Record<string, PersistedConnectionSelection> = {};
    let hadInvalidEntry = false;
    for (const [id, entry] of Object.entries(obj.selections)) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        typeof entry.connectionId === 'string' &&
        typeof entry.modelId === 'string' &&
        (entry.effort === 'auto' ||
          entry.effort === 'low' ||
          entry.effort === 'medium' ||
          entry.effort === 'high')
      ) {
        selections[id] = {
          connectionId: entry.connectionId,
          modelId: entry.modelId,
          effort: entry.effort,
          ...(entry.authState === undefined ? {} : { authState: entry.authState }),
          ...(entry.failureReason === undefined ? {} : { failureReason: entry.failureReason }),
        };
      } else {
        hadInvalidEntry = true;
      }
    }
    if (hadInvalidEntry) {
      return {
        version: 1,
        selections: {},
        corrupted: true,
        diagnostic: 'Corrupted Connections Hub selection entry; failing closed to empty selection.',
      };
    }
    return {
      version: 1,
      ...(typeof obj.selectedConnectionId === 'string'
        ? { selectedConnectionId: obj.selectedConnectionId }
        : {}),
      selections,
    };
  } catch (error) {
    return {
      version: 1,
      selections: {},
      corrupted: true,
      diagnostic: `Malformed Connections Hub JSON snapshot (${error instanceof Error ? error.message : 'parse error'}).`,
    };
  }
}

/**
 * Reopens persisted hub selections and reconciles every credentialed route
 * against the live CredentialManager so expired, logged-out, or deleted
 * sessions surface exact typed failure reasons and cannot run after restart.
 */
export async function reopenConnectionsHub(input: {
  readonly storage: ConnectionsHubStorage;
  readonly connections: readonly HubConnectionInput[];
  readonly credentialManager?: ConnectionCredentialManager;
}): Promise<{
  readonly selectedConnectionId?: string;
  readonly connections: readonly HubConnectionDescriptor[];
  readonly snapshotCorrupted?: true;
  readonly snapshotDiagnostic?: string;
}> {
  const snapshot = loadConnectionsHubSnapshot(input.storage);
  const rebuilt: HubConnectionDescriptor[] = [];

  for (const base of input.connections) {
    const saved = snapshot.selections[base.id];
    let authState: ConnectionAuthState = base.authState ?? saved?.authState ?? 'connected';
    let failureReason: ConnectionFailureDetail | undefined =
      base.failureReason ?? saved?.failureReason;

    if (input.credentialManager && base.category !== 'local-endpoint') {
      const check = await input.credentialManager.acquireCredential(base.id);
      if (!check.ok) {
        if (check.code === 'SESSION_REVOKED') {
          authState = 'logged-out';
          failureReason = { code: 'SESSION_LOGGED_OUT', message: check.message, retryable: false };
        } else if (check.code === 'CREDENTIAL_DELETED') {
          authState = 'deleted';
          failureReason = { code: 'CREDENTIAL_DELETED', message: check.message, retryable: false };
        } else if (check.code === 'TOKEN_EXPIRED') {
          authState = 'expired';
          failureReason = { code: 'TOKEN_EXPIRED', message: check.message, retryable: true };
        } else if (
          check.code === 'CREDENTIAL_NOT_FOUND' ||
          check.code === 'CREDENTIAL_UNAVAILABLE'
        ) {
          authState = 'unconfigured';
          failureReason = { code: 'NOT_CONFIGURED', message: check.message, retryable: false };
        }
      } else {
        authState = base.authState ?? 'connected';
        failureReason = base.failureReason;
      }
    }

    rebuilt.push(
      createConnectionDescriptor({
        ...base,
        modelId: saved?.modelId ?? base.modelId,
        effort: saved?.effort ?? base.effort ?? 'auto',
        authState,
        ...(failureReason === undefined ? {} : { failureReason }),
      }),
    );
  }

  return {
    ...(snapshot.selectedConnectionId === undefined
      ? {}
      : { selectedConnectionId: snapshot.selectedConnectionId }),
    ...(snapshot.corrupted ? { snapshotCorrupted: true as const } : {}),
    ...(snapshot.diagnostic === undefined ? {} : { snapshotDiagnostic: snapshot.diagnostic }),
    connections: Object.freeze(rebuilt),
  };
}
