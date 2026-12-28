import { JOY_CODE_OPERATION_KINDS, type JoyCodeOperationKind } from '@joy-media/agent-tools';
import {
  REGISTRY_PROVIDER_IDS,
  parseAgentReasoningEffort,
  type AgentReasoningEffort,
  type AgentSlotId,
  type RegistryProviderId,
} from '@joy-media/provider-sdk';
import {
  JOY_AGENT_EXECUTION_MODES,
  JOY_AGENT_PERMISSION_CLASSES,
  JOY_AGENT_POLICY_VERSION,
  type JoyAgentBudgetPolicyInput,
  type JoyAgentExecutionMode,
  type JoyAgentPermissionClass,
  type JoyAgentPermissionPolicy,
  type JoyAgentPublicUsage,
} from '@joy-media/joy-agent-engine';
import type { HostRpcWireMessage } from './host-rpc.js';
import {
  isJoyAgentHostToolName,
  JOY_AGENT_HOST_TOOL_NAMES,
  type JoyAgentHostToolName,
} from './host-tool-contract.js';
import { jsonUtf8Size } from './json-bytes.js';

/**
 * The deadline of one provider call in a connection test, and the number of calls a test makes. The
 * engine worker enforces the first and the engine client's watchdog is sized from both.
 */
export const PROVIDER_CONNECTION_CALL_TIMEOUT_MS = 45_000;
export const CONNECTION_TEST_CALLS = 3;

/**
 * Public main-thread/Worker transport version. V2 deliberately removes the
 * old implicit structured-run context channel: structured runs get bounded
 * facts and compiler results through host RPC instead.
 */
export const JOY_AGENT_PROTOCOL_VERSION = 2 as const;

/** Exhaustive, product-owned inventory of AI entry points. */
export type JoyAgentTaskKind =
  | 'joy-code'
  | 'creative-brief'
  | 'asset-edit'
  | 'text'
  | 'effects'
  | 'filters'
  | 'transitions'
  | 'color'
  | 'motion'
  | 'camera'
  | 'captions'
  | 'audio'
  | '3d'
  | 'workflow'
  | 'media-job';

export type JoyAgentPhase =
  | 'connecting'
  | 'thinking'
  | 'inspecting'
  | 'planning'
  | 'previewing'
  | 'awaiting-approval'
  | 'applying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type JoyAgentErrorCode =
  | 'JOY_AGENT_ABORTED'
  | 'JOY_AGENT_TIMEOUT'
  | 'JOY_AGENT_IDLE_TIMEOUT'
  | 'JOY_AGENT_APPROVAL_EXPIRED'
  | 'JOY_AGENT_PERMISSION_DENIED'
  | 'JOY_AGENT_BUDGET_EXHAUSTED'
  | 'JOY_AGENT_CORS_OR_NETWORK'
  | 'JOY_AGENT_AUTH_FAILED'
  | 'JOY_AGENT_BILLING_REQUIRED'
  | 'JOY_AGENT_RESPONSE_TOO_LARGE'
  | 'JOY_AGENT_INVALID_TOOL'
  | 'JOY_AGENT_INVALID_PROPOSAL'
  | 'JOY_AGENT_STALE_REVISION'
  | 'JOY_AGENT_PROVIDER_INCOMPATIBLE'
  | 'JOY_AGENT_PROVIDER_UNAVAILABLE'
  | 'JOY_AGENT_RATE_LIMITED'
  | 'JOY_AGENT_TOOL_LIMIT'
  | 'JOY_AGENT_EMPTY_ANSWER';

export type JoyAgentProvider =
  'joy-hosted' | 'openrouter' | 'openai-compatible' | 'kilo' | 'custom';

/** Real provider identity preserved independently of transport (6A-08). */
export type JoyAgentProviderId = RegistryProviderId | 'openai-compatible' | 'custom' | 'strata';
export type JoyAgentReasoningEffort = AgentReasoningEffort;

const ALL_PROVIDER_IDS: ReadonlySet<string> = new Set<string>([
  ...REGISTRY_PROVIDER_IDS,
  'openai-compatible',
  'custom',
  'strata',
]);

export function isJoyAgentProviderId(value: unknown): value is JoyAgentProviderId {
  return typeof value === 'string' && ALL_PROVIDER_IDS.has(value);
}

/** The providers this build runs. The other IDs stay in JoyAgentProvider for the legacy-profile reader. */
export type JoyProviderMode = 'openrouter' | 'openai-compatible' | 'custom';

const SUPPORTED_PROVIDER_IDS: readonly string[] = ['openrouter', 'openai-compatible', 'custom'];

/** A configure call refuses any provider this build does not run (PLAN-v4 §4a). */
export function isSupportedProvider(provider: unknown): provider is JoyProviderMode {
  return typeof provider === 'string' && SUPPORTED_PROVIDER_IDS.includes(provider);
}

/**
 * The model connection the engine runs on. It names a saved profile, and the main process holds
 * that profile's key (PLAN-v4 §6a, §6b). No key and no URL cross into this side.
 */
/**
 * The saved profile whose key the main process holds. The key itself never reaches this side.
 */
