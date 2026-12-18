// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { POINTER_FOCUS_ATTRIBUTE } from './focus-modality.js';
import { TimelineGapSlot } from './TimelineGapSlot.js';
import { buildRippleDeleteGapPlan } from './timeline-gaps.js';

const gapSlotCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'TimelineGapSlot.css'),
  'utf8',
);

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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

describe('5E.2-02: Quiet functional timeline gap selection', () => {
  it('keeps empty timeline space quiet at rest with zero idle "Gap" text or striped hatching', () => {
    expect(gapSlotCss).toContain('background: transparent;');
    expect(gapSlotCss).not.toMatch(/repeating-linear-gradient/i);
    expect(gapSlotCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    // 0af4b1cb Black-Box Law: menu chrome uses neutral obsidian, never #000000.
    expect(gapSlotCss).not.toMatch(/background:\s*#000000/i);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const gap = { startUs: 2_000_000, endUs: 5_000_000, durationUs: 3_000_000 };

    act(() => {
      root?.render(
        <TimelineGapSlot
          trackId="track-v1"
          trackLabel="V1 Video"
          gap={gap}
          leftPx={120}
          widthPx={180}
          selected={false}
          onSelect={vi.fn()}
          onRippleDeleteGap={vi.fn()}
        />,
      );
    });

    const slot = host.querySelector<HTMLElement>('[data-timeline-gap="true"]')!;
    expect(slot).not.toBeNull();
    expect(slot.dataset.gapQuiet).toBe('true');
    expect(slot.dataset.gapSelected).toBe('false');
    // Zero idle "Gap" label text rendered in the quiet rest state.
    expect(slot.textContent?.trim()).toBe('');
  });

  it('exposes subtle interval selection via pointer, context menu, and keyboard, and dispatches Ripple Delete Gap once', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const gap = { startUs: 2_000_000, endUs: 5_000_000, durationUs: 3_000_000 };
    const onSelect = vi.fn();
    const onRippleDeleteGap = vi.fn();

    const renderSlot = (selected: boolean) => {
      act(() => {
        root?.render(
          <TimelineGapSlot
            trackId="track-v1"
            trackLabel="V1 Video"
            gap={gap}
            leftPx={120}
            widthPx={180}
            selected={selected}
            onSelect={onSelect}
            onRippleDeleteGap={onRippleDeleteGap}
          />,
        );
      });
    };

    renderSlot(false);
    const slot = host.querySelector<HTMLElement>('[data-timeline-gap="true"]')!;

    // Pointer click selects the interval.
    act(() => {
      slot.click();
    });
    expect(onSelect).toHaveBeenCalledWith('track-v1:2000000-5000000');

    // Context menu opens Ripple Delete Gap affordance.
    renderSlot(true);
    expect(slot.dataset.gapSelected).toBe('true');
    expect(slot.getAttribute('aria-selected')).toBe('true');

    act(() => {
      slot.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const menuItem = host.querySelector<HTMLButtonElement>('[role="menuitem"]');
    expect(menuItem?.textContent).toBe('Ripple Delete Gap');

    // Clicking Ripple Delete Gap dispatches once; a subsequent key press does NOT duplicate.
    act(() => {
      menuItem?.click();
      slot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(onRippleDeleteGap).toHaveBeenCalledTimes(1);
    expect(onRippleDeleteGap).toHaveBeenCalledWith('track-v1', gap);
  });

  it('builds a single validated Ripple Delete Gap plan and refuses locked tracks', () => {
    const gap = { startUs: 2_000_000, endUs: 5_000_000, durationUs: 3_000_000 };
    const clips = [
      { id: 'c1', startUs: 0, durationUs: 2_000_000 },
      { id: 'c2', startUs: 5_000_000, durationUs: 2_000_000 },
      { id: 'c3', startUs: 8_000_000, durationUs: 1_000_000 },
    ];
    const plan = buildRippleDeleteGapPlan('track-v1', clips, gap);
    expect(plan).toEqual({
      trackId: 'track-v1',
      gap,
      deltaUs: -3_000_000,
      moves: [
        { clipId: 'c2', fromStartUs: 5_000_000, toStartUs: 2_000_000 },
        { clipId: 'c3', fromStartUs: 8_000_000, toStartUs: 5_000_000 },
      ],
    });
    expect(buildRippleDeleteGapPlan('track-v1', clips, gap, { locked: true })).toBeUndefined();
  });

  it('7A-09: yields Space to global transport on pointer-focused gaps while keeping keyboard Tab+Space selection', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const gap = { startUs: 2_000_000, endUs: 5_000_000, durationUs: 3_000_000 };
    const onSelect = vi.fn();

    act(() => {
      root?.render(
        <TimelineGapSlot
          trackId="track-v1"
          trackLabel="V1 Video"
          gap={gap}
          leftPx={120}
          widthPx={180}
          selected={false}
          onSelect={onSelect}
          onRippleDeleteGap={vi.fn()}
        />,
      );
    });

    const slot = host.querySelector<HTMLElement>('[data-timeline-gap="true"]')!;

    // Pointer-focused gap: Space MUST NOT preventDefault or toggle gap selection.
    slot.setAttribute(POINTER_FOCUS_ATTRIBUTE, '');
    const pointerSpace = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      slot.dispatchEvent(pointerSpace);
    });
    expect(pointerSpace.defaultPrevented).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();

    // Keyboard-focused gap (no pointer-focus attribute): Space toggles selection cleanly.
    slot.removeAttribute(POINTER_FOCUS_ATTRIBUTE);
    const keyboardSpace = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      slot.dispatchEvent(keyboardSpace);
    });
    expect(keyboardSpace.defaultPrevented).toBe(true);
    expect(onSelect).toHaveBeenCalledWith('track-v1:2000000-5000000');
  });
});
