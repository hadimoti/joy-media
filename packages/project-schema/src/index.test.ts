import { describe, expect, it } from 'vitest';
import { CONTENT_FONT_FAMILIES, canonicalizeContentFontFamily } from './index.js';

describe('@joy-media/project-schema scaffold', () => {
  it('exports canonical content font helpers', () => {
    expect(CONTENT_FONT_FAMILIES).toContain('Vazirmatn Variable');
    expect(canonicalizeContentFontFamily('Yekan Bakh')).toBe('Vazirmatn Variable');
  });
});
