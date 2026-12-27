import { useState } from 'react';
import type {
  AssetRecordV1,
  SpatialCanvasBoardV1,
  SpatialCanvasDocumentV1,
  SpatialCanvasEdgeRelationV1,
  SpatialCanvasNodeKindV1,
  SpatialCanvasNodeV1,
} from '@joy-media/project-schema';
import { isSpatialCanvasEdgeCompatible } from '@joy-media/project-schema';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import {
  buildDuplicateSpatialCanvasBoard,
  computeSpatialCanvasStaleness,
} from '@joy-media/property-system';
import { JOY_COLORS } from './theme.js';

export interface SpatialCanvasEditorProps {
  readonly document: SpatialCanvasDocumentV1 | undefined;
  readonly assets?: Readonly<Record<string, AssetRecordV1>>;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}

const NODE_KINDS: readonly SpatialCanvasNodeKindV1[] = [
  'note',
  'text',
  'reference-image',
  'character',
  'shot',
  'audio',
  'video',
  'timeline-cut',
];

function inferEdgeRelation(
  fromKind: SpatialCanvasNodeKindV1,
  toKind: SpatialCanvasNodeKindV1,
): SpatialCanvasEdgeRelationV1 {
  if ((fromKind === 'note' || fromKind === 'text') && toKind === 'reference-image') {
    return 'note-to-reference';
  }
  if (fromKind === 'character' && (toKind === 'shot' || toKind === 'reference-image')) {
    return 'character-to-shot';
  }
  if (fromKind === 'reference-image' && toKind === 'shot') return 'reference-to-shot';
  if (fromKind === 'audio' && (toKind === 'shot' || toKind === 'timeline-cut')) {
    return 'audio-to-shot';
  }
  if (fromKind === 'video' && (toKind === 'shot' || toKind === 'timeline-cut')) {
    return 'video-to-shot';
  }
  if (fromKind === 'shot' && toKind === 'timeline-cut') return 'shot-to-cut';
  return 'dependency';
}

function emptyBoard(id: string, name: string): SpatialCanvasBoardV1 {
  return {
    id,
    name,
    viewport: { panX: 0, panY: 0, zoom: 1 },
    nodes: [],
    edges: [],
  };
}

