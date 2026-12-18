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
  return flattenRootTimelineVideoClips(timeline, 'audio', visual);
}

/** Hidden or track-muted media still occupies time without needing an audio device. */
export function silentTrackPlaybackEnd(
  timeline: SpikeProject,
  clips: ReturnType<typeof audioOnlyPlacements>,
): number | undefined {
  if (clips === undefined || clips.some((clip) => clip.isTrackMuted !== true)) return undefined;
  const composition = timeline.compositions[timeline.rootCompositionId];
  let endUs = 0;
  for (const track of composition?.tracks ?? []) {
    for (const clip of track.clips) endUs = Math.max(endUs, clip.startUs + clip.durationUs);
  }
  return endUs > 0 ? endUs : undefined;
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
