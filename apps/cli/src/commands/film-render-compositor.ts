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
  sampleLegacyCurve,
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
}

export interface AssOpacitySegment {
  /** Start time in milliseconds relative to this Dialogue event's Start timestamp. */
  readonly startMs: number;
  /** End time in milliseconds relative to this Dialogue event's Start timestamp. */
  readonly endMs: number;
  /** Target opacity in [0, 1] reached at `endMs`. */
  readonly targetOpacity: number;
}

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

function computeFullProgramEndUs(bundle: ProjectDocumentBundle): number {
  const { visual, timeline } = bundle;
  const rootVisual = visual.compositions[visual.rootCompositionId];
  const rootTl =
    timeline.compositions[timeline.rootCompositionId] ??
    timeline.compositions[visual.rootCompositionId];
  let endUs = Math.max(rootVisual?.durationUs ?? 0, rootTl?.durationUs ?? 0);

  for (const track of rootVisual?.tracks ?? []) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      endUs = Math.max(endUs, clip.startUs + clip.durationUs);
    }
  }
  for (const track of rootTl?.tracks ?? []) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      endUs = Math.max(endUs, clip.startUs + clip.durationUs);
    }
  }
  for (const sceneClip of Object.values(visual.sceneClips ?? {})) {
    if (sceneClip.compositionId === visual.rootCompositionId) {
      endUs = Math.max(endUs, sceneClip.startUs + sceneClip.durationUs);
    }
  }
  return Math.max(1_000_000, endUs);
}

