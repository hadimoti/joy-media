import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import {
  TRANSITION_EDIT_POLICY,
  assertTransitionArguments,
  compileTransitionEdit,
  isTransitionOperation,
  isTransitionOperationKind,
  parseTransitionOperation,
  readTransitionOperation,
  readTransitionKeyframes,
  savedTransitionCatalogData,
  transitionEditEligibility,
  type TransitionEditOperation,
} from './transition-edit.js';
import {
  LOOK_POLICY,
  compileNativeLook,
  isNativeLookKind,
  isNativeLookOperation,
  markNativeLookOverrides,
  parseNativeLookOperation,
  readNativeLookOperation,
  readNativeLooks,
  type NativeLookOperation,
} from './look-edit.js';
import { prepareNativeLookAudio, verifyNativeLookAudio } from './look-audio-native.js';
import {
  compileSpeedEdit,
  isSpeedEdit,
  isSpeedEditKind,
  prepareSpeedEdit,
  readSpeedEdit,
  type SpeedEditOperation,
} from './speed-curve-edit.js';
import type { LookAudioBakeInput } from '@joy-media/motion-core';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  appearanceColorBinding,
  appearanceEffectDescriptor,
  appearanceKeyTimes,
  assertAppearanceDocument,
  assertStaticColorProperties,
  colorPatchProperties,
  compileAppearanceKeyframe,
  isEffectValue,
  mergeColorGradePatch,
  readAppearanceAnimation,
  readAppearanceJson,
  readColorGradePatch,
  readEffectParameters,
  validateEffectParameter,
  type AppearanceKeyframeOperation,
  type ClipEffectParamOperation,
  type ColorGradePatch,
  type EffectParameters,
} from './appearance-edit.js';
import {
  assertColorLutReference,
  verifyAppearanceLutOperation,
  type OriginalResolver,
} from './appearance-lut.js';
import {
  compileScopedAppearance,
  isScopedAppearanceKind,
  isScopedAppearanceOperation,
  parseScopedAppearanceOperation,
  readObjectEffectStack,
  readScopedAppearanceOperation,
  resolveScopedAppearanceChannel,
  type ScopedAppearanceOperation,
} from './appearance-scoped-edit.js';
import {
  compileMediaReplacement,
  prepareMediaReplacement,
  readMediaReplacementOperation,
  verifyMediaReplacementOriginal,
  type MediaReplaceAssetOperation,
} from './media-replacement-edit.js';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import {
  applyGraphCommand,
  applyScenePlacementToBundle,
  applyTransaction,
  compileScenePlaceExisting,
  compileScenePlacePreset,
  GraphCommandError,
  ScenePlacementError,
  syncSceneClipsForTransaction,
} from '@joy-media/commands';
import {
  AudioMixEditError,
  compileAudioMixEdit,
  isAudioMixClipIdAmbiguous,
} from './audio-mix-edit.js';
import type { AudioMixOperation } from './audio-mix-edit.js';
import {
  compileTextContentEdit,
  compileTextStyleEdit,
  compileTextTemplateEdit,
  type JoyMcpOperation,
} from '@joy-media/agent-tools';
import type { JoyTimelineOperation } from '@joy-media/joy-agent-engine';
import { listBuiltinEffects } from '@joy-media/visual-effects';
import { isEditableSavedScene } from './scene-cmd.js';
import { compileExpression } from '@joy-media/expression-core';
import {
  applyCaptionProjectCommand,
  applyCaptionTemplateToClipStyle,
  JOY_CAPTION_TEMPLATES,
  mergeCaptionCueWithPrevious,
  setCaptionBurnInPreference,
  splitCaptionCue,
} from '@joy-media/captions-core';
import {
  applyPropertyAnimationCommand,
  assertVisualObjectOwnerLocks,
  visualObjectOwnerTracks,
  VisualObjectOwnerLockError,
  applyVisualObjectProjectCommand,
  readLegacyPropertyAnimation,
  writeLegacyPropertyAnimation,
  compileVisualTransformAnimationEdit,
  isVisualTransformAnimationAuthority,
  isVisualTransformAnimationProperty,
  resolveVisualTransformAnimation,
  VisualTransformAnimationError,
  visualTransformAnimationAuthoritiesEqual,
} from '@joy-media/property-system';
import type {
  VisualTransformAnimationAuthority,
  VisualTransformAnimationProperty,
} from '@joy-media/property-system';
import type { CommandEnvelope, SpikeCommand } from '@joy-media/commands';
import type {
  AnimationCurveV1,
  AssetRecordV1,
  BezierHandlesV1,
  ClipV1,
  ColorGradeV2,
  EffectInstanceV1,
  JsonValue,
  KeyframeV1,
  Track,
  TrackV1,
  PropertyBindingV2,
  TextFillV1,
  TextHighlightSpanV1,
  TextShadowV1,
  VisualObjectV1,
  WorkflowEdgeV2,
} from '@joy-media/project-schema';
import {
  hasMalformedMonitorVisualLayerOrder,
  hasOpaqueMonitorVisualLayerOrder,
  moveMonitorVisualLayer,
  monitorVisualLayerOrder,
  createIdentityColorGrade,
  normalizeUniversalTimeline,
  rationalsEqual,
  canonicalBindingKey,
  isTimelineTrackLabelColor,
  normalizePropertyAnimations,
  universalTimelineForProject,
} from '@joy-media/project-schema';
import {
  InvalidProjectHeadInputError,
  createPreparedEditPlan,
  ProjectFolderLegacyAdmissionError,
  ProjectHeadRequestConflictError,
  ProjectHeadTrashedError,
  ProjectLifecycleUnsupportedError,
  readSavedProjectLifecycle,
  readSavedProjectLifecycleFromDatabase,
  readSavedProjectOperationReceipt,
  readSavedProjectOperationReceiptFromDatabase,
  withProjectFolderOperation,
  materializeProjectFolderAsset,
  executePreparedEdit,
  SqliteProjectHeadStore,
  executeSqliteProjectCommand,
  readSqliteProjectCommandReceipt,
  undoSqliteProjectCommand,
  PreparedEditError,
  compileTitleInsertion as compilePreparedTitle,
  compilePreparedTrackColor,
  preparedTrackColorCommand,
  PreparedTrackColorPreviewError,
  validatePreparedTrackColorPlan,
  type PreparedTrackColorOperation,
  type TextInsertTemplateOperation,
  PREPARED_EDIT_POLICY,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import type {
  ProjectHead,
  ProjectHeadReceipt,
  ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { logStep } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';

const POLICY = PREPARED_EDIT_POLICY;
const OPACITY_REMOVE_POLICY = 'joy-media-cli-opacity-remove-authoritative-v2';
const TRANSFORM_KEYFRAME_POLICY = 'joy-media-cli-transform-keyframe-authoritative-v1';
const TRANSITION_REMOVE_POLICY = 'joy-media-cli-transition-remove-keyframes-v2';
type EditPolicy =
  | typeof LOOK_POLICY
  | typeof POLICY
  | typeof OPACITY_REMOVE_POLICY
  | typeof TRANSFORM_KEYFRAME_POLICY
  | typeof TRANSITION_REMOVE_POLICY
  | typeof TRANSITION_EDIT_POLICY;
type TransitionPrepareEligibility =
  | { readonly state: 'eligible' }
  | {
      readonly state: 'blocked';
      readonly reason:
        'ambiguous-target' | 'unsupported-backend' | 'locked' | 'disabled' | 'scope-mismatch';
    };

function policyForOperation(operation: EditOperation): EditPolicy {
  if (isNativeLookOperation(operation)) return LOOK_POLICY;
  if (
    (operation.kind === 'motion.setKeyframe' || operation.kind === 'motion.removeKeyframe') &&
    isVisualTransformAnimationProperty(operation.propertyId)
  )
    return TRANSFORM_KEYFRAME_POLICY;
  if (operation.kind === 'motion.removeKeyframe') return OPACITY_REMOVE_POLICY;
  if (isTransitionOperation(operation)) return TRANSITION_EDIT_POLICY;
  return POLICY;
}

function opacityBindings(ownerId: string) {
  const base = {
    ownerKind: 'visual-object' as const,
    ownerId,
    timeDomain: 'composition' as const,
  };
  return {
    short: { ...base, propertyId: 'opacity' },
    namespaced: { ...base, propertyId: 'visual.transform.opacity' },
  } satisfies { short: PropertyBindingV2; namespaced: PropertyBindingV2 };
}

function opacityCurvesEqual(left: AnimationCurveV1, right: AnimationCurveV1): boolean {
  const semanticKeyframes = (curve: AnimationCurveV1) =>
    [...curve.keyframes]
      .sort((a, b) => a.timeUs - b.timeUs)
      .map((keyframe) => ({
        timeUs: keyframe.timeUs,
        value: keyframe.value,
        interpolation: keyframe.interpolation,
        ...(keyframe.bezier === undefined
          ? {}
          : {
              bezier: {
                x1: keyframe.bezier.x1,
                y1: keyframe.bezier.y1,
                x2: keyframe.bezier.x2,
                y2: keyframe.bezier.y2,
              },
            }),
      }));
  return JSON.stringify(semanticKeyframes(left)) === JSON.stringify(semanticKeyframes(right));
}
export const MAX_PLAN_BYTES = 8192;

interface MotionSetKeyframeOperation {
  readonly kind: 'motion.setKeyframe';
  readonly objectId: string;
  readonly propertyId: string;
  readonly timeUs: number;
  readonly value: number;
  readonly interpolation?: KeyframeV1['interpolation'];
  readonly bezier?: BezierHandlesV1;
  readonly transformAuthority?: VisualTransformAnimationAuthority;
}

interface MotionRemoveKeyframeOperation {
  readonly kind: 'motion.removeKeyframe';
  readonly objectId: string;
  readonly propertyId: string;
  readonly timeUs: number;
  readonly transformAuthority?: VisualTransformAnimationAuthority;
}

interface StaticPositionOperation {
  readonly kind: 'transform.setProperty';
  readonly objectId: string;
  readonly clipId: string;
  readonly trackId: string;
  readonly propertyId: 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotationDeg';
  readonly value: number;
}

interface MediaCropOperation {
  readonly kind: 'transform.setCrop';
  readonly objectId: string;
  readonly clipId: string;
  readonly trackId: string;
  readonly crop: VisualObjectV1['transform']['crop'];
}

interface TextContentOperation {
  readonly kind: 'text.setContent';
  readonly objectId: string;
  readonly content: string;
}

interface ClipGradeOperation extends ColorGradePatch {
  readonly kind: 'color.setClipGrade';
  readonly clipId: string;
  readonly trackId: string;
  readonly lift?: number;
  readonly gamma?: number;
  readonly gain?: number;
  readonly saturation?: number;
  readonly enabled?: boolean;
}

interface TextStyleOperation {
  readonly kind: 'text.setStyle';
  readonly objectId: string;
  readonly fontSizePx?: number;
  readonly color?: string;
  readonly fill?: TextFillV1;
  readonly fontFamily?: string;
  readonly fontWeight?: number;
  readonly italic?: boolean;
  readonly maxWidthPx?: number;
  readonly shadow?: TextShadowV1 | null;
  readonly accentWord?: string;
  readonly accentColor?: string;
  readonly accentFontFamily?: string;
  readonly accentItalic?: boolean;
  readonly accentFontWeight?: number;
  readonly accentFontSizePx?: number;
  readonly accentFill?: TextFillV1;
  readonly highlightSpans?: readonly TextHighlightSpanV1[];
  readonly xPx?: number;
  readonly yPx?: number;
  readonly anchorY?: 'center' | 'top';
}

type TextGradientAnimationProperty = 'text.gradientPhase' | 'text.gradientAngleDeg';

function isTextGradientAnimationProperty(value: unknown): value is TextGradientAnimationProperty {
  return value === 'text.gradientPhase' || value === 'text.gradientAngleDeg';
}

function isValidTextFillRecord(value: unknown): value is TextFillV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.kind === 'solid') {
    const keys = Object.keys(rec);
    return (
      keys.every((k) => k === 'kind' || k === 'color') &&
      typeof rec.color === 'string' &&
      /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(rec.color)
    );
  }
  if (rec.kind !== 'linear-gradient') return false;
  const keys = Object.keys(rec);
  if (keys.some((k) => !['kind', 'angleDeg', 'stops', 'start', 'end'].includes(k))) return false;
  if (
    typeof rec.angleDeg !== 'number' ||
    !Number.isFinite(rec.angleDeg) ||
    Math.abs(rec.angleDeg) > 3600
  )
    return false;
  if (!Array.isArray(rec.stops) || rec.stops.length < 2 || rec.stops.length > 8) return false;
  for (const stop of rec.stops) {
    if (typeof stop !== 'object' || stop === null || Array.isArray(stop)) return false;
    const s = stop as Record<string, unknown>;
    if (
      Object.keys(s).some((k) => k !== 'offset' && k !== 'color') ||
      typeof s.offset !== 'number' ||
      !Number.isFinite(s.offset) ||
      s.offset < 0 ||
      s.offset > 1 ||
      typeof s.color !== 'string' ||
      !/^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(s.color)
    ) {
      return false;
    }
  }
  for (const ptKey of ['start', 'end'] as const) {
    const pt = rec[ptKey];
    if (pt === undefined) continue;
    if (typeof pt !== 'object' || pt === null || Array.isArray(pt)) return false;
    const p = pt as Record<string, unknown>;
    if (
      Object.keys(p).some((k) => k !== 'x' && k !== 'y') ||
      typeof p.x !== 'number' ||
      !Number.isFinite(p.x) ||
      p.x < -1 ||
      p.x > 2 ||
      typeof p.y !== 'number' ||
      !Number.isFinite(p.y) ||
      p.y < -1 ||
      p.y > 2
    ) {
      return false;
    }
  }
  return true;
}

function isValidTextShadowRecord(value: unknown): value is TextShadowV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (
    keys.some((k) => !['color', 'offsetX', 'offsetY', 'blurPx', 'opacity'].includes(k)) ||
    typeof rec.color !== 'string' ||
    !/^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(rec.color) ||
    typeof rec.offsetX !== 'number' ||
    !Number.isFinite(rec.offsetX) ||
    Math.abs(rec.offsetX) > 512 ||
    typeof rec.offsetY !== 'number' ||
    !Number.isFinite(rec.offsetY) ||
    Math.abs(rec.offsetY) > 512 ||
    typeof rec.blurPx !== 'number' ||
    !Number.isFinite(rec.blurPx) ||
    rec.blurPx < 0 ||
    rec.blurPx > 512 ||
    typeof rec.opacity !== 'number' ||
    !Number.isFinite(rec.opacity) ||
    rec.opacity < 0 ||
    rec.opacity > 1
  ) {
    return false;
  }
  return true;
}

function isValidHighlightSpansArray(value: unknown): value is readonly TextHighlightSpanV1[] {
  if (!Array.isArray(value) || value.length > 64) return false;
  const optionalStyleKeys = new Set(['fontFamily', 'italic', 'fontWeight', 'fontSizePx', 'fill']);
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
    const rec = item as Record<string, unknown>;
    if (typeof rec.color !== 'string' || !/^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(rec.color)) {
      return false;
    }
    if (
      rec.fontFamily !== undefined &&
      (typeof rec.fontFamily !== 'string' ||
        rec.fontFamily.length === 0 ||
        rec.fontFamily.length > 128)
    ) {
      return false;
    }
    if (rec.italic !== undefined && typeof rec.italic !== 'boolean') return false;
    if (
      rec.fontWeight !== undefined &&
      (typeof rec.fontWeight !== 'number' ||
        !Number.isInteger(rec.fontWeight) ||
        rec.fontWeight < 100 ||
        rec.fontWeight > 900)
    ) {
      return false;
    }
    if (
      rec.fontSizePx !== undefined &&
      (typeof rec.fontSizePx !== 'number' ||
        !Number.isInteger(rec.fontSizePx) ||
        rec.fontSizePx < 8 ||
        rec.fontSizePx > 512)
    ) {
      return false;
    }
    if (rec.fill !== undefined && !isValidTextFillRecord(rec.fill)) return false;
    const coreKeys = Object.keys(rec).filter((k) => !optionalStyleKeys.has(k));
    if (
      coreKeys.length === 2 &&
      typeof rec.word === 'string' &&
      rec.word.length > 0 &&
      rec.word.length <= 200
    ) {
      continue;
    }
    if (
      coreKeys.length === 3 &&
      typeof rec.start === 'number' &&
      Number.isInteger(rec.start) &&
      rec.start >= 0 &&
      typeof rec.end === 'number' &&
      Number.isInteger(rec.end) &&
      rec.end > rec.start
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function parseTextShadowFlag(raw: string | undefined): TextShadowV1 | null | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim().toLowerCase() === 'none') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw usageFailure(
      '--text-shadow must be valid JSON ({ color, offsetX, offsetY, blurPx, opacity }) or "none".',
    );
  }
  if (!isValidTextShadowRecord(parsed)) {
    throw usageFailure(
      '--text-shadow must be { color: "#RGB|#RRGGBB", offsetX: -512..512, offsetY: -512..512, blurPx: 0..512, opacity: 0..1 } or "none".',
    );
  }
  return parsed;
}

function parseHighlightSpansFlag(
  raw: string | undefined,
): readonly TextHighlightSpanV1[] | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw usageFailure(
      '--highlight-spans must be a JSON array of { word, color } or { start, end, color }.',
    );
  }
  if (!isValidHighlightSpansArray(parsed)) {
    throw usageFailure(
      '--highlight-spans entries require { word, color } or { start, end, color } with #RGB/#RRGGBB hex colors.',
    );
  }
  return parsed;
}

interface TimelineSplitOperation {
  readonly kind: 'timeline.splitClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly atUs: number;
  readonly newClipId: string;
}

interface TimelineRemoveOperation {
  readonly kind: 'timeline.removeClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly ripple: boolean;
}

interface VisualObjectRemoveOperation {
  readonly kind: 'visualObject.remove';
  readonly objectId: string;
}

interface TimelineTrimOperation {
  readonly kind: 'timeline.trimClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly newStartUs: number;
  readonly newEndUs: number;
}

interface TimelineMoveOperation {
  readonly kind: 'timeline.moveClip';
  readonly compositionId: string;
  readonly sourceTrackId: string;
  readonly targetTrackId: string;
  readonly clipId: string;
  readonly newStartUs: number;
}

interface TimelineInsertAssetOperation {
  readonly kind: 'timeline.insertExistingAsset';
  readonly compositionId: string;
  readonly targetTrackId: string;
  readonly assetId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly clipId: string;
  /** New prepares opt into Desktop-compatible clip controller projection. Missing means legacy replay. */
  readonly controllerIntentVersion?: 1;
}

interface AddTrackOperation {
  readonly kind: 'timeline.addTrack';
  readonly compositionId: string;
  readonly trackId: string;
  readonly family: 'audio' | 'visual';
  readonly name: string;
}

interface TrackFlagOperation {
  readonly kind: 'track.setFlag';
  readonly field: 'locked' | 'muted' | 'enabled' | 'solo';
  readonly compositionId: string;
  readonly trackId: string;
  readonly value: boolean;
}

type TrackLabelColorOperation = PreparedTrackColorOperation;

interface ReorderTracksOperation {
  readonly kind: 'track.reorder';
  readonly compositionId: string;
  readonly trackIds: readonly string[];
}

interface MoveVisualLayerOperation {
  readonly kind: 'monitor.moveVisualLayer';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly objectId: string;
  readonly direction: 'forward' | 'backward';
}

interface CaptionTextOperation {
  readonly kind: 'caption.setSegmentText';
  readonly captionClipId: string;
  readonly captionDocumentId: string;
  readonly segmentId: string;
  readonly text: string;
}

interface CaptionBurnInOperation {
  readonly kind: 'caption.setBurnIn';
  readonly enabled: boolean;
}

interface CaptionTimingOperation {
  readonly kind: 'caption.setSegmentTiming';
  readonly captionClipId: string;
  readonly captionDocumentId: string;
  readonly segmentId: string;
  readonly startUs: number;
  readonly endUs: number;
}

interface GraphConnectOperation {
  readonly kind: 'graph.edge.connect';
  readonly edge: WorkflowEdgeV2;
}

interface CaptionSplitCueOperation {
  readonly kind: 'caption.splitCue';
  readonly captionClipId: string;
  readonly captionDocumentId: string;
  readonly cueId: string;
  readonly nextCueId: string;
  readonly text: string;
  /** UTF-16 code-unit caret offset, matching HTML text input selectionStart. */
  readonly caretUtf16: number;
}

interface CaptionJoinCueOperation {
  readonly kind: 'caption.joinCue';
  readonly captionClipId: string;
  readonly captionDocumentId: string;
  readonly previousCueId: string;
  readonly cueId: string;
  readonly text: string;
}

interface ClipEffectOperation {
  readonly kind: 'effect.addClip';
  readonly clipId: string;
  readonly trackId: string;
  readonly effectId: string;
  readonly amount?: number;
  readonly params?: EffectParameters;
}

interface ClipEffectAmountOperation {
  readonly kind: 'effect.setClipAmount';
  readonly clipId: string;
  readonly trackId: string;
  readonly effectInstanceId: string;
  readonly amount: number;
}

interface ClipEffectRemoveOperation {
  readonly kind: 'effect.removeClip';
  readonly clipId: string;
  readonly trackId: string;
  readonly effectInstanceId: string;
}

interface ClipDuplicateOperation {
  readonly kind: 'timeline.duplicateClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly newClipId: string;
  readonly newStartUs: number;
}

interface ClipFreezeOperation {
  readonly kind: 'timeline.freezeFrame';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly atUs: number;
  readonly holdUs: number;
  readonly freezeClipId: string;
  readonly rightClipId: string;
}

interface ClipReverseOperation {
  readonly kind: 'timeline.toggleClipReverse';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
}

interface ClipRateOperation {
  readonly kind: 'timeline.setClipRate';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly rate: number;
}

interface SceneSetCameraOperation {
  readonly kind: 'scene.setCamera';
  readonly sceneId: string;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
}

interface ClipEffectEnabledOperation {
  readonly kind: 'effect.setClipEnabled';
  readonly clipId: string;
  readonly trackId: string;
  readonly effectInstanceId: string;
  readonly enabled: boolean;
}

interface ClipEffectReorderOperation {
  readonly kind: 'effect.reorderClip';
  readonly clipId: string;
  readonly trackId: string;
  readonly effectInstanceId: string;
  readonly index: number;
}

type EditOperation =
  | NativeLookOperation
  | SpeedEditOperation
  | ScopedAppearanceOperation
  | MediaReplaceAssetOperation
  | ClipEffectParamOperation
  | AppearanceKeyframeOperation
  | ClipEffectOperation
  | StaticPositionOperation
  | MediaCropOperation
  | GraphConnectOperation
  | AudioMixOperation
  | MotionSetKeyframeOperation
  | TextContentOperation
  | TextStyleOperation
  | ClipGradeOperation
  | TextInsertTemplateOperation
  | TimelineSplitOperation
  | TimelineRemoveOperation
  | VisualObjectRemoveOperation
  | TimelineTrimOperation
  | TimelineMoveOperation
  | TimelineInsertAssetOperation
  | AddTrackOperation
  | TrackFlagOperation
  | TrackLabelColorOperation
  | ReorderTracksOperation
  | MoveVisualLayerOperation
  | CaptionTextOperation
  | CaptionBurnInOperation
  | CaptionTimingOperation
  | CaptionSplitCueOperation
  | CaptionJoinCueOperation
  | MotionRemoveKeyframeOperation
  | ClipEffectAmountOperation
  | ClipEffectRemoveOperation
  | ClipEffectReorderOperation
  | ClipEffectEnabledOperation
  | SceneSetCameraOperation
  | ClipRateOperation
  | ClipReverseOperation
  | ClipFreezeOperation
  | ClipDuplicateOperation
  | TransitionEditOperation;

type PreparedEdit = ReturnType<typeof createPreparedEditPlan<EditOperation, EditPolicy>>;

/** Local deterministic edits on the same opaque revision Desktop reads. */
export function handleEditCommand(args: string[], flags: CliFlags): number | Promise<number> {
  try {
    assertEditActive(flags);
    const projectId = flags.project;
    if (projectId === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(projectId)) {
      throw usageFailure('Specify the target catalog ID with --project.');
    }
    if (args[0] === 'prepare' && isSpeedEditKind(args[1]))
      throw new CommandFailure(
        'PROJECT_FOLDER_REQUIRED',
        'Speed edits require a catalog-bound project folder selected with --project.',
      );
    if (args[0] === 'prepare' && args[1] === 'timeline.setTrackLabelColor') {
      throw new CommandFailure(
        'PROJECT_FOLDER_REQUIRED',
        'Track label edits require a saved project folder.',
      );
    }
    const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    if (args[0] === 'looks') {
      if (
        args.length > 2 ||
        flags.apply ||
        flags.params !== undefined ||
        flags.object !== undefined ||
        flags.clip !== undefined ||
        flags.track !== undefined ||
        flags.composition !== undefined ||
        flags.scope !== undefined
      )
        throw usageFailure('Use edit looks [instance-id] --project <catalog-id>.');
      const head = readHead(database, projectId);
      requireRevision(head, flags.expectedRevision);
      const result = readNativeLooks(head, args[1]);
      if (flags.json) emitJson(result);
      else {
        logStep('Saved revision', head.revision);
        for (const entry of result.packs)
          logStep(
            entry.definition.id,
            entry.definition.title + ' · ' + (entry.available ? 'available' : 'unavailable'),
          );
        for (const instance of result.instances)
          logStep(
            instance.id,
            instance.definitionId + (instance.orphaned ? ' · rebind or detach' : ''),
          );
      }
      return 0;
    }
    if (args[0] === 'effects') {
      const objectScope = flags.object !== undefined;
      if (
        args.length !== 1 ||
        (objectScope
          ? !isSafeIdentifier(flags.object) ||
            flags.clip !== undefined ||
            flags.track !== undefined ||
            (flags.composition !== undefined && !isSafeIdentifier(flags.composition))
          : !isSafeIdentifier(flags.clip) ||
            !isSafeIdentifier(flags.track) ||
            flags.composition !== undefined) ||
        flags.scope !== undefined ||
        flags.apply
      )
        throw usageFailure(
          'Usage: joy-media edit effects --clip <clip-id> --track <track-id> --project <catalog-id> [--expected-revision <revision>] [--json].',
        );
      const head = readHead(database, projectId);
      requireRevision(head, flags.expectedRevision);
      const effects = objectScope
        ? readObjectEffectStack(head, {
            objectId: flags.object!,
            ...(flags.composition === undefined ? {} : { compositionId: flags.composition }),
          })
        : readClipEffectStack(head, flags.clip!, flags.track!);
      const result = {
        version: 1,
        kind: objectScope ? 'object-effect-list' : 'clip-effect-list',
        projectId,
        ...(objectScope
          ? { objectId: flags.object }
          : { clipId: flags.clip, trackId: flags.track }),
        baseRevision: head.revision,
        effects: effects.map((effect) => ({
          id: effect.id,
          effectId: effect.effectId,
          enabled: effect.enabled,
          params: effect.params,
          backend:
            listBuiltinEffects().find((entry) => entry.id === effect.effectId)?.backend ?? null,
          animatableParameters:
            listBuiltinEffects()
              .find((entry) => entry.id === effect.effectId)
              ?.params.filter((param) => param.animatable)
              .map((param) => param.key) ?? [],
          amount: typeof effect.params.amount === 'number' ? effect.params.amount : null,
        })),
      };
      if (flags.json) emitJson(result);
      else {
        logStep('Saved revision', head.revision);
        for (const effect of result.effects)
          logStep(`${effect.id} · ${effect.effectId}`, JSON.stringify(effect.params));
        if (effects.length === 0) logStep('Effect stack', 'empty');
      }
      return 0;
    }
    if (args[0] === 'appearance-keyframes') {
      const outputScope = flags.scope === 'output';
      const objectScope = flags.object !== undefined;
      const effectScope = flags.effectInstance !== undefined;
      const targetValid = outputScope
        ? !objectScope &&
          flags.clip === undefined &&
          flags.track === undefined &&
          flags.composition === undefined &&
          !effectScope
        : objectScope
          ? isSafeIdentifier(flags.object) &&
            flags.clip === undefined &&
            flags.track === undefined &&
            effectScope &&
            (flags.composition === undefined || isSafeIdentifier(flags.composition))
          : isSafeIdentifier(flags.clip) &&
            isSafeIdentifier(flags.track) &&
            flags.composition === undefined;
      if (
        args.length !== 1 ||
        flags.apply ||
        !targetValid ||
        (flags.scope !== undefined && !outputScope) ||
        (effectScope
          ? !isSafeIdentifier(flags.effectInstance) ||
            !isSafeIdentifier(flags.param) ||
            flags.property !== undefined
          : !isSafeIdentifier(flags.property) || flags.param !== undefined)
      )
        throw usageFailure(
          'Use a clip/track, an effect object, or --scope output with the exact Color property or effect instance/parameter.',
        );
      const head = readHead(database, projectId);
      requireRevision(head, flags.expectedRevision);
      const channel = outputScope
        ? resolveScopedAppearanceChannel(
            head,
            { kind: 'color.removeOutputKeyframe', propertyId: flags.property!, timeUs: 0 },
            true,
          )
        : objectScope
          ? resolveScopedAppearanceChannel(
              head,
              {
                kind: 'effect.removeObjectKeyframe',
                objectId: flags.object!,
                ...(flags.composition === undefined ? {} : { compositionId: flags.composition }),
                effectInstanceId: flags.effectInstance!,
                propertyId: flags.param!,
                timeUs: 0,
              },
              true,
            )
          : resolveAppearanceChannel(
              head,
              {
                kind: effectScope ? 'effect.removeClipKeyframe' : 'color.removeClipKeyframe',
                clipId: flags.clip!,
                trackId: flags.track!,
                propertyId: effectScope ? flags.param! : flags.property!,
                ...(effectScope ? { effectInstanceId: flags.effectInstance! } : {}),
                timeUs: 0,
              },
              true,
            );
      const value = readAppearanceAnimation(head.bundle.visual, channel.binding);
      const result = {
        version: 1,
        kind: 'appearance-keyframe-list',
        projectId,
        baseRevision: head.revision,
        binding: channel.binding,
        value: value ?? null,
        keyTimesUs: appearanceKeyTimes(value),
      };
      if (flags.json) emitJson(result);
      else console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    if (args[0] === 'keyframes') {
      if (
        args.length !== 1 ||
        !isSafeIdentifier(flags.object) ||
        (flags.property !== 'opacity' && !isVisualTransformAnimationProperty(flags.property)) ||
        flags.apply
      )
        throw usageFailure(
          'Usage: joy-media edit keyframes --object <id> --property opacity|x|y|scaleX|scaleY|rotationDeg --project <catalog-id> [--expected-revision <revision>] [--format json].',
        );
      const head = readHead(database, projectId);
      requireRevision(head, flags.expectedRevision);
      // Check every owning scope without invoking the Set route's binding writer.
      validateRootKeyframeScope(
        head,
        flags.object,
        undefined,
        isVisualTransformAnimationProperty(flags.property),
      );
      if (isVisualTransformAnimationProperty(flags.property)) {
        const result = readTransformKeyframes(head, projectId, flags.object, flags.property);
        if (flags.json) emitJson(result);
        else {
          logStep('Saved revision', head.revision);
          logStep('Transform channel', result.propertyId + ' (' + result.units + ')');
          for (const keyframe of result.keyframes)
            logStep(
              keyframe.id,
              keyframe.timeUs + ' μs · ' + keyframe.value + ' · ' + keyframe.interpolation,
            );
          if (result.keyframes.length === 0) logStep('Transform keys', 'none');
        }
        return 0;
      }
      const normalized = normalizePropertyAnimations(head.bundle.visual.propertyAnimations);
      if (normalized.diagnostics.length > 0)
        throw new CommandFailure(
          'EDIT_MOTION_UNSUPPORTED',
          'The project contains malformed property animation data that this query cannot safely read.',
          2,
        );
      const bindings = opacityBindings(flags.object);
      const namespaced = normalized.animations[canonicalBindingKey(bindings.namespaced)];
      const short = normalized.animations[canonicalBindingKey(bindings.short)];
      const legacy = readLegacyPropertyAnimation(head.bundle.visual, bindings.short);
      const effective = namespaced ?? short;
      if (effective !== undefined && effective.value.kind !== 'scalar')
        throw new CommandFailure(
          'EDIT_MOTION_UNSUPPORTED',
          'The existing opacity animation is not a scalar curve.',
          2,
        );
      if (
        namespaced === undefined &&
        short?.value.kind === 'scalar' &&
        legacy !== undefined &&
        !opacityCurvesEqual(short.value.curve, legacy.curve)
      )
        throw new CommandFailure(
          'EDIT_MOTION_UNSUPPORTED',
          'Canonical and legacy opacity curves disagree; resolve the saved animation before querying it.',
          2,
        );
      const curve =
        effective?.value.kind === 'scalar'
          ? effective.value.curve
          : namespaced === undefined
            ? legacy?.curve
            : undefined;
      const keyframes = [...(curve?.keyframes ?? [])].sort(
        (left, right) => left.timeUs - right.timeUs,
      );
      if (keyframes.length > 512)
        throw new CommandFailure(
          'EDIT_MOTION_KEYFRAME_LIMIT',
          'The opacity curve exceeds the 512-key read limit.',
          2,
        );
      const result = {
        version: 1,
        kind: 'opacity-keyframe-list',
        projectId,
        objectId: flags.object,
        propertyId: 'opacity',
        baseRevision: head.revision,
        keyframes: keyframes.map((keyframe) => ({
          id: `opacity@${keyframe.timeUs}`,
          timeUs: keyframe.timeUs,
          value: keyframe.value,
          interpolation: keyframe.interpolation,
        })),
      };
      if (flags.json) emitJson(result);
      else {
        logStep('Saved revision', head.revision);
        for (const keyframe of result.keyframes)
          logStep(
            keyframe.id,
            `${keyframe.timeUs} μs · ${keyframe.value} · ${keyframe.interpolation}`,
          );
        if (keyframes.length === 0) logStep('Opacity keys', 'none');
      }
      return 0;
    }
    if (args[0] === 'transition-keyframes') {
      assertTransitionArguments(flags, ['param']);
      if (
        args.length !== 2 ||
        !isSafeIdentifier(args[1]) ||
        !isSafeIdentifier(flags.param) ||
        flags.apply ||
        flags.dryRun
      )
        throw usageFailure('Use edit transition-keyframes <transition-id> --param <name>.');
      const head = readHead(database, projectId);
      requireRevision(head, flags.expectedRevision);
      const result = readTransitionKeyframes(head, args[1], flags.param);
      if (flags.json) emitJson(result);
      else console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    if (args[0] === 'transitions') {
      assertTransitionArguments(flags, []);
      if (args.length !== 1 || flags.apply || flags.dryRun)
        throw usageFailure('Usage: joy-media edit transitions --project <catalog-id> [--json].');
      const head = readHead(database, projectId);
      requireRevision(head, flags.expectedRevision);
      const allTransitions = head.bundle.visual.transitions ?? [];
      const candidateTransitions = allTransitions.slice(0, 100);
      const transitionIdCounts = new Map<string, number>();
      for (const transition of allTransitions) {
        if (isSafeIdentifier(transition.id))
          transitionIdCounts.set(transition.id, (transitionIdCounts.get(transition.id) ?? 0) + 1);
      }
      let omittedCount = 0;
      const transitions = candidateTransitions.flatMap((transition) => {
        if (
          !isSafeIdentifier(transition.id) ||
          !isSafeIdentifier(transition.trackId) ||
          !isSafeIdentifier(transition.leftClipId) ||
          !isSafeIdentifier(transition.rightClipId)
        ) {
          omittedCount += 1;
          return [];
        }
        const eligibility = transitionEditEligibility(
          head,
          transition,
          transitionIdCounts.get(transition.id) ?? 0,
        );
        return [
          {
            id: transition.id,
            ...savedTransitionCatalogData(transition),
            trackId: transition.trackId,
            leftClipId: transition.leftClipId,
            rightClipId: transition.rightClipId,
            ...(Number.isSafeInteger(transition.durationUs)
              ? { durationUs: transition.durationUs }
              : {}),
            prepareEligibility: eligibility,
          },
        ];
      });
      const result = {
        version: 1,
        kind: 'transition-list',
        projectId,
        baseRevision: head.revision,
        transitions,
        totalCount: allTransitions.length,
        returnedCount: transitions.length,
        omittedCount,
        truncatedCount: Math.max(0, allTransitions.length - candidateTransitions.length),
        truncated: allTransitions.length > 100,
      };
      if (flags.json) emitJson(result);
      else {
        logStep('Saved revision', head.revision);
        for (const transition of result.transitions)
          logStep(
            transition.id,
            `${transition.type} · ${transition.trackId} · ${transition.leftClipId} → ${transition.rightClipId} · ${transition.durationUs ?? 'unknown'} μs · ${transitionEligibilityLabel(transition.prepareEligibility)}`,
          );
        if (result.transitions.length === 0) logStep('Transitions', 'none');
        if (result.omittedCount > 0)
          logStep('Transitions', `${result.omittedCount} entries omitted as unaddressable`);
        if (result.truncated)
          logStep('Transitions', `${result.truncatedCount} entries beyond the 100-item limit`);
      }
      return 0;
    }
    if (args[0] === 'prepare') {
      if (args[1] === 'text.setContent') {
        const operation = textContentOperation(args[1], args[2], args[3]);
        if (args.length !== 4 || operation === undefined || flags.apply) {
          throw usageFailure(
            'Usage: joy-media edit prepare text.setContent <object-id> <text> --project <catalog-id>.',
          );
        }
        const head = readHead(database, projectId);
        requireRevision(head, flags.expectedRevision);
        const requestKey = randomUUID();
        compileEdit(head, operation, requestKey, POLICY);
        emitJson(createPreparedEditPlan(projectId, head.revision, requestKey, operation, POLICY));
        return 0;
      }
      if (flags.apply) throw usageFailure('Prepare does not accept --apply.');
      const head = readHead(database, projectId);
      requireRevision(head, flags.expectedRevision);
      const requestKey = randomUUID();
      const operation = parseOperation(args, flags, head, requestKey);
      const policyDigest = policyForOperation(operation);
      if (operation.kind === 'media.replaceAsset')
        verifyMediaReplacementOriginal(database, head, operation);
      const finishPrepare = (
        preparedOperation: EditOperation,
        bakes?: readonly LookAudioBakeInput[],
      ): number => {
        assertEditActive(flags);
        const preview = compileEdit(head, preparedOperation, requestKey, policyDigest, bakes);
        verifyAppearanceLutOperation(database, preview.visual, preparedOperation);
        assertEditActive(flags);
        const plan = createPreparedEditPlan(
          projectId,
          head.revision,
          requestKey,
          preparedOperation,
          policyDigest,
        );
        if (Buffer.byteLength(JSON.stringify(plan), 'utf8') > MAX_PLAN_BYTES)
          throw new CommandFailure(
            'EDIT_PLAN_INVALID',
            'The prepared edit exceeds its bounded plan size.',
            2,
          );
        emitJson(plan);
        return 0;
      };
      if (
        isNativeLookOperation(operation) &&
        operation.kind !== 'look.detach' &&
        operation.bakeFromAudio
      )
        return prepareNativeLookAudio(database, head, operation, flags.machine?.signal)
          .then((prepared) => finishPrepare(prepared.operation, prepared.bakes))
          .catch((error) => editFailure(error, flags));
      return finishPrepare(operation);
    }
    const action = args[0];
    if (
      (action === 'apply' || action === 'undo') &&
      ((args.length === 2 && args[1] !== undefined) ||
        (args.length === 1 && flags.machine?.editPlan !== undefined)) &&
      (flags.apply || flags.dryRun)
    ) {
      const plan =
        args[1] === undefined
          ? validatePlan(flags.machine?.editPlan, projectId)
          : loadPlan(args[1], projectId);
      if (isSpeedEditKind(plan.operation.kind))
        throw new CommandFailure(
          'PROJECT_FOLDER_REQUIRED',
          'Speed edits require a catalog-bound project folder selected with --project.',
        );
      if (plan.operation.kind === 'timeline.setTrackLabelColor')
        throw new CommandFailure(
          'PROJECT_FOLDER_REQUIRED',
          'Track label edits require a saved project folder.',
        );
      if (isTransitionOperation(plan.operation))
        assertTransitionArguments(flags, ['dryRun', 'input']);
      const finishApply = (bakes?: readonly LookAudioBakeInput[]): number => {
        assertEditActive(flags);
        if (flags.dryRun) {
          const head = readHead(database, projectId);
          requireRevision(head, flags.expectedRevision);
          if (head.revision !== plan.baseRevision) throw new StaleProjectHeadError(head.revision);
          if (plan.operation.kind === 'media.replaceAsset')
            verifyMediaReplacementOriginal(database, head, plan.operation);
          if (isNativeLookOperation(plan.operation))
            verifyNativeLookAudio(database, head, plan.operation);
          const preview = compileEdit(
            head,
            plan.operation,
            plan.requestKey,
            plan.policyDigest,
            bakes,
          );
          verifyAppearanceLutOperation(database, preview.visual, plan.operation);
          assertEditActive(flags);
          emitJson({
            kind: 'edit-validation',
            projectId,
            baseRevision: head.revision,
            operationDigest: plan.operationDigest,
            approval: 'required',
          });
          return 0;
        }
        const receipt = commitEdit(
          database,
          plan,
          action,
          flags.expectedRevision,
          flags.machine,
          bakes,
        );
        if (flags.json) emitJson({ version: 1, kind: 'edit-receipt', receipt });
        else logStep('Saved revision', receipt.resultingRevision);
        return 0;
      };
      if (
        action === 'apply' &&
        isNativeLookOperation(plan.operation) &&
        plan.operation.kind !== 'look.detach' &&
        plan.operation.bakeFromAudio
      ) {
        const head = readHead(database, projectId);
        const replay = readSavedProjectOperationReceipt(database, {
          projectId,
          expectedRevision: plan.baseRevision,
          requestKey: plan.requestKey,
          policyDigest: plan.policyDigest,
          operationDigest: plan.operationDigest,
        });
        // Replay is a receipt lookup and Undo uses the committed inverse, neither needs media/codec.
        if (!flags.dryRun && replay !== undefined) return finishApply();
        if (flags.expectedRevision !== undefined && flags.expectedRevision !== plan.baseRevision)
          throw new StaleProjectHeadError(head.revision);
        if (head.revision !== plan.baseRevision) throw new StaleProjectHeadError(head.revision);
        return prepareNativeLookAudio(database, head, plan.operation, flags.machine?.signal)
          .then((prepared) => finishApply(prepared.bakes))
          .catch((error) => editFailure(error, flags));
      }
      return finishApply();
    }
    throw usageFailure(
      'Use edit prepare, or edit apply/undo <plan.json> --project <catalog-id> --apply.',
    );
  } catch (error) {
    return editFailure(error, flags);
  }
}
function assertEditActive(flags: { readonly machine?: CliFlags['machine'] }): void {
  flags.machine?.assertActive?.();
  flags.machine?.signal.throwIfAborted();
}
function editFailure(error: unknown, flags: CliFlags): number {
  if (flags.machine?.signal.aborted === true) throw flags.machine.signal.reason;
  // A folder receipt lookup can reject a reused request key before commitEdit.
  if (error instanceof ProjectHeadRequestConflictError)
    return reportFailure(new CommandFailure(error.code, error.message), flags.json, 'edit');
  if (error instanceof StaleProjectHeadError && flags.json) {
    emitJson({ type: 'error', code: error.code, currentRevision: error.currentRevision });
    return 1;
  }
  if (flags.machine !== undefined && error instanceof StaleProjectHeadError) {
    emitJson({ type: 'error', code: error.code, currentRevision: error.currentRevision });
    return 1;
  }
  return reportFailure(error, flags.json, 'edit');
}

function requireRevision(head: ProjectHead, revision: string | undefined): void {
  if (revision !== undefined && head.revision !== revision) {
    throw new StaleProjectHeadError(head.revision);
  }
}

function readHead(database: string, projectId: string, boundDb?: DatabaseSync): ProjectHead {
  try {
    const lifecycle = boundDb
      ? readSavedProjectLifecycleFromDatabase(boundDb, projectId)
      : readSavedProjectLifecycle(database, projectId);
    if (lifecycle.kind !== 'found')
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
    if (lifecycle.state === 'unsupported')
      throw new CommandFailure(
        'PROJECT_LIFECYCLE_UNSUPPORTED',
        'This project lifecycle schema is not supported by the current CLI.',
      );
    if (lifecycle.state !== 'active')
      throw new CommandFailure('PROJECT_TRASHED', 'Restore this saved project before editing.');
    return lifecycle.head;
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof ProjectLifecycleUnsupportedError)
      throw new CommandFailure(
        'PROJECT_LIFECYCLE_UNSUPPORTED',
        'Project lifecycle is unsupported.',
      );
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  }
}

interface EditableMonitorLayer {
  readonly clip: { readonly id: string; readonly startUs: number; readonly durationUs: number };
  readonly classicTrack: Track;
  readonly creativeTrack?: TrackV1;
  readonly deckRow?: { readonly locked: boolean; readonly enabled: boolean };
}

function resolveEditableMonitorLayer(
  head: ProjectHead,
  trackId: string,
  requestedClipId: string | undefined,
  objectId: string,
): EditableMonitorLayer {
  const { timeline, visual } = head.bundle;
  const rootId = timeline.rootCompositionId;
  const nativeRoot = timeline.compositions[rootId];
  const visualRoot = visual.compositions[rootId];
  const bindingsValue = visual.pluginData['joy.clipObjects'];
  if (
    visual.rootCompositionId !== rootId ||
    nativeRoot === undefined ||
    visualRoot === undefined ||
    bindingsValue === null ||
    typeof bindingsValue !== 'object' ||
    Array.isArray(bindingsValue)
  )
    throw new CommandFailure(
      'EDIT_LAYER_SCOPE_MISMATCH',
      'The saved root visual bindings are unavailable or opaque.',
      2,
    );
  const bindings = bindingsValue as Record<string, unknown>;
  const owners = Object.entries(bindings).filter(([, candidate]) => candidate === objectId);
  if (owners.length !== 1 || (requestedClipId !== undefined && owners[0]?.[0] !== requestedClipId))
    throw new CommandFailure(
      'EDIT_LAYER_AMBIGUOUS',
      'The visual object is shared by multiple or different saved clip bindings.',
      2,
    );
  const clipId = owners[0]?.[0];
  if (clipId === undefined)
    throw new CommandFailure('EDIT_LAYER_SCOPE_MISMATCH', 'The clip binding is missing.', 2);

  const nativeMatches = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === clipId)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  const [native] = nativeMatches;
  if (
    nativeMatches.length !== 1 ||
    native?.composition.id !== rootId ||
    native.track.id !== trackId ||
    native.clip.kind !== 'video' ||
    (native.track.family ?? 'visual') !== 'visual'
  )
    throw new CommandFailure(
      'EDIT_LAYER_SCOPE_MISMATCH',
      'The clip must be one exact root visual asset binding, not a nested or repeated occurrence.',
      2,
    );
  const clipEndUs = native.clip.startUs + native.clip.durationUs;
  const nativeDurationUs = native.composition.durationUs;
  const visualDurationUs = visualRoot.durationUs;
  if (
    !Number.isSafeInteger(native.clip.startUs) ||
    !Number.isSafeInteger(native.clip.durationUs) ||
    !Number.isSafeInteger(clipEndUs) ||
    !Number.isSafeInteger(nativeDurationUs) ||
    !Number.isSafeInteger(visualDurationUs) ||
    native.clip.startUs < 0 ||
    native.clip.durationUs <= 0 ||
    nativeDurationUs <= 0 ||
    visualDurationUs <= 0 ||
    clipEndUs > nativeDurationUs ||
    clipEndUs > visualDurationUs
  )
    throw new CommandFailure(
      'EDIT_LAYER_ORDER_UNSUPPORTED',
      'The visual layer clip falls outside a saved root composition duration.',
      2,
    );

  const targetObject = visual.visualObjects[objectId];
  const visibleKinds = new Set(['image', 'text', 'shape', 'html-scene']);
  if (
    targetObject === undefined ||
    !visibleKinds.has(targetObject.kind) ||
    targetObject.parentId !== undefined
  )
    throw new CommandFailure(
      'EDIT_LAYER_ORDER_UNSUPPORTED',
      'Only top-level visible image, text, shape, and HTML scene objects have editable monitor order.',
      2,
    );
  if (
    targetObject.kind === 'image' &&
    (targetObject.assetId !== native.clip.assetId ||
      visual.assets[native.clip.assetId]?.kind !== 'image' ||
      visual.assets[native.clip.assetId]?.descriptor?.mimeType !== 'image/png' ||
      objectId !== `media-controller-${clipId}`)
  )
    throw new CommandFailure(
      'EDIT_LAYER_ORDER_UNSUPPORTED',
      'An image layer must use the root clip’s registered PNG controller asset.',
      2,
    );
  const descendants = new Set([objectId]);
  let added = true;
  while (added) {
    added = false;
    for (const candidate of Object.values(visual.visualObjects)) {
      if (candidate.parentId !== undefined && descendants.has(candidate.parentId)) {
        if (!descendants.has(candidate.id)) {
          descendants.add(candidate.id);
          added = true;
        }
      }
    }
  }
  if (descendants.size > 1)
    throw new CommandFailure(
      'EDIT_LAYER_ORDER_UNSUPPORTED',
      'Objects with nested visual children cannot be reordered independently.',
      2,
    );

  const normalized = normalizeUniversalTimeline(visual);
  const clipItems = normalized.document.items.filter((item) => item.id === clipId);
  const legacyControllerItems = normalized.document.items.filter(
    (item) => item.id === `${clipId}:object:${objectId}`,
  );
  const expectedKind = targetObject.kind;
  const exactClipItem = clipItems.filter(
    (item) =>
      item.compositionId === rootId &&
      item.trackId === trackId &&
      item.startUs === native.clip.startUs &&
      item.durationUs === native.clip.durationUs,
  );
  if (clipItems.length !== 1)
    throw new CommandFailure(
      'EDIT_LAYER_AMBIGUOUS',
      'The Universal Timeline contains multiple or missing placements for the selected clip.',
      2,
    );
  const clipItem = exactClipItem[0];
  const directController =
    clipItem?.source.kind === 'object' &&
    clipItem.source.id === objectId &&
    clipItem.elementKind === expectedKind;
  const assetBackedPngController =
    targetObject.kind === 'image' &&
    clipItem?.source.kind === 'asset' &&
    clipItem.source.id === native.clip.assetId &&
    clipItem.elementKind === 'image' &&
    objectId === `media-controller-${clipId}`;
  const legacyAssetClip =
    targetObject.kind !== 'image' &&
    clipItem?.source.kind === 'asset' &&
    clipItem.source.id === native.clip.assetId &&
    clipItem.elementKind === 'video';
  const legacyControllerItem = legacyControllerItems[0];
  const legacyController =
    legacyControllerItem !== undefined &&
    legacyControllerItems.length === 1 &&
    legacyControllerItem.compositionId === rootId &&
    legacyControllerItem.trackId === trackId &&
    legacyControllerItem.startUs === native.clip.startUs &&
    legacyControllerItem.durationUs === native.clip.durationUs &&
    legacyControllerItem.elementKind === expectedKind &&
    legacyControllerItem.source.kind === 'object' &&
    legacyControllerItem.source.id === objectId;
  const controllerReferences = normalized.document.items.filter(
    (item) =>
      (item.source.kind === 'object' || item.source.kind === 'controller') &&
      item.source.id === objectId,
  );
  const expectedControllerReferenceCount = (directController ? 1 : 0) + (legacyController ? 1 : 0);
  if (
    exactClipItem.length !== 1 ||
    (!directController && !assetBackedPngController && !(legacyAssetClip && legacyController)) ||
    (legacyControllerItems.length > 0 && !legacyController) ||
    controllerReferences.length !== expectedControllerReferenceCount ||
    controllerReferences.some(
      (item) =>
        (item.id !== clipId || !directController) &&
        (item.id !== `${clipId}:object:${objectId}` || !legacyController),
    )
  )
    throw new CommandFailure(
      'EDIT_LAYER_SCOPE_MISMATCH',
      'The Universal Timeline does not bind the selected clip to its exact visible controller.',
      2,
    );
  if (
    normalized.diagnostics.some((diagnostic) =>
      [clipId, objectId, trackId].some((id) => diagnostic.path.includes(id)),
    )
  )
    throw new CommandFailure(
      'EDIT_LAYER_SCOPE_MISMATCH',
      'The Universal Timeline contains a diagnostic for this visual placement.',
      2,
    );

  const creativeMatches = Object.values(visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === clipId)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  const [creativePlacement] = creativeMatches;
  if (
    creativeMatches.length > 1 ||
    (creativePlacement !== undefined &&
      (creativePlacement.composition.id !== rootId ||
        creativePlacement.track.id !== trackId ||
        creativePlacement.clip.startUs !== native.clip.startUs ||
        creativePlacement.clip.durationUs !== native.clip.durationUs ||
        creativePlacement.clip.kind !== 'video' ||
        creativePlacement.clip.assetId !== native.clip.assetId))
  )
    throw new CommandFailure(
      'EDIT_LAYER_SCOPE_MISMATCH',
      'The Creative timeline places this clip on a different row or time.',
      2,
    );
  const creativeRows = visualRoot.tracks.filter((track) => track.id === trackId);
  if (creativeRows.length > 1)
    throw new CommandFailure(
      'EDIT_LAYER_AMBIGUOUS',
      'The Creative timeline contains multiple rows for the target track.',
      2,
    );
  const creativeTrack = creativePlacement?.track ?? creativeRows[0];
  if (
    creativeTrack !== undefined &&
    ((creativeTrack.family ?? (creativeTrack.kind === 'audio' ? 'audio' : 'visual')) !== 'visual' ||
      creativeTrack.order !== native.track.order)
  )
    throw new CommandFailure(
      'EDIT_LAYER_SCOPE_MISMATCH',
      'The Creative timeline track disagrees with the root visual track.',
      2,
    );

  let deckRow: { readonly locked: boolean; readonly enabled: boolean } | undefined;
  if (visual.timelineTrackDeck !== undefined) {
    const rows = visual.timelineTrackDeck.rows.filter(
      (row) => row.compositionId === rootId && row.trackId === trackId,
    );
    if (rows.length !== 1 || rows[0]?.family !== 'visual' || rows[0]?.order !== native.track.order)
      throw new CommandFailure(
        'EDIT_LAYER_SCOPE_MISMATCH',
        'The editor Deck does not contain one matching visual track row.',
        2,
      );
    deckRow = rows[0];
  }
  if (
    native.track.enabled === false ||
    creativeTrack?.enabled === false ||
    deckRow?.enabled === false
  )
    throw new CommandFailure(
      'EDIT_LAYER_ORDER_UNSUPPORTED',
      'Disabled visual tracks have no effective monitor layer order.',
      2,
    );
  return {
    clip: native.clip,
    classicTrack: native.track,
    ...(creativeTrack === undefined ? {} : { creativeTrack }),
    ...(deckRow === undefined ? {} : { deckRow }),
  };
}

function compileEdit(
  head: ProjectHead,
  operation: EditOperation,
  planId: string,
  policyDigest: EditPolicy = POLICY,
  audioBakes?: readonly LookAudioBakeInput[],
  resolveOriginal?: OriginalResolver,
): ProjectDocumentBundle {
  if (isSpeedEdit(operation)) return compileSpeedEdit(head, operation, resolveOriginal);
  if (isNativeLookOperation(operation)) return compileNativeLook(head, operation, audioBakes);
  return markNativeLookOverrides(
    head.bundle,
    compileEditOperation(head, operation, planId, policyDigest),
    operation,
  );
}

/** Apply an approved CLI agent timeline operation using the native project compiler. */
export function compileAgentTimelineEdit(
  head: ProjectHead,
  op: JoyTimelineOperation,
  requestKey: string,
): ProjectDocumentBundle {
  const compositionId = head.bundle.timeline.rootCompositionId;
  if (op.kind === 'insert') {
    return compileEdit(
      head,
      {
        kind: 'timeline.insertExistingAsset',
        compositionId,
        targetTrackId: op.trackId,
        assetId: op.assetId,
        startUs: op.startUs,
        durationUs: op.durationUs,
        clipId: op.id,
        controllerIntentVersion: 1,
      },
      requestKey,
    );
  }
  const tracks = head.bundle.timeline.compositions[compositionId]?.tracks ?? [];
  const targets = tracks.filter((track) => track.clips.some((clip) => clip.id === op.clipId));
  const target = targets.length === 1 ? targets[0] : undefined;
  if (!target)
    throw new CommandFailure(
      'EDIT_TARGET_MISSING',
      `Clip "${op.clipId}" was not found on the root timeline.`,
    );
  const clip = { compositionId, trackId: target.id, clipId: op.clipId };
  switch (op.kind) {
    case 'remove':
      return compileEdit(head, { ...clip, kind: 'timeline.removeClip', ripple: false }, requestKey);
    case 'move':
      return compileEdit(
        head,
        {
          kind: 'timeline.moveClip',
          compositionId,
          sourceTrackId: target.id,
          targetTrackId: op.trackId,
          clipId: op.clipId,
          newStartUs: op.startUs,
        },
        requestKey,
      );
    case 'trim':
      return compileEdit(
        head,
        {
          ...clip,
          kind: 'timeline.trimClip',
          newStartUs: op.startUs,
          newEndUs: op.endUs,
        },
        requestKey,
      );
    case 'split':
      return compileEdit(
        head,
        {
          ...clip,
          kind: 'timeline.splitClip',
          atUs: op.atUs,
          newClipId: `${requestKey}-split`,
        },
        requestKey,
      );
  }
}

/**
 * Compile one schema-validated MCP operation (`JoyCodePlanOperationV1`) into a
 * deterministic `ProjectDocumentBundle` using JOY's real CLI/Studio compilers.
 */
export function compileMcpEditorOperation(
  head: ProjectHead,
  operation: JoyMcpOperation,
  requestKey: string,
): ProjectDocumentBundle {
  switch (operation.kind) {
    case 'text.setContent':
      return compileEdit(head, operation, requestKey);
    case 'text.setTemplate': {
      const result = compileTextTemplateEdit(head.bundle.visual, {
        objectId: operation.objectId,
        templateId: operation.templateId,
      });
      if (!result.ok) throw new CommandFailure(result.error.code, result.error.message, 2);
      return { ...head.bundle, visual: result.document };
    }
    case 'text.setStyle': {
      const resolvedShadow = operation.shadow ?? operation.textShadow;
      return compileEdit(
        head,
        {
          kind: 'text.setStyle',
          objectId: operation.objectId,
          ...(operation.fontSizePx === undefined ? {} : { fontSizePx: operation.fontSizePx }),
          ...(operation.color === undefined ? {} : { color: operation.color }),
          ...(operation.fill === undefined ? {} : { fill: operation.fill }),
          ...(operation.fontFamily === undefined ? {} : { fontFamily: operation.fontFamily }),
          ...(operation.fontWeight === undefined ? {} : { fontWeight: operation.fontWeight }),
          ...(operation.italic === undefined ? {} : { italic: operation.italic }),
          ...(operation.maxWidthPx === undefined ? {} : { maxWidthPx: operation.maxWidthPx }),
          ...(resolvedShadow === undefined ? {} : { shadow: resolvedShadow }),
          ...(operation.accentWord === undefined ? {} : { accentWord: operation.accentWord }),
          ...(operation.accentColor === undefined ? {} : { accentColor: operation.accentColor }),
          ...(operation.accentFontFamily === undefined
            ? {}
            : { accentFontFamily: operation.accentFontFamily }),
          ...(operation.accentItalic === undefined ? {} : { accentItalic: operation.accentItalic }),
          ...(operation.accentFontWeight === undefined
            ? {}
            : { accentFontWeight: operation.accentFontWeight }),
          ...(operation.accentFontSizePx === undefined
            ? {}
            : { accentFontSizePx: operation.accentFontSizePx }),
          ...(operation.accentFill === undefined ? {} : { accentFill: operation.accentFill }),
          ...(operation.highlightSpans === undefined
            ? {}
            : { highlightSpans: operation.highlightSpans }),
          ...(operation.xPx === undefined ? {} : { xPx: operation.xPx }),
          ...(operation.yPx === undefined ? {} : { yPx: operation.yPx }),
          ...(operation.anchorY === undefined ? {} : { anchorY: operation.anchorY }),
        },
        requestKey,
      );
    }
    case 'text.insertTemplate': {
      const resolvedShadow = operation.shadow ?? operation.textShadow;
      return compileEdit(
        head,
        {
          kind: 'text.insertTemplate',
          templateId: operation.templateId,
          content: operation.content,
          startUs: operation.startUs,
          durationUs: operation.durationUs,
          placementPreset: operation.placementPreset,
          ...(operation.fontFamily === undefined ? {} : { fontFamily: operation.fontFamily }),
          ...(operation.fontWeight === undefined ? {} : { fontWeight: operation.fontWeight }),
          ...(operation.fontSizePx === undefined ? {} : { fontSizePx: operation.fontSizePx }),
          ...(operation.italic === undefined ? {} : { italic: operation.italic }),
          ...(operation.color === undefined ? {} : { color: operation.color }),
          ...(operation.fill === undefined ? {} : { fill: operation.fill }),
          ...(operation.maxWidthPx === undefined ? {} : { maxWidthPx: operation.maxWidthPx }),
          ...(resolvedShadow === undefined ? {} : { shadow: resolvedShadow }),
          ...(operation.accentWord === undefined ? {} : { accentWord: operation.accentWord }),
          ...(operation.accentColor === undefined ? {} : { accentColor: operation.accentColor }),
          ...(operation.accentFontFamily === undefined
            ? {}
            : { accentFontFamily: operation.accentFontFamily }),
          ...(operation.accentItalic === undefined ? {} : { accentItalic: operation.accentItalic }),
          ...(operation.accentFontWeight === undefined
            ? {}
            : { accentFontWeight: operation.accentFontWeight }),
          ...(operation.accentFontSizePx === undefined
            ? {}
            : { accentFontSizePx: operation.accentFontSizePx }),
          ...(operation.accentFill === undefined ? {} : { accentFill: operation.accentFill }),
          ...(operation.highlightSpans === undefined
            ? {}
            : { highlightSpans: operation.highlightSpans }),
          ...(operation.xPx === undefined ? {} : { xPx: operation.xPx }),
          ...(operation.yPx === undefined ? {} : { yPx: operation.yPx }),
          ...(operation.anchorY === undefined ? {} : { anchorY: operation.anchorY }),
        },
        requestKey,
      );
    }
    case 'caption.setBurnIn':
      return compileEdit(
        head,
        { kind: 'caption.setBurnIn', enabled: operation.enabled },
        requestKey,
      );
    case 'caption.setSegmentText': {
      const clip = findCaptionClip(head, operation.captionClipId);
      if (clip === undefined || clip.kind !== 'caption') {
        throw new CommandFailure(
          'EDIT_CAPTION_TARGET_MISSING',
          `Caption clip "${operation.captionClipId}" was not found.`,
          2,
        );
      }
      return compileEdit(
        head,
        {
          kind: 'caption.setSegmentText',
          captionClipId: clip.id,
          captionDocumentId: clip.captionDocumentId,
          segmentId: operation.segmentId,
          text: operation.text,
        },
        requestKey,
      );
    }
    case 'caption.setSegmentTiming': {
      const clip = findCaptionClip(head, operation.captionClipId);
      if (clip === undefined || clip.kind !== 'caption') {
        throw new CommandFailure(
          'EDIT_CAPTION_TARGET_MISSING',
          `Caption clip "${operation.captionClipId}" was not found.`,
          2,
        );
      }
      return compileEdit(
        head,
        {
          kind: 'caption.setSegmentTiming',
          captionClipId: clip.id,
          captionDocumentId: clip.captionDocumentId,
          segmentId: operation.segmentId,
          startUs: operation.startUs,
          endUs: operation.endUs,
        },
        requestKey,
      );
    }
    case 'caption.setTemplate': {
      const clip = findCaptionClip(head, operation.captionClipId);
      if (clip === undefined || clip.kind !== 'caption') {
        throw new CommandFailure(
          'EDIT_CAPTION_TARGET_MISSING',
          `Caption clip "${operation.captionClipId}" was not found.`,
          2,
        );
      }
      const template = JOY_CAPTION_TEMPLATES.find((entry) => entry.id === operation.templateId);
      if (template === undefined) {
        throw new CommandFailure(
          'EDIT_CAPTION_TEMPLATE_UNKNOWN',
          `Caption template "${operation.templateId}" is not in the catalog.`,
          2,
        );
      }
      const nextStyle = applyCaptionTemplateToClipStyle(template, clip.style);
      const nextCompositions = Object.fromEntries(
        Object.entries(head.bundle.visual.compositions).map(([compId, comp]) => [
          compId,
          {
            ...comp,
            tracks: comp.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((candidate) =>
                candidate.kind === 'caption' && candidate.id === clip.id
                  ? { ...candidate, style: nextStyle }
                  : candidate,
              ),
            })),
          },
        ]),
      );
      return {
        ...head.bundle,
        visual: {
          ...head.bundle.visual,
          compositions: nextCompositions,
        },
      };
    }
    case 'timeline.trimClip':
      return compileEdit(
        head,
        {
          kind: 'timeline.trimClip',
          compositionId: operation.compositionId,
          trackId: operation.trackId,
          clipId: operation.clipId,
          newStartUs: operation.newStartUs,
          newEndUs: operation.newEndUs,
        },
        requestKey,
      );
    case 'timeline.splitClip':
      return compileEdit(
        head,
        {
          kind: 'timeline.splitClip',
          compositionId: operation.compositionId,
          trackId: operation.trackId,
          clipId: operation.clipId,
          atUs: operation.atUs,
          newClipId: `${requestKey}-split-1`,
        },
        requestKey,
      );
    case 'timeline.moveClip':
      return compileEdit(
        head,
        {
          kind: 'timeline.moveClip',
          compositionId: operation.compositionId,
          sourceTrackId: operation.sourceTrackId,
          targetTrackId: operation.targetTrackId,
          clipId: operation.clipId,
          newStartUs: operation.newStartUs,
        },
        requestKey,
      );
    case 'timeline.removeClip':
      return compileEdit(
        head,
        {
          kind: 'timeline.removeClip',
          compositionId: operation.compositionId,
          trackId: operation.trackId,
          clipId: operation.clipId,
          ripple: false,
        },
        requestKey,
      );
    case 'visualObject.remove':
      return compileEdit(
        head,
        {
          kind: 'visualObject.remove',
          objectId: operation.objectId,
        },
        requestKey,
      );
    case 'timeline.addTrack': {
      const compositionId = operation.compositionId ?? head.bundle.timeline.rootCompositionId;
      if (!isSafeIdentifier(compositionId)) {
        throw new CommandFailure(
          'EDIT_OPERATION_REJECTED',
          `Invalid compositionId "${compositionId}".`,
          2,
        );
      }
      const trackId =
        operation.trackId !== undefined && operation.trackId.trim().length > 0
          ? operation.trackId.trim()
          : `track-${operation.family}-${requestKey.replace(/[^A-Za-z0-9._:-]/gu, '-').slice(-24)}`;
      if (!isSafeIdentifier(trackId)) {
        throw new CommandFailure(
          'EDIT_OPERATION_REJECTED',
          `Invalid trackId "${trackId}". Track IDs must start with an alphanumeric character and use only letters, digits, ":", ".", "_", or "-".`,
          2,
        );
      }
      const name =
        operation.name !== undefined && operation.name.trim().length > 0
          ? operation.name.trim()
          : operation.family === 'audio'
            ? 'Audio'
            : 'Visual';
      if (!isTrackName(name)) {
        throw new CommandFailure(
          'EDIT_OPERATION_REJECTED',
          'Track name must be 1 to 255 characters without control characters.',
          2,
        );
      }
      return compileEdit(
        head,
        {
          kind: 'timeline.addTrack',
          compositionId,
          trackId,
          family: operation.family,
          name,
        },
        requestKey,
      );
    }
    case 'timeline.insertExistingAsset':
      return compileEdit(
        head,
        {
          kind: 'timeline.insertExistingAsset',
          compositionId: operation.compositionId,
          targetTrackId: operation.targetTrackId,
          assetId: operation.assetId,
          startUs: operation.startUs,
          durationUs: operation.durationUs,
          clipId: `${requestKey}-asset-0`,
          controllerIntentVersion: 1,
        },
        requestKey,
      );
    case 'transition.addAtJunction': {
      const outgoing = findTimelineClip(head, operation.outgoingClipId);
      if (outgoing === undefined) {
        throw new CommandFailure(
          'EDIT_TARGET_MISSING',
          `Outgoing clip "${operation.outgoingClipId}" was not found.`,
          2,
        );
      }
      return compileEdit(
        head,
        {
          kind: 'transition.addAtJunction',
          compositionId: outgoing.compositionId,
          trackId: outgoing.trackId,
          outgoingClipId: operation.outgoingClipId,
          incomingClipId: operation.incomingClipId,
          transitionId: operation.transitionId,
          durationUs: operation.durationUs,
        },
        requestKey,
      );
    }
    case 'transition.remove':
      return compileEdit(
        head,
        { kind: 'transition.remove', transitionId: operation.transitionId },
        requestKey,
      );
    case 'motion.setKeyframe':
    case 'motion.removeKeyframe': {
      const objectId = operation.binding.ownerId;
      if (
        operation.binding.ownerKind !== 'visual-object' &&
        operation.binding.ownerKind !== 'object'
      ) {
        throw new CommandFailure(
          'EDIT_MOTION_UNSUPPORTED',
          `MCP motion keyframes require an explicit visual-object ownerId (got "${operation.binding.ownerKind}").`,
          2,
        );
      }
      if (!isSafeIdentifier(objectId)) {
        throw new CommandFailure(
          'EDIT_MOTION_TARGET_MISSING',
          'Missing motion target objectId.',
          2,
        );
      }
      const rawTimeDomain = operation.binding.timeDomain;
      const rawTimeUs =
        operation.kind === 'motion.setKeyframe' ? operation.key.timeUs : operation.timeUs;
      let resolvedTimeUs = rawTimeUs;
      if (rawTimeDomain === 'clip' || rawTimeDomain === 'clip-local') {
        const utMatch = (head.bundle.visual.universalTimeline?.items ?? []).find(
          (item) => item.source.kind === 'object' && item.source.id === objectId,
        );
        let clipStartUs: number | undefined = utMatch?.startUs;
        if (clipStartUs === undefined) {
          const clipObjectsRaw = head.bundle.visual.pluginData?.['joy.clipObjects'];
          const boundClipIds = new Set<string>();
          if (
            clipObjectsRaw &&
            typeof clipObjectsRaw === 'object' &&
            !Array.isArray(clipObjectsRaw)
          ) {
            for (const [cid, oid] of Object.entries(clipObjectsRaw as Record<string, unknown>)) {
              if (oid === objectId) boundClipIds.add(cid);
            }
          }
          if (objectId.startsWith('media-controller-')) {
            boundClipIds.add(objectId.slice('media-controller-'.length));
          }
          const rootComp =
            head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
          for (const tr of rootComp?.tracks ?? []) {
            for (const c of tr.clips) {
              if (boundClipIds.has(c.id) || c.id === objectId) {
                clipStartUs = c.startUs;
                break;
              }
            }
            if (clipStartUs !== undefined) break;
          }
        }
        if (clipStartUs === undefined) {
          throw new CommandFailure(
            'EDIT_MOTION_TARGET_MISSING',
            `Motion keyframe with timeDomain "${rawTimeDomain}" could not find a bound timeline clip for "${objectId}".`,
            2,
          );
        }
        resolvedTimeUs = clipStartUs + rawTimeUs;
      }
      const propId = operation.binding.propertyId;
      if (propId === 'opacity' || isTextGradientAnimationProperty(propId)) {
        return operation.kind === 'motion.setKeyframe'
          ? compileEdit(
              head,
              {
                kind: 'motion.setKeyframe',
                objectId,
                propertyId: propId,
                timeUs: resolvedTimeUs,
                value: operation.key.value,
                interpolation: operation.key.interpolation,
                ...(operation.key.bezier === undefined ? {} : { bezier: operation.key.bezier }),
              },
              requestKey,
            )
          : compileEdit(
              head,
              {
                kind: 'motion.removeKeyframe',
                objectId,
                propertyId: propId,
                timeUs: resolvedTimeUs,
              },
              requestKey,
            );
      }
      if (isVisualTransformAnimationProperty(propId)) {
        const keySpec =
          operation.kind === 'motion.setKeyframe'
            ? {
                kind: 'set' as const,
                timeUs: resolvedTimeUs,
                value: operation.key.value,
                interpolation: operation.key.interpolation,
                ...(operation.key.bezier === undefined ? {} : { bezier: operation.key.bezier }),
              }
            : { kind: 'remove' as const, timeUs: resolvedTimeUs };
        const compiled = withTransformAnimationErrors(() =>
          compileVisualTransformAnimationEdit(head.bundle.visual, objectId, propId, keySpec),
        );
        const editOp: EditOperation =
          operation.kind === 'motion.setKeyframe'
            ? {
                kind: 'motion.setKeyframe',
                objectId,
                propertyId: propId,
                timeUs: resolvedTimeUs,
                value: operation.key.value,
                interpolation: operation.key.interpolation,
                ...(operation.key.bezier === undefined ? {} : { bezier: operation.key.bezier }),
                transformAuthority: compiled.authority,
              }
            : {
                kind: 'motion.removeKeyframe',
                objectId,
                propertyId: propId,
                timeUs: resolvedTimeUs,
                transformAuthority: compiled.authority,
              };
        return compileEdit(head, editOp, requestKey, TRANSFORM_KEYFRAME_POLICY);
      }
      throw new CommandFailure(
        'EDIT_MOTION_UNSUPPORTED',
        `Unsupported animated property "${propId}".`,
        2,
      );
    }
    case 'scene.placeScene':
    case 'scene.placePreset': {
      try {
        const compiled =
          operation.kind === 'scene.placeScene'
            ? compileScenePlaceExisting({
                timeline: head.bundle.timeline,
                project: head.bundle.visual,
                sceneId: operation.sceneId,
                ...(operation.compositionId === undefined
                  ? {}
                  : { compositionId: operation.compositionId }),
                targetTrack: operation.targetTrack,
                startUs: operation.startUs,
                durationUs: operation.durationUs,
                ...(operation.sourceInUs === undefined ? {} : { sourceInUs: operation.sourceInUs }),
                ...(operation.camera === undefined ? {} : { camera: operation.camera }),
                ...(operation.lighting === undefined ? {} : { lighting: operation.lighting }),
                ...(operation.activeCameraNodeId === undefined
                  ? {}
                  : { activeCameraNodeId: operation.activeCameraNodeId }),
                ...(operation.take === undefined ? {} : { take: operation.take }),
                ...(operation.playbackMode === undefined
                  ? {}
                  : { playbackMode: operation.playbackMode }),
                ...(operation.loopDurationUs === undefined
                  ? {}
                  : { loopDurationUs: operation.loopDurationUs }),
                ...(operation.clipId === undefined ? {} : { clipId: operation.clipId }),
                ...(operation.newTrackId === undefined ? {} : { newTrackId: operation.newTrackId }),
                ...(operation.newTrackName === undefined
                  ? {}
                  : { newTrackName: operation.newTrackName }),
              })
            : compileScenePlacePreset({
                timeline: head.bundle.timeline,
                project: head.bundle.visual,
                presetId: operation.presetId,
                ...(operation.sceneId === undefined ? {} : { sceneId: operation.sceneId }),
                ...(operation.compositionId === undefined
                  ? {}
                  : { compositionId: operation.compositionId }),
                targetTrack: operation.targetTrack,
                startUs: operation.startUs,
                durationUs: operation.durationUs,
                ...(operation.sourceInUs === undefined ? {} : { sourceInUs: operation.sourceInUs }),
                ...(operation.camera === undefined ? {} : { camera: operation.camera }),
                ...(operation.lighting === undefined ? {} : { lighting: operation.lighting }),
                ...(operation.take === undefined ? {} : { take: operation.take }),
                ...(operation.playbackMode === undefined
                  ? {}
                  : { playbackMode: operation.playbackMode }),
                ...(operation.loopDurationUs === undefined
                  ? {}
                  : { loopDurationUs: operation.loopDurationUs }),
                ...(operation.clipId === undefined ? {} : { clipId: operation.clipId }),
                ...(operation.newTrackId === undefined ? {} : { newTrackId: operation.newTrackId }),
                ...(operation.newTrackName === undefined
                  ? {}
                  : { newTrackName: operation.newTrackName }),
              });
        return applyScenePlacementToBundle(head.bundle, compiled);
      } catch (error) {
        if (error instanceof ScenePlacementError) {
          throw new CommandFailure(error.code, error.message, 2);
        }
        throw error;
      }
    }
    case 'scene.importAndPlace':
      throw new CommandFailure(
        'SCENE_INTAKE_REQUIRED',
        'scene.importAndPlace must execute via the confined scene intake store.',
        2,
      );
    case 'stock.importAndPlace':
      throw new CommandFailure(
        'STOCK_INTAKE_REQUIRED',
        'stock.importAndPlace must execute via the stock intake flow.',
        2,
      );
  }
}

export interface StockMediaInsertInput {
  readonly asset: AssetRecordV1;
  readonly clipId: string;
  readonly trackId?: string | undefined;
  readonly startUs?: number | undefined;
  readonly durationUs?: number | undefined;
}

export interface CompiledStockMediaInsert {
  readonly bundle: ProjectDocumentBundle;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly startUs: number;
  readonly durationUs: number;
}

function isEditableVisualTrack(head: ProjectHead, compositionId: string, track: Track): boolean {
  if ((track.family ?? 'visual') !== 'visual') return false;
  try {
    assertPreparedMediaTrackEditable(head, compositionId, track.id, true);
    return true;
  } catch {
    return false;
  }
}

function timelineTrackEndUs(track: Track): number {
  return track.clips.reduce((maxEnd, clip) => Math.max(maxEnd, clip.startUs + clip.durationUs), 0);
}

function hasTrackOverlap(track: Track, startUs: number, durationUs: number): boolean {
  const endUs = startUs + durationUs;
  return track.clips.some(
    (clip) => startUs < clip.startUs + clip.durationUs && clip.startUs < endUs,
  );
}

function resolveStockTargetTrack(
  head: ProjectHead,
  composition: NonNullable<ProjectHead['bundle']['timeline']['compositions'][string]>,
  requestedTrackId: string | undefined,
  requestedStartUs: number | undefined,
  requestedDurationUs: number | undefined,
): Track {
  if (requestedTrackId !== undefined) {
    const explicit = composition.tracks.find((candidate) => candidate.id === requestedTrackId);
    if (explicit === undefined) {
      throw new CommandFailure(
        'EDIT_TARGET_MISSING',
        `Track "${requestedTrackId}" was not found.`,
        2,
      );
    }
    if ((explicit.family ?? 'visual') !== 'visual') {
      throw new CommandFailure(
        'EDIT_MEDIA_TRACK_MISMATCH',
        'Visual stock media requires a visual timeline track.',
        2,
      );
    }
    assertPreparedMediaTrackEditable(head, composition.id, explicit.id, true);
    return explicit;
  }
  const editable = composition.tracks.filter((track) =>
    isEditableVisualTrack(head, composition.id, track),
  );
  if (editable.length === 0) {
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      'No editable visual timeline track is available.',
      2,
    );
  }
  const enabled = editable.filter((track) => track.enabled);
  const candidates = enabled.length > 0 ? enabled : editable;
  if (requestedStartUs === undefined) {
    return (
      candidates.find((track) => timelineTrackEndUs(track) < composition.durationUs) ??
      candidates[0]!
    );
  }
  const probeDuration = Math.max(1, requestedDurationUs ?? 1);
  return (
    candidates.find((track) => !hasTrackOverlap(track, requestedStartUs, probeDuration)) ??
    candidates[0]!
  );
}

/** Pre-validate composition, track, and range constraints before fetching stock media over the network. */
export function precheckStockPlacementRequest(
  head: ProjectHead,
  input: {
    readonly trackId?: string | undefined;
    readonly startUs?: number | undefined;
    readonly durationUs?: number | undefined;
  },
): {
  readonly composition: NonNullable<ProjectHead['bundle']['timeline']['compositions'][string]>;
  readonly targetTrack: Track;
  readonly startUs: number;
  readonly remainingUs: number;
} {
  const compositionId = head.bundle.timeline.rootCompositionId;
  const composition = head.bundle.timeline.compositions[compositionId];
  if (composition === undefined || head.bundle.visual.compositions[compositionId] === undefined) {
    throw new CommandFailure(
      'EDIT_COMPOSITION_MISMATCH',
      'The root timeline composition is missing.',
      2,
    );
  }
  if (input.startUs !== undefined && (!Number.isSafeInteger(input.startUs) || input.startUs < 0)) {
    throw new CommandFailure('EDIT_RANGE_INVALID', 'startUs must be a non-negative integer.', 2);
  }
  if (
    input.durationUs !== undefined &&
    (!Number.isSafeInteger(input.durationUs) || input.durationUs <= 0)
  ) {
    throw new CommandFailure('EDIT_RANGE_INVALID', 'durationUs must be a positive integer.', 2);
  }
  const targetTrack = resolveStockTargetTrack(
    head,
    composition,
    input.trackId,
    input.startUs,
    input.durationUs,
  );
  const startUs = input.startUs ?? timelineTrackEndUs(targetTrack);
  const remainingUs = composition.durationUs - startUs;
  if (remainingUs <= 0) {
    throw new CommandFailure(
      'EDIT_RANGE_INVALID',
      `Placement start ${startUs}us leaves no remaining room inside composition duration ${composition.durationUs}us.`,
      2,
    );
  }
  if (input.durationUs !== undefined && input.durationUs > remainingUs) {
    throw new CommandFailure(
      'EDIT_RANGE_INVALID',
      'The stock media placement must fit within the composition and source asset duration.',
      2,
    );
  }
  return { composition, targetTrack, startUs, remainingUs };
}

/** Compile a stock image/video asset registration and timeline placement with controller metadata. */
export function compileStockMediaInsert(
  head: ProjectHead,
  input: StockMediaInsertInput,
): CompiledStockMediaInsert {
  if (input.asset.kind !== 'image' && input.asset.kind !== 'video') {
    throw new CommandFailure(
      'EDIT_ASSET_UNAVAILABLE',
      `Stock placement only supports image and video assets (got "${input.asset.kind}").`,
      2,
    );
  }
  const stockKind: 'image' | 'video' = input.asset.kind;
  const previousAsset = head.bundle.visual.assets[input.asset.id];
  if (
    previousAsset !== undefined &&
    (previousAsset.kind !== input.asset.kind ||
      previousAsset.sha256 !== input.asset.sha256 ||
      previousAsset.bytes !== input.asset.bytes)
  ) {
    throw new CommandFailure(
      'ASSET_ID_CONFLICT',
      'This project already has conflicting metadata for this content ID.',
      1,
    );
  }
  const effectiveAsset: AssetRecordV1 = previousAsset ?? input.asset;
  const headWithAsset: ProjectHead = {
    ...head,
    bundle: {
      ...head.bundle,
      visual: {
        ...head.bundle.visual,
        assets: {
          ...head.bundle.visual.assets,
          [effectiveAsset.id]: effectiveAsset,
        },
      },
    },
  };
  const { composition, targetTrack, startUs, remainingUs } = precheckStockPlacementRequest(
    headWithAsset,
    {
      trackId: input.trackId,
      startUs: input.startUs,
      durationUs: input.durationUs,
    },
  );
  const compositionId = composition.id;
  const sourceDurationUs = effectiveAsset.descriptor?.durationUs;
  const defaultDurationUs =
    effectiveAsset.kind === 'video' && sourceDurationUs !== undefined && sourceDurationUs > 0
      ? Math.min(sourceDurationUs, remainingUs)
      : Math.min(5_000_000, remainingUs);
  const durationUs = input.durationUs ?? defaultDurationUs;
  if (
    startUs + durationUs > composition.durationUs ||
    (effectiveAsset.kind === 'video' &&
      sourceDurationUs !== undefined &&
      durationUs > sourceDurationUs)
  ) {
    throw new CommandFailure(
      'EDIT_RANGE_INVALID',
      'The stock media placement must fit within the composition and source asset duration.',
      2,
    );
  }

  const operation: TimelineInsertAssetOperation = {
    kind: 'timeline.insertExistingAsset',
    compositionId,
    targetTrackId: targetTrack.id,
    assetId: effectiveAsset.id,
    startUs,
    durationUs,
    clipId: input.clipId,
    controllerIntentVersion: 1,
  };
  const timeline = applyEditTransaction(headWithAsset, `Place stock media ${effectiveAsset.id}`, [
    {
      type: 'timeline.insertClip',
      payload: {
        compositionId,
        trackId: targetTrack.id,
        expectedFamily: 'visual',
        clip: {
          id: input.clipId,
          kind: 'video',
          assetId: effectiveAsset.id,
          startUs,
          durationUs,
          sourceInUs: 0,
        },
      },
    },
  ]);
  const visual = addMediaPlacement(
    headWithAsset.bundle.visual,
    operation,
    stockKind,
    targetTrack,
    effectiveAsset,
  );
  return {
    bundle: { ...headWithAsset.bundle, timeline, visual },
    compositionId,
    trackId: targetTrack.id,
    clipId: input.clipId,
    startUs,
    durationUs,
  };
}
function compileEditOperation(
  head: ProjectHead,
  operation: Exclude<EditOperation, NativeLookOperation | SpeedEditOperation>,
  planId: string,
  policyDigest: EditPolicy = POLICY,
) {
  if (isScopedAppearanceOperation(operation))
    return compileScopedAppearance(head, operation, planId);
  if (operation.kind === 'media.replaceAsset') return compileMediaReplacement(head, operation);
  if (operation.kind === 'caption.setBurnIn') {
    return {
      ...head.bundle,
      visual: setCaptionBurnInPreference(head.bundle.visual, operation.enabled),
    };
  }
  if (operation.kind === 'monitor.moveVisualLayer') {
    const { visual, timeline } = head.bundle;
    const rootId = timeline.rootCompositionId;
    const root = timeline.compositions[rootId];
    if (
      operation.compositionId !== rootId ||
      visual.rootCompositionId !== rootId ||
      root === undefined
    )
      throw new CommandFailure(
        'EDIT_LAYER_SCOPE_MISMATCH',
        'The saved root, visual track, clip, and object do not identify one layer.',
        2,
      );
    if (hasOpaqueMonitorVisualLayerOrder(visual))
      throw new CommandFailure(
        'EDIT_LAYER_ORDER_OPAQUE',
        'The saved monitor layer-order document uses an unsupported version or shape.',
        2,
      );
    if (hasMalformedMonitorVisualLayerOrder(visual, timeline, operation.clipId))
      throw new CommandFailure(
        'EDIT_LAYER_ORDER_MALFORMED',
        'The saved monitor layer-order row contains malformed entries.',
        2,
      );
    const currentOrder = monitorVisualLayerOrder(
      visual,
      timeline,
      operation.clipId,
      operation.objectId,
    );
    const currentIndex = currentOrder.indexOf(operation.objectId);
    const neighborIndex = currentIndex + (operation.direction === 'forward' ? 1 : -1);
    if (currentIndex < 0)
      throw new CommandFailure(
        'EDIT_LAYER_SCOPE_MISMATCH',
        'The selected object is not a saved member of the requested root track.',
        2,
      );
    if (neighborIndex < 0 || neighborIndex >= currentOrder.length)
      throw new CommandFailure(
        'EDIT_LAYER_ORDER_BOUNDARY',
        'The selected layer is already at that end of its track order.',
        2,
      );
    const neighborObjectId = currentOrder[neighborIndex]!;
    const target = resolveEditableMonitorLayer(
      head,
      operation.trackId,
      operation.clipId,
      operation.objectId,
    );
    const neighbor = resolveEditableMonitorLayer(
      head,
      operation.trackId,
      undefined,
      neighborObjectId,
    );
    if (
      Math.max(target.clip.startUs, neighbor.clip.startUs) >=
      Math.min(
        target.clip.startUs + target.clip.durationUs,
        neighbor.clip.startUs + neighbor.clip.durationUs,
      )
    )
      throw new CommandFailure(
        'EDIT_LAYER_ORDER_UNSUPPORTED',
        'A visual layer step is supported only between overlapping visible layers.',
        2,
      );
    for (const layer of [target, neighbor]) {
      if (
        layer.classicTrack.locked === true ||
        layer.creativeTrack?.locked === true ||
        layer.deckRow?.locked === true
      )
        throw new CommandFailure(
          'EDIT_TRACK_LOCKED',
          `Unlock track "${operation.trackId}" before changing its visual order.`,
          2,
        );
    }
    const next = moveMonitorVisualLayer(
      visual,
      timeline,
      operation.clipId,
      operation.objectId,
      operation.direction,
    );
    if (next === undefined)
      throw new CommandFailure(
        'EDIT_LAYER_ORDER_BOUNDARY',
        'The selected layer is already at that end of its track order.',
        2,
      );
    return { ...head.bundle, visual: next };
  }

  if (operation.kind === 'scene.setCamera') return compileSceneCamera(head, operation);
  if (operation.kind === 'effect.addClip') return compileClipEffect(head, operation, planId);
  if (operation.kind === 'effect.reorderClip') return compileClipEffectReorder(head, operation);
  if (operation.kind === 'effect.setClipEnabled') return compileClipEffectEnabled(head, operation);
  if (
    operation.kind === 'effect.setClipAmount' ||
    operation.kind === 'effect.setClipParam' ||
    operation.kind === 'effect.removeClip'
  )
    return compileClipEffectMutation(head, operation);
  if (
    operation.kind === 'effect.setClipKeyframe' ||
    operation.kind === 'effect.removeClipKeyframe' ||
    operation.kind === 'color.setClipKeyframe' ||
    operation.kind === 'color.removeClipKeyframe'
  ) {
    const keyOperation = operation as AppearanceKeyframeOperation;
    const channel = resolveAppearanceChannel(head, keyOperation);
    return {
      ...head.bundle,
      visual: compileAppearanceKeyframe(
        head.bundle.visual,
        channel.binding,
        keyOperation,
        channel.effectId,
      ),
    };
  }

  if (operation.kind === 'graph.edge.connect') {
    const graph = head.bundle.graph;
    if (graph === undefined)
      throw new CommandFailure(
        'GRAPH_DOCUMENT_UNAVAILABLE',
        'This project has no saved workflow graph.',
        2,
      );
    const { edge } = operation;
    if (
      graph.edges.some(
        (existing) =>
          existing.fromNodeId === edge.fromNodeId &&
          existing.fromPortId === edge.fromPortId &&
          existing.toNodeId === edge.toNodeId &&
          existing.toPortId === edge.toPortId,
      )
    )
      throw new CommandFailure(
        'GRAPH_EDGE_ALREADY_CONNECTED',
        'Those graph ports are already connected.',
        2,
      );
    try {
      const next = applyGraphCommand(graph, { type: operation.kind, payload: { edge } });
      return { ...head.bundle, graph: next.graph };
    } catch (error) {
      if (error instanceof GraphCommandError)
        throw new CommandFailure(error.code, error.message, 2);
      throw error;
    }
  }

  if (operation.kind === 'audio.mixClip') {
    assertTimelineTrackEditable(head, operation.compositionId, operation.trackId);
    try {
      return compileAudioMixEdit(head, operation);
    } catch (error) {
      if (error instanceof AudioMixEditError)
        throw new CommandFailure(error.code, error.message, 2);
      throw error;
    }
  }

  if (
    operation.kind === 'caption.setSegmentText' ||
    operation.kind === 'caption.setSegmentTiming'
  ) {
    const clip = findCaptionClip(head, operation.captionClipId);
    if (clip === undefined || clip.captionDocumentId !== operation.captionDocumentId) {
      throw new CommandFailure(
        'EDIT_CAPTION_SCOPE_MISMATCH',
        'The saved caption clip no longer targets the reviewed document.',
        2,
      );
    }
    const document = head.bundle.visual.captionDocuments[operation.captionDocumentId];
    const segment = document?.segments.find((candidate) => candidate.id === operation.segmentId);
    if (document === undefined || segment === undefined) {
      throw new CommandFailure(
        'EDIT_CAPTION_TARGET_MISSING',
        'The saved caption document or segment is unavailable.',
        2,
      );
    }
    if (operation.kind === 'caption.setSegmentTiming' && operation.endUs > clip.durationUs) {
      throw new CommandFailure(
        'EDIT_CAPTION_RANGE_INVALID',
        'Caption timing must fit within its caption clip.',
        2,
      );
    }
    try {
      const result = applyCaptionProjectCommand(
        head.bundle.visual,
        operation.kind === 'caption.setSegmentText'
          ? {
              type: 'caption.setSegmentText',
              payload: {
                documentId: operation.captionDocumentId,
                segmentId: operation.segmentId,
                textOverride: operation.text,
              },
            }
          : {
              type: 'caption.setSegmentTiming',
              payload: {
                documentId: operation.captionDocumentId,
                segmentId: operation.segmentId,
                startUs: operation.startUs,
                endUs: operation.endUs,
              },
            },
      );
      return { ...head.bundle, visual: result.project };
    } catch (error) {
      throw new CommandFailure(
        'EDIT_CAPTION_COMMAND_REJECTED',
        error instanceof Error ? error.message : 'Caption edit was rejected.',
        2,
      );
    }
  }

  if (operation.kind === 'transform.setProperty') {
    return compileStaticPosition(head, operation);
  }

  if (operation.kind === 'transform.setCrop') {
    return compileMediaCrop(head, operation);
  }

  if (operation.kind === 'motion.setKeyframe' || operation.kind === 'motion.removeKeyframe') {
    if (isVisualTransformAnimationProperty(operation.propertyId))
      return compileTransformKeyframe(head, operation, policyDigest);
    if (operation.transformAuthority !== undefined || policyDigest === TRANSFORM_KEYFRAME_POLICY)
      throw new CommandFailure(
        'EDIT_PLAN_INVALID',
        'Transform authority does not match this motion operation.',
        2,
      );
    if (isTextGradientAnimationProperty(operation.propertyId)) {
      return operation.kind === 'motion.setKeyframe'
        ? compileTextGradientKeyframe(head, operation)
        : compileTextGradientKeyframeRemoval(head, operation);
    }
    return operation.kind === 'motion.setKeyframe'
      ? compileOpacityKeyframe(head, operation)
      : compileOpacityKeyframeRemoval(head, operation, policyDigest);
  }

  if (operation.kind === 'caption.splitCue' || operation.kind === 'caption.joinCue') {
    const clipMatches = Object.values(head.bundle.visual.compositions).flatMap((composition) =>
      composition.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => clip.kind === 'caption' && clip.id === operation.captionClipId)
          .map((clip) => ({ composition, track, clip })),
      ),
    );
    const selected = clipMatches[0];
    if (
      clipMatches.length !== 1 ||
      selected === undefined ||
      selected.track.kind !== 'caption' ||
      selected.clip.kind !== 'caption' ||
      selected.clip.captionDocumentId !== operation.captionDocumentId
    )
      throw new CommandFailure(
        'EDIT_CAPTION_SCOPE_MISMATCH',
        'Select one saved caption clip with the reviewed document binding.',
        2,
      );
    const documentReferences = Object.values(head.bundle.visual.compositions).flatMap(
      (composition) =>
        composition.tracks.flatMap((track) =>
          track.clips.filter(
            (clip) =>
              clip.kind === 'caption' && clip.captionDocumentId === operation.captionDocumentId,
          ),
        ),
    );
    if (documentReferences.length !== 1)
      throw new CommandFailure(
        'EDIT_CAPTION_SCOPE_MISMATCH',
        'Cue edits require a caption document owned by one unambiguous clip.',
        2,
      );
    const timelineMatches = Object.values(head.bundle.timeline.compositions).flatMap(
      (composition) =>
        composition.tracks.flatMap((track) =>
          track.clips
            .filter((clip) => clip.id === operation.captionClipId)
            .map((clip) => ({ composition, track, clip })),
        ),
    );
    const timelineMatch = timelineMatches[0];
    const rawUniversalItems = (head.bundle.visual.universalTimeline?.items ?? []).filter(
      (item) => item.id === operation.captionClipId,
    );
    const universal = rawUniversalItems[0];
    const hasNativeBinding = timelineMatches.length > 0 || rawUniversalItems.length > 0;
    const rootsAgree =
      head.bundle.timeline.rootCompositionId === head.bundle.visual.rootCompositionId &&
      selected.composition.id === head.bundle.visual.rootCompositionId;
    if (
      !rootsAgree ||
      (hasNativeBinding &&
        (timelineMatches.length !== 1 ||
          timelineMatch?.composition.id !== selected.composition.id ||
          timelineMatch.clip.kind !== 'video' ||
          timelineMatch.clip.assetId !== 'joy-caption-layer' ||
          stringRecord(head.bundle.visual.pluginData['joy.timelineElementKinds'])?.[
            operation.captionClipId
          ] !== 'caption' ||
          rawUniversalItems.length > 1 ||
          (universal !== undefined &&
            (universal.compositionId !== timelineMatch.composition.id ||
              universal.trackId !== timelineMatch.track.id ||
              universal.source.kind !== 'caption' ||
              universal.source.id !== operation.captionDocumentId ||
              universal.startUs !== timelineMatch.clip.startUs ||
              universal.durationUs !== timelineMatch.clip.durationUs)) ||
          selected.clip.startUs !== timelineMatch.clip.startUs ||
          selected.clip.durationUs !== timelineMatch.clip.durationUs))
    )
      throw new CommandFailure(
        'EDIT_CAPTION_SCOPE_MISMATCH',
        'The Classic timeline, render clip, and canonical caption binding do not agree.',
        2,
      );
    const authoritativeTrackId = timelineMatch?.track.id ?? selected.track.id;
    const deck = head.bundle.visual.timelineTrackDeck?.rows.find(
      (row) =>
        row.compositionId === selected.composition.id && row.trackId === authoritativeTrackId,
    );
    if (
      selected.track.locked === true ||
      timelineMatch?.track.locked === true ||
      deck?.locked === true
    )
      throw new CommandFailure(
        'EDIT_TRACK_LOCKED',
        `Unlock track "${authoritativeTrackId}" before editing it.`,
        2,
      );
    const document = head.bundle.visual.captionDocuments[operation.captionDocumentId];
    if (document === undefined || document.id !== operation.captionDocumentId)
      throw new CommandFailure(
        'EDIT_CAPTION_TARGET_MISSING',
        'The caption document is unavailable or has a mismatched ID.',
        2,
      );
    if (document.segments.some((cue) => cue.endUs > selected.clip.durationUs))
      throw new CommandFailure(
        'EDIT_CAPTION_RANGE_INVALID',
        'A saved caption cue extends beyond its native caption clip.',
        2,
      );
    let nextDocument: typeof document;
    if (operation.kind === 'caption.splitCue') {
      const edit = splitCaptionCue(
        document,
        operation.cueId,
        operation.text,
        operation.caretUtf16,
        operation.nextCueId,
      );
      if (edit === undefined)
        throw new CommandFailure(
          'EDIT_CAPTION_CUE_INVALID',
          'The cue cannot be split at that grapheme-safe caret position.',
          2,
        );
      nextDocument = edit.document;
    } else {
      const current = document.segments.find((segment) => segment.id === operation.cueId);
      const expectedPrevious =
        current === undefined
          ? undefined
          : document.segments
              .map((segment, index) => ({ segment, index }))
              .filter(
                ({ segment }) => segment.id !== current.id && segment.startUs < current.startUs,
              )
              .sort(
                (left, right) =>
                  right.segment.startUs - left.segment.startUs || right.index - left.index,
              )[0]?.segment;
      if (expectedPrevious?.id !== operation.previousCueId)
        throw new CommandFailure(
          'EDIT_CAPTION_SCOPE_MISMATCH',
          'The reviewed previous cue is not the actual predecessor of the selected cue.',
          2,
        );
      const edit = mergeCaptionCueWithPrevious(document, operation.cueId, operation.text);
      if (edit === undefined)
        throw new CommandFailure(
          'EDIT_CAPTION_CUE_INVALID',
          'The selected cue cannot be joined.',
          2,
        );
      nextDocument = edit.document;
    }
    return {
      ...head.bundle,
      visual: {
        ...head.bundle.visual,
        captionDocuments: {
          ...head.bundle.visual.captionDocuments,
          [operation.captionDocumentId]: nextDocument,
        },
      },
    };
  }

  if (operation.kind === 'color.setClipGrade') {
    return compileClipGrade(head, operation);
  }

  if (operation.kind === 'text.setContent') {
    const result = compileTextContentEdit(head.bundle.visual, operation);
    if (!result.ok) throw new CommandFailure(result.error.code, result.error.message, 2);
    return { ...head.bundle, visual: result.document };
  }

  if (operation.kind === 'text.setStyle') {
    const result = compileTextStyleEdit(head.bundle.visual, operation);
    if (!result.ok) throw new CommandFailure(result.error.code, result.error.message, 2);
    return { ...head.bundle, visual: result.document };
  }

  if (operation.kind === 'text.insertTemplate') {
    return compileTitleInsertion(head, operation, planId);
  }

  if (isTransitionOperation(operation)) return compileTransitionEdit(head, operation, planId);

  if (operation.kind === 'timeline.splitClip') {
    return compileTimelineSplit(head, operation);
  }

  if (operation.kind === 'timeline.removeClip') {
    return compileTimelineRemove(head, operation);
  }

  if (operation.kind === 'visualObject.remove') {
    return compileVisualObjectRemove(head, operation);
  }

  if (operation.kind === 'timeline.setClipRate') return compileTimelineRate(head, operation);
  if (operation.kind === 'timeline.toggleClipReverse')
    return compileTimelineReverse(head, operation);
  if (operation.kind === 'timeline.freezeFrame') return compileTimelineFreeze(head, operation);
  if (operation.kind === 'timeline.duplicateClip') return compileTimelineDuplicate(head, operation);

  if (operation.kind === 'timeline.trimClip') {
    if (operation.newEndUs <= operation.newStartUs)
      throw new CommandFailure('EDIT_RANGE_INVALID', 'Clip end must be after its start.', 2);
    assertTimelineTrackEditable(head, operation.compositionId, operation.trackId);
    const commands: SpikeCommand[] = [
      {
        type: 'timeline.trimClipStart',
        payload: {
          compositionId: operation.compositionId,
          trackId: operation.trackId,
          clipId: operation.clipId,
          newStartUs: operation.newStartUs,
        },
      },
      {
        type: 'timeline.trimClipEnd',
        payload: {
          compositionId: operation.compositionId,
          trackId: operation.trackId,
          clipId: operation.clipId,
          newEndUs: operation.newEndUs,
        },
      },
    ];
    const timeline = applyEditTransaction(head, `Trim ${operation.clipId}`, commands);
    return {
      ...head.bundle,
      timeline,
      visual: updateVisualClipTiming(
        head.bundle.visual,
        timeline,
        operation.compositionId,
        operation.trackId,
        operation.clipId,
      ),
    };
  }

  if (operation.kind === 'timeline.moveClip') {
    if (operation.targetTrackId !== operation.sourceTrackId) {
      throw new CommandFailure(
        'EDIT_OPERATION_REJECTED',
        'timeline.moveClip cannot move a clip across tracks; targetTrackId must match sourceTrackId.',
        2,
      );
    }
    assertTimelineTrackEditable(head, operation.compositionId, operation.sourceTrackId);
    const commands: SpikeCommand[] = [
      {
        type: 'timeline.moveClip',
        payload: {
          compositionId: operation.compositionId,
          trackId: operation.sourceTrackId,
          clipId: operation.clipId,
          newStartUs: operation.newStartUs,
        },
      },
    ];
    const timeline = applyEditTransaction(head, `Move ${operation.clipId}`, commands);
    return {
      ...head.bundle,
      timeline,
      visual: updateVisualClipTiming(
        head.bundle.visual,
        timeline,
        operation.compositionId,
        operation.sourceTrackId,
        operation.clipId,
      ),
    };
  }

  if (operation.kind === 'timeline.addTrack') {
    const composition = head.bundle.timeline.compositions[operation.compositionId];
    const visual = head.bundle.visual;
    const creative = visual.compositions[operation.compositionId];
    if (
      composition === undefined ||
      creative === undefined ||
      operation.compositionId !== head.bundle.timeline.rootCompositionId ||
      operation.compositionId !== visual.rootCompositionId
    )
      throw new CommandFailure(
        'EDIT_TRACK_DECK_MISMATCH',
        'The saved root timeline is unavailable.',
        2,
      );
    const deckRows = (visual.timelineTrackDeck?.rows ?? []).filter(
      ({ compositionId }) => compositionId === operation.compositionId,
    );
    const deck = deckRows.map(({ trackId: id, order, family }) => ({ id, order, family }));
    const existing = [...composition.tracks, ...creative.tracks, ...deck];
    if (existing.some(({ id }) => id === operation.trackId))
      throw new CommandFailure('EDIT_TRACK_ID_COLLISION', 'Choose an unused track ID.', 2);
    const knownAudioIds = new Set<string>();
    for (const track of composition.tracks) {
      if (track.family === 'audio' || (track.kind as string) === 'audio')
        knownAudioIds.add(track.id);
    }
    for (const track of creative.tracks) {
      if (track.family === 'audio' || (track.kind as string) === 'audio')
        knownAudioIds.add(track.id);
    }
    for (const row of deckRows) {
      if (row.family === 'audio') knownAudioIds.add(row.trackId);
    }
    const isAudioEntry = (entry: {
      readonly id: string;
      readonly family?: string;
      readonly kind?: string;
    }): boolean =>
      entry.family === 'audio' || entry.kind === 'audio' || knownAudioIds.has(entry.id);
    const order =
      existing.reduce((highest, track) => {
        const entryIsAudio = isAudioEntry(track);
        if (operation.family === 'audio' ? !entryIsAudio : entryIsAudio) return highest;
        return Math.max(highest, track.order);
      }, -1) + 1;
    if (!Number.isSafeInteger(order))
      throw new CommandFailure(
        'EDIT_TRACK_DECK_MISMATCH',
        'The saved track order cannot be extended.',
        2,
      );
    const timeline = applyEditTransaction(head, `Add ${operation.name}`, [
      {
        type: 'timeline.addTrack',
        payload: {
          compositionId: operation.compositionId,
          track: {
            id: operation.trackId,
            kind: 'video',
            family: operation.family,
            name: operation.name,
            order,
            enabled: true,
            clips: [],
          },
        },
      },
    ]);
    return {
      ...head.bundle,
      timeline,
      visual: updateTrackMetadata(visual, timeline, operation.compositionId, [operation.trackId]),
    };
  }

  if (operation.kind === 'timeline.setTrackLabelColor') {
    try {
      return compilePreparedTrackColor(head.bundle, operation);
    } catch (error) {
      if (error instanceof PreparedTrackColorPreviewError)
        throw new CommandFailure(error.code, error.message, 2);
      throw error;
    }
  }

  if (operation.kind === 'track.setFlag') {
    const targetTrack = head.bundle.timeline.compositions[operation.compositionId]?.tracks.find(
      (track) => track.id === operation.trackId,
    );
    const deckRow = head.bundle.visual.timelineTrackDeck?.rows.find(
      (row) => row.compositionId === operation.compositionId && row.trackId === operation.trackId,
    );
    const creativeTrack = head.bundle.visual.compositions[operation.compositionId]?.tracks.find(
      (track) => track.id === operation.trackId,
    );
    if (targetTrack === undefined && operation.field === 'solo') {
      if (deckRow === undefined && creativeTrack === undefined)
        throw new CommandFailure('EDIT_TARGET_MISSING', 'The saved track is unavailable.', 2);
      return {
        ...head.bundle,
        visual: updateTrackSoloMetadata(
          head.bundle.visual,
          head.bundle.timeline,
          operation.compositionId,
          operation.trackId,
          operation.value,
        ),
      };
    }
    if (operation.field === 'muted' && targetTrack?.family !== 'audio') {
      throw new CommandFailure(
        'EDIT_TRACK_FAMILY_MISMATCH',
        'Track mute is supported only for audio tracks.',
        2,
      );
    }
    const command: SpikeCommand =
      operation.field === 'locked'
        ? {
            type: 'timeline.setTrackLocked',
            payload: {
              compositionId: operation.compositionId,
              trackId: operation.trackId,
              locked: operation.value,
            },
          }
        : operation.field === 'muted'
          ? {
              type: 'timeline.setTrackMuted',
              payload: {
                compositionId: operation.compositionId,
                trackId: operation.trackId,
                muted: operation.value,
              },
            }
          : operation.field === 'solo'
            ? {
                type: 'timeline.setTrackSolo',
                payload: {
                  compositionId: operation.compositionId,
                  trackId: operation.trackId,
                  solo: operation.value,
                },
              }
            : {
                type: 'property.setTrackEnabled',
                payload: {
                  compositionId: operation.compositionId,
                  trackId: operation.trackId,
                  enabled: operation.value,
                },
              };
    const timeline = applyEditTransaction(head, `Set ${operation.field} on ${operation.trackId}`, [
      command,
    ]);
    return {
      ...head.bundle,
      timeline,
      visual:
        operation.field === 'muted'
          ? head.bundle.visual
          : operation.field === 'solo'
            ? updateTrackSoloMetadata(
                head.bundle.visual,
                timeline,
                operation.compositionId,
                operation.trackId,
                operation.value,
              )
            : updateTrackMetadata(
                head.bundle.visual,
                timeline,
                operation.compositionId,
                [operation.trackId],
                [operation.field === 'locked' ? 'locked' : 'enabled'],
              ),
    };
  }

  if (operation.kind === 'track.reorder') {
    const timelineTrackIds = new Set(
      head.bundle.timeline.compositions[operation.compositionId]?.tracks.map((track) => track.id) ??
        [],
    );
    const externalDeckRow = head.bundle.visual.timelineTrackDeck?.rows.some(
      (row) => row.compositionId === operation.compositionId && !timelineTrackIds.has(row.trackId),
    );
    if (externalDeckRow) {
      throw new CommandFailure(
        'EDIT_TRACK_DECK_MISMATCH',
        'The saved editor deck includes rows outside this native timeline; reorder was refused.',
        2,
      );
    }
    const command: SpikeCommand = {
      type: 'timeline.reorderTracks',
      payload: {
        compositionId: operation.compositionId,
        orders: operation.trackIds.map((trackId, newOrder) => ({ trackId, newOrder })),
      },
    };
    const timeline = applyEditTransaction(head, 'Reorder timeline tracks', [command]);
    return {
      ...head.bundle,
      timeline,
      visual: updateTrackMetadata(
        head.bundle.visual,
        timeline,
        operation.compositionId,
        operation.trackIds,
        ['order'],
      ),
    };
  }

  const asset = head.bundle.visual.assets[operation.assetId];
  if (
    asset === undefined ||
    (asset.kind !== 'audio' && asset.kind !== 'image' && asset.kind !== 'video') ||
    (asset.kind === 'video' &&
      (asset.descriptor?.mimeType !== 'video/mp4' ||
        !Number.isSafeInteger(asset.descriptor.durationUs) ||
        (asset.descriptor.durationUs ?? 0) <= 0))
  )
    throw new CommandFailure(
      'EDIT_ASSET_UNAVAILABLE',
      'Choose registered audio, a supported still image, or MP4 video with a known source duration.',
      2,
    );
  const family = asset.kind === 'audio' ? 'audio' : 'visual';
  const composition = head.bundle.timeline.compositions[operation.compositionId];
  const targetTrack = composition?.tracks.find((track) => track.id === operation.targetTrackId);
  if (
    composition === undefined ||
    targetTrack === undefined ||
    (targetTrack.family ?? 'visual') !== family
  )
    throw new CommandFailure(
      'EDIT_MEDIA_TRACK_MISMATCH',
      asset.kind === 'audio'
        ? 'Audio requires an audio timeline track.'
        : asset.kind === 'image'
          ? 'A still image requires a visual timeline track.'
          : 'Video requires a visual timeline track.',
      2,
    );
  assertPreparedMediaTrackEditable(
    head,
    operation.compositionId,
    operation.targetTrackId,
    operation.controllerIntentVersion === 1,
  );
  if (
    operation.startUs + operation.durationUs > composition.durationUs ||
    (asset.descriptor?.durationUs !== undefined &&
      operation.durationUs > asset.descriptor.durationUs)
  )
    throw new CommandFailure(
      'EDIT_RANGE_INVALID',
      'The media placement must fit within the composition and source asset duration.',
      2,
    );
  const commands: SpikeCommand[] = [
    {
      type: 'timeline.insertClip',
      payload: {
        compositionId: operation.compositionId,
        trackId: operation.targetTrackId,
        expectedFamily: family,
        clip: {
          id: operation.clipId,
          kind: 'video',
          assetId: operation.assetId,
          startUs: operation.startUs,
          durationUs: operation.durationUs,
          sourceInUs: 0,
        },
      },
    },
  ];
  const timeline = applyEditTransaction(head, `Place media ${operation.assetId}`, commands);
  return {
    ...head.bundle,
    timeline,
    visual: addMediaPlacement(head.bundle.visual, operation, asset.kind, targetTrack, asset),
  };
}

export function compileTitleInsertion(
  head: ProjectHead,
  operation: TextInsertTemplateOperation,
  planId: string,
): ProjectDocumentBundle {
  try {
    return compilePreparedTitle(head, operation, planId);
  } catch (error) {
    if (error instanceof PreparedEditError) throw new CommandFailure(error.code, error.message, 2);
    throw error;
  }
}

function resolveStaticTransformObject(
  head: ProjectHead,
  operation: StaticPositionOperation | MediaCropOperation,
): VisualObjectV1 {
  const visual = head.bundle.visual;
  const timeline = head.bundle.timeline;
  const rootId = timeline.rootCompositionId;
  const object = visual.visualObjects[operation.objectId];
  const composition = timeline.compositions[rootId];
  const track = composition?.tracks.find((candidate) => candidate.id === operation.trackId);
  const visualComposition = visual.compositions[rootId];
  const visualTrack = visualComposition?.tracks.find(
    (candidate) => candidate.id === operation.trackId,
  );
  const clipMatches = Object.values(timeline.compositions).flatMap((comp) =>
    comp.tracks.flatMap((candidate) =>
      candidate.clips
        .filter((clip) => clip.id === operation.clipId)
        .map((clip) => ({ comp, track: candidate, clip })),
    ),
  );
  if (object === undefined)
    throw new CommandFailure(
      'EDIT_MOTION_TARGET_MISSING',
      'The saved visual object is unavailable.',
      2,
    );
  if (
    visual.rootCompositionId !== rootId ||
    composition === undefined ||
    clipMatches.length !== 1 ||
    clipMatches[0]?.comp.id !== rootId ||
    clipMatches[0]?.track.id !== operation.trackId
  )
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The object, clip, track, and saved roots do not identify one root layer.',
      2,
    );
  const selectedClip = clipMatches[0]?.clip;
  const mediaKind =
    selectedClip?.kind === 'video' ? visual.assets[selectedClip.assetId]?.kind : undefined;
  const isCrop = operation.kind === 'transform.setCrop';
  const isPictureController =
    selectedClip?.kind === 'video' &&
    object.assetId === selectedClip.assetId &&
    ((mediaKind === 'image' && object.kind === 'image') ||
      (mediaKind === 'video' && object.kind === 'null'));
  if (
    object.parentId !== undefined ||
    object.kind === 'camera' ||
    (isCrop ? !isPictureController : object.kind === 'null') ||
    visualComposition?.activeCameraId !== undefined
  )
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      isCrop
        ? 'Cropping requires an unparented picture controller without an active camera.'
        : 'Static positioning requires an unparented non-camera layer without an active camera.',
      2,
    );
  const clipObjects = stringRecord(visual.pluginData['joy.clipObjects']) ?? {};
  const objectBindings = Object.entries(clipObjects).filter(
    ([, ownerId]) => ownerId === operation.objectId,
  );
  const requestedClipObject = clipObjects[operation.clipId];
  const allItems = normalizeUniversalTimeline(visual).document.items;
  const selectedItems = allItems.filter((item) => item.id === operation.clipId);
  const ownerItems = allItems.filter(
    (item) => item.source.kind === 'object' && item.source.id === operation.objectId,
  );
  const selectedCanonicalConflict = selectedItems.some((item) => {
    const exactObjectSource =
      item.source.kind === 'object' && item.source.id === operation.objectId;
    const exactPictureAssetSource =
      item.source.kind === 'asset' &&
      selectedClip?.kind === 'video' &&
      item.source.id === selectedClip.assetId &&
      isPictureController &&
      (isCrop || mediaKind === 'image') &&
      requestedClipObject === operation.objectId;
    return (
      item.compositionId !== rootId ||
      item.trackId !== operation.trackId ||
      (!exactObjectSource && !exactPictureAssetSource)
    );
  });
  const bindingConflict =
    selectedItems.length > 1 ||
    selectedCanonicalConflict ||
    objectBindings.some(([clipId]) => clipId !== operation.clipId) ||
    (requestedClipObject !== undefined && requestedClipObject !== operation.objectId) ||
    ownerItems.some(
      (item) =>
        item.id !== operation.clipId ||
        item.compositionId !== rootId ||
        item.trackId !== operation.trackId,
    );
  if (
    bindingConflict ||
    (requestedClipObject !== operation.objectId && (isCrop || selectedItems.length !== 1))
  )
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'Every saved object binding must identify only the selected clip and track.',
      2,
    );
  if (track === undefined)
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The selected timeline track is unavailable.',
      2,
    );
  if (
    isCrop &&
    selectedClip?.kind === 'video' &&
    (mediaKind === 'image' || mediaKind === 'video')
  ) {
    if (
      track.family === 'audio' ||
      visualTrack?.family === 'audio' ||
      visualTrack?.kind === 'audio'
    )
      throw new CommandFailure(
        'EDIT_MOTION_SCOPE_MISMATCH',
        'The saved picture crop cannot target an audio row.',
        2,
      );
    assertMediaCropProjections(visual, operation, rootId, selectedClip, mediaKind);
  }
  if (
    track.locked ||
    visualTrack?.locked ||
    visual.timelineTrackDeck?.rows.find(
      (row) => row.compositionId === rootId && row.trackId === operation.trackId,
    )?.locked
  )
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      isCrop
        ? `Unlock track "${operation.trackId}" before cropping its picture.`
        : `Unlock track "${operation.trackId}" before positioning its object.`,
      2,
    );
  return object;
}

function assertMediaCropProjections(
  visual: ProjectHead['bundle']['visual'],
  operation: MediaCropOperation,
  rootId: string,
  native: Extract<Track['clips'][number], { kind: 'video' }>,
  mediaKind: 'image' | 'video',
): void {
  const matchesWindow = (part: {
    readonly startUs: number;
    readonly durationUs: number;
    readonly sourceInUs?: number;
  }) =>
    part.startUs === native.startUs &&
    part.durationUs === native.durationUs &&
    (part.sourceInUs ?? 0) === native.sourceInUs;
  const creativeMatches = Object.values(visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === operation.clipId)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  const [creative] = creativeMatches;
  if (
    creativeMatches.length > 1 ||
    (creative !== undefined &&
      (creative.composition.id !== rootId ||
        creative.track.id !== operation.trackId ||
        creative.track.kind !== 'video' ||
        creative.track.family === 'audio' ||
        creative.clip.kind !== 'video' ||
        creative.clip.assetId !== native.assetId ||
        !matchesWindow(creative.clip)))
  )
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The creative picture projection disagrees with the selected native clip.',
      2,
    );
  if (creative?.track.locked)
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      'Unlock the saved picture track before cropping.',
      2,
    );

  const mediaHint = projectMetadataRecord(visual.pluginData['joy.clipMediaKinds'])?.[native.id];
  const elementHint = projectMetadataRecord(visual.pluginData['joy.timelineElementKinds'])?.[
    native.id
  ];
  if (
    (mediaHint !== undefined && mediaHint !== mediaKind) ||
    (elementHint !== undefined && elementHint !== mediaKind && elementHint !== 'video')
  )
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The saved clip kind conflicts with its picture asset.',
      2,
    );

  if (visual.universalTimeline === undefined) return;
  const items = visual.universalTimeline.items.filter((item) => item.id === operation.clipId);
  const [item] = items;
  const exactPictureSource =
    item?.source.kind === 'asset' &&
    item.source.id === native.assetId &&
    (item.elementKind === 'video' || (mediaKind === 'image' && item.elementKind === 'image'));
  const exactStillController =
    mediaKind === 'image' &&
    item?.elementKind === 'image' &&
    item.source.kind === 'object' &&
    item.source.id === operation.objectId;
  if (
    items.length !== 1 ||
    item === undefined ||
    item.compositionId !== rootId ||
    item.trackId !== operation.trackId ||
    !matchesWindow(item) ||
    (!exactPictureSource && !exactStillController)
  )
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The universal timeline picture disagrees with the selected native clip.',
      2,
    );
}

function compileMediaCrop(head: ProjectHead, operation: MediaCropOperation) {
  const visual = head.bundle.visual;
  const object = resolveStaticTransformObject(head, operation);
  if (Reflect.get(object, 'locked') === true)
    throw new CommandFailure('EDIT_TRACK_LOCKED', 'The target object is locked.', 2);
  const animatedCrop = Object.values(visual.propertyAnimations ?? {}).some(
    ({ binding }) =>
      binding.ownerKind === 'visual-object' &&
      binding.ownerId === object.id &&
      (binding.propertyId === 'crop' || binding.propertyId === 'visual.transform.crop'),
  );
  if (animatedCrop)
    throw new CommandFailure('EDIT_MOTION_UNSUPPORTED', 'The picture crop has saved animation.', 2);
  const cropped = applyVisualObjectProjectCommand(visual, {
    type: 'object.setCrop',
    payload: { objectId: object.id, crop: operation.crop },
  });
  return { ...head.bundle, visual: cropped.project };
}

function compileStaticPosition(head: ProjectHead, operation: StaticPositionOperation) {
  const visual = head.bundle.visual;
  const object = resolveStaticTransformObject(head, operation);
  const v2Channels =
    operation.propertyId === 'x' || operation.propertyId === 'y'
      ? [operation.propertyId, 'visual.transform.position']
      : operation.propertyId === 'scaleX' || operation.propertyId === 'scaleY'
        ? [operation.propertyId, 'visual.transform.scale']
        : [operation.propertyId, 'visual.transform.rotation'];
  const animated = Object.values(visual.propertyAnimations ?? {}).some(
    (animation) =>
      animation.binding.ownerKind === 'visual-object' &&
      animation.binding.ownerId === operation.objectId &&
      v2Channels.includes(animation.binding.propertyId),
  );
  const legacyAnimated = v2Channels.some(
    (channel) =>
      object.animations?.[channel as keyof NonNullable<typeof object.animations>] !== undefined,
  );
  const expressionActive =
    Object.values(object.expressions ?? {}).some(
      (source) => typeof source === 'string' && source.length > 0,
    ) ||
    ((operation.propertyId === 'x' || operation.propertyId === 'y') &&
      object.spatialPath !== undefined);
  const externallyReferenced = Object.values(visual.visualObjects).some((candidate) =>
    Object.values(candidate.expressions ?? {}).some((source) => {
      if (typeof source !== 'string' || source.length === 0) return false;
      const { compiled } = compileExpression(source);
      return (
        compiled?.references.some(
          (reference) =>
            reference.objectId === operation.objectId &&
            reference.property === operation.propertyId,
        ) ?? false
      );
    }),
  );
  if (animated || legacyAnimated || expressionActive || externallyReferenced)
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'Static positioning cannot rewrite active transform animation or expressions.',
      2,
    );
  if (Reflect.get(object as object, 'locked') === true)
    throw new CommandFailure('EDIT_TRACK_LOCKED', 'The target object is locked.', 2);
  return {
    ...head.bundle,
    visual: {
      ...visual,
      visualObjects: {
        ...visual.visualObjects,
        [operation.objectId]: {
          ...object,
          transform: { ...object.transform, [operation.propertyId]: operation.value },
        },
      },
    },
  };
}

function keyframeTargetObject(head: ProjectHead, objectId: string): VisualObjectV1 {
  const object = head.bundle.visual.visualObjects[objectId];
  if (object === undefined) {
    throw new CommandFailure(
      'EDIT_MOTION_TARGET_MISSING',
      'The saved visual object is unavailable.',
      2,
    );
  }
  if (object.parentId !== undefined) {
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'Keyframes in this route require a root visual object.',
      2,
    );
  }
  if (object.kind === 'null' || object.kind === 'camera') {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'Null and camera controllers are not rendered keyframe targets.',
      2,
    );
  }
  return object;
}

function validateRootKeyframeScope(
  head: ProjectHead,
  objectId: string,
  object: VisualObjectV1 = keyframeTargetObject(head, objectId),
  requireOwner = false,
): void {
  const visual = head.bundle.visual;
  const rootCompositionId = visual.rootCompositionId;
  if (
    object.id !== objectId ||
    rootCompositionId !== head.bundle.timeline.rootCompositionId ||
    visual.compositions[rootCompositionId] === undefined ||
    head.bundle.timeline.compositions[rootCompositionId] === undefined
  )
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The saved render and timeline roots do not match.',
      2,
    );
  const documents = { visual, timeline: head.bundle.timeline };
  const owners = visualObjectOwnerTracks(documents, objectId);
  if (owners.some((owner) => owner.compositionId !== rootCompositionId))
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The visual object is used outside the root composition.',
      2,
    );
  try {
    assertVisualObjectOwnerLocks(documents, objectId);
  } catch (error) {
    if (error instanceof VisualObjectOwnerLockError)
      throw new CommandFailure(
        error.code === 'locked' ? 'EDIT_TRACK_LOCKED' : 'EDIT_MOTION_TARGET_MISSING',
        error.message,
        2,
      );
    throw error;
  }

  // The native route additionally requires each mapped clip to have one
  // available Classic root owner. Desktop's shared lock fence has no such
  // root-only policy and remains usable for nested/project-only authoring.
  for (const [clipId, ownerId] of Object.entries(
    stringRecord(visual.pluginData['joy.clipObjects']),
  )) {
    if (ownerId !== objectId) continue;
    const clipUse = findTimelineClip(head, clipId);
    if (clipUse === undefined || clipUse.compositionId !== rootCompositionId)
      throw new CommandFailure(
        'EDIT_MOTION_SCOPE_MISMATCH',
        'The object is bound to an unavailable clip or a non-root composition.',
        2,
      );
  }
  for (const owner of owners) {
    const timelineTrack = head.bundle.timeline.compositions[owner.compositionId]?.tracks.find(
      (track) => track.id === owner.trackId,
    );
    if (timelineTrack === undefined)
      throw new CommandFailure(
        'EDIT_MOTION_SCOPE_MISMATCH',
        'The object’s timeline track is unavailable.',
        2,
      );
  }
  if (requireOwner && owners.length === 0)
    throw new CommandFailure(
      'EDIT_MOTION_SCOPE_MISMATCH',
      'The transform target has no rendered root owner.',
      2,
    );
}

function withTransformAnimationErrors<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof VisualTransformAnimationError) {
      const codes = {
        'target-missing': 'EDIT_MOTION_TARGET_MISSING',
        unsupported: 'EDIT_MOTION_UNSUPPORTED',
        'range-invalid': 'EDIT_MOTION_RANGE_INVALID',
        'keyframe-not-found': 'EDIT_MOTION_KEYFRAME_NOT_FOUND',
        'alias-reactivation': 'EDIT_MOTION_ALIAS_REACTIVATION',
      } as const;
      throw new CommandFailure(codes[error.code], error.message, 2);
    }
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      error instanceof Error
        ? error.message
        : 'The transform animation could not be edited safely.',
      2,
    );
  }
}

function transformAuthorityFor(
  head: ProjectHead,
  objectId: string,
  property: VisualTransformAnimationProperty,
): VisualTransformAnimationAuthority {
  validateRootKeyframeScope(head, objectId, undefined, true);
  return withTransformAnimationErrors(
    () => resolveVisualTransformAnimation(head.bundle.visual, objectId, property).authority,
  );
}

function readTransformKeyframes(
  head: ProjectHead,
  projectId: string,
  objectId: string,
  property: VisualTransformAnimationProperty,
) {
  const resolved = withTransformAnimationErrors(() =>
    resolveVisualTransformAnimation(head.bundle.visual, objectId, property),
  );
  const keyframes = [...(resolved.curve?.keyframes ?? [])].sort((a, b) => a.timeUs - b.timeUs);
  if (keyframes.length > 512)
    throw new CommandFailure(
      'EDIT_MOTION_KEYFRAME_LIMIT',
      'The transform curve exceeds the 512-key read limit.',
      2,
    );
  return {
    version: 1,
    kind: 'property-keyframe-list',
    projectId,
    objectId,
    propertyId: property,
    baseRevision: head.revision,
    authority: resolved.authority,
    valueKind: resolved.valueKind,
    units:
      property === 'x' || property === 'y'
        ? 'pixels'
        : property === 'rotationDeg'
          ? 'degrees'
          : 'factor',
    bounds:
      property === 'x' || property === 'y'
        ? { min: -100000, max: 100000 }
        : property === 'rotationDeg'
          ? { min: -3600, max: 3600 }
          : { min: 0.001, max: 1000 },
    keyframes: keyframes.map((keyframe) => ({
      id: property + '@' + keyframe.timeUs,
      timeUs: keyframe.timeUs,
      value: keyframe.value,
      interpolation: keyframe.interpolation,
      ...(keyframe.bezier === undefined ? {} : { bezier: keyframe.bezier }),
    })),
  };
}

function compileTransformKeyframe(
  head: ProjectHead,
  operation: MotionSetKeyframeOperation | MotionRemoveKeyframeOperation,
  policyDigest: EditPolicy,
) {
  if (
    policyDigest !== TRANSFORM_KEYFRAME_POLICY ||
    !isVisualTransformAnimationProperty(operation.propertyId) ||
    !isVisualTransformAnimationAuthority(operation.transformAuthority)
  )
    throw new CommandFailure(
      'EDIT_PLAN_INVALID',
      'A transform keyframe needs its reviewed target authority and policy.',
      2,
    );
  validateRootKeyframeScope(head, operation.objectId, undefined, true);
  const property = operation.propertyId;
  return withTransformAnimationErrors(() => {
    const compiled = compileVisualTransformAnimationEdit(
      head.bundle.visual,
      operation.objectId,
      property,
      operation.kind === 'motion.setKeyframe'
        ? {
            kind: 'set',
            timeUs: operation.timeUs,
            value: operation.value,
            ...(operation.interpolation === undefined
              ? {}
              : { interpolation: operation.interpolation }),
            ...(operation.bezier === undefined ? {} : { bezier: operation.bezier }),
          }
        : { kind: 'remove', timeUs: operation.timeUs },
    );
    if (
      !visualTransformAnimationAuthoritiesEqual(compiled.authority, operation.transformAuthority!)
    )
      throw new CommandFailure(
        'EDIT_PLAN_INVALID',
        'The reviewed transform target no longer matches its effective saved binding.',
        2,
      );
    const visual = compiled.commands.reduce(
      (current, command) => applyVisualObjectProjectCommand(current, command).project,
      head.bundle.visual,
    );
    return { ...head.bundle, visual };
  });
}

function compileOpacityKeyframe(head: ProjectHead, operation: MotionSetKeyframeOperation) {
  const visual = head.bundle.visual;
  const object = keyframeTargetObject(head, operation.objectId);
  if (operation.propertyId !== 'opacity') {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'This native route supports opacity, x, y, scaleX, scaleY, and rotationDeg keyframes.',
      2,
    );
  }
  if (
    !Number.isInteger(operation.timeUs) ||
    operation.timeUs < 0 ||
    operation.timeUs > 86_400_000_000 ||
    !Number.isFinite(operation.value) ||
    operation.value < 0 ||
    operation.value > 1
  )
    throw new CommandFailure(
      'EDIT_MOTION_RANGE_INVALID',
      'Opacity keyframes require a time from 0 to 86400 seconds and a value from 0 to 1.',
      2,
    );

  validateRootKeyframeScope(head, operation.objectId, object);

  const bindings = opacityBindings(operation.objectId);
  const binding = bindings.short;
  const normalized = normalizePropertyAnimations(visual.propertyAnimations);
  if (normalized.diagnostics.length > 0) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'The project contains malformed property animation data that this edit cannot safely rewrite.',
      2,
    );
  }
  const key = canonicalBindingKey(bindings.short);
  const current = normalized.animations[key];
  if (current !== undefined && current.value.kind !== 'scalar') {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'The existing opacity animation is not a scalar curve.',
      2,
    );
  }
  const legacy = readLegacyPropertyAnimation(visual, bindings.short);
  const currentCurve = current?.value.kind === 'scalar' ? current.value.curve : legacy?.curve;
  const existingKey = currentCurve?.keyframes.find(
    (keyframe) => keyframe.timeUs === operation.timeUs,
  );
  const resolvedInterpolation =
    operation.interpolation ?? existingKey?.interpolation ?? ('linear' as const);
  const resolvedBezier =
    operation.bezier ??
    (operation.interpolation === undefined || operation.interpolation === existingKey?.interpolation
      ? existingKey?.bezier
      : undefined);
  const keyframe = {
    timeUs: operation.timeUs,
    value: operation.value,
    interpolation: resolvedInterpolation,
    ...(resolvedBezier === undefined ? {} : { bezier: resolvedBezier }),
  };
  const hasExistingAnimation = current !== undefined || legacy !== undefined;
  const command = !hasExistingAnimation
    ? {
        type: 'propertyAnimation.replace' as const,
        payload: {
          binding,
          value: {
            kind: 'scalar' as const,
            curve: {
              keyframes: [keyframe],
            },
          },
        },
      }
    : {
        type: 'propertyAnimation.setKey' as const,
        payload: {
          binding,
          key: {
            kind: 'scalar' as const,
            keyframe,
          },
        },
      };
  try {
    const result = applyPropertyAnimationCommand(visual, command);
    return { ...head.bundle, visual: result.project };
  } catch (error) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      error instanceof Error ? error.message : 'The opacity animation could not be updated safely.',
      2,
    );
  }
}

function compileOpacityKeyframeRemoval(
  head: ProjectHead,
  operation: MotionRemoveKeyframeOperation,
  policyDigest: EditPolicy,
) {
  if (
    !Number.isInteger(operation.timeUs) ||
    operation.timeUs < 0 ||
    operation.timeUs > 86_400_000_000
  )
    throw new CommandFailure(
      'EDIT_MOTION_RANGE_INVALID',
      'Opacity keyframes require a time from 0 to 86400 seconds.',
      2,
    );
  validateRootKeyframeScope(head, operation.objectId);
  const bindings = opacityBindings(operation.objectId);
  const visual = head.bundle.visual;
  const normalized = normalizePropertyAnimations(visual.propertyAnimations);
  if (normalized.diagnostics.length > 0)
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'The project contains malformed property animation data that this edit cannot safely rewrite.',
      2,
    );
  const namespacedKey = canonicalBindingKey(bindings.namespaced);
  const shortKey = canonicalBindingKey(bindings.short);
  const namespaced = normalized.animations[namespacedKey];
  const short = normalized.animations[shortKey];
  const legacySemantics = policyDigest === POLICY;
  const binding =
    legacySemantics || namespaced === undefined ? bindings.short : bindings.namespaced;
  const current = namespaced ?? short;
  const targetCurrent = legacySemantics ? short : current;
  if (targetCurrent !== undefined && targetCurrent.value.kind !== 'scalar')
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'The existing opacity animation is not a scalar curve.',
      2,
    );
  const legacy =
    legacySemantics || namespaced === undefined
      ? readLegacyPropertyAnimation(visual, bindings.short)
      : undefined;
  if (
    (legacySemantics || namespaced === undefined) &&
    short?.value.kind === 'scalar' &&
    legacy !== undefined &&
    !opacityCurvesEqual(short.value.curve, legacy.curve)
  )
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'Canonical and legacy opacity curves disagree; resolve the saved animation before editing it.',
      2,
    );
  const curve = targetCurrent?.value.kind === 'scalar' ? targetCurrent.value.curve : legacy?.curve;
  if (!curve?.keyframes.some((keyframe) => keyframe.timeUs === operation.timeUs))
    throw new CommandFailure(
      'EDIT_MOTION_KEYFRAME_NOT_FOUND',
      'No opacity keyframe exists at the requested exact time.',
      2,
    );
  if (
    !legacySemantics &&
    namespaced !== undefined &&
    namespaced.value.kind === 'scalar' &&
    namespaced.value.curve.keyframes.length === 1 &&
    (short !== undefined || readLegacyPropertyAnimation(visual, bindings.short) !== undefined)
  )
    throw new CommandFailure(
      'EDIT_MOTION_ALIAS_REACTIVATION',
      'Removing the final authoritative opacity key would reactivate a saved short opacity curve.',
      2,
    );
  try {
    const result = applyPropertyAnimationCommand(visual, {
      type: 'propertyAnimation.removeKey',
      payload: { binding, timeUs: operation.timeUs },
    });
    const project =
      (legacySemantics || namespaced === undefined) && short !== undefined && legacy !== undefined
        ? writeLegacyPropertyAnimation(result.project, binding, undefined)
        : result.project;
    return { ...head.bundle, visual: project };
  } catch (error) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      error instanceof Error ? error.message : 'The opacity keyframe could not be removed safely.',
      2,
    );
  }
}

function compileTextGradientKeyframe(head: ProjectHead, operation: MotionSetKeyframeOperation) {
  const visual = head.bundle.visual;
  const object = keyframeTargetObject(head, operation.objectId);
  if (object.kind !== 'text') {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      `Property "${operation.propertyId}" is only supported on text visual objects.`,
      2,
    );
  }
  const propId = operation.propertyId;
  if (!isTextGradientAnimationProperty(propId)) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      `Unsupported text gradient property "${propId}".`,
      2,
    );
  }
  const maxAbs = propId === 'text.gradientAngleDeg' ? 3600 : 1000;
  if (
    !Number.isInteger(operation.timeUs) ||
    operation.timeUs < 0 ||
    operation.timeUs > 86_400_000_000 ||
    !Number.isFinite(operation.value) ||
    Math.abs(operation.value) > maxAbs
  ) {
    throw new CommandFailure(
      'EDIT_MOTION_RANGE_INVALID',
      `${propId} keyframes require a time from 0 to 86400 seconds and a value within [-${maxAbs}, ${maxAbs}].`,
      2,
    );
  }
  const binding: PropertyBindingV2 = {
    ownerKind: 'visual-object',
    ownerId: operation.objectId,
    propertyId: propId,
    timeDomain: 'composition',
  };
  const normalized = normalizePropertyAnimations(visual.propertyAnimations);
  if (normalized.diagnostics.length > 0) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'The project contains malformed property animation data that this edit cannot safely rewrite.',
      2,
    );
  }
  const key = canonicalBindingKey(binding);
  const current = normalized.animations[key];
  const valueKind: 'scalar' | 'angle' =
    current?.value.kind === 'angle'
      ? 'angle'
      : current?.value.kind === 'scalar'
        ? 'scalar'
        : propId === 'text.gradientAngleDeg'
          ? 'angle'
          : 'scalar';
  if (current !== undefined && current.value.kind !== 'scalar' && current.value.kind !== 'angle') {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      `The existing ${propId} animation is not a numeric curve.`,
      2,
    );
  }
  const existingKey =
    current !== undefined && (current.value.kind === 'scalar' || current.value.kind === 'angle')
      ? current.value.curve.keyframes.find((keyframe) => keyframe.timeUs === operation.timeUs)
      : undefined;
  const resolvedInterpolation =
    operation.interpolation ?? existingKey?.interpolation ?? ('linear' as const);
  const resolvedBezier =
    operation.bezier ??
    (operation.interpolation === undefined || operation.interpolation === existingKey?.interpolation
      ? existingKey?.bezier
      : undefined);
  const keyframe = {
    timeUs: operation.timeUs,
    value: operation.value,
    interpolation: resolvedInterpolation,
    ...(resolvedBezier === undefined ? {} : { bezier: resolvedBezier }),
  };
  const command =
    current === undefined
      ? {
          type: 'propertyAnimation.replace' as const,
          payload: {
            binding,
            value: {
              kind: valueKind,
              curve: { keyframes: [keyframe] },
            },
          },
        }
      : {
          type: 'propertyAnimation.setKey' as const,
          payload: {
            binding,
            key: {
              kind: valueKind,
              keyframe,
            },
          },
        };
  try {
    const result = applyPropertyAnimationCommand(visual, command);
    return { ...head.bundle, visual: result.project };
  } catch (error) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      error instanceof Error
        ? error.message
        : `The ${propId} animation could not be updated safely.`,
      2,
    );
  }
}

function compileTextGradientKeyframeRemoval(
  head: ProjectHead,
  operation: MotionRemoveKeyframeOperation,
) {
  const propId = operation.propertyId;
  if (!isTextGradientAnimationProperty(propId)) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      `Unsupported text gradient property "${propId}".`,
      2,
    );
  }
  if (
    !Number.isInteger(operation.timeUs) ||
    operation.timeUs < 0 ||
    operation.timeUs > 86_400_000_000
  ) {
    throw new CommandFailure(
      'EDIT_MOTION_RANGE_INVALID',
      `${propId} keyframes require a time from 0 to 86400 seconds.`,
      2,
    );
  }
  const visual = head.bundle.visual;
  const binding: PropertyBindingV2 = {
    ownerKind: 'visual-object',
    ownerId: operation.objectId,
    propertyId: propId,
    timeDomain: 'composition',
  };
  const normalized = normalizePropertyAnimations(visual.propertyAnimations);
  if (normalized.diagnostics.length > 0) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      'The project contains malformed property animation data that this edit cannot safely rewrite.',
      2,
    );
  }
  const current = normalized.animations[canonicalBindingKey(binding)];
  const curve =
    current !== undefined && (current.value.kind === 'scalar' || current.value.kind === 'angle')
      ? current.value.curve
      : undefined;
  if (!curve?.keyframes.some((keyframe) => keyframe.timeUs === operation.timeUs)) {
    throw new CommandFailure(
      'EDIT_MOTION_KEYFRAME_NOT_FOUND',
      `No ${propId} keyframe exists at the requested exact time.`,
      2,
    );
  }
  try {
    const result = applyPropertyAnimationCommand(visual, {
      type: 'propertyAnimation.removeKey',
      payload: { binding, timeUs: operation.timeUs },
    });
    return { ...head.bundle, visual: result.project };
  } catch (error) {
    throw new CommandFailure(
      'EDIT_MOTION_UNSUPPORTED',
      error instanceof Error
        ? error.message
        : `The ${propId} keyframe could not be removed safely.`,
      2,
    );
  }
}

function transitionEligibilityLabel(value: TransitionPrepareEligibility): string {
  return value.state === 'eligible' ? 'ready to prepare' : `blocked · ${value.reason}`;
}

function compileClipGrade(head: ProjectHead, operation: ClipGradeOperation, readOnly = false) {
  const compositionMatches = Object.entries(head.bundle.timeline.compositions).flatMap(
    ([compositionId, composition]) =>
      composition.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => clip.id === operation.clipId)
          .map((clip) => ({ compositionId, track, clip })),
      ),
  );
  const match = compositionMatches.find(
    (candidate) =>
      candidate.compositionId === head.bundle.timeline.rootCompositionId &&
      candidate.track.id === operation.trackId,
  );
  if (compositionMatches.length !== 1 || match === undefined || match.clip.kind !== 'video')
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'Choose one ordinary visual asset clip by its exact track and clip IDs.',
      2,
    );
  const timelineTrack = match.track;
  const visual = head.bundle.visual;
  if (visual.rootCompositionId !== head.bundle.timeline.rootCompositionId)
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'The saved render and timeline roots disagree.',
      2,
    );
  const creativeMatches = Object.entries(visual.compositions).flatMap(
    ([compositionId, composition]) =>
      composition.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => clip.id === operation.clipId)
          .map(() => ({ compositionId, trackId: track.id })),
      ),
  );
  if (
    creativeMatches.length > 1 ||
    creativeMatches.some(
      (candidate) =>
        candidate.compositionId !== match.compositionId || candidate.trackId !== operation.trackId,
    )
  )
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'The clip ID also exists in another render composition.',
      2,
    );
  const visualComposition = visual.compositions[match.compositionId];
  const visualTrack = visualComposition?.tracks.find((track) => track.id === operation.trackId);
  const visualClip = visualTrack?.clips.find((clip) => clip.id === operation.clipId);
  const deckRow = visual.timelineTrackDeck?.rows.find(
    (row) => row.compositionId === match.compositionId && row.trackId === operation.trackId,
  );
  if (
    !readOnly &&
    (timelineTrack.locked === true || visualTrack?.locked === true || deckRow?.locked === true)
  )
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      `Unlock track "${operation.trackId}" before editing it.`,
      2,
    );
  if (
    (timelineTrack.family !== undefined && timelineTrack.family !== 'visual') ||
    deckRow?.family === 'audio'
  )
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'Color grade edits require a visual track.',
      2,
    );
  if (
    visualClip !== undefined &&
    (visualClip.kind !== 'video' ||
      visualClip.assetId !== match.clip.assetId ||
      visualClip.startUs !== match.clip.startUs ||
      visualClip.durationUs !== match.clip.durationUs ||
      visualClip.sourceInUs !== match.clip.sourceInUs ||
      (visualClip.playbackRate ?? 1) !== (match.clip.playbackRate ?? 1) ||
      (visualClip.reversed === true) !== (match.clip.reversed === true))
  )
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'The saved render clip disagrees with the selected timeline clip.',
      2,
    );
  const asset = visual.assets[match.clip.assetId];
  if (asset === undefined || (asset.kind !== 'video' && asset.kind !== 'image'))
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_UNSUPPORTED',
      'Only ordinary video or image asset clips support native grading.',
      2,
    );
  const universal = normalizeUniversalTimeline(visual).document;
  const bindings = universal.items.filter((item) => item.id === operation.clipId);
  const binding = bindings[0];
  const controllerId = `media-controller-${operation.clipId}`;
  const controller = visual.visualObjects[controllerId];
  const clipObjects = projectMetadataRecord(visual.pluginData['joy.clipObjects']);
  const boundObject = clipObjects?.[operation.clipId];
  if (
    asset.kind === 'image' &&
    typeof boundObject === 'string' &&
    Object.entries(clipObjects ?? {}).some(
      ([clipId, objectId]) => clipId !== operation.clipId && objectId === boundObject,
    )
  )
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'The image controller is shared by more than one saved clip.',
      2,
    );
  // Desktop saved stills as video timeline elements with a separate image controller.
  const legacyDesktopStill =
    asset.kind === 'image' &&
    binding?.elementKind === 'video' &&
    projectMetadataRecord(visual.pluginData['joy.clipMediaKinds'])?.[operation.clipId] ===
      'image' &&
    boundObject === controllerId &&
    controller?.id === controllerId &&
    controller.kind === 'image' &&
    controller.assetId === asset.id;
  if (
    bindings.length !== 1 ||
    binding?.compositionId !== match.compositionId ||
    binding.trackId !== operation.trackId ||
    binding.startUs !== match.clip.startUs ||
    binding.durationUs !== match.clip.durationUs ||
    (binding.elementKind !== asset.kind && !legacyDesktopStill) ||
    !(
      (binding.source.kind === 'asset' &&
        binding.source.id === match.clip.assetId &&
        binding.sourceInUs === match.clip.sourceInUs) ||
      (asset.kind === 'image' &&
        isDesktopStillObjectSource(visual, operation.clipId, asset.id, binding) &&
        (binding.sourceInUs === undefined || binding.sourceInUs === match.clip.sourceInUs))
    )
  )
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
      'The clip has no exact canonical render timeline binding.',
      2,
    );
  const previous = visual.clipColorGrades?.[operation.clipId];
  if (previous !== undefined && !('version' in previous && previous.version === 2))
    throw new CommandFailure(
      'EDIT_COLOR_GRADE_UNSUPPORTED',
      'Upgrade this legacy grade before editing its channels.',
      2,
    );
  const identity = createIdentityColorGrade();
  const base: ColorGradeV2 = previous ?? identity;
  const neutralWheels = identity.wheels!;
  const storedWheels = base.wheels;
  const wheels = {
    lift: { ...neutralWheels.lift, ...storedWheels?.lift },
    gamma: { ...neutralWheels.gamma, ...storedWheels?.gamma },
    gain: { ...neutralWheels.gain, ...storedWheels?.gain },
    offset: { ...neutralWheels.offset, ...storedWheels?.offset },
  };
  const adjust = base.adjust ?? identity.adjust!;
  const grade: ColorGradeV2 = {
    ...base,
    ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }),
    ...(operation.lift === undefined &&
    operation.gamma === undefined &&
    operation.gain === undefined
      ? {}
      : {
          wheels: {
            ...wheels,
            ...(operation.lift === undefined
              ? {}
              : { lift: { ...wheels.lift, master: operation.lift } }),
            ...(operation.gamma === undefined
              ? {}
              : { gamma: { ...wheels.gamma, master: operation.gamma - 1 } }),
            ...(operation.gain === undefined
              ? {}
              : { gain: { ...wheels.gain, master: operation.gain - 1 } }),
          },
        }),
    ...(operation.saturation === undefined
      ? {}
      : { adjust: { ...adjust, saturation: operation.saturation } }),
  };
  const patch = readColorGradePatch({
    ...(operation.adjust === undefined ? {} : { adjust: operation.adjust }),
    ...(operation.wheels === undefined ? {} : { wheels: operation.wheels }),
    ...(operation.curves === undefined ? {} : { curves: operation.curves }),
    ...(operation.hsl === undefined ? {} : { hsl: operation.hsl }),
    ...(operation.lut === undefined ? {} : { lut: operation.lut }),
  });
  assertStaticColorProperties(visual, operation.clipId, [
    ...colorPatchProperties(patch),
    ...(operation.lift === undefined ? [] : ['wheels.lift.master']),
    ...(operation.gamma === undefined ? [] : ['wheels.gamma.master']),
    ...(operation.gain === undefined ? [] : ['wheels.gain.master']),
    ...(operation.saturation === undefined ? [] : ['adjust.saturation']),
  ]);
  const mergedGrade = mergeColorGradePatch(grade, patch);
  if (patch.lut !== undefined) assertColorLutReference(visual, mergedGrade.lut!);
  const next = applyVisualObjectProjectCommand(visual, {
    type: 'color.setGrade',
    payload: {
      target: { scope: 'clip', clipId: operation.clipId },
      grade: mergedGrade,
    },
  }).project;
  assertAppearanceDocument(next);
  return { ...head.bundle, visual: next };
}

const THREE_D_SCENES_KEY = 'joy.3d.v1';
const SCENE_CAMERA_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
type CameraVector = readonly [number, number, number];

function isCameraVector(value: unknown): value is CameraVector {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every(
      (entry) => typeof entry === 'number' && Number.isFinite(entry) && Math.abs(entry) <= 10000,
    )
  );
}
function validCamera(position: CameraVector, target: CameraVector): boolean {
  return position.some((entry, index) => entry !== target[index]);
}
function readCameraVector(input: string | undefined): CameraVector | undefined {
  if (input === undefined || input.length > 128) return undefined;
  try {
    const value: unknown = JSON.parse(input);
    return isCameraVector(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
function compileSceneCamera(head: ProjectHead, operation: SceneSetCameraOperation) {
  const visual = head.bundle.visual;
  const stored = visual.pluginData[THREE_D_SCENES_KEY];
  if (stored === undefined)
    throw new CommandFailure('SCENE_NOT_FOUND', 'No saved 3D scene matches that exact ID.', 2);
  const scenes = projectMetadataRecord(stored);
  if (scenes === undefined || Object.keys(scenes).length > 128)
    throw new CommandFailure('SCENE_DATA_INVALID', 'Saved 3D scene data is malformed.', 2);
  const raw = Object.hasOwn(scenes, operation.sceneId) ? scenes[operation.sceneId] : undefined;
  if (raw === undefined)
    throw new CommandFailure('SCENE_NOT_FOUND', 'No saved 3D scene matches that exact ID.', 2);
  if (!isEditableSavedScene(raw, operation.sceneId))
    throw new CommandFailure('SCENE_DATA_INVALID', 'The saved 3D scene is malformed.', 2);
  const scene = projectMetadataRecord(raw)!;
  const camera = projectMetadataRecord(scene.camera)!;
  if (
    JSON.stringify(camera.position) === JSON.stringify(operation.position) &&
    JSON.stringify(camera.target) === JSON.stringify(operation.target)
  )
    throw new CommandFailure(
      'SCENE_CAMERA_UNCHANGED',
      'The saved scene already uses that camera.',
      2,
    );
  return {
    ...head.bundle,
    visual: {
      ...visual,
      pluginData: {
        ...visual.pluginData,
        [THREE_D_SCENES_KEY]: {
          ...scenes,
          [operation.sceneId]: {
            ...scene,
            camera: { ...camera, position: [...operation.position], target: [...operation.target] },
          },
        },
      },
    },
  };
}

function readClipEffectStack(
  head: ProjectHead,
  clipId: string,
  trackId: string,
  requireExistingController = false,
  allowLocked = true,
): readonly EffectInstanceV1[] {
  try {
    compileClipEffect(
      head,
      { kind: 'effect.addClip', clipId, trackId, effectId: 'sepia', amount: 0.5 },
      `effect-stack-inspect-${randomUUID()}`,
      requireExistingController,
      allowLocked,
    );
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(
      'EDIT_EFFECT_STACK_INVALID',
      'The saved effect stack is malformed.',
      2,
    );
  }
  const visual = head.bundle.visual;
  const rawBindings = projectMetadataRecord(visual.pluginData['joy.clipObjects']);
  const objectId = rawBindings?.[clipId];
  if (objectId === undefined) return [];
  if (typeof objectId !== 'string')
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The clip controller mapping is invalid.',
      2,
    );
  const object = visual.visualObjects[objectId];
  if (object === undefined || object.id !== objectId || object.assetId === undefined)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The saved effect controller is missing or inconsistent.',
      2,
    );
  const values = object.effects ?? [];
  if (!Array.isArray(values))
    throw new CommandFailure(
      'EDIT_EFFECT_STACK_INVALID',
      'The saved effect stack is malformed.',
      2,
    );
  const ids = new Set<string>();
  for (const value of values) {
    if (
      !isRecord(value) ||
      !isSafeIdentifier(value.id) ||
      typeof value.effectId !== 'string' ||
      typeof value.enabled !== 'boolean' ||
      !isRecord(value.params) ||
      ids.has(value.id)
    )
      throw new CommandFailure(
        'EDIT_EFFECT_STACK_INVALID',
        'The saved effect stack has duplicate IDs or invalid entries.',
        2,
      );
    ids.add(value.id);
  }
  return values as readonly EffectInstanceV1[];
}

function compileClipEffectEnabled(head: ProjectHead, operation: ClipEffectEnabledOperation) {
  const effects = readClipEffectStack(head, operation.clipId, operation.trackId, true, false);
  const selected = effects.find((effect) => effect.id === operation.effectInstanceId);
  if (selected === undefined)
    throw new CommandFailure(
      'EDIT_EFFECT_NOT_FOUND',
      'No saved effect has that exact instance ID on this clip.',
      2,
    );
  const visual = head.bundle.visual;
  const owners = Object.values(visual.visualObjects).flatMap((candidate) =>
    (candidate.effects ?? []).filter((effect) => effect.id === selected.id),
  );
  const animations = Object.values(visual.propertyAnimations ?? {}).filter(
    (animation) =>
      animation.binding.ownerKind === 'object-effect' && animation.binding.ownerId === selected.id,
  );
  if (
    owners.length > 1 &&
    (owners.some((effect) => Object.keys(effect.animations ?? {}).length > 0) ||
      animations.length > 0)
  )
    throw new CommandFailure(
      'EDIT_EFFECT_ANIMATION_AMBIGUOUS',
      'This effect ID is shared and animated, so its owner is ambiguous.',
      2,
    );
  if (
    Object.hasOwn(selected.animations ?? {}, 'enabled') ||
    animations.some((animation) => animation.binding.propertyId === 'enabled')
  )
    throw new CommandFailure(
      'EDIT_EFFECT_ANIMATED',
      'An animated enabled state cannot be changed as a static value.',
      2,
    );
  if (selected.enabled === operation.enabled)
    throw new CommandFailure(
      'EDIT_EFFECT_ENABLED_UNCHANGED',
      'The effect already has that enabled state.',
      2,
    );
  const objectId = stringRecord(
    projectMetadataRecord(head.bundle.visual.pluginData['joy.clipObjects']),
  )[operation.clipId];
  const object = objectId === undefined ? undefined : head.bundle.visual.visualObjects[objectId];
  if (objectId === undefined || object === undefined)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The selected effect has no exact saved controller.',
      2,
    );
  return {
    ...head.bundle,
    visual: {
      ...head.bundle.visual,
      visualObjects: {
        ...head.bundle.visual.visualObjects,
        [objectId]: {
          ...object,
          effects: effects.map((effect) =>
            effect.id === selected.id ? { ...effect, enabled: operation.enabled } : effect,
          ),
        },
      },
    },
  };
}

function compileClipEffectReorder(head: ProjectHead, operation: ClipEffectReorderOperation) {
  const effects = readClipEffectStack(head, operation.clipId, operation.trackId, true, false);
  const sourceIndex = effects.findIndex((effect) => effect.id === operation.effectInstanceId);
  if (sourceIndex < 0)
    throw new CommandFailure(
      'EDIT_EFFECT_NOT_FOUND',
      'No saved effect has that exact instance ID on this clip.',
      2,
    );
  if (operation.index >= effects.length)
    throw new CommandFailure(
      'EDIT_EFFECT_INDEX_OUT_OF_RANGE',
      'The final effect position must be within the saved stack.',
      2,
    );
  if (sourceIndex === operation.index)
    throw new CommandFailure(
      'EDIT_EFFECT_ORDER_UNCHANGED',
      'The effect is already at that position.',
      2,
    );
  const objectId = stringRecord(
    projectMetadataRecord(head.bundle.visual.pluginData['joy.clipObjects']),
  )[operation.clipId];
  const object = objectId === undefined ? undefined : head.bundle.visual.visualObjects[objectId];
  if (objectId === undefined || object === undefined)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The selected effect has no exact saved controller.',
      2,
    );
  const nextEffects = [...effects];
  const [selected] = nextEffects.splice(sourceIndex, 1);
  nextEffects.splice(operation.index, 0, selected!);
  return {
    ...head.bundle,
    visual: {
      ...head.bundle.visual,
      visualObjects: {
        ...head.bundle.visual.visualObjects,
        [objectId]: { ...object, effects: nextEffects },
      },
    },
  };
}

function compileClipEffectMutation(
  head: ProjectHead,
  operation: ClipEffectAmountOperation | ClipEffectParamOperation | ClipEffectRemoveOperation,
) {
  const effects = readClipEffectStack(head, operation.clipId, operation.trackId, true, false);
  const index = effects.findIndex((effect) => effect.id === operation.effectInstanceId);
  if (index < 0)
    throw new CommandFailure(
      'EDIT_EFFECT_NOT_FOUND',
      'No saved effect has that exact instance ID on this clip.',
      2,
    );
  const selected = effects[index]!;
  appearanceEffectDescriptor(selected.effectId);
  readEffectParameters(selected.effectId, selected.params);
  if (operation.kind === 'effect.setClipAmount' && selected.effectId !== 'sepia')
    throw new CommandFailure(
      'EDIT_EFFECT_UNSUPPORTED',
      'Use effect.setClipParam for non-Sepia effects.',
      2,
    );
  const propertyId = operation.kind === 'effect.setClipParam' ? operation.paramKey : 'amount';
  if (operation.kind !== 'effect.removeClip')
    validateEffectParameter(
      selected.effectId,
      propertyId,
      operation.kind === 'effect.setClipParam' ? operation.value : operation.amount,
    );
  const visual = head.bundle.visual;
  const effectOwners = Object.values(visual.visualObjects).flatMap((candidate) =>
    (candidate.effects ?? []).filter((effect) => effect.id === selected.id),
  );
  const canonicalAnimations = Object.values(visual.propertyAnimations ?? {}).filter(
    (animation) =>
      animation.binding.ownerKind === 'object-effect' && animation.binding.ownerId === selected.id,
  );
  const hasAnyLegacyAnimation = effectOwners.some(
    (effect) => Object.keys(effect.animations ?? {}).length > 0,
  );
  if (effectOwners.length > 1 && (hasAnyLegacyAnimation || canonicalAnimations.length > 0))
    throw new CommandFailure(
      'EDIT_EFFECT_ANIMATION_AMBIGUOUS',
      'This effect ID is shared by multiple saved effects and has animation data; its owner is ambiguous.',
      2,
    );
  const removesEffect = operation.kind === 'effect.removeClip';
  const legacyAnimated = Object.keys(selected.animations ?? {}).some(
    (animatedProperty) => removesEffect || animatedProperty === propertyId,
  );
  const canonicalAnimated = canonicalAnimations.some(
    (animation) => removesEffect || animation.binding.propertyId === propertyId,
  );
  if (legacyAnimated || canonicalAnimated)
    throw new CommandFailure(
      'EDIT_EFFECT_ANIMATED',
      removesEffect
        ? 'Remove the effect keyframes before removing their effect instance.'
        : 'Use the effect keyframe route for an animated parameter.',
      2,
    );
  const bindings = stringRecord(projectMetadataRecord(visual.pluginData['joy.clipObjects']));
  const objectId = bindings[operation.clipId];
  const object = objectId === undefined ? undefined : visual.visualObjects[objectId];
  if (objectId === undefined || object === undefined)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The selected effect has no exact saved controller.',
      2,
    );
  const next = applyVisualObjectProjectCommand(
    visual,
    operation.kind === 'effect.removeClip'
      ? { type: 'effect.remove', payload: { objectId, effectInstanceId: selected.id } }
      : {
          type: 'effect.setParam',
          payload: {
            objectId,
            effectInstanceId: selected.id,
            paramKey: propertyId,
            value: operation.kind === 'effect.setClipParam' ? operation.value : operation.amount,
          },
        },
  ).project;
  assertAppearanceDocument(next);
  return { ...head.bundle, visual: next };
}

/** Desktop stills render their exact mapped image object, including non-controller IDs. */
function isDesktopStillObjectSource(
  visual: ProjectHead['bundle']['visual'],
  clipId: string,
  assetId: string,
  item:
    | {
        readonly elementKind: string;
        readonly source: { readonly kind: string; readonly id: string };
      }
    | undefined,
): boolean {
  const bindings = projectMetadataRecord(visual.pluginData['joy.clipObjects']);
  const objectId = bindings?.[clipId];
  const object = typeof objectId === 'string' ? visual.visualObjects[objectId] : undefined;
  return (
    item?.elementKind === 'image' &&
    item.source.kind === 'object' &&
    item.source.id === objectId &&
    object?.id === objectId &&
    object?.kind === 'image' &&
    object.assetId === assetId &&
    Object.entries(bindings ?? {}).filter(([, id]) => id === objectId).length === 1
  );
}

function compileClipEffect(
  head: ProjectHead,
  operation: ClipEffectOperation,
  planId: string,
  requireExistingController = false,
  allowLocked = false,
) {
  const matches = Object.entries(head.bundle.timeline.compositions).flatMap(
    ([compositionId, composition]) =>
      composition.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => clip.id === operation.clipId)
          .map((clip) => ({ compositionId, track, clip })),
      ),
  );
  const target = matches.find(
    (entry) =>
      entry.compositionId === head.bundle.timeline.rootCompositionId &&
      entry.track.id === operation.trackId,
  );
  if (matches.length !== 1 || target === undefined || target.clip.kind !== 'video')
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'Choose one ordinary visual asset clip by exact track and clip IDs.',
      2,
    );
  const visual = head.bundle.visual;
  if (visual.rootCompositionId !== head.bundle.timeline.rootCompositionId)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The saved render and timeline roots disagree.',
      2,
    );
  const renderTrack = visual.compositions[target.compositionId]?.tracks.find(
    (track) => track.id === operation.trackId,
  );
  const deck = visual.timelineTrackDeck?.rows.find(
    (row) => row.compositionId === target.compositionId && row.trackId === operation.trackId,
  );
  if (
    !allowLocked &&
    (target.track.locked === true || renderTrack?.locked === true || deck?.locked === true)
  )
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      `Unlock track "${operation.trackId}" before editing it.`,
      2,
    );
  if (
    (target.track.family ?? 'visual') !== 'visual' ||
    (renderTrack?.family ?? (renderTrack?.kind === 'audio' ? 'audio' : 'visual')) !== 'visual' ||
    deck?.family === 'audio'
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'Built-in visual effects require a visual track.',
      2,
    );
  const asset = visual.assets[target.clip.assetId];
  if (asset === undefined || (asset.kind !== 'image' && asset.kind !== 'video'))
    throw new CommandFailure(
      'EDIT_EFFECT_UNSUPPORTED',
      'Only image and video assets support this effect.',
      2,
    );
  const normalized = normalizeUniversalTimeline(visual).document;
  const items = normalized.items.filter((item) => item.id === operation.clipId);
  const item = items[0];
  const clipObjectsValue = visual.pluginData['joy.clipObjects'];
  const mediaKindsValue = visual.pluginData['joy.clipMediaKinds'];
  const elementKindsValue = visual.pluginData['joy.timelineElementKinds'];
  const mediaKinds = projectMetadataRecord(visual.pluginData['joy.clipMediaKinds']);
  const elementKinds = projectMetadataRecord(visual.pluginData['joy.timelineElementKinds']);
  if (
    (clipObjectsValue !== undefined && projectMetadataRecord(clipObjectsValue) === undefined) ||
    (mediaKindsValue !== undefined && mediaKinds === undefined) ||
    (elementKindsValue !== undefined && elementKinds === undefined)
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The saved clip-media binding metadata is malformed.',
      2,
    );
  const mediaKind = mediaKinds?.[operation.clipId];
  const desktopStillObjectSource =
    asset.kind === 'image' && isDesktopStillObjectSource(visual, operation.clipId, asset.id, item);
  const canonicalItemSource =
    (item?.source.kind === 'asset' && item.source.id === target.clip.assetId) ||
    desktopStillObjectSource;
  const exactCanonicalBinding =
    item?.compositionId === target.compositionId &&
    item.trackId === operation.trackId &&
    canonicalItemSource &&
    item.startUs === target.clip.startUs &&
    item.durationUs === target.clip.durationUs &&
    ((desktopStillObjectSource && item.sourceInUs === undefined) ||
      item.sourceInUs === target.clip.sourceInUs);
  const canonicalVideoBinding =
    asset.kind === 'video' &&
    item?.elementKind === 'video' &&
    exactCanonicalBinding &&
    (mediaKind === undefined || mediaKind === 'video') &&
    (elementKinds?.[operation.clipId] === undefined || elementKinds[operation.clipId] === 'video');
  const canonicalCliImageBinding =
    asset.kind === 'image' &&
    item?.elementKind === 'image' &&
    exactCanonicalBinding &&
    (mediaKind === undefined || mediaKind === 'image') &&
    (elementKinds?.[operation.clipId] === undefined || elementKinds[operation.clipId] === 'image');
  // Desktop stills retain the video-shaped ClipV1 but record their actual media
  // family explicitly. Requiring the asset source, media-kind tag, and matching
  // image controller avoids treating a counterfeit video binding as a still.
  const legacyDesktopImageBinding =
    asset.kind === 'image' &&
    item?.elementKind === 'video' &&
    exactCanonicalBinding &&
    mediaKind === 'image' &&
    (elementKinds?.[operation.clipId] === undefined ||
      elementKinds[operation.clipId] === 'image' ||
      elementKinds[operation.clipId] === 'video');
  if (
    items.length !== 1 ||
    !exactCanonicalBinding ||
    (!canonicalVideoBinding && !canonicalCliImageBinding && !legacyDesktopImageBinding)
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The clip does not have one exact canonical render binding.',
      2,
    );
  const visualClipMatches = Object.values(visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === operation.clipId)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  const visualClip = visualClipMatches[0];
  if (
    visualClipMatches.length > 1 ||
    (visualClip !== undefined &&
      (visualClip.composition.id !== target.compositionId ||
        visualClip.track.id !== operation.trackId ||
        visualClip.clip.kind !== 'video' ||
        visualClip.clip.assetId !== target.clip.assetId ||
        visualClip.clip.startUs !== target.clip.startUs ||
        visualClip.clip.durationUs !== target.clip.durationUs ||
        visualClip.clip.sourceInUs !== target.clip.sourceInUs))
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The visual and creative timeline clips do not have one exact binding.',
      2,
    );

  const rawClipObjects = projectMetadataRecord(clipObjectsValue);
  const clipObjects = stringRecord(rawClipObjects);
  const expectedObjectId = `media-controller-${operation.clipId}`;
  const mappedObjectId = rawClipObjects?.[operation.clipId];
  if (Object.hasOwn(rawClipObjects ?? {}, operation.clipId) && typeof mappedObjectId !== 'string')
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The clip has an invalid controller mapping.',
      2,
    );
  const objectId = typeof mappedObjectId === 'string' ? mappedObjectId : expectedObjectId;
  const existingObject = visual.visualObjects[objectId];
  if (
    requireExistingController &&
    (typeof mappedObjectId !== 'string' ||
      (!desktopStillObjectSource && mappedObjectId !== expectedObjectId) ||
      existingObject === undefined)
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The clip has no existing exact media-effect controller.',
      2,
    );
  const unboundCliStill =
    asset.kind === 'image' &&
    item?.elementKind === 'image' &&
    exactCanonicalBinding &&
    mappedObjectId === undefined;
  const generatedCliStillController =
    asset.kind === 'image' &&
    item?.elementKind === 'image' &&
    exactCanonicalBinding &&
    mappedObjectId === expectedObjectId &&
    mediaKind === 'image' &&
    existingObject?.kind === 'null';
  const expectedObjectKind =
    asset.kind === 'image' && !unboundCliStill && !generatedCliStillController ? 'image' : 'null';
  const hasSharedControllerMap = Object.entries(clipObjects).some(
    ([clipId, attachedId]) => clipId !== operation.clipId && attachedId === objectId,
  );
  const hasUnrelatedTimelineControllerReference = normalized.items.some(
    (candidate) =>
      (candidate.source.kind === 'object' || candidate.source.kind === 'controller') &&
      candidate.source.id === objectId &&
      !(
        (candidate.id === `${operation.clipId}:object:${objectId}` ||
          (desktopStillObjectSource && candidate.id === operation.clipId)) &&
        candidate.compositionId === target.compositionId &&
        candidate.trackId === operation.trackId &&
        candidate.startUs === target.clip.startUs &&
        candidate.durationUs === target.clip.durationUs
      ),
  );
  const hasChildObjectReference = Object.values(visual.visualObjects).some(
    (candidate) => candidate.id !== objectId && candidate.parentId === objectId,
  );
  const hasCameraReference = Object.values(visual.compositions).some(
    (composition) => composition.activeCameraId === objectId,
  );
  const effectLayerTargets = projectMetadataRecord(visual.pluginData['joy.effectLayerTargets']);
  const hasEffectLayerReference = Object.hasOwn(effectLayerTargets ?? {}, objectId);
  const hasAnimationReference = Object.values(visual.propertyAnimations ?? {}).some(
    (animation) => animation.binding.ownerId === objectId,
  );
  const hasLookReference = Object.values(head.bundle.lookInstances.instances).some(
    (look) =>
      Object.values(look.entityBindings).includes(objectId) ||
      look.createdEntityIds.includes(objectId),
  );
  const hasGraphReference = (() => {
    const contains = (value: unknown, expected: string): boolean => {
      if (value === expected) return true;
      if (Array.isArray(value)) return value.some((entry) => contains(entry, expected));
      if (typeof value === 'object' && value !== null)
        return Object.values(value).some((entry) => contains(entry, expected));
      return false;
    };
    const graph = head.bundle.graph;
    return (
      graph?.nodes.some(
        (node) =>
          node.id === objectId ||
          (node.binding?.type === 'item' && node.binding.itemId === operation.clipId) ||
          contains(node.config, objectId) ||
          contains(node.config, operation.clipId),
      ) === true ||
      graph?.edges.some((edge) => edge.fromNodeId === objectId || edge.toNodeId === objectId) ===
        true ||
      graph?.groups?.some((group) => group.nodeIds.includes(objectId)) === true
    );
  })();
  const hasOtherOwnerReference =
    hasSharedControllerMap ||
    hasUnrelatedTimelineControllerReference ||
    hasChildObjectReference ||
    hasCameraReference ||
    hasEffectLayerReference ||
    hasAnimationReference ||
    hasLookReference ||
    hasGraphReference ||
    (visual.audio?.effects ?? []).some((effect) => effect.targetId === objectId) ||
    Object.hasOwn(visual.audio?.clips ?? {}, objectId) ||
    Object.hasOwn(visual.clipColorGrades ?? {}, objectId) ||
    Object.hasOwn(elementKinds ?? {}, objectId);
  if (hasOtherOwnerReference)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The media controller is shared or referenced outside this clip.',
      2,
    );
  if (
    mappedObjectId !== undefined &&
    ((!desktopStillObjectSource && objectId !== expectedObjectId) ||
      existingObject?.id !== objectId ||
      existingObject.kind !== expectedObjectKind ||
      existingObject.assetId !== target.clip.assetId)
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The clip does not have one exact matching media controller.',
      2,
    );
  if (mediaKind !== undefined && mediaKind !== 'video' && mediaKind !== 'image')
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The clip media-kind metadata does not match a visual asset.',
      2,
    );
  if (mediaKind !== undefined && mediaKind !== asset.kind)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The clip media-kind metadata does not match its asset.',
      2,
    );
  if (mappedObjectId === undefined && existingObject !== undefined)
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The standard media-controller ID is already occupied.',
      2,
    );
  if (mappedObjectId === undefined && Object.values(clipObjects).includes(expectedObjectId))
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'Another clip already references the standard media-controller ID.',
      2,
    );
  if (legacyDesktopImageBinding && existingObject?.kind !== 'image')
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The Desktop still-image controller does not match the image asset.',
      2,
    );
  if (
    mappedObjectId === undefined &&
    item?.elementKind !== 'video' &&
    item?.elementKind !== 'image'
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'Only canonical video and image clips can receive this effect.',
      2,
    );

  const object: VisualObjectV1 =
    existingObject ??
    (() => {
      const composition = visual.compositions[target.compositionId]!;
      const sourceWidth = asset.descriptor?.width;
      const sourceHeight = asset.descriptor?.height;
      if (
        asset.kind === 'image' &&
        (sourceWidth === undefined ||
          sourceHeight === undefined ||
          ![sourceWidth, sourceHeight, composition.width, composition.height].every(
            (value) => Number.isFinite(value) && value > 0,
          ))
      )
        throw new CommandFailure(
          'EDIT_EFFECT_UNSUPPORTED',
          'A safe image controller requires valid source and composition dimensions.',
          2,
        );
      return {
        id: objectId,
        kind: expectedObjectKind,
        assetId: target.clip.assetId,
        transform: {
          // A controller added only to host the effect must preserve the
          // clip's existing origin and native-pixel-size render geometry.
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      };
    })();
  if (
    existingObject !== undefined &&
    (object.id !== objectId || object.kind !== expectedObjectKind || object.assetId !== asset.id)
  )
    throw new CommandFailure(
      'EDIT_EFFECT_SCOPE_MISMATCH',
      'The media controller does not exactly match the selected asset.',
      2,
    );
  if (!allowLocked && existingObject !== undefined) {
    try {
      assertVisualObjectOwnerLocks(head.bundle, objectId);
    } catch (error) {
      if (error instanceof VisualObjectOwnerLockError)
        throw new CommandFailure(
          error.code === 'locked' ? 'EDIT_TRACK_LOCKED' : 'EDIT_EFFECT_SCOPE_MISMATCH',
          'Unlock the exact saved media controller before editing its effects.',
          2,
        );
      throw error;
    }
  }
  const params = readEffectParameters(
    operation.effectId,
    operation.params ?? { amount: operation.amount },
  );
  const instanceId = `${planId}-effect`;
  if ((object.effects ?? []).some((entry) => entry.id === instanceId))
    throw new CommandFailure(
      'EDIT_EFFECT_ID_COLLISION',
      'The effect instance ID already exists.',
      2,
    );
  const pluginData =
    mappedObjectId === undefined
      ? {
          ...visual.pluginData,
          ['joy.clipObjects']: { ...(rawClipObjects ?? {}), [operation.clipId]: objectId },
          ['joy.clipMediaKinds']: {
            ...(mediaKinds ?? {}),
            [operation.clipId]: asset.kind,
          },
        }
      : visual.pluginData;
  const next = applyVisualObjectProjectCommand(
    {
      ...visual,
      pluginData,
      visualObjects: { ...visual.visualObjects, [objectId]: object },
    },
    {
      type: 'effect.add',
      payload: {
        objectId,
        effectInstanceId: instanceId,
        effectId: operation.effectId,
        params,
      },
    },
  ).project;
  assertAppearanceDocument(next);
  return { ...head.bundle, visual: next };
}

function isAppearanceKeyframeKind(kind: unknown): kind is AppearanceKeyframeOperation['kind'] {
  return (
    typeof kind === 'string' &&
    [
      'effect.setClipKeyframe',
      'effect.removeClipKeyframe',
      'color.setClipKeyframe',
      'color.removeClipKeyframe',
    ].includes(kind)
  );
}

function resolveAppearanceChannel(
  head: ProjectHead,
  operation: AppearanceKeyframeOperation,
  readOnly = false,
): {
  readonly binding: PropertyBindingV2;
  readonly effectId?: string;
} {
  const isEffect = operation.kind.startsWith('effect.');
  let binding: PropertyBindingV2;
  let effectId: string | undefined;
  if (isEffect) {
    const effects = readClipEffectStack(head, operation.clipId, operation.trackId, true, readOnly);
    const selected = effects.find((effect) => effect.id === operation.effectInstanceId);
    if (selected === undefined)
      throw new CommandFailure(
        'EDIT_EFFECT_NOT_FOUND',
        'No effect has that exact instance ID on this clip.',
        2,
      );
    const owners = Object.values(head.bundle.visual.visualObjects).flatMap((object) =>
      (object.effects ?? []).filter((effect) => effect.id === selected.id),
    );
    if (owners.length !== 1)
      throw new CommandFailure(
        'EDIT_EFFECT_ANIMATION_AMBIGUOUS',
        'Effect keyframes require a unique instance owner.',
        2,
      );
    const parameter = appearanceEffectDescriptor(selected.effectId).params.find(
      (param) => param.key === operation.propertyId,
    );
    if (parameter?.animatable !== true || parameter.type !== 'number')
      throw new CommandFailure(
        'EDIT_APPEARANCE_CHANNEL_UNSUPPORTED',
        'This effect parameter is not an animatable numeric Desktop control.',
        2,
      );
    binding = {
      ownerKind: 'object-effect',
      ownerId: selected.id,
      propertyId: operation.propertyId,
      timeDomain: 'composition',
    };
    effectId = selected.effectId;
  } else {
    // Reuse the grade route's exact timeline binding and lock checks, without writing its result.
    compileClipGrade(
      head,
      {
        kind: 'color.setClipGrade',
        clipId: operation.clipId,
        trackId: operation.trackId,
      },
      readOnly,
    );
    binding = appearanceColorBinding(operation.clipId, operation.propertyId);
  }
  const composition = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId]!;
  const clip = composition.tracks
    .find((track) => track.id === operation.trackId)!
    .clips.find((item) => item.id === operation.clipId)!;
  const minUs = isEffect ? clip.startUs : 0;
  const maxUs = isEffect ? clip.startUs + clip.durationUs : clip.durationUs;
  const removing =
    operation.kind === 'effect.removeClipKeyframe' || operation.kind === 'color.removeClipKeyframe';
  if (
    !readOnly &&
    (!Number.isSafeInteger(operation.timeUs) ||
      operation.timeUs < 0 ||
      operation.timeUs > 86_400_000_000 ||
      (!removing && (operation.timeUs < minUs || operation.timeUs > maxUs)))
  )
    throw new CommandFailure(
      'EDIT_APPEARANCE_KEYFRAME_TIME_INVALID',
      isEffect
        ? 'Effect keys use composition seconds within this clip.'
        : 'Color keys use clip-local seconds within this clip.',
      2,
    );
  return { binding, ...(effectId === undefined ? {} : { effectId }) };
}

function applyEditTransaction(head: ProjectHead, label: string, commands: readonly SpikeCommand[]) {
  try {
    return applyTransaction(head.bundle.timeline, { label, commands }, head.bundle.visual.assets)
      .project;
  } catch (error) {
    throw new CommandFailure(
      'EDIT_OPERATION_REJECTED',
      error instanceof Error ? error.message : 'The edit was rejected by the shared command rules.',
      2,
    );
  }
}

function assertTimelineTrackEditable(
  head: ProjectHead,
  compositionId: string,
  trackId: string,
): void {
  const track = head.bundle.timeline.compositions[compositionId]?.tracks.find(
    (candidate) => candidate.id === trackId,
  );
  if (track === undefined)
    throw new CommandFailure('EDIT_TARGET_MISSING', 'The target timeline track is unavailable.', 2);
  if (track.locked === true)
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      'Unlock track "' + trackId + '" before editing it.',
      2,
    );
}

function assertPreparedMediaTrackEditable(
  head: ProjectHead,
  compositionId: string,
  trackId: string,
  controllerIntent: boolean,
): void {
  assertTimelineTrackEditable(head, compositionId, trackId);
  if (!controllerIntent) return;
  const visual = head.bundle.visual;
  const visualTracks =
    visual.compositions[compositionId]?.tracks.filter((track) => track.id === trackId) ?? [];
  const deckRows = (visual.timelineTrackDeck?.rows ?? []).filter(
    (row) => row.compositionId === compositionId && row.trackId === trackId,
  );
  if (
    visualTracks.some((track) => track.locked === true) ||
    deckRows.some((row) => row.locked === true)
  )
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      `Unlock track "${trackId}" before placing media.`,
      2,
    );
}

export function compileTimelineRemove(
  head: ProjectHead,
  operation: TimelineRemoveOperation,
): ProjectDocumentBundle {
  const timelineComposition = head.bundle.timeline.compositions[operation.compositionId];
  const visualComposition = head.bundle.visual.compositions[operation.compositionId];
  const timelineTrack = timelineComposition?.tracks.find((track) => track.id === operation.trackId);
  const visualTrack = visualComposition?.tracks.find((track) => track.id === operation.trackId);
  const source = timelineTrack?.clips.find((clip) => clip.id === operation.clipId);
  const visualSource = visualTrack?.clips.find((clip) => clip.id === operation.clipId);
  if (
    timelineComposition === undefined ||
    visualComposition === undefined ||
    timelineTrack === undefined ||
    source === undefined
  )
    throw new CommandFailure(
      'EDIT_REMOVE_SCOPE_MISMATCH',
      'The saved timeline and render project do not share the requested composition, track, and clip.',
      2,
    );
  const deckRow = head.bundle.visual.timelineTrackDeck?.rows.find(
    (row) => row.compositionId === operation.compositionId && row.trackId === operation.trackId,
  );
  if (
    timelineTrack.locked === true ||
    visualTrack?.locked === true ||
    head.bundle.visual.timelineTrackDeck?.rows.some(
      (row) =>
        row.compositionId === operation.compositionId &&
        row.trackId === operation.trackId &&
        row.locked === true,
    )
  )
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      `Unlock track "${operation.trackId}" before editing it.`,
      2,
    );
  const normalized = normalizeUniversalTimeline(head.bundle.visual).document;
  if (operation.ripple) {
    const otherTrack = (track: { readonly id: string }) => track.id !== operation.trackId;
    const otherLocked =
      timelineComposition.tracks.some((track) => otherTrack(track) && track.locked === true) ||
      visualComposition.tracks.some((track) => otherTrack(track) && track.locked === true) ||
      (head.bundle.visual.timelineTrackDeck?.rows ?? []).some(
        (row) =>
          row.compositionId === operation.compositionId &&
          row.trackId !== operation.trackId &&
          row.locked === true,
      );
    const otherPopulated =
      timelineComposition.tracks.some((track) => otherTrack(track) && track.clips.length > 0) ||
      visualComposition.tracks.some((track) => otherTrack(track) && track.clips.length > 0) ||
      normalized.items.some(
        (item) =>
          item.compositionId === operation.compositionId && item.trackId !== operation.trackId,
      );
    if (otherLocked || otherPopulated)
      throw new CommandFailure(
        'EDIT_RIPPLE_UNSAFE',
        otherLocked
          ? 'Ripple delete is unavailable while another track is locked; linked audio cannot be verified.'
          : 'Ripple delete is unavailable with clips on other tracks because linked counterparts cannot be verified.',
        2,
      );
  }
  const timelineFamily = timelineTrack.family ?? 'visual';
  const visualFamily =
    visualTrack === undefined
      ? deckRow?.family
      : (visualTrack.family ?? (visualTrack.kind === 'audio' ? 'audio' : 'visual'));
  if (
    (visualFamily !== undefined && timelineFamily !== visualFamily) ||
    (visualTrack !== undefined && timelineTrack.enabled !== visualTrack.enabled) ||
    (visualTrack !== undefined && timelineTrack.order !== visualTrack.order) ||
    (deckRow !== undefined && deckRow.family !== timelineFamily) ||
    (deckRow !== undefined && deckRow.enabled !== timelineTrack.enabled) ||
    (deckRow !== undefined && deckRow.order !== timelineTrack.order) ||
    timelineComposition.width !== visualComposition.width ||
    timelineComposition.height !== visualComposition.height ||
    timelineComposition.durationUs !== visualComposition.durationUs
  )
    throw new CommandFailure(
      'EDIT_REMOVE_SCOPE_MISMATCH',
      'The saved timeline and render project disagree about the target track or composition.',
      2,
    );
  if (source.kind !== 'video' || (visualSource !== undefined && visualSource.kind !== 'video'))
    throw new CommandFailure(
      'EDIT_REMOVE_UNSUPPORTED',
      'Only ordinary asset, text, scene3d, or html-scene clips can be removed by this CLI operation.',
      2,
    );
  const visual = head.bundle.visual;
  const originalClipObjects = projectMetadataRecord(visual.pluginData['joy.clipObjects']);
  const clipObjects = stringRecord(originalClipObjects);
  const elementKinds = projectMetadataRecord(visual.pluginData['joy.timelineElementKinds']) ?? {};
  const attachedObjectId = clipObjects[operation.clipId];
  const attachedObject =
    attachedObjectId !== undefined ? visual.visualObjects[attachedObjectId] : undefined;
  const asset = visual.assets[source.assetId];
  const clipElementKind = elementKinds[operation.clipId];
  const isScene3dClip =
    clipElementKind === 'scene3d' || Object.hasOwn(visual.sceneClips ?? {}, operation.clipId);
  const isTextClip =
    clipElementKind === 'text' || (asset === undefined && attachedObject?.kind === 'text');
  const isHtmlSceneClip =
    clipElementKind === 'html-scene' ||
    ((asset === undefined || asset.kind === 'other') && attachedObject?.kind === 'html-scene');
  const isObjectBackedClip = isScene3dClip || isTextClip || isHtmlSceneClip;
  if (
    !isObjectBackedClip &&
    (asset === undefined ||
      (timelineFamily === 'audio'
        ? asset.kind !== 'audio'
        : !['video', 'image'].includes(asset.kind)))
  )
    throw new CommandFailure(
      'EDIT_REMOVE_MEDIA_MISMATCH',
      'The source asset does not match the target timeline family.',
      2,
    );
  if (
    visualSource !== undefined &&
    (source.assetId !== visualSource.assetId ||
      source.startUs !== visualSource.startUs ||
      source.durationUs !== visualSource.durationUs ||
      source.sourceInUs !== visualSource.sourceInUs ||
      (source.playbackRate ?? 1) !== (visualSource.playbackRate ?? 1) ||
      (source.reversed === true) !== (visualSource.reversed === true) ||
      JSON.stringify(source.timeRemap ?? null) !==
        JSON.stringify(Reflect.get(visualSource as object, 'timeRemap') ?? null))
  )
    throw new CommandFailure(
      'EDIT_REMOVE_SCOPE_MISMATCH',
      'The source clip has different timing in the saved timeline and render project.',
      2,
    );

  const timelineMatches = Object.values(head.bundle.timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips.filter((clip) => clip.id === operation.clipId).map(() => 1),
    ),
  );
  const visualMatches = Object.values(head.bundle.visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips.filter((clip) => clip.id === operation.clipId).map(() => 1),
    ),
  );
  const sharedClipId = timelineMatches.length > 1 || visualMatches.length > 1;

  const sourceItems = normalized.items.filter((item) => item.id === operation.clipId);
  const item = sourceItems[0];
  const validStandardBinding =
    !isObjectBackedClip &&
    item !== undefined &&
    (item.elementKind === (timelineFamily === 'audio' ? 'audio' : 'video') ||
      (timelineFamily !== 'audio' &&
        item.elementKind === 'image' &&
        visual.assets[source.assetId]?.kind === 'image')) &&
    item.source.kind === 'asset' &&
    item.source.id === source.assetId;
  const validScene3dBinding =
    isScene3dClip &&
    item !== undefined &&
    item.elementKind === 'scene3d' &&
    item.source.kind === 'object' &&
    item.source.id === attachedObjectId;
  const validTextOrHtmlBinding =
    (isTextClip || isHtmlSceneClip) &&
    item !== undefined &&
    (item.elementKind === 'text' || item.elementKind === 'html-scene') &&
    ((item.source.kind === 'object' && item.source.id === attachedObjectId) ||
      (item.source.kind === 'asset' && item.source.id === source.assetId));
  if (
    !isObjectBackedClip &&
    (sourceItems.length !== 1 ||
      item?.compositionId !== operation.compositionId ||
      item.trackId !== operation.trackId ||
      item.startUs !== source.startUs ||
      item.durationUs !== source.durationUs ||
      !validStandardBinding ||
      item.sourceInUs !== source.sourceInUs)
  )
    throw new CommandFailure(
      'EDIT_REMOVE_SCOPE_MISMATCH',
      'The target clip does not have one exact render-project timeline binding.',
      2,
    );
  if (
    isObjectBackedClip &&
    sourceItems.length > 0 &&
    (sourceItems.length !== 1 ||
      item?.compositionId !== operation.compositionId ||
      item.trackId !== operation.trackId ||
      item.startUs !== source.startUs ||
      item.durationUs !== source.durationUs ||
      (!validScene3dBinding && !validTextOrHtmlBinding))
  )
    throw new CommandFailure(
      'EDIT_REMOVE_SCOPE_MISMATCH',
      'The target clip does not have one exact render-project timeline binding.',
      2,
    );
  const generatedControllerId = isObjectBackedClip
    ? (attachedObjectId ?? `media-controller-${operation.clipId}`)
    : `media-controller-${operation.clipId}`;
  const generatedController = visual.visualObjects[generatedControllerId];
  const controllerKeys = generatedController === undefined ? [] : Object.keys(generatedController);
  const transformKeys =
    generatedController === undefined ? [] : Object.keys(generatedController.transform);
  const isGeneratedController = isObjectBackedClip
    ? attachedObjectId !== undefined && generatedController !== undefined
    : attachedObjectId === generatedControllerId &&
      generatedController?.id === generatedControllerId &&
      generatedController.assetId === source.assetId &&
      generatedController.kind === (asset?.kind === 'image' ? 'image' : 'null') &&
      controllerKeys.every((key) => ['id', 'kind', 'assetId', 'transform'].includes(key)) &&
      transformKeys.every((key) =>
        [
          'x',
          'y',
          'scaleX',
          'scaleY',
          'rotationDeg',
          'opacity',
          'crop',
          'anchorX',
          'anchorY',
        ].includes(key),
      );
  const hasControllerReference =
    Object.values(visual.visualObjects).some(
      (object) => object.id !== generatedControllerId && object.parentId === generatedControllerId,
    ) ||
    Object.values(visual.compositions).some(
      (composition) => composition.activeCameraId === generatedControllerId,
    ) ||
    normalized.items.some(
      (entry) =>
        entry.id !== operation.clipId &&
        !entry.id.startsWith(`${operation.clipId}:object:`) &&
        (entry.source.kind === 'object' || entry.source.kind === 'controller') &&
        entry.source.id === generatedControllerId,
    ) ||
    (visual.audio?.effects ?? []).some((effect) => effect.targetId === generatedControllerId) ||
    Object.hasOwn(visual.audio?.clips ?? {}, generatedControllerId) ||
    Object.hasOwn(visual.clipColorGrades ?? {}, generatedControllerId) ||
    Object.hasOwn(elementKinds, generatedControllerId) ||
    Object.values(stringRecord(visual.pluginData['joy.effectLayerTargets'])).includes(
      generatedControllerId,
    ) ||
    Object.entries(clipObjects).some(
      ([clipId, objectId]) => clipId !== operation.clipId && objectId === generatedControllerId,
    );
  const removedEntities = isGeneratedController
    ? new Set([operation.clipId, generatedControllerId])
    : new Set([operation.clipId]);
  const hasLookReference = Object.values(head.bundle.lookInstances.instances).some(
    (look) =>
      Object.values(look.entityBindings).some((id) => removedEntities.has(id)) ||
      look.createdEntityIds.some((id) => removedEntities.has(id)),
  );
  const hasAnimation =
    !isObjectBackedClip &&
    Object.values(visual.propertyAnimations ?? {}).some(
      (animation) =>
        animation.binding.ownerId === operation.clipId ||
        (isGeneratedController && animation.binding.ownerId === generatedControllerId),
    );
  const hasTransition = (visual.transitions ?? []).some(
    (transition) =>
      transition.trackId === operation.trackId &&
      (transition.leftClipId === operation.clipId || transition.rightClipId === operation.clipId),
  );
  const hasAudioEffect = (visual.audio?.effects ?? []).some(
    (effect) => effect.targetId === operation.clipId,
  );
  const hasEffectLayer = Object.values(
    stringRecord(visual.pluginData['joy.effectLayerTargets']),
  ).includes(operation.clipId);
  const hasAttachedObject = Object.hasOwn(clipObjects, operation.clipId);
  const hasAuxiliaryBinding =
    !isObjectBackedClip &&
    normalized.items.some(
      (binding) =>
        binding.compositionId === operation.compositionId &&
        binding.trackId === operation.trackId &&
        binding.id.startsWith(`${operation.clipId}:object:`),
    );
  const hasSharedMetadata =
    Object.hasOwn(visual.audio?.clips ?? {}, operation.clipId) ||
    Object.hasOwn(visual.clipColorGrades ?? {}, operation.clipId) ||
    Object.hasOwn(elementKinds, operation.clipId) ||
    hasAttachedObject;
  if (
    hasAnimation ||
    hasTransition ||
    hasAudioEffect ||
    hasEffectLayer ||
    hasLookReference ||
    (hasAttachedObject && !isGeneratedController && !isObjectBackedClip) ||
    (isGeneratedController && hasControllerReference) ||
    hasAuxiliaryBinding ||
    (sharedClipId && hasSharedMetadata)
  )
    throw new CommandFailure(
      'EDIT_REMOVE_DEPENDENCY_UNSUPPORTED',
      'The clip has animation, transition, effect, Look, or shared-object references the CLI cannot remove safely.',
      2,
    );

  if (operation.ripple && (visualTrack === undefined || visualSource === undefined))
    throw new CommandFailure(
      'EDIT_REMOVE_DEPENDENCY_UNSUPPORTED',
      'Ripple removal needs mirrored visual clips so their generated controllers can be preserved safely.',
      2,
    );
  const downstream = operation.ripple
    ? timelineTrack.clips
        .filter((clip) => clip.startUs >= source.startUs + source.durationUs)
        .sort((left, right) => left.startUs - right.startUs)
    : [];
  const rippleStarts = new Map(
    downstream.map((clip) => [clip.id, clip.startUs - source.durationUs]),
  );
  for (const clip of downstream) {
    if (Object.hasOwn(clipObjects, clip.id))
      throw new CommandFailure(
        'EDIT_REMOVE_DEPENDENCY_UNSUPPORTED',
        'A ripple target has an attached object the CLI cannot move safely.',
        2,
      );
    const visualClip = visualTrack?.clips.find((candidate) => candidate.id === clip.id);
    const bindings = normalized.items.filter(
      (binding) =>
        binding.id === clip.id &&
        binding.compositionId === operation.compositionId &&
        binding.trackId === operation.trackId,
    );
    const binding = bindings[0];
    const hasTransition = (visual.transitions ?? []).some(
      (transition) =>
        transition.trackId === operation.trackId &&
        (transition.leftClipId === clip.id || transition.rightClipId === clip.id),
    );
    if (
      clip.kind !== 'video' ||
      visualClip?.kind !== 'video' ||
      visualClip.startUs !== clip.startUs ||
      visualClip.durationUs !== clip.durationUs ||
      visualClip.assetId !== clip.assetId ||
      visualClip.sourceInUs !== clip.sourceInUs ||
      (visualClip.playbackRate ?? 1) !== (clip.playbackRate ?? 1) ||
      (visualClip.reversed === true) !== (clip.reversed === true) ||
      JSON.stringify(Reflect.get(visualClip as object, 'timeRemap') ?? null) !==
        JSON.stringify(clip.timeRemap ?? null) ||
      bindings.length !== 1 ||
      binding?.startUs !== clip.startUs ||
      binding.durationUs !== clip.durationUs ||
      binding.source.kind !== 'asset' ||
      binding.source.id !== clip.assetId ||
      binding.sourceInUs !== clip.sourceInUs ||
      hasTransition
    )
      throw new CommandFailure(
        'EDIT_REMOVE_SCOPE_MISMATCH',
        'A ripple target has a different render or timeline binding, or a transition reference.',
        2,
      );
  }

  const commands: SpikeCommand[] = [
    {
      type: 'timeline.removeClip',
      payload: {
        compositionId: operation.compositionId,
        trackId: operation.trackId,
        clipId: operation.clipId,
      },
    },
    ...downstream.map((clip): SpikeCommand => ({
      type: 'timeline.moveClip',
      payload: {
        compositionId: operation.compositionId,
        trackId: operation.trackId,
        clipId: clip.id,
        newStartUs: rippleStarts.get(clip.id)!,
      },
    })),
  ];
  const timeline = applyEditTransaction(head, `Remove ${operation.clipId}`, commands);
  const afterTrack = timeline.compositions[operation.compositionId]?.tracks.find(
    (track) => track.id === operation.trackId,
  );
  if (
    afterTrack?.clips.some((clip) => clip.id === operation.clipId) !== false ||
    [...rippleStarts].some(
      ([clipId, startUs]) =>
        afterTrack?.clips.find((clip) => clip.id === clipId)?.startUs !== startUs,
    )
  )
    throw new CommandFailure(
      'EDIT_REMOVE_COMMAND_MISMATCH',
      'The shared timeline command did not remove and ripple the target clips.',
      2,
    );

  const compositions = Object.fromEntries(
    Object.entries(visual.compositions).map(([compositionId, composition]) => [
      compositionId,
      {
        ...composition,
        tracks: composition.tracks.map((track) =>
          compositionId === operation.compositionId && track.id === operation.trackId
            ? {
                ...track,
                clips: track.clips
                  .filter((clip) => clip.id !== operation.clipId)
                  .map((clip) => {
                    const startUs = rippleStarts.get(clip.id);
                    return startUs === undefined ? clip : { ...clip, startUs };
                  }),
              }
            : track,
        ),
      },
    ]),
  );
  const itemsWithoutTarget = normalized.items
    .filter((binding) => {
      if (binding.id === operation.clipId) return false;
      if (isObjectBackedClip && binding.id.startsWith(`${operation.clipId}:object:`)) return false;
      if (
        isGeneratedController &&
        (binding.source.kind === 'object' || binding.source.kind === 'controller') &&
        binding.source.id === generatedControllerId
      ) {
        return false;
      }
      return true;
    })
    .map((binding) => {
      const startUs =
        binding.compositionId === operation.compositionId && binding.trackId === operation.trackId
          ? rippleStarts.get(binding.id)
          : undefined;
      return startUs === undefined ? binding : { ...binding, startUs };
    });
  const targetItems = itemsWithoutTarget
    .filter(
      (binding) =>
        binding.compositionId === operation.compositionId && binding.trackId === operation.trackId,
    )
    .sort((left, right) => left.withinTrackOrder - right.withinTrackOrder);
  const order = new Map(targetItems.map((binding, index) => [binding.id, index]));
  const items = itemsWithoutTarget.map((binding) => {
    const withinTrackOrder = order.get(binding.id);
    return withinTrackOrder === undefined ? binding : { ...binding, withinTrackOrder };
  });
  const { [operation.clipId]: _removedElementKind, ...remainingElementKinds } = elementKinds;
  const pluginData = { ...visual.pluginData };
  if (Object.hasOwn(elementKinds, operation.clipId))
    pluginData['joy.timelineElementKinds'] = remainingElementKinds;
  if ((isGeneratedController || isObjectBackedClip) && originalClipObjects !== undefined) {
    const { [operation.clipId]: _removedClipObject, ...remainingClipObjects } = originalClipObjects;
    pluginData['joy.clipObjects'] = remainingClipObjects;
  }
  const visualObjects = isGeneratedController
    ? Object.fromEntries(
        Object.entries(visual.visualObjects).filter(([id]) => id !== generatedControllerId),
      )
    : visual.visualObjects;
  const remainingPropertyAnimations =
    visual.propertyAnimations === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(visual.propertyAnimations).filter(
            ([, animation]) => !removedEntities.has(animation.binding.ownerId),
          ),
        );
  const audio =
    visual.audio === undefined
      ? undefined
      : {
          ...visual.audio,
          clips: Object.fromEntries(
            Object.entries(visual.audio.clips).filter(([clipId]) => clipId !== operation.clipId),
          ),
        };
  const clipColorGrades = visual.clipColorGrades;
  const remainingColorGrades =
    clipColorGrades === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(clipColorGrades).filter(([clipId]) => clipId !== operation.clipId),
        );
  const remainingSceneClips =
    visual.sceneClips === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(visual.sceneClips).filter(([clipId]) => clipId !== operation.clipId),
        );
  return {
    ...head.bundle,
    timeline,
    visual: {
      ...visual,
      compositions,
      visualObjects,
      universalTimeline: { ...normalized, items },
      pluginData,
      ...(remainingPropertyAnimations === undefined
        ? {}
        : { propertyAnimations: remainingPropertyAnimations }),
      ...(audio === undefined ? {} : { audio }),
      ...(remainingColorGrades === undefined ? {} : { clipColorGrades: remainingColorGrades }),
      ...(remainingSceneClips === undefined ? {} : { sceneClips: remainingSceneClips }),
    },
  };
}

export function compileVisualObjectRemove(
  head: ProjectHead,
  operation: VisualObjectRemoveOperation,
): ProjectDocumentBundle {
  const visual = head.bundle.visual;
  const targetObject = visual.visualObjects[operation.objectId];
  if (targetObject === undefined) {
    throw new CommandFailure(
      'EDIT_OBJECT_NOT_FOUND',
      `Visual object "${operation.objectId}" was not found.`,
      2,
    );
  }
  const originalClipObjects = projectMetadataRecord(visual.pluginData['joy.clipObjects']);
  const clipObjects = stringRecord(originalClipObjects);
  const elementKinds = projectMetadataRecord(visual.pluginData['joy.timelineElementKinds']) ?? {};

  const detachedClipIds: string[] = [];
  const objectBackedClipIdsToRemove = new Set<string>();
  for (const [cid, oid] of Object.entries(clipObjects)) {
    if (oid === operation.objectId) {
      detachedClipIds.push(cid);
      const kind = elementKinds[cid];
      if (
        kind === 'html-scene' ||
        kind === 'text' ||
        kind === 'scene3d' ||
        targetObject.kind === 'html-scene' ||
        targetObject.kind === 'text'
      ) {
        objectBackedClipIdsToRemove.add(cid);
      }
    }
  }

  // Verify no clip being removed sits on a locked track.
  const timelineCommands: SpikeCommand[] = [];
  for (const comp of Object.values(head.bundle.timeline.compositions)) {
    const visualComp = visual.compositions[comp.id];
    for (const track of comp.tracks) {
      const hasRemovedClip = track.clips.some((clip) => objectBackedClipIdsToRemove.has(clip.id));
      if (!hasRemovedClip) continue;
      const visualTrack = visualComp?.tracks.find((candidate) => candidate.id === track.id);
      const deckLocked = (visual.timelineTrackDeck?.rows ?? []).some(
        (row) => row.compositionId === comp.id && row.trackId === track.id && row.locked === true,
      );
      if (track.locked === true || visualTrack?.locked === true || deckLocked) {
        throw new CommandFailure(
          'EDIT_TRACK_LOCKED',
          `Unlock track "${track.id}" before removing visual object "${operation.objectId}".`,
          2,
        );
      }
      for (const clip of track.clips) {
        if (objectBackedClipIdsToRemove.has(clip.id)) {
          timelineCommands.push({
            type: 'timeline.removeClip',
            payload: {
              compositionId: comp.id,
              trackId: track.id,
              clipId: clip.id,
            },
          });
        }
      }
    }
  }

  const timeline =
    timelineCommands.length > 0
      ? applyEditTransaction(head, `Remove visual object ${operation.objectId}`, timelineCommands)
      : head.bundle.timeline;

  const compositions =
    objectBackedClipIdsToRemove.size > 0
      ? Object.fromEntries(
          Object.entries(visual.compositions).map(([compositionId, composition]) => [
            compositionId,
            {
              ...composition,
              tracks: composition.tracks.map((track) => ({
                ...track,
                clips: track.clips.filter((clip) => !objectBackedClipIdsToRemove.has(clip.id)),
              })),
            },
          ]),
        )
      : visual.compositions;

  const visualObjects = Object.fromEntries(
    Object.entries(visual.visualObjects).filter(([id]) => id !== operation.objectId),
  );

  const pluginData = { ...visual.pluginData };
  if (originalClipObjects !== undefined && detachedClipIds.length > 0) {
    const remainingClipObjects = Object.fromEntries(
      Object.entries(originalClipObjects).filter(([cid]) => !detachedClipIds.includes(cid)),
    );
    pluginData['joy.clipObjects'] = remainingClipObjects;
  }
  if (objectBackedClipIdsToRemove.size > 0 && Object.keys(elementKinds).length > 0) {
    const remainingElementKinds = Object.fromEntries(
      Object.entries(elementKinds).filter(([cid]) => !objectBackedClipIdsToRemove.has(cid)),
    );
    pluginData['joy.timelineElementKinds'] = remainingElementKinds;
  }

  const normalized = normalizeUniversalTimeline(visual).document;
  const keptItems = normalized.items.filter((item) => {
    const matchesObject =
      (item.source.kind === 'object' || item.source.kind === 'controller') &&
      item.source.id === operation.objectId;
    const baseClipId = item.id.split(':object:')[0] ?? '';
    return (
      !matchesObject &&
      !objectBackedClipIdsToRemove.has(item.id) &&
      !objectBackedClipIdsToRemove.has(baseClipId)
    );
  });

  const removedOwners = new Set<string>([operation.objectId, ...objectBackedClipIdsToRemove]);
  const remainingPropertyAnimations =
    visual.propertyAnimations === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(visual.propertyAnimations).filter(
            ([, animation]) => !removedOwners.has(animation.binding.ownerId),
          ),
        );

  const remainingSceneClips =
    visual.sceneClips === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(visual.sceneClips).filter(
            ([clipId]) => !objectBackedClipIdsToRemove.has(clipId),
          ),
        );

  return {
    ...head.bundle,
    timeline,
    visual: {
      ...visual,
      compositions,
      visualObjects,
      universalTimeline: { ...normalized, items: keptItems },
      pluginData,
      ...(remainingPropertyAnimations === undefined
        ? {}
        : { propertyAnimations: remainingPropertyAnimations }),
      ...(remainingSceneClips === undefined ? {} : { sceneClips: remainingSceneClips }),
    },
  };
}

function validateTimelineTimingTarget(
  head: ProjectHead,
  operation:
    ClipRateOperation | ClipReverseOperation | ClipFreezeOperation | ClipDuplicateOperation,
) {
  const reverse = operation.kind === 'timeline.toggleClipReverse';
  const freeze = operation.kind === 'timeline.freezeFrame';
  const duplicate = operation.kind === 'timeline.duplicateClip';
  const scopeError = duplicate
    ? 'EDIT_DUPLICATE_SCOPE_MISMATCH'
    : freeze
      ? 'EDIT_FREEZE_SCOPE_MISMATCH'
      : reverse
        ? 'EDIT_REVERSE_SCOPE_MISMATCH'
        : 'EDIT_RATE_SCOPE_MISMATCH';
  const dependencyError = duplicate
    ? 'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED'
    : freeze
      ? 'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED'
      : reverse
        ? 'EDIT_REVERSE_DEPENDENCY_UNSUPPORTED'
        : 'EDIT_RATE_DEPENDENCY_UNSUPPORTED';
  const { timeline, visual } = head.bundle;
  const composition = timeline.compositions[operation.compositionId];
  const visualComposition = visual.compositions[operation.compositionId];
  const track = composition?.tracks.find((entry) => entry.id === operation.trackId);
  const visualTrack = visualComposition?.tracks.find((entry) => entry.id === operation.trackId);
  const clip = track?.clips.find((entry) => entry.id === operation.clipId);
  const visualClip = visualTrack?.clips.find((entry) => entry.id === operation.clipId);
  const timelineMatches = Object.values(timeline.compositions).flatMap((entry) =>
    entry.tracks.flatMap((row) => row.clips.filter((item) => item.id === operation.clipId)),
  );
  const visualMatches = Object.values(visual.compositions).flatMap((entry) =>
    entry.tracks.flatMap((row) => row.clips.filter((item) => item.id === operation.clipId)),
  );
  if (
    operation.compositionId !== timeline.rootCompositionId ||
    operation.compositionId !== visual.rootCompositionId ||
    composition === undefined ||
    visualComposition === undefined ||
    track === undefined ||
    visualTrack === undefined ||
    clip === undefined ||
    visualClip === undefined ||
    clip.kind !== 'video' ||
    visualClip.kind !== 'video' ||
    timelineMatches.length !== 1 ||
    visualMatches.length !== 1 ||
    composition.tracks.filter((entry) => entry.id === operation.trackId).length !== 1 ||
    visualComposition.tracks.filter((entry) => entry.id === operation.trackId).length !== 1 ||
    composition.width !== visualComposition.width ||
    composition.height !== visualComposition.height ||
    composition.durationUs !== visualComposition.durationUs ||
    (track.family ?? 'visual') !== 'visual' ||
    (visualTrack.family ?? (visualTrack.kind === 'audio' ? 'audio' : 'visual')) !== 'visual' ||
    clip.assetId !== visualClip.assetId ||
    clip.startUs !== visualClip.startUs ||
    clip.durationUs !== visualClip.durationUs ||
    clip.sourceInUs !== visualClip.sourceInUs ||
    (clip.playbackRate ?? 1) !== (visualClip.playbackRate ?? 1) ||
    (clip.reversed === true) !== (visualClip.reversed === true)
  )
    throw new CommandFailure(
      scopeError,
      'The saved timeline and render project must identify one matching root visual clip.',
      2,
    );
  assertTimelineTrackEditable(head, operation.compositionId, operation.trackId);
  const deckRows = (visual.timelineTrackDeck?.rows ?? []).filter(
    (row) => row.compositionId === operation.compositionId && row.trackId === operation.trackId,
  );
  if (visualTrack.locked === true || deckRows.some((row) => row.locked === true))
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      `Unlock track "${operation.trackId}" before editing it.`,
      2,
    );
  const deck = deckRows[0];
  if (
    deckRows.length > 1 ||
    track.order !== visualTrack.order ||
    track.enabled !== visualTrack.enabled ||
    (deck !== undefined &&
      (deck.family !== 'visual' || deck.order !== track.order || deck.enabled !== track.enabled))
  )
    throw new CommandFailure(scopeError, 'The saved track projections disagree.', 2);
  const items = normalizeUniversalTimeline(visual).document.items.filter(
    (item) => item.id === clip.id,
  );
  const item = items[0];
  if (
    items.length !== 1 ||
    item?.compositionId !== operation.compositionId ||
    item.trackId !== operation.trackId ||
    item.elementKind !== 'video' ||
    item.source.kind !== 'asset' ||
    item.source.id !== clip.assetId ||
    item.startUs !== clip.startUs ||
    item.durationUs !== clip.durationUs ||
    item.sourceInUs !== clip.sourceInUs ||
    visual.assets[clip.assetId]?.kind !== 'video'
  )
    throw new CommandFailure(
      scopeError,
      'The clip has no exact video asset and universal timeline binding.',
      2,
    );
  if (
    clip.timeRemap !== undefined ||
    Reflect.get(visualClip as object, 'timeRemap') !== undefined ||
    (!reverse && !duplicate && clip.reversed === true) ||
    (clip.playbackRate ?? 1) === 0
  )
    throw new CommandFailure(
      dependencyError,
      'Freeze, custom time remapping, and unsupported direction require Desktop editing.',
      2,
    );
  const rawBindings = visual.pluginData['joy.clipObjects'];
  const mappedBindings = projectMetadataRecord(rawBindings);
  if (
    (rawBindings !== undefined && mappedBindings === undefined) ||
    (Object.hasOwn(mappedBindings ?? {}, clip.id) && typeof mappedBindings?.[clip.id] !== 'string')
  )
    throw new CommandFailure(scopeError, 'The clip controller bindings are malformed.', 2);
  const bindings = stringRecord(mappedBindings);
  const controllerId = bindings[clip.id];
  const controller = controllerId === undefined ? undefined : visual.visualObjects[controllerId];
  if (
    controllerId !== undefined &&
    (controller === undefined ||
      controller.id !== controllerId ||
      controller.assetId !== clip.assetId ||
      Object.entries(bindings).some(([id, owner]) => id !== clip.id && owner === controllerId))
  )
    throw new CommandFailure(
      scopeError,
      'The clip controller is missing or shared with another clip.',
      2,
    );
  const hasDependentAnimation = Object.values(visual.propertyAnimations ?? {}).some(
    (animation) =>
      animation.binding.ownerId === clip.id ||
      (controllerId !== undefined && animation.binding.ownerId === controllerId),
  );
  const hasTransition = (visual.transitions ?? []).some(
    (transition) => transition.leftClipId === clip.id || transition.rightClipId === clip.id,
  );
  const hasLook = Object.values(head.bundle.lookInstances.instances).some(
    (look) =>
      Object.values(look.entityBindings).some((id) => id === clip.id || id === controllerId) ||
      look.createdEntityIds.some((id) => id === clip.id || id === controllerId),
  );
  const graphText = JSON.stringify(head.bundle.graph ?? {});
  if (
    visual.audio?.clips?.[clip.id] !== undefined ||
    (visual.audio?.effects ?? []).some(
      (effect) => effect.targetId === clip.id || effect.targetId === controllerId,
    ) ||
    hasDependentAnimation ||
    hasTransition ||
    hasLook ||
    (controller?.effects?.length ?? 0) > 0 ||
    Object.keys(controller?.animations ?? {}).length > 0 ||
    Object.keys(controller?.expressions ?? {}).length > 0 ||
    graphText.includes(JSON.stringify(clip.id)) ||
    (controllerId !== undefined && graphText.includes(JSON.stringify(controllerId)))
  )
    throw new CommandFailure(
      dependencyError,
      'The clip has timing-dependent audio, effects, animation, transition, Look, or graph data.',
      2,
    );
  return { visual, composition, visualTrack, clip };
}

function compileTimelineRate(head: ProjectHead, operation: ClipRateOperation) {
  const { visual, composition, visualTrack, clip } = validateTimelineTimingTarget(head, operation);
  if ((clip.playbackRate ?? 1) === operation.rate)
    throw new CommandFailure('EDIT_RATE_UNCHANGED', 'The clip already has that playback rate.', 2);
  const result = applyEditTransaction(head, `Set speed of ${clip.id}`, [
    {
      type: 'timeline.setClipRate',
      payload: {
        compositionId: operation.compositionId,
        trackId: operation.trackId,
        clipId: operation.clipId,
        playbackRate: operation.rate,
        preserveSourceRange: true,
      },
    },
  ]);
  const updated = result.compositions[operation.compositionId]?.tracks
    .find((row) => row.id === operation.trackId)
    ?.clips.find((entry) => entry.id === clip.id);
  if (
    updated === undefined ||
    updated.startUs + updated.durationUs > composition.durationUs ||
    visualTrack.clips.some(
      (other) =>
        other.id !== clip.id &&
        other.startUs < updated.startUs + updated.durationUs &&
        updated.startUs < other.startUs + other.durationUs,
    )
  )
    throw new CommandFailure(
      'EDIT_RATE_SCOPE_MISMATCH',
      'The updated range conflicts with another saved visual clip.',
      2,
    );
  const assetDuration = visual.assets[clip.assetId]?.descriptor?.durationUs;
  const oldSpan = clip.durationUs * (clip.playbackRate ?? 1);
  const newSpan = updated.durationUs * operation.rate;
  const tolerance = Number.EPSILON * Math.max(1, oldSpan, newSpan) * 16;
  if (
    !Number.isSafeInteger(assetDuration) ||
    assetDuration === undefined ||
    assetDuration <= 0 ||
    !Number.isFinite(oldSpan) ||
    !Number.isFinite(newSpan) ||
    Math.abs(newSpan - oldSpan) > tolerance ||
    clip.sourceInUs + oldSpan > assetDuration + tolerance ||
    clip.sourceInUs + newSpan > assetDuration + tolerance
  )
    throw new CommandFailure(
      'EDIT_RATE_SOURCE_RANGE',
      'This rate cannot preserve a source range within the known media duration at microsecond precision.',
      2,
    );
  return {
    ...head.bundle,
    timeline: result,
    visual: updateVisualClipTiming(
      visual,
      result,
      operation.compositionId,
      operation.trackId,
      operation.clipId,
    ),
  };
}

function compileTimelineReverse(head: ProjectHead, operation: ClipReverseOperation) {
  const { visual, composition, clip } = validateTimelineTimingTarget(head, operation);
  const rate = clip.playbackRate ?? 1;
  const assetDuration = visual.assets[clip.assetId]?.descriptor?.durationUs;
  // Integral rates guarantee exact mirroring at microsecond resolution; fractional rates
  // can differ at rounding ties and are not claimed by this bounded route.
  const span = (clip.durationUs - 1) * rate;
  const low = clip.reversed === true ? clip.sourceInUs - span : clip.sourceInUs;
  const high = clip.reversed === true ? clip.sourceInUs : clip.sourceInUs + span;
  if (
    !Number.isSafeInteger(rate) ||
    rate < 1 ||
    rate > 8 ||
    !Number.isSafeInteger(clip.startUs) ||
    clip.startUs < 0 ||
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0 ||
    !Number.isSafeInteger(clip.startUs + clip.durationUs) ||
    clip.startUs + clip.durationUs > composition.durationUs ||
    !Number.isSafeInteger(span) ||
    !Number.isSafeInteger(clip.sourceInUs) ||
    !Number.isSafeInteger(assetDuration) ||
    assetDuration === undefined ||
    assetDuration <= 0 ||
    low < 0 ||
    high >= assetDuration ||
    !Number.isSafeInteger(high)
  )
    throw new CommandFailure(
      'EDIT_REVERSE_SOURCE_RANGE',
      'Reverse requires an integral playback rate and a fully bounded source window.',
      2,
    );
  const result = applyEditTransaction(head, `Reverse ${clip.id}`, [
    {
      type: 'timeline.toggleClipReverse',
      payload: {
        compositionId: operation.compositionId,
        trackId: operation.trackId,
        clipId: operation.clipId,
      },
    },
  ]);
  const updated = result.compositions[operation.compositionId]?.tracks
    .find((row) => row.id === operation.trackId)
    ?.clips.find((entry) => entry.id === clip.id);
  const expectedStart = clip.reversed === true ? low : high;
  if (
    updated === undefined ||
    updated.kind !== 'video' ||
    updated.sourceInUs !== expectedStart ||
    updated.startUs !== clip.startUs ||
    updated.durationUs !== clip.durationUs ||
    (updated.playbackRate ?? 1) !== rate ||
    (updated.reversed === true) === (clip.reversed === true)
  )
    throw new CommandFailure(
      'EDIT_REVERSE_SOURCE_RANGE',
      'The shared reverse command did not preserve the requested source window.',
      2,
    );
  return {
    ...head.bundle,
    timeline: result,
    visual: updateVisualClipTiming(
      visual,
      result,
      operation.compositionId,
      operation.trackId,
      operation.clipId,
      true,
    ),
  };
}

function generatedMediaController(
  visual: ProjectHead['bundle']['visual'],
  compositionId: string,
  clipId: string,
  assetId: string,
  mediaKind: 'video' | 'image',
) {
  const composition = visual.compositions[compositionId];
  const width = visual.assets[assetId]?.descriptor?.width;
  const height = visual.assets[assetId]?.descriptor?.height;
  const fitted =
    composition !== undefined &&
    width !== undefined &&
    height !== undefined &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
      ? Math.min(composition.width / width, composition.height / height)
      : undefined;
  return {
    id: `media-controller-${clipId}`,
    kind: mediaKind === 'image' ? ('image' as const) : ('null' as const),
    assetId,
    transform: {
      x: fitted === undefined ? 0 : (composition!.width - width! * fitted) / 2,
      y: fitted === undefined ? 0 : (composition!.height - height! * fitted) / 2,
      scaleX: fitted ?? 1,
      scaleY: fitted ?? 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  };
}

/** Copy only the untouched controller generated by public visual video placement. */
function copyPlainVideoController(
  head: ProjectHead,
  clip: { readonly id: string; readonly assetId: string },
  compositionId: string,
  newIds: readonly string[],
) {
  const visual = head.bundle.visual;
  const id = `media-controller-${clip.id}`;
  const bindings = projectMetadataRecord(visual.pluginData['joy.clipObjects']);
  const controller = visual.visualObjects[id];
  if (bindings?.[clip.id] !== id || controller === undefined) return undefined;
  if (
    normalizeUniversalTimeline(visual).document.items.some(
      (item) =>
        (item.source.kind === 'object' || item.source.kind === 'controller') &&
        item.source.id === id,
    )
  )
    return undefined;
  const expected = generatedMediaController(visual, compositionId, clip.id, clip.assetId, 'video');
  const { [clip.id]: _binding, ...otherBindings } = bindings;
  const { [id]: _controller, ...otherObjects } = visual.visualObjects;
  const otherPlugins = { ...visual.pluginData };
  delete otherPlugins['joy.clipObjects'];
  delete otherPlugins['joy.timelineElementKinds'];
  delete otherPlugins['joy.clipMediaKinds'];
  const refs = JSON.stringify({
    otherBindings,
    otherObjects,
    otherPlugins,
    graph: head.bundle.graph ?? {},
    animations: visual.propertyAnimations ?? {},
    looks: head.bundle.lookInstances,
    audio: visual.audio ?? {},
  });
  if (!isDeepStrictEqual(controller, expected) || refs.includes(clip.id) || refs.includes(id))
    return undefined;
  const pluginData = { ...visual.pluginData, 'joy.clipObjects': otherBindings };
  const objects = { ...otherObjects };
  const addedBindings = { ...bindings };
  const addedObjects = { ...visual.visualObjects };
  const existing = JSON.stringify(head.bundle);
  for (const newId of newIds) {
    const target = `media-controller-${newId}`;
    if (
      Object.hasOwn(bindings, newId) ||
      Object.hasOwn(visual.visualObjects, target) ||
      existing.includes(target)
    )
      return { collision: true as const };
    addedBindings[newId] = target;
    addedObjects[target] = { ...controller, id: target };
  }
  return { collision: false as const, pluginData, objects, addedBindings, addedObjects };
}
function compileTimelineDuplicate(head: ProjectHead, operation: ClipDuplicateOperation) {
  const { visual, composition, visualTrack, clip } = validateTimelineTimingTarget(head, operation);
  const visualComposition = visual.compositions[operation.compositionId]!;
  const visualClip = visualTrack.clips.find((item) => item.id === clip.id)!;
  const timelineTrack = head.bundle.timeline.compositions[operation.compositionId]!.tracks.find(
    (item) => item.id === operation.trackId,
  )!;
  const allowedFields = new Set([
    'id',
    'kind',
    'assetId',
    'startUs',
    'durationUs',
    'sourceInUs',
    'playbackRate',
    'reversed',
  ]);
  if (
    visualClip.kind !== 'video' ||
    Object.keys(clip).some((key) => !allowedFields.has(key)) ||
    Object.keys(visualClip).some((key) => !allowedFields.has(key))
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED',
      'Unknown per-clip fields cannot be safely copied.',
      2,
    );
  const ordered = (clips: readonly { readonly startUs: number }[]) =>
    clips.every((entry, index) => index === 0 || clips[index - 1]!.startUs <= entry.startUs);
  if (!ordered(timelineTrack.clips) || !ordered(visualTrack.clips))
    throw new CommandFailure(
      'EDIT_DUPLICATE_SCOPE_MISMATCH',
      'The saved track ordering is inconsistent.',
      2,
    );
  const controllerCopy = copyPlainVideoController(head, clip, operation.compositionId, [
    operation.newClipId,
  ]);
  if (controllerCopy?.collision)
    throw new CommandFailure(
      'EDIT_DUPLICATE_ID_COLLISION',
      'A generated controller ID is already in use.',
      2,
    );
  const pluginData = { ...visual.pluginData };
  const otherPluginData: Record<string, JsonValue> = {
    ...(controllerCopy?.pluginData ?? visual.pluginData),
  };
  const otherObjects = controllerCopy?.objects ?? visual.visualObjects;
  for (const key of ['joy.timelineElementKinds', 'joy.clipMediaKinds']) {
    const raw = visual.pluginData[key];
    delete otherPluginData[key];
    if (raw === undefined) continue;
    const entries = projectMetadataRecord(raw);
    if (entries === undefined)
      throw new CommandFailure(
        'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED',
        'Clip media metadata is malformed.',
        2,
      );
    const value = entries[clip.id];
    const { [clip.id]: _source, ...others } = entries;
    if ((value !== undefined && value !== 'video') || JSON.stringify(others).includes(clip.id))
      throw new CommandFailure(
        'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED',
        'Clip media metadata is ambiguous.',
        2,
      );
    if (value === 'video') pluginData[key] = { ...entries, [operation.newClipId]: value };
  }
  if (
    Object.hasOwn(visual.clipColorGrades ?? {}, clip.id) ||
    JSON.stringify(otherPluginData).includes(clip.id) ||
    JSON.stringify(otherObjects).includes(clip.id) ||
    JSON.stringify(visual.propertyAnimations ?? {}).includes(clip.id) ||
    JSON.stringify(head.bundle.graph ?? {}).includes(clip.id)
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED',
      'Clip-specific metadata, grade, objects or animation cannot be copied safely.',
      2,
    );
  if (JSON.stringify(head.bundle).includes(operation.newClipId))
    throw new CommandFailure(
      'EDIT_DUPLICATE_ID_COLLISION',
      'The generated clip ID is already used in the saved project.',
      2,
    );
  const visualRate = visualComposition.frameRate;
  const rateParts = [
    composition.frameRate.num,
    composition.frameRate.den,
    visualRate.num,
    visualRate.den,
  ];
  if (
    !rateParts.every((part) => Number.isSafeInteger(part) && part > 0) ||
    !rationalsEqual(composition.frameRate, visualRate)
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_SCOPE_MISMATCH',
      'The timeline and render project have different or invalid frame rates.',
      2,
    );
  const end = operation.newStartUs + clip.durationUs;
  if (
    !Number.isSafeInteger(operation.newStartUs) ||
    operation.newStartUs < 0 ||
    !Number.isSafeInteger(end) ||
    end > composition.durationUs ||
    !isFrameAlignedUs(operation.newStartUs, composition.frameRate) ||
    !isFrameAlignedUs(operation.newStartUs, visualRate)
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_RANGE_INVALID',
      'Choose a frame-aligned start that fits within the root composition.',
      2,
    );
  const rate = clip.playbackRate ?? 1;
  const duration = visual.assets[clip.assetId]?.descriptor?.durationUs;
  const span = Math.round((clip.durationUs - 1) * rate);
  const low = clip.reversed === true ? clip.sourceInUs - span : clip.sourceInUs;
  const high = clip.reversed === true ? clip.sourceInUs : clip.sourceInUs + span;
  if (
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0 ||
    !Number.isSafeInteger(clip.sourceInUs) ||
    !Number.isFinite(rate) ||
    rate < 0.1 ||
    rate > 8 ||
    !Number.isSafeInteger(duration) ||
    duration === undefined ||
    duration <= 0 ||
    !Number.isSafeInteger(span) ||
    !Number.isSafeInteger(low) ||
    !Number.isSafeInteger(high) ||
    low < 0 ||
    high >= duration
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_SOURCE_RANGE',
      'The source clip must have a fully bounded video window.',
      2,
    );
  const universal = visual.universalTimeline ?? normalizeUniversalTimeline(visual).document;
  const sameTrack = universal.items.filter(
    (item) => item.compositionId === operation.compositionId && item.trackId === operation.trackId,
  );
  const source = sameTrack.find((item) => item.id === clip.id)!;
  const orders = sameTrack.map((item) => item.withinTrackOrder);
  const maximumOrder = orders.reduce((max, order) => Math.max(max, order), -1);
  const validRange = (item: { readonly startUs: number; readonly durationUs: number }) =>
    Number.isSafeInteger(item.startUs) &&
    item.startUs >= 0 &&
    Number.isSafeInteger(item.durationUs) &&
    item.durationUs > 0 &&
    Number.isSafeInteger(item.startUs + item.durationUs);
  if (
    orders.some((order) => !Number.isSafeInteger(order) || order < 0) ||
    new Set(orders).size !== orders.length ||
    !Number.isSafeInteger(maximumOrder + 1) ||
    timelineTrack.clips.some((item) => !validRange(item)) ||
    visualTrack.clips.some((item) => !validRange(item)) ||
    sameTrack.some((item) => !validRange(item))
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_SCOPE_MISMATCH',
      'The saved track ordering or ranges are invalid.',
      2,
    );
  const overlaps = (start: number, durationUs: number) =>
    start < end && operation.newStartUs < start + durationUs;
  if (
    visualTrack.clips.some((item) => overlaps(item.startUs, item.durationUs)) ||
    sameTrack.some((item) => overlaps(item.startUs, item.durationUs))
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_COLLISION',
      'The target position overlaps an existing visual or universal item.',
      2,
    );
  const timeline = applyEditTransaction(head, `Duplicate ${clip.id}`, [
    {
      type: 'timeline.duplicateClip',
      payload: {
        compositionId: operation.compositionId,
        trackId: operation.trackId,
        clipId: operation.clipId,
        newClipId: operation.newClipId,
        newStartUs: operation.newStartUs,
      },
    },
  ]);
  const copy = timeline.compositions[operation.compositionId]?.tracks
    .find((item) => item.id === operation.trackId)
    ?.clips.find((item) => item.id === operation.newClipId);
  if (
    copy === undefined ||
    copy.kind !== 'video' ||
    copy.startUs !== operation.newStartUs ||
    copy.durationUs !== clip.durationUs ||
    copy.assetId !== clip.assetId ||
    copy.sourceInUs !== clip.sourceInUs ||
    (copy.playbackRate ?? 1) !== rate ||
    (copy.reversed === true) !== (clip.reversed === true)
  )
    throw new CommandFailure(
      'EDIT_DUPLICATE_SCOPE_MISMATCH',
      'The shared duplicate command did not preserve the source window.',
      2,
    );
  const visualCopy = { ...visualClip, id: operation.newClipId, startUs: operation.newStartUs };
  const insertAt = visualTrack.clips.findIndex((item) => item.startUs > operation.newStartUs);
  const visualClips = [...visualTrack.clips];
  visualClips.splice(insertAt < 0 ? visualClips.length : insertAt, 0, visualCopy);
  return {
    ...head.bundle,
    timeline,
    visual: {
      ...visual,
      pluginData:
        controllerCopy === undefined
          ? pluginData
          : { ...pluginData, 'joy.clipObjects': controllerCopy.addedBindings },
      visualObjects: controllerCopy?.addedObjects ?? visual.visualObjects,
      compositions: {
        ...visual.compositions,
        [operation.compositionId]: {
          ...visualComposition,
          tracks: visualComposition.tracks.map((item) =>
            item.id === operation.trackId ? { ...item, clips: visualClips } : item,
          ),
        },
      },
      universalTimeline: {
        ...universal,
        items: [
          ...universal.items,
          {
            ...source,
            id: operation.newClipId,
            startUs: operation.newStartUs,
            withinTrackOrder: maximumOrder + 1,
          },
        ],
      },
    },
  };
}

function compileTimelineFreeze(head: ProjectHead, operation: ClipFreezeOperation) {
  const { visual, composition, visualTrack, clip } = validateTimelineTimingTarget(head, operation);
  const visualFrameRate = visual.compositions[operation.compositionId]!.frameRate;
  const frameParts = [
    composition.frameRate.num,
    composition.frameRate.den,
    visualFrameRate.num,
    visualFrameRate.den,
  ];
  if (
    !frameParts.every((part) => Number.isSafeInteger(part) && part > 0) ||
    !rationalsEqual(composition.frameRate, visualFrameRate)
  )
    throw new CommandFailure(
      'EDIT_FREEZE_SCOPE_MISMATCH',
      'The saved timeline and render project have different or invalid frame rates.',
      2,
    );
  const timelineTrack = head.bundle.timeline.compositions[operation.compositionId]!.tracks.find(
    (entry) => entry.id === operation.trackId,
  )!;
  const visualClip = visualTrack.clips[0];
  const allowedFields = new Set([
    'id',
    'kind',
    'assetId',
    'startUs',
    'durationUs',
    'sourceInUs',
    'playbackRate',
    'reversed',
  ]);
  if (
    visualClip === undefined ||
    Object.keys(clip).some((key) => !allowedFields.has(key)) ||
    Object.keys(visualClip).some((key) => !allowedFields.has(key))
  )
    throw new CommandFailure(
      'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED',
      'Unknown per-clip fields cannot be safely copied to derived segments.',
      2,
    );
  const normalized = normalizeUniversalTimeline(visual).document;
  const sourceItems = normalized.items.filter(
    (item) => item.compositionId === operation.compositionId && item.trackId === operation.trackId,
  );
  if (
    timelineTrack.clips.length !== 1 ||
    visualTrack.clips.length !== 1 ||
    sourceItems.length !== 1 ||
    sourceItems[0]?.id !== clip.id ||
    !Number.isSafeInteger(sourceItems[0]?.withinTrackOrder) ||
    sourceItems[0]!.withinTrackOrder < 0 ||
    !Number.isSafeInteger(sourceItems[0]!.withinTrackOrder + 2)
  )
    throw new CommandFailure(
      'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED',
      'The target track must contain exactly one ordinary clip; other placements would need ripple.',
      2,
    );
  const controllerCopy = copyPlainVideoController(head, clip, operation.compositionId, [
    operation.freezeClipId,
    operation.rightClipId,
  ]);
  if (controllerCopy?.collision)
    throw new CommandFailure(
      'EDIT_FREEZE_ID_COLLISION',
      'A generated controller ID is already in use.',
      2,
    );
  const pluginData = { ...visual.pluginData };
  const otherPluginData: Record<string, JsonValue> = {
    ...(controllerCopy?.pluginData ?? visual.pluginData),
  };
  const otherObjects = controllerCopy?.objects ?? visual.visualObjects;
  for (const key of ['joy.timelineElementKinds', 'joy.clipMediaKinds']) {
    const raw = visual.pluginData[key];
    delete otherPluginData[key];
    if (raw === undefined) continue;
    const entries = projectMetadataRecord(raw);
    if (entries === undefined)
      throw new CommandFailure(
        'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED',
        'Clip media metadata is malformed.',
        2,
      );
    const value = entries[clip.id];
    const { [clip.id]: _source, ...others } = entries;
    if (
      (value !== undefined && value !== 'video') ||
      JSON.stringify(others).includes(JSON.stringify(clip.id))
    )
      throw new CommandFailure(
        'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED',
        'Clip media metadata is ambiguous.',
        2,
      );
    if (value === 'video')
      pluginData[key] = {
        ...entries,
        [operation.freezeClipId]: value,
        [operation.rightClipId]: value,
      };
  }
  if (
    Object.hasOwn(visual.clipColorGrades ?? {}, clip.id) ||
    JSON.stringify(otherPluginData).includes(JSON.stringify(clip.id)) ||
    JSON.stringify(otherObjects).includes(JSON.stringify(clip.id)) ||
    JSON.stringify(visual.propertyAnimations ?? {}).includes(JSON.stringify(clip.id))
  )
    throw new CommandFailure(
      'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED',
      'Clip-specific metadata, grade, objects or animation cannot be remapped by this route.',
      2,
    );
  const existing = JSON.stringify(head.bundle);
  if (
    operation.freezeClipId === operation.rightClipId ||
    existing.includes(JSON.stringify(operation.freezeClipId)) ||
    existing.includes(JSON.stringify(operation.rightClipId))
  )
    throw new CommandFailure(
      'EDIT_FREEZE_ID_COLLISION',
      'A generated freeze segment ID is already used in the saved project.',
      2,
    );
  const rate = clip.playbackRate ?? 1;
  const duration = visual.assets[clip.assetId]?.descriptor?.durationUs;
  const sourceEnd = clip.sourceInUs + (clip.durationUs - 1) * rate;
  const sourceAtCut = clip.sourceInUs + (operation.atUs - clip.startUs) * rate;
  if (
    !Number.isSafeInteger(rate) ||
    rate < 1 ||
    rate > 8 ||
    !Number.isSafeInteger(clip.startUs) ||
    clip.startUs < 0 ||
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0 ||
    !Number.isSafeInteger(clip.sourceInUs) ||
    clip.sourceInUs < 0 ||
    !Number.isSafeInteger(duration) ||
    duration === undefined ||
    duration <= 0 ||
    !Number.isSafeInteger(sourceEnd) ||
    sourceEnd >= duration ||
    !Number.isSafeInteger(sourceAtCut) ||
    sourceAtCut < clip.sourceInUs ||
    sourceAtCut >= duration
  )
    throw new CommandFailure(
      'EDIT_FREEZE_SOURCE_RANGE',
      'Freeze requires an integral playback rate and a fully bounded source window.',
      2,
    );
  if (
    !Number.isSafeInteger(operation.atUs) ||
    !Number.isSafeInteger(operation.holdUs) ||
    operation.holdUs <= 0 ||
    operation.atUs <= clip.startUs ||
    operation.atUs >= clip.startUs + clip.durationUs ||
    !Number.isSafeInteger(operation.atUs + operation.holdUs) ||
    !isFrameAlignedUs(operation.atUs, composition.frameRate) ||
    !isFrameAlignedUs(operation.atUs + operation.holdUs, composition.frameRate) ||
    !isFrameAlignedUs(operation.atUs, visualFrameRate) ||
    !isFrameAlignedUs(operation.atUs + operation.holdUs, visualFrameRate) ||
    !Number.isSafeInteger(clip.startUs + clip.durationUs + operation.holdUs) ||
    clip.startUs + clip.durationUs + operation.holdUs > composition.durationUs
  )
    throw new CommandFailure(
      'EDIT_FREEZE_RANGE_INVALID',
      'Choose an interior frame and a positive frame-aligned hold within the composition.',
      2,
    );
  const timeline = applyEditTransaction(head, `Freeze ${clip.id}`, [
    {
      type: 'timeline.freezeFrame',
      payload: {
        compositionId: operation.compositionId,
        trackId: operation.trackId,
        clipId: operation.clipId,
        atUs: operation.atUs,
        holdUs: operation.holdUs,
        freezeClipId: operation.freezeClipId,
        rightClipId: operation.rightClipId,
      },
    },
  ]);
  const editedTrack = timeline.compositions[operation.compositionId]?.tracks.find(
    (entry) => entry.id === operation.trackId,
  );
  const clips = editedTrack?.clips;
  if (
    clips?.length !== 3 ||
    clips[0]?.id !== clip.id ||
    clips[1]?.id !== operation.freezeClipId ||
    clips[2]?.id !== operation.rightClipId ||
    clips[0].kind !== 'video' ||
    clips[1].kind !== 'video' ||
    clips[2].kind !== 'video' ||
    clips[0].sourceInUs !== clip.sourceInUs ||
    clips[0].durationUs !== operation.atUs - clip.startUs ||
    clips[1].sourceInUs !== sourceAtCut ||
    clips[1].playbackRate !== 0 ||
    clips[1].startUs !== operation.atUs ||
    clips[1].durationUs !== operation.holdUs ||
    clips[2].sourceInUs !== sourceAtCut ||
    clips[2].startUs !== operation.atUs + operation.holdUs ||
    clips[2].durationUs !== clip.durationUs - (operation.atUs - clip.startUs)
  )
    throw new CommandFailure(
      'EDIT_FREEZE_SCOPE_MISMATCH',
      'The shared freeze command did not produce the expected source-continuous segments.',
      2,
    );
  const visualComposition = visual.compositions[operation.compositionId]!;
  const compositions = {
    ...visual.compositions,
    [operation.compositionId]: {
      ...visualComposition,
      tracks: visualComposition.tracks.map((track) =>
        track.id === operation.trackId ? { ...track, clips } : track,
      ),
    },
  };
  const source = sourceItems[0]!;
  const replacement = clips.map((item, index) => {
    if (item.kind !== 'video')
      throw new CommandFailure(
        'EDIT_FREEZE_SCOPE_MISMATCH',
        'The derived segment is not a video.',
        2,
      );
    return {
      ...source,
      id: item.id,
      startUs: item.startUs,
      durationUs: item.durationUs,
      sourceInUs: item.sourceInUs,
      withinTrackOrder: source.withinTrackOrder + index,
    };
  });
  const items = normalized.items.flatMap((item) => (item.id === clip.id ? replacement : [item]));
  const audio = visual.audio ?? {
    clips: {},
    buses: [
      { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
    ],
    effects: [],
  };
  return {
    ...head.bundle,
    timeline,
    visual: {
      ...visual,
      compositions,
      pluginData:
        controllerCopy === undefined
          ? pluginData
          : { ...pluginData, 'joy.clipObjects': controllerCopy.addedBindings },
      visualObjects: controllerCopy?.addedObjects ?? visual.visualObjects,
      universalTimeline: { ...normalized, items },
      audio: {
        ...audio,
        clips: {
          ...audio.clips,
          [operation.freezeClipId]: { gain: 1, pan: 0, mute: true, solo: false },
        },
      },
    },
  };
}

function compileTimelineSplit(head: ProjectHead, operation: TimelineSplitOperation) {
  const timelineComposition = head.bundle.timeline.compositions[operation.compositionId];
  const visualComposition = head.bundle.visual.compositions[operation.compositionId];
  const timelineTrack = timelineComposition?.tracks.find((track) => track.id === operation.trackId);
  const visualTrack = visualComposition?.tracks.find((track) => track.id === operation.trackId);
  const source = timelineTrack?.clips.find((clip) => clip.id === operation.clipId);
  const visualSource = visualTrack?.clips.find((clip) => clip.id === operation.clipId);
  if (
    timelineComposition === undefined ||
    visualComposition === undefined ||
    timelineTrack === undefined ||
    source === undefined
  )
    throw new CommandFailure(
      'EDIT_SPLIT_SCOPE_MISMATCH',
      'The saved timeline and render project do not share the requested composition, track, and clip.',
      2,
    );
  const deckRow = head.bundle.visual.timelineTrackDeck?.rows.find(
    (row) => row.compositionId === operation.compositionId && row.trackId === operation.trackId,
  );
  if (timelineTrack.locked === true || visualTrack?.locked === true || deckRow?.locked === true)
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      `Unlock track "${operation.trackId}" before editing it.`,
      2,
    );
  const timelineFamily = timelineTrack.family ?? 'visual';
  const visualFamily =
    visualTrack === undefined
      ? deckRow?.family
      : (visualTrack.family ?? (visualTrack.kind === 'audio' ? 'audio' : 'visual'));
  if (
    (visualFamily !== undefined && timelineFamily !== visualFamily) ||
    (visualTrack !== undefined && timelineTrack.enabled !== visualTrack.enabled) ||
    (visualTrack !== undefined && timelineTrack.order !== visualTrack.order) ||
    (deckRow !== undefined && deckRow.family !== timelineFamily) ||
    (deckRow !== undefined && deckRow.enabled !== timelineTrack.enabled) ||
    (deckRow !== undefined && deckRow.order !== timelineTrack.order) ||
    timelineComposition.width !== visualComposition.width ||
    timelineComposition.height !== visualComposition.height ||
    timelineComposition.durationUs !== visualComposition.durationUs
  )
    throw new CommandFailure(
      'EDIT_SPLIT_SCOPE_MISMATCH',
      'The saved timeline and render project disagree about the target track or composition.',
      2,
    );
  if (source.kind !== 'video' || (visualSource !== undefined && visualSource.kind !== 'video'))
    throw new CommandFailure(
      'EDIT_SPLIT_UNSUPPORTED',
      'Only ordinary asset clips can be split by this CLI operation.',
      2,
    );
  if (
    source.timeRemap !== undefined ||
    (visualSource !== undefined && Reflect.get(visualSource as object, 'timeRemap') !== undefined)
  )
    throw new CommandFailure(
      'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED',
      'The clip has a custom source time remap that the CLI cannot rebase safely.',
      2,
    );
  if (
    visualSource !== undefined &&
    (source.assetId !== visualSource.assetId ||
      source.startUs !== visualSource.startUs ||
      source.durationUs !== visualSource.durationUs ||
      source.sourceInUs !== visualSource.sourceInUs ||
      (source.playbackRate ?? 1) !== (visualSource.playbackRate ?? 1) ||
      (source.reversed === true) !== (visualSource.reversed === true))
  )
    throw new CommandFailure(
      'EDIT_SPLIT_SCOPE_MISMATCH',
      'The source clip has different timing in the saved timeline and render project.',
      2,
    );
  const asset = head.bundle.visual.assets[source.assetId];
  if (
    asset === undefined ||
    (timelineFamily === 'audio' ? asset.kind !== 'audio' : !['video', 'image'].includes(asset.kind))
  )
    throw new CommandFailure(
      'EDIT_SPLIT_MEDIA_MISMATCH',
      'The source asset does not match the target timeline family.',
      2,
    );
  const endUs = source.startUs + source.durationUs;
  if (
    !Number.isSafeInteger(operation.atUs) ||
    operation.atUs <= source.startUs ||
    operation.atUs >= endUs
  )
    throw new CommandFailure(
      'EDIT_RANGE_INVALID',
      'The split point must be strictly inside the source clip.',
      2,
    );
  const visual = head.bundle.visual;
  const clipObjectMetadata = projectMetadataRecord(visual.pluginData['joy.clipObjects']) ?? {};
  const elementKindMetadata =
    projectMetadataRecord(visual.pluginData['joy.timelineElementKinds']) ?? {};
  const imageMatteMetadata = projectMetadataRecord(visual.pluginData['joy.imageMatte']) ?? {};
  const clipObjects = stringRecord(clipObjectMetadata);
  const elementKinds = stringRecord(elementKindMetadata);
  const boundObjectId = clipObjects[operation.clipId];
  const generatedControllerId = `media-controller-${operation.clipId}`;
  const isGeneratedController = boundObjectId === generatedControllerId;
  const splitBoundObjectId =
    boundObjectId === undefined
      ? undefined
      : isGeneratedController
        ? `media-controller-${operation.newClipId}`
        : `split-object-${operation.newClipId}`;
  if (
    Object.values(head.bundle.timeline.compositions).some((composition) =>
      composition.tracks.some((track) =>
        track.clips.some((clip) => clip.id === operation.newClipId),
      ),
    ) ||
    Object.values(visual.compositions).some((composition) =>
      composition.tracks.some((track) =>
        track.clips.some((clip) => clip.id === operation.newClipId),
      ),
    ) ||
    Object.hasOwn(visual.audio?.clips ?? {}, operation.newClipId) ||
    Object.hasOwn(visual.clipColorGrades ?? {}, operation.newClipId) ||
    Object.hasOwn(clipObjects, operation.newClipId) ||
    Object.hasOwn(elementKinds, operation.newClipId) ||
    (splitBoundObjectId !== undefined && Object.hasOwn(visual.visualObjects, splitBoundObjectId))
  )
    throw new CommandFailure(
      'EDIT_SPLIT_ID_COLLISION',
      'The deterministic split clip ID already exists in this project.',
      2,
    );

  const audioConfig = visual.audio?.clips[operation.clipId];
  const splitOffsetUs = operation.atUs - source.startUs;
  const fadeInUs = audioConfig?.fadeInUs ?? 0;
  const fadeOutUs = audioConfig?.fadeOutUs ?? 0;
  if (
    !Number.isSafeInteger(fadeInUs) ||
    !Number.isSafeInteger(fadeOutUs) ||
    fadeInUs < 0 ||
    fadeOutUs < 0 ||
    fadeInUs > source.durationUs ||
    fadeOutUs > source.durationUs ||
    (fadeInUs > 0 && splitOffsetUs < fadeInUs) ||
    (fadeOutUs > 0 && splitOffsetUs > source.durationUs - fadeOutUs)
  )
    throw new CommandFailure(
      'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED',
      'The split falls inside an active audio fade or the saved fade range is invalid.',
      2,
    );
  const hasSharedClipId = Object.entries(head.bundle.timeline.compositions).some(
    ([compositionId, composition]) =>
      composition.tracks.some((track) =>
        track.clips.some(
          (clip) =>
            clip.id === operation.clipId &&
            (compositionId !== operation.compositionId || track.id !== operation.trackId),
        ),
      ),
  );
  if (hasSharedClipId && (audioConfig?.fadeOutUs ?? 0) > 0)
    throw new CommandFailure(
      'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED',
      'The clip ID is shared with another composition that uses its audio fade metadata.',
      2,
    );
  const propertyAnimationOwners = new Set(['clip', 'color-clip', 'audio-clip', 'caption-clip']);
  const hasClipAnimation = Object.values(visual.propertyAnimations ?? {}).some(
    (animation) =>
      animation.binding.ownerId === operation.clipId &&
      propertyAnimationOwners.has(animation.binding.ownerKind),
  );
  const hasClipTransition = (visual.transitions ?? []).some(
    (transition) =>
      transition.trackId === operation.trackId &&
      (transition.leftClipId === operation.clipId || transition.rightClipId === operation.clipId),
  );
  const hasTargetedAudioEffect = (visual.audio?.effects ?? []).some(
    (effect) => effect.targetId === operation.clipId || effect.targetId === boundObjectId,
  );
  const lookEntities = new Set([
    operation.clipId,
    ...(boundObjectId === undefined ? [] : [boundObjectId]),
  ]);
  const hasLookReference = Object.values(head.bundle.lookInstances.instances).some(
    (look) =>
      Object.values(look.entityBindings).some((id) => lookEntities.has(id)) ||
      look.createdEntityIds.some((id) => lookEntities.has(id)),
  );
  const effectLayerTargets = stringRecord(visual.pluginData['joy.effectLayerTargets']);
  const hasEffectLayer =
    Object.hasOwn(effectLayerTargets, operation.clipId) ||
    (boundObjectId !== undefined && Object.hasOwn(effectLayerTargets, boundObjectId)) ||
    Object.values(effectLayerTargets).some((id) => lookEntities.has(id));
  if (
    hasClipAnimation ||
    hasClipTransition ||
    hasTargetedAudioEffect ||
    hasLookReference ||
    hasEffectLayer
  )
    throw new CommandFailure(
      'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED',
      'This clip has animation, transition, audio-effect, effect-layer, or Look dependencies that the CLI cannot remap safely.',
      2,
    );

  const newItemId = `${operation.newClipId}:object:`;
  const normalizedTimeline = normalizeUniversalTimeline(visual);
  const normalized = normalizedTimeline.document;
  if (
    normalized.items.some(
      (item) => item.id === operation.newClipId || item.id.startsWith(newItemId),
    )
  )
    throw new CommandFailure(
      'EDIT_SPLIT_ID_COLLISION',
      'The deterministic split clip ID already exists in the render project.',
      2,
    );
  const boundObjectItemId =
    boundObjectId === undefined ? undefined : `${operation.clipId}:object:${boundObjectId}`;
  const sourceItems = normalized.items.filter(
    (item) =>
      item.compositionId === operation.compositionId &&
      item.trackId === operation.trackId &&
      (item.id === operation.clipId ||
        (item.id === boundObjectItemId &&
          item.startUs === source.startUs &&
          item.durationUs === source.durationUs &&
          (item.source.kind === 'object' || item.source.kind === 'controller') &&
          item.source.id === boundObjectId)),
  );
  const isScene3dSplit =
    elementKinds[operation.clipId] === 'scene3d' &&
    Object.hasOwn(visual.sceneClips ?? {}, operation.clipId);
  const sourceClipItems = normalized.items.filter((item) => item.id === operation.clipId);
  const sourceItem = sourceClipItems[0];
  const validStandardSplit =
    sourceItem !== undefined &&
    sourceItem.elementKind === (timelineFamily === 'audio' ? 'audio' : 'video') &&
    sourceItem.source.kind === 'asset' &&
    sourceItem.source.id === source.assetId;
  const validScene3dSplit =
    isScene3dSplit &&
    sourceItem !== undefined &&
    sourceItem.elementKind === 'scene3d' &&
    sourceItem.source.kind === 'object' &&
    sourceItem.source.id === boundObjectId;
  if (
    sourceClipItems.length !== 1 ||
    sourceItem?.compositionId !== operation.compositionId ||
    sourceItem.trackId !== operation.trackId ||
    sourceItem.startUs !== source.startUs ||
    sourceItem.durationUs !== source.durationUs ||
    (!validStandardSplit && !validScene3dSplit) ||
    sourceItem.sourceInUs !== source.sourceInUs
  )
    throw new CommandFailure(
      'EDIT_SPLIT_SCOPE_MISMATCH',
      'The source clip does not have one exact render-project timeline binding.',
      2,
    );
  const boundObject = boundObjectId === undefined ? undefined : visual.visualObjects[boundObjectId];
  const matteAssetId = boundObjectId === undefined ? undefined : imageMatteMetadata[boundObjectId];
  const hasImageMatte =
    boundObjectId !== undefined && Object.hasOwn(imageMatteMetadata, boundObjectId);
  if (
    hasImageMatte &&
    (typeof matteAssetId !== 'string' || visual.assets[matteAssetId]?.kind !== 'image')
  )
    throw new CommandFailure(
      'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED',
      'The bound object has image matte metadata that cannot be cloned safely.',
      2,
    );
  const boundObjectKeys = boundObject === undefined ? [] : Object.keys(boundObject);
  const boundTransformKeys = boundObject === undefined ? [] : Object.keys(boundObject.transform);
  const isSafeGeneratedController =
    !isGeneratedController ||
    (boundObject?.assetId === source.assetId &&
      boundObject.kind === (asset.kind === 'image' ? 'image' : 'null') &&
      boundObjectKeys.every((key) => ['id', 'kind', 'assetId', 'transform'].includes(key)) &&
      boundTransformKeys.every((key) =>
        [
          'x',
          'y',
          'scaleX',
          'scaleY',
          'rotationDeg',
          'opacity',
          'crop',
          'anchorX',
          'anchorY',
        ].includes(key),
      ));
  const canCloneBoundObject =
    boundObjectId === undefined ||
    (boundObject !== undefined &&
      boundObject.id === boundObjectId &&
      isSafeGeneratedController &&
      boundObject.parentId === undefined &&
      boundObject.animations === undefined &&
      boundObject.expressions === undefined &&
      boundObject.spatialPath === undefined &&
      boundObject.motionBlur === undefined &&
      (boundObject.effects === undefined || boundObject.effects.length === 0));
  const hasBoundObjectChildren =
    boundObjectId !== undefined &&
    (Object.values(visual.visualObjects).some(
      (object) => object.id !== boundObjectId && object.parentId === boundObjectId,
    ) ||
      Object.values(visual.compositions).some(
        (composition) => composition.activeCameraId === boundObjectId,
      ));
  const hasObjectAnimation = Object.values(visual.propertyAnimations ?? {}).some(
    (animation) =>
      (animation.binding.ownerId === operation.clipId &&
        propertyAnimationOwners.has(animation.binding.ownerKind)) ||
      (boundObjectId !== undefined && animation.binding.ownerId === boundObjectId),
  );
  const candidateBoundItems =
    boundObjectItemId === undefined
      ? []
      : normalized.items.filter((item) => item.id === boundObjectItemId);
  if (
    candidateBoundItems.length > 1 ||
    (candidateBoundItems.length === 1 &&
      !sourceItems.some((item) => item.id === boundObjectItemId)) ||
    !canCloneBoundObject ||
    hasBoundObjectChildren ||
    hasObjectAnimation
  )
    throw new CommandFailure(
      'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED',
      'The clip or its bound object has linked Look, animation, effect-layer, or object dependencies that cannot be split independently.',
      2,
    );
  const sourceItemIds = new Set(sourceItems.map((item) => item.id));

  const command: SpikeCommand = {
    type: 'timeline.splitClip',
    payload: {
      compositionId: operation.compositionId,
      trackId: operation.trackId,
      clipId: operation.clipId,
      atUs: operation.atUs,
      newClipId: operation.newClipId,
    },
  };
  const timeline = applyEditTransaction(head, `Split ${operation.clipId}`, [command]);
  const timelineAfterTrack = timeline.compositions[operation.compositionId]?.tracks.find(
    (track) => track.id === operation.trackId,
  );
  const firstAfter = timelineAfterTrack?.clips.find((clip) => clip.id === operation.clipId);
  const secondAfter = timelineAfterTrack?.clips.find((clip) => clip.id === operation.newClipId);
  if (firstAfter?.kind !== 'video' || secondAfter?.kind !== 'video')
    throw new CommandFailure(
      'EDIT_SPLIT_COMMAND_MISMATCH',
      'The shared timeline command did not produce both asset clip halves.',
      2,
    );

  const updateItem = (
    item: (typeof normalized.items)[number],
    clip: typeof firstAfter,
    id = item.id,
  ) => ({
    ...item,
    id,
    startUs: clip.startUs,
    durationUs: clip.durationUs,
    ...(item.id === operation.clipId ? { sourceInUs: clip.sourceInUs } : {}),
    ...(item.id === boundObjectItemId && id !== item.id && splitBoundObjectId !== undefined
      ? { source: { ...item.source, id: splitBoundObjectId } }
      : isScene3dSplit &&
          item.id === operation.clipId &&
          id !== item.id &&
          splitBoundObjectId !== undefined
        ? { source: { ...item.source, id: splitBoundObjectId } }
        : {}),
  });
  let items = normalized.items.flatMap((item) => {
    if (!sourceItemIds.has(item.id)) return [item];
    const suffix = item.id.slice(operation.clipId.length);
    const rightId =
      item.id === boundObjectItemId && splitBoundObjectId !== undefined
        ? `${operation.newClipId}:object:${splitBoundObjectId}`
        : `${operation.newClipId}${suffix}`;
    return [updateItem(item, firstAfter), updateItem(item, secondAfter, rightId)];
  });
  const targetItems = items
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item }) =>
        item.compositionId === operation.compositionId && item.trackId === operation.trackId,
    )
    .sort(
      (left, right) =>
        left.item.withinTrackOrder - right.item.withinTrackOrder || left.index - right.index,
    );
  const order = new Map(targetItems.map(({ item }, index) => [item.id, index]));
  items = items.map((item) => {
    const withinTrackOrder = order.get(item.id);
    return withinTrackOrder === undefined ? item : { ...item, withinTrackOrder };
  });

  const visualCompositions = {
    ...visual.compositions,
    [operation.compositionId]: {
      ...visualComposition,
      tracks: visualComposition.tracks.map((track) =>
        track.id !== operation.trackId || visualSource === undefined
          ? track
          : {
              ...track,
              clips: track.clips
                .flatMap((clip) =>
                  clip.id !== operation.clipId
                    ? [clip]
                    : [
                        {
                          ...clip,
                          startUs: firstAfter.startUs,
                          durationUs: firstAfter.durationUs,
                          sourceInUs: firstAfter.sourceInUs,
                        },
                        {
                          ...clip,
                          id: operation.newClipId,
                          startUs: secondAfter.startUs,
                          durationUs: secondAfter.durationUs,
                          sourceInUs: secondAfter.sourceInUs,
                        },
                      ],
                )
                .sort((left, right) => left.startUs - right.startUs),
            },
      ),
    },
  };
  const pluginData = {
    ...visual.pluginData,
    ...(clipObjects[operation.clipId] === undefined
      ? {}
      : {
          ['joy.clipObjects']: {
            ...clipObjectMetadata,
            [operation.newClipId]: splitBoundObjectId!,
          },
        }),
    ...(elementKinds[operation.clipId] === undefined
      ? {}
      : {
          ['joy.timelineElementKinds']: {
            ...elementKindMetadata,
            [operation.newClipId]: elementKinds[operation.clipId]!,
          },
        }),
    ...(hasImageMatte && splitBoundObjectId !== undefined
      ? {
          ['joy.imageMatte']: {
            ...imageMatteMetadata,
            [splitBoundObjectId]: matteAssetId as string,
          },
        }
      : {}),
  };
  const visualObjects =
    boundObject === undefined || splitBoundObjectId === undefined
      ? visual.visualObjects
      : {
          ...visual.visualObjects,
          [splitBoundObjectId]: { ...boundObject, id: splitBoundObjectId },
        };
  const audio =
    visual.audio === undefined
      ? undefined
      : audioConfig === undefined
        ? visual.audio
        : (() => {
            const { fadeOutUs: _fadeOutUs, ...firstAudioConfig } = audioConfig;
            const { fadeInUs: _fadeInUs, ...secondAudioConfig } = audioConfig;
            return {
              ...visual.audio,
              clips: {
                ...visual.audio.clips,
                [operation.clipId]: firstAudioConfig,
                [operation.newClipId]: secondAudioConfig,
              },
            };
          })();
  const clipColorGrade = visual.clipColorGrades?.[operation.clipId];
  const clipColorGrades =
    clipColorGrade === undefined
      ? visual.clipColorGrades
      : { ...visual.clipColorGrades, [operation.newClipId]: clipColorGrade };
  const nextVisual = syncSceneClipsForTransaction(
    {
      ...visual,
      compositions: visualCompositions,
      visualObjects,
      pluginData,
      ...(audio === undefined ? {} : { audio }),
      ...(clipColorGrades === undefined ? {} : { clipColorGrades }),
      universalTimeline: { ...normalized, items },
    },
    {
      label: `Split ${operation.clipId}`,
      commands: [
        {
          type: 'timeline.splitClip',
          payload: {
            compositionId: operation.compositionId,
            trackId: operation.trackId,
            clipId: operation.clipId,
            atUs: operation.atUs,
            newClipId: operation.newClipId,
          },
        },
      ],
    },
    timeline,
  );
  return {
    ...head.bundle,
    timeline,
    visual: nextVisual,
  };
}
function updateTrackSoloMetadata(
  visual: ProjectHead['bundle']['visual'],
  timeline: ProjectHead['bundle']['timeline'],
  compositionId: string,
  trackId: string,
  solo: boolean,
) {
  const track = timeline.compositions[compositionId]?.tracks.find(
    (candidate) => candidate.id === trackId,
  );
  const deck = visual.timelineTrackDeck?.rows.find(
    (row) => row.compositionId === compositionId && row.trackId === trackId,
  );
  const creativeComposition = visual.compositions[compositionId];
  const creative = creativeComposition?.tracks.find((candidate) => candidate.id === trackId);
  if (track === undefined && deck === undefined && creative === undefined)
    throw new CommandFailure('EDIT_TARGET_MISSING', 'The saved track is unavailable.', 2);
  const rows = [...(visual.timelineTrackDeck?.rows ?? [])];
  const index = rows.findIndex(
    (row) => row.compositionId === compositionId && row.trackId === trackId,
  );
  if (index < 0) {
    const creativeAudio = creative?.kind === 'audio';
    rows.push({
      compositionId,
      trackId,
      family:
        deck?.family ??
        creative?.family ??
        (creativeAudio ? 'audio' : track?.family === 'audio' ? 'audio' : 'visual'),
      name: deck?.name ?? creative?.name ?? track?.name ?? trackId,
      order: deck?.order ?? creative?.order ?? track?.order ?? 0,
      enabled: deck?.enabled ?? track?.enabled ?? creative?.enabled ?? true,
      locked:
        deck?.locked ?? creative?.locked ?? ('locked' in (track ?? {}) && track?.locked === true),
      solo,
    });
  } else {
    rows[index] = { ...rows[index]!, solo };
  }
  const tracks = creativeComposition?.tracks.map((candidate) =>
    candidate.id === trackId ? { ...candidate, solo } : candidate,
  );
  return {
    ...visual,
    timelineTrackDeck: { schemaVersion: 1 as const, rows },
    ...(creativeComposition === undefined || tracks === undefined
      ? {}
      : {
          compositions: {
            ...visual.compositions,
            [compositionId]: { ...creativeComposition, tracks },
          },
        }),
  };
}

function updateTrackMetadata(
  visual: ProjectHead['bundle']['visual'],
  timeline: ProjectHead['bundle']['timeline'],
  compositionId: string,
  trackIds: readonly string[],
  fields: readonly ('family' | 'name' | 'order' | 'enabled' | 'locked')[] = [
    'family',
    'name',
    'order',
    'enabled',
    'locked',
  ],
) {
  const composition = timeline.compositions[compositionId];
  if (composition === undefined) {
    throw new CommandFailure('EDIT_TARGET_MISSING', 'The timeline composition is unavailable.', 2);
  }
  const targets = new Map(
    composition.tracks
      .filter((track) => trackIds.includes(track.id))
      .map((track) => [track.id, track]),
  );
  const rows = [...(visual.timelineTrackDeck?.rows ?? [])];
  for (const track of targets.values()) {
    const creativeTrack = visual.compositions[compositionId]?.tracks.find(
      (candidate) => candidate.id === track.id,
    );
    const row = {
      compositionId,
      trackId: track.id,
      family:
        creativeTrack?.family ??
        (creativeTrack?.kind === 'audio' ? 'audio' : track.family === 'audio' ? 'audio' : 'visual'),
      name: track.name ?? track.id,
      order: track.order,
      enabled: track.enabled,
      locked: 'locked' in track && track.locked === true,
      ...(creativeTrack?.solo === undefined && track.solo === undefined
        ? {}
        : { solo: creativeTrack?.solo ?? track.solo }),
    };
    const index = rows.findIndex(
      (candidate) => candidate.compositionId === compositionId && candidate.trackId === track.id,
    );
    if (index < 0) rows.push(row);
    else {
      const patch = Object.fromEntries(fields.map((field) => [field, row[field]]));
      rows[index] = { ...rows[index]!, ...patch };
    }
  }
  const projectComposition = visual.compositions[compositionId];
  const tracks = projectComposition?.tracks.map((track) => {
    const target = targets.get(track.id);
    if (target === undefined) return track;
    const patch = {
      ...(fields.includes('enabled') ? { enabled: target.enabled } : {}),
      ...(fields.includes('locked')
        ? { locked: 'locked' in target && target.locked === true }
        : {}),
    };
    return {
      ...track,
      ...patch,
    };
  });
  return {
    ...visual,
    timelineTrackDeck: { schemaVersion: 1 as const, rows },
    ...(projectComposition === undefined || tracks === undefined
      ? {}
      : {
          compositions: {
            ...visual.compositions,
            [compositionId]: { ...projectComposition, tracks },
          },
        }),
  };
}

function updateVisualClipTiming(
  visual: ProjectHead['bundle']['visual'],
  timeline: ProjectHead['bundle']['timeline'],
  compositionId: string,
  trackId: string,
  clipId: string,
  synchronizeDirection = false,
) {
  const spikeComposition = timeline.compositions[compositionId];
  const spikeClip = spikeComposition?.tracks
    .find((track) => track.id === trackId)
    ?.clips.find((clip) => clip.id === clipId);
  const visualComposition = visual.compositions[compositionId];
  const companionTrack = visualComposition?.tracks.find((track) => track.id === trackId);
  const companionClip = companionTrack?.clips.find((clip) => clip.id === clipId);
  if (spikeClip === undefined || companionClip === undefined) {
    throw new CommandFailure(
      'EDIT_TARGET_MISSING',
      'The edited timeline clip has no matching visual timeline projection.',
      2,
    );
  }
  if (spikeClip.kind !== companionClip.kind)
    throw new CommandFailure(
      'EDIT_TARGET_MISMATCH',
      'The timeline clip and visual projection have incompatible clip kinds.',
      2,
    );
  let sourceInUs: number | undefined;
  let projectedClip: ClipV1;
  if (spikeClip.kind === 'video' && companionClip.kind === 'video') {
    const { sourceInUs: _sourceInUs, playbackRate: _playbackRate, ...clipFields } = companionClip;
    const { reversed: _reversed, ...withoutDirection } = clipFields;
    sourceInUs = spikeClip.sourceInUs;
    projectedClip = {
      ...(synchronizeDirection ? withoutDirection : clipFields),
      startUs: spikeClip.startUs,
      durationUs: spikeClip.durationUs,
      sourceInUs: spikeClip.sourceInUs,
      ...(spikeClip.playbackRate === undefined ? {} : { playbackRate: spikeClip.playbackRate }),
      ...(!synchronizeDirection || spikeClip.reversed === undefined
        ? {}
        : { reversed: spikeClip.reversed }),
    };
  } else if (spikeClip.kind === 'composition' && companionClip.kind === 'composition') {
    const { childOffsetUs: _childOffsetUs, ...clipFields } = companionClip;
    sourceInUs = spikeClip.childOffsetUs;
    projectedClip = {
      ...clipFields,
      startUs: spikeClip.startUs,
      durationUs: spikeClip.durationUs,
      childOffsetUs: spikeClip.childOffsetUs,
    };
  } else {
    const { startUs: _startUs, durationUs: _durationUs, ...clipFields } = companionClip;
    projectedClip = {
      ...clipFields,
      startUs: spikeClip.startUs,
      durationUs: spikeClip.durationUs,
    };
  }
  const compositions = Object.fromEntries(
    Object.entries(visual.compositions).map(([entryCompositionId, composition]) => [
      entryCompositionId,
      {
        ...composition,
        tracks: composition.tracks.map((track) =>
          entryCompositionId === compositionId && track.id === trackId
            ? {
                ...track,
                clips: track.clips.map((clip) => (clip.id === clipId ? projectedClip : clip)),
              }
            : track,
        ),
      },
    ]),
  );
  const normalized = universalTimelineForProject(visual);
  const companionItems = normalized.items.filter(
    (item) =>
      item.id === clipId && item.compositionId === compositionId && item.trackId === trackId,
  );
  if (companionItems.length !== 1) {
    throw new CommandFailure(
      'EDIT_TARGET_MISMATCH',
      'The edited timeline clip does not have one exact universal timeline binding.',
      2,
    );
  }
  const nextSceneClips =
    visual.sceneClips !== undefined && Object.hasOwn(visual.sceneClips, clipId)
      ? {
          ...visual.sceneClips,
          [clipId]: {
            ...visual.sceneClips[clipId]!,
            trackId,
            startUs: spikeClip.startUs,
            durationUs: spikeClip.durationUs,
            ...(sourceInUs === undefined ? {} : { sourceInUs }),
            ...(synchronizeDirection && spikeClip.kind === 'video'
              ? {
                  ...(spikeClip.playbackRate === undefined
                    ? {}
                    : { playbackRate: spikeClip.playbackRate }),
                  ...(spikeClip.reversed === undefined ? {} : { reversed: spikeClip.reversed }),
                }
              : {}),
          },
        }
      : visual.sceneClips;
  return {
    ...visual,
    compositions,
    ...(nextSceneClips === undefined ? {} : { sceneClips: nextSceneClips }),
    universalTimeline: {
      ...normalized,
      items: normalized.items.map((item) => {
        if (item.id !== clipId || item.compositionId !== compositionId || item.trackId !== trackId)
          return item;
        const { sourceInUs: _oldSourceInUs, ...itemFields } = item;
        return {
          ...itemFields,
          startUs: spikeClip.startUs,
          durationUs: spikeClip.durationUs,
          ...(sourceInUs === undefined ? {} : { sourceInUs }),
        };
      }),
    },
  };
}

function addMediaPlacement(
  visual: ProjectHead['bundle']['visual'],
  operation: TimelineInsertAssetOperation,
  mediaKind: 'audio' | 'image' | 'video',
  targetTrack: Track,
  _asset: ProjectHead['bundle']['visual']['assets'][string],
) {
  const family = mediaKind === 'audio' ? 'audio' : 'visual';
  const trackKind = mediaKind === 'audio' ? 'audio' : 'video';
  const composition = visual.compositions[operation.compositionId];
  if (composition === undefined)
    throw new CommandFailure(
      'EDIT_COMPOSITION_MISMATCH',
      'The media timeline composition is missing.',
      2,
    );
  const existingTrack = composition.tracks.find((track) => track.id === operation.targetTrackId);
  if (
    existingTrack !== undefined &&
    (existingTrack.family ?? (existingTrack.kind === 'audio' ? 'audio' : 'visual')) !== family
  )
    throw new CommandFailure(
      'EDIT_MEDIA_TRACK_MISMATCH',
      'The saved timeline and render track disagree.',
      2,
    );
  if (
    existingTrack !== undefined &&
    existingTrack.kind !== trackKind &&
    (existingTrack.kind !== 'video' || family !== 'audio')
  )
    throw new CommandFailure(
      'EDIT_MEDIA_TRACK_MISMATCH',
      'The saved render track cannot carry this media.',
      2,
    );
  const trackOrder = existingTrack?.order ?? targetTrack.order;
  const clip = {
    id: operation.clipId,
    kind: 'video' as const,
    assetId: operation.assetId,
    startUs: operation.startUs,
    durationUs: operation.durationUs,
    sourceInUs: 0,
  };
  const tracks: readonly TrackV1[] =
    existingTrack === undefined
      ? [
          ...composition.tracks,
          {
            id: operation.targetTrackId,
            kind: trackKind,
            family,
            name: targetTrack.name ?? (family === 'audio' ? 'Audio' : 'Visual'),
            order: trackOrder,
            enabled: targetTrack.enabled,
            locked: targetTrack.locked ?? false,
            clips: [clip],
          },
        ]
      : composition.tracks.map((track) =>
          track.id === operation.targetTrackId
            ? {
                ...track,
                kind: trackKind,
                family,
                clips: [...track.clips, clip],
              }
            : track,
        );
  const normalized = universalTimelineForProject(visual);
  const withinTrackOrder =
    normalized.items
      .filter(
        (item) => item.compositionId === composition.id && item.trackId === operation.targetTrackId,
      )
      .reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) + 1;
  const elementKinds = stringRecord(visual.pluginData['joy.timelineElementKinds']);
  const audio = visual.audio ?? { clips: {}, buses: [], effects: [] };
  const audioClip = { gain: 1, pan: 0, mute: false, solo: false };
  const masterBus = {
    id: 'master',
    name: 'Master',
    gain: 1,
    pan: 0,
    mute: false,
    solo: false,
    inputs: [],
  };
  const updated = {
    ...visual,
    compositions: {
      ...visual.compositions,
      [composition.id]: { ...composition, tracks },
    },
    pluginData: {
      ...visual.pluginData,
      ['joy.timelineElementKinds']: { ...elementKinds, [operation.clipId]: mediaKind },
    },
    ...(mediaKind !== 'audio'
      ? {}
      : {
          audio: {
            clips: {
              ...audio.clips,
              [operation.clipId]: audio.clips[operation.clipId] ?? audioClip,
            },
            buses: audio.buses.some((bus) => bus.id === 'master')
              ? audio.buses
              : [...audio.buses, masterBus],
            effects: audio.effects,
          },
        }),
    universalTimeline: {
      ...normalized,
      items: [
        ...normalized.items.filter((item) => item.id !== operation.clipId),
        {
          id: operation.clipId,
          compositionId: composition.id,
          trackId: operation.targetTrackId,
          elementKind: mediaKind,
          startUs: operation.startUs,
          durationUs: operation.durationUs,
          source: { kind: 'asset' as const, id: operation.assetId },
          sourceInUs: 0,
          withinTrackOrder,
        },
      ],
    },
  };
  if (operation.controllerIntentVersion !== 1 || mediaKind === 'audio') return updated;

  const objectId = `media-controller-${operation.clipId}`;
  const currentObjects = visual.visualObjects;
  const rawBindings = visual.pluginData['joy.clipObjects'];
  const currentBindings = rawBindings === undefined ? {} : projectMetadataRecord(rawBindings);
  if (currentBindings === undefined)
    throw new CommandFailure(
      'EDIT_CONTROLLER_BINDING_MALFORMED',
      'The saved clip controller bindings are opaque and cannot be safely extended.',
      2,
    );
  if (
    Object.hasOwn(currentObjects, objectId) ||
    Object.hasOwn(currentBindings, operation.clipId) ||
    Object.entries(currentBindings).some(
      ([clipId, boundObjectId]) => clipId !== operation.clipId && boundObjectId === objectId,
    )
  )
    throw new CommandFailure(
      'EDIT_CONTROLLER_COLLISION',
      'The deterministic media controller ID is already owned by project content.',
      2,
    );
  const controller = generatedMediaController(
    visual,
    operation.compositionId,
    operation.clipId,
    operation.assetId,
    mediaKind,
  );
  return {
    ...updated,
    visualObjects: { ...updated.visualObjects, [objectId]: controller },
    pluginData: {
      ...updated.pluginData,
      ['joy.clipObjects']: { ...currentBindings, [operation.clipId]: objectId },
    },
  };
}

function projectMetadataRecord(
  value: JsonValue | undefined,
): Readonly<Record<string, JsonValue>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Readonly<Record<string, JsonValue>>;
}

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

function commitEdit(
  database: string,
  plan: PreparedEdit,
  action: 'apply' | 'undo',
  expectedRevision: string | undefined,
  machine: CliFlags['machine'],
  audioBakes?: readonly LookAudioBakeInput[],
  boundDb?: DatabaseSync,
  verifiedReplacement?: {
    readonly status: 'ready';
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  },
  resolveOriginal?: OriginalResolver,
): ProjectHeadReceipt {
  assertEditActive({ machine });
  if (isSpeedEditKind(plan.operation.kind) && (boundDb === undefined || !resolveOriginal))
    throw new CommandFailure(
      'PROJECT_FOLDER_REQUIRED',
      'Speed edits require a catalog-bound project folder selected with --project.',
    );
  const isTrackColor = plan.operation.kind === 'timeline.setTrackLabelColor';
  if (isTrackColor && boundDb === undefined)
    throw new CommandFailure(
      'PROJECT_FOLDER_REQUIRED',
      'Track label edits require a saved project folder.',
    );
  const assertCommitActive = () => {
    assertEditActive({ machine });
    if (boundDb === undefined) return;
    // The ordinary bundle writer clears typed history and replaces its one
    // saved inverse. Refuse a new mutation instead of discarding either.
    for (const table of ['project_head_command_history']) {
      const exists = boundDb
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
        .get(table);
      if (
        exists !== undefined &&
        boundDb
          .prepare(`SELECT 1 FROM ${table} WHERE project_id = ? LIMIT 1`)
          .get(plan.projectId) !== undefined
      )
        throw new CommandFailure(
          'EDIT_HISTORY_CONFLICT',
          'This edit cannot proceed while saved Undo or Redo history exists.',
        );
    }
  };
  const head = readHead(database, plan.projectId, boundDb);
  try {
    return executePreparedEdit({
      target: boundDb ?? database,
      head,
      plan,
      action,
      expectedRevision,
      assertActive: assertCommitActive,
      compile: () => {
        if (plan.operation.kind === 'media.replaceAsset')
          verifyMediaReplacementOriginal(database, head, plan.operation, verifiedReplacement);
        if (isNativeLookOperation(plan.operation))
          verifyNativeLookAudio(database, head, plan.operation, resolveOriginal);
        const bundle = compileEdit(
          head,
          plan.operation,
          plan.requestKey,
          plan.policyDigest,
          audioBakes,
          resolveOriginal,
        );
        verifyAppearanceLutOperation(database, bundle.visual, plan.operation, resolveOriginal);
        return bundle;
      },
    });
  } catch (error) {
    if (machine?.signal.aborted === true) throw machine.signal.reason;
    if (error instanceof ProjectFolderLegacyAdmissionError) throw error;
    if (error instanceof CommandFailure) throw error;
    if (error instanceof PreparedEditError) throw new CommandFailure(error.code, error.message);
    if (error instanceof StaleProjectHeadError && machine) throw error;
    if (
      error instanceof StaleProjectHeadError ||
      error instanceof ProjectHeadRequestConflictError ||
      error instanceof InvalidProjectHeadInputError ||
      error instanceof ProjectHeadTrashedError
    )
      throw new CommandFailure(error.code, error.message);
    throw new CommandFailure('PROJECT_HEAD_SAVE_FAILED', 'The saved project could not be changed.');
  }
}

export function readBoundedEditPlanFile(path: string, maxBytes = MAX_PLAN_BYTES): Uint8Array {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error('Missing plan file');
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error('Plan is not a regular file');
    const bytes = new Uint8Array(maxBytes + 1);
    let length = 0;
    while (length < bytes.byteLength) {
      const read = readSync(descriptor, bytes, length, bytes.byteLength - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > maxBytes) throw new Error('Plan exceeds its size limit');
    return bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

function loadPlan(path: string, projectId: string): PreparedEdit {
  let raw: Uint8Array;
  let value: unknown;
  try {
    raw = readBoundedEditPlanFile(path, MAX_PLAN_BYTES + 2048);
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new CommandFailure('EDIT_PLAN_INVALID', 'Could not read a bounded UTF-8 edit plan.', 2);
  }
  const envelope =
    isRecord(value) &&
    value.schemaVersion === 1 &&
    value.ok === true &&
    value.command === 'edit prepare' &&
    isRecord(value.result);
  if (
    (!envelope && raw.byteLength > MAX_PLAN_BYTES) ||
    (envelope &&
      Buffer.byteLength(JSON.stringify((value as { result: unknown }).result), 'utf8') >
        MAX_PLAN_BYTES)
  ) {
    throw new CommandFailure('EDIT_PLAN_INVALID', 'Could not read a bounded UTF-8 edit plan.', 2);
  }
  return validatePlan(envelope ? (value as { result: unknown }).result : value, projectId);
}

function validatePlan(value: unknown, projectId: string): PreparedEdit {
  if (
    isRecord(value) &&
    isRecord(value.operation) &&
    value.operation.kind === 'timeline.setTrackLabelColor'
  ) {
    const plan = validatePreparedTrackColorPlan(value, projectId);
    if (plan !== undefined) return plan;
    throw new CommandFailure(
      'EDIT_PLAN_INVALID',
      'The edit plan does not match its reviewed project and intent.',
      2,
    );
  }
  if (
    isRecord(value) &&
    Object.keys(value).length === 8 &&
    value.version === 1 &&
    value.kind === 'prepared-edit' &&
    value.projectId === projectId &&
    (value.policyDigest === POLICY ||
      value.policyDigest === OPACITY_REMOVE_POLICY ||
      value.policyDigest === TRANSFORM_KEYFRAME_POLICY ||
      value.policyDigest === TRANSITION_REMOVE_POLICY ||
      value.policyDigest === TRANSITION_EDIT_POLICY ||
      value.policyDigest === LOOK_POLICY) &&
    typeof value.baseRevision === 'string' &&
    value.baseRevision.length > 0 &&
    value.baseRevision.length <= 256 &&
    typeof value.requestKey === 'string' &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value.requestKey) &&
    isRecord(value.operation)
  ) {
    const operation = operationFromPlan(value.operation, value.requestKey);
    const validPolicy =
      operation !== undefined &&
      ((value.policyDigest === LOOK_POLICY && isNativeLookOperation(operation)) ||
        (value.policyDigest === POLICY &&
          !isNativeLookOperation(operation) &&
          (!isTransitionOperation(operation) ||
            (operation.kind === 'transition.addAtJunction' &&
              operation.transitionId === 'gl:fade')) &&
          !(
            (operation.kind === 'motion.setKeyframe' ||
              operation.kind === 'motion.removeKeyframe') &&
            (operation.propertyId !== 'opacity' || operation.transformAuthority !== undefined)
          )) ||
        (value.policyDigest === OPACITY_REMOVE_POLICY &&
          operation.kind === 'motion.removeKeyframe' &&
          operation.propertyId === 'opacity' &&
          operation.transformAuthority === undefined) ||
        (value.policyDigest === TRANSFORM_KEYFRAME_POLICY &&
          (operation.kind === 'motion.setKeyframe' || operation.kind === 'motion.removeKeyframe') &&
          isVisualTransformAnimationProperty(operation.propertyId) &&
          operation.transformAuthority !== undefined) ||
        (value.policyDigest === TRANSITION_REMOVE_POLICY &&
          operation.kind === 'transition.remove') ||
        (value.policyDigest === TRANSITION_EDIT_POLICY && isTransitionOperation(operation)));
    if (
      operation !== undefined &&
      validPolicy &&
      (!isSpeedEdit(operation) || operation.request.baseRevision === value.baseRevision)
    ) {
      const plan = createPreparedEditPlan(
        projectId,
        value.baseRevision,
        value.requestKey,
        operation,
        value.policyDigest,
      );
      if (value.operationDigest === plan.operationDigest) return plan;
    }
  }
  throw new CommandFailure(
    'EDIT_PLAN_INVALID',
    'The edit plan does not match its reviewed project and intent.',
    2,
  );
}

function isStaticTransformProperty(value: unknown): value is StaticPositionOperation['propertyId'] {
  return (
    value === 'x' ||
    value === 'y' ||
    value === 'scaleX' ||
    value === 'scaleY' ||
    value === 'rotationDeg'
  );
}

function readStaticCrop(value: unknown): MediaCropOperation['crop'] | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 4) return undefined;
  const { left, top, right, bottom } = value;
  const isInset = (edge: unknown): edge is number =>
    typeof edge === 'number' && Number.isFinite(edge) && edge >= 0 && edge <= 0.49;
  if (!isInset(left) || !isInset(top) || !isInset(right) || !isInset(bottom)) return undefined;
  return { left, top, right, bottom };
}

const CLIP_APPEARANCE_FLAGS: Readonly<Record<string, readonly (keyof CliFlags)[]>> = {
  'effect.addClip': ['clip', 'track', 'effect', 'params', 'amount'],
  'effect.removeClip': ['clip', 'track', 'effectInstance'],
  'effect.reorderClip': ['clip', 'track', 'effectInstance', 'index'],
  'effect.setClipEnabled': ['clip', 'track', 'effectInstance', 'enabled'],
  'effect.setClipAmount': ['clip', 'track', 'effectInstance', 'amount'],
  'effect.setClipParam': ['clip', 'track', 'effectInstance', 'param', 'paramValue'],
  'effect.setClipKeyframe': ['clip', 'track', 'effectInstance', 'param', 'at', 'paramValue'],
  'effect.removeClipKeyframe': ['clip', 'track', 'effectInstance', 'param', 'at'],
  'color.setClipGrade': [
    'clip',
    'track',
    'lift',
    'gamma',
    'gain',
    'saturation',
    'enabled',
    'adjust',
    'wheels',
    'curves',
    'hsl',
    'lut',
  ],
  'color.setClipKeyframe': ['clip', 'track', 'property', 'at', 'paramValue'],
  'color.removeClipKeyframe': ['clip', 'track', 'property', 'at'],
};

function assertClipAppearanceArguments(kind: string | undefined, flags: CliFlags): void {
  if (kind === undefined || !Object.hasOwn(CLIP_APPEARANCE_FLAGS, kind)) return;
  const allowed = CLIP_APPEARANCE_FLAGS[kind]!;
  // Only transport/profile/CAS fields are common to these prepared native edits.
  // parseFlags includes absent boolean switches as false; those are not supplied controls.
  const common: readonly (keyof CliFlags)[] = [
    'project',
    'sqlitePath',
    'expectedRevision',
    'json',
    'machine',
    'apply',
    ...(flags.machine !== undefined ? (['timeoutMs'] as const) : []),
  ];
  if (
    Object.entries(flags).some(
      ([key, value]) =>
        value !== undefined &&
        value !== false &&
        !common.includes(key as keyof CliFlags) &&
        !allowed.includes(key as keyof CliFlags),
    )
  )
    throw new CommandFailure(
      'EDIT_APPEARANCE_ARGUMENT_INVALID',
      'This clip appearance operation does not accept one of the supplied target or control flags.',
      2,
    );
}

function parseOperation(
  args: readonly string[],
  flags: CliFlags,
  head: ProjectHead,
  requestKey: string,
): EditOperation {
  const kind = args[1];
  if (isSpeedEditKind(kind)) return prepareSpeedEdit(head, kind, args, flags);
  const transition = parseTransitionOperation(args, flags, head);
  if (transition !== undefined) return transition;
  const look = parseNativeLookOperation(args, flags, head, requestKey);
  if (look !== undefined) return look;
  assertClipAppearanceArguments(kind, flags);
  const scopedAppearance = parseScopedAppearanceOperation(args, flags);
  if (scopedAppearance !== undefined) return scopedAppearance;
  if (kind === 'media.replaceAsset') {
    if (args.length !== 4 || !isSafeIdentifier(args[2]) || !isSafeIdentifier(args[3]))
      throw usageFailure(
        'Usage: joy-media edit prepare media.replaceAsset <old-asset-id> <imported-replacement-id> --project <catalog-id>.',
      );
    return prepareMediaReplacement(head, args[2], args[3]);
  }
  if (kind === 'scene.setCamera') {
    const position = readCameraVector(args[3]);
    const target = readCameraVector(args[4]);
    if (
      args.length === 5 &&
      args[2] !== undefined &&
      SCENE_CAMERA_ID.test(args[2]) &&
      position !== undefined &&
      target !== undefined &&
      validCamera(position, target)
    )
      return { kind, sceneId: args[2], position, target };
    throw usageFailure(
      'Usage: joy-media edit prepare scene.setCamera <scene-id> <position-json> <target-json> --project <catalog-id>. Each JSON vector must contain three finite values within ±10000, and position must differ from target.',
    );
  }
  if (kind === 'monitor.moveVisualLayer') {
    const direction = args[2];
    if (
      args.length === 3 &&
      (direction === 'forward' || direction === 'backward') &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.object) &&
      isSafeIdentifier(flags.track)
    )
      return {
        kind,
        compositionId: head.bundle.timeline.rootCompositionId,
        trackId: flags.track,
        clipId: flags.clip,
        objectId: flags.object,
        direction,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare monitor.moveVisualLayer <forward|backward> --clip <clip-id> --object <object-id> --track <visual-track-id> --project <catalog-id>.',
    );
  }
  if (kind === 'transform.setCrop') {
    const [left, top, right, bottom] = args
      .slice(2)
      .map((arg) => (arg.trim().length > 0 ? Number(arg) : undefined));
    const crop = readStaticCrop({ left, top, right, bottom });
    if (
      args.length === 6 &&
      isSafeIdentifier(flags.object) &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      crop !== undefined
    )
      return { kind, objectId: flags.object, clipId: flags.clip, trackId: flags.track, crop };
    throw usageFailure(
      'Use edit prepare transform.setCrop <left> <top> <right> <bottom> --object <id> --clip <id> --track <id>. Each inset must be within 0..0.49.',
    );
  }
  if (kind === 'effect.setClipParam') {
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      isSafeIdentifier(flags.effectInstance) &&
      isSafeIdentifier(flags.param) &&
      flags.paramValue !== undefined
    ) {
      const value = readAppearanceJson(flags.paramValue, 'Effect parameter value');
      if (!isEffectValue(value))
        throw usageFailure('The effect parameter must be a supported JSON value.');
      return {
        kind,
        clipId: flags.clip,
        trackId: flags.track,
        effectInstanceId: flags.effectInstance,
        paramKey: flags.param,
        value,
      };
    }
    throw usageFailure(
      'Use edit prepare effect.setClipParam --clip <id> --track <id> --effect-instance <id> --param <key> --param-value <JSON value>.',
    );
  }
  if (isAppearanceKeyframeKind(kind)) {
    const isEffect = kind.startsWith('effect.');
    const isSet = kind === 'effect.setClipKeyframe' || kind === 'color.setClipKeyframe';
    const propertyId = isEffect ? flags.param : flags.property;
    const timeUs = secondsToMicroseconds(flags.at);
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      isSafeIdentifier(propertyId) &&
      timeUs !== undefined &&
      (isEffect ? isSafeIdentifier(flags.effectInstance) : flags.effectInstance === undefined) &&
      (isSet ? flags.paramValue !== undefined : flags.paramValue === undefined)
    )
      return {
        kind,
        clipId: flags.clip,
        trackId: flags.track,
        propertyId,
        timeUs,
        ...(isEffect ? { effectInstanceId: flags.effectInstance! } : {}),
        ...(isSet ? { value: readAppearanceJson(flags.paramValue!, 'Keyframe value') } : {}),
      };
    throw usageFailure(
      'Use a clip and track, --at <seconds>, and --param/--effect-instance for effects or --property for color. Set requires --param-value <JSON>. Effect time is composition time; Color time is clip-local.',
    );
  }
  if (kind === 'effect.setClipAmount') {
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      isSafeIdentifier(flags.effectInstance) &&
      flags.amount !== undefined &&
      flags.amount >= 0.01 &&
      flags.amount <= 1
    )
      return {
        kind,
        clipId: flags.clip,
        trackId: flags.track,
        effectInstanceId: flags.effectInstance,
        amount: flags.amount,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare effect.setClipAmount --clip <clip-id> --track <track-id> --effect-instance <id> --amount <0.01..1> --project <catalog-id>.',
    );
  }
  if (kind === 'effect.setClipEnabled') {
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      isSafeIdentifier(flags.effectInstance) &&
      (flags.enabled === 'true' || flags.enabled === 'false')
    )
      return {
        kind,
        clipId: flags.clip,
        trackId: flags.track,
        effectInstanceId: flags.effectInstance,
        enabled: flags.enabled === 'true',
      };
    throw usageFailure(
      'Usage: joy-media edit prepare effect.setClipEnabled --clip <clip-id> --track <track-id> --effect-instance <id> --enabled true|false --project <catalog-id>.',
    );
  }
  if (kind === 'effect.reorderClip') {
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      isSafeIdentifier(flags.effectInstance) &&
      flags.index !== undefined &&
      Number.isSafeInteger(flags.index) &&
      flags.index >= 0
    )
      return {
        kind,
        clipId: flags.clip,
        trackId: flags.track,
        effectInstanceId: flags.effectInstance,
        index: flags.index,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare effect.reorderClip --clip <clip-id> --track <track-id> --effect-instance <id> --index <zero-based-position> --project <catalog-id>.',
    );
  }
  if (kind === 'effect.removeClip') {
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      isSafeIdentifier(flags.effectInstance)
    )
      return {
        kind,
        clipId: flags.clip,
        trackId: flags.track,
        effectInstanceId: flags.effectInstance,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare effect.removeClip --clip <clip-id> --track <track-id> --effect-instance <id> --project <catalog-id>.',
    );
  }
  if (kind === 'effect.addClip') {
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      typeof flags.effect === 'string'
    ) {
      if (flags.amount !== undefined) {
        if (
          flags.effect !== 'sepia' ||
          flags.params !== undefined ||
          flags.amount < 0.01 ||
          flags.amount > 1
        )
          throw usageFailure(
            'The legacy --amount option supports Sepia only; use --params JSON for the catalog parameters.',
          );
        return {
          kind,
          clipId: flags.clip,
          trackId: flags.track,
          effectId: flags.effect,
          amount: flags.amount,
        };
      }
      const params = readEffectParameters(
        flags.effect,
        flags.params === undefined ? {} : readAppearanceJson(flags.params, 'Effect parameters'),
      );
      return { kind, clipId: flags.clip, trackId: flags.track, effectId: flags.effect, params };
    }
    throw usageFailure(
      'Use edit prepare effect.addClip --clip <id> --track <id> --effect <catalog-id> [--params <JSON object>].',
    );
  }
  if (kind === 'graph.edge.connect') {
    const [, , fromNodeId, fromPortId, toNodeId, toPortId] = args;
    if (
      args.length === 6 &&
      isSafeIdentifier(fromNodeId) &&
      isSafeIdentifier(fromPortId) &&
      isSafeIdentifier(toNodeId) &&
      isSafeIdentifier(toPortId)
    )
      return {
        kind,
        edge: { id: `${requestKey}-edge-0`, fromNodeId, fromPortId, toNodeId, toPortId },
      };
    throw usageFailure(
      'Use edit prepare graph.edge.connect <from-node-id> <from-port-id> <to-node-id> <to-port-id> --project <catalog-id>.',
    );
  }
  if (kind === 'caption.setBurnIn') {
    if (args.length === 3 && (args[2] === 'true' || args[2] === 'false'))
      return { kind, enabled: args[2] === 'true' };
    throw usageFailure(
      'Usage: joy-media edit prepare caption.setBurnIn <true|false> --project <catalog-id>.',
    );
  }
  if (kind === 'caption.splitCue') {
    const captionClip = findCaptionClip(head, flags.clip);
    const cueId = args[2];
    const nextCueId = args[3];
    const caretUtf16 = Number(args[4]);
    const text = args[5];
    if (
      args.length === 6 &&
      captionClip !== undefined &&
      isSafeIdentifier(cueId) &&
      isSafeIdentifier(nextCueId) &&
      isNonNegativeInteger(caretUtf16) &&
      typeof text === 'string' &&
      text.length > 0 &&
      text.length <= 500
    )
      return {
        kind,
        captionClipId: captionClip.id,
        captionDocumentId: captionClip.captionDocumentId,
        cueId,
        nextCueId,
        caretUtf16,
        text,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare caption.splitCue --clip <caption-clip-id> <cue-id> <new-cue-id> <caret-utf16> <text> --project <catalog-id>.',
    );
  }
  if (kind === 'caption.joinCue') {
    const captionClip = findCaptionClip(head, flags.clip);
    const previousCueId = args[2];
    const cueId = args[3];
    const text = args[4];
    if (
      args.length === 5 &&
      captionClip !== undefined &&
      isSafeIdentifier(previousCueId) &&
      isSafeIdentifier(cueId) &&
      previousCueId !== cueId &&
      typeof text === 'string' &&
      text.length > 0 &&
      text.length <= 500
    )
      return {
        kind,
        captionClipId: captionClip.id,
        captionDocumentId: captionClip.captionDocumentId,
        previousCueId,
        cueId,
        text,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare caption.joinCue --clip <caption-clip-id> <previous-cue-id> <cue-id> <text> --project <catalog-id>.',
    );
  }
  if (kind === 'caption.setSegmentText') {
    const captionClip = findCaptionClip(head, flags.clip);
    const segmentId = args[2];
    const text = args[3];
    if (
      args.length === 4 &&
      captionClip !== undefined &&
      isSafeIdentifier(segmentId) &&
      typeof text === 'string' &&
      text.trim().length > 0 &&
      text.length <= 500 &&
      head.bundle.visual.captionDocuments[captionClip.captionDocumentId]?.segments.some(
        (segment) => segment.id === segmentId,
      )
    )
      return {
        kind,
        captionClipId: captionClip.id,
        captionDocumentId: captionClip.captionDocumentId,
        segmentId,
        text,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare caption.setSegmentText --clip <caption-clip-id> <segment-id> <text> --project <catalog-id>.',
    );
  }
  if (kind === 'caption.setSegmentTiming') {
    const captionClip = findCaptionClip(head, flags.clip);
    const segmentId = args[2];
    const startUs = secondsToMicroseconds(flags.start);
    const endUs = secondsToMicroseconds(flags.end);
    if (
      args.length === 3 &&
      captionClip !== undefined &&
      isSafeIdentifier(segmentId) &&
      startUs !== undefined &&
      endUs !== undefined &&
      startUs < endUs &&
      endUs <= captionClip.durationUs &&
      head.bundle.visual.captionDocuments[captionClip.captionDocumentId]?.segments.some(
        (segment) => segment.id === segmentId,
      )
    )
      return {
        kind,
        captionClipId: captionClip.id,
        captionDocumentId: captionClip.captionDocumentId,
        segmentId,
        startUs,
        endUs,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare caption.setSegmentTiming --clip <caption-clip-id> <segment-id> --start <seconds> --end <seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'audio.mixClip') {
    if (isSafeIdentifier(flags.clip) && isAudioMixClipIdAmbiguous(head, flags.clip))
      throw new CommandFailure(
        'EDIT_AUDIO_MIX_AMBIGUOUS_CLIP',
        'The clip ID is used more than once in this project and cannot identify one audio graph row.',
        2,
      );
    const target = findTimelineClip(head, flags.clip, flags.track);
    const mute = flags.mute === true ? true : flags.unmute === true ? false : undefined;
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.track) &&
      target !== undefined &&
      (flags.mute !== true || flags.unmute !== true) &&
      (flags.gain !== undefined || flags.pan !== undefined || mute !== undefined)
    ) {
      const operation: AudioMixOperation = {
        kind,
        ...target,
        ...(flags.gain === undefined ? {} : { gain: flags.gain }),
        ...(flags.pan === undefined ? {} : { pan: flags.pan }),
        ...(mute === undefined ? {} : { mute }),
      };
      return operation;
    }
    throw usageFailure(
      'Usage: joy-media edit prepare audio.mixClip --clip <clip-id> --track <track-id> [--gain <0..2>] [--pan <-1..1>] [--mute|--unmute] --project <catalog-id>.',
    );
  }
  if (kind === 'color.setClipGrade') {
    const clipId = flags.clip;
    const trackId = flags.track;
    if (flags.gain !== undefined && !isClipGradeGain(flags.gain))
      throw new CommandFailure(
        'EDIT_COLOR_GRADE_RANGE_INVALID',
        'Clip color grade gain must be between 0.1 and 4.',
        2,
      );
    const patch = readColorGradePatch(
      Object.fromEntries(
        (['adjust', 'wheels', 'curves', 'hsl', 'lut'] as const)
          .filter((section) => flags[section] !== undefined)
          .map((section) => [section, readAppearanceJson(flags[section]!, 'Color ' + section)]),
      ),
    );
    if (
      (patch.adjust?.saturation !== undefined && flags.saturation !== undefined) ||
      (patch.wheels?.lift?.master !== undefined && flags.lift !== undefined) ||
      (patch.wheels?.gamma?.master !== undefined && flags.gamma !== undefined) ||
      (patch.wheels?.gain?.master !== undefined && flags.gain !== undefined)
    )
      throw usageFailure(
        'Specify each Color control once; do not combine scalar aliases with the same JSON control.',
      );
    const values = [
      flags.lift,
      flags.gamma,
      flags.gain,
      flags.saturation,
      flags.enabled,
      ...Object.values(patch),
    ];
    if (
      args.length === 2 &&
      isSafeIdentifier(clipId) &&
      isSafeIdentifier(trackId) &&
      values.some((value) => value !== undefined) &&
      (flags.enabled === undefined || flags.enabled === 'true' || flags.enabled === 'false')
    )
      return {
        kind,
        clipId,
        trackId,
        ...patch,
        ...(flags.lift === undefined ? {} : { lift: flags.lift }),
        ...(flags.gamma === undefined ? {} : { gamma: flags.gamma }),
        ...(flags.gain === undefined ? {} : { gain: flags.gain }),
        ...(flags.saturation === undefined ? {} : { saturation: flags.saturation }),
        ...(flags.enabled === undefined ? {} : { enabled: flags.enabled === 'true' }),
      };
    throw usageFailure(
      'Usage: joy-media edit prepare color.setClipGrade --clip <clip-id> --track <track-id> [--lift <-1..1>] [--gamma <0.1..4>] [--gain <0.1..4>] [--saturation <0..2>] [--enabled true|false] [--adjust <JSON>] [--wheels <JSON>] [--curves <JSON>] [--hsl <JSON>] [--lut <JSON>] --project <catalog-id>.',
    );
  }
  if (kind === 'transform.setProperty') {
    const objectId = flags.object;
    const clipId = flags.clip;
    const trackId = flags.track;
    const propertyId = flags.property;
    const value = flags.value;
    if (
      args.length === 2 &&
      isSafeIdentifier(objectId) &&
      isSafeIdentifier(clipId) &&
      isSafeIdentifier(trackId) &&
      isStaticTransformProperty(propertyId) &&
      value !== undefined &&
      Number.isFinite(value) &&
      (propertyId === 'x' || propertyId === 'y'
        ? Math.abs(value) <= 100000
        : propertyId === 'scaleX' || propertyId === 'scaleY'
          ? value >= 0.001 && value <= 1000
          : Math.abs(value) <= 3600)
    )
      return { kind, objectId, clipId, trackId, propertyId, value };
    throw usageFailure(
      'Usage: joy-media edit prepare transform.setProperty --object <id> --clip <id> --track <id> --property x|y|scaleX|scaleY|rotationDeg --value <property-bounds> --project <catalog-id>.',
    );
  }
  if (kind === 'motion.setKeyframe') {
    const timeUs = secondsToMicroseconds(flags.at);
    const objectId = flags.object;
    const value = flags.value;
    if (
      args.length === 2 &&
      isSafeIdentifier(objectId) &&
      typeof flags.property === 'string' &&
      isSafeIdentifier(flags.property) &&
      timeUs !== undefined &&
      value !== undefined &&
      Number.isFinite(value)
    )
      return {
        kind,
        objectId,
        propertyId: flags.property,
        timeUs,
        value,
        ...(isVisualTransformAnimationProperty(flags.property)
          ? { transformAuthority: transformAuthorityFor(head, objectId, flags.property) }
          : {}),
      };
    throw usageFailure(
      'Usage: joy-media edit prepare motion.setKeyframe --object <root-object-id> --property opacity|x|y|scaleX|scaleY|rotationDeg --at <0..86400-seconds> --value <property-bounds> --project <catalog-id>.',
    );
  }
  if (kind === 'motion.removeKeyframe') {
    const timeUs = secondsToMicroseconds(flags.at);
    const objectId = flags.object;
    if (
      args.length === 2 &&
      isSafeIdentifier(objectId) &&
      (flags.property === 'opacity' ||
        isTextGradientAnimationProperty(flags.property) ||
        isVisualTransformAnimationProperty(flags.property)) &&
      timeUs !== undefined
    )
      return {
        kind,
        objectId,
        propertyId: flags.property,
        timeUs,
        ...(isVisualTransformAnimationProperty(flags.property)
          ? { transformAuthority: transformAuthorityFor(head, objectId, flags.property) }
          : {}),
      };
    throw usageFailure(
      'Usage: joy-media edit prepare motion.removeKeyframe --object <root-object-id> --property opacity|x|y|scaleX|scaleY|rotationDeg|text.gradientPhase|text.gradientAngleDeg --at <0..86400-seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'text.setContent') {
    const operation = textContentOperation(kind, args[2], args[3]);
    if (args.length === 4 && operation !== undefined) return operation;
    throw usageFailure(
      'Usage: joy-media edit prepare text.setContent <object-id> <text> --project <catalog-id>.',
    );
  }
  if (kind === 'text.setStyle') {
    const objectId = args[2];
    const object = isSafeIdentifier(objectId)
      ? head.bundle.visual.visualObjects[objectId]
      : undefined;
    const color = flags.color;
    const fontFamily = flags.fontFamily;
    const fontWeight = flags.fontWeight;
    const maxWidthPx = flags.maxWidth;
    const accentWord = flags.accentWord;
    const accentColor = flags.accentColor;
    const shadow = parseTextShadowFlag(flags.textShadow);
    const highlightSpans = parseHighlightSpansFlag(flags.highlightSpans);
    const xPx = flags.xPx;
    const yPx = flags.yPx;
    const hasAnyControl =
      flags.fontSize !== undefined ||
      color !== undefined ||
      fontFamily !== undefined ||
      fontWeight !== undefined ||
      maxWidthPx !== undefined ||
      shadow !== undefined ||
      accentWord !== undefined ||
      accentColor !== undefined ||
      highlightSpans !== undefined ||
      xPx !== undefined ||
      yPx !== undefined;
    if (
      args.length === 3 &&
      typeof objectId === 'string' &&
      object?.kind === 'text' &&
      hasAnyControl &&
      (color === undefined || /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(color)) &&
      (accentColor === undefined || /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(accentColor))
    )
      return {
        kind,
        objectId,
        ...(flags.fontSize === undefined ? {} : { fontSizePx: flags.fontSize }),
        ...(color === undefined ? {} : { color }),
        ...(fontFamily === undefined ? {} : { fontFamily }),
        ...(fontWeight === undefined ? {} : { fontWeight }),
        ...(maxWidthPx === undefined ? {} : { maxWidthPx }),
        ...(shadow === undefined ? {} : { shadow }),
        ...(accentWord === undefined ? {} : { accentWord }),
        ...(accentColor === undefined ? {} : { accentColor }),
        ...(highlightSpans === undefined ? {} : { highlightSpans }),
        ...(xPx === undefined ? {} : { xPx }),
        ...(yPx === undefined ? {} : { yPx }),
      };
    throw usageFailure(
      'Usage: joy-media edit prepare text.setStyle <object-id> [--font-size <8..512>] [--color <#RGB|#RRGGBB>] [--font-family <name>] [--font-weight <100..900>] [--max-width <16..8192>] [--text-shadow <JSON|none>] [--accent-word <word>] [--accent-color <#RGB|#RRGGBB>] [--highlight-spans <JSON>] [--x-px <px>] [--y-px <px>] --project <catalog-id>.',
    );
  }
  if (kind === 'text.insertTemplate') {
    const startUs = secondsToMicroseconds(flags.start);
    const durationUs = secondsToMicroseconds(flags.duration);
    const placementPreset = flags.preset ?? 'center';
    const shadow = parseTextShadowFlag(flags.textShadow);
    const highlightSpans = parseHighlightSpansFlag(flags.highlightSpans);
    if (
      args.length === 4 &&
      isSafeIdentifier(args[2]) &&
      typeof args[3] === 'string' &&
      args[3].trim().length > 0 &&
      args[3].length <= 500 &&
      startUs !== undefined &&
      durationUs !== undefined &&
      ['center', 'top', 'upper', 'bottom', 'lower-third'].includes(placementPreset) &&
      (flags.color === undefined || /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(flags.color)) &&
      (flags.accentColor === undefined ||
        /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(flags.accentColor)) &&
      shadow !== null
    )
      return {
        kind,
        templateId: args[2],
        content: args[3],
        startUs,
        durationUs,
        placementPreset: placementPreset as TextInsertTemplateOperation['placementPreset'],
        ...(flags.fontFamily === undefined ? {} : { fontFamily: flags.fontFamily }),
        ...(flags.fontWeight === undefined ? {} : { fontWeight: flags.fontWeight }),
        ...(flags.fontSize === undefined ? {} : { fontSizePx: flags.fontSize }),
        ...(flags.color === undefined ? {} : { color: flags.color }),
        ...(flags.maxWidth === undefined ? {} : { maxWidthPx: flags.maxWidth }),
        ...(shadow === undefined ? {} : { shadow }),
        ...(flags.accentWord === undefined ? {} : { accentWord: flags.accentWord }),
        ...(flags.accentColor === undefined ? {} : { accentColor: flags.accentColor }),
        ...(highlightSpans === undefined ? {} : { highlightSpans }),
        ...(flags.xPx === undefined ? {} : { xPx: flags.xPx }),
        ...(flags.yPx === undefined ? {} : { yPx: flags.yPx }),
      };
    throw usageFailure(
      'Usage: joy-media edit prepare text.insertTemplate <template-id> <text> --start <seconds> --duration <seconds> [--preset center|top|upper|bottom|lower-third] [--x-px <px>] [--y-px <px>] [--font-family <name>] [--font-weight <100..900>] [--font-size <8..512>] [--color <#RGB|#RRGGBB>] [--max-width <16..8192>] [--text-shadow <JSON>] [--accent-word <word>] [--accent-color <#RGB|#RRGGBB>] [--highlight-spans <JSON>] --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.splitClip') {
    const target = findTimelineClip(head, flags.clip, flags.track);
    const atUs = secondsToMicroseconds(flags.at);
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      target !== undefined &&
      atUs !== undefined
    )
      return {
        kind,
        compositionId: target.compositionId,
        trackId: target.trackId,
        clipId: target.clipId,
        atUs,
        newClipId: `${requestKey}-split-1`,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.splitClip --clip <clip-id> --track <track-id> --at <seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.removeClip') {
    const target = findTimelineClip(head, flags.clip, flags.track);
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.clip) &&
      isSafeIdentifier(flags.track) &&
      target !== undefined
    )
      return { kind, ...target, ripple: flags.ripple === true };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.removeClip --clip <clip-id> --track <track-id> [--ripple] --project <catalog-id>.',
    );
  }
  if (kind === 'visualObject.remove') {
    if (args.length === 2 && isSafeIdentifier(flags.object)) {
      return { kind, objectId: flags.object };
    }
    throw usageFailure(
      'Usage: joy-media edit prepare visualObject.remove --object <object-id> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.duplicateClip') {
    const target = findTimelineClip(head, flags.clip, flags.track);
    const newStartUs = secondsToMicroseconds(flags.start);
    if (
      args.length === 2 &&
      target !== undefined &&
      isSafeIdentifier(flags.track) &&
      newStartUs !== undefined
    )
      return {
        kind,
        compositionId: target.compositionId,
        trackId: target.trackId,
        clipId: target.clipId,
        newClipId: `${requestKey}-copy-0`,
        newStartUs,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.duplicateClip --clip <clip-id> --track <track-id> --start <seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.freezeFrame') {
    const target = findTimelineClip(head, flags.clip, flags.track);
    const atUs = secondsToMicroseconds(flags.at);
    const holdUs = secondsToMicroseconds(flags.duration);
    if (
      args.length === 2 &&
      target !== undefined &&
      isSafeIdentifier(flags.track) &&
      atUs !== undefined &&
      holdUs !== undefined &&
      holdUs > 0
    )
      return {
        kind,
        compositionId: target.compositionId,
        trackId: target.trackId,
        clipId: target.clipId,
        atUs,
        holdUs,
        freezeClipId: `${requestKey}-freeze-0`,
        rightClipId: `${requestKey}-freeze-1`,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.freezeFrame --clip <clip-id> --track <track-id> --at <seconds> --duration <seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.toggleClipReverse') {
    const target = findTimelineClip(head, flags.clip, flags.track);
    if (args.length === 2 && target !== undefined && isSafeIdentifier(flags.track))
      return {
        kind,
        compositionId: target.compositionId,
        trackId: target.trackId,
        clipId: target.clipId,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.toggleClipReverse --clip <clip-id> --track <track-id> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.setClipRate') {
    const target = findTimelineClip(head, flags.clip, flags.track);
    if (
      args.length === 2 &&
      target !== undefined &&
      flags.value !== undefined &&
      Number.isFinite(flags.value) &&
      flags.value >= 0.1 &&
      flags.value <= 8
    )
      return {
        kind,
        compositionId: target.compositionId,
        trackId: target.trackId,
        clipId: target.clipId,
        rate: flags.value,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.setClipRate --clip <clip-id> --track <track-id> --value <0.1..8> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.trimClip') {
    const startUs = secondsToMicroseconds(flags.start);
    const endUs = secondsToMicroseconds(flags.end);
    const target = findTimelineClip(head, flags.clip, flags.track);
    if (args.length === 2 && target !== undefined && startUs !== undefined && endUs !== undefined)
      return {
        kind,
        compositionId: target.compositionId,
        trackId: target.trackId,
        clipId: target.clipId,
        newStartUs: startUs,
        newEndUs: endUs,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.trimClip --clip <clip-id> [--track <track-id>] --start <seconds> --end <seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.moveClip') {
    const startUs = secondsToMicroseconds(flags.start);
    const target = findTimelineClip(head, flags.clip, flags.track);
    if (args.length === 2 && target !== undefined && startUs !== undefined)
      return {
        kind,
        compositionId: target.compositionId,
        sourceTrackId: target.trackId,
        targetTrackId: target.trackId,
        clipId: target.clipId,
        newStartUs: startUs,
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.moveClip --clip <clip-id> [--track <track-id>] --start <seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.insertExistingAsset') {
    const startUs = secondsToMicroseconds(flags.start);
    const durationUs = secondsToMicroseconds(flags.duration);
    const compositionId = head.bundle.timeline.rootCompositionId;
    const composition = head.bundle.timeline.compositions[compositionId];
    const targetTrack = composition?.tracks.find((track) => track.id === flags.track);
    if (
      args.length === 2 &&
      isSafeIdentifier(flags.asset) &&
      isSafeIdentifier(flags.track) &&
      targetTrack !== undefined &&
      startUs !== undefined &&
      durationUs !== undefined
    )
      return {
        kind,
        compositionId,
        targetTrackId: flags.track,
        assetId: flags.asset,
        startUs,
        durationUs,
        clipId: `${requestKey}-asset-0`,
        ...((targetTrack.family ?? 'visual') === 'visual'
          ? { controllerIntentVersion: 1 as const }
          : {}),
      };
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.insertExistingAsset --asset <asset-id> --track <track-id> --start <seconds> --duration <seconds> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.addTrack') {
    const family = args[2];
    const name = args[3]?.trim();
    if (
      args.length === 4 &&
      (family === 'audio' || family === 'visual') &&
      isTrackName(name) &&
      isSafeIdentifier(flags.track)
    )
      return {
        kind,
        compositionId: head.bundle.timeline.rootCompositionId,
        trackId: flags.track,
        family,
        name,
      };
    throw usageFailure(
      'Use edit prepare timeline.addTrack <visual|audio> <name> --track <new-track-id> --project <catalog-id>.',
    );
  }
  if (kind === 'timeline.setTrackLabelColor') {
    const trackId = args[2];
    const color = args[3];
    if (
      args.length === 4 &&
      isSafeIdentifier(trackId) &&
      (color === 'default' || isTimelineTrackLabelColor(color))
    ) {
      return { kind, compositionId: head.bundle.timeline.rootCompositionId, trackId, color };
    }
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.setTrackLabelColor <track-id> <violet|iris|caribbean|lavender|cerulean|forest|rose|mango|default> --project <catalog-id>.',
    );
  }
  if (
    kind === 'timeline.setTrackLocked' ||
    kind === 'timeline.setTrackMuted' ||
    kind === 'timeline.setTrackSolo' ||
    kind === 'property.setTrackEnabled'
  ) {
    const trackId = args[2];
    const enabled = args[3] === 'true' ? true : args[3] === 'false' ? false : undefined;
    const compositionId = head.bundle.timeline.rootCompositionId;
    const track = head.bundle.timeline.compositions[compositionId]?.tracks.find(
      (item) => item.id === trackId,
    );
    const field =
      kind === 'timeline.setTrackLocked'
        ? 'locked'
        : kind === 'timeline.setTrackMuted'
          ? 'muted'
          : kind === 'timeline.setTrackSolo'
            ? 'solo'
            : 'enabled';
    if (
      args.length === 4 &&
      isSafeIdentifier(trackId) &&
      enabled !== undefined &&
      (track !== undefined ||
        (field === 'solo' &&
          (head.bundle.visual.timelineTrackDeck?.rows.some(
            (row) => row.compositionId === compositionId && row.trackId === trackId,
          ) === true ||
            head.bundle.visual.compositions[compositionId]?.tracks.some(
              (row) => row.id === trackId,
            ) === true))) &&
      (field !== 'muted' || track?.family === 'audio')
    )
      return { kind: 'track.setFlag', field, compositionId, trackId, value: enabled };
    throw usageFailure(
      `Usage: joy-media edit prepare ${kind} <track-id> <true|false> --project <catalog-id>${field === 'muted' ? ' (audio track)' : ''}.`,
    );
  }
  if (kind === 'timeline.reorderTracks') {
    const compositionId = head.bundle.timeline.rootCompositionId;
    const trackIds = args.slice(2);
    if (args.length >= 3 && trackIds.length <= 128 && trackIds.every(isSafeIdentifier)) {
      const operation: ReorderTracksOperation = { kind: 'track.reorder', compositionId, trackIds };
      if (new TextEncoder().encode(JSON.stringify(operation)).byteLength <= MAX_PLAN_BYTES - 1024)
        return operation;
    }
    throw usageFailure(
      'Usage: joy-media edit prepare timeline.reorderTracks <track-id>... --project <catalog-id>.',
    );
  }
  throw usageFailure(
    'Use edit prepare media.replaceAsset, scene.setCamera, graph.edge.connect, transform.setProperty, transform.setCrop, motion.setKeyframe, motion.removeKeyframe, effect.addClip, effect.setClipAmount, effect.setClipParam, effect.setClipKeyframe, effect.removeClipKeyframe, color.setClipKeyframe, color.removeClipKeyframe, effect.removeClip, effect.reorderClip, effect.setClipEnabled, caption.setBurnIn, caption.splitCue, caption.joinCue, audio.mixClip, color.setClipGrade, text.setContent, text.setStyle, text.insertTemplate, transition.addAtJunction, transition.setPreset, transition.setParam, transition.setKeyframe, transition.removeKeyframe, transition.remove, timeline.splitClip, timeline.removeClip, timeline.setClipRate, timeline.toggleClipReverse, timeline.freezeFrame, timeline.duplicateClip, timeline.trimClip, timeline.moveClip, timeline.insertExistingAsset, timeline.addTrack, timeline.setTrackLabelColor, timeline.setTrackLocked, timeline.setTrackMuted, timeline.setTrackSolo, property.setTrackEnabled, or timeline.reorderTracks.',
  );
}

function operationFromPlan(
  value: Record<string, unknown>,
  requestKey: string,
): EditOperation | undefined {
  if (isSpeedEditKind(value.kind)) return readSpeedEdit(value);
  if (isTransitionOperationKind(value.kind)) return readTransitionOperation(value);
  if (isNativeLookKind(value.kind)) return readNativeLookOperation(value, requestKey);
  if (isScopedAppearanceKind(value.kind)) return readScopedAppearanceOperation(value);
  if (value.kind === 'media.replaceAsset') return readMediaReplacementOperation(value);
  if (
    Object.keys(value).length === 2 &&
    value.kind === 'caption.setBurnIn' &&
    typeof value.enabled === 'boolean'
  )
    return { kind: value.kind, enabled: value.enabled };

  if (
    Object.keys(value).length === 4 &&
    value.kind === 'scene.setCamera' &&
    typeof value.sceneId === 'string' &&
    SCENE_CAMERA_ID.test(value.sceneId) &&
    isCameraVector(value.position) &&
    isCameraVector(value.target) &&
    validCamera(value.position, value.target)
  )
    return {
      kind: value.kind,
      sceneId: value.sceneId,
      position: value.position,
      target: value.target,
    };

  if (
    value.kind === 'effect.addClip' &&
    Object.keys(value).length === 5 &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    typeof value.effectId === 'string'
  ) {
    if (value.params !== undefined && value.amount === undefined) {
      try {
        return {
          kind: value.kind,
          clipId: value.clipId,
          trackId: value.trackId,
          effectId: value.effectId,
          params: readEffectParameters(value.effectId, value.params),
        };
      } catch {
        return undefined;
      }
    }
    if (
      value.effectId === 'sepia' &&
      value.params === undefined &&
      typeof value.amount === 'number' &&
      Number.isFinite(value.amount) &&
      value.amount >= 0.01 &&
      value.amount <= 1
    )
      return {
        kind: value.kind,
        clipId: value.clipId,
        trackId: value.trackId,
        effectId: value.effectId,
        amount: value.amount,
      };
    return undefined;
  }

  if (
    value.kind === 'effect.setClipParam' &&
    Object.keys(value).length === 6 &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.effectInstanceId) &&
    isSafeIdentifier(value.paramKey) &&
    isEffectValue(value.value)
  )
    return {
      kind: value.kind,
      clipId: value.clipId,
      trackId: value.trackId,
      effectInstanceId: value.effectInstanceId,
      paramKey: value.paramKey,
      value: value.value,
    };

  if (typeof value.kind === 'string' && isAppearanceKeyframeKind(value.kind)) {
    const isEffect = value.kind.startsWith('effect.');
    const isSet = value.kind === 'effect.setClipKeyframe' || value.kind === 'color.setClipKeyframe';
    if (
      isSafeIdentifier(value.clipId) &&
      isSafeIdentifier(value.trackId) &&
      isSafeIdentifier(value.propertyId) &&
      isNonNegativeInteger(value.timeUs) &&
      value.timeUs <= 86_400_000_000 &&
      Object.keys(value).length === 5 + Number(isEffect) + Number(isSet) &&
      (isEffect
        ? isSafeIdentifier(value.effectInstanceId)
        : value.effectInstanceId === undefined) &&
      (isSet ? Object.hasOwn(value, 'value') : !Object.hasOwn(value, 'value'))
    )
      return {
        kind: value.kind,
        clipId: value.clipId,
        trackId: value.trackId,
        propertyId: value.propertyId,
        timeUs: value.timeUs,
        ...(isEffect ? { effectInstanceId: value.effectInstanceId as string } : {}),
        ...(isSet ? { value: value.value } : {}),
      };
    return undefined;
  }

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'effect.setClipAmount' &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.effectInstanceId) &&
    typeof value.amount === 'number' &&
    Number.isFinite(value.amount) &&
    value.amount >= 0.01 &&
    value.amount <= 1
  )
    return {
      kind: value.kind,
      clipId: value.clipId,
      trackId: value.trackId,
      effectInstanceId: value.effectInstanceId,
      amount: value.amount,
    };

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'effect.setClipEnabled' &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.effectInstanceId) &&
    typeof value.enabled === 'boolean'
  )
    return {
      kind: value.kind,
      clipId: value.clipId,
      trackId: value.trackId,
      effectInstanceId: value.effectInstanceId,
      enabled: value.enabled,
    };

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'effect.reorderClip' &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.effectInstanceId) &&
    typeof value.index === 'number' &&
    Number.isSafeInteger(value.index) &&
    value.index >= 0 &&
    value.index <= 1000000
  )
    return {
      kind: value.kind,
      clipId: value.clipId,
      trackId: value.trackId,
      effectInstanceId: value.effectInstanceId,
      index: value.index,
    };

  if (
    Object.keys(value).length === 4 &&
    value.kind === 'effect.removeClip' &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.effectInstanceId)
  )
    return {
      kind: value.kind,
      clipId: value.clipId,
      trackId: value.trackId,
      effectInstanceId: value.effectInstanceId,
    };

  if (value.kind === 'graph.edge.connect' && isRecord(value.edge)) {
    const { id, fromNodeId, fromPortId, toNodeId, toPortId } = value.edge;
    if (
      Object.keys(value).length === 2 &&
      Object.keys(value.edge).length === 5 &&
      id === `${requestKey}-edge-0` &&
      isSafeIdentifier(fromNodeId) &&
      isSafeIdentifier(fromPortId) &&
      isSafeIdentifier(toNodeId) &&
      isSafeIdentifier(toPortId)
    )
      return { kind: value.kind, edge: { id, fromNodeId, fromPortId, toNodeId, toPortId } };
    return undefined;
  }
  if (
    Object.keys(value).length === 7 &&
    value.kind === 'caption.splitCue' &&
    isSafeIdentifier(value.captionClipId) &&
    isSafeIdentifier(value.captionDocumentId) &&
    isSafeIdentifier(value.cueId) &&
    isSafeIdentifier(value.nextCueId) &&
    isNonNegativeInteger(value.caretUtf16) &&
    typeof value.text === 'string' &&
    value.text.length > 0 &&
    value.text.length <= 500
  )
    return {
      kind: value.kind,
      captionClipId: value.captionClipId,
      captionDocumentId: value.captionDocumentId,
      cueId: value.cueId,
      nextCueId: value.nextCueId,
      caretUtf16: value.caretUtf16,
      text: value.text,
    };

  if (
    Object.keys(value).length === 6 &&
    value.kind === 'caption.joinCue' &&
    isSafeIdentifier(value.captionClipId) &&
    isSafeIdentifier(value.captionDocumentId) &&
    isSafeIdentifier(value.previousCueId) &&
    isSafeIdentifier(value.cueId) &&
    value.previousCueId !== value.cueId &&
    typeof value.text === 'string' &&
    value.text.length > 0 &&
    value.text.length <= 500
  )
    return {
      kind: value.kind,
      captionClipId: value.captionClipId,
      captionDocumentId: value.captionDocumentId,
      previousCueId: value.previousCueId,
      cueId: value.cueId,
      text: value.text,
    };

  if (
    value.kind === 'audio.mixClip' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    (value.gain === undefined || (typeof value.gain === 'number' && Number.isFinite(value.gain))) &&
    (value.pan === undefined || (typeof value.pan === 'number' && Number.isFinite(value.pan))) &&
    (value.mute === undefined || typeof value.mute === 'boolean') &&
    (value.gain !== undefined || value.pan !== undefined || value.mute !== undefined) &&
    Object.keys(value).every((key) =>
      ['kind', 'compositionId', 'trackId', 'clipId', 'gain', 'pan', 'mute'].includes(key),
    )
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      ...(value.gain === undefined ? {} : { gain: value.gain as number }),
      ...(value.pan === undefined ? {} : { pan: value.pan as number }),
      ...(value.mute === undefined ? {} : { mute: value.mute as boolean }),
    };

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'caption.setSegmentText' &&
    isSafeIdentifier(value.captionClipId) &&
    isSafeIdentifier(value.captionDocumentId) &&
    isSafeIdentifier(value.segmentId) &&
    typeof value.text === 'string' &&
    value.text.trim().length > 0 &&
    value.text.length <= 500
  )
    return {
      kind: value.kind,
      captionClipId: value.captionClipId,
      captionDocumentId: value.captionDocumentId,
      segmentId: value.segmentId,
      text: value.text,
    };

  if (
    Object.keys(value).length === 6 &&
    value.kind === 'caption.setSegmentTiming' &&
    isSafeIdentifier(value.captionClipId) &&
    isSafeIdentifier(value.captionDocumentId) &&
    isSafeIdentifier(value.segmentId) &&
    isNonNegativeInteger(value.startUs) &&
    isPositiveInteger(value.endUs) &&
    value.startUs < value.endUs
  )
    return {
      kind: value.kind,
      captionClipId: value.captionClipId,
      captionDocumentId: value.captionDocumentId,
      segmentId: value.segmentId,
      startUs: value.startUs,
      endUs: value.endUs,
    };

  if (Object.keys(value).length === 3 && value.kind === 'text.setContent')
    return textContentOperation(value.kind, value.objectId, value.content);

  if (
    value.kind === 'color.setClipGrade' &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    Object.keys(value).every((key) =>
      [
        'kind',
        'clipId',
        'trackId',
        'lift',
        'gamma',
        'gain',
        'saturation',
        'enabled',
        'adjust',
        'wheels',
        'curves',
        'hsl',
        'lut',
      ].includes(key),
    ) &&
    (value.lift === undefined ||
      (typeof value.lift === 'number' &&
        Number.isFinite(value.lift) &&
        value.lift >= -1 &&
        value.lift <= 1)) &&
    (value.gamma === undefined ||
      (typeof value.gamma === 'number' &&
        Number.isFinite(value.gamma) &&
        value.gamma >= 0.1 &&
        value.gamma <= 4)) &&
    (value.gain === undefined || isClipGradeGain(value.gain)) &&
    (value.saturation === undefined ||
      (typeof value.saturation === 'number' &&
        Number.isFinite(value.saturation) &&
        value.saturation >= 0 &&
        value.saturation <= 2)) &&
    (value.enabled === undefined || typeof value.enabled === 'boolean') &&
    [
      value.lift,
      value.gamma,
      value.gain,
      value.saturation,
      value.enabled,
      value.adjust,
      value.wheels,
      value.curves,
      value.hsl,
      value.lut,
    ].some((entry) => entry !== undefined)
  ) {
    let patch: ColorGradePatch;
    try {
      patch = readColorGradePatch(
        Object.fromEntries(
          ['adjust', 'wheels', 'curves', 'hsl', 'lut']
            .filter((section) => value[section] !== undefined)
            .map((section) => [section, value[section]]),
        ),
      );
    } catch {
      return undefined;
    }
    if (
      (patch.adjust?.saturation !== undefined && value.saturation !== undefined) ||
      (patch.wheels?.lift?.master !== undefined && value.lift !== undefined) ||
      (patch.wheels?.gamma?.master !== undefined && value.gamma !== undefined) ||
      (patch.wheels?.gain?.master !== undefined && value.gain !== undefined)
    )
      return undefined;
    return {
      kind: value.kind,
      clipId: value.clipId,
      trackId: value.trackId,
      ...patch,
      ...(value.lift === undefined ? {} : { lift: value.lift as number }),
      ...(value.gamma === undefined ? {} : { gamma: value.gamma as number }),
      ...(value.gain === undefined ? {} : { gain: value.gain as number }),
      ...(value.saturation === undefined ? {} : { saturation: value.saturation as number }),
      ...(value.enabled === undefined ? {} : { enabled: value.enabled as boolean }),
    };
  }

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'transform.setCrop' &&
    isSafeIdentifier(value.objectId) &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId)
  ) {
    const crop = readStaticCrop(value.crop);
    if (crop !== undefined)
      return {
        kind: value.kind,
        objectId: value.objectId,
        clipId: value.clipId,
        trackId: value.trackId,
        crop,
      };
  }

  if (
    Object.keys(value).length === 6 &&
    value.kind === 'transform.setProperty' &&
    isSafeIdentifier(value.objectId) &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.trackId) &&
    isStaticTransformProperty(value.propertyId) &&
    typeof value.value === 'number' &&
    Number.isFinite(value.value) &&
    (value.propertyId === 'x' || value.propertyId === 'y'
      ? Math.abs(value.value) <= 100000
      : value.propertyId === 'scaleX' || value.propertyId === 'scaleY'
        ? value.value >= 0.001 && value.value <= 1000
        : Math.abs(value.value) <= 3600)
  )
    return {
      kind: value.kind,
      objectId: value.objectId,
      clipId: value.clipId,
      trackId: value.trackId,
      propertyId: value.propertyId,
      value: value.value,
    };

  if (
    (value.kind === 'motion.setKeyframe' || value.kind === 'motion.removeKeyframe') &&
    Object.keys(value).length === (value.kind === 'motion.setKeyframe' ? 6 : 5) &&
    isSafeIdentifier(value.objectId) &&
    isVisualTransformAnimationProperty(value.propertyId) &&
    isNonNegativeInteger(value.timeUs) &&
    value.timeUs <= 86_400_000_000 &&
    isVisualTransformAnimationAuthority(value.transformAuthority) &&
    (value.kind === 'motion.removeKeyframe' ||
      (typeof value.value === 'number' &&
        Number.isFinite(value.value) &&
        (value.propertyId === 'x' || value.propertyId === 'y'
          ? Math.abs(value.value) <= 100000
          : value.propertyId === 'rotationDeg'
            ? Math.abs(value.value) <= 3600
            : value.value >= 0.001 && value.value <= 1000)))
  ) {
    const common = {
      objectId: value.objectId,
      propertyId: value.propertyId,
      timeUs: value.timeUs,
    };
    return value.kind === 'motion.setKeyframe'
      ? {
          kind: value.kind,
          ...common,
          value: value.value as number,
          transformAuthority: value.transformAuthority,
        }
      : { kind: value.kind, ...common, transformAuthority: value.transformAuthority };
  }

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'motion.setKeyframe' &&
    isSafeIdentifier(value.objectId) &&
    (value.propertyId === 'opacity' || isTextGradientAnimationProperty(value.propertyId)) &&
    isNonNegativeInteger(value.timeUs) &&
    value.timeUs <= 86_400_000_000 &&
    typeof value.value === 'number' &&
    Number.isFinite(value.value) &&
    (value.propertyId === 'opacity'
      ? value.value >= 0 && value.value <= 1
      : Math.abs(value.value) <= (value.propertyId === 'text.gradientAngleDeg' ? 3600 : 1000))
  )
    return {
      kind: value.kind,
      objectId: value.objectId,
      propertyId: value.propertyId,
      timeUs: value.timeUs,
      value: value.value,
    };

  if (
    Object.keys(value).length === 4 &&
    value.kind === 'motion.removeKeyframe' &&
    isSafeIdentifier(value.objectId) &&
    (value.propertyId === 'opacity' || isTextGradientAnimationProperty(value.propertyId)) &&
    isNonNegativeInteger(value.timeUs) &&
    value.timeUs <= 86_400_000_000
  )
    return {
      kind: value.kind,
      objectId: value.objectId,
      propertyId: 'opacity',
      timeUs: value.timeUs,
    };

  if (
    value.kind === 'text.setStyle' &&
    isSafeIdentifier(value.objectId) &&
    (value.fontSizePx === undefined ||
      (typeof value.fontSizePx === 'number' &&
        Number.isInteger(value.fontSizePx) &&
        value.fontSizePx >= 8 &&
        value.fontSizePx <= 512)) &&
    (value.color === undefined ||
      (typeof value.color === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(value.color))) &&
    (value.fill === undefined || isValidTextFillRecord(value.fill)) &&
    (value.fontFamily === undefined || typeof value.fontFamily === 'string') &&
    (value.fontWeight === undefined ||
      (typeof value.fontWeight === 'number' &&
        Number.isInteger(value.fontWeight) &&
        value.fontWeight >= 100 &&
        value.fontWeight <= 900)) &&
    (value.italic === undefined || typeof value.italic === 'boolean') &&
    (value.maxWidthPx === undefined ||
      (typeof value.maxWidthPx === 'number' &&
        Number.isFinite(value.maxWidthPx) &&
        value.maxWidthPx >= 16 &&
        value.maxWidthPx <= 8192)) &&
    (value.shadow === undefined ||
      value.shadow === null ||
      isValidTextShadowRecord(value.shadow)) &&
    (value.accentWord === undefined || typeof value.accentWord === 'string') &&
    (value.accentColor === undefined ||
      (typeof value.accentColor === 'string' &&
        /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(value.accentColor))) &&
    (value.accentFontFamily === undefined || typeof value.accentFontFamily === 'string') &&
    (value.accentItalic === undefined || typeof value.accentItalic === 'boolean') &&
    (value.accentFontWeight === undefined ||
      (typeof value.accentFontWeight === 'number' &&
        Number.isInteger(value.accentFontWeight) &&
        value.accentFontWeight >= 100 &&
        value.accentFontWeight <= 900)) &&
    (value.accentFontSizePx === undefined ||
      (typeof value.accentFontSizePx === 'number' &&
        Number.isInteger(value.accentFontSizePx) &&
        value.accentFontSizePx >= 8 &&
        value.accentFontSizePx <= 512)) &&
    (value.accentFill === undefined || isValidTextFillRecord(value.accentFill)) &&
    (value.highlightSpans === undefined || isValidHighlightSpansArray(value.highlightSpans)) &&
    (value.xPx === undefined ||
      (typeof value.xPx === 'number' &&
        Number.isFinite(value.xPx) &&
        Math.abs(value.xPx) <= 100_000)) &&
    (value.yPx === undefined ||
      (typeof value.yPx === 'number' &&
        Number.isFinite(value.yPx) &&
        Math.abs(value.yPx) <= 100_000)) &&
    (value.fontSizePx !== undefined ||
      value.color !== undefined ||
      value.fill !== undefined ||
      value.fontFamily !== undefined ||
      value.fontWeight !== undefined ||
      value.italic !== undefined ||
      value.maxWidthPx !== undefined ||
      value.shadow !== undefined ||
      value.accentWord !== undefined ||
      value.accentColor !== undefined ||
      value.accentFontFamily !== undefined ||
      value.accentItalic !== undefined ||
      value.accentFontWeight !== undefined ||
      value.accentFontSizePx !== undefined ||
      value.accentFill !== undefined ||
      value.highlightSpans !== undefined ||
      value.xPx !== undefined ||
      value.yPx !== undefined) &&
    Object.keys(value).every((key) =>
      [
        'kind',
        'objectId',
        'fontSizePx',
        'color',
        'fill',
        'fontFamily',
        'fontWeight',
        'italic',
        'maxWidthPx',
        'shadow',
        'accentWord',
        'accentColor',
        'accentFontFamily',
        'accentItalic',
        'accentFontWeight',
        'accentFontSizePx',
        'accentFill',
        'highlightSpans',
        'xPx',
        'yPx',
      ].includes(key),
    )
  )
    return {
      kind: value.kind,
      objectId: value.objectId,
      ...(value.fontSizePx === undefined ? {} : { fontSizePx: value.fontSizePx as number }),
      ...(value.color === undefined ? {} : { color: value.color as string }),
      ...(value.fill === undefined ? {} : { fill: value.fill as TextFillV1 }),
      ...(value.fontFamily === undefined ? {} : { fontFamily: value.fontFamily as string }),
      ...(value.fontWeight === undefined ? {} : { fontWeight: value.fontWeight as number }),
      ...(value.italic === undefined ? {} : { italic: value.italic as boolean }),
      ...(value.maxWidthPx === undefined ? {} : { maxWidthPx: value.maxWidthPx as number }),
      ...(value.shadow === undefined ? {} : { shadow: value.shadow as TextShadowV1 | null }),
      ...(value.accentWord === undefined ? {} : { accentWord: value.accentWord as string }),
      ...(value.accentColor === undefined ? {} : { accentColor: value.accentColor as string }),
      ...(value.accentFontFamily === undefined
        ? {}
        : { accentFontFamily: value.accentFontFamily as string }),
      ...(value.accentItalic === undefined ? {} : { accentItalic: value.accentItalic as boolean }),
      ...(value.accentFontWeight === undefined
        ? {}
        : { accentFontWeight: value.accentFontWeight as number }),
      ...(value.accentFontSizePx === undefined
        ? {}
        : { accentFontSizePx: value.accentFontSizePx as number }),
      ...(value.accentFill === undefined ? {} : { accentFill: value.accentFill as TextFillV1 }),
      ...(value.highlightSpans === undefined
        ? {}
        : { highlightSpans: value.highlightSpans as readonly TextHighlightSpanV1[] }),
      ...(value.xPx === undefined ? {} : { xPx: value.xPx as number }),
      ...(value.yPx === undefined ? {} : { yPx: value.yPx as number }),
    };

  if (
    value.kind === 'text.insertTemplate' &&
    Object.keys(value).every((key) =>
      [
        'kind',
        'templateId',
        'content',
        'startUs',
        'durationUs',
        'placementPreset',
        'fontFamily',
        'fontWeight',
        'fontSizePx',
        'italic',
        'color',
        'fill',
        'maxWidthPx',
        'shadow',
        'accentWord',
        'accentColor',
        'accentFontFamily',
        'accentItalic',
        'accentFontWeight',
        'accentFontSizePx',
        'accentFill',
        'highlightSpans',
        'xPx',
        'yPx',
      ].includes(key),
    ) &&
    isSafeIdentifier(value.templateId) &&
    typeof value.content === 'string' &&
    value.content.trim().length > 0 &&
    value.content.length <= 500 &&
    isNonNegativeInteger(value.startUs) &&
    isPositiveInteger(value.durationUs) &&
    ['center', 'top', 'upper', 'bottom', 'lower-third'].includes(String(value.placementPreset)) &&
    (value.fontFamily === undefined || typeof value.fontFamily === 'string') &&
    (value.fontWeight === undefined ||
      (typeof value.fontWeight === 'number' &&
        Number.isInteger(value.fontWeight) &&
        value.fontWeight >= 100 &&
        value.fontWeight <= 900)) &&
    (value.fontSizePx === undefined ||
      (typeof value.fontSizePx === 'number' &&
        Number.isInteger(value.fontSizePx) &&
        value.fontSizePx >= 8 &&
        value.fontSizePx <= 512)) &&
    (value.italic === undefined || typeof value.italic === 'boolean') &&
    (value.color === undefined ||
      (typeof value.color === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(value.color))) &&
    (value.fill === undefined || isValidTextFillRecord(value.fill)) &&
    (value.maxWidthPx === undefined ||
      (typeof value.maxWidthPx === 'number' &&
        Number.isFinite(value.maxWidthPx) &&
        value.maxWidthPx >= 16 &&
        value.maxWidthPx <= 8192)) &&
    (value.shadow === undefined || isValidTextShadowRecord(value.shadow)) &&
    (value.accentWord === undefined || typeof value.accentWord === 'string') &&
    (value.accentColor === undefined ||
      (typeof value.accentColor === 'string' &&
        /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(value.accentColor))) &&
    (value.accentFontFamily === undefined || typeof value.accentFontFamily === 'string') &&
    (value.accentItalic === undefined || typeof value.accentItalic === 'boolean') &&
    (value.accentFontWeight === undefined ||
      (typeof value.accentFontWeight === 'number' &&
        Number.isInteger(value.accentFontWeight) &&
        value.accentFontWeight >= 100 &&
        value.accentFontWeight <= 900)) &&
    (value.accentFontSizePx === undefined ||
      (typeof value.accentFontSizePx === 'number' &&
        Number.isInteger(value.accentFontSizePx) &&
        value.accentFontSizePx >= 8 &&
        value.accentFontSizePx <= 512)) &&
    (value.accentFill === undefined || isValidTextFillRecord(value.accentFill)) &&
    (value.highlightSpans === undefined || isValidHighlightSpansArray(value.highlightSpans)) &&
    (value.xPx === undefined ||
      (typeof value.xPx === 'number' &&
        Number.isFinite(value.xPx) &&
        Math.abs(value.xPx) <= 100_000)) &&
    (value.yPx === undefined ||
      (typeof value.yPx === 'number' &&
        Number.isFinite(value.yPx) &&
        Math.abs(value.yPx) <= 100_000))
  )
    return {
      kind: value.kind,
      templateId: value.templateId,
      content: value.content,
      startUs: value.startUs,
      durationUs: value.durationUs,
      placementPreset: value.placementPreset as TextInsertTemplateOperation['placementPreset'],
      ...(value.fontFamily === undefined ? {} : { fontFamily: value.fontFamily as string }),
      ...(value.fontWeight === undefined ? {} : { fontWeight: value.fontWeight as number }),
      ...(value.fontSizePx === undefined ? {} : { fontSizePx: value.fontSizePx as number }),
      ...(value.italic === undefined ? {} : { italic: value.italic as boolean }),
      ...(value.color === undefined ? {} : { color: value.color as string }),
      ...(value.fill === undefined ? {} : { fill: value.fill as TextFillV1 }),
      ...(value.maxWidthPx === undefined ? {} : { maxWidthPx: value.maxWidthPx as number }),
      ...(value.shadow === undefined ? {} : { shadow: value.shadow as TextShadowV1 }),
      ...(value.accentWord === undefined ? {} : { accentWord: value.accentWord as string }),
      ...(value.accentColor === undefined ? {} : { accentColor: value.accentColor as string }),
      ...(value.accentFontFamily === undefined
        ? {}
        : { accentFontFamily: value.accentFontFamily as string }),
      ...(value.accentItalic === undefined ? {} : { accentItalic: value.accentItalic as boolean }),
      ...(value.accentFontWeight === undefined
        ? {}
        : { accentFontWeight: value.accentFontWeight as number }),
      ...(value.accentFontSizePx === undefined
        ? {}
        : { accentFontSizePx: value.accentFontSizePx as number }),
      ...(value.accentFill === undefined ? {} : { accentFill: value.accentFill as TextFillV1 }),
      ...(value.highlightSpans === undefined
        ? {}
        : { highlightSpans: value.highlightSpans as readonly TextHighlightSpanV1[] }),
      ...(value.xPx === undefined ? {} : { xPx: value.xPx as number }),
      ...(value.yPx === undefined ? {} : { yPx: value.yPx as number }),
    };

  if (
    Object.keys(value).length === 6 &&
    value.kind === 'timeline.splitClip' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    isNonNegativeInteger(value.atUs) &&
    value.newClipId === `${requestKey}-split-1`
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      atUs: value.atUs,
      newClipId: value.newClipId,
    };

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'timeline.removeClip' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    typeof value.ripple === 'boolean'
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      ripple: value.ripple,
    };
  if (
    Object.keys(value).length === 2 &&
    value.kind === 'visualObject.remove' &&
    isSafeIdentifier(value.objectId)
  )
    return {
      kind: value.kind,
      objectId: value.objectId,
    };
  if (
    Object.keys(value).length === 6 &&
    value.kind === 'timeline.duplicateClip' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    isNonNegativeInteger(value.newStartUs) &&
    value.newClipId === `${requestKey}-copy-0`
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      newClipId: value.newClipId,
      newStartUs: value.newStartUs,
    };

  if (
    Object.keys(value).length === 8 &&
    value.kind === 'timeline.freezeFrame' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    isNonNegativeInteger(value.atUs) &&
    isPositiveInteger(value.holdUs) &&
    value.freezeClipId === `${requestKey}-freeze-0` &&
    value.rightClipId === `${requestKey}-freeze-1`
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      atUs: value.atUs,
      holdUs: value.holdUs,
      freezeClipId: value.freezeClipId,
      rightClipId: value.rightClipId,
    };

  if (
    Object.keys(value).length === 4 &&
    value.kind === 'timeline.toggleClipReverse' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId)
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
    };

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'timeline.setClipRate' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    typeof value.rate === 'number' &&
    Number.isFinite(value.rate) &&
    value.rate >= 0.1 &&
    value.rate <= 8
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      rate: value.rate,
    };

  if (
    Object.keys(value).length === 6 &&
    value.kind === 'timeline.trimClip' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    isNonNegativeInteger(value.newStartUs) &&
    isPositiveInteger(value.newEndUs)
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      newStartUs: value.newStartUs,
      newEndUs: value.newEndUs,
    };

  if (
    Object.keys(value).length === 6 &&
    value.kind === 'timeline.moveClip' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.sourceTrackId) &&
    isSafeIdentifier(value.targetTrackId) &&
    isSafeIdentifier(value.clipId) &&
    isNonNegativeInteger(value.newStartUs)
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      sourceTrackId: value.sourceTrackId,
      targetTrackId: value.targetTrackId,
      clipId: value.clipId,
      newStartUs: value.newStartUs,
    };

  if (
    (Object.keys(value).length === 7 || Object.keys(value).length === 8) &&
    value.kind === 'timeline.insertExistingAsset' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.targetTrackId) &&
    isSafeIdentifier(value.assetId) &&
    isNonNegativeInteger(value.startUs) &&
    isPositiveInteger(value.durationUs) &&
    value.clipId === `${requestKey}-asset-0` &&
    (Object.keys(value).length === 7
      ? value.controllerIntentVersion === undefined
      : value.controllerIntentVersion === 1)
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      targetTrackId: value.targetTrackId,
      assetId: value.assetId,
      startUs: value.startUs,
      durationUs: value.durationUs,
      clipId: value.clipId,
      ...(value.controllerIntentVersion === 1 ? { controllerIntentVersion: 1 as const } : {}),
    };

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'timeline.addTrack' &&
    (value.family === 'audio' || value.family === 'visual') &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isTrackName(value.name)
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      family: value.family,
      name: value.name,
    };

  if (
    Object.keys(value).length === 5 &&
    value.kind === 'track.setFlag' &&
    (value.field === 'locked' ||
      value.field === 'muted' ||
      value.field === 'enabled' ||
      value.field === 'solo') &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    typeof value.value === 'boolean'
  )
    return {
      kind: 'track.setFlag',
      field: value.field,
      compositionId: value.compositionId,
      trackId: value.trackId,
      value: value.value,
    };

  if (
    Object.keys(value).length === 3 &&
    value.kind === 'track.reorder' &&
    isSafeIdentifier(value.compositionId) &&
    Array.isArray(value.trackIds) &&
    value.trackIds.length <= 128 &&
    value.trackIds.every(isSafeIdentifier)
  )
    return {
      kind: 'track.reorder',
      compositionId: value.compositionId,
      trackIds: value.trackIds,
    };

  if (
    Object.keys(value).length === 6 &&
    value.kind === 'monitor.moveVisualLayer' &&
    isSafeIdentifier(value.compositionId) &&
    isSafeIdentifier(value.trackId) &&
    isSafeIdentifier(value.clipId) &&
    isSafeIdentifier(value.objectId) &&
    (value.direction === 'forward' || value.direction === 'backward')
  )
    return {
      kind: value.kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      clipId: value.clipId,
      objectId: value.objectId,
      direction: value.direction,
    };
  return undefined;
}

function isTrackName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 255 &&
    value.trim() === value &&
    !/\p{Cc}/u.test(value)
  );
}

function textContentOperation(
  kind: unknown,
  objectId: unknown,
  content: unknown,
): TextContentOperation | undefined {
  if (
    kind !== 'text.setContent' ||
    typeof objectId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u.test(objectId) ||
    typeof content !== 'string'
  )
    return undefined;
  if (content.trim().length === 0 || content.length > 500) return undefined;
  return { kind, objectId, content };
}

function findTimelineClip(
  head: ProjectHead,
  clipId: string | undefined,
  trackId?: string,
):
  | { readonly compositionId: string; readonly trackId: string; readonly clipId: string }
  | undefined {
  if (!isSafeIdentifier(clipId)) return undefined;
  const matches = Object.values(head.bundle.timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      (trackId === undefined || track.id === trackId) &&
      track.clips.some((clip) => clip.id === clipId)
        ? [{ compositionId: composition.id, trackId: track.id, clipId }]
        : [],
    ),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function findCaptionClip(head: ProjectHead, clipId: string | undefined) {
  if (!isSafeIdentifier(clipId)) return undefined;
  const matches = Object.values(head.bundle.visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips.flatMap((clip) => (clip.kind === 'caption' && clip.id === clipId ? [clip] : [])),
    ),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function secondsToMicroseconds(seconds: number | undefined): number | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return undefined;
  const microseconds = Math.round(seconds * 1_000_000);
  return Number.isSafeInteger(microseconds) ? microseconds : undefined;
}

function isFrameAlignedUs(
  timeUs: number,
  frameRate: { readonly num: number; readonly den: number },
) {
  if (!Number.isSafeInteger(timeUs) || timeUs < 0) return false;
  const framePosition = (timeUs * frameRate.num) / (1_000_000 * frameRate.den);
  if (!Number.isFinite(framePosition)) return false;
  const frameIndex = Math.round(framePosition);
  const expectedUs = Math.round((frameIndex * 1_000_000 * frameRate.den) / frameRate.num);
  return Math.abs(timeUs - expectedUs) <= 1;
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u.test(value);
}

function isClipGradeGain(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.1 && value <= 4;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function withFolderReplacement<T>(
  folder: ProjectFolderHandle,
  operation: EditOperation,
  action: (source?: {
    readonly status: 'ready';
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  }) => T,
): Promise<T> {
  if (operation.kind !== 'media.replaceAsset') return action();
  const scratch = await mkdtemp(join(tmpdir(), 'joy-cli-folder-replacement-'));
  let cleanupError: unknown;
  let failed = false;
  let result!: T;
  try {
    const verified = await materializeProjectFolderAsset(
      folder,
      {
        id: operation.toAssetId,
        sha256: operation.replacementSha256,
        bytes: operation.replacementBytes,
      },
      scratch,
    );
    if (!verified.ok)
      throw new CommandFailure(
        'PROJECT_FOLDER_' + verified.code.toUpperCase().replaceAll('-', '_'),
        verified.message,
      );
    let actionFailed = false;
    let disposeError: unknown;
    try {
      result = action({
        status: 'ready',
        path: verified.value.path,
        sha256: verified.value.asset.sha256,
        bytes: verified.value.asset.bytes,
      });
    } catch (error) {
      actionFailed = true;
      throw error;
    } finally {
      try {
        await verified.value.dispose();
      } catch (error) {
        if (!actionFailed) disposeError = error;
      }
    }
    if (disposeError) throw disposeError;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await rm(scratch, { recursive: true, force: true });
    } catch (error) {
      if (!failed) cleanupError = error;
    }
  }
  if (cleanupError) throw cleanupError;
  return result;
}

class FolderOriginalRequired extends Error {
  constructor(readonly asset: Parameters<OriginalResolver>[1]) {
    super('Folder original required');
  }
}

/** Materialize only originals requested by a verifier, and retain them through its operation. */
async function withFolderOriginals<T>(
  folder: ProjectFolderHandle,
  action: (resolve: OriginalResolver) => Promise<T>,
): Promise<T> {
  const verified = new Map<
    string,
    { status: 'ready'; path: string; sha256: string; bytes: number }
  >();
  const disposers: Array<() => Promise<void>> = [];
  let scratch: string | undefined;
  let cleanupError: unknown;
  let result!: T;
  const resolveOriginal: OriginalResolver = (_database, asset) => {
    const found = verified.get(asset.id);
    if (!found) throw new FolderOriginalRequired(asset);
    if (found.sha256 !== asset.sha256 || (asset.bytes !== undefined && found.bytes !== asset.bytes))
      throw new CommandFailure('PROJECT_FOLDER_CHANGED', 'The project original identity changed.');
    return found;
  };
  try {
    for (;;) {
      try {
        result = await action(resolveOriginal);
        break;
      } catch (error) {
        if (!(error instanceof FolderOriginalRequired)) throw error;
        const asset = error.asset;
        if (verified.has(asset.id) || !asset.sha256)
          throw new CommandFailure(
            'PROJECT_FOLDER_CHANGED',
            'The project original has no verified identity.',
          );
        scratch ??= await mkdtemp(join(tmpdir(), 'joy-cli-folder-verified-'));
        const materialized = await materializeProjectFolderAsset(
          folder,
          {
            id: asset.id,
            kind: asset.kind,
            sha256: asset.sha256,
            ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
          },
          scratch,
        );
        if (!materialized.ok)
          throw new CommandFailure(
            'PROJECT_FOLDER_' + materialized.code.toUpperCase().replaceAll('-', '_'),
            materialized.message,
          );
        verified.set(asset.id, {
          status: 'ready',
          path: materialized.value.path,
          sha256: materialized.value.asset.sha256,
          bytes: materialized.value.asset.bytes,
        });
        disposers.push(() => materialized.value.dispose());
      }
    }
  } finally {
    for (const dispose of disposers.reverse())
      try {
        await dispose();
      } catch (error) {
        cleanupError ??= error;
      }
    if (scratch)
      try {
        await rm(scratch, { recursive: true, force: true });
      } catch (error) {
        cleanupError ??= error;
      }
  }
  if (cleanupError) throw cleanupError;
  return result;
}

/** Called only inside the catalog-bound folder operation and its retained lease. */
function trackColorCommand(plan: PreparedEdit): CommandEnvelope {
  const validated = validatePreparedTrackColorPlan(plan, plan.projectId);
  if (validated === undefined) throw new Error('Unexpected edit');
  return preparedTrackColorCommand(validated);
}

/** Compare the complete stored color command, not just its displayed value. */
function sameTrackColorCommand(
  actual: CommandEnvelope['command'],
  expected: CommandEnvelope['command'],
): boolean {
  if (
    actual.type !== 'timeline.setTrackLabelColor' ||
    expected.type !== 'timeline.setTrackLabelColor'
  )
    return false;
  return (
    Object.keys(actual).sort().join(',') === 'payload,type' &&
    Object.keys(actual.payload).sort().join(',') ===
      Object.keys(expected.payload).sort().join(',') &&
    actual.payload.compositionId === expected.payload.compositionId &&
    actual.payload.trackId === expected.payload.trackId &&
    actual.payload.labelColor === expected.payload.labelColor
  );
}

/** Folder-bound edits reuse the shared compiler and receipts without reopening a path. */
export async function handleFolderAwareEdit(args: string[], flags: CliFlags): Promise<number> {
  try {
    if (
      args[0] === 'prepare' &&
      args[1] === 'timeline.setTrackLabelColor' &&
      (flags.projectFolder !== undefined || flags.project === undefined)
    )
      throw new CommandFailure(
        'PROJECT_FOLDER_REQUIRED',
        'Track label edits require a catalog-bound project folder selected with --project.',
      );
    if (
      args[0] === 'prepare' &&
      isSpeedEditKind(args[1]) &&
      (flags.projectFolder !== undefined || flags.project === undefined)
    )
      throw new CommandFailure(
        'PROJECT_FOLDER_REQUIRED',
        'Speed edits require a catalog-bound project folder selected with --project.',
      );
    const folder = await openSelectedFolder(
      folderProfile(flags.sqlitePath).catalogPath,
      flags.project,
      flags.projectFolder,
      'write',
    );
    if (!folder) return await handleEditCommand(args, flags);
    try {
      const id = folder.projectId;
      const result = await withFolderOriginals(folder, (resolveOriginal) =>
        withProjectFolderOperation(folder, id, true, async (db) => {
          assertEditActive(flags);
          if (args[0] === 'prepare') {
            if (flags.apply) throw usageFailure('Prepare does not accept --apply.');
            const head = readHead('', id, db);
            requireRevision(head, flags.expectedRevision);
            const requestKey = randomUUID();
            const operation =
              args[1] === 'text.setContent'
                ? textContentOperation(args[1], args[2], args[3])
                : parseOperation(args, flags, head, requestKey);
            if (operation === undefined || (args[1] === 'text.setContent' && args.length !== 4))
              throw usageFailure('The edit arguments are invalid.');
            let preparedOperation = operation;
            let bakes: readonly LookAudioBakeInput[] | undefined;
            if (
              isNativeLookOperation(operation) &&
              operation.kind !== 'look.detach' &&
              operation.bakeFromAudio
            ) {
              const prepared = await prepareNativeLookAudio(
                '',
                head,
                operation,
                flags.machine?.signal,
                resolveOriginal,
              );
              preparedOperation = prepared.operation;
              bakes = prepared.bakes;
            }
            return await withFolderReplacement(folder, preparedOperation, (source) => {
              assertEditActive(flags);
              if (preparedOperation.kind === 'media.replaceAsset')
                verifyMediaReplacementOriginal('', head, preparedOperation, source);
              const policyDigest = policyForOperation(preparedOperation);
              const preview = compileEdit(
                head,
                preparedOperation,
                requestKey,
                policyDigest,
                bakes,
                resolveOriginal,
              );
              verifyAppearanceLutOperation('', preview.visual, preparedOperation, resolveOriginal);
              const plan = createPreparedEditPlan(
                id,
                head.revision,
                requestKey,
                preparedOperation,
                policyDigest,
              );
              if (Buffer.byteLength(JSON.stringify(plan), 'utf8') > MAX_PLAN_BYTES)
                throw new CommandFailure(
                  'EDIT_PLAN_INVALID',
                  'The prepared edit exceeds its bounded plan size.',
                  2,
                );
              return { kind: 'prepared' as const, value: plan };
            });
          }
          const action = args[0];
          if (
            (action === 'apply' || action === 'undo') &&
            ((args.length === 2 && args[1] !== undefined) ||
              (args.length === 1 && flags.machine?.editPlan !== undefined)) &&
            (flags.apply || flags.dryRun)
          ) {
            const plan =
              args[1] === undefined
                ? validatePlan(flags.machine?.editPlan, id)
                : loadPlan(args[1], id);
            if (isSpeedEdit(plan.operation)) {
              if (flags.projectFolder !== undefined || flags.project === undefined)
                throw new CommandFailure(
                  'PROJECT_FOLDER_REQUIRED',
                  'Speed edits require a catalog-bound project folder selected with --project.',
                );
              if (flags.fps !== undefined || (flags.repeatedOptions?.length ?? 0) > 0)
                throw usageFailure('Speed plans use saved timing and accept no repeated options.');
            }
            if (
              plan.operation.kind === 'timeline.setTrackLabelColor' &&
              flags.projectFolder !== undefined
            )
              throw new CommandFailure(
                'PROJECT_FOLDER_REQUIRED',
                'Track label edits require a catalog-bound project folder selected with --project.',
              );
            const identity = {
              projectId: id,
              expectedRevision: plan.baseRevision,
              requestKey: plan.requestKey,
              policyDigest: plan.policyDigest,
              operationDigest: plan.operationDigest,
            };
            const trackColor = plan.operation.kind === 'timeline.setTrackLabelColor';
            const colorStore =
              trackColor && !flags.dryRun
                ? new SqliteProjectHeadStore({ database: db })
                : undefined;
            const colorEnvelope = trackColor ? trackColorCommand(plan) : undefined;
            const replay =
              !flags.dryRun && action === 'apply'
                ? colorStore && colorEnvelope
                  ? readSqliteProjectCommandReceipt(colorStore, colorEnvelope)
                  : readSavedProjectOperationReceiptFromDatabase(db, identity)
                : undefined;
            let bakes: readonly LookAudioBakeInput[] | undefined;
            if (
              !replay &&
              action === 'apply' &&
              isNativeLookOperation(plan.operation) &&
              plan.operation.kind !== 'look.detach' &&
              plan.operation.bakeFromAudio
            ) {
              const head = readHead('', id, db);
              if (
                flags.expectedRevision !== undefined &&
                flags.expectedRevision !== plan.baseRevision
              )
                throw new StaleProjectHeadError(head.revision);
              if (head.revision !== plan.baseRevision)
                throw new StaleProjectHeadError(head.revision);
              bakes = (
                await prepareNativeLookAudio(
                  '',
                  head,
                  plan.operation,
                  flags.machine?.signal,
                  resolveOriginal,
                )
              ).bakes;
            }
            const execute = (source?: {
              readonly status: 'ready';
              readonly path: string;
              readonly sha256: string;
              readonly bytes: number;
            }) => {
              assertEditActive(flags);
              if (!replay && (flags.dryRun || action === 'apply')) {
                const head = readHead('', id, db);
                requireRevision(head, flags.expectedRevision);
                if (head.revision !== plan.baseRevision)
                  throw new StaleProjectHeadError(head.revision);
                if (plan.operation.kind === 'media.replaceAsset')
                  verifyMediaReplacementOriginal('', head, plan.operation, source);
                if (isNativeLookOperation(plan.operation))
                  verifyNativeLookAudio('', head, plan.operation, resolveOriginal);
                const preview = compileEdit(
                  head,
                  plan.operation,
                  plan.requestKey,
                  plan.policyDigest,
                  bakes,
                  resolveOriginal,
                );
                verifyAppearanceLutOperation('', preview.visual, plan.operation, resolveOriginal);
                if (flags.dryRun)
                  return {
                    kind: 'validation' as const,
                    value: {
                      kind: 'edit-validation',
                      projectId: id,
                      baseRevision: head.revision,
                      operationDigest: plan.operationDigest,
                      approval: 'required',
                    },
                  };
              }
              let receipt: ProjectHeadReceipt;
              if (colorStore && colorEnvelope) {
                assertEditActive(flags);
                if (action === 'apply') {
                  if (
                    flags.expectedRevision !== undefined &&
                    flags.expectedRevision !== plan.baseRevision
                  )
                    throw new StaleProjectHeadError(readHead('', id, db).revision);
                  receipt = executeSqliteProjectCommand(colorStore, colorEnvelope);
                } else {
                  const applied = readSqliteProjectCommandReceipt(colorStore, colorEnvelope);
                  if (applied === undefined)
                    throw new CommandFailure(
                      'EDIT_PLAN_INVALID',
                      'The original edit has not been applied.',
                    );
                  const undoKey = `${plan.requestKey}:undo`;
                  // The unguarded lookup only discovers the original base. The
                  // normal Undo path below still checks the exact operation and actor.
                  const previousUndo = colorStore.readReceipt(id, undoKey, 'project-command-v1');
                  let undoBase: string;
                  if (previousUndo !== undefined) {
                    if (previousUndo.baseRevision === null)
                      throw new ProjectHeadRequestConflictError();
                    if (
                      flags.expectedRevision !== undefined &&
                      flags.expectedRevision !== previousUndo.baseRevision
                    )
                      throw new StaleProjectHeadError(readHead('', id, db).revision);
                    undoBase = previousUndo.baseRevision;
                  } else {
                    const current = readHead('', id, db);
                    if (
                      flags.expectedRevision !== undefined &&
                      flags.expectedRevision !== current.revision
                    )
                      throw new StaleProjectHeadError(current.revision);
                    const candidate = colorStore.readCommandHistory(id, current.revision, 'undo');
                    if (
                      candidate !== undefined &&
                      !sameTrackColorCommand(candidate.command, colorEnvelope.command)
                    )
                      throw new StaleProjectHeadError(current.revision);
                    if (
                      current.revision !== applied.resultingRevision &&
                      (candidate === undefined ||
                        !colorStore.hasRetainedDesktopSnapshotLineage(
                          id,
                          applied.resultingRevision,
                          current.revision,
                        ))
                    )
                      throw new StaleProjectHeadError(current.revision);
                    undoBase = current.revision;
                  }
                  receipt = undoSqliteProjectCommand(colorStore, {
                    projectId: id,
                    expectedRevision: undoBase,
                    requestId: undoKey,
                    actor: colorEnvelope.actor,
                  });
                }
              } else
                receipt = commitEdit(
                  '',
                  plan,
                  action,
                  flags.expectedRevision,
                  flags.machine,
                  bakes,
                  db,
                  source,
                  resolveOriginal,
                );
              return { kind: 'receipt' as const, value: receipt };
            };
            return replay || action === 'undo'
              ? execute()
              : await withFolderReplacement(folder, plan.operation, execute);
          }
          throw usageFailure('Use edit prepare, or edit apply/undo <plan.json> --apply.');
        }),
      );
      if (!result.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
          result.message,
        );
      if (result.value.kind === 'receipt') {
        if (flags.json) emitJson({ version: 1, kind: 'edit-receipt', receipt: result.value.value });
        else logStep('Saved revision', result.value.value.resultingRevision);
      } else emitJson(result.value.value);
      return 0;
    } finally {
      await folder.close();
    }
  } catch (error) {
    return editFailure(error, flags);
  }
}

export async function handleTrackCreateCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
    const family = args[0];
    const name = args[1]?.trim();
    if (args.length !== 2 || (family !== 'visual' && family !== 'audio') || !name) {
      throw usageFailure(
        'Use track create <visual|audio> <name> --project <catalog-id> [--track <new-track-id>].',
      );
    }
    if (!isTrackName(name)) {
      throw usageFailure('Track name must be 1 to 255 characters without control characters.');
    }
    if (!flags.project && !flags.projectFolder) {
      throw usageFailure(
        'Select a saved project with --project <catalog-id> or --project-folder <dir.joyproj>.',
      );
    }
    const trackId = flags.track?.trim() || `track-${family}-${Date.now().toString(36)}`;
    if (!isSafeIdentifier(trackId)) {
      throw usageFailure(`Invalid --track identifier "${trackId}".`);
    }
    if (flags.composition !== undefined && !isSafeIdentifier(flags.composition)) {
      throw usageFailure(`Invalid --composition identifier "${flags.composition}".`);
    }
    const commitOnDb = (db: DatabaseSync, resolvedProjectId: string) => {
      const head = readHead('', resolvedProjectId, db);
      const store = new SqliteProjectHeadStore({ database: db });
      const compositionId = flags.composition ?? head.bundle.timeline.rootCompositionId;
      const requestKey = `cli-track-create:${trackId}:${Date.now().toString(36)}`;
      const nextBundle = compileMcpEditorOperation(
        head,
        {
          id: 'cli-track-create',
          dependsOn: [],
          kind: 'timeline.addTrack',
          compositionId,
          family,
          name,
          trackId,
        },
        requestKey,
      );
      const operationDigest = createHash('sha256')
        .update(JSON.stringify({ kind: 'timeline.addTrack', compositionId, family, name, trackId }))
        .digest('hex');
      const committed = store.commitWithUndo({
        projectId: resolvedProjectId,
        requestKey,
        expectedRevision: flags.expectedRevision ?? head.revision,
        bundle: nextBundle,
        policyDigest: PREPARED_EDIT_POLICY,
        operationDigest,
      });
      return { compositionId, revision: committed.resultingRevision };
    };
    const folder = await openSelectedFolder(
      folderProfile(flags.sqlitePath).catalogPath,
      flags.project,
      flags.projectFolder,
      'write',
    );
    let resolvedProjectId: string;
    let outcome: { compositionId: string; revision: string };
    if (folder) {
      resolvedProjectId = folder.projectId;
      try {
        const res = await withProjectFolderOperation(folder, folder.projectId, true, async (db) =>
          commitOnDb(db, folder.projectId),
        );
        if (!res.ok) {
          throw new CommandFailure(
            'PROJECT_FOLDER_' + res.code.toUpperCase().replaceAll('-', '_'),
            res.message,
          );
        }
        outcome = res.value;
      } finally {
        await folder.close();
      }
    } else {
      if (!flags.project || !isSafeIdentifier(flags.project)) {
        throw usageFailure('Select a saved project with --project <catalog-id>.');
      }
      resolvedProjectId = flags.project;
      const sqlitePath = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
      // Read-check first without provisioning a new SQLite file on disk.
      readHead(sqlitePath, resolvedProjectId);
      const db = new DatabaseSync(sqlitePath, { timeout: 5000 });
      try {
        outcome = commitOnDb(db, resolvedProjectId);
      } finally {
        db.close();
      }
    }
    if (flags.json) {
      emitJson({
        version: 1,
        kind: 'track-created',
        projectId: resolvedProjectId,
        compositionId: outcome.compositionId,
        trackId,
        family,
        name,
        revision: outcome.revision,
      });
    } else {
      logStep('Created track', `${trackId} (${family}: ${name}) -> rev ${outcome.revision}`);
    }
    return 0;
  } catch (error) {
    return editFailure(error, flags);
  }
}
