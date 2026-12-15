import type { CommandTransaction } from '@joy-media/commands';
import { duplicateClipCommand } from '@joy-media/timeline-engine';
import type { Clip, Composition } from '@joy-media/project-schema';

export const TIMELINE_KEYBOARD_NUDGE_US = 100_000;

/** Pointer movement activation for clip drags; both axes count. */
export function hasExceededDragThreshold(deltaX: number, deltaY: number, thresholdPx = 4): boolean {
  return Math.hypot(deltaX, deltaY) >= thresholdPx;
}

export function keyboardTrimTimeUs(input: {
  readonly clip: Clip;
  readonly edge: 'start' | 'end';
  readonly key: string;
  readonly shiftKey?: boolean;
  readonly timelineDurationUs: number;
  /** Use zero when the caller resolves the minimum on the composition frame grid. */
  readonly minimumDurationUs?: number;
}): number | undefined {
  if (input.key !== 'ArrowLeft' && input.key !== 'ArrowRight') return undefined;
  const direction = input.key === 'ArrowLeft' ? -1 : 1;
  const delta = TIMELINE_KEYBOARD_NUDGE_US * (input.shiftKey ? 10 : 1) * direction;
  const clipEndUs = input.clip.startUs + input.clip.durationUs;
  const minimumUs = Math.min(
    input.clip.durationUs,
    input.minimumDurationUs ?? TIMELINE_KEYBOARD_NUDGE_US,
  );

  if (input.edge === 'start') {
    return Math.min(clipEndUs - minimumUs, Math.max(0, input.clip.startUs + delta));
  }

  return Math.min(
    Math.max(input.timelineDurationUs, clipEndUs),
    Math.max(input.clip.startUs + minimumUs, clipEndUs + delta),
  );
}

/**
 * Where a clip of this length lands on a track when it is dropped at `desiredStartUs` and that spot is taken: the free
 * start nearest to the drop, which is the start of the track, the end of a clip, or just before a clip. A free drop
 * stays where it is. `ignoreClipId` is the clip being moved, when it is already on this track.
 */
export function nearestFreeStartUs(input: {
  readonly clips: readonly Clip[];
  readonly durationUs: number;
  readonly desiredStartUs: number;
  readonly ignoreClipId?: string;
}): number {
  const others = input.clips.filter((candidate) => candidate.id !== input.ignoreClipId);
  const desired = Math.max(0, Math.round(input.desiredStartUs));
  const fits = (startUs: number): boolean =>
    startUs >= 0 &&
    others.every(
      (candidate) =>
        startUs + input.durationUs <= candidate.startUs ||
        startUs >= candidate.startUs + candidate.durationUs,
    );
  if (fits(desired)) return desired;
  const candidates = [
    0,
    ...others.flatMap((candidate) => [
      candidate.startUs + candidate.durationUs,
      candidate.startUs - input.durationUs,
    ]),
  ].filter(fits);
  let best = candidates[0] ?? desired;
  for (const candidate of candidates) {
    if (Math.abs(candidate - desired) < Math.abs(best - desired)) best = candidate;
  }
  return best;
}

export interface ClipLanding {
  readonly clipId: string;
  readonly sourceTrackId: string;
  readonly targetTrackId: string;
  readonly startUs: number;
  readonly durationUs: number;
}

/**
 * Where a moved clip, or a moved group of clips, lands. The group keeps its shape and moves as one: the shift
 * nearest to the drop that leaves every clip on a free spot of its target track (the clips being moved never count
 * as obstacles). A free drop stays where it is. The clip being dragged (`anchorClipId`) decides the wanted shift.
 * Never `undefined` for a valid drop: past the last clip of every target track there is always room.
 */
