import type { AssetRecordV1, Clip, SpikeProject, VideoClip } from '@joy-media/project-schema';
import {
  type JoyProjectV1,
  readVideoMaskSourceMap,
  isUnresolvedImportAssetId,
  isValidPlaybackRate,
  normalizePlaybackRate,
  sourceTimeAtVideoClipTime,
  sourceTimeAtTransitionLead,
} from '@joy-media/project-schema';
import { savedTrimSourceAuthority } from './saved-trim-source-authority.js';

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

/** Bound trims to a known duration or to previously playable samples of confirmed media. */
export function clampMediaTrimBoundary(
  clip: Clip,
  asset: AssetRecordV1 | undefined,
  edge: 'start' | 'end',
  requestedUs: number,
): number {
  if (clip.kind !== 'video') return requestedUs;
  const mediaUs = mediaDuration(asset);
  if (mediaUs === undefined && (asset?.id !== clip.assetId || !isTimedMedia(asset)))
    return requestedUs;
  return clampTimedTrimBoundary(clip, edge, requestedUs, mediaUs);
}

/** An unverified persisted source may keep only the samples it already played. */
export function clampPairedMediaTrimBoundary(
  clip: Clip,
  asset: AssetRecordV1 | undefined,
  edge: 'start' | 'end',
  requestedUs: number,
  authoredSource = false,
  offline = false,
): number {
  if (clip.kind !== 'video') return requestedUs;
  if (
    offline ||
    isUnresolvedImportAssetId(clip.assetId) ||
    asset?.originalIdentity !== undefined ||
    (asset !== undefined && asset.id !== clip.assetId)
  )
    return clampTimedTrimBoundary(clip, edge, requestedUs, undefined);
  if (asset === undefined || asset.kind === 'other')
    return authoredSource
      ? requestedUs
      : clampTimedTrimBoundary(clip, edge, requestedUs, undefined);
  return clampMediaTrimBoundary(clip, asset, edge, requestedUs);
}

function clampTimedTrimBoundary(
  clip: VideoClip,
  edge: 'start' | 'end',
  requestedUs: number,
  mediaUs: number | undefined,
): number {
  if (!Number.isSafeInteger(requestedUs) || requestedUs < 0) return requestedUs;
  const durationUnknown = mediaUs === undefined;
  const start = clip.startUs;
  const end = start + clip.durationUs;
  const current = edge === 'start' ? start : end;
  const extending = edge === 'start' ? requestedUs < start : requestedUs > end;
  if (durationUnknown && (extending || clip.timeRemap !== undefined)) return current;

  const rate = normalizePlaybackRate(clip.playbackRate);
  if (clip.timeRemap !== undefined || (!durationUnknown && rate === 0)) return requestedUs;

  const first = sourceTimeAtVideoClipTime(clip, start);
  const last = sourceTimeAtVideoClipTime(clip, end - 1);
  // With a known duration, a pre-existing overrun may be reduced without an
  // implicit rewrite. Otherwise the old interval is our only source evidence.
  const sourceMin = durationUnknown ? Math.max(0, Math.min(first, last)) : Math.min(0, first, last);
  const sourceMax = durationUnknown
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(first, last))
    : Math.max(mediaUs - 1, first, last);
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
    // The inverse rounds a signed shift. Half-sample ties can lose the old head.
    if (sourceTimeAtVideoClipTime(trimmed, start) !== first) return false;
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

function isTimedMedia(asset: AssetRecordV1 | undefined): boolean {
  return asset?.kind === 'video' || asset?.kind === 'audio';
}

function mediaDuration(asset: AssetRecordV1 | undefined): number | undefined {
  const duration = asset?.descriptor?.durationUs;
  return isTimedMedia(asset) &&
    duration !== undefined &&
    Number.isSafeInteger(duration) &&
    duration > 0
    ? duration
    : undefined;
}

export function hasUnknownTimedMediaDuration(asset: AssetRecordV1 | undefined): boolean {
  return (
    asset !== undefined &&
    asset.originalIdentity === undefined &&
    !isUnresolvedImportAssetId(asset.id) &&
    isTimedMedia(asset) &&
    mediaDuration(asset) === undefined
  );
}

