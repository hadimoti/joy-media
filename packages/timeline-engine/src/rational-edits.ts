import {
  applyTransaction,
  clampPairedMediaTrimBoundary,
  fitsUnknownRateWindow,
  hasUnknownTimedMediaDuration,
} from '@joy-media/commands';
import type { SpikeCommand, TransactionResult, TrimSourceAuthority } from '@joy-media/commands';
import { frameIndexAtUs, frameStartUs, rational } from '@joy-media/project-schema';
import type {
  AssetRecordV1,
  Clip,
  Composition,
  SpikeProject,
  VideoClip,
} from '@joy-media/project-schema';

/**
 * EDIT-01-T1: frame-exact ripple, roll, slip and slide on the composition's
 * rational frame grid (`24000/1001`, `30000/1001`, integer rates).
 *
 * Every reducer only emits existing replayable commands (`timeline.trimClipStart`,
 * `timeline.trimClipEnd`, `timeline.moveClip`) in one transaction, so results stay
 * compatible with the OPS-01 command envelope, CAS and undo/redo records. Clip
 * boundaries are recomputed from frame indices instead of adding microsecond
 * deltas, so repeated edits never drift off the grid.
 */

type Track = Composition['tracks'][number];
type Rate = Composition['frameRate'];

export interface RationalEditTarget {
  readonly compositionId: string;
  readonly trackId: string;
}

export type RationalTrimEdge = 'start' | 'end';

interface EditContext {
  readonly target: RationalEditTarget;
  readonly track: Track;
  readonly rate: Rate;
  readonly frame: (index: number) => number;
  readonly frameOf: (timeUs: number) => number;
  readonly linked: ReadonlySet<string>;
}

function editContext(project: SpikeProject, target: RationalEditTarget): EditContext {
  const composition = project.compositions[target.compositionId];
  const track = composition?.tracks.find((item) => item.id === target.trackId);
  if (composition === undefined || track === undefined) {
    throw new RangeError('unknown rational edit target');
  }
  if (track.locked === true) throw new RangeError(`cannot edit locked track "${track.id}"`);
  const rate = rational(composition.frameRate.num, composition.frameRate.den);
  const frame = (index: number): number => {
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new RangeError(`frame ${index} is outside the timeline`);
    }
    return frameStartUs(index, rate);
  };
  const frameOf = (timeUs: number): number => {
    const index = frameIndexAtUs(timeUs, rate);
    if (frameStartUs(index, rate) !== timeUs) {
      throw new RangeError(`time ${timeUs} is off the ${rate.num}/${rate.den} frame grid`);
    }
    return index;
  };
  const linked = new Set(
    (project.linkGroups ?? [])
      .filter((group) => group.compositionId === target.compositionId)
      .flatMap((group) => group.clipIds),
  );
  return { target, track, rate, frame, frameOf, linked };
}

function clipOnTrack(context: EditContext, clipId: string): Clip {
  const matches = context.track.clips.filter((clip) => clip.id === clipId);
  if (matches.length !== 1) throw new RangeError(`unknown clip "${clipId}"`);
  return matches[0]!;
}

/** Linked A/V members keep sync only when moved together through `timeline.moveLinkedGroup`. */
function assertTimingEditable(context: EditContext, clips: readonly Clip[]): void {
  for (const clip of clips) {
    if (context.linked.has(clip.id)) {
      throw new RangeError(
        `clip "${clip.id}" is in a linked A/V group; move the whole group to keep sync`,
      );
    }
    context.frameOf(clip.startUs);
    context.frameOf(clip.startUs + clip.durationUs);
  }
}

