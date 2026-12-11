import { exportOccurrenceKey, indexExportOccurrences } from '../export-occurrences.js';
import type { RootTimelineVideoClip } from '../timeline-nested-playback.js';

/** Bind decoder resources to the exact projection owned by one capture session. */
export function createCaptureOccurrenceBindings(
  clips: readonly RootTimelineVideoClip[],
  ownerRevision: string | undefined,
) {
  const occurrences = indexExportOccurrences(clips, ownerRevision);
  return {
    keyFor(clip: RootTimelineVideoClip): string {
      const key = exportOccurrenceKey(clip.compositionPath, ownerRevision);
      if (clip.compositionPath.at(-1) !== clip.id || occurrences.get(key) !== clip)
        throw new Error(`Capture occurrence for clip "${clip.id}" is stale or unavailable.`);
      return key;
    },
  };
}
