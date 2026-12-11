export {
  EffectRegistryImpl,
  effectRegistry,
  registerEffect,
  getEffect,
  hasEffect,
  listEffects,
  getByCategory,
  searchEffects,
} from './EffectRegistry.js';
export { rectangleMaskAlpha, rectangleMaskGeometry } from './rectangle-mask.js';
export { chromaKeyColor, chromaKeyParams } from './chroma-key.js';
export { applyLog100ToRgba, log100ToSrgb } from './log100.js';
export {
  BEZIER_MASK_DEFAULTS,
  BEZIER_MASK_POINTS,
  bezierMaskAlpha,
  bezierMaskGeometry,
} from './bezier-mask.js';
export type {
  EffectParamValue,
  EffectCategory,
  EffectParamType,
  EffectParamDescriptor,
  EffectBackendSupport,
  EffectDescriptor,
  EffectInstanceV1,
  EffectRenderSpec,
  EffectRegistryEntry,
  EffectRegistry,
  EffectDragPayload,
  TransitionDragPayload,
} from './types.js';

export {
  createBrightnessContrastFilter,
  normalizeBrightnessContrastParams,
  updateBrightnessContrastFilter,
} from './factories/pixi/BrightnessContrastFilter.js';
export type { BrightnessContrastParams } from './factories/pixi/BrightnessContrastFilter.js';

export { listBuiltinEffects, registerBuiltins } from './builtin/metadata.js';

export type {
  EffectAnimationClassification,
  EffectAnimationDescriptorEntry,
  EffectAnimationValueKind,
} from './effect-animation.js';
export {
  assertEffectAnimationDescriptorCoverage,
  buildEffectAnimationDescriptorRegistry,
} from './effect-animation.js';

export { BUILTIN_PRESETS, findPreset, listPresets } from './presets/types.js';
// `isolatedModules` requires types to leave through a type-only re-export.
export type { JoyEffectPresetV1 } from './presets/types.js';

export { effectToFfmpegFilter, effectStackToFfmpegFiltergraph } from './ffmpeg-backend.js';
export type {
  ChromaScreen,
  ChromaKeyBufferParams,
  ChromaKeyMatteEvaluation,
  KeyedTransitionOptions,
  MovingEdgeChromaFixture,
} from './matte-metrics.js';
export {
  applyChromaKeyBuffer,
  compositeKeyedOverBackground,
  evaluateChromaKeyMatte,
  createMovingEdgeChromaFixture,
} from './matte-metrics.js';
export type {
  VidstabInterpolation,
  VidstabCropMode,
  VidstabOptAlgo,
  VidstabOptions,
  NormalizedVidstabOptions,
  AvailableFfmpegFilters,
  VidstabDiagnosticCode,
  VidstabResult,
} from './vidstab.js';
export {
  normalizeVidstabOptions,
  escapeFfmpegFilterValue,
  buildVidstabDetectFilter,
  buildVidstabTransformFilter,
  parseAvailableFfmpegFilters,
} from './vidstab.js';

export type {
  RationalFrameRate,
  TrackerFrame,
  NormalizedPoint2D,
  PlanarQuad,
  TrackingDirection,
  TrackFrameStatus,
  RationalKeyframeScalar,
  RationalScalarCurve,
  PointTrackOptions,
  PointTrackKeyframe,
  PointTrackResult,
  PlanarTrackOptions,
  HomographyMatrix3x3,
  DecomposedQuadTransform,
  PlanarTrackKeyframe,
  PlanarTrackResult,
} from './motion-tracker.js';
export {
  frameIndexToRationalTimeUs,
  trackPointSequence,
  solveHomography2D,
  applyHomographyPoint,
  decomposeQuadTransform,
  trackPlanarQuadSequence,
} from './motion-tracker.js';

export type {
  PortraitMatteTier,
  PortraitMatteEdgeOptions,
  PortraitMatteOptions,
  PortraitMatteFrameResult,
  PortraitMatteEvaluation,
  HairEdgePortraitFixture,
} from './portrait-matte.js';
export {
  segmentPortraitFrame,
  segmentPortraitSequence,
  evaluatePortraitMatteQuality,
  createHairEdgePortraitFixture,
} from './portrait-matte.js';

export type {
  VisionFeatureId,
  VisionModelVerificationState,
  VisionFeatureHealthState,
  VisionModelCatalogEntry,
  VerifiedVisionModelRecord,
  VisionFeatureStatus,
  OptionalModelDownloadDecision,
} from './model-inventory.js';
export {
  DEFAULT_VISION_MODEL_CATALOG,
  recoveryActionForModelState,
  summarizeVisionFeatureStatuses,
  evaluateOptionalModelDownload,
} from './model-inventory.js';
