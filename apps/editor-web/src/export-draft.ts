import {
  exportFrameCount,
  exportFrameRate,
  validateH264ExportDimensions,
} from '@joy-media/job-protocol';
import type { ExportPresetId, Rational } from '@joy-media/project-schema';
import { createSha256 } from '@joy-media/workflow-engine';
import { canvasShapeLabel } from './canvas-format.js';
import { exportProjectFilenameStem } from './export-filename.js';
import type { ExportRetryManifest, ProjectExportProcessEntry } from './export-history.js';
import {
  exportAudioNormalization,
  exportRequestedFrameRate,
  exportVideoCodec,
} from './export-job-request.js';
import {
  isExportPresetId,
  reconcileExportPresetOnLoad,
  resolveExportSettings,
  type CanvasSize,
  type ExportAudioSettings,
} from './export-presets.js';
import type { StudioMarkedRange } from './studio-marked-export.js';

/**
 * Qualified delivery targets. JPEG, alternate LUFS targets, and quality tiers
 * remain excluded until implemented end-to-end across UI, worker, encoder, and verifier.
 */
export type ExportTargetKind = 'mp4' | 'still-png';
export type ExportDeliveryCodec = 'h264' | 'hevc' | 'vp9';
export type ExportDeliveryFrameRateChoice = 'preset' | 'project' | 'ntsc';
/** Exclusive export range modes (replacing independent overlapping checkboxes). */
export type ExportRangeMode = 'full' | 'in-out' | 'selected';
/** Qualified audio loudness normalization policy (`-23 LUFS` EBU R128 only). */
export type ExportAudioNormalizationPolicy = 'off' | 'ebu-r128';

export interface ExportCodecCapabilities {
  readonly codecVerifierAvailable: Readonly<Record<'hevc' | 'vp9', boolean>>;
}

export interface ExportMonitorGuideInfo {
  readonly aspectLabel: string;
  readonly aspectRatio?: number;
  readonly safeTitle?: boolean;
}

/**
 * Read-only project and stage context provided to the export draft.
 * Editing, validating, approving, cancelling, or failing an export draft NEVER mutates
 * this stage geometry, sequence FPS, monitor guide, default preset, or document history.
 */
export interface ExportStageContext {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly rootCompositionId: string;
  readonly projectRevision: string;
  readonly historyCursorSequence: number;
  /** Authoritative sequence canvas dimensions (never reframed by export draft edits). */
  readonly canvas: CanvasSize;
  /** Authoritative sequence rational frame rate (distinct from delivery FPS). */
  readonly sequenceFrameRate: Rational;
  /** Optional Monitor guide overlay (read-only visual guide; never alters delivery geometry). */
  readonly monitorGuide?: ExportMonitorGuideInfo;
  /** Full timeline duration in microseconds. */
  readonly sequenceDurationUs: number;
  /** Stored project default preset (read-only baseline). */
  readonly defaultPresetId?: ExportPresetId;
  /** Current Monitor In/Out marks for the active project/root. */
  readonly markedRange?: StudioMarkedRange;
  /** Canonical selected root clip ranges snapshot (from `selectedRootExportRanges`). */
  readonly selectedRanges?: readonly StudioMarkedRange[];
  /** Current playhead timestamp in microseconds for Still PNG capture. */
  readonly playheadTimeUs: number;
}

/** Persisted/session delivery defaults (separate from an uncommitted open draft). */
export interface ExportDeliveryDefaults {
  readonly targetKind: ExportTargetKind;
  readonly presetId?: ExportPresetId;
  readonly videoCodec: ExportDeliveryCodec;
  readonly frameRateChoice: ExportDeliveryFrameRateChoice;
  readonly rangeMode: ExportRangeMode;
  readonly audioNormalization: ExportAudioNormalizationPolicy;
}

export const DEFAULT_EXPORT_DELIVERY_DEFAULTS: ExportDeliveryDefaults = Object.freeze({
  targetKind: 'mp4',
  videoCodec: 'h264',
  frameRateChoice: 'preset',
  rangeMode: 'full',
  audioNormalization: 'off',
});

/** Read-only separation of sequence FPS, monitor guide, and canvas aspect captured with a draft. */
export interface ExportStageSummary {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly canvasAspectLabel: string;
  readonly sequenceFrameRate: Rational;
  readonly sequenceFps: number;
  readonly monitorGuideLabel: string | undefined;
}

/**
 * One independent typed delivery draft.
 * Lives outside document/timeline state so editing or cancelling never triggers a
 * document command, history entry, canvas reframe, or default mutation.
 */
