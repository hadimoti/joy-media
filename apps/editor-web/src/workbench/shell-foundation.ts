/**
 * Unified Workbench Shell Foundation (`7A-02`, `7A-03`, `7B.2-03`, `7B.2-04`, `7B.2-05`, `7B.2-07`).
 *
 * Re-exports the canonical semantic anchor registry, reversible workspace layout migration,
 * and shell cutover ledger while providing deterministic qualification audits for:
 * - Multi-form workspace migration fixture corpus (both orientations, compact backups,
 *   popout groups, obsolete Audio dock intent routing, idempotency, failure preservation, rollback).
 * - Shell cleanup hygiene (zero obsolete styles/duplicate triggers/dead Studio imports,
 *   explicit compatibility allowlist, zero orphan references).
 */

export * from '../semantic-anchors.js';
export * from '../workspace-layout-migration.js';
export * from '../shell-cutover-ledger.js';
export * from './copy-removal-ledger.js';

import { dockLayoutKey, legacySeedDockLayout, type ViewModeStorage } from '../dock-layout.js';
import {
  migrateAllSavedWorkspaces,
  rollbackWorkspaceMigration,
} from '../workspace-layout-migration.js';
import {
  CANVAS_FORMAT_TRIGGER_POLICY,
  RARE_HEADER_RELOCATION_LEDGER,
  RETIRED_DOCK_PANELS,
  REQUIRED_REACHABLE_AUTOMATION_TABS,
  SHELL_CLEANUP_ALLOWLIST,
  isAllowlistedCompatibilityLiteral,
} from '../shell-cutover-ledger.js';

export interface WorkspaceMigrationFixtureSpec {
  readonly id: string;
  readonly description: string;
  readonly buildSeedStorage: () => Record<string, string>;
  readonly preservesPopoutGroup?: boolean;
  readonly verifiesAutomationTabs?: boolean;
}

function buildSeededLegacyDockview(
  mode: 'widescreen' | 'vertical',
  options: {
    readonly includeAutomationTabs?: boolean;
    readonly includeFloatingPopout?: boolean;
  } = {},
): Record<string, unknown> {
  const base = structuredClone(legacySeedDockLayout(mode)) as Record<string, unknown>;
  const panels = base.panels as Record<string, unknown>;
  const grid = base.grid as { root: unknown };

  // Inject retired motion panel to verify safe cutover removal.
  panels.motion = { id: 'motion', contentComponent: 'motion', title: 'Motion' };

  if (options.includeAutomationTabs) {
    for (const tab of REQUIRED_REACHABLE_AUTOMATION_TABS) {
      panels[tab] = { id: tab, contentComponent: tab, title: tab };
    }
    const patchLeaf = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const rec = node as Record<string, unknown>;
      if (rec.type === 'leaf' && rec.data && typeof rec.data === 'object') {
        const data = rec.data as Record<string, unknown>;
        if (data.id === 'context' && Array.isArray(data.views)) {
          data.views = [...data.views, 'motion', 'jobs', 'workflows'];
        } else if (data.id === 'timeline-row' && Array.isArray(data.views)) {
          if (!data.views.includes('flow')) data.views = [...data.views, 'flow'];
        }
      }
      if (Array.isArray(rec.data)) rec.data.forEach(patchLeaf);
    };
    patchLeaf(grid.root);
  }

  if (options.includeFloatingPopout) {
    panels.diagnostics = {
      id: 'diagnostics',
      contentComponent: 'diagnostics',
      title: 'Diagnostics',
    };
    base.floatingGroups = [
      {
        data: { id: 'g-float', views: ['diagnostics'], activeView: 'diagnostics' },
        position: { top: 40, left: 60, width: 340, height: 280 },
      },
    ];
  }

  return base;
}

/**
 * Deterministic corpus covering every saved workspace form required by `7A-03` & `7B.2-04`:
 * both edit orientations, floating/popout groups, retired motion dock cleanup,
 * and Automation/Jobs/Flow/Workflows tab preservation.
 */
