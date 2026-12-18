import type { VideoClip } from '@joy-media/project-schema';
import { sourceTimeAtRootTimelineRemap } from './timeline-nested-playback.js';
import type { TimelineCompositionView } from './timeline-composition-view.js';

/** Only the currently viewed occurrence can identify a nested selected leaf. */
export function savedWaveformSourceTime(
  clip: VideoClip,
  compositionId: string,
  view: TimelineCompositionView,
  rootTimeUs: number,
  playing: boolean,
): number | undefined {
  if (
    !playing ||
    compositionId !== view.composition.id ||
    !Number.isSafeInteger(rootTimeUs) ||
    rootTimeUs < view.playableRootStartUs ||
    rootTimeUs >= view.playableRootEndUs
  )
    return undefined;
  const localUs = rootTimeUs - view.rootOffsetUs;
  if (localUs < clip.startUs || localUs >= clip.startUs + clip.durationUs) return undefined;
  try {
    const sourceUs = sourceTimeAtRootTimelineRemap(clip, localUs);
    return Number.isSafeInteger(sourceUs) && sourceUs >= 0 ? sourceUs : undefined;
  } catch {
    return undefined;
  }
}
