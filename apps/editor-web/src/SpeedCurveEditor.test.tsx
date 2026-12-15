// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSpeedCurvePlacement,
  SPEED_CURVE_PRESETS,
  applySpeedCurvePreset,
  compileSpeedCurveRemap,
  trimSpeedCurve,
  type SpeedCurvePlacement,
} from '@joy-media/project-schema';
import { SpeedCurveEditor } from './SpeedCurveEditor.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const original = createSpeedCurvePlacement(
  {
    version: 1,
    presetId: 'hero',
    preservePitch: false,
    points: [
      { at: 0, speed: 1, easing: 'linear' },
      { at: 0.5, speed: 2, easing: 'smooth' },
      { at: 1, speed: 1, easing: 'hold' },
    ],
  },
  { startUs: 1_000_000, endUs: 5_000_000, mediaDurationUs: 12_000_000, direction: 'forward' },
  4_000_000,
);

let root: Root;
let container: HTMLDivElement;
const commit = vi.fn<(placement: SpeedCurvePlacement) => void>();

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  commit.mockClear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperties(HTMLDialogElement.prototype, {
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
  });
  const canvasPrototype: {
    getContext: (contextId: '2d') => CanvasRenderingContext2D | null;
  } = HTMLCanvasElement.prototype;
  vi.spyOn(canvasPrototype, 'getContext').mockReturnValue({
    measureText: (text: string) => ({ width: text.length * 7 }),
  } as unknown as CanvasRenderingContext2D);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(initial = original, disabled = false, playheadUs?: number) {
  function Harness() {
    const [placement, setPlacement] = useState(initial);
    return (
      <SpeedCurveEditor
        placement={placement}
        disabled={disabled}
        {...(playheadUs === undefined ? {} : { playheadUs })}
        onCommit={(next) => {
          commit(next);
          setPlacement(next);
        }}
      />
    );
  }
  await act(async () => root.render(<Harness />));
  const graph = container.querySelector<HTMLDivElement>('.speed-curve-graph')!;
  vi.spyOn(graph, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 144));
  return graph;
}

const points = () => [...container.querySelectorAll<HTMLButtonElement>('.speed-curve-point')];
const selectedPath = () => container.querySelector('.speed-curve-line')!.getAttribute('d');
const input = (label: string) => {
  const name = [...container.querySelectorAll('label')].find((item) => item.textContent === label);
  return container.querySelector<HTMLInputElement>(`[id="${name!.htmlFor}"]`)!;
};
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!;
const latest = () => commit.mock.lastCall![0];

async function click(element: HTMLElement) {
  await act(async () => element.click());
}
async function key(node: HTMLElement, value: string) {
  await act(async () =>
    node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true })),
  );
}
async function pointer(node: HTMLElement, type: string, x: number, y: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperty(event, 'pointerId', { value: 7 });
  await act(async () => node.dispatchEvent(event));
}

