/**
 * VisualObjectV1 → RenderNode conversion bridge.
 *
 * The missing link documented in P10's gate review: no function anywhere
 * converted VisualObjectV1 into RenderNode/RenderFrameIR. This closes that gap.
 *
 * Every object kind maps to one or more RenderNodes. `kind: 'null'` and
 * `kind: 'camera'` render nothing (controllers) but their children inherit the
 * resolved transform. All other kinds produce visual nodes — their actual pixel
 * content is abstract (color-fills for now, resolved assets later).
 */

import type {
  ColorGradeV2,
  ColorGradeV1,
  EffectInstanceV1,
  EffectParamValue,
  JoyProjectV1,
  TextDocumentV1,
  TextFillV1,
  TextStyleV1,
  VisualObjectTransformV1,
  VisualObjectV1,
} from '@joy-media/project-schema';
import {
  DEFAULT_TRANSFORM_ANCHOR,
  canonicalBindingKey,
  declaredProjectFontFamilies,
  resolveContentFontFamily,
} from '@joy-media/project-schema';
import type {
  RenderNode,
  RenderFrameIR,
  Rgba,
  Transform2D,
  EffectInstanceIR,
  ColorGradeIR,
  TextFillIR,
  TextSpan,
} from '@joy-media/render-ir';
import { resolveTextWrapWidth } from '@joy-media/render-ir';
import type { TimeUs, TransitionV1 } from '@joy-media/project-schema';
import {
  mergeTransitionParams,
  resolveTransitionShaderId,
  transitionComponentValue,
  transitionLocalTimeRange,
} from '@joy-media/transition-shaders';
import {
  evaluateColorGradeAtTime,
  evaluateFrameProperty,
  evaluateUniversalCameraTransform,
  sampleLegacyCurve,
} from '@joy-media/evaluator';
import { isColorLutReferenceAvailable } from '@joy-media/project-schema';

export interface ResolvedObject {
  readonly object: VisualObjectV1;
  /** World transform after parenting + camera projection (if any). */
  readonly transform: VisualObjectTransformV1;
  /** Expression diagnostics from the evaluation pass, if any. */
  readonly expressionDiagnostics?: readonly {
    readonly channel: string;
    readonly message: string;
  }[];
}

/** Clip id → timeline start for transition window math. */
export type ClipTimingLookup = ReadonlyMap<string, { readonly startUs: TimeUs }>;

export interface BuildRenderFrameOptions {
  readonly projectFontFamilies?: ReadonlySet<string>;
  readonly transitions?: readonly TransitionV1[];
  /** Right-clip start times used to activate transitions at the junction. */
  readonly clipTimes?: ClipTimingLookup;
  readonly colorGrade?: ColorGradeV1 | ColorGradeV2 | ColorGradeIR;
  /** Per-object effect stacks from `VisualObjectV1.effects` (P16). */
  readonly effectsByObjectId?: Readonly<Record<string, readonly EffectInstanceV1[]>>;
  /** Frame-local clip grades for the rendered image controllers. */
  readonly clipGradesByImageId?: Readonly<Record<string, ColorGradeIR>>;
  /** Universal property animation map used for frame-local effect sampling. */
  readonly propertyAnimations?: JoyProjectV1['propertyAnimations'];
  /** Intrinsic pixel size for image stickers when real bitmaps are available. */
  readonly imageSizesByObjectId?: Readonly<
    Record<string, { readonly width: number; readonly height: number }>
  >;
  /** Optional evaluator-provided layer order for universal timeline tracks. */
  readonly zIndexByObjectId?: Readonly<Record<string, number>>;
  /**
   * Colour drawn behind every node. Defaults to the dark frame colour, which export and quality-check
   * captures rely on. The Monitor passes a fully transparent colour so the checkerboard shows where
   * nothing is drawn.
   */
  readonly background?: Rgba;
}

/**
 * Project-facing render entry point. Both browser monitor/export adapters consume
 * the resulting IR, so this is the single transform evaluation boundary.
 */
