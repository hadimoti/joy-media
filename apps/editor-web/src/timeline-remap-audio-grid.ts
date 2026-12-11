import type { VideoClip } from '@joy-media/project-schema';
import {
  hasProjectedTimeRemap,
  sourceTimeAtRootTimelineRemap,
} from './timeline-nested-playback.js';

const MICROSECONDS = 1_000_000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Experimental sample positions for a clipped frame projection. This does not
 * authorize playback or export, decode audio, or bind a projection to a revision.
 * Frame indices refer to the root timeline's sample grid, not a clip-local grid.
 */
export function projectedRemapAudioGrid(
  clip: VideoClip,
  sampleRate: number,
): {
  readonly firstFrame: number;
  readonly endFrame: number;
  readonly sourceTimeAtFrame: (frame: number) => number;
} {
  const endUs = clip.startUs + clip.durationUs;
  if (
    !hasProjectedTimeRemap(clip) ||
    clip.timeRemap === undefined ||
    !Number.isSafeInteger(clip.startUs) ||
    clip.startUs < 0 ||
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0 ||
    !Number.isSafeInteger(endUs) ||
    !Number.isSafeInteger(sampleRate) ||
    sampleRate <= 0
  ) {
    throw new RangeError('Invalid projected remap audio grid');
  }

  const rate = BigInt(sampleRate);
  const frameAtOrAfter = (timeUs: number): bigint =>
    (BigInt(timeUs) * rate + MICROSECONDS - 1n) / MICROSECONDS;
  const first = frameAtOrAfter(clip.startUs);
  const end = frameAtOrAfter(endUs);
  if (end > MAX_SAFE) throw new RangeError('Projected remap audio grid exceeds safe frame range');
  const firstFrame = Number(first);
  const endFrame = Number(end);
  return {
    firstFrame,
    endFrame,
    sourceTimeAtFrame(frame) {
      if (!Number.isSafeInteger(frame) || frame < firstFrame || frame >= endFrame)
        throw new RangeError('Audio frame outside projected remap');
      const timeUs = Number((BigInt(frame) * MICROSECONDS) / rate);
      return sourceTimeAtRootTimelineRemap(clip, timeUs);
    },
  };
}
