import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizePlayback, worstPlaybackDropRate } from './performance.mjs';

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

test('requires a long enough sample for each scenario and keeps the worst drop rate', () => {
  const showcase = { total: 209, droppedFramePercent: 100 * 4 / 209 };
  const shortMixed = { total: 6, droppedFramePercent: 0 };
  const sustainedMixed = { total: 215, droppedFramePercent: 0 };
  assert.equal(worstPlaybackDropRate([showcase, shortMixed]), undefined);
  assert.equal(worstPlaybackDropRate([showcase, sustainedMixed]), showcase.droppedFramePercent);
  assert.equal(worstPlaybackDropRate([{ total: 210, droppedFramePercent: undefined }]), undefined);
});
