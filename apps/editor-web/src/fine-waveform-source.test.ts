import type { WaveformPeakIdentity } from '@joy-media/audio-core';
import {
  compileSpeedCurveRemap,
  createSpeedCurvePlacement,
  type TimeRemapV2,
} from '@joy-media/project-schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openFineWaveformSource } from './fine-waveform-source.js';

const keyframes = [
  { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
  { timeUs: 2_000, sourceTimeUs: 2_000, interpolation: 'hold' },
  { timeUs: 4_000, sourceTimeUs: 6_000, interpolation: 'linear' },
  { timeUs: 8_000, sourceTimeUs: 10_000, interpolation: 'linear' },
] as const;
const remap: TimeRemapV2 = { version: 2, direction: 'forward', keyframes };
const reverse: TimeRemapV2 = {
  ...remap,
  direction: 'reverse',
  keyframes: keyframes.map((key) => ({ ...key, sourceTimeUs: 11_000 - key.sourceTimeUs })),
};
const interval = { startUs: 0, endUs: 8_000 };
const identity: WaveformPeakIdentity = {
  sha256: 'a'.repeat(64),
  streamIndex: 0,
  decoderVersion: 1,
  sourceBytes: 1,
  sampleRate: 1_000,
  sampleCount: 12,
  channels: 2,
  durationUs: 12_000,
};

type Request = { startFrame: number; endFrame: number };
async function setup(verified = identity, { auto = true, zero = false } = {}) {
  const requests: Request[] = [];
  const worker = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null,
    onmessageerror: null,
    terminate: vi.fn(),
    postMessage: (request: Request | { blob: Blob }) => {
      if ('blob' in request) {
        queueMicrotask(() =>
          worker.onmessage?.({ data: { kind: 'verified', identity: verified } }),
        );
      } else {
        requests.push(request);
        if (auto) queueMicrotask(() => pcm(request));
      }
    },
  };
  function pcm({ startFrame, endFrame }: Request) {
    const channels = [1, -1].map((sign) =>
      Float32Array.from({ length: endFrame - startFrame }, (_, i) =>
        zero ? 0 : (sign * (startFrame + i)) / 32,
      ),
    );
    worker.onmessage?.({ data: { kind: 'pcm', channels } });
  }
  vi.stubGlobal('Worker', function () {
    return worker;
  });
  const abort = new AbortController();
  const source = await openFineWaveformSource(new Blob(['x']), verified, abort.signal);
  return { source, abort, requests, worker, pcm };
}
afterEach(() => vi.unstubAllGlobals());

describe('fine waveform PCM for a remapped output window', () => {
  it('reads stereo in reverse playback order and never requests discarded hold or jump frames', async () => {
    const { source, requests } = await setup();
    const result = await source.readRemapped(1, reverse, interval);
    expect(requests).toEqual([
      { startFrame: 9, endFrame: 12 },
      { startFrame: 2, endFrame: 5 },
    ]);
    const lanes = (frames: number[]) =>
      [1, -1].map((sign) => Float32Array.from(frames, (frame) => (sign * frame) / 32));
    expect(result).toEqual({
      kind: 'ready',
      segments: [
        {
          ...requests[0],
          outputStartUs: 0,
          outputEndUs: 2_001,
          reverse: true,
          channels: lanes([11, 10, 9]),
        },
        {
          ...requests[1],
          outputStartUs: 4_001,
          outputEndUs: 8_000,
          reverse: true,
          channels: lanes([4, 3, 2]),
        },
      ],
    });
    source.close();
  });

  it('distinguishes unmeasured holds and sub-frame windows from measured zero PCM', async () => {
    const { source, requests } = await setup(identity, { zero: true });
    expect(await source.readRemapped(1, remap, { startUs: 2_001, endUs: 4_001 })).toEqual({
      kind: 'empty',
    });
    expect(await source.readRemapped(2, remap, { startUs: 1, endUs: 2 })).toEqual({
      kind: 'empty',
    });
    expect(requests).toEqual([]);
    expect((await source.readRemapped(3, remap, interval)).kind).toBe('silent');
    expect(requests).toEqual([
      { startFrame: 0, endFrame: 3 },
      { startFrame: 7, endFrame: 10 },
    ]);
    source.close();
  });

  it('uses the moving spans of an authored smooth speed curve compiled to a continuous remap', async () => {
    const { source, requests } = await setup();
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: true,
        points: [
          { at: 0, speed: 1, easing: 'smooth' },
          { at: 1, speed: 3, easing: 'linear' },
        ],
      },
      { startUs: 0, endUs: 12_000, mediaDurationUs: 12_000, direction: 'forward' },
      6_000,
    );
    // A dense compile makes it visible if the reader wrongly uses a worker request per key.
    const { remap: compiled } = compileSpeedCurveRemap(placement, { audioSampleRate: 48_000 });
    expect(compiled.keyframes.length).toBeGreaterThan(3);
    const result = await source.readRemapped(1, compiled, { startUs: 0, endUs: 3_000 });
    expect(requests).toEqual([{ startFrame: 0, endFrame: 5 }]);
    expect(result).toMatchObject({
      kind: 'ready',
      segments: [{ outputStartUs: 0, outputEndUs: 3_000 }],
    });
    source.close();
  });

  it('settles superseded and aborted reads without publishing partial PCM or requesting past a gap', async () => {
    const { source, abort, requests, worker, pcm } = await setup(identity, { auto: false });
    const first = source.readRemapped(1, remap, interval);
    const superseded = source.readRemapped(2, remap, interval);
    const latest = source.readRemapped(3, reverse, interval);
    expect(await superseded).toEqual({ kind: 'stale' });
    expect(requests).toEqual([{ startFrame: 0, endFrame: 3 }]);
    pcm(requests[0]!);
    expect(await first).toEqual({ kind: 'stale' });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({ startFrame: 9, endFrame: 12 });
    abort.abort();
    expect(await latest).toEqual({ kind: 'stale' });
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
  });

  it('preflights the aggregate PCM budget and source bounds before any worker read', async () => {
    const { source, requests } = await setup({
      ...identity,
      sampleCount: 120_000,
      durationUs: 120_000_000,
    });
    const oversized: TimeRemapV2 = {
      ...remap,
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
        { timeUs: 50_000_000, sourceTimeUs: 50_000_000, interpolation: 'hold' },
        { timeUs: 60_000_000, sourceTimeUs: 60_000_000, interpolation: 'linear' },
        { timeUs: 100_000_000, sourceTimeUs: 100_000_000, interpolation: 'linear' },
      ],
    };
    expect(await source.readRemapped(1, oversized, { startUs: 0, endUs: 100_000_000 })).toEqual({
      kind: 'unsupported',
    });
    expect(
      await source.readRemapped(
        2,
        {
          ...remap,
          keyframes: keyframes.map((key) => ({
            ...key,
            sourceTimeUs: key.sourceTimeUs + 120_000_000,
          })),
        },
        interval,
      ),
    ).toEqual({ kind: 'unsupported' });
    expect(requests).toEqual([]);
    source.close();
  });
});
