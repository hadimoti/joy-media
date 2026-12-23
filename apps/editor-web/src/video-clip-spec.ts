import type { VideoClipSpec } from '@joy-media/playback-engine';
import type {
  Clip,
  Composition,
  JoyProjectV1,
  SpikeProject,
  Track,
  VideoClip,
} from '@joy-media/project-schema';
import { evaluateCameraExpressionTransform } from '@joy-media/evaluator';
import {
  evaluateEffectInstances,
  transformToRenderTransform,
} from '@joy-media/visual-object-renderer';
import { effectInstancesForTimelineClip } from './adjustment-render.js';
import { readVideoMaskSourceMap } from './masking.js';
import { colorGradeForClipAtTime } from './preview-frame-helpers.js';
import { resolveVideoClipObjectId } from './sticker-bindings.js';

type TrackOrderClipLike = VideoClip & {
  readonly compositionPath?: readonly string[];
  readonly sourceTrack?: { readonly compositionId: string; readonly trackId: string };
};

/**
 * Walk the composition hierarchy along `compositionPath` to collect the visual track order tuple
 * `[rootTrackOrder, childTrackOrder, ...]` (ADR-0035: higher order sits on top).
 */
export function videoClipTrackOrderTuple(
  timeline: SpikeProject,
  clip: TrackOrderClipLike,
): readonly number[] {
  const rootId = timeline.rootCompositionId;
  const pathIds =
    clip.compositionPath !== undefined && clip.compositionPath.length > 0
      ? clip.compositionPath
      : [clip.id];
  const tuple: number[] = [];
  let compId: string | undefined = rootId;
  for (let depth = 0; depth < pathIds.length && compId !== undefined; depth += 1) {
    const comp: Composition | undefined = timeline.compositions[compId];
    if (comp === undefined) break;
    const targetId = pathIds[depth]!;
    const visualTracks: readonly Track[] = comp.tracks.filter((track) => track.family !== 'audio');
    const isLeaf = depth === pathIds.length - 1;
    const ownerTrack: Track | undefined =
      (isLeaf && clip.sourceTrack?.compositionId === comp.id
        ? visualTracks.find((track) => track.id === clip.sourceTrack?.trackId)
        : undefined) ??
      visualTracks.find((track) => track.clips.some((candidate) => candidate.id === targetId));
    if (ownerTrack === undefined) break;
    tuple.push(ownerTrack.order);
    if (!isLeaf) {
      const containerClip: Clip | undefined = ownerTrack.clips.find(
        (candidate) => candidate.id === targetId,
      );
      compId = containerClip?.kind === 'composition' ? containerClip.compositionId : undefined;
    }
  }
  return tuple;
}

/**
 * Compare two video clips by ADR-0035 visual track stacking order (ascending = lower track first).
 * Supports root tracks, negative track orders, and nested compound compositions.
 */
export function compareVideoClipTrackOrder(
  timeline: SpikeProject,
  left: TrackOrderClipLike,
  right: TrackOrderClipLike,
): number {
  const a = videoClipTrackOrderTuple(timeline, left);
  const b = videoClipTrackOrderTuple(timeline, right);
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    const av = a[i] ?? Number.NEGATIVE_INFINITY;
    const bv = b[i] ?? Number.NEGATIVE_INFINITY;
    if (av !== bv) return av - bv;
  }
  return 0;
}

/**
 * Compute a deterministic video layer zIndex from the clip's full visual track order tuple
 * (root + nested child compositions, ADR-0035). Lower tracks sit below higher tracks, while all
 * video clips remain in [-0.5, 0] (strictly above stage background -1 and beneath overlays >= 0).
 */
