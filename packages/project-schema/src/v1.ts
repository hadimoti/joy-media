/** Production-facing v1 project document subset (WP-01.1). */

import type {
  CompositionId,
  ProjectDiagnostic,
  TimelineLinkGroup,
  TimelineTrackFamily,
  TrackId,
  VideoClip,
} from './model.js';
import type { Rational, TimeUs } from './time.js';
import { clipTimeRange, rational } from './time.js';
import { isValidPlaybackRate, MAX_PLAYBACK_RATE, MIN_PLAYBACK_RATE } from './model.js';
import type { ColorGradeV2 } from './color.js';
import type { PropertyAnimationV2 } from './property-animation.js';
import type { CaptionClipStyleV2 } from './caption-style.js';
import { normalizeCaptionClipStyle } from './caption-style.js';
import type { TextDocumentV1, TextStyleV1 } from './text-style.js';
import { isContentFontFamily } from './content-fonts.js';
import { validatePropertyAnimations } from './property-animation.js';
import type { UniversalTimelineDocument } from './universal-timeline.js';
import { validateUniversalTimelineDocument } from './universal-timeline.js';
import type { TimelineTrackDeckDocument } from './timeline-track-deck.js';
import { validateTimelineTrackDeckDocument } from './timeline-track-deck.js';
import { validateBipedRigsV1 } from './biped-rig.js';
import type { BipedRigV1 } from './biped-rig.js';
import {
  isPortableSceneAssetPath,
  isValidSceneId,
  MALFORMED_UNICODE,
  MAX_SCENE_MATERIALS,
  MAX_SCENE_NODES,
  resolveSceneAssetReference,
  validateSceneAnimationsV1,
  validateSceneClipV1,
  validateSceneMaterialExtensions,
  validateSceneMeshesV1,
  validateSceneSkeletonsV1,
  type SceneAnimationClipV1,
  type SceneClipV1,
  type SceneMaterialV1,
  type SceneMeshGeometryV1,
  type SceneSkeletonV1,
  type SceneVector3,
} from './scene-validators.js';
export { isPortableSceneAssetPath, resolveSceneAssetReference };
export type { SceneVector3 };
import type { SpatialCanvasDocumentV1, StoryboardV1 } from './spatial-canvas.js';
import { validateSpatialCanvasDocumentV1, validateStoryboardData } from './spatial-canvas.js';

export type {
  StoryboardCharacterAttributionV1,
  StoryboardCharacterRefV1,
  StoryboardCardV1,
  StoryboardV1,
  SpatialCanvasNodeKindV1,
  SpatialCanvasEdgeRelationV1,
  SpatialCanvasViewportV1,
  SpatialCanvasTimeRefV1,
  SpatialCanvasNodeV1,
  SpatialCanvasGroupV1,
  SpatialCanvasEdgeV1,
  SpatialCanvasBoardV1,
  SpatialCanvasDocumentV1,
} from './spatial-canvas.js';

export type EffectParamValue =
  | number
  | string
  | boolean
  | readonly [number, number]
  | readonly [number, number, number]
  | readonly [number, number, number, number];

export interface EffectInstanceV1 {
  readonly id: string;
  readonly effectId: string;
  readonly enabled: boolean;
  readonly params: Readonly<Record<string, EffectParamValue>>;
  readonly animations?: Readonly<Partial<Record<string, AnimationCurveV1>>>;
  readonly label?: string;
}

export interface JoyProjectV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rootCompositionId: CompositionId;
  readonly settings: { readonly defaultLocale: string };
  readonly compositions: Readonly<Record<CompositionId, CompositionV1>>;
  /** Preserved inert timeline link metadata; it does not enable linked edits. */
  readonly linkGroups?: readonly TimelineLinkGroup[];
  readonly assets: Readonly<Record<string, AssetRecordV1>>;
  readonly storyboard?: StoryboardV1;
  readonly spatialCanvas?: SpatialCanvasDocumentV1;
  /** Editable 3D scenes, independent of the evaluated frame render IR. */
  readonly sceneDocuments?: Readonly<Record<string, SceneDocumentV1>>;
  /** Live timeline SceneClip bindings referencing `sceneDocuments`. */
  readonly sceneClips?: Readonly<Record<string, SceneClipV1>>;
  /** Font declarations bind to a specific asset identity; they do not establish storage ownership. */
  readonly projectFonts?: Readonly<
    Record<string, { readonly assetId: string; readonly sha256: string }>
  >;
  readonly variables: Readonly<Record<string, JsonValue>>;
  readonly markers: readonly MarkerV1[];
  /** Visual objects are first-class project data, addressed globally by id. */
  readonly visualObjects: Readonly<Record<string, VisualObjectV1>>;
  /** Structured language data (§20.5); caption clips reference documents by id. */
  readonly captionDocuments: Readonly<Record<string, CaptionDocumentV1>>;
  /** Namespaced JSON only; plugin runtime objects never enter the project. */
  readonly pluginData: Readonly<Record<string, JsonValue>>;
  /** Optional durable audio graph (mixer / buses / FX). */
  readonly audio?: ProjectAudioV1;
  /** Optional master color grade (DaVinci-lite). */
  readonly colorGrade?: ColorGradeV1 | ColorGradeV2;
  /** Optional clip-local grades keyed by timeline clip id. */
  readonly clipColorGrades?: Readonly<Record<string, ColorGradeV2>>;
  /** Optional clip-junction transitions. */
  readonly transitions?: readonly TransitionV1[];
  /** Last chosen export preset id. */
  readonly exportPreset?: ExportPresetId;
  /**
   * Optional universal property animations (WP34-05), keyed by an animation id.
   * Each entry addresses a target via a stable `ownerKind`/`ownerId`/`propertyId`
   * binding and carries a discriminated curve/value. Absent = none. Cross-checks
   * (owner existence, canonical ids, ranges, key ordering) land in WP34-06.
   */
  readonly propertyAnimations?: Readonly<Record<string, PropertyAnimationV2>>;
  /** Versioned universal Timeline bindings; absent means legacy projection. */
  readonly universalTimeline?: UniversalTimelineDocument;
  /** Optional validated projection of the editor's universal row deck. */
  readonly timelineTrackDeck?: TimelineTrackDeckDocument;
}

export interface VisualObjectTransformV1 {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
  readonly opacity: number;
  /**
   * Depth offset from the composition's z=0 plane (§36 P10, ADR-0015). Absent
   * means 0 — a depth-only "2.5D" value with no per-layer 3D tilt; it only has
   * a visual effect when a composition has an `activeCameraId`.
   */
  readonly positionZ?: number;
  /**
   * The anchor point (T-M05b, ADR-0046 section 5.8): the point the element
   * turns about, as a fraction of its drawn (cropped) box, 0 at the left (top)
   * edge and 1 at the right (bottom) edge. Values from -1 through 2 are
   * allowed. Absent means 0.5, the centre, which
   * is where every element turned before v1.1.1, so older projects draw and
   * export exactly as before. It never moves the element by itself (with
   * rotation 0 it changes nothing) and it is not animatable.
   */
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly crop: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
}

/** The anchor fraction an element has when its transform carries none: the centre. */
export const DEFAULT_TRANSFORM_ANCHOR = 0.5;

/** The anchor point of a transform as fractions of its box (absent means the centre). */
export function transformAnchor(transform: Pick<VisualObjectTransformV1, 'anchorX' | 'anchorY'>): {
  readonly x: number;
  readonly y: number;
} {
  return {
    x: transform.anchorX ?? DEFAULT_TRANSFORM_ANCHOR,
    y: transform.anchorY ?? DEFAULT_TRANSFORM_ANCHOR,
  };
}

/** Universal animatable transform channels (§20.3, extended by ADR-0015); each maps to a scalar curve. */
export type AnimatablePropertyV1 =
  'x' | 'y' | 'scaleX' | 'scaleY' | 'rotationDeg' | 'opacity' | 'positionZ';

export const ANIMATABLE_PROPERTIES: readonly AnimatablePropertyV1[] = [
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotationDeg',
  'opacity',
  'positionZ',
];

/** Interpolation of the segment *leaving* a keyframe toward the next one. */
export type KeyframeInterpolationV1 = 'hold' | 'linear' | 'eased' | 'bezier';

/**
 * Cubic-bezier temporal easing handles in normalized segment space: `x` is the
 * time fraction in [0, 1], `y` the value fraction. Required only for the
 * `'bezier'` interpolation mode.
 */
