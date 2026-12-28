/**
 * @joy-media/project-schema — versioned creative document schema and migrations.
 *
 * WP-00.1 state: durable time primitives (ADR-0002) and the P00 spike subset of
 * the project model. Schema v1 + migrations land in P01 (WP-01.1).
 */
export const PACKAGE_NAME = '@joy-media/project-schema' as const;

export type { AbsoluteAudioFrames, TimeUs, Rational, TimeRange } from './time.js';
export {
  rational,
  normalizeRational,
  rationalsEqual,
  compareRationals,
  absoluteAudioFrames,
  frameStartUs,
  frameIndexAtUs,
  snapUsToFrame,
  timeRange,
  clipTimeRange,
  rangeEndUs,
  rangeContainsUs,
  intersectRanges,
} from './time.js';

export type {
  ProjectId,
  CompositionId,
  TrackId,
  ClipId,
  AssetId,
  TimelineTrackFamily,
  TimelineTrackLabelColor,
  TimelineLinkGroup,
  SpikeProject,
  Composition,
  Track,
  Clip,
  VideoClip,
  TimeRemapV2,
  TimeRemapKeyframe,
  CompositionClip,
  ProjectDiagnostic,
} from './model.js';
export {
  validateSpikeProject,
  normalizePlaybackRate,
  isValidPlaybackRate,
  sourceTimeAtVideoClipTime,
  sourceTimeAtTransitionLead,
  sampleTimeRemap,
  createTimeRemapCursor,
  validateTimeRemap,
  MIN_PLAYBACK_RATE,
  MAX_PLAYBACK_RATE,
  TIMELINE_TRACK_LABEL_COLORS,
  isTimelineTrackLabelColor,
} from './model.js';

export type {
  SpeedCurveV1,
  SpeedCurvePointV1,
  SpeedCurveSource,
  SpeedCurveDomain,
  SpeedCurvePlacement,
  SpeedCurveLimits,
  SpeedCurveGridRequest,
} from './speed-curve.js';
export {
  MAX_SPEED_CURVE_POINTS,
  MIN_SPEED_CURVE_POINT_SPACING,
  validateSpeedCurveV1,
  validateSpeedCurvePlacement,
  editSpeedCurvePoints,
  integrateSpeedCurveV1,
  createSpeedCurvePlacement,
  prepareSpeedCurvePlacement,
  createSpeedCurveSampler,
  trimSpeedCurve,
  splitSpeedCurve,
  stretchSpeedCurve,
  speedCurveDurationBounds,
  resolveSpeedCurveGrid,
} from './speed-curve.js';
export {
  SPEED_CURVE_PRESETS,
  applySpeedCurvePreset,
  makeSpeedCurveCustom,
  type SpeedCurvePresetId,
} from './speed-curve-presets.js';
export {
  MAX_SPEED_CURVE_ORIGINAL_DURATION_US,
  validateSpeedCurveRequest,
  speedCurveOutputLimitUs,
  type SpeedCurveRequest,
  type SpeedCurveRequestValidation,
} from './speed-curve-request.js';
export type { SpeedCurveCompileOptions, CompiledSpeedCurve } from './speed-curve-remap.js';
export { compileSpeedCurveRemap, MAX_SPEED_CURVE_REMAP_KEYS } from './speed-curve-remap.js';
export { previewLegacySpeedCurve, resolveSpeedCurveEdit } from './speed-curve-edit.js';
export { validateAuthoredSpeedSources, type AuthoredSpeedCurveV1 } from './authored-speed.js';

export type { TimelineTrackDeckRow, TimelineTrackDeckDocument } from './timeline-track-deck.js';
export { validateTimelineTrackDeckDocument } from './timeline-track-deck.js';
export {
  moveMonitorVisualLayer,
  hasMalformedMonitorVisualLayerOrder,
  hasOpaqueMonitorVisualLayerOrder,
  monitorVisualLayerFractions,
  monitorVisualLayerOrder,
} from './monitor-layer-order.js';

