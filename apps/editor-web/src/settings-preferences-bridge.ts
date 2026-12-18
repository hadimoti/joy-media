import {
  AGENT_REASONING_EFFORTS,
  parseAgentReasoningEffort,
  type AgentReasoningEffort,
} from '@joy-media/provider-sdk';
import {
  CEILING_JOY_AGENT_POLICY,
  DEFAULT_JOY_AGENT_POLICY,
  JOY_AGENT_EXECUTION_MODES,
  JOY_AGENT_PERMISSION_CLASSES,
  JOY_COMPACTION_TRIGGER_RATIO,
  resolveJoyAgentPolicy,
  type JoyAgentBudgetPolicy,
  type JoyAgentBudgetPolicyInput,
  type JoyAgentExecutionMode,
  type JoyAgentPermissionClass,
} from '@joy-media/joy-agent-engine';
import type { AgentPolicyPreferences } from './agent-policy-settings.js';
import type { DesktopAgentSlot } from './desktop-client.js';
import type { ByokSessionStatus, JoyAgentProviderId } from './joy-agent/protocol.js';
import { isJoyAgentProviderId } from './joy-agent/protocol.js';
import { humanEffortLabel, humanProviderDisplayLabel } from './settings-labels.js';

export type SlotRoleKey = 'workhorse' | 'creative';

export interface UnifiedModelEffortProjection {
  readonly slotId: SlotRoleKey;
  readonly providerId: JoyAgentProviderId | null;
  readonly providerLabel: string;
  readonly profileName: string | null;
  readonly modelId: string | null;
  readonly reasoningEffort: AgentReasoningEffort;
  readonly effortLabel: string;
}

/**
 * Projects a saved desktop agent slot (`workhorse` / `creative`) into the exact
 * `(providerId, modelId, reasoningEffort)` identity shared between unified
 * Settings and the JoyCode composer footer (`7C-04`).
 */
export function projectSlotModelEffortIdentity(
  slot: DesktopAgentSlot,
): UnifiedModelEffortProjection {
  const providerId =
    slot.profileProvider !== null && isJoyAgentProviderId(slot.profileProvider)
      ? slot.profileProvider
      : slot.profileProvider !== null
        ? ('openai-compatible' as const)
        : null;
  const reasoningEffort = parseAgentReasoningEffort(slot.settings.reasoningEffort) ?? 'medium';
  return Object.freeze({
    slotId: slot.id,
    providerId,
    providerLabel: humanProviderDisplayLabel(providerId),
    profileName: slot.profileName,
    modelId: slot.model,
    reasoningEffort,
    effortLabel: humanEffortLabel(reasoningEffort),
  });
}

/**
 * Projects live JoyCode composer session status into the same identity shape
 * so Settings and Composer can be verified for 1:1 agreement across edits and restarts.
 */
export function projectComposerModelEffortIdentity(
  status: ByokSessionStatus | undefined,
): Omit<UnifiedModelEffortProjection, 'slotId'> {
  const rawProvider = status?.providerId ?? status?.provider;
  const providerId =
    rawProvider !== undefined && isJoyAgentProviderId(rawProvider)
      ? rawProvider
      : rawProvider !== undefined
        ? ('openai-compatible' as const)
        : null;
  const reasoningEffort = parseAgentReasoningEffort(status?.reasoningEffort) ?? 'medium';
  return Object.freeze({
    providerId,
    providerLabel: humanProviderDisplayLabel(providerId),
    profileName: status?.profileName ?? null,
    modelId: status?.modelId ?? null,
    reasoningEffort,
    effortLabel: humanEffortLabel(reasoningEffort),
  });
}

/** Checks that Workhorse slot settings and JoyCode composer display identical provider, model, and effort. */
export function slotMatchesComposerIdentity(
  slot: DesktopAgentSlot,
  composerStatus: ByokSessionStatus | undefined,
): boolean {
  const left = projectSlotModelEffortIdentity(slot);
  const right = projectComposerModelEffortIdentity(composerStatus);
  return (
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    left.reasoningEffort === right.reasoningEffort
  );
}

export interface QualifiedHarnessSafetyProjection {
  readonly executionMode: JoyAgentExecutionMode;
  readonly availableExecutionModes: readonly JoyAgentExecutionMode[];
  readonly permissionClasses: readonly JoyAgentPermissionClass[];
  readonly budget: JoyAgentBudgetPolicy;
  readonly budgetCeilings: JoyAgentBudgetPolicy;
  readonly compactionTriggerPercent: number;
  readonly privacyMode: AgentPolicyPreferences['privacyMode'];
  readonly maxCostPerRunUsd: number;
  readonly livePreview: boolean;
}