export interface ByokSessionConfig {
  readonly provider: JoyProviderMode;
  /** Real registry or custom/local provider ID preserved independently of transport (6A-08). */
  readonly providerId?: JoyAgentProviderId | undefined;
  /** Human-readable saved profile name, never a secret or path. */
  readonly profileName?: string | undefined;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly profileId: string;
  /** Real reasoning effort forwarded to provider adapters on real agent turns (6A-08). */
  readonly reasoningEffort?: JoyAgentReasoningEffort | undefined;
  /** Optional detected context length for local bridge models (e.g. Strata). */
  readonly contextLength?: number | undefined;
  /** Optional model-advertised max output token cap (allows Strata to scale up to 32,768). */
  readonly maxOutputTokens?: number | undefined;
  /** The agent slot the session runs in, when it runs in one. It stays on the main thread; the Worker never sees it. */
  readonly slot?: AgentSlotId | undefined;
}

/** The outcome of one provider call the main process made through the broker. */
export type ProviderCallResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface ByokSessionStatus {
  readonly provider: JoyAgentProvider;
  /** Real registry or custom/local provider ID preserved independently of transport (6A-08). */
  readonly providerId?: JoyAgentProviderId | undefined;
  readonly profileName?: string | undefined;
  readonly modelId: string;
  readonly reasoningEffort?: JoyAgentReasoningEffort | undefined;
  readonly contextLength?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly capability: 'untested' | 'tool-loop' | 'plan-only' | 'incompatible';
  readonly message?: string;
  /** Why the connection stopped, when the provider named it: its usage limit was reached. */
  readonly reason?: 'rate-limited';
  /** Set only on the main-thread client after the desktop brokers this exact profile. */
  readonly desktopAuthentication?: { readonly kind: 'chatgpt-oauth'; readonly profileId: string };
}

/**
 * These are deliberately limited to media that can be tested with a tiny,
 * product-owned synthetic payload. A successful capability probe is not an
 * owner-media consent grant and it never carries a media payload over this
 * public Worker boundary.
 */
export const JOY_AGENT_MEDIA_MODALITIES = ['image', 'audio', 'video'] as const;

export type JoyAgentMediaModality = (typeof JOY_AGENT_MEDIA_MODALITIES)[number];

/** `unavailable` means unsupported, rejected, malformed, or not proven. */
export type JoyAgentMediaCapabilityState = 'supported' | 'unavailable';

/**
 * Redacted, in-memory result of an explicit media capability probe. It omits
 * the endpoint, credential, prompt, synthetic payload, and provider body.
 */
export interface JoyAgentMediaCapabilityReport {
  readonly modelId: string;
  readonly image: JoyAgentMediaCapabilityState;
  readonly audio: JoyAgentMediaCapabilityState;
  readonly video: JoyAgentMediaCapabilityState;
  /** Canonical subset of the independently-proven modality fields above. */
  readonly modalities: readonly JoyAgentMediaModality[];
}

export interface JoyAgentRunRequest {
  readonly runId: string;
  /**
   * Minted by the client; rejects stale messages if a run ID is reused.
   * `isMainToWorkerMessage` requires it on every worker-bound run message.
   * Callers pass `Omit<JoyAgentRunRequest, 'runEpoch'>` to `startRun`, which
   * mints the epoch.
   */
  readonly runEpoch: number;
  readonly taskKind?: JoyAgentTaskKind;
  readonly prompt: string;
  readonly baseRevision?: string;
  /**
   * Data-only context is used only by text/brief plan-only requests. The
   * client removes it before a structured run crosses into the Worker.
   */
  readonly context?: unknown;
  /** A user execution policy, never a claim about provider capability. */
  readonly mode?: 'tool-loop' | 'plan-only';
  readonly streamVersion?: 1;
  /**
   * Exact, host-approved structured-tool subset for this one run. The client
   * derives this from the main-thread host rather than trusting UI text or a
   * provider response. It is public transport data only: it cannot grant a
   * host method that the mounted RPC host did not expose.
   */
  readonly allowedToolNames?: readonly JoyAgentHostToolName[];
  /**
   * Optional authoritative operation-kind allowlist derived by the host router
   * or creative skill manifest. Enforced identically in prompt, schema, worker
   * validation, and main-thread staging.
   */
  readonly allowedOperationKinds?: readonly JoyCodeOperationKind[];
  /** Schema/routing version stamp for host-scoped creative skills. */
  readonly skillScopeVersion?: number;
  /** Compact skill directory overview (~468 bytes) supplied by the host. */
  readonly compactSkillDirectory?: string;
  /** Active on-demand skill guidance body supplied by the host for this phase. */
  readonly activeSkillBody?: string;
  /** Optional known or configured model context window in tokens for worker request-boundary fitting. */
  readonly contextWindowTokens?: number;
  /** Explicit 5-class permission policy enforced by the Worker tool loop. */
  readonly permissionPolicy?: JoyAgentPermissionPolicy;
  /** Optional live local visual bridge egress metadata forwarded to `local-generation` permission checks. */
  readonly localVisualTarget?: {
    readonly isLanBridge?: boolean | undefined;
    readonly dataLeavesDevice?: boolean | undefined;
  };
  /** Optional bounded budget overrides clamped to `CEILING_JOY_AGENT_POLICY` in the Worker. */
  readonly budgetPolicy?: JoyAgentBudgetPolicyInput;
}

