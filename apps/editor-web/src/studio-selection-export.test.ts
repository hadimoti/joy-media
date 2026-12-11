import { describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { runSelectedRangeQueue, selectedRootExportRanges } from './studio-selection-export.js';

describe('selected-range export queue', () => {
  it('merges overlaps but preserves adjacent and disjoint selections', () => {
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('a', 0, 1_000_000),
      makeVideoClip('b', 500_000, 1_000_000),
      makeVideoClip('c', 1_500_000, 500_000),
      makeVideoClip('d', 3_000_000, 500_000),
    ]);
    expect(
      selectedRootExportRanges(timeline, INITIAL_EDITOR_PROJECT, ['d', 'c', 'a', 'b']),
    ).toEqual([
      { startUs: 0, endUs: 1_500_000 },
      { startUs: 1_500_000, endUs: 2_000_000 },
      { startUs: 3_000_000, endUs: 3_500_000 },
    ]);
    expect(() => selectedRootExportRanges(timeline, INITIAL_EDITOR_PROJECT, ['not-root'])).toThrow(
      /root timeline/,
    );
  });

  it('runs sequentially, pauses for a prompt, resumes the same item and stops on failure', async () => {
    const queue = {
      ranges: [
        { startUs: 0, endUs: 1 },
        { startUs: 1, endUs: 2 },
        { startUs: 4, endUs: 5 },
      ],
      index: 0,
      signal: new AbortController().signal,
    };
    const run = vi
      .fn()
      .mockResolvedValueOnce('completed')
      .mockResolvedValueOnce('prompt')
      .mockResolvedValueOnce('completed')
      .mockResolvedValueOnce('failed');
    expect(await runSelectedRangeQueue(queue, () => true, run)).toBe('prompt');
    expect(queue.index).toBe(1);
    expect(await runSelectedRangeQueue(queue, () => true, run)).toBe('stopped');
    expect(run.mock.calls.map((call) => call[1])).toEqual([0, 1, 1, 2]);
  });

  it('never starts the next output after cancellation or a stale owner', async () => {
    const controller = new AbortController();
    const queue = {
      ranges: [
        { startUs: 0, endUs: 1 },
        { startUs: 1, endUs: 2 },
      ],
      index: 0,
      signal: controller.signal,
    };
    const run = vi.fn(async () => {
      controller.abort();
      return 'completed' as const;
    });
    expect(await runSelectedRangeQueue(queue, () => true, run)).toBe('stopped');
    expect(run).toHaveBeenCalledOnce();
    expect(
      await runSelectedRangeQueue(
        { ...queue, signal: new AbortController().signal },
        () => false,
        run,
      ),
    ).toBe('stopped');
    expect(run).toHaveBeenCalledOnce();
  });
});