export interface BezierHandlesV1 {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface Vec2 {
  readonly x: number;
  readonly y: number;
}

export interface SpatialKeyframe {
  readonly timeUs: TimeUs;
  readonly point: Vec2;
  readonly interpolation: KeyframeInterpolationV1;
  readonly bezier?: BezierHandlesV1;
  readonly outTangent?: Vec2;
  readonly inTangent?: Vec2;
}

export interface KeyframeV1 {
  /** Object-local (composition-local) time, integer microseconds. */
  readonly timeUs: TimeUs;
  readonly value: number;
  readonly interpolation: KeyframeInterpolationV1;
  /** Present iff `interpolation === 'bezier'`. */
  readonly bezier?: BezierHandlesV1;
}

/** A scalar animation curve: at least one keyframe, strictly increasing in time. */
export interface AnimationCurveV1 {
  readonly keyframes: readonly KeyframeV1[];
}

/** A durable 2D spatial path (P14.2). */
export interface SpatialPathV1 {
  readonly keyframes: readonly SpatialKeyframe[];
}

/** Basic motion blur (§20.3): a shutter interval sampled at a quality level. */
export interface MotionBlurV1 {
  readonly enabled: boolean;
  /** Shutter opening in degrees, [0, 360]; 180 is the film-standard half-frame. */
  readonly shutterAngleDeg: number;
  /** Sample count across the shutter interval; the quality knob, integer >= 1. */
  readonly samples: number;
}

/**
 * A depth-only 2.5D camera's own parameters (ADR-0015). Position/roll reuse the
 * object's ordinary transform (`x`, `y`, `positionZ`, `rotationDeg`); this only
 * carries the field of view. Deliberately no yaw/pitch — see ADR-0015.
 */
export interface CameraParamsV1 {
  /** Vertical field of view in degrees, exclusive of (0, 170]. */
  readonly fieldOfViewDeg: number;
}

export interface HtmlSceneTextRunOverrideV1 {
  readonly from: number;
  readonly to: number;
  readonly style: Readonly<Record<string, string>>;
}

/** Non-destructive DOM override for a layer inside an `openfilm-0.1` HTML scene. */
export interface HtmlSceneDomOverrideV1 {
  /** CSS selector identifying target element(s) inside the scene document. */
  readonly at: string;
  /** Optional 0-based index when `at` matches multiple elements. */
  readonly n?: number | undefined;
  readonly translatePx?: readonly [number, number] | undefined;
  readonly scale?: number | readonly [number, number] | undefined;
  readonly rotateDeg?: number | undefined;
  readonly style?: Readonly<Record<string, string>> | undefined;
  readonly text?: string | undefined;
  readonly runs?: readonly HtmlSceneTextRunOverrideV1[] | undefined;
  readonly hidden?: boolean | undefined;
  readonly locked?: boolean | undefined;
}

/** Agent-authored freeform HTML scene (`openfilm-0.1`, driven by `window.film.frame(t)`). */
export interface AgentHtmlSceneRecordV1 {
  readonly id: string;
  readonly title: string;
  readonly runtime: 'openfilm-0.1';
  /** Relative entry path inside `<project>/scenes/<sceneId>/` (default `'index.html'`), or inline snapshot for single-file `.joyproj` portability. */
  readonly entryPath: string;
  readonly inlineFiles?: Readonly<Record<string, string>> | undefined;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly durationUs: number;
  readonly transparentBackground: boolean;
  readonly contentRevision: number;
  readonly updatedAtIso: string;
}

/**
 * A visual object. `kind: 'null'` is a controller ("null object"): it renders
 * nothing but contributes a transform that its children inherit (§20.3
 * parenting). `kind: 'camera'` is a depth-only 2.5D camera controller (ADR-0015):
 * it renders nothing but its resolved transform + `camera` params drive
 * perspective projection for a composition's `activeCameraId`. `kind: 'html-scene'`
 * references a first-party or packaged HTML scene (`scenePackageId`) for
 * Monitor/export (P04). `parentId` links an object to its parent for transform
 * inheritance; the graph must stay acyclic.
 */
export interface VisualObjectV1 {
  readonly id: string;
  readonly kind: 'image' | 'text' | 'shape' | 'null' | 'camera' | 'html-scene';
  readonly transform: VisualObjectTransformV1;
  /** Optional per-channel keyframe curves; a present channel overrides the static value (§20.3). */
  readonly animations?: Readonly<Partial<Record<AnimatablePropertyV1, AnimationCurveV1>>>;
  /**
   * Optional per-channel restricted expressions (§20.3, ADR-0015): source text
   * evaluated by `@joy-media/expression-core`. A present channel overrides its
   * keyframe curve/static value when it evaluates cleanly; project-schema only
   * checks the shape here (non-empty string) since it cannot depend on the
   * expression engine (§9.1 — dependency points inward). Compile/cycle
   * validity is enforced at command time (`object.setExpression`); a stored
   * expression that fails to compile or evaluate always falls back safely at
   * evaluation time rather than breaking the render.
   */
  readonly expressions?: Readonly<Partial<Record<AnimatablePropertyV1, string>>>;
  /** Optional durable 2D spatial path (P14.2). */
  readonly spatialPath?: SpatialPathV1;
  /** Parent object id for transform inheritance; must reference an existing, non-cyclic object. */
  readonly parentId?: string;
  readonly motionBlur?: MotionBlurV1;
  readonly assetId?: string;
  readonly text?: string;
  /** Structured editable text; absent legacy text is normalized at render time. */
  readonly textDocument?: TextDocumentV1;
  /** Base typography/effects for `textDocument` runs. */
  readonly textStyle?: TextStyleV1;
  readonly shape?: 'rectangle' | 'ellipse';
  /** Optional solid fill hex color (`#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`) when `kind === 'shape'`. */
  readonly fillColor?: string;
  /** Optional explicit width in canvas pixels when `kind === 'shape'`. */
  readonly width?: number;
  /** Optional explicit height in canvas pixels when `kind === 'shape'`. */
  readonly height?: number;
  /** Present iff `kind === 'camera'` (ADR-0015). */
  readonly camera?: CameraParamsV1;
  /** Present iff `kind === 'html-scene'` — first-party or package scene id (P04). */
  readonly scenePackageId?: string;
  /** Optional agent-authored freeform HTML scene id (`openfilm-0.1`, referencing `JoyProjectV3.agentHtmlScenes`). */
  readonly agentSceneId?: string | undefined;
  /** Optional non-destructive DOM overrides applied post-frame inside `openfilm-0.1` HTML scenes. */
  readonly domOverrides?: readonly HtmlSceneDomOverrideV1[] | undefined;
  /** Applied visual effects (P16). Stable per-instance IDs; order = application order. */
  readonly effects?: readonly EffectInstanceV1[];
}

export interface CompositionV1 {
  readonly id: CompositionId;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly pixelAspectRatio: Rational;
  readonly frameRate: Rational;
  readonly durationUs: TimeUs;
  readonly background: string;
  readonly tracks: readonly TrackV1[];
  /** The `kind: 'camera'` object driving this composition's projection (ADR-0015); absent = no camera. */
  readonly activeCameraId?: string;
}

export interface TrackV1 {
  readonly id: TrackId;
  readonly kind: 'video' | 'audio' | 'caption' | 'object' | 'control';
  /** Explicit compatibility family for professional timeline layout. */
  readonly family?: TimelineTrackFamily;
  readonly name: string;
  readonly order: number;
  readonly enabled: boolean;
  readonly locked: boolean;
  /** Durable solo selection; absent means not soloed. */
  readonly solo?: boolean;
  readonly clips: readonly ClipV1[];
}

interface ClipV1Base {
  readonly id: string;
  readonly startUs: TimeUs;
  readonly durationUs: TimeUs;
}

export interface VideoClipV1 extends ClipV1Base {
  readonly kind: 'video';
  readonly assetId: string;
  readonly sourceInUs: TimeUs;
  /** Optional; omit = 1×. `0` = freeze/hold. Otherwise `0.1…8`. */
  readonly playbackRate?: number;
  /** Source time runs backward from `sourceInUs` while rate remains positive. */
  readonly reversed?: boolean;
}

export interface CompositionClipV1 extends ClipV1Base {
  readonly kind: 'composition';
  readonly compositionId: CompositionId;
  readonly childOffsetUs: TimeUs;
}

/**
 * Caption clip: places a caption document on a caption track. Document times
 * are clip-relative — moving the clip moves every cue with it.
 */
export interface CaptionClipV1 extends ClipV1Base {
  readonly kind: 'caption';
  readonly captionDocumentId: string;
  /** Optional per-clip appearance; absent preserves legacy document-template rendering. */
  readonly style?: CaptionClipStyleV2;
}

export type ClipV1 = VideoClipV1 | CompositionClipV1 | CaptionClipV1;

/**
 * Caption model (§20.5): captions are structured language data before they are
 * graphics. Words are the immutable source tokens, addressed by id at document
 * level; segments group word ids and may carry a display-text override without
 * ever mutating the tokens themselves (§20.5 "AI edits must preserve source
 * text and timing history").
 */
export interface CaptionWordV1 {
  readonly id: string;
  readonly text: string;
  /** Clip-relative time, end-exclusive like every other durable range. */
  readonly startUs: TimeUs;
  readonly endUs: TimeUs;
  /** Recognition confidence in [0, 1] when a transcription provider supplied it. */
  readonly confidence?: number;
  readonly speakerId?: string;
}

export interface CaptionSegmentV1 {
  readonly id: string;
  readonly startUs: TimeUs;
  readonly endUs: TimeUs;
  /** Ordered references into the document's word table. */
  readonly wordIds: readonly string[];
  /** Edited display text; source tokens in `wordIds` stay untouched. */
  readonly textOverride?: string;
  readonly speakerId?: string;
}

export interface CaptionSpeakerV1 {
  readonly id: string;
  readonly name: string;
}

/**
 * Evidence captured when a transcript was placed. The asset record is metadata,
 * not proof of the bytes read by the speech worker. It cannot authorize a trim.
 * Snapshots remain in the document after later edits so staleness is detectable.
 */
export interface CaptionTranscriptSourceV1 {
  readonly version: 1 | 2;
  /** Version 2 records all current contiguous timeline fragments of the same source. */
  readonly fragments?: readonly VideoClip[];
  readonly sourceBytes: 'unverified';
  /** Worker observation; independently verify the saved original before use. */
  readonly workerSource?: {
    readonly version: 1;
    readonly jobId: string;
    readonly assetId: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly editorProjectId: string;
  readonly timelineProjectId: string;
  readonly visualProjectId: string;
  readonly controlPlaneProjectId: string;
  readonly compositionId: string;
  readonly documentId: string;
  readonly media: {
    readonly trackId: string;
    readonly clip: VideoClip;
    readonly sourceEndUs: TimeUs;
    readonly asset: Pick<AssetRecordV1, 'id' | 'kind' | 'sha256' | 'bytes' | 'originalIdentity'>;
  };
  readonly caption: {
    readonly visualTrackId: string;
    readonly timelineTrackId: string;
    readonly visualClip: CaptionClipV1;
    readonly timelineClip: VideoClip;
  };
  readonly language: string;
  readonly speakers: readonly CaptionSpeakerV1[];
  readonly sourceWords: Readonly<Record<string, CaptionWordV1>>;
  readonly placedWords: Readonly<Record<string, CaptionWordV1>>;
  readonly placedSegments: readonly CaptionSegmentV1[];
}

export interface CaptionDocumentV1 {
  readonly id: string;
  /** BCP-47 language tag, e.g. "fa-IR". */
  readonly language: string;
  /** 'auto' resolves from the first strong directional character at layout time. */
  readonly direction: 'ltr' | 'rtl' | 'auto';
  readonly speakers: readonly CaptionSpeakerV1[];
  readonly words: Readonly<Record<string, CaptionWordV1>>;
  readonly segments: readonly CaptionSegmentV1[];
  /** Style/animation registries land with WP-03.3; references stay stable now. */
  readonly styleRef?: string;
  readonly animationRef?: string;
  /** Historical placement evidence; absent for captions without a known source. */
  readonly transcriptSource?: CaptionTranscriptSourceV1;
  /** Normalized provider/model record; never provider-specific runtime data. */
  readonly provenance?: {
    readonly providerId: string;
    readonly modelId: string;
    readonly createdAt: string;
  };
}

export interface AssetRecordV1 {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'image' | 'lut' | 'other';
  readonly displayName: string;
  /** Safe integrity metadata copied from the owner catalog when available. */
  readonly sha256?: string;
  readonly bytes?: number;
  /** A missing imported original whose bytes have no recorded cryptographic identity. */
  readonly originalIdentity?: { readonly state: 'unresolved-import' };
  readonly descriptor?: AssetDescriptorV1;
  /** Reproducibility record for provider/Worker-generated media. */
  readonly generationProvenance?: GenerationProvenanceV1;
}

/** IDs in this namespace must not resolve through an unscoped local source registry. */
export function isUnresolvedImportAssetId(id: string): boolean {
  return id.startsWith('unresolved-import-');
}

/** Asset kinds that describe metadata or color controls rather than source files. */
export const NON_FILE_ASSET_KINDS: ReadonlySet<AssetRecordV1['kind']> = new Set(['lut', 'other']);

export interface AssetDescriptorV1 {
  readonly mimeType: string;
  readonly durationUs?: number;
  readonly width?: number;
  readonly height?: number;
  readonly animation?: AnimationDescriptorV1;
}

export interface AnimationDescriptorV1 {
  readonly frameCount: number;
  readonly cycleDurationUs: number;
  /** Zero means the source declares infinite looping. */
  readonly loopCount: number;
  readonly hasAlpha: boolean;
}

export interface GenerationProvenanceV1 {
  readonly providerId: string;
  readonly modelId: string;
  readonly modelVersion: string;
  readonly prompt: string;
  readonly seed?: string | number;
  readonly inputAssetHashes: readonly string[];
  readonly parameters: JsonValue;
  readonly generatedAssetId: string;
  readonly cost?: {
    readonly amount: string;
    readonly currency: string;
  };
  readonly createdAt: string;
}

export interface MarkerV1 {
  readonly id: string;
  readonly timeUs: TimeUs;
  readonly label: string;
  readonly color?: string;
  readonly kind?: 'marker' | 'chapter';
}

export interface ProjectAudioClipV1 {
  /** Optional processed/generated source replacing the clip's authored audio. */
  readonly sourceAssetId?: string;
  readonly gain: number;
  readonly pan: number;
  readonly mute: boolean;
  readonly solo: boolean;
  readonly fadeInUs?: number;
  readonly fadeOutUs?: number;
}

export interface ProjectAudioBusV1 {
  readonly id: string;
  readonly name: string;
  readonly gain: number;
  readonly pan: number;
  readonly mute: boolean;
  readonly solo: boolean;
  readonly inputs: readonly string[];
  readonly track?: { readonly compositionId: string; readonly trackId: string };
  /** Persisted sample-peak limiter setting for the selected master bus. */
  readonly masterLimiter?: {
    readonly enabled: boolean;
    /** Sample-peak ceiling in dBFS, from -120 through 0. */
    readonly ceiling: number;
    /** Non-negative whole microseconds. */
    readonly releaseUs: number;
  };
}

export interface ProjectAudioEffectV1 {
  readonly id: string;
  readonly targetId: string;
  readonly effect: JsonValue;
}

export interface ProjectAudioV1 {
  readonly clips: Readonly<Record<string, ProjectAudioClipV1>>;
  readonly buses: readonly ProjectAudioBusV1[];
  readonly effects: readonly ProjectAudioEffectV1[];
}

export interface ColorGradeV1 {
  readonly lift: number;
  readonly gamma: number;
  readonly gain: number;
  readonly saturation: number;
  readonly lutId?: 'none' | 'rec709' | 'contrast';
}

/**
 * Clip-junction transition. `type` is a registry id from `@joy-media/transition-shaders`
 * (`gl:*` and `joy:*`). The removed ids `dissolve` | `wipe` | `slide` are still accepted and
 * open as `gl:fade` | `gl:wipeLeft` | `gl:Directional`.
 */
export interface TransitionV1 {
  readonly id: string;
  readonly trackId: string;
  readonly leftClipId: string;
  readonly rightClipId: string;
  readonly type: string;
  readonly durationUs: TimeUs;
  /**
   * Optional numeric overrides for gl-transition uniforms. A vector uniform is stored one number
   * per component: `direction.x`, `direction.y`, or `bgcolor.r` … `bgcolor.a`.
   */
  readonly params?: Readonly<Record<string, number>>;
}

export type ExportPresetId =
  | 'social-h264-aac'
  | 'reels-1080'
  | 'shorts-1080'
  | 'youtube-1080'
  | 'high-bitrate'
  | 'tiktok-1080'
  | 'instagram-feed-4x5'
  | 'square-1080'
  | 'landscape-4k'
  | 'custom';

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface SceneNodeV1 {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly translation: SceneVector3;
  readonly rotation: SceneVector3;
  readonly scale: SceneVector3;
  readonly model?: string;
  readonly meshId?: string;
  readonly materialId?: string;
  readonly camera?: {
    readonly verticalFovDeg: number;
    readonly near: number;
    readonly far: number;
    readonly projection?: 'perspective' | 'orthographic';
    readonly orthoHeight?: number;
    readonly focalLengthMm?: number;
    readonly sensorHeightMm?: number;
    readonly target?: SceneVector3;
  };
  readonly light?: {
    readonly kind: 'ambient' | 'point' | 'directional';
    readonly color: SceneVector3;
    readonly intensity: number;
  };
}
export interface SceneDocumentV1 {
  readonly version: 1;
  readonly id: string;
  readonly activeCameraNodeId?: string | null;
  readonly nodes: Readonly<Record<string, SceneNodeV1>>;
  readonly materials: Readonly<Record<string, SceneMaterialV1>>;
  readonly meshes?: Readonly<Record<string, SceneMeshGeometryV1>>;
  readonly rigs?: readonly BipedRigV1[];
  readonly skeletons?: readonly SceneSkeletonV1[];
  readonly animations?: readonly SceneAnimationClipV1[];
}

/** Validate known v1 fields without stripping unknown data; unsupported versions fail closed. */
export function validateSceneDocumentV1(value: unknown): boolean {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isValidSceneId(value.id) ||
    !isRecord(value.nodes) ||
    !isRecord(value.materials)
  )
    return false;
  const nodeIds = Object.keys(value.nodes);
  const materialIds = Object.keys(value.materials);
  if (nodeIds.length > MAX_SCENE_NODES || materialIds.length > MAX_SCENE_MATERIALS) return false;
  if (value.meshes !== undefined && !validateSceneMeshesV1(value.meshes)) return false;
  const meshesRecord = isRecord(value.meshes) ? value.meshes : undefined;
  const vector = (v: unknown): boolean =>
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n: unknown) => typeof n === 'number' && Number.isFinite(n));
  for (const id of nodeIds) {
    const node = value.nodes[id];
    if (
      !isValidSceneId(id) ||
      !isRecord(node) ||
      node.id !== id ||
      !isNonEmptyString(node.name) ||
      MALFORMED_UNICODE.test(node.name) ||
      (node.parentId !== null &&
        (typeof node.parentId !== 'string' || !Object.hasOwn(value.nodes, node.parentId))) ||
      !vector(node.translation) ||
      !vector(node.rotation) ||
      !vector(node.scale) ||
      (node.model !== undefined &&
        (!isPortableSceneAssetPath(node.model) || !/\.(gltf|glb)$/i.test(node.model))) ||
      (node.meshId !== undefined &&
        (typeof node.meshId !== 'string' ||
          meshesRecord === undefined ||
          !Object.hasOwn(meshesRecord, node.meshId))) ||
      (node.materialId !== undefined &&
        (typeof node.materialId !== 'string' || !Object.hasOwn(value.materials, node.materialId)))
    )
      return false;
    if (
      node.camera !== undefined &&
      (!isRecord(node.camera) ||
        typeof node.camera.verticalFovDeg !== 'number' ||
        !Number.isFinite(node.camera.verticalFovDeg) ||
        node.camera.verticalFovDeg <= 0 ||
        node.camera.verticalFovDeg >= 180 ||
        typeof node.camera.near !== 'number' ||
        !Number.isFinite(node.camera.near) ||
        node.camera.near <= 0 ||
        typeof node.camera.far !== 'number' ||
        !Number.isFinite(node.camera.far) ||
        node.camera.far <= node.camera.near ||
        (node.camera.projection !== undefined &&
          node.camera.projection !== 'perspective' &&
          node.camera.projection !== 'orthographic') ||
        (node.camera.orthoHeight !== undefined &&
          (typeof node.camera.orthoHeight !== 'number' ||
            !Number.isFinite(node.camera.orthoHeight) ||
            node.camera.orthoHeight <= 0)) ||
        (node.camera.focalLengthMm !== undefined &&
          (typeof node.camera.focalLengthMm !== 'number' ||
            !Number.isFinite(node.camera.focalLengthMm) ||
            node.camera.focalLengthMm <= 0)) ||
        (node.camera.sensorHeightMm !== undefined &&
          (typeof node.camera.sensorHeightMm !== 'number' ||
            !Number.isFinite(node.camera.sensorHeightMm) ||
            node.camera.sensorHeightMm <= 0)) ||
        (node.camera.target !== undefined && !vector(node.camera.target)))
    )
      return false;
    if (
      node.light !== undefined &&
      (!isRecord(node.light) ||
        !['ambient', 'point', 'directional'].includes(String(node.light.kind)) ||
        !vector(node.light.color) ||
        typeof node.light.intensity !== 'number' ||
        !Number.isFinite(node.light.intensity) ||
        node.light.intensity < 0)
    )
      return false;
  }
  if (value.activeCameraNodeId !== undefined && value.activeCameraNodeId !== null) {
    if (
      typeof value.activeCameraNodeId !== 'string' ||
      !Object.hasOwn(value.nodes, value.activeCameraNodeId)
    ) {
      return false;
    }
    const camNode = value.nodes[value.activeCameraNodeId];
    if (!isRecord(camNode) || camNode.camera === undefined) return false;
  }
  // Every node is fully checked above; mark completed paths so each edge is visited once.
  const completed = new Set<string>();
  for (const id of nodeIds) {
    const path = new Set<string>();
    let current: string | null = id;
    while (current !== null && !completed.has(current)) {
      if (path.has(current)) return false;
      path.add(current);
      current = (value.nodes[current] as { parentId: string | null }).parentId;
    }
    for (const visited of path) completed.add(visited);
  }
  for (const id of materialIds) {
    const material = value.materials[id];
    if (
      !isValidSceneId(id) ||
      !isRecord(material) ||
      !vector(material.color) ||
      !validateSceneMaterialExtensions(material)
    )
      return false;
  }
  if (value.rigs !== undefined && !validateBipedRigsV1(value.rigs, value.nodes)) return false;
  if (value.skeletons !== undefined && !validateSceneSkeletonsV1(value.skeletons, value.nodes))
    return false;
  if (
    value.animations !== undefined &&
    !validateSceneAnimationsV1(value.animations, value.nodes, value.rigs, value.skeletons)
  )
    return false;
  return true;
}

