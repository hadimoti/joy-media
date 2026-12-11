import { validateJoyProjectV1 } from '@joy-media/project-schema';
import type {
  JoyProjectV1,
  SpatialCanvasBoardV1,
  SpatialCanvasDocumentV1,
  SpatialCanvasEdgeRelationV1,
  SpatialCanvasEdgeV1,
  SpatialCanvasGroupV1,
  SpatialCanvasNodeV1,
  SpatialCanvasViewportV1,
} from '@joy-media/project-schema';
import { duplicateStoryboardAsTemplate } from './storyboard-commands.js';

export type SpatialCanvasCommand =
  | {
      readonly type: 'spatialCanvas.board.create';
      readonly payload: {
        readonly board: SpatialCanvasBoardV1;
        readonly setActive?: boolean;
        readonly index?: number;
      };
    }
  | {
      readonly type: 'spatialCanvas.board.remove';
      readonly payload: {
        readonly boardId: string;
        readonly nextActiveBoardId?: string;
      };
    }
  | {
      readonly type: 'spatialCanvas.board.setActive';
      readonly payload: { readonly boardId: string };
    }
  | {
      readonly type: 'spatialCanvas.board.rename';
      readonly payload: { readonly boardId: string; readonly name: string };
    }
  | {
      readonly type: 'spatialCanvas.board.setViewport';
      readonly payload: { readonly boardId: string; readonly viewport: SpatialCanvasViewportV1 };
    }
  | {
      readonly type: 'spatialCanvas.board.duplicate';
      readonly payload: {
        readonly sourceBoardId: string;
        readonly newBoard: SpatialCanvasBoardV1;
        readonly setActive?: boolean;
      };
    }
  | {
      readonly type: 'spatialCanvas.board.replace';
      readonly payload: { readonly boardId: string; readonly board: SpatialCanvasBoardV1 };
    }
  | {
      readonly type: 'spatialCanvas.node.upsert';
      readonly payload: {
        readonly boardId: string;
        readonly node: SpatialCanvasNodeV1;
        readonly bumpVersion?: boolean;
      };
    }
  | {
      readonly type: 'spatialCanvas.node.remove';
      readonly payload: { readonly boardId: string; readonly nodeId: string };
    }
  | {
      readonly type: 'spatialCanvas.node.restore';
      readonly payload: {
        readonly boardId: string;
        readonly node: SpatialCanvasNodeV1;
        readonly index: number;
        readonly edges: readonly SpatialCanvasEdgeV1[];
        readonly groupIds: readonly string[];
      };
    }
  | {
      readonly type: 'spatialCanvas.edge.connect';
      readonly payload: { readonly boardId: string; readonly edge: SpatialCanvasEdgeV1 };
    }
  | {
      readonly type: 'spatialCanvas.edge.disconnect';
      readonly payload: { readonly boardId: string; readonly edgeId: string };
    }
  | {
      readonly type: 'spatialCanvas.edge.sync';
      readonly payload: {
        readonly boardId: string;
        readonly edgeId: string;
        readonly syncedUpstreamVersion?: number;
      };
    }
  | {
      readonly type: 'spatialCanvas.group.upsert';
      readonly payload: { readonly boardId: string; readonly group: SpatialCanvasGroupV1 };
    }
  | {
      readonly type: 'spatialCanvas.group.remove';
      readonly payload: { readonly boardId: string; readonly groupId: string };
    };

export interface SpatialCanvasEdgeStaleness {
  readonly edgeId: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly relation: SpatialCanvasEdgeRelationV1;
  readonly upstreamVersion: number;
  readonly syncedUpstreamVersion: number;
  readonly stale: boolean;
}

export interface SpatialCanvasNodeStalenessReason {
  readonly edgeId: string;
  readonly upstreamNodeId: string;
  readonly upstreamVersion: number;
  readonly syncedVersion: number;
  readonly direct: boolean;
}

export interface SpatialCanvasNodeStaleness {
  readonly nodeId: string;
  readonly stale: boolean;
  readonly directStale: boolean;
  readonly transitiveStale: boolean;
  readonly reasons: readonly SpatialCanvasNodeStalenessReason[];
}

export interface SpatialCanvasBoardStaleness {
  readonly boardId: string;
  readonly hasStale: boolean;
  readonly edges: Readonly<Record<string, SpatialCanvasEdgeStaleness>>;
  readonly nodes: Readonly<Record<string, SpatialCanvasNodeStaleness>>;
}

