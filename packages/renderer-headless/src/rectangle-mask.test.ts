import { expect, it } from 'vitest';
import type { RenderFrameIR } from '@joy-media/render-ir';
import { renderHeadlessFrame } from './index.js';

it('clips and feathers in local space while retaining source alpha through rotation', () => {
  const frame: RenderFrameIR = {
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
  };
  const pixels = renderHeadlessFrame(frame).pixels;
  const alpha = (x: number, y: number) => pixels[(y * 40 + x) * 4 + 3];
  expect(alpha(20, 12)).toBe(0);
  expect(alpha(20, 14)).toBeGreaterThan(0);
  expect(alpha(20, 14)).toBeLessThan(alpha(20, 16)!);
  expect(alpha(20, 20)).toBe(128);
});