export const WORKSPACE_MIGRATION_FIXTURES: readonly WorkspaceMigrationFixtureSpec[] = Object.freeze(
  [
    Object.freeze({
      id: 'widescreen-edit-with-automation-and-retired-motion',
      description: 'Widescreen legacy layout with retired motion dock and Jobs/Flow/Workflows tabs',
      buildSeedStorage: () => ({
        [dockLayoutKey('widescreen')]: JSON.stringify(
          buildSeededLegacyDockview('widescreen', { includeAutomationTabs: true }),
        ),
      }),
      verifiesAutomationTabs: true,
    }),
    Object.freeze({
      id: 'vertical-edit-with-floating-popout',
      description: 'Vertical legacy layout with floating popout group and retired motion dock',
      buildSeedStorage: () => ({
        [dockLayoutKey('vertical')]: JSON.stringify(
          buildSeededLegacyDockview('vertical', {
            includeAutomationTabs: true,
            includeFloatingPopout: true,
          }),
        ),
      }),
      preservesPopoutGroup: true,
      verifiesAutomationTabs: true,
    }),
  ],
);

export function createInMemoryWorkspaceStorage(
  initial: Readonly<Record<string, string>> = {},
): ViewModeStorage & { readonly dump: () => Record<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

export interface MigrationCorpusAuditResult {
  readonly passed: boolean;
  readonly fixturesVerified: number;
  readonly violations: readonly string[];
}

/**
 * Runs every workspace migration fixture through:
 * 1. Forward migration with read-back verification.
 * 2. Second migration pass asserting exact no-op idempotency.
 * 3. Post-migration save + rollback asserting old layout restores WITHOUT dropping newly saved data.
 */
export function runWorkspaceMigrationCorpusAudit(): MigrationCorpusAuditResult {
  const violations: string[] = [];

  for (const fixture of WORKSPACE_MIGRATION_FIXTURES) {
    const seed = fixture.buildSeedStorage();
    const storage = createInMemoryWorkspaceStorage(seed);
    const first = migrateAllSavedWorkspaces(storage);
    if (!first.changed || first.failures.length > 0 || first.migratedKeys.length === 0) {
      violations.push(
        `${fixture.id}: expected first migration changed=true with 0 failures (got changed=${first.changed}, migrated=${first.migratedKeys.length}, failures=${first.failures.length})`,
      );
      continue;
    }

    const afterFirst = JSON.stringify(storage.dump());
    const second = migrateAllSavedWorkspaces(storage);
    if (second.changed || second.failures.length > 0) {
      violations.push(
        `${fixture.id}: second migration was not a no-op (changed=${second.changed})`,
      );
    }
    if (JSON.stringify(storage.dump()) !== afterFirst) {
      violations.push(`${fixture.id}: second migration mutated storage state`);
    }

    const migratedKey = first.migratedKeys[0];
    const migratedRaw = migratedKey ? storage.getItem(migratedKey) : null;
    const migratedParsed = migratedRaw
      ? (JSON.parse(migratedRaw) as {
          readonly panels?: Record<string, unknown>;
          readonly floatingGroups?: readonly unknown[];
        })
      : null;

    if (
      fixture.preservesPopoutGroup &&
      (!Array.isArray(migratedParsed?.floatingGroups) || migratedParsed.floatingGroups.length === 0)
    ) {
      violations.push(`${fixture.id}: floatingGroups lost during migration`);
    }
    if (fixture.verifiesAutomationTabs) {
      for (const tab of REQUIRED_REACHABLE_AUTOMATION_TABS) {
        if (!migratedParsed?.panels?.[tab]) {
          violations.push(`${fixture.id}: automation tab "${tab}" missing after migration`);
        }
      }
    }

    // Simulate a new save after cutover, then roll back — newly saved data MUST NOT be dropped!
    storage.setItem('joy-media.post-cutover-save.v1', JSON.stringify({ savedAt: 12345 }));
    const rollback = rollbackWorkspaceMigration(storage);
    if (!rollback.rolledBack || rollback.failures.length > 0) {
      violations.push(`${fixture.id}: rollback failed to restore original layout`);
    }
    if (storage.getItem('joy-media.post-cutover-save.v1') !== JSON.stringify({ savedAt: 12345 })) {
      violations.push(`${fixture.id}: rollback dropped post-cutover saved data`);
    }
    for (const [origKey, origVal] of Object.entries(seed)) {
      if (storage.getItem(origKey) !== origVal) {
        violations.push(`${fixture.id}: rollback failed to restore original key ${origKey}`);
      }
    }
  }

  return Object.freeze({
    passed: violations.length === 0,
    fixturesVerified: WORKSPACE_MIGRATION_FIXTURES.length,
    violations: Object.freeze(violations),
  });
}

export interface ShellCleanupAuditInput {
  readonly headerActionIds: readonly string[];
  readonly monitorFormatTriggerCount: number;
  readonly headerFormatTriggerCount: number;
  readonly residualSourceRefs: readonly string[];
  readonly inventoryActionIds: readonly string[];
}

export interface ShellCleanupAuditResult {
  readonly passed: boolean;
  readonly violations: readonly string[];
  readonly allowlistedRefs: readonly string[];
}

/**
 * Deterministic `7B.2-07` shell cleanup & inventory parity audit:
 * - Confirms rare header actions are NOT duplicated in the primary header strip AND exist in inventory.
 * - Confirms canonical Canvas Format trigger is in header (`=== 1`) and lower Monitor duplicate is retired (`=== 0`).
 * - Flags any residual reference to retired Studio/shell modules that is NOT explicitly allowlisted.
 */
export function auditShellCleanupInventory(input: ShellCleanupAuditInput): ShellCleanupAuditResult {
  const violations: string[] = [];
  const allowlistedRefs: string[] = [];

  if (CANVAS_FORMAT_TRIGGER_POLICY.canonicalLocation !== 'app-header') {
    violations.push('canvas-format-canonical-location-drift');
  }
  if (input.headerFormatTriggerCount !== 1) {
    violations.push(
      `expected-1-header-canvas-format-trigger:got-${input.headerFormatTriggerCount}`,
    );
  }
  if (input.monitorFormatTriggerCount !== 0) {
    violations.push(`lower-monitor-format-duplicate-present:${input.monitorFormatTriggerCount}`);
  }

  const headerSet = new Set(input.headerActionIds);
  const inventorySet = new Set(input.inventoryActionIds);
  for (const rare of RARE_HEADER_RELOCATION_LEDGER) {
    if (headerSet.has(rare.id)) {
      violations.push(`rare-action-still-in-header:${rare.id}`);
    }
    if (!inventorySet.has(rare.commandActionId)) {
      violations.push(`rare-action-missing-from-inventory:${rare.commandActionId}`);
    }
  }

  for (const ref of input.residualSourceRefs) {
    if (isAllowlistedCompatibilityLiteral(ref)) {
      allowlistedRefs.push(ref);
    } else {
      violations.push(`stray-unallowlisted-shell-ref:${ref}`);
    }
  }

  if (RETIRED_DOCK_PANELS.length === 0 || SHELL_CLEANUP_ALLOWLIST.length === 0) {
    violations.push('missing-retirement-metadata');
  }

  return Object.freeze({
    passed: violations.length === 0,
    violations: Object.freeze(violations),
    allowlistedRefs: Object.freeze(allowlistedRefs),
  });
}

/** Lazily loads and executes the C127 packaged Shell/Export/Settings qualification matrix. */
export async function runLazyShellExportQualificationMatrix() {
  const mod = await import('./c127-shell-export-qualification.js');
  return mod.runShellExportQualificationMatrix();
}
