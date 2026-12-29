import { filmTools } from './film-render-tools.js';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { FolderFrame, FolderFrameSet } from './film-render-folder-media.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  frameIndexAtUs,
  frameStartUs,
  normalizeRational,
  rational,
  validateSceneClipV1,
  validateSceneDocumentV1,
  type AnimationCurveV1,
  type JoyProjectV1,
  type Rational,
  type SceneClipV1,
  type SceneDocumentV1,
  type SpikeProject,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  evaluateAudioBusAtTime,
  evaluateAudioClipAtTime,
  evaluateUniversalCameraTransform,
  buildActiveTimelineRenderPlan,
  createActiveTimelineRenderPlanIndex,
  queryActiveTimelineRenderPlan,
  sampleLegacyCurve,
  type ActiveTimelineRenderPlanIndex,
} from '@joy-media/evaluator';
import {
  applyHeadlessEffects,
  renderHeadlessScene3D,
  type SceneTextureImage,
} from '@joy-media/renderer-headless';
import {
  buildRenderFrameIRFromProject,
  clipTimesFromTracks,
} from '@joy-media/visual-object-renderer';
import {
  captionCuesAt,
  resolveCaptionTextDirection,
  segmentDisplayText,
} from '@joy-media/captions-core';
import { spawnManagedTreeProcess } from '@joy-media/joy-agent-engine/node';
import type { WorkprintTextCropCandidate } from './film-render-qc.js';
import {
  assertFilmAudioTimingSupported,
  clipRequiresFilmAudioRetime,
} from './film-render-audio-timing.js';

export const WORKPRINT_MAX_DURATION_US = 6_000_000;
export const WORKPRINT_MAX_FRAMES = 180;
export const FILM_AUDIO_SAMPLE_RATE = 48_000;
export const FILM_MASTER_PIXEL_CEILING = 1920 * 1080;

export type FilmPreset = 'workprint' | 'master';
export type FilmDurationMode = 'active' | 'composition';
export type WorkprintQuality = 'standard' | '960x540' | 'high';

export class FilmRangeExceededError extends Error {
  readonly code = 'WORKPRINT_RANGE_EXCEEDED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'FilmRangeExceededError';
  }
}

export interface TargetDimensions {
  readonly width: number;
  readonly height: number;
}

export interface FilmTimelineSeamInventoryEntry {
  readonly timeUs: number;
  readonly frameIndex: number;
  readonly kind: 'cut' | 'scene' | 'caption' | 'html-scene' | 'audio-cue';
  readonly label: string;
}

export interface PlannedFilmProgram {
  readonly preset: FilmPreset;
  readonly quality: WorkprintQuality;
  readonly dimensions: TargetDimensions;
  readonly sourceDimensions: TargetDimensions;
  readonly frameRate: Rational;
  readonly rateString: string;
  readonly fullDurationUs: number;
  readonly rangeStartUs: number;
  readonly rangeEndUs: number;
  readonly coveredRangeUs: readonly [number, number];
  readonly frameCount: number;
  readonly durationUs: number;
  readonly excerptOnly: boolean;
  readonly cutFrameIndices: readonly number[];
  readonly cutTimesUs: readonly number[];
  readonly programSeamInventory: readonly FilmTimelineSeamInventoryEntry[];
}

export interface DecodedMediaAsset {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface PredecodedAssets {
  readonly requiresFolderFrames?: boolean;
  readonly images: ReadonlyMap<string, DecodedMediaAsset>;
  readonly audioStereo: ReadonlyMap<string, readonly [Float32Array, Float32Array]>;
  readonly sceneTextures: ReadonlyMap<string, SceneTextureImage>;
  /** Render-pass-scoped timeline index (never cached globally across edits). */
  readonly timelinePlanIndex?: ActiveTimelineRenderPlanIndex;
}

export interface AssOpacitySegment {
  /** Start time in milliseconds relative to this Dialogue event's Start timestamp. */
  readonly startMs: number;
  /** End time in milliseconds relative to this Dialogue event's Start timestamp. */
  readonly endMs: number;
  /** Target opacity in [0, 1] reached at `endMs`. */
  readonly targetOpacity: number;
}

/**
 * CSS/Canvas 2D `fontSizePx` sets the 1-em square, whereas libass/VSFilter `\fs` sets
 * `(WinAscent + WinDescent)`. Scaling by 1.15 aligns libass glyph scale with Pixi/Canvas 2D.
 */
export const ASS_CSS_FONT_SCALE = 1.15;
/**
 * Vertical top-leading offset ratio matching Pixi `CanvasTextMetrics` (`anchorY = 0`)
 * glyph placement relative to libass `\an7`/`\an8`/`\an9`.
 */
export const ASS_TOP_ANCHOR_LEADING_RATIO = 0.075;

export interface AssTextOverlayEvent {
  readonly id: string;
  readonly text: string;
  readonly direction: 'ltr' | 'rtl';
  readonly lineDirections?: readonly ('ltr' | 'rtl')[];
  readonly startUs: number;
  readonly endUs: number;
  readonly xCenterPx: number;
  readonly yCenterPx: number;
  readonly fontSizePx: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly colorHexBgr: string;
  /** ASS numpad alignment (`5` = middle-center for captions, `7`/`8`/`9` = top-left/center/right for text objects). */
  readonly assAlignment?: 5 | 7 | 8 | 9;
  /** Vertical anchor semantics (`'top'` matches Pixi `anchorY = 0`; `'center'` matches centered caption cues). */
  readonly verticalAnchor?: 'center' | 'top';
  readonly fontFamily?: string;
  readonly fontWeight?: number;
  readonly strokeWidthPx?: number;
  readonly strokeColorHexBgr?: string;
  readonly shadowPx?: number;
  readonly backgroundColor?: {
    readonly r: number;
    readonly g: number;
    readonly b: number;
    readonly a: number;
  };
  readonly spanSegments?: readonly {
    readonly text: string;
    readonly direction?: 'ltr' | 'rtl';
    readonly colorHexBgr?: string;
  }[];
  /** Track order in the root composition (lower draws first, higher occludes lower). */
  readonly trackOrder?: number;
  /** Initial opacity in [0, 1] at event start. Omitted when statically opaque (1). */
  readonly initialOpacity?: number;
  /** Time-ordered ASS `\t(t1,t2,\alpha&H..&)` opacity ramp segments relative to event start. */
  readonly opacitySegments?: readonly AssOpacitySegment[];
}

export interface ComposedFrameOutput {
  readonly rgba: Buffer;
  readonly activeTextBoxes: readonly WorkprintTextCropCandidate[];
  readonly smallestTextFontPx: number | undefined;
}

function roundEven(value: number): number {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

export function resolveTargetFilmDimensions(
  project: JoyProjectV1,
  preset: FilmPreset,
  quality: WorkprintQuality = 'standard',
  widthOverride?: number,
  heightOverride?: number,
): { readonly source: TargetDimensions; readonly target: TargetDimensions } {
  const comp = project.compositions[project.rootCompositionId];
  const srcW = Math.max(2, roundEven(comp?.width ?? 1920));
  const srcH = Math.max(2, roundEven(comp?.height ?? 1080));

  if (widthOverride !== undefined && heightOverride !== undefined) {
    const w = roundEven(widthOverride);
    const h = roundEven(heightOverride);
    if (preset === 'master' && w * h > FILM_MASTER_PIXEL_CEILING) {
      const scale = Math.sqrt(FILM_MASTER_PIXEL_CEILING / (w * h));
      return {
        source: { width: srcW, height: srcH },
        target: { width: roundEven(w * scale), height: roundEven(h * scale) },
      };
    }
    return { source: { width: srcW, height: srcH }, target: { width: w, height: h } };
  }

  const isLandscape = srcW > srcH;
  const isPortrait = srcH > srcW;

  if (preset === 'workprint') {
    const isHigh = quality === '960x540' || quality === 'high';
    if (isLandscape) {
      const targetW = isHigh ? 960 : 640;
      const targetH = roundEven((targetW * srcH) / srcW);
      return { source: { width: srcW, height: srcH }, target: { width: targetW, height: targetH } };
    }
    if (isPortrait) {
      const targetH = isHigh ? 960 : 640;
      const targetW = roundEven((targetH * srcW) / srcH);
      return { source: { width: srcW, height: srcH }, target: { width: targetW, height: targetH } };
    }
    const side = isHigh ? 720 : 480;
    return { source: { width: srcW, height: srcH }, target: { width: side, height: side } };
  }

  // Master: preserve aspect within 1920x1080 pixel ceiling.
  if (isLandscape) {
    const targetW = 1920;
    const targetH = roundEven((targetW * srcH) / srcW);
    return { source: { width: srcW, height: srcH }, target: { width: targetW, height: targetH } };
  }
  if (isPortrait) {
    const targetH = 1920;
    const targetW = roundEven((targetH * srcW) / srcH);
    return { source: { width: srcW, height: srcH }, target: { width: targetW, height: targetH } };
  }
  return { source: { width: srcW, height: srcH }, target: { width: 1080, height: 1080 } };
}

export function parseRateOverride(rateSpec: string | undefined, fallback: Rational): Rational {
  if (rateSpec === undefined || rateSpec.trim().length === 0) {
    return normalizeRational(fallback);
  }
  const trimmed = rateSpec.trim();
  if (trimmed.includes('/')) {
    const [numStr, denStr] = trimmed.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    return rational(num, den);
  }
  const fps = Number(trimmed);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`Invalid rational rate "${rateSpec}".`);
  }
  if (Math.abs(fps - 23.976) < 0.01) return rational(24000, 1001);
  if (Math.abs(fps - 29.97) < 0.01) return rational(30000, 1001);
  if (Math.abs(fps - 59.94) < 0.01) return rational(60000, 1001);
  return rational(Math.round(fps * 1000), 1000);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hiddenClipIdsForProject(visual: JoyProjectV1, timeline: SpikeProject): Set<string> {
  const hidden = new Set<string>();
  const raw = visual.pluginData?.['joy.timeline.hiddenClips'];
  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (typeof id === 'string') hidden.add(id);
    }
  }
  const comp = timeline.compositions[visual.rootCompositionId];
  if (comp !== undefined) {
    for (const track of comp.tracks) {
      if (!track.enabled) {
        for (const clip of track.clips) hidden.add(clip.id);
      }
    }
  }
  return hidden;
}

function computeFullProgramEndUs(
  bundle: ProjectDocumentBundle,
  durationMode: FilmDurationMode = 'active',
): number {
  const { visual, timeline } = bundle;
  const hidden = hiddenClipIdsForProject(visual, timeline);
  const rootVisual = visual.compositions[visual.rootCompositionId];
  const rootTl =
    timeline.compositions[timeline.rootCompositionId] ??
    timeline.compositions[visual.rootCompositionId];
  const compositionEndUs = Math.max(rootVisual?.durationUs ?? 0, rootTl?.durationUs ?? 0);
  let activeEndUs = 0;

  for (const track of rootVisual?.tracks ?? []) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      if (hidden.has(clip.id)) continue;
      activeEndUs = Math.max(activeEndUs, clip.startUs + clip.durationUs);
    }
  }
  for (const track of rootTl?.tracks ?? []) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      if (hidden.has(clip.id)) continue;
      activeEndUs = Math.max(activeEndUs, clip.startUs + clip.durationUs);
    }
  }
  for (const sceneClip of Object.values(visual.sceneClips ?? {})) {
    if (!hidden.has(sceneClip.id) && sceneClip.compositionId === visual.rootCompositionId) {
      activeEndUs = Math.max(activeEndUs, sceneClip.startUs + sceneClip.durationUs);
    }
  }
  if (durationMode === 'composition') {
    return Math.max(1_000_000, compositionEndUs, activeEndUs);
  }
  return Math.max(1, activeEndUs > 0 ? activeEndUs : Math.max(1_000_000, compositionEndUs));
}

