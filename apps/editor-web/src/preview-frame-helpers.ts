import type { ImageDataLike } from '@joy-media/playback-engine';
import type { ColorGradeIR } from '@joy-media/render-ir';
import type {
  JoyProjectV1,
  SpikeProject,
  TransitionV1,
  VideoClip,
} from '@joy-media/project-schema';
import { evaluateColorGradeAtTime } from '@joy-media/evaluator';
import {
  declaredProjectFontFamilies,
  isColorLutReferenceAvailable,
} from '@joy-media/project-schema';
import {
  clipTimesFromTracks,
  isTransitionActive,
  normalizeColorGrade,
  type BuildRenderFrameOptions,
  type ClipTimingLookup,
} from '@joy-media/visual-object-renderer';
import { applyColorGradeToPixels, type ParsedCubeLut } from '@joy-media/renderer-pixi';
import { applyLog100ToRgba } from '@joy-media/visual-effects';
import {
  flattenRootTimelineVideoClips,
  rootTimelineVideoClipById,
  flattenRootTimelineVideoClipsForFrameSampling,
} from './timeline-nested-playback.js';
import { effectInstancesForTimelineClip, effectsByObjectIdAt } from './adjustment-render.js';
import { stickerImageCache } from './editor-runtime-singletons.js';
import { readClipObjectMap } from './sticker-bindings.js';
import { monitorVisualLayerFractions } from './monitor/monitor-layer-order.js';
import {
  exportTransitionOccurrenceAt,
  indexExportOccurrences,
  type ExportTransitionOccurrence,
} from './export-occurrences.js';

/**
 * Frame-building helpers shared by the monitor preview and the export path.
 * Moved out of App.tsx unchanged (T-M02a).
 */

/** IR options for preview/export: saved background, effects, grade, and clip-timed transitions. */
export function renderFrameOptions(
  project: JoyProjectV1,
  timeline: SpikeProject,
  timeUs: number,
  imageSizesByObjectId?: Readonly<
    Record<string, { readonly width: number; readonly height: number }>
  >,
  hiddenClipIds?: ReadonlySet<string>,
  sampleClippedRemaps = false,
  previewPair: ExportTransitionOccurrence | null | undefined = sampleClippedRemaps
    ? undefined
    : resolvePreviewTransition(project, timeline, timeUs, hiddenClipIds),
): BuildRenderFrameOptions {
  const outputGrade =
    project.colorGrade !== undefined &&
    'version' in project.colorGrade &&
    project.colorGrade.version === 2
      ? evaluateColorGradeAtTime(
          project.colorGrade,
          project.propertyAnimations,
          { scope: 'output' },
          { compositionTimeUs: timeUs, outputTimeUs: timeUs },
          {
            isLutReferenceAvailable: (reference) =>
              reference !== undefined && isColorLutReferenceAvailable(reference, project.assets),
          },
        )
      : project.colorGrade;
  const background = compositionBackground(project);
  return {
    projectFontFamilies: declaredProjectFontFamilies(project),
    ...(background === undefined ? {} : { background }),
    effectsByObjectId: effectsByObjectIdAt(project, timeline, timeUs),
    clipGradesByImageId: clipGradesByImageIdAt(project, timeline, timeUs, sampleClippedRemaps),
    propertyAnimations: project.propertyAnimations,
    ...(outputGrade !== undefined ? { colorGrade: outputGrade } : {}),
    ...(project.transitions !== undefined
      ? {
          transitions: project.transitions.filter((transition) =>
            hasVisiblePartners(transition, hiddenClipIds),
          ),
        }
      : {}),
    clipTimes: transitionClipTimes(timeline),
    ...(previewPair?.parentPath.length
      ? {
          transitions: [previewPair.transition],
          clipTimes: new Map([[previewPair.right.id, { startUs: previewPair.rightStartUs }]]),
        }
      : {}),
    ...(imageSizesByObjectId !== undefined ? { imageSizesByObjectId } : {}),
    zIndexByObjectId: trackLayerOrder(project, timeline, timeUs),
  };
}

function compositionBackground(project: JoyProjectV1): BuildRenderFrameOptions['background'] {
  const value = project.compositions[project.rootCompositionId]?.background;
  if (typeof value !== 'string') return undefined;
  const channels = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.exec(value.trim())?.[1];
  if (channels === undefined) return undefined;
  const hex =
    channels.length <= 4 ? Array.from(channels, (channel) => channel + channel).join('') : channels;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
    a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255,
  };
}