export function planClipLandings(input: {
  readonly members: readonly {
    readonly clip: Clip;
    readonly sourceTrackId: string;
    readonly targetTrackId: string;
  }[];
  readonly tracks: readonly { readonly id: string; readonly clips: readonly Clip[] }[];
  readonly anchorClipId: string;
  readonly desiredStartUs: number;
}): readonly ClipLanding[] | undefined {
  const anchor = input.members.find((member) => member.clip.id === input.anchorClipId);
  if (anchor === undefined) return undefined;
  const movingIds = new Set(input.members.map((member) => member.clip.id));
  const lanes = input.members.map((member) => ({
    member,
    others: (input.tracks.find((track) => track.id === member.targetTrackId)?.clips ?? []).filter(
      (candidate) => !movingIds.has(candidate.id),
    ),
  }));
  const wantedDelta = Math.round(input.desiredStartUs) - anchor.clip.startUs;
  const fits = (delta: number): boolean =>
    lanes.every(({ member, others }) => {
      const start = member.clip.startUs + delta;
      return (
        start >= 0 &&
        others.every(
          (other) =>
            start + member.clip.durationUs <= other.startUs ||
            start >= other.startUs + other.durationUs,
        )
      );
    });
  let farthestEndUs = 0;
  let earliestStartUs = Number.POSITIVE_INFINITY;
  const candidates = [wantedDelta];
  for (const { member, others } of lanes) {
    earliestStartUs = Math.min(earliestStartUs, member.clip.startUs);
    candidates.push(-member.clip.startUs);
    for (const other of others) {
      const otherEndUs = other.startUs + other.durationUs;
      farthestEndUs = Math.max(farthestEndUs, otherEndUs);
      candidates.push(otherEndUs - member.clip.startUs);
      candidates.push(other.startUs - member.clip.durationUs - member.clip.startUs);
    }
  }
  candidates.push(farthestEndUs - earliestStartUs);
  let best: number | undefined;
  for (const candidate of candidates) {
    if (!fits(candidate)) continue;
    if (best === undefined || Math.abs(candidate - wantedDelta) < Math.abs(best - wantedDelta)) {
      best = candidate;
    }
  }
  if (best === undefined) return undefined;
  const delta = best;
  return input.members.map((member) => ({
    clipId: member.clip.id,
    sourceTrackId: member.sourceTrackId,
    targetTrackId: member.targetTrackId,
    startUs: member.clip.startUs + delta,
    durationUs: member.clip.durationUs,
  }));
}

export function buildTimelineClipMoveTransaction(input: {
  readonly compositionId: string;
  readonly sourceTrackId: string;
  readonly targetTrackId: string;
  readonly clip: Clip;
  readonly targetClips: readonly Clip[];
  readonly newStartUs: number;
}): CommandTransaction | undefined {
  const newStartUs = Math.max(0, Math.round(input.newStartUs));
  const newEndUs = newStartUs + input.clip.durationUs;
  const overlaps = input.targetClips.some((candidate) => {
    if (input.sourceTrackId === input.targetTrackId && candidate.id === input.clip.id) return false;
    const candidateEndUs = candidate.startUs + candidate.durationUs;
    return newStartUs < candidateEndUs && newEndUs > candidate.startUs;
  });
  if (overlaps) return undefined;

  if (input.sourceTrackId === input.targetTrackId) {
    return {
      label: `Move ${input.clip.id}`,
      commands: [
        {
          type: 'timeline.moveClip',
          payload: {
            compositionId: input.compositionId,
            trackId: input.sourceTrackId,
            clipId: input.clip.id,
            newStartUs,
          },
        },
      ],
    };
  }

  return {
    label: `Move ${input.clip.id} to ${input.targetTrackId}`,
    commands: [
      {
        type: 'timeline.moveElement',
        payload: {
          compositionId: input.compositionId,
          sourceTrackId: input.sourceTrackId,
          targetTrackId: input.targetTrackId,
          clipId: input.clip.id,
          newStartUs,
        },
      },
    ],
  };
}

/** Build one undoable command for a multi-selection drag. */
export function buildTimelineClipGroupMoveTransaction(input: {
  readonly compositionId: string;
  readonly moves: readonly {
    readonly sourceTrackId: string;
    readonly targetTrackId: string;
    readonly clipId: string;
    readonly newStartUs: number;
  }[];
}): CommandTransaction | undefined {
  if (input.moves.length < 2) return undefined;
  const clipIds = new Set<string>();
  const moves: {
    compositionId: string;
    sourceTrackId: string;
    targetTrackId: string;
    clipId: string;
    newStartUs: number;
  }[] = [];
  for (const move of input.moves) {
    if (clipIds.has(move.clipId)) return undefined;
    clipIds.add(move.clipId);
    moves.push({
      compositionId: input.compositionId,
      sourceTrackId: move.sourceTrackId,
      targetTrackId: move.targetTrackId,
      clipId: move.clipId,
      newStartUs: Math.max(0, Math.round(move.newStartUs)),
    });
  }
  return {
    label: `Move ${moves.length} selected clips`,
    commands: [
      {
        type: 'timeline.moveElements',
        payload: { compositionId: input.compositionId, moves },
      },
    ],
  };
}

