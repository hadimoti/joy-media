/**
 * Candidate 127 Packaged In-Renderer Qualification Matrix (`7A-03`, `7A-11`,
 * `7B.1-02/03/04`, `7B.2-01/04/06/07`, `7C-01/02/04`, and `7D-01..07` with
 * `7D-08` & `PA-FR`/`PA-FK` strictly HELD).
 *
 * Lazily dynamically imported on demand via `window.__joyShellExportQualification.runFullMatrix()`
 * so zero bytes are added to the main `editor-*.js` bundle. Pure browser-safe (zero `node:*` imports).
 */

import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import {
  buildDailyHeaderControls,
  DAILY_HEADER_CONTROL_ORDER,
  deriveHeaderProcessStatus,
} from '../app-header-control-state.js';
import type { DesktopAgentSlot } from '../desktop-client.js';
import type { DestinationContext } from '../destination-routing.js';
import {
  assertPresetChangePreservesRetryManifest,
  assertQualifiedDeliveryOptions,
  buildQualifiedCodecOptions,
  buildQualifiedFrameRateOptions,
  buildQualifiedPresetOptions,
  QUALIFIED_EXPORT_CAPABILITIES,
  verifyPresetChangeLeavesApprovalUnchanged,
} from '../export-delivery-capabilities.js';
import {
  approveExportDraft,
  cancelExportDraftSession,
  createExportDraftSession,
  editExportDraftSession,
  formatDeterministicExportFilename,
  openExportDraftSession,
  resolveExportDeliveryOutcome,
  resolveFrozenExportRetry,
  submitExportDraftSession,
  type ExportCodecCapabilities,
  type ExportStageContext,
} from '../export-draft.js';
import type { ByokSessionStatus } from '../joy-agent/protocol.js';
import {
  buildRuntimeDeepLink,
  defaultUnavailableRuntimeStates,
  LOCAL_RUNTIME_CATALOG,
  LocalRuntimeJobTracker,
} from '../local-runtime-registry.js';
import {
  applyQualifiedSafetyPreferencePatch,
  buildQualifiedHarnessSafetyProjection,
  projectComposerModelEffortIdentity,
  projectSlotModelEffortIdentity,
  RESERVED_PA_ACCOUNT_SLOTS,
  slotMatchesComposerIdentity,
} from '../settings-preferences-bridge.js';
import {
  resolveSettingsEntryRoute,
  UNIFIED_SETTINGS_SECTIONS,
  UnifiedSettingsDraftStore,
} from '../settings-routes.js';
import {
  evaluateFinalLayoutCutoverReadiness,
  RARE_HEADER_RELOCATION_LEDGER,
  verifyLegacyRouteParity,
} from '../shell-cutover-ledger.js';
import {
  auditSurfaceCopy,
  detectDominantScript,
  getIsolatedTokenAttributes,
  PRESERVED_ACTIONABLE_COPY_CLASSES,
  resolveUserContentDirection,
} from './copy-removal-ledger.js';
import {
  auditShellCleanupInventory,
  runWorkspaceMigrationCorpusAudit,
} from './shell-foundation.js';

export interface C127Export7b1QualificationResult {
  readonly passed: boolean;
  readonly draftCancelPreservesDefaultsAndStage: boolean;
  readonly unsetInOutRefusedFailClosed: boolean;
  readonly setInOutApprovedWithFrozenRange: boolean;
  readonly emptySelectedRefusedFailClosed: boolean;
  readonly selectedBatchApprovedWithUniqueNames: boolean;
  readonly unavailableCodecPreScheduleRejected: boolean;
  readonly unqualifiedOptionsRejectedPreSchedule: boolean;
  readonly workerFailureAndCancelOutcomesTruthful: boolean;
  readonly frozenRetryPreservedAfterPresetChange: boolean;
  readonly violations: readonly string[];
}

export interface C127Shell7a7b2QualificationResult {
  readonly passed: boolean;
  readonly migrationCorpusPassed: boolean;
  readonly migrationFixturesVerified: number;
  readonly cutoverBlockedWhenCi4Pending: boolean;
  readonly cutoverBlockedWhenReceiverUnqualified: boolean;
  readonly cutoverReadyWhenAllQualified: boolean;
  readonly legacyRouteParityPassed: boolean;
  readonly legacyRouteParityCheckedCount: number;
  readonly cleanupInventoryPassed: boolean;
  readonly cleanupRejectsUnallowlistedRef: boolean;
  readonly headerIdleZeroBadges: boolean;
  readonly headerActiveAndErrorTruthful: boolean;
  readonly copyAuditZeroRetiredExplainers: boolean;
  readonly bidiTokenIsolationVerified: boolean;
  readonly violations: readonly string[];
}

export interface C127Settings7cQualificationResult {
  readonly passed: boolean;
  readonly legacyRoutesResolvedCount: number;
  readonly allLegacyRoutesValid: boolean;
  readonly draftCancelDiscardsWithoutResettingSiblings: boolean;
  readonly draftStripsSecretFields: boolean;
  readonly draftSavePersistsAcrossReopen: boolean;
  readonly slotComposerEffortParityVerified: boolean;
  readonly safetyBudgetClampedAndIsolated: boolean;
  readonly paFrFkHoldSlotsStrictlyDisabled: boolean;
  readonly localRuntimeCatalogCount: number;
  readonly localRuntimeUnavailableTruthful: boolean;
  readonly localRuntimeDeepLinkPreservesIntent: boolean;
  readonly localRuntimeJobCancelledIsolated: boolean;
  readonly violations: readonly string[];
}

