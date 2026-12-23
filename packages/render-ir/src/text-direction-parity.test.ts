import { describe, expect, it } from 'vitest';
import {
  resolveLogicalTextAlign,
  resolveParagraphTextDirections,
  resolveTextDirection,
  textPlateBounds,
} from './text-layout.js';

const ASTRA_DIRECTION_CASES = [
  {
    name: 'Pure Persian question with literal U+200C ZWNJ',
    text: 'چاپ دوم چه رنگی می\u200Cشود؟',
    auto: 'rtl' as const,
  },
  {
    name: 'Latin-led brand inside Persian sentence',
    text: 'JOY Media 1.2.2 را باز کن.',
    auto: 'ltr' as const,
  },
  {
    name: 'English sentence quoting a Persian word',
    text: 'In Persian, “کاغذ” means paper.',
    auto: 'ltr' as const,
  },
  {
    name: 'Persian digits and percent sign without letters',
    text: '۱۲٫۵٪',
    auto: 'rtl' as const,
  },
  {
    name: 'Latin technical metadata badge',
    text: '4K • 30 fps',
    auto: 'ltr' as const,
  },
] as const;

describe('text direction parity across Astra mixed-direction strings', () => {
  it('resolves all 5 Astra strings deterministically in auto mode', () => {
    for (const sample of ASTRA_DIRECTION_CASES) {
      expect(resolveTextDirection(sample.text), sample.name).toBe(sample.auto);
      expect(resolveTextDirection(sample.text, 'auto'), sample.name).toBe(sample.auto);
    }
    // Literal U+200C ZWNJ must survive intact in the Persian string.
    expect(ASTRA_DIRECTION_CASES[0].text.includes('\u200C')).toBe(true);
  });

  it('respects explicit per-region ltr and rtl overrides on every Astra string', () => {
    for (const sample of ASTRA_DIRECTION_CASES) {
      expect(resolveTextDirection(sample.text, 'ltr'), `${sample.name} -> ltr`).toBe('ltr');
      expect(resolveTextDirection(sample.text, 'rtl'), `${sample.name} -> rtl`).toBe('rtl');
    }
    // Highlight the two critical mixed-direction overrides:
    expect(resolveTextDirection('JOY Media 1.2.2 را باز کن.', 'auto')).toBe('ltr');
    expect(resolveTextDirection('JOY Media 1.2.2 را باز کن.', 'rtl')).toBe('rtl');
    expect(resolveTextDirection('۱۲٫۵٪', 'auto')).toBe('rtl');
    expect(resolveTextDirection('۱۲٫۵٪', 'ltr')).toBe('ltr');
  });

  it('resolves multi-paragraph Astra strings independently in auto mode and uniformly when overridden', () => {
    const combined = ASTRA_DIRECTION_CASES.map((sample) => sample.text).join('\n');
    expect(resolveParagraphTextDirections(combined, 'auto')).toEqual([
      'rtl',
      'ltr',
      'ltr',
      'rtl',
      'ltr',
    ]);
    expect(resolveParagraphTextDirections(combined, 'rtl')).toEqual([
      'rtl',
      'rtl',
      'rtl',
      'rtl',
      'rtl',
    ]);
    expect(resolveParagraphTextDirections(combined, 'ltr')).toEqual([
      'ltr',
      'ltr',
      'ltr',
      'ltr',
      'ltr',
    ]);
  });

  it('maintains logical alignment and plate-anchor parity for auto and explicit directions', () => {
    for (const sample of ASTRA_DIRECTION_CASES) {
      const autoDir = resolveTextDirection(sample.text, 'auto');
      expect(resolveLogicalTextAlign('start', autoDir), `${sample.name} start`).toBe(
        autoDir === 'rtl' ? 'right' : 'left',
      );
      expect(resolveLogicalTextAlign('end', autoDir), `${sample.name} end`).toBe(
        autoDir === 'rtl' ? 'left' : 'right',
      );
      expect(resolveLogicalTextAlign('center', autoDir), `${sample.name} center`).toBe('center');
      expect(resolveLogicalTextAlign('left', autoDir), `${sample.name} physical left`).toBe('left');
      expect(resolveLogicalTextAlign('right', autoDir), `${sample.name} physical right`).toBe(
        'right',
      );

      const plate = textPlateBounds(120, 24, 'start', 6, autoDir);
      expect(plate.x, `${sample.name} plate anchor`).toBe(autoDir === 'rtl' ? -126 : -6);
    }

    // Explicit RTL override flips logical start/end and plate anchor for Latin-led Persian copy.
    const explicitRtl = resolveTextDirection('JOY Media 1.2.2 را باز کن.', 'rtl');
    expect(resolveLogicalTextAlign('start', explicitRtl)).toBe('right');
    expect(resolveLogicalTextAlign('end', explicitRtl)).toBe('left');
    expect(textPlateBounds(120, 24, 'start', 6, explicitRtl).x).toBe(-126);

    // English sentence quoting Persian stays LTR in auto mode and anchors to the left edge.
    const quotedPersianAuto = resolveTextDirection('In Persian, “کاغذ” means paper.', 'auto');
    expect(quotedPersianAuto).toBe('ltr');
    expect(resolveLogicalTextAlign('start', quotedPersianAuto)).toBe('left');
    expect(textPlateBounds(120, 24, 'start', 6, quotedPersianAuto).x).toBe(-6);
  });
});