export interface JoyAgentPreparedProposal {
  readonly summary: string;
  readonly baseRevision: string;
  /** Opaque main-thread prepared-change identity, never a writer capability. */
  readonly changeSetId: string;
  readonly operationDigest: string;
  readonly bindingDigest: string;
  readonly operationCount: number;
}

export interface JoyAgentSafeEvent {
  readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
  readonly runId: string;
  readonly runEpoch: number;
  readonly seq: number;
  readonly at: string;
  readonly phase: JoyAgentPhase;
  readonly target?: { readonly panelId: string; readonly sectionId?: string };
  readonly progress?: { readonly current: number; readonly total: number };
  readonly message?: string;
  readonly taskKind?: JoyAgentTaskKind;
  readonly errorCode?: JoyAgentErrorCode;
  /** Read-only structured output for non-mutating tasks (for example Brief). */
  readonly result?: unknown;
  readonly proposal?: JoyAgentPreparedProposal;
  /** Honest token usage summary reported without fabricating zero counters when unknown. */
  readonly usage?: JoyAgentPublicUsage;
}

export type MainToWorkerMessage =
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      /** The answer to a `provider-request`, matched by requestId. */
      readonly type: 'provider-response';
      readonly requestId: string;
      readonly result: ProviderCallResult;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'configure';
      readonly config: ByokSessionConfig;
      readonly restoredCapability?: Exclude<ByokSessionStatus['capability'], 'untested'>;
    }
  | { readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION; readonly type: 'test' }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      /** Explicit only; configuration and `test` never trigger this probe. */
      readonly type: 'probe-media-capabilities';
      readonly requestId: string;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'run';
      readonly request: JoyAgentRunRequest;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'cancel';
      readonly runId: string;
      readonly runEpoch: number;
    }
  | { readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION; readonly type: 'dispose' }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'host-rpc';
      /** Only a response is legal in this direction. */
      readonly message: HostRpcWireMessage;
    };

export type WorkerToMainMessage =
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      /** One model call. The main process sends it through the broker and answers with a `provider-response`. */
      readonly type: 'provider-request';
      readonly requestId: string;
      readonly profileId: string;
      /** The URL the user saw. The broker refuses the call unless it equals the saved profile's. */
      readonly baseUrl: string;
      readonly modelId: string;
      readonly body: Readonly<Record<string, unknown>>;
      /** Present for a real turn. Probes and private observation stay on their existing buffered path. */
      readonly run?: { readonly runId: string; readonly epoch: number };
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      /** The Worker no longer wants this call's reply. The main process ends the call and sends nothing back. */
      readonly type: 'provider-cancel';
      readonly requestId: string;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'run-finished';
      readonly runId: string;
      readonly runEpoch: number;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'configured';
      readonly status: ByokSessionStatus;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'event';
      readonly event: JoyAgentSafeEvent;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'error';
      readonly requestId?: string;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'test-result';
      readonly status: ByokSessionStatus;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'media-capability-result';
      readonly requestId: string;
      readonly report: JoyAgentMediaCapabilityReport;
    }
  | {
      readonly protocolVersion: typeof JOY_AGENT_PROTOCOL_VERSION;
      readonly type: 'host-rpc';
      /** Only requests and cancellations are legal in this direction. */
      readonly message: HostRpcWireMessage;
    };

const PHASES: ReadonlySet<string> = new Set([
  'connecting',
  'thinking',
  'inspecting',
  'planning',
  'previewing',
  'awaiting-approval',
  'applying',
  'completed',
  'failed',
  'cancelled',
]);
const CAPABILITIES: ReadonlySet<string> = new Set([
  'untested',
  'tool-loop',
  'plan-only',
  'incompatible',
]);
const MEDIA_CAPABILITY_STATES: ReadonlySet<string> = new Set(['supported', 'unavailable']);
const ERROR_CODES: ReadonlySet<string> = new Set([
  'JOY_AGENT_ABORTED',
  'JOY_AGENT_TIMEOUT',
  'JOY_AGENT_IDLE_TIMEOUT',
  'JOY_AGENT_APPROVAL_EXPIRED',
  'JOY_AGENT_PERMISSION_DENIED',
  'JOY_AGENT_BUDGET_EXHAUSTED',
  'JOY_AGENT_CORS_OR_NETWORK',
  'JOY_AGENT_AUTH_FAILED',
  'JOY_AGENT_BILLING_REQUIRED',
  'JOY_AGENT_RESPONSE_TOO_LARGE',
  'JOY_AGENT_INVALID_TOOL',
  'JOY_AGENT_INVALID_PROPOSAL',
  'JOY_AGENT_STALE_REVISION',
  'JOY_AGENT_PROVIDER_INCOMPATIBLE',
  'JOY_AGENT_PROVIDER_UNAVAILABLE',
  'JOY_AGENT_RATE_LIMITED',
  'JOY_AGENT_TOOL_LIMIT',
  'JOY_AGENT_EMPTY_ANSWER',
]);
const TASK_KINDS: ReadonlySet<string> = new Set([
  'joy-code',
  'creative-brief',
  'asset-edit',
  'text',
  'effects',
  'filters',
  'transitions',
  'color',
  'motion',
  'camera',
  'captions',
  'audio',
  '3d',
  'workflow',
  'media-job',
]);
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const SHA_256 = /^[a-f0-9]{64}$/;
const FORBIDDEN_RESULT_KEYS =
  /apiKey|authorization|endpoint|headers|selector|className|cookie|secret|token|credential|writer|storage|url|uri|path/i;
