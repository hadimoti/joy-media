// @vitest-environment jsdom
import { scopedKeyTable } from '../keyboard-shortcuts.js';
import { act, createRef, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MonitorViewport,
  useMonitorView,
  type MonitorViewController,
  type MonitorViewportProps,
} from './MonitorViewport.js';

import { monitorSpaceGesture } from './monitor-tools.js';
import {
  screenToCanvasPoint,
  wheelZoomFactor,
  type MonitorViewState,
} from './monitor-view-state.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  act(() => monitorSpaceGesture.cancel());
  if (root !== undefined) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function mount(overrides: Partial<MonitorViewportProps>) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const controller = {
    view: { zoom: 1, panX: 0, panY: 0 },
    fit: false,
    viewportSize: { width: 300, height: 200 },
    viewportRef: createRef<HTMLDivElement>(),
    setFit: vi.fn(),
    setZoom: vi.fn(),
    stepZoom: vi.fn(),
    setView: vi.fn(),
    tool: 'select',
    setTool: vi.fn(),
    frame: { width: 100, height: 100 },
  } as unknown as MonitorViewController;
  const props: MonitorViewportProps = {
    controller,
    dragOver: false,
    onDragOver: () => undefined,
    onDragLeave: () => undefined,
    onDrop: () => undefined,
    selection: {
      isElementAt: () => true,
      click: () => undefined,
      marquee: () => undefined,
    },
    children: <div />,
    ...overrides,
  };
  act(() => {
    root?.render(<MonitorViewport {...props} />);
  });
  return { stage: container.querySelector<HTMLElement>('[data-monitor-stage]')!, controller };
}

function mountWheelSurface(children?: ReactNode) {
  function WheelViewport() {
    const scope = useRef<HTMLDivElement>(null);
    const controller = useMonitorView({ width: 100, height: 100 }, scope);
    return (
      <div ref={scope}>
        <div
          tabIndex={0}
          ref={(node) => {
            controller.viewportRef.current = node;
            if (node !== null) {
              Object.defineProperties(node, {
                clientWidth: { configurable: true, value: 300 },
                clientHeight: { configurable: true, value: 200 },
              });
              node.getBoundingClientRect = () => new DOMRect(40, 30, 300, 200);
            }
          }}
          data-zoom={controller.view.zoom}
          data-pan-x={controller.view.panX}
          data-pan-y={controller.view.panY}
          data-fit={controller.fit}
        >
          {children}
          <button type="button" onClick={() => controller.setZoom(1.71)}>
            Set precise zoom
          </button>
        </div>
      </div>
    );
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<WheelViewport />));
  return container.querySelector<HTMLElement>('[data-zoom]')!;
}

function viewOf(element: HTMLElement): MonitorViewState {
  return {
    zoom: Number(element.dataset.zoom),
    panX: Number(element.dataset.panX),
    panY: Number(element.dataset.panY),
  };
}

function wheel(target: Element, input: WheelEventInit): WheelEvent {
  const event = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    clientX: 170,
    clientY: 108,
    ...input,
  });
  act(() => target.dispatchEvent(event));
  return event;
}

function pointer(target: EventTarget, name: string) {
  const event = new MouseEvent(name, { bubbles: true });
  Object.defineProperty(event, 'pointerId', { value: 11 });
  act(() => target.dispatchEvent(event));
}

