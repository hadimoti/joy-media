import { expect, it } from 'vitest';
import { log100ToSrgb } from '@joy-media/visual-effects';
import { applyHeadlessEffects } from './index.js';

it('maps declared Log 100 to working sRGB before creative effects and preserves alpha', () => {
  expect(
    [0, 48, 96, 128, 160, 192, 255].map((value) => Math.round(log100ToSrgb(value / 255) * 255)),
  ).toEqual([0, 31, 61, 85, 115, 152, 255]);
  const input = { id: 'input', kind: 'log100-input', enabled: true, params: {} };
  const contrast = {
    id: 'creative',
    kind: 'brightness-contrast',
    enabled: true,
    params: { brightness: 0.1 },
  };
  const pixels = new Uint8Array([48, 96, 192, 128]);
  const diagnostics = applyHeadlessEffects(pixels, 1, 1, [
    { ...input, id: 'disabled', enabled: false },
    contrast,
    input,
    { ...input, id: 'duplicate' },
  ]);
  expect([...pixels]).toEqual([57, 87, 178, 128]);
  expect(diagnostics.map(({ instanceId, status }) => [instanceId, status])).toEqual([
    ['disabled', 'bypassed'],
    ['creative', 'applied'],
    ['input', 'applied'],
    ['duplicate', 'bypassed'],
  ]);
  expect(log100ToSrgb(0)).toBe(0);
});
