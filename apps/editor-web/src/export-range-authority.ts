import {
  rational,
  type ExportPresetId,
  type JoyProjectV1,
  type Rational,
  type SpikeProject,
} from '@joy-media/project-schema';
import { createSha256 } from '@joy-media/workflow-engine';
import { exportProjectFilenameStem } from './export-filename.js';
import { planHeadlessFrames } from './export-frame-range.js';
import { planStudioMarkedExport, type StudioMarkedRange } from './studio-marked-export.js';
import { selectedRootExportRanges } from './studio-selection-export.js';
import type {
  ExportAudioNormalizationPolicy,
  ExportDeliveryCodec,
  ExportRangeMode,
} from './export-draft.js';

export interface ExportTimelineLocation {
  readonly compositionId: string;
  readonly instancePath: readonly string[];
}

export interface ExportMarksAuthority {
  readonly projectId: string;
  readonly rootCompositionId: string;
  readonly inUs: number | undefined;
  readonly outUs: number | undefined;
}

/**
 * Canonical read-only authority snapshot used to resolve Full, In/Out, and Selected
 * export ranges without mutating timeline selection, marks, or project documents.
 */
export interface ExportTimelineRangeAuthority {
  readonly projectId: string;
  readonly projectRevision: string;
  readonly historyCursorSequence: number;
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly activeLocation: ExportTimelineLocation;
  readonly selectedClipIds: readonly string[];
  readonly fullDurationUs: number;
  readonly marks?: ExportMarksAuthority;
}

export interface PlannedExportRangeItem {
  readonly index: number;
  readonly total: number;
  readonly filename: string;
  readonly filenameStem: string;
  /** Exact user-authored range bounds before frame snapping (retained for safe retry). */
  readonly sourceRangeInput: StudioMarkedRange | undefined;
  /** Snapped half-open output range bounds matching decoded frame timestamps. */
  readonly sourceRange: StudioMarkedRange | undefined;
  readonly firstFrame: number;
  readonly frameCount: number;
  readonly durationUs: number;
  readonly rate: Rational;
  /** True when the authored range end did not fall on an exact output frame boundary. */
  readonly hasPartialBoundary: boolean;
  /** Deterministic fingerprint scoped to project/revision/range/delivery settings. */
  readonly itemFingerprint: string;
}

export interface ResolvedExclusiveExportRangePlan {
  readonly ok: true;
  readonly mode: ExportRangeMode;
  readonly projectId: string;
  readonly rootCompositionId: string;
  readonly projectRevision: string;
  readonly historyCursorSequence: number;
  readonly selectedClipIds: readonly string[];
  readonly items: readonly PlannedExportRangeItem[];
}

export type ExportRangePlanFailureCode =
  | 'invalid-duration'
  | 'invalid-rate'
  | 'marks-owner-mismatch'
  | 'missing-in-out-marks'
  | 'invalid-in-out-range'
  | 'nested-selection-disallowed'
  | 'empty-selection'
  | 'invalid-selected-ranges'
  | 'range-has-no-frames';

export interface FailedExclusiveExportRangePlan {
  readonly ok: false;
  readonly mode: ExportRangeMode;
  readonly code: ExportRangePlanFailureCode;
  readonly reason: string;
}

export type ExclusiveExportRangePlanResult =
  ResolvedExclusiveExportRangePlan | FailedExclusiveExportRangePlan;

function sha256Text(value: string): string {
  const hasher = createSha256();
  hasher.update(new TextEncoder().encode(value));
  return hasher.hexDigest();
}

/**
 * Produces deterministic, Windows-safe filenames for single exports and multi-range
 * selected-root batches (`<stem>.mp4` for 1 item; `<stem>-part-01.mp4` .. `<stem>-part-NN.mp4`
 * for batches of 2+ ranges).
 */
export function deterministicExportBatchFilename(
  rawStem: string,
  index: number,
  total: number,
  extension: 'mp4' | 'png' = 'mp4',
): { readonly filename: string; readonly filenameStem: string } {
  const baseStem = exportProjectFilenameStem(rawStem) ?? 'joy-export';
  if (total <= 1) {
    return { filename: `${baseStem}.${extension}`, filenameStem: baseStem };
  }
  const padWidth = Math.max(2, String(total).length);
  const partNumber = String(index + 1).padStart(padWidth, '0');
  const partStem = `${baseStem}-part-${partNumber}`;
  return { filename: `${partStem}.${extension}`, filenameStem: partStem };
}

