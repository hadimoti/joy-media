import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import type { LocalRuntimeId, LocalRuntimeStatus } from './local-runtime-registry.js';
import { providerLabel } from './provider-labels.js';
import type { SettingsEntryPoint, UnifiedSettingsSectionId } from './settings-routes.js';

/**
 * Clean human-readable labels, permission scopes, and retirement dispositions
 * for the unified Settings host (`7C-05`). Replaces raw slugs and verbose
 * explainer walls with concise, truthful status strings.
 */

export const HUMAN_RUNTIME_LABELS: Readonly<Record<LocalRuntimeId, string>> = Object.freeze({
  whisper: 'Speech & Captions (Whisper)',
  voices: 'Voices (Local TTS)',
  'audio-enhance': 'Audio Enhancement (Demucs / DeepFilterNet)',
  'video-upscale': 'Video Upscaling (Real-ESRGAN)',
  'mask-track': 'Masking & Tracking (SAM 2)',
});

export const HUMAN_RUNTIME_STATUS_LABELS: Readonly<Record<LocalRuntimeStatus, string>> =
  Object.freeze({
    ready: 'Ready',
    'setup-required': 'Setup needed',
    installing: 'Setting up',
    running: 'Running',
    error: 'Needs attention',
    unavailable: 'Unavailable',
  });

export const HUMAN_EFFORT_LABELS: Readonly<Record<AgentReasoningEffort, string>> = Object.freeze({
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
});

export function humanRuntimeLabel(id: LocalRuntimeId): string {
  return HUMAN_RUNTIME_LABELS[id];
}

export function humanRuntimeStatusLabel(status: LocalRuntimeStatus): string {
  return HUMAN_RUNTIME_STATUS_LABELS[status];
}

export function humanEffortLabel(effort: AgentReasoningEffort | undefined): string {
  if (effort === undefined) return 'Default';
  return HUMAN_EFFORT_LABELS[effort];
}

/**
 * Human-readable provider display label. Never exposes raw transport slugs
 * like `openai-compatible` or `custom` to the user.
 */
export function humanProviderDisplayLabel(providerId: string | null | undefined): string {
  if (providerId === null || providerId === undefined || providerId.trim().length === 0) {
    return 'Not selected';
  }
  const normalized = providerId.trim().toLowerCase();
  if (normalized === 'openai-compatible' || normalized === 'custom') {
    return 'Custom / Local';
  }
  return providerLabel(normalized);
}

export type DiagnosticPermissionScope = 'local-only' | 'local-hardware' | 'saved-provider-probe';

export const DIAGNOSTIC_SCOPE_LABELS: Readonly<Record<DiagnosticPermissionScope, string>> =
  Object.freeze({
    'local-only': 'Local computer only (no network)',
    'local-hardware': 'Local hardware encoder check (no network)',
    'saved-provider-probe': 'Saved provider check (read-only)',
  });

export function humanDiagnosticScopeLabel(scope: DiagnosticPermissionScope): string {
  return DIAGNOSTIC_SCOPE_LABELS[scope];
}

export interface DiagnosticCheckSummary {
  readonly id: string;
  readonly label: string;
  readonly scope: DiagnosticPermissionScope;
  readonly status: 'ready' | 'warning' | 'error' | 'unavailable' | 'untested';
  readonly detail: string;
}

export function formatDiagnosticOutcome(check: DiagnosticCheckSummary): string {
  const statusWord =
    check.status === 'ready'
      ? 'Ready'
      : check.status === 'warning'
        ? 'Warning'
        : check.status === 'error'
          ? 'Error'
          : check.status === 'unavailable'
            ? 'Unavailable'
            : 'Not checked';
  return `${check.label}: ${statusWord} — ${check.detail}`;
}

export interface SettingsRetirementRecord {
  readonly legacyEntry: string;
  readonly accessibleLabel: string;
  readonly disposition: 'routed-to-unified-settings' | 'retired';
  readonly receivingEntry: SettingsEntryPoint;
  readonly receivingSection: UnifiedSettingsSectionId;
  readonly reason: string;
}

/**
 * Explicit disposition ledger proving every removed or merged settings entry
 * has either a verified receiving route in unified Settings or an explicit
 * retirement record with retained accessible labels (`7C-05`).
 */
export const SETTINGS_RETIREMENT_RECORDS: readonly SettingsRetirementRecord[] = Object.freeze([
  {
    legacyEntry: 'AssetLibrarySettingsDialog (Create -> Media gear)',
    accessibleLabel: 'Media & Stock Settings',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'library-gear',
    receivingSection: 'media-stock',
    reason:
      'Consolidated library folders and stock provider keys into Settings -> Media & Stock APIs.',
  },
  {
    legacyEntry: 'Create -> Stock provider setup link',
    accessibleLabel: 'Configure Stock API Keys',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'stock-setup',
    receivingSection: 'media-stock',
    reason: 'Deep-links directly to Settings -> Media & Stock APIs (Stock keys sub-section).',
  },
  {
    legacyEntry: 'JoyCode panel header gear -> JoyAgentSettingsDialog',
    accessibleLabel: 'Joy Code Settings',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'agent-settings',
    receivingSection: 'ai-models',
    reason:
      'Routes into Settings -> AI Models & Providers with Workhorse/Quick slots synced to composer.',
  },
  {
    legacyEntry: 'Captions panel Whisper runtime setup card',
    accessibleLabel: 'Configure Speech & Captions Runtime',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'runtime-whisper',
    receivingSection: 'local-runtimes',
    reason: 'Moved runtime setup out of Captions panel into Settings -> Local Models & Runtimes.',
  },
  {
    legacyEntry: 'Create -> Voices local TTS setup card',
    accessibleLabel: 'Configure Voices Runtime',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'runtime-voices',
    receivingSection: 'local-runtimes',
    reason:
      'Moved local TTS runtime setup into Settings -> Local Models & Runtimes while keeping task intent.',
  },
  {
    legacyEntry: 'Enhance -> Audio Enhancement runtime setup card',
    accessibleLabel: 'Configure Audio Enhancement Runtime',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'runtime-audio-enhance',
    receivingSection: 'local-runtimes',
    reason: 'Moved Demucs/DeepFilterNet setup into Settings -> Local Models & Runtimes.',
  },
  {
    legacyEntry: 'Enhance -> Video Upscale setup card',
    accessibleLabel: 'Configure Video Upscaling Runtime',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'runtime-upscale',
    receivingSection: 'local-runtimes',
    reason: 'Moved Real-ESRGAN runtime setup into Settings -> Local Models & Runtimes.',
  },
  {
    legacyEntry: 'Enhance -> Masking & Tracking setup card',
    accessibleLabel: 'Configure Masking & Tracking Runtime',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'runtime-mask',
    receivingSection: 'local-runtimes',
    reason: 'Moved SAM 2 runtime setup into Settings -> Local Models & Runtimes.',
  },
  {
    legacyEntry: 'Media support check tab',
    accessibleLabel: 'Diagnostics & Media Check',
    disposition: 'routed-to-unified-settings',
    receivingEntry: 'diagnostics',
    receivingSection: 'diagnostics',
    reason:
      'Consolidated hardware, provider probe, and media checks with explicit permission scopes.',
  },
]);