function videoClipTrackZIndex(timeline: SpikeProject, clip: TrackOrderClipLike): number {
  const rootId = timeline.rootCompositionId;
  const pathIds =
    clip.compositionPath !== undefined && clip.compositionPath.length > 0
      ? clip.compositionPath
      : [clip.id];
  const rootComp = timeline.compositions[rootId];
  if (rootComp === undefined) return 0;

  let fraction = 0;
  let span = 0.5;
  let compId: string | undefined = rootId;
  let hasMultiTrack = false;
  for (let depth = 0; depth < pathIds.length && compId !== undefined; depth += 1) {
    const comp: Composition | undefined = timeline.compositions[compId];
    if (comp === undefined) break;
    const visualTracks: readonly Track[] = comp.tracks.filter((track) => track.family !== 'audio');
    const distinctOrders = [...new Set(visualTracks.map((track) => track.order))].sort(
      (a, b) => a - b,
    );
    const targetId = pathIds[depth]!;
    const isLeaf = depth === pathIds.length - 1;
    const ownerTrack: Track | undefined =
      (isLeaf && clip.sourceTrack?.compositionId === comp.id
        ? visualTracks.find((track) => track.id === clip.sourceTrack?.trackId)
        : undefined) ??
      visualTracks.find((track) => track.clips.some((candidate) => candidate.id === targetId));
    if (ownerTrack === undefined) break;
    if (distinctOrders.length > 1) {
      hasMultiTrack = true;
      const rank = distinctOrders.indexOf(ownerTrack.order);
      const count = distinctOrders.length;
      if (isLeaf) {
        // Leaf rank spans the full remaining sub-interval cleanly up to 0 for the top track.
        fraction += (rank / (count - 1)) * span;
      } else {
        // Reserve a disjoint sub-interval per parent track order so nested child tracks never collide.
        const bucket = span / count;
        fraction += rank * bucket;
        span = bucket * 0.99;
      }
    }
    if (!isLeaf) {
      const containerClip: Clip | undefined = ownerTrack.clips.find(
        (candidate) => candidate.id === targetId,
      );
      compId = containerClip?.kind === 'composition' ? containerClip.compositionId : undefined;
    }
  }
  return hasMultiTrack ? -0.5 + fraction : 0;
}

/** Preview, capture and export all evaluate the same saved clip transform. */
export function videoClipSpecAt(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clip: VideoClip,
  timeUs: number,
  height: number,
  proxy = false,
): VideoClipSpec {
  const colorGrade = colorGradeForClipAtTime(project, clip, timeUs);
  const objectId = resolveVideoClipObjectId(project, timeline, clip.id);
  const object = objectId === undefined ? undefined : project.visualObjects[objectId];
  const effectInstances = effectInstancesForTimelineClip(project, timeline, clip.id, timeUs);
  const effects = evaluateEffectInstances(effectInstances, timeUs, project.propertyAnimations);
  const evaluated =
    object &&
    evaluateCameraExpressionTransform(
      object.id,
      project.compositions[project.rootCompositionId]?.activeCameraId,
      project.visualObjects,
      timeUs,
      height,
      project.propertyAnimations,
    ).transform;
  // A mask or proxy changes texture resolution, not the coordinate space in
  // which the user positioned the original. Never mix dimensions from two files.
  const mask = readVideoMaskSourceMap(project)[clip.id];
  const source = project.assets[clip.assetId];
  const size = source?.descriptor;
  const substitute = proxy || (mask !== undefined && mask !== clip.assetId);
  return {
    id: clip.id,
    originalToken: clip.assetId,
    startUs: clip.startUs,
    durationUs: clip.durationUs,
    sourceInUs: clip.sourceInUs,
    transform: evaluated
      ? transformToRenderTransform(evaluated)
      : { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
    opacity: evaluated?.opacity ?? 1,
    zIndex: videoClipTrackZIndex(timeline, clip),
    ...(substitute &&
    source?.kind === 'video' &&
    size?.width &&
    size.height &&
    size.width > 0 &&
    size.height > 0 &&
    Number.isSafeInteger(size.width) &&
    Number.isSafeInteger(size.height)
      ? { displaySize: { width: size.width, height: size.height } }
      : {}),
    ...(colorGrade === undefined ? {} : { colorGrade }),
    ...(effects === undefined ? {} : { effects }),
  };
}
