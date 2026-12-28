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

  it('outranks base input[type=range] rules on .timeline-zoom-slider with centered 10rem toolbar layout and solid warm-yellow pill badge', () => {
    const appCss = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
    expect(appCss).toContain(".timeline-toolbar-zoom input[type='range'].timeline-zoom-slider");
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
    const sliderRule = appCss.match(
      /(?:^|\n)input\[type='range'\]\.timeline-zoom-slider \{([\s\S]*?)\n\}/,
    )?.[1];
    expect(sliderRule).toContain('height: 16px;');
    expect(sliderRule).toContain('align-self: center;');
    const thumbRule = appCss.match(
      /(?:^|\n)input\[type='range'\]\.timeline-zoom-slider::-webkit-slider-thumb \{([\s\S]*?)\n\}/,
    )?.[1];
    expect(thumbRule).toContain('width: 10px;');
    expect(thumbRule).toContain('height: 14px;');
    expect(thumbRule).toContain('margin-top: -5px;');
    expect(thumbRule).toContain("fill='%23ffd568'");
    expect(thumbRule).not.toContain("fill='%23323232'");
    const hoverRule = appCss.match(
      /input\[type='range'\]\.timeline-zoom-slider:hover:not\(:disabled\)::-webkit-slider-thumb,[\s\S]*?\{([\s\S]*?)\n\}/,
    )?.[1];
    expect(hoverRule).toMatch(/background:\s*transparent\s+url\(/);
    expect(hoverRule).toContain("fill='%23ffc94f'");
    expect(hoverRule).toContain('box-shadow: none;');
  });
});
