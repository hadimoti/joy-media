import type { VideoClip } from '@joy-media/project-schema';
import {
  remappedAudioOutputFrames,
  remappedAudioSourceWindow,
  type RemappedAudioSelection,
} from './export-audio.js';

export interface RemappedAudioBlock {
  readonly firstFrame: number;
  readonly endFrame: number;
  readonly startSample: number;
  readonly endSample: number;
}
const MAX_OUTPUT_FRAMES = 16_384;
const MAX_SOURCE_FRAMES = 65_536;

/** Plan bounded, absolute-frame windows without decoding or joining across a hold jump. */
export function* remappedAudioBlocks(
  clip: VideoClip,
  sourceSampleRate: number,
  outputSampleRate: number,
  selection?: RemappedAudioSelection,
): Generator<RemappedAudioBlock> {
  const owned = remappedAudioOutputFrames(clip, outputSampleRate, selection);
  const occurrence = selection?.occurrence ?? { rootStartUs: clip.startUs, clipOffsetUs: 0 };
  const cuts: number[] = [];
  const keys = clip.timeRemap?.keyframes ?? [];
  for (let i = 1; i < keys.length; i++) {
    if (
      keys[i - 1]!.interpolation !== 'hold' ||
      keys[i - 1]!.sourceTimeUs === keys[i]!.sourceTimeUs
    )
      continue;
    const at = occurrence.rootStartUs + keys[i]!.timeUs - occurrence.clipOffsetUs;
    if (!Number.isSafeInteger(at)) throw new RangeError('Invalid remap discontinuity');
    if (at < 0) continue;
    // Legacy holds include their right-hand knot; the jump starts at the next frame.
    const cut = Number((BigInt(at) * BigInt(outputSampleRate)) / 1_000_000n + 1n);
    if (!Number.isSafeInteger(cut)) throw new RangeError('Invalid remap discontinuity');
    if (cut > owned.firstFrame && cut < owned.endFrame) cuts.push(cut);
  }
  cuts.push(owned.endFrame);
  cuts.sort((a, b) => a - b);
  let firstFrame = owned.firstFrame;
  for (const limit of cuts) {
    while (firstFrame < limit) {
      let endFrame = Math.min(firstFrame + MAX_OUTPUT_FRAMES, limit);
      while (true) {
        let window: { startSample: number; endSample: number } | undefined;
        try {
          window = remappedAudioSourceWindow(clip, sourceSampleRate, outputSampleRate, {
            ...selection,
            frames: { firstFrame, endFrame },
          });
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== 'Remapped audio source window too long'
          )
            throw error;
        }
        if (window && window.endSample - window.startSample <= MAX_SOURCE_FRAMES) {
          yield { firstFrame, endFrame, ...window };
          firstFrame = endFrame;
          break;
        }
        if (endFrame - firstFrame <= 1)
          throw new RangeError('One audio frame exceeds the source window bound');
        endFrame = firstFrame + Math.floor((endFrame - firstFrame) / 2);
      }
    }
  }
}