function clipGradesByImageIdAt(
  project: JoyProjectV1,
  timeline: SpikeProject,
  timeUs: number,
  sampleClippedRemaps: boolean,
): Readonly<Record<string, ColorGradeIR>> {
  if (Object.keys(project.clipColorGrades ?? {}).length === 0) return {};
  const bindings = readClipObjectMap(project);
  const activeClipsByImage = new Map<string, VideoClip | undefined>();
  const clips = sampleClippedRemaps
    ? flattenRootTimelineVideoClipsForFrameSampling(timeline, project, 'visual')
    : flattenRootTimelineVideoClips(timeline, 'visual', project);
  for (const clip of clips) {
    if (
      clip.isTrackHidden === true ||
      timeUs < clip.startUs ||
      timeUs >= clip.startUs + clip.durationUs
    )
      continue;
    const imageId = bindings[clip.id];
    const object = imageId === undefined ? undefined : project.visualObjects[imageId];
    if (imageId === undefined || object?.kind !== 'image' || object.assetId !== clip.assetId)
      continue;
    activeClipsByImage.set(imageId, activeClipsByImage.has(imageId) ? undefined : clip);
  }
  return Object.fromEntries(
    [...activeClipsByImage].flatMap(([id, clip]) => {
      const grade = clip === undefined ? undefined : colorGradeForClipAtTime(project, clip, timeUs);
      return grade === undefined ? [] : [[id, grade]];
    }),
  );
}

/**
 * Layer order from the timeline (ADR-0035): the top visual row is in front. The renderer's order is bottom to
 * top and the Timeline lists visual rows in descending `Track.order`, so an object takes the `order` of the track
 * its clip sits on at this moment. Moving a row changes `order`, and with it what covers what, in the Monitor and
 * in the export. Only the root composition is read: the children of a merged timeline keep the frame's own order.
 * Objects with no clip playing now are left out. The result is at least 1, which keeps them above the video layer.
 */
export function trackLayerOrder(
  project: JoyProjectV1,
  timeline: SpikeProject,
  timeUs = 0,
): Readonly<Record<string, number>> {
  const raw = project.pluginData?.['joy.clipObjects'];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const objectByClipId = raw as Readonly<Record<string, unknown>>;
  const root =
    timeline.compositions[project.rootCompositionId] ??
    timeline.compositions['root'] ??
    Object.values(timeline.compositions)[0];
  if (root === undefined) return {};
  const order: Record<string, number> = {};
  const fractions = monitorVisualLayerFractions(project, timeline);
  for (const track of root.tracks) {
    const layer = track.order + 1;
    const trackFractions = fractions.get(track.id);
    for (const clip of track.clips) {
      if (timeUs < clip.startUs || timeUs >= clip.startUs + clip.durationUs) continue;
      const objectId = objectByClipId[clip.id];
      if (typeof objectId !== 'string') continue;
      const fraction = trackFractions?.get(objectId) ?? 0;
      order[objectId] = Math.max(order[objectId] ?? 0, layer + fraction);
    }
  }
  return order;
}

export function imageSizesFromCache(
  timeUs = 0,
): Readonly<Record<string, { readonly width: number; readonly height: number }>> {
  const sizes: Record<string, { width: number; height: number }> = {};
  for (const [id, bitmap] of stickerImageCache.bitmaps(timeUs)) {
    sizes[id] = { width: bitmap.width, height: bitmap.height };
  }
  return sizes;
}

export function rgbaBase64(data: Uint8ClampedArray): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < data.length; offset += chunkSize)
    binary += String.fromCharCode(...data.subarray(offset, offset + chunkSize));
  return btoa(binary);
}

export function colorGradeForClipAtTime(
  project: JoyProjectV1,
  clip: VideoClip,
  timeUs: number,
): ColorGradeIR | undefined {
  const grade = project.clipColorGrades?.[clip.id];
  if (grade === undefined) return undefined;
  const evaluated = evaluateColorGradeAtTime(
    grade,
    project.propertyAnimations,
    { scope: 'clip', clipId: clip.id },
    {
      compositionTimeUs: timeUs,
      outputTimeUs: timeUs,
      clip: { startUs: clip.startUs, durationUs: clip.durationUs },
    },
    {
      isLutReferenceAvailable: (reference) =>
        reference !== undefined && isColorLutReferenceAvailable(reference, project.assets),
    },
  );
  return normalizeColorGrade(evaluated);
}

/**
 * Clip start times for transition windows. The video clips live in the timeline project; the visual
 * project's root composition holds no video tracks, so reading it found no clip and no transition.
 */
export function transitionClipTimes(timeline: SpikeProject): ClipTimingLookup {
  const composition = timeline.compositions[timeline.rootCompositionId];
  return composition === undefined ? new Map() : clipTimesFromTracks(composition.tracks);
}

/** Resolve both partners from the same placement. A bare leaf ID can name
 * several different cuts when a child is placed more than once. */