/**
 * Computes direct and transitive staleness for every edge and node on a board.
 * An edge is stale whenever its upstream node's version differs from `syncedUpstreamVersion`.
 */
export function computeSpatialCanvasStaleness(
  board: SpatialCanvasBoardV1,
): SpatialCanvasBoardStaleness {
  const nodesById = new Map(board.nodes.map((node) => [node.id, node]));
  const edges: Record<string, SpatialCanvasEdgeStaleness> = {};
  const directReasonsByNode = new Map<string, SpatialCanvasNodeStalenessReason[]>();
  const outgoing = new Map<string, string[]>();

  for (const node of board.nodes) {
    directReasonsByNode.set(node.id, []);
    outgoing.set(node.id, []);
  }

  for (const edge of board.edges) {
    const fromNode = nodesById.get(edge.fromNodeId);
    const upstreamVersion = fromNode?.version ?? 0;
    const stale = fromNode !== undefined && upstreamVersion !== edge.syncedUpstreamVersion;
    edges[edge.id] = {
      edgeId: edge.id,
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      relation: edge.relation,
      upstreamVersion,
      syncedUpstreamVersion: edge.syncedUpstreamVersion,
      stale,
    };
    outgoing.get(edge.fromNodeId)?.push(edge.toNodeId);
    if (stale) {
      directReasonsByNode.get(edge.toNodeId)?.push({
        edgeId: edge.id,
        upstreamNodeId: edge.fromNodeId,
        upstreamVersion,
        syncedVersion: edge.syncedUpstreamVersion,
        direct: true,
      });
    }
  }

  const transitiveReasonsByNode = new Map<string, SpatialCanvasNodeStalenessReason[]>(
    board.nodes.map((node) => [node.id, [...(directReasonsByNode.get(node.id) ?? [])]]),
  );

  // Propagate direct staleness reasons along outgoing edges.
  const queue: string[] = [];
  for (const node of board.nodes) {
    if ((directReasonsByNode.get(node.id)?.length ?? 0) > 0) queue.push(node.id);
  }
  const visitedPropagations = new Set<string>();
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const currentReasons = transitiveReasonsByNode.get(currentId) ?? [];
    for (const nextId of outgoing.get(currentId) ?? []) {
      const targetReasons = transitiveReasonsByNode.get(nextId) ?? [];
      let added = false;
      for (const reason of currentReasons) {
        const key = `${nextId}:${reason.edgeId}:${reason.upstreamNodeId}`;
        if (visitedPropagations.has(key)) continue;
        visitedPropagations.add(key);
        if (
          !targetReasons.some(
            (existing) =>
              existing.edgeId === reason.edgeId &&
              existing.upstreamNodeId === reason.upstreamNodeId,
          )
        ) {
          targetReasons.push({ ...reason, direct: false });
          added = true;
        }
      }
      if (added) queue.push(nextId);
    }
  }

  const nodes: Record<string, SpatialCanvasNodeStaleness> = {};
  let hasStale = false;
  for (const node of board.nodes) {
    const directReasons = directReasonsByNode.get(node.id) ?? [];
    const allReasons = transitiveReasonsByNode.get(node.id) ?? [];
    const directStale = directReasons.length > 0;
    const transitiveStale = allReasons.some((reason) => !reason.direct);
    const stale = allReasons.length > 0;
    if (stale) hasStale = true;
    nodes[node.id] = {
      nodeId: node.id,
      stale,
      directStale,
      transitiveStale,
      reasons: allReasons,
    };
  }

  return { boardId: board.id, hasStale, edges, nodes };
}

/**
 * Duplicate a spatial canvas board as an independent reusable template:
 * mints fresh node/edge/group/storyboard IDs while retaining canonical asset IDs,
 * character continuity attribution/provenance, viewport, and unknown extra fields.
 */
