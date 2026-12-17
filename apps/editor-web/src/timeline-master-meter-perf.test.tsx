// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { measureStereoBlock, type StereoMeterSnapshot } from '@joy-media/audio-core';
import { TimelineMasterMeter, type TimelineMasterMeterHandle } from './TimelineMasterMeter.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSnapshot(peakDb: number, overload = false): StereoMeterSnapshot {
  const linear = overload ? 1.05 : Number.isFinite(peakDb) ? Math.pow(10, peakDb / 20) : 0;
  return measureStereoBlock(new Float32Array([linear, linear]), new Float32Array([linear, linear]));
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

describe('TimelineMasterMeter zero-reflow rAF performance contract (0A-04)', () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('performs zero clientWidth/clientHeight layout reads, zero getContext calls, and zero redundant DOM attribute writes during steady-state playback rAF frames', () => {
    const rafQueue: Array<(ts: number) => void> = [];
    let rafSeq = 1;
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafSeq++;
    });

    const disconnectSpy = vi.fn();
    const observeSpy = vi.fn();
    class FakeResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.callback = cb;
      }
      observe(target: Element) {
        observeSpy(target);
        this.callback(
          [
            {
              target,
              contentRect: { width: 26, height: 140 } as DOMRectReadOnly,
            } as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {
        disconnectSpy();
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: '',
    } as unknown as CanvasRenderingContext2D;

    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation((() => fakeCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext);

    let currentSnapshot = makeSnapshot(-18, false);
    const handleRef = React.createRef<TimelineMasterMeterHandle>();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <TimelineMasterMeter
          readSnapshot={() => currentSnapshot}
          active
          onResetOverload={() => {}}
          onToggleMixer={() => {}}
          meterHandleRef={handleRef}
        />,
      );
    });

    const canvas = container.querySelector(
      '[data-testid="timeline-meter-canvas"]',
    ) as HTMLCanvasElement;
    const resetBtn = container.querySelector(
      '[data-testid="timeline-meter-reset"]',
    ) as HTMLButtonElement;
    const rail = container.querySelector('[data-testid="timeline-master-meter"]') as HTMLElement;
    expect(canvas).not.toBeNull();
    expect(resetBtn).not.toBeNull();
    expect(rail).not.toBeNull();

    // Spy on layout reads and attribute mutations AFTER initial mount/first paint.
    let layoutReadCount = 0;
    Object.defineProperty(canvas, 'clientWidth', {
      configurable: true,
      get() {
        layoutReadCount += 1;
        return 26;
      },
    });
    Object.defineProperty(canvas, 'clientHeight', {
      configurable: true,
      get() {
        layoutReadCount += 1;
        return 140;
      },
    });

    const resetSetAttrSpy = vi.spyOn(resetBtn, 'setAttribute');
    const railSetAttrSpy = vi.spyOn(rail, 'setAttribute');
    const getContextCallsBeforeLoop = getContextSpy.mock.calls.length;

    // Run 30 steady-state playback frames at 60 Hz (500 ms).
    act(() => {
      for (let frame = 1; frame <= 30; frame += 1) {
        const next = rafQueue.shift();
        expect(next).toBeDefined();
        next?.(frame * 16.666);
      }
    });

    // ZERO forced layout reflow reads, ZERO repeated getContext('2d'), ZERO redundant attribute writes!
    expect(layoutReadCount).toBe(0);
    expect(getContextSpy.mock.calls.length).toBe(getContextCallsBeforeLoop);
    expect(resetSetAttrSpy).not.toHaveBeenCalled();
    expect(railSetAttrSpy).not.toHaveBeenCalled();
    expect(handleRef.current?.getDiagnostics().paintCount).toBeGreaterThanOrEqual(30);

    // State transition (overload spike) MUST immediately update aria-pressed & data-latched.
    currentSnapshot = makeSnapshot(0, true);
    act(() => {
      const next = rafQueue.shift();
      next?.(31 * 16.666);
    });
    expect(resetBtn.dataset.latched).toBe('true');
    expect(resetBtn.getAttribute('aria-pressed')).toBe('true');
    expect(resetBtn.dataset.nearFullScale).toBe('true');
    expect(resetSetAttrSpy).toHaveBeenCalledTimes(1);

    // Unmount cleans up both ResizeObserver and active rAF cleanly.
    act(() => {
      root?.unmount();
    });
    root = undefined;
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalled();
  });
});