const UNSAFE_CONTEXT_VALUE =
  /(?:bearer\s+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|https?:\/\/|blob:|data:|file:|opfs:|(?:[A-Za-z]:[\\/]|\\\\)[^\s]+)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return (
    Object.keys(value).length === keys.length && Object.keys(value).every((key) => allowed.has(key))
  );
}

function isSafeProfileName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    !UNSAFE_CONTEXT_VALUE.test(value)
  );
}

function isSafeStatus(value: unknown): value is ByokSessionStatus {
  if (!isRecord(value)) return false;
  return (
    (value.provider === 'openrouter' || value.provider === 'openai-compatible') &&
    (value.providerId === undefined || isJoyAgentProviderId(value.providerId)) &&
    (value.profileName === undefined || isSafeProfileName(value.profileName)) &&
    typeof value.modelId === 'string' &&
    value.modelId.length <= 256 &&
    (value.reasoningEffort === undefined ||
      parseAgentReasoningEffort(value.reasoningEffort) !== undefined) &&
    (value.contextLength === undefined ||
      (typeof value.contextLength === 'number' &&
        Number.isSafeInteger(value.contextLength) &&
        value.contextLength >= 1 &&
        value.contextLength <= 4_000_000)) &&
    (value.maxOutputTokens === undefined ||
      (typeof value.maxOutputTokens === 'number' &&
        Number.isSafeInteger(value.maxOutputTokens) &&
        value.maxOutputTokens >= 1 &&
        value.maxOutputTokens <= 131_072)) &&
    typeof value.capability === 'string' &&
    CAPABILITIES.has(value.capability) &&
    (value.message === undefined ||
      (typeof value.message === 'string' && value.message.length <= 512)) &&
    (value.reason === undefined || value.reason === 'rate-limited') &&
    exactKeys(value, [
      'provider',
      'modelId',
      'capability',
      ...(value.providerId === undefined ? [] : ['providerId']),
      ...(value.profileName === undefined ? [] : ['profileName']),
      ...(value.reasoningEffort === undefined ? [] : ['reasoningEffort']),
      ...(value.contextLength === undefined ? [] : ['contextLength']),
      ...(value.maxOutputTokens === undefined ? [] : ['maxOutputTokens']),
      ...(value.message === undefined ? [] : ['message']),
      ...(value.reason === undefined ? [] : ['reason']),
    ])
  );
}

function isSafePublicModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !UNSAFE_CONTEXT_VALUE.test(value)
  );
}

function isSafeMediaCapabilityReport(value: unknown): value is JoyAgentMediaCapabilityReport {
  if (!isRecord(value) || !exactKeys(value, ['modelId', 'image', 'audio', 'video', 'modalities']))
    return false;
  if (
    !isSafePublicModelId(value.modelId) ||
    typeof value.image !== 'string' ||
    !MEDIA_CAPABILITY_STATES.has(value.image) ||
    typeof value.audio !== 'string' ||
    !MEDIA_CAPABILITY_STATES.has(value.audio) ||
    typeof value.video !== 'string' ||
    !MEDIA_CAPABILITY_STATES.has(value.video) ||
    !Array.isArray(value.modalities) ||
    value.modalities.length > JOY_AGENT_MEDIA_MODALITIES.length
  )
    return false;
  const expected = JOY_AGENT_MEDIA_MODALITIES.filter((modality) => value[modality] === 'supported');
  return (
    value.modalities.length === expected.length &&
    value.modalities.every((modality, index) => modality === expected[index])
  );
}

function isSafeConfig(value: unknown): value is ByokSessionConfig {
  return (
    isRecord(value) &&
    (value.provider === 'openrouter' || value.provider === 'openai-compatible') &&
    (value.providerId === undefined || isJoyAgentProviderId(value.providerId)) &&
    (value.profileName === undefined || isSafeProfileName(value.profileName)) &&
    (value.reasoningEffort === undefined ||
      parseAgentReasoningEffort(value.reasoningEffort) !== undefined) &&
    (value.contextLength === undefined ||
      (typeof value.contextLength === 'number' &&
        Number.isSafeInteger(value.contextLength) &&
        value.contextLength >= 1 &&
        value.contextLength <= 4_000_000)) &&
    (value.maxOutputTokens === undefined ||
      (typeof value.maxOutputTokens === 'number' &&
        Number.isSafeInteger(value.maxOutputTokens) &&
        value.maxOutputTokens >= 1 &&
        value.maxOutputTokens <= 131_072)) &&
    typeof value.baseUrl === 'string' &&
    value.baseUrl.length > 0 &&
    value.baseUrl.length <= 2_048 &&
    isSafePublicModelId(value.modelId) &&
    typeof value.profileId === 'string' &&
    OPAQUE_ID.test(value.profileId) &&
    exactKeys(value, [
      'provider',
      'baseUrl',
      'modelId',
      'profileId',
      ...(value.providerId === undefined ? [] : ['providerId']),
      ...(value.profileName === undefined ? [] : ['profileName']),
      ...(value.reasoningEffort === undefined ? [] : ['reasoningEffort']),
      ...(value.contextLength === undefined ? [] : ['contextLength']),
      ...(value.maxOutputTokens === undefined ? [] : ['maxOutputTokens']),
    ])
  );
}

