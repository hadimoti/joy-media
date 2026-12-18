import {
  resolveDestination,
  type DestinationContext,
  type DestinationIntent,
  type DestinationResolution,
} from './destination-routing.js';
import type { PanelId } from './workspace.js';

/**
 * 7B.2-03 — Rare header action relocation ledger.
 * Confirms rare actions remain reachable in Window/Workspace menus and Ctrl+K
 * with original names/shortcuts while the header Canvas Format trigger stays canonical.
 */
export interface RareHeaderRelocationEntry {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly relocatedTo: 'window-menu' | 'workspace-menu' | 'help-menu' | 'command-palette';
  readonly commandActionId: string;
  readonly preservedInInventory: true;
}

export const CANVAS_FORMAT_TRIGGER_POLICY = Object.freeze({
  canonicalLocation: 'app-header',
  lowerMonitorDuplicateRetired: true,
  deliverySettingsIndependent: true,
});

export const RARE_HEADER_RELOCATION_LEDGER: readonly RareHeaderRelocationEntry[] = Object.freeze([
  Object.freeze({
    id: 'focus-next-panel',
    label: 'Focus next panel',
    shortcut: 'F6',
    relocatedTo: 'window-menu',
    commandActionId: 'window.focusNextPanel',
    preservedInInventory: true,
  }),
  Object.freeze({
    id: 'compact-workspace',
    label: 'Compact Workspace',
    relocatedTo: 'workspace-menu',
    commandActionId: 'window.toggleCompactWorkspace',
    preservedInInventory: true,
  }),
  Object.freeze({
    id: 'restore-workspace',
    label: 'Reset Workspace Layout',
    relocatedTo: 'workspace-menu',
    commandActionId: 'window.resetWorkspace',
    preservedInInventory: true,
  }),
  Object.freeze({
    id: 'switch-orientation',
    label: 'Switch Editor Orientation',
    relocatedTo: 'workspace-menu',
    commandActionId: 'window.toggleViewMode',
    preservedInInventory: true,
  }),
  Object.freeze({
    id: 'keyboard-shortcuts',
    label: 'Keyboard Shortcuts',
    shortcut: '?',
    relocatedTo: 'help-menu',
    commandActionId: 'help.shortcuts',
    preservedInInventory: true,
  }),
]);

/**
 * 7B.2-04 — Final saved-layout and obsolete-dock cutover readiness gate.
 * Keeps obsolete Audio dock registrations intact until every receiving audio destination
 * AND the separate CI-4 + 7B.2 acceptance gates qualify.
 */
export const REQUIRED_REACHABLE_AUTOMATION_TABS: readonly PanelId[] = Object.freeze([
  'jobs',
  'flow',
  'workflows',
]);

export const RETIRED_DOCK_PANELS: readonly string[] = Object.freeze(['motion']);

export interface FinalLayoutCutoverInput {
  readonly audioClipInspectorQualified: boolean;
  readonly enhanceAudioQualified: boolean;
  readonly timelineMixerQualified: boolean;
  readonly localRuntimesSettingsQualified: boolean;
  readonly migrationVerified: boolean;
  readonly rollbackPreservesNewData: boolean;
  readonly ci4GateAccepted: boolean;
}

export interface FinalLayoutCutoverDecision {
  readonly canRetireObsoleteAudioDock: boolean;
  readonly canPerformPublicCutover: boolean;
  readonly retainedAutomationTabs: readonly PanelId[];
  readonly blockedReasons: readonly string[];
}

export function evaluateFinalLayoutCutoverReadiness(
  input: FinalLayoutCutoverInput,
): FinalLayoutCutoverDecision {
  const blockedReasons: string[] = [];
  if (!input.audioClipInspectorQualified) blockedReasons.push('audio-clip-inspector-unqualified');
  if (!input.enhanceAudioQualified) blockedReasons.push('enhance-audio-unqualified');
  if (!input.timelineMixerQualified) blockedReasons.push('timeline-mixer-unqualified');
  if (!input.localRuntimesSettingsQualified) {
    blockedReasons.push('local-runtimes-settings-unqualified');
  }
  if (!input.migrationVerified) blockedReasons.push('saved-layout-migration-unverified');
  if (!input.rollbackPreservesNewData) blockedReasons.push('rollback-post-save-unverified');

  const canRetireObsoleteAudioDock = blockedReasons.length === 0;
  if (!input.ci4GateAccepted) blockedReasons.push('ci4-gate-pending');

  return Object.freeze({
    canRetireObsoleteAudioDock,
    canPerformPublicCutover: canRetireObsoleteAudioDock && input.ci4GateAccepted,
    retainedAutomationTabs: REQUIRED_REACHABLE_AUTOMATION_TABS,
    blockedReasons: Object.freeze(blockedReasons),
  });
}

/**
 * 7B.2-05 — Cross-surface legacy route and pending-intent parity ledger.
 */
export interface LegacyRouteParitySpec {
  readonly legacyEntry: string;
  readonly intent: DestinationIntent;
  readonly requiresSelectedClip: boolean;
  readonly expectedReceiverOrDock: string;
  readonly preservesSelectionAndDrafts: true;
  readonly neverSilentlyEdits: true;
}

