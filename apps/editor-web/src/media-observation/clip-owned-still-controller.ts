import type { JoyProjectV1, SpikeProject, VideoClip } from '@joy-media/project-schema';

/** True when this exact image clip has one deterministic image controller as its saved owner. */
export function hasClipOwnedStillController(
  project: JoyProjectV1,
  timeline: SpikeProject,
  clip: VideoClip,
): boolean {
  const compositionPath = (clip as VideoClip & { compositionPath?: readonly string[] })
    .compositionPath;
  if (compositionPath !== undefined && compositionPath.length > 1) return false;
  if (project.assets[clip.assetId]?.kind !== 'image') return false;
  const rawBindings = project.pluginData['joy.clipObjects'];
  if (rawBindings === null || typeof rawBindings !== 'object' || Array.isArray(rawBindings))
    return false;
  const bindings = rawBindings as Readonly<Record<string, unknown>>;
  const objectId = `media-controller-${clip.id}`;
  if (bindings[clip.id] !== objectId) return false;
  if (Object.values(bindings).filter((value) => value === objectId).length !== 1) return false;
  const object = project.visualObjects[objectId];
  if (object?.id !== objectId || object.kind !== 'image' || object.assetId !== clip.assetId)
    return false;

  const clipLocations = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips.filter((candidate) => candidate.id === clip.id),
    ),
  );
  return clipLocations.length === 1;
}
