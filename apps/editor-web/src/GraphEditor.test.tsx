// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
  canonicalBindingKey,
  DUAL_LENS_FLAG_KEY,
  type AnimationCurveV1,
  type JoyProjectV1,
  type PropertyBindingV2,
  type SpatialCanvasDocumentV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  applyVisualObjectProjectCommand,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import {
  computeSpatialCanvasStaleness,
  copySelectedKeyframes,
  GraphEditor,
  graphHandleDragCurve,
  graphKeyDragCurve,
  pasteSelectedKeyframes,
  SpatialCanvasEditor,
} from './GraphEditor.js';
import { boundedTimeToViewportX, createBoundedTimelineViewport } from '@joy-media/timeline-engine';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';

const CURVE: AnimationCurveV1 = {
  keyframes: [
    { timeUs: 0, value: 0, interpolation: 'linear' },
    { timeUs: 100_000, value: 10, interpolation: 'linear' },
    { timeUs: 200_000, value: 20, interpolation: 'linear' },
  ],
};

describe('GraphEditor drag curve helpers', () => {
  it('moves a key from its gesture-start snapshot and normalizes duplicate times', () => {
    const moved = graphKeyDragCurve(CURVE, 1, {
      timeUs: 200_000,
      value: 42,
      interpolation: 'linear',
    });

    expect(moved.keyframes).toEqual([
      { timeUs: 0, value: 0, interpolation: 'linear' },
      { timeUs: 200_000, value: 42, interpolation: 'linear' },
    ]);
    expect(CURVE.keyframes[1]).toEqual({ timeUs: 100_000, value: 10, interpolation: 'linear' });
  });

  it('changes only the dragged bezier handle and preserves the other handle', () => {
    const curve: AnimationCurveV1 = {
      keyframes: [
        {
          timeUs: 0,
          value: 0,
          interpolation: 'bezier',
          bezier: { x1: 0.2, y1: 0.3, x2: 0.8, y2: 0.7 },
        },
        { timeUs: 1_000_000, value: 10, interpolation: 'linear' },
      ],
    };

    const next = graphHandleDragCurve(curve, 0, 'out', 0.9, 0.1);
    expect(next?.keyframes[0]?.bezier).toEqual({ x1: 0.9, y1: 0.1, x2: 0.8, y2: 0.7 });
    expect(graphHandleDragCurve(curve, 0, 'in', 1.5, -0.4)?.keyframes[0]?.bezier).toEqual({
      x1: 0.2,
      y1: 0.3,
      x2: 1,
      y2: -0.4,
    });
    expect(graphHandleDragCurve(curve, 1, 'out', 0.5, 0.5)).toBeUndefined();
  });
});

describe('workflow group rename persistence', () => {
  it('rejects a stale rename and recovers the other edit and unknown data', () => {
    const values = new Map<string, string>([[DUAL_LENS_FLAG_KEY, 'on']]);
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const open = () =>
      new EditorSession(storage, buildReferenceSpikeProject(), INITIAL_EDITOR_PROJECT);
    const session = open();
    const group = { id: 'g', label: 'Original', nodeIds: [], futureData: { keep: true } };
    session.dispatchGraph({
      label: 'Group',
      commands: [
        {
          type: 'graph.group.create',
          payload: {
            group,
          },
        },
      ],
    });
    session.dispatchGraph({
      label: 'Concurrent rename',
      commands: [
        {
          type: 'graph.group.setLabel',
          payload: {
            groupId: 'g',
            label: 'New name',
            expectedLabel: 'Original',
          },
        },
      ],
    });
    expect(() =>
      session.dispatchGraph({
        label: 'Stale rename',
        commands: [
          {
            type: 'graph.group.setLabel',
            payload: {
              groupId: 'g',
              label: 'Stale draft',
              expectedLabel: 'Original',
            },
          },
        ],
      }),
    ).toThrow(/changed while you were editing/);
    expect(open().workflowGraph.groups?.[0]).toEqual({
      id: 'g',
      label: 'New name',
      nodeIds: [],
      futureData: { keep: true },
    });
  });
});