/**
 * Projects `AgentPolicyPreferences` + optional harness budget overrides onto the
 * qualified `@joy-media/joy-agent-engine` contract (`7C-04`), never inventing
 * unsupported modes or unclamped limits.
 */
export function buildQualifiedHarnessSafetyProjection(
  preferences: AgentPolicyPreferences,
  budgetOverrides?: JoyAgentBudgetPolicyInput,
): QualifiedHarnessSafetyProjection {
  const budget = resolveJoyAgentPolicy(budgetOverrides);
  const executionMode: JoyAgentExecutionMode = (
    JOY_AGENT_EXECUTION_MODES as readonly string[]
  ).includes(preferences.executionMode)
    ? (preferences.executionMode as JoyAgentExecutionMode)
    : 'preview-and-approve';
  return Object.freeze({
    executionMode,
    availableExecutionModes: JOY_AGENT_EXECUTION_MODES,
    permissionClasses: JOY_AGENT_PERMISSION_CLASSES,
    budget,
    budgetCeilings: CEILING_JOY_AGENT_POLICY,
    compactionTriggerPercent: Math.round(JOY_COMPACTION_TRIGGER_RATIO * 100),
    privacyMode: preferences.privacyMode,
    maxCostPerRunUsd: preferences.maxCostPerRunUsd,
    livePreview: preferences.livePreview,
  });
}

/**
 * Applies an isolated safety preference update without resetting unrelated
 * preferences or allowing budget overrides past `CEILING_JOY_AGENT_POLICY`.
 */
export function applyQualifiedSafetyPreferencePatch(
  current: AgentPolicyPreferences,
  patch: Partial<
    Pick<
      AgentPolicyPreferences,
      'executionMode' | 'privacyMode' | 'maxCostPerRunUsd' | 'livePreview'
    >
  >,
): AgentPolicyPreferences {
  const nextExecutionMode =
    patch.executionMode !== undefined &&
    (JOY_AGENT_EXECUTION_MODES as readonly string[]).includes(patch.executionMode)
      ? patch.executionMode
      : current.executionMode;
  const nextPrivacyMode =
    patch.privacyMode === 'ask-before-remote' || patch.privacyMode === 'local-only'
      ? patch.privacyMode
      : current.privacyMode;
  const nextMaxCostPerRunUsd =
    typeof patch.maxCostPerRunUsd === 'number' &&
    Number.isFinite(patch.maxCostPerRunUsd) &&
    patch.maxCostPerRunUsd >= 0
      ? Math.min(100, Math.round(patch.maxCostPerRunUsd * 100) / 100)
      : current.maxCostPerRunUsd;
  return Object.freeze({
    ...current,
    executionMode: nextExecutionMode,
    privacyMode: nextPrivacyMode,
    maxCostPerRunUsd: nextMaxCostPerRunUsd,
    livePreview: typeof patch.livePreview === 'boolean' ? patch.livePreview : current.livePreview,
  });
}

export interface ReservedPersonalAiAccountSlot {
  readonly id: 'pa-fr' | 'pa-fk';
  readonly gate: 'PA-FR' | 'PA-FK';
  readonly label: string;
  readonly status: 'hold-unavailable';
  readonly disabled: true;
  readonly reason: string;
  readonly grantsAccountAuthority: false;
  readonly grantsUploadAuthority: false;
  readonly grantsSpendingAuthority: false;
}

/**
 * Reserved Settings host slots for Personal AI provider integration (`7C-04`).
 * Explicitly held disabled until independent PA-V verification passes; local
 * fixtures never grant account, upload, or spending authority.
 */
export const RESERVED_PA_ACCOUNT_SLOTS: readonly ReservedPersonalAiAccountSlot[] = Object.freeze([
  {
    id: 'pa-fr',
    gate: 'PA-FR',
    label: 'Runway Personal Account (PA-FR HOLD)',
    status: 'hold-unavailable',
    disabled: true,
    reason:
      'Held disabled under signed PA-FR HOLD until independent Runway protocol and credit verification closes.',
    grantsAccountAuthority: false,
    grantsUploadAuthority: false,
    grantsSpendingAuthority: false,
  },
  {
    id: 'pa-fk',
    gate: 'PA-FK',
    label: 'Kling Personal Account (PA-FK HOLD)',
    status: 'hold-unavailable',
    disabled: true,
    reason:
      'Held disabled under signed PA-FK HOLD until independent Kling protocol and personal credit verification closes.',
    grantsAccountAuthority: false,
    grantsUploadAuthority: false,
    grantsSpendingAuthority: false,
  },
]);

export { AGENT_REASONING_EFFORTS, DEFAULT_JOY_AGENT_POLICY, CEILING_JOY_AGENT_POLICY };
