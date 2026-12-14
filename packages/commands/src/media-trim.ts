import type { AssetRecordV1, Clip } from '@joy-media/project-schema';
import { normalizePlaybackRate } from '@joy-media/project-schema';

export type TrimMediaAssets = Readonly<Record<string, AssetRecordV1>>;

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
    mediaUs <= 0
  )
    return requestedUs;

  const rate = normalizePlaybackRate(clip.playbackRate);
  if (rate === 0) return requestedUs;
  const direction = clip.reversed === true ? -1 : 1;
  const start = clip.startUs;
  const end = start + clip.durationUs;
  const current = edge === 'start' ? start : end;
  const headroom = direction === 1 ? clip.sourceInUs : mediaUs - clip.sourceInUs - 1;
  const tailroom = direction === 1 ? mediaUs - clip.sourceInUs : clip.sourceInUs + 1;
  const boundary =
    edge === 'start'
      ? Math.max(requestedUs, start - Math.floor(Math.max(0, headroom) / rate))
      : Math.min(requestedUs, Math.max(end, start + Math.floor(Math.max(0, tailroom) / rate)));

  // Use the rounded source coordinates produced by the command. Reverse plays
  // its source-in sample first, so that endpoint is inclusive.
  const sourceSpan = (sourceInUs: number, durationUs: number): readonly [number, number] => {
    const advance = Math.max(1, Math.round(durationUs * rate));
    return direction === 1
      ? [sourceInUs, sourceInUs + advance]
      : [sourceInUs - advance + 1, sourceInUs + 1];
  };
  const newStart = edge === 'start' ? boundary : start;
  const newEnd = edge === 'end' ? boundary : end;
  if (newEnd <= newStart) return current;
  const sourceIn = clip.sourceInUs + Math.round((newStart - start) * rate) * direction;
  const [beforeMin, beforeMax] = sourceSpan(clip.sourceInUs, clip.durationUs);
  const [nextMin, nextMax] = sourceSpan(sourceIn, newEnd - newStart);
  // A pre-existing overrun can be shortened without an implicit rewrite.
  return nextMin >= Math.min(0, beforeMin) && nextMax <= Math.max(mediaUs, beforeMax)
    ? boundary
    : current;
}
