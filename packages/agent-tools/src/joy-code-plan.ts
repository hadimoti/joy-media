import { containsForbiddenPattern, deepCheckForbiddenPatterns } from './creative-brief.js';
import {
  PROPERTY_OWNER_KINDS,
  PROPERTY_TIME_DOMAINS,
  type TextFillV1,
  type TextHighlightSpanV1,
  type TextShadowV1,
} from '@joy-media/project-schema';

export const JOY_CODE_PLAN_SCHEMA_VERSION = 1 as const;

export const JOY_CODE_OPERATION_KINDS = [
  'timeline.trimClip',
  'timeline.splitClip',
  'timeline.moveClip',
  'timeline.removeClip',
  'timeline.insertExistingAsset',
  'text.insertTemplate',
  'text.setContent',
  'text.setTemplate',
  'motion.setKeyframe',
  'motion.removeKeyframe',
  'caption.setSegmentText',
  'caption.setSegmentTiming',
  'caption.setTemplate',
  'caption.setBurnIn',
  'transition.addAtJunction',
  'transition.remove',
  'scene.importAndPlace',
  'scene.placeScene',
  'scene.placePreset',
] as const;

export type JoyCodeOperationKind = (typeof JOY_CODE_OPERATION_KINDS)[number];

export const JOY_MCP_ONLY_OPERATION_KINDS = [
  'stock.importAndPlace',
  'text.setStyle',
  'timeline.addTrack',
  'visualObject.remove',
] as const;
export type JoyMcpOnlyOperationKind = (typeof JOY_MCP_ONLY_OPERATION_KINDS)[number];
export const JOY_MCP_OPERATION_KINDS = [
  ...JOY_CODE_OPERATION_KINDS,
  ...JOY_MCP_ONLY_OPERATION_KINDS,
] as const;
export type JoyMcpOperationKind = (typeof JOY_MCP_OPERATION_KINDS)[number];

export const JOY_CODE_PLACEMENT_PRESETS = [
  'center',
  'top',
  'upper',
  'bottom',
  'lower-third',
] as const;

export type JoyCodePlacementPreset = (typeof JOY_CODE_PLACEMENT_PRESETS)[number];

export const JOY_CODE_PLAN_LIMITS = {
  goal: 1_000,
  summary: 4_000,
  operations: 24,
  operationId: 128,
  dependencyCount: 24,
  assumptions: 10,
  blockedBy: 10,
  humanDecisions: 10,
  contextNote: 1_000,
  textContent: 500,
  genericId: 160,
  planId: 160,
  catalogVersion: 100,
  transitionMinUs: 100_000,
  transitionMaxUs: 1_500_000,
  titleMinDurationUs: 500_000,
  titleMaxDurationUs: 10_000_000,
} as const;

export interface JoyCodePlanValidationError {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

export type JoyCodePlanValidationResult<T> =
  | {
      readonly valid: true;
      readonly value: T;
      readonly errors: readonly [];
    }
  | {
      readonly valid: false;
      readonly errors: readonly JoyCodePlanValidationError[];
    };

export interface JoyCodeValidationOptions {
  readonly textTemplateIds: readonly string[];
  readonly captionTemplateIds: readonly string[];
  readonly transitionIds: readonly string[];
  /**
   * Optional model-facing capability subset. The canonical operation allowlist
   * remains the default so server-owned proposal validation stays backwards
   * compatible while runtimes can reject operations they did not advertise.
   */
  readonly allowedOperationKinds?: readonly JoyCodeOperationKind[];
  readonly allowedModelIds?: readonly string[];
  readonly consentVersion?: string;
}

interface JoyCodeOperationBase {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: JoyCodeOperationKind;
}

export interface JoyCodeVisualObjectOutputRefV1 {
  readonly kind: 'visual-object';
  /** Model-local name for the output; the runtime resolves it to a durable ID. */
  readonly ref: string;
}

export interface JoyCodeVisualObjectBindingRefV1 {
  readonly kind: 'visual-object';
  readonly ref: string;
}

export interface JoyCodeTrimClipOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'timeline.trimClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly newStartUs: number;
  readonly newEndUs: number;
}

export interface JoyCodeSplitClipOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'timeline.splitClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly atUs: number;
}

export interface JoyCodeMoveClipOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'timeline.moveClip';
  readonly compositionId: string;
  readonly sourceTrackId: string;
  readonly targetTrackId: string;
  readonly clipId: string;
  readonly newStartUs: number;
}

export interface JoyCodeRemoveClipOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'timeline.removeClip';
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
}

export interface JoyCodeInsertExistingAssetOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'timeline.insertExistingAsset';
  readonly compositionId: string;
  readonly targetTrackId: string;
  readonly assetId: string;
  readonly startUs: number;
  readonly durationUs: number;
}

export interface JoyCodeInsertTemplateOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'text.insertTemplate';
  readonly templateId: string;
  readonly content: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly placementPreset: JoyCodePlacementPreset;
  readonly outputRef?: JoyCodeVisualObjectOutputRefV1;
  readonly fontFamily?: string;
  readonly fontWeight?: number;
  readonly fontSizePx?: number;
  readonly italic?: boolean;
  readonly color?: string;
  readonly fill?: TextFillV1;
  readonly maxWidthPx?: number;
  readonly shadow?: TextShadowV1;
  readonly textShadow?: TextShadowV1;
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

export interface JoyCodeSetTextContentOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'text.setContent';
  readonly objectId: string;
  readonly content: string;
}

export interface JoyCodeSetTextTemplateOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'text.setTemplate';
  readonly objectId: string;
  readonly templateId: string;
}

export interface JoyCodeSetKeyframeOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'motion.setKeyframe';
  readonly binding: {
    readonly ownerKind: string;
    readonly ownerId?: string;
    readonly ownerRef?: JoyCodeVisualObjectBindingRefV1;
    readonly propertyId: string;
    readonly timeDomain: string;
  };
  readonly key: {
    readonly kind: 'scalar' | 'angle' | 'hue';
    readonly timeUs: number;
    readonly value: number;
    readonly interpolation: 'hold' | 'linear' | 'eased' | 'bezier';
    readonly bezier?: {
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
    };
  };
}

export interface JoyCodeRemoveKeyframeOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'motion.removeKeyframe';
  readonly binding: {
    readonly ownerKind: string;
    readonly ownerId?: string;
    readonly ownerRef?: JoyCodeVisualObjectBindingRefV1;
    readonly propertyId: string;
    readonly timeDomain: string;
  };
  readonly timeUs: number;
}

export interface JoyCodeSetCaptionTextOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'caption.setSegmentText';
  readonly captionClipId: string;
  readonly segmentId: string;
  readonly text: string;
}

export interface JoyCodeSetCaptionTimingOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'caption.setSegmentTiming';
  readonly captionClipId: string;
  readonly segmentId: string;
  readonly startUs: number;
  readonly endUs: number;
}

export interface JoyCodeSetCaptionTemplateOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'caption.setTemplate';
  readonly captionClipId: string;
  readonly templateId: string;
}

export interface JoyCodeSetCaptionBurnInOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'caption.setBurnIn';
  readonly enabled: boolean;
}

export interface JoyCodeAddTransitionOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'transition.addAtJunction';
  readonly outgoingClipId: string;
  readonly incomingClipId: string;
  readonly transitionId: string;
  readonly durationUs: number;
}

export interface JoyCodeRemoveTransitionOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'transition.remove';
  readonly transitionId: string;
}

export type JoyCodeSceneCameraSpecV1 =
  | 'fit'
  | 'imported'
  | 'full-body-three-quarter'
  | 'medium-reaction'
  | {
      readonly position: readonly [number, number, number];
      readonly target: readonly [number, number, number];
      readonly fovDeg?: number;
    };

export type JoyCodeSceneLightingSpecV1 = 'three-point' | 'imported' | 'none';

