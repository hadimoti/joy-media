/**
 * CANVAS-01-T3: Reusable spatial canvas / storyboard workflow compilation,
 * staleness detection, deterministic offline execution, and CLI receipts.
 */

import type { JoyWorkflow, WorkflowNode, WorkflowNodeCategory } from './definition.js';
import { WORKFLOW_FORMAT_VERSION } from './definition.js';
import { canonicalJson } from './run-key.js';
import type { NodeHandler, RunCheckpoint } from './runtime.js';
import { WorkflowEngineError, executeWorkflow } from './runtime.js';
import { sha256Hex } from './sha256.js';

export type CanvasWorkflowNodeKind =
  | 'card'
  | 'group'
  | 'note'
  | 'text'
  | 'still'
  | 'reference-image'
  | 'video'
  | 'audio'
  | 'character'
  | 'shot'
  | 'timeline-cut';

export type CanvasWorkflowEdgeRelation =
  | 'note-to-reference'
  | 'reference-to-shot'
  | 'shot-to-cut'
  | 'audio-to-shot'
  | 'video-to-shot'
  | 'text-to-shot'
  | 'character-to-shot'
  | 'dependency';

export interface CanvasWorkflowCharacterAttribution {
  readonly sourceAssetId?: string;
  readonly sourceTitle?: string;
  readonly author?: string;
  readonly license?: string;
  readonly provenance?: string;
}

export interface CanvasWorkflowCharacterRef {
  readonly characterId: string;
  readonly assetId: string;
  readonly label: string;
  readonly attribution?: CanvasWorkflowCharacterAttribution;
}

export interface CanvasWorkflowTimeRef {
  readonly compositionId?: string;
  readonly trackId?: string;
  readonly clipId?: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly durationRational?: { readonly num: number; readonly den: number };
}

export interface CanvasWorkflowNode {
  readonly id: string;
  readonly kind: CanvasWorkflowNodeKind;
  readonly title: string;
  readonly body?: string;
  readonly version: number;
  readonly assetId?: string;
  readonly timeRef?: CanvasWorkflowTimeRef;
  readonly characterId?: string;
  readonly characterAttribution?: CanvasWorkflowCharacterAttribution;
  readonly characterRefs?: readonly CanvasWorkflowCharacterRef[];
  readonly storyboardCardId?: string;
  readonly deterministic?: boolean;
}

export interface CanvasWorkflowEdge {
  readonly id: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly relation: CanvasWorkflowEdgeRelation;
  readonly syncedUpstreamVersion: number;
}

export interface CanvasWorkflowBoard {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly nodes: readonly CanvasWorkflowNode[];
  readonly edges: readonly CanvasWorkflowEdge[];
}

export interface CanvasEdgeStaleness {
  readonly edgeId: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly relation: CanvasWorkflowEdgeRelation;
  readonly upstreamVersion: number;
  readonly syncedUpstreamVersion: number;
  readonly stale: boolean;
}

export interface CanvasNodeStaleness {
  readonly nodeId: string;
  readonly stale: boolean;
  readonly directStale: boolean;
  readonly transitiveStale: boolean;
  readonly staleDependencies: readonly {
    readonly edgeId: string;
    readonly upstreamNodeId: string;
    readonly upstreamVersion: number;
    readonly syncedVersion: number;
    readonly direct: boolean;
  }[];
}

export interface CanvasStalenessReport {
  readonly boardId: string;
  readonly hasStale: boolean;
  readonly staleNodeIds: readonly string[];
  readonly edges: Readonly<Record<string, CanvasEdgeStaleness>>;
  readonly nodes: Readonly<Record<string, CanvasNodeStaleness>>;
}

export interface CanvasExecutionOptions {
  readonly board: CanvasWorkflowBoard;
  readonly runId: string;
  readonly projectRevision: string;
  readonly workflowInputs?: unknown;
  readonly resumeFrom?: RunCheckpoint;
  readonly reuseNondeterministic?: boolean;
  readonly failOnStale?: boolean;
  readonly extraHandlers?: Readonly<Record<string, NodeHandler>>;
}