export function buildDuplicateSpatialCanvasBoard(options: {
  readonly sourceBoard: SpatialCanvasBoardV1;
  readonly newBoardId: string;
  readonly newName: string;
  readonly mintId?: (
    kind: 'node' | 'edge' | 'group' | 'card',
    oldId: string,
    index: number,
  ) => string;
}): SpatialCanvasBoardV1 {
  const { sourceBoard, newBoardId, newName } = options;
  const mintId =
    options.mintId ??
    ((kind: 'node' | 'edge' | 'group' | 'card', oldId: string, index: number) =>
      `${newBoardId}-${kind}-${index + 1}-${oldId}`);

  const storyboardCopy =
    sourceBoard.storyboard === undefined
      ? undefined
      : duplicateStoryboardAsTemplate(sourceBoard.storyboard, {
          newBoardId: `${newBoardId}-storyboard`,
          newName,
          mintCardId: (card, index) => mintId('card', card.id, index),
        });

  const nodeIdMap = new Map<string, string>();
  sourceBoard.nodes.forEach((node, index) => {
    nodeIdMap.set(node.id, mintId('node', node.id, index));
  });

  const groupIdMap = new Map<string, string>();
  sourceBoard.groups?.forEach((group, index) => {
    groupIdMap.set(group.id, mintId('group', group.id, index));
  });

  const duplicatedNodes: SpatialCanvasNodeV1[] = sourceBoard.nodes.map((node) => {
    const freshId = nodeIdMap.get(node.id)!;
    let nextTimeRef = node.timeRef;
    if (node.timeRef !== undefined) {
      const {
        clipId: _clipId,
        trackId: _trackId,
        compositionId: _compId,
        ...preservedTimeRef
      } = node.timeRef;
      void _clipId;
      void _trackId;
      void _compId;
      nextTimeRef = preservedTimeRef;
    }
    const mappedGroupId = node.groupId !== undefined ? groupIdMap.get(node.groupId) : undefined;
    const mappedCardId =
      node.storyboardCardId !== undefined
        ? storyboardCopy?.cardIdMap.get(node.storyboardCardId)
        : undefined;
    return {
      ...node,
      id: freshId,
      templateOriginNodeId: node.id,
      ...(nextTimeRef === undefined ? {} : { timeRef: nextTimeRef }),
      ...(mappedGroupId !== undefined ? { groupId: mappedGroupId } : {}),
      ...(mappedCardId !== undefined ? { storyboardCardId: mappedCardId } : {}),
      ...(node.characterAttribution === undefined
        ? {}
        : { characterAttribution: { ...node.characterAttribution } }),
      ...(node.characterRefs === undefined
        ? {}
        : {
            characterRefs: node.characterRefs.map((ref) => ({
              ...ref,
              ...(ref.attribution === undefined ? {} : { attribution: { ...ref.attribution } }),
            })),
          }),
    };
  });

  const duplicatedEdges: SpatialCanvasEdgeV1[] = sourceBoard.edges.map((edge, index) => ({
    ...edge,
    id: mintId('edge', edge.id, index),
    fromNodeId: nodeIdMap.get(edge.fromNodeId) ?? edge.fromNodeId,
    toNodeId: nodeIdMap.get(edge.toNodeId) ?? edge.toNodeId,
  }));

  const duplicatedGroups: readonly SpatialCanvasGroupV1[] | undefined = sourceBoard.groups?.map(
    (group) => ({
      ...group,
      id: groupIdMap.get(group.id) ?? group.id,
      nodeIds: group.nodeIds.map((nid) => nodeIdMap.get(nid) ?? nid),
    }),
  );

  return {
    ...sourceBoard,
    id: newBoardId,
    name: newName,
    templateSourceBoardId: sourceBoard.id,
    viewport: { ...sourceBoard.viewport },
    nodes: duplicatedNodes,
    edges: duplicatedEdges,
    ...(duplicatedGroups === undefined ? {} : { groups: duplicatedGroups }),
    ...(storyboardCopy === undefined ? {} : { storyboard: storyboardCopy.board }),
  };
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return (
    keysA.length === keysB.length &&
    keysA.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        sameJsonValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}

function nodeSemanticFieldsChanged(
  previous: SpatialCanvasNodeV1,
  next: SpatialCanvasNodeV1,
): boolean {
  const semantic = (node: SpatialCanvasNodeV1) => {
    const { x: _x, y: _y, width: _w, height: _h, groupId: _g, version: _v, ...rest } = node;
    void _x;
    void _y;
    void _w;
    void _h;
    void _g;
    void _v;
    return rest;
  };
  return !sameJsonValue(semantic(previous), semantic(next));
}

function requireCanvas(project: JoyProjectV1): SpatialCanvasDocumentV1 {
  const canvas = project.spatialCanvas;
  if (canvas === undefined || canvas.version !== 1) {
    throw new RangeError('missing version 1 spatialCanvas');
  }
  return canvas;
}

function requireBoard(
  canvas: SpatialCanvasDocumentV1,
  boardId: string,
): { readonly board: SpatialCanvasBoardV1; readonly index: number } {
  const index = canvas.boards.findIndex((b) => b.id === boardId);
  const board = canvas.boards[index];
  if (board === undefined) {
    throw new RangeError(`spatial canvas board "${boardId}" does not exist`);
  }
  return { board, index };
}

function replaceBoard(
  project: JoyProjectV1,
  canvas: SpatialCanvasDocumentV1,
  boardId: string,
  nextBoard: SpatialCanvasBoardV1,
): JoyProjectV1 {
  return {
    ...project,
    spatialCanvas: {
      ...canvas,
      boards: canvas.boards.map((board) => (board.id === boardId ? nextBoard : board)),
    },
  };
}

function validateSpatialCanvasResult(project: JoyProjectV1): void {
  const diagnostics = validateJoyProjectV1(project).filter(
    (d) => d.code === 'PROJECT_SCHEMA_V1_SPATIAL_CANVAS',
  );
  if (diagnostics.length > 0) {
    throw new RangeError(`invalid spatialCanvas result: ${diagnostics[0]!.message}`);
  }
}

export function applySpatialCanvasCommand(
  project: JoyProjectV1,
  command: SpatialCanvasCommand,
): { readonly project: JoyProjectV1; readonly inverse: SpatialCanvasCommand } {
  if (
    project.spatialCanvas !== undefined &&
    validateJoyProjectV1(project).some((d) => d.code === 'PROJECT_SCHEMA_V1_SPATIAL_CANVAS')
  ) {
    throw new RangeError('invalid version 1 spatialCanvas');
  }

  let nextProject: JoyProjectV1;
  let inverse: SpatialCanvasCommand;

  switch (command.type) {
    case 'spatialCanvas.board.create': {
      const { board, setActive = false, index } = command.payload;
      const canvas = project.spatialCanvas;
      if (canvas === undefined) {
        nextProject = {
          ...project,
          spatialCanvas: {
            version: 1,
            activeBoardId: board.id,
            boards: [board],
          },
        };
        inverse = { type: 'spatialCanvas.board.remove', payload: { boardId: board.id } };
      } else {
        if (canvas.boards.some((b) => b.id === board.id)) {
          throw new RangeError(`spatial canvas board "${board.id}" already exists`);
        }
        const insertAt = index ?? canvas.boards.length;
        const boards = [
          ...canvas.boards.slice(0, insertAt),
          board,
          ...canvas.boards.slice(insertAt),
        ];
        nextProject = {
          ...project,
          spatialCanvas: {
            ...canvas,
            activeBoardId: setActive ? board.id : canvas.activeBoardId,
            boards,
          },
        };
        inverse = {
          type: 'spatialCanvas.board.remove',
          payload: { boardId: board.id, nextActiveBoardId: canvas.activeBoardId },
        };
      }
      break;
    }

    case 'spatialCanvas.board.remove': {
      const canvas = requireCanvas(project);
      const { boardId, nextActiveBoardId } = command.payload;
      const { board, index } = requireBoard(canvas, boardId);
      const remaining = canvas.boards.filter((b) => b.id !== boardId);
      if (remaining.length === 0) {
        const { spatialCanvas: _removed, ...rest } = project;
        void _removed;
        nextProject = rest;
        inverse = {
          type: 'spatialCanvas.board.create',
          payload: { board, setActive: true, index },
        };
      } else {
        const activeBoardId =
          canvas.activeBoardId === boardId
            ? (nextActiveBoardId ?? remaining[0]!.id)
            : canvas.activeBoardId;
        nextProject = {
          ...project,
          spatialCanvas: { ...canvas, activeBoardId, boards: remaining },
        };
        inverse = {
          type: 'spatialCanvas.board.create',
          payload: {
            board,
            setActive: canvas.activeBoardId === boardId,
            index,
          },
        };
      }
      break;
    }

    case 'spatialCanvas.board.setActive': {
      const canvas = requireCanvas(project);
      requireBoard(canvas, command.payload.boardId);
      const previousActiveBoardId = canvas.activeBoardId;
      nextProject = {
        ...project,
        spatialCanvas: { ...canvas, activeBoardId: command.payload.boardId },
      };
      inverse = {
        type: 'spatialCanvas.board.setActive',
        payload: { boardId: previousActiveBoardId },
      };
      break;
    }

    case 'spatialCanvas.board.rename': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      nextProject = replaceBoard(project, canvas, board.id, {
        ...board,
        name: command.payload.name,
      });
      inverse = {
        type: 'spatialCanvas.board.rename',
        payload: { boardId: board.id, name: board.name },
      };
      break;
    }

    case 'spatialCanvas.board.setViewport': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      nextProject = replaceBoard(project, canvas, board.id, {
        ...board,
        viewport: { ...command.payload.viewport },
      });
      inverse = {
        type: 'spatialCanvas.board.setViewport',
        payload: { boardId: board.id, viewport: { ...board.viewport } },
      };
      break;
    }

    case 'spatialCanvas.board.duplicate': {
      const canvas = requireCanvas(project);
      requireBoard(canvas, command.payload.sourceBoardId);
      const { newBoard, setActive = false } = command.payload;
      if (canvas.boards.some((b) => b.id === newBoard.id)) {
        throw new RangeError(`spatial canvas board "${newBoard.id}" already exists`);
      }
      nextProject = {
        ...project,
        spatialCanvas: {
          ...canvas,
          activeBoardId: setActive ? newBoard.id : canvas.activeBoardId,
          boards: [...canvas.boards, newBoard],
        },
      };
      inverse = {
        type: 'spatialCanvas.board.remove',
        payload: { boardId: newBoard.id, nextActiveBoardId: canvas.activeBoardId },
      };
      break;
    }

    case 'spatialCanvas.board.replace': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      if (command.payload.board.id !== command.payload.boardId) {
        throw new RangeError('replacement board id must match target boardId');
      }
      nextProject = replaceBoard(project, canvas, board.id, command.payload.board);
      inverse = {
        type: 'spatialCanvas.board.replace',
        payload: { boardId: board.id, board },
      };
      break;
    }

    case 'spatialCanvas.node.upsert': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const { node, bumpVersion } = command.payload;
      const existingIndex = board.nodes.findIndex((n) => n.id === node.id);
      if (existingIndex < 0) {
        nextProject = replaceBoard(project, canvas, board.id, {
          ...board,
          nodes: [...board.nodes, node],
        });
        inverse = {
          type: 'spatialCanvas.node.remove',
          payload: { boardId: board.id, nodeId: node.id },
        };
      } else {
        const previous = board.nodes[existingIndex]!;
        const shouldBump =
          bumpVersion === true ||
          (bumpVersion !== false &&
            node.version === previous.version &&
            nodeSemanticFieldsChanged(previous, node));
        const nextNode: SpatialCanvasNodeV1 = shouldBump
          ? { ...node, version: previous.version + 1 }
          : node;
        nextProject = replaceBoard(project, canvas, board.id, {
          ...board,
          nodes: board.nodes.map((candidate, idx) =>
            idx === existingIndex ? nextNode : candidate,
          ),
        });
        inverse = {
          type: 'spatialCanvas.node.upsert',
          payload: { boardId: board.id, node: previous, bumpVersion: false },
        };
      }
      break;
    }

    case 'spatialCanvas.node.remove': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const index = board.nodes.findIndex((n) => n.id === command.payload.nodeId);
      const node = board.nodes[index];
      if (node === undefined) {
        throw new RangeError(`spatial canvas node "${command.payload.nodeId}" does not exist`);
      }
      const detachedEdges = board.edges.filter(
        (edge) => edge.fromNodeId === node.id || edge.toNodeId === node.id,
      );
      const groupIds = (board.groups ?? [])
        .filter((group) => group.nodeIds.includes(node.id))
        .map((group) => group.id);
      const nextGroups = board.groups?.map((group) => ({
        ...group,
        nodeIds: group.nodeIds.filter((id) => id !== node.id),
      }));
      nextProject = replaceBoard(project, canvas, board.id, {
        ...board,
        nodes: board.nodes.filter((n) => n.id !== node.id),
        edges: board.edges.filter((edge) => !detachedEdges.includes(edge)),
        ...(nextGroups === undefined ? {} : { groups: nextGroups }),
      });
      inverse = {
        type: 'spatialCanvas.node.restore',
        payload: { boardId: board.id, node, index, edges: detachedEdges, groupIds },
      };
      break;
    }

    case 'spatialCanvas.node.restore': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const { node, index, edges, groupIds } = command.payload;
      if (board.nodes.some((n) => n.id === node.id)) {
        throw new RangeError(`spatial canvas node "${node.id}" already exists`);
      }
      const nodes = [...board.nodes.slice(0, index), node, ...board.nodes.slice(index)];
      const groupSet = new Set(groupIds);
      const nextGroups = board.groups?.map((group) =>
        groupSet.has(group.id) && !group.nodeIds.includes(node.id)
          ? { ...group, nodeIds: [...group.nodeIds, node.id] }
          : group,
      );
      nextProject = replaceBoard(project, canvas, board.id, {
        ...board,
        nodes,
        edges: [...board.edges, ...edges],
        ...(nextGroups === undefined ? {} : { groups: nextGroups }),
      });
      inverse = {
        type: 'spatialCanvas.node.remove',
        payload: { boardId: board.id, nodeId: node.id },
      };
      break;
    }

    case 'spatialCanvas.edge.connect': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const { edge } = command.payload;
      if (board.edges.some((candidate) => candidate.id === edge.id)) {
        throw new RangeError(`spatial canvas edge "${edge.id}" already exists`);
      }
      nextProject = replaceBoard(project, canvas, board.id, {
        ...board,
        edges: [...board.edges, edge],
      });
      inverse = {
        type: 'spatialCanvas.edge.disconnect',
        payload: { boardId: board.id, edgeId: edge.id },
      };
      break;
    }

    case 'spatialCanvas.edge.disconnect': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const edge = board.edges.find((candidate) => candidate.id === command.payload.edgeId);
      if (edge === undefined) {
        throw new RangeError(`spatial canvas edge "${command.payload.edgeId}" does not exist`);
      }
      nextProject = replaceBoard(project, canvas, board.id, {
        ...board,
        edges: board.edges.filter((candidate) => candidate.id !== edge.id),
      });
      inverse = {
        type: 'spatialCanvas.edge.connect',
        payload: { boardId: board.id, edge },
      };
      break;
    }

    case 'spatialCanvas.edge.sync': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const edge = board.edges.find((candidate) => candidate.id === command.payload.edgeId);
      if (edge === undefined) {
        throw new RangeError(`spatial canvas edge "${command.payload.edgeId}" does not exist`);
      }
      const fromNode = board.nodes.find((candidate) => candidate.id === edge.fromNodeId);
      if (fromNode === undefined) {
        throw new RangeError(`spatial canvas source node "${edge.fromNodeId}" does not exist`);
      }
      const targetVersion = command.payload.syncedUpstreamVersion ?? fromNode.version;
      nextProject = replaceBoard(project, canvas, board.id, {
        ...board,
        edges: board.edges.map((candidate) =>
          candidate.id === edge.id
            ? { ...candidate, syncedUpstreamVersion: targetVersion }
            : candidate,
        ),
      });
      inverse = {
        type: 'spatialCanvas.edge.sync',
        payload: {
          boardId: board.id,
          edgeId: edge.id,
          syncedUpstreamVersion: edge.syncedUpstreamVersion,
        },
      };
      break;
    }

    case 'spatialCanvas.group.upsert': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const { group } = command.payload;
      const existing = board.groups ?? [];
      const idx = existing.findIndex((g) => g.id === group.id);
      if (idx < 0) {
        nextProject = replaceBoard(project, canvas, board.id, {
          ...board,
          groups: [...existing, group],
        });
        inverse = {
          type: 'spatialCanvas.group.remove',
          payload: { boardId: board.id, groupId: group.id },
        };
      } else {
        const previous = existing[idx]!;
        nextProject = replaceBoard(project, canvas, board.id, {
          ...board,
          groups: existing.map((candidate, i) => (i === idx ? group : candidate)),
        });
        inverse = {
          type: 'spatialCanvas.group.upsert',
          payload: { boardId: board.id, group: previous },
        };
      }
      break;
    }

    case 'spatialCanvas.group.remove': {
      const canvas = requireCanvas(project);
      const { board } = requireBoard(canvas, command.payload.boardId);
      const existing = board.groups ?? [];
      const group = existing.find((g) => g.id === command.payload.groupId);
      if (group === undefined) {
        throw new RangeError(`spatial canvas group "${command.payload.groupId}" does not exist`);
      }
      const remaining = existing.filter((g) => g.id !== group.id);
      const { groups: _oldGroups, ...boardWithoutGroups } = board;
      void _oldGroups;
      nextProject = replaceBoard(
        project,
        canvas,
        board.id,
        remaining.length === 0 ? boardWithoutGroups : { ...board, groups: remaining },
      );
      inverse = {
        type: 'spatialCanvas.group.upsert',
        payload: { boardId: board.id, group },
      };
      break;
    }
  }

  validateSpatialCanvasResult(nextProject);
  return { project: nextProject, inverse };
}