function isProviderCallResult(value: unknown): value is ProviderCallResult {
  if (!isRecord(value)) return false;
  if (value.ok === true) return exactKeys(value, ['ok', 'text']) && typeof value.text === 'string';
  return (
    value.ok === false &&
    exactKeys(value, ['ok', 'code', 'message']) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

function isSafePreparedProposal(value: unknown): value is JoyAgentPreparedProposal {
  if (!isRecord(value)) return false;
  if (
    typeof value.summary !== 'string' ||
    value.summary.length > 512 ||
    typeof value.baseRevision !== 'string' ||
    value.baseRevision.length > 256 ||
    typeof value.changeSetId !== 'string' ||
    !OPAQUE_ID.test(value.changeSetId) ||
    typeof value.operationDigest !== 'string' ||
    !SHA_256.test(value.operationDigest) ||
    typeof value.bindingDigest !== 'string' ||
    !SHA_256.test(value.bindingDigest) ||
    typeof value.operationCount !== 'number' ||
    !Number.isSafeInteger(value.operationCount) ||
    value.operationCount <= 0 ||
    value.operationCount > 32 ||
    !exactKeys(value, [
      'summary',
      'baseRevision',
      'changeSetId',
      'operationDigest',
      'bindingDigest',
      'operationCount',
    ])
  )
    return false;
  try {
    const serialized = JSON.stringify(value);
    return (
      serialized !== undefined &&
      new TextEncoder().encode(serialized).byteLength <= 65_536 &&
      isSafeDataValue(value)
    );
  } catch {
    return false;
  }
}

/** Shared boundary guard for provider-derived results before they cross to the UI. */
export function isSafeResult(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return (
      serialized !== undefined &&
      new TextEncoder().encode(serialized).byteLength <= 65_536 &&
      isSafeDataValue(value)
    );
  } catch {
    return false;
  }
}

/** Plan-only brief context is data-only and bounded; structured runs use RPC. */
function isSafeDataValue(value: unknown): boolean {
  const seen = new WeakSet<object>();
  const visit = (candidate: unknown, depth: number): boolean => {
    if (depth > 12) return false;
    if (candidate === null || typeof candidate === 'boolean') return true;
    if (typeof candidate === 'number') return Number.isFinite(candidate);
    if (typeof candidate === 'string')
      return candidate.length <= 8_192 && !UNSAFE_CONTEXT_VALUE.test(candidate);
    if (Array.isArray(candidate))
      return candidate.length <= 1_024 && candidate.every((item) => visit(item, depth + 1));
    if (!isRecord(candidate) || seen.has(candidate)) return false;
    seen.add(candidate);
    const keys = Object.keys(candidate);
    return (
      keys.length <= 256 &&
      keys.every(
        (key) =>
          key.length <= 128 && !FORBIDDEN_RESULT_KEYS.test(key) && visit(candidate[key], depth + 1),
      )
    );
  };
  return visit(value, 0);
}

function isSafeRunContext(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return (
      serialized !== undefined &&
      new TextEncoder().encode(serialized).byteLength <= 60_000 &&
      isSafeDataValue(value)
    );
  } catch {
    return false;
  }
}

/**
 * Keep the Worker protocol closed even if a caller constructs a raw message.
 * This is deliberately a narrow transport allowlist, not a capability grant:
 * the main-thread Host RPC object remains the final authority.
 */
function isSafeAllowedToolNames(value: unknown): value is readonly JoyAgentHostToolName[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > JOY_AGENT_HOST_TOOL_NAMES.length)
    return false;
  const seen = new Set<string>();
  for (const name of value) {
    if (!isJoyAgentHostToolName(name) || seen.has(name)) return false;
    seen.add(name);
  }
  // Every provider-visible operation starts from an explicitly frozen context
  // read. This also keeps an accidental media-only catalog from bypassing the
  // bounded project view.
  return seen.has('read_project_context');
}

const VALID_JOY_CODE_OPERATION_KIND_SET: ReadonlySet<string> = new Set(JOY_CODE_OPERATION_KINDS);

function isSafeAllowedOperationKinds(value: unknown): value is readonly JoyCodeOperationKind[] {
  if (!Array.isArray(value) || value.length > JOY_CODE_OPERATION_KINDS.length) return false;
  const seen = new Set<string>();
  for (const kind of value) {
    if (typeof kind !== 'string' || !VALID_JOY_CODE_OPERATION_KIND_SET.has(kind) || seen.has(kind))
      return false;
    seen.add(kind);
  }
  return true;
}

function isSafeSkillGuidanceText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    new TextEncoder().encode(value).byteLength <= maxBytes &&
    !UNSAFE_CONTEXT_VALUE.test(value)
  );
}

