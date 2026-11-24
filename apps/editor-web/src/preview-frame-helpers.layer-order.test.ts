import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { trackLayerOrder } from './preview-frame-helpers.js';

interface TrackSpec {
  readonly order: number;
  readonly clips: readonly { id: string; startUs?: number; durationUs?: number }[];
}

function timeline(tracks: readonly TrackSpec[], compositionId = 'root'): SpikeProject {
  return {
    compositions: {
      [compositionId]: {
        tracks: tracks.map((track, index) => ({
          id: `t${index}`,
          order: track.order,
          clips: track.clips.map((clip) => ({
            startUs: 0,
            durationUs: 1_000_000,
            ...clip,
          })),
        })),
      },
    },
  } as unknown as SpikeProject;
}

const project = (clipObjects: Record<string, string>, rootCompositionId = 'root'): JoyProjectV1 =>
  ({
    rootCompositionId,
    pluginData: { 'joy.clipObjects': clipObjects },
  }) as unknown as JoyProjectV1;

describe('trackLayerOrder', () => {
  it('puts the track with the higher order in front, whatever its place in the array', () => {
    const tl = timeline([
      { order: 0, clips: [{ id: 'clip-photo' }] },
      { order: 2, clips: [{ id: 'clip-title' }] },
    ]);
    const order = trackLayerOrder(project({ 'clip-title': 'title', 'clip-photo': 'photo' }), tl);
    expect(order['title']).toBeGreaterThan(order['photo']!);
    // Reordering rows changes `order`, not the array: the picture goes in front.
    const swapped = timeline([
      { order: 2, clips: [{ id: 'clip-photo' }] },
      { order: 0, clips: [{ id: 'clip-title' }] },
    ]);
    const after = trackLayerOrder(
      project({ 'clip-title': 'title', 'clip-photo': 'photo' }),
      swapped,
    );
    expect(after['photo']).toBeGreaterThan(after['title']!);
  });

  it('keeps every placed object above the video layer and skips clips with no object', () => {
    const tl = timeline([{ order: 0, clips: [{ id: 'clip-a' }, { id: 'clip-plain' }] }]);
    const order = trackLayerOrder(project({ 'clip-a': 'a' }), tl);
    expect(order['a']).toBeGreaterThanOrEqual(1);
    expect(Object.keys(order)).toEqual(['a']);
  });

  it('uses the clip that plays now when two clips share an object', () => {
    const tl = timeline([
      { order: 0, clips: [{ id: 'first', startUs: 0, durationUs: 1_000_000 }] },
      { order: 3, clips: [{ id: 'second', startUs: 2_000_000, durationUs: 1_000_000 }] },
    ]);
    const objects = project({ first: 'shared', second: 'shared' });
    expect(trackLayerOrder(objects, tl, 500_000)['shared']).toBe(1);
    expect(trackLayerOrder(objects, tl, 2_500_000)['shared']).toBe(4);
    expect(trackLayerOrder(objects, tl, 1_500_000)).toEqual({});
  });

  it('applies the visual document layer order inside its existing timeline track band', () => {
    const tl = timeline([
      { order: 0, clips: [{ id: 'clip-a' }, { id: 'clip-b' }] },
      { order: 1, clips: [{ id: 'clip-c' }] },
    ]);
    const document = {
      ...project({ 'clip-a': 'a', 'clip-b': 'b', 'clip-c': 'c' }),
      visualObjects: { a: { id: 'a' }, b: { id: 'b' }, c: { id: 'c' } },
      pluginData: {
        'joy.clipObjects': { 'clip-a': 'a', 'clip-b': 'b', 'clip-c': 'c' },
        'joy.monitor.layerOrder': { version: 1, tracks: { t0: ['b', 'a'] } },
      },
    } as unknown as JoyProjectV1;
    const order = trackLayerOrder(document, tl);
    expect(order['b']).toBeLessThan(order['a']!);
    expect(order['b']).toBeLessThan(order['c']!);
    expect(order['a']).toBeLessThan(order['c']!);
  });

  it('uses only the rank of the track whose clip is active for a shared visual object', () => {
    const tl = timeline([
      { order: 0, clips: [{ id: 'early' }, { id: 'peer' }] },
      {
        order: 3,
        clips: [
          { id: 'later', startUs: 2_000_000 },
          { id: 'later-peer', startUs: 2_000_000 },
        ],
      },
    ]);
    const document = {
      ...project({ early: 'shared', later: 'shared', peer: 'low', 'later-peer': 'high' }),
      visualObjects: { shared: { id: 'shared' }, low: { id: 'low' }, high: { id: 'high' } },
      pluginData: {
        'joy.clipObjects': { early: 'shared', later: 'shared', peer: 'low', 'later-peer': 'high' },
        'joy.monitor.layerOrder': {
          version: 1,
          tracks: { t0: ['low', 'shared'], t1: 'malformed-row' },
        },
      },
    } as unknown as JoyProjectV1;
    const first = trackLayerOrder(document, tl, 500_000);
    expect(first.shared).toBeGreaterThan(first.low!);
    const second = trackLayerOrder(document, tl, 2_500_000);
    expect(second).toEqual({ shared: 4, high: 4 });
  });

  it('reads only the root composition and tolerates a project without bindings', () => {
    const nested = timeline([{ order: 5, clips: [{ id: 'child' }] }], 'merged');
    expect(trackLayerOrder(project({ child: 'x' }, 'root'), nested)['x']).toBe(6);
    expect(trackLayerOrder({} as unknown as JoyProjectV1, timeline([]))).toEqual({});
  });
});
