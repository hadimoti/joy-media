import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLIP_KIND_DEFAULT_COLORS, dominantTrackClipColor } from './TimelineTrackColorMenu.js';

describe('Track color picker default dot mirrors clip type colors', () => {
  it('returns the exact matching studio color for every clip kind and matches app.css', () => {
    const appCss = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
    for (const [kind, hex] of Object.entries(CLIP_KIND_DEFAULT_COLORS)) {
      expect(dominantTrackClipColor([kind])).toBe(hex);
      expect(appCss).toContain(`--clip-type: ${hex};`);
    }
  });

  it('picks the majority clip type on mixed tracks and returns undefined for empty tracks', () => {
    expect(dominantTrackClipColor([])).toBeUndefined();
    expect(dominantTrackClipColor(['text', 'adjust', 'adjust'])).toBe(
      CLIP_KIND_DEFAULT_COLORS['adjust'],
    );
    expect(dominantTrackClipColor(['unknown-future-kind'])).toBeUndefined();
  });

  it('uses --track-dot-default fallback on .timeline-track-color-swatch so video tracks show clip color while audio & menu reset resolve to #7a7a7a gray', () => {
    const appCss = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
    const swatchRule = appCss.match(/(?:^|\n)\.timeline-track-color-swatch \{([\s\S]*?)\n\}/)?.[1];
    expect(swatchRule).toContain(
      'background: var(--timeline-track-color, var(--track-dot-default, #7a7a7a));',
    );
  });

  it('outranks base input[type=range] rules on .timeline-zoom-slider track, thumb, and hover/active SVG shorthand', () => {
    const appCss = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
    expect(appCss).toContain(
      "input[type='range'].timeline-zoom-slider::-webkit-slider-runnable-track",
    );
    expect(appCss).toContain("input[type='range'].timeline-zoom-slider::-webkit-slider-thumb");
    expect(appCss).toContain(
      "input[type='range'].timeline-zoom-slider:hover:not(:disabled)::-webkit-slider-thumb",
    );
    expect(appCss).toContain(
      "input[type='range'].timeline-zoom-slider:active:not(:disabled)::-webkit-slider-thumb",
    );
    expect(appCss).toContain("input[type='range'].timeline-zoom-slider::-moz-range-track");
    expect(appCss).toContain("input[type='range'].timeline-zoom-slider::-moz-range-thumb");
    const hoverRule = appCss.match(
      /input\[type='range'\]\.timeline-zoom-slider:hover:not\(:disabled\)::-webkit-slider-thumb,[\s\S]*?\{([\s\S]*?)\n\}/,
    )?.[1];
    expect(hoverRule).toMatch(/background:\s*transparent\s+url\(/);
    expect(hoverRule).toContain('box-shadow: none;');
  });
});