export type JoyCodeScenePresetIdV1 =
  | 'default-cube'
  | 'studio-pedestal'
  | 'product-stage'
  | 'wayfinder-beacon'
  | 'miniature-stage-set'
  | 'proportioned-human'
  | 'stylized-character';

export interface JoyCodeSceneTakeSpecV1 {
  readonly animationId: string;
  readonly loopDurationUs?: number;
}

export interface JoyCodeSceneImportAndPlaceOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'scene.importAndPlace';
  readonly glbPath?: string;
  readonly scultaSource?: string;
  readonly scultaInlineSource?: string;
  readonly presetFallback?: JoyCodeScenePresetIdV1;
  readonly expectedSha256?: string;
  readonly sceneId?: string;
  readonly html?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly sceneDir?: string;
  readonly htmlPath?: string;
  readonly filePath?: string;
  readonly path?: string;
  readonly title?: string;
  readonly entryPath?: string;
  readonly transparentBackground?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly trackId?: string;
  readonly compositionId?: string;
  readonly targetTrack: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs?: number;
  readonly camera?: JoyCodeSceneCameraSpecV1;
  readonly lighting?: JoyCodeSceneLightingSpecV1;
  readonly take?: JoyCodeSceneTakeSpecV1;
  readonly playbackMode?: 'clamp' | 'hold' | 'loop';
  readonly loopDurationUs?: number;
  readonly clipId?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
}

export interface JoyCodeScenePlaceExistingOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'scene.placeScene';
  readonly sceneId: string;
  readonly compositionId?: string;
  readonly targetTrack: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs?: number;
  readonly camera?: JoyCodeSceneCameraSpecV1;
  readonly lighting?: JoyCodeSceneLightingSpecV1;
  readonly activeCameraNodeId?: string;
  readonly take?: JoyCodeSceneTakeSpecV1;
  readonly playbackMode?: 'clamp' | 'hold' | 'loop';
  readonly loopDurationUs?: number;
  readonly clipId?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
}

export interface JoyCodeScenePlacePresetOperationV1 extends JoyCodeOperationBase {
  readonly kind: 'scene.placePreset';
  readonly presetId: JoyCodeScenePresetIdV1;
  readonly sceneId?: string;
  readonly compositionId?: string;
  readonly targetTrack: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs?: number;
  readonly camera?: JoyCodeSceneCameraSpecV1;
  readonly lighting?: JoyCodeSceneLightingSpecV1;
  readonly take?: JoyCodeSceneTakeSpecV1;
  readonly playbackMode?: 'clamp' | 'hold' | 'loop';
  readonly loopDurationUs?: number;
  readonly clipId?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
}

export interface JoyCodeAddMarkerOperationV1 {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: 'marker.add';
  readonly timeUs: number;
  readonly label: string;
  readonly color?: string;
  readonly markerKind?: 'marker' | 'chapter';
}

export interface JoyCodeRemoveMarkerOperationV1 {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: 'marker.remove';
  readonly markerId: string;
}

export interface JoyCodeInsertTitleCardOperationV1 {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: 'title.insertCard';
  readonly text: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly backgroundColor: string;
  readonly textColor: string;
  readonly fontSizePx?: number;
  readonly placementPreset?: JoyCodePlacementPreset;
}

export type JoyCodeRemoteExtendedOperationV1 =
  JoyCodeAddMarkerOperationV1 | JoyCodeRemoveMarkerOperationV1 | JoyCodeInsertTitleCardOperationV1;

export interface JoyStockImportAndPlaceOperationV1 {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: 'stock.importAndPlace';
  readonly stockId: string;
  readonly trackId?: string;
  readonly startUs?: number;
  readonly durationUs?: number;
}

export interface JoyMcpSetTextStyleOperationV1 {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: 'text.setStyle';
  readonly objectId: string;
  readonly fontFamily?: string;
  readonly fontWeight?: number;
  readonly fontSizePx?: number;
  readonly italic?: boolean;
  readonly color?: string;
  readonly fill?: TextFillV1;
  readonly maxWidthPx?: number;
  readonly shadow?: TextShadowV1;
  readonly textShadow?: TextShadowV1;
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

export interface JoyMcpAddTrackOperationV1 {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: 'timeline.addTrack';
  readonly family: 'visual' | 'audio';
  readonly name?: string;
  readonly trackId?: string;
  readonly compositionId?: string;
}

export interface JoyMcpRemoveVisualObjectOperationV1 {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: 'visualObject.remove';
  readonly objectId: string;
}

export type JoyCodePlanOperationV1 =
  | JoyCodeTrimClipOperationV1
  | JoyCodeSplitClipOperationV1
  | JoyCodeMoveClipOperationV1
  | JoyCodeRemoveClipOperationV1
  | JoyCodeInsertExistingAssetOperationV1
  | JoyCodeInsertTemplateOperationV1
  | JoyCodeSetTextContentOperationV1
  | JoyCodeSetTextTemplateOperationV1
  | JoyCodeSetKeyframeOperationV1
  | JoyCodeRemoveKeyframeOperationV1
  | JoyCodeSetCaptionTextOperationV1
  | JoyCodeSetCaptionTimingOperationV1
  | JoyCodeSetCaptionTemplateOperationV1
  | JoyCodeSetCaptionBurnInOperationV1
  | JoyCodeAddTransitionOperationV1
  | JoyCodeRemoveTransitionOperationV1
  | JoyCodeSceneImportAndPlaceOperationV1
  | JoyCodeScenePlaceExistingOperationV1
  | JoyCodeScenePlacePresetOperationV1;

export type JoyCodeCompoundOperationV1 = JoyCodePlanOperationV1 | JoyCodeRemoteExtendedOperationV1;

export type JoyMcpOperation =
  | JoyCodePlanOperationV1
  | JoyStockImportAndPlaceOperationV1
  | JoyMcpSetTextStyleOperationV1
  | JoyMcpAddTrackOperationV1
  | JoyMcpRemoveVisualObjectOperationV1;

export interface JoyCodeModelPlanV1 {
  readonly schemaVersion: typeof JOY_CODE_PLAN_SCHEMA_VERSION;
  readonly goal: string;
  readonly summary: string;
  readonly operations: readonly JoyCodePlanOperationV1[];
  readonly assumptions: readonly string[];
  readonly blockedBy: readonly string[];
  readonly requiresHumanDecision: readonly string[];
}

export interface JoyCodePlanProvenanceV1 {
  readonly actor: 'joy-code-server' | 'joy-code-client';
  readonly adapterName: string;
  readonly modelId: string;
}

export interface JoyCodePlanProposalV1 extends JoyCodeModelPlanV1 {
  readonly planId: string;
  readonly projectId: string;
  readonly snapshotRevisionId: string;
  readonly createdAt: string;
  readonly consentVersion: string;
  readonly catalogVersion: string;
  readonly provenance: JoyCodePlanProvenanceV1;
}

type RecordValue = Record<string, unknown>;

const MODEL_KEYS = [
  'schemaVersion',
  'goal',
  'summary',
  'operations',
  'assumptions',
  'blockedBy',
  'requiresHumanDecision',
] as const;

const PROPOSAL_KEYS = [
  ...MODEL_KEYS,
  'planId',
  'projectId',
  'snapshotRevisionId',
  'createdAt',
  'consentVersion',
  'catalogVersion',
  'provenance',
] as const;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function error(
  errors: JoyCodePlanValidationError[],
  code: string,
  message: string,
  path?: string,
): void {
  errors.push({ code, message, ...(path === undefined ? {} : { path }) });
}

function checkKnownKeys(
  value: RecordValue,
  keys: readonly string[],
  errors: JoyCodePlanValidationError[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key))
      error(errors, 'unknown-field', 'Unknown field is not allowed', path + '.' + key);
  }
}

