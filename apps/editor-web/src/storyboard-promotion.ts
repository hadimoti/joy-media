import { applyTransaction, type CommandTransaction, type SpikeCommand } from '@joy-media/commands';
import type {
  JoyProjectV1,
  SpatialCanvasNodeV1,
  SpikeProject,
  StoryboardCardV1,
  StoryboardCharacterRefV1,
  StoryboardV1,
  Track,
  VideoClip,
} from '@joy-media/project-schema';
import { isUnresolvedImportAssetId, normalizeRational, rational } from '@joy-media/project-schema';
import {
  applyVisualObjectProjectTransaction,
  attachCharacterRefToStoryboardCards,
  duplicateStoryboardAsTemplate,
  type VisualObjectCommand,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import type { EditorSession } from './editor-session.js';

export interface StoryboardPromotionOptions {
  readonly timelineProject: SpikeProject;
  readonly visualProject: JoyProjectV1;
  readonly cardIds?: readonly string[];
  readonly compositionId?: string;
  readonly trackId?: string;
  readonly startUs?: number;
  readonly mintClipId?: (card: StoryboardCardV1, index: number) => string;
}

export interface PromotedStoryboardCut {
  readonly cardId: string;
  readonly clipId: string;
  readonly trackId: string;
  readonly compositionId: string;
  readonly assetId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly characterRefs: readonly StoryboardCharacterRefV1[];
}

export interface StoryboardPromotionResult {
  readonly timelineTransaction: CommandTransaction;
  readonly visualTransaction: VisualObjectTransaction;
  readonly nextTimeline: SpikeProject;
  readonly nextVisual: JoyProjectV1;
  readonly promoted: readonly PromotedStoryboardCut[];
  readonly skippedCardIds: readonly string[];
}

function cardEditableValues(card: StoryboardCardV1) {
  return {
    caption: card.caption,
    durationUs: card.durationUs,
    ...(card.durationRational === undefined ? {} : { durationRational: card.durationRational }),
    ...(card.assetId === undefined ? {} : { assetId: card.assetId }),
    ...(card.characterRefs === undefined ? {} : { characterRefs: card.characterRefs }),
    ...(card.linkedClipId === undefined ? {} : { linkedClipId: card.linkedClipId }),
    ...(card.linkedTrackId === undefined ? {} : { linkedTrackId: card.linkedTrackId }),
    ...(card.linkedCompositionId === undefined
      ? {}
      : { linkedCompositionId: card.linkedCompositionId }),
    ...(card.templateOriginCardId === undefined
      ? {}
      : { templateOriginCardId: card.templateOriginCardId }),
  };
}

function isPromotableVisualAsset(
  visual: JoyProjectV1,
  assetId: string | undefined,
): assetId is string {
  if (assetId === undefined || !Object.hasOwn(visual.assets, assetId)) return false;
  const asset = visual.assets[assetId]!;
  if (asset.kind !== 'image' && asset.kind !== 'video') return false;
  if (
    isUnresolvedImportAssetId(asset.id) ||
    asset.originalIdentity?.state === 'unresolved-import'
  ) {
    return false;
  }
  return true;
}

function defaultTargetTrack(tracks: readonly Track[], requestedTrackId?: string): Track {
  if (requestedTrackId !== undefined) {
    const explicit = tracks.find((t) => t.id === requestedTrackId);
    if (explicit === undefined) {
      throw new RangeError(`Timeline track "${requestedTrackId}" does not exist.`);
    }
    if (explicit.locked === true) {
      throw new RangeError(`Timeline track "${requestedTrackId}" is locked.`);
    }
    return explicit;
  }
  const candidate = [...tracks]
    .sort((a, b) => a.order - b.order)
    .find((track) => track.family !== 'audio' && track.locked !== true);
  if (candidate === undefined) {
    throw new RangeError('No unlocked visual timeline track is available for promotion.');
  }
  return candidate;
}

function rangesOverlap(
  aStart: number,
  aDuration: number,
  bStart: number,
  bDuration: number,
): boolean {
  return aStart < bStart + bDuration && bStart < aStart + aDuration;
}

function uniqueClipId(
  card: StoryboardCardV1,
  index: number,
  usedIds: Set<string>,
  mintClipId?: (card: StoryboardCardV1, index: number) => string,
): string {
  const base = mintClipId ? mintClipId(card, index) : `sb-clip-${card.id}`;
  let candidate = base;
  let suffix = 1;
  while (usedIds.has(candidate)) {
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
  usedIds.add(candidate);
  return candidate;
}

/**
 * Promote ordered storyboard cards to timeline clips while leaving untouched cards
 * and all unrelated timeline tracks/clips intact.
 */
export function promoteStoryboardToTimeline(
  options: StoryboardPromotionOptions,
): StoryboardPromotionResult {
  const { timelineProject, visualProject, cardIds } = options;
  const board = visualProject.storyboard;
  if (board === undefined || board.cards.length === 0) {
    throw new RangeError('Storyboard has no cards to promote.');
  }

  const compositionId = options.compositionId ?? timelineProject.rootCompositionId;
  const composition = timelineProject.compositions[compositionId];
  if (composition === undefined) {
    throw new RangeError(`Composition "${compositionId}" does not exist.`);
  }
  const targetTrack = defaultTargetTrack(composition.tracks, options.trackId);

  const selectedSet = cardIds === undefined ? undefined : new Set(cardIds);
  const cardsToPromote: StoryboardCardV1[] = [];
  const skippedCardIds: string[] = [];

  for (const card of board.cards) {
    if (selectedSet !== undefined && !selectedSet.has(card.id)) {
      skippedCardIds.push(card.id);
      continue;
    }
    if (!isPromotableVisualAsset(visualProject, card.assetId)) {
      if (selectedSet !== undefined) {
        throw new RangeError(
          `Storyboard card "${card.id}" does not reference an available image or video asset.`,
        );
      }
      skippedCardIds.push(card.id);
      continue;
    }
    cardsToPromote.push(card);
  }

  if (cardsToPromote.length === 0) {
    throw new RangeError(
      'No storyboard cards with available visual assets were selected for promotion.',
    );
  }

  const previouslyLinkedIds = new Set(
    cardsToPromote
      .map((card) => card.linkedClipId)
      .filter(
        (clipId): clipId is string =>
          clipId !== undefined && targetTrack.clips.some((clip) => clip.id === clipId),
      ),
  );
  const unrelatedClips = targetTrack.clips.filter((clip) => !previouslyLinkedIds.has(clip.id));
  const totalDurationUs = cardsToPromote.reduce((sum, card) => sum + card.durationUs, 0);

  let baseStartUs: number;
  if (options.startUs !== undefined) {
    baseStartUs = options.startUs;
  } else if (previouslyLinkedIds.size > 0) {
    const linkedClips = targetTrack.clips.filter((clip) => previouslyLinkedIds.has(clip.id));
    const earliest = Math.min(...linkedClips.map((clip) => clip.startUs));
    const fitsAtEarliest = unrelatedClips.every(
      (clip) => !rangesOverlap(earliest, totalDurationUs, clip.startUs, clip.durationUs),
    );
    baseStartUs = fitsAtEarliest
      ? earliest
      : unrelatedClips.reduce(
          (maxEnd, clip) => Math.max(maxEnd, clip.startUs + clip.durationUs),
          0,
        );
  } else {
    baseStartUs = unrelatedClips.reduce(
      (maxEnd, clip) => Math.max(maxEnd, clip.startUs + clip.durationUs),
      0,
    );
  }

  const timelineCommands: SpikeCommand[] = [];
  for (const oldClipId of previouslyLinkedIds) {
    timelineCommands.push({
      type: 'timeline.removeClip',
      payload: { compositionId, trackId: targetTrack.id, clipId: oldClipId },
    });
  }

  const existingCompClipIds = new Set(
    composition.tracks.flatMap((t) =>
      t.clips
        .filter((clip) => !(t.id === targetTrack.id && previouslyLinkedIds.has(clip.id)))
        .map((c) => c.id),
    ),
  );

  const promoted: PromotedStoryboardCut[] = [];
  const visualCommands: VisualObjectCommand[] = [];
  let cursorUs = baseStartUs;

  cardsToPromote.forEach((card, index) => {
    const clipId =
      card.linkedClipId !== undefined && !existingCompClipIds.has(card.linkedClipId)
        ? (existingCompClipIds.add(card.linkedClipId), card.linkedClipId)
        : uniqueClipId(card, index, existingCompClipIds, options.mintClipId);
    const clip: VideoClip = {
      id: clipId,
      kind: 'video',
      assetId: card.assetId!,
      startUs: cursorUs,
      durationUs: card.durationUs,
      sourceInUs: 0,
    };
    timelineCommands.push({
      type: 'timeline.insertClip',
      payload: { compositionId, trackId: targetTrack.id, clip, requireUnlocked: true },
    });
    visualCommands.push({
      type: 'storyboard.card.edit',
      payload: {
        cardId: card.id,
        expected: cardEditableValues(card),
        values: {
          ...cardEditableValues(card),
          linkedClipId: clipId,
          linkedTrackId: targetTrack.id,
          linkedCompositionId: compositionId,
        },
      },
    });
    promoted.push({
      cardId: card.id,
      clipId,
      trackId: targetTrack.id,
      compositionId,
      assetId: card.assetId!,
      startUs: cursorUs,
      durationUs: card.durationUs,
      characterRefs: card.characterRefs ?? [],
    });
    cursorUs += card.durationUs;
  });

  // Keep any matching spatial canvas shot/cut nodes aligned with promoted time ranges.
  if (visualProject.spatialCanvas !== undefined) {
    const promotedByCardId = new Map(promoted.map((item) => [item.cardId, item]));
    for (const canvasBoard of visualProject.spatialCanvas.boards) {
      for (const node of canvasBoard.nodes) {
        const linked =
          node.storyboardCardId !== undefined
            ? promotedByCardId.get(node.storyboardCardId)
            : undefined;
        if (linked === undefined) continue;
        const sourceCard = cardsToPromote.find((c) => c.id === linked.cardId);
        const nextNode: SpatialCanvasNodeV1 = {
          ...node,
          timeRef: {
            compositionId: linked.compositionId,
            trackId: linked.trackId,
            clipId: linked.clipId,
            startUs: linked.startUs,
            durationUs: linked.durationUs,
            ...(sourceCard?.durationRational === undefined
              ? {}
              : { durationRational: sourceCard.durationRational }),
          },
        };
        visualCommands.push({
          type: 'spatialCanvas.node.upsert',
          payload: { boardId: canvasBoard.id, node: nextNode },
        });
      }
    }
  }

  const timelineTransaction: CommandTransaction = {
    label: 'Promote storyboard sequence to timeline',
    commands: timelineCommands,
  };
  const visualTransaction: VisualObjectTransaction = {
    label: 'Link storyboard cards to timeline cuts',
    commands: visualCommands,
  };

  const nextTimeline = applyTransaction(timelineProject, timelineTransaction).project;
  const nextVisual = applyVisualObjectProjectTransaction(visualProject, visualTransaction);

  return {
    timelineTransaction,
    visualTransaction,
    nextTimeline,
    nextVisual,
    promoted,
    skippedCardIds,
  };
}

export interface TimelineToStoryboardOptions {
  readonly timelineProject: SpikeProject;
  readonly visualProject: JoyProjectV1;
  readonly compositionId?: string;
  readonly trackId?: string;
  readonly includeUnlinkedClips?: boolean;
  readonly unlinkMissing?: boolean;
}

export interface TimelineToStoryboardResult {
  readonly visualTransaction: VisualObjectTransaction | undefined;
  readonly nextVisual: JoyProjectV1;
  readonly updatedCardIds: readonly string[];
  readonly addedCardIds: readonly string[];
}

/**
 * Sync timeline clip timings/order back into linked storyboard cards while preserving
 * untouched/unlinked storyboard cards, character continuity metadata, and unknown JSON fields.
 */
export function syncTimelineToStoryboard(
  options: TimelineToStoryboardOptions,
): TimelineToStoryboardResult {
  const {
    timelineProject,
    visualProject,
    trackId,
    includeUnlinkedClips = false,
    unlinkMissing = false,
  } = options;
  const compositionId = options.compositionId ?? timelineProject.rootCompositionId;
  const composition = timelineProject.compositions[compositionId];
  if (composition === undefined) {
    throw new RangeError(`Composition "${compositionId}" does not exist.`);
  }

  const scopedTracks =
    trackId !== undefined
      ? composition.tracks.filter((track) => track.id === trackId)
      : [...composition.tracks].sort((a, b) => a.order - b.order);

  const clipRecords = scopedTracks
    .flatMap((track) =>
      track.clips.map((clip) => ({ trackId: track.id, trackOrder: track.order, clip })),
    )
    .sort((a, b) => a.clip.startUs - b.clip.startUs || a.trackOrder - b.trackOrder);
  const clipById = new Map(clipRecords.map((entry) => [entry.clip.id, entry]));

  const existingBoard = visualProject.storyboard;
  const existingCards = existingBoard?.cards ?? [];
  const updatedCardIds: string[] = [];
  const addedCardIds: string[] = [];

  const linkedClipIds = new Set<string>();
  const linkedSlotIndices: number[] = [];
  const linkedCardList: { card: StoryboardCardV1; startUs: number; trackOrder: number }[] = [];

  const nextCards = existingCards.map((card, index) => {
    if (card.linkedClipId === undefined) return card;
    const match = clipById.get(card.linkedClipId);
    if (match === undefined) {
      if (!unlinkMissing) return card;
      const { linkedClipId: _c, linkedTrackId: _t, linkedCompositionId: _comp, ...unlinked } = card;
      void _c;
      void _t;
      void _comp;
      updatedCardIds.push(card.id);
      return unlinked;
    }
    linkedClipIds.add(match.clip.id);
    const nextAssetId = match.clip.kind === 'video' ? match.clip.assetId : card.assetId;
    const changed =
      card.durationUs !== match.clip.durationUs ||
      card.assetId !== nextAssetId ||
      card.linkedTrackId !== match.trackId ||
      card.linkedCompositionId !== compositionId;
    const nextDurationRational =
      card.durationRational !== undefined && card.durationUs !== match.clip.durationUs
        ? normalizeRational(rational(match.clip.durationUs, 1_000_000))
        : card.durationRational;
    const updatedCard: StoryboardCardV1 = changed
      ? {
          ...card,
          durationUs: match.clip.durationUs,
          ...(nextDurationRational === undefined ? {} : { durationRational: nextDurationRational }),
          ...(nextAssetId === undefined ? {} : { assetId: nextAssetId }),
          linkedTrackId: match.trackId,
          linkedCompositionId: compositionId,
        }
      : card;
    if (changed) updatedCardIds.push(card.id);
    linkedSlotIndices.push(index);
    linkedCardList.push({
      card: updatedCard,
      startUs: match.clip.startUs,
      trackOrder: match.trackOrder,
    });
    return updatedCard;
  });

  // Sort linked cards chronologically into the exact slots originally occupied by linked cards,
  // keeping unlinked/untouched planning cards undisturbed in their slots.
  const sortedLinked = [...linkedCardList].sort(
    (a, b) => a.startUs - b.startUs || a.trackOrder - b.trackOrder,
  );
  const finalCards = [...nextCards];
  linkedSlotIndices.forEach((slotIndex, i) => {
    const replacement = sortedLinked[i]?.card;
    if (replacement !== undefined) finalCards[slotIndex] = replacement;
  });

  if (includeUnlinkedClips) {
    const existingIds = new Set(finalCards.map((c) => c.id));
    for (const entry of clipRecords) {
      if (linkedClipIds.has(entry.clip.id) || entry.clip.kind !== 'video') continue;
      let newId = `clip-card-${entry.clip.id}`;
      let suffix = 1;
      while (existingIds.has(newId)) {
        suffix += 1;
        newId = `clip-card-${entry.clip.id}-${suffix}`;
      }
      existingIds.add(newId);
      const asset = visualProject.assets[entry.clip.assetId];
      finalCards.push({
        id: newId,
        durationUs: entry.clip.durationUs,
        caption: asset?.displayName ?? entry.clip.id,
        assetId: entry.clip.assetId,
        linkedClipId: entry.clip.id,
        linkedTrackId: entry.trackId,
        linkedCompositionId: compositionId,
      });
      addedCardIds.push(newId);
    }
  }

  const nextBoard: StoryboardV1 = {
    ...(existingBoard ?? { version: 1 as const }),
    version: 1,
    cards: finalCards,
  };
  if (JSON.stringify(existingBoard ?? null) === JSON.stringify(nextBoard)) {
    return {
      visualTransaction: undefined,
      nextVisual: visualProject,
      updatedCardIds: [],
      addedCardIds: [],
    };
  }

  const visualTransaction: VisualObjectTransaction = {
    label: 'Sync timeline changes to storyboard',
    commands: [
      {
        type: 'storyboard.board.replace',
        payload: { expectedBoard: existingBoard ?? null, board: nextBoard },
      },
    ],
  };
  const nextVisual = applyVisualObjectProjectTransaction(visualProject, visualTransaction);
  return { visualTransaction, nextVisual, updatedCardIds, addedCardIds };
}

export function applyStoryboardPromotionToSession(
  session: EditorSession,
  options: Omit<StoryboardPromotionOptions, 'timelineProject' | 'visualProject'> = {},
): StoryboardPromotionResult {
  const result = promoteStoryboardToTimeline({
    ...options,
    timelineProject: session.timelineProject,
    visualProject: session.visualProject,
  });
  session.dispatchCompound('Promote storyboard sequence to timeline', {
    expectedVisualProject: session.visualProject,
    document: result.nextVisual,
    timeline: result.timelineTransaction,
  });
  return result;
}

export function applyTimelineSyncToSession(
  session: EditorSession,
  options: Omit<TimelineToStoryboardOptions, 'timelineProject' | 'visualProject'> = {},
): TimelineToStoryboardResult {
  const result = syncTimelineToStoryboard({
    ...options,
    timelineProject: session.timelineProject,
    visualProject: session.visualProject,
  });
  if (result.visualTransaction !== undefined) {
    session.dispatchVisualObjects(result.visualTransaction);
  }
  return result;
}

export { attachCharacterRefToStoryboardCards, duplicateStoryboardAsTemplate };