export type {
  JoyProjectV1,
  StoryboardCharacterAttributionV1,
  StoryboardCharacterRefV1,
  StoryboardV1,
  StoryboardCardV1,
  SpatialCanvasNodeKindV1,
  SpatialCanvasEdgeRelationV1,
  SpatialCanvasViewportV1,
  SpatialCanvasTimeRefV1,
  SpatialCanvasNodeV1,
  SpatialCanvasGroupV1,
  SpatialCanvasEdgeV1,
  SpatialCanvasBoardV1,
  SpatialCanvasDocumentV1,
  CompositionV1,
  TrackV1,
  ClipV1,
  VideoClipV1,
  CompositionClipV1,
  CaptionClipV1,
  CaptionWordV1,
  CaptionSegmentV1,
  CaptionSpeakerV1,
  CaptionTranscriptSourceV1,
  CaptionDocumentV1,
  AssetRecordV1,
  AssetDescriptorV1,
  AnimationDescriptorV1,
  GenerationProvenanceV1,
  MarkerV1,
  ProjectAudioClipV1,
  ProjectAudioBusV1,
  ProjectAudioEffectV1,
  ProjectAudioV1,
  ColorGradeV1,
  TransitionV1,
  ExportPresetId,
  VisualObjectV1,
  VisualObjectTransformV1,
  HtmlSceneTextRunOverrideV1,
  HtmlSceneDomOverrideV1,
  AgentHtmlSceneRecordV1,
  CameraParamsV1,
  AnimatablePropertyV1,
  KeyframeInterpolationV1,
  BezierHandlesV1,
  KeyframeV1,
  AnimationCurveV1,
  SpatialKeyframe,
  SpatialPathV1,
  Vec2,
  MotionBlurV1,
  JsonValue,
  EffectParamValue,
  EffectInstanceV1,
} from './v1.js';
export {
  NON_FILE_ASSET_KINDS,
  isUnresolvedImportAssetId,
  isCaptionTranscriptSourceV1,
} from './v1.js';
export type { SceneVector3, SceneNodeV1, SceneDocumentV1 } from './v1.js';
export {
  isPortableSceneAssetPath,
  resolveSceneAssetReference,
  validateSceneDocumentV1,
} from './v1.js';
export type {
  SceneTextureSlot,
  SceneMeshGeometryV1,
  SceneMaterialV1,
  SceneSkeletonJointV1,
  SceneSkeletonV1,
  SceneAnimationInterpolationV1,
  SceneAnimationTrackV1,
  SceneAnimationClipV1,
  SceneClipPlaybackMode,
  SceneClipTakeV1,
  SceneClipV1,
} from './scene-validators.js';
export {
  SCENE_TEXTURE_SLOTS,
  isValidSceneId,
  validateSceneMeshesV1,
  validateSceneMaterialExtensions,
  validateSceneSkeletonsV1,
  validateSceneAnimationsV1,
  validateSceneClipV1,
} from './scene-validators.js';
export type {
  LegacyThreeDSceneStateInput,
  SceneMissingTextureLoss,
  SceneInvalidResourceRef,
  SceneResolvedTextureEntry,
  SceneResourceResolutionReport,
  SceneMigrationReport,
  GlbExportOptions,
  GlbAccessorSummary,
  ParsedGlbPackage,
  GlbIntakeCaps,
  GlbSceneStagingOptions,
  ExtractedGlbImageBlob,
  GlbIntakePreflightResult,
  SceneWorldBoundsV1,
  GlbImportOptions,
  GlbImportResult,
} from './scene-interchange.js';
export {
  convertLegacyThreeDSceneStateToSceneDocument,
  migrateProjectLegacyThreeDScenes,
  classifySceneResourceUriRejection,
  resolveSceneResources,
  eulerXyzToQuaternion,
  quaternionToEulerXyz,
  sha256Hex,
  decomposeGltfMatrix4ToTrs,
  computeSceneWorldBounds,
  applyDefaultSceneStaging,
  preflightGlbIntake,
  preflightGltfIntake,
  exportSceneDocumentToGltf,
  exportSceneDocumentToStandaloneGltf,
  exportSceneDocumentToGlb,
  parseGlbBinary,
  validateParsedGltfStructure,
  importGltfToSceneDocument,
  importGlbToSceneDocument,
} from './scene-interchange.js';
export type {
  SceneCubePrimitiveSpec,
  SceneCylinderPrimitiveSpec,
  ScenePlanePrimitiveSpec,
  SceneSpherePrimitiveSpec,
  ScenePrimitiveSpecV1,
  ScenePrimitiveMeshV1,
  EvaluatedNodeTransformV1,
  BuiltinMitScenePresetId,
} from './scene-primitives.js';
export {
  validateScenePrimitiveSpecV1,
  createCubePrimitiveGeometry,
  createCylinderPrimitiveGeometry,
  createPlanePrimitiveGeometry,
  createSpherePrimitiveGeometry,
  computeSceneWorldMatrices,
  createDefaultEditableSceneDocument,
  addPrimitiveNodeToScene,
  renameSceneNode,
  reparentSceneNode,
  updateSceneNodeTransform,
  updateSceneMaterial,
  updateSceneLight,
  addPointLightToScene,
  BUILTIN_MIT_SCENE_PRESET_IDS,
  isBuiltinMitScenePresetId,
  buildBuiltinMitPresetGeometryScene,
} from './scene-primitives.js';
export type {
  BipedJointRole,
  BipedHumanoidBoneId,
  BipedJointV1,
  BipedRigV1,
  SinglePngHumanoidConsentV1,
  HumanoidInferredSurfaceNoticeV1,
  ConsentedHumanoidRgbaInput,
  ConsentedHumanoidRigResult,
} from './biped-rig.js';
export {
  validateBipedRigsV1,
  BIPED_HUMANOID_BONE_IDS,
  BIPED_HUMANOID_BONE_SPECS,
  invertJointMat4,
  computeBipedJointWorldMatrices,
  computeBipedInverseBindMatrices,
  createDefaultBipedJoints,
  buildConsentedHumanoidRigFromRgba,
  MAX_BIPED_RIGS,
  MAX_BIPED_JOINTS,
  MAX_BIPED_VERTICES,
  MAX_VERTEX_INFLUENCES,
  SKIN_WEIGHT_TOLERANCE,
} from './biped-rig.js';
export type { HumanoidArchetypeId, HumanoidDetailTier } from './humanoid-archetypes.js';
export {
  HUMANOID_ARCHETYPE_IDS,
  isHumanoidArchetypeId,
  buildCanonicalBipedMotionClip,
  buildHumanoidArchetypeScene,
  buildLegacyTubeMannequinScene,
  computeSmoothAreaWeightedNormals,
} from './humanoid-archetypes.js';
export type {
  Offline3dReconstructionClass,
  Offline3dPreflightCode,
  Offline3dBudgetPreflightInput,
  Offline3dBudgetPreflightResult,
} from './offline-3d-budget.js';
export {
  OFFLINE_3D_MAX_VERTICES,
  OFFLINE_3D_MAX_JOINTS,
  OFFLINE_3D_16GB_PROFILE,
  GLB_INTAKE_CEILINGS,
  Offline3dBudgetError,
  evaluateOffline3dBudgetPreflight,
  assertOffline3dBudgetPreflight,
} from './offline-3d-budget.js';
export type { CaptionClipStyleV2, CaptionClipStylePropertyId } from './caption-style.js';
export {
  IDENTITY_CAPTION_CLIP_STYLE,
  captionClipStylePropertyBinding,
  isCaptionClipStyleV2,
  normalizeCaptionClipStyle,
} from './caption-style.js';
export type {
  TextDirectionV1,
  TextAlignV1,
  TextBlendModeV1,
  TextGradientStopV1,
  TextGradientPointV1,
  TextFillV1,
  TextStrokeV1,
  TextShadowV1,
  TextGlowV1,
  TextStyleV1,
  TextRunStyleV1,
  TextRunV1,
  TextBlockV1,
  TextDocumentV1,
  TextHighlightSpanV1,
  TextHighlightOptionsV1,
} from './text-style.js';
export {
  DEFAULT_TEXT_STYLE_V1,
  buildTextDocumentWithHighlights,
  textGradientAnchors,
  textDocumentFromString,
  textDocumentToString,
} from './text-style.js';
export type { ContentFontFamily } from './content-fonts.js';
export {
  CONTENT_FONT_CATALOG,
  CONTENT_FONT_FAMILIES,
  CANONICAL_CONTENT_FONT_ALIASES,
  canonicalizeContentFontFamily,
  isContentFontFamily,
  resolveContentFontFamily,
} from './content-fonts.js';
export type {
  ColorAdjustments,
  ColorWheel,
  ColorWheels,
  ColorCurveChannel,
  ColorCurvePoint,
  ColorCurves,
  HslBandId,
  HslBand,
  ColorLutReference,
  EncodedColorLutReference,
  OutputSafety,
  ColorGradeV2,
  ColorGrade,
  ColorPropertyScopeV2,
  ColorPropertyValueKindV2,
  ColorPropertyDescriptorV2,
} from './color.js';
export {
  IDENTITY_COLOR_ADJUSTMENTS,
  IDENTITY_COLOR_WHEEL,
  IDENTITY_COLOR_WHEELS,
  IDENTITY_COLOR_CURVES,
  COLOR_CURVE_SNAPSHOT_SAMPLES,
  HSL_BAND_IDS,
  IDENTITY_HSL_BANDS,
  COLOR_PROPERTY_DESCRIPTORS,
  createIdentityColorGrade,
  isColorGradeV2,
  findColorPropertyDescriptor,
  colorPropertyBinding,
  assertColorPropertyDescriptorCoverage,
  colorCurveToSnapshot,
  colorCurveFromSnapshot,
  normalizeColorCurvePoints,
  colorLutReferenceIdentity,
  encodeColorLutReference,
  decodeColorLutReference,
  isColorLutReferenceAvailable,
} from './color.js';
export type {
  AudioAutomationDescriptor,
  AudioBusPropertyId,
  AudioClipPropertyId,
} from './audio.js';
export {
  AUDIO_AUTOMATION_DESCRIPTORS,
  audioAutomationDescriptor,
  audioBusPropertyBinding,
  audioClipPropertyBinding,
  audioEffectPropertyBinding,
} from './audio.js';
export {
  readVideoMaskSourceMap,
  VIDEO_MASK_SOURCE_PLUGIN_KEY,
  validateJoyProjectV1,
  validateHtmlSceneDomOverrides,
  validateAnimationCurve,
  ANIMATABLE_PROPERTIES,
  DEFAULT_TRANSFORM_ANCHOR,
  transformAnchor,
} from './v1.js';
export type {
  PropertyOwnerKindV2,
  AnimationTimeDomainV2,
  PropertyBindingV2,
  DiscreteKeyV2,
  CurveSnapshotKeyV2,
  AnimationValueV2,
  PropertyAnimationV2,
} from './property-animation.js';
export {
  PROPERTY_OWNER_KINDS,
  PROPERTY_TIME_DOMAINS,
  canonicalBindingKey,
  normalizePropertyAnimations,
  validatePropertyAnimations,
} from './property-animation.js';
export type {
  NormalizedPropertyAnimationsV2,
  NormalizePropertyAnimationsResult,
  PropertyOwnerResolverV2,
} from './property-animation.js';
export type {
  CreativeCapability,
  CreativeArtifactKind,
  CreativeArtifactV2,
  ArtifactVersionV2,
  ArtifactContentRef,
  ArtifactProvenance,
  CreativeActorRef,
  TemporalBinding,
  WorkflowNodeStatus,
  WorkflowPortV2,
  WorkflowNodeV2,
  WorkflowEdgeV2,
  WorkflowGroupV2,
  WorkflowGraphV2,
  AgentAssignmentV2,
  NodeExecutionPolicyV2,
} from './creative.js';
export {
  ANY_PORT_TYPE,
  arePortsCompatible,
  CREATIVE_CAPABILITIES,
  ESCALATED_CAPABILITIES,
  CREATIVE_ARTIFACT_KINDS,
  RENDERABLE_ARTIFACT_KINDS,
  WORKFLOW_NODE_STATUSES,
  CREATIVE_ARTIFACT_SCHEMA_VERSION,
  WORKFLOW_GRAPH_SCHEMA_VERSION,
  EMPTY_WORKFLOW_GRAPH,
  isRenderableArtifactKind,
  selectRenderableArtifacts,
  validateTemporalBinding,
  validateArtifactContentRef,
  validateArtifactProvenance,
  validateCreativeArtifact,
  validateWorkflowGraph,
} from './creative.js';

