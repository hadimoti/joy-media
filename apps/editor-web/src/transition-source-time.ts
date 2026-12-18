import {
  normalizePlaybackRate,
  sourceTimeAtVideoClipTime,
  sourceTimeAtTransitionLead,
  type TransitionV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { sourceTimeAtRootTimelineRemap } from './timeline-nested-playback.js';

/**
 * Source time for a clip during an active A↔B transition. The outgoing clip
 * keeps its normal mapping. The incoming clip moves through the window as if it
 * had started there, in its own direction: a forward clip plays on toward its
 * in-point, and a reversed clip plays back down to its in-point. Either way the
 * cut meets the normal mapping. Remapped clips hold their visible endpoint
 * samples because the authored curve only defines the clip's own window.
 */
export function sourceTimeForTransitionSample(
  clip: VideoClip,
  playheadUs: number,
  transition: TransitionV1 | undefined,
): number {
  if (clip.timeRemap !== undefined) return sourceTimeAtRootTimelineRemap(clip, playheadUs);
  if (transition !== undefined && clip.id === transition.rightClipId && playheadUs < clip.startUs) {
    return sourceTimeAtTransitionLead(clip, clip.startUs - playheadUs);
  }
  if (playheadUs < clip.startUs) return clip.sourceInUs;
  if (playheadUs >= clip.startUs + clip.durationUs) {
    const rate = normalizePlaybackRate(clip.playbackRate);
    if (rate === 0) return clip.sourceInUs;
    const direction = clip.reversed === true ? -1 : 1;
    return clip.sourceInUs + Math.max(0, Math.round((clip.durationUs - 1) * rate)) * direction;
  }
  return sourceTimeAtVideoClipTime(clip, playheadUs);
}
