import { describe, expect, it } from 'vitest';
import type { DestinationContext } from './destination-routing.js';
import {
  CANVAS_FORMAT_TRIGGER_POLICY,
  LEGACY_ROUTE_PARITY_LEDGER,
  RARE_HEADER_RELOCATION_LEDGER,
  REQUIRED_REACHABLE_AUTOMATION_TABS,
  SHELL_CLEANUP_ALLOWLIST,
  evaluateFinalLayoutCutoverReadiness,
  isAllowlistedCompatibilityLiteral,
  verifyLegacyRouteParity,
} from './shell-cutover-ledger.js';
import { PANEL_IDS } from './workspace.js';

function sampleContext(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return {
    active: true,
    projectId: 'proj-cutover',
    generationId: 'gen-1',
    revisionId: 'rev-1',
    compositionId: 'root',
    occurrencePath: ['root'],
    selectedIds: ['clip-1'],
    ...overrides,
  };
}

describe('shell-cutover-ledger (7B.2-03, 7B.2-04, 7B.2-05, 7B.2-07)', () => {
  it('7B.2-03: preserves rare header action destinations and canonical header Canvas Format trigger', () => {
    expect(CANVAS_FORMAT_TRIGGER_POLICY).toEqual({
      canonicalLocation: 'app-header',
      lowerMonitorDuplicateRetired: true,
      deliverySettingsIndependent: true,
    });
    const ids = RARE_HEADER_RELOCATION_LEDGER.map((entry) => entry.id);
    expect(ids).toEqual([
      'focus-next-panel',
      'compact-workspace',
      'restore-workspace',
      'switch-orientation',
      'keyboard-shortcuts',
    ]);
    expect(RARE_HEADER_RELOCATION_LEDGER.every((entry) => entry.preservedInInventory)).toBe(true);
  });

  it('7B.2-04: fails closed on obsolete Audio dock cutover until every destination & CI-4 qualify while keeping automation tabs reachable', () => {
    for (const tab of REQUIRED_REACHABLE_AUTOMATION_TABS) {
      expect(PANEL_IDS).toContain(tab);
    }

    const blocked = evaluateFinalLayoutCutoverReadiness({
      audioClipInspectorQualified: true,
      enhanceAudioQualified: true,
      timelineMixerQualified: false,
      localRuntimesSettingsQualified: true,
      migrationVerified: true,
      rollbackPreservesNewData: true,
      ci4GateAccepted: false,
    });
    expect(blocked.canRetireObsoleteAudioDock).toBe(false);
    expect(blocked.canPerformPublicCutover).toBe(false);
    expect(blocked.blockedReasons).toContain('timeline-mixer-unqualified');
    expect(blocked.blockedReasons).toContain('ci4-gate-pending');

    const ready = evaluateFinalLayoutCutoverReadiness({
      audioClipInspectorQualified: true,
      enhanceAudioQualified: true,
      timelineMixerQualified: true,
      localRuntimesSettingsQualified: true,
      migrationVerified: true,
      rollbackPreservesNewData: true,
      ci4GateAccepted: true,
    });
    expect(ready.canRetireObsoleteAudioDock).toBe(true);
    expect(ready.canPerformPublicCutover).toBe(true);
    expect(ready.blockedReasons).toEqual([]);
  });

  it('7B.2-05 & 7B.2-07: verifies legacy route parity without silent retargeting and preserves explicit migration/recovery allowlist', () => {
    const parity = verifyLegacyRouteParity(sampleContext());
    expect(parity.passed).toBe(true);
    expect(parity.violations).toEqual([]);
    expect(parity.checkedCount).toBe(LEGACY_ROUTE_PARITY_LEDGER.length + 1);

    expect(SHELL_CLEANUP_ALLOWLIST.length).toBeGreaterThanOrEqual(8);
    expect(isAllowlistedCompatibilityLiteral('joy-media.dockview.v8')).toBe(true);
    expect(
      isAllowlistedCompatibilityLiteral(
        'joy-media.workspace.compact.edit.widescreen.v1.layout.unreadable',
      ),
    ).toBe(true);
    expect(isAllowlistedCompatibilityLiteral('obsolete-dead-selector-xyz')).toBe(false);
  });
});