/** Head and source edits are exact only for forward, normal-speed video or nested clips. */
function assertSourceEditable(clip: Clip): void {
  if (
    clip.kind === 'video' &&
    ((clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
      clip.reversed === true ||
      clip.timeRemap !== undefined)
  ) {
    throw new RangeError(
      `clip "${clip.id}" needs forward normal-speed video for a frame-exact source edit`,
    );
  }
}

function sortedByStart(clips: readonly Clip[]): Clip[] {
  return [...clips].sort((left, right) => left.startUs - right.startUs);
}

/**
 * Commands that take `clip` from [start, end) to [newStart, newEnd) and advance its
 * source by `headShiftUs`. The union of the old and new ranges must already be free of
 * other clips; intermediate states never leave that union.
 */
function reframeCommands(
  target: RationalEditTarget,
  clip: Clip,
  newStartUs: number,
  newEndUs: number,
  headShiftUs: number,
): SpikeCommand[] {
  const base = { compositionId: target.compositionId, trackId: target.trackId, clipId: clip.id };
  const trimStart = (newStart: number): SpikeCommand => ({
    type: 'timeline.trimClipStart',
    payload: { ...base, newStartUs: newStart },
  });
  const trimEnd = (newEnd: number): SpikeCommand => ({
    type: 'timeline.trimClipEnd',
    payload: { ...base, newEndUs: newEnd },
  });
  const move = (newStart: number): SpikeCommand => ({
    type: 'timeline.moveClip',
    payload: { ...base, newStartUs: newStart },
  });
  if (newEndUs <= newStartUs) throw new RangeError(`clip "${clip.id}" would have no frames left`);
  const commands: SpikeCommand[] = [];
  const highUs = Math.max(clip.startUs + clip.durationUs, newEndUs);
  let startUs = clip.startUs;
  let endUs = clip.startUs + clip.durationUs;
  const shrinkTo = (limitUs: number, placeAtUs: number): void => {
    if (placeAtUs + (endUs - startUs) <= limitUs) return;
    const shrunkEnd = startUs + (limitUs - placeAtUs);
    if (shrunkEnd <= startUs) throw new RangeError(`clip "${clip.id}" is too short for this edit`);
    commands.push(trimEnd(shrunkEnd));
    endUs = shrunkEnd;
  };
  if (headShiftUs >= 0) {
    if (headShiftUs > 0) {
      if (startUs + headShiftUs >= endUs) {
        throw new RangeError(`clip "${clip.id}" is too short for this edit`);
      }
      commands.push(trimStart(startUs + headShiftUs));
      startUs += headShiftUs;
    }
    shrinkTo(highUs, newStartUs);
    if (startUs !== newStartUs) {
      commands.push(move(newStartUs));
      endUs = newStartUs + (endUs - startUs);
      startUs = newStartUs;
    }
  } else {
    const parkUs = newStartUs - headShiftUs;
    shrinkTo(highUs, parkUs);
    if (startUs !== parkUs) {
      commands.push(move(parkUs));
      endUs = parkUs + (endUs - startUs);
      startUs = parkUs;
    }
    commands.push(trimStart(newStartUs));
    startUs = newStartUs;
  }
  if (endUs !== newEndUs) commands.push(trimEnd(newEndUs));
  return commands;
}

/** Shift whole clips by a frame count, recomputing both boundaries on the grid. */
function shiftByFrames(
  context: EditContext,
  clips: readonly Clip[],
  deltaFrames: number,
): SpikeCommand[] {
  const ordered = sortedByStart(clips);
  if (deltaFrames > 0) ordered.reverse();
  return ordered.flatMap((clip) =>
    reframeCommands(
      context.target,
      clip,
      context.frame(context.frameOf(clip.startUs) + deltaFrames),
      context.frame(context.frameOf(clip.startUs + clip.durationUs) + deltaFrames),
      0,
    ),
  );
}

type FramePhaseBound = {
  readonly kind: 'shift' | 'ripple-head';
  readonly startFrame: number;
  readonly endFrame: number;
};

function bigModulo(value: bigint, modulus: bigint): bigint {
  const residue = value % modulus;
  return residue < 0n ? residue + modulus : residue;
}

function phaseFloorSum(count: bigint, period: bigint, step: bigint, offset: bigint): bigint {
  let sum = 0n;
  for (;;) {
    sum += ((count * (count - 1n)) / 2n) * (step / period) + count * (offset / period);
    step %= period;
    offset %= period;
    const top = count * step + offset;
    if (top < period) return sum;
    count = top / period;
    offset = top % period;
    [period, step] = [step, period];
  }
}

function nearestPhaseShift(
  rate: Rate,
  requestedDelta: number,
  bounds: readonly FramePhaseBound[],
): number | undefined {
  if (!requestedDelta) return undefined;
  if (bounds.length === 0) return requestedDelta;
  const period = BigInt(rate.num);
  const step = BigInt(rate.den) * 1_000_000n;
  let allowed: Array<readonly [bigint, bigint]> = [[0n, period]];
  for (const bound of bounds) {
    const start = BigInt(bound.startFrame);
    const end = BigInt(bound.endFrame);
    let first: bigint;
    let width: bigint;
    if (bound.kind === 'shift') {
      first = bigModulo(1n - start * step, period);
      width = period - bigModulo((end - start) * step, period);
    } else {
      const remainder = bigModulo((start + end) * step, period);
      first = bigModulo(remainder - end * step, period);
      width = remainder === 0n ? 1n : period - remainder + 1n;
    }
    const last = first + width;
    const parts: Array<readonly [bigint, bigint]> =
      last <= period
        ? [[first, last]]
        : [
            [first, period],
            [0n, last - period],
          ];
    allowed = allowed.flatMap(([low, high]) =>
      parts.flatMap(([left, right]) => {
        const from = low > left ? low : left;
        const to = high < right ? high : right;
        return from < to ? [[from, to] as const] : [];
      }),
    );
    if (allowed.length === 0) return undefined;
  }
  const direction = Math.sign(requestedDelta);
  const stride = bigModulo(BigInt(direction) * step, period);
  const countBefore = (count: bigint) =>
    allowed.reduce(
      (sum, [from, to]) =>
        sum +
        phaseFloorSum(count, period, stride, period - from) -
        phaseFloorSum(count, period, stride, period - to),
      0n,
    );
  let low = 1n;
  let high = BigInt(Math.abs(requestedDelta));
  const rank = countBefore(high + 1n);
  if (rank === countBefore(low)) return undefined;
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if (countBefore(middle) < rank) low = middle;
    else high = middle - 1n;
  }
  return Number(low) * direction;
}