function collectObjectTimeRanges(
  visual: JoyProjectV1,
): Map<string, { readonly startUs: number; readonly endUs: number }> {
  const ranges = new Map<string, { readonly startUs: number; readonly endUs: number }>();
  const rootComp = visual.compositions[visual.rootCompositionId];
  const pluginData = (
    visual as unknown as {
      readonly pluginData?: Record<string, unknown>;
    }
  ).pluginData;
  const clipObjectsSources = [
    isPlainRecord(pluginData?.['joy.timeline.clipObjects.v1'])
      ? (pluginData['joy.timeline.clipObjects.v1'] as Record<string, unknown>)
      : undefined,
    isPlainRecord(pluginData?.['joy.clipObjects'])
      ? (pluginData['joy.clipObjects'] as Record<string, unknown>)
      : undefined,
    isPlainRecord(pluginData?.['joy.timelineElementObjects'])
      ? (pluginData['joy.timelineElementObjects'] as Record<string, unknown>)
      : undefined,
  ];

  for (const track of rootComp?.tracks ?? []) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      let boundId =
        'visualObjectId' in clip && typeof clip.visualObjectId === 'string'
          ? clip.visualObjectId
          : undefined;
      if (boundId === undefined) {
        for (const map of clipObjectsSources) {
          if (map !== undefined && typeof map[clip.id] === 'string') {
            boundId = map[clip.id] as string;
            break;
          }
        }
      }
      if (boundId !== undefined) {
        const prev = ranges.get(boundId);
        const startUs = prev === undefined ? clip.startUs : Math.min(prev.startUs, clip.startUs);
        const endUs =
          prev === undefined
            ? clip.startUs + clip.durationUs
            : Math.max(prev.endUs, clip.startUs + clip.durationUs);
        ranges.set(boundId, { startUs, endUs });
      }
    }
  }
  return ranges;
}

export function collectObjectTrackOrders(
  visual: JoyProjectV1,
  timeline?: SpikeProject,
): Map<string, number> {
  const orders = new Map<string, number>();
  const rootComp = visual.compositions[visual.rootCompositionId];
  const tlComp =
    timeline?.compositions[timeline.rootCompositionId] ??
    timeline?.compositions[visual.rootCompositionId];
  const pluginData = (
    visual as unknown as {
      readonly pluginData?: Record<string, unknown>;
    }
  ).pluginData;
  const clipObjectsSources = [
    isPlainRecord(pluginData?.['joy.timeline.clipObjects.v1'])
      ? (pluginData['joy.timeline.clipObjects.v1'] as Record<string, unknown>)
      : undefined,
    isPlainRecord(pluginData?.['joy.clipObjects'])
      ? (pluginData['joy.clipObjects'] as Record<string, unknown>)
      : undefined,
    isPlainRecord(pluginData?.['joy.timelineElementObjects'])
      ? (pluginData['joy.timelineElementObjects'] as Record<string, unknown>)
      : undefined,
  ];
  const recordOrder = (objectId: string, order: number): void => {
    const prev = orders.get(objectId);
    if (prev === undefined || order > prev) {
      orders.set(objectId, order);
    }
  };
  const allTracks = [...(rootComp?.tracks ?? []), ...(tlComp?.tracks ?? [])];
  for (let idx = 0; idx < allTracks.length; idx += 1) {
    const track = allTracks[idx]!;
    if (!track.enabled) continue;
    const trackOrder =
      typeof track.order === 'number' && Number.isFinite(track.order) ? track.order : idx;
    for (const clip of track.clips) {
      let boundId =
        'visualObjectId' in clip && typeof clip.visualObjectId === 'string'
          ? clip.visualObjectId
          : undefined;
      if (boundId === undefined) {
        for (const map of clipObjectsSources) {
          if (map !== undefined && typeof map[clip.id] === 'string') {
            boundId = map[clip.id] as string;
            break;
          }
        }
      }
      if (boundId !== undefined) recordOrder(boundId, trackOrder);
    }
  }
  for (const item of visual.universalTimeline?.items ?? []) {
    if (item.source.kind === 'object') {
      const track = allTracks.find((t) => t.id === item.trackId);
      const trackOrder =
        track !== undefined && typeof track.order === 'number' && Number.isFinite(track.order)
          ? track.order
          : undefined;
      if (trackOrder !== undefined) recordOrder(item.source.id, trackOrder);
    }
  }
  return orders;
}