function readNonEmptyString(
  value: RecordValue,
  key: string,
  errors: JoyCodePlanValidationError[],
  path: string,
  maxLength: number,
  tooLongCode = 'string-too-long',
): string | undefined {
  const candidate = value[key];
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    error(errors, 'missing-string', 'Expected a non-empty string', path + '.' + key);
    return undefined;
  }
  if (candidate.length > maxLength) {
    error(errors, tooLongCode, 'String exceeds the bounded length', path + '.' + key);
    return undefined;
  }
  return candidate;
}

function readId(
  value: RecordValue,
  key: string,
  errors: JoyCodePlanValidationError[],
  path: string,
  maxLength: number = JOY_CODE_PLAN_LIMITS.genericId,
): string | undefined {
  const candidate = readNonEmptyString(value, key, errors, path, maxLength);
  if (candidate !== undefined && !/^[A-Za-z0-9._:-]+$/.test(candidate)) {
    error(errors, 'invalid-id', 'ID contains unsupported characters', path + '.' + key);
    return undefined;
  }
  return candidate;
}

function readNonNegativeInteger(
  value: RecordValue,
  key: string,
  errors: JoyCodePlanValidationError[],
  path: string,
): number | undefined {
  const candidate = value[key];
  if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < 0) {
    error(errors, 'invalid-range', 'Expected a non-negative integer', path + '.' + key);
    return undefined;
  }
  return candidate;
}

function readPositiveInteger(
  value: RecordValue,
  key: string,
  errors: JoyCodePlanValidationError[],
  path: string,
): number | undefined {
  const candidate = readNonNegativeInteger(value, key, errors, path);
  if (candidate !== undefined && candidate <= 0) {
    error(errors, 'invalid-range', 'Expected a positive integer', path + '.' + key);
    return undefined;
  }
  return candidate;
}

function readDependencies(
  value: RecordValue,
  errors: JoyCodePlanValidationError[],
  path: string,
): readonly string[] | undefined {
  const candidate = value.dependsOn;
  if (!Array.isArray(candidate)) {
    error(errors, 'invalid-dependencies', 'dependsOn must be an array', path + '.dependsOn');
    return undefined;
  }
  if (candidate.length > JOY_CODE_PLAN_LIMITS.dependencyCount) {
    error(errors, 'too-many-dependencies', 'Too many dependencies', path + '.dependsOn');
  }
  const dependencies: string[] = [];
  for (let index = 0; index < candidate.length; index += 1) {
    const dependency = candidate[index];
    if (typeof dependency !== 'string' || dependency.trim() === '') {
      error(
        errors,
        'invalid-dependency',
        'Dependency must be a non-empty string',
        path + '.dependsOn[' + index + ']',
      );
    } else {
      dependencies.push(dependency);
    }
  }
  return dependencies;
}

function checkForbiddenData(value: unknown, errors: JoyCodePlanValidationError[]): void {
  if (deepCheckForbiddenPatterns(value).length > 0) {
    error(errors, 'forbidden-data', 'Plan contains forbidden path, URL, or secret-shaped data');
  }
}

function readCatalogId(
  value: RecordValue,
  key: string,
  allowed: readonly string[],
  code: 'unknown-template' | 'unknown-transition',
  errors: JoyCodePlanValidationError[],
  path: string,
): string | undefined {
  const candidate = readNonEmptyString(value, key, errors, path, JOY_CODE_PLAN_LIMITS.genericId);
  if (candidate !== undefined && !allowed.includes(candidate)) {
    error(errors, code, 'Identifier is not present in the code-owned catalog', path + '.' + key);
    return undefined;
  }
  return candidate;
}

function readVisualObjectRef(
  value: unknown,
  path: string,
  errors: JoyCodePlanValidationError[],
): JoyCodeVisualObjectOutputRefV1 | undefined {
  if (!isRecord(value)) {
    error(errors, 'invalid-output-ref', 'outputRef must be an object', path);
    return undefined;
  }
  checkKnownKeys(value, ['kind', 'ref'], errors, path);
  if (value.kind !== 'visual-object')
    error(errors, 'invalid-output-ref', 'outputRef.kind must be visual-object', path + '.kind');
  const ref = readNonEmptyString(value, 'ref', errors, path, JOY_CODE_PLAN_LIMITS.operationId);
  return value.kind === 'visual-object' && ref !== undefined
    ? { kind: value.kind, ref }
    : undefined;
}

function readVisualObjectBinding(
  value: unknown,
  path: string,
  errors: JoyCodePlanValidationError[],
): { readonly ownerId?: string; readonly ownerRef?: JoyCodeVisualObjectBindingRefV1 } | undefined {
  if (!isRecord(value)) {
    error(errors, 'invalid-binding', 'binding must be an object', path);
    return undefined;
  }
  checkKnownKeys(
    value,
    ['ownerKind', 'ownerId', 'ownerRef', 'propertyId', 'timeDomain'],
    errors,
    path,
  );
  const ownerId = value.ownerId;
  const ownerRef = value.ownerRef;
  if (typeof ownerId === 'string' && ownerRef !== undefined) {
    error(errors, 'invalid-binding', 'binding must use ownerId or ownerRef, not both', path);
    return undefined;
  }
  if (typeof ownerId !== 'string' && ownerRef === undefined) {
    error(errors, 'invalid-binding', 'binding requires ownerId or ownerRef', path);
    return undefined;
  }
  if (ownerId !== undefined) {
    const parsedOwnerId = readNonEmptyString(value, 'ownerId', errors, path, 160);
    return parsedOwnerId === undefined ? undefined : { ownerId: parsedOwnerId };
  }
  const parsedRef = readVisualObjectRef(ownerRef, path + '.ownerRef', errors);
  return parsedRef === undefined ? undefined : { ownerRef: parsedRef };
}

