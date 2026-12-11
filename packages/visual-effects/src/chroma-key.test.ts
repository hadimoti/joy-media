import { expect, it } from 'vitest';
import { chromaKeyColor, chromaKeyParams, getEffect, registerBuiltins } from './index.js';

it('registers the screen selector and animatable controls with bounded key behavior', () => {
  registerBuiltins();
  const descriptor = getEffect('chroma-key');
  expect(descriptor?.params[0]).toMatchObject({
    key: 'screen',
    type: 'enum',
    defaultValue: 'green',
    options: [
      { label: 'Green', value: 'green' },
      { label: 'Blue', value: 'blue' },
    ],
  });
  expect(descriptor?.params.slice(1).map((param) => [param.key, param.animatable])).toEqual([
    ['similarity', true],
    ['blend', true],
    ['spill', true],
  ]);
  expect(chromaKeyColor(0, 255, 0, 127, chromaKeyParams({ similarity: 0, blend: 0 }))[3]).toBe(0);
  expect(chromaKeyParams({ screen: 1, similarity: NaN, blend: Infinity, spill: 4 })).toEqual({
    blue: true,
    similarity: 0.1,
    blend: 0.1,
    spill: 1,
  });
});
