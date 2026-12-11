import { expect, it } from 'vitest';
import { getEffect, registerBuiltins } from './index.js';

it('offers numeric, animatable rectangle controls through the normal effect catalog', () => {
  registerBuiltins();
  const descriptor = getEffect('rectangle-mask');
  expect(descriptor?.backend).toMatchObject({ pixiPreview: true, headless: true });
  expect(descriptor?.params.map((param) => [param.key, param.type, param.animatable])).toEqual([
    ['x', 'number', true],
    ['y', 'number', true],
    ['width', 'number', true],
    ['height', 'number', true],
    ['feather', 'number', true],
  ]);
});
