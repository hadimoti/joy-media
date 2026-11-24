import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { moveMonitorVisualLayer, monitorVisualLayerOrder } from './monitor-layer-order.js';

function project(): JoyProjectV1 {
  return {
    rootCompositionId: 'root',
    visualObjects: {
      back: { id: 'back', kind: 'shape' },
      middle: { id: 'middle', kind: 'shape' },
      front: { id: 'front', kind: 'shape' },
      other: { id: 'other', kind: 'shape' },
    },
    pluginData: {
      'joy.clipObjects': { a: 'back', b: 'middle', c: 'front', d: 'other' },
    },
    compositions: {},
  } as unknown as JoyProjectV1;
}

function timeline(): SpikeProject {
  return {
    compositions: {
      root: {
        tracks: [
          {
            id: 'visual-1',
            order: 0,
            clips: [
              { id: 'a', startUs: 0, durationUs: 1 },
              { id: 'b', startUs: 0, durationUs: 1 },
              { id: 'c', startUs: 0, durationUs: 1 },
            ],
          },
          { id: 'visual-2', order: 1, clips: [{ id: 'd', startUs: 0, durationUs: 1 }] },
        ],
      },
    },
  } as unknown as SpikeProject;
}

describe('Program Monitor visual document layer order', () => {
  it('moves one layer by one step and preserves track scope', () => {
    const current = project();
    expect(monitorVisualLayerOrder(current, timeline(), 'b', 'middle')).toEqual([
      'back',
      'middle',
      'front',
    ]);

    const raised = moveMonitorVisualLayer(current, timeline(), 'b', 'middle', 'forward');
    expect(raised).toBeDefined();
    expect(monitorVisualLayerOrder(raised!, timeline(), 'b', 'middle')).toEqual([
      'back',
      'front',
      'middle',
    ]);
    expect(monitorVisualLayerOrder(raised!, timeline(), 'd', 'd')).toEqual(['other']);
  });

  it('returns no change at either layer boundary', () => {
    const current = project();
    expect(moveMonitorVisualLayer(current, timeline(), 'a', 'back', 'backward')).toBeUndefined();
    expect(moveMonitorVisualLayer(current, timeline(), 'c', 'front', 'forward')).toBeUndefined();
  });

  it('does not reuse a Motion Studio scene layer or its scene scope', () => {
    const current = project();
    const raised = moveMonitorVisualLayer(current, timeline(), 'b', 'middle', 'forward')!;
    expect(raised.pluginData?.['joy.monitor.layerOrder']).toEqual({
      version: 1,
      tracks: { 'visual-1': ['back', 'front', 'middle'] },
    });
    expect(raised.visualObjects).toEqual(current.visualObjects);
  });
});