export function buildRenderFrameIRFromProject(
  project: JoyProjectV1,
  compositionId: string,
  timeUs: TimeUs,
  width: number,
  height: number,
  options: BuildRenderFrameOptions = {},
): RenderFrameIR {
  const composition = project.compositions[compositionId];
  if (composition === undefined) throw new RangeError(`unknown composition "${compositionId}"`);
  const resolvedObjects: ResolvedObject[] = Object.values(project.visualObjects)
    .filter((object) => isBoundObjectActive(project, object.id, timeUs))
    .map((object) => {
      const resolved = evaluateUniversalCameraTransform(
        object.id,
        composition.activeCameraId,
        project.visualObjects,
        timeUs,
        height,
        project.propertyAnimations,
      );
      return {
        object,
        transform: resolved.transform,
        ...(resolved.diagnostics.length === 0
          ? {}
          : { expressionDiagnostics: resolved.diagnostics }),
      };
    });
  return buildRenderFrameIR(compositionId, timeUs, width, height, resolvedObjects, {
    ...options,
    projectFontFamilies: declaredProjectFontFamilies(project),
    propertyAnimations: options.propertyAnimations ?? project.propertyAnimations,
    ...(options.colorGrade === undefined && project.colorGrade !== undefined
      ? {
          colorGrade:
            'version' in project.colorGrade && project.colorGrade.version === 2
              ? evaluateColorGradeAtTime(
                  project.colorGrade,
                  project.propertyAnimations,
                  { scope: 'output' },
                  { compositionTimeUs: timeUs, outputTimeUs: timeUs },
                  {
                    isLutReferenceAvailable: (reference) =>
                      reference !== undefined &&
                      isColorLutReferenceAvailable(reference, project.assets),
                  },
                )
              : project.colorGrade,
        }
      : {}),
  });
}

/**
 * Convert a single resolved object to its render node(s).
 *
 * - `image` → `video-frame` when size known (real RGBA arrives via bitmap map), else placeholder sprite
 * - `text`  → `text` node
 * - `shape` → `sprite` node tinted per shape
 * - `null` / `camera` → **undefined** (controllers render nothing)
 *
 * The transform is already resolved through parenting and camera projection by
 * the evaluator; this function only maps the kind to node type + content.
 */
export interface TextGradientAnimationOverrides {
  readonly gradientPhase?: number;
  readonly gradientAngleDeg?: number;
}

