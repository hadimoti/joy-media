import { validateJoyProjectV1 } from '@joy-media/project-schema';
import type {
  JoyProjectV1,
  StoryboardCardV1,
  StoryboardCharacterRefV1,
  StoryboardV1,
} from '@joy-media/project-schema';

/** Complete editable values provide a compare-and-set guard for each card edit. */
export type StoryboardCardValues = Pick<
  StoryboardCardV1,
  | 'caption'
  | 'durationUs'
  | 'durationRational'
  | 'assetId'
  | 'characterRefs'
  | 'linkedClipId'
  | 'linkedTrackId'
  | 'linkedCompositionId'
  | 'templateOriginCardId'
>;

export type StoryboardCommand =
  | {
      readonly type: 'storyboard.card.insert';
      readonly payload: {
        readonly expectedOrder: readonly string[] | null;
        readonly index: number;
        readonly card: StoryboardCardV1;
      };
    }
  | {
      readonly type: 'storyboard.card.remove';
      readonly payload: {
        readonly expectedOrder: readonly string[];
        readonly card: StoryboardCardV1;
        readonly removeBoard: boolean;
      };
    }
  | {
      readonly type: 'storyboard.card.edit';
      readonly payload: {
        readonly cardId: string;
        readonly expected: StoryboardCardValues;
        readonly values: StoryboardCardValues;
      };
    }
  | {
      readonly type: 'storyboard.cards.reorder';
      readonly payload: {
        readonly expectedOrder: readonly string[];
        readonly order: readonly string[];
      };
    }
  | {
      readonly type: 'storyboard.board.replace';
      readonly payload: {
        readonly expectedBoard: StoryboardV1 | null;
        readonly board: StoryboardV1 | null;
      };
    };