export interface ExportDraft {
  readonly draftId: string;
  readonly projectId: string;
  readonly rootCompositionId: string;
  readonly openedAtRevision: string;
  readonly openedAtHistoryCursor: number;
  readonly targetKind: ExportTargetKind;
  readonly presetId: ExportPresetId;
  readonly videoCodec: ExportDeliveryCodec;
  readonly frameRateChoice: ExportDeliveryFrameRateChoice;
  readonly rangeMode: ExportRangeMode;
  readonly audioNormalization: ExportAudioNormalizationPolicy;
  readonly filenameStem: string;
  readonly stageSummary: ExportStageSummary;
  readonly dirty: boolean;
  readonly lastError?: string;
}

export type ExportDraftPatch = Partial<
  Pick<
    ExportDraft,
    | 'targetKind'
    | 'presetId'
    | 'videoCodec'
    | 'frameRateChoice'
    | 'rangeMode'
    | 'audioNormalization'
    | 'filenameStem'
  >
>;

/** Explicit readout contrasting sequence FPS, delivery FPS, monitor guide, and canvas aspect. */
export interface ExportDraftTimingAndGeometryView {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly canvasAspectLabel: string;
  readonly sequenceFrameRate: Rational;
  readonly sequenceFps: number;
  readonly deliveryFrameRateChoice: ExportDeliveryFrameRateChoice;
  readonly deliveryFrameRateRational: Rational | undefined;
  readonly deliveryFps: number;
  readonly deliveryOverridesSequenceFps: boolean;
  readonly monitorGuideLabel: string | undefined;
}

export type ExportDraftValidationFailureCode =
  | 'invalid-dimensions'
  | 'unavailable-codec'
  | 'invalid-frame-rate'
  | 'invalid-sequence-duration'
  | 'missing-in-out-range'
  | 'invalid-in-out-range'
  | 'missing-selected-ranges'
  | 'invalid-selected-ranges'
  | 'invalid-playhead'
  | 'empty-filename';

export type ExportDraftValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: ExportDraftValidationFailureCode;
      readonly reason: string;
    };

/**
 * Immutable, deeply frozen delivery approval produced when the user submits a valid draft.
 * Retry ALWAYS executes from this frozen approval/manifest and fingerprint even after
 * visible dialog settings or delivery defaults later change.
 */
export interface FrozenExportApproval {
  readonly approvalId: string;
  readonly fingerprint: string;
  readonly targetKind: ExportTargetKind;
  readonly projectId: string;
  readonly rootCompositionId: string;
  readonly projectRevision: string;
  readonly historyCursorSequence: number;
  readonly presetId: ExportPresetId;
  readonly filename: string;
  readonly filenameStem: string;
  readonly canvas: CanvasSize;
  readonly sequenceFrameRate: Rational;
  readonly monitorGuideLabel: string | undefined;
  readonly rangeMode: ExportRangeMode;
  readonly ranges: readonly StudioMarkedRange[] | undefined;
  readonly playheadTimeUs: number | undefined;
  readonly manifest: ExportRetryManifest;
  readonly videoBitrate: number;
  readonly audio: ExportAudioSettings;
  readonly frameCount: number;
  readonly approvedAt: string;
}

export type ExportDraftApprovalResult =
  | { readonly ok: true; readonly approval: FrozenExportApproval }
  | {
      readonly ok: false;
      readonly code: ExportDraftValidationFailureCode;
      readonly reason: string;
      readonly preservedDraft: ExportDraft;
    };