export function resolvePreviewTransition(
  project: JoyProjectV1,
  timeline: SpikeProject,
  timeUs: number,
  unavailable?: ReadonlySet<string>,
): ExportTransitionOccurrence | undefined {
  if (
    !project.transitions?.length ||
    !timeline.compositions[timeline.rootCompositionId]?.tracks.some((track) =>
      track.clips.some((clip) => clip.kind === 'composition'),
    )
  )
    return;
  const leaves = flattenRootTimelineVideoClipsForFrameSampling(timeline, project);
  const occurrences = indexExportOccurrences(leaves, undefined);
  const paths = new Map<string, readonly string[]>([['[]', []]]);
  for (const leaf of leaves) {
    if (leaf.compositionPath.length === 1) continue;
    const path = leaf.compositionPath.slice(0, -1);
    paths.set(JSON.stringify(path), path);
  }
  for (const path of paths.values()) {
    for (const transition of project.transitions) {
      if (!hasVisiblePartners(transition, unavailable)) continue;
      const pair = exportTransitionOccurrenceAt(
        timeline,
        transition,
        path,
        occurrences,
        undefined,
        timeUs,
      );
      if (pair) return pair;
    }
  }
}

/** Active transition (if any) at composition time. */
export function activeTransitionAt(
  project: JoyProjectV1,
  playheadUs: number,
  clipTimes: ClipTimingLookup,
  hiddenClipIds?: ReadonlySet<string>,
): TransitionV1 | undefined {
  if (project.transitions === undefined) return undefined;
  return project.transitions.find(
    (transition) =>
      hasVisiblePartners(transition, hiddenClipIds) &&
      isTransitionActive(transition, playheadUs, clipTimes),
  );
}

function hasVisiblePartners(transition: TransitionV1, hidden?: ReadonlySet<string>): boolean {
  return (
    hidden?.has(transition.leftClipId) !== true && hidden?.has(transition.rightClipId) !== true
  );
}

/** A retained decoded frame can only paint if its clip contributes at the current playhead. */
export function isDecodedPreviewClipVisible(
  clipId: string,
  visibleClipIds: ReadonlySet<string>,
  offlineClipIds: ReadonlySet<string>,
  transition: Pick<TransitionV1, 'leftClipId' | 'rightClipId'> | undefined,
): boolean {
  return (
    !offlineClipIds.has(clipId) &&
    (visibleClipIds.has(clipId) ||
      transition?.leftClipId === clipId ||
      transition?.rightClipId === clipId)
  );
}

/**
 * A copy of a bitmap with new pixels. A browser `ImageData` keeps `width` and `height` as accessors on its
 * prototype, so an object spread drops them and the renderer then sizes the transition texture from nothing.
 */
export function bitmapWithData(bitmap: ImageDataLike, data: Uint8ClampedArray): ImageDataLike {
  return { width: bitmap.width, height: bitmap.height, data };
}

/**
 * Transition inputs are uploaded as independent textures, so they do not
 * pass through the ordinary video-frame layer filters. Apply each source
 * clip's technical input and grade to a private bitmap before blending.
 */
export function applyClipGradesToTransitionBitmaps(
  project: JoyProjectV1,
  timeline: SpikeProject,
  transition: TransitionV1 | undefined,
  timeUs: number,
  bitmaps: Map<string, ImageDataLike>,
  resolveColorLut?: (grade: ColorGradeIR) => ParsedCubeLut | undefined,
  pair?: ExportTransitionOccurrence,
): void {
  if (transition === undefined) return;
  for (const clipId of [transition.leftClipId, transition.rightClipId]) {
    const clip = pair
      ? clipId === pair.left.id
        ? pair.left
        : pair.right
      : findVideoClipById(timeline, clipId);
    const bitmap = bitmaps.get(clipId);
    if (clip === undefined || bitmap === undefined) continue;
    const grade = colorGradeForClipAtTime(project, clip, timeUs);
    const log100 = effectInstancesForTimelineClip(project, timeline, clipId, timeUs).some(
      (effect) => effect.enabled && effect.effectId === 'log100-input',
    );
    if (!log100 && grade === undefined) continue;
    const data = new Uint8ClampedArray(bitmap.data);
    if (log100) applyLog100ToRgba(data);
    if (grade !== undefined) {
      const normalizedGrade = normalizeColorGrade(grade);
      applyColorGradeToPixels(data, normalizedGrade, resolveColorLut?.(normalizedGrade));
    }
    bitmaps.set(clipId, bitmapWithData(bitmap, data));
  }
}

export function findVideoClipById(
  project: SpikeProject | JoyProjectV1,
  clipId: string,
): VideoClip | undefined {
  return rootTimelineVideoClipById(project as SpikeProject, clipId);
}