export interface C127Release7dQualificationResult {
  readonly passed: boolean;
  readonly publicationGate7d08Held: true;
  readonly paFrFkHoldEnforced: boolean;
  readonly zeroSilentSpendEnforced: boolean;
  readonly ownerReview0af4b1cbPreserved: boolean;
  readonly qualifiedSectionsCount: number;
  readonly violations: readonly string[];
}

export interface C127ShellExportQualificationReport {
  readonly version: 'c127-shell-export-v1';
  readonly allPassed: boolean;
  readonly export7b1: C127Export7b1QualificationResult;
  readonly shell7a03And7b2: C127Shell7a7b2QualificationResult;
  readonly settings7c: C127Settings7cQualificationResult;
  readonly release7d: C127Release7dQualificationResult;
}

function runExport7b1Qualification(): C127Export7b1QualificationResult {
  const violations: string[] = [];
  const baseStage: ExportStageContext = Object.freeze({
    projectId: 'proj-c127-qual',
    projectTitle: 'C127 Qualification Film',
    rootCompositionId: 'comp-root',
    projectRevision: 'rev-127',
    historyCursorSequence: 12,
    canvas: Object.freeze({ width: 1920, height: 1080 }),
    sequenceFrameRate: Object.freeze({ num: 24, den: 1 }),
    monitorGuide: Object.freeze({ aspectLabel: '16:9', aspectRatio: 16 / 9, safeTitle: true }),
    sequenceDurationUs: 12_000_000,
    defaultPresetId: 'social-h264-aac',
    playheadTimeUs: 3_500_000,
  });
  const h264OnlyCaps: ExportCodecCapabilities = Object.freeze({
    codecVerifierAvailable: Object.freeze({ hevc: false, vp9: false }),
  });

  // 1) Draft session edit + Cancel discards draft without mutating defaults or stage
  let session = createExportDraftSession();
  session = openExportDraftSession(session, baseStage, { draftId: 'draft-cancel-test' });
  session = editExportDraftSession(session, {
    presetId: 'landscape-4k',
    audioNormalization: 'ebu-r128',
    filenameStem: 'discarded-name',
  });
  const editedDraftDirty = session.activeDraft?.dirty === true;
  session = cancelExportDraftSession(session);
  const draftCancelPreservesDefaultsAndStage =
    editedDraftDirty &&
    session.activeDraft === undefined &&
    session.committedDefaults.audioNormalization === 'off' &&
    session.frozenApprovals.length === 0 &&
    baseStage.canvas.width === 1920 &&
    baseStage.canvas.height === 1080 &&
    baseStage.historyCursorSequence === 12;
  if (!draftCancelPreservesDefaultsAndStage) {
    violations.push('draft-cancel-mutated-defaults-or-stage');
  }

  // 2) In/Out range mode: unset marks MUST fail closed; set marks MUST freeze exact range
  let inOutSession = openExportDraftSession(createExportDraftSession(), baseStage, {
    draftId: 'draft-inout-unset',
  });
  inOutSession = editExportDraftSession(inOutSession, { rangeMode: 'in-out' });
  const unsetAttempt = submitExportDraftSession(inOutSession, baseStage, h264OnlyCaps);
  const unsetInOutRefusedFailClosed =
    !unsetAttempt.result.ok &&
    unsetAttempt.state.activeDraft?.lastError !== undefined &&
    unsetAttempt.state.frozenApprovals.length === 0;
  if (!unsetInOutRefusedFailClosed) {
    violations.push('unset-in-out-not-refused-fail-closed');
  }

  const markedStage: ExportStageContext = Object.freeze({
    ...baseStage,
    markedRange: Object.freeze({ startUs: 2_000_000, endUs: 7_000_000 }),
  });
  const markedApprovalRes = approveExportDraft(
    inOutSession.activeDraft!,
    markedStage,
    h264OnlyCaps,
    { approvalId: 'appr-c127-inout', approvedAt: '2026-12-17T00:00:00.000Z' },
  );
  const setInOutApprovedWithFrozenRange =
    markedApprovalRes.ok &&
    markedApprovalRes.approval.rangeMode === 'in-out' &&
    markedApprovalRes.approval.manifest.durationUs === 5_000_000 &&
    markedApprovalRes.approval.manifest.sourceRange?.startUs === 2_000_000 &&
    markedApprovalRes.approval.manifest.sourceRange?.endUs === 7_000_000 &&
    markedApprovalRes.approval.manifest.sourceRangeInput?.startUs === 2_000_000 &&
    markedApprovalRes.approval.manifest.sourceRangeInput?.endUs === 7_000_000;
  if (!setInOutApprovedWithFrozenRange) {
    violations.push('set-in-out-approval-failed-or-range-mismatch');
  }

  // 3) Selected-clip batch: empty selection refuses; multi-range approves with unique filenames
  let selectedSession = openExportDraftSession(createExportDraftSession(), baseStage, {
    draftId: 'draft-selected-batch',
  });
  selectedSession = editExportDraftSession(selectedSession, {
    rangeMode: 'selected',
    filenameStem: 'batch-reel',
  });
  const emptySelectedAttempt = approveExportDraft(
    selectedSession.activeDraft!,
    baseStage,
    h264OnlyCaps,
  );
  const emptySelectedRefusedFailClosed =
    !emptySelectedAttempt.ok && emptySelectedAttempt.code === 'missing-selected-ranges';
  if (!emptySelectedRefusedFailClosed) {
    violations.push('empty-selected-ranges-not-refused');
  }

  const batchStage: ExportStageContext = Object.freeze({
    ...baseStage,
    selectedRanges: Object.freeze([
      Object.freeze({ startUs: 0, endUs: 2_500_000 }),
      Object.freeze({ startUs: 4_000_000, endUs: 6_500_000 }),
    ]),
  });
  const batchApprovalRes = approveExportDraft(
    selectedSession.activeDraft!,
    batchStage,
    h264OnlyCaps,
    { approvalId: 'appr-c127-batch', approvedAt: '2026-12-17T00:00:00.000Z' },
  );
  let selectedBatchApprovedWithUniqueNames = false;
  if (batchApprovalRes.ok) {
    const name1 = formatDeterministicExportFilename(batchApprovalRes.approval, {
      batchIndex: 0,
      batchTotal: 2,
    });
    const name2 = formatDeterministicExportFilename(batchApprovalRes.approval, {
      batchIndex: 1,
      batchTotal: 2,
    });
    selectedBatchApprovedWithUniqueNames =
      batchApprovalRes.approval.ranges?.length === 2 &&
      name1 === 'batch-reel-part-01.mp4' &&
      name2 === 'batch-reel-part-02.mp4' &&
      new Set([name1, name2]).size === 2;
  }
  if (!selectedBatchApprovedWithUniqueNames) {
    violations.push('selected-batch-approval-or-unique-filenames-failed');
  }

  // 4) Unavailable-codec pre-schedule rejection & qualified delivery options (7B.1-03)
  const codecOptions = buildQualifiedCodecOptions(h264OnlyCaps, baseStage.canvas);
  const fpsOptions = buildQualifiedFrameRateOptions('social-h264-aac', baseStage.sequenceFrameRate);
  const presetOptions = buildQualifiedPresetOptions();
  let hevcSession = openExportDraftSession(createExportDraftSession(), baseStage, {
    draftId: 'draft-hevc-unavailable',
  });
  hevcSession = editExportDraftSession(hevcSession, { videoCodec: 'hevc' });
  const hevcApprove = approveExportDraft(hevcSession.activeDraft!, baseStage, h264OnlyCaps);
  const hevcPreCheck = assertQualifiedDeliveryOptions({
    targetKind: 'mp4',
    videoCodec: 'hevc',
    canvas: baseStage.canvas,
    capabilities: h264OnlyCaps,
  });
  const vp9PreCheck = assertQualifiedDeliveryOptions({
    targetKind: 'mp4',
    videoCodec: 'vp9',
    canvas: baseStage.canvas,
    capabilities: h264OnlyCaps,
  });
  const unavailableCodecPreScheduleRejected =
    !hevcApprove.ok &&
    hevcApprove.code === 'unavailable-codec' &&
    !hevcPreCheck.ok &&
    hevcPreCheck.code === 'unavailable-codec' &&
    !vp9PreCheck.ok &&
    vp9PreCheck.code === 'unavailable-codec' &&
    codecOptions.find((o) => o.value === 'h264')?.disabled === false &&
    codecOptions.find((o) => o.value === 'hevc')?.disabled === true &&
    codecOptions.find((o) => o.value === 'vp9')?.disabled === true &&
    fpsOptions.length === 3 &&
    presetOptions.length > 0;
  if (!unavailableCodecPreScheduleRejected) {
    violations.push('unavailable-codec-pre-schedule-rejection-failed');
  }

  const jpegCheck = assertQualifiedDeliveryOptions({
    targetKind: 'jpeg',
    canvas: baseStage.canvas,
    capabilities: h264OnlyCaps,
  });
  const altLufsCheck = assertQualifiedDeliveryOptions({
    targetKind: 'mp4',
    videoCodec: 'h264',
    audioNormalization: '-14-lufs',
    canvas: baseStage.canvas,
    capabilities: h264OnlyCaps,
  });
  const qualityTierCheck = assertQualifiedDeliveryOptions({
    targetKind: 'mp4',
    videoCodec: 'h264',
    qualityTier: 'high',
    canvas: baseStage.canvas,
    capabilities: h264OnlyCaps,
  });
  const unqualifiedOptionsRejectedPreSchedule =
    !jpegCheck.ok &&
    jpegCheck.code === 'unqualified-target' &&
    !altLufsCheck.ok &&
    altLufsCheck.code === 'unqualified-audio-normalization' &&
    !qualityTierCheck.ok &&
    qualityTierCheck.code === 'unqualified-quality-tier' &&
    QUALIFIED_EXPORT_CAPABILITIES.supportsJpegStill === false &&
    QUALIFIED_EXPORT_CAPABILITIES.supportsAlternateLufsTargets === false &&
    QUALIFIED_EXPORT_CAPABILITIES.supportsQualityTiers === false &&
    QUALIFIED_EXPORT_CAPABILITIES.ebuR128TargetLufs === -23;
  if (!unqualifiedOptionsRejectedPreSchedule) {
    violations.push('unqualified-delivery-options-not-rejected');
  }

  // 5) Worker failure / picker cancel / abort outcomes + frozen retry after visible preset change
  let workerFailureAndCancelOutcomesTruthful = false;
  let frozenRetryPreservedAfterPresetChange = false;
  if (markedApprovalRes.ok) {
    const approval = markedApprovalRes.approval;
    const workerFailed = resolveExportDeliveryOutcome(approval, {
      kind: 'worker-failed',
      reason: 'Encoder worker terminated unexpectedly',
    });
    const pickerCancelled = resolveExportDeliveryOutcome(approval, {
      kind: 'picker-cancelled',
    });
    const aborted = resolveExportDeliveryOutcome(approval, {
      kind: 'aborted',
      reason: 'Cancelled by user',
    });
    const completed = resolveExportDeliveryOutcome(approval, {
      kind: 'completed',
      filename: 'final-cut.mp4',
    });
    workerFailureAndCancelOutcomesTruthful =
      workerFailed.status === 'worker-failed' &&
      workerFailed.wroteOutput === false &&
      workerFailed.duplicateArtifact === false &&
      workerFailed.originalsUntouched === true &&
      workerFailed.retryable === true &&
      workerFailed.preservesDraft === true &&
      pickerCancelled.status === 'picker-cancelled' &&
      pickerCancelled.wroteOutput === false &&
      aborted.status === 'aborted' &&
      aborted.wroteOutput === false &&
      completed.status === 'completed' &&
      completed.wroteOutput === true &&
      completed.filename === 'final-cut.mp4';

    const presetCheck = verifyPresetChangeLeavesApprovalUnchanged(approval, 'landscape-4k');
    const retryManifestCheck = assertPresetChangePreservesRetryManifest(approval, 'landscape-4k');
    const visibleChangedDraft = editExportDraftSession(
      openExportDraftSession(createExportDraftSession(), markedStage),
      { presetId: 'landscape-4k', audioNormalization: 'ebu-r128' },
    ).activeDraft;
    const retryResolved = resolveFrozenExportRetry(approval, visibleChangedDraft);

    frozenRetryPreservedAfterPresetChange =
      presetCheck.approvalPresetUnchanged &&
      presetCheck.approvalFingerprintUnchanged &&
      retryManifestCheck.canvasPreserved &&
      retryManifestCheck.retryManifestUnchanged &&
      retryManifestCheck.approvalUnchanged &&
      retryResolved.ok &&
      retryResolved.retry.fingerprint === approval.fingerprint &&
      retryResolved.retry.presetId === 'social-h264-aac' &&
      retryResolved.retry.manifest.width === 1920 &&
      retryResolved.retry.manifest.height === 1080 &&
      retryResolved.retry.sourceRangeInput?.startUs === 2_000_000 &&
      retryResolved.retry.sourceRangeInput?.endUs === 7_000_000;
  }
  if (!workerFailureAndCancelOutcomesTruthful) {
    violations.push('delivery-outcomes-not-truthful');
  }
  if (!frozenRetryPreservedAfterPresetChange) {
    violations.push('frozen-retry-mutated-after-preset-change');
  }

  return Object.freeze({
    passed: violations.length === 0,
    draftCancelPreservesDefaultsAndStage,
    unsetInOutRefusedFailClosed,
    setInOutApprovedWithFrozenRange,
    emptySelectedRefusedFailClosed,
    selectedBatchApprovedWithUniqueNames,
    unavailableCodecPreScheduleRejected,
    unqualifiedOptionsRejectedPreSchedule,
    workerFailureAndCancelOutcomesTruthful,
    frozenRetryPreservedAfterPresetChange,
    violations: Object.freeze(violations),
  });
}

