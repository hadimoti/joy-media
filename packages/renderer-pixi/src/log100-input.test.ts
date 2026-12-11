import { afterEach, expect, it, vi } from 'vitest';
import { applyCpuEffectsToColor } from './effects-cpu.js';
import { buildPixiEffectFilters } from './effects-pixi.js';

afterEach(() => vi.unstubAllGlobals());

it('preserves alpha and applies the input transform once before creative effects', () => {
  const input = { id: 'input', kind: 'log100-input', enabled: true, params: {} };
  const glow = { id: 'glow', kind: 'glow', enabled: true, params: { amount: 0.5 } };
  expect(
    applyCpuEffectsToColor(
      { r: 48, g: 96, b: 192, a: 128 },
      [glow, input, { ...input, id: 'duplicate' }],
      0,
      0,
    ),
  ).toEqual({ r: 51, g: 81, b: 172, a: 128 });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
  const [filter] = buildPixiEffectFilters([input]);
  expect(filter).toBeDefined();
  filter?.destroy();
});