function freezeRange(range: StudioMarkedRange): StudioMarkedRange {
  return Object.freeze({ startUs: range.startUs, endUs: range.endUs });
}

function rangeHasPartialBoundary(authored: StudioMarkedRange, snapped: StudioMarkedRange): boolean {
  return authored.startUs !== snapped.startUs || authored.endUs !== snapped.endUs;
}

/**
 * Resolves exactly ONE exclusive range mode (`full`, `in-out`, or `selected`) against
 * canonical timeline and root-selection authority.
 *
 * Guarantees:
 * - Never mutates `authority.selectedClipIds`, `authority.marks`, `timeline`, or `visual`.
 * - Rejects stale/mismatched marks, nested-composition selections, empty/incompatible
 *   selections, and zero-frame ranges with a concise actionable reason.
 * - Preserves source identities, deterministic batch names, authored `sourceRangeInput`,
 *   snapped `sourceRange` (including partial boundary fidelity), and scoped item fingerprints.
 */
export function resolveExclusiveExportRangePlan(input: {
  readonly mode: ExportRangeMode;
  readonly authority: ExportTimelineRangeAuthority;
  readonly deliveryRate: Rational;
  readonly legacyFixedPreset: boolean;
  readonly filenameStem: string;
  readonly presetId: ExportPresetId;
  readonly videoCodec: ExportDeliveryCodec;
  readonly audioNormalization: ExportAudioNormalizationPolicy;
}): ExclusiveExportRangePlanResult {
  const {
    mode,
    authority,
    legacyFixedPreset,
    filenameStem,
    presetId,
    videoCodec,
    audioNormalization,
  } = input;
  const rootCompositionId = authority.timeline.rootCompositionId;

  let validRate: Rational;
  try {
    validRate = rational(input.deliveryRate.num, input.deliveryRate.den);
  } catch (error) {
    return {
      ok: false,
      mode,
      code: 'invalid-rate',
      reason: error instanceof Error ? error.message : 'Delivery frame rate is invalid.',
    };
  }

  if (!Number.isSafeInteger(authority.fullDurationUs) || authority.fullDurationUs <= 0) {
    return {
      ok: false,
      mode,
      code: 'invalid-duration',
      reason: 'Add media to the timeline before exporting.',
    };
  }

  const buildFingerprint = (
    index: number,
    total: number,
    firstFrame: number,
    frameCount: number,
    durationUs: number,
    sourceRangeInput: StudioMarkedRange | undefined,
    sourceRange: StudioMarkedRange | undefined,
    selectedClipIds: readonly string[],
  ): string =>
    sha256Text(
      JSON.stringify({
        v: 1,
        mode,
        projectId: authority.projectId,
        rootCompositionId,
        projectRevision: authority.projectRevision,
        historyCursorSequence: authority.historyCursorSequence,
        presetId,
        videoCodec,
        audioNormalization,
        deliveryRate: validRate,
        legacyFixedPreset,
        index,
        total,
        firstFrame,
        frameCount,
        durationUs,
        sourceRangeInput: sourceRangeInput ?? null,
        sourceRange: sourceRange ?? null,
        selectedClipIds,
      }),
    );

  if (mode === 'full') {
    let plan: ReturnType<typeof planHeadlessFrames>;
    try {
      plan = planHeadlessFrames(authority.fullDurationUs, validRate, undefined, legacyFixedPreset);
    } catch (error) {
      return {
        ok: false,
        mode,
        code: 'range-has-no-frames',
        reason: error instanceof Error ? error.message : 'Full timeline range cannot be exported.',
      };
    }
    const { filename, filenameStem: resolvedStem } = deterministicExportBatchFilename(
      filenameStem,
      0,
      1,
      'mp4',
    );
    const item: PlannedExportRangeItem = Object.freeze({
      index: 0,
      total: 1,
      filename,
      filenameStem: resolvedStem,
      sourceRangeInput: undefined,
      sourceRange: undefined,
      firstFrame: plan.firstFrame,
      frameCount: plan.frameCount,
      durationUs: plan.durationUs,
      rate: Object.freeze({ ...plan.rate }),
      hasPartialBoundary: false,
      itemFingerprint: buildFingerprint(
        0,
        1,
        plan.firstFrame,
        plan.frameCount,
        plan.durationUs,
        undefined,
        undefined,
        [],
      ),
    });
    return Object.freeze({
      ok: true,
      mode,
      projectId: authority.projectId,
      rootCompositionId,
      projectRevision: authority.projectRevision,
      historyCursorSequence: authority.historyCursorSequence,
      selectedClipIds: Object.freeze([]),
      items: Object.freeze([item]),
    });
  }

  if (mode === 'in-out') {
    const marks = authority.marks;
    if (
      marks === undefined ||
      marks.projectId !== authority.projectId ||
      marks.rootCompositionId !== rootCompositionId
    ) {
      return {
        ok: false,
        mode,
        code: 'marks-owner-mismatch',
        reason: 'Set Monitor In and Out marks for this project before exporting.',
      };
    }
    if (marks.inUs === undefined || marks.outUs === undefined) {
      return {
        ok: false,
        mode,
        code: 'missing-in-out-marks',
        reason: 'Set both Monitor In and Out marks before exporting the range.',
      };
    }
    if (
      !Number.isSafeInteger(marks.inUs) ||
      !Number.isSafeInteger(marks.outUs) ||
      marks.inUs < 0 ||
      marks.outUs <= marks.inUs ||
      marks.outUs > authority.fullDurationUs
    ) {
      return {
        ok: false,
        mode,
        code: 'invalid-in-out-range',
        reason: 'The Monitor In/Out range is invalid or outside the active timeline.',
      };
    }
    const authored = freezeRange({ startUs: marks.inUs, endUs: marks.outUs });
    let plan: ReturnType<typeof planStudioMarkedExport>;
    try {
      plan = planStudioMarkedExport(
        authority.fullDurationUs,
        validRate,
        authored,
        legacyFixedPreset,
      );
    } catch (error) {
      return {
        ok: false,
        mode,
        code: 'range-has-no-frames',
        reason: error instanceof Error ? error.message : 'The marked export range is unavailable.',
      };
    }
    const snapped = freezeRange(plan.sourceRange);
    const { filename, filenameStem: resolvedStem } = deterministicExportBatchFilename(
      filenameStem,
      0,
      1,
      'mp4',
    );
    const item: PlannedExportRangeItem = Object.freeze({
      index: 0,
      total: 1,
      filename,
      filenameStem: resolvedStem,
      sourceRangeInput: authored,
      sourceRange: snapped,
      firstFrame: plan.firstFrame,
      frameCount: plan.frameCount,
      durationUs: plan.durationUs,
      rate: Object.freeze({ ...plan.rate }),
      hasPartialBoundary: rangeHasPartialBoundary(authored, snapped),
      itemFingerprint: buildFingerprint(
        0,
        1,
        plan.firstFrame,
        plan.frameCount,
        plan.durationUs,
        authored,
        snapped,
        [],
      ),
    });
    return Object.freeze({
      ok: true,
      mode,
      projectId: authority.projectId,
      rootCompositionId,
      projectRevision: authority.projectRevision,
      historyCursorSequence: authority.historyCursorSequence,
      selectedClipIds: Object.freeze([]),
      items: Object.freeze([item]),
    });
  }

  // mode === 'selected': enforce canonical root timeline location & selection authority
  if (
    authority.activeLocation.compositionId !== rootCompositionId ||
    authority.activeLocation.instancePath.length !== 0
  ) {
    return {
      ok: false,
      mode,
      code: 'nested-selection-disallowed',
      reason: 'Select clips on the root timeline before exporting selected ranges.',
    };
  }
  if (authority.selectedClipIds.length === 0) {
    return {
      ok: false,
      mode,
      code: 'empty-selection',
      reason: 'Select one or more clips on the root timeline before exporting selected ranges.',
    };
  }

  let rawRanges: readonly StudioMarkedRange[];
  try {
    rawRanges = selectedRootExportRanges(
      authority.timeline,
      authority.visual,
      authority.selectedClipIds,
    );
  } catch (error) {
    return {
      ok: false,
      mode,
      code: 'invalid-selected-ranges',
      reason:
        error instanceof Error
          ? error.message
          : 'Selected clip ranges are invalid for the current root timeline.',
    };
  }

  const frozenSelectedIds = Object.freeze([...authority.selectedClipIds]);
  const plannedItems: PlannedExportRangeItem[] = [];
  for (let index = 0; index < rawRanges.length; index += 1) {
    const authored = freezeRange(rawRanges[index]!);
    if (authored.endUs > authority.fullDurationUs) {
      return {
        ok: false,
        mode,
        code: 'invalid-selected-ranges',
        reason: 'A selected clip range extends beyond the current timeline duration.',
      };
    }
    let plan: ReturnType<typeof planStudioMarkedExport>;
    try {
      plan = planStudioMarkedExport(
        authority.fullDurationUs,
        validRate,
        authored,
        legacyFixedPreset,
      );
    } catch (error) {
      return {
        ok: false,
        mode,
        code: 'range-has-no-frames',
        reason:
          error instanceof Error
            ? error.message
            : `Selected range ${index + 1} contains no exportable output frames.`,
      };
    }
    const snapped = freezeRange(plan.sourceRange);
    const { filename, filenameStem: resolvedStem } = deterministicExportBatchFilename(
      filenameStem,
      index,
      rawRanges.length,
      'mp4',
    );
    plannedItems.push(
      Object.freeze({
        index,
        total: rawRanges.length,
        filename,
        filenameStem: resolvedStem,
        sourceRangeInput: authored,
        sourceRange: snapped,
        firstFrame: plan.firstFrame,
        frameCount: plan.frameCount,
        durationUs: plan.durationUs,
        rate: Object.freeze({ ...plan.rate }),
        hasPartialBoundary: rangeHasPartialBoundary(authored, snapped),
        itemFingerprint: buildFingerprint(
          index,
          rawRanges.length,
          plan.firstFrame,
          plan.frameCount,
          plan.durationUs,
          authored,
          snapped,
          frozenSelectedIds,
        ),
      }),
    );
  }

  return Object.freeze({
    ok: true,
    mode,
    projectId: authority.projectId,
    rootCompositionId,
    projectRevision: authority.projectRevision,
    historyCursorSequence: authority.historyCursorSequence,
    selectedClipIds: frozenSelectedIds,
    items: Object.freeze(plannedItems),
  });
}

