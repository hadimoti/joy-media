import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { StereoPeakLimiter } from './effects.ts';

// Resolve this package's source imports in memory so this test needs no build or cache.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith('/audio-core/src/offline.ts') &&
      ['./processing.js', './effects.js', './analysis.js'].includes(specifier)
    ) {
      return nextResolve(specifier.replace(/\.js$/, '.ts'), context);
    }
    return nextResolve(specifier, context);
  },
});
const { renderOfflineAudio } = await import('./offline.ts');

test('caller-owned blocks retain the linked envelope across boundaries', () => {
  const limiter = new StereoPeakLimiter(0, 1_000_000, 2);
  const left = Float32Array.of(2, 0.5, 0.25, 0);
  const right = Float32Array.of(1, -0.25, -2, 0.5);
  const outLeft = new Float32Array(4);
  const outRight = new Float32Array(4);
  limiter.processInto(
    left.subarray(0, 1),
    right.subarray(0, 1),
    outLeft.subarray(0, 1),
    outRight.subarray(0, 1),
  );
  limiter.processInto(
    left.subarray(1),
    right.subarray(1),
    outLeft.subarray(1),
    outRight.subarray(1),
  );

  const release = Math.exp(-0.5);
  const gainAfterFirst = release * 0.5 + (1 - release);
  assert.deepEqual([...outLeft], [...Float32Array.of(1, 0.5 * gainAfterFirst, 0.125, 0)]);
  assert.deepEqual(
    [...outRight],
    [...Float32Array.of(0.5, -0.25 * gainAfterFirst, -1, 0.5 * gainAfterFirst)],
  );
  assert.deepEqual([...left], [2, 0.5, 0.25, 0]);
  assert.deepEqual([...right], [1, -0.25, -2, 0.5]);
});

test('block and offline APIs agree with mono, uneven inputs, and zero release', () => {
  for (const [left, right] of [
    [Float32Array.of(2, -0.4, 0.2), Float32Array.of(0.3)],
    [Float32Array.of(2, -0.4, 0.2), new Float32Array(0)],
    [new Float32Array(0), Float32Array.of(2, -0.4, 0.2)],
  ]) {
    const expected = new StereoPeakLimiter(-1, 0, 48_000).process(left, right);
    const actual = [new Float32Array(left.length), new Float32Array(right.length)];
    new StereoPeakLimiter(-1, 0, 48_000).processInto(left, right, actual[0], actual[1]);
    assert.deepEqual(actual, expected);
  }
});

test('rejects mismatched output lengths before changing samples or envelope', () => {
  const limiter = new StereoPeakLimiter(0, 1_000_000, 2);
  const left = Float32Array.of(2);
  const right = Float32Array.of(1);
  const output = Float32Array.of(7);
  assert.throws(() => limiter.processInto(left, right, output, new Float32Array(0)), RangeError);
  assert.deepEqual([...output], [7]);
  const result = limiter.process(Float32Array.of(0.5), Float32Array.of(0.5));
  assert.deepEqual([...result[0]], [0.5]);
});

test('caller-owned blocks match the enabled saved master limiter after offline summing', () => {
  const settings = { enabled: true, ceiling: -6, releaseUs: 2_000 };
  const master = {
    id: 'master',
    name: 'Master',
    gain: 1,
    pan: 0,
    mute: false,
    solo: false,
    inputs: [],
  };
  const clipConfig = { gain: 1, pan: 0, mute: false, solo: false };
  const clip = (clipId, left, right) => ({
    clipId,
    samples: left,
    channelData: [left, right],
    startUs: 0,
    config: clipConfig,
    effects: [],
  });
  const clips = [
    clip('video', Float32Array.of(0.8, 0.2, 0.1, 0.1), Float32Array.of(0.2, 0.1, -0.7, 0.1)),
    clip('audio-lane', Float32Array.of(0.6, 0.1, 0.1, 0.1), Float32Array.of(0.1, 0.1, -0.5, 0.1)),
  ];
  const config = {
    sampleRate: 1_000,
    channels: 2,
    startUs: 0,
    endUs: 4_000,
    automation: { blockSize: 2 },
  };
  const raw = renderOfflineAudio(clips, [master], config);
  const disabled = renderOfflineAudio(
    clips,
    [{ ...master, masterLimiter: { ...settings, enabled: false } }],
    config,
  );
  assert.deepEqual(disabled.channelData, raw.channelData);
  const exported = renderOfflineAudio(clips, [{ ...master, masterLimiter: settings }], config);
  const limiter = new StereoPeakLimiter(settings.ceiling, settings.releaseUs, config.sampleRate);
  const [left, right] = raw.channelData;
  const actual = [new Float32Array(4), new Float32Array(4)];
  for (let offset = 0; offset < 4; offset += 2) {
    limiter.processInto(
      left.subarray(offset, offset + 2),
      right.subarray(offset, offset + 2),
      actual[0].subarray(offset, offset + 2),
      actual[1].subarray(offset, offset + 2),
    );
  }
  assert.ok(left[0] > 1);
  assert.deepEqual(actual, exported.channelData);
});