export type FrozenExportRetryResult =
  | {
      readonly ok: true;
      readonly retry: {
        readonly fingerprint: string;
        readonly projectId: string;
        readonly presetId: ExportPresetId;
        readonly filename: string;
        readonly manifest: ExportRetryManifest;
        readonly videoBitrate: number;
        readonly audio: ExportAudioSettings;
        readonly frameCount: number;
        readonly sourceRangeInput: StudioMarkedRange | undefined;
        readonly videoCodec: ExportDeliveryCodec;
        readonly audioNormalization: ExportAudioNormalizationPolicy;
      };
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/** Stateful boundary controller separating open draft, committed defaults, and frozen approvals. */
export interface ExportDraftSessionState {
  readonly committedDefaults: ExportDeliveryDefaults;
  readonly activeDraft: ExportDraft | undefined;
  readonly frozenApprovals: readonly FrozenExportApproval[];
}

function sha256String(text: string): string {
  const hasher = createSha256();
  hasher.update(new TextEncoder().encode(text));
  return hasher.hexDigest();
}

function freezeRational(rate: Rational): Rational {
  return Object.freeze({ num: rate.num, den: rate.den });
}

function freezeRange(range: StudioMarkedRange): StudioMarkedRange {
  return Object.freeze({ startUs: range.startUs, endUs: range.endUs });
}

function isValidRange(range: StudioMarkedRange | undefined): range is StudioMarkedRange {
  return (
    range !== undefined &&
    Number.isSafeInteger(range.startUs) &&
    Number.isSafeInteger(range.endUs) &&
    range.startUs >= 0 &&
    range.endUs > range.startUs
  );
}

function defaultFilenameStem(stage: ExportStageContext): string {
  return exportProjectFilenameStem(stage.projectTitle) ?? 'joy-export';
}

function stageSummaryFromContext(stage: ExportStageContext): ExportStageSummary {
  const sequenceFrameRate = freezeRational(stage.sequenceFrameRate);
  return Object.freeze({
    canvasWidth: stage.canvas.width,
    canvasHeight: stage.canvas.height,
    canvasAspectLabel: canvasShapeLabel(stage.canvas.width, stage.canvas.height),
    sequenceFrameRate,
    sequenceFps: sequenceFrameRate.num / sequenceFrameRate.den,
    monitorGuideLabel: stage.monitorGuide?.aspectLabel,
  });
}

/**
 * Opens an independent delivery draft from read-only stage context and delivery defaults.
 * Never mutates the stage context, canvas geometry, sequence FPS, or defaults.
 */
export function createExportDraft(
  stage: ExportStageContext,
  defaults: ExportDeliveryDefaults = DEFAULT_EXPORT_DELIVERY_DEFAULTS,
  options?: { readonly draftId?: string },
): ExportDraft {
  const resolvedPreset =
    defaults.presetId !== undefined && isExportPresetId(defaults.presetId)
      ? defaults.presetId
      : reconcileExportPresetOnLoad(stage.defaultPresetId, stage.canvas).presetId;
  const draftId =
    options?.draftId ??
    (typeof crypto?.randomUUID === 'function'
      ? `export-draft-${crypto.randomUUID()}`
      : `export-draft-${Date.now().toString(36)}`);
  return Object.freeze({
    draftId,
    projectId: stage.projectId,
    rootCompositionId: stage.rootCompositionId,
    openedAtRevision: stage.projectRevision,
    openedAtHistoryCursor: stage.historyCursorSequence,
    targetKind: defaults.targetKind,
    presetId: resolvedPreset,
    videoCodec: defaults.videoCodec,
    frameRateChoice: defaults.frameRateChoice,
    rangeMode: defaults.rangeMode,
    audioNormalization: defaults.audioNormalization,
    filenameStem: defaultFilenameStem(stage),
    stageSummary: stageSummaryFromContext(stage),
    dirty: false,
  });
}

/**
 * Applies a pure draft edit without touching project geometry, sequence FPS,
 * persisted defaults, or document undo history.
 */
export function updateExportDraft(draft: ExportDraft, patch: ExportDraftPatch): ExportDraft {
  const { lastError: _clearedError, ...rest } = draft;
  const next: ExportDraft = {
    ...rest,
    ...(patch.targetKind === undefined ? {} : { targetKind: patch.targetKind }),
    ...(patch.presetId === undefined ? {} : { presetId: patch.presetId }),
    ...(patch.videoCodec === undefined ? {} : { videoCodec: patch.videoCodec }),
    ...(patch.frameRateChoice === undefined ? {} : { frameRateChoice: patch.frameRateChoice }),
    ...(patch.rangeMode === undefined ? {} : { rangeMode: patch.rangeMode }),
    ...(patch.audioNormalization === undefined
      ? {}
      : { audioNormalization: patch.audioNormalization }),
    ...(patch.filenameStem === undefined ? {} : { filenameStem: patch.filenameStem }),
    dirty: true,
  };
  return Object.freeze(next);
}

/**
 * Returns the separated view of sequence FPS, delivery FPS, monitor guide, and canvas aspect.
 * Changing delivery FPS or preset in the draft NEVER mutates sequence FPS, canvas geometry,
 * or monitor guide.
 */
export function describeExportDraftTimingAndGeometry(
  draft: ExportDraft,
  stage: ExportStageContext,
): ExportDraftTimingAndGeometryView {
  const settings = resolveExportSettings(draft.presetId, stage.canvas);
  const sequenceFrameRate = freezeRational(stage.sequenceFrameRate);
  const sequenceFps = sequenceFrameRate.num / sequenceFrameRate.den;
  let deliveryFrameRateRational: Rational | undefined;
  let deliveryFps = settings.frameRate;
  try {
    deliveryFrameRateRational = exportRequestedFrameRate(
      draft.frameRateChoice,
      stage.sequenceFrameRate,
    );
    if (deliveryFrameRateRational !== undefined) {
      deliveryFps = deliveryFrameRateRational.num / deliveryFrameRateRational.den;
    }
  } catch {
    deliveryFrameRateRational = undefined;
  }
  return Object.freeze({
    canvasWidth: stage.canvas.width,
    canvasHeight: stage.canvas.height,
    canvasAspectLabel: canvasShapeLabel(stage.canvas.width, stage.canvas.height),
    sequenceFrameRate,
    sequenceFps,
    deliveryFrameRateChoice: draft.frameRateChoice,
    deliveryFrameRateRational:
      deliveryFrameRateRational === undefined
        ? undefined
        : freezeRational(deliveryFrameRateRational),
    deliveryFps,
    deliveryOverridesSequenceFps: Math.abs(deliveryFps - sequenceFps) > 1e-6,
    monitorGuideLabel: stage.monitorGuide?.aspectLabel,
  });
}

/** Validates an export draft against stage authority and qualified codec capabilities. */
export function validateExportDraft(
  draft: ExportDraft,
  stage: ExportStageContext,
  capabilities: ExportCodecCapabilities,
): ExportDraftValidationResult {
  const sanitizedStem = exportProjectFilenameStem(draft.filenameStem);
  if (sanitizedStem === undefined) {
    return {
      ok: false,
      code: 'empty-filename',
      reason: 'Enter a valid output file name before exporting.',
    };
  }

  if (draft.targetKind === 'still-png') {
    if (!Number.isSafeInteger(stage.playheadTimeUs) || stage.playheadTimeUs < 0) {
      return {
        ok: false,
        code: 'invalid-playhead',
        reason: 'The current playhead frame is unavailable for PNG export.',
      };
    }
    return { ok: true };
  }

  const dimCheck = validateH264ExportDimensions(stage.canvas.width, stage.canvas.height);
  if (!dimCheck.ok) {
    return {
      ok: false,
      code: 'invalid-dimensions',
      reason: dimCheck.reason,
    };
  }

  if (
    draft.videoCodec !== 'h264' &&
    capabilities.codecVerifierAvailable[draft.videoCodec] !== true
  ) {
    return {
      ok: false,
      code: 'unavailable-codec',
      reason: `${draft.videoCodec.toUpperCase()} is unavailable or unverified on this device at ${stage.canvas.width}×${stage.canvas.height}.`,
    };
  }

  try {
    exportRequestedFrameRate(draft.frameRateChoice, stage.sequenceFrameRate);
  } catch (error) {
    return {
      ok: false,
      code: 'invalid-frame-rate',
      reason: error instanceof Error ? error.message : 'Delivery frame rate is unavailable.',
    };
  }

  if (!Number.isSafeInteger(stage.sequenceDurationUs) || stage.sequenceDurationUs <= 0) {
    return {
      ok: false,
      code: 'invalid-sequence-duration',
      reason: 'Add media to the timeline before exporting an MP4.',
    };
  }

  if (draft.rangeMode === 'in-out') {
    if (stage.markedRange === undefined) {
      return {
        ok: false,
        code: 'missing-in-out-range',
        reason: 'Set both Monitor In and Out marks before exporting the In/Out range.',
      };
    }
    if (!isValidRange(stage.markedRange) || stage.markedRange.endUs > stage.sequenceDurationUs) {
      return {
        ok: false,
        code: 'invalid-in-out-range',
        reason: 'The Monitor In/Out range is outside the active sequence duration.',
      };
    }
  }

  if (draft.rangeMode === 'selected') {
    const selected = stage.selectedRanges;
    if (selected === undefined || selected.length === 0) {
      return {
        ok: false,
        code: 'missing-selected-ranges',
        reason: 'Select one or more clips on the root timeline before exporting selected ranges.',
      };
    }
    if (selected.some((range) => !isValidRange(range) || range.endUs > stage.sequenceDurationUs)) {
      return {
        ok: false,
        code: 'invalid-selected-ranges',
        reason: 'Selected clip ranges are stale or invalid for the current timeline.',
      };
    }
  }

  return { ok: true };
}

/** Computes a deterministic SHA-256 fingerprint over the effective frozen export settings. */
export function computeExportApprovalFingerprint(input: {
  readonly projectId: string;
  readonly rootCompositionId: string;
  readonly projectRevision: string;
  readonly targetKind: ExportTargetKind;
  readonly presetId: ExportPresetId;
  readonly manifest: ExportRetryManifest;
  readonly videoBitrate: number;
  readonly audio: ExportAudioSettings;
  readonly rangeMode: ExportRangeMode;
  readonly ranges: readonly StudioMarkedRange[] | undefined;
  readonly playheadTimeUs: number | undefined;
}): string {
  const canonical = JSON.stringify({
    v: 1,
    projectId: input.projectId,
    rootCompositionId: input.rootCompositionId,
    projectRevision: input.projectRevision,
    targetKind: input.targetKind,
    presetId: input.presetId,
    width: input.manifest.width,
    height: input.manifest.height,
    durationUs: input.manifest.durationUs,
    frameRate: input.manifest.frameRate,
    frameRateRational: input.manifest.frameRateRational ?? null,
    videoCodec: input.manifest.videoCodec ?? 'h264',
    audioNormalization: input.manifest.audioNormalization ?? 'off',
    videoBitrate: input.videoBitrate,
    audio: input.audio,
    rangeMode: input.rangeMode,
    sourceRange: input.manifest.sourceRange ?? null,
    sourceRangeInput: input.manifest.sourceRangeInput ?? null,
    ranges: input.ranges ?? null,
    playheadTimeUs: input.playheadTimeUs ?? null,
  });
  return sha256String(canonical);
}

/**
 * Approves a draft and freezes every effective delivery setting and fingerprint for
 * execution and future retry. On validation failure, preserves the draft with `lastError`
 * and produces zero document/history mutations.
 */
export function approveExportDraft(
  draft: ExportDraft,
  stage: ExportStageContext,
  capabilities: ExportCodecCapabilities,
  options?: { readonly approvalId?: string; readonly approvedAt?: string },
): ExportDraftApprovalResult {
  const validation = validateExportDraft(draft, stage, capabilities);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code,
      reason: validation.reason,
      preservedDraft: recordExportDraftFailure(draft, validation.reason),
    };
  }

  const sanitizedStem = exportProjectFilenameStem(draft.filenameStem) ?? defaultFilenameStem(stage);
  const resolvedSettings = resolveExportSettings(draft.presetId, stage.canvas);
  const frameRateRational =
    draft.targetKind === 'mp4'
      ? exportRequestedFrameRate(draft.frameRateChoice, stage.sequenceFrameRate)
      : undefined;
  const effectiveFrameRate =
    frameRateRational === undefined
      ? resolvedSettings.frameRate
      : frameRateRational.num / frameRateRational.den;

  let sourceRange: StudioMarkedRange | undefined;
  let ranges: readonly StudioMarkedRange[] | undefined;
  let durationUs = Math.max(1, stage.sequenceDurationUs);
  if (draft.targetKind === 'mp4') {
    if (draft.rangeMode === 'in-out' && stage.markedRange !== undefined) {
      sourceRange = freezeRange(stage.markedRange);
      ranges = Object.freeze([sourceRange]);
      durationUs = sourceRange.endUs - sourceRange.startUs;
    } else if (draft.rangeMode === 'selected' && stage.selectedRanges !== undefined) {
      ranges = Object.freeze(stage.selectedRanges.map(freezeRange));
      sourceRange = ranges[0];
      durationUs = sourceRange === undefined ? durationUs : sourceRange.endUs - sourceRange.startUs;
    }
  }

  const normalizedAudio =
    draft.targetKind === 'mp4'
      ? exportAudioNormalization(draft.audioNormalization === 'ebu-r128')
      : undefined;
  const videoCodec = draft.targetKind === 'mp4' ? exportVideoCodec(draft.videoCodec) : undefined;

  const manifest: ExportRetryManifest = Object.freeze({
    width: resolvedSettings.width,
    height: resolvedSettings.height,
    durationUs,
    frameRate: effectiveFrameRate,
    ...(frameRateRational === undefined
      ? {}
      : { frameRateRational: freezeRational(frameRateRational) }),
    ...(sourceRange === undefined
      ? {}
      : { sourceRange, sourceRangeInput: freezeRange(sourceRange) }),
    ...(normalizedAudio === undefined ? {} : { audioNormalization: normalizedAudio }),
    ...(videoCodec === undefined ? {} : { videoCodec }),
  });

  const frameCount =
    draft.targetKind === 'still-png'
      ? 1
      : frameRateRational === undefined
        ? Math.max(1, Math.round((durationUs / 1_000_000) * effectiveFrameRate))
        : exportFrameCount(durationUs, frameRateRational);

  const playheadTimeUs = draft.targetKind === 'still-png' ? stage.playheadTimeUs : undefined;
  const audio = Object.freeze({ ...resolvedSettings.audio });
  const fingerprint = computeExportApprovalFingerprint({
    projectId: stage.projectId,
    rootCompositionId: stage.rootCompositionId,
    projectRevision: stage.projectRevision,
    targetKind: draft.targetKind,
    presetId: draft.presetId,
    manifest,
    videoBitrate: resolvedSettings.videoBitrate,
    audio,
    rangeMode: draft.rangeMode,
    ranges,
    playheadTimeUs,
  });

  const extension = draft.targetKind === 'still-png' ? 'png' : 'mp4';
  const approvalId =
    options?.approvalId ??
    (typeof crypto?.randomUUID === 'function'
      ? `export-approval-${crypto.randomUUID()}`
      : `export-approval-${Date.now().toString(36)}`);
  const approval: FrozenExportApproval = Object.freeze({
    approvalId,
    fingerprint,
    targetKind: draft.targetKind,
    projectId: stage.projectId,
    rootCompositionId: stage.rootCompositionId,
    projectRevision: stage.projectRevision,
    historyCursorSequence: stage.historyCursorSequence,
    presetId: draft.presetId,
    filename: `${sanitizedStem}.${extension}`,
    filenameStem: sanitizedStem,
    canvas: Object.freeze({ width: stage.canvas.width, height: stage.canvas.height }),
    sequenceFrameRate: freezeRational(stage.sequenceFrameRate),
    monitorGuideLabel: stage.monitorGuide?.aspectLabel,
    rangeMode: draft.rangeMode,
    ranges,
    playheadTimeUs,
    manifest,
    videoBitrate: resolvedSettings.videoBitrate,
    audio,
    frameCount,
    approvedAt: options?.approvedAt ?? new Date().toISOString(),
  });

  return { ok: true, approval };
}

