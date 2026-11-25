import {
  sourceTimeAtVideoClipTime,
  type AssetRecordV1,
  type Composition,
  type JoyProjectV1,
  type SpikeProject,
  type TimeUs,
  type TimelineTrackFamily,
  type VideoClip,
} from '@joy-media/project-schema';
import { timelineEffectiveDurationUs } from './timeline-layout.js';
import { timelinePlaybackTracks } from './timeline-track-family.js';
import {
  isControlTimelineElement,
  readTimelineElementKindMap,
  timelineElementKindForClip,
  type TimelineElementKindMap,
} from './timeline-element-kind.js';

/**
 * A video leaf projected into the root timeline coordinate space. Compound
 * clips are ordinary nested compositions in the project model; the browser
 * media layer needs this flattened view so they remain playable and exportable.
 */
export interface RootTimelineVideoClip extends VideoClip {
  readonly compositionPath: readonly string[];
  /** Present only when this leaf or an ancestor compound lane is muted. */
  readonly isTrackMuted?: true;
  /** Present when this clip or an ancestor is disabled or excluded by visual solo. */
  readonly isTrackHidden?: true;
}

/** Media that the Program Monitor's video decoder can use to drive transport. */
export function isPlayablePreviewVideo(
  clip: RootTimelineVideoClip,
  elementKinds: TimelineElementKindMap,
  assets?: Readonly<Record<string, AssetRecordV1>>,
): boolean {
  const kind = timelineElementKindForClip(clip, elementKinds);
  const assetKind = assets?.[clip.assetId]?.kind;
  return (
    clip.isTrackHidden !== true &&
    !isControlTimelineElement(kind) &&
    kind !== 'html-scene' &&
    kind !== 'audio' &&
    (assetKind === undefined || assetKind === 'video')
  );
}

function flattenComposition(
  project: SpikeProject,
  composition: Composition,
  baseUs: number,
  visibleStartUs: number,
  visibleEndUs: number,
  ancestorTrackMuted: boolean,
  ancestorTrackHidden: boolean,
  path: readonly string[],
  visiting: ReadonlySet<string>,
  output: RootTimelineVideoClip[],
  leafTrackFamily: TimelineTrackFamily | undefined,
  authority: JoyProjectV1 | undefined,
): void {
  const tracks = timelinePlaybackTracks(composition.id, composition.tracks, authority);
  const soloFamilies = new Set(tracks.filter((track) => track.solo).map((track) => track.family));
  for (const { classic: track, family, solo, enabled } of tracks) {
    if (track === undefined || !enabled) continue;
    const trackHidden =
      ancestorTrackHidden || (family === 'visual' && soloFamilies.has('visual') && !solo);
    const trackMuted =
      ancestorTrackMuted || track.muted === true || (soloFamilies.has(family) && !solo);
    for (const clip of track.clips) {
      const absoluteStartUs = baseUs + clip.startUs;
      const absoluteEndUs = absoluteStartUs + clip.durationUs;
      const startUs = Math.max(absoluteStartUs, visibleStartUs);
      const endUs = Math.min(absoluteEndUs, visibleEndUs);
      if (endUs <= startUs) continue;
      if (clip.kind === 'video') {
        if (leafTrackFamily !== undefined && family !== leafTrackFamily) continue;
        const localCompositionTimeUs = clip.startUs + (startUs - absoluteStartUs);
        output.push({
          ...clip,
          startUs,
          durationUs: endUs - startUs,
          sourceInUs: sourceTimeAtVideoClipTime(clip, localCompositionTimeUs),
          compositionPath: [...path, clip.id],
          ...(trackMuted ? { isTrackMuted: true as const } : {}),
          ...(trackHidden ? { isTrackHidden: true as const } : {}),
        });
        continue;
      }
      if (visiting.has(clip.compositionId)) continue;
      const child = project.compositions[clip.compositionId];
      if (child === undefined) continue;
      // Parent time t maps to child time `childOffsetUs + (t - startUs)`.
      // Therefore child local time 0 maps to the root coordinate below.
      const childBaseUs = absoluteStartUs - clip.childOffsetUs;
      flattenComposition(
        project,
        child,
        childBaseUs,
        startUs,
        Math.min(endUs, childBaseUs + timelineEffectiveDurationUs(child)),
        trackMuted,
        trackHidden,
        [...path, clip.id],
        new Set([...visiting, clip.compositionId]),
        output,
        leafTrackFamily,
        authority,
      );
    }
  }
}