/** Runtime diagnostics for untrusted JSON; this boundary is intentionally dependency-free. */
export function validateJoyProjectV1(value: unknown): ProjectDiagnostic[] {
  const diagnostics: ProjectDiagnostic[] = [];
  if (!isRecord(value))
    return [diagnostic('PROJECT_SCHEMA_V1_NOT_OBJECT', 'project must be an object', '')];
  if (value.schemaVersion !== 1)
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VERSION', 'schemaVersion must be 1', 'schemaVersion'),
    );
  if (!isNonEmptyString(value.id))
    diagnostics.push(diagnostic('PROJECT_SCHEMA_V1_ID', 'id must be a non-empty string', 'id'));
  if (!isNonEmptyString(value.title))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_TITLE', 'title must be a non-empty string', 'title'),
    );
  if (!isNonEmptyString(value.rootCompositionId))
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_ROOT',
        'rootCompositionId must be a non-empty string',
        'rootCompositionId',
      ),
    );
  if (!isRecord(value.compositions))
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_COMPOSITIONS',
        'compositions must be an object',
        'compositions',
      ),
    );
  if (
    isRecord(value.compositions) &&
    isNonEmptyString(value.rootCompositionId) &&
    value.compositions[value.rootCompositionId] === undefined
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_ROOT',
        'rootCompositionId must exist in compositions',
        'rootCompositionId',
      ),
    );
  }
  const captionDocumentIds = new Set<string>(
    isRecord(value.captionDocuments) ? Object.keys(value.captionDocuments) : [],
  );
  if (isRecord(value.compositions)) {
    for (const [compositionId, composition] of Object.entries(value.compositions)) {
      validateComposition(
        composition,
        `compositions.${compositionId}`,
        diagnostics,
        captionDocumentIds,
      );
    }
  }
  if (!isRecord(value.assets))
    diagnostics.push(diagnostic('PROJECT_SCHEMA_V1_ASSETS', 'assets must be an object', 'assets'));
  else {
    for (const [assetId, asset] of Object.entries(value.assets))
      validateAsset(asset, `assets.${assetId}`, assetId, diagnostics);
  }
  if (value.storyboard !== undefined) {
    diagnostics.push(...validateStoryboardData(value.storyboard, value.assets, 'storyboard'));
  }
  if (value.spatialCanvas !== undefined) {
    diagnostics.push(
      ...validateSpatialCanvasDocumentV1(value.spatialCanvas, value.assets, 'spatialCanvas'),
    );
  }
  const projectFontFamilies = new Set<string>();
  if (value.projectFonts !== undefined) {
    if (!isRecord(value.projectFonts)) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_PROJECT_FONT',
          'projectFonts must be an object',
          'projectFonts',
        ),
      );
    } else {
      for (const [fontId, font] of Object.entries(value.projectFonts)) {
        const asset =
          isRecord(font) &&
          typeof font.assetId === 'string' &&
          isRecord(value.assets) &&
          Object.hasOwn(value.assets, font.assetId)
            ? value.assets[font.assetId]
            : undefined;
        if (
          !isNonEmptyString(fontId) ||
          !isRecord(font) ||
          !isJsonValue(font) ||
          (Object.hasOwn(font, 'url') && font.url !== undefined) ||
          !isNonEmptyString(font.assetId) ||
          typeof font.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(font.sha256) ||
          !isRecord(asset) ||
          asset.id !== font.assetId ||
          asset.kind !== 'other' ||
          asset.sha256 !== font.sha256 ||
          !Number.isSafeInteger(asset.bytes) ||
          Number(asset.bytes) < 12 ||
          Number(asset.bytes) > 20 * 1024 * 1024 ||
          isUnresolvedImportAssetId(font.assetId) ||
          asset.originalIdentity !== undefined ||
          !isRecord(asset.descriptor) ||
          !['font/ttf', 'font/otf', 'font/woff', 'font/woff2'].includes(
            String(asset.descriptor.mimeType),
          )
        ) {
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_PROJECT_FONT',
              'font must reference an identified, bounded font asset',
              `projectFonts.${fontId}`,
            ),
          );
        } else {
          projectFontFamilies.add(`joy-project-${font.sha256}`);
        }
      }
    }
  }
  // Older documents need not contain audio or a limiter. Validate only the
  // optional limiter here; existing audio graphs retain their legacy handling.
  if (isRecord(value.audio) && Array.isArray(value.audio.buses)) {
    value.audio.buses.forEach((bus: unknown, index: number) => {
      if (!isRecord(bus)) return;
      if (
        bus.track !== undefined &&
        (!isRecord(bus.track) ||
          !isNonEmptyString(bus.track.compositionId) ||
          !isNonEmptyString(bus.track.trackId))
      ) {
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_AUDIO_TRACK',
            'track binding must contain non-empty composition and track ids',
            `audio.buses.${index}.track`,
          ),
        );
      }
      if (bus.masterLimiter === undefined) return;
      const limiter = bus.masterLimiter;
      const path = `audio.buses.${index}.masterLimiter`;
      if (!isRecord(limiter)) {
        diagnostics.push(
          diagnostic('PROJECT_SCHEMA_V1_MASTER_LIMITER', 'master limiter must be an object', path),
        );
        return;
      }
      if (typeof limiter.enabled !== 'boolean')
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_MASTER_LIMITER',
            'enabled must be a boolean',
            `${path}.enabled`,
          ),
        );
      if (
        typeof limiter.ceiling !== 'number' ||
        !Number.isFinite(limiter.ceiling) ||
        limiter.ceiling < -120 ||
        limiter.ceiling > 0
      )
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_MASTER_LIMITER',
            'ceiling must be finite and between -120 and 0 dBFS',
            `${path}.ceiling`,
          ),
        );
      if (!Number.isSafeInteger(limiter.releaseUs) || Number(limiter.releaseUs) < 0)
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_MASTER_LIMITER',
            'releaseUs must be a non-negative safe integer',
            `${path}.releaseUs`,
          ),
        );
    });
  }
  if (value.colorGrade !== undefined)
    validateColorGrade(value.colorGrade, 'colorGrade', diagnostics);
  if (value.clipColorGrades !== undefined) {
    if (!isRecord(value.clipColorGrades)) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_COLOR_GRADE',
          'clipColorGrades must be an object keyed by clip id',
          'clipColorGrades',
        ),
      );
    } else {
      for (const [clipId, grade] of Object.entries(value.clipColorGrades))
        validateColorGrade(grade, `clipColorGrades.${clipId}`, diagnostics);
    }
  }
  if (!isRecord(value.variables))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VARIABLES', 'variables must be an object', 'variables'),
    );
  if (!Array.isArray(value.markers))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_MARKERS', 'markers must be an array', 'markers'),
    );
  if (!isRecord(value.visualObjects))
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_VISUAL_OBJECTS',
        'visualObjects must be an object',
        'visualObjects',
      ),
    );
  else {
    for (const [objectId, object] of Object.entries(value.visualObjects))
      validateVisualObject(object, `visualObjects.${objectId}`, diagnostics, projectFontFamilies);
    validateObjectParenting(value.visualObjects, diagnostics);
    if (isRecord(value.compositions))
      validateActiveCameras(value.compositions, value.visualObjects, diagnostics);
  }
  if (!isRecord(value.captionDocuments))
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_CAPTION_DOCUMENTS',
        'captionDocuments must be an object',
        'captionDocuments',
      ),
    );
  else {
    for (const [documentId, document] of Object.entries(value.captionDocuments))
      validateCaptionDocument(document, `captionDocuments.${documentId}`, diagnostics);
  }
  if (!isRecord(value.pluginData))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_PLUGIN_DATA', 'pluginData must be an object', 'pluginData'),
    );
  if (value.sceneDocuments !== undefined) {
    if (
      !isRecord(value.sceneDocuments) ||
      Object.entries(value.sceneDocuments).some(
        ([id, scene]) => !validateSceneDocumentV1(scene) || !isRecord(scene) || scene.id !== id,
      )
    )
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_SCENES',
          'scene documents must be valid v1 scenes keyed by id',
          'sceneDocuments',
        ),
      );
  }
  if (value.sceneClips !== undefined) {
    const sceneDocs = isRecord(value.sceneDocuments) ? value.sceneDocuments : undefined;
    if (
      !isRecord(value.sceneClips) ||
      Object.entries(value.sceneClips).some(
        ([id, clip]) => !validateSceneClipV1(clip, id, sceneDocs),
      )
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_SCENE_CLIPS',
          'sceneClips must be valid v1 scene clips referencing valid sceneDocuments',
          'sceneClips',
        ),
      );
    }
  }
  if (value.universalTimeline !== undefined) {
    diagnostics.push(...validateUniversalTimelineDocument(value.universalTimeline));
  }
  if (value.timelineTrackDeck !== undefined) {
    diagnostics.push(...validateTimelineTrackDeckDocument(value.timelineTrackDeck));
  }
  diagnostics.push(...validatePropertyAnimations(value.propertyAnimations));
  return diagnostics;
}

