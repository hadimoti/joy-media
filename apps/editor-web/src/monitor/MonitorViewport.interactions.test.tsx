// @vitest-environment jsdom
import { scopedKeyTable } from '../keyboard-shortcuts.js';
import { act, createRef, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MonitorViewport,
  useMonitorView,
  type MonitorViewController,
  type MonitorViewportProps,
} from './MonitorViewport.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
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

  it('uses the Windows Shift-wheel horizontal delta without consuming unmodified horizontal scrolling', () => {
    function WheelViewport() {
      const scope = useRef<HTMLDivElement>(null);
      const controller = useMonitorView({ width: 100, height: 100 }, scope);
      return (
        <div ref={scope}>
          <div
            ref={(node) => {
              controller.viewportRef.current = node;
              if (node !== null) {
                Object.defineProperties(node, {
                  clientWidth: { configurable: true, value: 300 },
                  clientHeight: { configurable: true, value: 200 },
                });
              }
            }}
            data-zoom={controller.view.zoom}
          />
        </div>
      );
    }

    container = document.createElement('div');
    root = createRoot(container);
    act(() => root?.render(<WheelViewport />));
    const surface = container.querySelector<HTMLElement>('[data-zoom]')!;
    const before = Number(surface.dataset.zoom);
    const plain = new WheelEvent('wheel', { deltaX: -180, cancelable: true });
    const shift = new WheelEvent('wheel', { deltaX: -180, shiftKey: true, cancelable: true });
    act(() => surface.dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(false);
    expect(Number(surface.dataset.zoom)).toBe(before);
    act(() => surface.dispatchEvent(shift));
    expect(shift.defaultPrevented).toBe(true);
    expect(Number(surface.dataset.zoom)).toBeGreaterThan(before);
  });

  it('reports right-clicks as canvas points', () => {
    const onContextMenu = vi.fn();
    const { stage } = mount({ onContextMenu });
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
