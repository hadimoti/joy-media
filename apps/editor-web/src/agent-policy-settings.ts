import type {
  AgentExecutionMode,
  AgentPlanStep,
  ApprovalDecision,
  ApprovalPolicy,
  EditorContext,
  ToolCapability,
  ToolScope,
} from '@joy-media/agent-tools';
import {
  ALL_TOOL_CAPABILITIES,
  ApprovalEngine,
  createAutoApplyLowRiskPolicy,
  createFullAutoWithinLimitsPolicy,
  createPreviewAndApprovePolicy,
  createSuggestOnlyApprovalPolicy,
} from '@joy-media/agent-tools';
import {
  DEFAULT_JOY_AGENT_POLICY,
  JoyAgentPolicyError,
  assertJoyAgentPermission,
  createJoyAgentPermissionPolicy,
  evaluateJoyAgentPermission,
  type JoyAgentPermissionClass,
  type JoyAgentPermissionDecision,
  type JoyAgentPermissionPolicy,
} from '@joy-media/joy-agent-engine';

export const AGENT_POLICY_STORAGE_KEY = 'joy-media.agent-policy.v2';
export const LEGACY_AGENT_SETTINGS_STORAGE_KEY = 'joy-media.agent-settings.v1';

export interface AgentPolicyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/**
 * The budgets of the quality check and the switch that keeps pictures on this PC (ADR-0045
 * sections 5 and 8; T-B05). The numbers are limits on what the check may send, not a price.
 */
export interface QualityCheckPreferences {
  /** The most pictures one check may look at. */
  readonly framesPerCheck: number;
  /** The most pictures one run may look at in all, across its fix rounds. */
  readonly framesPerRun: number;
  /** The most fix rounds one run may make. */
  readonly fixRounds: number;
  /** When true, the quality check keeps pictures on this PC. */
  readonly neverSendFramesToRemoteModel: boolean;
}

export type QualityCheckBudgetKey = 'framesPerCheck' | 'framesPerRun' | 'fixRounds';

export interface QualityCheckBudgetBounds {
  readonly min: number;
  readonly max: number;
  readonly default: number;
}

/** The bounds and defaults of each budget (ADR-0045 section 8). Each value is a whole number. */
export const QUALITY_CHECK_BUDGET_BOUNDS: Readonly<
  Record<QualityCheckBudgetKey, QualityCheckBudgetBounds>
> = Object.freeze({
  framesPerCheck: Object.freeze({ min: 1, max: 16, default: 12 }),
  framesPerRun: Object.freeze({ min: 12, max: 48, default: 16 }),
  fixRounds: Object.freeze({ min: 1, max: 3, default: 3 }),
});

export const DEFAULT_QUALITY_CHECK: QualityCheckPreferences = Object.freeze({
  framesPerCheck: QUALITY_CHECK_BUDGET_BOUNDS.framesPerCheck.default,
  framesPerRun: QUALITY_CHECK_BUDGET_BOUNDS.framesPerRun.default,
  fixRounds: QUALITY_CHECK_BUDGET_BOUNDS.fixRounds.default,
  neverSendFramesToRemoteModel: false,
});

