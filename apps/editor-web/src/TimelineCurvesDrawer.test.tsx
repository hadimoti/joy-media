// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalBindingKey,
  type JoyProjectV1,
  type PropertyBindingV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { createBoundedTimelineViewport } from '@joy-media/timeline-engine';
import {
  applyVisualObjectProjectCommand,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { TimelineCurvesDrawer } from './TimelineCurvesDrawer.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const drawerCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'TimelineCurvesDrawer.css'),
  'utf8',
);

const OBJECT: VisualObjectV1 = {
  id: 'hero-title',
  kind: 'text',
  text: 'JOY',
  transform: {
    x: 40,
    y: 20,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
  animations: {},
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => root?.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

describe('5E.1-05 / 5E.2-04: Default-collapsed Properties & Curves drawer', () => {
  it('enforces zero-height closed state, 0af4b1cb Black-Box Law CSS, and guarded focus-visible', () => {
    expect(drawerCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    expect(drawerCss).not.toMatch(/\.timeline-curves-drawer\s*\{[^}]*#000000/i);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <TimelineCurvesDrawer
          open={false}
          mode="curves"
          onModeChange={vi.fn()}
          onClose={vi.fn()}
          object={OBJECT}
          selectedChannel="x"
          onSelectedChannelChange={vi.fn()}
          durationUs={10_000_000}
          playheadUs={0}
          frameUs={33_333}
          pixelsPerSecond={100}
          laneWidthPx={800}
          scrollLeft={0}
          viewportWidthPx={800}
          showAnimatedOnly={false}
          onShowAnimatedOnlyChange={vi.fn()}
          onSeek={vi.fn()}
          onDispatch={vi.fn()}
        />,
      );
    });
    expect(host.innerHTML).toBe('');

    // When opened without a selected VisualObject (e.g. clicking Curves toggle before selecting a layer),
    // drawer MUST still mount with its header, Close button, and clean empty-selection guidance.
    act(() => {
      root?.render(
        <TimelineCurvesDrawer
          open
          mode="dopesheet"
          onModeChange={vi.fn()}
          onClose={vi.fn()}
          object={undefined}
          selectedChannel="x"
          onSelectedChannelChange={vi.fn()}
          durationUs={10_000_000}
          playheadUs={0}
          frameUs={33_333}
          pixelsPerSecond={100}
          laneWidthPx={800}
          scrollLeft={0}
          viewportWidthPx={800}
          showAnimatedOnly={false}
          onShowAnimatedOnlyChange={vi.fn()}
          onSeek={vi.fn()}
          onDispatch={vi.fn()}
        />,
      );
    });
    const emptyDrawer = host.querySelector('[data-testid="timeline-curves-drawer"]');
    expect(emptyDrawer).not.toBeNull();
    expect(emptyDrawer?.getAttribute('data-object-id')).toBe('');
    expect(emptyDrawer?.getAttribute('data-selected-channel')).toBe('x');
    expect(host.querySelector('[data-testid="curves-empty-selection"]')).not.toBeNull();
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="curves-add-keyframe"]')?.disabled,
    ).toBe(true);
  });

  it('offers real Add Keyframe in no-key state, mounts shared-viewport GraphEditor for V2 curves, and blocks expression-owned channels without misleading graph', () => {
    const posBinding: PropertyBindingV2 = {
      ownerKind: 'visual-object',
      ownerId: OBJECT.id,
      propertyId: 'visual.transform.position',
      timeDomain: 'composition',
    };
    const projectWithV2: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        [OBJECT.id]: { ...OBJECT, expressions: { rotationDeg: 'time * 30' } },
      },
      propertyAnimations: {
        [canonicalBindingKey(posBinding)]: {
          binding: posBinding,
          value: {
            kind: 'vector',
            curve: {
              x: {
                keyframes: [
                  { timeUs: 0, value: 10, interpolation: 'linear' },
                  { timeUs: 1_000_000, value: 90, interpolation: 'linear' },
                ],
              },
            },
          },
        },
      },
    };
    const viewport = createBoundedTimelineViewport({
      durationUs: 10_000_000,
      frameRate: { num: 30, den: 1 },
      pixelsPerSecond: 400,
      viewportWidthPx: 720,
      focusTimeUs: 500_000,
    });
    const dispatched: VisualObjectTransaction[] = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    // 1. Curves mode on unkeyed `opacity`: offers real Add Keyframe action (no misleading graph).
    act(() => {
      root?.render(
        <TimelineCurvesDrawer
          open
          mode="curves"
          onModeChange={vi.fn()}
          onClose={vi.fn()}
          object={projectWithV2.visualObjects[OBJECT.id]}
          project={projectWithV2}
          selectedChannel="opacity"
          onSelectedChannelChange={vi.fn()}
          durationUs={10_000_000}
          playheadUs={33_334}
          frameUs={33_333}
          frameRate={{ num: 30, den: 1 }}
          sharedViewport={viewport}
          pixelsPerSecond={400}
          laneWidthPx={720}
          scrollLeft={0}
          viewportWidthPx={720}
          showAnimatedOnly={false}
          onShowAnimatedOnlyChange={vi.fn()}
          onSeek={vi.fn()}
          onDispatch={(tx) => dispatched.push(tx)}
        />,
      );
    });
    expect(host.querySelector('[data-testid="curves-nokey-state"]')).not.toBeNull();
    expect(host.querySelector('svg[role="img"]')).toBeNull();
    act(() => {
      host?.querySelector<HTMLButtonElement>('[data-testid="curves-add-keyframe"]')?.click();
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.commands[0]?.type).toBe('object.replaceAnimation');
    // Applying the dispatched keyframe edit and its inverse restores the exact prior state cleanly (5E.1-05)
    const applied = applyVisualObjectProjectCommand(projectWithV2, dispatched[0]!.commands[0]!);
    expect(applied.project.visualObjects[OBJECT.id]?.animations?.opacity?.keyframes).toHaveLength(
      1,
    );
    const undone = applyVisualObjectProjectCommand(applied.project, applied.inverse);
    expect(undone.project.visualObjects[OBJECT.id]?.animations?.opacity).toBeUndefined();

    // 2. Curves mode on V2 animated `x`: mounts GraphEditor on exact shared viewport.
    act(() => {
      root?.render(
        <TimelineCurvesDrawer
          open
          mode="curves"
          onModeChange={vi.fn()}
          onClose={vi.fn()}
          object={projectWithV2.visualObjects[OBJECT.id]}
          project={projectWithV2}
          selectedChannel="x"
          onSelectedChannelChange={vi.fn()}
          durationUs={10_000_000}
          playheadUs={500_000}
          frameUs={33_333}
          frameRate={{ num: 30, den: 1 }}
          sharedViewport={viewport}
          pixelsPerSecond={400}
          laneWidthPx={720}
          scrollLeft={0}
          viewportWidthPx={720}
          showAnimatedOnly={false}
          onShowAnimatedOnlyChange={vi.fn()}
          onSeek={vi.fn()}
          onDispatch={(tx) => dispatched.push(tx)}
        />,
      );
    });
    const svg = host.querySelector('svg[role="img"]');
    expect(svg?.getAttribute('data-shared-viewport')).toBe('true');
    const activeDrawer = host.querySelector('[data-testid="timeline-curves-drawer"]');
    expect(activeDrawer?.getAttribute('data-object-id')).toBe(OBJECT.id);
    expect(activeDrawer?.getAttribute('data-selected-channel')).toBe('x');

    // 3. Expression-owned `rotationDeg`: renders read-only status, disables Add Keyframe, no graph.
    act(() => {
      root?.render(
        <TimelineCurvesDrawer
          open
          mode="curves"
          onModeChange={vi.fn()}
          onClose={vi.fn()}
          object={projectWithV2.visualObjects[OBJECT.id]}
          project={projectWithV2}
          selectedChannel="rotationDeg"
          onSelectedChannelChange={vi.fn()}
          durationUs={10_000_000}
          playheadUs={500_000}
          frameUs={33_333}
          frameRate={{ num: 30, den: 1 }}
          sharedViewport={viewport}
          pixelsPerSecond={400}
          laneWidthPx={720}
          scrollLeft={0}
          viewportWidthPx={720}
          showAnimatedOnly={false}
          onShowAnimatedOnlyChange={vi.fn()}
          onSeek={vi.fn()}
          onDispatch={(tx) => dispatched.push(tx)}
        />,
      );
    });
    expect(host.querySelector('svg[role="img"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/expression/i);
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="curves-add-keyframe"]')?.disabled,
    ).toBe(true);
  });
});
