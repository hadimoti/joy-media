import type { AssetRecordV1, Clip, SpikeProject, VideoClip } from '@joy-media/project-schema';
import { normalizePlaybackRate, sourceTimeAtVideoClipTime } from '@joy-media/project-schema';

export type TrimMediaAssets = Readonly<Record<string, AssetRecordV1>>;

function largestStep(distance: number, valid: (step: number) => boolean): number {
  let low = 0;
  let high = distance;
  while (low < high) {
    const mid = low + Math.ceil((high - low) / 2);
    if (valid(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Limit ordinary constant-rate trims when the paired document has a media duration. */
export function clampMediaTrimBoundary(
  clip: Clip,
  asset: AssetRecordV1 | undefined,
  edge: 'start' | 'end',
  requestedUs: number,
): number {
  const mediaUs = mediaDuration(asset);
  if (
    clip.kind !== 'video' ||
    clip.timeRemap !== undefined ||
    mediaUs === undefined ||
    !Number.isSafeInteger(requestedUs) ||
    requestedUs < 0
  )
    return requestedUs;

  if (normalizePlaybackRate(clip.playbackRate) === 0) return requestedUs;
  const start = clip.startUs;
  const end = start + clip.durationUs;
  const first = sourceTimeAtVideoClipTime(clip, start);
  const last = sourceTimeAtVideoClipTime(clip, end - 1);
  // A pre-existing overrun may be reduced without an implicit rewrite.
  const sourceMin = Math.min(0, first, last);
  const sourceMax = Math.max(mediaUs - 1, first, last);
  const contains = (sample: number) => sample >= sourceMin && sample <= sourceMax;

  if (edge === 'end') {
    const feasible = (next: number) =>
      next > start && contains(sourceTimeAtVideoClipTime(clip, next - 1));
    if (feasible(requestedUs)) return requestedUs;
    return requestedUs > end
      ? end + largestStep(requestedUs - end, (step) => feasible(end + step))
      : end;
  }

  const candidate =
    requestedUs < start
      ? start -
        largestStep(start - requestedUs, (step) =>
          contains(sourceTimeAtVideoClipTime(clip, start - step)),
        )
      : requestedUs;
  if (candidate >= end) return start;
  const fits = (newStart: number) => {
    const sourceInUs = sourceTimeAtVideoClipTime(clip, newStart);
    // Start trims round the new source-in and then round subsequent offsets
    // relative to the new start. Check the actual final sample after both.
    const trimmed = { ...clip, startUs: newStart, sourceInUs };
    return contains(sourceInUs) && contains(sourceTimeAtVideoClipTime(trimmed, end - 1));
  };
  if (fits(candidate)) return candidate;
  // At fractional rates a neighboring microsecond can resolve a rounding tie
  // without changing the requested direction or moving the opposite edge.
  const direction = Math.sign(start - candidate);
  const retries = Math.min(12, Math.abs(start - candidate));
  for (let offset = 1; offset <= retries; offset += 1) {
    const near = candidate + offset * direction;
    if (fits(near)) return near;
  }
  return start;
}

function mediaDuration(asset: AssetRecordV1 | undefined): number | undefined {
  const duration = asset?.descriptor?.durationUs;
  return (asset?.kind === 'video' || asset?.kind === 'audio') &&
    duration !== undefined &&
    Number.isSafeInteger(duration) &&
    duration > 0
    ? duration
    : undefined;
}

export interface SavedMediaTrimView {
  readonly timeline: SpikeProject;
  readonly assets: TrimMediaAssets;
}

/** Find edits which worsen a known source overrun in a paired saved document. */
export function findSavedMediaOverrun(
  before: SavedMediaTrimView,
  after: SavedMediaTrimView,
): { readonly compositionId: string; readonly clipId: string } | undefined {
  const ranges = (clip: VideoClip, duration: number): readonly [number, number] => {
    const first = sourceTimeAtVideoClipTime(clip, clip.startUs);
    const last = sourceTimeAtVideoClipTime(clip, clip.startUs + clip.durationUs - 1);
    return [Math.max(0, -Math.min(first, last)), Math.max(0, Math.max(first, last) - duration + 1)];
  };
  for (const [compositionId, composition] of Object.entries(after.timeline.compositions)) {
    const priorClips = new Map(
      before.timeline.compositions[compositionId]?.tracks.flatMap((track) =>
        track.clips.map((clip) => [clip.id, clip] as const),
      ) ?? [],
    );
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (clip.kind !== 'video' || clip.timeRemap !== undefined) continue;
        const oldDuration = mediaDuration(before.assets[clip.assetId]);
        const proposedDuration = mediaDuration(after.assets[clip.assetId]);
        const prior = priorClips.get(clip.id);
        const sameSource = prior?.kind === 'video' && prior.assetId === clip.assetId;
        const shrink =
          oldDuration !== undefined &&
          proposedDuration !== undefined &&
          proposedDuration < oldDuration;
        const ordinaryTrim =
          sameSource &&
          prior.timeRemap === undefined &&
          normalizePlaybackRate(prior.playbackRate) === normalizePlaybackRate(clip.playbackRate) &&
          (prior.reversed === true) === (clip.reversed === true) &&
          (prior.durationUs !== clip.durationUs || prior.sourceInUs !== clip.sourceInUs);
        if (!shrink && !ordinaryTrim) continue;

        // A simultaneous metadata increase cannot authorize additional source
        // samples in the same edit. A decrease has to fit every surviving use.
        const duration =
          oldDuration === undefined
            ? proposedDuration
            : proposedDuration === undefined
              ? oldDuration
              : Math.min(oldDuration, proposedDuration);
        if (duration === undefined) continue;
        const [low, high] = ranges(clip, duration);
        if (low === 0 && high === 0) continue;
        const [oldLow, oldHigh] =
          sameSource && prior.timeRemap === undefined && oldDuration !== undefined
            ? ranges(prior, oldDuration)
            : [0, 0];
        if (low > oldLow || high > oldHigh) return { compositionId, clipId: clip.id };
      }
    }
  }
  return undefined;
}
