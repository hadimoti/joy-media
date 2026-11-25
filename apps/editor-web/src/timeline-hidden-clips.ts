import type { Composition, JoyProjectV1 } from '@joy-media/project-schema';
import { timelinePlaybackTracks } from './timeline-track-family.js';

/** Clips omitted from picture output by track visibility or visual-family solo state. */
export function hiddenClipIds(
  project: {
    readonly rootCompositionId: string;
    readonly compositions: Readonly<Record<string, Composition>>;
  },
  authority?: JoyProjectV1,
): ReadonlySet<string> {
  const ids = new Set<string>();
  const visitedHidden = new Set<string>();
  const visitedVisible = new Set<string>();
  const visit = (compositionId: string, inheritedHidden: boolean) => {
    const visited = inheritedHidden ? visitedHidden : visitedVisible;
    if (visited.has(compositionId)) return;
    visited.add(compositionId);
    const tracks = timelinePlaybackTracks(
      compositionId,
      project.compositions[compositionId]?.tracks ?? [],
      authority,
    );
    const visualSolo = tracks.some((track) => track.family === 'visual' && track.solo);
    for (const { classic, creative, family, enabled, solo } of tracks) {
      const hidden = inheritedHidden || !enabled || (visualSolo && family === 'visual' && !solo);
      for (const clip of [...(classic?.clips ?? []), ...(creative?.clips ?? [])]) {
        if (hidden) ids.add(clip.id);
        if (clip.kind === 'composition') visit(clip.compositionId, hidden);
      }
    }
  };
  visit(project.rootCompositionId, false);
  return ids;
}
