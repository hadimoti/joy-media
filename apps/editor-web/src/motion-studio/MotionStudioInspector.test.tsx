// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { createBlankScene } from '@joy-media/motion-core';
import { MotionStudioInspector } from './MotionStudioInspector.js';
import { createRectangleLayer } from './state/layerFactory.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('Motion Studio shadow controls', () => {
  it('names the mixed Inset checkbox and toggles both selected layers', async () => {
    const shadow = { x: 0, y: 0, blur: 0, spread: 0, color: '#000000', opacity: 1, inset: false };
    const first = { ...createRectangleLayer(), id: 'first', shadows: [shadow] };
    const second = {
      ...createRectangleLayer(),
      id: 'second',
      shadows: [{ ...shadow, inset: true }],
    };
    const scene = { ...createBlankScene('Test'), layers: [first, second] };
    const dispatch = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <MotionStudioInspector
            document={scene}
            selectedLayerIds={['first', 'second']}
            dispatch={dispatch}
          />,
        ),
      );
      const label = [...host.querySelectorAll('label')].find(
        (item) => item.textContent === 'Inset',
      )!;
      expect(label).toBeDefined();
      const input = label.control as HTMLInputElement;
      expect(input).not.toBeNull();
      expect(input.type).toBe('checkbox');
      expect(input.labels && [...input.labels].map((item) => item.textContent)).toContain('Inset');
      expect(input.indeterminate).toBe(true);
      await act(async () => label.click());
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledWith(
        'Set shadow',
        {
          type: 'scene.setLayerShadows',
          payload: { layerId: 'first', shadows: [{ ...shadow, inset: true }] },
        },
        {
          type: 'scene.setLayerShadows',
          payload: { layerId: 'second', shadows: [{ ...shadow, inset: true }] },
        },
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