function parseOperation(
  value: unknown,
  index: number,
  options: JoyCodeValidationOptions,
  errors: JoyCodePlanValidationError[],
): JoyCodePlanOperationV1 | undefined {
  const path = 'operations[' + index + ']';
  if (!isRecord(value)) {
    error(errors, 'invalid-operation', 'Operation must be an object', path);
    return undefined;
  }

  const id = readId(value, 'id', errors, path, JOY_CODE_PLAN_LIMITS.operationId);
  const dependsOn = readDependencies(value, errors, path);
  const kind = value.kind;
  if (
    typeof kind !== 'string' ||
    !JOY_CODE_OPERATION_KINDS.includes(kind as JoyCodeOperationKind)
  ) {
    error(errors, 'invalid-operation-kind', 'Operation kind is not allowlisted', path + '.kind');
    return undefined;
  }
  const allowedOperationKinds = options.allowedOperationKinds ?? JOY_CODE_OPERATION_KINDS;
  if (!allowedOperationKinds.includes(kind as JoyCodeOperationKind)) {
    error(
      errors,
      'operation-not-model-visible',
      'Operation kind was not advertised to the model for this request',
      path + '.kind',
    );
    return undefined;
  }
  if (id === undefined || dependsOn === undefined) return undefined;

  const base = { id, dependsOn, kind };

  if (kind === 'timeline.trimClip') {
    checkKnownKeys(
      value,
      ['id', 'dependsOn', 'kind', 'compositionId', 'trackId', 'clipId', 'newStartUs', 'newEndUs'],
      errors,
      path,
    );
    const compositionId = readId(value, 'compositionId', errors, path);
    const trackId = readId(value, 'trackId', errors, path);
    const clipId = readId(value, 'clipId', errors, path);
    const newStartUs = readNonNegativeInteger(value, 'newStartUs', errors, path);
    const newEndUs = readPositiveInteger(value, 'newEndUs', errors, path);
    if (newStartUs !== undefined && newEndUs !== undefined && newEndUs <= newStartUs) {
      error(errors, 'invalid-range', 'End must be greater than start', path);
    }
    if (
      compositionId === undefined ||
      trackId === undefined ||
      clipId === undefined ||
      newStartUs === undefined ||
      newEndUs === undefined
    )
      return undefined;
    return { ...base, kind, compositionId, trackId, clipId, newStartUs, newEndUs };
  }

  if (kind === 'timeline.splitClip') {
    checkKnownKeys(
      value,
      ['id', 'dependsOn', 'kind', 'compositionId', 'trackId', 'clipId', 'atUs'],
      errors,
      path,
    );
    const compositionId = readId(value, 'compositionId', errors, path);
    const trackId = readId(value, 'trackId', errors, path);
    const clipId = readId(value, 'clipId', errors, path);
    const atUs = readPositiveInteger(value, 'atUs', errors, path);
    if (
      compositionId === undefined ||
      trackId === undefined ||
      clipId === undefined ||
      atUs === undefined
    )
      return undefined;
    return { ...base, kind, compositionId, trackId, clipId, atUs };
  }

  if (kind === 'timeline.moveClip') {
    checkKnownKeys(
      value,
      [
        'id',
        'dependsOn',
        'kind',
        'compositionId',
        'sourceTrackId',
        'targetTrackId',
        'clipId',
        'newStartUs',
      ],
      errors,
      path,
    );
    const compositionId = readId(value, 'compositionId', errors, path);
    const clipId = readId(value, 'clipId', errors, path);
    const sourceTrackId = readId(value, 'sourceTrackId', errors, path);
    const targetTrackId = readId(value, 'targetTrackId', errors, path);
    const newStartUs = readNonNegativeInteger(value, 'newStartUs', errors, path);
    if (
      compositionId === undefined ||
      sourceTrackId === undefined ||
      targetTrackId === undefined ||
      clipId === undefined ||
      newStartUs === undefined
    )
      return undefined;
    return { ...base, kind, compositionId, sourceTrackId, targetTrackId, clipId, newStartUs };
  }

  if (kind === 'timeline.removeClip') {
    checkKnownKeys(
      value,
      ['id', 'dependsOn', 'kind', 'compositionId', 'trackId', 'clipId'],
      errors,
      path,
    );
    const compositionId = readId(value, 'compositionId', errors, path);
    const trackId = readId(value, 'trackId', errors, path);
    const clipId = readId(value, 'clipId', errors, path);
    if (compositionId === undefined || trackId === undefined || clipId === undefined)
      return undefined;
    return { ...base, kind, compositionId, trackId, clipId };
  }

  if (kind === 'timeline.insertExistingAsset') {
    checkKnownKeys(
      value,
      [
        'id',
        'dependsOn',
        'kind',
        'compositionId',
        'targetTrackId',
        'assetId',
        'startUs',
        'durationUs',
      ],
      errors,
      path,
    );
    const compositionId = readId(value, 'compositionId', errors, path);
    const targetTrackId = readId(value, 'targetTrackId', errors, path);
    const assetId = readId(value, 'assetId', errors, path);
    const startUs = readNonNegativeInteger(value, 'startUs', errors, path);
    const durationUs = readPositiveInteger(value, 'durationUs', errors, path);
    if (
      compositionId === undefined ||
      targetTrackId === undefined ||
      assetId === undefined ||
      startUs === undefined ||
      durationUs === undefined
    )
      return undefined;
    return { ...base, kind, compositionId, targetTrackId, assetId, startUs, durationUs };
  }

  if (kind === 'text.insertTemplate') {
    checkKnownKeys(
      value,
      [
        'id',
        'dependsOn',
        'kind',
        'templateId',
        'content',
        'startUs',
        'durationUs',
        'placementPreset',
        'outputRef',
        'fontFamily',
        'fontWeight',
        'fontSizePx',
        'italic',
        'color',
        'fill',
        'maxWidthPx',
        'shadow',
        'textShadow',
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
        'anchorY',
      ],
      errors,
      path,
    );
    const templateId = readCatalogId(
      value,
      'templateId',
      options.textTemplateIds,
      'unknown-template',
      errors,
      path,
    );
    const content = readNonEmptyString(
      value,
      'content',
      errors,
      path,
      JOY_CODE_PLAN_LIMITS.textContent,
      'text-too-long',
    );
    const startUs = readNonNegativeInteger(value, 'startUs', errors, path);
    const durationUs = readPositiveInteger(value, 'durationUs', errors, path);
    const placementPreset = value.placementPreset;
    const outputRef =
      value.outputRef === undefined
        ? undefined
        : readVisualObjectRef(value.outputRef, path + '.outputRef', errors);
    if (!JOY_CODE_PLACEMENT_PRESETS.includes(placementPreset as JoyCodePlacementPreset)) {
      error(errors, 'invalid-placement', 'Placement is not allowlisted', path + '.placementPreset');
    }
    if (
      startUs !== undefined &&
      durationUs !== undefined &&
      (durationUs < JOY_CODE_PLAN_LIMITS.titleMinDurationUs ||
        durationUs > JOY_CODE_PLAN_LIMITS.titleMaxDurationUs)
    ) {
      error(
        errors,
        'invalid-range',
        'Title duration is outside the safe range',
        path + '.durationUs',
      );
    }
    const xPx = value.xPx;
    if (
      xPx !== undefined &&
      (typeof xPx !== 'number' || !Number.isFinite(xPx) || Math.abs(xPx) > 100_000)
    ) {
      error(
        errors,
        'invalid-placement',
        'xPx must be a finite number within [-100000, 100000]',
        path + '.xPx',
      );
    }
    const yPx = value.yPx;
    if (
      yPx !== undefined &&
      (typeof yPx !== 'number' || !Number.isFinite(yPx) || Math.abs(yPx) > 100_000)
    ) {
      error(
        errors,
        'invalid-placement',
        'yPx must be a finite number within [-100000, 100000]',
        path + '.yPx',
      );
    }
    if (
      templateId === undefined ||
      content === undefined ||
      startUs === undefined ||
      durationUs === undefined ||
      !JOY_CODE_PLACEMENT_PRESETS.includes(placementPreset as JoyCodePlacementPreset) ||
      (xPx !== undefined &&
        (typeof xPx !== 'number' || !Number.isFinite(xPx) || Math.abs(xPx) > 100_000)) ||
      (yPx !== undefined &&
        (typeof yPx !== 'number' || !Number.isFinite(yPx) || Math.abs(yPx) > 100_000))
    )
      return undefined;
    return {
      ...base,
      kind,
      templateId,
      content,
      startUs,
      durationUs,
      placementPreset: placementPreset as JoyCodePlacementPreset,
      ...(outputRef === undefined ? {} : { outputRef }),
      ...(xPx === undefined ? {} : { xPx }),
      ...(yPx === undefined ? {} : { yPx }),
    };
  }

  if (kind === 'text.setContent') {
    checkKnownKeys(value, ['id', 'dependsOn', 'kind', 'objectId', 'content'], errors, path);
    const objectId = readId(value, 'objectId', errors, path);
    const content = readNonEmptyString(
      value,
      'content',
      errors,
      path,
      JOY_CODE_PLAN_LIMITS.textContent,
      'text-too-long',
    );
    if (objectId === undefined || content === undefined) return undefined;
    return { ...base, kind, objectId, content };
  }

  if (kind === 'text.setTemplate') {
    checkKnownKeys(value, ['id', 'dependsOn', 'kind', 'objectId', 'templateId'], errors, path);
    const objectId = readId(value, 'objectId', errors, path);
    const templateId = readCatalogId(
      value,
      'templateId',
      options.textTemplateIds,
      'unknown-template',
      errors,
      path,
    );
    if (objectId === undefined || templateId === undefined) return undefined;
    return { ...base, kind, objectId, templateId };
  }

  if (kind === 'motion.setKeyframe') {
    checkKnownKeys(value, ['id', 'dependsOn', 'kind', 'binding', 'key'], errors, path);
    const bindingValue = value.binding;
    const keyValue = value.key;
    if (!isRecord(bindingValue)) {
      error(errors, 'invalid-binding', 'binding must be an object', path + '.binding');
      return undefined;
    }
    const ownerKind = bindingValue.ownerKind;
    const ownerBinding = readVisualObjectBinding(bindingValue, path + '.binding', errors);
    const propertyId = readNonEmptyString(
      bindingValue,
      'propertyId',
      errors,
      path + '.binding',
      160,
    );
    const timeDomain = bindingValue.timeDomain;
    if (!PROPERTY_OWNER_KINDS.includes(ownerKind as (typeof PROPERTY_OWNER_KINDS)[number]))
      error(
        errors,
        'invalid-binding-owner',
        'ownerKind is not supported',
        path + '.binding.ownerKind',
      );
    if (!PROPERTY_TIME_DOMAINS.includes(timeDomain as (typeof PROPERTY_TIME_DOMAINS)[number]))
      error(
        errors,
        'invalid-binding-domain',
        'timeDomain is not supported',
        path + '.binding.timeDomain',
      );
    if (!isRecord(keyValue)) {
      error(errors, 'invalid-keyframe', 'key must be an object', path + '.key');
      return undefined;
    }
    const keyKind = keyValue.kind;
    if (keyKind !== 'scalar' && keyKind !== 'angle' && keyKind !== 'hue')
      error(
        errors,
        'invalid-keyframe-kind',
        'key.kind must be scalar, angle, or hue',
        path + '.key.kind',
      );
    const timeUs = readNonNegativeInteger(keyValue, 'timeUs', errors, path + '.key');
    const keyValueNumber = keyValue.value;
    if (typeof keyValueNumber !== 'number' || !Number.isFinite(keyValueNumber))
      error(errors, 'invalid-keyframe-value', 'key.value must be finite', path + '.key.value');
    const interpolation = keyValue.interpolation;
    if (
      interpolation !== 'hold' &&
      interpolation !== 'linear' &&
      interpolation !== 'eased' &&
      interpolation !== 'bezier'
    )
      error(
        errors,
        'invalid-interpolation',
        'interpolation is not supported',
        path + '.key.interpolation',
      );
    let bezier:
      | { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }
      | undefined;
    if (keyValue.bezier !== undefined) {
      if (!isRecord(keyValue.bezier)) {
        error(errors, 'invalid-bezier', 'bezier must be an object', path + '.key.bezier');
      } else {
        const values = [
          keyValue.bezier.x1,
          keyValue.bezier.y1,
          keyValue.bezier.x2,
          keyValue.bezier.y2,
        ];
        if (
          !values.every((candidate) => typeof candidate === 'number' && Number.isFinite(candidate))
        )
          error(
            errors,
            'invalid-bezier',
            'bezier handles must be finite numbers',
            path + '.key.bezier',
          );
        else
          bezier = {
            x1: values[0] as number,
            y1: values[1] as number,
            x2: values[2] as number,
            y2: values[3] as number,
          };
      }
    }
    if (
      ownerBinding === undefined ||
      propertyId === undefined ||
      typeof ownerKind !== 'string' ||
      typeof timeDomain !== 'string' ||
      timeUs === undefined ||
      typeof keyValueNumber !== 'number' ||
      !Number.isFinite(keyValueNumber) ||
      (keyKind !== 'scalar' && keyKind !== 'angle' && keyKind !== 'hue') ||
      (interpolation !== 'hold' &&
        interpolation !== 'linear' &&
        interpolation !== 'eased' &&
        interpolation !== 'bezier')
    )
      return undefined;
    return {
      ...base,
      kind,
      binding: { ownerKind, ...ownerBinding, propertyId, timeDomain },
      key: {
        kind: keyKind,
        timeUs,
        value: keyValueNumber,
        interpolation,
        ...(bezier === undefined ? {} : { bezier }),
      },
    };
  }

  if (kind === 'motion.removeKeyframe') {
    checkKnownKeys(value, ['id', 'dependsOn', 'kind', 'binding', 'timeUs'], errors, path);
    const bindingValue = value.binding;
    if (!isRecord(bindingValue)) {
      error(errors, 'invalid-binding', 'binding must be an object', path + '.binding');
      return undefined;
    }
    const ownerKind = bindingValue.ownerKind;
    const ownerBinding = readVisualObjectBinding(bindingValue, path + '.binding', errors);
    const propertyId = readNonEmptyString(
      bindingValue,
      'propertyId',
      errors,
      path + '.binding',
      160,
    );
    const timeDomain = bindingValue.timeDomain;
    if (!PROPERTY_OWNER_KINDS.includes(ownerKind as (typeof PROPERTY_OWNER_KINDS)[number]))
      error(
        errors,
        'invalid-binding-owner',
        'ownerKind is not supported',
        path + '.binding.ownerKind',
      );
    if (!PROPERTY_TIME_DOMAINS.includes(timeDomain as (typeof PROPERTY_TIME_DOMAINS)[number]))
      error(
        errors,
        'invalid-binding-domain',
        'timeDomain is not supported',
        path + '.binding.timeDomain',
      );
    const timeUs = readNonNegativeInteger(value, 'timeUs', errors, path);
    if (
      ownerBinding === undefined ||
      propertyId === undefined ||
      typeof ownerKind !== 'string' ||
      typeof timeDomain !== 'string' ||
      timeUs === undefined
    )
      return undefined;
    return {
      ...base,
      kind,
      binding: { ownerKind, ...ownerBinding, propertyId, timeDomain },
      timeUs,
    };
  }

  if (kind === 'caption.setSegmentText') {
    checkKnownKeys(
      value,
      ['id', 'dependsOn', 'kind', 'captionClipId', 'segmentId', 'text'],
      errors,
      path,
    );
    const captionClipId = readId(value, 'captionClipId', errors, path);
    const segmentId = readId(value, 'segmentId', errors, path);
    const text = readNonEmptyString(
      value,
      'text',
      errors,
      path,
      JOY_CODE_PLAN_LIMITS.textContent,
      'text-too-long',
    );
    if (captionClipId === undefined || segmentId === undefined || text === undefined)
      return undefined;
    return { ...base, kind, captionClipId, segmentId, text };
  }

  if (kind === 'caption.setSegmentTiming') {
    checkKnownKeys(
      value,
      ['id', 'dependsOn', 'kind', 'captionClipId', 'segmentId', 'startUs', 'endUs'],
      errors,
      path,
    );
    const captionClipId = readId(value, 'captionClipId', errors, path);
    const segmentId = readId(value, 'segmentId', errors, path);
    const startUs = readNonNegativeInteger(value, 'startUs', errors, path);
    const endUs = readPositiveInteger(value, 'endUs', errors, path);
    if (startUs !== undefined && endUs !== undefined && endUs <= startUs)
      error(errors, 'invalid-range', 'End must be greater than start', path);
    if (
      captionClipId === undefined ||
      segmentId === undefined ||
      startUs === undefined ||
      endUs === undefined
    )
      return undefined;
    return { ...base, kind, captionClipId, segmentId, startUs, endUs };
  }

  if (kind === 'caption.setTemplate') {
    checkKnownKeys(value, ['id', 'dependsOn', 'kind', 'captionClipId', 'templateId'], errors, path);
    const captionClipId = readId(value, 'captionClipId', errors, path);
    const templateId = readCatalogId(
      value,
      'templateId',
      options.captionTemplateIds,
      'unknown-template',
      errors,
      path,
    );
    if (captionClipId === undefined || templateId === undefined) return undefined;
    return { ...base, kind, captionClipId, templateId };
  }

  if (kind === 'caption.setBurnIn') {
    checkKnownKeys(value, ['id', 'dependsOn', 'kind', 'enabled'], errors, path);
    if (typeof value.enabled !== 'boolean')
      error(errors, 'invalid-burn-in', 'enabled must be boolean', path + '.enabled');
    if (typeof value.enabled !== 'boolean') return undefined;
    return { ...base, kind, enabled: value.enabled };
  }

  if (kind === 'transition.addAtJunction') {
    checkKnownKeys(
      value,
      ['id', 'dependsOn', 'kind', 'outgoingClipId', 'incomingClipId', 'transitionId', 'durationUs'],
      errors,
      path,
    );
    const outgoingClipId = readId(value, 'outgoingClipId', errors, path);
    const incomingClipId = readId(value, 'incomingClipId', errors, path);
    const transitionId = readCatalogId(
      value,
      'transitionId',
      options.transitionIds,
      'unknown-transition',
      errors,
      path,
    );
    const durationUs = readPositiveInteger(value, 'durationUs', errors, path);
    if (
      durationUs !== undefined &&
      (durationUs < JOY_CODE_PLAN_LIMITS.transitionMinUs ||
        durationUs > JOY_CODE_PLAN_LIMITS.transitionMaxUs)
    ) {
      error(
        errors,
        'invalid-range',
        'Transition duration is outside the safe range',
        path + '.durationUs',
      );
    }
    if (
      outgoingClipId === undefined ||
      incomingClipId === undefined ||
      transitionId === undefined ||
      durationUs === undefined
    )
      return undefined;
    return { ...base, kind, outgoingClipId, incomingClipId, transitionId, durationUs };
  }

  if (kind === 'transition.remove') {
    checkKnownKeys(value, ['id', 'dependsOn', 'kind', 'transitionId'], errors, path);
    const transitionId = readId(value, 'transitionId', errors, path);
    if (transitionId === undefined) return undefined;
    return { ...base, kind: 'transition.remove', transitionId };
  }

  if (
    kind === 'scene.importAndPlace' ||
    kind === 'scene.placeScene' ||
    kind === 'scene.placePreset'
  ) {
    return parseScenePlacementOperation(kind, value, base, errors, path);
  }
  return undefined;
}