function isSafeLocalVisualTarget(
  value: unknown,
): value is {
  readonly isLanBridge?: boolean | undefined;
  readonly dataLeavesDevice?: boolean | undefined;
} {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).every((key) => key === 'isLanBridge' || key === 'dataLeavesDevice') &&
    (value.isLanBridge === undefined || typeof value.isLanBridge === 'boolean') &&
    (value.dataLeavesDevice === undefined || typeof value.dataLeavesDevice === 'boolean')
  );
}

function isSafePermissionPolicy(value: unknown): value is JoyAgentPermissionPolicy {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'version',
      'executionMode',
      'allowedClasses',
      'approvalRequiredClasses',
      'privacyMode',
    ]) ||
    value.version !== JOY_AGENT_POLICY_VERSION ||
    !JOY_AGENT_EXECUTION_MODES.includes(value.executionMode as JoyAgentExecutionMode) ||
    (value.privacyMode !== 'ask-before-remote' && value.privacyMode !== 'local-only') ||
    !Array.isArray(value.allowedClasses) ||
    !Array.isArray(value.approvalRequiredClasses) ||
    value.allowedClasses.length > JOY_AGENT_PERMISSION_CLASSES.length ||
    value.approvalRequiredClasses.length > JOY_AGENT_PERMISSION_CLASSES.length
  ) {
    return false;
  }
  return (
    value.allowedClasses.every((item) =>
      JOY_AGENT_PERMISSION_CLASSES.includes(item as JoyAgentPermissionClass),
    ) &&
    value.approvalRequiredClasses.every((item) =>
      JOY_AGENT_PERMISSION_CLASSES.includes(item as JoyAgentPermissionClass),
    )
  );
}

const BUDGET_POLICY_KEYS: ReadonlySet<string> = new Set([
  'maxExchanges',
  'maxToolCalls',
  'maxConcurrentReads',
  'maxOutputTokensPerResponse',
  'activeTimeMs',
  'idleTimeoutMs',
  'approvalTimeoutMs',
  'maxOperations',
  'probeTimeMs',
  'contextBytes',
  'toolPayloadBytes',
  'providerResponseBytes',
  'maxRetries',
  'maxCompactions',
  'maxSubtasks',
  'maxTotalTokens',
  'maxCumulativeBytes',
  'maxCostMicrodollars',
]);

function isSafeBudgetPolicyInput(value: unknown): value is JoyAgentBudgetPolicyInput {
  if (!isRecord(value)) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (!BUDGET_POLICY_KEYS.has(key)) return false;
    if (
      entry !== undefined &&
      (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 0)
    ) {
      return false;
    }
  }
  return true;
}

function isSafePublicUsage(value: unknown): value is JoyAgentPublicUsage {
  if (!isRecord(value)) return false;
  if (value.accuracy === 'unknown') {
    return exactKeys(value, ['accuracy']);
  }
  if (value.accuracy !== 'measured' && value.accuracy !== 'estimated') return false;
  return (
    exactKeys(value, ['accuracy', 'inputTokens', 'outputTokens', 'totalTokens']) &&
    typeof value.inputTokens === 'number' &&
    Number.isSafeInteger(value.inputTokens) &&
    value.inputTokens >= 0 &&
    value.inputTokens <= 4_000_000 &&
    typeof value.outputTokens === 'number' &&
    Number.isSafeInteger(value.outputTokens) &&
    value.outputTokens >= 0 &&
    value.outputTokens <= 4_000_000 &&
    typeof value.totalTokens === 'number' &&
    Number.isSafeInteger(value.totalTokens) &&
    value.totalTokens >= 0 &&
    value.totalTokens <= 8_000_000
  );
}

function isSafeTarget(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.panelId === 'string' &&
    OPAQUE_ID.test(value.panelId) &&
    (value.sectionId === undefined ||
      (typeof value.sectionId === 'string' && OPAQUE_ID.test(value.sectionId))) &&
    exactKeys(value, ['panelId', ...(value.sectionId === undefined ? [] : ['sectionId'])])
  );
}

function isSafeProgress(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.current === 'number' &&
    Number.isSafeInteger(value.current) &&
    value.current >= 0 &&
    typeof value.total === 'number' &&
    Number.isSafeInteger(value.total) &&
    value.total >= value.current &&
    exactKeys(value, ['current', 'total'])
  );
}

function isHostRpcEnvelope(
  value: unknown,
  direction: 'main-to-worker' | 'worker-to-main',
): boolean {
  if (!isRecord(value) || value.protocolVersion !== 1 || typeof value.type !== 'string')
    return false;
  if (direction === 'main-to-worker') return value.type === 'host-rpc-response';
  return value.type === 'host-rpc-request' || value.type === 'host-rpc-cancel';
}

/**
 * Validate main-thread messages before the Worker acts. The host-rpc module
 * performs the deeper schema validation of its nested wire envelope.
 */