/** Prove a constant-rate edit plays within its original half-open source window. */
export function fitsUnknownRateWindow(
  clip: VideoClip,
  playbackRate: number,
  newEndUs: number,
): boolean {
  const oldRate = normalizePlaybackRate(clip.playbackRate);
  if (
    clip.timeRemap !== undefined ||
    oldRate <= 0 ||
    !isValidPlaybackRate(playbackRate) ||
    playbackRate <= 0 ||
    playbackRate === oldRate ||
    !Number.isSafeInteger(newEndUs) ||
    newEndUs <= clip.startUs
  )
    return false;

  // Fixed head and direction make both maps monotone over their played intervals.
  const first = sourceTimeAtVideoClipTime(clip, clip.startUs);
  const last = sourceTimeAtVideoClipTime(clip, clip.startUs + clip.durationUs - 1);
  const resized = { ...clip, playbackRate, durationUs: newEndUs - clip.startUs };
  const finalLast = sourceTimeAtVideoClipTime(resized, newEndUs - 1);
  return (
    Number.isSafeInteger(first) &&
    Number.isSafeInteger(last) &&
    Number.isSafeInteger(finalLast) &&
    first >= 0 &&
    finalLast >= Math.max(0, Math.min(first, last)) &&
    finalLast <= Math.max(first, last)
  );
}

export interface SavedMediaTrimView {
  readonly timeline: SpikeProject;
  readonly assets: TrimMediaAssets;
  readonly visual?: JoyProjectV1 | Pick<JoyProjectV1, 'pluginData' | 'transitions'> | undefined;
}

// A saved split has no command metadata. Prove that the two pieces partition
// exactly one old occurrence on the same track before sharing its allowance.
function splitParent(
  right: VideoClip,
  siblings: readonly Clip[],
  originals: readonly Clip[] | undefined,
): VideoClip | undefined {
  if (!originals || right.timeRemap !== undefined) return;
  const end = right.startUs + right.durationUs;
  const original = originals.find(
    (c) =>
      c.kind === 'video' &&
      c.startUs < right.startUs &&
      c.startUs + c.durationUs === end &&
      c.assetId === right.assetId &&
      c.timeRemap === undefined,
  );
  if (original?.kind !== 'video') return;
  const left = siblings.find((c) => c.id === original.id);
  if (
    left?.kind !== 'video' ||
    left.startUs !== original.startUs ||
    left.startUs + left.durationUs !== right.startUs ||
    left.assetId !== original.assetId ||
    left.timeRemap !== undefined
  )
    return;
  for (const piece of [left, right]) {
    if (
      piece.reversed !== original.reversed ||
      normalizePlaybackRate(piece.playbackRate) !== normalizePlaybackRate(original.playbackRate) ||
      piece.sourceInUs !== sourceTimeAtVideoClipTime(original, piece.startUs)
    )
      return;
  }
  return original;
}

// A child can be reused with different offsets. Only a window containing both
// partners and the cut can supply incoming samples for that occurrence.
function incomingLeads({ timeline, visual }: SavedMediaTrimView) {
  const leads = new Map<VideoClip, number>();
  const transitions = visual?.transitions;
  if (!transitions?.length) return leads;
  const path = new Set<string>();
  const seen = new Set<string>();
  const visit = (id: string, start: number, end: number) => {
    const composition = timeline.compositions[id];
    if (!composition || path.has(id) || start >= end) return;
    // Repeated placements with the same local window contribute identical bounds.
    const windowKey = JSON.stringify([id, start, end]);
    if (seen.has(windowKey)) return;
    seen.add(windowKey);
    path.add(id);
    for (const track of composition.tracks) {
      const clips = new Map(track.clips.map((clip) => [clip.id, clip]));
      for (const transition of transitions) {
        if (transition.trackId !== track.id) continue;
        const left = clips.get(transition.leftClipId);
        const right = clips.get(transition.rightClipId);
        if (
          left?.kind !== 'video' ||
          right?.kind !== 'video' ||
          left.startUs >= end ||
          left.startUs + left.durationUs <= start ||
          right.startUs <= start ||
          right.startUs >= end
        )
          continue;
        const lead = Math.min(transition.durationUs, right.startUs - start);
        leads.set(right, Math.max(lead, leads.get(right) ?? 0));
      }
      for (const clip of track.clips) {
        if (clip.kind !== 'composition') continue;
        const from = Math.max(start, clip.startUs);
        const to = Math.min(end, clip.startUs + clip.durationUs);
        if (from >= to) continue;
        visit(
          clip.compositionId,
          clip.childOffsetUs + (from - clip.startUs),
          clip.childOffsetUs + (to - clip.startUs),
        );
      }
    }
    path.delete(id);
  };
  visit(timeline.rootCompositionId, 0, Number.MAX_SAFE_INTEGER);
  return leads;
}