function valuesOf(card: StoryboardCardV1): StoryboardCardValues {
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

// Project documents are JSON data; compare every field without relying on object key order.
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  const left = Object.keys(a);
  const right = Object.keys(b);
  return (
    left.length === right.length &&
    left.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}

/** Attach a character reference (with source/attribution metadata) to the specified storyboard cards. */
export function attachCharacterRefToStoryboardCards(
  board: StoryboardV1,
  cardIds: readonly string[],
  ref: StoryboardCharacterRefV1,
): StoryboardV1 {
  const targets = new Set(cardIds);
  return {
    ...board,
    cards: board.cards.map((card) => {
      if (!targets.has(card.id)) return card;
      const existing = card.characterRefs ?? [];
      const filtered = existing.filter(
        (candidate) =>
          !(candidate.characterId === ref.characterId && candidate.assetId === ref.assetId),
      );
      return { ...card, characterRefs: [...filtered, ref] };
    }),
  };
}

/**
 * Duplicate a storyboard board as an independent reusable template:
 * mints fresh card IDs and clears timeline clip links while retaining canonical
 * asset IDs, character continuity attribution/provenance, and unknown fields.
 */
export function duplicateStoryboardAsTemplate(
  board: StoryboardV1,
  options: {
    readonly newBoardId: string;
    readonly newName?: string;
    readonly mintCardId?: (card: StoryboardCardV1, index: number) => string;
  },
): { readonly board: StoryboardV1; readonly cardIdMap: ReadonlyMap<string, string> } {
  const mintCardId =
    options.mintCardId ??
    ((card: StoryboardCardV1, index: number) =>
      `${options.newBoardId}-shot-${index + 1}-${card.id}`);
  const cardIdMap = new Map<string, string>();
  const cards = board.cards.map((card, index) => {
    const freshId = mintCardId(card, index);
    cardIdMap.set(card.id, freshId);
    const {
      linkedClipId: _clip,
      linkedTrackId: _track,
      linkedCompositionId: _comp,
      ...preserved
    } = card;
    void _clip;
    void _track;
    void _comp;
    return {
      ...preserved,
      id: freshId,
      templateOriginCardId: card.id,
      ...(card.characterRefs === undefined
        ? {}
        : {
            characterRefs: card.characterRefs.map((ref) => ({
              ...ref,
              ...(ref.attribution === undefined ? {} : { attribution: { ...ref.attribution } }),
            })),
          }),
    };
  });
  const nextBoard: StoryboardV1 = {
    ...board,
    version: 1,
    id: options.newBoardId,
    ...(options.newName !== undefined ? { name: options.newName } : {}),
    ...(board.id !== undefined ? { templateSourceBoardId: board.id } : {}),
    cards,
  };
  return { board: nextBoard, cardIdMap };
}

export function applyStoryboardCommand(
  project: JoyProjectV1,
  command: StoryboardCommand,
): {
  readonly project: JoyProjectV1;
  readonly inverse: StoryboardCommand;
} {
  const board = project.storyboard;
  if (
    (board && (board.version !== 1 || !Array.isArray(board.cards))) ||
    validateJoyProjectV1(project).some((d) => d.code === 'PROJECT_SCHEMA_V1_STORYBOARD')
  ) {
    throw new RangeError('invalid version 1 storyboard');
  }
  if (command.type === 'storyboard.board.replace') {
    const { expectedBoard, board: nextBoard } = command.payload;
    if (!sameData(board ?? null, expectedBoard)) {
      throw new RangeError('storyboard board replace conflict');
    }
    const { storyboard: _removed, ...withoutBoard } = project;
    void _removed;
    const next = nextBoard === null ? withoutBoard : { ...project, storyboard: nextBoard };
    if (validateJoyProjectV1(next).some((d) => d.code === 'PROJECT_SCHEMA_V1_STORYBOARD')) {
      throw new RangeError('invalid storyboard result');
    }
    return {
      project: next,
      inverse: {
        type: 'storyboard.board.replace',
        payload: { expectedBoard: nextBoard, board: board ?? null },
      },
    };
  }
  if (command.type === 'storyboard.card.insert') {
    const { expectedOrder, index, card } = command.payload;
    const current = board?.cards.map((item) => item.id) ?? null;
    if (!sameData(current, expectedOrder)) throw new RangeError('storyboard order conflict');
    const existing = board?.cards ?? [];
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index > existing.length ||
      !card ||
      existing.some((item) => item.id === card.id)
    ) {
      throw new RangeError('invalid storyboard insertion');
    }
    const cards = [...existing.slice(0, index), card, ...existing.slice(index)];
    const next = { ...project, storyboard: { ...(board ?? { version: 1 as const }), cards } };
    if (validateJoyProjectV1(next).some((d) => d.code === 'PROJECT_SCHEMA_V1_STORYBOARD')) {
      throw new RangeError('invalid storyboard result');
    }
    return {
      project: next,
      inverse: {
        type: 'storyboard.card.remove',
        payload: {
          expectedOrder: cards.map((item) => item.id),
          card,
          removeBoard: !board,
        },
      },
    };
  }
  if (!board) throw new RangeError('missing version 1 storyboard');
  if (command.type === 'storyboard.card.remove') {
    const { expectedOrder, card, removeBoard } = command.payload;
    const current = board.cards.map((item) => item.id);
    const index = board.cards.findIndex((item) => item.id === card?.id);
    if (!sameData(current, expectedOrder) || index < 0 || !sameData(board.cards[index], card)) {
      throw new RangeError('storyboard card removal conflict');
    }
    if (
      removeBoard &&
      (board.cards.length !== 1 ||
        Object.keys(board).some((key) => key !== 'version' && key !== 'cards'))
    ) {
      throw new RangeError('storyboard removal conflict');
    }
    const cards = board.cards.filter((_, i) => i !== index);
    const { storyboard: _previousBoard, ...withoutBoard } = project;
    void _previousBoard;
    const next = removeBoard ? withoutBoard : { ...project, storyboard: { ...board, cards } };
    return {
      project: next,
      inverse: {
        type: 'storyboard.card.insert',
        payload: {
          expectedOrder: removeBoard ? null : cards.map((item) => item.id),
          index,
          card,
        },
      },
    };
  }
  let cards: readonly StoryboardCardV1[];
  let inverse: StoryboardCommand;
  if (command.type === 'storyboard.card.edit') {
    const { cardId, expected, values } = command.payload;
    const index = board.cards.findIndex((card) => card.id === cardId);
    const card = board.cards[index];
    if (!card || !expected || !sameData(valuesOf(card), expected)) {
      throw new RangeError('storyboard card edit conflict');
    }
    if (!values || typeof values.caption !== 'string' || typeof values.durationUs !== 'number') {
      throw new RangeError('invalid storyboard card values');
    }
    const {
      assetId: _oldAssetId,
      durationRational: _oldRational,
      characterRefs: _oldCharRefs,
      linkedClipId: _oldLinkedClip,
      linkedTrackId: _oldLinkedTrack,
      linkedCompositionId: _oldLinkedComp,
      templateOriginCardId: _oldOrigin,
      ...otherFields
    } = card;
    void _oldAssetId;
    void _oldRational;
    void _oldCharRefs;
    void _oldLinkedClip;
    void _oldLinkedTrack;
    void _oldLinkedComp;
    void _oldOrigin;
    const updated: StoryboardCardV1 = {
      ...otherFields,
      caption: values.caption,
      durationUs: values.durationUs,
      ...(values.durationRational === undefined
        ? {}
        : { durationRational: values.durationRational }),
      ...(values.assetId === undefined ? {} : { assetId: values.assetId }),
      ...(values.characterRefs === undefined ? {} : { characterRefs: values.characterRefs }),
      ...(values.linkedClipId === undefined ? {} : { linkedClipId: values.linkedClipId }),
      ...(values.linkedTrackId === undefined ? {} : { linkedTrackId: values.linkedTrackId }),
      ...(values.linkedCompositionId === undefined
        ? {}
        : { linkedCompositionId: values.linkedCompositionId }),
      ...(values.templateOriginCardId === undefined
        ? {}
        : { templateOriginCardId: values.templateOriginCardId }),
    };
    cards = board.cards.map((item, i) => (i === index ? updated : item));
    inverse = {
      type: 'storyboard.card.edit',
      payload: {
        cardId,
        expected: valuesOf(updated),
        values: valuesOf(card),
      },
    };
  } else {
    const { expectedOrder, order } = command.payload;
    const current = board.cards.map((card) => card.id);
    if (
      !Array.isArray(expectedOrder) ||
      expectedOrder.length !== current.length ||
      current.some((id, i) => id !== expectedOrder[i])
    ) {
      throw new RangeError('storyboard order conflict');
    }
    if (
      !Array.isArray(order) ||
      order.length !== current.length ||
      new Set(order).size !== current.length ||
      order.some((id) => !current.includes(id))
    ) {
      throw new RangeError('invalid storyboard order');
    }
    const byId = new Map(board.cards.map((card) => [card.id, card]));
    cards = order.map((id) => byId.get(id)!);
    inverse = {
      type: 'storyboard.cards.reorder',
      payload: {
        expectedOrder: [...order],
        order: current,
      },
    };
  }
  const next = { ...project, storyboard: { ...board, cards } };
  if (validateJoyProjectV1(next).some((d) => d.code === 'PROJECT_SCHEMA_V1_STORYBOARD')) {
    throw new RangeError('invalid storyboard result');
  }
  return { project: next, inverse };
}