/** Build one undoable transaction that inserts media and shifts later clips. */
export function buildTimelineClipInsertTransaction(input: {
  readonly composition: Composition;
  readonly trackId: string;
  readonly asset: {
    readonly assetId: string;
    readonly displayName: string;
    readonly durationUs: number;
  };
  readonly clipId: string;
  readonly startUs: number;
}): CommandTransaction | undefined {
  const track = input.composition.tracks.find((candidate) => candidate.id === input.trackId);
  const startUs = Math.round(input.startUs);
  const durationUs = input.asset.durationUs;
  if (
    track === undefined ||
    track.locked === true ||
    input.asset.assetId.length === 0 ||
    input.clipId.length === 0 ||
    !Number.isSafeInteger(startUs) ||
    startUs < 0 ||
    !Number.isSafeInteger(durationUs) ||
    durationUs <= 0 ||
    input.composition.tracks.some((candidate) =>
      candidate.clips.some((clip) => clip.id === input.clipId),
    ) ||
    track.clips.some((clip) => clip.startUs < startUs && clip.startUs + clip.durationUs > startUs)
  ) {
    return undefined;
  }

  const commands: CommandTransaction['commands'][number][] = track.clips
    .filter((clip) => clip.startUs >= startUs)
    .sort((left, right) => right.startUs - left.startUs)
    .map((clip) => ({
      type: 'timeline.moveClip',
      payload: {
        compositionId: input.composition.id,
        trackId: input.trackId,
        clipId: clip.id,
        newStartUs: clip.startUs + durationUs,
      },
    }));
  commands.push({
    type: 'timeline.insertClip',
    payload: {
      compositionId: input.composition.id,
      trackId: input.trackId,
      clip: {
        id: input.clipId,
        kind: 'video',
        assetId: input.asset.assetId,
        startUs,
        durationUs,
        sourceInUs: 0,
      },
    },
  });

  return { label: `Insert ${input.asset.displayName}`, commands };
}

/** Repoint an existing video clip at another media asset without changing its range. */
export function buildTimelineClipReplaceTransaction(input: {
  readonly composition: Composition;
  readonly trackId: string;
  readonly clip: Clip;
  readonly assetId: string;
  readonly displayName: string;
}): CommandTransaction | undefined {
  const track = input.composition.tracks.find((candidate) => candidate.id === input.trackId);
  if (
    track === undefined ||
    track.locked === true ||
    input.clip.kind !== 'video' ||
    input.assetId.length === 0 ||
    input.assetId === input.clip.assetId ||
    !track.clips.some((candidate) => candidate.id === input.clip.id)
  ) {
    return undefined;
  }

  return {
    label: `Replace with ${input.displayName}`,
    commands: [
      {
        type: 'timeline.setClipAsset',
        payload: {
          compositionId: input.composition.id,
          trackId: input.trackId,
          clipId: input.clip.id,
          assetId: input.assetId,
        },
      },
    ],
  };
}

/**
 * One undoable duplicate of every selected clip: each copy sits right after its original, on the same track, in the
 * first free spot (later copies on that track count the earlier ones). Clips on a locked track are left out.
 * `undefined` when nothing can be duplicated; `lockedSkipped` counts the clips left out.
 */
export function buildDuplicateSelectionTransaction(input: {
  readonly composition: Composition;
  readonly selectedIds: readonly string[];
  readonly label: (clip: Clip) => string;
  readonly idSuffix: string;
}): { readonly transaction: CommandTransaction | undefined; readonly lockedSkipped: number } {
  const selected = new Set(input.selectedIds);
  const commands: CommandTransaction['commands'][number][] = [];
  const copied: Clip[] = [];
  let lockedSkipped = 0;
  for (const track of input.composition.tracks) {
    const occupied = track.clips.map((clip) => ({
      id: clip.id,
      startUs: clip.startUs,
      durationUs: clip.durationUs,
    }));
    for (const clip of track.clips) {
      if (!selected.has(clip.id)) continue;
      if (track.locked === true) {
        lockedSkipped += 1;
        continue;
      }
      const command = duplicateClipCommand(
        input.composition.id,
        track.id,
        clip,
        occupied,
        `${clip.id}-copy-${input.idSuffix}`,
      );
      commands.push(command as CommandTransaction['commands'][number]);
      occupied.push({
        id: `${clip.id}-copy-${input.idSuffix}`,
        startUs: Number((command.payload as { newStartUs: number }).newStartUs),
        durationUs: clip.durationUs,
      });
      copied.push(clip);
    }
  }
  const first = copied[0];
  if (first === undefined) return { transaction: undefined, lockedSkipped };
  return {
    transaction: {
      label:
        copied.length === 1
          ? `Duplicate ${input.label(first)}`
          : `Duplicate ${copied.length} clips`,
      commands,
    },
    lockedSkipped,
  };
}