function runShell7a7b2Qualification(): C127Shell7a7b2QualificationResult {
  const violations: string[] = [];

  // 1) 7A-03 & 7B.2-04: Both-orientation workspace migration + idempotency + rollback post-save preservation
  const migrationAudit = runWorkspaceMigrationCorpusAudit();
  if (!migrationAudit.passed) {
    violations.push(...migrationAudit.violations.map((v) => `migration:${v}`));
  }

  // 2) 7B.2-04: Final layout cutover readiness gate (blocked until all audio receivers + CI-4 qualify)
  const blockedCi4 = evaluateFinalLayoutCutoverReadiness({
    audioClipInspectorQualified: true,
    enhanceAudioQualified: true,
    timelineMixerQualified: true,
    localRuntimesSettingsQualified: true,
    migrationVerified: true,
    rollbackPreservesNewData: true,
    ci4GateAccepted: false,
  });
  const cutoverBlockedWhenCi4Pending =
    blockedCi4.canRetireObsoleteAudioDock === true &&
    blockedCi4.canPerformPublicCutover === false &&
    blockedCi4.blockedReasons.includes('ci4-gate-pending');
  if (!cutoverBlockedWhenCi4Pending) {
    violations.push('cutover-gate-did-not-block-pending-ci4');
  }

  const blockedReceiver = evaluateFinalLayoutCutoverReadiness({
    audioClipInspectorQualified: true,
    enhanceAudioQualified: true,
    timelineMixerQualified: false,
    localRuntimesSettingsQualified: true,
    migrationVerified: true,
    rollbackPreservesNewData: true,
    ci4GateAccepted: true,
  });
  const cutoverBlockedWhenReceiverUnqualified =
    blockedReceiver.canRetireObsoleteAudioDock === false &&
    blockedReceiver.canPerformPublicCutover === false &&
    blockedReceiver.blockedReasons.includes('timeline-mixer-unqualified');
  if (!cutoverBlockedWhenReceiverUnqualified) {
    violations.push('cutover-gate-did-not-block-unqualified-audio-receiver');
  }

  const qualifiedCutover = evaluateFinalLayoutCutoverReadiness({
    audioClipInspectorQualified: true,
    enhanceAudioQualified: true,
    timelineMixerQualified: true,
    localRuntimesSettingsQualified: true,
    migrationVerified: true,
    rollbackPreservesNewData: true,
    ci4GateAccepted: true,
  });
  const cutoverReadyWhenAllQualified =
    qualifiedCutover.canRetireObsoleteAudioDock === true &&
    qualifiedCutover.canPerformPublicCutover === true &&
    qualifiedCutover.blockedReasons.length === 0 &&
    qualifiedCutover.retainedAutomationTabs.includes('jobs') &&
    qualifiedCutover.retainedAutomationTabs.includes('flow') &&
    qualifiedCutover.retainedAutomationTabs.includes('workflows');
  if (!cutoverReadyWhenAllQualified) {
    violations.push('cutover-gate-failed-when-all-qualified');
  }

  // 3) 7B.2-05: Legacy route parity across clip-scoped + global + retired dock entries
  const destCtx: DestinationContext = Object.freeze({
    active: true,
    projectId: 'proj-c127',
    generationId: 'gen-1',
    revisionId: 'rev-127',
    compositionId: 'comp-root',
    occurrencePath: Object.freeze([]),
    selectedIds: Object.freeze([]),
  });
  const parityAudit = verifyLegacyRouteParity(destCtx);
  if (!parityAudit.passed) {
    violations.push(...parityAudit.violations.map((v) => `route-parity:${v}`));
  }

  // 4) 7B.2-07: Shell cleanup inventory parity + negative unallowlisted ref rejection
  const inventoryIds = RARE_HEADER_RELOCATION_LEDGER.map((r) => r.commandActionId);
  const cleanupGood = auditShellCleanupInventory({
    headerActionIds: [...DAILY_HEADER_CONTROL_ORDER],
    monitorFormatTriggerCount: 0,
    headerFormatTriggerCount: 1,
    residualSourceRefs: ['joy-media.dockview.v8', '.v116-backup', 'motion-scene-catalog'],
    inventoryActionIds: inventoryIds,
  });
  const cleanupBad = auditShellCleanupInventory({
    headerActionIds: [...DAILY_HEADER_CONTROL_ORDER],
    monitorFormatTriggerCount: 0,
    headerFormatTriggerCount: 1,
    residualSourceRefs: ['stray-legacy-motion-studio-import.tsx'],
    inventoryActionIds: inventoryIds,
  });
  const cleanupInventoryPassed = cleanupGood.passed && cleanupGood.allowlistedRefs.length === 3;
  const cleanupRejectsUnallowlistedRef =
    !cleanupBad.passed &&
    cleanupBad.violations.some((v) => v.includes('stray-unallowlisted-shell-ref'));
  if (!cleanupInventoryPassed) {
    violations.push(...cleanupGood.violations.map((v) => `cleanup:${v}`));
  }
  if (!cleanupRejectsUnallowlistedRef) {
    violations.push('cleanup-audit-failed-to-reject-unallowlisted-ref');
  }

  // 5) 7B.2-01 & 7B.2-06: Daily header control order + truthful idle/active/error process states
  const idleStatus = deriveHeaderProcessStatus({ activeExportCount: 0, recentFailedCount: 0 });
  const activeStatus = deriveHeaderProcessStatus({
    activeExportCount: 1,
    activeExportPercent: 64,
  });
  const errorStatus = deriveHeaderProcessStatus({ activeExportCount: 0, recentFailedCount: 1 });
  const dailyControls = buildDailyHeaderControls({
    canUndo: true,
    canRedo: false,
    joyCodeOpen: true,
    processSnapshot: { activeExportCount: 0, recentFailedCount: 0 },
  });
  const headerIdleZeroBadges =
    idleStatus.showBadge === false &&
    idleStatus.severity === 'idle' &&
    idleStatus.badgeText === '' &&
    dailyControls.map((c) => c.id).join(',') === DAILY_HEADER_CONTROL_ORDER.join(',');
  const headerActiveAndErrorTruthful =
    activeStatus.showBadge === true &&
    activeStatus.severity === 'active' &&
    activeStatus.badgeText === '64%' &&
    errorStatus.showBadge === true &&
    errorStatus.severity === 'error' &&
    errorStatus.badgeText === '!';
  if (!headerIdleZeroBadges) {
    violations.push('header-idle-badge-or-control-order-drift');
  }
  if (!headerActiveAndErrorTruthful) {
    violations.push('header-active-or-error-process-status-drift');
  }

  // 6) 7A-11: Copy removal ledger + bidi technical token isolation
  const cleanCopyAudit = auditSurfaceCopy(
    [
      {
        surface: 'Scene3DPanel',
        text: 'Select a 3D object to inspect transforms.',
        actionableClass: 'one-line-empty-state',
        accessibleName: '3D Scene Inspector',
      },
      {
        surface: 'ExportDialog',
        text: 'HEVC cannot be verified on this device.',
        actionableClass: 'error',
        accessibleName: 'Export Delivery Dialog',
      },
      {
        surface: 'UnifiedSettingsDialog',
        text: 'Ask before sending frames to remote providers. Max spend $10.',
        actionableClass: 'permission-scope',
        accessibleName: 'Settings',
      },
      {
        surface: 'TimelinePanel',
        text: 'Track V1 is locked. Unlock to edit.',
        actionableClass: 'lock-validation',
        accessibleName: 'Timeline',
      },
    ],
    ['error', 'permission-scope', 'one-line-empty-state', 'lock-validation'],
  );
  const badCopyAudit = auditSurfaceCopy([
    { surface: 'EnhanceHub', text: 'Click Open Motion Studio to inspect SceneDocumentV1.' },
  ]);
  const copyAuditZeroRetiredExplainers =
    cleanCopyAudit.passed &&
    !badCopyAudit.passed &&
    badCopyAudit.retiredMatches.length >= 2 &&
    PRESERVED_ACTIONABLE_COPY_CLASSES.length === 8;
  if (!copyAuditZeroRetiredExplainers) {
    violations.push('copy-removal-audit-failed');
  }

  const tcAttr = getIsolatedTokenAttributes('timecode');
  const dimAttr = getIsolatedTokenAttributes('dimensions');
  const bidiTokenIsolationVerified =
    tcAttr.dir === 'ltr' &&
    tcAttr.unicodeBidi === 'isolate' &&
    dimAttr.dir === 'ltr' &&
    dimAttr.unicodeBidi === 'isolate' &&
    resolveUserContentDirection({ authoredDirection: 'rtl' }) === 'rtl' &&
    resolveUserContentDirection({ authoredDirection: 'ltr' }) === 'ltr' &&
    resolveUserContentDirection({ text: 'سلام دنیا' }) === 'auto' &&
    detectDominantScript('سلام دنیا') === 'rtl' &&
    detectDominantScript('Hello World') === 'ltr';
  if (!bidiTokenIsolationVerified) {
    violations.push('bidi-token-isolation-failed');
  }

  return Object.freeze({
    passed: violations.length === 0,
    migrationCorpusPassed: migrationAudit.passed,
    migrationFixturesVerified: migrationAudit.fixturesVerified,
    cutoverBlockedWhenCi4Pending,
    cutoverBlockedWhenReceiverUnqualified,
    cutoverReadyWhenAllQualified,
    legacyRouteParityPassed: parityAudit.passed,
    legacyRouteParityCheckedCount: parityAudit.checkedCount,
    cleanupInventoryPassed,
    cleanupRejectsUnallowlistedRef,
    headerIdleZeroBadges,
    headerActiveAndErrorTruthful,
    copyAuditZeroRetiredExplainers,
    bidiTokenIsolationVerified,
    violations: Object.freeze(violations),
  });
}

