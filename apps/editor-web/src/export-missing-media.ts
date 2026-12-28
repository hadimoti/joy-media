import type {
  JoyProjectV1,
  SpikeProject,
  TransitionV1,
  VisualObjectV1,
} from '@joy-media/project-schema';
import type { MissingMediaEntry } from './missing-media.js';
import { formatMonitorTimecode } from './monitor/monitor-timecode.js';
import {
  flattenRootTimelineVideoClips,
  timelineClipOccurrencesAt,
  type RootTimelineVideoClip,
} from './timeline-nested-playback.js';
import { isBoundObjectActive } from '@joy-media/visual-object-renderer';
import { seedVisibilityBindings } from './sticker-bindings.js';
import { intrinsicTextPresentations } from './asset-uses.js';
import { exportOccurrenceKey, indexExportOccurrences } from './export-occurrences.js';

/**
 * One timeline clip, as the export sees it, whose file is missing from this profile (T-R04).
 * Export draws such a clip as black and silent when the owner chooses "Export anyway".
 */
export interface MissingExportClip {
  readonly clipId: string;
  readonly compositionPath: readonly string[];
  readonly occurrenceKey: string;
  readonly assetId: string;
  /** The file's name, as the project records it. */
  readonly name: string;
  /** True when the clip's picture source is missing. */
  readonly missingVisualSource: boolean;
  /** True when the configured audio source is missing. */
  readonly missingAudioSource: boolean;
  /** Root-timeline start and end, in microseconds. */
  readonly startUs: number;
  readonly endUs: number;
}

export type ExportAudioClipSources = Readonly<
  Record<string, { readonly sourceAssetId?: string } | undefined>
>;

/**
 * The clips whose visual or configured audio source is missing, in root-timeline order. It walks
 * the same flattened clips the export walks, so the warning and export agree. A clip with no file
 * (text, captions and the like) is never listed.
 */
export function missingExportClips(
  project: SpikeProject,
  missing: readonly MissingMediaEntry[],
  audioClipSources: ExportAudioClipSources = {},
  visualProject?: JoyProjectV1,
  options: {
    readonly ownerRevision?: string | undefined;
    /** Override the asset-wide missing list for an occurrence when scoped availability is known. */
    readonly missingByOccurrence?: ReadonlyMap<string, readonly MissingMediaEntry[]>;
  } = {},
): readonly MissingExportClip[] {
  const projectedClips = flattenRootTimelineVideoClips(project, undefined, visualProject);
  indexExportOccurrences(projectedClips, options.ownerRevision);
  const sharedByAsset = new Map(missing.map((entry) => [entry.assetId, entry]));
  const intrinsicText = intrinsicTextPresentations(project, visualProject);
  const clips: MissingExportClip[] = [];
  for (const clip of projectedClips) {
    const occurrenceKey = exportOccurrenceKey(clip.compositionPath, options.ownerRevision);
    const scopedMissing = options.missingByOccurrence?.get(occurrenceKey);
    const byAsset =
      scopedMissing === undefined
        ? sharedByAsset
        : new Map(scopedMissing.map((entry) => [entry.assetId, entry]));
    const isIntrinsicText = intrinsicText.get(clip.id) === clip.assetId;
    const visualEntry = isIntrinsicText ? undefined : byAsset.get(clip.assetId);
    const explicitAudioAssetId = audioClipSources[clip.id]?.sourceAssetId;
    const audioAssetId = explicitAudioAssetId ?? (isIntrinsicText ? undefined : clip.assetId);
    const audioEntry = audioAssetId === undefined ? undefined : byAsset.get(audioAssetId);
    const entry = visualEntry ?? audioEntry;
    if (entry === undefined) continue;
    clips.push({
      clipId: clip.id,
      compositionPath: clip.compositionPath,
      occurrenceKey,
      assetId: entry.assetId,
      name: entry.record.displayName,
      missingVisualSource: visualEntry !== undefined,
      missingAudioSource: audioEntry !== undefined,
      startUs: clip.startUs,
      endUs: clip.startUs + clip.durationUs,
    });
  }
  return clips;
}

/** Occurrence keys keep repeated nested clips and their root-time ranges independent. */
export function missingExportOccurrenceKeys(
  clips: readonly MissingExportClip[],
  role: 'visual' | 'audio',
): ReadonlySet<string> {
  return new Set(
    clips
      .filter((clip) => (role === 'visual' ? clip.missingVisualSource : clip.missingAudioSource))
      .map((clip) => clip.occurrenceKey),
  );
}

export function filterMissingExportOccurrences<
  T extends Pick<RootTimelineVideoClip, 'compositionPath'>,
>(clips: readonly T[], missingKeys: ReadonlySet<string>, ownerRevision: string | undefined): T[] {
  return clips.filter(
    (clip) => !missingKeys.has(exportOccurrenceKey(clip.compositionPath, ownerRevision)),
  );
}