/** Rounds a typed budget to a whole number and keeps it inside its bounds. A value that is not a number gives the default. */
export function clampQualityCheckBudget(key: QualityCheckBudgetKey, value: unknown): number {
  const bounds = QUALITY_CHECK_BUDGET_BOUNDS[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return bounds.default;
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
}

export interface AgentPolicyPreferences {
  readonly version: 2;
  readonly executionMode: AgentExecutionMode;
  readonly allowedCapabilities: readonly ToolCapability[];
  readonly maxCostPerRunUsd: number;
  readonly privacyMode: 'ask-before-remote' | 'local-only';
  /** The only supported reasoning executor for new runs. */
  readonly workerPreference: 'browser-worker';
  readonly mediaProvider: string;
  readonly livePreview: boolean;
  readonly qualityCheck: QualityCheckPreferences;
}

/** Fresh-install threshold for asking before a step is auto-approved. */
export const DEFAULT_MAX_COST_PER_RUN_USD = 10;

export const DEFAULT_AGENT_POLICY: AgentPolicyPreferences = {
  version: 2,
  executionMode: 'preview-and-approve',
  allowedCapabilities: ALL_TOOL_CAPABILITIES,
  maxCostPerRunUsd: DEFAULT_MAX_COST_PER_RUN_USD,
  privacyMode: 'ask-before-remote',
  workerPreference: 'browser-worker',
  mediaProvider: 'Approved provider',
  livePreview: true,
  qualityCheck: DEFAULT_QUALITY_CHECK,
};

/** Authority for an explicitly created, independently proven Desktop profile only. */
export const FRESH_DESKTOP_AGENT_POLICY: AgentPolicyPreferences = {
  ...DEFAULT_AGENT_POLICY,
  executionMode: 'full-auto-limited',
  allowedCapabilities: ['timeline.read', 'timeline.write'],
  maxCostPerRunUsd: 0,
  privacyMode: 'local-only',
  qualityCheck: { ...DEFAULT_QUALITY_CHECK, neverSendFramesToRemoteModel: true },
};

/** Clean initialized profile policy for eligible reversible local edits with zero remote spend. */
export const CLEAN_PROFILE_AGENT_POLICY: AgentPolicyPreferences = FRESH_DESKTOP_AGENT_POLICY;

/** Restrictive read-only profile policy: permits inspection only and blocks all project edits. */
export const RESTRICTIVE_READ_ONLY_AGENT_POLICY: AgentPolicyPreferences = {
  ...DEFAULT_AGENT_POLICY,
  executionMode: 'suggest-only',
  allowedCapabilities: ['timeline.read'],
  maxCostPerRunUsd: 0,
  privacyMode: 'local-only',
  qualityCheck: { ...DEFAULT_QUALITY_CHECK, neverSendFramesToRemoteModel: true },
};

/** Review-before-write profile policy: requires confirmation before applying project edits. */
export const REVIEW_EDITS_AGENT_POLICY: AgentPolicyPreferences = {
  ...DEFAULT_AGENT_POLICY,
  executionMode: 'preview-and-approve',
  allowedCapabilities: ['timeline.read', 'timeline.write'],
  maxCostPerRunUsd: 0,
  privacyMode: 'local-only',
  qualityCheck: { ...DEFAULT_QUALITY_CHECK, neverSendFramesToRemoteModel: true },
};

export type AgentAutonomyProfileKind = 'clean-auto' | 'read-only' | 'confirm-edits';

/** Builds an explicit normalized autonomy policy preset for clean, read-only, or review profiles. */
export function createAgentAutonomyPolicy(
  kind: AgentAutonomyProfileKind,
  overrides: Partial<Omit<AgentPolicyPreferences, 'version'>> = {},
): AgentPolicyPreferences {
  const base =
    kind === 'clean-auto'
      ? CLEAN_PROFILE_AGENT_POLICY
      : kind === 'read-only'
        ? RESTRICTIVE_READ_ONLY_AGENT_POLICY
        : REVIEW_EDITS_AGENT_POLICY;
  return normalizeAgentPolicy({ ...base, ...overrides, version: 2 });
}

export interface CleanAgentProfileBootstrapOptions {
  /**
   * Explicitly identifies whether this storage belongs to a verified clean profile:
   * - `managed-desktop`: requires `host.claimFreshAgentPolicy()` to succeed once.
   * - `clean-default`: clean fresh profile initialization with zero prior policy.
   * - `unverified-web`: stays conservative and does not seed autonomous authority.
   */
  readonly profileKind?: 'managed-desktop' | 'clean-default' | 'unverified-web';
  readonly host?: { claimFreshAgentPolicy?(): boolean } | undefined;
}

/**
 * Seeds clean-profile autonomous reversible edit policy at most once when no saved or legacy
 * policy exists. Preexisting, malformed, or unverified-web storage stays untouched.
 */
export function bootstrapCleanProfileAgentPolicy(
  storage: AgentPolicyStorage,
  options: CleanAgentProfileBootstrapOptions = {},
): boolean {
  const kind = options.profileKind ?? 'unverified-web';
  if (kind === 'unverified-web') return false;
  if (kind === 'managed-desktop') {
    return bootstrapFreshDesktopAgentPolicy(storage, options.host);
  }
  try {
    if (
      storage.getItem(AGENT_POLICY_STORAGE_KEY) !== null ||
      storage.getItem(LEGACY_AGENT_SETTINGS_STORAGE_KEY) !== null
    ) {
      return false;
    }
    saveAgentPolicy(storage, CLEAN_PROFILE_AGENT_POLICY);
    return true;
  } catch {
    return false;
  }
}

/** Spend host provenance first; missing, changed or unreadable local policy stays conservative. */
export function bootstrapFreshDesktopAgentPolicy(
  storage: AgentPolicyStorage,
  host: { claimFreshAgentPolicy?(): boolean } | undefined,
): boolean {
  if (!host?.claimFreshAgentPolicy) return false;
  try {
    if (!host.claimFreshAgentPolicy()) return false;
    if (
      storage.getItem(AGENT_POLICY_STORAGE_KEY) !== null ||
      storage.getItem(LEGACY_AGENT_SETTINGS_STORAGE_KEY) !== null
    )
      return false;
    saveAgentPolicy(storage, FRESH_DESKTOP_AGENT_POLICY);
    return true;
  } catch {
    return false;
  }
}

// An unreadable saved policy is not a new profile. Its grants and privacy
// choices cannot be recovered, so it must not inherit fresh-install authority.
const UNREADABLE_AGENT_POLICY: AgentPolicyPreferences = {
  ...DEFAULT_AGENT_POLICY,
  executionMode: 'suggest-only',
  allowedCapabilities: [],
  maxCostPerRunUsd: 0,
  privacyMode: 'local-only',
  qualityCheck: { ...DEFAULT_QUALITY_CHECK, neverSendFramesToRemoteModel: true },
};

/**
 * Local compound edits have no additional provider/job cost. Model token spend is
 * unknown for arbitrary BYOK providers and is never represented as a dollar cap.
 * Step and token bounds derive directly from the unified `DEFAULT_JOY_AGENT_POLICY`.
 */
export const MODEL_APPLY_COST_GUARD = Object.freeze({
  additionalApplyCostUsd: 0,
  providerSpend: 'unknown' as const,
  maxProviderSteps: DEFAULT_JOY_AGENT_POLICY.maxExchanges,
  maxToolCalls: DEFAULT_JOY_AGENT_POLICY.maxToolCalls,
  maxOutputTokensPerStep: DEFAULT_JOY_AGENT_POLICY.maxOutputTokensPerResponse,
  activeTimeMs: DEFAULT_JOY_AGENT_POLICY.activeTimeMs,
  idleTimeoutMs: DEFAULT_JOY_AGENT_POLICY.idleTimeoutMs,
  approvalTimeoutMs: DEFAULT_JOY_AGENT_POLICY.approvalTimeoutMs,
});

/**
 * Projects editor policy preferences onto the explicit 5-class engine permission model
 * (`local-read`, `upload`, `network`, `generation`, `edit`).
 */
export function toJoyAgentPermissionPolicy(
  preferences: AgentPolicyPreferences,
): JoyAgentPermissionPolicy {
  const caps = new Set(preferences.allowedCapabilities);
  const canRead =
    caps.has('timeline.read') || caps.has('assets.read') || caps.has('render.preview');
  if (preferences.executionMode === 'suggest-only') {
    return createJoyAgentPermissionPolicy({
      executionMode: 'suggest-only',
      allowedClasses: canRead ? ['local-read'] : [],
      approvalRequiredClasses: ['upload', 'network', 'generation', 'edit'],
      privacyMode: preferences.privacyMode,
    });
  }
  const allowedClasses: JoyAgentPermissionClass[] = [];
  if (canRead) allowedClasses.push('local-read');
  if (caps.has('timeline.write')) allowedClasses.push('edit');
  if (caps.has('provider.generate')) allowedClasses.push('generation');
  if (
    preferences.privacyMode !== 'local-only' &&
    (caps.has('assets.read') || caps.has('assets.import'))
  ) {
    allowedClasses.push('network');
  }
  if (
    preferences.privacyMode !== 'local-only' &&
    !preferences.qualityCheck.neverSendFramesToRemoteModel &&
    canRead
  ) {
    allowedClasses.push('upload');
  }
  const approvalRequiredClasses: JoyAgentPermissionClass[] =
    preferences.executionMode === 'preview-and-approve'
      ? ['upload', 'network', 'generation', 'edit']
      : ['upload', 'network', 'generation'];
  return createJoyAgentPermissionPolicy({
    executionMode: preferences.executionMode,
    allowedClasses,
    approvalRequiredClasses,
    privacyMode: preferences.privacyMode,
  });
}

export function evaluateAgentPolicyPermission(
  preferences: AgentPolicyPreferences,
  permissionClass: JoyAgentPermissionClass,
): JoyAgentPermissionDecision {
  return evaluateJoyAgentPermission(toJoyAgentPermissionPolicy(preferences), permissionClass);
}

export function assertAgentPolicyPermission(
  preferences: AgentPolicyPreferences,
  permissionClass: JoyAgentPermissionClass,
  options?: { readonly approved?: boolean | undefined },
): JoyAgentPermissionDecision {
  return assertJoyAgentPermission(
    toJoyAgentPermissionPolicy(preferences),
    permissionClass,
    options,
  );
}

export function assertModelApplyPolicy(preferences: AgentPolicyPreferences): void {
  if (preferences.executionMode === 'suggest-only') {
    const error = new JoyAgentPolicyError(
      'JOY_AGENT_PERMISSION_DENIED',
      'suggest-only-blocks-edit',
    );
    error.message = 'Suggest-only mode does not permit applying model edits.';
    throw error;
  }
  const decision = evaluateAgentPolicyPermission(preferences, 'edit');
  if (decision.decision === 'deny') {
    const error = new JoyAgentPolicyError('JOY_AGENT_PERMISSION_DENIED', decision.reason);
    error.message = 'The current policy denies timeline and document edits.';
    throw error;
  }
  if (!Number.isFinite(preferences.maxCostPerRunUsd) || preferences.maxCostPerRunUsd < 0)
    throw new Error('The current cost limit is invalid.');
}

export function loadAgentPolicy(storage: AgentPolicyStorage): AgentPolicyPreferences {
  const current = storage.getItem(AGENT_POLICY_STORAGE_KEY);
  if (current !== null) {
    try {
      return normalizeAgentPolicy(JSON.parse(current));
    } catch {
      return UNREADABLE_AGENT_POLICY;
    }
  }

  const legacy = storage.getItem(LEGACY_AGENT_SETTINGS_STORAGE_KEY);
  if (legacy === null) return DEFAULT_AGENT_POLICY;

  let migrated: AgentPolicyPreferences;
  try {
    migrated = migrateLegacyAgentSettings(JSON.parse(legacy));
  } catch {
    return UNREADABLE_AGENT_POLICY;
  }
  saveAgentPolicy(storage, migrated);
  storage.removeItem?.(LEGACY_AGENT_SETTINGS_STORAGE_KEY);
  return migrated;
}

export function saveAgentPolicy(
  storage: AgentPolicyStorage,
  preferences: AgentPolicyPreferences,
): void {
  const normalized = normalizeAgentPolicy(preferences);
  storage.setItem(AGENT_POLICY_STORAGE_KEY, JSON.stringify(normalized));
  storage.removeItem?.(LEGACY_AGENT_SETTINGS_STORAGE_KEY);
}

export function approvalPolicyForAgentPolicy(preferences: AgentPolicyPreferences): ApprovalPolicy {
  const base = policyForMode(preferences.executionMode);
  return {
    ...base,
    allowedCapabilities: preferences.allowedCapabilities,
    blockRemoteUploads: preferences.privacyMode === 'local-only',
    ...(preferences.executionMode === 'full-auto-limited'
      ? {
          autoApproveLimit: {
            amount: preferences.maxCostPerRunUsd.toFixed(2),
            currency: 'USD',
          },
        }
      : {}),
  };
}

function policyForMode(mode: AgentExecutionMode): ApprovalPolicy {
  switch (mode) {
    case 'suggest-only':
      return createSuggestOnlyApprovalPolicy();
    case 'preview-and-approve':
      return createPreviewAndApprovePolicy();
    case 'auto-apply-low-risk':
      return createAutoApplyLowRiskPolicy();
    case 'full-auto-limited':
      return createFullAutoWithinLimitsPolicy();
  }
}

function normalizeAgentPolicy(value: unknown): AgentPolicyPreferences {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return UNREADABLE_AGENT_POLICY;
  const candidate = value as Partial<AgentPolicyPreferences>;
  const modes: readonly AgentExecutionMode[] = [
    'suggest-only',
    'preview-and-approve',
    'auto-apply-low-risk',
    'full-auto-limited',
  ];
  const capabilities = Array.isArray(candidate.allowedCapabilities)
    ? candidate.allowedCapabilities.filter(
        (capability): capability is ToolCapability =>
          typeof capability === 'string' &&
          ALL_TOOL_CAPABILITIES.includes(capability as ToolCapability),
      )
    : UNREADABLE_AGENT_POLICY.allowedCapabilities;
  return {
    version: 2,
    executionMode: modes.includes(candidate.executionMode as AgentExecutionMode)
      ? (candidate.executionMode as AgentExecutionMode)
      : UNREADABLE_AGENT_POLICY.executionMode,
    allowedCapabilities: [...new Set(capabilities)],
    maxCostPerRunUsd:
      typeof candidate.maxCostPerRunUsd === 'number' &&
      Number.isFinite(candidate.maxCostPerRunUsd) &&
      candidate.maxCostPerRunUsd >= 0
        ? Math.min(10_000, candidate.maxCostPerRunUsd)
        : UNREADABLE_AGENT_POLICY.maxCostPerRunUsd,
    privacyMode: candidate.privacyMode === 'ask-before-remote' ? 'ask-before-remote' : 'local-only',
    // Older policies carried local/approved-executor values. They are
    // intentionally collapsed to the single built-in browser Worker so a
    // stale preference can never re-enable a retired local engine.
    workerPreference: 'browser-worker',
    mediaProvider:
      typeof candidate.mediaProvider === 'string' && candidate.mediaProvider.trim().length > 0
        ? candidate.mediaProvider.trim()
        : DEFAULT_AGENT_POLICY.mediaProvider,
    livePreview: candidate.livePreview !== false,
    qualityCheck: normalizeQualityCheck(candidate.qualityCheck),
  };
}

/**
 * A policy saved before the quality check existed has no `qualityCheck`, and one saved with
 * part of it has only some keys. Each missing or unusable key takes its ADR default.
 */
function normalizeQualityCheck(value: unknown): QualityCheckPreferences {
  const candidate =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const framesPerRun = clampQualityCheckBudget('framesPerRun', candidate.framesPerRun);
  return {
    framesPerCheck: Math.min(
      clampQualityCheckBudget('framesPerCheck', candidate.framesPerCheck),
      framesPerRun,
    ),
    framesPerRun,
    fixRounds: clampQualityCheckBudget('fixRounds', candidate.fixRounds),
    neverSendFramesToRemoteModel: candidate.neverSendFramesToRemoteModel === true,
  };
}

function migrateLegacyAgentSettings(value: unknown): AgentPolicyPreferences {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return UNREADABLE_AGENT_POLICY;
  const candidate = value as Record<string, unknown>;
  return normalizeAgentPolicy({
    executionMode: candidate.executionMode,
    allowedCapabilities: candidate.allowedCapabilities,
    maxCostPerRunUsd: candidate.maxCostPerRunUsd,
    privacyMode: candidate.privacyMode,
    workerPreference: candidate.workerPreference,
    mediaProvider: candidate.mediaProvider,
    livePreview: true,
  });
}

export interface AgentStepUndoMetadata {
  readonly stepId: string;
  readonly tool: string;
  readonly undoEntryId: string;
  readonly inverseOperation: string;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly appliedAt: string;
  readonly reversible: boolean;
}

export type AgentRevocationReason =
  'stop-pressed' | 'capability-revoked' | 'mode-downgraded' | 'policy-updated';

export interface AgentBlockedDispatchRecord {
  readonly stepId: string;
  readonly tool: string;
  readonly reason: string;
  readonly blockedAt: string;
}

export interface AgentRunRevocationState {
  readonly runId: string;
  readonly revoked: boolean;
  readonly reason?: AgentRevocationReason;
  readonly revokedAt?: string;
  readonly policy: AgentPolicyPreferences;
  readonly appliedUndoLog: readonly AgentStepUndoMetadata[];
  readonly blockedDispatches: readonly AgentBlockedDispatchRecord[];
}

export type AgentStepDispatchOutcome<T = unknown> =
  | {
      readonly status: 'applied';
      readonly applied: true;
      readonly deduplicated: false;
      readonly decision: ApprovalDecision;
      readonly result: T;
      readonly undo: AgentStepUndoMetadata;
    }
  | {
      readonly status: 'already-applied';
      readonly applied: false;
      readonly deduplicated: true;
      readonly decision: ApprovalDecision;
      readonly undo: AgentStepUndoMetadata;
    }
  | {
      readonly status: 'confirmation-required' | 'blocked' | 'aborted-revoked';
      readonly applied: false;
      readonly deduplicated: false;
      readonly decision?: ApprovalDecision;
      readonly reason: string;
    };

export interface AgentStepDispatchInput<T = unknown> {
  readonly step: AgentPlanStep;
  readonly scope?: ToolScope | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly confirmed?: boolean | undefined;
  readonly now?: string | undefined;
  readonly undo: {
    readonly undoEntryId: string;
    readonly inverseOperation: string;
    readonly revisionBefore: number;
    readonly revisionAfter: number;
  };
  readonly execute: (ctx: {
    readonly signal: AbortSignal;
    readonly commitIfActive: <R>(
      fn: () => R,
    ) => { readonly committed: true; readonly value: R } | { readonly committed: false };
  }) => Promise<T> | T;
}

export class AgentIdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT' as const;
  readonly idempotencyKey: string;
  constructor(idempotencyKey: string) {
    super(
      `Idempotency key '${idempotencyKey}' was reused with a conflicting step payload or undo metadata.`,
    );
    this.name = 'AgentIdempotencyConflictError';
    this.idempotencyKey = idempotencyKey;
  }
}

function canonicalizeFingerprintValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeFingerprintValue);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = canonicalizeFingerprintValue(entry);
      }
    }
    return out;
  }
  return value;
}

function computeStepDispatchFingerprint<T>(input: AgentStepDispatchInput<T>): string {
  return JSON.stringify(
    canonicalizeFingerprintValue({
      mode: input.step.mode,
      tool: input.step.tool,
      description: input.step.description,
      expectedChange: input.step.expectedChange,
      requiresConfirmation: input.step.requiresConfirmation,
      arguments: input.step.arguments,
      scope: input.scope ?? null,
      undo: input.undo,
    }),
  );
}

/**
 * Run-scoped policy and immediate Stop/revocation guard. Enforces approval policy before
 * dispatch, fences in-flight mutations synchronously against Stop or capability revocation so
 * zero late edits apply post-revoke, guarantees one-time application per idempotency key, and
 * records exact Undo metadata for all applied steps.
 */
export class AgentRunRevocationGuard {
  readonly runId: string;
  readonly #context: EditorContext;
  readonly #controller = new AbortController();
  #policy: AgentPolicyPreferences;
  #revoked = false;
  #reason: AgentRevocationReason | undefined;
  #revokedAt: string | undefined;
  readonly #appliedByKey = new Map<
    string,
    { readonly fingerprint: string; readonly undo: AgentStepUndoMetadata }
  >();
  readonly #appliedUndoLog: AgentStepUndoMetadata[] = [];
  readonly #blockedDispatches: AgentBlockedDispatchRecord[] = [];

