/**
 * @joy-media/motion-core — universal keyframe motion (WP-04.1).
 *
 * Pure keyframes, curves, easing, spatial paths, and value scaling on top of the
 * durable 20.3 animation schema in `@joy-media/project-schema`. This package
 * owns interpolation and curve editing; it holds no renderer, no expressions
 * (deferred, 20.3), and no wall-clock dependence. Dependency points inward
 * (9.1): motion-core -> project-schema only.
 *
 * Extended with Motion Studio: MotionSceneDocument, registry, descriptors.
 */

export const PACKAGE_NAME = '@joy-media/motion-core' as const;

export type {
  AnimatablePropertyV1,
  AnimationCurveV1,
  BezierHandlesV1,
  KeyframeInterpolationV1,
  KeyframeV1,
  SpatialKeyframe,
  SpatialPathV1,
  Vec2,
} from '@joy-media/project-schema';
export { ANIMATABLE_PROPERTIES } from '@joy-media/project-schema';

export {
  cubicBezierEase,
  EASED_HANDLES,
  interpolateSegment,
  segmentEaseFraction,
} from './interpolation.js';

export type {
  KeyframeClipboard,
  KeyframePasteCollisionPolicy,
  PasteKeyframesWithPolicyOptions,
} from './curve.js';
export {
  copyKeyframes,
  copySelectedKeyframes,
  pasteKeyframes,
  pasteKeyframesWithPolicy,
  removeKeyframe,
  sampleCurve,
  scaleCurveValues,
  setKeyframe,
  hasKeyframeAt as hasKeyframeAtCurve,
} from './curve.js';

export { sampleSpatialPath } from './spatial.js';

export type { SampledAnimationValueV2 } from './property-sampling.js';
export {
  sampleAnimationValue,
  sampleChannels,
  sampleWrappedCurve,
  sampleDiscreteKeys,
  sampleCurveSnapshots,
} from './property-sampling.js';

export type { ObjectAnimations } from './transform.js';
export { isAnimated, resolveAnimatedTransform, resolveObjectTransform } from './transform.js';

export { composeTransforms, parentChain, resolveWorldTransform } from './parenting.js';
export { rebalanceJointWeights, setBipedVertexWeights } from './biped-weights.js';
export type {
  BipedJointTransformEdit,
  BipedMotionClipKind,
  DeformedBipedMeshResult,
} from './biped-rigging.js';
export {
  buildBipedMotionClip,
  computePosedBipedWorldMatrices,
  deformBipedMeshLbs,
  retimeSceneClip,
  setSceneAnimationInterpolation,
  updateBipedRestPose,
  updateSceneAnimationTrackKeys,
} from './biped-rigging.js';
export type { HumanoidArchetypeId, HumanoidDetailTier } from '@joy-media/project-schema';
export {
  HUMANOID_ARCHETYPE_IDS,
  buildCanonicalBipedMotionClip,
  buildHumanoidArchetypeScene,
  buildLegacyTubeMannequinScene,
  computeSmoothAreaWeightedNormals,
  isHumanoidArchetypeId,
} from '@joy-media/project-schema';

export type { MotionPreset, MotionPresetOptions, PresetChannels } from './presets.js';
export { buildPresetChannels, JOY_MOTION_PRESETS, resolveMotionPreset } from './presets.js';

export type { TextAnimationScope, TextStaggerOptions } from './text.js';
export { splitTextUnits, staggerOffsets } from './text.js';

export type { MotionBlurV1 } from '@joy-media/project-schema';
export { motionBlurSampleOffsetsUs } from './blur.js';

export type {
  MotionApplyResult,
  MotionCommand,
  MotionCommandError,
  ReplaceAnimationCommand,
  SetParentCommand,
  SetExpressionCommand,
  SetSpatialPathCommand,
  AddEffectCommand,
  RemoveEffectCommand,
  ReorderEffectCommand,
  ToggleEffectCommand,
  SetEffectParamCommand,
  ReplaceEffectAnimationCommand,
  ClearEffectsCommand,
  ReplaceEffectCommand,
} from './commands.js';
export { applyMotionProjectCommand } from './commands.js';

export type {
  ExpressionChannelDiagnostic,
  ObjectExpressionResolution,
  WorldExpressionResolution,
} from './expression.js';
export {
  buildExpressionReferenceGraph,
  expressionNodeKey,
  resolveObjectTransformWithExpressions,
  resolveWorldTransformWithExpressions,
} from './expression.js';

/* ─── Motion Studio types ─── */

