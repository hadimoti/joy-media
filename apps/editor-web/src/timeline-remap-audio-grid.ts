import type { VideoClip } from '@joy-media/project-schema';
import {
  hasProjectedTimeRemap,
  sourceTimeAtRootTimelineRemap,
} from './timeline-nested-playback.js';

const MICROSECONDS = 1_000_000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export interface AbsoluteAudioFrames {
  readonly firstFrame: number;
  readonly endFrame: number;
}

/** Own every frame whose exact timestamp is in the half-open root time interval. */
export function absoluteAudioFrames(
  startUs: number,
  endUs: number,
  sampleRate: number,
): AbsoluteAudioFrames {
  if (
    !Number.isSafeInteger(startUs) ||
    startUs < 0 ||
    !Number.isSafeInteger(endUs) ||
    endUs < startUs ||
    !Number.isSafeInteger(sampleRate) ||
    sampleRate <= 0
  ) {
    throw new RangeError('Invalid absolute audio grid');
  }
  const rate = BigInt(sampleRate);
  const frameAtOrAfter = (timeUs: number) =>
    (BigInt(timeUs) * rate + MICROSECONDS - 1n) / MICROSECONDS;
  const end = frameAtOrAfter(endUs);
  if (end > MAX_SAFE) throw new RangeError('Audio grid exceeds safe frame range');
  return { firstFrame: Number(frameAtOrAfter(startUs)), endFrame: Number(end) };
}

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
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0
  ) {
    throw new RangeError('Invalid projected remap audio grid');
  }

  const { firstFrame, endFrame } = absoluteAudioFrames(clip.startUs, endUs, sampleRate);
  const rate = BigInt(sampleRate);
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