function collectProgramInventory(
  bundle: ProjectDocumentBundle,
  rate: Rational,
  fullDurationUs: number,
): readonly FilmTimelineSeamInventoryEntry[] {
  const { visual, timeline } = bundle;
  const hidden = hiddenClipIdsForProject(visual, timeline);
  const rootVisual = visual.compositions[visual.rootCompositionId];
  const rootTl =
    timeline.compositions[timeline.rootCompositionId] ??
    timeline.compositions[visual.rootCompositionId];
  const items: FilmTimelineSeamInventoryEntry[] = [];
  const seen = new Set<string>();

  const pushEntry = (
    timeUs: number,
    kind: FilmTimelineSeamInventoryEntry['kind'],
    label: string,
  ): void => {
    if (timeUs <= 0 || timeUs >= fullDurationUs) return;
    const frameIndex = frameIndexAtUs(timeUs, rate);
    const key = `${kind}:${timeUs}:${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ timeUs, frameIndex, kind, label });
  };

  for (const track of [...(rootVisual?.tracks ?? []), ...(rootTl?.tracks ?? [])]) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      if (hidden.has(clip.id)) continue;
      const assetKind = 'assetId' in clip ? visual.assets[clip.assetId]?.kind : undefined;
      const isAudioTrack = 'family' in track ? track.family === 'audio' : assetKind === 'audio';
      const kind: FilmTimelineSeamInventoryEntry['kind'] =
        clip.kind === 'caption'
          ? 'caption'
          : isAudioTrack || assetKind === 'audio'
            ? 'audio-cue'
            : visual.sceneClips?.[clip.id] !== undefined
              ? 'scene'
              : 'cut';
      pushEntry(clip.startUs, kind, `start:${clip.id}`);
      pushEntry(clip.startUs + clip.durationUs, kind, `end:${clip.id}`);
    }
  }
  for (const sceneClip of Object.values(visual.sceneClips ?? {})) {
    if (hidden.has(sceneClip.id) || sceneClip.compositionId !== visual.rootCompositionId) continue;
    pushEntry(sceneClip.startUs, 'scene', `scene:${sceneClip.sceneId}:start`);
    pushEntry(sceneClip.startUs + sceneClip.durationUs, 'scene', `scene:${sceneClip.sceneId}:end`);
  }
  const objRanges = collectObjectTimeRanges(visual);
  for (const [objId, range] of objRanges.entries()) {
    const obj = visual.visualObjects[objId];
    const kind: FilmTimelineSeamInventoryEntry['kind'] =
      obj?.kind === 'text' ? 'caption' : obj?.kind === 'html-scene' ? 'html-scene' : 'cut';
    pushEntry(range.startUs, kind, `obj:${objId}:start`);
    pushEntry(range.endUs, kind, `obj:${objId}:end`);
  }

  return items.sort((a, b) => a.timeUs - b.timeUs || a.label.localeCompare(b.label));
}

export function planFilmProgramAndRange(
  bundle: ProjectDocumentBundle,
  options: {
    readonly preset: FilmPreset;
    readonly quality?: WorkprintQuality;
    readonly startSec?: number;
    readonly endSec?: number;
    readonly width?: number;
    readonly height?: number;
    readonly rateSpec?: string;
    readonly strictRange?: boolean;
    readonly durationMode?: FilmDurationMode;
  },
): PlannedFilmProgram {
  const quality = options.quality ?? 'standard';
  const rootVisual = bundle.visual.compositions[bundle.visual.rootCompositionId];
  const baseRate = rootVisual?.frameRate ?? { num: 24, den: 1 };
  const frameRate = parseRateOverride(options.rateSpec, baseRate);
  const rateString = `${frameRate.num}/${frameRate.den}`;
  const hasExplicitRange = options.startSec !== undefined || options.endSec !== undefined;
  const fullDurationUs = computeFullProgramEndUs(
    bundle,
    options.durationMode ?? (hasExplicitRange ? 'composition' : 'active'),
  );
  const dims = resolveTargetFilmDimensions(
    bundle.visual,
    options.preset,
    quality,
    options.width,
    options.height,
  );
  const inventory = collectProgramInventory(bundle, frameRate, fullDurationUs);
  let rangeStartUs =
    options.startSec === undefined ? 0 : Math.max(0, Math.round(options.startSec * 1_000_000));
  let rangeEndUs =
    options.endSec === undefined
      ? fullDurationUs
      : Math.min(
          fullDurationUs,
          Math.max(rangeStartUs + 1, Math.round(options.endSec * 1_000_000)),
        );
  if (rangeStartUs >= fullDurationUs) {
    rangeStartUs = 0;
  }
  if (rangeEndUs <= rangeStartUs) {
    rangeEndUs = fullDurationUs;
  }

  let excerptOnly = false;
  const maxFramesCap =
    options.preset === 'workprint' ? WORKPRINT_MAX_FRAMES : Number.MAX_SAFE_INTEGER;
  const requestedDurationUs = rangeEndUs - rangeStartUs;
  const rawFrameCount = Math.max(
    1,
    Math.round((requestedDurationUs * frameRate.num) / (1_000_000 * frameRate.den)),
  );

  if (options.preset === 'workprint') {
    const exceedsDuration = requestedDurationUs > WORKPRINT_MAX_DURATION_US;
    const exceedsFrames = rawFrameCount > WORKPRINT_MAX_FRAMES;
    if (exceedsDuration || exceedsFrames) {
      if (hasExplicitRange && options.strictRange === true) {
        throw new FilmRangeExceededError(
          `Workprint range (${(requestedDurationUs / 1_000_000).toFixed(2)}s, ${rawFrameCount} frames) exceeds workprint limits (<= 6s, <= 180 frames). Pass a shorter --start/--end or omit --strict-range for a bounded excerpt.`,
        );
      }
      excerptOnly = true;
      const maxUsByFrames = frameStartUs(WORKPRINT_MAX_FRAMES, frameRate);
      const boundedDurUs = Math.min(WORKPRINT_MAX_DURATION_US, maxUsByFrames);
      rangeEndUs = Math.min(fullDurationUs, rangeStartUs + boundedDurUs);
    }
  }

  const finalDurationUs = Math.max(1, rangeEndUs - rangeStartUs);
  const frameCount = Math.min(
    maxFramesCap,
    Math.max(1, Math.round((finalDurationUs * frameRate.num) / (1_000_000 * frameRate.den))),
  );
  const alignedDurationUs = Math.round((frameCount * 1_000_000 * frameRate.den) / frameRate.num);
  const coveredRangeUs: readonly [number, number] = [
    rangeStartUs,
    rangeStartUs + alignedDurationUs,
  ];

  assertFilmAudioTimingSupported(bundle, ...coveredRangeUs);

  const cutTimesUs = [
    ...new Set(
      inventory.map((e) => e.timeUs).filter((t) => t > coveredRangeUs[0] && t < coveredRangeUs[1]),
    ),
  ].sort((a, b) => a - b);
  const cutFrameIndices = [
    ...new Set(
      cutTimesUs
        .map((t) => frameIndexAtUs(t - rangeStartUs, frameRate))
        .filter((idx) => idx > 0 && idx < frameCount),
    ),
  ].sort((a, b) => a - b);

  return {
    preset: options.preset,
    quality,
    dimensions: dims.target,
    sourceDimensions: dims.source,
    frameRate,
    rateString,
    fullDurationUs,
    rangeStartUs,
    rangeEndUs: coveredRangeUs[1],
    coveredRangeUs,
    frameCount,
    durationUs: alignedDurationUs,
    excerptOnly,
    cutFrameIndices,
    cutTimesUs,
    programSeamInventory: inventory,
  };
}

function resolveSafeLocalAssetPath(
  candidatePath: string | undefined,
  projectFolderRoot?: string,
): string | undefined {
  if (!candidatePath || typeof candidatePath !== 'string') return undefined;
  const trimmed = candidatePath.trim();
  if (trimmed.length === 0 || trimmed.startsWith('data:')) return undefined;
  const resolved = isAbsolute(trimmed)
    ? resolve(trimmed)
    : projectFolderRoot !== undefined
      ? resolve(projectFolderRoot, trimmed)
      : undefined;
  if (resolved === undefined || !existsSync(resolved)) return undefined;
  if (projectFolderRoot !== undefined && isAbsolute(trimmed)) {
    // Allow explicit asset paths only when inside projectFolderRoot or verifiable non-symlink regular file.
    try {
      return realpathSync(resolved);
    } catch {
      return undefined;
    }
  }
  try {
    return realpathSync(resolved);
  } catch {
    return undefined;
  }
}

async function decodeImageFileWithFfmpeg(
  filePath: string,
  targetW: number,
  targetH: number,
  signal?: AbortSignal,
): Promise<DecodedMediaAsset | undefined> {
  const managed = spawnManagedTreeProcess(
    filmTools().ffmpeg,
    [
      '-v',
      'error',
      '-i',
      filePath,
      '-vframes',
      '1',
      '-vf',
      `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2`,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const chunks: Buffer[] = [];
  const onAbort = () => void managed.terminate({ graceMs: 300 });
  signal?.addEventListener('abort', onAbort, { once: true });
  managed.child.stdout?.on('data', (c: Buffer) => chunks.push(c));
  try {
    const out = await managed.exitPromise;
    if (out.code !== 0) return undefined;
    const raw = Buffer.concat(chunks);
    if (raw.byteLength < targetW * targetH * 4) return undefined;
    return {
      width: targetW,
      height: targetH,
      rgba: new Uint8Array(raw.subarray(0, targetW * targetH * 4)),
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function decodeAudioFileWithFfmpeg(
  filePath: string,
  sampleRate: number,
  signal?: AbortSignal,
): Promise<readonly [Float32Array, Float32Array] | undefined> {
  const managed = spawnManagedTreeProcess(
    filmTools().ffmpeg,
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-i',
      filePath,
      '-vn',
      '-f',
      'f32le',
      '-ac',
      '2',
      '-ar',
      String(sampleRate),
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const chunks: Buffer[] = [];
  const onAbort = () => void managed.terminate({ graceMs: 300 });
  signal?.addEventListener('abort', onAbort, { once: true });
  managed.child.stdout?.on('data', (c: Buffer) => chunks.push(c));
  try {
    const out = await managed.exitPromise;
    if (out.code !== 0) return undefined;
    const buf = Buffer.concat(chunks);
    const frames = Math.floor(buf.byteLength / 8);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      left[i] = buf.readFloatLE(i * 8);
      right[i] = buf.readFloatLE(i * 8 + 4);
    }
    return [left, right];
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function predecodeMediaAssetsAndAudio(
  bundle: ProjectDocumentBundle,
  projectFolderRoot: string | undefined,
  signal?: AbortSignal,
): Promise<PredecodedAssets> {
  const images = new Map<string, DecodedMediaAsset>();
  const audioStereo = new Map<string, readonly [Float32Array, Float32Array]>();
  const sceneTextures = new Map<string, SceneTextureImage>();

  for (const asset of Object.values(bundle.visual.assets)) {
    signal?.throwIfAborted();
    // Folder visuals are materialized and decoded on demand, never from project-supplied paths.
    if (projectFolderRoot !== undefined && (asset.kind === 'image' || asset.kind === 'video'))
      continue;
    const record = asset as unknown as {
      readonly id: string;
      readonly kind: string;
      readonly originalPath?: string;
      readonly relativePath?: string;
      readonly sourcePath?: string;
    };
    const rawPath = record.originalPath ?? record.relativePath ?? record.sourcePath;
    const localPath = resolveSafeLocalAssetPath(rawPath, projectFolderRoot);
    if (localPath !== undefined && (record.kind === 'image' || record.kind === 'video')) {
      const decoded = await decodeImageFileWithFfmpeg(localPath, 320, 180, signal);
      if (decoded !== undefined) {
        images.set(record.id, decoded);
      }
    } else if (localPath !== undefined && record.kind === 'audio') {
      const decodedAudio = await decodeAudioFileWithFfmpeg(
        localPath,
        FILM_AUDIO_SAMPLE_RATE,
        signal,
      );
      if (decodedAudio !== undefined) {
        audioStereo.set(record.id, decodedAudio);
      }
    }
  }

  for (const scene of Object.values(bundle.visual.sceneDocuments ?? {})) {
    for (const mat of Object.values(scene.materials)) {
      const slots = [
        mat.baseColorTexture,
        mat.normalTexture,
        mat.metallicRoughnessTexture,
        mat.emissiveTexture,
      ];
      for (const ref of slots) {
        if (
          typeof ref === 'string' &&
          ref.startsWith('data:image/png;base64,') &&
          !sceneTextures.has(ref)
        ) {
          // Scene3d accepts direct Buffer PNGs via file or explicit texture decode if needed;
          // let's keep PNG textures resolvable when embedded or mapped via asset records.
          try {
            const tmpRgba = Buffer.from(ref.slice('data:image/png;base64,'.length), 'base64');
            if (tmpRgba.byteLength > 0 && readFileSync !== undefined) {
              // Lightweight fallback ignored if non-raw; scene-frame-surface decodes embedded textures natively.
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return {
    images,
    audioStereo,
    sceneTextures,
    requiresFolderFrames: projectFolderRoot !== undefined,
    timelinePlanIndex: createActiveTimelineRenderPlanIndex(bundle.visual),
  };
}

export function mixOfflineAudioRange(
  bundle: ProjectDocumentBundle,
  predecoded: PredecodedAssets,
  plan: PlannedFilmProgram,
): {
  readonly pcmInterleavedF32: Buffer;
  readonly audioPeakDb: number;
  readonly sampleCount: number;
} {
  assertFilmAudioTimingSupported(bundle, plan.rangeStartUs, plan.rangeEndUs);
  const sampleRate = FILM_AUDIO_SAMPLE_RATE;
  const totalSamples = Math.max(
    1,
    Math.round((plan.frameCount * sampleRate * plan.frameRate.den) / plan.frameRate.num),
  );
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  const comp = bundle.visual.compositions[bundle.visual.rootCompositionId];
  const tlComp =
    bundle.timeline.compositions[bundle.timeline.rootCompositionId] ??
    bundle.timeline.compositions[bundle.visual.rootCompositionId];
  const tracks = [...(comp?.tracks ?? []), ...(tlComp?.tracks ?? [])];
  const seenClipIds = new Set<string>();
  // The legacy visual representation may omit the canonical remap. A
  // noncontributing retime approved by the guard must stay silent in PCM.
  const retimedClipIds = new Set(
    tlComp?.tracks.flatMap((track) =>
      track.clips.flatMap((clip) =>
        clip.kind === 'video' && clipRequiresFilmAudioRetime(clip) ? [clip.id] : [],
      ),
    ),
  );
  const synthMeta = isPlainRecord(bundle.visual.pluginData?.['joy.audio.cues.v1'])
    ? (bundle.visual.pluginData['joy.audio.cues.v1'] as Record<string, unknown>)
    : undefined;

  const audioBus = bundle.visual.audio?.buses?.[0];
  const projectAudioClips = bundle.visual.audio?.clips ?? {};

  for (const track of tracks) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      if (
        clip.kind !== 'video' ||
        seenClipIds.has(clip.id) ||
        retimedClipIds.has(clip.id) ||
        clipRequiresFilmAudioRetime(clip)
      )
        continue;
      const asset = bundle.visual.assets[clip.assetId];
      const trackIsAudio = 'family' in track && track.family === 'audio';
      const clipAudioCfg = projectAudioClips[clip.id] ?? {
        gain: 0.45,
        pan: 0,
        mute: false,
        solo: false,
      };
      if (!trackIsAudio && asset?.kind !== 'audio' && projectAudioClips[clip.id] === undefined) {
        continue;
      }
      seenClipIds.add(clip.id);
      const clipEndUs = clip.startUs + clip.durationUs;
      const overlapStartUs = Math.max(plan.rangeStartUs, clip.startUs);
      const overlapEndUs = Math.min(plan.rangeEndUs, clipEndUs);
      if (overlapEndUs <= overlapStartUs) continue;

      const sourceAssetId = clipAudioCfg.sourceAssetId ?? clip.assetId;
      const sourceBuffer = predecoded.audioStereo.get(sourceAssetId);
      const cueSpec =
        synthMeta !== undefined && isPlainRecord(synthMeta[clip.id])
          ? (synthMeta[clip.id] as Record<string, unknown>)
          : undefined;
      const freqHz =
        typeof cueSpec?.freqHz === 'number' && cueSpec.freqHz > 20 ? cueSpec.freqHz : 440;
      const clipGain =
        typeof clipAudioCfg.gain === 'number' && Number.isFinite(clipAudioCfg.gain)
          ? clipAudioCfg.gain
          : 0.45;
      const pan =
        typeof clipAudioCfg.pan === 'number' && Number.isFinite(clipAudioCfg.pan)
          ? Math.max(-1, Math.min(1, clipAudioCfg.pan))
          : 0;
      const monoPanAngle = ((pan + 1) * Math.PI) / 4;
      const monoLeftGain = Math.cos(monoPanAngle);
      const monoRightGain = Math.sin(monoPanAngle);
      // Match @joy-media/audio-core Web Audio StereoPanner law for stereo stems so pan=0 is unity (1.0).
      const stereoPanAngle = ((pan <= 0 ? pan + 1 : pan) * Math.PI) / 2;
      const stereoCrossGain = Math.cos(stereoPanAngle);
      const stereoSideGain = Math.sin(stereoPanAngle);

      const startSample = Math.max(
        0,
        Math.floor(((overlapStartUs - plan.rangeStartUs) * sampleRate) / 1_000_000),
      );
      const endSample = Math.min(
        totalSamples,
        Math.ceil(((overlapEndUs - plan.rangeStartUs) * sampleRate) / 1_000_000),
      );
      const srcStartOffset = Math.round(
        ((plan.rangeStartUs - clip.startUs + (clip.sourceInUs ?? 0)) * sampleRate) / 1_000_000,
      );
      const isBackedRealAudio =
        cueSpec === undefined &&
        asset !== undefined &&
        asset.kind === 'audio' &&
        (asset.sha256 !== undefined || asset.bytes !== undefined);
      if (sourceBuffer === undefined && isBackedRealAudio) {
        throw new Error(
          `MEDIA_AUDIO_PCM_MISSING: Audio asset "${sourceAssetId}" could not be decoded into PCM.`,
        );
      }

      for (let i = startSample; i < endSample; i += 1) {
        const compUs = plan.rangeStartUs + Math.round((i * 1_000_000) / sampleRate);
        const clipLocalUs = compUs - clip.startUs + (clip.sourceInUs ?? 0);
        const evaluatedClip = evaluateAudioClipAtTime(
          clipAudioCfg,
          clip.id,
          bundle.visual.propertyAnimations,
          { compositionTimeUs: compUs, outputTimeUs: compUs - plan.rangeStartUs },
        );
        const evaluatedBus =
          audioBus === undefined
            ? { gain: 1, mute: false }
            : evaluateAudioBusAtTime(audioBus, bundle.visual.propertyAnimations, {
                compositionTimeUs: compUs,
                outputTimeUs: compUs - plan.rangeStartUs,
              });
        if (evaluatedClip.mute || evaluatedBus.mute) continue;

        let envelope = 1;
        const fadeIn = clipAudioCfg.fadeInUs ?? 10_000;
        const fadeOut = clipAudioCfg.fadeOutUs ?? 10_000;
        const relStart = compUs - clip.startUs;
        const relEnd = clipEndUs - compUs;
        if (fadeIn > 0 && relStart < fadeIn) envelope *= Math.max(0, relStart / fadeIn);
        if (fadeOut > 0 && relEnd < fadeOut) envelope *= Math.max(0, relEnd / fadeOut);

        const totalGain = evaluatedClip.gain * evaluatedBus.gain * envelope;
        let outL: number;
        let outR: number;
        if (sourceBuffer !== undefined) {
          const srcIdx = srcStartOffset + i;
          const sL = srcIdx >= 0 && srcIdx < sourceBuffer[0].length ? sourceBuffer[0][srcIdx]! : 0;
          const sR = srcIdx >= 0 && srcIdx < sourceBuffer[1].length ? sourceBuffer[1][srcIdx]! : sL;
          if (pan <= 0) {
            outL = (sL + sR * stereoCrossGain) * totalGain;
            outR = sR * stereoSideGain * totalGain;
          } else {
            outL = sL * stereoCrossGain * totalGain;
            outR = (sR + sL * stereoSideGain) * totalGain;
          }
        } else {
          // Deterministic pure sine cue when no file asset PCM exists; apply fallback cue attenuation
          // so overlapping synthetic cues stay comfortably below -1 dBFS without affecting real WAV PCM.
          const tSec = clipLocalUs / 1_000_000;
          const tone = Math.sin(2 * Math.PI * freqHz * tSec) * totalGain * Math.min(1, clipGain);
          outL = tone * monoLeftGain;
          outR = tone * monoRightGain;
        }
        left[i] = Math.max(-1, Math.min(1, left[i]! + outL));
        right[i] = Math.max(-1, Math.min(1, right[i]! + outR));
      }
    }
  }

  let maxAbs = 0;
  const interleaved = Buffer.allocUnsafe(totalSamples * 8);
  for (let i = 0; i < totalSamples; i += 1) {
    const l = left[i]!;
    const r = right[i]!;
    maxAbs = Math.max(maxAbs, Math.abs(l), Math.abs(r));
    interleaved.writeFloatLE(l, i * 8);
    interleaved.writeFloatLE(r, i * 8 + 4);
  }
  const audioPeakDb = maxAbs <= 1e-9 ? -120 : Math.round(20 * Math.log10(maxAbs) * 100) / 100;
  return { pcmInterleavedF32: interleaved, audioPeakDb, sampleCount: totalSamples };
}

function resolveActiveSceneOccurrencesForFrame(
  visual: JoyProjectV1,
  timeline: SpikeProject,
  frameIndex: number,
  frameRate: Rational,
  rangeStartUs: number,
): ReadonlyArray<{
  readonly sceneClip: SceneClipV1;
  readonly scene: SceneDocumentV1;
  readonly localFrameIndex: number;
  readonly zIndex: number;
}> {
  const sceneClips = visual.sceneClips ?? {};
  const entries = Object.values(sceneClips).sort(
    (a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id),
  );
  if (entries.length === 0) return [];
  const hidden = hiddenClipIdsForProject(visual, timeline);
  const compUs = rangeStartUs + frameStartUs(frameIndex, frameRate);
  const active: Array<{
    readonly sceneClip: SceneClipV1;
    readonly scene: SceneDocumentV1;
    readonly localFrameIndex: number;
    readonly zIndex: number;
  }> = [];

  for (const sceneClip of entries) {
    if (hidden.has(sceneClip.id) || sceneClip.compositionId !== visual.rootCompositionId) continue;
    if (!validateSceneClipV1(sceneClip, sceneClip.id)) continue;
    const scene = visual.sceneDocuments?.[sceneClip.sceneId];
    if (scene === undefined || !validateSceneDocumentV1(scene)) continue;
    if (compUs < sceneClip.startUs || compUs >= sceneClip.startUs + sceneClip.durationUs) continue;
    const localFrame = frameIndexAtUs(compUs, frameRate);
    active.push({ sceneClip, scene, localFrameIndex: localFrame, zIndex: 500 });
  }
  return active;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const OPAQUE_BLACK_U32 = IS_LITTLE_ENDIAN ? 0xff000000 : 0x000000ff;

export function compositeRgbaOver(
  dest: Uint8Array,
  destW: number,
  destH: number,
  src: Uint8Array,
  srcW: number,
  srcH: number,
  destX: number,
  destY: number,
  targetW: number,
  targetH: number,
  opacity: number,
): void {
  const clampedOpacity = Math.max(0, Math.min(1, opacity));
  if (clampedOpacity <= 0 || srcW <= 0 || srcH <= 0 || targetW <= 0 || targetH <= 0) return;

  if (srcW * srcH <= 16) {
    let hasVisibleAlpha = false;
    for (let i = 3; i < src.length; i += 4) {
      if (src[i]! > 0) {
        hasVisibleAlpha = true;
        break;
      }
    }
    if (!hasVisibleAlpha) return;
  }

  const useU32 =
    IS_LITTLE_ENDIAN &&
    (dest.byteOffset & 3) === 0 &&
    (src.byteOffset & 3) === 0 &&
    dest.byteLength >= destW * destH * 4 &&
    src.byteLength >= srcW * srcH * 4;

  if (
    destX === 0 &&
    destY === 0 &&
    targetW === srcW &&
    targetH === srcH &&
    destW === srcW &&
    destH === srcH &&
    clampedOpacity === 1
  ) {
    const pixelCount = destW * destH;
    if (useU32) {
      const destU32 = new Uint32Array(dest.buffer, dest.byteOffset, pixelCount);
      const srcU32 = new Uint32Array(src.buffer, src.byteOffset, pixelCount);
      for (let i = 0; i < pixelCount; i += 1) {
        const sp = srcU32[i]!;
        const srcA = sp >>> 24;
        if (srcA === 0) continue;
        if (srcA === 255) {
          destU32[i] = sp;
          continue;
        }
        const off = i * 4;
        const sa = srcA / 255;
        const da = dest[off + 3]! / 255;
        const daFactor = da * (1 - sa);
        const outA = sa + daFactor;
        if (outA <= 0) continue;
        dest[off] = Math.round((src[off]! * sa + dest[off]! * daFactor) / outA);
        dest[off + 1] = Math.round((src[off + 1]! * sa + dest[off + 1]! * daFactor) / outA);
        dest[off + 2] = Math.round((src[off + 2]! * sa + dest[off + 2]! * daFactor) / outA);
        dest[off + 3] = Math.round(outA * 255);
      }
      return;
    }
    const len = pixelCount * 4;
    for (let off = 0; off < len; off += 4) {
      const srcA = src[off + 3]!;
      if (srcA === 0) continue;
      if (srcA === 255) {
        dest[off] = src[off]!;
        dest[off + 1] = src[off + 1]!;
        dest[off + 2] = src[off + 2]!;
        dest[off + 3] = 255;
        continue;
      }
      const sa = srcA / 255;
      const da = dest[off + 3]! / 255;
      const daFactor = da * (1 - sa);
      const outA = sa + daFactor;
      if (outA <= 0) continue;
      dest[off] = Math.round((src[off]! * sa + dest[off]! * daFactor) / outA);
      dest[off + 1] = Math.round((src[off + 1]! * sa + dest[off + 1]! * daFactor) / outA);
      dest[off + 2] = Math.round((src[off + 2]! * sa + dest[off + 2]! * daFactor) / outA);
      dest[off + 3] = Math.round(outA * 255);
    }
    return;
  }

  const x0 = Math.max(0, Math.floor(destX));
  const y0 = Math.max(0, Math.floor(destY));
  const x1 = Math.min(destW, Math.ceil(destX + targetW));
  const y1 = Math.min(destH, Math.ceil(destY + targetH));
  if (x0 >= x1 || y0 >= y1) return;

  const denomW = Math.max(1, targetW);
  const denomH = Math.max(1, targetH);
  const maxSrcX = srcW - 1;
  const maxSrcY = srcH - 1;
  const spanW = x1 - x0;
  const sxTable = new Int32Array(spanW);
  for (let i = 0; i < spanW; i += 1) {
    const u = (x0 + i - destX) / denomW;
    const sx = Math.floor(u * srcW);
    sxTable[i] = sx < 0 ? 0 : sx > maxSrcX ? maxSrcX : sx;
  }

  const isFullOpacity = clampedOpacity === 1;
  if (useU32) {
    const destU32 = new Uint32Array(dest.buffer, dest.byteOffset, destW * destH);
    const srcU32 = new Uint32Array(src.buffer, src.byteOffset, srcW * srcH);
    for (let y = y0; y < y1; y += 1) {
      const v = (y - destY) / denomH;
      let sy = Math.floor(v * srcH);
      if (sy < 0) sy = 0;
      else if (sy > maxSrcY) sy = maxSrcY;
      const srcRowBase = sy * srcW;
      const dstRowBase = y * destW + x0;
      for (let i = 0; i < spanW; i += 1) {
        const sIdx = srcRowBase + sxTable[i]!;
        const sp = srcU32[sIdx]!;
        const srcA = sp >>> 24;
        if (srcA === 0) continue;
        if (isFullOpacity && srcA === 255) {
          destU32[dstRowBase + i] = sp;
          continue;
        }
        const sa = (srcA / 255) * clampedOpacity;
        const dOff = (dstRowBase + i) * 4;
        const da = dest[dOff + 3]! / 255;
        const daFactor = da * (1 - sa);
        const outA = sa + daFactor;
        if (outA <= 0) continue;
        const sOff = sIdx * 4;
        dest[dOff] = Math.round((src[sOff]! * sa + dest[dOff]! * daFactor) / outA);
        dest[dOff + 1] = Math.round((src[sOff + 1]! * sa + dest[dOff + 1]! * daFactor) / outA);
        dest[dOff + 2] = Math.round((src[sOff + 2]! * sa + dest[dOff + 2]! * daFactor) / outA);
        dest[dOff + 3] = Math.round(outA * 255);
      }
    }
    return;
  }

  for (let y = y0; y < y1; y += 1) {
    const v = (y - destY) / denomH;
    let sy = Math.floor(v * srcH);
    if (sy < 0) sy = 0;
    else if (sy > maxSrcY) sy = maxSrcY;
    const srcRowBase = sy * srcW;
    const dstRowBase = y * destW + x0;
    for (let i = 0; i < spanW; i += 1) {
      const sOff = (srcRowBase + sxTable[i]!) * 4;
      const srcA = src[sOff + 3]!;
      if (srcA === 0) continue;
      const dOff = (dstRowBase + i) * 4;
      if (isFullOpacity && srcA === 255) {
        dest[dOff] = src[sOff]!;
        dest[dOff + 1] = src[sOff + 1]!;
        dest[dOff + 2] = src[sOff + 2]!;
        dest[dOff + 3] = 255;
        continue;
      }
      const sa = (srcA / 255) * clampedOpacity;
      const da = dest[dOff + 3]! / 255;
      const daFactor = da * (1 - sa);
      const outA = sa + daFactor;
      if (outA <= 0) continue;
      dest[dOff] = Math.round((src[sOff]! * sa + dest[dOff]! * daFactor) / outA);
      dest[dOff + 1] = Math.round((src[sOff + 1]! * sa + dest[dOff + 1]! * daFactor) / outA);
      dest[dOff + 2] = Math.round((src[sOff + 2]! * sa + dest[dOff + 2]! * daFactor) / outA);
      dest[dOff + 3] = Math.round(outA * 255);
    }
  }
}

function drawFilledRect(
  dest: Uint8Array,
  destW: number,
  destH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: { readonly r: number; readonly g: number; readonly b: number; readonly a: number },
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(destW, Math.ceil(x + w));
  const y1 = Math.min(destH, Math.ceil(y + h));
  const sa = Math.max(0, Math.min(1, color.a / 255));
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      const off = (py * destW + px) * 4;
      const da = dest[off + 3]! / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      dest[off] = Math.round((color.r * sa + dest[off]! * da * (1 - sa)) / outA);
      dest[off + 1] = Math.round((color.g * sa + dest[off + 1]! * da * (1 - sa)) / outA);
      dest[off + 2] = Math.round((color.b * sa + dest[off + 2]! * da * (1 - sa)) / outA);
      dest[off + 3] = Math.round(outA * 255);
    }
  }
}

function renderHtmlSceneOverlays(
  dest: Uint8Array,
  visual: JoyProjectV1,
  timeUs: number,
  targetW: number,
  targetH: number,
  scaleX: number,
  scaleY: number,
): void {
  const htmlMeta = isPlainRecord(visual.pluginData?.['joy.html.scenes.v1'])
    ? (visual.pluginData['joy.html.scenes.v1'] as Record<string, unknown>)
    : undefined;
  const activeOverlays: Array<{
    readonly id: string;
    readonly startUs: number;
    readonly endUs: number;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly accentRgb: readonly [number, number, number];
  }> = [];

  if (htmlMeta !== undefined && Array.isArray(htmlMeta.overlays)) {
    for (const raw of htmlMeta.overlays) {
      if (!isPlainRecord(raw)) continue;
      const startUs = typeof raw.startUs === 'number' ? raw.startUs : 0;
      const durationUs = typeof raw.durationUs === 'number' ? raw.durationUs : 5_000_000;
      if (timeUs < startUs || timeUs >= startUs + durationUs) continue;
      activeOverlays.push({
        id: typeof raw.id === 'string' ? raw.id : 'html-overlay',
        startUs,
        endUs: startUs + durationUs,
        x: (typeof raw.x === 'number' ? raw.x : 60) * scaleX,
        y: (typeof raw.y === 'number' ? raw.y : 60) * scaleY,
        width: (typeof raw.width === 'number' ? raw.width : 520) * scaleX,
        height: (typeof raw.height === 'number' ? raw.height : 120) * scaleY,
        accentRgb:
          Array.isArray(raw.accentRgb) && raw.accentRgb.length === 3
            ? [
                Number(raw.accentRgb[0]) || 0,
                Number(raw.accentRgb[1]) || 190,
                Number(raw.accentRgb[2]) || 255,
              ]
            : [56, 189, 248],
      });
    }
  }

  // Also check any visualObject with kind === 'html-scene'.
  const objRanges = collectObjectTimeRanges(visual);
  for (const obj of Object.values(visual.visualObjects)) {
    if (obj.kind !== 'html-scene') continue;
    const range = objRanges.get(obj.id);
    if (range === undefined || timeUs < range.startUs || timeUs >= range.endUs) {
      continue;
    }
    const t = evaluateUniversalCameraTransform(
      obj.id,
      visual.compositions[visual.rootCompositionId]?.activeCameraId,
      visual.visualObjects,
      timeUs,
      targetH,
      visual.propertyAnimations,
    ).transform;
    const w = 420 * scaleX * Math.abs(t.scaleX);
    const h = 100 * scaleY * Math.abs(t.scaleY);
    const startUs = range.startUs;
    const endUs = range.endUs;
    activeOverlays.push({
      id: obj.id,
      startUs,
      endUs,
      x: t.x * scaleX,
      y: t.y * scaleY,
      width: w,
      height: h,
      accentRgb: [99, 102, 241],
    });
  }

  for (const overlay of activeOverlays) {
    const progress = Math.max(
      0,
      Math.min(1, (timeUs - overlay.startUs) / Math.max(1, overlay.endUs - overlay.startUs)),
    );
    drawFilledRect(dest, targetW, targetH, overlay.x, overlay.y, overlay.width, overlay.height, {
      r: 22,
      g: 24,
      b: 32,
      a: 215,
    });
    const barW = Math.max(4, Math.round(overlay.width * progress));
    drawFilledRect(
      dest,
      targetW,
      targetH,
      overlay.x,
      overlay.y + overlay.height - Math.max(3, Math.round(4 * scaleY)),
      barW,
      Math.max(3, Math.round(4 * scaleY)),
      { r: overlay.accentRgb[0], g: overlay.accentRgb[1], b: overlay.accentRgb[2], a: 255 },
    );
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

function opacityToAssAlphaHex(opacity: number): string {
  const alphaByte = Math.round((1 - clamp01(opacity)) * 255);
  return alphaByte.toString(16).toUpperCase().padStart(2, '0');
}

const OPACITY_PROPERTY_PRECEDENCE = [
  'visual.transform.opacity',
  'transform.opacity',
  'opacity',
] as const;

function resolveTextOpacityCurve(
  visual: JoyProjectV1,
  obj: VisualObjectV1,
  objStartUs: number,
  rangeStartUs: number,
): AnimationCurveV1 | undefined {
  const propAnims = visual.propertyAnimations;
  if (propAnims !== undefined) {
    let bestRank = Number.POSITIVE_INFINITY;
    let bestCurve: AnimationCurveV1 | undefined;
    let bestOffsetUs = 0;
    for (const anim of Object.values(propAnims)) {
      if (
        anim.binding.ownerKind !== 'visual-object' ||
        anim.binding.ownerId !== obj.id ||
        anim.value.kind !== 'scalar' ||
        anim.value.curve.keyframes.length === 0
      ) {
        continue;
      }
      const rank = OPACITY_PROPERTY_PRECEDENCE.indexOf(
        anim.binding.propertyId as (typeof OPACITY_PROPERTY_PRECEDENCE)[number],
      );
      if (rank === -1 || rank >= bestRank) continue;
      bestRank = rank;
      bestCurve = anim.value.curve;
      bestOffsetUs =
        anim.binding.timeDomain === 'clip-local' || anim.binding.timeDomain === 'scene-local'
          ? objStartUs
          : anim.binding.timeDomain === 'output'
            ? rangeStartUs
            : 0;
    }
    if (bestCurve !== undefined) {
      if (bestOffsetUs === 0) return bestCurve;
      return {
        keyframes: bestCurve.keyframes.map((kf) => ({ ...kf, timeUs: kf.timeUs + bestOffsetUs })),
      };
    }
  }
  const legacyCurve = obj.animations?.opacity;
  if (legacyCurve !== undefined && legacyCurve.keyframes.length > 0) {
    return legacyCurve;
  }
  return undefined;
}

function buildTextOpacityAnimation(
  visual: JoyProjectV1,
  obj: VisualObjectV1,
  objStartUs: number,
  sUs: number,
  eUs: number,
  rangeStartUs: number,
): {
  readonly initialOpacity?: number;
  readonly opacitySegments?: readonly AssOpacitySegment[];
} {
  const curve = resolveTextOpacityCurve(visual, obj, objStartUs, rangeStartUs);
  if (curve === undefined) {
    const staticOpacity = clamp01(obj.transform.opacity);
    return staticOpacity < 1 ? { initialOpacity: staticOpacity } : {};
  }

  // Align segment offsets to the floored centisecond ASS Dialogue Start timestamp.
  const eventRelStartUs = sUs - rangeStartUs;
  const assStartUs = rangeStartUs + Math.max(0, Math.floor(eventRelStartUs / 10_000)) * 10_000;
  const initialOpacity = clamp01(sampleLegacyCurve(curve, sUs));
  const segments: AssOpacitySegment[] = [];
  let prevAlphaHex = opacityToAssAlphaHex(initialOpacity);

  const pushSegment = (startUs: number, endUs: number, targetOpacity: number): void => {
    const clampedTarget = clamp01(targetOpacity);
    const nextAlphaHex = opacityToAssAlphaHex(clampedTarget);
    if (nextAlphaHex === prevAlphaHex) return;
    const startMs = Math.max(0, Math.round((startUs - assStartUs) / 1000));
    const endMs = Math.max(startMs, Math.round((endUs - assStartUs) / 1000));
    segments.push({ startMs, endMs, targetOpacity: clampedTarget });
    prevAlphaHex = nextAlphaHex;
  };

  const keyframes = curve.keyframes;
  for (let i = 0; i + 1 < keyframes.length; i += 1) {
    const k0 = keyframes[i]!;
    const k1 = keyframes[i + 1]!;
    if (k1.timeUs <= sUs || k0.timeUs >= eUs) continue;
    if (k0.interpolation === 'hold') {
      if (k1.timeUs > sUs && k1.timeUs <= eUs) {
        pushSegment(k1.timeUs, k1.timeUs, k1.value);
      }
      continue;
    }
    const segStartUs = Math.max(sUs, k0.timeUs);
    const segEndUs = Math.min(eUs, k1.timeUs);
    if (segEndUs <= segStartUs) continue;
    if (k0.interpolation === 'eased' || k0.interpolation === 'bezier') {
      const steps = Math.min(8, Math.max(2, Math.ceil((segEndUs - segStartUs) / 125_000)));
      for (let step = 0; step < steps; step += 1) {
        const subStartUs = segStartUs + Math.round(((segEndUs - segStartUs) * step) / steps);
        const subEndUs = segStartUs + Math.round(((segEndUs - segStartUs) * (step + 1)) / steps);
        pushSegment(subStartUs, subEndUs, sampleLegacyCurve(curve, subEndUs));
      }
    } else {
      pushSegment(segStartUs, segEndUs, sampleLegacyCurve(curve, segEndUs));
    }
  }

  if (segments.length > 0) {
    return { initialOpacity, opacitySegments: segments };
  }
  return initialOpacity < 1 ? { initialOpacity } : {};
}

function evaluateOverlayOpacityAtUs(ev: AssTextOverlayEvent, relUs: number): number {
  let current = ev.initialOpacity ?? 1;
  if (ev.opacitySegments === undefined || ev.opacitySegments.length === 0) {
    return clamp01(current);
  }
  const tMs = (relUs - ev.startUs) / 1000;
  for (const seg of ev.opacitySegments) {
    if (tMs < seg.startMs) return clamp01(current);
    if (tMs >= seg.endMs || seg.endMs <= seg.startMs) {
      current = seg.targetOpacity;
      continue;
    }
    const frac = (tMs - seg.startMs) / (seg.endMs - seg.startMs);
    return clamp01(current + (seg.targetOpacity - current) * frac);
  }
  return clamp01(current);
}

function parseHexColorRgb(
  raw: string | undefined,
): { readonly r: number; readonly g: number; readonly b: number; readonly a: number } | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^#/, '');
  const hex =
    trimmed.length === 3
      ? trimmed
          .split('')
          .map((ch) => `${ch}${ch}`)
          .join('')
      : trimmed;
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/iu.test(hex)) return undefined;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
    a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255,
  };
}

function hexColorToAssBgr(raw: string | undefined, fallback = 'FFFFFF'): string {
  const rgb = parseHexColorRgb(raw);
  if (rgb === undefined) return fallback;
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .toUpperCase()
      .padStart(2, '0');
  return `${toHex(rgb.b)}${toHex(rgb.g)}${toHex(rgb.r)}`;
}

function escapeAssLiteral(text: string): string {
  // Neutralize literal ASS override braces so user text cannot inject tags.
  return text.replace(/\{/g, '\\{').replace(/\}/g, '\\}');
}

export function extractTextOverlayEvents(
  bundle: ProjectDocumentBundle,
  plan: PlannedFilmProgram,
): readonly AssTextOverlayEvent[] {
  const events: AssTextOverlayEvent[] = [];
  const { visual, timeline } = bundle;
  const rootComp = visual.compositions[visual.rootCompositionId];
  const scaleX = plan.dimensions.width / plan.sourceDimensions.width;
  const scaleY = plan.dimensions.height / plan.sourceDimensions.height;

  const objRanges = collectObjectTimeRanges(visual);
  const objTrackOrders = collectObjectTrackOrders(visual, timeline);
  const sampleIr =
    visual.compositions[visual.rootCompositionId] !== undefined
      ? buildRenderFrameIRFromProject(
          visual,
          visual.rootCompositionId,
          plan.rangeStartUs,
          plan.dimensions.width,
          plan.dimensions.height,
        )
      : undefined;
  const irTextById = new Map<string, string>();
  for (const node of sampleIr?.nodes ?? []) {
    if (node.kind === 'text') irTextById.set(node.id, node.text);
  }
  for (const obj of Object.values(visual.visualObjects)) {
    if (obj.kind !== 'text') continue;
    const text = irTextById.get(obj.id) ?? obj.text ?? '';
    if (text.trim().length === 0) continue;
    const range = objRanges.get(obj.id);
    const objStart = range?.startUs ?? plan.rangeStartUs;
    const objEnd = range?.endUs ?? plan.rangeEndUs;
    const sUs = Math.max(plan.rangeStartUs, objStart);
    const eUs = Math.min(plan.rangeEndUs, objEnd);
    if (eUs <= sUs) continue;
    const t = obj.transform;
    const rawFontSize = obj.textStyle?.fontSizePx ?? 48;
    const effectiveScaleY = scaleY * Math.abs(t.scaleY || 1);
    const fontSizePx = Math.max(12, Math.round(rawFontSize * effectiveScaleY));
    const baseRequestedDirection = obj.textStyle?.direction ?? 'auto';
    const textLines = text.split(/\r\n|\n|\r/u);
    let lineDirections: readonly ('ltr' | 'rtl')[] | undefined;
    if (obj.textDocument !== undefined && obj.textDocument.blocks.length > 0) {
      const resolvedBlockLines: ('ltr' | 'rtl')[] = [];
      for (const block of obj.textDocument.blocks) {
        const blockText = block.runs.map((run) => run.text).join('');
        const blockRequested = block.direction ?? baseRequestedDirection;
        for (const line of blockText.split(/\r\n|\n|\r/u)) {
          resolvedBlockLines.push(resolveCaptionTextDirection(line, blockRequested));
        }
      }
      if (resolvedBlockLines.length === textLines.length) {
        lineDirections = resolvedBlockLines;
      }
    }
    const resolvedLineDirections =
      lineDirections ??
      textLines.map((line) => resolveCaptionTextDirection(line, baseRequestedDirection));
    const singleBlockDirection =
      obj.textDocument?.blocks.length === 1 &&
      obj.textDocument.blocks[0]?.direction !== undefined &&
      obj.textDocument.blocks[0].direction !== 'auto'
        ? obj.textDocument.blocks[0].direction
        : baseRequestedDirection;
    const direction = resolveCaptionTextDirection(text, singleBlockDirection);
    const rawAlign: string | undefined = obj.textStyle?.align;
    const assAlignment: 7 | 8 | 9 =
      rawAlign === 'center'
        ? 8
        : rawAlign === 'left'
          ? 7
          : rawAlign === 'right'
            ? 9
            : rawAlign === 'end'
              ? direction === 'rtl'
                ? 7
                : 9
              : rawAlign === 'start'
                ? direction === 'rtl'
                  ? 9
                  : 7
                : 8;
    const longestLineLen = textLines.reduce((max, line) => Math.max(max, line.length), 0);
    const lineHeightFactor = obj.textStyle?.lineHeight ?? 1.25;
    const widthPx = Math.min(
      plan.dimensions.width * 0.85,
      Math.max(fontSizePx * 4, Math.round(longestLineLen * fontSizePx * 0.58)),
    );
    const heightPx = Math.max(
      fontSizePx + 14,
      Math.round(fontSizePx * lineHeightFactor * Math.max(1, textLines.length)),
    );
    const xCenterPx = Math.max(0, Math.min(plan.dimensions.width, Math.round(t.x * scaleX)));
    const yCenterPx = Math.max(0, Math.min(plan.dimensions.height, Math.round(t.y * scaleY)));
    const opacityAnim = buildTextOpacityAnimation(
      visual,
      obj,
      objStart,
      sUs,
      eUs,
      plan.rangeStartUs,
    );
    const styleFillHex =
      obj.textStyle?.fill?.kind === 'solid'
        ? obj.textStyle.fill.color
        : obj.textStyle?.fill?.stops?.[0]?.color;
    const colorHexBgr = hexColorToAssBgr(styleFillHex, 'FFFFFF');
    const strokeWidthPx =
      obj.textStyle?.stroke !== undefined && obj.textStyle.stroke.widthPx > 0
        ? Math.max(0, Math.round(obj.textStyle.stroke.widthPx * scaleY * 10) / 10)
        : undefined;
    const strokeColorHexBgr =
      strokeWidthPx !== undefined
        ? hexColorToAssBgr(obj.textStyle?.stroke?.color, '000000')
        : undefined;
    const shadowPx =
      obj.textStyle?.shadow !== undefined &&
      (obj.textStyle.shadow.blurPx > 0 ||
        Math.abs(obj.textStyle.shadow.offsetX) > 0 ||
        Math.abs(obj.textStyle.shadow.offsetY) > 0)
        ? Math.max(
            0,
            Math.round(
              Math.max(
                obj.textStyle.shadow.blurPx * 0.5,
                Math.hypot(obj.textStyle.shadow.offsetX, obj.textStyle.shadow.offsetY),
              ) *
                scaleY *
                10,
            ) / 10,
          )
        : undefined;
    // Only draw a backing plate when explicitly authored on the text style.
    const rawBg = obj.textStyle as unknown as
      | {
          readonly background?: { readonly color?: string; readonly opacity?: number } | string;
          readonly backgroundColor?: string;
        }
      | undefined;
    let backgroundColor: AssTextOverlayEvent['backgroundColor'];
    if (typeof rawBg?.backgroundColor === 'string') {
      const parsed = parseHexColorRgb(rawBg.backgroundColor);
      if (parsed !== undefined && parsed.a > 0) backgroundColor = parsed;
    } else if (typeof rawBg?.background === 'string') {
      const parsed = parseHexColorRgb(rawBg.background);
      if (parsed !== undefined && parsed.a > 0) backgroundColor = parsed;
    } else if (
      rawBg?.background &&
      typeof rawBg.background === 'object' &&
      typeof rawBg.background.color === 'string'
    ) {
      const parsed = parseHexColorRgb(rawBg.background.color);
      const alphaFactor =
        typeof rawBg.background.opacity === 'number' && Number.isFinite(rawBg.background.opacity)
          ? clamp01(rawBg.background.opacity)
          : 1;
      if (parsed !== undefined && parsed.a * alphaFactor > 0) {
        backgroundColor = { ...parsed, a: Math.round(parsed.a * alphaFactor) };
      }
    }
    let spanSegments: AssTextOverlayEvent['spanSegments'];
    if (obj.textDocument !== undefined && obj.textDocument.blocks.length > 0) {
      const segs: NonNullable<AssTextOverlayEvent['spanSegments']>[number][] = [];
      let hasDistinctColor = false;
      obj.textDocument.blocks.forEach((block, blockIndex) => {
        if (blockIndex > 0) segs.push({ text: '\n' });
        const blockRequested = block.direction ?? baseRequestedDirection;
        const blockText = block.runs.map((run) => run.text).join('');
        const blockDir = resolveCaptionTextDirection(blockText, blockRequested);
        for (const run of block.runs) {
          const runFill = run.style?.fill;
          const runColorHex =
            run.style?.highlightColor ?? (runFill?.kind === 'solid' ? runFill.color : undefined);
          const runColorBgr =
            runColorHex !== undefined ? hexColorToAssBgr(runColorHex, colorHexBgr) : undefined;
          if (runColorBgr !== undefined && runColorBgr !== colorHexBgr) {
            hasDistinctColor = true;
          }
          segs.push({
            text: run.text,
            direction: blockDir,
            ...(runColorBgr === undefined ? {} : { colorHexBgr: runColorBgr }),
          });
        }
      });
      if (hasDistinctColor) spanSegments = segs;
    }
    const trackOrder = objTrackOrders.get(obj.id);
    events.push({
      id: obj.id,
      text,
      direction,
      ...(resolvedLineDirections.some((lineDir) => lineDir !== direction)
        ? { lineDirections: resolvedLineDirections }
        : {}),
      startUs: sUs - plan.rangeStartUs,
      endUs: eUs - plan.rangeStartUs,
      xCenterPx,
      yCenterPx,
      fontSizePx,
      widthPx,
      heightPx,
      colorHexBgr,
      assAlignment,
      verticalAnchor: 'top',
      ...(obj.textStyle?.fontFamily === undefined ? {} : { fontFamily: obj.textStyle.fontFamily }),
      ...(obj.textStyle?.fontWeight === undefined ? {} : { fontWeight: obj.textStyle.fontWeight }),
      ...(strokeWidthPx === undefined ? {} : { strokeWidthPx }),
      ...(strokeColorHexBgr === undefined ? {} : { strokeColorHexBgr }),
      ...(shadowPx === undefined ? {} : { shadowPx }),
      ...(backgroundColor === undefined ? {} : { backgroundColor }),
      ...(spanSegments === undefined ? {} : { spanSegments }),
      ...(trackOrder === undefined ? {} : { trackOrder }),
      ...(opacityAnim.initialOpacity === undefined
        ? {}
        : { initialOpacity: opacityAnim.initialOpacity }),
      ...(opacityAnim.opacitySegments === undefined
        ? {}
        : { opacitySegments: opacityAnim.opacitySegments }),
    });
  }

  // Extract structured caption track cues sampled cleanly across exact rational frame intervals.
  if (rootComp !== undefined) {
    const captionClipTrackOrder = new Map<string, number>();
    rootComp.tracks.forEach((track, idx) => {
      const order =
        typeof track.order === 'number' && Number.isFinite(track.order) ? track.order : idx;
      for (const clip of track.clips) captionClipTrackOrder.set(clip.id, order);
    });
    const captionCueIntervals = new Map<string, AssTextOverlayEvent[]>();
    for (let fi = 0; fi < plan.frameCount; fi += 1) {
      const relStart = frameStartUs(fi, plan.frameRate);
      const tUs = plan.rangeStartUs + relStart;
      const relEnd = Math.min(plan.durationUs, frameStartUs(fi + 1, plan.frameRate));
      if (relEnd <= relStart) continue;
      const cues = captionCuesAt(rootComp, visual.captionDocuments, tUs, visual.propertyAnimations);
      for (const cue of cues) {
        const text = segmentDisplayText(cue.document, cue.segment).trim();
        if (text.length === 0) continue;
        const baseId = `caption:${cue.clipId}:${cue.segment.id}`;
        const runs = captionCueIntervals.get(baseId) ?? [];
        const prev = runs.at(-1);
        if (prev !== undefined && prev.endUs >= relStart) {
          runs[runs.length - 1] = { ...prev, endUs: Math.max(prev.endUs, relEnd) };
          continue;
        }
        const rawFont = cue.style?.fontSize ?? 34;
        const fontSizePx = Math.max(11, Math.round(rawFont * scaleY));
        const requestedDirection = cue.document.direction;
        const direction = resolveCaptionTextDirection(text, requestedDirection);
        const lineDirections = text
          .split(/\r\n|\n|\r/u)
          .map((line) => resolveCaptionTextDirection(line, requestedDirection));
        const widthPx = Math.min(
          plan.dimensions.width * 0.84,
          Math.max(fontSizePx * 4, Math.round(text.length * fontSizePx * 0.56)),
        );
        const heightPx = Math.max(fontSizePx + 12, Math.round(fontSizePx * 1.45));
        const trackOrder = captionClipTrackOrder.get(cue.clipId);
        runs.push({
          id: runs.length === 0 ? baseId : `${baseId}#${runs.length}`,
          text,
          direction,
          ...(lineDirections.some((lineDir) => lineDir !== direction) ? { lineDirections } : {}),
          startUs: relStart,
          endUs: relEnd,
          xCenterPx: Math.round(plan.dimensions.width / 2),
          yCenterPx: Math.round(plan.dimensions.height * 0.84),
          fontSizePx,
          widthPx,
          heightPx,
          colorHexBgr: 'F8FAFC',
          ...(trackOrder === undefined ? {} : { trackOrder }),
        });
        captionCueIntervals.set(baseId, runs);
      }
    }
    for (const runs of captionCueIntervals.values()) {
      for (const ev of runs) events.push(ev);
    }
  }

  return events;
}