function readSceneCameraSpec(
  raw: unknown,
  errors: JoyCodePlanValidationError[],
  path: string,
): JoyCodeSceneCameraSpecV1 | undefined {
  if (raw === undefined) return undefined;
  if (
    raw === 'fit' ||
    raw === 'imported' ||
    raw === 'full-body-three-quarter' ||
    raw === 'medium-reaction'
  ) {
    return raw;
  }
  if (!isRecord(raw)) {
    error(
      errors,
      'invalid-camera',
      'camera must be "fit", "imported", "full-body-three-quarter", "medium-reaction", or { position, target, fovDeg? }',
      path,
    );
    return undefined;
  }
  checkKnownKeys(raw, ['position', 'target', 'fovDeg'], errors, path);
  const pos = raw.position;
  const tgt = raw.target;
  const isVec3 = (v: unknown): v is readonly [number, number, number] =>
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => typeof n === 'number' && Number.isFinite(n));
  if (!isVec3(pos) || !isVec3(tgt)) {
    error(
      errors,
      'invalid-camera',
      'camera requires finite 3-tuples for position and target',
      path,
    );
    return undefined;
  }
  if (Math.hypot(pos[0] - tgt[0], pos[1] - tgt[1], pos[2] - tgt[2]) <= 1e-5) {
    error(errors, 'invalid-camera', 'camera position and target must differ', path);
    return undefined;
  }
  let fovDeg: number | undefined;
  if (raw.fovDeg !== undefined) {
    if (
      typeof raw.fovDeg !== 'number' ||
      !Number.isFinite(raw.fovDeg) ||
      raw.fovDeg <= 0 ||
      raw.fovDeg >= 180
    ) {
      error(errors, 'invalid-camera', 'camera fovDeg must be between 0 and 180', path + '.fovDeg');
      return undefined;
    }
    fovDeg = raw.fovDeg;
  }
  return {
    position: [pos[0], pos[1], pos[2]],
    target: [tgt[0], tgt[1], tgt[2]],
    ...(fovDeg === undefined ? {} : { fovDeg }),
  };
}

