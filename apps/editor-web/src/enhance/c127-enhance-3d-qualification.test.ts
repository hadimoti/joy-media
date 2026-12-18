import { describe, expect, it } from 'vitest';
import { runC127Enhance3dQualificationMatrix } from './c127-enhance-3d-qualification.js';

describe('C127 Enhance, 3D, Mixer & Retime packaged qualification matrix (2B-02..07, 2C-01..08, 3C-04..06, 5D-07/09, 4C.3-11)', () => {
  it('passes every clause across all 20 target tasks using real workspace modules', async () => {
    const report = await runC127Enhance3dQualificationMatrix();

    expect(report.motion2b02_03.ok).toBe(true);
    expect(report.motion2b02_03.inAndOutCoexistOnOpacity).toBe(true);
    expect(report.motion2b02_03.refusalsExact).toBe(true);
    expect(report.motion2b02_03.clearMotionOk).toBe(true);
    expect(report.motion2b02_03.reopenPreservesCurves).toBe(true);

    expect(report.effects2b04_07.ok).toBe(true);
    expect(report.effects2b04_07.exact37Across6Categories).toBe(true);
    expect(report.effects2b04_07.totalEffectCount).toBe(37);
    expect(report.effects2b04_07.favoritesPreserved).toBe(true);
    expect(report.effects2b04_07.zeroCrossTabRedirectAndLegacyReadable).toBe(true);
    expect(report.effects2b04_07.serializedIdentityParity).toBe(true);
    expect(report.effects2b04_07.adjustmentLayerAuthorityOk).toBe(true);
    expect(report.effects2b04_07.retiredSplitPanelsClean).toBe(true);

    expect(report.transitions2c01_02.ok).toBe(true);
    expect(report.transitions2c01_02.handleBoundsOk).toBe(true);
    expect(report.transitions2c01_02.cutInspectorHandoffReady).toBe(true);

    expect(report.looks2c03_04.ok).toBe(true);
    expect(report.looks2c03_04.ownershipGuardsExact).toBe(true);
    expect(report.looks2c03_04.cubeValidationExact).toBe(true);

    expect(report.audioEnhance2c05_06.ok).toBe(true);
    expect(report.audioEnhance2c05_06.partialCoverageTruthful).toBe(true);
    expect(report.audioEnhance2c05_06.dspVsWorkerAuthoritySeparated).toBe(true);

    expect(report.libraryRailAndHandoff2c07_08.ok).toBe(true);
    expect(report.libraryRailAndHandoff2c07_08.canonicalFiveTools).toBe(true);
    expect(report.libraryRailAndHandoff2c07_08.libraryRailLedgerExact).toBe(true);
    expect(report.libraryRailAndHandoff2c07_08.allTreatmentHandoffsExact).toBe(true);

    expect(report.scene3d3c04_06.dimensionResolutionExact).toBe(true);
    expect(report.scene3d3c04_06.staleCaptureRejected).toBe(true);
    expect(report.scene3d3c04_06.contextLostRejected).toBe(true);
    expect(report.scene3d3c04_06.renderErrorRecoveryAndCleanupExact).toBe(true);
    expect(report.scene3d3c04_06.sceneAuthoringAndReopenOk).toBe(true);
    expect(report.scene3d3c04_06.chromeAndSchemaClean).toBe(true);
    expect(report.scene3d3c04_06.ok).toBe(true);

    expect(report.mixerAndRetime5d07_09_4c311.ok).toBe(true);
    expect(report.mixerAndRetime5d07_09_4c311.mixerPersistReopenUndoOk).toBe(true);
    expect(report.mixerAndRetime5d07_09_4c311.mixerSoloAudibilityExact).toBe(true);
    expect(report.mixerAndRetime5d07_09_4c311.duplicateRetirementReady).toBe(true);
    expect(report.mixerAndRetime5d07_09_4c311.retime4c311ParityOk).toBe(true);

    expect(report.tasks).toHaveLength(20);
    expect(report.allPassed).toBe(true);
  });
});