const COLOR_CURVE_CHANNELS = ['rgb', 'red', 'green', 'blue'] as const;
const COLOR_HSL_BAND_LIMIT = 8;
const COLOR_CURVE_POINT_LIMIT = 256;

function validateColorGrade(value: unknown, path: string, diagnostics: ProjectDiagnostic[]): void {
  if (!isRecord(value)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_COLOR_GRADE', 'color grade must be an object', path),
    );
    return;
  }

  // Legacy v1 grades keep their four original controls and do not carry HSL.
  if (value.version !== 2) {
    if ('version' in value)
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_COLOR_GRADE',
          'color grade version must be 2',
          `${path}.version`,
        ),
      );
    for (const field of ['lift', 'gamma', 'gain', 'saturation']) {
      if (value[field] !== undefined)
        validateFiniteNumber(value[field], `${path}.${field}`, diagnostics);
    }
    return;
  }

  for (const field of ['lift', 'gamma', 'gain', 'saturation']) {
    if (value[field] !== undefined)
      validateFiniteNumber(value[field], `${path}.${field}`, diagnostics);
  }
  if (value.adjust !== undefined) validateFiniteRecord(value.adjust, `${path}.adjust`, diagnostics);
  if (value.wheels !== undefined) {
    if (!isRecord(value.wheels)) {
      colorGradeError(diagnostics, `${path}.wheels`, 'must be an object');
    } else {
      for (const wheel of ['lift', 'gamma', 'gain', 'offset']) {
        if (value.wheels[wheel] !== undefined)
          validateFiniteRecord(value.wheels[wheel], `${path}.wheels.${wheel}`, diagnostics);
      }
    }
  }

  if (value.hsl !== undefined) {
    if (!Array.isArray(value.hsl)) {
      colorGradeError(diagnostics, `${path}.hsl`, 'must be an array');
    } else {
      if (value.hsl.length > COLOR_HSL_BAND_LIMIT)
        colorGradeError(
          diagnostics,
          `${path}.hsl`,
          `supports at most ${COLOR_HSL_BAND_LIMIT} bands`,
        );
      value.hsl.forEach((band, index) => {
        const bandPath = `${path}.hsl[${index}]`;
        if (!isRecord(band)) {
          colorGradeError(diagnostics, bandPath, 'must be an object');
          return;
        }
        validateFiniteNumber(band.hue, `${bandPath}.hue`, diagnostics, 0, 360);
        validateFiniteNumber(band.hueWidth, `${bandPath}.hueWidth`, diagnostics, 0, 180);
        if (band.hueShift !== undefined)
          validateFiniteNumber(band.hueShift, `${bandPath}.hueShift`, diagnostics, -180, 180);
        validateFiniteNumber(band.softness, `${bandPath}.softness`, diagnostics, 0, 1);
        validateFiniteNumber(band.saturation, `${bandPath}.saturation`, diagnostics, -1, 1);
        validateFiniteNumber(band.luminance, `${bandPath}.luminance`, diagnostics, -1, 1);
      });
    }
  }

  if (value.curves !== undefined) {
    if (!isRecord(value.curves)) {
      colorGradeError(diagnostics, `${path}.curves`, 'must be an object');
    } else {
      for (const channel of COLOR_CURVE_CHANNELS) {
        const curve = value.curves[channel];
        const curvePath = `${path}.curves.${channel}`;
        if (!Array.isArray(curve)) {
          colorGradeError(diagnostics, curvePath, 'must be an array of curve points');
          continue;
        }
        if (curve.length < 2)
          colorGradeError(diagnostics, curvePath, 'must contain at least two points');
        if (curve.length > COLOR_CURVE_POINT_LIMIT)
          colorGradeError(
            diagnostics,
            curvePath,
            `supports at most ${COLOR_CURVE_POINT_LIMIT} points`,
          );
        curve.forEach((point, index) => {
          const pointPath = `${curvePath}[${index}]`;
          if (!isRecord(point)) {
            colorGradeError(diagnostics, pointPath, 'must be an object');
            return;
          }
          validateFiniteNumber(point.x, `${pointPath}.x`, diagnostics, 0, 1);
          validateFiniteNumber(point.y, `${pointPath}.y`, diagnostics, 0, 1);
        });
      }
    }
  }

  if (value.lut !== undefined) {
    if (!isRecord(value.lut)) {
      colorGradeError(diagnostics, `${path}.lut`, 'must be an object');
    } else {
      validateFiniteNumber(value.lut.intensity, `${path}.lut.intensity`, diagnostics, 0, 1);
      if (
        value.lut.assetId !== undefined &&
        (typeof value.lut.assetId !== 'string' || value.lut.assetId.length === 0)
      )
        colorGradeError(diagnostics, `${path}.lut.assetId`, 'must be a non-empty asset id');
      if (
        value.lut.sha256 !== undefined &&
        (typeof value.lut.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.lut.sha256))
      )
        colorGradeError(diagnostics, `${path}.lut.sha256`, 'must be a lowercase SHA-256 digest');
      if (
        (value.lut.assetId !== undefined || value.lut.sha256 !== undefined) &&
        (typeof value.lut.assetId !== 'string' ||
          value.lut.assetId.length === 0 ||
          typeof value.lut.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(value.lut.sha256))
      )
        colorGradeError(
          diagnostics,
          `${path}.lut`,
          'custom LUT references require both a non-empty asset id and a lowercase SHA-256 digest',
        );
    }
  }

  if (value.outputSafety !== undefined) {
    if (!isRecord(value.outputSafety)) {
      colorGradeError(diagnostics, `${path}.outputSafety`, 'must be an object');
    } else {
      validateFiniteNumber(
        value.outputSafety.softClip,
        `${path}.outputSafety.softClip`,
        diagnostics,
      );
      if (
        value.outputSafety.legalRange !== undefined &&
        typeof value.outputSafety.legalRange !== 'boolean'
      )
        colorGradeError(diagnostics, `${path}.outputSafety.legalRange`, 'must be a boolean');
    }
  }
}

function validateFiniteRecord(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
): void {
  if (!isRecord(value)) {
    colorGradeError(diagnostics, path, 'must be an object of finite numbers');
    return;
  }
  for (const [field, number] of Object.entries(value))
    validateFiniteNumber(number, `${path}.${field}`, diagnostics);
}