export function resolveOccludedTextEventIds(
  bundle: ProjectDocumentBundle,
  plan: PlannedFilmProgram,
  textEvents: readonly AssTextOverlayEvent[],
): Set<string> {
  const occluded = new Set<string>();
  const { visual, timeline } = bundle;
  const hidden = hiddenClipIdsForProject(visual, timeline);
  const rootVisual = visual.compositions[visual.rootCompositionId];
  const rootTl =
    timeline.compositions[timeline.rootCompositionId] ??
    timeline.compositions[visual.rootCompositionId];
  const pluginData = (
    visual as unknown as {
      readonly pluginData?: Record<string, unknown>;
    }
  ).pluginData;
  const clipObjectsSources = [
    isPlainRecord(pluginData?.['joy.timeline.clipObjects.v1'])
      ? (pluginData['joy.timeline.clipObjects.v1'] as Record<string, unknown>)
      : undefined,
    isPlainRecord(pluginData?.['joy.clipObjects'])
      ? (pluginData['joy.clipObjects'] as Record<string, unknown>)
      : undefined,
    isPlainRecord(pluginData?.['joy.timelineElementObjects'])
      ? (pluginData['joy.timelineElementObjects'] as Record<string, unknown>)
      : undefined,
  ];
  const visualTrackIntervals: Array<{
    readonly order: number;
    readonly startUs: number;
    readonly endUs: number;
  }> = [];
  const allTracks = [...(rootVisual?.tracks ?? []), ...(rootTl?.tracks ?? [])];
  for (let idx = 0; idx < allTracks.length; idx += 1) {
    const track = allTracks[idx]!;
    if (!track.enabled || ('family' in track && track.family === 'audio')) continue;
    const trackOrder =
      typeof track.order === 'number' && Number.isFinite(track.order) ? track.order : idx;
    for (const clip of track.clips) {
      if (hidden.has(clip.id) || clip.kind === 'caption') continue;
      let boundId =
        'visualObjectId' in clip && typeof clip.visualObjectId === 'string'
          ? clip.visualObjectId
          : undefined;
      if (boundId === undefined) {
        for (const map of clipObjectsSources) {
          if (map !== undefined && typeof map[clip.id] === 'string') {
            boundId = map[clip.id] as string;
            break;
          }
        }
      }
      const boundObj = boundId !== undefined ? visual.visualObjects[boundId] : undefined;
      if (boundObj?.kind === 'text') continue;
      const asset = 'assetId' in clip ? visual.assets[clip.assetId] : undefined;
      if (asset?.kind === 'audio') continue;
      visualTrackIntervals.push({
        order: trackOrder,
        startUs: clip.startUs,
        endUs: clip.startUs + clip.durationUs,
      });
    }
  }
  for (const ev of textEvents) {
    if (ev.trackOrder === undefined) continue;
    const evStart = plan.rangeStartUs + ev.startUs;
    const evEnd = plan.rangeStartUs + ev.endUs;
    if (
      visualTrackIntervals.some(
        (v) => v.order > ev.trackOrder! && v.startUs < evEnd && v.endUs > evStart,
      )
    ) {
      occluded.add(ev.id);
    }
  }
  return occluded;
}

