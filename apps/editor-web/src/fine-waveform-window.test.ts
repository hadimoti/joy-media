import { it, expect } from 'vitest';
import { fineWaveformRequest, FineWaveformWindow } from './fine-waveform-window.js';
const identity = {
  sha256: 'ab'.repeat(32),
  sourceBytes: 12,
  streamIndex: 0,
  decoderVersion: 1,
  sampleRate: 48000,
  channels: 2,
  sampleCount: 96000,
  durationUs: 2100000,
};
it('keeps the final sample when the PCM endpoint rounds up by a fraction of a microsecond', () => {
  expect(
    fineWaveformRequest({ ...identity, sampleCount: 48001, durationUs: 1000021 }, 1, {
      startUs: 1000000,
      endUs: 1000021,
    }),
  ).toMatchObject({ startFrame: 48000, endFrame: 48001 });
});

it('maps a bounded source interval with separate authoritative duration', () => {
  expect(fineWaveformRequest(identity, 1, { startUs: 501, endUs: 1000 })).toMatchObject({
    startFrame: 25,
    endFrame: 48,
  });
  expect(() => fineWaveformRequest(identity, 1, { startUs: 0, endUs: 2000000 })).toThrow(/budget/);
  expect(() => fineWaveformRequest(identity, 1, { startUs: 2000000, endUs: 2050000 })).toThrow(
    /source/,
  );
});
it('distinguishes states and rejects stale generation and changed identity without invented peaks', () => {
  const window = new FineWaveformWindow();
  const old = window.begin(identity, 1, { startUs: 0, endUs: 1000 });
  expect(window.state?.kind).toBe('pending');
  const fresh = window.begin({ ...identity, sha256: 'cd'.repeat(32) }, 2, {
    startUs: 0,
    endUs: 1000,
  });
  expect(window.finish(old, { kind: 'offline' })).toBe(false);
  expect(window.state?.kind).toBe('pending');
  expect(window.finish({ ...fresh, identity }, { kind: 'unsupported' })).toBe(false);
  expect(
    window.finish(fresh, {
      kind: 'pcm',
      channels: [new Float32Array(48), new Float32Array(48)],
    }),
  ).toBe(true);
  expect(window.state?.kind).toBe('silent');
  const next = window.begin(identity, 3, { startUs: 0, endUs: 1000 });
  expect(() => window.finish(next, { kind: 'pcm', channels: [new Float32Array(48)] })).toThrow();
  const channel = new Float32Array(48);
  channel[3] = 0.5;
  expect(
    window.finish(next, {
      kind: 'pcm',
      channels: [channel, new Float32Array(48)],
    }),
  ).toBe(true);
  channel[3] = 0;
  expect(window.state?.kind).toBe('ready');
  if (window.state?.kind === 'ready') expect(window.state.channels[0]![3]).toBe(0.5);
  const offline = window.begin(identity, 4, { startUs: 0, endUs: 1000 });
  window.finish(offline, { kind: 'offline' });
  expect(window.state?.kind).toBe('offline');
  const unsupported = window.begin(identity, 5, { startUs: 0, endUs: 1000 });
  window.finish(unsupported, { kind: 'unsupported' });
  expect(window.state?.kind).toBe('unsupported');
  window.invalidate();
  expect(() => window.begin(identity, 5, { startUs: 0, endUs: 1000 })).toThrow();
});