export type { JoyProjectV2, AnyJoyProject } from './v2.js';
export { isJoyProjectV2, validateJoyProjectV2 } from './v2.js';

export type { JoyProjectV3, AnyJoyProjectV3 } from './v3.js';
export {
  LATEST_PROJECT_SCHEMA_VERSION,
  isJoyProjectV3,
  validateJoyProjectV3,
  validateAgentHtmlScenes,
} from './v3.js';

export type { LookInstance, LookInstancesV3 } from './living-look.js';
export {
  isLookBindingWritable,
  validateLookInstance,
  validateLookInstances,
} from './living-look.js';

export type { LookInstancesDocument } from './look-instances-document.js';
export {
  LOOK_INSTANCES_DOCUMENT_SCHEMA_VERSION,
  emptyLookInstancesDocument,
  validateLookInstancesDocument,
} from './look-instances-document.js';

export type {
  TimelineElementKind,
  TimelinePlacementKind,
  UniversalTimelineSource,
  UniversalTimelineItem,
  UniversalTimelineDocument,
  NormalizedUniversalTimelineItem,
  NormalizedUniversalTimeline,
} from './universal-timeline.js';
export {
  UNIVERSAL_TIMELINE_SCHEMA_VERSION,
  UNIVERSAL_TIMELINE_LATEST_SCHEMA_VERSION,
  TIMELINE_ELEMENT_KINDS,
  validateUniversalTimelineDocument,
  normalizeUniversalTimeline,
  universalTimelineForProject,
} from './universal-timeline.js';
export { projectUniversalRetime } from './universal-timeline-retime.js';
export { mixedElementTimelineFixture } from './universal-timeline-fixture.js';
export {
  addClassicCaptionTimelinePlacement,
  CLASSIC_CAPTION_ASSET_ID,
  CLASSIC_CAPTION_KIND_MAP_KEY,
  CLASSIC_CLIP_OBJECT_MAP_KEY,
} from './caption-timeline-placement.js';
export type { ClassicCaptionTimelinePlacement } from './caption-timeline-placement.js';