/** Returns all enabled video leaves in root-time order, including compounds. */
export function flattenRootTimelineVideoClips(
  project: SpikeProject,
  leafTrackFamily?: TimelineTrackFamily,
  authority?: JoyProjectV1,
): readonly RootTimelineVideoClip[] {
  const root = project.compositions[project.rootCompositionId];
  if (root === undefined) return [];
  const output: RootTimelineVideoClip[] = [];
  flattenComposition(
    project,
    root,
    0,
    0,
    timelineEffectiveDurationUs(root),
    false,
    false,
    [],
    new Set([root.id]),
    output,
    leafTrackFamily,
    authority,
  );
  return output.sort(
    (a, b) =>
      a.startUs - b.startUs ||
      a.compositionPath.join('/').localeCompare(b.compositionPath.join('/')),
  );
}

/**
 * Projects nested video leaves onto a tiny root-only timeline for existing
 * playback helper functions. It never mutates the authoring project.
 */
export function withFlattenedRootTimeline(
  project: SpikeProject,
  authority?: JoyProjectV1,
): SpikeProject {
  const root = project.compositions[project.rootCompositionId];
  if (root === undefined) return project;
  const elementKinds =
    authority?.pluginData === undefined ? {} : readTimelineElementKindMap(authority);
  return {
    ...project,
    compositions: {
      ...project.compositions,
      [root.id]: {
        ...root,
        tracks: [
          {
            id: '__root-playback-leaves__',
            kind: 'video',
            order: 0,
            enabled: true,
            clips: flattenRootTimelineVideoClips(project, undefined, authority).filter((clip) =>
              isPlayablePreviewVideo(clip, elementKinds, authority?.assets),
            ),
          },
        ],
      },
    },
  };
}

/** Resolve bound clips by placement, including Creative-only clips without Classic leaves. */
export function timelineClipOccurrencesAt(
  project: SpikeProject,
  timeUs: TimeUs,
  authority?: JoyProjectV1,
): { readonly knownClipIds: ReadonlySet<string>; readonly visibleClipIds: ReadonlySet<string> } {
  const knownClipIds = new Set<string>();
  const visibleClipIds = new Set<string>();
  for (const composition of [
    ...Object.values(project.compositions),
    ...Object.values(authority?.compositions ?? {}),
  ]) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) knownClipIds.add(clip.id);
    }
  }
  const visit = (compositionId: string, localTimeUs: TimeUs, ancestors: ReadonlySet<string>) => {
    if (ancestors.has(compositionId)) return;
    const classicTracks = project.compositions[compositionId]?.tracks ?? [];
    const tracks = timelinePlaybackTracks(compositionId, classicTracks, authority);
    const classicIds = new Set(
      classicTracks.flatMap((track) => track.clips.map((clip) => clip.id)),
    );
    const visualSolo = tracks.some((track) => track.family === 'visual' && track.solo);
    const nextAncestors = new Set([...ancestors, compositionId]);
    for (const track of tracks) {
      if (!track.enabled || (visualSolo && track.family === 'visual' && !track.solo)) continue;
      const clips = [
        ...(track.classic?.clips ?? []),
        ...(track.creative?.clips.filter((clip) => !classicIds.has(clip.id)) ?? []),
      ];
      for (const clip of clips) {
        const elapsedUs = localTimeUs - clip.startUs;
        if (elapsedUs < 0 || elapsedUs >= clip.durationUs) continue;
        visibleClipIds.add(clip.id);
        if (clip.kind === 'composition')
          visit(clip.compositionId, clip.childOffsetUs + elapsedUs, nextAncestors);
      }
    }
  };
  visit(project.rootCompositionId, timeUs, new Set());
  return { knownClipIds, visibleClipIds };
}

/** Finds the leaf clip as it is seen by the root Program Monitor. */
export function rootTimelineVideoClipById(
  project: SpikeProject,
  clipId: string,
): RootTimelineVideoClip | undefined {
  return flattenRootTimelineVideoClips(project).find((clip) => clip.id === clipId);
}

/** Resolve a leaf at an explicit root playhead without depending on UI state. */
export function rootTimelineVideoClipAt(
  project: SpikeProject,
  playheadUs: TimeUs,
): RootTimelineVideoClip | undefined {
  return flattenRootTimelineVideoClips(project).find(
    (clip) => playheadUs >= clip.startUs && playheadUs < clip.startUs + clip.durationUs,
  );
}