async function runSettings7cQualification(): Promise<C127Settings7cQualificationResult> {
  const violations: string[] = [];

  // 1) 7C-01: Legacy Settings routes map to canonical unified sections + preserve intent
  const routeChecks = [
    {
      entry: 'header-settings' as const,
      section: 'ai-models' as const,
      subSection: 'slots' as const,
    },
    {
      entry: 'file-settings' as const,
      section: 'ai-models' as const,
      subSection: 'slots' as const,
    },
    {
      entry: 'keyboard-shortcut' as const,
      section: 'ai-models' as const,
      subSection: 'slots' as const,
    },
    {
      entry: 'agent-settings' as const,
      section: 'ai-models' as const,
      subSection: 'slots' as const,
    },
    {
      entry: 'agent-execution' as const,
      section: 'agent-safety' as const,
      subSection: 'execution' as const,
    },
    {
      entry: 'agent-permissions' as const,
      section: 'agent-safety' as const,
      subSection: 'permissions' as const,
    },
    {
      entry: 'library-gear' as const,
      section: 'media-stock' as const,
      subSection: 'folders' as const,
    },
    {
      entry: 'stock-setup' as const,
      section: 'media-stock' as const,
      subSection: 'stock' as const,
    },
    {
      entry: 'runtime-whisper' as const,
      section: 'local-runtimes' as const,
      runtimeId: 'whisper' as const,
    },
    {
      entry: 'runtime-voices' as const,
      section: 'local-runtimes' as const,
      runtimeId: 'voices' as const,
    },
    {
      entry: 'runtime-audio-enhance' as const,
      section: 'local-runtimes' as const,
      runtimeId: 'audio-enhance' as const,
    },
    {
      entry: 'runtime-upscale' as const,
      section: 'local-runtimes' as const,
      runtimeId: 'video-upscale' as const,
    },
    {
      entry: 'runtime-mask' as const,
      section: 'local-runtimes' as const,
      runtimeId: 'mask-track' as const,
    },
    {
      entry: 'diagnostics' as const,
      section: 'diagnostics' as const,
      subSection: 'media-check' as const,
    },
  ];
  let allLegacyRoutesValid = UNIFIED_SETTINGS_SECTIONS.length === 5;
  for (const check of routeChecks) {
    const resolved = resolveSettingsEntryRoute(check.entry, {
      pendingTaskIntent: `intent-${check.entry}`,
    });
    if (
      resolved.section !== check.section ||
      resolved.pendingTaskIntent !== `intent-${check.entry}` ||
      (check.subSection !== undefined && resolved.subSection !== check.subSection) ||
      (check.runtimeId !== undefined && resolved.runtimeId !== check.runtimeId)
    ) {
      allLegacyRoutesValid = false;
      violations.push(`settings-route-mismatch:${check.entry}`);
    }
  }

  // 2) 7C-01: UnifiedSettingsDraftStore Cancel vs Save + secret sanitization + reopen persistence
  const draftStore = new UnifiedSettingsDraftStore({
    aiModels: { reasoningEffort: 'medium', modelId: 'gpt-5.4' },
    agentSafety: { executionMode: 'preview-and-approve', maxCostPerRunUsd: 10 },
    mediaStock: { preferredProvider: 'pexels' },
  });
  draftStore.updateSectionDraft('ai-models', {
    reasoningEffort: 'high',
    apiKey: 'sk-must-be-stripped',
    refreshToken: 'tok-must-be-stripped',
  });
  const dirtySnap = draftStore.snapshot();
  const draftStripsSecretFields =
    !('apiKey' in dirtySnap.draft.aiModels) &&
    !('refreshToken' in dirtySnap.draft.aiModels) &&
    dirtySnap.isDirty &&
    dirtySnap.dirtySections.length === 1 &&
    dirtySnap.dirtySections[0] === 'ai-models';
  if (!draftStripsSecretFields) {
    violations.push('settings-draft-secret-strip-failed');
  }

  const cancelledSnap = draftStore.discardDrafts();
  const draftCancelDiscardsWithoutResettingSiblings =
    !cancelledSnap.isDirty &&
    cancelledSnap.draft.aiModels.reasoningEffort === 'medium' &&
    cancelledSnap.saved.agentSafety.executionMode === 'preview-and-approve' &&
    cancelledSnap.saved.mediaStock.preferredProvider === 'pexels';
  if (!draftCancelDiscardsWithoutResettingSiblings) {
    violations.push('settings-draft-cancel-reset-siblings');
  }

  draftStore.updateSectionDraft('ai-models', { reasoningEffort: 'high' });
  const savedSnap = draftStore.commitSection('ai-models');
  const reopenedStore = new UnifiedSettingsDraftStore(savedSnap.saved);
  const reopenedSnap = reopenedStore.snapshot();
  const draftSavePersistsAcrossReopen =
    !savedSnap.isDirty &&
    reopenedSnap.saved.aiModels.reasoningEffort === 'high' &&
    reopenedSnap.saved.agentSafety.executionMode === 'preview-and-approve' &&
    reopenedSnap.saved.mediaStock.preferredProvider === 'pexels';
  if (!draftSavePersistsAcrossReopen) {
    violations.push('settings-draft-save-reopen-failed');
  }

  // 3) 7C-04: Slot <-> Composer (provider, model, effort) 1:1 agreement + safety budget clamping
  const workhorseSlot: DesktopAgentSlot = Object.freeze({
    id: 'workhorse',
    label: 'Workhorse',
    profileId: 'prof-1',
    profileName: 'OpenAI Primary',
    profileProvider: 'openai',
    model: 'gpt-5.4',
    instructions: '',
    settings: Object.freeze({ reasoningEffort: 'high' }),
    ready: true,
  });
  const matchingComposer: ByokSessionStatus = {
    provider: 'openai-compatible',
    providerId: 'openai',
    profileName: 'OpenAI Primary',
    modelId: 'gpt-5.4',
    reasoningEffort: 'high',
    capability: 'tool-loop',
  };
  const mismatchedComposer: ByokSessionStatus = {
    provider: 'openai-compatible',
    providerId: 'openai',
    profileName: 'OpenAI Primary',
    modelId: 'gpt-5.4',
    reasoningEffort: 'low',
    capability: 'tool-loop',
  };
  const projectedSlot = projectSlotModelEffortIdentity(workhorseSlot);
  const projectedComposer = projectComposerModelEffortIdentity(matchingComposer);
  const slotComposerEffortParityVerified =
    projectedSlot.providerId === projectedComposer.providerId &&
    projectedSlot.modelId === projectedComposer.modelId &&
    projectedSlot.reasoningEffort === projectedComposer.reasoningEffort &&
    slotMatchesComposerIdentity(workhorseSlot, matchingComposer) === true &&
    slotMatchesComposerIdentity(workhorseSlot, mismatchedComposer) === false;
  if (!slotComposerEffortParityVerified) {
    violations.push('slot-composer-effort-parity-failed');
  }

  const safetyProjection = buildQualifiedHarnessSafetyProjection(DEFAULT_AGENT_POLICY);
  const patchedSafety = applyQualifiedSafetyPreferencePatch(DEFAULT_AGENT_POLICY, {
    maxCostPerRunUsd: 9999,
    privacyMode: 'local-only',
  });
  const safetyBudgetClampedAndIsolated =
    safetyProjection.availableExecutionModes.length > 0 &&
    safetyProjection.permissionClasses.length > 0 &&
    patchedSafety.maxCostPerRunUsd === 100 &&
    patchedSafety.privacyMode === 'local-only' &&
    patchedSafety.executionMode === DEFAULT_AGENT_POLICY.executionMode;
  if (!safetyBudgetClampedAndIsolated) {
    violations.push('safety-budget-clamping-or-isolation-failed');
  }

  // 4) 7C-04 / PA-FR / PA-FK: Reserved Personal AI slots MUST remain strictly disabled under HOLD
  const paFr = RESERVED_PA_ACCOUNT_SLOTS.find((s) => s.id === 'pa-fr');
  const paFk = RESERVED_PA_ACCOUNT_SLOTS.find((s) => s.id === 'pa-fk');
  const paFrFkHoldSlotsStrictlyDisabled =
    RESERVED_PA_ACCOUNT_SLOTS.length === 2 &&
    paFr !== undefined &&
    paFk !== undefined &&
    paFr.disabled === true &&
    paFr.status === 'hold-unavailable' &&
    paFr.grantsAccountAuthority === false &&
    paFr.grantsUploadAuthority === false &&
    paFr.grantsSpendingAuthority === false &&
    paFk.disabled === true &&
    paFk.status === 'hold-unavailable' &&
    paFk.grantsAccountAuthority === false &&
    paFk.grantsUploadAuthority === false &&
    paFk.grantsSpendingAuthority === false;
  if (!paFrFkHoldSlotsStrictlyDisabled) {
    violations.push('pa-fr-fk-hold-slots-not-strictly-disabled');
  }

  // 5) 7C-02: Local Models & Runtimes truthful availability, deep-link intent preservation, isolated job cancel
  const unavailableStates = defaultUnavailableRuntimeStates('Local worker offline for test.');
  const localRuntimeUnavailableTruthful =
    LOCAL_RUNTIME_CATALOG.length === 5 &&
    LOCAL_RUNTIME_CATALOG.every((d) => d.impliesRemoteProviderTrial === false) &&
    unavailableStates.length === 5 &&
    unavailableStates.every(
      (s) =>
        s.status === 'unavailable' &&
        s.canInstall === false &&
        typeof s.reason === 'string' &&
        s.reason.length > 0,
    );
  if (!localRuntimeUnavailableTruthful) {
    violations.push('local-runtime-unavailable-states-not-truthful');
  }

  const whisperDeepLink = buildRuntimeDeepLink(
    unavailableStates.find((s) => s.id === 'whisper')!,
    'transcribe-clip-1',
  );
  const localRuntimeDeepLinkPreservesIntent =
    whisperDeepLink.runtimeId === 'whisper' &&
    whisperDeepLink.entryPoint === 'runtime-whisper' &&
    whisperDeepLink.pendingTaskIntent === 'transcribe-clip-1' &&
    typeof whisperDeepLink.actionableReason === 'string';
  if (!localRuntimeDeepLinkPreservesIntent) {
    violations.push('local-runtime-deep-link-dropped-intent');
  }

  const tracker = new LocalRuntimeJobTracker();
  let notifications = 0;
  const unsub = tracker.subscribe(() => {
    notifications += 1;
  });
  tracker.registerJob({
    jobId: 'local-job-whisper-1',
    runtimeId: 'whisper',
    originPanel: 'create-captions',
  });
  const activeBeforeCancel = tracker.listActive().length;
  const cancelOutcome = await tracker.cancelJob('local-job-whisper-1', {
    async cancelJob(runtimeId, jobId) {
      return { jobId, runtimeId, cancelled: true, status: 'cancelled' };
    },
  });
  const activeAfterCancel = tracker.listActive().length;
  const finalJobState = tracker.getJob('local-job-whisper-1');
  unsub();
  const localRuntimeJobCancelledIsolated =
    activeBeforeCancel === 1 &&
    cancelOutcome.cancelled === true &&
    cancelOutcome.status === 'cancelled' &&
    activeAfterCancel === 0 &&
    finalJobState?.status === 'cancelled' &&
    notifications >= 3;
  if (!localRuntimeJobCancelledIsolated) {
    violations.push('local-runtime-job-cancel-failed');
  }

  return Object.freeze({
    passed: violations.length === 0,
    legacyRoutesResolvedCount: routeChecks.length,
    allLegacyRoutesValid,
    draftCancelDiscardsWithoutResettingSiblings,
    draftStripsSecretFields,
    draftSavePersistsAcrossReopen,
    slotComposerEffortParityVerified,
    safetyBudgetClampedAndIsolated,
    paFrFkHoldSlotsStrictlyDisabled,
    localRuntimeCatalogCount: LOCAL_RUNTIME_CATALOG.length,
    localRuntimeUnavailableTruthful,
    localRuntimeDeepLinkPreservesIntent,
    localRuntimeJobCancelledIsolated,
    violations: Object.freeze(violations),
  });
}

