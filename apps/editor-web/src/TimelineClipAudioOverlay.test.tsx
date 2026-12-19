// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gainDbToPercentY, TimelineClipAudioOverlay } from './TimelineClipAudioOverlay.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const overlayCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'TimelineClipAudioOverlay.css'),
  'utf8',
);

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

describe('5B-09: Volume rubberband and fade handles with transient preview, cancel, and single commit', () => {
  it('enforces quiet rest styling, guarded focus-visible, and monotonic dB mapping', () => {
    expect(overlayCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    expect(overlayCss).not.toMatch(/background:\s*#000000/i);
    expect(gainDbToPercentY(12)).toBeCloseTo(10, 4);
    expect(gainDbToPercentY(-60)).toBeCloseTo(90, 4);
    expect(gainDbToPercentY(0)).toBeLessThan(gainDbToPercentY(-12));
  });

  it('previews gain and fade changes transiently, cancels cleanly on Escape, and commits once on Enter', () => {
    const onCommit = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <TimelineClipAudioOverlay
          clipId="aud-1"
          clipDurationUs={4_000_000}
          clipWidthPx={240}
          gainDb={0}
          fadeInUs={0}
          fadeOutUs={0}
          onCommit={onCommit}
        />,
      );
    });

    const overlay = host.querySelector<HTMLElement>('[data-testid="clip-audio-overlay-aud-1"]')!;
    const gainBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="clip-audio-gain-handle"]',
    )!;
    expect(gainBtn.getAttribute('aria-label')).toMatch(/^Clip aud-1 volume rubberband/);
    expect(overlay.getAttribute('data-preview-active')).toBe('false');
    // ArrowUp twice -> transient preview +2 dB (0 commits yet)
    act(() => {
      gainBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    act(() => {
      gainBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(overlay.getAttribute('data-preview-active')).toBe('true');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('+2.0 dB');

    // Escape cancels transient preview with 0 commits
    act(() => {
      gainBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(overlay.getAttribute('data-preview-active')).toBe('false');
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(onCommit).not.toHaveBeenCalled();

    // ArrowDown then Enter commits strictly 1 authoritative edit
    act(() => {
      gainBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    act(() => {
      gainBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ clipId: 'aud-1', kind: 'gain', value: -1 });

    // Fade-in handle ArrowRight + Enter commits 1 fade edit
    const fadeInBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="clip-audio-fade-in-handle"]',
    )!;
    expect(fadeInBtn.getAttribute('aria-label')).toMatch(/^Clip aud-1 fade in/);
    act(() => {
      fadeInBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    act(() => {
      fadeInBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith({
      clipId: 'aud-1',
      kind: 'fadeIn',
      value: 100_000,
    });

    // Pointer drag on fade-out handle previews transiently and commits strictly once on pointerup
    const fadeOutBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="clip-audio-fade-out-handle"]',
    )!;
    expect(fadeOutBtn.getAttribute('aria-label')).toMatch(/^Clip aud-1 fade out/);
    const makePointer = (type: string, clientX: number, clientY: number) =>
      Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }), {
        pointerId: 7,
      });
    act(() => {
      fadeOutBtn.dispatchEvent(makePointer('pointerdown', 200, 10));
    });
    act(() => {
      fadeOutBtn.dispatchEvent(makePointer('pointermove', 170, 10)); // 30px / 240px * 4s = 500_000us
    });
    expect(onCommit).toHaveBeenCalledTimes(2); // still transient
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Fade Out 0.50s');
    act(() => {
      fadeOutBtn.dispatchEvent(makePointer('pointerup', 170, 10));
    });
    expect(onCommit).toHaveBeenCalledTimes(3);
    expect(onCommit).toHaveBeenLastCalledWith({
      clipId: 'aud-1',
      kind: 'fadeOut',
      value: 500_000,
    });

    // Pointer cancel aborts drag with 0 commits
    act(() => {
      gainBtn.dispatchEvent(makePointer('pointerdown', 100, 20));
      gainBtn.dispatchEvent(makePointer('pointermove', 100, 5));
      gainBtn.dispatchEvent(makePointer('pointercancel', 100, 5));
    });
    expect(onCommit).toHaveBeenCalledTimes(3);
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it('uses human clipLabel in rubberband and fade aria-labels instead of leaking raw UUIDs (BUG-09)', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <TimelineClipAudioOverlay
          clipId="voice-folder-import-2a5a66fcc574b9c34c0e1fb6397bcdc6-7d04ded5"
          clipLabel="01 servo small servo movement 0"
          clipDurationUs={4_000_000}
          clipWidthPx={240}
          gainDb={0}
          fadeInUs={0}
          fadeOutUs={0}
          onCommit={() => undefined}
        />,
      );
    });
    const gainBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="clip-audio-gain-handle"]',
    )!;
    const fadeInBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="clip-audio-fade-in-handle"]',
    )!;
    expect(gainBtn.getAttribute('aria-label')).toBe(
      'Clip 01 servo small servo movement 0 volume rubberband 0.0 dB',
    );
    expect(fadeInBtn.getAttribute('aria-label')).toBe(
      'Clip 01 servo small servo movement 0 fade in 0.00s',
    );
  });
});
