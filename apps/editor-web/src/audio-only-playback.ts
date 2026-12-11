import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  flattenRootTimelineVideoClips,
  isPlayablePreviewVideo,
} from './timeline-nested-playback.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';

/** Return audio placements only when no visual video can own the transport. */
export function audioOnlyPlacements(timeline: SpikeProject, visual: JoyProjectV1) {
  const leaves = flattenRootTimelineVideoClips(timeline, 'visual', visual);
  const kinds = readTimelineElementKindMap(visual);
  if (leaves.some((clip) => isPlayablePreviewVideo(clip, kinds, visual.assets))) return undefined;
  const audio = flattenRootTimelineVideoClips(timeline, 'audio', visual);
  return audio.length === 0 ? undefined : audio;
}

/** Keep gaps in the program; wrap after its last placement like video playback. */
export function audioOnlySegment(
  clips: ReturnType<typeof audioOnlyPlacements>,
  requestedUs: number,
): { readonly startUs: number; readonly endUs: number } | undefined {
  if (clips === undefined || clips.length === 0) return undefined;
  const endUs = Math.max(...clips.map((clip) => clip.startUs + clip.durationUs));
  const startUs =
    requestedUs >= endUs
      ? Math.min(...clips.map((clip) => clip.startUs))
      : Math.max(0, requestedUs);
  return { startUs, endUs };
}