export type {
  MotionLayerId,
  MotionComponentId,
  MotionVariableId,
  TimeMs,
  MotionLayerType,
  UnitValue,
  MotionFill,
  GradientFill,
  GradientStop,
  GradientType,
  MotionStroke,
  MotionShadow,
  MotionFilter,
  BlendMode,
  MotionTransform,
  FlexLayout,
  GridLayout,
  LayoutMode,
  MaskType,
  MotionMask,
  MotionTypography,
  MotionEasing,
  MotionEasingName,
  CubicBezierEasing,
  MotionKeyframe,
  MotionKeyframeCurve,
  AnimatableMotionProperty,
  MotionAnimation,
  MotionLayer,
  SceneBackground,
  MotionVariable,
  MotionVariableType,
  MotionComponent,
  MotionComponentVariant,
  ComponentProperty,
  MotionMarker,
  SandboxedCodeBundle,
  MotionSceneDocument,
} from './scene.js';
export {
  DEFAULT_TRANSFORM,
  DEFAULT_TYPOGRAPHY,
  CURRENT_SCENE_SCHEMA_VERSION,
  createBlankScene,
} from './scene.js';

export type {
  MotionDescriptor,
  MotionSource,
  MotionCategory,
  AspectSupport,
  MotionCapability,
  MotionPreviewDescriptor,
} from './descriptor.js';

export { MotionRegistry, convertPresetToScene } from './registry.js';
export { validateMotionSceneDocument, migrateSceneDocument } from './schema.js';
export { registerBuiltinMotions, BUILTIN_MOTIONS } from './builtins.js';
export {
  motionBinding,
  motionAnimationToUniversal,
  motionLayerToUniversalAnimations,
  universalToMotionAnimation,
  universalCurveForMotion,
} from './universal-adapter.js';

/* ─── Motion Studio evaluator ─── */

export {
  evaluateMotionScene,
  resolvedLayerOpacity,
  resolvedLayerTransform,
  setKeyframeAt,
  removeKeyframeAt,
  hasKeyframeAt as hasKeyframeAtMotion,
  resolveLayerWorld,
  type LayerWorldEvaluation,
} from './evaluator.js';
export type { LayerEvaluation, EvaluatedTransform, SceneEvaluation } from './evaluator.js';

/* ─── Shot matching (color) ─── */

export type {
  FrameColorStats,
  RgbPixel,
  ShotMatchAdjustments,
  RgbaStatsOptions,
  ShotMatchOptions,
  RgbTriple,
  ShotMatchTransform,
  ShotMatchAssetRecordV1,
  ShotMatchAssetBundle,
  ReadShotMatchOptions,
  ReadShotMatchResult,
} from './color/shot-matcher.js';
export {
  SHOT_MATCH_PLUGIN_KEY,
  SHOT_MATCH_LUT_PLUGIN_KEY,
  extractFrameColorStats,
  extractFrameColorStatsFromRgba,
  solveShotMatchAdjustments,
  solveShotMatchColorGrade,
  solveShotMatchTransform,
  applyShotMatchToPixel,
  applyShotMatchToRgba,
  generateShotMatchCubeLut,
  buildShotMatchAssetBundle,
  writeShotMatchAssetToProject,
  readShotMatchAssetFromProject,
} from './color/shot-matcher.js';

/* ─── Living Looks (R2) ─── */

export {
  LOOK_DEFINITION_SCHEMA_VERSION,
  LOOK_OPERATION_KINDS,
  validateLookDefinition,
  compileLook,
  mapLookControl,
  BUILT_IN_LOOK_PACKS,
  editorialClean,
  productPrecision,
  kineticType,
  quietDocumentary,
  musicPulse,
  LOOK_AUDIO_REACTIVE_VERSION,
  LOOK_AUDIO_MIN_CONFIDENCE,
  bakeAudioReactive,
  resolveLookAudioBakeTargets,
  type LookAudioBakeTarget,
  type LookAudioEnvelope,
  type LookAudioEnvelopeSample,
  type BakeAudioReactiveInput,
  type BakeAudioReactiveResult,
  type BakedKey,
  type LookOperationKind,
  type LookControlKind,
  type LookBindingChannel,
  type LookBindingTarget,
  type LookBooleanDrive,
  type LookControl,
  type LookScalarControl,
  type LookScalarDrive,
  type LookEnumControl,
  type LookColorControl,
  type LookFontControl,
  type LookBooleanControl,
  type LookTemplateDrive,
  type LookSlot,
  type LookFormatConstraints,
  type LookConstraints,
  type LookProvenance,
  type LookVerificationPredicate,
  type LookDefinition,
  type LookOperation,
  type LookSetKeyframeOperation,
  type LookSetTextContentOperation,
  type LookSetTextTemplateOperation,
  type LookSetCaptionTemplateOperation,
  type LookAddTransitionOperation,
  type LookCompilerDiagnostic,
  type LookAudioBakeInput,
  type LookCompileInput,
  type LookCompileResult,
  type LookDefinitionDiagnostic,
} from './looks/index.js';

export * from './looks/instances.js';
export * from './looks/catalog.js';
export * from './looks/run.js';
export * from './looks/audio-bridge.js';
export * from './looks/audio-bake.js';
export * from './looks/audio-source.js';