export function isMainToWorkerMessage(value: unknown): value is MainToWorkerMessage {
  if (!isRecord(value) || value.protocolVersion !== JOY_AGENT_PROTOCOL_VERSION) return false;
  if (value.type === 'configure')
    return (
      isSafeConfig(value.config) &&
      (exactKeys(value, ['protocolVersion', 'type', 'config']) ||
        (exactKeys(value, ['protocolVersion', 'type', 'config', 'restoredCapability']) &&
          (value.restoredCapability === 'tool-loop' ||
            value.restoredCapability === 'plan-only' ||
            value.restoredCapability === 'incompatible')))
    );
  if (value.type === 'provider-response')
    return (
      exactKeys(value, ['protocolVersion', 'type', 'requestId', 'result']) &&
      typeof value.requestId === 'string' &&
      OPAQUE_ID.test(value.requestId) &&
      isProviderCallResult(value.result)
    );
  if (value.type === 'test' || value.type === 'dispose')
    return exactKeys(value, ['protocolVersion', 'type']);
  if (value.type === 'probe-media-capabilities')
    return (
      exactKeys(value, ['protocolVersion', 'type', 'requestId']) &&
      typeof value.requestId === 'string' &&
      OPAQUE_ID.test(value.requestId)
    );
  if (value.type === 'cancel')
    return (
      exactKeys(value, ['protocolVersion', 'type', 'runId', 'runEpoch']) &&
      typeof value.runId === 'string' &&
      OPAQUE_ID.test(value.runId) &&
      typeof value.runEpoch === 'number' &&
      Number.isSafeInteger(value.runEpoch) &&
      value.runEpoch > 0
    );
  if (value.type === 'run') {
    if (!exactKeys(value, ['protocolVersion', 'type', 'request']) || !isRecord(value.request))
      return false;
    const request = value.request;
    return (
      typeof request.runId === 'string' &&
      OPAQUE_ID.test(request.runId) &&
      typeof request.runEpoch === 'number' &&
      Number.isSafeInteger(request.runEpoch) &&
      request.runEpoch > 0 &&
      typeof request.prompt === 'string' &&
      request.prompt.length <= 64_000 &&
      (request.taskKind === undefined ||
        (typeof request.taskKind === 'string' && TASK_KINDS.has(request.taskKind))) &&
      (request.baseRevision === undefined ||
        (typeof request.baseRevision === 'string' && request.baseRevision.length <= 256)) &&
      (request.mode === undefined ||
        request.mode === 'tool-loop' ||
        request.mode === 'plan-only') &&
      (request.streamVersion === undefined ||
        (request.streamVersion === 1 && request.mode === 'tool-loop')) &&
      (request.context === undefined || isSafeRunContext(request.context)) &&
      (request.mode !== 'tool-loop' || request.context === undefined) &&
      (request.allowedToolNames === undefined ||
        (request.mode === 'tool-loop' &&
          request.taskKind !== 'creative-brief' &&
          isSafeAllowedToolNames(request.allowedToolNames))) &&
      (request.allowedOperationKinds === undefined ||
        isSafeAllowedOperationKinds(request.allowedOperationKinds)) &&
      (request.skillScopeVersion === undefined ||
        (typeof request.skillScopeVersion === 'number' &&
          Number.isSafeInteger(request.skillScopeVersion) &&
          request.skillScopeVersion >= 1)) &&
      (request.compactSkillDirectory === undefined ||
        isSafeSkillGuidanceText(request.compactSkillDirectory, 1_536)) &&
      (request.activeSkillBody === undefined ||
        isSafeSkillGuidanceText(request.activeSkillBody, 16_384)) &&
      (request.contextWindowTokens === undefined ||
        (typeof request.contextWindowTokens === 'number' &&
          Number.isSafeInteger(request.contextWindowTokens) &&
          request.contextWindowTokens >= 1_024 &&
          request.contextWindowTokens <= 2_000_000)) &&
      (request.permissionPolicy === undefined ||
        isSafePermissionPolicy(request.permissionPolicy)) &&
      (request.localVisualTarget === undefined ||
        isSafeLocalVisualTarget(request.localVisualTarget)) &&
      (request.budgetPolicy === undefined || isSafeBudgetPolicyInput(request.budgetPolicy)) &&
      Object.keys(request).every((key) =>
        [
          'runId',
          'runEpoch',
          'taskKind',
          'prompt',
          'baseRevision',
          'context',
          'mode',
          'allowedToolNames',
          'allowedOperationKinds',
          'skillScopeVersion',
          'compactSkillDirectory',
          'activeSkillBody',
          'contextWindowTokens',
          'streamVersion',
          'permissionPolicy',
          'localVisualTarget',
          'budgetPolicy',
        ].includes(key),
      )
    );
  }
  return (
    value.type === 'host-rpc' &&
    exactKeys(value, ['protocolVersion', 'type', 'message']) &&
    isHostRpcEnvelope(value.message, 'main-to-worker')
  );
}

/**
 * Validate Worker-to-main messages before they reach UI state or an RPC host.
 * The client turns a version rejection into an actionable reload/reconnect
 * failure instead of coercing a stale cached Worker message.
 */
/**
 * The broker is the size authority. This bound only stops a body no legal batch could reach, and it
 * counts UTF-8 bytes, not characters: a body of Chinese text is three bytes a character.
 */
const MAX_PROVIDER_BODY_BYTES = 32 * 1024 * 1024;

function isBoundedBody(body: Record<string, unknown>): boolean {
  return jsonUtf8Size(body, MAX_PROVIDER_BODY_BYTES) !== undefined;
}

