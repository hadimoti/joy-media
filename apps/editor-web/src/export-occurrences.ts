import type { RootTimelineVideoClip } from './timeline-nested-playback.js';
import type {
  Clip,
  Composition,
  CompositionClip,
  SpikeProject,
  TransitionV1,
} from '@joy-media/project-schema';
import { timelineEffectiveDurationUs } from './timeline-layout.js';

/** Encode the entire occurrence path and the snapshot that owns it. */
export function exportOccurrenceKey(
  compositionPath: readonly string[],
  ownerRevision: string | undefined,
): string {
  return JSON.stringify([ownerRevision ?? null, compositionPath]);
}

export function getExportOccurrenceValue<T>(
  values: ReadonlyMap<string, T>,
  clip: { readonly compositionPath: readonly string[] },
  ownerRevision: string | undefined,
): T | undefined {
  return values.get(exportOccurrenceKey(clip.compositionPath, ownerRevision));
}

export function setExportOccurrenceValue<T>(
  values: Map<string, T>,
  clip: { readonly compositionPath: readonly string[] },
  ownerRevision: string | undefined,
  value: T,
): void {
  values.set(exportOccurrenceKey(clip.compositionPath, ownerRevision), value);
}

/** Snapshot-local identity: JSON encodes path segments without separator collisions. */
export function indexExportOccurrences(
  clips: readonly RootTimelineVideoClip[],
  ownerRevision: string | undefined,
): ReadonlyMap<string, RootTimelineVideoClip> {
  const occurrences = new Map<string, RootTimelineVideoClip>();
  for (const clip of clips) {
    const key = exportOccurrenceKey(clip.compositionPath, ownerRevision);
    if (occurrences.has(key)) throw new Error(`Ambiguous export occurrence for clip "${clip.id}".`);
    occurrences.set(key, clip);
  }
  return occurrences;
}

export interface ExportTransitionOccurrence {
  readonly transition: TransitionV1;
  readonly parentPath: readonly string[];
  readonly left: RootTimelineVideoClip;
  readonly right: RootTimelineVideoClip;
  readonly rightStartUs: number;
}

/** Resolve both leaves in one parent instance and in the same saved snapshot. */
export function exportTransitionOccurrenceAt(
  timeline: SpikeProject,
  transition: TransitionV1,
  parentPath: readonly string[],
  occurrences: ReadonlyMap<string, RootTimelineVideoClip>,
  ownerRevision: string | undefined,
  timeUs: number,
): ExportTransitionOccurrence | undefined {
  const root = timeline.compositions[timeline.rootCompositionId];
  if (root === undefined || transition.durationUs <= 0) return undefined;
  let composition: Composition = root;
  let baseUs = 0;
  let visibleStartUs = 0;
  let visibleEndUs = timelineEffectiveDurationUs(composition);
  const visited = new Set([composition.id]);
  for (const id of parentPath) {
    const matches: Clip[] = composition.tracks.flatMap((track) =>
      track.clips.filter((clip) => clip.id === id),
    );
    if (matches.length !== 1 || matches[0]?.kind !== 'composition') return undefined;
    const parent: CompositionClip = matches[0];
    const child: Composition | undefined = timeline.compositions[parent.compositionId];
    if (child === undefined || visited.has(child.id)) return undefined;
    const startUs = baseUs + parent.startUs;
    visibleStartUs = Math.max(visibleStartUs, startUs);
    visibleEndUs = Math.min(visibleEndUs, startUs + parent.durationUs);
    baseUs = startUs - parent.childOffsetUs;
    visibleEndUs = Math.min(visibleEndUs, baseUs + timelineEffectiveDurationUs(child));
    composition = child;
    visited.add(child.id);
  }
  const tracks = composition.tracks.filter((track) => track.id === transition.trackId);
  if (tracks.length !== 1) return undefined;
  const leftAuthored = tracks[0]!.clips.filter((clip) => clip.id === transition.leftClipId);
  const rightAuthored = tracks[0]!.clips.filter((clip) => clip.id === transition.rightClipId);
  if (
    leftAuthored.length !== 1 ||
    rightAuthored.length !== 1 ||
    leftAuthored[0]?.kind !== 'video' ||
    rightAuthored[0]?.kind !== 'video'
  )
    return undefined;
  const left = occurrences.get(
    exportOccurrenceKey([...parentPath, transition.leftClipId], ownerRevision),
  );
  const right = occurrences.get(
    exportOccurrenceKey([...parentPath, transition.rightClipId], ownerRevision),
  );
  if (left === undefined || right === undefined || left.isTrackHidden || right.isTrackHidden)
    return undefined;
  const rightStartUs = baseUs + rightAuthored[0].startUs;
  if (
    timeUs < visibleStartUs ||
    timeUs >= visibleEndUs ||
    timeUs < rightStartUs - transition.durationUs ||
    timeUs >= rightStartUs
  )
    return undefined;
  return { transition, parentPath, left, right, rightStartUs };
}

/**
 * Other export consumers, including audio and headless paths, still need
 * verification for repeated IDs. Refuse them until those paths are safe.
 */
export function assertLegacyExportOccurrencesUnambiguous(
  occurrences: ReadonlyMap<string, RootTimelineVideoClip>,
): void {
  const ids = new Set<string>();
  for (const clip of occurrences.values()) {
    if (ids.has(clip.id))
      throw new Error(
        `Ambiguous export occurrences for clip "${clip.id}". Reused nested clips cannot yet be exported.`,
      );
    ids.add(clip.id);
  }
}