/** The ids of the listed clips, for leaving them out of the export's source preparation. */
export function missingExportClipIds(clips: readonly MissingExportClip[]): ReadonlySet<string> {
  return new Set(clips.map((clip) => clip.clipId));
}

/** The clips that have no picture source; their video stays black when export continues. */
export function missingExportVisualClipIds(
  clips: readonly MissingExportClip[],
): ReadonlySet<string> {
  return new Set(clips.filter((clip) => clip.missingVisualSource).map((clip) => clip.clipId));
}

/** The clips that have no configured audio source; their audio is silent when export continues. */
export function missingExportAudioClipIds(
  clips: readonly MissingExportClip[],
): ReadonlySet<string> {
  return new Set(clips.filter((clip) => clip.missingAudioSource).map((clip) => clip.clipId));
}

/** `hh:mm:ss:ff - hh:mm:ss:ff` for a listed clip, at the project's frame rate. */
export function formatMissingExportRange(
  clip: Pick<MissingExportClip, 'startUs' | 'endUs'>,
  fps: number,
): string {
  return `${formatMonitorTimecode(clip.startUs, fps)} - ${formatMonitorTimecode(clip.endUs, fps)}`;
}

/**
 * True when the export has nothing to draw and must stop. With missing clips accepted ("Export
 * anyway") an empty visual set is allowed: the export draws the timeline's background for the
 * full duration, and the missing clips' places stay empty.
 */
export function exportLacksVisualSource(
  sourcedVisualClipCount: number,
  hasHtmlScenes: boolean,
  missingClipCount: number,
): boolean {
  return sourcedVisualClipCount === 0 && !hasHtmlScenes && missingClipCount === 0;
}

function hasLiveClipForAgentHtmlScene(
  project: JoyProjectV1,
  timeline: SpikeProject,
  object: VisualObjectV1,
): boolean {
  if (object.kind !== 'html-scene' || object.agentSceneId === undefined) return true;
  const boundClipIds = new Set<string>();
  const rawBindings = project.pluginData?.['joy.clipObjects'];
  if (rawBindings !== null && typeof rawBindings === 'object' && !Array.isArray(rawBindings)) {
    for (const [clipId, candidate] of Object.entries(rawBindings as Record<string, unknown>)) {
      if (candidate === object.id) boundClipIds.add(clipId);
    }
  }
  for (const item of project.universalTimeline?.items ?? []) {
    if (item.source.kind === 'object' && item.source.id === object.id) {
      boundClipIds.add(item.id.split(':object:')[0]!);
    }
  }
  if (boundClipIds.size === 0) return false;
  for (const comp of Object.values(timeline.compositions)) {
    for (const track of comp.tracks) {
      for (const clip of track.clips) {
        if (boundClipIds.has(clip.id)) return true;
      }
    }
  }
  return false;
}

/** The exact objects the export frame and scene capture may draw at this time. */
export function exportVisibleObjectsAt(
  project: JoyProjectV1,
  timeline: SpikeProject,
  timeUs: number,
  hiddenClipIds: ReadonlySet<string>,
): readonly VisualObjectV1[] {
  const occurrences = timelineClipOccurrencesAt(timeline, timeUs, project);
  const bindings = seedVisibilityBindings(project, timeline);
  return Object.values(project.visualObjects).filter(
    (object) =>
      hasLiveClipForAgentHtmlScene(project, timeline, object) &&
      isBoundObjectActive(
        project,
        object.id,
        timeUs,
        hiddenClipIds,
        timeline,
        occurrences,
        bindings,
      ),
  );
}

/** Check actual integer frame samples only when no other export visual source is available. */
export function exportHasVisibleOverlays(input: {
  readonly project: JoyProjectV1;
  readonly timeline: SpikeProject;
  readonly hiddenClipIds: ReadonlySet<string>;
  readonly drawableImageIds?: ReadonlySet<string>;
  readonly imageBitmaps?: ReadonlyMap<string, { readonly width: number; readonly height: number }>;
  readonly durationUs: number;
  readonly frameRate: number;
  readonly frameCount: number;
  readonly sampleTimeUs?: (index: number) => number;
}): boolean {
  for (let index = 0; index < input.frameCount; index += 1) {
    const timeUs =
      input.sampleTimeUs?.(index) ??
      Math.min(input.durationUs - 1, Math.floor((index * 1_000_000) / input.frameRate));
    if (
      exportVisibleObjectsAt(input.project, input.timeline, timeUs, input.hiddenClipIds).some(
        (object) =>
          object.kind === 'text' ||
          object.kind === 'shape' ||
          object.kind === 'html-scene' ||
          (object.kind === 'image' &&
            input.drawableImageIds?.has(object.id) === true &&
            (input.imageBitmaps?.get(object.id)?.width ?? 0) > 0 &&
            (input.imageBitmaps?.get(object.id)?.height ?? 0) > 0),
      )
    )
      return true;
  }
  return false;
}

