import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  hasMalformedMonitorVisualLayerOrder,
  hasOpaqueMonitorVisualLayerOrder,
  moveMonitorVisualLayer,
  monitorVisualLayerOrder,
} from './monitor-layer-order.js';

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

  it('refuses to rewrite an unknown saved order version', () => {
    const current = {
      ...project(),
      pluginData: {
        ...project().pluginData,
        'joy.monitor.layerOrder': {
          version: 2,
          tracks: { 'visual-1': ['back', 'middle'], untouched: ['preserve'] },
        },
      },
    } as unknown as JoyProjectV1;
    expect(hasOpaqueMonitorVisualLayerOrder(current)).toBe(true);
    expect(moveMonitorVisualLayer(current, timeline(), 'a', 'back', 'forward')).toBeUndefined();
    expect(current.pluginData?.['joy.monitor.layerOrder']).toEqual({
      version: 2,
      tracks: { 'visual-1': ['back', 'middle'], untouched: ['preserve'] },
    });
  });

  it('refuses a malformed target row and preserves order document extensions', () => {
    const malformed = {
      ...project(),
      pluginData: {
        ...project().pluginData,
        'joy.monitor.layerOrder': {
          version: 1,
          tracks: { 'visual-1': ['back', 42, 'front'], untouched: ['preserve'] },
          vendorExtension: { keep: true },
        },
      },
    } as unknown as JoyProjectV1;
    expect(moveMonitorVisualLayer(malformed, timeline(), 'b', 'middle', 'forward')).toBeUndefined();
    expect(malformed.pluginData?.['joy.monitor.layerOrder']).toEqual({
      version: 1,
      tracks: { 'visual-1': ['back', 42, 'front'], untouched: ['preserve'] },
      vendorExtension: { keep: true },
    });

    const extensible = {
      ...project(),
      pluginData: {
        ...project().pluginData,
        'joy.monitor.layerOrder': {
          version: 1,
          tracks: { 'visual-1': ['back', 'middle', 'front'], untouched: ['preserve'] },
          vendorExtension: { keep: true },
        },
      },
    } as unknown as JoyProjectV1;
    const moved = moveMonitorVisualLayer(extensible, timeline(), 'b', 'middle', 'forward');
    expect(moved?.pluginData?.['joy.monitor.layerOrder']).toEqual({
      version: 1,
      tracks: { 'visual-1': ['back', 'front', 'middle'], untouched: ['preserve'] },
      vendorExtension: { keep: true },
    });
  });

  it('ignores stale string layer IDs but marks malformed target rows unavailable', () => {
    const stale = {
      ...project(),
      pluginData: {
        ...project().pluginData,
        'joy.monitor.layerOrder': {
          version: 1,
          tracks: { 'visual-1': ['back', 'deleted-layer', 'middle', 'front'] },
        },
      },
    } as unknown as JoyProjectV1;
    expect(hasMalformedMonitorVisualLayerOrder(stale, timeline(), 'b')).toBe(false);
    const moved = moveMonitorVisualLayer(stale, timeline(), 'b', 'middle', 'forward');
    expect(moved?.pluginData?.['joy.monitor.layerOrder']).toEqual({
      version: 1,
      tracks: { 'visual-1': ['back', 'front', 'middle'] },
    });

    const malformed = {
      ...stale,
      pluginData: {
        ...stale.pluginData,
        'joy.monitor.layerOrder': {
          version: 1,
          tracks: { 'visual-1': ['back', 'back', 'middle'] },
        },
      },
    } as unknown as JoyProjectV1;
    expect(hasMalformedMonitorVisualLayerOrder(malformed, timeline(), 'b')).toBe(true);
    expect(moveMonitorVisualLayer(malformed, timeline(), 'b', 'middle', 'forward')).toBeUndefined();
  });
});
