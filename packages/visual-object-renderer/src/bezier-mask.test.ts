import { expect, it } from 'vitest';
import type { RenderFrameIR } from '@joy-media/render-ir';
import { renderHeadlessFrame } from '@joy-media/renderer-headless';
import { renderPixiPreview } from '@joy-media/renderer-pixi';
import { sampleEffectParams } from './index.js';

it('renders animated cubic handles with matching local alpha in both CPU paths', () => {
  const effect = {
    id: 'curve',
    effectId: 'bezier-mask',
    enabled: true,
    params: { x: 0.5, y: 0.5, width: 0.8, height: 0.8, feather: 0.1, p1outX: 0.5 },
    animations: {
      p1outX: {
        keyframes: [
          { timeUs: 0, value: 0.5, interpolation: 'linear' as const },
          { timeUs: 1_000_000, value: 1.5, interpolation: 'linear' as const },
        ],
      },
    },
  };
  const frames = [0, 500_000, 1_000_000].map((time) => {
    const params = sampleEffectParams(effect, time) as Readonly<Record<string, number>>;
    const frame: RenderFrameIR = {
      version: 1,
      compositionId: 'root',
      timeUs: time,
      viewport: { width: 40, height: 40, dpr: 1 },
      background: { r: 0, g: 0, b: 0, a: 0 },
      nodes: [
        {
          kind: 'sprite',
          id: 'shape',
          width: 24,
          height: 24,
          zIndex: 0,
          opacity: 1,
          color: { r: 250, g: 20, b: 10, a: 128 },
          transform: { translateX: 8, translateY: 8, scaleX: 1, scaleY: 1, rotationDeg: 27 },
          effects: [{ id: effect.id, kind: effect.effectId, enabled: true, params }],
        },
      ],
    };
    const cpu = renderHeadlessFrame(frame).pixels,
      preview = renderPixiPreview(frame).pixels;
    for (let i = 3; i < cpu.length; i += 4) expect(preview[i]).toBe(cpu[i]);
    expect(cpu[(20 * 40 + 20) * 4 + 3]).toBe(128);
    expect(cpu[3]).toBe(0);
    return cpu;
  });
  expect(frames[1]).not.toEqual(frames[0]);
  expect(frames[2]).not.toEqual(frames[1]);
});
