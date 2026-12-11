import { afterEach, expect, it, vi } from 'vitest';
import { Container } from 'pixi.js';
import type { Matrix } from 'pixi.js';
import { buildPixiEffectFilters } from './effects-pixi.js';
import { renderPixiPreview } from './index.js';

afterEach(() => vi.unstubAllGlobals());

it('refreshes the local-space matrix for each filtered draw', () => {
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
  const layer = new Container();
  const [filter] = buildPixiEffectFilters(
    [
      {
        id: 'mask',
        kind: 'rectangle-mask',
        enabled: true,
        params: { x: 0.5, y: 0.5, width: 0.6, height: 0.4, feather: 0.1 },
      },
    ],
    { layer, box: { x: 0, y: 0, width: 100, height: 50 } },
  );
  expect(filter).toBeDefined();
  if (!filter) throw new Error('Mask filter was not created');
  const applyFilter = vi.fn();
  const calculateSpriteMatrix = vi.fn((matrix: Matrix) => matrix.set(2, 0, 0, 3, 4, 5));
  const manager = { applyFilter, calculateSpriteMatrix } as unknown as Parameters<
    typeof filter.apply
  >[0];
  filter.apply(manager, undefined as never, undefined as never, true);
  const uniforms = filter.resources.effectUniforms.uniforms as Record<
    string,
    number | Float32Array
  >;
  expect([...(uniforms.uMaskMatrix as Float32Array)]).toEqual([2, 0, 0, 0, 3, 0, 4, 5, 1]);
  expect(uniforms.uHalfWidth).toBe(30);
  expect(uniforms.uFeather).toBe(5);
  expect(calculateSpriteMatrix).toHaveBeenCalledOnce();
  expect(applyFilter).toHaveBeenCalledOnce();
  filter.destroy();
});

it('renders the rotated local feather while retaining source alpha in software', () => {
  const frame = renderPixiPreview({
    version: 1,
    compositionId: 'root',
    timeUs: 0,
    viewport: { width: 40, height: 40, dpr: 1 },
    background: { r: 0, g: 0, b: 0, a: 0 },
    nodes: [
      {
        kind: 'sprite',
        id: 'shape',
        width: 20,
        height: 20,
        zIndex: 0,
        opacity: 1,
        color: { r: 220, g: 40, b: 10, a: 128 },
        transform: { translateX: 10, translateY: 10, scaleX: 1, scaleY: 1, rotationDeg: 90 },
        effects: [
          {
            id: 'mask',
            kind: 'rectangle-mask',
            enabled: true,
            params: { x: 0.5, y: 0.5, width: 0.6, height: 0.6, feather: 0.2 },
          },
        ],
      },
    ],
  });
  const alpha = (x: number, y: number) => frame.pixels[(y * 40 + x) * 4 + 3];
  expect(alpha(20, 12)).toBe(0);
  expect(alpha(20, 14)).toBeGreaterThan(0);
  expect(alpha(20, 14)).toBeLessThan(alpha(20, 16)!);
  expect(alpha(20, 20)).toBe(128);
});

it('sends the evaluated cubic path to the GPU filter', () => {
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
  const [filter] = buildPixiEffectFilters(
    [{ id: 'curve', kind: 'bezier-mask', enabled: true, params: { p1outX: 1.25, feather: 0.1 } }],
    { layer: new Container(), box: { x: 0, y: 0, width: 100, height: 50 } },
  );
  if (!filter) throw new Error('Bézier filter was not created');
  const uniforms = filter.resources.effectUniforms.uniforms as Record<
    string,
    number | Float32Array
  >;
  expect((uniforms.uPoints as Float32Array).length).toBe(64);
  expect(uniforms.uFeather).toBe(5);
  expect([...(uniforms.uPoints as Float32Array)].every(Number.isFinite)).toBe(true);
  filter.destroy();
});