export function isWorkerToMainMessage(value: unknown): value is WorkerToMainMessage {
  if (!isRecord(value) || value.protocolVersion !== JOY_AGENT_PROTOCOL_VERSION) return false;
  if (value.type === 'provider-request')
    return (
      exactKeys(value, [
        'protocolVersion',
        'type',
        'requestId',
        'profileId',
        'baseUrl',
        'modelId',
        'body',
        ...(value.run === undefined ? [] : ['run']),
      ]) &&
      typeof value.requestId === 'string' &&
      OPAQUE_ID.test(value.requestId) &&
      typeof value.profileId === 'string' &&
      OPAQUE_ID.test(value.profileId) &&
      typeof value.baseUrl === 'string' &&
      value.baseUrl.length > 0 &&
      value.baseUrl.length <= 2_048 &&
      isSafePublicModelId(value.modelId) &&
      (value.run === undefined ||
        (isRecord(value.run) &&
          exactKeys(value.run, ['runId', 'epoch']) &&
          typeof value.run.runId === 'string' &&
          OPAQUE_ID.test(value.run.runId) &&
          typeof value.run.epoch === 'number' &&
          Number.isSafeInteger(value.run.epoch) &&
          value.run.epoch > 0)) &&
      isRecord(value.body) &&
      isBoundedBody(value.body)
    );
  if (value.type === 'provider-cancel')
    return (
      exactKeys(value, ['protocolVersion', 'type', 'requestId']) &&
      typeof value.requestId === 'string' &&
      OPAQUE_ID.test(value.requestId)
    );
  if (value.type === 'event') {
    const event = value.event;
    if (
      !isRecord(event) ||
      event.protocolVersion !== JOY_AGENT_PROTOCOL_VERSION ||
      typeof event.runId !== 'string' ||
      !OPAQUE_ID.test(event.runId) ||
      typeof event.runEpoch !== 'number' ||
      !Number.isSafeInteger(event.runEpoch) ||
      event.runEpoch <= 0 ||
      typeof event.seq !== 'number' ||
      !Number.isSafeInteger(event.seq) ||
      event.seq < 0 ||
      typeof event.at !== 'string' ||
      event.at.length > 64 ||
      typeof event.phase !== 'string' ||
      !PHASES.has(event.phase) ||
      !(
        event.message === undefined ||
        (typeof event.message === 'string' && event.message.length <= 512)
      ) ||
      !(
        event.errorCode === undefined ||
        (typeof event.errorCode === 'string' && ERROR_CODES.has(event.errorCode))
      ) ||
      !(
        event.taskKind === undefined ||
        (typeof event.taskKind === 'string' && TASK_KINDS.has(event.taskKind))
      ) ||
      !(event.target === undefined || isSafeTarget(event.target)) ||
      !(event.progress === undefined || isSafeProgress(event.progress)) ||
      !(event.usage === undefined || isSafePublicUsage(event.usage)) ||
      !Object.keys(event).every((key) =>
        [
          'protocolVersion',
          'runId',
          'runEpoch',
          'seq',
          'at',
          'phase',
          'target',
          'progress',
          'message',
          'taskKind',
          'result',
          'proposal',
          'errorCode',
          'usage',
        ].includes(key),
      )
    )
      return false;
    return (
      (event.proposal === undefined || isSafePreparedProposal(event.proposal)) &&
      (event.result === undefined || isSafeResult(event.result))
    );
  }
  if (value.type === 'run-finished')
    return (
      exactKeys(value, ['protocolVersion', 'type', 'runId', 'runEpoch']) &&
      typeof value.runId === 'string' &&
      OPAQUE_ID.test(value.runId) &&
      typeof value.runEpoch === 'number' &&
      Number.isSafeInteger(value.runEpoch) &&
      value.runEpoch > 0
    );
  if (value.type === 'error')
    return (
      exactKeys(value, [
        'protocolVersion',
        'type',
        'code',
        'message',
        ...(value.requestId === undefined ? [] : ['requestId']),
      ]) &&
      typeof value.code === 'string' &&
      value.code.length <= 96 &&
      (value.requestId === undefined ||
        (typeof value.requestId === 'string' && OPAQUE_ID.test(value.requestId))) &&
      typeof value.message === 'string' &&
      value.message.length <= 512 &&
      // Value-oriented check only: the key denylist would drop ordinary
      // provider errors like "Provider token limit exceeded".
      !UNSAFE_CONTEXT_VALUE.test(value.message)
    );
  if (value.type === 'configured' || value.type === 'test-result')
    return exactKeys(value, ['protocolVersion', 'type', 'status']) && isSafeStatus(value.status);
  if (value.type === 'media-capability-result')
    return (
      exactKeys(value, ['protocolVersion', 'type', 'requestId', 'report']) &&
      typeof value.requestId === 'string' &&
      OPAQUE_ID.test(value.requestId) &&
      isSafeMediaCapabilityReport(value.report)
    );
  return (
    value.type === 'host-rpc' &&
    exactKeys(value, ['protocolVersion', 'type', 'message']) &&
    isHostRpcEnvelope(value.message, 'worker-to-main')
  );
}