/** Find edits which worsen a known source overrun in a paired saved document. */
export function findSavedMediaOverrun(
  before: SavedMediaTrimView,
  after: SavedMediaTrimView,
): { readonly compositionId: string; readonly clipId: string } | undefined {
  const beforeLeads = incomingLeads(before);
  const afterLeads =
    before.timeline === after.timeline && before.visual?.transitions === after.visual?.transitions
      ? beforeLeads
      : incomingLeads(after);
  const sampledSpan = (clip: VideoClip, leadUs: number): readonly [number, number] => {
    const first = sourceTimeAtVideoClipTime(clip, clip.startUs);
    const last = sourceTimeAtVideoClipTime(clip, clip.startUs + clip.durationUs - 1);
    // Outgoing samples stay inside this span or hold an endpoint. Only the incoming
    // partner needs extra samples, starting at the first reachable timeline time.
    const lead =
      leadUs > 0 ? sourceTimeAtTransitionLead(clip, Math.min(clip.startUs, leadUs)) : first;
    return [Math.min(first, last, lead), Math.max(first, last, lead)];
  };
  const ranges = (clip: VideoClip, duration: number, leadUs: number): readonly [number, number] => {
    // Both constant-rate and validated remap curves are monotone. A hold can
    // skip its last key entirely, so sample playback rather than key extrema.
    const [min, max] = sampledSpan(clip, leadUs);
    return [Math.max(0, -min), Math.max(0, max - duration + 1)];
  };
  const beforeMasks = before.visual && readVideoMaskSourceMap(before.visual);
  const beforeAuthority =
    before.visual !== undefined && 'schemaVersion' in before.visual
      ? savedTrimSourceAuthority(before.visual, before.timeline)
      : undefined;
  const afterAuthority =
    after.visual !== undefined && 'schemaVersion' in after.visual
      ? savedTrimSourceAuthority(after.visual, after.timeline)
      : undefined;
  const afterMasks =
    after.visual === before.visual
      ? beforeMasks
      : after.visual && readVideoMaskSourceMap(after.visual);
  const maskOwners = new Map<string, { compositionId: string; retained: boolean }>();
  for (const [compositionId, composition] of Object.entries(after.timeline.compositions)) {
    const priorClips = new Map(
      before.timeline.compositions[compositionId]?.tracks.flatMap((track) =>
        track.clips.map((clip) => [clip.id, { clip, trackId: track.id }] as const),
      ) ?? [],
    );
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (clip.kind !== 'video') continue;
        const priorPlacement = priorClips.get(clip.id);
        const prior = priorPlacement?.clip;
        const oldLead = prior?.kind === 'video' ? (beforeLeads.get(prior) ?? 0) : 0;
        const lead = afterLeads.get(clip) ?? 0;
        const maskId = afterMasks?.[clip.id];
        if (typeof maskId === 'string') {
          const mask = after.assets[maskId];
          const oldMask = before.assets[maskId];
          const sameMask =
            prior?.kind === 'video' &&
            beforeMasks?.[clip.id] === maskId &&
            oldMask?.sha256 === mask?.sha256;
          if (sameMask) {
            const previous = before.assets[prior.assetId];
            const replacement = after.assets[clip.assetId];
            const sameOriginal =
              previous?.sha256 && replacement?.sha256
                ? previous.sha256 === replacement.sha256
                : prior.assetId === clip.assetId;
            if (!sameOriginal) return { compositionId, clipId: clip.id };
          }
          // The saved map has no composition key. Preserve existing legacy
          // owners, but never let a new binding silently redirect two leaves.
          const retained =
            sameMask && oldMask?.bytes === mask?.bytes && oldMask?.kind === mask?.kind;
          const firstOwner = maskOwners.get(clip.id);
          if (firstOwner === undefined) {
            maskOwners.set(clip.id, { compositionId, retained });
          } else if (!retained || !firstOwner.retained) {
            return {
              compositionId: retained ? firstOwner.compositionId : compositionId,
              clipId: clip.id,
            };
          }
          const limit = mediaDuration(mask);
          const oldLimit = mediaDuration(oldMask);
          if (mask?.kind !== 'video' || mask.id !== maskId || limit === undefined) {
            // Opening an older project with a missing mask must still allow repairs.
            if (!sameMask || oldLimit !== undefined) return { compositionId, clipId: clip.id };
            const [oldMin, oldMax] = sampledSpan(prior, oldLead);
            const [min, max] = sampledSpan(clip, lead);
            if (min < oldMin || max > oldMax) return { compositionId, clipId: clip.id };
          } else {
            const [low, high] = ranges(
              clip,
              sameMask && oldLimit !== undefined ? Math.min(limit, oldLimit) : limit,
              lead,
            );
            const [oldLow, oldHigh] =
              sameMask && oldLimit !== undefined ? ranges(prior, oldLimit, oldLead) : [0, 0];
            if (low > oldLow || high > oldHigh) return { compositionId, clipId: clip.id };
          }
        }
        const oldAsset = before.assets[clip.assetId];
        const nextAsset = after.assets[clip.assetId];
        if (nextAsset?.kind === 'image') continue;
        const oldDuration = mediaDuration(oldAsset);
        const proposedDuration = mediaDuration(nextAsset);
        if (prior === clip && oldAsset === nextAsset && lead === oldLead) continue;
        const sameSource =
          prior?.kind === 'video' &&
          prior.assetId === clip.assetId &&
          // Removing or restoring an offline record doesn't repoint the clip.
          (oldAsset === undefined ||
            nextAsset === undefined ||
            oldAsset.sha256 === nextAsset.sha256);
        if (
          prior?.kind === 'video' &&
          !sameSource &&
          proposedDuration === undefined &&
          (isTimedMedia(before.assets[prior.assetId]) || isTimedMedia(nextAsset))
        ) {
          return { compositionId, clipId: clip.id };
        }
        if (nextAsset?.kind === 'other') {
          if (prior?.kind === 'video' && priorPlacement !== undefined) {
            const [oldMin, oldMax] = sampledSpan(prior, oldLead);
            const [min, max] = sampledSpan(clip, lead);
            if (
              (clip.durationUs > prior.durationUs || min < oldMin || max > oldMax) &&
              (!sameSource ||
                beforeAuthority?.(
                  { compositionId, trackId: priorPlacement.trackId, clipId: clip.id },
                  prior,
                ) !== 'authored' ||
                afterAuthority?.({ compositionId, trackId: track.id, clipId: clip.id }, clip) !==
                  'authored')
            )
              return { compositionId, clipId: clip.id };
          }
          continue;
        }
        if (sameSource && oldDuration === undefined && isTimedMedia(oldAsset)) {
          // Unknown sources can reuse their existing window, never claim new samples.
          const [oldMin, oldMax] = sampledSpan(prior, oldLead);
          const [min, max] = sampledSpan(clip, lead);
          if (min < oldMin || max > oldMax) return { compositionId, clipId: clip.id };
        }

        // A simultaneous metadata increase cannot authorize additional source
        // samples in the same edit. A decrease has to fit every surviving use.
        const duration =
          oldDuration === undefined
            ? proposedDuration
            : proposedDuration === undefined
              ? oldDuration
              : Math.min(oldDuration, proposedDuration);
        if (duration === undefined) continue;
        const [low, high] = ranges(clip, duration, lead);
        if (low === 0 && high === 0) continue;
        const baseline = sameSource
          ? prior
          : prior === undefined &&
              oldAsset?.sha256 === nextAsset?.sha256 &&
              oldDuration !== undefined
            ? splitParent(
                clip,
                track.clips,
                before.timeline.compositions[compositionId]?.tracks.find((t) => t.id === track.id)
                  ?.clips,
              )
            : undefined;
        const [oldLow, oldHigh] =
          baseline !== undefined && oldDuration !== undefined
            ? ranges(baseline, oldDuration, baseline === prior ? oldLead : 0)
            : [0, 0];
        if (low > oldLow || high > oldHigh) return { compositionId, clipId: clip.id };
      }
    }
  }
  return undefined;
}