function measuredMediaDuration(
  clip: Clip,
  assets: Readonly<Record<string, AssetRecordV1>> | undefined,
): number | undefined {
  if (
    assets === undefined ||
    clip.kind !== 'video' ||
    clip.timeRemap !== undefined ||
    clip.reversed === true ||
    (clip.playbackRate !== undefined && clip.playbackRate !== 1)
  ) {
    return undefined;
  }
  const asset = assets[clip.assetId];
  if (
    asset === undefined ||
    asset.id !== clip.assetId ||
    asset.originalIdentity !== undefined ||
    (asset.kind !== 'video' && asset.kind !== 'audio')
  ) {
    return undefined;
  }
  const durationUs = asset.descriptor?.durationUs;
  return durationUs !== undefined && Number.isSafeInteger(durationUs) && durationUs > 0
    ? durationUs
    : undefined;
}

function collectShiftPhaseBounds(
  context: EditContext,
  clips: readonly Clip[],
  deltaFrames: number,
  assets: Readonly<Record<string, AssetRecordV1>> | undefined,
): FramePhaseBound[] {
  if (assets === undefined || deltaFrames === 0) return [];
  const bounds: FramePhaseBound[] = [];
  for (const item of clips) {
    const mediaUs = measuredMediaDuration(item, assets);
    if (mediaUs === undefined || item.kind !== 'video') continue;
    const startFrame = context.frameOf(item.startUs);
    const endFrame = context.frameOf(item.startUs + item.durationUs);
    if (startFrame + deltaFrames < 0) continue;
    const shiftedDurationUs =
      context.frame(endFrame + deltaFrames) - context.frame(startFrame + deltaFrames);
    if (
      shiftedDurationUs === item.durationUs + 1 &&
      item.sourceInUs + shiftedDurationUs > mediaUs
    ) {
      bounds.push({ kind: 'shift', startFrame, endFrame });
    }
  }
  return bounds;
}

function commit(
  project: SpikeProject,
  label: string,
  commands: readonly SpikeCommand[],
  assets?: Readonly<Record<string, AssetRecordV1>>,
  authority?: TrimSourceAuthority,
): TransactionResult {
  if (commands.length === 0) throw new RangeError(`${label} would not change the timeline`);
  return applyTransaction(project, { label, commands }, assets, authority);
}

/**
 * Ripple trim one edge to `frameIndex`. An end trim moves the edit point; a start
 * trim removes or restores head frames while the clip keeps its timeline start.
 * Later clips on the same track move by the same frame count.
 */
