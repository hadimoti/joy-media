import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizePlayback } from './performance.mjs';

test('excludes source changes from decoded playback deltas', () => {
  const sample = (id, presented, totalVideoFrames, droppedVideoFrames) => ({
    id,
    presented,
    totalVideoFrames,
    droppedVideoFrames,
  });
  assert.deepEqual(
    summarizePlayback([
      sample(1, 3, 6, 1),
      sample(1, 4, 8, 1),
      sample(1, 3, 9, 0),
      sample(2, 1, 1, 0),
      sample(1, 5, 11, 0),
      sample(2, 4, 7, 1),
    ]),
    { total: 10, dropped: 1, counterResets: 1, droppedFramePercent: 10 },
  );
  assert.equal(summarizePlayback([sample(1, 1, 1, 1)]).droppedFramePercent, undefined);
});