export interface DecodedExportBoundsObservation {
  readonly frameCount: number;
  readonly durationUs: number;
  readonly firstFramePtsUs?: number;
}

export type DecodedExportBoundsVerification =
  | {
      readonly ok: true;
      readonly matchedFrameCount: number;
      readonly expectedDurationUs: number;
      readonly observedDurationUs: number;
      readonly partialLastFrameVerified: boolean;
    }
  | {
      readonly ok: false;
      readonly code: 'frame-count-mismatch' | 'duration-out-of-bounds' | 'invalid-observation';
      readonly reason: string;
    };

/**
 * Verifies decoded export output bounds against an approved `PlannedExportRangeItem`,
 * including partial last-frame boundaries (7B.1-02).
 */
export function verifyDecodedExportRangeBounds(
  approved: PlannedExportRangeItem,
  decoded: DecodedExportBoundsObservation,
): DecodedExportBoundsVerification {
  if (
    !Number.isSafeInteger(decoded.frameCount) ||
    decoded.frameCount < 1 ||
    !Number.isFinite(decoded.durationUs) ||
    decoded.durationUs <= 0
  ) {
    return {
      ok: false,
      code: 'invalid-observation',
      reason: 'Decoded export observation must report positive frame count and duration.',
    };
  }
  if (decoded.frameCount !== approved.frameCount) {
    return {
      ok: false,
      code: 'frame-count-mismatch',
      reason: `Decoded frame count (${decoded.frameCount}) does not match approved range (${approved.frameCount}).`,
    };
  }
  const frameDurationUs = Math.ceil((1_000_000 * approved.rate.den) / approved.rate.num);
  // Allow container packet rounding strictly within 1 frame step; never accept silent truncation or runaway overrun.
  const toleranceUs = Math.max(1_000, frameDurationUs);
  if (Math.abs(decoded.durationUs - approved.durationUs) > toleranceUs) {
    return {
      ok: false,
      code: 'duration-out-of-bounds',
      reason: `Decoded duration (${decoded.durationUs}us) diverged from approved range (${approved.durationUs}us) by more than 1 frame.`,
    };
  }
  return {
    ok: true,
    matchedFrameCount: decoded.frameCount,
    expectedDurationUs: approved.durationUs,
    observedDurationUs: decoded.durationUs,
    partialLastFrameVerified: approved.hasPartialBoundary,
  };
}
