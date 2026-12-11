import { describe, expect, it, vi } from 'vitest';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { playbackStartForProject, playbackNextForProject } from './timeline-nested-playback.js';

function project(unsafe: boolean) {
  const base = emptySpikeProject({ durationUs: 10_000_000 });
  const leaf = makeVideoClip(
    'leaf',
    0,
    10_000_000,
    unsafe
      ? {
          timeRemap: {
            version: 2,
            direction: 'forward',
            keyframes: [
              { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
              { timeUs: 10_000_000, sourceTimeUs: 10_000_000, interpolation: 'linear' },
            ],
          },
        }
      : {},
  );
  const child = withClips(
    {
      ...base,
      rootCompositionId: 'child',
      compositions: { child: { ...base.compositions.root!, id: 'child' } },
    },
    'track-0',
    [leaf],
  ).compositions.child!;
  const root = withClips(base, 'track-0', [
    makeCompositionClip('compound', 0, 4_000_000, 'child', 2_000_000),
  ]);
  return { ...root, compositions: { ...root.compositions, child } };
}

describe('playback projection callers', () => {
  it.each(['start', 'next'] as const)(
    '%s stops on an unsafe projection without changing the project',
    (path) => {
      const input = project(true);
      const before = structuredClone(input);
      const stop = vi.fn();
      const result =
        path === 'start'
          ? playbackStartForProject(input, undefined, 0, stop)
          : playbackNextForProject(input, undefined, 0, stop);
      expect(result).toBeUndefined();
      expect(stop).toHaveBeenCalledOnce();
      expect(input).toEqual(before);
    },
  );
  it.each(['start', 'next'] as const)('%s retains normal playback', (path) => {
    const input = project(false);
    const stop = vi.fn();
    const result =
      path === 'start'
        ? playbackStartForProject(input, undefined, 0, stop)
        : playbackNextForProject(input, undefined, 0, stop);
    expect(result).toBe(0);
    expect(stop).not.toHaveBeenCalled();
  });
  it.each(['start', 'next'] as const)('%s propagates unrelated errors', (path) => {
    const failure = new Error('unexpected project failure');
    const input = project(false);
    Object.defineProperty(input, 'compositions', {
      get: () => {
        throw failure;
      },
    });
    const stop = vi.fn();
    expect(() =>
      path === 'start'
        ? playbackStartForProject(input, undefined, 0, stop)
        : playbackNextForProject(input, undefined, 0, stop),
    ).toThrow(failure);
    expect(stop).not.toHaveBeenCalled();
  });
});
