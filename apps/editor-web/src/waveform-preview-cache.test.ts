import { expect, it } from 'vitest';
import { WaveformPreviewCache } from './waveform-preview-cache.js';
it('accounts actual packed channel backing bytes, evicts, and releases them', () => {
  const cache = new WaveformPreviewCache(64);
  const first = [[{ min: -1, max: 0.5 }, undefined], [{ min: 0, max: 0 }]];
  cache.put('first', first);
  expect(cache.usedBytes).toBe(48);
  expect(cache.get('first')).toEqual(first);
  cache.put('second', [
    [
      { min: -0.5, max: 0.75 },
      { min: 0, max: 0 },
    ],
  ]);
  expect(cache.usedBytes).toBe(32);
  expect(cache.get('first')).toBeUndefined();
  cache.delete('second');
  expect(cache.usedBytes).toBe(0);
  cache.put('too-large', [Array(5).fill({ min: 0, max: 0 })]);
  expect(cache.usedBytes).toBe(0);
});
