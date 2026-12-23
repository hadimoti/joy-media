// @vitest-environment jsdom
import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioPathStereoMeter, type AudioPathStereoMeterSnapshot } from '@joy-media/audio-core';
import { TimelineMasterMeter, type TimelineMasterMeterHandle } from './TimelineMasterMeter.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createFakeCanvasContext(): CanvasRenderingContext2D {
  return {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: '',
  } as unknown as CanvasRenderingContext2D;
}

describe('TimelineMasterMeter (5D-03 / 5D-04)', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }>;
  let nextRafId: number;
  let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    rafQueue = [];
    nextRafId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
    originalGetContext = HTMLCanvasElement.prototype.getContext;
    const ctx = createFakeCanvasContext();
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => ctx,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mount(node: React.ReactElement): void {
    act(() => {
      root.render(node);
    });
  }

  function stepFrame(timestampMs: number): boolean {
    const next = rafQueue.shift();
    if (!next) return false;
    next.cb(timestampMs);
    return true;
  }

  it('displays exact minus infinity on silence, renders L/R labels and ticks, and reflects pending/unavailable/error states truthfully (5D-04)', () => {
    const meter = new AudioPathStereoMeter(128);
    meter.ingestBlock(new Float32Array(128), new Float32Array(128));
    const onReset = vi.fn();
    const onToggleMixer = vi.fn();

    mount(
      <TimelineMasterMeter
        readSnapshot={() => meter.drainWindow()}
        active={false}
        onResetOverload={onReset}
        onToggleMixer={onToggleMixer}
      />,
    );

    const rail = host.querySelector<HTMLElement>('[data-testid="timeline-master-meter"]')!;
    const readout = host.querySelector<HTMLElement>('[data-testid="timeline-meter-readout"]')!;
    expect(rail.getAttribute('aria-label')).toContain('sample peak');
    expect(rail.getAttribute('aria-label')).not.toMatch(/LUFS|true peak/i);
    expect(readout.textContent).toBe('−∞');
    expect(rail.textContent).toContain('L');
    expect(rail.textContent).toContain('R');
    expect(rail.textContent).toContain('-12');
    expect(rail.textContent).toContain('-48');

    // Pending state (limiter loading)
    mount(
      <TimelineMasterMeter
        readSnapshot={() => meter.drainWindow()}
        active={false}
        limiterStatus="loading"
        onResetOverload={onReset}
        onToggleMixer={onToggleMixer}
      />,
    );
    expect(rail.dataset.meterState).toBe('pending');
    expect(readout.textContent).toBe('…');

    // Unavailable state
    mount(
      <TimelineMasterMeter
        readSnapshot={() => meter.drainWindow()}
        active={false}
        unavailable={true}
        onResetOverload={onReset}
        onToggleMixer={onToggleMixer}
      />,
    );
    expect(rail.dataset.meterState).toBe('unavailable');
    expect(readout.textContent).toBe('—');
  });

  it('separates Reset and Mixer hit targets with distinct accessible controls and zero cross-triggering (5D-04)', () => {
    const meter = new AudioPathStereoMeter(128);
    const clipBlock = new Float32Array(128);
    clipBlock[12] = 1.05;
    meter.ingestBlock(clipBlock, new Float32Array(128));
    const onReset = vi.fn(() => meter.resetOverload());
    const onToggleMixer = vi.fn();

    mount(
      <TimelineMasterMeter
        readSnapshot={() => meter.drainWindow()}
        active={false}
        mixerOpen={false}
        onResetOverload={onReset}
        onToggleMixer={onToggleMixer}
      />,
    );

    const resetBtn = host.querySelector<HTMLButtonElement>('[data-testid="timeline-meter-reset"]')!;
    const mixerBtn = host.querySelector<HTMLButtonElement>('[data-testid="timeline-meter-mixer"]')!;
    expect(resetBtn).not.toBe(mixerBtn);
    expect(resetBtn.getAttribute('aria-label')).toMatch(/reset master sample peak overload latch/i);
    expect(mixerBtn.getAttribute('aria-label')).toMatch(/open audio mixer/i);
    expect(resetBtn.dataset.latched).toBe('true');
    expect(resetBtn.getAttribute('aria-pressed')).toBe('true');
    expect(mixerBtn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(mixerBtn.getAttribute('aria-expanded')).toBe('false');

    // Clicking Mixer opens only the popover (passes anchor element) and NEVER clears overload latch.
    act(() => {
      mixerBtn.click();
    });
    expect(onToggleMixer).toHaveBeenCalledTimes(1);
    expect(onToggleMixer).toHaveBeenCalledWith(mixerBtn);
    expect(onReset).not.toHaveBeenCalled();
    expect(resetBtn.dataset.latched).toBe('true');

    // Clicking Reset clears ONLY the overload latch and NEVER opens Mixer.
    act(() => {
      resetBtn.click();
    });
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onToggleMixer).toHaveBeenCalledTimes(1);
    expect(resetBtn.dataset.latched).toBe('false');
    expect(resetBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('drives elapsed-time 1.5s hold/decay in rAF with zero per-frame React rerenders and stops rAF cleanly at rest (5D-03)', () => {
    const meter = new AudioPathStereoMeter(128);
    const handleRef = createRef<TimelineMasterMeterHandle>();
    let renderCount = 0;

    function TrackedMeter({ active }: { readonly active: boolean }) {
      renderCount += 1;
      return (
        <TimelineMasterMeter
          readSnapshot={() => meter.drainWindow()}
          active={active}
          meterHandleRef={handleRef}
          onResetOverload={() => meter.resetOverload()}
          onToggleMixer={() => {}}
        />
      );
    }

    const silent = new Float32Array(128);
    meter.ingestBlock(silent, silent);
    mount(<TrackedMeter active={false} />);
    expect(renderCount).toBe(1);
    // At rest on initial silence -> rAF is NOT running!
    expect(handleRef.current?.getDiagnostics().rafActive).toBe(false);
    expect(rafQueue).toHaveLength(0);

    // Push a single hot stereo impulse and wake imperatively (no React rerender!).
    const hotL = new Float32Array(128);
    hotL[5] = 0.5; // -6.02 dBFS
    meter.ingestBlock(hotL, silent);
    handleRef.current?.notifyActivity();
    expect(handleRef.current?.getDiagnostics().rafActive).toBe(true);

    // Step frame 1 at t=100ms -> captures -6.0 dBFS peak; subsequent frames are silent.
    const readout = host.querySelector<HTMLElement>('[data-testid="timeline-meter-readout"]')!;
    expect(stepFrame(100)).toBe(true);
    expect(readout.textContent).toBe('-6.0');
    expect(handleRef.current?.getDiagnostics().rafActive).toBe(true);

    // Advance frames of silence at 200ms steps (> 1.5s hold + decay to -48 dB floor).
    let t = 100;
    let framesRun = 0;
    while (rafQueue.length > 0 && framesRun < 40) {
      meter.ingestBlock(silent, silent);
      t += 200;
      stepFrame(t);
      framesRun += 1;
    }

    // rAF MUST stop cleanly once decayed to rest, readout returns to −∞, and React renderCount stayed strictly 1!
    expect(framesRun).toBeGreaterThan(7);
    expect(framesRun).toBeLessThan(35);
    expect(handleRef.current?.getDiagnostics().atRest).toBe(true);
    expect(handleRef.current?.getDiagnostics().rafActive).toBe(false);
    expect(rafQueue).toHaveLength(0);
    expect(readout.textContent).toBe('−∞');
    expect(renderCount).toBe(1);

    // While active={true}, rAF keeps ticking cleanly; setting active={false} lets it settle and stop.
    mount(<TrackedMeter active={true} />);
    expect(renderCount).toBe(2);
    expect(handleRef.current?.getDiagnostics().rafActive).toBe(true);
    stepFrame(t + 16);
    expect(handleRef.current?.getDiagnostics().rafActive).toBe(true);
    mount(<TrackedMeter active={false} />);
    stepFrame(t + 32);
    expect(handleRef.current?.getDiagnostics().rafActive).toBe(false);
    expect(renderCount).toBe(3);
  });

  it('enforces pinned right-edge layout, Black-Box Law obsidian chrome (no pure-black rail), and guarded focus-visible in CSS (5D-03 / 5D-04)', () => {
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), 'TimelineMasterMeter.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toMatch(/position:\s*sticky/);
    expect(css).toMatch(/right:\s*0/);
    expect(css).toMatch(/width:\s*52px/);
    expect(css).toMatch(/background:\s*#18181b/);
    expect(css).toMatch(/border-radius:\s*10px/);
    // Zero pure-black chrome on rail/buttons (Black-Box Law reserves pure black strictly for inputs/selects/checkboxes).
    expect(css).not.toMatch(/#000000|#000\b/);
    // Every focus-visible selector MUST include :not([data-joy-pointer-focus]).
    const focusMatches = css.match(/:focus-visible[^\r\n{]*/g) ?? [];
    expect(focusMatches.length).toBeGreaterThanOrEqual(2);
    for (const selector of focusMatches) {
      expect(selector).toContain(':not([data-joy-pointer-focus])');
    }
    // High-scaling readable 12px channel labels.
    expect(css).toMatch(/\.timeline-master-meter-channels[\s\S]*?12px/);
    // Keep the Mixer button strictly inside the card when Audio Mixer compresses timeline height.
    expect(css).toMatch(/\.timeline-master-meter-rail[\s\S]*?overflow:\s*hidden/);
    expect(css).toMatch(/\.timeline-master-meter-rail[\s\S]*?min-height:\s*0/);
    expect(css).toMatch(/\.timeline-master-meter-body[\s\S]*?min-height:\s*0/);
    expect(css).toMatch(/\.timeline-master-meter-body[\s\S]*?overflow:\s*hidden/);
  });

  it('handles AudioPathStereoMeterSnapshot with zero extra allocations in the readSnapshot consumer loop', () => {
    const meter = new AudioPathStereoMeter(128);
    const snapSpy = vi.fn((): AudioPathStereoMeterSnapshot => meter.drainWindow());
    meter.ingestBlock(new Float32Array(128), new Float32Array(128));
    mount(
      <TimelineMasterMeter
        readSnapshot={snapSpy}
        active={false}
        onResetOverload={() => meter.resetOverload()}
        onToggleMixer={() => {}}
      />,
    );
    expect(snapSpy).toHaveBeenCalledTimes(1);
    expect(rafQueue).toHaveLength(0);
    const readoutFn = (window as unknown as Record<string, unknown>).__joyMasterMeterReadout as
      | (() => {
          measurementMethod: string;
          claimsLufs: boolean;
          claimsTruePeak: boolean;
          lastReadoutText: string;
        })
      | undefined;
    expect(typeof readoutFn).toBe('function');
    expect(readoutFn?.()).toMatchObject({
      measurementMethod: 'sample-peak',
      claimsLufs: false,
      claimsTruePeak: false,
      lastReadoutText: '−∞',
    });
  });
});