export interface CanvasExecutionReceipt {
  readonly schemaVersion: 1;
  readonly offline: true;
  readonly boardId: string;
  readonly boardName: string;
  readonly runId: string;
  readonly projectRevision: string;
  readonly order: readonly string[];
  readonly executedNodeIds: readonly string[];
  readonly reusedNodeIds: readonly string[];
  readonly staleNodeIds: readonly string[];
  readonly nodeOutputs: Readonly<Record<string, unknown>>;
  readonly timelineCuts: readonly {
    readonly nodeId: string;
    readonly title: string;
    readonly timeRef: CanvasWorkflowTimeRef | null;
    readonly upstreamInputs: readonly string[];
  }[];
  readonly characterAttribution: readonly {
    readonly nodeId: string;
    readonly characterId?: string;
    readonly assetId?: string;
    readonly attribution?: CanvasWorkflowCharacterAttribution;
    readonly refs?: readonly CanvasWorkflowCharacterRef[];
  }[];
  readonly receiptDigest: string;
}

export interface CanvasExecutionResult {
  readonly workflow: JoyWorkflow;
  readonly staleness: CanvasStalenessReport;
  readonly checkpoint: RunCheckpoint;
  readonly receipt: CanvasExecutionReceipt;
}

const VALID_NODE_KINDS = new Set<CanvasWorkflowNodeKind>([
  'card',
  'group',
  'note',
  'text',
  'still',
  'reference-image',
  'video',
  'audio',
  'character',
  'shot',
  'timeline-cut',
]);

const ALLOWED_TARGET_KINDS: Readonly<
  Record<CanvasWorkflowNodeKind, readonly CanvasWorkflowNodeKind[]>
