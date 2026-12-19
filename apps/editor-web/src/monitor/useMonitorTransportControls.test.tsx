// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useMonitorTransportControls,
  type MonitorTransportControls,
} from './useMonitorTransportControls.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Monitor transport reverse', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let frames: Array<(now: number) => void> = [];

  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (callback: (now: number) => void) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    vi.unstubAllGlobals();
  });

  it('steps the playhead back in whole microseconds, so every step is accepted', async () => {
    const seek = vi.fn((timeUs: number) => {
      // The playhead refuses anything but a whole, non-negative number (as the app's scheduler does).
      if (!Number.isSafeInteger(timeUs) || timeUs < 0) throw new Error('timeUs must be an integer');
    });
    let controls: MonitorTransportControls | undefined;
    function Probe() {
      controls = useMonitorTransportControls({
        playheadUs: 2_000_000,
        playing: false,
        durationUs: 3_000_000,
        frameRate: { num: 30, den: 1 },
        seek,
        togglePlayback: () => undefined,
      });
      return null;
    }
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root?.render(createElement(Probe)));

    await act(async () => controls?.pressJkl('j'));
    // Frames arrive at fractional millisecond times, as the browser's clock does.
    await act(async () => {
      let now = 1000.37;
      for (let index = 0; index < 6; index += 1) {
        const next = frames.shift();
        next?.(now);
        now += 33.3337;
      }
    });

    expect(seek.mock.calls.length).toBeGreaterThan(1);
    for (const [timeUs] of seek.mock.calls) expect(Number.isSafeInteger(timeUs)).toBe(true);
    const last = seek.mock.calls.at(-1)?.[0] ?? 2_000_000;
    expect(last).toBeLessThan(2_000_000);
  });

  it('synchronizes togglePlayPause across standard 1x playback, J/L shuttle motion, and external stops', async () => {
    let playingState = false;
    const togglePlayback = vi.fn(() => {
      playingState = !playingState;
    });
    const seek = vi.fn();
    let controls: MonitorTransportControls | undefined;
    function Probe({ playing }: { readonly playing: boolean }) {
      controls = useMonitorTransportControls({
        playheadUs: 1_500_000,
        playing,
        durationUs: 5_000_000,
        frameRate: { num: 30, den: 1 },
        seek,
        togglePlayback,
      });
      return null;
    }
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root?.render(createElement(Probe, { playing: false })));

    // 1. Play from idle starts engine playback with idle JKL shuttle multiplier.
    await act(async () => controls?.togglePlayPause());
    expect(togglePlayback).toHaveBeenCalledTimes(1);
    expect(playingState).toBe(true);
    await act(async () => root?.render(createElement(Probe, { playing: true })));
    expect(controls?.jkl).toEqual({ direction: 0, level: 0 });

    // 2. Pause while playing stops engine playback cleanly.
    await act(async () => controls?.togglePlayPause());
    expect(togglePlayback).toHaveBeenCalledTimes(2);
    expect(playingState).toBe(false);
    await act(async () => root?.render(createElement(Probe, { playing: false })));

    // 3. Pressing L once starts 1x engine playback; an external stop resets JKL to idle.
    await act(async () => controls?.pressJkl('l'));
    expect(playingState).toBe(true);
    expect(controls?.jkl).toEqual({ direction: 1, level: 0 });
    await act(async () => root?.render(createElement(Probe, { playing: true })));
    playingState = false;
    await act(async () => root?.render(createElement(Probe, { playing: false })));
    expect(controls?.jkl).toEqual({ direction: 0, level: 0 });

    // 4. Reverse shuttle (J) is stopped by togglePlayPause without starting 1x forward playback.
    await act(async () => controls?.pressJkl('j'));
    expect(controls?.jkl).toEqual({ direction: -1, level: 0 });
    const callsBeforeStopShuttle = togglePlayback.mock.calls.length;
    await act(async () => controls?.togglePlayPause());
    expect(controls?.jkl).toEqual({ direction: 0, level: 0 });
    expect(togglePlayback.mock.calls.length).toBe(callsBeforeStopShuttle);
  });
});
