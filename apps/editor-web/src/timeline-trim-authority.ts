import type { TrimSourceAuthority } from '@joy-media/commands';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import { readVideoMaskSourceMap } from './masking.js';

/** Resolve per occurrence. A mask projected onto one clip must not change its siblings. */
export function trimSourceAuthority(
  visual: JoyProjectV1,
  offline?: ReadonlySet<string>,
): TrimSourceAuthority {
  const masks = readVideoMaskSourceMap(visual);
  return ({ compositionId, trackId, clipId }, clip) => {
    const mask = masks[clipId];
    if ((mask !== undefined && mask !== clip.assetId) || offline?.has(clip.assetId))
      return 'unverified';
    if (visual.assets[clip.assetId] !== undefined || !clip.assetId.startsWith('joy.text:')) return;
    const items = visual.universalTimeline?.items.filter((item) => item.id === clipId);
    if (items?.length !== 1) return;
    const item = items[0]!;
    if (
      item.compositionId !== compositionId ||
      item.trackId !== trackId ||
      item.elementKind !== 'text' ||
      item.source.kind !== 'object'
    )
      return;
    const bindings = visual.pluginData['joy.clipObjects'];
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return;
    if (
      (bindings as Record<string, unknown>)[clipId] === item.source.id &&
      visual.visualObjects[item.source.id]?.kind === 'text'
    )
      return 'authored';
  };
}