function validateFiniteNumber(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
  minimum?: number,
  maximum?: number,
): void {
  const range =
    minimum === undefined || maximum === undefined ? '' : ` and be in [${minimum}, ${maximum}]`;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (minimum !== undefined && value < minimum) ||
    (maximum !== undefined && value > maximum)
  )
    colorGradeError(diagnostics, path, `must be finite${range}`);
}

function colorGradeError(diagnostics: ProjectDiagnostic[], path: string, message: string): void {
  diagnostics.push(diagnostic('PROJECT_SCHEMA_V1_COLOR_GRADE', `color grade ${message}`, path));
}

function validateAsset(
  value: unknown,
  path: string,
  assetId: string,
  diagnostics: ProjectDiagnostic[],
): void {
  if (
    !isRecord(value) ||
    value.id !== assetId ||
    !isNonEmptyString(value.displayName) ||
    !['video', 'audio', 'image', 'lut', 'other'].includes(String(value.kind))
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_ASSET',
        'asset must match its key and include a valid kind and display name',
        path,
      ),
    );
    return;
  }
  if (value.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(String(value.sha256))) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_ASSET_METADATA',
        'asset sha256 must be lowercase hex',
        `${path}.sha256`,
      ),
    );
  }
  if (
    value.bytes !== undefined &&
    (!Number.isSafeInteger(value.bytes) || Number(value.bytes) < 1)
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_ASSET_METADATA',
        'asset bytes must be a positive integer',
        `${path}.bytes`,
      ),
    );
  }
  if (
    value.originalIdentity !== undefined &&
    (!isRecord(value.originalIdentity) ||
      !isJsonValue(value.originalIdentity) ||
      value.originalIdentity.state !== 'unresolved-import' ||
      !isUnresolvedImportAssetId(assetId))
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_ASSET_METADATA',
        'asset original identity marker is invalid',
        `${path}.originalIdentity`,
      ),
    );
  }
  if (value.descriptor !== undefined) {
    const descriptor = value.descriptor;
    if (
      !isRecord(descriptor) ||
      !isNonEmptyString(descriptor.mimeType) ||
      (descriptor.durationUs !== undefined &&
        (!Number.isSafeInteger(descriptor.durationUs) || Number(descriptor.durationUs) <= 0)) ||
      (descriptor.width !== undefined &&
        (!Number.isSafeInteger(descriptor.width) || Number(descriptor.width) <= 0)) ||
      (descriptor.height !== undefined &&
        (!Number.isSafeInteger(descriptor.height) || Number(descriptor.height) <= 0))
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_ASSET_METADATA',
          'asset descriptor metadata is invalid',
          `${path}.descriptor`,
        ),
      );
    }
  }
  if (value.generationProvenance === undefined) return;
  const provenance = value.generationProvenance;
  if (
    !isRecord(provenance) ||
    provenance.generatedAssetId !== assetId ||
    !isNonEmptyString(provenance.providerId) ||
    !isNonEmptyString(provenance.modelId) ||
    !isNonEmptyString(provenance.modelVersion) ||
    typeof provenance.prompt !== 'string' ||
    !Array.isArray(provenance.inputAssetHashes) ||
    provenance.inputAssetHashes.some((hash) => !isNonEmptyString(hash)) ||
    !isJsonValue(provenance.parameters) ||
    !isNonEmptyString(provenance.createdAt) ||
    Number.isNaN(Date.parse(provenance.createdAt))
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_GENERATION_PROVENANCE',
        'generated asset provenance is incomplete or invalid',
        `${path}.generationProvenance`,
      ),
    );
    return;
  }
  if (
    provenance.seed !== undefined &&
    typeof provenance.seed !== 'string' &&
    (typeof provenance.seed !== 'number' || !Number.isFinite(provenance.seed))
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_GENERATION_PROVENANCE',
        'generation seed must be a string or finite number',
        `${path}.generationProvenance.seed`,
      ),
    );
  }
  if (
    provenance.cost !== undefined &&
    (!isRecord(provenance.cost) ||
      !isNonEmptyString(provenance.cost.amount) ||
      !isNonEmptyString(provenance.cost.currency))
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_GENERATION_PROVENANCE',
        'generation cost must include amount and currency',
        `${path}.generationProvenance.cost`,
      ),
    );
  }
}

function validateCaptionDocument(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
): void {
  if (!isRecord(value) || !isNonEmptyString(value.id)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_CAPTION_DOCUMENT', 'caption document id is required', path),
    );
    return;
  }
  if (!isNonEmptyString(value.language))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_CAPTION_DOCUMENT', 'caption language is required', path),
    );
  if (value.direction !== 'ltr' && value.direction !== 'rtl' && value.direction !== 'auto')
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_CAPTION_DOCUMENT',
        'caption direction must be ltr, rtl, or auto',
        path,
      ),
    );
  if (value.transcriptSource !== undefined && !isCaptionTranscriptSourceV1(value.transcriptSource))
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_CAPTION_TRANSCRIPT_SOURCE',
        'transcript source evidence is malformed',
        `${path}.transcriptSource`,
      ),
    );
  const speakerIds = new Set<string>();
  if (!Array.isArray(value.speakers))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_CAPTION_SPEAKER', 'speakers must be an array', path),
    );
  else {
    for (const speaker of value.speakers) {
      if (
        !isRecord(speaker) ||
        !isNonEmptyString(speaker.id) ||
        !isNonEmptyString(speaker.name) ||
        speakerIds.has(speaker.id)
      ) {
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_CAPTION_SPEAKER',
            'speakers need unique ids and names',
            `${path}.speakers`,
          ),
        );
        continue;
      }
      speakerIds.add(speaker.id);
    }
  }
  const wordIds = new Set<string>();
  if (!isRecord(value.words))
    diagnostics.push(diagnostic('PROJECT_SCHEMA_V1_CAPTION_WORD', 'words must be an object', path));
  else {
    for (const [wordKey, word] of Object.entries(value.words)) {
      const wordPath = `${path}.words.${wordKey}`;
      if (!isRecord(word) || word.id !== wordKey || typeof word.text !== 'string') {
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_CAPTION_WORD',
            'word entries must match their key and carry text',
            wordPath,
          ),
        );
        continue;
      }
      wordIds.add(wordKey);
      validateCaptionRange(word, wordPath, 'PROJECT_SCHEMA_V1_CAPTION_WORD', diagnostics);
      if (
        word.confidence !== undefined &&
        (typeof word.confidence !== 'number' || word.confidence < 0 || word.confidence > 1)
      )
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_CAPTION_WORD',
            'word confidence must be in [0, 1]',
            wordPath,
          ),
        );
      if (word.speakerId !== undefined && !speakerIds.has(word.speakerId as string))
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_CAPTION_WORD',
            `word references unknown speaker "${String(word.speakerId)}"`,
            wordPath,
          ),
        );
    }
  }
  if (!Array.isArray(value.segments)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_CAPTION_SEGMENT', 'segments must be an array', path),
    );
    return;
  }
  const segmentIds = new Set<string>();
  for (const segment of value.segments) {
    if (!isRecord(segment) || !isNonEmptyString(segment.id) || segmentIds.has(segment.id)) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CAPTION_SEGMENT',
          'segments need unique non-empty ids',
          `${path}.segments`,
        ),
      );
      continue;
    }
    segmentIds.add(segment.id);
    const segmentPath = `${path}.segments.${segment.id}`;
    validateCaptionRange(segment, segmentPath, 'PROJECT_SCHEMA_V1_CAPTION_SEGMENT', diagnostics);
    if (!Array.isArray(segment.wordIds))
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_CAPTION_SEGMENT', 'wordIds must be an array', segmentPath),
      );
    else {
      for (const wordId of segment.wordIds) {
        if (typeof wordId !== 'string' || !wordIds.has(wordId))
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_CAPTION_SEGMENT',
              `segment references unknown word "${String(wordId)}"`,
              segmentPath,
            ),
          );
      }
    }
    if (segment.textOverride !== undefined && typeof segment.textOverride !== 'string')
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CAPTION_SEGMENT',
          'textOverride must be a string',
          segmentPath,
        ),
      );
    if (segment.speakerId !== undefined && !speakerIds.has(segment.speakerId as string))
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CAPTION_SEGMENT',
          `segment references unknown speaker "${String(segment.speakerId)}"`,
          segmentPath,
        ),
      );
  }
}