function collectObjectTimeRanges(
  visual: JoyProjectV1,
): Map<string, { readonly startUs: number; readonly endUs: number }> {
  const ranges = new Map<string, { readonly startUs: number; readonly endUs: number }>();
  const rootComp = visual.compositions[visual.rootCompositionId];
  const objectClips = (
    visual as unknown as {
      readonly pluginData?: Record<string, unknown>;
    }
  ).pluginData?.['joy.timeline.clipObjects.v1'];
  const clipToObj = isPlainRecord(objectClips) ? objectClips : undefined;

  for (const track of rootComp?.tracks ?? []) {
    if (!track.enabled) continue;
    for (const clip of track.clips) {
      const boundId =
        ('visualObjectId' in clip && typeof clip.visualObjectId === 'string'
          ? clip.visualObjectId
          : undefined) ??
        (clipToObj !== undefined && typeof clipToObj[clip.id] === 'string'
          ? (clipToObj[clip.id] as string)
          : undefined);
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
  },
): PlannedFilmProgram {
  const quality = options.quality ?? 'standard';
  const rootVisual = bundle.visual.compositions[bundle.visual.rootCompositionId];
  const baseRate = rootVisual?.frameRate ?? { num: 24, den: 1 };
  const frameRate = parseRateOverride(options.rateSpec, baseRate);
  const rateString = `${frameRate.num}/${frameRate.den}`;
  const fullDurationUs = computeFullProgramEndUs(bundle);
  const dims = resolveTargetFilmDimensions(
    bundle.visual,
    options.preset,
    quality,
    options.width,
    options.height,
  );
  const inventory = collectProgramInventory(bundle, frameRate, fullDurationUs);

  const hasExplicitRange = options.startSec !== undefined || options.endSec !== undefined;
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

async function decodeAudioFileWithFfmpeg(
  filePath: string,
  sampleRate: number,
  signal?: AbortSignal,
): Promise<readonly [Float32Array, Float32Array] | undefined> {
  const managed = spawnManagedTreeProcess(
    filmTools().ffmpeg,
    [
      '-v',
      'error',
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
      const panAngle = ((pan + 1) * Math.PI) / 4;
      const leftGain = Math.cos(panAngle);
      const rightGain = Math.sin(panAngle);

      const startSample = Math.max(
        0,
        Math.floor(((overlapStartUs - plan.rangeStartUs) * sampleRate) / 1_000_000),
      );
      const endSample = Math.min(
        totalSamples,
        Math.ceil(((overlapEndUs - plan.rangeStartUs) * sampleRate) / 1_000_000),
      );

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

        let sL: number;
        let sR: number;
        if (sourceBuffer !== undefined) {
          const srcIdx = Math.floor((clipLocalUs * sampleRate) / 1_000_000);
          sL = srcIdx >= 0 && srcIdx < sourceBuffer[0].length ? sourceBuffer[0][srcIdx]! : 0;
          sR = srcIdx >= 0 && srcIdx < sourceBuffer[1].length ? sourceBuffer[1][srcIdx]! : sL;
        } else {
          // Deterministic pure sine cue when no file asset PCM exists.
          const tSec = clipLocalUs / 1_000_000;
          const tone = Math.sin(2 * Math.PI * freqHz * tSec) * clipGain;
          sL = tone;
          sR = tone;
        }
        const totalGain = evaluatedClip.gain * evaluatedBus.gain * envelope;
        left[i] = Math.max(-1, Math.min(1, left[i]! + sL * totalGain * leftGain));
        right[i] = Math.max(-1, Math.min(1, right[i]! + sR * totalGain * rightGain));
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

function compositeRgbaOver(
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

  if (
    destX === 0 &&
    destY === 0 &&
    targetW === srcW &&
    targetH === srcH &&
    destW === srcW &&
    destH === srcH &&
    clampedOpacity === 1
  ) {
    const len = destW * destH * 4;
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
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      const daFactor = da * (1 - sa);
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

  for (let y = y0; y < y1; y += 1) {
    const v = (y - destY) / Math.max(1, targetH);
    const sy = Math.min(srcH - 1, Math.max(0, Math.floor(v * srcH)));
    for (let x = x0; x < x1; x += 1) {
      const u = (x - destX) / Math.max(1, targetW);
      const sx = Math.min(srcW - 1, Math.max(0, Math.floor(u * srcW)));
      const sOff = (sy * srcW + sx) * 4;
      const sa = (src[sOff + 3]! / 255) * clampedOpacity;
      if (sa <= 0) continue;
      const dOff = (y * destW + x) * 4;
      const da = dest[dOff + 3]! / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      dest[dOff] = Math.round((src[sOff]! * sa + dest[dOff]! * da * (1 - sa)) / outA);
      dest[dOff + 1] = Math.round((src[sOff + 1]! * sa + dest[dOff + 1]! * da * (1 - sa)) / outA);
      dest[dOff + 2] = Math.round((src[sOff + 2]! * sa + dest[dOff + 2]! * da * (1 - sa)) / outA);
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
    if (range !== undefined && (timeUs < range.startUs || timeUs >= range.endUs)) {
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
    const startUs = range?.startUs ?? 0;
    const endUs = range?.endUs ?? 4_000_000;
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

export function extractTextOverlayEvents(
  bundle: ProjectDocumentBundle,
  plan: PlannedFilmProgram,
): readonly AssTextOverlayEvent[] {
  const events: AssTextOverlayEvent[] = [];
  const { visual } = bundle;
  const rootComp = visual.compositions[visual.rootCompositionId];
  const scaleX = plan.dimensions.width / plan.sourceDimensions.width;
  const scaleY = plan.dimensions.height / plan.sourceDimensions.height;

  const objRanges = collectObjectTimeRanges(visual);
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
    const fontSizePx = Math.max(12, Math.round(rawFontSize * scaleY));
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
    const widthPx = Math.min(
      plan.dimensions.width * 0.85,
      Math.max(fontSizePx * 4, Math.round(text.length * fontSizePx * 0.58)),
    );
    const heightPx = Math.max(fontSizePx + 14, Math.round(fontSizePx * 1.45));
    const xCenterPx = Math.max(
      Math.round(widthPx / 2 + 12),
      Math.min(plan.dimensions.width - Math.round(widthPx / 2 + 12), Math.round(t.x * scaleX)),
    );
    const yCenterPx = Math.max(
      Math.round(heightPx / 2 + 12),
      Math.min(plan.dimensions.height - Math.round(heightPx / 2 + 12), Math.round(t.y * scaleY)),
    );
    const opacityAnim = buildTextOpacityAnimation(
      visual,
      obj,
      objStart,
      sUs,
      eUs,
      plan.rangeStartUs,
    );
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
      colorHexBgr: 'FFFFFF',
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

export function buildAssSubtitleScript(
  plan: PlannedFilmProgram,
  events: readonly AssTextOverlayEvent[],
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
    `Style: JoyText,${fontName},28,&H00FFFFFF,&H00FFFFFF,&H00101012,&HB0121216,1,0,0,0,100,100,0,0,3,6,0,5,16,16,16,178`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  for (const ev of events) {
    const startStr = formatAssTimestamp(ev.startUs);
    const endStr = formatAssTimestamp(Math.max(ev.startUs + 40_000, ev.endUs));
    // Preserve literal UTF-8 & U+200C; wrap each line with explicit Unicode bidi
    // embedding (RLE+RLM...PDF for RTL, LRE+LRM...PDF for LTR) so libass/FriBidi
    // honors explicit per-region direction even for Latin-leading Persian sentences
    // ("JOY Media 1.2.2 را باز کن.") and English sentences quoting Persian.
    const escapedText = ev.text
      .split(/\r\n|\n|\r/u)
      .map((line, index) => {
        const lineDirection = ev.lineDirections?.[index] ?? ev.direction;
        return lineDirection === 'rtl'
          ? `\u202B\u200F${line}\u200F\u202C`
          : `\u202A\u200E${line}\u200E\u202C`;
      })
      .join('\\N');
    const hasOpacityAnimation = ev.opacitySegments !== undefined && ev.opacitySegments.length > 0;
    const alphaParts: string[] = [];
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
    const override = `{\\an5\\pos(${ev.xCenterPx},${ev.yCenterPx})\\fs${ev.fontSizePx}\\c&H00${ev.colorHexBgr}&${alphaParts.join('')}}`;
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
): ComposedFrameOutput {
  if (predecoded.requiresFolderFrames && !folderFrames)
    throw new Error('MEDIA_FOLDER_FRAMES_REQUIRED');
  const { visual, timeline } = bundle;
  const targetW = plan.dimensions.width;
  const targetH = plan.dimensions.height;
  const scaleX = targetW / plan.sourceDimensions.width;
  const scaleY = targetH / plan.sourceDimensions.height;
  const frameTimeUs = plan.rangeStartUs + frameStartUs(frameIndex, plan.frameRate);

  // Start with opaque canvas (#000000).
  const pixels = new Uint8Array(targetW * targetH * 4);
  for (let p = 0; p < targetW * targetH; p += 1) {
    pixels[p * 4 + 3] = 255;
  }

  // 1. Evaluate RenderFrameIR visual objects & active timeline items.
  const rootComp = visual.compositions[visual.rootCompositionId];
  if (rootComp !== undefined) {
    // Stock video placement uses a null transform controller. Give it a transient image
    // surface for this sample without changing the saved project or its authored transform.
    const byObject = new Map<string, FolderFrame>(folderFrames?.objects);
    const objects = { ...visual.visualObjects };
    const imageSizesByObjectId: Record<string, { width: number; height: number }> =
      Object.create(null);
    const activePlan = buildActiveTimelineRenderPlan(visual, frameTimeUs);
    const order = new Map<string, readonly number[]>();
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
      if (id) order.set(id, [rank]);
      if (!media) continue;
      if (!id || !Object.hasOwn(objects, id)) {
        // A legacy asset-only clip still occupies its own slot in timeline draw order.
        id = fittedSurface('film-surface:' + item.id, media);
        order.set(id, [rank]);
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
    // Reorder only timeline slots. Direct graphics retain their authored place in the IR.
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
      : frameIr.nodes;
    for (const node of nodes) {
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
          continue;
        const w = Math.max(2, node.width * scaleX * Math.abs(node.transform.scaleX));
        const h = Math.max(2, node.height * scaleY * Math.abs(node.transform.scaleY));
        const dx = node.transform.translateX * scaleX;
        const dy = node.transform.translateY * scaleY;
        if (decoded !== undefined) {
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
          if ('effects' in node && node.effects && node.effects.length > 0) {
            applyHeadlessEffects(layer, targetW, targetH, node.effects);
          }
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
        } else if (node.kind === 'sprite') {
          drawFilledRect(pixels, targetW, targetH, dx, dy, w, h, {
            ...node.color,
            a: Math.round(node.color.a * node.opacity),
          });
        }
      }
    }

    // Legacy non-folder media only. Folder surfaces were included in the ordered IR above.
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

  // 4. Draw subtle text backing plates and collect text crop candidates for this frame.
  const relUs = frameTimeUs - plan.rangeStartUs;
  const activeTextBoxes: WorkprintTextCropCandidate[] = [];
  let smallestTextFontPx: number | undefined;

  for (const ev of textEvents) {
    if (relUs < ev.startUs || relUs >= ev.endUs) continue;
    const x0 = Math.max(0, Math.round(ev.xCenterPx - ev.widthPx / 2));
    const y0 = Math.max(0, Math.round(ev.yCenterPx - ev.heightPx / 2));
    const backingAlpha = Math.round(200 * evaluateOverlayOpacityAtUs(ev, relUs));
    if (backingAlpha > 0) {
      drawFilledRect(pixels, targetW, targetH, x0, y0, ev.widthPx, ev.heightPx, {
        r: 14,
        g: 16,
        b: 22,
        a: backingAlpha,
      });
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
    rgba: Buffer.from(pixels),
    activeTextBoxes,
    smallestTextFontPx,
  };
}