export function visualObjectToRenderNode(
  resolved: ResolvedObject,
  effects?: readonly EffectInstanceIR[],
  imageSize?: { readonly width: number; readonly height: number },
  imageGrade?: ColorGradeIR,
  projectFontFamilies?: ReadonlySet<string>,
  textGradientOverrides?: TextGradientAnimationOverrides,
  compositionViewport?: { readonly width: number; readonly height: number },
): RenderNode | undefined {
  const { object, transform } = resolved;
  if (object.kind === 'null' || object.kind === 'camera') return undefined;

  const renderTransform: Transform2D = transformToRenderTransform(transform);
  const opacity = transform.opacity;
  const effectList = effects && effects.length > 0 ? effects : undefined;

  if (object.kind === 'text') {
    const style = object.textStyle;
    const document = object.textDocument;
    const text = document === undefined ? (object.text ?? '') : textDocumentText(document);
    const fill =
      style?.fill === undefined ? undefined : textFillToIR(style.fill, textGradientOverrides);
    const color = fill?.kind === 'solid' ? fill.color : (fill?.stops[0]?.color ?? WHITE);
    const spans =
      document === undefined
        ? undefined
        : textDocumentSpans(document, style, projectFontFamilies, textGradientOverrides);
    return {
      kind: 'text',
      id: object.id,
      zIndex: 0,
      opacity: opacity * (style?.opacity ?? 1),
      transform: renderTransform,
      text,
      color,
      direction: style?.direction ?? 'auto',
      ...(style?.align === 'start' || style?.align === 'center' || style?.align === 'end'
        ? { align: style.align }
        : {}),
      ...(style?.fontFamily === undefined
        ? {}
        : { fontFamily: resolveRenderFontFamily(style.fontFamily, projectFontFamilies) }),
      ...(style?.fontSizePx === undefined ? {} : { fontSizePx: style.fontSizePx }),
      ...(style?.maxWidth === undefined ? {} : { maxWidth: style.maxWidth }),
      ...(style?.fontWeight === undefined ? {} : { fontWeight: style.fontWeight }),
      ...(style?.italic === undefined ? {} : { italic: style.italic }),
      ...(style?.lineHeight === undefined ? {} : { lineHeight: style.lineHeight }),
      ...(style?.tracking === undefined ? {} : { tracking: style.tracking }),
      ...(fill === undefined ? {} : { fill }),
      ...(style?.stroke === undefined
        ? {}
        : {
            stroke: {
              color: parseTextColor(style.stroke.color),
              widthPx: style.stroke.widthPx,
            },
          }),
      ...(style?.shadow === undefined
        ? {}
        : {
            shadow: {
              color: parseTextColor(style.shadow.color, style.shadow.opacity),
              offsetX: style.shadow.offsetX,
              offsetY: style.shadow.offsetY,
              blurPx: style.shadow.blurPx,
            },
          }),
      ...(style?.glow === undefined
        ? {}
        : {
            glow: {
              color: parseTextColor(style.glow.color),
              radiusPx: style.glow.radiusPx,
              strength: style.glow.strength,
            },
          }),
      ...(style?.blendMode === undefined ? {} : { blendMode: style.blendMode }),
      ...(spans === undefined ? {} : { spans }),
      ...(effectList ? { effects: effectList } : {}),
    };
  }

  if (object.kind === 'html-scene') {
    // RGBA pixels arrive out-of-band via Pixi videoBitmaps keyed by object id.
    const viewport =
      compositionViewport !== undefined &&
      Number.isFinite(compositionViewport.width) &&
      compositionViewport.width > 0 &&
      Number.isFinite(compositionViewport.height) &&
      compositionViewport.height > 0
        ? { width: compositionViewport.width, height: compositionViewport.height }
        : { width: 1080, height: 1920 };
    return {
      kind: 'video-frame',
      id: object.id,
      zIndex: 0,
      opacity,
      transform: renderTransform,
      width: viewport.width,
      height: viewport.height,
      sourceTimeUs: 0,
      color: { r: 0, g: 0, b: 0, a: 0 },
      ...(effectList ? { effects: effectList } : {}),
    };
  }

  if (object.kind === 'image' && imageSize !== undefined) {
    return {
      kind: 'video-frame',
      id: object.id,
      // Same layer as the other nodes, so a picture draws in the frame's order. It used to be 10, which put every
      // picture above every title (a title over a photo was hidden in the Monitor and the export).
      zIndex: 0,
      opacity,
      transform: renderTransform,
      width: imageSize.width,
      height: imageSize.height,
      sourceTimeUs: 0,
      color: { r: 0, g: 0, b: 0, a: 0 },
      ...(imageGrade === undefined ? {} : { colorGrade: imageGrade }),
      ...(effectList ? { effects: effectList } : {}),
    };
  }

  // shape (or image without pixels) → sprite surface
  const color =
    object.kind === 'shape' &&
    typeof object.fillColor === 'string' &&
    object.fillColor.trim().length > 0
      ? parseTextColor(object.fillColor)
      : shapeColor(object.kind === 'image' ? 'image' : 'shape', object.shape);
  const width =
    object.kind === 'shape' &&
    typeof object.width === 'number' &&
    Number.isFinite(object.width) &&
    object.width > 0
      ? object.width
      : 100;
  const height =
    object.kind === 'shape' &&
    typeof object.height === 'number' &&
    Number.isFinite(object.height) &&
    object.height > 0
      ? object.height
      : 100;
  return {
    kind: 'sprite',
    id: object.id,
    zIndex: 0,
    opacity,
    transform: renderTransform,
    width,
    height,
    color,
    ...(effectList ? { effects: effectList } : {}),
  };
}

/**
 * Convert a flat list of resolved objects (already sorted by z/draw order)
 * into a RenderFrameIR ready for renderer-pixi or renderer-headless.
 *
 * If transitions are provided, they are converted to transition render nodes
 * and included in the node list when active at `timeUs`.
 */
