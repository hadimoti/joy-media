import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CaptionsBubbleIcon, DrawCurveIcon } from './icons.js';

describe('Timeline toolbar SVG toggles (Curves and CC)', () => {
  it('renders the supplied draw-curve and captions-bubble SVGs with currentColor fill', () => {
    const curveMarkup = renderToStaticMarkup(<DrawCurveIcon size={18} />);
    expect(curveMarkup).toContain('viewBox="0 0 512 306.65"');
    expect(curveMarkup).toContain('fill="currentColor"');
    expect(curveMarkup).toContain('M81.23 35.4h131.08V10.28');

    const ccMarkup = renderToStaticMarkup(<CaptionsBubbleIcon size={14} />);
    expect(ccMarkup).toContain('viewBox="0 0 56 56"');
    expect(ccMarkup).toContain('fill="currentColor"');
    expect(ccMarkup).toContain('M 16.5860 52.2461');
  });

  it('replaces Curves and CC text labels in TimelinePanel with icon-only accessible buttons', () => {
    const source = readFileSync(new URL('./TimelinePanel.tsx', import.meta.url), 'utf8');
    const curvesBlock = source.match(/data-testid="timeline-toggle-curves"[\s\S]*?<\/button>/)?.[0];
    const ccBlock = source.match(/data-testid="timeline-toggle-cc"[\s\S]*?<\/button>/)?.[0];
    expect(curvesBlock).toBeDefined();
    expect(curvesBlock).toContain('<DrawCurveIcon');
    expect(curvesBlock).toContain('aria-label="Curves"');
    expect(curvesBlock).not.toMatch(/>\s*Curves\s*</);

    expect(ccBlock).toBeDefined();
    expect(ccBlock).toContain('<CaptionsBubbleIcon');
    expect(ccBlock).toContain('aria-label="Captions"');
    expect(ccBlock).not.toMatch(/>\s*CC\s*</);
  });
});
