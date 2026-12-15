import assert from 'node:assert/strict';
import test from 'node:test';
import { measurePlayback, summarizePlayback, worstPlaybackDropRate } from './performance.mjs';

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
  const showcase = { total: 209, droppedFramePercent: (100 * 4) / 209 };
  const shortMixed = { total: 6, droppedFramePercent: 0 };
  const sustainedMixed = { total: 215, droppedFramePercent: 0 };
  assert.equal(worstPlaybackDropRate([showcase, shortMixed]), undefined);
  assert.equal(worstPlaybackDropRate([showcase, sustainedMixed]), showcase.droppedFramePercent);
  assert.equal(worstPlaybackDropRate([{ total: 210, droppedFramePercent: undefined }]), undefined);
});

test('measures with the unique stopped Monitor forward control and always stops', async () => {
  const calls = [];
  const button = (name) => ({
    waitFor: async () => calls.push(`visible:${name}`),
    count: async () => 1,
    getAttribute: async () => 'false',
    click: async () => calls.push(`click:${name}`),
  });
  const page = {
    locator: (selector) => {
      assert.equal(selector, '.monitor-panel');
      return {
        getByRole: (role, options) => {
          assert.equal(role, 'button');
          assert.equal(options.exact, true);
          return button(options.name);
        },
      };
    },
    evaluate: async () => {
      calls.push('evaluate');
      return [];
    },
    waitForFunction: async (_fn, target, options) => {
      assert.equal(target, 6);
      assert.equal(options.timeout, 5500);
      calls.push('wait');
    },
  };
  assert.deepEqual(await measurePlayback(page), []);
  assert.deepEqual(calls, [
    'visible:Play forward, press again to go faster (L)',
    'visible:Stop (K)',
    'evaluate',
    'click:Play forward, press again to go faster (L)',
    'wait',
    'evaluate',
    'click:Stop (K)',
    'evaluate',
  ]);
});

test('refuses to start an already playing Monitor', async () => {
  const control = {
    waitFor: async () => {},
    count: async () => 1,
    getAttribute: async () => 'true',
  };
  const page = { locator: () => ({ getByRole: () => control }) };
  await assert.rejects(measurePlayback(page), /must be stopped/);
});