describe('Speed curve presets', () => {
  it('compiles every preset on the same four-second source window at 48 kHz', () => {
    expect(SPEED_CURVE_PRESETS).toHaveLength(9);
    for (const preset of SPEED_CURVE_PRESETS) {
      const next = applySpeedCurvePreset(original, preset.id);
      expect(next.source).toEqual(original.source);
      expect(next.durationUs).toBe(original.durationUs);
      expect(next.curve.preservePitch).toBe(original.curve.preservePitch);
      expect(next.curve.presetId).toBe(preset.id);
      expect(
        compileSpeedCurveRemap(next, {
          sourceFrameRate: { num: 30, den: 1 },
          audioSampleRate: 48_000,
        }).remap.keyframes.length,
      ).toBeGreaterThan(1);
    }
    expect(
      SPEED_CURVE_PRESETS.find((item) => item.id === 'bullet')!.points.some(
        (item) => item.speed === 0.2 && item.easing === 'hold',
      ),
    ).toBe(true);
  });

  it('commits one preset and marks later point edits custom', async () => {
    await mount();
    const selector = container.querySelector<HTMLSelectElement>('select[id$="-preset"]')!;
    await act(async () => {
      selector.value = 'montage';
      selector.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(latest().curve.presetId).toBe('montage');
    const selected = points()[0]!;
    await key(selected, 'ArrowUp');
    expect(commit).toHaveBeenCalledTimes(2);
    expect(latest().curve.presetId).toBe('custom');
  });

  it('disables presets on a retained partial domain', async () => {
    await mount(trimSpeedCurve(original, 1_000_000, 3_000_000));
    expect(container.querySelector<HTMLSelectElement>('select[id$="-preset"]')!.disabled).toBe(
      true,
    );
  });
});

describe('SpeedCurveEditor', () => {
  it('previews a pointer drag, snaps to 1x, and commits only on pointer release', async () => {
    await mount(original, false, 1_000_000);
    const before = selectedPath();
    const middle = points()[1]!;
    expect(container.querySelector('.speed-curve-playhead')?.getAttribute('x1')).toBe('81');
    const y = 12 + ((Math.log(8) - Math.log(2)) / (Math.log(8) - Math.log(0.1))) * 120;
    const unityY = 12 + (Math.log(8) / (Math.log(8) - Math.log(0.1))) * 120;
    await pointer(middle, 'pointerdown', 150, y);
    await pointer(middle, 'pointermove', 165, unityY);
    expect(selectedPath()).not.toBe(before);
    expect(commit).not.toHaveBeenCalled();
    await pointer(middle, 'pointerup', 165, unityY);
    await pointer(middle, 'lostpointercapture', 165, unityY);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(latest().curve.points[1]?.speed).toBe(1);
    expect(latest().curve.presetId).toBe('custom');
    expect(latest().durationUs).toBe(original.durationUs);
  });

  it.each(['pointercancel', 'escape'] as const)(
    'discards a drag cancelled through %s',
    async (cancel) => {
      await mount();
      const before = selectedPath();
      const point = points()[1]!;
      await pointer(point, 'pointerdown', 150, 50);
      await pointer(point, 'pointermove', 170, 64);
      expect(selectedPath()).not.toBe(before);
      if (cancel === 'escape') await key(point, 'Escape');
      else await pointer(point, cancel, 170, 64);
      await pointer(point, 'pointerup', 170, 64);
      expect(selectedPath()).toBe(before);
      expect(commit).not.toHaveBeenCalled();
    },
  );

  it('adds on graph double-click and removes and adjusts focused points with the keyboard', async () => {
    const graph = await mount();
    await act(async () => {
      graph.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 90, clientY: 72 }));
    });
    expect(points()).toHaveLength(4);
    expect(latest().curve.points[1]?.at).toBeCloseTo((90 - 12) / 276);
    await key(points()[1]!, 'ArrowUp');
    expect(commit).toHaveBeenCalledTimes(2);
    await key(points()[1]!, 'Delete');
    expect(points()).toHaveLength(3);
    await key(points()[0]!, 'Delete');
    expect(commit).toHaveBeenCalledTimes(3);
  });

  it('uses one point row, rejects invalid values and edits easing', async () => {
    await mount();
    await click(points()[1]!);
    expect(container.querySelector('[data-compact-layout="3"]')).not.toBeNull();
    const speed = input('Speed');
    await act(async () => {
      speed.focus();
      speed.value = '9';
      speed.blur();
    });
    expect(container.textContent).toContain('speed must be in');
    expect(commit).not.toHaveBeenCalled();
    const at = input('At');
    await act(async () => {
      at.focus();
      at.value = '4';
      at.blur();
    });
    expect(container.textContent).toContain('span at least');
    expect(commit).not.toHaveBeenCalled();
    const easing = [...container.querySelectorAll('select')].find((item) =>
      [...item.options].some((option) => option.value === 'hold'),
    )!;
    await act(async () => {
      easing.value = 'hold';
      easing.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(latest().curve.points[1]?.easing).toBe('hold');
  });

  it('moves the unchanged point-control triplet into the shared narrow sheet', async () => {
    const getter = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!.get!;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('compact-field-group') ? 80 : getter.call(this);
    });
    await mount();
    const group = container.querySelector('[data-compact-layout="3"]')!;
    expect(group.getAttribute('data-compact-fallback')).toBe('true');
    const originalField = input('Speed');
    await click(group.querySelector<HTMLButtonElement>('[aria-label="Expand Point controls"]')!);
    expect(group.querySelector('dialog')?.open).toBe(true);
    expect(group.getAttribute('data-compact-expanded')).toBe('true');
    expect(input('Speed')).toBe(originalField);
  });

  it('updates point fields on selection and history readback and drops a stale numeric draft', async () => {
    await act(async () => root.render(<SpeedCurveEditor placement={original} onCommit={commit} />));
    expect(input('Speed').value).toBe('1');
    await click(points()[1]!);
    expect(input('Speed').value).toBe('2');
    const speed = input('Speed');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(speed, '7');
      speed.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(speed.value).toBe('7');
    const changed = { ...original, source: { ...original.source, direction: 'reverse' as const } };
    await act(async () => root.render(<SpeedCurveEditor placement={changed} onCommit={commit} />));
    expect(input('Speed')).toBe(speed);
    expect(speed.value).toBe('2');
    const next = {
      ...changed,
      curve: {
        ...changed.curve,
        points: changed.curve.points.map((point, index) =>
          index === 1 ? { ...point, speed: 3 } : point,
        ),
      },
    };
    await act(async () => root.render(<SpeedCurveEditor placement={next} onCommit={commit} />));
    expect(speed.value).toBe('3');
    await act(async () => root.render(<SpeedCurveEditor placement={original} onCommit={commit} />));
    expect(speed.value).toBe('2');
    expect(commit).not.toHaveBeenCalled();
  });

  it('discards a drag if the controlling placement changes before pointer release', async () => {
    await act(async () => root.render(<SpeedCurveEditor placement={original} onCommit={commit} />));
    const graph = container.querySelector<HTMLDivElement>('.speed-curve-graph')!;
    vi.spyOn(graph, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 144));
    const middle = points()[1]!;
    await pointer(middle, 'pointerdown', 150, 50);
    await pointer(middle, 'pointermove', 170, 64);
    const changed = { ...original, source: { ...original.source, direction: 'reverse' as const } };
    await act(async () => root.render(<SpeedCurveEditor placement={changed} onCommit={commit} />));
    await pointer(middle, 'pointerup', 170, 64);
    expect(commit).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLSelectElement>('.speed-curve-header select')?.value).toBe(
      'reverse',
    );
  });

  it('refuses a shape whose effective speed falls below the legal range at the locked duration', async () => {
    await mount();
    const speed = input('Speed');
    await act(async () => {
      speed.focus();
      speed.value = '0.1';
      speed.blur();
    });
    expect(container.textContent).toContain('illegal instantaneous speed');
    expect(commit).not.toHaveBeenCalled();
  });

  it('keeps the original retained domain and source window when an authored shape is edited or reversed', async () => {
    const retained = trimSpeedCurve(original, 1_000_000, 3_000_000);
    await mount(retained);
    expect(points()[0]!.disabled).toBe(true);
    expect(points()[2]!.disabled).toBe(true);
    expect(button('Reset 1×').disabled).toBe(true);
    await key(points()[1]!, 'ArrowUp');
    expect(latest().domain).toEqual({ start: 0.25, end: 0.75 });
    expect(latest().source).toEqual(retained.source);
    expect(latest().curve.points[0]).toEqual(original.curve.points[0]);
    const direction = container.querySelector<HTMLSelectElement>('.speed-curve-header select')!;
    await act(async () => {
      direction.value = 'reverse';
      direction.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(latest().source).toEqual({ ...retained.source, direction: 'reverse' });
    expect(latest().curve.preservePitch).toBe(retained.curve.preservePitch);
    expect(latest().durationUs).toBe(retained.durationUs);
  });

  it('supports add, smooth and reset without changing duration and skips a no-op reset', async () => {
    await mount();
    await click(button('Add point'));
    expect(latest().curve.points).toHaveLength(4);
    await click(button('Smooth all'));
    expect(
      latest()
        .curve.points.slice(0, -1)
        .every((point) => point.easing === 'smooth'),
    ).toBe(true);
    await click(button('Reset 1×'));
    expect(latest().curve.points.map((point) => point.speed)).toEqual([1, 1]);
    expect(latest().durationUs).toBe(original.durationUs);
    await click(button('Reset 1×'));
    expect(commit).toHaveBeenCalledTimes(3);
  });

  it('keeps the three curve actions together and reachable in order', async () => {
    await mount();
    const row = container.querySelector('.speed-curve-row')!;
    const actions = [...row.querySelectorAll('button')];
    expect(actions.map((action) => action.textContent?.trim())).toEqual([
      'Add point',
      'Smooth all',
      'Reset 1×',
    ]);
    expect(actions.every((action) => !action.disabled)).toBe(true);
  });

  it('keeps curve actions inert for a disabled editor', async () => {
    const graph = await mount(original, true);
    expect(points().every((point) => point.disabled)).toBe(true);
    expect(button('Add point').disabled).toBe(true);
    await act(async () =>
      graph.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 90, clientY: 72 })),
    );
    expect(commit).not.toHaveBeenCalled();
  });
});
