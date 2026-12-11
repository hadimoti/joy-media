/**
 * @joy-media/render-ir — Renderer-independent evaluated scene description.
 *
 * WP-01.3 state: v1 visual nodes plus groups, and a separate editor-overlay contract.
 */
export const PACKAGE_NAME = '@joy-media/render-ir' as const;

export type {
  Rgba,
  Viewport,
  CropInsets,
  Transform2D,
  SpriteNode,
  VideoFrameNode,
  TextNode,
  TextSpan,
  TextFillIR,
  TextStrokeIR,
  TextShadowIR,
  TextGlowIR,
  GroupNode,
  TransitionNode,
  EffectKindIR,
  EffectInstanceIR,
  EffectNode,
  ColorGradeIR,
  GradeNode,
  RenderNode,
  VisualRenderNode,
  RenderFrameIR,
  EditorOverlayIR,
} from './model.js';
export { flattenRenderNodes, validateRenderFrameIR } from './model.js';
export type { TextPlateBounds } from './text-layout.js';
export type { NodeBounds, NodePoint, NodeRect } from './node-geometry.js';
export {
  DEFAULT_NODE_ORIGIN,
  cropNodeBox,
  frameToLocalPoint,
  isRotated,
  localToFramePoint,
  nodeBoundsContain,
  nodeBoundsFromBox,
  nodeOrigin,
  nodePivot,
  nodeRotationDeg,
  rotatePointAbout,
} from './node-geometry.js';
export {
  resolveLogicalTextAlign,
  resolveParagraphTextDirections,
  resolveTextDirection,
  textPlateBounds,
  resolveTextWrapWidth,
  TEXT_SAFE_AREA_MARGIN_FRACTION,
} from './text-layout.js';
export type {
  SceneClipPlaybackModeIR,
  SceneClipTakeIR,
  SceneClipTimingInput,
  SceneClipAncestorWindowIR,
  EvaluateSceneDocumentOptions,
  SceneClipTimingEvaluation,
  EvaluatedSceneNode3DIR,
  EvaluatedSceneCamera3DIR,
  EvaluatedSceneLight3DIR,
  EvaluatedSceneRig3DIR,
  EvaluatedScene3DIR,
  SceneClipFrameEvaluationResult,
} from './scene3d.js';
export {
  resolveSceneClipTimingAtRationalNumerator,
  evaluateSceneClipTiming,
  evaluateSceneDocumentAtSeconds,
  evaluateNestedSceneClipAtRationalFrame,
  evaluateSceneClipAtRationalFrame,
  evaluateSceneClipAtTimeUs,
} from './scene3d.js';
