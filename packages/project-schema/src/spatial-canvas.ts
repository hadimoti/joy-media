import type { ProjectDiagnostic } from './model.js';
import type { Rational } from './time.js';
import { rational } from './time.js';

export interface StoryboardCharacterAttributionV1 {
  readonly sourceAssetId?: string;
  readonly sourceTitle?: string;
  readonly author?: string;
  readonly license?: string;
  readonly provenance?: string;
}

export interface StoryboardCharacterRefV1 {
  readonly characterId: string;
  readonly assetId: string;
  readonly label: string;
  readonly attribution?: StoryboardCharacterAttributionV1;
}

export interface StoryboardCardV1 {
  readonly id: string;
  readonly durationUs: number;
  readonly durationRational?: Rational;
  /** Up to 2000 UTF-16 code units. */
  readonly caption: string;
  readonly assetId?: string;
  readonly characterRefs?: readonly StoryboardCharacterRefV1[];
  readonly linkedClipId?: string;
  readonly linkedTrackId?: string;
  readonly linkedCompositionId?: string;
  readonly templateOriginCardId?: string;
}

/** Array order is the sequence; at most 1000 cards with durations of 1 us to 1 hour. */
export interface StoryboardV1 {
  readonly version: 1;
  readonly id?: string;
  readonly name?: string;
  readonly templateSourceBoardId?: string;
  readonly cards: readonly StoryboardCardV1[];
}

export type SpatialCanvasNodeKindV1 =
  | 'card'
  | 'group'
  | 'note'
  | 'reference-image'
  | 'shot'
  | 'timeline-cut'
  | 'audio'
  | 'video'
  | 'text'
  | 'character';

export const SPATIAL_CANVAS_NODE_KINDS: readonly SpatialCanvasNodeKindV1[] = [
  'card',
  'group',
  'note',
  'reference-image',
  'shot',
  'timeline-cut',
  'audio',
  'video',
  'text',
  'character',
];

export type SpatialCanvasEdgeRelationV1 =
  | 'note-to-reference'
  | 'reference-to-shot'
  | 'shot-to-cut'
  | 'audio-to-shot'
  | 'video-to-shot'
  | 'text-to-shot'
  | 'character-to-shot'
  | 'dependency';

export const SPATIAL_CANVAS_EDGE_RELATIONS: readonly SpatialCanvasEdgeRelationV1[] = [
  'note-to-reference',
  'reference-to-shot',
  'shot-to-cut',
  'audio-to-shot',
  'video-to-shot',
  'text-to-shot',
  'character-to-shot',
  'dependency',
];

export interface SpatialCanvasViewportV1 {
  readonly panX: number;
  readonly panY: number;
  readonly zoom: number;
}

export interface SpatialCanvasTimeRefV1 {
  readonly compositionId?: string;
  readonly trackId?: string;
  readonly clipId?: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly durationRational?: Rational;
}

export interface SpatialCanvasNodeV1 {
  readonly id: string;
  readonly kind: SpatialCanvasNodeKindV1;
  readonly title: string;
  readonly body?: string;
  readonly x: number;
  readonly y: number;
  readonly width?: number;
  readonly height?: number;
  readonly version: number;
  readonly assetId?: string;
  readonly timeRef?: SpatialCanvasTimeRefV1;
  readonly characterId?: string;
  readonly characterAttribution?: StoryboardCharacterAttributionV1;
  readonly characterRefs?: readonly StoryboardCharacterRefV1[];
  readonly storyboardCardId?: string;
  readonly groupId?: string;
  readonly templateOriginNodeId?: string;
}

export interface SpatialCanvasGroupV1 {
  readonly id: string;
  readonly label: string;
  readonly nodeIds: readonly string[];
  readonly color?: string;
}

export interface SpatialCanvasEdgeV1 {
  readonly id: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly relation: SpatialCanvasEdgeRelationV1;
  readonly syncedUpstreamVersion: number;
}

export interface SpatialCanvasBoardV1 {
  readonly id: string;
  readonly name: string;
  readonly viewport: SpatialCanvasViewportV1;
  readonly nodes: readonly SpatialCanvasNodeV1[];
  readonly edges: readonly SpatialCanvasEdgeV1[];
  readonly groups?: readonly SpatialCanvasGroupV1[];
  readonly storyboard?: StoryboardV1;
  readonly templateSourceBoardId?: string;
}

