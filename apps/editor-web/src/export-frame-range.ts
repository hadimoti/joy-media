import {
  frameStartUs,
  rational,
  type JoyProjectV1,
  type Rational,
  type SpikeProject,
} from '@joy-media/project-schema';
import { isExportDurationTimelineClip } from './export-media-readiness.js';
import {
  readTimelineElementKindMap,
  timelineElementKindForClip,
  type TimelineElementKindMap,
} from './timeline-element-kind.js';

const SECOND_US = 1_000_000;

export interface ExportDurationClipLike {
  readonly id: string;
  readonly assetId: string;
  readonly startUs: number;
  readonly durationUs: number;
}

/**
 * Compute program end time across flattened visual/audio clips plus any root `SceneClipV1`
 * items on enabled tracks not already backed by a flattened clip entry.
 */
export function computeExportContentEndUs(
  clips: readonly ExportDurationClipLike[],
  project: Pick<
    JoyProjectV1,
    | 'rootCompositionId'
    | 'assets'
    | 'pluginData'
    | 'visualObjects'
    | 'sceneClips'
    | 'timelineTrackDeck'
  >,
  elementKinds?: TimelineElementKindMap,
  timeline?: Pick<SpikeProject, 'compositions'>,
): number {
  const kinds = elementKinds ?? readTimelineElementKindMap(project);
  const seenClipIds = new Set<string>();
  let endUs = 0;

  for (const clip of clips) {
    seenClipIds.add(clip.id);
    const asset = project.assets[clip.assetId];
    const elementKind = timelineElementKindForClip(
      {
        kind: 'video',
        id: clip.id,
        assetId: clip.assetId,
        startUs: clip.startUs,
        durationUs: clip.durationUs,
        sourceInUs: 0,
      },
      kinds,
    );
    const hasLiveSceneClip = project.sceneClips?.[clip.id] !== undefined;
    if (isExportDurationTimelineClip(elementKind, asset?.kind, asset, hasLiveSceneClip)) {
      endUs = Math.max(endUs, clip.startUs + clip.durationUs);
    }
  }

  for (const sceneClip of Object.values(project.sceneClips ?? {})) {
    if (seenClipIds.has(sceneClip.id) || sceneClip.compositionId !== project.rootCompositionId) {
      continue;
    }
    const comp = timeline?.compositions[sceneClip.compositionId];
    const track = comp?.tracks.find((entry) => entry.id === sceneClip.trackId);
    const deckRow = project.timelineTrackDeck?.rows.find(
      (row) => row.compositionId === sceneClip.compositionId && row.trackId === sceneClip.trackId,
    );
    const trackDisabled = track?.enabled === false || deckRow?.enabled === false;
    if (!trackDisabled) {
      endUs = Math.max(endUs, sceneClip.startUs + sceneClip.durationUs);
    }
  }

  return endUs;
}

/** Compute the rational/legacy timestamp sampled for output frame `frameIndex`. */
export function headlessFrameTimestampUs(
  frameIndex: number,
  rate: Rational,
  fullDurationUs: number,
  useExactRationalStart: boolean,
  hasRange = false,
): number {
  const validRate = rational(rate.num, rate.den);
  const fps = validRate.num / validRate.den;
  const rawUs = useExactRationalStart
    ? frameStartUs(frameIndex, validRate)
    : !hasRange
      ? Math.floor((frameIndex * SECOND_US) / fps)
      : Math.round((frameIndex * SECOND_US) / fps);
  return Math.min(fullDurationUs - 1, Math.max(0, rawUs));
}

/** Snap both endpoints to the nearest frame and keep the selected range half-open. */
export function planHeadlessFrames(
  fullDurationUs: number,
  rate: Rational,
  range?: { readonly startSeconds: number; readonly endSeconds: number },
  legacyFixedPreset = false,
) {
  if (!Number.isSafeInteger(fullDurationUs) || fullDurationUs <= 0)
    throw new Error('The offscreen renderer requires a positive program duration.');
  const validRate = rational(rate.num, rate.den);
  const fps = validRate.num / validRate.den;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 120)
    throw new Error('The saved frame rate is invalid for export.');
  const nearestFrame = (timeUs: number) => {
    const denominator = BigInt(SECOND_US) * BigInt(validRate.den);
    const value = (BigInt(timeUs) * BigInt(validRate.num) * 2n + denominator) / (2n * denominator);
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error('The export frame count is invalid.');
    return Number(value);
  };
  const fullFrameCount = Math.max(1, nearestFrame(fullDurationUs));
  if (range === undefined)
    return {
      firstFrame: 0,
      frameCount: fullFrameCount,
      durationUs: fullDurationUs,
      rate: validRate,
    };
  if (
    !Number.isFinite(range.startSeconds) ||
    !Number.isFinite(range.endSeconds) ||
    range.startSeconds < 0 ||
    range.endSeconds <= range.startSeconds ||
    range.endSeconds > fullDurationUs / SECOND_US
  )
    throw new Error('The requested export range is invalid or outside the project.');
  const firstFrame = nearestFrame(Math.round(range.startSeconds * SECOND_US));
  const endFrame = nearestFrame(Math.round(range.endSeconds * SECOND_US));
  if (endFrame <= firstFrame || endFrame > fullFrameCount)
    throw new Error('The requested export range contains no complete output frames.');
  const frameTime = (index: number) =>
    legacyFixedPreset ? Math.round((index * SECOND_US) / fps) : frameStartUs(index, validRate);
  const startUs = frameTime(firstFrame);
  const endUs = frameTime(endFrame);
  return {
    firstFrame,
    frameCount: endFrame - firstFrame,
    durationUs: endUs - startUs,
    rate: validRate,
    sourceRange: { startUs, endUs },
  };
}