export type { DualLensFlags, FlagSource } from './dual-lens-flag.js';
export {
  DUAL_LENS_FLAG_KEY,
  DUAL_LENS_FLAGS_OFF,
  readDualLensFlags,
  projectWithoutDualLens,
  applyDualLensFlags,
} from './dual-lens-flag.js';

export type {
  MigrationReport,
  MigrationResult,
  V2MigrationReport,
  V2MigrationResult,
  V3MigrationReport,
  V3MigrationResult,
} from './migration.js';
export { migrateV0ToV1, migrateV1ToV2, migrateV2ToV3, migrateToLatest } from './migration.js';

export type {
  VoiceIdentity,
  ConsentRecord,
  ConsentCheckResult,
  VoiceStatus,
  ProviderVoiceRef,
} from './voice-identity.js';

// ============================================================================
// Semantic Project Snapshot V1 (WP-37 S1)
// ============================================================================

export type {
  ProjectRevisionId,
  EvidenceRefV1,
  SnapshotTruncationV1,
  SnapshotWarningV1,
  ScenePurposeV1,
  VisualCoverageV1,
  CaptionCoverageV1,
  NarrationSummaryV1,
  SemanticElementSummaryV1,
  SceneSummaryV1,
  BrandSummaryV1,
  TimelineSummaryV1,
  AssetSummaryV1,
  CapabilityStatus,
  SemanticProjectSnapshotV1,
  SnapshotOptions,
  SnapshotValidationResult,
} from './semantic-snapshot.js';