function readSceneLightingSpec(
  raw: unknown,
  errors: JoyCodePlanValidationError[],
  path: string,
): JoyCodeSceneLightingSpecV1 | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'three-point' || raw === 'imported' || raw === 'none') return raw;
  error(errors, 'invalid-lighting', 'lighting must be "three-point", "imported", or "none"', path);
  return undefined;
}

function readSceneTakeSpec(
  raw: unknown,
  errors: JoyCodePlanValidationError[],
  path: string,
): JoyCodeSceneTakeSpecV1 | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    error(errors, 'invalid-take', 'take must be an object { animationId, loopDurationUs? }', path);
    return undefined;
  }
  checkKnownKeys(raw, ['animationId', 'loopDurationUs'], errors, path);
  const animationId = readId(raw, 'animationId', errors, path);
  let loopDurationUs: number | undefined;
  if (raw.loopDurationUs !== undefined) {
    loopDurationUs = readPositiveInteger(raw, 'loopDurationUs', errors, path);
  }
  if (
    animationId === undefined ||
    (raw.loopDurationUs !== undefined && loopDurationUs === undefined)
  ) {
    return undefined;
  }
  return {
    animationId,
    ...(loopDurationUs === undefined ? {} : { loopDurationUs }),
  };
}

function parseScenePlacementOperation(
  kind: 'scene.importAndPlace' | 'scene.placeScene' | 'scene.placePreset',
  value: RecordValue,
  base: { readonly id: string; readonly dependsOn: readonly string[] },
  errors: JoyCodePlanValidationError[],
  path: string,
): JoyCodePlanOperationV1 | undefined {
  const initialErrors = errors.length;
  const commonKeys = [
    'id',
    'dependsOn',
    'kind',
    'compositionId',
    'targetTrack',
    'startUs',
    'durationUs',
    'sourceInUs',
    'camera',
    'lighting',
    'take',
    'playbackMode',
    'loopDurationUs',
    'clipId',
    'newTrackId',
    'newTrackName',
  ];
  const specificKeys =
    kind === 'scene.importAndPlace'
      ? [
          'glbPath',
          'scultaSource',
          'scultaInlineSource',
          'presetFallback',
          'expectedSha256',
          'sceneId',
        ]
      : kind === 'scene.placeScene'
        ? ['sceneId', 'activeCameraNodeId']
        : ['presetId', 'sceneId'];
  checkKnownKeys(value, [...commonKeys, ...specificKeys], errors, path);

  const targetTrack = readId(value, 'targetTrack', errors, path);
  const startUs = readNonNegativeInteger(value, 'startUs', errors, path);
  const durationUs = readPositiveInteger(value, 'durationUs', errors, path);
  const compositionId =
    value.compositionId === undefined ? undefined : readId(value, 'compositionId', errors, path);
  const sourceInUs =
    value.sourceInUs === undefined
      ? undefined
      : readNonNegativeInteger(value, 'sourceInUs', errors, path);
  const camera = readSceneCameraSpec(value.camera, errors, path + '.camera');
  const lighting = readSceneLightingSpec(value.lighting, errors, path + '.lighting');
  const take = readSceneTakeSpec(value.take, errors, path + '.take');
  let playbackMode: 'clamp' | 'hold' | 'loop' | undefined;
  if (value.playbackMode !== undefined) {
    if (
      value.playbackMode === 'clamp' ||
      value.playbackMode === 'hold' ||
      value.playbackMode === 'loop'
    ) {
      playbackMode = value.playbackMode;
    } else {
      error(
        errors,
        'invalid-playback-mode',
        'playbackMode must be clamp, hold, or loop',
        path + '.playbackMode',
      );
    }
  }
  const loopDurationUs =
    value.loopDurationUs === undefined
      ? undefined
      : readPositiveInteger(value, 'loopDurationUs', errors, path);
  const clipId = value.clipId === undefined ? undefined : readId(value, 'clipId', errors, path);
  const newTrackId =
    value.newTrackId === undefined ? undefined : readId(value, 'newTrackId', errors, path);
  const newTrackName =
    value.newTrackName === undefined
      ? undefined
      : readNonEmptyString(value, 'newTrackName', errors, path, JOY_CODE_PLAN_LIMITS.genericId);

  const optionalCommon = {
    ...(compositionId === undefined ? {} : { compositionId }),
    ...(sourceInUs === undefined ? {} : { sourceInUs }),
    ...(camera === undefined ? {} : { camera }),
    ...(lighting === undefined ? {} : { lighting }),
    ...(take === undefined ? {} : { take }),
    ...(playbackMode === undefined ? {} : { playbackMode }),
    ...(loopDurationUs === undefined ? {} : { loopDurationUs }),
    ...(clipId === undefined ? {} : { clipId }),
    ...(newTrackId === undefined ? {} : { newTrackId }),
    ...(newTrackName === undefined ? {} : { newTrackName }),
  };

  if (kind === 'scene.importAndPlace') {
    const glbPath =
      value.glbPath === undefined
        ? undefined
        : readNonEmptyString(value, 'glbPath', errors, path, 4096);
    if (
      glbPath !== undefined &&
      (glbPath.includes('\0') ||
        /[\r\n]/u.test(glbPath) ||
        glbPath.startsWith('\\\\') ||
        glbPath.startsWith('//') ||
        glbPath.split(/[\\/]+/u).includes('..') ||
        /^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(glbPath))
    ) {
      error(
        errors,
        'invalid-glb-path',
        'glbPath must be a local confined path without traversal, UNC/device prefixes, or URI schemes',
        path + '.glbPath',
      );
    }
    const scultaSource =
      value.scultaSource === undefined
        ? undefined
        : readNonEmptyString(value, 'scultaSource', errors, path, 4096);
    if (
      scultaSource !== undefined &&
      (scultaSource.includes('\0') ||
        /[\r\n]/u.test(scultaSource) ||
        scultaSource.startsWith('\\\\') ||
        scultaSource.startsWith('//') ||
        scultaSource.split(/[\\/]+/u).includes('..') ||
        /^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(scultaSource))
    ) {
      error(
        errors,
        'invalid-sculta-source',
        'scultaSource must be a local confined path without traversal, UNC/device prefixes, or URI schemes',
        path + '.scultaSource',
      );
    }
    const scultaInlineSource =
      value.scultaInlineSource === undefined
        ? undefined
        : readNonEmptyString(value, 'scultaInlineSource', errors, path, 256 * 1024);
    let presetFallback: JoyCodeScenePresetIdV1 | undefined;
    if (value.presetFallback !== undefined) {
      if (
        value.presetFallback === 'default-cube' ||
        value.presetFallback === 'studio-pedestal' ||
        value.presetFallback === 'product-stage' ||
        value.presetFallback === 'wayfinder-beacon' ||
        value.presetFallback === 'miniature-stage-set' ||
        value.presetFallback === 'proportioned-human' ||
        value.presetFallback === 'stylized-character'
      ) {
        presetFallback = value.presetFallback;
      } else {
        error(
          errors,
          'invalid-preset',
          'presetFallback must be a valid built-in MIT scene preset ID',
          path + '.presetFallback',
        );
      }
    }
    if (
      glbPath === undefined &&
      scultaSource === undefined &&
      scultaInlineSource === undefined &&
      presetFallback === undefined
    ) {
      error(
        errors,
        'missing-scene-source',
        'scene.importAndPlace requires glbPath, scultaSource, scultaInlineSource, or presetFallback',
        path,
      );
    }
    let expectedSha256: string | undefined;
    if (value.expectedSha256 !== undefined) {
      if (
        typeof value.expectedSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/iu.test(value.expectedSha256)
      ) {
        error(
          errors,
          'invalid-sha256',
          'expectedSha256 must be a 64-character hex digest',
          path + '.expectedSha256',
        );
      } else {
        expectedSha256 = value.expectedSha256.toLowerCase();
      }
    }
    const sceneId =
      value.sceneId === undefined ? undefined : readId(value, 'sceneId', errors, path);
    if (
      targetTrack === undefined ||
      startUs === undefined ||
      durationUs === undefined ||
      errors.length > initialErrors
    ) {
      return undefined;
    }
    return {
      ...base,
      kind,
      ...(glbPath === undefined ? {} : { glbPath }),
      ...(scultaSource === undefined ? {} : { scultaSource }),
      ...(scultaInlineSource === undefined ? {} : { scultaInlineSource }),
      ...(presetFallback === undefined ? {} : { presetFallback }),
      targetTrack,
      startUs,
      durationUs,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      ...(sceneId === undefined ? {} : { sceneId }),
      ...optionalCommon,
    };
  }

  if (kind === 'scene.placeScene') {
    const sceneId = readId(value, 'sceneId', errors, path);
    const activeCameraNodeId =
      value.activeCameraNodeId === undefined
        ? undefined
        : readId(value, 'activeCameraNodeId', errors, path);
    if (
      sceneId === undefined ||
      targetTrack === undefined ||
      startUs === undefined ||
      durationUs === undefined ||
      errors.length > initialErrors
    ) {
      return undefined;
    }
    return {
      ...base,
      kind,
      sceneId,
      targetTrack,
      startUs,
      durationUs,
      ...(activeCameraNodeId === undefined ? {} : { activeCameraNodeId }),
      ...optionalCommon,
    };
  }

  let presetId: JoyCodeScenePresetIdV1 | undefined;
  if (
    value.presetId === 'default-cube' ||
    value.presetId === 'studio-pedestal' ||
    value.presetId === 'product-stage' ||
    value.presetId === 'wayfinder-beacon' ||
    value.presetId === 'miniature-stage-set' ||
    value.presetId === 'proportioned-human' ||
    value.presetId === 'stylized-character'
  ) {
    presetId = value.presetId;
  } else {
    error(
      errors,
      'invalid-preset',
      'presetId must be "default-cube", "studio-pedestal", "product-stage", "wayfinder-beacon", "miniature-stage-set", "proportioned-human", or "stylized-character"',
      path + '.presetId',
    );
  }
  const sceneId = value.sceneId === undefined ? undefined : readId(value, 'sceneId', errors, path);
  if (
    presetId === undefined ||
    targetTrack === undefined ||
    startUs === undefined ||
    durationUs === undefined ||
    errors.length > initialErrors
  ) {
    return undefined;
  }
  return {
    ...base,
    kind,
    presetId,
    targetTrack,
    startUs,
    durationUs,
    ...(sceneId === undefined ? {} : { sceneId }),
    ...optionalCommon,
  };
}

