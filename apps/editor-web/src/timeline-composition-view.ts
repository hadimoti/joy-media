import type { Composition, SpikeProject } from '@joy-media/project-schema';
import { timelineEffectiveDurationUs } from './timeline-layout.js';

/** Root-coordinate conversion for an editable nested/compound timeline view. */
export interface TimelineCompositionView {
  readonly composition: Composition;
  /** Root time where this composition's local time 0 begins. */
  readonly rootOffsetUs: number;
  /** Half-open playable root interval through all enclosing instance trims. */
  readonly playableRootStartUs: number;
  readonly playableRootEndUs: number;
  /** Parent composition ids, root first and the active composition last. */
  readonly path: readonly string[];
  /** Exact parent clip instances, root to leaf. */
  readonly instancePath: readonly string[];
}

function findView(
  project: SpikeProject,
  compositionId: string,
  rootOffsetUs: number,
  playableRootStartUs: number,
  playableRootEndUs: number,
  path: readonly string[],
  targetId: string,
  visiting: ReadonlySet<string>,
  instancePath: readonly string[],
  requestedPath?: readonly string[],
): TimelineCompositionView | undefined {
  const composition = project.compositions[compositionId];
  if (composition === undefined) return undefined;
  if (
    compositionId === targetId &&
    (requestedPath === undefined || instancePath.length === requestedPath.length)
  )
    return {
      composition,
      rootOffsetUs,
      playableRootStartUs,
      playableRootEndUs,
      path,
      instancePath,
    };
  if (requestedPath !== undefined && instancePath.length >= requestedPath.length) return undefined;
  for (const track of composition.tracks) {
    for (const clip of track.clips) {
      if (
        clip.kind !== 'composition' ||
        visiting.has(clip.compositionId) ||
        (requestedPath !== undefined && clip.id !== requestedPath[instancePath.length])
      )
        continue;
      const child = project.compositions[clip.compositionId];
      if (child === undefined) continue;
      const instanceStart = rootOffsetUs + clip.startUs;
      const childRootOffset = instanceStart - clip.childOffsetUs;
      const found = findView(
        project,
        child.id,
        childRootOffset,
        Math.max(playableRootStartUs, instanceStart, childRootOffset),
        Math.min(
          playableRootEndUs,
          instanceStart + clip.durationUs,
          childRootOffset + timelineEffectiveDurationUs(child),
        ),
        [...path, child.id],
        targetId,
        new Set([...visiting, child.id]),
        [...instancePath, clip.id],
        requestedPath,
      );
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** Resolve a nested composition to its root timeline offset and ancestry. */
export function timelineCompositionView(
  project: SpikeProject,
  compositionId: string,
  instancePath?: readonly string[],
): TimelineCompositionView | undefined {
  const root = project.compositions[project.rootCompositionId];
  if (root === undefined) return undefined;
  return findView(
    project,
    project.rootCompositionId,
    0,
    0,
    timelineEffectiveDurationUs(root),
    [project.rootCompositionId],
    compositionId,
    new Set([project.rootCompositionId]),
    [],
    instancePath,
  );
}

/** Prefer a selected clip in the exact current instance, not a reused leaf ID
 * in another instance. Composition selections may resolve to a descendant.
 * The ordinary sorted playback fallback remains unchanged when no selection matches.
 */
export function preferredInstanceVideoClip<
  T extends { readonly compositionPath: readonly string[] },
>(
  active: readonly T[],
  preferredIds: readonly string[],
  instancePath: readonly string[],
): T | undefined {
  for (const id of preferredIds) {
    const prefix = [...instancePath, id];
    const found = active.find((clip) =>
      prefix.every((part, index) => clip.compositionPath[index] === part),
    );
    if (found !== undefined) return found;
  }
  return active[0];
}

/** Convert an authoritative root playhead into a clamped active-view time. */
export function timelineViewLocalTime(view: TimelineCompositionView, rootTimeUs: number): number {
  return Math.max(
    0,
    Math.min(timelineEffectiveDurationUs(view.composition), rootTimeUs - view.rootOffsetUs),
  );
}

/** Convert an active-view time back to the authoritative root playhead. */
export function timelineViewRootTime(view: TimelineCompositionView, localTimeUs: number): number {
  return (
    view.rootOffsetUs +
    Math.max(0, Math.min(timelineEffectiveDurationUs(view.composition), localTimeUs))
  );
}

/** Timeline navigation permits the inclusive end position; card activation does not. */
export function timelineViewContainsNavigationTime(
  view: TimelineCompositionView,
  rootTimeUs: number,
): boolean {
  return (
    Number.isFinite(rootTimeUs) &&
    rootTimeUs >= view.playableRootStartUs &&
    rootTimeUs <= view.playableRootEndUs
  );
}

/** Unlike the timeline editor clock, the board does not clamp an off-instance root playhead into a visible shot. */
export function timelineViewPlayableLocalTime(
  view: TimelineCompositionView,
  rootTimeUs: number,
): number | undefined {
  if (
    !Number.isFinite(rootTimeUs) ||
    rootTimeUs < 0 ||
    rootTimeUs < view.playableRootStartUs ||
    rootTimeUs >= view.playableRootEndUs
  )
    return undefined;
  return rootTimeUs - view.rootOffsetUs;
}

/** First root instant inside a card and every enclosing timeline trim; not a decoded-frame guarantee. */
export function timelineViewPlayableClipSeek(
  view: TimelineCompositionView,
  startUs: number,
  durationUs: number,
): number | undefined {
  const start = Math.max(view.playableRootStartUs, view.rootOffsetUs + startUs);
  const end = Math.min(view.playableRootEndUs, view.rootOffsetUs + startUs + durationUs);
  if (
    !Number.isSafeInteger(startUs) ||
    startUs < 0 ||
    !Number.isSafeInteger(durationUs) ||
    durationUs <= 0 ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end
  )
    return undefined;
  return start;
}
