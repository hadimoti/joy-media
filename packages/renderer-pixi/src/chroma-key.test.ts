import { afterEach, expect, it, vi } from 'vitest';
import { buildPixiEffectFilters } from './effects-pixi.js';
import { applyCpuEffectsToColor } from './effects-cpu.js';

afterEach(() => vi.unstubAllGlobals());
it('uses the chosen screen and alpha-preserving controls in Pixi and its software path', () => {
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
  const effect = {
    id: 'key',
    kind: 'chroma-key',
    enabled: true,
    params: { screen: 1, similarity: 0.1, blend: 0.22, spill: 0.7 },
  };
  const [filter] = buildPixiEffectFilters([effect]);
  if (!filter) throw new Error('Chroma key filter was not created');
  expect(filter.resources.effectUniforms.uniforms).toMatchObject({
    uBlue: 1,
    uSimilarity: 0.1,
    uBlend: 0.22,
    uSpill: 0.7,
  });
  const keyed = applyCpuEffectsToColor({ r: 25, g: 50, b: 210, a: 127 }, [effect], 0, 0);
  expect(keyed.a).toBeGreaterThan(0);
  expect(keyed.a).toBeLessThan(127);
  expect(keyed.b).toBeLessThan(210);
  filter.destroy();
});