export function applyRippleTrim(
  project: SpikeProject,
  target: RationalEditTarget,
  clipId: string,
  edge: RationalTrimEdge,
  frameIndex: number,
  assets?: Readonly<Record<string, AssetRecordV1>>,
  authority?: TrimSourceAuthority,
): TransactionResult {
  const context = editContext(project, target);
  const clip = clipOnTrack(context, clipId);
  const endUs = clip.startUs + clip.durationUs;
  const later = context.track.clips.filter((item) => item.id !== clip.id && item.startUs >= endUs);
  assertTimingEditable(context, [clip, ...later]);
  const startFrame = context.frameOf(clip.startUs);
  const endFrame = context.frameOf(endUs);
  if (edge === 'end') {
    if (frameIndex <= startFrame) throw new RangeError('ripple trim must leave at least one frame');
    let delta = frameIndex - endFrame;
    const phaseBounds = collectShiftPhaseBounds(context, later, delta, assets);
    if (phaseBounds.length > 0) {
      const resolved = nearestPhaseShift(context.rate, delta, phaseBounds);
      if (resolved !== undefined && endFrame + resolved > startFrame) {
        delta = resolved;
      }
    }
    const targetEndFrame = endFrame + delta;
    const own = reframeCommands(target, clip, clip.startUs, context.frame(targetEndFrame), 0);
    const downstream = shiftByFrames(context, later, delta);
    return commit(
      project,
      'Ripple trim',
      delta < 0 ? [...own, ...downstream] : [...downstream, ...own],
      assets,
      authority,
    );
  }
  assertSourceEditable(clip);
  if (frameIndex >= endFrame) throw new RangeError('ripple trim must leave at least one frame');
  let delta = startFrame - frameIndex;
  const phaseBounds = collectShiftPhaseBounds(context, later, delta, assets);
  const headMediaUs = measuredMediaDuration(clip, assets);
  if (
    headMediaUs !== undefined &&
    clip.kind === 'video' &&
    delta !== 0 &&
    endFrame + delta > startFrame
  ) {
    const headSourceInUs = clip.sourceInUs + (context.frame(frameIndex) - clip.startUs);
    const headDurationUs = context.frame(endFrame + delta) - clip.startUs;
    if (
      headSourceInUs >= 0 &&
      headSourceInUs + headDurationUs === clip.sourceInUs + clip.durationUs + 1 &&
      headSourceInUs + headDurationUs > headMediaUs
    ) {
      phaseBounds.push({ kind: 'ripple-head', startFrame, endFrame });
    }
  }
  if (phaseBounds.length > 0) {
    const resolved = nearestPhaseShift(context.rate, delta, phaseBounds);
    if (resolved !== undefined && startFrame - resolved < endFrame) {
      delta = resolved;
    }
  }
  const targetStartFrame = startFrame - delta;
  const own = reframeCommands(
    target,
    clip,
    clip.startUs,
    context.frame(endFrame + delta),
    context.frame(targetStartFrame) - clip.startUs,
  );
  const downstream = shiftByFrames(context, later, delta);
  return commit(
    project,
    'Ripple trim',
    delta < 0 ? [...own, ...downstream] : [...downstream, ...own],
    assets,
    authority,
  );
}

/** Move the cut between two adjacent clips to `frameIndex`; total duration is unchanged. */
export function applyRollEdit(
  project: SpikeProject,
  target: RationalEditTarget,
  leftClipId: string,
  rightClipId: string,
  frameIndex: number,
  assets?: Readonly<Record<string, AssetRecordV1>>,
  authority?: TrimSourceAuthority,
): TransactionResult {
  const context = editContext(project, target);
  const left = clipOnTrack(context, leftClipId);
  const right = clipOnTrack(context, rightClipId);
  if (left.startUs + left.durationUs !== right.startUs) {
    throw new RangeError('roll requires two adjacent clips');
  }
  assertTimingEditable(context, [left, right]);
  assertSourceEditable(right);
  const cutUs = context.frame(frameIndex);
  const rightEndUs = right.startUs + right.durationUs;
  if (cutUs <= left.startUs || cutUs >= rightEndUs) {
    throw new RangeError('roll must leave at least one frame on each side');
  }
  const leftCommands = reframeCommands(target, left, left.startUs, cutUs, 0);
  const rightCommands = reframeCommands(target, right, cutUs, rightEndUs, cutUs - right.startUs);
  return commit(
    project,
    'Roll edit',
    cutUs > right.startUs
      ? [...rightCommands, ...leftCommands]
      : [...leftCommands, ...rightCommands],
    assets,
    authority,
  );
}