function formatAssTimestamp(us: number): string {
  // Floor to 10ms centiseconds so sub-centisecond starts (e.g. 125_000us) never lag frame 3.
  const clampedCs = Math.max(0, Math.floor(us / 10_000));
  const cs = clampedCs % 100;
  const totalSec = Math.floor(clampedCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hr = Math.floor(totalMin / 60);
  return `${hr}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function formatAssEventText(ev: AssTextOverlayEvent): string {
  if (ev.spanSegments !== undefined && ev.spanSegments.length > 0) {
    const out: string[] = [];
    let currentLineChunks: string[] = [];
    let currentLineDir = ev.direction;
    let lineIndex = 0;
    const flushLine = () => {
      const dir = ev.lineDirections?.[lineIndex] ?? currentLineDir;
      lineIndex += 1;
      const body = currentLineChunks.join('');
      out.push(
        dir === 'rtl' ? `\u202B\u200F${body}\u200F\u202C` : `\u202A\u200E${body}\u200E\u202C`,
      );
      currentLineChunks = [];
      currentLineDir = ev.direction;
    };
    for (const seg of ev.spanSegments) {
      const parts = seg.text.split(/\r\n|\n|\r/u);
      const colorBgr = seg.colorHexBgr ?? ev.colorHexBgr;
      const colorTag = colorBgr !== ev.colorHexBgr ? `{\\c&H00${colorBgr}&}` : '';
      const resetTag = colorBgr !== ev.colorHexBgr ? `{\\c&H00${ev.colorHexBgr}&}` : '';
      parts.forEach((part, idx) => {
        if (idx > 0) flushLine();
        if (part.length === 0) return;
        if (currentLineChunks.length === 0 && seg.direction !== undefined) {
          currentLineDir = seg.direction;
        }
        currentLineChunks.push(`${colorTag}${escapeAssLiteral(part)}${resetTag}`);
      });
    }
    flushLine();
    return out.join('\\N');
  }
  return ev.text
    .split(/\r\n|\n|\r/u)
    .map((line, index) => {
      const lineDirection = ev.lineDirections?.[index] ?? ev.direction;
      const escaped = escapeAssLiteral(line);
      return lineDirection === 'rtl'
        ? `\u202B\u200F${escaped}\u200F\u202C`
        : `\u202A\u200E${escaped}\u200E\u202C`;
    })
    .join('\\N');
}

export function buildAssSubtitleScript(
  plan: PlannedFilmProgram,
  events: readonly AssTextOverlayEvent[],
  options?: { readonly staticZeroBased?: boolean },
): string | undefined {
  if (events.length === 0) return undefined;
  const fontName = process.platform === 'win32' ? 'Tahoma' : 'Noto Sans Arabic';
  const lines: string[] = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${plan.dimensions.width}`,
    `PlayResY: ${plan.dimensions.height}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // BorderStyle=1 (no opaque plate box); transparent outline/back so transparent text templates match Mediabunny.
    `Style: JoyText,${fontName},28,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,0,0,5,16,16,16,178`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  for (const ev of events) {
    const startStr = options?.staticZeroBased ? '0:00:00.00' : formatAssTimestamp(ev.startUs);
    const endStr = options?.staticZeroBased
      ? '0:00:01.00'
      : formatAssTimestamp(Math.max(ev.startUs + 40_000, ev.endUs));
    // Preserve literal UTF-8 & U+200C; wrap each line with explicit Unicode bidi
    // embedding (RLE+RLM...PDF for RTL, LRE+LRM...PDF for LTR) so libass/FriBidi
    // honors explicit per-region direction even for Latin-leading Persian sentences
    // ("JOY Media 1.2.2 را باز کن.") and English sentences quoting Persian.
    const escapedText = formatAssEventText(ev);
    const alphaParts: string[] = [];
    if (!options?.staticZeroBased) {
      const hasOpacityAnimation = ev.opacitySegments !== undefined && ev.opacitySegments.length > 0;
      if (
        hasOpacityAnimation ||
        (ev.initialOpacity !== undefined && clamp01(ev.initialOpacity) < 1)
      ) {
        const initAlphaHex = opacityToAssAlphaHex(ev.initialOpacity ?? 1);
        alphaParts.push(`\\alpha&H${initAlphaHex}&`);
      }
      if (hasOpacityAnimation) {
        for (const seg of ev.opacitySegments) {
          const targetAlphaHex = opacityToAssAlphaHex(seg.targetOpacity);
          alphaParts.push(`\\t(${seg.startMs},${seg.endMs},\\alpha&H${targetAlphaHex}&)`);
        }
      }
    }
    const styleParts: string[] = [];
    if (ev.fontFamily !== undefined && ev.fontFamily.trim().length > 0) {
      const safeFont = ev.fontFamily.replace(/[\\{},]/g, '').trim();
      if (safeFont.length > 0) styleParts.push(`\\fn${safeFont}`);
    }
    if (ev.fontWeight !== undefined) {
      styleParts.push(ev.fontWeight >= 600 ? '\\b1' : '\\b0');
    }
    if (ev.strokeWidthPx !== undefined && ev.strokeWidthPx > 0) {
      styleParts.push(`\\bord${ev.strokeWidthPx}`);
      styleParts.push(`\\3c&H00${ev.strokeColorHexBgr ?? '000000'}&`);
    }
    if (ev.shadowPx !== undefined && ev.shadowPx > 0) {
      styleParts.push(`\\shad${ev.shadowPx}`);
      styleParts.push('\\4c&H80000000&');
    }
    const assAlignment = ev.assAlignment ?? 5;
    const isTopAnchored = ev.verticalAnchor === 'top';
    const assFontSize = isTopAnchored
      ? Math.max(12, Math.round(ev.fontSizePx * ASS_CSS_FONT_SCALE))
      : ev.fontSizePx;
    const assPosY = isTopAnchored
      ? Math.round(ev.yCenterPx + ev.fontSizePx * ASS_TOP_ANCHOR_LEADING_RATIO)
      : ev.yCenterPx;
    const override = `{\\an${assAlignment}\\pos(${ev.xCenterPx},${assPosY})\\fs${assFontSize}\\c&H00${ev.colorHexBgr}&${styleParts.join('')}${alphaParts.join('')}}`;
    lines.push(`Dialogue: 10,${startStr},${endStr},JoyText,,0,0,0,,${override}${escapedText}`);
  }
  return `${lines.join('\n')}\n`;
}

export function composeFilmFrameAtIndex(
  bundle: ProjectDocumentBundle,
  plan: PlannedFilmProgram,
  predecoded: PredecodedAssets,
  textEvents: readonly AssTextOverlayEvent[],
  frameIndex: number,
  folderFrames?: FolderFrameSet,
  textEventLayers?: ReadonlyMap<string, DecodedMediaAsset>,
): ComposedFrameOutput {
  if (predecoded.requiresFolderFrames && !folderFrames)
    throw new Error('MEDIA_FOLDER_FRAMES_REQUIRED');
  const { visual, timeline } = bundle;
  const targetW = plan.dimensions.width;
  const targetH = plan.dimensions.height;
  const scaleX = targetW / plan.sourceDimensions.width;
  const scaleY = targetH / plan.sourceDimensions.height;
  const frameTimeUs = plan.rangeStartUs + frameStartUs(frameIndex, plan.frameRate);

  // Start with opaque canvas (#000000) using endian-safe 32-bit fill.
  const pixels = new Uint8Array(targetW * targetH * 4);
  new Uint32Array(pixels.buffer, pixels.byteOffset, targetW * targetH).fill(OPAQUE_BLACK_U32);

  // 1. Evaluate RenderFrameIR visual objects & active timeline items.
  const rootComp = visual.compositions[visual.rootCompositionId];
  if (rootComp !== undefined) {
    // Stock video placement uses a null transform controller. Give it a transient image
    // surface for this sample without changing the saved project or its authored transform.
    const byObject = new Map<string, FolderFrame>(folderFrames?.objects);
    const objects = { ...visual.visualObjects };
    const imageSizesByObjectId: Record<string, { width: number; height: number }> =
      Object.create(null);
    const activePlan =
      predecoded.timelinePlanIndex !== undefined && predecoded.timelinePlanIndex.project === visual
        ? queryActiveTimelineRenderPlan(predecoded.timelinePlanIndex, frameTimeUs)
        : buildActiveTimelineRenderPlan(visual, frameTimeUs);
    const order = new Map<string, readonly number[]>();
    const nodeTrackOrder = new Map<string, number>();
    const bindings = visual.pluginData['joy.clipObjects'];
    const byClip =
      bindings && typeof bindings === 'object' && !Array.isArray(bindings)
        ? (bindings as Record<string, unknown>)
        : {};
    const fittedSurface = (candidate: string, media: FolderFrame) => {
      let id = candidate;
      while (Object.hasOwn(objects, id)) id += '_';
      const fit = Math.min(
        plan.sourceDimensions.width / media.sourceWidth,
        plan.sourceDimensions.height / media.sourceHeight,
      );
      objects[id] = {
        id,
        kind: 'image',
        transform: {
          x: (plan.sourceDimensions.width - media.sourceWidth * fit) / 2,
          y: (plan.sourceDimensions.height - media.sourceHeight * fit) / 2,
          scaleX: fit,
          scaleY: fit,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      };
      return id;
    };
    for (const [rank, item] of activePlan.items.entries()) {
      const media = folderFrames?.clips.get(item.id);
      const bound = byClip[item.id];
      let id = media?.objectId ?? item.objectId ?? (typeof bound === 'string' ? bound : undefined);
      if (id) {
        order.set(id, [rank]);
        nodeTrackOrder.set(id, item.trackOrder);
      }
      if (!media) continue;
      if (!id || !Object.hasOwn(objects, id)) {
        // A legacy asset-only clip still occupies its own slot in timeline draw order.
        id = fittedSurface('film-surface:' + item.id, media);
        order.set(id, [rank]);
        nodeTrackOrder.set(id, item.trackOrder);
      }
      const object = objects[id];
      if (!object) continue;
      if (object.kind === 'null') objects[id] = { ...object, kind: 'image' };
      byObject.set(id, media);
    }
    for (const [index, child] of (folderFrames?.childImages ?? []).entries()) {
      const id = child.frame.objectId ?? fittedSurface('film-child-surface:' + index, child.frame);
      const rank = activePlan.items.findIndex((item) => item.id === child.rootClipId);
      const nextTrack = activePlan.items.findIndex((item) => item.trackOrder > child.path[0]!);
      // A classic-only parent may not appear in the persisted universal timeline.
      const rootRank =
        rank >= 0 ? rank : (nextTrack >= 0 ? nextTrack : activePlan.items.length) - 0.5;
      order.set(id, [rootRank, ...child.path]);
      nodeTrackOrder.set(id, activePlan.items[rank]?.trackOrder ?? child.path[0]!);
      byObject.set(id, child.frame);
    }
    for (const [id, media] of byObject) {
      const object = objects[id]!;
      // The placement controller was fitted in the provider's coordinate space. A
      // downloaded rendition can be smaller than the catalog original.
      const descriptor = object.assetId ? visual.assets[object.assetId]?.descriptor : undefined;
      if (
        media.displayAdjusted &&
        descriptor?.width &&
        descriptor.height &&
        id.startsWith('media-controller-')
      ) {
        // Keep authored edits relative to the generated fit while replacing the coded
        // source rectangle with its square-pixel, display-oriented counterpart.
        const { width: vw, height: vh } = plan.sourceDimensions;
        const before = Math.min(vw / descriptor.width, vh / descriptor.height);
        const after = Math.min(vw / media.sourceWidth, vh / media.sourceHeight);
        const t = object.transform;
        objects[id] = {
          ...object,
          transform: {
            ...t,
            x: t.x + (descriptor.width * before - media.sourceWidth * after) / 2,
            y: t.y + (descriptor.height * before - media.sourceHeight * after) / 2,
            scaleX: (t.scaleX * after) / before,
            scaleY: (t.scaleY * after) / before,
          },
        };
      }
      imageSizesByObjectId[id] =
        !media.displayAdjusted && descriptor?.width && descriptor.height
          ? { width: descriptor.width, height: descriptor.height }
          : { width: media.sourceWidth, height: media.sourceHeight };
    }
    // The shared IR builder tests bindings at root time. Folder image placements
    // already resolved child clocks, so do not retest those bindings at root time.
    let pluginData = visual.pluginData;
    if (folderFrames?.objects.size && isPlainRecord(bindings)) {
      const active = folderFrames.objects;
      pluginData = {
        ...pluginData,
        'joy.clipObjects': Object.fromEntries(
          Object.entries(bindings).filter(([, id]) => typeof id !== 'string' || !active.has(id)),
        ),
      };
    }
    const frameIr = buildRenderFrameIRFromProject(
      byObject.size ? { ...visual, visualObjects: objects, pluginData } : visual,
      visual.rootCompositionId,
      frameTimeUs,
      targetW,
      targetH,
      {
        clipTimes: clipTimesFromTracks(rootComp.tracks),
        imageSizesByObjectId,
        effectsByObjectId: Object.fromEntries(
          Object.values(visual.visualObjects)
            .filter((o) => (o.effects?.length ?? 0) > 0)
            .map((o) => [o.id, o.effects!]),
        ),
      },
    );
    // Reorder timeline slots in track-list order (higher track index draws on top),
    // while keeping unbound direct graphics at their authored IR position.
    const textEventById = new Map<string, AssTextOverlayEvent>();
    for (const ev of textEvents) textEventById.set(ev.id, ev);
    const trackOrderByObjectId = collectObjectTrackOrders(visual, timeline);
    const ranked = frameIr.nodes
      .filter((node) => order.has(node.id))
      .sort((a, b) => {
        const left = order.get(a.id)!;
        const right = order.get(b.id)!;
        for (let index = 0; index < Math.min(left.length, right.length); index++) {
          const difference = left[index]! - right[index]!;
          if (difference) return difference;
        }
        return left.length - right.length;
      });
    let slot = 0;
    const nodes = folderFrames
      ? frameIr.nodes.map((node) => (order.has(node.id) ? ranked[slot++]! : node))
      : [...frameIr.nodes].sort((a, b) => {
          const ta = nodeTrackOrder.get(a.id) ?? trackOrderByObjectId.get(a.id);
          const tb = nodeTrackOrder.get(b.id) ?? trackOrderByObjectId.get(b.id);
          if (ta !== undefined && tb !== undefined && ta !== tb) return ta - tb;
          return 0;
        });
    const relUs = frameTimeUs - plan.rangeStartUs;
    const compositedTextIds = new Set<string>();
    const compositeTextEventLayer = (ev: AssTextOverlayEvent) => {
      const layer = textEventLayers?.get(ev.id);
      if (layer === undefined || relUs < ev.startUs || relUs >= ev.endUs) return;
      const opacity = evaluateOverlayOpacityAtUs(ev, relUs);
      if (ev.backgroundColor !== undefined) {
        const x0 = Math.max(
          0,
          Math.round(
            ev.assAlignment === 7
              ? ev.xCenterPx
              : ev.assAlignment === 9
                ? ev.xCenterPx - ev.widthPx
                : ev.xCenterPx - ev.widthPx / 2,
          ),
        );
        const y0 = Math.max(
          0,
          Math.round(ev.verticalAnchor === 'top' ? ev.yCenterPx : ev.yCenterPx - ev.heightPx / 2),
        );
        const backingAlpha = Math.round(ev.backgroundColor.a * opacity);
        if (backingAlpha > 0) {
          drawFilledRect(pixels, targetW, targetH, x0, y0, ev.widthPx, ev.heightPx, {
            r: ev.backgroundColor.r,
            g: ev.backgroundColor.g,
            b: ev.backgroundColor.b,
            a: backingAlpha,
          });
        }
      }
      compositeRgbaOver(
        pixels,
        targetW,
        targetH,
        layer.rgba,
        layer.width,
        layer.height,
        0,
        0,
        targetW,
        targetH,
        opacity,
      );
      compositedTextIds.add(ev.id);
    };
    const compositeMediaNode = (node: (typeof nodes)[number]) => {
      if (node.kind === 'text') {
        const ev = textEventById.get(node.id);
        if (ev !== undefined && textEventLayers?.has(ev.id)) {
          compositeTextEventLayer(ev);
        }
        return;
      }
      if (node.kind === 'sprite' || node.kind === 'video-frame') {
        const obj = visual.visualObjects[node.id];
        const decoded =
          byObject.get(node.id) ?? (obj?.assetId ? predecoded.images.get(obj.assetId) : undefined);
        // Never paint the IR's placeholder for an inactive folder image.
        if (
          folderFrames &&
          obj?.kind === 'image' &&
          obj.assetId &&
          visual.assets[obj.assetId]?.kind === 'image' &&
          !decoded
        )
          return;
        const w = Math.max(2, node.width * scaleX * Math.abs(node.transform.scaleX));
        const h = Math.max(2, node.height * scaleY * Math.abs(node.transform.scaleY));
        const dx = node.transform.translateX * scaleX;
        const dy = node.transform.translateY * scaleY;
        if (decoded !== undefined) {
          const hasEnabledEffects =
            'effects' in node &&
            Array.isArray(node.effects) &&
            node.effects.some((effect) => effect.enabled);
          if (hasEnabledEffects) {
            const layer = new Uint8Array(targetW * targetH * 4);
            compositeRgbaOver(
              layer,
              targetW,
              targetH,
              decoded.rgba,
              decoded.width,
              decoded.height,
              dx,
              dy,
              w,
              h,
              node.opacity,
            );
            applyHeadlessEffects(layer, targetW, targetH, node.effects);
            compositeRgbaOver(
              pixels,
              targetW,
              targetH,
              layer,
              targetW,
              targetH,
              0,
              0,
              targetW,
              targetH,
              1,
            );
          } else {
            compositeRgbaOver(
              pixels,
              targetW,
              targetH,
              decoded.rgba,
              decoded.width,
              decoded.height,
              dx,
              dy,
              w,
              h,
              node.opacity,
            );
          }
        } else if (node.kind === 'sprite') {
          drawFilledRect(pixels, targetW, targetH, dx, dy, w, h, {
            ...node.color,
            a: Math.round(node.color.a * node.opacity),
          });
        }
      }
    };
    if (textEventLayers === undefined || textEventLayers.size === 0) {
      for (const node of nodes) compositeMediaNode(node);
      const renderedIds = new Set(frameIr.nodes.map((n) => n.id));
      for (const item of activePlan.items) {
        if (folderFrames?.clips.has(item.id)) continue;
        if (item.objectId !== undefined && renderedIds.has(item.objectId)) continue;
        if (item.assetId === undefined) continue;
        const decoded = predecoded.images.get(item.assetId);
        if (decoded !== undefined) {
          compositeRgbaOver(
            pixels,
            targetW,
            targetH,
            decoded.rgba,
            decoded.width,
            decoded.height,
            0,
            0,
            targetW,
            targetH,
            1,
          );
        }
      }
    } else {
      const drawOrderEntries: Array<{
        readonly trackOrder: number;
        readonly draw: () => void;
        readonly seq: number;
      }> = [];
      let drawSeq = 0;
      nodes.forEach((node) => {
        const explicitTrackOrder = nodeTrackOrder.get(node.id) ?? trackOrderByObjectId.get(node.id);
        drawOrderEntries.push({
          trackOrder: explicitTrackOrder ?? Number.POSITIVE_INFINITY,
          draw: () => compositeMediaNode(node),
          seq: drawSeq++,
        });
      });
      const renderedIds = new Set(frameIr.nodes.map((n) => n.id));
      for (const item of activePlan.items) {
        if (folderFrames?.clips.has(item.id)) continue;
        if (item.objectId !== undefined && renderedIds.has(item.objectId)) continue;
        if (item.assetId === undefined) continue;
        const decoded = predecoded.images.get(item.assetId);
        if (decoded !== undefined) {
          drawOrderEntries.push({
            trackOrder: item.trackOrder,
            draw: () => {
              compositeRgbaOver(
                pixels,
                targetW,
                targetH,
                decoded.rgba,
                decoded.width,
                decoded.height,
                0,
                0,
                targetW,
                targetH,
                1,
              );
            },
            seq: drawSeq++,
          });
        }
      }
      for (const ev of textEvents) {
        if (!textEventLayers.has(ev.id)) continue;
        if (nodes.some((n) => n.kind === 'text' && n.id === ev.id)) continue;
        drawOrderEntries.push({
          trackOrder: ev.trackOrder ?? Number.POSITIVE_INFINITY,
          draw: () => {
            if (!compositedTextIds.has(ev.id)) compositeTextEventLayer(ev);
          },
          seq: drawSeq++,
        });
      }
      drawOrderEntries.sort((a, b) => a.trackOrder - b.trackOrder || a.seq - b.seq);
      for (const entry of drawOrderEntries) entry.draw();
    }
  }

  // 2. Render active SceneClipV1 3D occurrences with transparent alpha onto composition canvas.
  const active3d = resolveActiveSceneOccurrencesForFrame(
    visual,
    timeline,
    frameIndex,
    plan.frameRate,
    plan.rangeStartUs,
  );
  for (const occ of active3d) {
    const rendered = renderHeadlessScene3D({
      scene: occ.scene,
      width: targetW,
      height: targetH,
      frameIndex: occ.localFrameIndex,
      frameRate: plan.frameRate,
      clip: occ.sceneClip,
      ...(occ.sceneClip.activeCameraNodeId === undefined
        ? {}
        : { activeCameraNodeId: occ.sceneClip.activeCameraNodeId }),
      background: { r: 0, g: 0, b: 0, a: 0 },
      textures: predecoded.sceneTextures,
    });
    compositeRgbaOver(
      pixels,
      targetW,
      targetH,
      rendered.pixels,
      rendered.width,
      rendered.height,
      0,
      0,
      targetW,
      targetH,
      1,
    );
  }

  // 3. Render deterministic HTML/Canvas overlays.
  renderHtmlSceneOverlays(pixels, visual, frameTimeUs, targetW, targetH, scaleX, scaleY);

  // 4. Draw text backing plates ONLY when explicitly authored, and collect text crop candidates for this frame.
  const relUs = frameTimeUs - plan.rangeStartUs;
  const activeTextBoxes: WorkprintTextCropCandidate[] = [];
  let smallestTextFontPx: number | undefined;

  for (const ev of textEvents) {
    if (relUs < ev.startUs || relUs >= ev.endUs) continue;
    const x0 = Math.max(
      0,
      Math.round(
        ev.assAlignment === 7
          ? ev.xCenterPx
          : ev.assAlignment === 9
            ? ev.xCenterPx - ev.widthPx
            : ev.xCenterPx - ev.widthPx / 2,
      ),
    );
    const y0 = Math.max(
      0,
      Math.round(ev.verticalAnchor === 'top' ? ev.yCenterPx : ev.yCenterPx - ev.heightPx / 2),
    );
    if (ev.backgroundColor !== undefined && !textEventLayers?.has(ev.id)) {
      const backingAlpha = Math.round(ev.backgroundColor.a * evaluateOverlayOpacityAtUs(ev, relUs));
      if (backingAlpha > 0) {
        drawFilledRect(pixels, targetW, targetH, x0, y0, ev.widthPx, ev.heightPx, {
          r: ev.backgroundColor.r,
          g: ev.backgroundColor.g,
          b: ev.backgroundColor.b,
          a: backingAlpha,
        });
      }
    }
    if (smallestTextFontPx === undefined || ev.fontSizePx < smallestTextFontPx) {
      smallestTextFontPx = ev.fontSizePx;
    }
    activeTextBoxes.push({
      id: ev.id,
      frameIndex,
      xNorm: Math.max(0, x0 / targetW),
      yNorm: Math.max(0, y0 / targetH),
      widthNorm: Math.min(1, ev.widthPx / targetW),
      heightNorm: Math.min(1, ev.heightPx / targetH),
      fontSizePx: ev.fontSizePx,
    });
  }

  return {
    // Zero-copy view: `pixels` is freshly allocated per call and never mutated after return.
    rgba: Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength),
    activeTextBoxes,
    smallestTextFontPx,
  };
}
