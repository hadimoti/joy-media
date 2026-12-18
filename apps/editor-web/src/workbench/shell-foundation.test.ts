import { describe, expect, it } from 'vitest';
import {
  RARE_HEADER_RELOCATION_LEDGER,
  auditShellCleanupInventory,
  runWorkspaceMigrationCorpusAudit,
} from './shell-foundation.js';

describe('Workbench shell foundation (7A-03, 7B.2-03, 7B.2-04, 7B.2-07)', () => {
  it('migrates all workspace forms idempotently, preserves popouts & automation tabs, and rolls back without dropping post-save data', () => {
    const audit = runWorkspaceMigrationCorpusAudit();
    expect(audit.violations).toEqual([]);
    expect(audit.passed).toBe(true);
    expect(audit.fixturesVerified).toBeGreaterThanOrEqual(2);
  });

  it('verifies 7B.2-03 / 7B.2-07 header cleanup, canonical Canvas Format uniqueness, and compatibility allowlist', () => {
    const inventoryActionIds = RARE_HEADER_RELOCATION_LEDGER.map((r) => r.commandActionId);
    const clean = auditShellCleanupInventory({
      headerActionIds: [
        'undo',
        'redo',
        'command-palette',
        'workspace',
        'joy-code',
        'export',
        'settings',
      ],
      headerFormatTriggerCount: 1,
      monitorFormatTriggerCount: 0,
      residualSourceRefs: ['joy-media.dockview.v8', 'legacy-browser-fixture-recovery'],
      inventoryActionIds,
    });
    expect(clean.passed).toBe(true);
    expect(clean.violations).toEqual([]);
    expect(clean.allowlistedRefs).toEqual([
      'joy-media.dockview.v8',
      'legacy-browser-fixture-recovery',
    ]);

    const dirty = auditShellCleanupInventory({
      headerActionIds: ['focus-next-panel', 'undo'],
      headerFormatTriggerCount: 1,
      monitorFormatTriggerCount: 1,
      residualSourceRefs: ['apps/editor-web/src/motion-studio/MotionStudioOverlay.tsx'],
      inventoryActionIds: inventoryActionIds.slice(1),
    });
    expect(dirty.passed).toBe(false);
    expect(dirty.violations).toContain('lower-monitor-format-duplicate-present:1');
    expect(dirty.violations).toContain('rare-action-still-in-header:focus-next-panel');
    expect(dirty.violations).toContain('rare-action-missing-from-inventory:window.focusNextPanel');
    expect(dirty.violations).toContain(
      'stray-unallowlisted-shell-ref:apps/editor-web/src/motion-studio/MotionStudioOverlay.tsx',
    );
  });
});