/** Change which source frames a clip shows without moving it on the timeline. */
export function applySlipEdit(
  project: SpikeProject,
  target: RationalEditTarget,
  clipId: string,
  deltaFrames: number,
  assets?: Readonly<Record<string, AssetRecordV1>>,
  authority?: TrimSourceAuthority,
): TransactionResult {
  const context = editContext(project, target);
  const clip = clipOnTrack(context, clipId);
  assertTimingEditable(context, [clip]);
  assertSourceEditable(clip);
  if (!Number.isSafeInteger(deltaFrames)) throw new RangeError('slip needs a whole frame count');
  const sourceUs = clip.kind === 'video' ? clip.sourceInUs : clip.childOffsetUs;
  const sourceFrame = frameIndexAtUs(sourceUs, context.rate);
  const headShiftUs = context.frame(sourceFrame + deltaFrames) - context.frame(sourceFrame);
  const endUs = clip.startUs + clip.durationUs;
  if (Math.abs(headShiftUs) >= clip.durationUs) {
    // Neither edge can be trimmed by a whole clip length as an intermediate step.
    const asset = clip.kind === 'video' ? assets?.[clip.assetId] : undefined;
    const durationUs = asset?.descriptor?.durationUs;
    const source =
      (asset?.kind === 'video' || asset?.kind === 'audio') && durationUs !== undefined
        ? {
            kind: asset.kind,
            durationUs,
            ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
            ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
          }
        : undefined;
    return applyTransaction(
      project,
      {
        label: 'Slip edit',
        commands: [
          {
            type: 'timeline.slipClip',
            payload: {
              ...target,
              clipId,
              before: clip,
              newSourceInUs: sourceUs + headShiftUs,
              ...(source === undefined ? {} : { source }),
            },
          },
        ],
      },
      assets,
      authority,
    );
  }
  return commit(
    project,
    'Slip edit',
    headShiftUs === 0 ? [] : reframeCommands(target, clip, clip.startUs, endUs, headShiftUs),
    assets,
    authority,
  );
}

/** Move a clip between its adjacent neighbours; the neighbours absorb the change. */
export function applySlideEdit(
  project: SpikeProject,
  target: RationalEditTarget,
  clipId: string,
  deltaFrames: number,
  assets?: Readonly<Record<string, AssetRecordV1>>,
  authority?: TrimSourceAuthority,
): TransactionResult {
  const context = editContext(project, target);
  const clip = clipOnTrack(context, clipId);
  const endUs = clip.startUs + clip.durationUs;
  const left = context.track.clips.find((item) => item.startUs + item.durationUs === clip.startUs);
  const right = context.track.clips.find((item) => item.startUs === endUs);
  if (left === undefined || right === undefined) {
    throw new RangeError('slide requires adjacent clips on both sides');
  }
  assertTimingEditable(context, [left, clip, right]);
  assertSourceEditable(right);
  if (!Number.isSafeInteger(deltaFrames) || deltaFrames === 0) {
    throw new RangeError('slide needs a nonzero whole frame count');
  }
  let resolvedDelta = deltaFrames;
  const slideBounds = collectShiftPhaseBounds(context, [clip], resolvedDelta, assets);
  if (slideBounds.length > 0) {
    const backedOff = nearestPhaseShift(context.rate, resolvedDelta, slideBounds);
    if (backedOff !== undefined) resolvedDelta = backedOff;
  }
  const newStartUs = context.frame(context.frameOf(clip.startUs) + resolvedDelta);
  const newEndUs = context.frame(context.frameOf(endUs) + resolvedDelta);
  const rightEndUs = right.startUs + right.durationUs;
  if (newStartUs <= left.startUs || newEndUs >= rightEndUs) {
    throw new RangeError('slide must leave at least one frame in each neighbour');
  }
  const leftCommands = reframeCommands(target, left, left.startUs, newStartUs, 0);
  const ownCommands = reframeCommands(target, clip, newStartUs, newEndUs, 0);
  const rightCommands = reframeCommands(target, right, newEndUs, rightEndUs, newEndUs - endUs);
  return commit(
    project,
    'Slide edit',
    resolvedDelta > 0
      ? [...rightCommands, ...ownCommands, ...leftCommands]
      : [...leftCommands, ...ownCommands, ...rightCommands],
    assets,
    authority,
  );
}

// ---------- EDIT-01-T2: speed, freeze and multicam on the rational grid ----------

function clipCommandBase(target: RationalEditTarget, clipId: string) {
  return { compositionId: target.compositionId, trackId: target.trackId, clipId };
}