/** Structural validation only: historical evidence may legitimately be stale. */
export function isCaptionTranscriptSourceV1(value: unknown): value is CaptionTranscriptSourceV1 {
  if (
    !isRecord(value) ||
    !isJsonValue(value) ||
    (value.version !== 1 && value.version !== 2) ||
    value.sourceBytes !== 'unverified'
  )
    return false;
  if (
    (value.version === 1 && value.fragments !== undefined) ||
    (value.version === 2 &&
      (!Array.isArray(value.fragments) ||
        value.fragments.length < 1 ||
        value.fragments.length > 256))
  )
    return false;
  if (
    ![
      value.editorProjectId,
      value.timelineProjectId,
      value.visualProjectId,
      value.controlPlaneProjectId,
      value.compositionId,
      value.documentId,
      value.language,
    ].every(isNonEmptyString)
  )
    return false;
  if (value.workerSource !== undefined) {
    const source = value.workerSource;
    if (
      !isRecord(source) ||
      source.version !== 1 ||
      !isNonEmptyString(source.jobId) ||
      !isNonEmptyString(source.assetId) ||
      typeof source.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(source.sha256) ||
      !isPositiveInteger(source.bytes)
    )
      return false;
  }
  if (!isRecord(value.media) || !isRecord(value.caption)) return false;
  const { media, caption } = value;
  if (!isNonEmptyString(media.trackId) || !isRecord(media.clip) || !isRecord(media.asset))
    return false;
  if (
    !isNonEmptyString(caption.visualTrackId) ||
    !isNonEmptyString(caption.timelineTrackId) ||
    !isRecord(caption.visualClip) ||
    !isRecord(caption.timelineClip)
  )
    return false;
  const clip = media.clip;
  const visualClip = caption.visualClip;
  const timelineClip = caption.timelineClip;
  const asset = media.asset;
  const rate = clip.playbackRate === undefined ? 1 : clip.playbackRate;
  if (
    clip.kind !== 'video' ||
    !isNonEmptyString(clip.id) ||
    !isNonEmptyString(clip.assetId) ||
    !isNonNegativeSafeInteger(clip.startUs) ||
    !isPositiveInteger(clip.durationUs) ||
    !isNonNegativeSafeInteger(clip.sourceInUs) ||
    typeof rate !== 'number' ||
    !isValidPlaybackRate(rate) ||
    rate === 0 ||
    clip.reversed === true ||
    (clip.reversed !== undefined && clip.reversed !== false) ||
    clip.timeRemap !== undefined ||
    !isPositiveInteger(media.sourceEndUs) ||
    media.sourceEndUs !== Math.round(clip.sourceInUs + clip.durationUs * rate) ||
    media.sourceEndUs <= clip.sourceInUs ||
    !Number.isSafeInteger(clip.startUs + clip.durationUs)
  )
    return false;
  if (
    (value.workerSource !== undefined &&
      (value.workerSource as { assetId: string }).assetId !== clip.assetId) ||
    asset.id !== clip.assetId ||
    (asset.kind !== 'video' && asset.kind !== 'audio') ||
    (asset.sha256 !== undefined &&
      (typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256))) ||
    (asset.bytes !== undefined && !isPositiveInteger(asset.bytes)) ||
    (asset.originalIdentity !== undefined &&
      (!isRecord(asset.originalIdentity) ||
        asset.originalIdentity.state !== 'unresolved-import' ||
        !isUnresolvedImportAssetId(clip.assetId)))
  )
    return false;
  if (
    visualClip.kind !== 'caption' ||
    !isNonEmptyString(visualClip.id) ||
    visualClip.captionDocumentId !== value.documentId ||
    !isNonNegativeSafeInteger(visualClip.startUs) ||
    !isPositiveInteger(visualClip.durationUs) ||
    !Number.isSafeInteger(visualClip.startUs + visualClip.durationUs) ||
    timelineClip.kind !== 'video' ||
    timelineClip.id !== visualClip.id ||
    timelineClip.startUs !== visualClip.startUs ||
    timelineClip.durationUs !== visualClip.durationUs ||
    timelineClip.assetId !== 'joy-caption-layer' ||
    timelineClip.sourceInUs !== 0 ||
    (timelineClip.playbackRate !== undefined && timelineClip.playbackRate !== 1) ||
    (timelineClip.reversed !== undefined && timelineClip.reversed !== false) ||
    timelineClip.timeRemap !== undefined
  )
    return false;
  if (
    !isRecord(value.sourceWords) ||
    !isRecord(value.placedWords) ||
    !Array.isArray(value.placedSegments) ||
    !Array.isArray(value.speakers)
  )
    return false;

  // Reuse the ordinary caption validator without recursively inspecting an association.
  const snapshotDiagnostics: ProjectDiagnostic[] = [];
  const base = {
    id: value.documentId,
    language: value.language,
    direction: 'auto',
    speakers: value.speakers,
  };
  validateCaptionDocument(
    { ...base, words: value.sourceWords, segments: [] },
    '',
    snapshotDiagnostics,
  );
  validateCaptionDocument(
    { ...base, words: value.placedWords, segments: value.placedSegments },
    '',
    snapshotDiagnostics,
  );
  if (snapshotDiagnostics.length > 0) return false;
  const ids = Object.keys(value.sourceWords);
  if (ids.length !== Object.keys(value.placedWords).length) return false;
  if (value.version === 2) {
    if (rate !== 1 || !Array.isArray(value.fragments)) return false;
    const firstFragment = value.fragments[0];
    if (
      !isRecord(firstFragment) ||
      firstFragment.id !== clip.id ||
      firstFragment.sourceInUs !== clip.sourceInUs
    )
      return false;
    let timelineEnd = clip.startUs as number;
    let sourceEnd = clip.sourceInUs as number;
    const seen = new Set<string>();
    for (const fragment of value.fragments) {
      if (
        !isRecord(fragment) ||
        fragment.kind !== 'video' ||
        !isNonEmptyString(fragment.id) ||
        seen.has(fragment.id) ||
        fragment.assetId !== clip.assetId ||
        !isNonNegativeSafeInteger(fragment.startUs) ||
        fragment.startUs !== timelineEnd ||
        !isPositiveInteger(fragment.durationUs) ||
        !isNonNegativeSafeInteger(fragment.sourceInUs) ||
        fragment.sourceInUs < sourceEnd ||
        (fragment.playbackRate !== undefined && fragment.playbackRate !== 1) ||
        (fragment.reversed !== undefined && fragment.reversed !== false) ||
        fragment.timeRemap !== undefined ||
        !Number.isSafeInteger(fragment.startUs + fragment.durationUs) ||
        !Number.isSafeInteger(fragment.sourceInUs + fragment.durationUs) ||
        fragment.sourceInUs + fragment.durationUs > media.sourceEndUs
      )
        return false;
      seen.add(fragment.id);
      timelineEnd = fragment.startUs + fragment.durationUs;
      sourceEnd = fragment.sourceInUs + fragment.durationUs;
    }
    if (sourceEnd !== media.sourceEndUs) return false;
    for (const id of ids) {
      const original = value.sourceWords[id];
      const placed = value.placedWords[id];
      if (
        !isRecord(original) ||
        !isRecord(placed) ||
        !isNonNegativeSafeInteger(original.startUs) ||
        !isNonNegativeSafeInteger(original.endUs)
      )
        return false;
      const start = Math.max(original.startUs, clip.sourceInUs);
      const end = Math.min(original.endUs, media.sourceEndUs);
      if (end <= start) return false;
      const index = value.fragments.findIndex(
        (fragment) =>
          isRecord(fragment) &&
          typeof fragment.sourceInUs === 'number' &&
          typeof fragment.durationUs === 'number' &&
          start >= fragment.sourceInUs &&
          start < fragment.sourceInUs + fragment.durationUs,
      );
      if (index < 0 || !isRecord(value.fragments[index])) return false;
      const fragment = value.fragments[index] as Record<string, number>;
      let covered = fragment.sourceInUs! + fragment.durationUs!;
      let cursor = index;
      while (covered < end) {
        const next = value.fragments[++cursor];
        if (!isRecord(next) || next.sourceInUs !== covered || typeof next.durationUs !== 'number')
          return false;
        covered += next.durationUs;
      }
      const mappedStart =
        fragment.startUs! - (visualClip.startUs as number) + start - fragment.sourceInUs!;
      const mappedEnd = mappedStart + end - start;
      if (
        placed.startUs !== mappedStart ||
        placed.endUs !== mappedEnd ||
        mappedStart < 0 ||
        mappedEnd > visualClip.durationUs ||
        !sameJson({ ...original, startUs: mappedStart, endUs: mappedEnd }, placed)
      )
        return false;
    }
    const used = value.placedSegments.flatMap((segment) =>
      isRecord(segment) && Array.isArray(segment.wordIds) ? segment.wordIds : [],
    );
    return (
      used.length === ids.length &&
      new Set(used).size === ids.length &&
      used.every((id) => typeof id === 'string' && Object.hasOwn(value.sourceWords as object, id))
    );
  }
  const offset = clip.startUs - visualClip.startUs;
  for (const id of ids) {
    const source = value.sourceWords[id];
    const placed = value.placedWords[id];
    if (
      !isRecord(source) ||
      !isRecord(placed) ||
      !isNonNegativeSafeInteger(source.startUs) ||
      !isNonNegativeSafeInteger(source.endUs)
    )
      return false;
    const start = Math.max(source.startUs, clip.sourceInUs);
    const end = Math.min(source.endUs, media.sourceEndUs);
    if (
      end <= start ||
      placed.startUs !== Math.round(offset + (start - clip.sourceInUs) / rate) ||
      placed.endUs !== Math.round(offset + (end - clip.sourceInUs) / rate) ||
      !isNonNegativeSafeInteger(placed.endUs) ||
      placed.endUs > visualClip.durationUs ||
      !sameJson({ ...source, startUs: placed.startUs, endUs: placed.endUs }, placed)
    )
      return false;
  }
  const used = value.placedSegments.flatMap((segment) =>
    isRecord(segment) && Array.isArray(segment.wordIds) ? segment.wordIds : [],
  );
  return (
    used.length === ids.length &&
    new Set(used).size === ids.length &&
    used.every((id) => typeof id === 'string' && Object.hasOwn(value.sourceWords as object, id))
  );
}

function sameJson(left: unknown, right: unknown): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (isRecord(value))
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical(value[key])]),
      );
    return value;
  };
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function validateCaptionRange(
  value: Record<string, unknown>,
  path: string,
  code: string,
  diagnostics: ProjectDiagnostic[],
): void {
  if (
    !isNonNegativeSafeInteger(value.startUs) ||
    !isNonNegativeSafeInteger(value.endUs) ||
    (value.endUs as number) <= (value.startUs as number)
  )
    diagnostics.push(diagnostic(code, 'startUs/endUs must satisfy 0 <= startUs < endUs', path));
}