/**
 * Resolves a retry strictly from the frozen approval or persisted history entry,
 * completely ignoring any later edits to visible UI/draft settings.
 */
export function resolveFrozenExportRetry(
  source: FrozenExportApproval | ProjectExportProcessEntry,
  _currentVisibleDraft?: ExportDraft,
): FrozenExportRetryResult {
  if (!isExportPresetId(source.presetId)) {
    return {
      ok: false,
      reason: 'Export retry failed: the saved preset is no longer supported.',
    };
  }
  const manifest = source.manifest;
  if (manifest.sourceRange !== undefined && manifest.sourceRangeInput === undefined) {
    return {
      ok: false,
      reason: 'This older range export cannot be safely retried. Start a new export.',
    };
  }
  const canvas: CanvasSize = { width: manifest.width, height: manifest.height };
  const resolvedSettings = resolveExportSettings(source.presetId, canvas);
  let frameRateRational: Rational | undefined;
  try {
    frameRateRational =
      manifest.frameRateRational === undefined
        ? undefined
        : freezeRational(exportFrameRate(manifest.frameRateRational, manifest.frameRate));
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'Frozen retry frame rate is invalid.',
    };
  }
  const frameRate =
    frameRateRational === undefined
      ? manifest.frameRate
      : frameRateRational.num / frameRateRational.den;
  const audioNormalization =
    exportAudioNormalization(false, manifest) === 'ebu-r128' ? 'ebu-r128' : 'off';
  const codec = exportVideoCodec('h264', manifest) ?? 'h264';
  const sourceRangeInput =
    manifest.sourceRangeInput === undefined
      ? manifest.sourceRange === undefined
        ? undefined
        : freezeRange(manifest.sourceRange)
      : freezeRange(manifest.sourceRangeInput);

  const frozenManifest: ExportRetryManifest = Object.freeze({
    width: manifest.width,
    height: manifest.height,
    durationUs: manifest.durationUs,
    frameRate,
    ...(frameRateRational === undefined ? {} : { frameRateRational }),
    ...(manifest.sourceRange === undefined
      ? {}
      : { sourceRange: freezeRange(manifest.sourceRange) }),
    ...(sourceRangeInput === undefined ? {} : { sourceRangeInput }),
    ...(manifest.audioNormalization === undefined
      ? {}
      : { audioNormalization: manifest.audioNormalization }),
    ...(manifest.videoCodec === undefined ? {} : { videoCodec: manifest.videoCodec }),
  });

  const frameCount =
    frameRateRational === undefined
      ? Math.max(1, Math.round((manifest.durationUs / 1_000_000) * frameRate))
      : exportFrameCount(manifest.durationUs, frameRateRational);

  return {
    ok: true,
    retry: Object.freeze({
      fingerprint: source.fingerprint,
      projectId: source.projectId,
      presetId: source.presetId,
      filename: source.filename,
      manifest: frozenManifest,
      videoBitrate: resolvedSettings.videoBitrate,
      audio: Object.freeze({ ...resolvedSettings.audio }),
      frameCount,
      sourceRangeInput,
      videoCodec: codec,
      audioNormalization,
    }),
  };
}