export function buildRenderFrameIR(
  compositionId: string,
  timeUs: TimeUs,
  width: number,
  height: number,
  resolvedObjects: readonly ResolvedObject[],
  transitionsOrOptions?: readonly TransitionV1[] | BuildRenderFrameOptions,
): RenderFrameIR {
  const options = resolveBuildOptions(transitionsOrOptions);

  const nodes: RenderNode[] = [];
  for (const resolved of resolvedObjects) {
    const effects = evaluateEffectInstances(
      options.effectsByObjectId?.[resolved.object.id] ?? resolved.object.effects,
      timeUs,
      options.propertyAnimations,
    );
    const imageSize = options.imageSizesByObjectId?.[resolved.object.id];
    const textGradientOverrides =
      resolved.object.kind === 'text'
        ? evaluateTextGradientAnimationOverrides(
            resolved.object.id,
            resolved.object.textStyle,
            timeUs,
            options.propertyAnimations,
          )
        : undefined;
    const node = visualObjectToRenderNode(
      resolved,
      effects,
      imageSize,
      options.clipGradesByImageId?.[resolved.object.id],
      options.projectFontFamilies,
      textGradientOverrides,
      { width, height },
    );
    if (node) {
      const rotationRadians = ((node.transform.rotationDeg ?? 0) * Math.PI) / 180;
      const defaultTextWrapDimension =
        Math.abs(Math.sin(rotationRadians)) > Math.abs(Math.cos(rotationRadians)) ? height : width;
      const laidOutNode =
        node.kind === 'text'
          ? { ...node, maxWidth: resolveTextWrapWidth(defaultTextWrapDimension, node.maxWidth) }
          : node;
      const zIndex = options.zIndexByObjectId?.[laidOutNode.id];
      nodes.push(zIndex === undefined ? laidOutNode : { ...laidOutNode, zIndex });
    }
  }

  const clipTimes = options.clipTimes ?? EMPTY_CLIP_TIMES;
  if (options.transitions && options.transitions.length > 0) {
    const transitionNodes = options.transitions
      .filter((t) => isTransitionActive(t, timeUs, clipTimes))
      .map((t) =>
        transitionToRenderNode(t, timeUs, width, height, clipTimes, options.propertyAnimations),
      );
    nodes.push(...transitionNodes);
  }

  const colorGrade = options.colorGrade ? normalizeColorGrade(options.colorGrade) : undefined;

  return {
    version: 1,
    compositionId,
    timeUs,
    viewport: { width, height, dpr: 1 },
    background: options.background ?? DARK_BG,
    nodes,
    ...(colorGrade ? { colorGrade } : {}),
  };
}

function resolveBuildOptions(
  transitionsOrOptions?: readonly TransitionV1[] | BuildRenderFrameOptions,
): BuildRenderFrameOptions {
  if (transitionsOrOptions === undefined) return {};
  if (isTransitionList(transitionsOrOptions)) {
    return { transitions: transitionsOrOptions };
  }
  return transitionsOrOptions;
}

function isTransitionList(
  value: readonly TransitionV1[] | BuildRenderFrameOptions,
): value is readonly TransitionV1[] {
  return Array.isArray(value);
}

/** Build a clip-id → startUs map from composition tracks. */
export function clipTimesFromTracks(
  tracks: readonly {
    readonly clips: readonly { readonly id: string; readonly startUs: TimeUs }[];
  }[],
): ClipTimingLookup {
  const map = new Map<string, { readonly startUs: TimeUs }>();
  for (const track of tracks) {
    for (const clip of track.clips) {
      map.set(clip.id, { startUs: clip.startUs });
    }
  }
  return map;
}

/** Transition window: [right.startUs - durationUs, right.startUs). */
export function isTransitionActive(
  transition: TransitionV1,
  timeUs: TimeUs,
  clipTimes: ClipTimingLookup,
): boolean {
  const right = clipTimes.get(transition.rightClipId);
  if (!right) return false;
  const windowStart = right.startUs - transition.durationUs;
  const windowEnd = right.startUs;
  return timeUs >= windowStart && timeUs < windowEnd;
}

/** Progress 0..1 relative to the right-clip junction window. */
export function transitionProgress(
  transition: TransitionV1,
  timeUs: TimeUs,
  clipTimes: ClipTimingLookup,
): number {
  const right = clipTimes.get(transition.rightClipId);
  if (!right || transition.durationUs <= 0) return 0;
  const windowStart = right.startUs - transition.durationUs;
  return Math.min(1, Math.max(0, (timeUs - windowStart) / transition.durationUs));
}

/** Convert a TransitionV1 to a RenderNode for the renderer. */
function transitionToRenderNode(
  transition: TransitionV1,
  timeUs: TimeUs,
  width: number,
  height: number,
  clipTimes: ClipTimingLookup,
  propertyAnimations: JoyProjectV1['propertyAnimations'] | undefined,
): RenderNode {
  const shaderId = resolveTransitionShaderId(transition.type);
  return {
    kind: 'transition',
    id: `transition-${transition.id}`,
    zIndex: 1000, // Render on top of normal content
    opacity: 1,
    transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
    width,
    height,
    color: { r: 0, g: 0, b: 0, a: 0 },
    transitionType: transition.type,
    shaderId,
    progress: transitionProgress(transition, timeUs, clipTimes),
    leftClipId: transition.leftClipId,
    rightClipId: transition.rightClipId,
    params: sampleTransitionParams(transition, timeUs, clipTimes, propertyAnimations),
  };
}