export interface SpatialCanvasDocumentV1 {
  readonly version: 1;
  readonly activeBoardId: string;
  readonly boards: readonly SpatialCanvasBoardV1[];
}

const MAX_ID_LENGTH = 256;
const MAX_CARDS = 1000;
const MAX_CAPTION_LENGTH = 2000;
const MAX_DURATION_US = 3_600_000_000;
const malformedUnicode = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const ALLOWED_FROM_TO_KINDS: Readonly<
  Record<SpatialCanvasNodeKindV1, readonly SpatialCanvasNodeKindV1[]>
> = {
  note: ['reference-image', 'shot', 'video', 'audio', 'text', 'card', 'note'],
  text: ['reference-image', 'shot', 'video', 'audio', 'card', 'note', 'timeline-cut'],
  character: ['reference-image', 'shot', 'video', 'card'],
  'reference-image': ['shot', 'video', 'card', 'timeline-cut'],
  audio: ['shot', 'video', 'card', 'timeline-cut'],
  video: ['shot', 'card', 'timeline-cut'],
  card: ['shot', 'video', 'audio', 'card', 'timeline-cut'],
  shot: ['timeline-cut', 'shot', 'card'],
  group: ['shot', 'card', 'note'],
  'timeline-cut': [],
};

const RELATION_ENDPOINT_RULES: Readonly<
  Record<
    SpatialCanvasEdgeRelationV1,
    {
      readonly from: readonly SpatialCanvasNodeKindV1[];
      readonly to: readonly SpatialCanvasNodeKindV1[];
    }
  >
> = {
  'note-to-reference': {
    from: ['note', 'text'],
    to: ['reference-image', 'shot', 'card'],
  },
  'reference-to-shot': {
    from: ['reference-image', 'character', 'note', 'text'],
    to: ['shot', 'video', 'card'],
  },
  'shot-to-cut': {
    from: ['shot', 'video', 'audio', 'reference-image', 'card'],
    to: ['timeline-cut', 'shot'],
  },
  'audio-to-shot': {
    from: ['audio', 'note', 'text'],
    to: ['shot', 'timeline-cut', 'card'],
  },
  'video-to-shot': {
    from: ['video', 'reference-image'],
    to: ['shot', 'timeline-cut', 'card'],
  },
  'text-to-shot': {
    from: ['text', 'note'],
    to: ['shot', 'reference-image', 'timeline-cut', 'card'],
  },
  'character-to-shot': {
    from: ['character', 'reference-image'],
    to: ['shot', 'video', 'card', 'reference-image'],
  },
  dependency: {
    from: SPATIAL_CANVAS_NODE_KINDS.filter((kind) => kind !== 'timeline-cut'),
    to: SPATIAL_CANVAS_NODE_KINDS,
  },
};