/** Preserves the user's edited draft intact with an error banner after a failed submission. */
export function recordExportDraftFailure(draft: ExportDraft, errorMessage: string): ExportDraft {
  return Object.freeze({
    ...draft,
    lastError: errorMessage,
  });
}

/** Creates an isolated delivery-draft session state controller (pure state transitions). */
export function createExportDraftSession(
  initialDefaults: ExportDeliveryDefaults = DEFAULT_EXPORT_DELIVERY_DEFAULTS,
): ExportDraftSessionState {
  return Object.freeze({
    committedDefaults: Object.freeze({ ...initialDefaults }),
    activeDraft: undefined,
    frozenApprovals: Object.freeze([]),
  });
}

export function openExportDraftSession(
  state: ExportDraftSessionState,
  stage: ExportStageContext,
  options?: { readonly draftId?: string },
): ExportDraftSessionState {
  return Object.freeze({
    ...state,
    activeDraft: createExportDraft(stage, state.committedDefaults, options),
  });
}

export function editExportDraftSession(
  state: ExportDraftSessionState,
  patch: ExportDraftPatch,
): ExportDraftSessionState {
  if (state.activeDraft === undefined) return state;
  return Object.freeze({
    ...state,
    activeDraft: updateExportDraft(state.activeDraft, patch),
  });
}