/** Resolve declared numeric uniforms against the transition-local clock. */
export function sampleTransitionParams(
  transition: TransitionV1,
  timeUs: TimeUs,
  clipTimes: ClipTimingLookup,
  propertyAnimations: JoyProjectV1['propertyAnimations'] | undefined,
): Readonly<Record<string, number>> {
  const right = clipTimes.get(transition.rightClipId);
  const defaults = mergeTransitionParams(transition.type, transition.params);
  if (right === undefined) return numericParams(defaults);
  const range = transitionLocalTimeRange(right.startUs, transition.durationUs);
  const staticParams = numericParams(defaults);
  // Vector components can be animated without a matching static project override.
  // Start those bindings from the resolved catalogue/project value, then sample normally.
  for (const animation of Object.values(propertyAnimations ?? {})) {
    const binding = animation.binding;
    if (
      binding.ownerKind !== 'transition' ||
      binding.ownerId !== transition.id ||
      binding.timeDomain !== 'transition-local' ||
      binding.propertyId in staticParams
    )
      continue;
    const value = transitionComponentValue(transition.type, defaults, binding.propertyId);
    if (value !== undefined) staticParams[binding.propertyId] = value;
  }
  const params: Record<string, number> = {};
  for (const [propertyId, staticValue] of Object.entries(staticParams)) {
    const binding = {
      ownerKind: 'transition' as const,
      ownerId: transition.id,
      propertyId,
      timeDomain: 'transition-local' as const,
    };
    const evaluated = evaluateFrameProperty<number>({
      binding,
      staticValue,
      ...(propertyAnimations === undefined ? {} : { animations: propertyAnimations }),
      time: { compositionTimeUs: timeUs, transition: range },
      normalize: (value) =>
        typeof value === 'number' && Number.isFinite(value) ? value : staticValue,
    });
    params[propertyId] = evaluated.value;
  }
  return params;
}

function numericParams(
  params: Readonly<Record<string, number | readonly number[]>>,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(params).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number',
    ),
  );
}

/**
 * Convert VisualObjectTransformV1 → render-ir Transform2D.
 *
 * The evaluated rotation is passed on (T-M05a, ADR-0046 review B2), so the
 * Monitor and the export draw a saved or animated `rotationDeg` the same way.
 * A rotation of 0 (or a value that is not a finite number) adds nothing to the
 * IR, so a frame without rotation is exactly the frame drawn before rotation
 * was connected.
 */
export function transformToRenderTransform(t: VisualObjectTransformV1): Transform2D {
  const base: Transform2D = {
    translateX: t.x,
    translateY: t.y,
    scaleX: t.scaleX,
    scaleY: t.scaleY,
  };
  const crop = t.crop;
  const hasCrop =
    crop !== undefined &&
    [crop.left, crop.top, crop.right, crop.bottom].some(
      (edge) => Number.isFinite(edge) && edge > 0,
    );
  return {
    ...base,
    ...(Number.isFinite(t.rotationDeg) && t.rotationDeg !== 0
      ? { rotationDeg: t.rotationDeg }
      : {}),
    ...renderOrigin(t),
    ...(hasCrop ? { crop } : {}),
  };
}

/**
 * The anchor point as the render origin (T-M05b): only when one was saved and
 * it is not the centre, so a transform without an anchor (every project before
 * v1.1.1) converts exactly as before.
 */
function renderOrigin(t: VisualObjectTransformV1): Pick<Transform2D, 'origin'> {
  const x = Number.isFinite(t.anchorX) ? (t.anchorX as number) : DEFAULT_TRANSFORM_ANCHOR;
  const y = Number.isFinite(t.anchorY) ? (t.anchorY as number) : DEFAULT_TRANSFORM_ANCHOR;
  return x === DEFAULT_TRANSFORM_ANCHOR && y === DEFAULT_TRANSFORM_ANCHOR
    ? {}
    : { origin: { x, y } };
}