function validateVisualObject(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
  projectFontFamilies: ReadonlySet<string>,
): void {
  if (!isRecord(value) || !isNonEmptyString(value.id)) {
    diagnostics.push(diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'object id is required', path));
    return;
  }
  if (
    value.kind !== 'image' &&
    value.kind !== 'text' &&
    value.kind !== 'shape' &&
    value.kind !== 'null' &&
    value.kind !== 'camera' &&
    value.kind !== 'html-scene'
  )
    diagnostics.push(diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'object kind is invalid', path));
  if (value.kind === 'camera') {
    const camera = value.camera;
    if (
      !isRecord(camera) ||
      !Number.isFinite(camera.fieldOfViewDeg) ||
      (camera.fieldOfViewDeg as number) <= 0 ||
      (camera.fieldOfViewDeg as number) > 170
    )
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CAMERA',
          'camera objects require fieldOfViewDeg in (0, 170]',
          path,
        ),
      );
  } else if (value.camera !== undefined) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_CAMERA', 'only camera objects may carry camera params', path),
    );
  }
  if (value.kind === 'html-scene') {
    const hasPackageId = isNonEmptyString(value.scenePackageId);
    const hasAgentSceneId = isNonEmptyString(value.agentSceneId);
    if (!hasPackageId && !hasAgentSceneId)
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_HTML_SCENE',
          'html-scene objects require a non-empty scenePackageId or agentSceneId',
          path,
        ),
      );
    if (value.scenePackageId !== undefined && !hasPackageId)
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_HTML_SCENE',
          'scenePackageId must be a non-empty string when present',
          `${path}.scenePackageId`,
        ),
      );
    if (value.agentSceneId !== undefined && !hasAgentSceneId)
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_HTML_SCENE',
          'agentSceneId must be a non-empty string when present',
          `${path}.agentSceneId`,
        ),
      );
    if (value.domOverrides !== undefined)
      validateHtmlSceneDomOverrides(value.domOverrides, `${path}.domOverrides`, diagnostics);
  } else {
    if (value.scenePackageId !== undefined)
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_HTML_SCENE',
          'only html-scene objects may carry scenePackageId',
          path,
        ),
      );
    if (value.agentSceneId !== undefined)
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_HTML_SCENE',
          'only html-scene objects may carry agentSceneId',
          path,
        ),
      );
    if (value.domOverrides !== undefined)
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_HTML_SCENE',
          'only html-scene objects may carry domOverrides',
          path,
        ),
      );
  }
  if (value.kind === 'shape') {
    if (
      value.fillColor !== undefined &&
      (typeof value.fillColor !== 'string' ||
        !/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(value.fillColor.trim()))
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
          'shape fillColor must be a valid hex color',
          `${path}.fillColor`,
        ),
      );
    }
    if (
      value.width !== undefined &&
      (typeof value.width !== 'number' || !Number.isFinite(value.width) || value.width <= 0)
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
          'shape width must be a positive finite number',
          `${path}.width`,
        ),
      );
    }
    if (
      value.height !== undefined &&
      (typeof value.height !== 'number' || !Number.isFinite(value.height) || value.height <= 0)
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
          'shape height must be a positive finite number',
          `${path}.height`,
        ),
      );
    }
  } else {
    if (value.fillColor !== undefined || value.width !== undefined || value.height !== undefined) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
          'only shape objects may carry fillColor, width, or height',
          path,
        ),
      );
    }
  }
  if (value.parentId !== undefined && !isNonEmptyString(value.parentId))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'parentId must be a non-empty string', path),
    );
  if (value.motionBlur !== undefined) {
    const blur = value.motionBlur;
    if (
      !isRecord(blur) ||
      typeof blur.enabled !== 'boolean' ||
      !Number.isFinite(blur.shutterAngleDeg) ||
      (blur.shutterAngleDeg as number) < 0 ||
      (blur.shutterAngleDeg as number) > 360 ||
      !isPositiveInteger(blur.samples)
    )
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'motionBlur config is invalid', path),
      );
  }
  if (!isRecord(value.transform)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'object transform is required', path),
    );
    return;
  }
  for (const key of ['x', 'y', 'scaleX', 'scaleY', 'rotationDeg', 'opacity'] as const) {
    if (!Number.isFinite(value.transform[key]))
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', `transform ${key} must be finite`, path),
      );
  }
  if (value.transform.positionZ !== undefined && !Number.isFinite(value.transform.positionZ))
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'transform positionZ must be finite', path),
    );
  for (const key of ['anchorX', 'anchorY'] as const) {
    const anchor = value.transform[key];
    const label = `visual object "${value.id}" transform ${key}`;
    if (anchor === undefined) continue;
    if (typeof anchor !== 'number' || !Number.isFinite(anchor))
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', `${label} must be finite`, path),
      );
    else if (anchor < -1 || anchor > 2)
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', `${label} must be within [-1, 2]`, path),
      );
  }
  if (typeof value.transform.scaleX === 'number' && value.transform.scaleX <= 0)
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'scaleX must be positive', path),
    );
  if (typeof value.transform.scaleY === 'number' && value.transform.scaleY <= 0)
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'scaleY must be positive', path),
    );
  if (
    typeof value.transform.opacity === 'number' &&
    (value.transform.opacity < 0 || value.transform.opacity > 1)
  )
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_VISUAL_OBJECT', 'opacity must be in [0, 1]', path),
    );
  const crop = value.transform.crop;
  if (crop !== undefined) {
    if (!isRecord(crop)) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
          `clip "${value.id}" crop must be an object; remove it for no crop or provide all four edges`,
          `${path}.transform.crop`,
        ),
      );
    } else {
      // Reject legacy saved crops that the renderer used to clamp silently,
      // with repairable edge diagnostics. Missing crop stays a legacy no-crop
      // value so older projects retain their existing load and draw behavior.
      for (const edge of ['left', 'top', 'right', 'bottom'] as const) {
        const amount = crop[edge];
        const edgePath = `${path}.transform.crop.${edge}`;
        if (typeof amount !== 'number' || !Number.isFinite(amount)) {
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
              `clip "${value.id}" crop edge "${edge}" must be finite; set it within [0, 0.49] to repair the project`,
              edgePath,
            ),
          );
        } else if (amount < 0 || amount > 0.49) {
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
              `clip "${value.id}" crop edge "${edge}" must be within [0, 0.49]; set it in range to repair the project`,
              edgePath,
            ),
          );
        }
      }
      if (
        typeof crop.left === 'number' &&
        Number.isFinite(crop.left) &&
        typeof crop.right === 'number' &&
        Number.isFinite(crop.right) &&
        crop.left + crop.right >= 1
      )
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
            `clip "${value.id}" crop edges "left" and "right" must sum to less than 1; reduce either edge to repair the project`,
            `${path}.transform.crop`,
          ),
        );
      if (
        typeof crop.top === 'number' &&
        Number.isFinite(crop.top) &&
        typeof crop.bottom === 'number' &&
        Number.isFinite(crop.bottom) &&
        crop.top + crop.bottom >= 1
      )
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_VISUAL_OBJECT',
            `clip "${value.id}" crop edges "top" and "bottom" must sum to less than 1; reduce either edge to repair the project`,
            `${path}.transform.crop`,
          ),
        );
    }
  }
  if (value.animations !== undefined) {
    if (!isRecord(value.animations)) {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_ANIMATION', 'animations must be an object', path),
      );
    } else {
      for (const [property, curve] of Object.entries(value.animations)) {
        if (!(ANIMATABLE_PROPERTIES as readonly string[]).includes(property))
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_ANIMATION',
              `"${property}" is not an animatable property`,
              `${path}.animations`,
            ),
          );
        validateAnimationCurve(curve, `${path}.animations.${property}`, diagnostics);
      }
    }
  }
  if (value.expressions !== undefined) {
    if (!isRecord(value.expressions)) {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_EXPRESSION', 'expressions must be an object', path),
      );
    } else {
      for (const [property, source] of Object.entries(value.expressions)) {
        if (!(ANIMATABLE_PROPERTIES as readonly string[]).includes(property))
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_EXPRESSION',
              `"${property}" is not an animatable property`,
              `${path}.expressions`,
            ),
          );
        if (!isNonEmptyString(source))
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_EXPRESSION',
              `expression for "${property}" must be a non-empty string`,
              `${path}.expressions`,
            ),
          );
      }
    }
  }
  if (
    value.textDocument !== undefined ||
    value.textStyle !== undefined ||
    value.text !== undefined
  ) {
    if (value.kind !== 'text') {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_TEXT', 'text fields are only valid on text objects', path),
      );
    } else {
      if (value.textDocument !== undefined)
        validateTextDocument(
          value.textDocument,
          `${path}.textDocument`,
          diagnostics,
          projectFontFamilies,
        );
      if (value.textStyle !== undefined)
        validateTextStyle(value.textStyle, `${path}.textStyle`, diagnostics, projectFontFamilies);
    }
  }
}

function validateTextDocument(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
  projectFontFamilies: ReadonlySet<string>,
): void {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.blocks) ||
    value.blocks.length === 0
  ) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_TEXT', 'textDocument must be version 1 with blocks', path),
    );
    return;
  }
  for (const block of value.blocks) {
    if (
      !isRecord(block) ||
      !isNonEmptyString(block.id) ||
      !Array.isArray(block.runs) ||
      block.runs.length === 0
    ) {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_TEXT', 'text blocks require id and runs', path),
      );
      continue;
    }
    for (const run of block.runs) {
      if (!isRecord(run) || typeof run.text !== 'string')
        diagnostics.push(
          diagnostic('PROJECT_SCHEMA_V1_TEXT', 'text runs require string text', path),
        );
      else if (
        isRecord(run.style) &&
        typeof run.style.fontFamily === 'string' &&
        run.style.fontFamily.startsWith('joy-project-') &&
        !projectFontFamilies.has(run.style.fontFamily)
      ) {
        diagnostics.push(
          diagnostic('PROJECT_SCHEMA_V1_TEXT', 'project font is not declared', path),
        );
      }
    }
  }
}

/** Gradient anchors are optional; when set, both must be points inside a generous box around the text. */
function isValidGradientAnchors(fill: Record<string, unknown>): boolean {
  const point = (value: unknown): boolean =>
    isRecord(value) &&
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    (value.x as number) >= -2 &&
    (value.x as number) <= 3 &&
    (value.y as number) >= -2 &&
    (value.y as number) <= 3;
  if (fill.start === undefined && fill.end === undefined) return true;
  return point(fill.start) && point(fill.end);
}

function validateTextStyle(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
  projectFontFamilies: ReadonlySet<string>,
): void {
  if (
    !isRecord(value) ||
    (!isContentFontFamily(value.fontFamily) &&
      !(typeof value.fontFamily === 'string' && projectFontFamilies.has(value.fontFamily))) ||
    !Number.isFinite(value.fontSizePx) ||
    (value.fontSizePx as number) <= 0 ||
    (value.maxWidth !== undefined &&
      (!Number.isFinite(value.maxWidth) || (value.maxWidth as number) <= 0)) ||
    !Number.isSafeInteger(value.fontWeight) ||
    (value.fontWeight as number) < 100 ||
    (value.fontWeight as number) > 1000 ||
    typeof value.italic !== 'boolean' ||
    !Number.isFinite(value.lineHeight) ||
    (value.lineHeight as number) <= 0 ||
    !Number.isFinite(value.tracking) ||
    !['ltr', 'rtl', 'auto'].includes(String(value.direction)) ||
    !['start', 'center', 'end'].includes(String(value.align)) ||
    !isRecord(value.fill) ||
    !['solid', 'linear-gradient'].includes(String(value.fill.kind)) ||
    !isValidGradientAnchors(value.fill) ||
    !['normal', 'multiply', 'screen', 'overlay', 'soft-light', 'hard-light', 'difference'].includes(
      String(value.blendMode),
    ) ||
    !Number.isFinite(value.opacity) ||
    (value.opacity as number) < 0 ||
    (value.opacity as number) > 1
  ) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_TEXT', 'textStyle is malformed or outside safe ranges', path),
    );
  }
}

/**
 * Project-level parenting integrity (§20.3): every `parentId` must reference an
 * existing object, an object cannot parent itself, and the parent graph must be
 * acyclic. Cross-object checks live here because a single object can't see them.
 */
function validateObjectParenting(
  visualObjects: Record<string, unknown>,
  diagnostics: ProjectDiagnostic[],
): void {
  const parentOf = new Map<string, string>();
  for (const [objectId, object] of Object.entries(visualObjects)) {
    if (!isRecord(object) || object.parentId === undefined) continue;
    const parentId = object.parentId;
    if (typeof parentId !== 'string') continue; // shape already reported per-object
    const path = `visualObjects.${objectId}`;
    if (parentId === objectId) {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_OBJECT_PARENT', 'an object cannot be its own parent', path),
      );
      continue;
    }
    if (visualObjects[parentId] === undefined) {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_OBJECT_PARENT', `parent "${parentId}" does not exist`, path),
      );
      continue;
    }
    parentOf.set(objectId, parentId);
  }
  for (const start of parentOf.keys()) {
    const seen = new Set<string>([start]);
    let current = parentOf.get(start);
    while (current !== undefined) {
      if (seen.has(current)) {
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_OBJECT_PARENT',
            'parenting graph contains a cycle',
            `visualObjects.${start}`,
          ),
        );
        break;
      }
      seen.add(current);
      current = parentOf.get(current);
    }
  }
}

/**
 * Every composition's `activeCameraId` (ADR-0015), if present, must reference an
 * existing `kind: 'camera'` object. Cross-object/cross-composition, so it lives
 * at the project level like parenting integrity.
 */
function validateActiveCameras(
  compositions: Record<string, unknown>,
  visualObjects: Record<string, unknown>,
  diagnostics: ProjectDiagnostic[],
): void {
  for (const [compositionId, composition] of Object.entries(compositions)) {
    if (!isRecord(composition) || composition.activeCameraId === undefined) continue;
    const cameraId = composition.activeCameraId;
    if (typeof cameraId !== 'string') continue; // shape already reported per-composition
    const path = `compositions.${compositionId}.activeCameraId`;
    const camera = visualObjects[cameraId];
    if (camera === undefined) {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_CAMERA', `camera "${cameraId}" does not exist`, path),
      );
    } else if (!isRecord(camera) || camera.kind !== 'camera') {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_CAMERA', `"${cameraId}" is not a camera object`, path),
      );
    }
  }
}

const INTERPOLATION_MODES: readonly string[] = ['hold', 'linear', 'eased', 'bezier'];

/** Validates a single scalar animation curve (§20.3): non-empty, strictly increasing, finite. */
export function validateAnimationCurve(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
): void {
  const code = 'PROJECT_SCHEMA_V1_ANIMATION';
  if (!isRecord(value) || !Array.isArray(value.keyframes)) {
    diagnostics.push(diagnostic(code, 'curve must carry a keyframes array', path));
    return;
  }
  if (value.keyframes.length === 0) {
    diagnostics.push(diagnostic(code, 'curve must hold at least one keyframe', path));
    return;
  }
  let previousTimeUs = -1;
  for (const [index, keyframe] of value.keyframes.entries()) {
    const at = `${path}.keyframes[${index}]`;
    if (!isRecord(keyframe)) {
      diagnostics.push(diagnostic(code, 'keyframe must be an object', at));
      continue;
    }
    if (!isNonNegativeSafeInteger(keyframe.timeUs))
      diagnostics.push(diagnostic(code, 'keyframe timeUs must be a non-negative integer µs', at));
    else if ((keyframe.timeUs as number) <= previousTimeUs)
      diagnostics.push(diagnostic(code, 'keyframe times must strictly increase', at));
    else previousTimeUs = keyframe.timeUs as number;
    if (!Number.isFinite(keyframe.value))
      diagnostics.push(diagnostic(code, 'keyframe value must be finite', at));
    if (
      typeof keyframe.interpolation !== 'string' ||
      !INTERPOLATION_MODES.includes(keyframe.interpolation)
    )
      diagnostics.push(diagnostic(code, 'keyframe interpolation is invalid', at));
    if (keyframe.interpolation === 'bezier') {
      const bezier = keyframe.bezier;
      if (
        !isRecord(bezier) ||
        !['x1', 'y1', 'x2', 'y2'].every((key) => Number.isFinite(bezier[key]))
      )
        diagnostics.push(diagnostic(code, 'bezier interpolation requires finite handles', at));
      else if (
        (bezier.x1 as number) < 0 ||
        (bezier.x1 as number) > 1 ||
        (bezier.x2 as number) < 0 ||
        (bezier.x2 as number) > 1
      )
        diagnostics.push(diagnostic(code, 'bezier handle x must be within [0, 1]', at));
    } else if (keyframe.bezier !== undefined) {
      diagnostics.push(diagnostic(code, 'bezier handles only apply to bezier interpolation', at));
    }
  }
}

