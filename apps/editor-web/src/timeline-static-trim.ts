import type { SpikeCommand } from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject, VideoClip } from '@joy-media/project-schema';
import { trimCommand } from '@joy-media/timeline-engine';
import { CLIP_OBJECTS_PLUGIN_KEY } from './sticker-bindings.js';

/** A move also updates the visual document by clip ID, so require a unique owner. */
export function hasStaticTiming(timeline: SpikeProject, clip: VideoClip): boolean {
  return (
    clip.timeRemap === undefined &&
    !clip.reversed &&
    (clip.playbackRate ?? 1) === 1 &&
    !timeline.linkGroups?.some((group) => group.clipIds.includes(clip.id)) &&
    Object.values(timeline.compositions)
      .flatMap((composition) => composition.tracks)
      .flatMap((track) => track.clips)
      .filter((other) => other.id === clip.id).length === 1
  );
}

export function canTrimStill(
  timeline: SpikeProject,
  visual: JoyProjectV1,
  clip: VideoClip,
): boolean {
  const asset = visual.assets[clip.assetId];
  if (
    asset?.kind !== 'image' ||
    asset.id !== clip.assetId ||
    asset.originalIdentity !== undefined ||
    !hasStaticTiming(timeline, clip)
  )
    return false;
  const bindings = visual.pluginData[CLIP_OBJECTS_PLUGIN_KEY];
  if (bindings === undefined) return true;
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return false;
  if (!Object.hasOwn(bindings, clip.id)) return true;
  const objectId = (bindings as Record<string, unknown>)[clip.id];
  if (typeof objectId !== 'string') return false;
  const object = visual.visualObjects[objectId];
  return object?.kind === 'image' && object.assetId === clip.assetId;
}

/** Build an edge edit for an already qualified static clip, preserving its source offset. */
export function staticTrimCommands(
  compositionId: string,
  trackId: string,
  clip: VideoClip,
  edge: 'start' | 'end',
  timeUs: number,
): readonly SpikeCommand[] {
  const endUs = clip.startUs + clip.durationUs;
  if (edge === 'end') {
    return timeUs === endUs ? [] : [trimCommand(compositionId, trackId, clip.id, 'end', timeUs)];
  }
  if (timeUs === clip.startUs) return [];

  const move: SpikeCommand = {
    type: 'timeline.moveClip',
    payload: { compositionId, trackId, clipId: clip.id, newStartUs: timeUs },
  };
  // Grow by moving into the final range first. Shrink within the old range
  // before moving, so neither the edit nor its inverse needs any extra room.
  if (timeUs < clip.startUs) {
    return [move, trimCommand(compositionId, trackId, clip.id, 'end', endUs)];
  }
  const shrunkEndUs = clip.startUs + (endUs - timeUs);
  return [trimCommand(compositionId, trackId, clip.id, 'end', shrunkEndUs), move];
}