export function evaluateEffectInstances(
  instances: readonly EffectInstanceV1[] | undefined,
  timeUs: TimeUs,
  propertyAnimations: JoyProjectV1['propertyAnimations'] | undefined,
): readonly EffectInstanceIR[] | undefined {
  if (!instances?.length) return undefined;
  return instances.map((e): EffectInstanceIR => ({
    id: e.id,
    kind: e.effectId as EffectInstanceIR['kind'],
    enabled: e.enabled,
    params: {
      ...mapParamsToNumbers(sampleEffectParams(e, timeUs, propertyAnimations)),
      ...(e.effectId === 'chroma-key' ? { screen: e.params.screen === 'blue' ? 1 : 0 } : {}),
    },
  }));
}

/** Samples each legacy scalar effect curve at the RenderFrameIR composition time. */
export function sampleEffectParams(
  effect: EffectInstanceV1,
  timeUs: TimeUs,
  propertyAnimations?: JoyProjectV1['propertyAnimations'],
): Readonly<Record<string, EffectParamValue>> {
  const params = { ...effect.params };
  for (const [key, value] of Object.entries(effect.params)) {
    if (typeof value !== 'number') continue;
    const binding = {
      ownerKind: 'object-effect' as const,
      ownerId: effect.id,
      propertyId: key,
      timeDomain: 'composition' as const,
    };
    const legacyCurve = effect.animations?.[key];
    const evaluated = evaluateFrameProperty<number>({
      binding,
      staticValue: value,
      ...(propertyAnimations === undefined ? {} : { animations: propertyAnimations }),
      ...(legacyCurve === undefined
        ? {}
        : {
            legacy: {
              sample: (sampleTimeUs: TimeUs) => sampleLegacyCurve(legacyCurve, sampleTimeUs),
            },
          }),
      time: { compositionTimeUs: timeUs },
      normalize: (next) => (typeof next === 'number' ? next : value),
    });
    params[key] = evaluated.value;
  }
  return params;
}

function mapParamsToNumbers(
  params: Readonly<Record<string, EffectParamValue>>,
): Readonly<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'number') {
      out[key] = value;
    }
  }
  return out;
}

export function normalizeColorGrade(
  grade: ColorGradeV1 | ColorGradeV2 | ColorGradeIR,
): ColorGradeIR {
  if ('version' in grade && grade.version === 2) {
    const adjust = grade.adjust;
    const wheels = grade.wheels;
    return {
      version: 2,
      ...(grade.enabled === undefined ? {} : { enabled: grade.enabled }),
      lift: wheels?.lift.master ?? 0,
      gamma: 1 + (wheels?.gamma.master ?? 0),
      gain: 1 + (wheels?.gain.master ?? 0),
      saturation: adjust?.saturation ?? grade.saturation ?? 1,
      ...(adjust === undefined ? {} : { adjust }),
      ...(wheels === undefined ? {} : { wheels }),
      ...(grade.curves === undefined ? {} : { curves: grade.curves }),
      ...(grade.hsl === undefined ? {} : { hsl: grade.hsl }),
      ...(grade.lut === undefined ? {} : { lut: grade.lut }),
      ...(grade.outputSafety === undefined ? {} : { outputSafety: grade.outputSafety }),
    };
  }
  return {
    lift: grade.lift,
    gamma: grade.gamma,
    gain: grade.gain,
    saturation: grade.saturation,
    ...(grade.lutId !== undefined ? { lutId: grade.lutId } : {}),
  };
}

// ---- palette ----
const WHITE: Rgba = Object.freeze({ r: 255, g: 255, b: 255, a: 255 });
const DARK_BG: Rgba = Object.freeze({ r: 12, g: 16, b: 28, a: 255 });
/** The solid colour behind every frame in export and quality captures (and the Monitor, where it is transparent). */
export const DEFAULT_FRAME_BACKGROUND: Rgba = DARK_BG;
const EMPTY_CLIP_TIMES: ClipTimingLookup = new Map();

/**
 * Overlay objects are bound to a timeline clip through namespaced plugin data.
 * Old projects without an explicit binding remain always visible for backward
 * compatibility; newly inserted text/sticker overlays obey their clip range.
 */