function assertFreshClipIds(context: EditContext, ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length) throw new RangeError('new clip ids must be distinct');
  for (const id of ids) {
    if (context.track.clips.some((clip) => clip.id === id)) {
      throw new RangeError(`clip id "${id}" already exists on track "${context.track.id}"`);
    }
  }
}

function retimableVideo(clip: Clip): VideoClip {
  if (clip.kind !== 'video' || clip.timeRemap !== undefined || clip.playbackRate === 0) {
    throw new RangeError(
      `clip "${clip.id}" needs a video clip without a time remap or freeze for this edit`,
    );
  }
  return clip;
}

/**
 * Change a clip's playback speed while keeping its source window. The rescaled end
 * is floored onto the frame grid, so the clip never grows into a neighbour and
 * stays frame-exact at `24000/1001`, `30000/1001` and integer rates.
 */
export function applyRationalClipRate(
  project: SpikeProject,
  target: RationalEditTarget,
  clipId: string,
  playbackRate: number,
  assets?: Readonly<Record<string, AssetRecordV1>>,
  authority?: TrimSourceAuthority,
): TransactionResult {
  const context = editContext(project, target);
  const clip = retimableVideo(clipOnTrack(context, clipId));
  assertTimingEditable(context, [clip]);
  const base = clipCommandBase(target, clip.id);
  const oldRate = clip.playbackRate ?? 1;
  if (!(playbackRate > 0) || playbackRate === oldRate) {
    throw new RangeError('Change speed needs a new positive playback rate');
  }
  // Same source-window rule as `timeline.setClipRate`, but the rate command keeps the
  // duration and an explicit end trim sets it. Both inverses are exact, so Undo
  // restores the original microseconds instead of re-deriving them from the rate.
  const rescaledUs = Math.max(1, Math.floor(clip.durationUs * (oldRate / playbackRate) + 1e-6));
  const startFrame = context.frameOf(clip.startUs);
  let endFrame = frameIndexAtUs(clip.startUs + rescaledUs, context.rate);
  const asset = assets?.[clip.assetId];
  if (assets && !asset && playbackRate < oldRate)
    throw new RangeError('Cannot extend a clip with no source record');
  if (asset && asset.id !== clip.assetId) throw new RangeError('Mismatched rate source');
  if (hasUnknownTimedMediaDuration(asset)) {
    // At half speed the final rounded sample can be the exclusive old end.
    // Find the last safe whole frame without inventing a source duration.
    let low = startFrame;
    let high = endFrame;
    while (low < high) {
      const mid = low + Math.ceil((high - low) / 2);
      if (fitsUnknownRateWindow(clip, playbackRate, context.frame(mid))) low = mid;
      else high = mid - 1;
    }
    endFrame = low;
  } else if (asset !== undefined && endFrame > startFrame) {
    const candidateClip = { ...clip, playbackRate };
    const sourceAuth = authority?.(base, clip);
    const fitsKnownWindow = (frameIdx: number): boolean => {
      const reqEnd = context.frame(frameIdx);
      return (
        clampPairedMediaTrimBoundary(
          candidateClip,
          asset,
          'end',
          reqEnd,
          sourceAuth === 'authored',
          sourceAuth === 'unverified',
        ) === reqEnd
      );
    };
    if (!fitsKnownWindow(endFrame)) {
      let low = startFrame;
      let high = endFrame;
      while (low < high) {
        const mid = low + Math.ceil((high - low) / 2);
        if (fitsKnownWindow(mid)) low = mid;
        else high = mid - 1;
      }
      endFrame = low;
    }
  }
  if (endFrame <= startFrame) {
    throw new RangeError('speed change must leave at least one frame');
  }
  const snappedEndUs = context.frame(endFrame);
  const commands: SpikeCommand[] = [
    {
      type: 'timeline.setClipRate',
      payload: { ...base, playbackRate, preserveSourceRange: false },
    },
  ];
  if (snappedEndUs !== clip.startUs + clip.durationUs) {
    commands.push({ type: 'timeline.trimClipEnd', payload: { ...base, newEndUs: snappedEndUs } });
  }
  return commit(project, 'Change speed', commands, assets, authority);
}

export interface RationalFreezeIds {
  readonly freezeClipId: string;
  readonly rightClipId: string;
}