function checkDependencies(
  operations: readonly JoyCodePlanOperationV1[],
  errors: JoyCodePlanValidationError[],
): void {
  const ids = new Set<string>();
  const graph = new Map<string, readonly string[]>();
  for (const operation of operations) {
    if (ids.has(operation.id))
      error(errors, 'duplicate-operation-id', 'Operation IDs must be unique', 'operations');
    ids.add(operation.id);
    graph.set(operation.id, operation.dependsOn);
  }
  for (const operation of operations) {
    for (const dependency of operation.dependsOn) {
      if (!ids.has(dependency))
        error(
          errors,
          'unknown-dependency',
          'Dependency does not exist',
          'operations.' + operation.id,
        );
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) {
      error(errors, 'dependency-cycle', 'Operation dependencies must be acyclic', 'operations');
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of graph.get(id) ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
}

function validateModelObject(
  value: unknown,
  options: JoyCodeValidationOptions,
): JoyCodePlanValidationResult<JoyCodeModelPlanV1> {
  const errors: JoyCodePlanValidationError[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [{ code: 'invalid-type', message: 'Plan must be an object' }] };
  }
  checkKnownKeys(value, MODEL_KEYS, errors, '');
  if (value.schemaVersion !== JOY_CODE_PLAN_SCHEMA_VERSION)
    error(
      errors,
      'invalid-schema-version',
      'Unsupported Joy Code plan schema version',
      'schemaVersion',
    );
  const goal = readNonEmptyString(value, 'goal', errors, '', JOY_CODE_PLAN_LIMITS.goal);
  const summary = readNonEmptyString(value, 'summary', errors, '', JOY_CODE_PLAN_LIMITS.summary);
  if (!Array.isArray(value.operations)) {
    error(errors, 'invalid-operations', 'operations must be an array', 'operations');
  }
  const rawOperations = Array.isArray(value.operations) ? value.operations : [];
  if (rawOperations.length > JOY_CODE_PLAN_LIMITS.operations)
    error(errors, 'too-many-operations', 'Operation count exceeds the safe limit', 'operations');
  const operations: JoyCodePlanOperationV1[] = [];
  for (let index = 0; index < rawOperations.length; index += 1) {
    const operation = parseOperation(rawOperations[index], index, options, errors);
    if (operation !== undefined) operations.push(operation);
  }
  checkDependencies(operations, errors);

  const arrays: readonly [string, number][] = [
    ['assumptions', JOY_CODE_PLAN_LIMITS.assumptions],
    ['blockedBy', JOY_CODE_PLAN_LIMITS.blockedBy],
    ['requiresHumanDecision', JOY_CODE_PLAN_LIMITS.humanDecisions],
  ];
  const normalizedArrays: Record<string, readonly string[]> = {};
  for (const [key, limit] of arrays) {
    const candidate = value[key];
    if (!Array.isArray(candidate)) {
      error(errors, 'invalid-list', key + ' must be an array', key);
      normalizedArrays[key] = [];
      continue;
    }
    if (candidate.length > limit) error(errors, 'list-too-long', key + ' exceeds its limit', key);
    const entries: string[] = [];
    for (let index = 0; index < candidate.length; index += 1) {
      const entry = candidate[index];
      if (typeof entry !== 'string' || entry.trim() === '') {
        error(
          errors,
          'invalid-list-entry',
          key + ' entries must be non-empty strings',
          key + '[' + index + ']',
        );
      } else if (entry.length > JOY_CODE_PLAN_LIMITS.contextNote) {
        error(errors, 'string-too-long', key + ' entry exceeds its limit', key + '[' + index + ']');
      } else {
        entries.push(entry);
      }
    }
    normalizedArrays[key] = entries;
  }
  checkForbiddenData(value, errors);
  if (
    errors.length > 0 ||
    goal === undefined ||
    summary === undefined ||
    value.schemaVersion !== JOY_CODE_PLAN_SCHEMA_VERSION
  ) {
    return { valid: false, errors };
  }
  return {
    valid: true,
    value: {
      schemaVersion: JOY_CODE_PLAN_SCHEMA_VERSION,
      goal,
      summary,
      operations,
      assumptions: normalizedArrays.assumptions ?? [],
      blockedBy: normalizedArrays.blockedBy ?? [],
      requiresHumanDecision: normalizedArrays.requiresHumanDecision ?? [],
    },
    errors: [],
  };
}

export function validateJoyCodeModelPlan(
  value: unknown,
  options: JoyCodeValidationOptions,
): JoyCodePlanValidationResult<JoyCodeModelPlanV1> {
  return validateModelObject(value, options);
}

export function validateJoyCodePlanProposal(
  value: unknown,
  options: JoyCodeValidationOptions,
): JoyCodePlanValidationResult<JoyCodePlanProposalV1> {
  const errors: JoyCodePlanValidationError[] = [];
  if (!isRecord(value)) {
    return {
      valid: false,
      errors: [{ code: 'invalid-type', message: 'Proposal must be an object' }],
    };
  }
  checkKnownKeys(value, PROPOSAL_KEYS, errors, '');
  const modelInput: RecordValue = {};
  for (const key of MODEL_KEYS) modelInput[key] = value[key];
  const modelResult = validateModelObject(modelInput, options);
  errors.push(...modelResult.errors);

  const planId = readId(value, 'planId', errors, '', JOY_CODE_PLAN_LIMITS.planId);
  const projectId = readId(value, 'projectId', errors, '');
  const snapshotRevisionId = readId(value, 'snapshotRevisionId', errors, '');
  const createdAt = readNonEmptyString(value, 'createdAt', errors, '', 100);
  const consentVersion = readNonEmptyString(
    value,
    'consentVersion',
    errors,
    '',
    JOY_CODE_PLAN_LIMITS.catalogVersion,
  );
  const catalogVersion = readNonEmptyString(
    value,
    'catalogVersion',
    errors,
    '',
    JOY_CODE_PLAN_LIMITS.catalogVersion,
  );
  if (createdAt !== undefined && Number.isNaN(Date.parse(createdAt)))
    error(errors, 'invalid-created-at', 'createdAt must be an ISO date', 'createdAt');
  if (options.consentVersion !== undefined && consentVersion !== options.consentVersion) {
    error(
      errors,
      'consent-version-mismatch',
      'Proposal consent version does not match current policy',
      'consentVersion',
    );
  }

  const provenance = value.provenance;
  if (!isRecord(provenance)) {
    error(errors, 'invalid-provenance', 'provenance must be an object', 'provenance');
  } else {
    checkKnownKeys(provenance, ['actor', 'adapterName', 'modelId'], errors, 'provenance');
    if (provenance.actor !== 'joy-code-server' && provenance.actor !== 'joy-code-client')
      error(
        errors,
        'invalid-actor',
        'Proposal actor must be joy-code-server or joy-code-client',
        'provenance.actor',
      );
    const adapterName = readNonEmptyString(
      provenance,
      'adapterName',
      errors,
      'provenance',
      JOY_CODE_PLAN_LIMITS.genericId,
    );
    const modelId = readNonEmptyString(
      provenance,
      'modelId',
      errors,
      'provenance',
      JOY_CODE_PLAN_LIMITS.genericId,
    );
    if (
      options.allowedModelIds !== undefined &&
      (modelId === undefined || !options.allowedModelIds.includes(modelId))
    ) {
      error(
        errors,
        'model-not-allowed',
        'Proposal model is not allowed by policy',
        'provenance.modelId',
      );
    }
    if (adapterName === undefined || modelId === undefined) {
      error(errors, 'invalid-provenance', 'Provenance fields are required', 'provenance');
    }
  }

  if (
    errors.length > 0 ||
    !modelResult.valid ||
    planId === undefined ||
    projectId === undefined ||
    snapshotRevisionId === undefined ||
    createdAt === undefined ||
    consentVersion === undefined ||
    catalogVersion === undefined ||
    !isRecord(provenance)
  ) {
    return { valid: false, errors };
  }
  const adapterName = provenance.adapterName;
  const modelId = provenance.modelId;
  const actor = provenance.actor;
  if (
    typeof adapterName !== 'string' ||
    typeof modelId !== 'string' ||
    (actor !== 'joy-code-server' && actor !== 'joy-code-client')
  )
    return { valid: false, errors };
  return {
    valid: true,
    value: {
      ...modelResult.value,
      planId,
      projectId,
      snapshotRevisionId,
      createdAt,
      consentVersion,
      catalogVersion,
      provenance: { actor, adapterName, modelId },
    },
    errors: [],
  };
}

export function containsJoyCodeForbiddenData(value: string): boolean {
  return containsForbiddenPattern(value);
}