interface ClipListLike {
  readonly tracks: readonly {
    readonly clips: readonly {
      readonly id: string;
      readonly startUs: number;
      readonly durationUs: number;
    }[];
  }[];
}

/** A clip's place on the timeline, in microseconds. */
interface ClipRange {
  readonly startUs: number;
  readonly durationUs: number;
}

/** The export's frame grid, as the frame loop renders it (App's export `paintFrame`). */
interface ExportFrames {
  readonly durationUs: number;
  readonly frameRate: number;
  readonly frameCount: number;
}

/** The time frame `index` is painted at: the frame loop's formula, capped to the last microsecond. */
function exportFrameSampleUs(index: number, frames: ExportFrames): number {
  return Math.min(frames.durationUs - 1, Math.floor((index * 1_000_000) / frames.frameRate));
}

/**
 * Whether a frame of the export is painted at a time inside the range. Frames are a frame apart, so a range that lies
 * between two frames is never painted, even when it overlaps the export: a title active from 4.99 s to 5 s of a 5 s
 * export at 30 fps misses the last frame, which is painted at 4.9667 s (review P2).
 */
function exportFrameSamplesRange(range: ClipRange, frames: ExportFrames): boolean {
  const startUs = Math.max(0, range.startUs);
  const endUs = range.startUs + range.durationUs;
  // The first frame painted at or after startUs. Starting one frame early absorbs float rounding at the boundary.
  let index = Math.max(0, Math.ceil((startUs * frames.frameRate) / 1_000_000) - 1);
  for (; index < frames.frameCount; index += 1) {
    const sampleUs = exportFrameSampleUs(index, frames);
    if (sampleUs >= endUs) return false;
    if (sampleUs >= startUs) return true;
  }
  return false;
}

/**
 * Whether a title or a shape is drawn in the export: a frame of the export is painted inside a visible timeline clip
 * that binds it, or no clip binds it (an old project's overlay stays visible, as isBoundObjectActive draws it). Such an
 * object draws over the background, so a project made only of titles has a visual source even with no video clip
 * (defect 211). A clip outside the export length (review P1), or one that no frame falls in (review P2), does not
 * count. Every range of a clip counts, because isBoundObjectActive reads every composition.
 */
export function exportHasDrawnTextOrShape(input: {
  readonly visualObjects: Readonly<Record<string, { readonly id: string; readonly kind: string }>>;
  /** `pluginData['joy.clipObjects']`: clip id to object id. */
  readonly clipObjects: unknown;
  readonly compositionSets: readonly Readonly<Record<string, ClipListLike>>[];
  readonly hiddenClipIds: ReadonlySet<string>;
  /** The export length in microseconds, as the frame loop renders it. */
  readonly durationUs: number;
  /** The export's frame rate and frame count: the frame loop paints each frame at its own sample time. */
  readonly frameRate: number;
  readonly frameCount: number;
}): boolean {
  const bindings: Record<string, unknown> =
    input.clipObjects !== null &&
    typeof input.clipObjects === 'object' &&
    !Array.isArray(input.clipObjects)
      ? (input.clipObjects as Record<string, unknown>)
      : {};
  const visibleClipRanges = new Map<string, ClipRange[]>();
  for (const compositions of input.compositionSets) {
    for (const composition of Object.values(compositions)) {
      for (const track of composition.tracks) {
        for (const clip of track.clips) {
          if (input.hiddenClipIds.has(clip.id)) continue;
          const ranges = visibleClipRanges.get(clip.id) ?? [];
          ranges.push({ startUs: clip.startUs, durationUs: clip.durationUs });
          visibleClipRanges.set(clip.id, ranges);
        }
      }
    }
  }
  const frames: ExportFrames = {
    durationUs: input.durationUs,
    frameRate: input.frameRate,
    frameCount: input.frameCount,
  };
  const boundToVisibleClip = new Set<string>();
  const boundToAnyClip = new Set<string>();
  for (const [clipId, objectId] of Object.entries(bindings)) {
    if (typeof objectId !== 'string') continue;
    boundToAnyClip.add(objectId);
    const ranges = visibleClipRanges.get(clipId) ?? [];
    if (ranges.some((range) => exportFrameSamplesRange(range, frames))) {
      boundToVisibleClip.add(objectId);
    }
  }
  return Object.values(input.visualObjects).some(
    (object) =>
      (object.kind === 'text' || object.kind === 'shape') &&
      (boundToVisibleClip.has(object.id) || !boundToAnyClip.has(object.id)),
  );
}

/**
 * The transitions the export may draw. A transition with a missing clip on either side is
 * dropped, so the clip that is present plays as a plain cut and nothing blends against nothing.
 */
export function transitionsWithoutMissingClips(
  transitions: readonly TransitionV1[],
  missingClipIds: ReadonlySet<string>,
): readonly TransitionV1[] {
  if (missingClipIds.size === 0) return transitions;
  return transitions.filter(
    (transition) =>
      !missingClipIds.has(transition.leftClipId) && !missingClipIds.has(transition.rightClipId),
  );
}