/**
 * Cancels the active draft cleanly: discards uncommitted edits, preserves untouched
 * committed defaults and prior frozen approvals, and causes zero document edits.
 */
export function cancelExportDraftSession(state: ExportDraftSessionState): ExportDraftSessionState {
  return Object.freeze({
    ...state,
    activeDraft: undefined,
  });
}

/**
 * Submits the active draft.
 * - On validation or downstream submission failure: preserves the edited draft with `lastError`
 *   and leaves committed defaults and document history completely untouched.
 * - On approval: freezes the approval snapshot and records it in `frozenApprovals` without
 *   altering sequence geometry or project defaults.
 */
export function submitExportDraftSession(
  state: ExportDraftSessionState,
  stage: ExportStageContext,
  capabilities: ExportCodecCapabilities,
  options?: {
    readonly approvalId?: string;
    readonly approvedAt?: string;
    /** Optional downstream submission check (e.g., save-path error or encoder start failure). */
    readonly submit?: (
      approval: FrozenExportApproval,
    ) => { readonly ok: true } | { readonly ok: false; readonly error: string };
  },
): {
  readonly state: ExportDraftSessionState;
  readonly result:
    | { readonly ok: true; readonly approval: FrozenExportApproval }
    | { readonly ok: false; readonly reason: string };
} {
  if (state.activeDraft === undefined) {
    return {
      state,
      result: { ok: false, reason: 'No active export draft is open.' },
    };
  }
  const approved = approveExportDraft(state.activeDraft, stage, capabilities, options);
  if (!approved.ok) {
    return {
      state: Object.freeze({
        ...state,
        activeDraft: approved.preservedDraft,
      }),
      result: { ok: false, reason: approved.reason },
    };
  }
  if (options?.submit !== undefined) {
    const submission = options.submit(approved.approval);
    if (!submission.ok) {
      return {
        state: Object.freeze({
          ...state,
          activeDraft: recordExportDraftFailure(state.activeDraft, submission.error),
        }),
        result: { ok: false, reason: submission.error },
      };
    }
  }
  return {
    state: Object.freeze({
      ...state,
      activeDraft: undefined,
      frozenApprovals: Object.freeze([approved.approval, ...state.frozenApprovals]),
    }),
    result: { ok: true, approval: approved.approval },
  };
}