export function isSpatialCanvasEdgeCompatible(
  fromKind: SpatialCanvasNodeKindV1,
  toKind: SpatialCanvasNodeKindV1,
  relation: SpatialCanvasEdgeRelationV1,
): boolean {
  const allowedTargets = ALLOWED_FROM_TO_KINDS[fromKind];
  if (!allowedTargets.includes(toKind)) return false;
  const rule = RELATION_ENDPOINT_RULES[relation];
  return rule.from.includes(fromKind) && rule.to.includes(toKind);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyBoundedString(value: unknown, maxLength = MAX_ID_LENGTH): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !malformedUnicode.test(value)
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidRational(value: unknown): value is Rational {
  if (!isRecord(value) || !isPositiveInteger(value.num) || !isPositiveInteger(value.den)) {
    return false;
  }
  try {
    rational(value.num, value.den);
    return true;
  } catch {
    return false;
  }
}

function isValidAssetRef(assetId: unknown, assets: unknown): boolean {
  return isNonEmptyBoundedString(assetId) && isRecord(assets) && Object.hasOwn(assets, assetId);
}

function validateCharacterAttribution(
  value: unknown,
  path: string,
  code: string,
  diagnostics: ProjectDiagnostic[],
): void {
  if (!isRecord(value)) {
    diagnostics.push({ code, message: 'attribution must be an object', path });
    return;
  }
  for (const field of [
    'sourceAssetId',
    'sourceTitle',
    'author',
    'license',
    'provenance',
  ] as const) {
    const entry = value[field];
    if (entry !== undefined && (typeof entry !== 'string' || malformedUnicode.test(entry))) {
      diagnostics.push({
        code,
        message: `attribution.${field} must be a valid string`,
        path: `${path}.${field}`,
      });
    }
  }
}

function validateCharacterRefs(
  refs: unknown,
  assets: unknown,
  path: string,
  code: string,
  diagnostics: ProjectDiagnostic[],
): void {
  if (!Array.isArray(refs)) {
    diagnostics.push({ code, message: 'characterRefs must be an array', path });
    return;
  }
  refs.forEach((ref, index) => {
    const refPath = `${path}.${index}`;
    if (
      !isRecord(ref) ||
      !isNonEmptyBoundedString(ref.characterId) ||
      !isValidAssetRef(ref.assetId, assets) ||
      typeof ref.label !== 'string' ||
      ref.label.length === 0 ||
      malformedUnicode.test(ref.label)
    ) {
      diagnostics.push({
        code,
        message: 'characterRef must have characterId, valid assetId, and label',
        path: refPath,
      });
      return;
    }
    if (ref.attribution !== undefined) {
      validateCharacterAttribution(ref.attribution, `${refPath}.attribution`, code, diagnostics);
    }
  });
}

export function validateStoryboardData(
  board: unknown,
  assets: unknown,
  path: string,
  code = 'PROJECT_SCHEMA_V1_STORYBOARD',
): ProjectDiagnostic[] {
  const diagnostics: ProjectDiagnostic[] = [];
  const ids = new Set<string>();
  if (
    !isRecord(board) ||
    board.version !== 1 ||
    !Array.isArray(board.cards) ||
    board.cards.length > MAX_CARDS ||
    (board.id !== undefined && !isNonEmptyBoundedString(board.id)) ||
    (board.name !== undefined &&
      (typeof board.name !== 'string' || malformedUnicode.test(board.name))) ||
    (board.templateSourceBoardId !== undefined &&
      !isNonEmptyBoundedString(board.templateSourceBoardId))
  ) {
    diagnostics.push({
      code,
      message: 'storyboard must be version 1 with at most 1000 cards',
      path,
    });
    return diagnostics;
  }
  board.cards.forEach((card: unknown, index: number) => {
    const cardPath = `${path}.cards.${index}`;
    if (
      !isRecord(card) ||
      !isNonEmptyBoundedString(card.id) ||
      ids.has(card.id) ||
      !Number.isSafeInteger(card.durationUs) ||
      Number(card.durationUs) < 1 ||
      Number(card.durationUs) > MAX_DURATION_US ||
      (card.durationRational !== undefined && !isValidRational(card.durationRational)) ||
      typeof card.caption !== 'string' ||
      card.caption.length > MAX_CAPTION_LENGTH ||
      malformedUnicode.test(card.caption) ||
      (card.assetId !== undefined && !isValidAssetRef(card.assetId, assets)) ||
      (card.linkedClipId !== undefined && !isNonEmptyBoundedString(card.linkedClipId)) ||
      (card.linkedTrackId !== undefined && !isNonEmptyBoundedString(card.linkedTrackId)) ||
      (card.linkedCompositionId !== undefined &&
        !isNonEmptyBoundedString(card.linkedCompositionId)) ||
      (card.templateOriginCardId !== undefined &&
        !isNonEmptyBoundedString(card.templateOriginCardId))
    ) {
      diagnostics.push({
        code,
        message: 'invalid storyboard card or asset reference',
        path: cardPath,
      });
    } else if (card.characterRefs !== undefined) {
      validateCharacterRefs(
        card.characterRefs,
        assets,
        `${cardPath}.characterRefs`,
        code,
        diagnostics,
      );
    }
    if (isRecord(card) && typeof card.id === 'string') ids.add(card.id);
  });
  return diagnostics;
}

function hasCanvasCycle(
  nodes: readonly Record<string, unknown>[],
  edges: readonly Record<string, unknown>[],
): boolean {
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (typeof edge.fromNodeId !== 'string' || typeof edge.toNodeId !== 'string') continue;
    const targets = outgoing.get(edge.fromNodeId);
    if (targets === undefined) outgoing.set(edge.fromNodeId, [edge.toNodeId]);
    else targets.push(edge.toNodeId);
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (nodeId: string): boolean => {
    const current = state.get(nodeId);
    if (current === 'visiting') return true;
    if (current === 'done') return false;
    state.set(nodeId, 'visiting');
    for (const next of outgoing.get(nodeId) ?? []) {
      if (visit(next)) return true;
    }
    state.set(nodeId, 'done');
    return false;
  };
  return nodes.some((node) => typeof node.id === 'string' && visit(node.id));
}

export function validateSpatialCanvasDocumentV1(
  value: unknown,
  assets: unknown,
  path = 'spatialCanvas',
): ProjectDiagnostic[] {
  const code = 'PROJECT_SCHEMA_V1_SPATIAL_CANVAS';
  const diagnostics: ProjectDiagnostic[] = [];
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isNonEmptyBoundedString(value.activeBoardId) ||
    !Array.isArray(value.boards) ||
    value.boards.length === 0
  ) {
    return [
      {
        code,
        message: 'spatialCanvas must be version 1 with activeBoardId and at least one board',
        path,
      },
    ];
  }

  const boardIds = new Set<string>();
  value.boards.forEach((board, boardIndex) => {
    const boardPath = `${path}.boards.${boardIndex}`;
    if (
      !isRecord(board) ||
      !isNonEmptyBoundedString(board.id) ||
      boardIds.has(board.id) ||
      !isNonEmptyBoundedString(board.name, 512) ||
      !isRecord(board.viewport) ||
      !isFiniteNumber(board.viewport.panX) ||
      !isFiniteNumber(board.viewport.panY) ||
      !isFiniteNumber(board.viewport.zoom) ||
      board.viewport.zoom <= 0 ||
      !Array.isArray(board.nodes) ||
      !Array.isArray(board.edges) ||
      (board.templateSourceBoardId !== undefined &&
        !isNonEmptyBoundedString(board.templateSourceBoardId))
    ) {
      diagnostics.push({
        code,
        message: 'invalid spatial canvas board shape, viewport, or duplicate board id',
        path: boardPath,
      });
      if (isRecord(board) && typeof board.id === 'string') boardIds.add(board.id);
      return;
    }
    boardIds.add(board.id);

    const nodeKinds = new Map<string, SpatialCanvasNodeKindV1>();
    const validNodes: Record<string, unknown>[] = [];
    board.nodes.forEach((node, nodeIndex) => {
      const nodePath = `${boardPath}.nodes.${nodeIndex}`;
      if (
        !isRecord(node) ||
        !isNonEmptyBoundedString(node.id) ||
        nodeKinds.has(node.id) ||
        !SPATIAL_CANVAS_NODE_KINDS.includes(node.kind as SpatialCanvasNodeKindV1) ||
        typeof node.title !== 'string' ||
        malformedUnicode.test(node.title) ||
        !isFiniteNumber(node.x) ||
        !isFiniteNumber(node.y) ||
        !isPositiveInteger(node.version) ||
        (node.body !== undefined &&
          (typeof node.body !== 'string' || malformedUnicode.test(node.body))) ||
        (node.width !== undefined && (!isFiniteNumber(node.width) || node.width <= 0)) ||
        (node.height !== undefined && (!isFiniteNumber(node.height) || node.height <= 0)) ||
        (node.assetId !== undefined && !isValidAssetRef(node.assetId, assets)) ||
        (node.characterId !== undefined && !isNonEmptyBoundedString(node.characterId)) ||
        (node.storyboardCardId !== undefined && !isNonEmptyBoundedString(node.storyboardCardId)) ||
        (node.groupId !== undefined && !isNonEmptyBoundedString(node.groupId)) ||
        (node.templateOriginNodeId !== undefined &&
          !isNonEmptyBoundedString(node.templateOriginNodeId))
      ) {
        diagnostics.push({
          code,
          message: 'invalid spatial canvas node',
          path: nodePath,
        });
        if (isRecord(node) && typeof node.id === 'string') nodeKinds.set(node.id, 'card');
        return;
      }
      nodeKinds.set(node.id, node.kind as SpatialCanvasNodeKindV1);
      validNodes.push(node);

      if (node.timeRef !== undefined) {
        const ref = node.timeRef;
        if (
          !isRecord(ref) ||
          !isNonNegativeInteger(ref.startUs) ||
          !isPositiveInteger(ref.durationUs) ||
          (ref.compositionId !== undefined && !isNonEmptyBoundedString(ref.compositionId)) ||
          (ref.trackId !== undefined && !isNonEmptyBoundedString(ref.trackId)) ||
          (ref.clipId !== undefined && !isNonEmptyBoundedString(ref.clipId)) ||
          (ref.durationRational !== undefined && !isValidRational(ref.durationRational))
        ) {
          diagnostics.push({
            code,
            message: 'invalid spatial canvas node timeRef',
            path: `${nodePath}.timeRef`,
          });
        }
      }
      if (node.characterAttribution !== undefined) {
        validateCharacterAttribution(
          node.characterAttribution,
          `${nodePath}.characterAttribution`,
          code,
          diagnostics,
        );
      }
      if (node.characterRefs !== undefined) {
        validateCharacterRefs(
          node.characterRefs,
          assets,
          `${nodePath}.characterRefs`,
          code,
          diagnostics,
        );
      }
    });

    const edgeIds = new Set<string>();
    const validEdges: Record<string, unknown>[] = [];
    board.edges.forEach((edge, edgeIndex) => {
      const edgePath = `${boardPath}.edges.${edgeIndex}`;
      if (
        !isRecord(edge) ||
        !isNonEmptyBoundedString(edge.id) ||
        edgeIds.has(edge.id) ||
        !isNonEmptyBoundedString(edge.fromNodeId) ||
        !isNonEmptyBoundedString(edge.toNodeId) ||
        edge.fromNodeId === edge.toNodeId ||
        !SPATIAL_CANVAS_EDGE_RELATIONS.includes(edge.relation as SpatialCanvasEdgeRelationV1) ||
        !isNonNegativeInteger(edge.syncedUpstreamVersion)
      ) {
        diagnostics.push({
          code,
          message: 'invalid spatial canvas edge',
          path: edgePath,
        });
        if (isRecord(edge) && typeof edge.id === 'string') edgeIds.add(edge.id);
        return;
      }
      edgeIds.add(edge.id);
      const fromKind = nodeKinds.get(edge.fromNodeId);
      const toKind = nodeKinds.get(edge.toNodeId);
      if (fromKind === undefined || toKind === undefined) {
        diagnostics.push({
          code,
          message: 'spatial canvas edge references missing node',
          path: edgePath,
        });
        return;
      }
      if (
        !isSpatialCanvasEdgeCompatible(
          fromKind,
          toKind,
          edge.relation as SpatialCanvasEdgeRelationV1,
        )
      ) {
        diagnostics.push({
          code,
          message: `incompatible spatial canvas edge ${fromKind} -> ${toKind} (${edge.relation})`,
          path: edgePath,
        });
        return;
      }
      validEdges.push(edge);
    });

    if (hasCanvasCycle(validNodes, validEdges)) {
      diagnostics.push({
        code,
        message: 'spatial canvas board edges must be acyclic',
        path: `${boardPath}.edges`,
      });
    }

    if (board.groups !== undefined) {
      if (!Array.isArray(board.groups)) {
        diagnostics.push({ code, message: 'groups must be an array', path: `${boardPath}.groups` });
      } else {
        const groupIds = new Set<string>();
        board.groups.forEach((group, groupIndex) => {
          const groupPath = `${boardPath}.groups.${groupIndex}`;
          if (
            !isRecord(group) ||
            !isNonEmptyBoundedString(group.id) ||
            groupIds.has(group.id) ||
            !isNonEmptyBoundedString(group.label, 512) ||
            !Array.isArray(group.nodeIds) ||
            group.nodeIds.some((nid) => !isNonEmptyBoundedString(nid) || !nodeKinds.has(nid))
          ) {
            diagnostics.push({ code, message: 'invalid spatial canvas group', path: groupPath });
          } else {
            groupIds.add(group.id);
          }
        });
      }
    }

    if (board.storyboard !== undefined) {
      diagnostics.push(
        ...validateStoryboardData(board.storyboard, assets, `${boardPath}.storyboard`, code),
      );
    }
  });

  if (!boardIds.has(value.activeBoardId)) {
    diagnostics.push({
      code,
      message: `activeBoardId "${value.activeBoardId}" does not match any board`,
      path: `${path}.activeBoardId`,
    });
  }

  return diagnostics;
}
