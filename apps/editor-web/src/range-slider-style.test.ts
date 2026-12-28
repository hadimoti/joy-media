import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('Canonical range slider styling matches timeline zoom capsule', () => {
  const appCss = readFileSync(new URL('./app.css', import.meta.url), 'utf8');

  const ruleBody = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = appCss.match(new RegExp(`(?:^|\\n)${escaped} \\{([\\s\\S]*?)\\n\\}`));
    expect(match, `Missing CSS rule for ${selector}`).not.toBeNull();
    return match![1] ?? '';
  };

  it('uses a 16px hit box and transparent background on base input[type=range]', () => {
    const base = ruleBody("input[type='range']");
    expect(base).toContain('-webkit-appearance: none;');
    expect(base).toContain('appearance: none;');
    expect(base).toContain('height: 16px;');
    expect(base).toContain('background: transparent;');
  });

  it('uses a 4px borderless pill track with --joy-range-track-bg fallback on webkit and moz', () => {
    for (const selector of [
      "input[type='range']::-webkit-slider-runnable-track",
      "input[type='range']::-moz-range-track",
    ]) {
      const body = ruleBody(selector);
      expect(body).toContain('height: 4px;');
      expect(body).toContain('border: 0;');
      expect(body).toContain('border-radius: 999px;');
      expect(body).toContain('background: var(--joy-range-track-bg, var(--joy-bg-inset));');
    }
  });

  it('uses an 8x12 vertical rounded-rectangle gold capsule thumb (no circle or shadow)', () => {
    const webkitThumb = ruleBody("input[type='range']::-webkit-slider-thumb");
    expect(webkitThumb).toContain('width: 8px;');
    expect(webkitThumb).toContain('height: 12px;');
    expect(webkitThumb).toContain('margin-top: -4px;');
    expect(webkitThumb).toContain('border: 0;');
    expect(webkitThumb).toContain('border-radius: 3px;');
    expect(webkitThumb).not.toContain('border-radius: 50%');
    expect(webkitThumb).toContain('background: var(--joy-accent);');
    expect(webkitThumb).toContain('box-shadow: none;');
    expect(webkitThumb).toContain('cursor: ew-resize;');

    const mozThumb = ruleBody("input[type='range']::-moz-range-thumb");
    expect(mozThumb).toContain('width: 8px;');
    expect(mozThumb).toContain('height: 12px;');
    expect(mozThumb).toContain('border: 0;');
    expect(mozThumb).toContain('border-radius: 3px;');
    expect(mozThumb).not.toContain('border-radius: 50%');
    expect(mozThumb).toContain('background: var(--joy-accent);');
    expect(mozThumb).toContain('box-shadow: none;');
    expect(mozThumb).toContain('cursor: ew-resize;');
  });

  it('guards focus-visible with :not([data-joy-pointer-focus]) and keeps disabled thumb state', () => {
    const focusRule = ruleBody("input[type='range']:focus-visible:not([data-joy-pointer-focus])");
    expect(focusRule).toContain('outline: 1.5px solid var(--joy-accent);');
    expect(focusRule).toContain('border-radius: var(--radius-xs);');

    const disabledRule = ruleBody("input[type='range']:disabled");
    expect(disabledRule).toContain('cursor: not-allowed;');
    expect(disabledRule).toContain('opacity: 0.55;');

    for (const selector of [
      "input[type='range']:disabled::-webkit-slider-thumb",
      "input[type='range']:disabled::-moz-range-thumb",
    ]) {
      const body = ruleBody(selector);
      expect(body).toContain('background: var(--joy-text-faint);');
      expect(body).toContain('cursor: not-allowed;');
    }
  });

  it('provides hover/active accent-hover feedback and removes boxed .inspector-prop range rule', () => {
    expect(appCss).toContain(
      "input[type='range']:hover:not(:disabled)::-webkit-slider-thumb,\ninput[type='range']:active:not(:disabled)::-webkit-slider-thumb",
    );
    expect(appCss).toContain(
      "input[type='range']:hover:not(:disabled)::-moz-range-thumb,\ninput[type='range']:active:not(:disabled)::-moz-range-thumb",
    );
    expect(appCss).not.toContain(".inspector-prop input[type='range']");
  });

  it('declares --joy-range-track-inset and applies it on recessed #191919 slider containers', () => {
    expect(ruleBody(':root')).toContain('--joy-range-track-inset: #0c0c0c;');
    for (const selector of [
      '.inspector-effect-item',
      '.inspector-adjustment-group',
      '.compact-field-group-dialog.is-expanded',
      '.audio-mix-workspace .audio-strip',
    ]) {
      expect(ruleBody(selector)).toContain('--joy-range-track-bg: var(--joy-range-track-inset);');
    }
  });
});