> = {
  note: ['still', 'reference-image', 'shot', 'video', 'audio', 'text', 'card', 'note'],
  text: ['still', 'reference-image', 'shot', 'video', 'audio', 'card', 'note', 'timeline-cut'],
  character: ['still', 'reference-image', 'shot', 'video', 'card'],
  still: ['shot', 'video', 'card', 'timeline-cut'],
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
    CanvasWorkflowEdgeRelation,
    {
      readonly from: readonly CanvasWorkflowNodeKind[];
      readonly to: readonly CanvasWorkflowNodeKind[];
    }
  >
> = {
  'note-to-reference': { from: ['note', 'text'], to: ['still', 'reference-image', 'shot', 'card'] },
  'reference-to-shot': {
    from: ['still', 'reference-image', 'character', 'note', 'text'],
    to: ['shot', 'video', 'card'],
  },
  'shot-to-cut': {
    from: ['shot', 'video', 'audio', 'still', 'reference-image', 'card'],
    to: ['timeline-cut', 'shot'],
  },
  'audio-to-shot': { from: ['audio', 'note', 'text'], to: ['shot', 'timeline-cut', 'card'] },
  'video-to-shot': {
    from: ['video', 'still', 'reference-image'],
    to: ['shot', 'timeline-cut', 'card'],
  },
  'text-to-shot': {
    from: ['text', 'note'],
    to: ['shot', 'still', 'reference-image', 'timeline-cut', 'card'],
  },
  'character-to-shot': {
    from: ['character', 'still', 'reference-image'],
    to: ['shot', 'video', 'card', 'still', 'reference-image'],
  },
  dependency: {
    from: [...VALID_NODE_KINDS].filter((k) => k !== 'timeline-cut'),
    to: [...VALID_NODE_KINDS],
  },
};

export function isCanvasEdgeCompatible(
  fromKind: CanvasWorkflowNodeKind,
  toKind: CanvasWorkflowNodeKind,
  relation: CanvasWorkflowEdgeRelation,
): boolean {
  if (!ALLOWED_TARGET_KINDS[fromKind].includes(toKind)) return false;
  const rule = RELATION_ENDPOINT_RULES[relation];
  return rule.from.includes(fromKind) && rule.to.includes(toKind);
}

function nodeTypeForKind(kind: CanvasWorkflowNodeKind): {
  readonly category: WorkflowNodeCategory;
  readonly type: string;
} {
  switch (kind) {
    case 'note':
      return { category: 'input', type: 'canvas.note' };
    case 'text':
      return { category: 'input', type: 'canvas.text' };
    case 'still':
    case 'reference-image':
      return { category: 'input', type: 'canvas.still' };
    case 'video':
      return { category: 'input', type: 'canvas.video' };
    case 'audio':
      return { category: 'input', type: 'canvas.audio' };
    case 'character':
      return { category: 'input', type: 'canvas.character' };
    case 'card':
      return { category: 'transform', type: 'canvas.card' };
    case 'group':
      return { category: 'control', type: 'canvas.group' };
    case 'shot':
      return { category: 'editor', type: 'canvas.shot' };
    case 'timeline-cut':
      return { category: 'output', type: 'canvas.timelineCut' };
  }
}

export function validateCanvasWorkflowBoard(board: CanvasWorkflowBoard): {
  readonly order: readonly string[];
} {
  if (board.id.trim() === '' || board.name.trim() === '') {
    throw new WorkflowEngineError(
      'canvas/invalid-board',
      'canvas board id and name must be non-empty',
    );
  }
  const byId = new Map<string, CanvasWorkflowNode>();
  for (const node of board.nodes) {
    if (node.id.trim() === '') {
      throw new WorkflowEngineError('canvas/empty-node-id', 'canvas node id must be non-empty');
    }
    if (byId.has(node.id)) {
      throw new WorkflowEngineError(
        'canvas/duplicate-node-id',
        `duplicate canvas node "${node.id}"`,
      );
    }
    if (!VALID_NODE_KINDS.has(node.kind)) {
      throw new WorkflowEngineError(
        'canvas/unknown-node-kind',
        `unknown canvas node kind "${String(node.kind)}"`,
      );
    }
    byId.set(node.id, node);
  }

  const edgeIds = new Set<string>();
  const seenPairs = new Set<string>();
  const indegree = new Map<string, number>();
  const downstream = new Map<string, string[]>();
  for (const node of board.nodes) {
    indegree.set(node.id, 0);
    downstream.set(node.id, []);
  }

  for (const edge of board.edges) {
    if (edgeIds.has(edge.id)) {
      throw new WorkflowEngineError(
        'canvas/duplicate-edge-id',
        `duplicate canvas edge "${edge.id}"`,
      );
    }
    edgeIds.add(edge.id);
    const from = byId.get(edge.fromNodeId);
    const to = byId.get(edge.toNodeId);
    if (from === undefined || to === undefined) {
      throw new WorkflowEngineError(
        'canvas/unknown-edge-endpoint',
        `edge "${edge.id}" references an unknown node (${edge.fromNodeId} -> ${edge.toNodeId})`,
      );
    }
    if (edge.fromNodeId === edge.toNodeId) {
      throw new WorkflowEngineError('canvas/self-edge', `edge "${edge.id}" is a self-edge`);
    }
    const pairKey = `${edge.fromNodeId}\0${edge.toNodeId}`;
    if (seenPairs.has(pairKey)) {
      throw new WorkflowEngineError(
        'canvas/duplicate-edge',
        `duplicate connection ${edge.fromNodeId} -> ${edge.toNodeId}`,
      );
    }
    seenPairs.add(pairKey);
    if (!isCanvasEdgeCompatible(from.kind, to.kind, edge.relation)) {
      throw new WorkflowEngineError(
        'canvas/invalid-edge-type',
        `incompatible edge "${edge.id}": ${from.kind} -> ${to.kind} (${edge.relation})`,
      );
    }
    indegree.set(edge.toNodeId, (indegree.get(edge.toNodeId) ?? 0) + 1);
    downstream.get(edge.fromNodeId)?.push(edge.toNodeId);
  }

  const order: string[] = [];
  const ready = board.nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const next of downstream.get(id) ?? []) {
      const rem = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, rem);
      if (rem === 0) ready.push(next);
    }
  }
  if (order.length !== board.nodes.length) {
    const stuck = board.nodes.filter((n) => !order.includes(n.id)).map((n) => n.id);
    throw new WorkflowEngineError(
      'workflow/cycle',
      `canvas workflow graph contains a cycle involving: ${stuck.join(', ')}`,
    );
  }
  return { order };
}

