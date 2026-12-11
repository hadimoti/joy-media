import { expect, it } from 'vitest';
import { applyHeadlessEffects } from '@joy-media/renderer-headless';
import { evaluateEffectInstances } from './index.js';

it('exposes green and blue and matches independent FFmpeg key samples with source alpha', () => {
  const cases = [
    { screen: 'green', input: [32, 210, 48, 255], expected: [32, 96, 48, 76] },
    { screen: 'green', input: [32, 210, 48, 127], expected: [32, 96, 48, 37] },
    { screen: 'blue', input: [25, 50, 210, 255], expected: [25, 50, 98, 72] },
    { screen: 'blue', input: [0, 255, 0, 127], expected: [0, 255, 0, 127] },
  ] as const;
  for (const sample of cases) {
    const effects = evaluateEffectInstances(
      [
        {
          id: 'key',
          effectId: 'chroma-key',
          enabled: true,
          params: { screen: sample.screen, similarity: 0.1, blend: 0.22, spill: 0.7 },
        },
      ],
      0,
      undefined,
    );
    expect(effects?.[0]?.params.screen).toBe(sample.screen === 'blue' ? 1 : 0);
    const pixels = Uint8Array.from(sample.input);
    expect(applyHeadlessEffects(pixels, 1, 1, effects)[0]?.status).toBe('applied');
    sample.expected.forEach((value, index) =>
      expect(Math.abs(pixels[index]! - value)).toBeLessThanOrEqual(1),
    );
  }
});
