import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/master-limiter-worklet.ts') && specifier === './effects.js')
      return nextResolve('./effects.ts', context);
    if (
      context.parentURL?.endsWith('/audio-core/src/offline.ts') &&
      ['./processing.js', './effects.js', './analysis.js'].includes(specifier)
    )
      return nextResolve(specifier.replace(/\.js$/, '.ts'), context);
    return nextResolve(specifier, context);
  },
});

let Processor;
globalThis.sampleRate = 1_000;
globalThis.AudioWorkletProcessor = class {
  port = {
    onmessage: null,
    messages: [],
    postMessage(message) {
      this.messages.push(message);
    },
  };
};
globalThis.registerProcessor = (name, processor) => {
  assert.equal(name, 'joy-master-limiter');
  Processor = processor;
};
await import('./master-limiter-worklet.ts');
const { renderOfflineAudio } = await import('./offline.ts');

const setting = { enabled: true, ceiling: -6, releaseUs: 2_000 };
const master = {
  id: 'master',
  name: 'Master',
  gain: 1,
  pan: 0,
  mute: false,
  solo: false,
  inputs: [],
};
const config = {
  sampleRate: 1_000,
  channels: 2,
  startUs: 0,
  endUs: 8_000,
  automation: { blockSize: 3 },
};
const clip = (clipId, left, right) => ({
  clipId,
  samples: left,
  channelData: [left, right],
  startUs: 0,
  config: { gain: 1, pan: 0, mute: false, solo: false },
  effects: [],
});
const render = (processor, channels, length) => {
  const output = [new Float32Array(length), new Float32Array(length)];
  const alive = processor.process(channels === null ? [] : [channels], [output]);
  return { alive, output };
};
const send = (processor, data) => processor.port.onmessage({ data });

test('multi-block post-sum stereo matches offline output for the saved setting', () => {
  const clips = [
    clip(
      'video',
      Float32Array.of(0.8, 0.1, 0.1, 0.1, 0.1, 0.1, 0.7, 0.1),
      Float32Array.of(0.2, 0.1, -0.7, 0.1, 0.1, 0.1, 0.1, 0.1),
    ),
    clip(
      'independent',
      Float32Array.of(0.6, 0.1, 0.1, 0.1, 0.1, 0.1, 0.6, 0.1),
      Float32Array.of(0.1, 0.1, -0.5, 0.1, 0.1, 0.1, 0.1, 0.1),
    ),
  ];
  const raw = renderOfflineAudio(clips, [master], config).channelData;
  const expected = renderOfflineAudio(
    clips,
    [{ ...master, masterLimiter: setting }],
    config,
  ).channelData;
  assert.ok(raw[0][0] > 1);
  const processor = new Processor({ processorOptions: { setting } });
  const actual = [new Float32Array(8), new Float32Array(8)];
  for (const [start, end] of [
    [0, 1],
    [1, 4],
    [4, 6],
    [6, 8],
  ]) {
    const { alive, output } = render(
      processor,
      raw.map((c) => c.subarray(start, end)),
      end - start,
    );
    assert.equal(alive, true);
    actual.forEach((c, i) => c.set(output[i], start));
  }
  assert.deepEqual(actual, expected);
});

test('defaults to bypass, copies mono to stereo, and silences disconnected input', () => {
  const processor = new Processor();
  assert.deepEqual(render(processor, [Float32Array.of(2, -0.25)], 2).output, [
    Float32Array.of(2, -0.25),
    Float32Array.of(2, -0.25),
  ]);
  assert.deepEqual(render(processor, null, 2).output, [new Float32Array(2), new Float32Array(2)]);
});

