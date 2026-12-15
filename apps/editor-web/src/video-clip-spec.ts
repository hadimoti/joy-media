import type { VideoClipSpec } from '@joy-media/playback-engine';
import type { JoyProjectV1, SpikeProject, VideoClip } from '@joy-media/project-schema';
import { evaluateCameraExpressionTransform } from '@joy-media/evaluator';
import {
  evaluateEffectInstances,
  transformToRenderTransform,
} from '@joy-media/visual-object-renderer';
import { effectInstancesForTimelineClip } from './adjustment-render.js';
import { readVideoMaskSourceMap } from './masking.js';
import { colorGradeForClipAtTime } from './preview-frame-helpers.js';
import { resolveVideoClipObjectId } from './sticker-bindings.js';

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
    zIndex: 0,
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