/**
 * Executes the complete C127 packaged in-renderer qualification matrix for
 * `7B.1-02/03/04`, `7A-03/11`, `7B.2-01/04/06/07`, `7C-01/02/04`, and `7D-01..07`
 * (keeping `7D-08` and `PA-FR`/`PA-FK` strictly HELD).
 */
export async function runShellExportQualificationMatrix(): Promise<C127ShellExportQualificationReport> {
  const export7b1 = runExport7b1Qualification();
  const shell7a03And7b2 = runShell7a7b2Qualification();
  const settings7c = await runSettings7cQualification();

  const releaseViolations: string[] = [];
  const paFrFkHoldEnforced = settings7c.paFrFkHoldSlotsStrictlyDisabled;
  const zeroSilentSpendEnforced =
    settings7c.safetyBudgetClampedAndIsolated && settings7c.paFrFkHoldSlotsStrictlyDisabled;
  const ownerReview0af4b1cbPreserved =
    shell7a03And7b2.copyAuditZeroRetiredExplainers && shell7a03And7b2.headerIdleZeroBadges;

  if (!paFrFkHoldEnforced) releaseViolations.push('pa-fr-fk-hold-not-enforced');
  if (!zeroSilentSpendEnforced) releaseViolations.push('zero-silent-spend-not-enforced');
  if (!ownerReview0af4b1cbPreserved) releaseViolations.push('owner-review-0af4b1cb-not-preserved');

  const qualifiedSectionsCount = [
    export7b1.passed,
    shell7a03And7b2.passed,
    settings7c.passed,
  ].filter(Boolean).length;

  const release7d: C127Release7dQualificationResult = Object.freeze({
    passed: releaseViolations.length === 0 && qualifiedSectionsCount === 3,
    publicationGate7d08Held: true,
    paFrFkHoldEnforced,
    zeroSilentSpendEnforced,
    ownerReview0af4b1cbPreserved,
    qualifiedSectionsCount,
    violations: Object.freeze(releaseViolations),
  });

  return Object.freeze({
    version: 'c127-shell-export-v1',
    allPassed: export7b1.passed && shell7a03And7b2.passed && settings7c.passed && release7d.passed,
    export7b1,
    shell7a03And7b2,
    settings7c,
    release7d,
  });
}