test('unchanged settings retain release state; disabling, reset, and disposal have explicit lifecycle', () => {
  const processor = new Processor({ processorOptions: { setting } });
  render(processor, [Float32Array.of(2), Float32Array.of(1)], 1);
  send(processor, { type: 'setting', setting: { ...setting } });
  const continuing = render(processor, [Float32Array.of(0.25), Float32Array.of(0.25)], 1)
    .output[0][0];
  assert.ok(continuing < 0.25);
  send(processor, { type: 'reset', id: 1 });
  assert.deepEqual(processor.port.messages.at(-1), { type: 'reset-ack', id: 1 });
  assert.equal(render(processor, [Float32Array.of(2), Float32Array.of(1)], 1).output[0][0], 0);
  send(processor, { type: 'resume', id: 1 });
  assert.deepEqual(processor.port.messages.at(-1), { type: 'resume-ack', id: 1 });
  assert.equal(
    render(processor, [Float32Array.of(0.25), Float32Array.of(0.25)], 1).output[0][0],
    0.25,
  );
  send(processor, { type: 'setting', setting: { ...setting, enabled: false } });
  assert.equal(render(processor, [Float32Array.of(2), Float32Array.of(1)], 1).output[0][0], 2);
  send(processor, { type: 'setting', setting });
  assert.equal(
    render(processor, [Float32Array.of(0.25), Float32Array.of(0.25)], 1).output[0][0],
    0.25,
  );
  send(processor, { type: 'dispose' });
  const disposed = render(processor, [Float32Array.of(2), Float32Array.of(1)], 1);
  assert.equal(disposed.alive, false);
  assert.deepEqual(disposed.output, [new Float32Array(1), new Float32Array(1)]);
});

test('reset gates audio until matching resume and discards input received during the seek', () => {
  const processor = new Processor({ processorOptions: { setting } });
  render(processor, [Float32Array.of(2), Float32Array.of(2)], 1);
  send(processor, { type: 'reset', id: 11 });
  send(processor, { type: 'reset', id: 12 });
  send(processor, { type: 'resume', id: 11 });
  assert.deepEqual(processor.port.messages.at(-1), { type: 'reset-ack', id: 12 });
  assert.equal(render(processor, [Float32Array.of(2), Float32Array.of(2)], 1).output[0][0], 0);
  send(processor, { type: 'resume', id: 12 });
  assert.equal(
    render(processor, [Float32Array.of(0.25), Float32Array.of(0.25)], 1).output[0][0],
    0.25,
  );
  send(processor, { type: 'reset' });
  assert.equal(processor.port.messages.at(-1).type, 'error');
});

test('disconnected blocks advance release and updated saved settings take effect', () => {
  const processor = new Processor({ processorOptions: { setting } });
  render(processor, [Float32Array.of(2), Float32Array.of(1)], 1);
  const silent = render(processor, null, 4);
  assert.deepEqual(silent.output, [new Float32Array(4), new Float32Array(4)]);
  const afterSilence = render(processor, [Float32Array.of(0.25), Float32Array.of(0.25)], 1)
    .output[0][0];
  assert.ok(afterSilence < 0.25 && afterSilence > 0.22);
  send(processor, { type: 'setting', setting: { ...setting, ceiling: 0, releaseUs: 0 } });
  assert.equal(render(processor, [Float32Array.of(2), Float32Array.of(1)], 1).output[0][0], 1);
  send(processor, { type: 'setting', setting: undefined });
  assert.equal(render(processor, [Float32Array.of(2), Float32Array.of(1)], 1).output[0][0], 2);
});

test('invalid settings and malformed or non-finite blocks fail safely and recover', () => {
  assert.throws(
    () => new Processor({ processorOptions: { setting: { ...setting, ceiling: 1 } } }),
    RangeError,
  );
  const processor = new Processor({ processorOptions: { setting } });
  send(processor, { type: 'setting', setting: { ...setting, releaseUs: -1 } });
  assert.equal(processor.port.messages.at(-1).type, 'error');
  assert.ok(render(processor, [Float32Array.of(2), Float32Array.of(1)], 1).output[0][0] < 1);
  const invalid = render(processor, [Float32Array.of(NaN), Float32Array.of(1)], 1);
  assert.deepEqual(invalid.output, [new Float32Array(1), new Float32Array(1)]);
  assert.equal(processor.port.messages.at(-1).type, 'error');
  const malformed = render(
    processor,
    [Float32Array.of(1), Float32Array.of(1), Float32Array.of(1)],
    1,
  );
  assert.deepEqual(malformed.output, [new Float32Array(1), new Float32Array(1)]);
  assert.equal(processor.port.messages.at(-1).type, 'error');
  const badOutput = [Float32Array.of(9)];
  assert.equal(processor.process([[Float32Array.of(1)]], [badOutput]), true);
  assert.deepEqual(badOutput, [new Float32Array(1)]);
  send(processor, { type: 'unknown' });
  assert.equal(processor.port.messages.at(-1).type, 'error');
  assert.equal(
    render(processor, [Float32Array.of(0.25), Float32Array.of(0.25)], 1).output[0][0],
    0.25,
  );
});