  constructor(options: {
    readonly runId: string;
    readonly policy: AgentPolicyPreferences;
    readonly context: EditorContext;
  }) {
    if (options.runId.trim().length === 0) {
      throw new Error('runId must be a non-empty identifier');
    }
    this.runId = options.runId;
    this.#policy = normalizeAgentPolicy(options.policy);
    this.#context = options.context;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  isRevoked(requiredCapabilities: readonly ToolCapability[] = []): boolean {
    if (this.#revoked || this.#controller.signal.aborted) return true;
    if (this.#policy.executionMode === 'suggest-only') return true;
    return requiredCapabilities.some((cap) => !this.#policy.allowedCapabilities.includes(cap));
  }

  getState(): AgentRunRevocationState {
    return Object.freeze({
      runId: this.runId,
      revoked: this.#revoked,
      ...(this.#reason === undefined ? {} : { reason: this.#reason }),
      ...(this.#revokedAt === undefined ? {} : { revokedAt: this.#revokedAt }),
      policy: this.#policy,
      appliedUndoLog: Object.freeze([...this.#appliedUndoLog]),
      blockedDispatches: Object.freeze([...this.#blockedDispatches]),
    });
  }

  getUndoLog(): readonly AgentStepUndoMetadata[] {
    return Object.freeze([...this.#appliedUndoLog]);
  }

  stop(now = new Date().toISOString()): AgentRunRevocationState {
    return this.revoke('stop-pressed', now);
  }

  revoke(
    reason: AgentRevocationReason = 'stop-pressed',
    now = new Date().toISOString(),
  ): AgentRunRevocationState {
    if (!this.#revoked) {
      this.#revoked = true;
      this.#reason = reason;
      this.#revokedAt = now;
    }
    if (!this.#controller.signal.aborted) {
      this.#controller.abort(reason);
    }
    return this.getState();
  }

  revokeCapabilities(
    capabilities: readonly ToolCapability[],
    now = new Date().toISOString(),
  ): AgentRunRevocationState {
    const revokedSet = new Set(capabilities);
    this.#policy = normalizeAgentPolicy({
      ...this.#policy,
      allowedCapabilities: this.#policy.allowedCapabilities.filter((cap) => !revokedSet.has(cap)),
    });
    return this.revoke('capability-revoked', now);
  }

  updatePolicy(
    nextPolicy: AgentPolicyPreferences,
    now = new Date().toISOString(),
  ): AgentRunRevocationState {
    const normalized = normalizeAgentPolicy(nextPolicy);
    const removedCap = this.#policy.allowedCapabilities.some(
      (cap) => !normalized.allowedCapabilities.includes(cap),
    );
    const modeDowngraded =
      normalized.executionMode === 'suggest-only' ||
      (this.#policy.executionMode === 'full-auto-limited' &&
        normalized.executionMode !== 'full-auto-limited');
    const privacyTightened =
      this.#policy.privacyMode === 'ask-before-remote' && normalized.privacyMode === 'local-only';
    this.#policy = normalized;
    if (removedCap) return this.revoke('capability-revoked', now);
    if (modeDowngraded) return this.revoke('mode-downgraded', now);
    if (privacyTightened) return this.revoke('policy-updated', now);
    return this.getState();
  }

  async dispatchStep<T>(input: AgentStepDispatchInput<T>): Promise<AgentStepDispatchOutcome<T>> {
    const now = input.now ?? new Date().toISOString();
    if (this.#revoked || this.#controller.signal.aborted) {
      const reason = `Run revoked (${this.#reason ?? 'stop-pressed'})`;
      this.#blockedDispatches.push({
        stepId: input.step.id,
        tool: input.step.tool,
        reason,
        blockedAt: now,
      });
      return { status: 'aborted-revoked', applied: false, deduplicated: false, reason };
    }

    const engine = new ApprovalEngine(approvalPolicyForAgentPolicy(this.#policy));
    const decision = engine.evaluateStep(input.step, this.#context, input.scope);
    const dedupKey = input.idempotencyKey ?? input.step.id;
    const fingerprint = computeStepDispatchFingerprint(input);

    const existing = this.#appliedByKey.get(dedupKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        const conflictReason = `Idempotency conflict: key '${dedupKey}' reused with a different step payload.`;
        this.#blockedDispatches.push({
          stepId: input.step.id,
          tool: input.step.tool,
          reason: conflictReason,
          blockedAt: now,
        });
        throw new AgentIdempotencyConflictError(dedupKey);
      }
      return {
        status: 'already-applied',
        applied: false,
        deduplicated: true,
        decision,
        undo: existing.undo,
      };
    }

    if (decision.decision === 'blocked') {
      this.#blockedDispatches.push({
        stepId: input.step.id,
        tool: input.step.tool,
        reason: decision.reason,
        blockedAt: now,
      });
      return {
        status: 'blocked',
        applied: false,
        deduplicated: false,
        decision,
        reason: decision.reason,
      };
    }

    if (decision.decision === 'requires-manual' && input.confirmed !== true) {
      this.#blockedDispatches.push({
        stepId: input.step.id,
        tool: input.step.tool,
        reason: decision.reason,
        blockedAt: now,
      });
      return {
        status: 'confirmation-required',
        applied: false,
        deduplicated: false,
        decision,
        reason: decision.reason,
      };
    }

    const requiredCaps: readonly ToolCapability[] =
      input.scope?.capabilities ??
      (input.step.mode === 'analysis' || input.step.mode === 'decision'
        ? ['timeline.read']
        : input.step.mode === 'job'
          ? ['provider.generate']
          : ['timeline.write']);
    let committedInGate = false;
    let commitAttempted = false;
    const commitIfActive = <R>(
      fn: () => R,
    ): { readonly committed: true; readonly value: R } | { readonly committed: false } => {
      commitAttempted = true;
      if (this.isRevoked(requiredCaps)) {
        return { committed: false };
      }
      committedInGate = true;
      return { committed: true, value: fn() };
    };

    let result: T;
    try {
      result = await input.execute({ signal: this.#controller.signal, commitIfActive });
    } catch (error) {
      if (this.isRevoked(requiredCaps)) {
        const reason = `Run revoked before commit (${this.#reason ?? 'stop-pressed'})`;
        this.#blockedDispatches.push({
          stepId: input.step.id,
          tool: input.step.tool,
          reason,
          blockedAt: now,
        });
        return { status: 'aborted-revoked', applied: false, deduplicated: false, decision, reason };
      }
      throw error;
    }

    if (this.isRevoked(requiredCaps) || (commitAttempted && !committedInGate)) {
      const reason = `Run revoked before commit (${this.#reason ?? 'stop-pressed'})`;
      this.#blockedDispatches.push({
        stepId: input.step.id,
        tool: input.step.tool,
        reason,
        blockedAt: now,
      });
      return { status: 'aborted-revoked', applied: false, deduplicated: false, decision, reason };
    }