describe('spatial canvas multi-board persistence & stale dependency tracking (CANVAS-01-T1)', () => {
  const makeSessionFactory = () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
    const baseVisual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        'asset-still': { id: 'asset-still', kind: 'image' as const, displayName: 'Mood Frame' },
        'asset-video': { id: 'asset-video', kind: 'video' as const, displayName: 'B-Roll Clip' },
        'asset-audio': { id: 'asset-audio', kind: 'audio' as const, displayName: 'Dialogue Stem' },
      },
    };
    const open = () => new EditorSession(storage, buildReferenceSpikeProject(), baseVisual);
    return { open };
  };

  it('persists multiple named boards, viewport state, and inactive-board edits without disturbing active board or timeline (OF-085)', () => {
    const { open } = makeSessionFactory();
    const session = open();
    const initialTimeline = session.timelineProject;

    const initialCanvas: SpatialCanvasDocumentV1 = {
      version: 1,
      activeBoardId: 'board-active',
      boards: [
        {
          id: 'board-active',
          name: 'Act 1 Ideation',
          viewport: { panX: 120, panY: -45, zoom: 1.5 },
          nodes: [
            {
              id: 'active-note',
              kind: 'note',
              title: 'Hero Opening',
              body: 'Wide establishing shot',
              x: 10,
              y: 20,
              version: 1,
            },
          ],
          edges: [],
          groups: [{ id: 'grp-a', label: 'Opening Beat', nodeIds: ['active-note'] }],
        },
        {
          id: 'board-inactive',
          name: 'بورد صحنه دوم',
          viewport: { panX: 0, panY: 0, zoom: 1 },
          nodes: [
            {
              id: 'inactive-shot',
              kind: 'shot',
              title: 'نمای دوم',
              body: 'Initial draft',
              x: 40,
              y: 80,
              version: 1,
              assetId: 'asset-video',
              timeRef: {
                startUs: 1_000_000,
                durationUs: 2_500_000,
                durationRational: { num: 5, den: 2 },
              },
            },
          ],
          edges: [],
        },
      ],
    };

    session.dispatchVisualObjects({
      label: 'Initialize multi-board spatial canvas',
      commands: [
        {
          type: 'spatialCanvas.board.create',
          payload: { board: initialCanvas.boards[0]!, setActive: true },
        },
        {
          type: 'spatialCanvas.board.create',
          payload: { board: initialCanvas.boards[1]!, setActive: false },
        },
      ],
    });

    // Edit ONLY the inactive board's node and viewport while board-active stays active.
    session.dispatchVisualObjects({
      label: 'Edit inactive board node & viewport',
      commands: [
        {
          type: 'spatialCanvas.board.setViewport',
          payload: { boardId: 'board-inactive', viewport: { panX: -320, panY: 180, zoom: 0.75 } },
        },
        {
          type: 'spatialCanvas.node.upsert',
          payload: {
            boardId: 'board-inactive',
            node: {
              ...initialCanvas.boards[1]!.nodes[0]!,
              body: 'توضیح اصلاح‌شده در بورد غیرفعال',
              x: 240,
              y: 120,
            },
          },
        },
      ],
    });

    expect(session.visualProject.spatialCanvas?.activeBoardId).toBe('board-active');
    expect(session.visualProject.spatialCanvas?.boards[0]).toEqual(initialCanvas.boards[0]);
    expect(session.timelineProject).toEqual(initialTimeline);

    // Reopen from persisted storage and confirm everything survived.
    const reopened = open();
    expect(reopened.timelineProject).toEqual(initialTimeline);
    expect(reopened.visualProject.spatialCanvas?.activeBoardId).toBe('board-active');
    expect(reopened.visualProject.spatialCanvas?.boards[0]?.viewport).toEqual({
      panX: 120,
      panY: -45,
      zoom: 1.5,
    });
    const inactiveAfterReopen = reopened.visualProject.spatialCanvas?.boards.find(
      (b) => b.id === 'board-inactive',
    );
    expect(inactiveAfterReopen?.viewport).toEqual({ panX: -320, panY: 180, zoom: 0.75 });
    expect(inactiveAfterReopen?.nodes[0]).toMatchObject({
      id: 'inactive-shot',
      body: 'توضیح اصلاح‌شده در بورد غیرفعال',
      version: 2,
      timeRef: {
        startUs: 1_000_000,
        durationUs: 2_500_000,
        durationRational: { num: 5, den: 2 },
      },
    });
  });

  it('tracks typed multi-media edges, explicit stale-version badges, disconnect undo/redo, and reopen durability (OF-086)', () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const { open } = makeSessionFactory();
    const session = open();

    session.dispatchVisualObjects({
      label: 'Create ideation dependency graph',
      commands: [
        {
          type: 'spatialCanvas.board.create',
          payload: {
            board: {
              id: 'board-pipeline',
              name: 'Pipeline Board',
              viewport: { panX: 0, panY: 0, zoom: 1 },
              nodes: [
                {
                  id: 'n-note',
                  kind: 'note',
                  title: 'Beat Note',
                  body: 'ایده اصلی',
                  x: 0,
                  y: 0,
                  version: 1,
                },
                {
                  id: 'n-ref',
                  kind: 'reference-image',
                  title: 'Ref Still',
                  x: 200,
                  y: 0,
                  version: 1,
                  assetId: 'asset-still',
                },
                {
                  id: 'n-audio',
                  kind: 'audio',
                  title: 'Voice Stem',
                  x: 200,
                  y: 120,
                  version: 1,
                  assetId: 'asset-audio',
                },
                {
                  id: 'n-video',
                  kind: 'video',
                  title: 'Video Plate',
                  x: 200,
                  y: 240,
                  version: 1,
                  assetId: 'asset-video',
                },
                {
                  id: 'n-text',
                  kind: 'text',
                  title: 'Title Overlay',
                  body: 'عنوان',
                  x: 200,
                  y: 360,
                  version: 1,
                },
                { id: 'n-shot', kind: 'shot', title: 'Shot 1', x: 420, y: 80, version: 1 },
                {
                  id: 'n-cut',
                  kind: 'timeline-cut',
                  title: 'Timeline Cut 1',
                  x: 640,
                  y: 80,
                  version: 1,
                },
              ],
              edges: [
                {
                  id: 'e-note-ref',
                  fromNodeId: 'n-note',
                  toNodeId: 'n-ref',
                  relation: 'note-to-reference',
                  syncedUpstreamVersion: 1,
                },
                {
                  id: 'e-ref-shot',
                  fromNodeId: 'n-ref',
                  toNodeId: 'n-shot',
                  relation: 'reference-to-shot',
                  syncedUpstreamVersion: 1,
                },
                {
                  id: 'e-audio-shot',
                  fromNodeId: 'n-audio',
                  toNodeId: 'n-shot',
                  relation: 'audio-to-shot',
                  syncedUpstreamVersion: 1,
                },
                {
                  id: 'e-video-shot',
                  fromNodeId: 'n-video',
                  toNodeId: 'n-shot',
                  relation: 'video-to-shot',
                  syncedUpstreamVersion: 1,
                },
                {
                  id: 'e-text-shot',
                  fromNodeId: 'n-text',
                  toNodeId: 'n-shot',
                  relation: 'text-to-shot',
                  syncedUpstreamVersion: 1,
                },
                {
                  id: 'e-shot-cut',
                  fromNodeId: 'n-shot',
                  toNodeId: 'n-cut',
                  relation: 'shot-to-cut',
                  syncedUpstreamVersion: 1,
                },
              ],
            },
            setActive: true,
          },
        },
      ],
    });

    // Reject reverse incompatible edge (timeline-cut -> note) and cycle without corrupting graph.
    expect(() =>
      session.dispatchVisualObjects({
        label: 'Reject incompatible edge',
        commands: [
          {
            type: 'spatialCanvas.edge.connect',
            payload: {
              boardId: 'board-pipeline',
              edge: {
                id: 'bad-edge',
                fromNodeId: 'n-cut',
                toNodeId: 'n-note',
                relation: 'dependency',
                syncedUpstreamVersion: 1,
              },
            },
          },
        ],
      }),
    ).toThrow(/incompatible/i);

    // Edit upstream note after downstream sync -> explicit version bump 1 -> 2 makes downstream stale.
    session.dispatchVisualObjects({
      label: 'Update upstream note',
      commands: [
        {
          type: 'spatialCanvas.node.upsert',
          payload: {
            boardId: 'board-pipeline',
            node: {
              ...session.visualProject.spatialCanvas!.boards[0]!.nodes[0]!,
              body: 'ایده به‌روزشده',
            },
          },
        },
      ],
    });

    const boardAfterEdit = session.visualProject.spatialCanvas!.boards[0]!;
    const staleReport = computeSpatialCanvasStaleness(boardAfterEdit);
    expect(staleReport.edges['e-note-ref']).toMatchObject({
      stale: true,
      upstreamVersion: 2,
      syncedUpstreamVersion: 1,
    });
    expect(staleReport.nodes['n-ref']?.stale).toBe(true);
    expect(staleReport.nodes['n-shot']?.stale).toBe(true);
    expect(staleReport.nodes['n-cut']?.stale).toBe(true);
    expect(staleReport.nodes['n-audio']?.stale).toBe(false);

    // Render SpatialCanvasEditor & verify LTR shell tokens, dir="auto" text, and stale badge text.
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      const renderEditor = () =>
        root.render(
          <SpatialCanvasEditor
            document={session.visualProject.spatialCanvas}
            assets={session.visualProject.assets}
            onDispatch={(tx) => session.dispatchVisualObjects(tx)}
          />,
        );
      act(renderEditor);
      const section = host.querySelector<HTMLElement>('.spatial-canvas-editor')!;
      expect(section.getAttribute('dir')).toBe('ltr');
      expect(host.querySelector('[data-node-id="n-ref"]')?.getAttribute('data-stale')).toBe('true');
      expect(host.querySelector('[data-node-id="n-ref"]')?.textContent).toContain(
        'Stale: v2 vs synced v1',
      );
      expect(
        host
          .querySelector('[data-node-id="n-note"] .spatial-canvas-node-body')
          ?.getAttribute('dir'),
      ).toBe('auto');

      // Break connection via UI button, undo break, redo break, undo again -> survives reopen.
      act(() => {
        host.querySelector<HTMLButtonElement>('[aria-label="Disconnect e-note-ref"]')?.click();
      });
      act(renderEditor);
      expect(
        session.visualProject.spatialCanvas!.boards[0]!.edges.some((e) => e.id === 'e-note-ref'),
      ).toBe(false);
      expect(host.querySelector('[data-node-id="n-ref"]')?.getAttribute('data-stale')).toBe(
        'false',
      );

      act(() => {
        session.undo();
      });
      act(renderEditor);
      expect(
        session.visualProject.spatialCanvas!.boards[0]!.edges.some((e) => e.id === 'e-note-ref'),
      ).toBe(true);
      expect(host.querySelector('[data-node-id="n-ref"]')?.getAttribute('data-stale')).toBe('true');
      expect(host.querySelector('[data-node-id="n-ref"]')?.textContent).toContain(
        'Stale: v2 vs synced v1',
      );

      act(() => {
        session.redo();
      });
      expect(
        session.visualProject.spatialCanvas!.boards[0]!.edges.some((e) => e.id === 'e-note-ref'),
      ).toBe(false);

      act(() => {
        session.undo();
      });

      const reopened = open();
      const reopenedBoard = reopened.visualProject.spatialCanvas!.boards[0]!;
      expect(reopenedBoard.edges).toHaveLength(6);
      expect(computeSpatialCanvasStaleness(reopenedBoard).edges['e-note-ref']).toMatchObject({
        stale: true,
        upstreamVersion: 2,
        syncedUpstreamVersion: 1,
      });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('copies only selected keys A and C without unselected intermediate key B and enforces explicit paste collision policies (5E.1-04)', () => {
    const abcCurve: AnimationCurveV1 = {
      keyframes: [
        { timeUs: 0, value: 10, interpolation: 'linear' }, // A (index 0)
        { timeUs: 500_000, value: 999, interpolation: 'hold' }, // B (index 1 - UNSELECTED!)
        {
          timeUs: 1_000_000,
          value: 50,
          interpolation: 'bezier',
          bezier: { x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 },
        }, // C (index 2)
      ],
    };
    const copied = copySelectedKeyframes(abcCurve, [0, 2]);
    expect(copied).toBeDefined();
    expect(copied!.relative).toHaveLength(2);
    expect(copied!.relative[0]).toEqual({ timeUs: 0, value: 10, interpolation: 'linear' });
    expect(copied!.relative[1]).toEqual({
      timeUs: 1_000_000,
      value: 50,
      interpolation: 'bezier',
      bezier: { x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 },
    });

    const fps30 = { num: 30, den: 1 };
    // Paste at 2s -> adds exact 2 keys at 2s and 3s (value 999 from B is NEVER copied!).
    const pastedClean = pasteSelectedKeyframes(
      abcCurve,
      copied!,
      2_000_000,
      fps30,
      5_000_000,
      'overwrite',
    );
    expect(pastedClean.keyframes.map((k) => k.value)).toEqual([10, 999, 50, 10, 50]);
    expect(pastedClean.keyframes[3]!.timeUs).toBe(2_000_000);
    expect(pastedClean.keyframes[4]!.timeUs).toBe(3_000_000);
    expect(pastedClean.keyframes[4]!.interpolation).toBe('bezier');

    // Explicit collision policies when pasting at t = 0 (colliding with existing A at 0 and C at 1s):
    const keepExisting = pasteSelectedKeyframes(
      { keyframes: [{ timeUs: 0, value: 777, interpolation: 'hold' }] },
      copied!,
      0,
      fps30,
      5_000_000,
      'keep-existing',
    );
    expect(keepExisting.keyframes.find((k) => k.timeUs === 0)?.value).toBe(777);
    expect(keepExisting.keyframes.find((k) => k.timeUs === 1_000_000)?.value).toBe(50);

    const shifted = pasteSelectedKeyframes(
      { keyframes: [{ timeUs: 0, value: 777, interpolation: 'hold' }] },
      copied!,
      0,
      fps30,
      5_000_000,
      'shift-one-frame',
    );
    expect(shifted.keyframes.find((k) => k.timeUs === 0)?.value).toBe(777);
    expect(shifted.keyframes.find((k) => k.timeUs === 33_334)?.value).toBe(10);
  });

  it('uses the shared bounded timeline viewport transform in GraphEditor instead of squeezing duration into 280px (5E.1-03)', () => {
    const sharedViewport = createBoundedTimelineViewport({
      durationUs: 10_000_000,
      frameRate: { num: 30, den: 1 },
      pixelsPerSecond: 600,
      viewportWidthPx: 800,
      focusTimeUs: 2_000_000,
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          <GraphEditor
            object={{
              id: 'obj-1',
              kind: 'text',
              text: 'Title',
              transform: {
                x: 0,
                y: 0,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                opacity: 1,
                crop: { left: 0, top: 0, right: 0, bottom: 0 },
              },
              animations: {
                opacity: {
                  keyframes: [
                    { timeUs: 1_500_000, value: 0.2, interpolation: 'linear' },
                    { timeUs: 2_500_000, value: 1, interpolation: 'linear' },
                  ],
                },
              },
            }}
            channel="opacity"
            duration={10_000_000}
            playheadUs={2_000_000}
            sharedViewport={sharedViewport}
            onSeek={() => undefined}
            onDispatch={() => undefined}
          />,
        );
      });
      const svg = host.querySelector('svg[role="img"]')!;
      expect(svg.getAttribute('width')).toBe('800');
      expect(svg.getAttribute('data-shared-viewport')).toBe('true');
      const playheadLine = svg.querySelector('line')!;
      expect(Number(playheadLine.getAttribute('x1'))).toBeCloseTo(
        boundedTimeToViewportX(2_000_000, sharedViewport),
        4,
      );
      const keyRects = [...svg.querySelectorAll('rect')];
      const expectedFirstX = boundedTimeToViewportX(1_500_000, sharedViewport);
      expect(Number(keyRects[0]?.getAttribute('x')) + 4).toBeCloseTo(expectedFirstX, 4);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('edits V2 scalar opacity bindings via propertyAnimation.replace without shadow legacy curves and blocks expression-owned opacity (5E.1-01)', () => {
    const v2Obj: VisualObjectV1 = {
      id: 'v2-opacity-obj',
      kind: 'text',
      text: 'V2 Opacity',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      animations: {},
    };
    const opBinding: PropertyBindingV2 = {
      ownerKind: 'visual-object',
      ownerId: v2Obj.id,
      propertyId: 'visual.transform.opacity',
      timeDomain: 'composition',
    };
    const opKey = canonicalBindingKey(opBinding);
    const project: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        [v2Obj.id]: v2Obj,
      },
      propertyAnimations: {
        [opKey]: {
          binding: opBinding,
          value: {
            kind: 'scalar',
            curve: {
              keyframes: [
                { timeUs: 0, value: 0.25, interpolation: 'linear' },
                { timeUs: 1_000_000, value: 1, interpolation: 'linear' },
              ],
            },
          },
        },
      },
    };
    const dispatched: VisualObjectTransaction[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          <GraphEditor
            object={v2Obj}
            project={project}
            channel="opacity"
            duration={2_000_000}
            playheadUs={0}
            onSeek={() => undefined}
            onDispatch={(tx) => dispatched.push(tx)}
          />,
        );
      });
      const svg = host.querySelector('svg[role="img"]')!;
      expect(svg).not.toBeNull();
      const firstKey = svg.querySelector('rect')!;
      // Select first key via pointerDown (stub setPointerCapture for jsdom)
      (svg as unknown as { setPointerCapture: (id: number) => void }).setPointerCapture = () =>
        undefined;
      act(() => {
        firstKey.dispatchEvent(
          Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerId: 1 }),
        );
        svg.dispatchEvent(
          Object.assign(new MouseEvent('pointerup', { bubbles: true }), { pointerId: 1 }),
        );
      });
      // Click "Hold interpolation" button -> must dispatch propertyAnimation.replace, NOT object.replaceAnimation
      const holdBtn = host.querySelector<HTMLButtonElement>('[aria-label="Hold interpolation"]')!;
      expect(holdBtn.disabled).toBe(false);
      act(() => holdBtn.click());
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.commands[0]?.type).toBe('propertyAnimation.replace');
      expect(dispatched[0]!.commands.some((c) => c.type === 'object.replaceAnimation')).toBe(false);
      let updated = project;
      for (const cmd of dispatched[0]!.commands) {
        updated = applyVisualObjectProjectCommand(updated, cmd).project;
      }
      expect(updated.visualObjects[v2Obj.id]?.animations?.opacity).toBeUndefined();
      const updatedEntry = updated.propertyAnimations?.[opKey]?.value;
      expect(updatedEntry?.kind).toBe('scalar');
      if (updatedEntry?.kind === 'scalar') {
        expect(updatedEntry.curve.keyframes[0]?.interpolation).toBe('hold');
      }

      // Expression-owned opacity must render read-only status and never expose editable SVG
      const exprObj: VisualObjectV1 = {
        ...v2Obj,
        expressions: { opacity: '0.5 + 0.5 * sin(time)' },
      };
      const exprProject: JoyProjectV1 = {
        ...updated,
        visualObjects: { ...updated.visualObjects, [v2Obj.id]: exprObj },
      };
      act(() => {
        root.render(
          <GraphEditor
            object={exprObj}
            project={exprProject}
            channel="opacity"
            duration={2_000_000}
            playheadUs={0}
            onSeek={() => undefined}
            onDispatch={(tx) => dispatched.push(tx)}
          />,
        );
      });
      expect(host.querySelector('svg[role="img"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toContain('expression');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
