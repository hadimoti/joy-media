import {
  assertOfflineStereoOutputBudget,
  MAX_OFFLINE_STEREO_PCM_BYTES,
  type OfflineRenderConfig,
} from '@joy-media/audio-core/offline';
import { absoluteAudioFrames } from './timeline-remap-audio-grid.js';

/** Both encoders retain complete clip PCM for effects even on a marked export.
 * Reserve stereo before opening any media, then bound the transient source read separately.
 */
export function preflightExportPcm<
  T extends { readonly startUs: number; readonly durationUs: number },
>(
  config: OfflineRenderConfig,
  clips: readonly T[],
  hasBoundTracks: boolean,
  bindingFor: (clip: T) => { readonly effects: readonly unknown[] },
): number {
  let residentInputBytes = 0;
  let longestChannelFrames = 0;
  for (const clip of clips) {
    const { firstFrame, endFrame } = absoluteAudioFrames(
      clip.startUs,
      clip.startUs + clip.durationUs,
      config.sampleRate,
    );
    const frames = endFrame - firstFrame;
    if (bindingFor(clip).effects.length)
      longestChannelFrames = Math.max(longestChannelFrames, frames);
    residentInputBytes += frames * 2 * Float32Array.BYTES_PER_ELEMENT;
  }
  assertOfflineStereoOutputBudget(config, {
    residentInputBytes,
    longestChannelFrames,
    hasBoundTracks,
  });
  return MAX_OFFLINE_STEREO_PCM_BYTES - residentInputBytes;
}