export {
  projectToSemanticSnapshot,
  validateSemanticProjectSnapshot,
  segmentCompositionIntoScenes,
} from './semantic-snapshot-impl.js';

// ==========================================================================
// Semantic Intelligence V1 (WP-37 S2)
// ==========================================================================

export type {
  IntelligenceSeverity,
  RuleId,
  IntelligenceEvidenceRefV1,
  IntelligenceRuleV1,
  BrandReadinessV1,
  SceneCoverageV1,
  ProjectReadinessV1,
  RuleCategory,
  KnownRuleId,
} from './semantic-intelligence.js';

export {
  KNOWN_RULE_IDS,
  computeBrandReadiness,
  computeSceneCoverages,
  computeProjectReadiness,
  computeSemanticIntelligence,
  getKnownRuleIds,
  getRuleDefinitions,
  getRuleDefinition,
  formatDurationUs,
} from './semantic-intelligence.js';

export { createEmptyEditorProject } from './editor-project-factory.js';

export {
  TEXT_TEMPLATES,
  estimateCenteredTextTopY,
  textTemplateById,
  textTemplateStyleForCanvas,
} from './text-template-catalog.js';
export type { TextTemplateV1 } from './text-template-catalog.js';
export { declaredProjectFontFamilies } from './project-font-family.js';
export {
  SPATIAL_CANVAS_NODE_KINDS,
  SPATIAL_CANVAS_EDGE_RELATIONS,
  isSpatialCanvasEdgeCompatible,
  validateSpatialCanvasDocumentV1,
  validateStoryboardData,
} from './spatial-canvas.js';