export function detectCanvasStaleness(board: CanvasWorkflowBoard): CanvasStalenessReport {
  const nodesById = new Map(board.nodes.map((node) => [node.id, node]));
  const edges: Record<string, CanvasEdgeStaleness> = {};
  const directByNode = new Map<
    string,
    {
      edgeId: string;
      upstreamNodeId: string;
      upstreamVersion: number;
      syncedVersion: number;
      direct: boolean;
    }[]
  >();
  const outgoing = new Map<string, string[]>();

  for (const node of board.nodes) {
    directByNode.set(node.id, []);
    outgoing.set(node.id, []);
  }

  for (const edge of board.edges) {
    const from = nodesById.get(edge.fromNodeId);
    const upstreamVersion = from?.version ?? 0;
    const stale = from !== undefined && upstreamVersion !== edge.syncedUpstreamVersion;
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
      directByNode.get(edge.toNodeId)?.push({
        edgeId: edge.id,
        upstreamNodeId: edge.fromNodeId,
        upstreamVersion,
        syncedVersion: edge.syncedUpstreamVersion,
        direct: true,
      });
    }
  }

  const allByNode = new Map(
    board.nodes.map((node) => [node.id, [...(directByNode.get(node.id) ?? [])]]),
  );
  const queue = board.nodes
    .filter((node) => (directByNode.get(node.id)?.length ?? 0) > 0)
    .map((node) => node.id);
  const seen = new Set<string>();
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const currentDeps = allByNode.get(currentId) ?? [];
    for (const nextId of outgoing.get(currentId) ?? []) {
      const target = allByNode.get(nextId) ?? [];
      let changed = false;
      for (const dep of currentDeps) {
        const key = `${nextId}:${dep.edgeId}:${dep.upstreamNodeId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (
          !target.some(
            (item) => item.edgeId === dep.edgeId && item.upstreamNodeId === dep.upstreamNodeId,
          )
        ) {
          target.push({ ...dep, direct: false });
          changed = true;
        }
      }
      if (changed) queue.push(nextId);
    }
  }

  const nodes: Record<string, CanvasNodeStaleness> = {};
  const staleNodeIds: string[] = [];
  for (const node of board.nodes) {
    const direct = directByNode.get(node.id) ?? [];
    const deps = allByNode.get(node.id) ?? [];
    const stale = deps.length > 0;
    if (stale) staleNodeIds.push(node.id);
    nodes[node.id] = {
      nodeId: node.id,
      stale,
      directStale: direct.length > 0,
      transitiveStale: deps.some((d) => !d.direct),
      staleDependencies: deps,
    };
  }

  return {
    boardId: board.id,
    hasStale: staleNodeIds.length > 0,
    staleNodeIds,
    edges,
    nodes,
  };
}

export function compileCanvasBoardToWorkflow(board: CanvasWorkflowBoard): JoyWorkflow {
  validateCanvasWorkflowBoard(board);
  const incomingByNode = new Map<string, CanvasWorkflowEdge[]>();
  for (const node of board.nodes) incomingByNode.set(node.id, []);
  for (const edge of board.edges) incomingByNode.get(edge.toNodeId)?.push(edge);

  const nodes: WorkflowNode[] = board.nodes.map((node) => {
    const { category, type } = nodeTypeForKind(node.kind);
    const incoming = (incomingByNode.get(node.id) ?? []).map((edge) => ({
      edgeId: edge.id,
      fromNodeId: edge.fromNodeId,
      relation: edge.relation,
      syncedUpstreamVersion: edge.syncedUpstreamVersion,
    }));
    return {
      id: node.id,
      category,
      type,
      deterministic: node.deterministic ?? true,
      params: {
        kind: node.kind,
        title: node.title,
        version: node.version,
        ...(node.body === undefined ? {} : { body: node.body }),
        ...(node.assetId === undefined ? {} : { assetId: node.assetId }),
        ...(node.timeRef === undefined ? {} : { timeRef: node.timeRef }),
        ...(node.characterId === undefined ? {} : { characterId: node.characterId }),
        ...(node.characterAttribution === undefined
          ? {}
          : { characterAttribution: node.characterAttribution }),
        ...(node.characterRefs === undefined ? {} : { characterRefs: node.characterRefs }),
        ...(node.storyboardCardId === undefined ? {} : { storyboardCardId: node.storyboardCardId }),
        incoming,
      },
    };
  });

  return {
    formatVersion: WORKFLOW_FORMAT_VERSION,
    id: `canvas.${board.id}`,
    version: board.version ?? '1.0.0',
    name: board.name,
    inputs: {},
    outputs: {},
    nodes,
    edges: board.edges.map((edge) => ({ from: edge.fromNodeId, to: edge.toNodeId })),
    permissions: [],
    policy: {
      concurrency: 1,
      failure: 'stop',
      defaultRetry: { maxAttempts: 1, backoffMs: 0 },
    },
  };
}

export function createCanvasNodeHandlers(): Readonly<Record<string, NodeHandler>> {
  const deterministicNode: NodeHandler = (ctx) => {
    const upstreamIds = Object.keys(ctx.upstream).sort();
    const upstreamOutputs: Record<string, unknown> = {};
    for (const id of upstreamIds) {
      upstreamOutputs[id] = ctx.upstream[id];
    }
    const output = {
      offline: true,
      nodeId: ctx.node.id,
      nodeType: ctx.node.type,
      kind: ctx.node.params.kind,
      title: ctx.node.params.title,
      version: ctx.node.params.version,
      ...(ctx.node.params.body !== undefined ? { body: ctx.node.params.body } : {}),
      ...(ctx.node.params.assetId !== undefined ? { assetId: ctx.node.params.assetId } : {}),
      ...(ctx.node.params.timeRef !== undefined ? { timeRef: ctx.node.params.timeRef } : {}),
      ...(ctx.node.params.characterId !== undefined
        ? { characterId: ctx.node.params.characterId }
        : {}),
      ...(ctx.node.params.characterAttribution !== undefined
        ? { characterAttribution: ctx.node.params.characterAttribution }
        : {}),
      ...(ctx.node.params.characterRefs !== undefined
        ? { characterRefs: ctx.node.params.characterRefs }
        : {}),
      upstreamIds,
      upstream: upstreamOutputs,
    };
    return { ok: true, output };
  };

  return {
    'canvas.note': deterministicNode,
    'canvas.text': deterministicNode,
    'canvas.still': deterministicNode,
    'canvas.video': deterministicNode,
    'canvas.audio': deterministicNode,
    'canvas.character': deterministicNode,
    'canvas.card': deterministicNode,
    'canvas.group': deterministicNode,
    'canvas.shot': deterministicNode,
    'canvas.timelineCut': deterministicNode,
  };
}

export function executeCanvasWorkflow(options: CanvasExecutionOptions): CanvasExecutionResult {
  const { order } = validateCanvasWorkflowBoard(options.board);
  const staleness = detectCanvasStaleness(options.board);
  if (options.failOnStale === true && staleness.hasStale) {
    throw new WorkflowEngineError(
      'canvas/stale-inputs',
      `canvas board "${options.board.id}" has stale downstream nodes: ${staleness.staleNodeIds.join(', ')}`,
    );
  }
  const workflow = compileCanvasBoardToWorkflow(options.board);
  const handlers: Record<string, NodeHandler> = {
    ...createCanvasNodeHandlers(),
    ...(options.extraHandlers ?? {}),
  };
  const result = executeWorkflow({
    workflow,
    runId: options.runId,
    projectRevision: options.projectRevision,
    workflowInputs: options.workflowInputs ?? null,
    handlers,
    ...(options.resumeFrom === undefined ? {} : { resumeFrom: options.resumeFrom }),
    ...(options.reuseNondeterministic === undefined
      ? {}
      : { reuseNondeterministic: options.reuseNondeterministic }),
  });

  const nodeOutputs: Record<string, unknown> = {};
  for (const nodeId of order) {
    nodeOutputs[nodeId] = result.checkpoint.nodes[nodeId]?.output ?? null;
  }

  const timelineCuts = options.board.nodes
    .filter((node) => node.kind === 'timeline-cut')
    .map((node) => ({
      nodeId: node.id,
      title: node.title,
      timeRef: node.timeRef ?? null,
      upstreamInputs: options.board.edges
        .filter((edge) => edge.toNodeId === node.id)
        .map((edge) => edge.fromNodeId),
    }));

  const characterAttribution = options.board.nodes
    .filter(
      (node) =>
        node.characterId !== undefined ||
        node.characterAttribution !== undefined ||
        (node.characterRefs !== undefined && node.characterRefs.length > 0),
    )
    .map((node) => ({
      nodeId: node.id,
      ...(node.characterId === undefined ? {} : { characterId: node.characterId }),
      ...(node.assetId === undefined ? {} : { assetId: node.assetId }),
      ...(node.characterAttribution === undefined
        ? {}
        : { attribution: node.characterAttribution }),
      ...(node.characterRefs === undefined ? {} : { refs: node.characterRefs }),
    }));

  const receiptBody = {
    schemaVersion: 1 as const,
    offline: true as const,
    boardId: options.board.id,
    boardName: options.board.name,
    runId: options.runId,
    projectRevision: options.projectRevision,
    order,
    executedNodeIds: result.executedNodeIds,
    reusedNodeIds: result.reusedNodeIds,
    staleNodeIds: staleness.staleNodeIds,
    nodeOutputs,
    timelineCuts,
    characterAttribution,
  };
  const receiptDigest = sha256Hex(canonicalJson(receiptBody));
  const receipt: CanvasExecutionReceipt = {
    ...receiptBody,
    receiptDigest,
  };

  return {
    workflow,
    staleness,
    checkpoint: result.checkpoint,
    receipt,
  };
}
