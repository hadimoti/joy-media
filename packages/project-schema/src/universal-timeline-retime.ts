import type { VideoClip } from './model.js';
import type { JoyProjectV1 } from './v1.js';

interface UniversalRetimeTarget {
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly before: VideoClip;
  readonly after: VideoClip;
}

/** Mirror canonical timing without creating a row an exact inverse cannot remove. */
export function projectUniversalRetime(
  project: JoyProjectV1,
  { compositionId, trackId, clipId, before, after }: UniversalRetimeTarget,
): JoyProjectV1 | undefined {
  const geometryChanged =
    before.startUs !== after.startUs || before.durationUs !== after.durationUs;
  const sourceChanged = before.sourceInUs !== after.sourceInUs;
  // Creative tracks are an older, separate representation. Its companion
  // timing is outside an ordinary asset-bound retime.
  if (
    (geometryChanged || sourceChanged) &&
    project.compositions[compositionId]?.tracks.some((track) =>
      track.clips.some((clip) => clip.id === clipId),
    )
  )
    return;

  const doc = project.universalTimeline;
  if (!doc) return project;
  const matches = doc.items.filter(
    (item) => item.id === clipId && item.compositionId === compositionId,
  );
  const item = matches[0];
  if (
    matches.length !== 1 ||
    !item ||
    item.trackId !== trackId ||
    item.source.kind !== 'asset' ||
    item.source.id !== before.assetId ||
    (item.elementKind !== 'video' && item.elementKind !== 'audio') ||
    item.startUs !== before.startUs ||
    item.durationUs !== before.durationUs ||
    (item.sourceInUs ?? 0) !== before.sourceInUs ||
    // A native inverse has no record of an originally omitted zero.
    (item.sourceInUs === undefined && sourceChanged)
  ) {
    return;
  }
  if (
    geometryChanged &&
    doc.items.some(
      (candidate) =>
        candidate.compositionId === compositionId && candidate.id.startsWith(`${clipId}:object:`),
    )
  )
    return;
  if (!geometryChanged && !sourceChanged) return project;
  return {
    ...project,
    universalTimeline: {
      ...doc,
      items: doc.items.map((candidate) =>
        candidate !== item
          ? candidate
          : {
              ...item,
              startUs: after.startUs,
              durationUs: after.durationUs,
              ...(sourceChanged ? { sourceInUs: after.sourceInUs } : {}),
            },
      ),
    },
  };
}