describe('MonitorViewport interactions', () => {
  it('keeps Monitor zoom shortcuts scoped to the detached header trigger', () => {
    container = document.createElement('div');
    document.body.append(container);
    const header = document.createElement('button');
    const panel = document.createElement('div');
    container.append(header, panel);
    function View() {
      const scope = useRef<HTMLDivElement>(null);
      const controller = useMonitorView({ width: 100, height: 100 }, scope, true, header);
      return <div ref={scope} data-fit={controller.fit} />;
    }
    root = createRoot(panel);
    act(() => root?.render(<View />));
    const zoom = () =>
      scopedKeyTable.dispatch(
        new KeyboardEvent('keydown', { ctrlKey: true, key: '=', code: 'Equal' }),
      );
    expect(zoom()).toBe(false);
    header.focus();
    act(() => {
      expect(zoom()).toBe(true);
    });
    expect(panel.firstElementChild?.getAttribute('data-fit')).toBe('false');
  });

  it('centres ordinary vertical wheel and preserves the Windows Shift-wheel pointer anchor', () => {
    const surface = mountWheelSurface();
    const middle = { x: 150, y: 100 };
    const cursor = { x: 130, y: 78 };
    const before = viewOf(surface);
    expect(wheel(surface, { deltaX: -180 }).defaultPrevented).toBe(false);
    expect(viewOf(surface)).toEqual(before);
    expect(wheel(surface, { deltaY: -120 }).defaultPrevented).toBe(true);
    const centred = viewOf(surface);
    const previousMiddle = screenToCanvasPoint(before, middle);
    const nextMiddle = screenToCanvasPoint(centred, middle);
    expect(nextMiddle.x).toBeCloseTo(previousMiddle.x);
    expect(nextMiddle.y).toBeCloseTo(previousMiddle.y);
    expect(screenToCanvasPoint(centred, cursor)).not.toEqual(screenToCanvasPoint(before, cursor));

    expect(wheel(surface, { deltaX: -180, shiftKey: true }).defaultPrevented).toBe(true);
    const focused = viewOf(surface);
    expect(focused.zoom).toBeGreaterThan(centred.zoom);
    const fixed = screenToCanvasPoint(focused, cursor);
    const anchored = screenToCanvasPoint(centred, cursor);
    expect(fixed.x).toBeCloseTo(anchored.x);
    expect(fixed.y).toBeCloseTo(anchored.y);
  });

  it('prioritizes the vertical pinch factor even when Shift is held', () => {
    const surface = mountWheelSurface();
    const cursor = { x: 130, y: 78 };
    const before = viewOf(surface);
    expect(wheel(surface, { deltaX: -50, ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(
      false,
    );
    expect(
      wheel(surface, { deltaY: -5, deltaX: 180, ctrlKey: true, shiftKey: true }).defaultPrevented,
    ).toBe(true);
    const after = viewOf(surface);
    expect(after.zoom).toBeCloseTo(before.zoom * wheelZoomFactor(-5, 0, true));
    expect(screenToCanvasPoint(after, cursor).x).toBeCloseTo(screenToCanvasPoint(before, cursor).x);
    expect(screenToCanvasPoint(after, cursor).y).toBeCloseTo(screenToCanvasPoint(before, cursor).y);
  });

  it('snaps when plain wheel crosses Fit and lets a small delta leave it in the same event batch', () => {
    const surface = mountWheelSurface();
    const fit = viewOf(surface);
    expect(surface.dataset.fit).toBe('true');
    wheel(surface, { deltaY: 100 });
    expect(surface.dataset.fit).toBe('false');
    wheel(surface, { deltaY: -200 });
    expect(surface.dataset.fit).toBe('true');
    expect(viewOf(surface)).toEqual(fit);

    wheel(surface, { deltaY: -100 });
    act(() => {
      surface.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, cancelable: true }));
      surface.dispatchEvent(new WheelEvent('wheel', { deltaY: 0.5, cancelable: true }));
    });
    expect(surface.dataset.fit).toBe('false');
    expect(viewOf(surface).zoom).toBeCloseTo(fit.zoom * wheelZoomFactor(0.5, 0, false), 12);

    act(() => surface.querySelector('button')!.click());
    expect(viewOf(surface).zoom).toBe(1.71);
    surface.focus();
    act(() => {
      expect(
        scopedKeyTable.dispatch(new KeyboardEvent('keydown', { ctrlKey: true, key: '1' })),
      ).toBe(true);
    });
    expect(viewOf(surface).zoom).toBe(1);
    expect(surface.dataset.fit).toBe('false');
  });

  it('leaves Orbit, text controls, canvas gestures and the Space hold with their existing owners', () => {
    const surface = mountWheelSurface(
      <>
        <input aria-label="Inline value" />
        <div className="joy-code-3d-viewport" tabIndex={0}>
          <canvas />
        </div>
        <div data-monitor-eyedropper="" />
        <button type="button" data-monitor-handle="north" />
        <div role="dialog" aria-label="Preview scale">
          <span data-popup-wheel="" />
        </div>
      </>,
    );
    const before = viewOf(surface);
    for (const selector of [
      'input',
      'canvas',
      '[data-monitor-eyedropper]',
      '[data-monitor-handle]',
      '[data-popup-wheel]',
    ]) {
      const target = surface.querySelector(selector)!;
      expect(wheel(target, { deltaY: -120 }).defaultPrevented).toBe(false);
    }
    expect(viewOf(surface)).toEqual(before);

    pointer(surface, 'pointerdown');
    expect(wheel(surface, { deltaY: -120 }).defaultPrevented).toBe(false);
    pointer(window, 'pointerup');
    act(() => {
      monitorSpaceGesture.press();
      monitorSpaceGesture.pointerDown();
    });
    expect(wheel(surface, { deltaY: -120 }).defaultPrevented).toBe(false);
    surface.focus();
    expect(scopedKeyTable.dispatch(new KeyboardEvent('keydown', { ctrlKey: true, key: '1' }))).toBe(
      false,
    );
    expect(viewOf(surface)).toEqual(before);
    act(() => monitorSpaceGesture.release());

    expect(wheel(surface, { deltaY: -120, cancelable: false }).defaultPrevented).toBe(false);
    expect(wheel(surface, { deltaY: -120, buttons: 1 }).defaultPrevented).toBe(false);
    expect(viewOf(surface)).toEqual(before);
    expect(wheel(surface, { deltaY: -120 }).defaultPrevented).toBe(true);

    const popup = surface.querySelector<HTMLElement>('[role="dialog"]')!;
    popup.tabIndex = -1;
    popup.focus();
    act(() => {
      expect(
        scopedKeyTable.dispatch(new KeyboardEvent('keydown', { ctrlKey: true, key: '1' })),
      ).toBe(true);
    });
    expect(viewOf(surface).zoom).toBe(1);
  });

  it('reports right-clicks as canvas points', () => {
    const onContextMenu = vi.fn();
    const { stage } = mount({ onContextMenu });
    expect(stage.dataset.monitorBackground).toBe('black');
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 40,
      clientY: 30,
    });

    act(() => stage.dispatchEvent(event));

    expect(onContextMenu).toHaveBeenCalledWith(expect.any(Object), { x: 40, y: 30 });
  });

  it('lets text editing handle a double-click before the fit gesture', () => {
    const onDoubleClick = vi.fn(() => true);
    const { stage, controller } = mount({
      selection: {
        isElementAt: () => true,
        click: () => undefined,
        marquee: () => undefined,
        doubleClick: onDoubleClick,
      },
    });

    act(() =>
      stage.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 24, clientY: 16 }),
      ),
    );

    expect(onDoubleClick).toHaveBeenCalledWith({ x: 24, y: 16 });
    expect(controller.setFit).not.toHaveBeenCalled();
  });
});