function validateComposition(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
  captionDocumentIds: ReadonlySet<string>,
): void {
  if (!isRecord(value)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_COMPOSITION', 'composition must be an object', path),
    );
    return;
  }
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.name)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_COMPOSITION', 'composition id and name are required', path),
    );
  }
  if (
    !isPositiveInteger(value.width) ||
    !isPositiveInteger(value.height) ||
    !isNonNegativeSafeInteger(value.durationUs)
  ) {
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_COMPOSITION',
        'composition dimensions/duration are invalid',
        path,
      ),
    );
  }
  if (!isRational(value.frameRate) || !isRational(value.pixelAspectRatio)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_COMPOSITION', 'composition rationals are invalid', path),
    );
  }
  if (value.activeCameraId !== undefined && !isNonEmptyString(value.activeCameraId))
    diagnostics.push(
      diagnostic(
        'PROJECT_SCHEMA_V1_CAMERA',
        'activeCameraId must be a non-empty string',
        `${path}.activeCameraId`,
      ),
    );
  if (!Array.isArray(value.tracks)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_TRACKS', 'tracks must be an array', `${path}.tracks`),
    );
    return;
  }
  for (const track of value.tracks)
    validateTrack(track, `${path}.tracks`, diagnostics, captionDocumentIds);
  if (value.transitions !== undefined)
    validateTransitions(value.transitions, value.tracks, `${path}.transitions`, diagnostics);
}

function validateTrack(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
  captionDocumentIds: ReadonlySet<string>,
): void {
  if (!isRecord(value) || !isNonEmptyString(value.id) || !Array.isArray(value.clips)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_TRACK', 'track id and clips are required', path),
    );
    return;
  }
  for (const clip of value.clips) {
    if (
      !isRecord(clip) ||
      !isNonEmptyString(clip.id) ||
      !isNonNegativeSafeInteger(clip.startUs) ||
      !isPositiveInteger(clip.durationUs)
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CLIP',
          'clip id/range are invalid',
          `${path}.${value.id}.clips`,
        ),
      );
      continue;
    }
    try {
      clipTimeRange(clip.startUs, clip.durationUs);
    } catch (error) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CLIP',
          (error as Error).message,
          `${path}.${value.id}.clips.${clip.id}`,
        ),
      );
    }
    if (clip.kind === 'caption') {
      const clipPath = `${path}.${value.id}.clips.${clip.id}`;
      if (value.kind !== 'caption')
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_CAPTION_CLIP',
            'caption clips are only valid on caption tracks',
            clipPath,
          ),
        );
      if (
        !isNonEmptyString(clip.captionDocumentId) ||
        !captionDocumentIds.has(clip.captionDocumentId)
      )
        diagnostics.push(
          diagnostic(
            'PROJECT_SCHEMA_V1_CAPTION_CLIP',
            `caption clip references unknown document "${String(clip.captionDocumentId)}"`,
            clipPath,
          ),
        );
      if (clip.style !== undefined) {
        try {
          normalizeCaptionClipStyle(clip.style);
        } catch {
          diagnostics.push(
            diagnostic(
              'PROJECT_SCHEMA_V1_CAPTION_STYLE',
              'caption clip style is malformed or outside safe ranges',
              `${clipPath}.style`,
            ),
          );
        }
      }
    } else if (clip.style !== undefined) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CAPTION_STYLE',
          'only caption clips may carry a style',
          `${path}.${value.id}.clips.${clip.id}.style`,
        ),
      );
    }
    if (
      clip.kind === 'video' &&
      clip.playbackRate !== undefined &&
      (typeof clip.playbackRate !== 'number' || !isValidPlaybackRate(clip.playbackRate))
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CLIP',
          `playbackRate must be 0 (freeze) or in [${MIN_PLAYBACK_RATE}, ${MAX_PLAYBACK_RATE}]`,
          `${path}.${value.id}.clips.${clip.id}`,
        ),
      );
    }
    if (
      clip.kind === 'video' &&
      clip.reversed !== undefined &&
      typeof clip.reversed !== 'boolean'
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_CLIP',
          'reversed must be a boolean when present',
          `${path}.${value.id}.clips.${clip.id}`,
        ),
      );
    }
  }
}

function validateTransitions(
  value: unknown,
  tracks: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
): void {
  if (!Array.isArray(value)) {
    diagnostics.push(
      diagnostic('PROJECT_SCHEMA_V1_TRANSITION', 'transitions must be an array', path),
    );
    return;
  }
  if (!Array.isArray(tracks)) return;
  const seen = new Set<string>();
  const trackMap = new Map<string, Record<string, unknown>>();
  for (const track of tracks)
    if (isRecord(track) && isNonEmptyString(track.id)) trackMap.set(track.id, track);
  for (const transition of value) {
    if (
      !isRecord(transition) ||
      !isNonEmptyString(transition.id) ||
      seen.has(String(transition.id)) ||
      !isNonEmptyString(transition.trackId) ||
      !isNonEmptyString(transition.leftClipId) ||
      !isNonEmptyString(transition.rightClipId) ||
      !isNonEmptyString(transition.type) ||
      !isPositiveInteger(transition.durationUs)
    ) {
      diagnostics.push(
        diagnostic('PROJECT_SCHEMA_V1_TRANSITION', 'transition shape or id is invalid', path),
      );
      continue;
    }
    seen.add(transition.id);
    const track = trackMap.get(transition.trackId);
    const clips = track && Array.isArray(track.clips) ? track.clips.filter(isRecord) : [];
    const left = clips.find((clip) => clip.id === transition.leftClipId);
    const right = clips.find((clip) => clip.id === transition.rightClipId);
    if (
      !track ||
      track.kind !== 'video' ||
      !left ||
      !right ||
      left.kind !== 'video' ||
      right.kind !== 'video' ||
      (left.startUs as number) + (left.durationUs as number) !== right.startUs ||
      (transition.durationUs as number) >
        Math.min(left.durationUs as number, right.durationUs as number) / 2
    ) {
      diagnostics.push(
        diagnostic(
          'PROJECT_SCHEMA_V1_TRANSITION',
          'transition must reference adjacent visual clips within safe duration',
          path,
        ),
      );
    }
  }
}

export function validateHtmlSceneDomOverrides(
  value: unknown,
  path: string,
  diagnostics: ProjectDiagnostic[],
): void {
  const code = 'PROJECT_SCHEMA_V1_HTML_SCENE_OVERRIDE';
  if (!Array.isArray(value)) {
    diagnostics.push(diagnostic(code, 'domOverrides must be an array', path));
    return;
  }
  const isPair = (pair: unknown): boolean =>
    Array.isArray(pair) &&
    pair.length === 2 &&
    typeof pair[0] === 'number' &&
    Number.isFinite(pair[0]) &&
    typeof pair[1] === 'number' &&
    Number.isFinite(pair[1]);
  const isStringRecord = (record: unknown): boolean =>
    isRecord(record) && Object.values(record).every((entry) => typeof entry === 'string');

  for (const [index, entry] of value.entries()) {
    const entryPath = `${path}[${index}]`;
    if (!isRecord(entry) || !isNonEmptyString(entry.at)) {
      diagnostics.push(
        diagnostic(code, 'override must be an object with non-empty selector "at"', entryPath),
      );
      continue;
    }
    if (entry.n !== undefined && !isNonNegativeSafeInteger(entry.n)) {
      diagnostics.push(
        diagnostic(code, 'override index "n" must be a non-negative integer', `${entryPath}.n`),
      );
    }
    if (entry.translatePx !== undefined && !isPair(entry.translatePx)) {
      diagnostics.push(
        diagnostic(
          code,
          'override translatePx must be a pair of finite numbers',
          `${entryPath}.translatePx`,
        ),
      );
    }
    if (
      entry.scale !== undefined &&
      !((typeof entry.scale === 'number' && Number.isFinite(entry.scale)) || isPair(entry.scale))
    ) {
      diagnostics.push(
        diagnostic(
          code,
          'override scale must be a finite number or pair of finite numbers',
          `${entryPath}.scale`,
        ),
      );
    }
    if (
      entry.rotateDeg !== undefined &&
      (typeof entry.rotateDeg !== 'number' || !Number.isFinite(entry.rotateDeg))
    ) {
      diagnostics.push(
        diagnostic(code, 'override rotateDeg must be a finite number', `${entryPath}.rotateDeg`),
      );
    }
    if (entry.style !== undefined && !isStringRecord(entry.style)) {
      diagnostics.push(
        diagnostic(code, 'override style must be a string record', `${entryPath}.style`),
      );
    }
    if (entry.text !== undefined && typeof entry.text !== 'string') {
      diagnostics.push(diagnostic(code, 'override text must be a string', `${entryPath}.text`));
    }
    if (entry.hidden !== undefined && typeof entry.hidden !== 'boolean') {
      diagnostics.push(
        diagnostic(code, 'override hidden must be a boolean', `${entryPath}.hidden`),
      );
    }
    if (entry.locked !== undefined && typeof entry.locked !== 'boolean') {
      diagnostics.push(
        diagnostic(code, 'override locked must be a boolean', `${entryPath}.locked`),
      );
    }
    if (entry.runs !== undefined) {
      if (!Array.isArray(entry.runs)) {
        diagnostics.push(diagnostic(code, 'override runs must be an array', `${entryPath}.runs`));
      } else {
        for (const [runIndex, run] of entry.runs.entries()) {
          const runPath = `${entryPath}.runs[${runIndex}]`;
          if (
            !isRecord(run) ||
            !isNonNegativeSafeInteger(run.from) ||
            !isNonNegativeSafeInteger(run.to) ||
            run.to < run.from ||
            !isStringRecord(run.style)
          ) {
            diagnostics.push(
              diagnostic(
                code,
                'text run override requires 0 <= from <= to and string style map',
                runPath,
              ),
            );
          }
        }
      }
    }
  }
}

function diagnostic(code: string, message: string, path: string): ProjectDiagnostic {
  return { code, message, path };
}

export const VIDEO_MASK_SOURCE_PLUGIN_KEY = 'joy.videoMaskSource';
export function readVideoMaskSourceMap(
  project: Pick<JoyProjectV1, 'pluginData'>,
): Readonly<Record<string, string>> {
  const raw = project.pluginData[VIDEO_MASK_SOURCE_PLUGIN_KEY];
  if (!isRecord(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, string] =>
        entry[0].length > 0 && typeof entry[1] === 'string' && entry[1].length > 0,
    ),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRational(value: unknown): value is Rational {
  if (!isRecord(value) || !isPositiveInteger(value.num) || !isPositiveInteger(value.den))
    return false;
  try {
    rational(value.num, value.den);
    return true;
  } catch {
    return false;
  }
}