/**
 * Insert a held frame of `holdFrames` frames at `frameIndex`, rippling the rest of the
 * clip and later clips by whole frames (not by a microsecond delta), so every
 * boundary after the hold stays on the rational grid.
 */
export function applyRationalFreezeFrame(
  project: SpikeProject,
  target: RationalEditTarget,
  clipId: string,
  frameIndex: number,
  holdFrames: number,
  ids: RationalFreezeIds,
  assets?: Readonly<Record<string, AssetRecordV1>>,
  authority?: TrimSourceAuthority,
): TransactionResult {
  const context = editContext(project, target);
  const clip = retimableVideo(clipOnTrack(context, clipId));
  const endUs = clip.startUs + clip.durationUs;
  const later = context.track.clips.filter((item) => item.id !== clip.id && item.startUs >= endUs);
  assertTimingEditable(context, [clip, ...later]);
  assertFreshClipIds(context, [ids.freezeClipId, ids.rightClipId]);
  if (!Number.isSafeInteger(holdFrames) || holdFrames < 1) {
    throw new RangeError('freeze needs a positive whole frame count');
  }
  const startFrame = context.frameOf(clip.startUs);
  const endFrame = context.frameOf(endUs);
  if (!(frameIndex > startFrame && frameIndex < endFrame)) {
    throw new RangeError('freeze frame must be strictly inside the clip');
  }
  const atUs = context.frame(frameIndex);
  const direction = clip.reversed === true ? -1 : 1;
  const sourceAtCutUs =
    clip.sourceInUs + Math.round((atUs - clip.startUs) * (clip.playbackRate ?? 1)) * direction;
  const rightHalf: Clip = {
    ...clip,
    id: ids.rightClipId,
    startUs: atUs,
    durationUs: endUs - atUs,
    sourceInUs: sourceAtCutUs,
  };
  let effectiveHoldFrames = holdFrames;
  const shiftedClips = [rightHalf, ...later];
  const phaseBounds = collectShiftPhaseBounds(context, shiftedClips, effectiveHoldFrames, assets);
  if (phaseBounds.length > 0) {
    const resolved = nearestPhaseShift(context.rate, effectiveHoldFrames, phaseBounds);
    if (resolved !== undefined && resolved >= 1) {
      effectiveHoldFrames = resolved;
    } else {
      // At NTSC fractional rates (period 3 frames), advancing by 1-3 frames clears a +1us phase overrun.
      for (let extra = 1; extra <= 3; extra += 1) {
        const candidate = holdFrames + extra;
        if (collectShiftPhaseBounds(context, shiftedClips, candidate, assets).length === 0) {
          effectiveHoldFrames = candidate;
          break;
        }
      }
    }
  }
  const holdEndUs = context.frame(frameIndex + effectiveHoldFrames);
  const freeze: VideoClip = {
    kind: 'video',
    id: ids.freezeClipId,
    assetId: clip.assetId,
    startUs: atUs,
    durationUs: holdEndUs - atUs,
    sourceInUs: sourceAtCutUs,
    playbackRate: 0,
  };
  return commit(
    project,
    'Freeze frame',
    [
      ...shiftByFrames(context, later, effectiveHoldFrames),
      {
        type: 'timeline.splitClip',
        payload: { ...clipCommandBase(target, clip.id), atUs, newClipId: ids.rightClipId },
      },
      ...reframeCommands(
        target,
        rightHalf,
        holdEndUs,
        context.frame(endFrame + effectiveHoldFrames),
        0,
      ),
      {
        type: 'timeline.insertClip',
        payload: {
          compositionId: target.compositionId,
          trackId: target.trackId,
          clip: freeze,
          requireUnlocked: true,
        },
      },
    ],
    assets,
    authority,
  );
}

/**
 * A multicam group: synchronized angle compositions that share one frame rate and
 * duration. Angle `n` at child time `t` shows the same instant as every other angle.
 * The group is runtime selection state; the project stores ordinary compound clips.
 */
export interface MulticamGroup {
  readonly id: string;
  readonly angleCompositionIds: readonly string[];
}