/** Deterministic output naming for single MP4, Still PNG, and multi-range batch exports (7B.1-04). */
export function formatDeterministicExportFilename(
  approval: Pick<FrozenExportApproval, 'filenameStem' | 'targetKind'>,
  options?: { readonly batchIndex?: number | undefined; readonly batchTotal?: number | undefined },
): string {
  const ext = approval.targetKind === 'still-png' ? 'png' : 'mp4';
  const stem = exportProjectFilenameStem(approval.filenameStem) ?? 'joy-export';
  const total = options?.batchTotal ?? 1;
  const index = options?.batchIndex ?? 0;
  if (total > 1 && Number.isSafeInteger(index) && index >= 0) {
    const padWidth = Math.max(2, String(total).length);
    const part = String(index + 1).padStart(padWidth, '0');
    return `${stem}-part-${part}.${ext}`;
  }
  return `${stem}.${ext}`;
}

export type ExportDeliveryOutcomeStatus =
  'completed' | 'picker-cancelled' | 'aborted' | 'worker-failed';

export interface ExportDeliveryOutcome {
  readonly status: ExportDeliveryOutcomeStatus;
  readonly targetKind: ExportTargetKind;
  readonly fingerprint: string;
  readonly filename: string;
  readonly wroteOutput: boolean;
  readonly duplicateArtifact: false;
  readonly originalsUntouched: true;
  readonly retryable: boolean;
  readonly preservesDraft: boolean;
  readonly reason?: string | undefined;
}

