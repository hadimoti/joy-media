import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isOutlineTextTemplate } from './TextPanel.js';
import { TEXT_TEMPLATES, textTemplateById } from './text-template-catalog.js';

/**
 * T-D15: template thumbnails at tile size with a safe margin, and a mid-grey
 * tile behind outline text styles.
 */

const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);
const templatesPanel = readFileSync(new URL('./TemplatesPanel.tsx', import.meta.url), 'utf8');

/** The declarations of one rule of app.css, by its selector text. */
function ruleBody(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start));
}

describe('outline text templates (T-D15)', () => {
  it('marks a template with a stroke as an outline style', () => {
    expect(isOutlineTextTemplate(textTemplateById('outline-impact')!)).toBe(true);
  });

  it('leaves a solid style without a stroke as it is', () => {
    const solid = TEXT_TEMPLATES.find((template) => template.style.stroke === undefined);
    expect(solid).toBeDefined();
    expect(isOutlineTextTemplate(solid!)).toBe(false);
  });

  it('gives an outline tile a mid-grey background', () => {
    const body = ruleBody('.text-template-preview.is-outline');
    expect(body).toMatch(/background:\s*#7d7f89/);
  });

  it('scales outline stroke width proportionally to preview font size and clips gradient fills to glyphs (V122-09)', () => {
    const textPanel = readFileSync(new URL('./TextPanel.tsx', import.meta.url), 'utf8');
    expect(textPanel).toContain("paintOrder: 'stroke fill'");
    expect(textPanel).toContain(
      "WebkitBackgroundClip: fill.kind === 'linear-gradient' ? 'text' : undefined",
    );
    expect(textPanel).not.toContain(
      '`${template.style.stroke.widthPx}px ${template.style.stroke.color}`',
    );
  });
});

describe('template thumbnails (1B-07 16:9)', () => {
  it('requests the versioned 16:9 card thumbnail at 180 px height (320×180)', () => {
    expect(templatesPanel).toContain('export const TEMPLATE_THUMB_PX = TEMPLATE_THUMB_HEIGHT;');
    expect(templatesPanel).toContain('getFirstPartySceneThumbUrl(firstSceneId, TEMPLATE_THUMB_PX)');
    expect(templatesPanel).not.toContain('getFirstPartySceneThumbUrl(firstSceneId, 120)');
  });

  it('keeps the whole picture inside the tile with a safe margin', () => {
    expect(ruleBody('.template-card-preview')).toMatch(/padding:\s*var\(--space-3\)/);
    expect(ruleBody('.template-card-preview-img')).toMatch(/object-fit:\s*contain/);
  });
});
