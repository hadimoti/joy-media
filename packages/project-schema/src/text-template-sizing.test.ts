import { describe, expect, it } from 'vitest';
import { TEXT_TEMPLATES, textTemplateStyleForCanvas } from './text-template-catalog.js';

describe('text template sizing', () => {
  it('preserves the existing full HD preset and scales it for 640x360', () => {
    const style = TEXT_TEMPLATES.find((item) => item.id === 'clean-title')!.style;
    expect(textTemplateStyleForCanvas(style, 1920, 1080)).toEqual(style);
    expect(textTemplateStyleForCanvas(style, 640, 360)).toMatchObject({
      fontSizePx: 34,
      fontWeight: 600,
    });
    expect(style.fontSizePx).toBe(102);
  });

  it('scales pixel-based decoration and preserves proportions for portrait frames', () => {
    const base = TEXT_TEMPLATES[0]!.style;
    const style = {
      ...base,
      maxWidth: 960,
      tracking: 6,
      stroke: { color: '#fff', widthPx: 3, opacity: 1 },
      shadow: { color: '#000', offsetX: -6, offsetY: 3, blurPx: 9, opacity: 1 },
      glow: { color: '#fff', radiusPx: 12, strength: 1 },
    };
    expect(textTemplateStyleForCanvas(style, 640, 1920)).toMatchObject({
      fontSizePx: 34,
      maxWidth: 320,
      tracking: 2,
      stroke: { widthPx: 1 },
      shadow: { offsetX: -2, offsetY: 1, blurPx: 3 },
      glow: { radiusPx: 4 },
    });
  });
});
