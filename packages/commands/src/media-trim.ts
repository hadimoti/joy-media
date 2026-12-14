import type { AssetRecordV1, Clip } from '@joy-media/project-schema';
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
  const mediaUs = asset?.descriptor?.durationUs;
  if (
    clip.kind !== 'video' ||
    clip.timeRemap !== undefined ||
    (asset?.kind !== 'video' && asset?.kind !== 'audio') ||
    mediaUs === undefined ||
    !Number.isSafeInteger(mediaUs) ||
    mediaUs <= 0 ||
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
