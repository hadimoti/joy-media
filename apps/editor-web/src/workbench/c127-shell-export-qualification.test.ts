// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { runShellExportQualificationMatrix } from './c127-shell-export-qualification.js';
import { runLazyShellExportQualificationMatrix } from './shell-foundation.js';
import '../workspace-layout-migration.js';

describe('C127 Shell/Export/Settings/Release Qualification Matrix', () => {
  it('passes all 7B.1-02/03/04, 7A-03/11, 7B.2-01/04/06/07, 7C-01/02/04, and 7D-01..07 clauses', async () => {
    const report = await runShellExportQualificationMatrix();

    expect(report.version).toBe('c127-shell-export-v1');
    expect(report.allPassed).toBe(true);

    // 7B.1-02/03/04
    expect(report.export7b1.passed).toBe(true);
    expect(report.export7b1.violations).toEqual([]);
    expect(report.export7b1.draftCancelPreservesDefaultsAndStage).toBe(true);
    expect(report.export7b1.unsetInOutRefusedFailClosed).toBe(true);
    expect(report.export7b1.setInOutApprovedWithFrozenRange).toBe(true);
    expect(report.export7b1.emptySelectedRefusedFailClosed).toBe(true);
    expect(report.export7b1.selectedBatchApprovedWithUniqueNames).toBe(true);
    expect(report.export7b1.unavailableCodecPreScheduleRejected).toBe(true);
    expect(report.export7b1.unqualifiedOptionsRejectedPreSchedule).toBe(true);
    expect(report.export7b1.workerFailureAndCancelOutcomesTruthful).toBe(true);
    expect(report.export7b1.frozenRetryPreservedAfterPresetChange).toBe(true);

    // 7A-03/11 & 7B.2-01/04/06/07
    expect(report.shell7a03And7b2.passed).toBe(true);
    expect(report.shell7a03And7b2.violations).toEqual([]);
    expect(report.shell7a03And7b2.migrationCorpusPassed).toBe(true);
    expect(report.shell7a03And7b2.migrationFixturesVerified).toBeGreaterThanOrEqual(2);
    expect(report.shell7a03And7b2.cutoverBlockedWhenCi4Pending).toBe(true);
    expect(report.shell7a03And7b2.cutoverBlockedWhenReceiverUnqualified).toBe(true);
    expect(report.shell7a03And7b2.cutoverReadyWhenAllQualified).toBe(true);
    expect(report.shell7a03And7b2.legacyRouteParityPassed).toBe(true);
    expect(report.shell7a03And7b2.cleanupInventoryPassed).toBe(true);
    expect(report.shell7a03And7b2.cleanupRejectsUnallowlistedRef).toBe(true);
    expect(report.shell7a03And7b2.headerIdleZeroBadges).toBe(true);
    expect(report.shell7a03And7b2.headerActiveAndErrorTruthful).toBe(true);
    expect(report.shell7a03And7b2.copyAuditZeroRetiredExplainers).toBe(true);
    expect(report.shell7a03And7b2.bidiTokenIsolationVerified).toBe(true);

    // 7C-01/02/04
    expect(report.settings7c.passed).toBe(true);
    expect(report.settings7c.violations).toEqual([]);
    expect(report.settings7c.allLegacyRoutesValid).toBe(true);
    expect(report.settings7c.legacyRoutesResolvedCount).toBeGreaterThanOrEqual(14);
    expect(report.settings7c.draftCancelDiscardsWithoutResettingSiblings).toBe(true);
    expect(report.settings7c.draftStripsSecretFields).toBe(true);
    expect(report.settings7c.draftSavePersistsAcrossReopen).toBe(true);
    expect(report.settings7c.slotComposerEffortParityVerified).toBe(true);
    expect(report.settings7c.safetyBudgetClampedAndIsolated).toBe(true);
    expect(report.settings7c.paFrFkHoldSlotsStrictlyDisabled).toBe(true);
    expect(report.settings7c.localRuntimeCatalogCount).toBe(5);
    expect(report.settings7c.localRuntimeUnavailableTruthful).toBe(true);
    expect(report.settings7c.localRuntimeDeepLinkPreservesIntent).toBe(true);
    expect(report.settings7c.localRuntimeJobCancelledIsolated).toBe(true);

    // 7D-01..07 with 7D-08 & PA-FR/PA-FK HELD
    expect(report.release7d.passed).toBe(true);
    expect(report.release7d.publicationGate7d08Held).toBe(true);
    expect(report.release7d.paFrFkHoldEnforced).toBe(true);
    expect(report.release7d.zeroSilentSpendEnforced).toBe(true);
    expect(report.release7d.ownerReview0af4b1cbPreserved).toBe(true);
    expect(report.release7d.qualifiedSectionsCount).toBe(3);
  });

  it('exposes lazy window.__joyShellExportQualification.runFullMatrix() and shell-foundation dynamic entrypoint', async () => {
    const host = (
      window as unknown as {
        __joyShellExportQualification?: {
          runFullMatrix: () => Promise<{ readonly allPassed: boolean; readonly version: string }>;
        };
      }
    ).__joyShellExportQualification;

    expect(host).toBeDefined();
    expect(typeof host?.runFullMatrix).toBe('function');

    const [fromWindow, fromShellFoundation] = await Promise.all([
      host!.runFullMatrix(),
      runLazyShellExportQualificationMatrix(),
    ]);

    expect(fromWindow.allPassed).toBe(true);
    expect(fromWindow.version).toBe('c127-shell-export-v1');
    expect(fromShellFoundation.allPassed).toBe(true);
  });
});
