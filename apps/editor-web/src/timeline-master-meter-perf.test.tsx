// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

describe('TimelineMasterMeter zero-reflow & zero-AX-churn rAF performance contract (0A-04)', () => {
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

  it('eliminates 60 Hz reflows, redundant canvas repaints, UIA AX-tree readout churn, and post-latch throttle bypass', () => {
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
      .mockImplementation(
        (() => fakeCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext,
      );

    let currentSnapshot = makeSnapshot(-18, false);
    const readSnapshotSpy = vi.fn(() => currentSnapshot);
    const handleRef = React.createRef<TimelineMasterMeterHandle>();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <TimelineMasterMeter
          readSnapshot={readSnapshotSpy}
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
    const readout = container.querySelector(
      '[data-testid="timeline-meter-readout"]',
    ) as HTMLSpanElement;
    const rail = container.querySelector('[data-testid="timeline-master-meter"]') as HTMLElement;
    expect(canvas).not.toBeNull();
    expect(resetBtn).not.toBeNull();
    expect(readout).not.toBeNull();
    expect(rail).not.toBeNull();

    // Readout span is aria-hidden so 12 Hz numeric updates never trigger Windows UIA AX-tree churn
    // while parent Reset button keeps its stable accessible label.
    expect(readout.getAttribute('aria-hidden')).toBe('true');
    expect(resetBtn.getAttribute('aria-label')).toContain(
      'Reset master sample peak overload latch',
    );
    const originalTextNode = readout.firstChild;
    expect(originalTextNode?.nodeType).toBe(3);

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
    const sampleCallsBeforeLoop = readSnapshotSpy.mock.calls.length;
    const paintsBeforeLoop = handleRef.current?.getDiagnostics().paintCount ?? 0;

    // Run 30 steady-state playback frames at 60 Hz (500 ms) at a constant -18 dBFS level.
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
    // 30 Hz throttle cuts 60 Hz polling roughly in half (<= 16 calls over 500ms).
    expect(readSnapshotSpy.mock.calls.length - sampleCallsBeforeLoop).toBeLessThanOrEqual(16);
    // Quantized pixel-dirty skip avoids redundant 2D canvas paints when bar geometry is steady.
    const steadyPaints = (handleRef.current?.getDiagnostics().paintCount ?? 0) - paintsBeforeLoop;
    expect(steadyPaints).toBeLessThanOrEqual(2);

    // Overload spike updates aria-pressed & data-latched immediately AND mutates Text.nodeValue in place.
    currentSnapshot = makeSnapshot(0, true);
    act(() => {
      const next = rafQueue.shift();
      next?.(32 * 16.666);
    });
    expect(resetBtn.dataset.latched).toBe('true');
    expect(resetBtn.getAttribute('aria-pressed')).toBe('true');
    expect(resetBtn.dataset.nearFullScale).toBe('true');
    expect(resetSetAttrSpy).toHaveBeenCalledTimes(1);
    expect(readout.firstChild).toBe(originalTextNode);
    expect(readout.textContent).toBe('+0.4');

    // Verify CSS containment rules isolate meter updates from parent Timeline layout.
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), 'TimelineMasterMeter.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toMatch(/\.timeline-master-meter-rail[\s\S]*?contain:\s*layout style paint/);
    expect(css).toMatch(/\.timeline-master-meter-reset[\s\S]*?contain:\s*strict/);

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