    const undoRecord: AgentStepUndoMetadata = Object.freeze({
      stepId: input.step.id,
      tool: input.step.tool,
      undoEntryId: input.undo.undoEntryId,
      inverseOperation: input.undo.inverseOperation,
      revisionBefore: input.undo.revisionBefore,
      revisionAfter: input.undo.revisionAfter,
      appliedAt: now,
      reversible: decision.request.isReversible,
    });
    this.#appliedByKey.set(dedupKey, { fingerprint, undo: undoRecord });
    this.#appliedUndoLog.push(undoRecord);

    return {
      status: 'applied',
      applied: true,
      deduplicated: false,
      decision,
      result,
      undo: undoRecord,
    };
  }
}

export function revokeActiveAgentRunPolicy(
  guard: AgentRunRevocationGuard,
  options?:
    | AgentRevocationReason
    | {
        readonly reason?: AgentRevocationReason;
        readonly capabilitiesToRevoke?: readonly ToolCapability[];
        readonly nextPolicy?: AgentPolicyPreferences;
        readonly now?: string;
      },
  now?: string,
): AgentRunRevocationState {
  if (typeof options === 'string' || options === undefined) {
    return guard.revoke(options ?? 'stop-pressed', now);
  }
  const timestamp = options.now ?? now;
  if (options.capabilitiesToRevoke !== undefined && options.capabilitiesToRevoke.length > 0) {
    return guard.revokeCapabilities(options.capabilitiesToRevoke, timestamp);
  }
  if (options.nextPolicy !== undefined) {
    return guard.updatePolicy(options.nextPolicy, timestamp);
  }
  return guard.revoke(options.reason ?? 'stop-pressed', timestamp);
}