export function isBoundObjectActive(
  project: JoyProjectV1,
  objectId: string,
  timeUs: TimeUs,
  /** Clips on a hidden track (the eye button): an object bound only to hidden clips is not drawn. */
  hiddenClipIds: ReadonlySet<string> = new Set(),
  /**
   * The editor's timeline. A picture or sticker placed from the library or dropped in is a timeline clip that the
   * project's own composition may not list, so the clip's time range is read from both.
   */
  timeline?: { readonly compositions: Readonly<Record<string, BoundClipComposition>> },
  timelineOccurrences?: {
    readonly knownClipIds: ReadonlySet<string>;
    readonly visibleClipIds: ReadonlySet<string>;
  },
  effectiveBindings?: {
    readonly byClip: Readonly<Record<string, readonly string[]>>;
    readonly reservedObjectIds: ReadonlySet<string>;
  },
): boolean {
  const raw = project.pluginData?.['joy.clipObjects'];
  const boundClipIds =
    effectiveBindings === undefined
      ? raw === null || typeof raw !== 'object' || Array.isArray(raw)
        ? []
        : Object.entries(raw as Record<string, unknown>)
            .filter(([, candidate]) => candidate === objectId)
            .map(([clipId]) => clipId)
      : Object.entries(effectiveBindings.byClip)
          .filter(([, candidates]) => candidates.includes(objectId))
          .map(([clipId]) => clipId);
  if (boundClipIds.length === 0) return !effectiveBindings?.reservedObjectIds.has(objectId);
  let fallbackBoundClipIds = boundClipIds;
  if (timelineOccurrences !== undefined) {
    const rootBoundClipIds = boundClipIds.filter((id) => timelineOccurrences.knownClipIds.has(id));
    if (rootBoundClipIds.some((id) => timelineOccurrences.visibleClipIds.has(id))) return true;
    fallbackBoundClipIds = boundClipIds.filter((id) => !timelineOccurrences.knownClipIds.has(id));
    if (fallbackBoundClipIds.length === 0 && rootBoundClipIds.length > 0) return false;
  }
  const plays = (candidate: BoundClipComposition): boolean =>
    candidate.tracks.some((track) =>
      track.clips.some(
        (clip) =>
          fallbackBoundClipIds.includes(clip.id) &&
          !hiddenClipIds.has(clip.id) &&
          timeUs >= clip.startUs &&
          timeUs < clip.startUs + clip.durationUs,
      ),
    );
  return (
    Object.values(project.compositions).some(plays) ||
    (timeline !== undefined && Object.values(timeline.compositions).some(plays))
  );
}

/** The part of a composition that decides when a bound clip plays. */
interface BoundClipComposition {
  readonly tracks: readonly {
    readonly clips: readonly {
      readonly id: string;
      readonly startUs: number;
      readonly durationUs: number;
    }[];
  }[];
}

function textDocumentText(document: TextDocumentV1): string {
  return document.blocks.map((block) => block.runs.map((run) => run.text).join('')).join('\n');
}

function resolveRenderFontFamily(family: string, projectFonts?: ReadonlySet<string>): string {
  if (family.startsWith('joy-project-')) {
    if (!projectFonts?.has(family)) throw new Error('The project font is missing or not declared.');
    return family;
  }
  return resolveContentFontFamily(family);
}

function evaluateTextGradientAnimationOverrides(
  objectId: string,
  style: TextStyleV1 | undefined,
  timeUs: TimeUs,
  propertyAnimations: JoyProjectV1['propertyAnimations'],
): TextGradientAnimationOverrides | undefined {
  if (propertyAnimations === undefined) return undefined;
  let gradientPhase: number | undefined;
  let gradientAngleDeg: number | undefined;
  const phaseBinding = {
    ownerKind: 'visual-object' as const,
    ownerId: objectId,
    propertyId: 'text.gradientPhase',
    timeDomain: 'composition' as const,
  };
  if (propertyAnimations[canonicalBindingKey(phaseBinding)] !== undefined) {
    const evaluated = evaluateFrameProperty<number>({
      binding: phaseBinding,
      staticValue: 0,
      animations: propertyAnimations,
      time: { compositionTimeUs: timeUs },
      normalize: (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0),
    });
    gradientPhase = evaluated.value;
  }
  const angleBinding = {
    ownerKind: 'visual-object' as const,
    ownerId: objectId,
    propertyId: 'text.gradientAngleDeg',
    timeDomain: 'composition' as const,
  };
  if (propertyAnimations[canonicalBindingKey(angleBinding)] !== undefined) {
    const baseAngle = style?.fill.kind === 'linear-gradient' ? style.fill.angleDeg : 90;
    const evaluated = evaluateFrameProperty<number>({
      binding: angleBinding,
      staticValue: baseAngle,
      animations: propertyAnimations,
      time: { compositionTimeUs: timeUs },
      normalize: (v) => (typeof v === 'number' && Number.isFinite(v) ? v : baseAngle),
    });
    gradientAngleDeg = evaluated.value;
  }
  if (gradientPhase === undefined && gradientAngleDeg === undefined) return undefined;
  return {
    ...(gradientPhase !== undefined ? { gradientPhase } : {}),
    ...(gradientAngleDeg !== undefined ? { gradientAngleDeg } : {}),
  };
}

