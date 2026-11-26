import {
  normalizeUniversalTimeline,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';

export interface VisualObjectOwnerDocuments {
  readonly visual: JoyProjectV1;
  readonly timeline?: SpikeProject | undefined;
}

export interface VisualObjectOwnerTrack {
  readonly compositionId: string;
  readonly trackId: string;
}

export class VisualObjectOwnerLockError extends Error {
  constructor(
    readonly code: 'target-missing' | 'locked',
    message: string,
  ) {
    super(message);
    this.name = 'VisualObjectOwnerLockError';
  }
}

// Every saved use of an object, rather than only its currently selected lane.
export function visualObjectOwnerTracks(
  { visual, timeline }: VisualObjectOwnerDocuments,
  objectId: string,
): readonly VisualObjectOwnerTrack[] {
  const owners = new Map<string, VisualObjectOwnerTrack>();
  const add = (compositionId: string, trackId: string) => {
    owners.set(JSON.stringify([compositionId, trackId]), { compositionId, trackId });
  };
  for (const item of normalizeUniversalTimeline(visual).document.items) {
    if (
      (item.source.kind === 'object' || item.source.kind === 'controller') &&
      item.source.id === objectId
    )
      add(item.compositionId, item.trackId);
  }
  const mappings: unknown = visual.pluginData['joy.clipObjects'];
  if (typeof mappings === 'object' && mappings !== null && !Array.isArray(mappings)) {
    for (const [clipId, ownerId] of Object.entries(mappings)) {
      if (ownerId !== objectId) continue;
      for (const document of [timeline, visual]) {
        if (document === undefined) continue;
        for (const composition of Object.values(document.compositions)) {
          for (const track of composition.tracks) {
            if (track.clips.some((clip: { readonly id: string }) => clip.id === clipId))
              add(composition.id, track.id);
          }
        }
      }
    }
  }
  return [...owners.values()];
}

// A live lock fence shared by native edits and Desktop authoring.
// Root-only/parented/unrendered scope policy belongs to the calling host.
export function assertVisualObjectOwnerLocks(
  documents: VisualObjectOwnerDocuments,
  objectId: string,
): void {
  const { visual, timeline } = documents;
  const object = visual.visualObjects[objectId];
  if (object === undefined || object.id !== objectId)
    throw new VisualObjectOwnerLockError(
      'target-missing',
      'The saved visual object is unavailable.',
    );
  if (Reflect.get(object as object, 'locked') === true)
    throw new VisualObjectOwnerLockError('locked', 'The target visual object is locked.');
  for (const { compositionId, trackId } of visualObjectOwnerTracks(documents, objectId)) {
    const classicLocked = timeline?.compositions[compositionId]?.tracks.some(
      (track) => track.id === trackId && track.locked === true,
    );
    const creativeLocked = visual.compositions[compositionId]?.tracks.some(
      (track) => track.id === trackId && track.locked === true,
    );
    const deckLocked = visual.timelineTrackDeck?.rows.some(
      (row) =>
        row.compositionId === compositionId && row.trackId === trackId && row.locked === true,
    );
    if (classicLocked || creativeLocked || deckLocked)
      throw new VisualObjectOwnerLockError(
        'locked',
        `Unlock track "${trackId}" before editing its object animation.`,
      );
  }
}
