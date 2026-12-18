// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpeedSection } from '../InspectorPanel.js';
import { SpeedTimeAccordion, type SpeedTimeAccordionValue } from './SpeedTimeAccordion.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const here = dirname(fileURLToPath(import.meta.url));

const BASE_VALUE: SpeedTimeAccordionValue = {
  clipId: 'clip-v1',
  sourceSpanUs: 4_000_000,
  mode: 'curve',
  direction: 'forward',
  speedMultiplier: 1,
  targetDurationUs: 4_000_000,
  pitchPolicy: 'preserve-pitch',
  presetId: 'hero-ramp',
  points: [
    { normalizedTime: 0, speedMultiplier: 2, easing: 'smooth' },
    { normalizedTime: 0.5, speedMultiplier: 0.5, easing: 'smooth' },
    { normalizedTime: 1, speedMultiplier: 2, easing: 'smooth' },
  ],
  audioPitchQualified: true,
  rateStretchActive: false,
};

describe('4C.4-01..08 SpeedTimeAccordion UI, single-row point triplet, legal range refusal, and 0af4b1cb CSS', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('renders human durations (no raw us), single-row 3-column point controls, custom mark on edit, and refuses impossible target durations', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onCommit = vi.fn();
    const onToggleRateStretch = vi.fn();
    await act(async () => {
      root!.render(
        <SpeedTimeAccordion
          value={BASE_VALUE}
          onCommit={onCommit}
          onToggleRateStretch={onToggleRateStretch}
        />,
      );
    });

    expect(container.textContent).not.toContain('4000000');
    expect(container.querySelector('[data-testid="speed-point-triplet"]')).not.toBeNull();

    // Editing a point marks named preset as custom while preserving points (4C.4-07)
    const snap1x = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Snap 1x',
    )!;
    await act(async () => snap1x.click());
    expect(onCommit).toHaveBeenCalledWith(
      expect.objectContaining({ presetId: 'custom', mode: 'curve' }),
      'Edit speed curve point',
    );

    // Impossible target duration (00:00.01) refuses cleanly instead of clamping nodes (4C.4-07)
    const durInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Target duration"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(durInput, '00:00.01');
      durInput.dispatchEvent(new Event('input', { bubbles: true }));
      durInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="speed-duration-error"]')).not.toBeNull();

    // Rate Stretch button toggles mode cleanly (4C.4-05)
    const stretchBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Stretch'),
    )!;
    await act(async () => stretchBtn.click());
    expect(onToggleRateStretch).toHaveBeenCalledWith(true);

    // Verify 0af4b1cb Black-Box Law, 3-column non-wrapping point triplet, >=12px, guarded focus-visible
    const css = readFileSync(join(here, 'SpeedTimeAccordion.css'), 'utf8');
    expect(css).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))');
    expect(css).toContain('background: var(--joy-bg-input, #000000)');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('mounts live inside InspectorPanel SpeedSection without raw microseconds and switches to curve mode cleanly', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onChange = vi.fn();
    await act(async () => {
      root!.render(
        <SpeedSection
          open={true}
          onToggle={() => undefined}
          clipId="clip-live-4c4"
          speed={{ rate: 1, durationUs: 4_000_000, supportsReverse: true }}
          onChange={onChange}
        />,
      );
    });

    const accordion = container.querySelector('[data-testid="inspector-speed-time-accordion"]');
    expect(accordion).not.toBeNull();
    expect(accordion!.textContent).not.toMatch(/\b\d{6,}\s*(?:us|µs)?\b/i);

    const curveTab = [...accordion!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent === 'Curve',
    );
    expect(curveTab).toBeDefined();
    await act(async () => curveTab!.click());

    expect(container.querySelector('[data-testid="speed-curve-editor-surface"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="speed-point-triplet"]')).not.toBeNull();
  });
});