function textDocumentSpans(
  document: TextDocumentV1,
  baseStyle?: TextStyleV1,
  projectFontFamilies?: ReadonlySet<string>,
  textGradientOverrides?: TextGradientAnimationOverrides,
): readonly TextSpan[] {
  const spans: TextSpan[] = [];
  document.blocks.forEach((block, blockIndex) => {
    if (blockIndex > 0) spans.push({ text: '\n', color: parseTextColor('#ffffff') });
    block.runs.forEach((run) => {
      const runFill = run.style?.fill;
      const runFillIR =
        runFill !== undefined ? textFillToIR(runFill, textGradientOverrides) : undefined;
      const runColor =
        run.style?.highlightColor ??
        (runFill?.kind === 'solid'
          ? runFill.color
          : runFill?.kind === 'linear-gradient'
            ? runFill.stops[0]?.color
            : undefined) ??
        (baseStyle?.fill.kind === 'solid' ? baseStyle.fill.color : '#ffffff');
      spans.push({
        text: run.text,
        color: parseTextColor(runColor),
        ...(run.style?.highlightColor === undefined && runFill?.kind !== 'linear-gradient'
          ? {}
          : { emphasis: true }),
        ...(run.style?.fontFamily === undefined
          ? {}
          : { fontFamily: resolveRenderFontFamily(run.style.fontFamily, projectFontFamilies) }),
        ...(run.style?.fontSizePx === undefined ? {} : { fontSizePx: run.style.fontSizePx }),
        ...(run.style?.fontWeight === undefined ? {} : { fontWeight: run.style.fontWeight }),
        ...(run.style?.italic === undefined ? {} : { italic: run.style.italic }),
        ...(runFillIR === undefined ? {} : { fill: runFillIR }),
      });
    });
  });
  return spans;
}

function textFillToIR(fill: TextFillV1, overrides?: TextGradientAnimationOverrides): TextFillIR {
  if (fill.kind === 'solid') return { kind: 'solid', color: parseTextColor(fill.color) };
  const angleDeg = overrides?.gradientAngleDeg ?? fill.angleDeg;
  const gradientPhase = overrides?.gradientPhase;
  return {
    kind: 'linear-gradient',
    angleDeg,
    stops: fill.stops.map((stop) => ({ offset: stop.offset, color: parseTextColor(stop.color) })),
    ...(fill.start !== undefined && fill.end !== undefined
      ? { start: { ...fill.start }, end: { ...fill.end } }
      : {}),
    ...(gradientPhase !== undefined && Number.isFinite(gradientPhase) ? { gradientPhase } : {}),
  };
}

function parseTextColor(value: string, alpha = 1): Rgba {
  const normalized = value.trim().replace(/^#/, '');
  const hex =
    normalized.length === 3
      ? normalized
          .split('')
          .map((channel) => `${channel}${channel}`)
          .join('')
      : normalized;
  if (!/^[0-9a-f]{6}$/iu.test(hex)) return WHITE;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
    a: Math.round(Math.max(0, Math.min(1, alpha)) * 255),
  };
}

function shapeColor(
  kind: 'image' | 'text' | 'shape' | 'null' | 'camera' | 'html-scene',
  shape?: 'rectangle' | 'ellipse',
): Rgba {
  switch (kind) {
    case 'shape':
      return shape === 'rectangle'
        ? { r: 247, g: 185, b: 40, a: 255 }
        : { r: 67, g: 137, b: 255, a: 255 };
    case 'image':
      return { r: 180, g: 180, b: 180, a: 255 }; // placeholder gray
    default:
      return WHITE;
  }
}