export const LEGACY_ROUTE_PARITY_LEDGER: readonly LegacyRouteParitySpec[] = Object.freeze([
  Object.freeze({
    legacyEntry: 'color',
    intent: 'clip-color',
    requiresSelectedClip: true,
    expectedReceiverOrDock: 'inspector.color.clip',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'color',
    intent: 'output-color',
    requiresSelectedClip: false,
    expectedReceiverOrDock: 'inspector.color.output',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'audio',
    intent: 'clip-audio',
    requiresSelectedClip: true,
    expectedReceiverOrDock: 'inspector.audio.clip',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'audio',
    intent: 'audio-effects',
    requiresSelectedClip: false,
    expectedReceiverOrDock: 'enhance.audio',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'audio',
    intent: 'master-audio',
    requiresSelectedClip: false,
    expectedReceiverOrDock: 'timeline.mixer',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'audio',
    intent: 'runtime-setup',
    requiresSelectedClip: false,
    expectedReceiverOrDock: 'settings.local-runtimes',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'cc',
    intent: 'caption-edit',
    requiresSelectedClip: false,
    expectedReceiverOrDock: 'timeline.cc',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'captions',
    intent: 'caption-style',
    requiresSelectedClip: true,
    expectedReceiverOrDock: 'inspector.caption-style',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'graph',
    intent: 'animation-curves',
    requiresSelectedClip: false,
    expectedReceiverOrDock: 'timeline.curves',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
  Object.freeze({
    legacyEntry: 'motion',
    intent: 'motion-studio',
    requiresSelectedClip: false,
    expectedReceiverOrDock: 'studio.motion-session',
    preservesSelectionAndDrafts: true,
    neverSilentlyEdits: true,
  }),
]);

export interface LegacyRouteParityAuditResult {
  readonly passed: boolean;
  readonly checkedCount: number;
  readonly violations: readonly string[];
}

export function verifyLegacyRouteParity(
  baseContext: DestinationContext,
): LegacyRouteParityAuditResult {
  const violations: string[] = [];

  for (const spec of LEGACY_ROUTE_PARITY_LEDGER) {
    // 1. When a clip-scoped intent is invoked with NO selected clip, it must refuse
    // (never silently retarget a pending clip edit to Output or mutate document state).
    if (spec.requiresSelectedClip) {
      const noSelectionCtx: DestinationContext = { ...baseContext, selectedIds: [] };
      const res: DestinationResolution = resolveDestination(
        {
          entry: spec.legacyEntry,
          intent: spec.intent,
          focus: 'preserve',
          target: { kind: 'clip', id: 'clip-missing' },
          context: noSelectionCtx,
        },
        noSelectionCtx,
      );
      if (res.status !== 'guarded' || res.reason !== 'target-not-selected') {
        violations.push(
          `${spec.legacyEntry}:${spec.intent} failed to guard deselected clip (got ${res.status}:${res.status === 'guarded' ? res.reason : res.destination.dockPanelId})`,
        );
      }
    }

    // 2. With valid context, legacy entry resolves to expected receiver (or guarded pending receiver)
    // without silently substituting an obsolete panel ID.
    const selectedCtx: DestinationContext = spec.requiresSelectedClip
      ? { ...baseContext, selectedIds: ['clip-1'] }
      : baseContext;
    const res = resolveDestination(
      {
        entry: spec.legacyEntry,
        intent: spec.intent,
        focus: 'preserve',
        ...(spec.requiresSelectedClip ? { target: { kind: 'clip', id: 'clip-1' } } : {}),
        context: selectedCtx,
      },
      selectedCtx,
    );
    if (res.status === 'guarded') {
      if (res.receiverId !== spec.expectedReceiverOrDock) {
        violations.push(
          `${spec.legacyEntry}:${spec.intent} receiver mismatch: expected ${spec.expectedReceiverOrDock}, got ${res.receiverId ?? 'none'}`,
        );
      }
    } else if (
      res.destination.selection.policy !== 'preserve' ||
      res.destination.history !== 'preserve'
    ) {
      violations.push(
        `${spec.legacyEntry}:${spec.intent} failed preserve selection/history contract`,
      );
    }
  }

  // 3. Retired panel IDs cannot dynamically recreate a retired dock panel.
  for (const retiredId of RETIRED_DOCK_PANELS) {
    const res = resolveDestination(
      {
        entry: retiredId,
        intent: 'navigate',
        focus: 'preserve',
        context: baseContext,
      },
      baseContext,
    );
    if (res.status === 'ready' && (res.destination.dockPanelId as string) === retiredId) {
      violations.push(`Retired dock panel ${retiredId} recreated itself via navigate route`);
    }
  }

  return Object.freeze({
    passed: violations.length === 0,
    checkedCount: LEGACY_ROUTE_PARITY_LEDGER.length + RETIRED_DOCK_PANELS.length,
    violations: Object.freeze(violations),
  });
}

/**
 * 7B.2-07 — Explicit shell cleanup allowlist preserving required migration keys,
 * negative tests, and legacy Studio recovery archives while rejecting stray references.
 */
export const SHELL_CLEANUP_ALLOWLIST: readonly string[] = Object.freeze([
  'joy-media.dockview.v8',
  'joy-media.editor-workspace.v1',
  '.v116-backup',
  '.v116-post-save',
  '.unreadable',
  'motion-scene-catalog',
  'effect-recipe-catalog',
  'legacy-browser-fixture-recovery',
]);

export function isAllowlistedCompatibilityLiteral(reference: string): boolean {
  return SHELL_CLEANUP_ALLOWLIST.some((token) => reference.includes(token));
}