export function SpatialCanvasEditor({
  document,
  assets = {},
  onDispatch,
}: SpatialCanvasEditorProps) {
  const [connectFromId, setConnectFromId] = useState<string | undefined>(undefined);
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const activeBoard =
    document?.boards.find((board) => board.id === document.activeBoardId) ?? document?.boards[0];
  const staleness = activeBoard ? computeSpatialCanvasStaleness(activeBoard) : undefined;

  const dispatchSafe = (tx: VisualObjectTransaction): boolean => {
    try {
      onDispatch(tx);
      setError(undefined);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Spatial canvas edit failed.');
      return false;
    }
  };

  const createBoard = () => {
    const nextIndex = (document?.boards.length ?? 0) + 1;
    const id = `board-${nextIndex}-${Date.now().toString(36).slice(-4)}`;
    dispatchSafe({
      label: `Create board ${nextIndex}`,
      commands: [
        {
          type: 'spatialCanvas.board.create',
          payload: { board: emptyBoard(id, `Board ${nextIndex}`), setActive: true },
        },
      ],
    });
  };

  const duplicateActiveBoard = () => {
    if (activeBoard === undefined) return;
    const nextIndex = (document?.boards.length ?? 0) + 1;
    const newBoardId = `board-tpl-${nextIndex}-${Date.now().toString(36).slice(-4)}`;
    const newBoard = buildDuplicateSpatialCanvasBoard({
      sourceBoard: activeBoard,
      newBoardId,
      newName: `${activeBoard.name} Template`,
    });
    dispatchSafe({
      label: `Duplicate ${activeBoard.name} as template`,
      commands: [
        {
          type: 'spatialCanvas.board.duplicate',
          payload: { sourceBoardId: activeBoard.id, newBoard, setActive: true },
        },
      ],
    });
  };

  const addNode = (kind: SpatialCanvasNodeKindV1) => {
    if (activeBoard === undefined) return;
    const ordinal = activeBoard.nodes.length + 1;
    const id = `${kind}-${ordinal}-${Date.now().toString(36).slice(-4)}`;
    const node: SpatialCanvasNodeV1 = {
      id,
      kind,
      title: `${kind} ${ordinal}`,
      x: (ordinal - 1) * 180,
      y: 40,
      version: 1,
    };
    dispatchSafe({
      label: `Add ${kind} node`,
      commands: [{ type: 'spatialCanvas.node.upsert', payload: { boardId: activeBoard.id, node } }],
    });
    setSelectedNodeId(id);
  };

  const connectTo = (targetNode: SpatialCanvasNodeV1) => {
    if (activeBoard === undefined || connectFromId === undefined) return;
    const sourceNode = activeBoard.nodes.find((n) => n.id === connectFromId);
    if (sourceNode === undefined) {
      setConnectFromId(undefined);
      return;
    }
    const relation = inferEdgeRelation(sourceNode.kind, targetNode.kind);
    if (!isSpatialCanvasEdgeCompatible(sourceNode.kind, targetNode.kind, relation)) {
      setError(`Cannot connect ${sourceNode.kind} to ${targetNode.kind}.`);
      setConnectFromId(undefined);
      return;
    }
    dispatchSafe({
      label: `Connect ${sourceNode.title} to ${targetNode.title}`,
      commands: [
        {
          type: 'spatialCanvas.edge.connect',
          payload: {
            boardId: activeBoard.id,
            edge: {
              id: `edge-${sourceNode.id}-${targetNode.id}-${Date.now().toString(36).slice(-4)}`,
              fromNodeId: sourceNode.id,
              toNodeId: targetNode.id,
              relation,
              syncedUpstreamVersion: sourceNode.version,
            },
          },
        },
      ],
    });
    setConnectFromId(undefined);
  };

  return (
    <section
      className="spatial-canvas-editor"
      aria-label="Spatial ideation canvas"
      dir="ltr"
      style={{
        backgroundColor: JOY_COLORS.bgDeep,
        color: JOY_COLORS.text,
        borderColor: JOY_COLORS.border,
      }}
    >
      <header
        className="spatial-canvas-toolbar"
        style={{
          backgroundColor: JOY_COLORS.bgPanel,
          borderBottom: `1px solid ${JOY_COLORS.border}`,
        }}
      >
        <div role="tablist" aria-label="Canvas boards" className="spatial-canvas-board-tabs">
          {document?.boards.map((board) => {
            const active = board.id === activeBoard?.id;
            return (
              <button
                key={board.id}
                type="button"
                role="tab"
                aria-selected={active}
                style={{
                  backgroundColor: active ? JOY_COLORS.bgPanel : JOY_COLORS.bgControl,
                  color: active ? JOY_COLORS.accent : JOY_COLORS.text,
                }}
                onClick={() => {
                  setConnectFromId(undefined);
                  setSelectedNodeId(undefined);
                  dispatchSafe({
                    label: `Switch canvas board to ${board.name}`,
                    commands: [
                      { type: 'spatialCanvas.board.setActive', payload: { boardId: board.id } },
                    ],
                  });
                }}
              >
                <bdi dir="auto">{board.name}</bdi>
              </button>
            );
          })}
        </div>
        <div className="spatial-canvas-board-actions">
          <button type="button" onClick={createBoard}>
            New board
          </button>
          {activeBoard !== undefined && (
            <button type="button" onClick={duplicateActiveBoard}>
              Duplicate template
            </button>
          )}
        </div>
      </header>

      {error !== undefined && (
        <p className="spatial-canvas-error" role="alert">
          {error}
        </p>
      )}

      {activeBoard === undefined ? (
        <p className="spatial-canvas-empty">
          No spatial canvas boards yet. Create a board to start planning.
        </p>
      ) : (
        <>
          <div
            className="spatial-canvas-viewport"
            aria-label="Canvas viewport controls"
            style={{ backgroundColor: JOY_COLORS.bgPanel }}
          >
            <span>
              Viewport: pan({activeBoard.viewport.panX}, {activeBoard.viewport.panY}) · zoom{' '}
              {activeBoard.viewport.zoom.toFixed(2)}x
            </span>
            <button
              type="button"
              aria-label="Pan canvas right"
              onClick={() =>
                dispatchSafe({
                  label: 'Pan spatial canvas',
                  commands: [
                    {
                      type: 'spatialCanvas.board.setViewport',
                      payload: {
                        boardId: activeBoard.id,
                        viewport: {
                          ...activeBoard.viewport,
                          panX: activeBoard.viewport.panX + 40,
                        },
                      },
                    },
                  ],
                })
              }
            >
              Pan +X
            </button>
            <button
              type="button"
              aria-label="Zoom in canvas"
              onClick={() =>
                dispatchSafe({
                  label: 'Zoom spatial canvas',
                  commands: [
                    {
                      type: 'spatialCanvas.board.setViewport',
                      payload: {
                        boardId: activeBoard.id,
                        viewport: {
                          ...activeBoard.viewport,
                          zoom: Number((activeBoard.viewport.zoom + 0.25).toFixed(2)),
                        },
                      },
                    },
                  ],
                })
              }
            >
              Zoom +
            </button>
          </div>

          <div className="spatial-canvas-palette" role="group" aria-label="Add canvas node">
            {NODE_KINDS.map((kind) => (
              <button key={kind} type="button" onClick={() => addNode(kind)}>
                + {kind}
              </button>
            ))}
          </div>

          <ul className="spatial-canvas-nodes" aria-label={`Nodes on ${activeBoard.name}`}>
            {activeBoard.nodes.map((node) => {
              const nodeStale = staleness?.nodes[node.id];
              const isSelected = node.id === selectedNodeId;
              const asset = node.assetId !== undefined ? assets[node.assetId] : undefined;
              const firstStale = nodeStale?.reasons[0];
              return (
                <li
                  key={node.id}
                  data-node-id={node.id}
                  data-node-kind={node.kind}
                  data-stale={nodeStale?.stale ? 'true' : 'false'}
                  style={{
                    backgroundColor: JOY_COLORS.bgPanel,
                    borderColor: isSelected ? JOY_COLORS.accent : JOY_COLORS.border,
                  }}
                >
                  <div>
                    <strong dir="auto">{node.title}</strong>
                    <span> · {node.kind}</span>
                    <span> · v{node.version}</span>
                    {asset !== undefined && <span> · {asset.displayName}</span>}
                    {nodeStale?.stale === true && (
                      <span className="spatial-canvas-stale-badge" role="status">
                        {firstStale !== undefined
                          ? `Stale: v${firstStale.upstreamVersion} vs synced v${firstStale.syncedVersion}`
                          : 'Stale'}
                      </span>
                    )}
                  </div>
                  {node.body !== undefined && (
                    <p dir="auto" className="spatial-canvas-node-body">
                      {node.body}
                    </p>
                  )}
                  <div className="spatial-canvas-node-actions">
                    <button type="button" onClick={() => setSelectedNodeId(node.id)}>
                      Select
                    </button>
                    {connectFromId === undefined ? (
                      <button
                        type="button"
                        disabled={node.kind === 'timeline-cut'}
                        onClick={() => setConnectFromId(node.id)}
                      >
                        Connect from
                      </button>
                    ) : connectFromId === node.id ? (
                      <button type="button" onClick={() => setConnectFromId(undefined)}>
                        Cancel connect
                      </button>
                    ) : (
                      <button type="button" onClick={() => connectTo(node)}>
                        Connect here
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          {activeBoard.edges.length > 0 && (
            <ul className="spatial-canvas-edges" aria-label="Canvas dependency edges">
              {activeBoard.edges.map((edge) => {
                const edgeState = staleness?.edges[edge.id];
                const fromNode = activeBoard.nodes.find((n) => n.id === edge.fromNodeId);
                const toNode = activeBoard.nodes.find((n) => n.id === edge.toNodeId);
                return (
                  <li
                    key={edge.id}
                    data-edge-id={edge.id}
                    data-stale={edgeState?.stale ? 'true' : 'false'}
                  >
                    <span>
                      <bdi dir="auto">{fromNode?.title ?? edge.fromNodeId}</bdi> →{' '}
                      <bdi dir="auto">{toNode?.title ?? edge.toNodeId}</bdi> ({edge.relation})
                    </span>
                    {edgeState?.stale === true && (
                      <span className="spatial-canvas-edge-stale" role="status">
                        stale (v{edgeState.upstreamVersion} vs synced v
                        {edgeState.syncedUpstreamVersion})
                      </span>
                    )}
                    {edgeState?.stale === true && (
                      <button
                        type="button"
                        onClick={() =>
                          dispatchSafe({
                            label: `Sync dependency ${edge.id}`,
                            commands: [
                              {
                                type: 'spatialCanvas.edge.sync',
                                payload: { boardId: activeBoard.id, edgeId: edge.id },
                              },
                            ],
                          })
                        }
                      >
                        Sync
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={`Disconnect ${edge.id}`}
                      onClick={() =>
                        dispatchSafe({
                          label: `Disconnect ${edge.id}`,
                          commands: [
                            {
                              type: 'spatialCanvas.edge.disconnect',
                              payload: { boardId: activeBoard.id, edgeId: edge.id },
                            },
                          ],
                        })
                      }
                    >
                      Disconnect
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
