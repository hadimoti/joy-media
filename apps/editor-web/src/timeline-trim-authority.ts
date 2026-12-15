import { savedTrimSourceAuthority, type TrimSourceAuthority } from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { readVideoMaskSourceMap } from './masking.js';
import { occurrenceTrimAsset } from './timeline-feasible-trim.js';

export { classicCaptionBinding, recordString } from '@joy-media/commands';

/** Resolve current source availability separately for each browser timeline occurrence. */
export function trimSourceAuthority(
  visual: JoyProjectV1,
  offline?: ReadonlySet<string>,
  before?: SpikeProject,
): TrimSourceAuthority {
  const masks = readVideoMaskSourceMap(visual);
  const savedAuthority = savedTrimSourceAuthority(visual, before);
  return (target, clip) => {
    const mask = masks[target.clipId];
    if (
      offline?.has(clip.assetId) ||
      (typeof mask === 'string' &&
        (offline?.has(mask) || !occurrenceTrimAsset(clip, visual.assets, masks)))
    )
      return 'unverified';
    return savedAuthority(target, clip);
  };
}
