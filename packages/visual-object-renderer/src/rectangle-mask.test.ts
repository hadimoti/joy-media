import { expect, it } from 'vitest';
import { sampleEffectParams } from './index.js';
import { renderHeadlessFrame } from '@joy-media/renderer-headless';
import { renderPixiPreview } from '@joy-media/renderer-pixi';
import type { RenderFrameIR } from '@joy-media/render-ir';

it('samples the saved mask position at three composition times', () => {
  const effect = {
    id: 'mask',
    effectId: 'rectangle-mask',
    enabled: true,
    params: { x: 0.25, y: 0.5, width: 0.5, height: 0.5, feather: 0.1 },
    animations: {
      x: {
        keyframes: [
          { timeUs: 0, value: 0.25, interpolation: 'linear' as const },
          { timeUs: 1_000_000, value: 0.75, interpolation: 'linear' as const },
        ],
      },
    },
  };
  const times = [0, 500_000, 1_000_000];
  expect(times.map((time) => sampleEffectParams(effect, time).x)).toEqual([0.25, 0.5, 0.75]);
  const samples = times.map((time) => {
    const params = sampleEffectParams(effect, time) as Readonly<Record<string, number>>;
    const frame: RenderFrameIR = {
      version: 1,
      compositionId: 'root',
      timeUs: time,
      viewport: { width: 20, height: 20, dpr: 1 },
      background: { r: 0, g: 0, b: 0, a: 0 },
      nodes: [
        {
          kind: 'sprite',
          id: 'shape',
          width: 20,
          height: 20,
          zIndex: 0,
          opacity: 1,
          color: { r: 255, g: 20, b: 20, a: 128 },
          transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
          effects: [{ id: effect.id, kind: effect.effectId, enabled: true, params }],
        },
      ],
    };
    const index = (10 * 20 + 5) * 4 + 3;
    const headless = renderHeadlessFrame(frame).pixels[index];
    expect(renderPixiPreview(frame).pixels[index]).toBe(headless);
    return headless;
  });
  expect(samples[0]).toBe(128);
  expect(samples[1]).toBeGreaterThan(0);
  expect(samples[1]).toBeLessThan(128);
  expect(samples[2]).toBe(0);
});