/**
 * Classifies picker cancellation, abort, worker failure, and completed export
 * into truthful, deduplicated terminal states without unintended writes (7B.1-04).
 */
export function resolveExportDeliveryOutcome(
  approval: FrozenExportApproval,
  event:
    | { readonly kind: 'completed'; readonly filename?: string | undefined }
    | { readonly kind: 'picker-cancelled' }
    | { readonly kind: 'aborted'; readonly reason?: string | undefined }
    | { readonly kind: 'worker-failed'; readonly reason: string },
): ExportDeliveryOutcome {
  const filename =
    event.kind === 'completed' && event.filename !== undefined ? event.filename : approval.filename;
  if (event.kind === 'completed') {
    return Object.freeze({
      status: 'completed',
      targetKind: approval.targetKind,
      fingerprint: approval.fingerprint,
      filename,
      wroteOutput: true,
      duplicateArtifact: false,
      originalsUntouched: true,
      retryable: false,
      preservesDraft: false,
    });
  }
  if (event.kind === 'picker-cancelled') {
    return Object.freeze({
      status: 'picker-cancelled',
      targetKind: approval.targetKind,
      fingerprint: approval.fingerprint,
      filename,
      wroteOutput: false,
      duplicateArtifact: false,
      originalsUntouched: true,
      retryable: false,
      preservesDraft: true,
      reason: 'Save dialog cancelled; no file was written.',
    });
  }
  if (event.kind === 'aborted') {
    return Object.freeze({
      status: 'aborted',
      targetKind: approval.targetKind,
      fingerprint: approval.fingerprint,
      filename,
      wroteOutput: false,
      duplicateArtifact: false,
      originalsUntouched: true,
      retryable: true,
      preservesDraft: true,
      reason: event.reason ?? 'Export cancelled before publishing output.',
    });
  }
  return Object.freeze({
    status: 'worker-failed',
    targetKind: approval.targetKind,
    fingerprint: approval.fingerprint,
    filename,
    wroteOutput: false,
    duplicateArtifact: false,
    originalsUntouched: true,
    retryable: true,
    preservesDraft: true,
    reason: event.reason,
  });
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Verify decoded PNG signature and authored IHDR dimensions (7B.1-04). */
export async function verifyDecodedStillPngArtifact(
  blob: Blob,
  expected?: { readonly width: number; readonly height: number },
): Promise<
  | { readonly ok: true; readonly width: number; readonly height: number; readonly bytes: number }
  | { readonly ok: false; readonly reason: string }
> {
  if (blob.type !== 'image/png' || blob.size < 24) {
    return { ok: false, reason: 'PNG artifact is empty or has an invalid MIME type.' };
  }
  const header = new Uint8Array(await blob.slice(0, 24).arrayBuffer());
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (header[i] !== PNG_SIGNATURE[i]) {
      return { ok: false, reason: 'PNG artifact failed magic signature verification.' };
    }
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  // Bytes 12..15 = 'IHDR', bytes 16..19 = width (BE), bytes 20..23 = height (BE).
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0) {
    return { ok: false, reason: 'PNG IHDR reported non-positive dimensions.' };
  }
  if (expected && (width !== expected.width || height !== expected.height)) {
    return {
      ok: false,
      reason: `PNG dimensions ${width}×${height} do not match authored frame ${expected.width}×${expected.height}.`,
    };
  }
  return { ok: true, width, height, bytes: blob.size };
}