export function validateMulticamGroup(project: SpikeProject, group: MulticamGroup): string[] {
  const issues: string[] = [];
  const ids = group.angleCompositionIds;
  if (ids.length < 2) issues.push(`multicam group "${group.id}" needs at least two angles`);
  if (new Set(ids).size !== ids.length)
    issues.push(`multicam group "${group.id}" repeats an angle`);
  const first = project.compositions[ids[0] ?? ''];
  for (const id of ids) {
    const angle = project.compositions[id];
    if (angle === undefined) {
      issues.push(`multicam angle "${id}" is not a composition`);
      continue;
    }
    if (id === project.rootCompositionId)
      issues.push(`multicam angle "${id}" is the root timeline`);
    if (first === undefined) continue;
    if (angle.frameRate.num * first.frameRate.den !== first.frameRate.num * angle.frameRate.den) {
      issues.push(`multicam angle "${id}" has a different frame rate`);
    }
    if (angle.durationUs !== first.durationUs) {
      issues.push(`multicam angle "${id}" has a different duration`);
    }
  }
  return issues;
}

/** The multicam angle visible on a track at a parent time, with its synchronized child time. */
export function multicamAngleAt(
  project: SpikeProject,
  target: RationalEditTarget,
  group: MulticamGroup,
  timeUs: number,
):
  | { readonly clipId: string; readonly angleCompositionId: string; readonly childTimeUs: number }
  | undefined {
  const track = project.compositions[target.compositionId]?.tracks.find(
    (item) => item.id === target.trackId,
  );
  const clip = track?.clips.find(
    (item) =>
      item.kind === 'composition' &&
      group.angleCompositionIds.includes(item.compositionId) &&
      timeUs >= item.startUs &&
      timeUs < item.startUs + item.durationUs,
  );
  if (clip === undefined || clip.kind !== 'composition') return undefined;
  return {
    clipId: clip.id,
    angleCompositionId: clip.compositionId,
    childTimeUs: clip.childOffsetUs + (timeUs - clip.startUs),
  };
}

/**
 * Cut to another angle at `frameIndex`. The clip is split on the parent grid and the
 * tail is re-pointed at the new angle with the same child offset, so picture stays
 * in sync. Uses only `splitClip`, `removeClip` and `insertClip` (one undo step).
 */
export function applyMulticamAngleSwitch(
  project: SpikeProject,
  target: RationalEditTarget,
  group: MulticamGroup,
  clipId: string,
  frameIndex: number,
  angleCompositionId: string,
  newClipId: string,
): TransactionResult {
  const context = editContext(project, target);
  const issues = validateMulticamGroup(project, group);
  if (issues.length > 0) throw new RangeError(issues.join('; '));
  const clip = clipOnTrack(context, clipId);
  if (clip.kind !== 'composition' || !group.angleCompositionIds.includes(clip.compositionId)) {
    throw new RangeError(`clip "${clip.id}" is not a multicam angle of "${group.id}"`);
  }
  if (!group.angleCompositionIds.includes(angleCompositionId)) {
    throw new RangeError(`"${angleCompositionId}" is not an angle of multicam group "${group.id}"`);
  }
  if (angleCompositionId === clip.compositionId) {
    throw new RangeError(`clip "${clip.id}" already shows angle "${angleCompositionId}"`);
  }
  assertTimingEditable(context, [clip]);
  const atUs = context.frame(frameIndex);
  const endUs = clip.startUs + clip.durationUs;
  if (atUs < clip.startUs || atUs >= endUs)
    throw new RangeError('angle cut must be inside the clip');
  const trackTarget = { compositionId: target.compositionId, trackId: target.trackId };
  const commands: SpikeCommand[] = [];
  let tail: Clip = clip;
  if (atUs > clip.startUs) {
    assertFreshClipIds(context, [newClipId]);
    const split: SpikeCommand = {
      type: 'timeline.splitClip',
      payload: { ...clipCommandBase(target, clip.id), atUs, newClipId },
    };
    const probed = applyTransaction(project, { label: 'Switch multicam angle', commands: [split] });
    tail = probed.project.compositions[target.compositionId]!.tracks.find(
      (track) => track.id === target.trackId,
    )!.clips.find((item) => item.id === newClipId)!;
    commands.push(split);
  }
  if (tail.kind !== 'composition') throw new RangeError('multicam tail must stay a compound clip');
  commands.push(
    {
      type: 'timeline.removeClip',
      payload: { ...trackTarget, clipId: tail.id, expectedClip: tail },
    },
    {
      type: 'timeline.insertClip',
      payload: {
        ...trackTarget,
        clip: { ...tail, compositionId: angleCompositionId },
        requireUnlocked: true,
      },
    },
  );
  return commit(project, 'Switch multicam angle', commands);
}
