import {
  sourceTimeAtVideoClipTime,
  validateTimeRemap,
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

const remapOrigin = Symbol('projected remap origin');

/**
 * A video leaf projected into the root timeline coordinate space. Compound
 * clips are ordinary nested compositions in the project model; the browser
 * media layer needs this flattened view so they remain playable and exportable.
 */
export interface RootTimelineVideoClip extends VideoClip {
  readonly compositionPath: readonly string[];
  /** Authored leaf scope, retained for track-bound audio routing. */
  readonly sourceTrack?: { readonly compositionId: string; readonly trackId: string };
  /** Runtime-only origin for a clipped remap. The curve stays in its original time domain. */
  readonly [remapOrigin]?: { readonly clip: VideoClip; readonly offsetUs: TimeUs };
  /** Present only when this leaf or an ancestor compound lane is muted. */
  readonly isTrackMuted?: true;
  /** Present when this clip or an ancestor is disabled or excluded by visual solo. */
  readonly isTrackHidden?: true;
}

/** Original curve time at the beginning of a projected nested occurrence. */
export function projectedTimeRemapOffsetUs(clip: VideoClip): number {
  return (clip as RootTimelineVideoClip)[remapOrigin]?.offsetUs ?? 0;
}

export function hasProjectedTimeRemap(clip: VideoClip): boolean {
  return remapOrigin in clip;
}

/** Frame consumers may hold the first or last visible sample outside the projected range. */
export function sourceTimeAtRootTimelineRemap(
  clip: VideoClip & Pick<RootTimelineVideoClip, typeof remapOrigin>,
  timeUs: TimeUs,
): TimeUs {
  const endUs = clip.startUs + clip.durationUs;
  const boundedUs = timeUs >= endUs ? endUs - 1 : Math.max(clip.startUs, timeUs);
  const origin = clip[remapOrigin];
  if (origin === undefined) return sourceTimeAtVideoClipTime(clip, boundedUs);
  if (!Number.isSafeInteger(timeUs)) throw new RangeError('Invalid projected remap sample time');
  const originalLocalUs = origin.offsetUs + (boundedUs - clip.startUs);
  return sourceTimeAtVideoClipTime(origin.clip, origin.clip.startUs + originalLocalUs);
}

export class UnsupportedClippedTimeRemapError extends Error {
  constructor(clipId: string) {
    super(`Unsupported clipped time remap for clip "${clipId}"`);
    this.name = 'UnsupportedClippedTimeRemapError';
  }
}

export const UNSUPPORTED_PLAYBACK_MESSAGE =
  'Playback cannot preview a time-remapped clip trimmed by a nested composition. Adjust the compound clip boundaries or remove the time remap, then try again.';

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
  remapBounds: { readonly endUs: number; readonly allowClipping: boolean },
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
      const effectiveEndUs = Math.min(absoluteEndUs, visibleEndUs);
      if (effectiveEndUs <= startUs) continue;
      if (clip.kind === 'video') {
        if (leafTrackFamily !== undefined && family !== leafTrackFamily) continue;
        const remap = clip.timeRemap;
        // The evaluator stops remapped frame sampling at the authored child boundary.
        const endUs =
          remap === undefined ? effectiveEndUs : Math.min(effectiveEndUs, remapBounds.endUs);
        const offsetUs = startUs - absoluteStartUs;
        const clippedRemap = remap !== undefined && (offsetUs !== 0 || endUs !== absoluteEndUs);
        if (clippedRemap && !remapBounds.allowClipping)
          throw new UnsupportedClippedTimeRemapError(clip.id);
        if (endUs <= startUs) continue;
        const durationUs = endUs - startUs;
        if (clippedRemap) {
          if (
            ![
              absoluteStartUs,
              absoluteEndUs,
              startUs,
              endUs,
              offsetUs,
              clip.startUs,
              clip.startUs + clip.durationUs,
            ].every(Number.isSafeInteger) ||
            offsetUs < 0 ||
            offsetUs + durationUs > clip.durationUs ||
            (remap.direction !== 'forward' && remap.direction !== 'reverse') ||
            remap.keyframes.some(
              ({ interpolation }) => interpolation !== 'linear' && interpolation !== 'hold',
            ) ||
            validateTimeRemap(remap, clip.durationUs).length > 0
          )
            throw new UnsupportedClippedTimeRemapError(clip.id);
        }
        output.push({
          ...clip,
          startUs,
          durationUs,
          sourceInUs: sourceTimeAtVideoClipTime(clip, clip.startUs + offsetUs),
          compositionPath: [...path, clip.id],
          sourceTrack: { compositionId: composition.id, trackId: track.id },
          ...(clippedRemap ? { [remapOrigin]: { clip, offsetUs } } : {}),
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
      const childFrameEndUs = childBaseUs + child.durationUs;
      if (
        remapBounds.allowClipping &&
        ![absoluteStartUs, absoluteEndUs, clip.childOffsetUs, childBaseUs, childFrameEndUs].every(
          Number.isSafeInteger,
        )
      )
        throw new UnsupportedClippedTimeRemapError(clip.id);
      flattenComposition(
        project,
        child,
        childBaseUs,
        startUs,
        Math.min(effectiveEndUs, childBaseUs + timelineEffectiveDurationUs(child)),
        trackMuted,
        trackHidden,
        [...path, clip.id],
        new Set([...visiting, clip.compositionId]),
        output,
        leafTrackFamily,
        authority,
        { ...remapBounds, endUs: Math.min(remapBounds.endUs, childFrameEndUs) },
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
  return flattenRootVideoClips(project, leafTrackFamily, authority, false);
}

/** Only for bounded frame sampling. Transport and audio still use the guarded projection. */
export function flattenRootTimelineVideoClipsForFrameSampling(
  project: SpikeProject,
  authority?: JoyProjectV1,
  leafTrackFamily?: TimelineTrackFamily,
): readonly RootTimelineVideoClip[] {
  return flattenRootVideoClips(project, leafTrackFamily, authority, true);
}

function flattenRootVideoClips(
  project: SpikeProject,
  leafTrackFamily: TimelineTrackFamily | undefined,
  authority: JoyProjectV1 | undefined,
  frameSampling: boolean,
): readonly RootTimelineVideoClip[] {
  const root = project.compositions[project.rootCompositionId];
  if (root === undefined) return [];
  const rootEndUs = timelineEffectiveDurationUs(root);
  const output: RootTimelineVideoClip[] = [];
  flattenComposition(
    project,
    root,
    0,
    0,
    rootEndUs,
    false,
    false,
    [],
    new Set([root.id]),
    output,
    leafTrackFamily,
    authority,
    { endUs: rootEndUs, allowClipping: frameSampling },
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

/**
 * Total playable program end across all enabled, non-hidden tracks (visual
 * video, HTML scenes, images, titles/overlays, and audio lanes), including
 * Creative-only tracks. Runs the guarded leaf projection so an unsupported
 * clipped time remap still throws `UnsupportedClippedTimeRemapError`.
 */
export function programPlaybackEndUs(
  project: SpikeProject,
  authority?: JoyProjectV1,
): number {
  const leaves = flattenRootTimelineVideoClips(project, undefined, authority);
  let endUs = 0;
  for (const leaf of leaves) {
    if (leaf.isTrackHidden === true) continue;
    endUs = Math.max(endUs, leaf.startUs + leaf.durationUs);
  }
  const root = project.compositions[project.rootCompositionId];
  if (root !== undefined && authority !== undefined) {
    const tracks = timelinePlaybackTracks(root.id, root.tracks, authority);
    const visualSolo = tracks.some((track) => track.family === 'visual' && track.solo);
    for (const track of tracks) {
      if (!track.enabled || (visualSolo && track.family === 'visual' && !track.solo)) continue;
      for (const clip of track.creative?.clips ?? []) {
        endUs = Math.max(endUs, clip.startUs + clip.durationUs);
      }
    }
  }
  return endUs;
}

export interface ContinuousNonVideoSegment {
  readonly startUs: number;
  readonly endUs: number;
  readonly handoff: 'next-video' | 'program-end';
}

/**
 * Computes the continuous wall-clock playback span when `playheadUs` is not
 * covered by a playable preview video clip (for example, inside an empty gap,
 * a standalone audio clip, a still image, an HTML scene, or a title).
 *
 * - Returns `undefined` when a playable preview video clip owns `playheadUs`.
 * - Returns `undefined` when `playheadUs` is at or past the total program end.
 * - Otherwise ends at the earliest later playable preview video clip
 *   (`handoff: 'next-video'`), or at the true program end (`handoff: 'program-end'`).
 */
export function continuousNonVideoSegment(
  project: SpikeProject,
  authority: JoyProjectV1 | undefined,
  playheadUs: number,
): ContinuousNonVideoSegment | undefined {
  const endUs = programPlaybackEndUs(project, authority);
  if (endUs <= 0 || playheadUs >= endUs) return undefined;
  const startUs = Math.max(0, playheadUs);
  const elementKinds =
    authority?.pluginData === undefined ? {} : readTimelineElementKindMap(authority);
  const videoLeaves = flattenRootTimelineVideoClips(project, 'visual', authority).filter((clip) =>
    isPlayablePreviewVideo(clip, elementKinds, authority?.assets),
  );
  let nextVideoStartUs: number | undefined;
  for (const clip of videoLeaves) {
    if (startUs >= clip.startUs && startUs < clip.startUs + clip.durationUs) {
      return undefined;
    }
    if (
      clip.startUs > startUs &&
      (nextVideoStartUs === undefined || clip.startUs < nextVideoStartUs)
    ) {
      nextVideoStartUs = clip.startUs;
    }
  }
  if (nextVideoStartUs !== undefined && nextVideoStartUs < endUs) {
    return { startUs, endUs: nextVideoStartUs, handoff: 'next-video' };
  }
  return { startUs, endUs, handoff: 'program-end' };
}

export function playbackStartForProject(
  project: SpikeProject,
  authority: JoyProjectV1 | undefined,
  timeUs: number,
  onUnsupported: () => void,
): number | undefined {
  try {
    const endUs = programPlaybackEndUs(project, authority);
    if (endUs <= 0) return undefined;
    if (timeUs >= endUs) return 0;
    return Math.max(0, timeUs);
  } catch (error) {
    if (!(error instanceof UnsupportedClippedTimeRemapError)) throw error;
    onUnsupported();
    return undefined;
  }
}

export function playbackNextForProject(
  project: SpikeProject,
  authority: JoyProjectV1 | undefined,
  timeUs: number,
  onUnsupported: () => void,
  options?: { readonly loop?: boolean },
): number | undefined {
  try {
    const endUs = programPlaybackEndUs(project, authority);
    if (endUs <= 0) return undefined;
    if (timeUs < endUs) return Math.max(0, timeUs);
    return options?.loop === true ? 0 : undefined;
  } catch (error) {
    if (!(error instanceof UnsupportedClippedTimeRemapError)) throw error;
    onUnsupported();
    return undefined;
  }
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
