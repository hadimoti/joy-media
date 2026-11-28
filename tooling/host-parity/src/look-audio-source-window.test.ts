import { describe, expect, it, vi } from 'vitest';
import type { JoyProjectV1 } from '../../../packages/project-schema/src/index.js';
import { INITIAL_EDITOR_PROJECT } from '../../../apps/editor-web/src/editor-project.js';
import { loadCompositionAudioForLook } from '../../../apps/editor-web/src/living-look-audio-source.js';
import {
  decodeLookAudioWindow,
  lookAudioWindowBounds,
  type LookAudioWindowInput,
} from '../../../apps/editor-web/src/look-audio-window.js';

function sample(channels: Float32Array[], timestamp = 0, sampleRate = 48_000) {
  return {
    numberOfChannels: channels.length,
    numberOfFrames: channels[0]!.length,
    timestamp,
    sampleRate,
    close: vi.fn(),
    copyTo(
      target: unknown,
      options: { planeIndex: number; frameOffset?: number; frameCount?: number },
    ) {
      if (!(target instanceof Float32Array)) throw new Error('Expected planar float destination');
      const from = options.frameOffset ?? 0;
      const data = channels[options.planeIndex]!;
      target.set(data.subarray(from, from + (options.frameCount ?? data.length)));
    },
  };
}
function input(
  samples: ReturnType<typeof sample>[],
  overrides: {
    channels?: number;
    rate?: number;
    duration?: number;
    onNext?: () => void;
  } = {},
) {
  const dispose = vi.fn();
  const iterate = vi.fn(async function* (_start: number, _end: number) {
    for (const value of samples) {
      overrides.onNext?.();
      yield value;
    }
  });
  const create = vi.fn((): LookAudioWindowInput => ({
    getAudioTrack: async () => ({
      numberOfChannels: overrides.channels ?? 1,
      sampleRate: overrides.rate ?? 48_000,
      computeDuration: async () => overrides.duration ?? 2,
      samples: iterate,
    }),
    dispose,
  }));
  return { create, dispose, iterate };
}
function visual() {
  return {
    ...INITIAL_EDITOR_PROJECT,
    assets: { audio: { id: 'audio', kind: 'audio', displayName: 'Two distinct regions' } as never },
    universalTimeline: {
      schemaVersion: 1,
      items: [
        {
          id: 'audio-clip',
          compositionId: INITIAL_EDITOR_PROJECT.rootCompositionId,
          trackId: 'audio-track',
          elementKind: 'audio',
          startUs: 500_000,
          durationUs: 1_000_000,
          sourceInUs: 1_000_000,
          source: { kind: 'asset', id: 'audio' },
          withinTrackOrder: 0,
        },
      ],
    },
  } as JoyProjectV1;
}

describe('Look audio source origin', () => {
  it('analyzes the selected in-point instead of relabeling the beginning of the original', async () => {
    const whole = new Float32Array(96_000);
    whole.fill(0.1, 0, 48_000);
    whole.fill(0.8, 48_000);
    const decodedSample = sample([whole]),
      source = input([decodedSample]);
    const result = await loadCompositionAudioForLook({
      visual: visual(),
      resolveAssetUrl: async () => 'blob:two-regions',
      fetchBytes: async () => new Uint8Array([1]).buffer,
      decodeWindow: (bytes, window, signal) =>
        decodeLookAudioWindow(bytes, window, signal, source.create),
    });
    expect(result.kind).toBe('ready');
    if (result.kind !== 'ready') throw new Error('Expected audio data');
    const start = Math.round(
      ((result.clip.sourceAnchorUs - result.audio.sourceOffsetUs) * result.audio.sampleRate) /
        1_000_000,
    );
    expect(result.audio.channels[0]![start]).toBeCloseTo(0.8);
    expect(result.audio.channels[0]).toHaveLength(48_000);
    expect(result.audio.sourceOffsetUs).toBe(1_000_000);
    expect(result.clip.compositionStartUs).toBe(500_000);
    expect(source.iterate).toHaveBeenCalledWith(1, 2);
    expect(source.dispose).toHaveBeenCalledTimes(1);
    expect(decodedSample.close).toHaveBeenCalledTimes(1);
  });
});

describe('bounded Look streaming decoder', () => {
  it('budgets only the selected interval of a long original before sample decode', () => {
    expect(
      lookAudioWindowBounds({ sourceInUs: 600_000_000, durationUs: 1_000_000 }, 192_000, 2, 10_800),
    ).toEqual({
      firstSample: 115_200_000,
      endSample: 115_392_000,
      frames: 192_000,
      bytes: 1_536_000,
    });
    expect(() =>
      lookAudioWindowBounds({ sourceInUs: 0, durationUs: 3_600_000_000 }, 192_000, 2, 3_600),
    ).toThrow(/PCM memory limit/);
  });
  it.each([
    { sourceInUs: -1, durationUs: 1 },
    { sourceInUs: 0, durationUs: 0 },
    { sourceInUs: Number.MAX_SAFE_INTEGER, durationUs: 2 },
  ])('rejects malformed source timing %j', (window) => {
    expect(() => lookAudioWindowBounds(window, 48_000, 1, 2)).toThrow();
  });
  it('refuses a window beyond EOF without starting sample decode and disposes metadata input', async () => {
    const source = input([]);
    await expect(
      decodeLookAudioWindow(
        new Uint8Array([1]).buffer,
        { sourceInUs: 3_000_000, durationUs: 1_000_000 },
        undefined,
        source.create,
      ),
    ).rejects.toThrow(/empty/);
    expect(source.iterate).not.toHaveBeenCalled();
    expect(source.dispose).toHaveBeenCalledTimes(1);
  });
  it('rejects excessive decoded allocation before opening the sample iterator', async () => {
    const source = input([], { rate: 192_000, channels: 2, duration: 3600 });
    await expect(
      decodeLookAudioWindow(
        new Uint8Array([1]).buffer,
        { sourceInUs: 0, durationUs: 3_600_000_000 },
        undefined,
        source.create,
      ),
    ).rejects.toThrow(/PCM memory limit/);
    expect(source.iterate).not.toHaveBeenCalled();
    expect(source.dispose).toHaveBeenCalledTimes(1);
  });
  it('rejects unsupported metadata before sample decode', async () => {
    for (const overrides of [{ channels: 3 }, { rate: 192_001 }]) {
      const source = input([], overrides);
      await expect(
        decodeLookAudioWindow(
          new Uint8Array([1]).buffer,
          { sourceInUs: 0, durationUs: 1_000_000 },
          undefined,
          source.create,
        ),
      ).rejects.toThrow();
      expect(source.iterate).not.toHaveBeenCalled();
      expect(source.dispose).toHaveBeenCalledTimes(1);
    }
  });
  it('retains exact stereo source samples and clips preroll without extra channel copies', async () => {
    const left = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    const right = new Float32Array([-0.1, -0.2, -0.3, -0.4]);
    const decodedSample = sample([left, right], 0, 8000);
    const source = input([decodedSample], { rate: 8000, channels: 2, duration: 0.0005 });
    const result = await decodeLookAudioWindow(
      new Uint8Array([1]).buffer,
      { sourceInUs: 250, durationUs: 250 },
      undefined,
      source.create,
    );
    expect(result.firstSample).toBe(2);
    expect(Array.from(result.channels[0]!)).toEqual(Array.from(left.subarray(2)));
    expect(Array.from(result.channels[1]!)).toEqual(Array.from(right.subarray(2)));
    expect(decodedSample.close).toHaveBeenCalledTimes(1);
  });
  it('closes the live sample and input after a non-finite PCM error', async () => {
    const decodedSample = sample([new Float32Array([Number.NaN])]);
    const source = input([decodedSample]);
    await expect(
      decodeLookAudioWindow(
        new Uint8Array([1]).buffer,
        { sourceInUs: 0, durationUs: 1000 },
        undefined,
        source.create,
      ),
    ).rejects.toThrow(/non-finite/);
    expect(decodedSample.close).toHaveBeenCalledTimes(1);
    expect(source.dispose).toHaveBeenCalledTimes(1);
  });
  it('closes changed-shape samples and refuses an empty decode', async () => {
    const decodedSample = sample([new Float32Array(2)], 0, 44_100);
    const source = input([decodedSample]);
    await expect(
      decodeLookAudioWindow(
        new Uint8Array([1]).buffer,
        { sourceInUs: 0, durationUs: 1000 },
        undefined,
        source.create,
      ),
    ).rejects.toThrow(/shape/);
    expect(decodedSample.close).toHaveBeenCalledTimes(1);
    expect(source.dispose).toHaveBeenCalledTimes(1);
    const empty = input([]);
    await expect(
      decodeLookAudioWindow(
        new Uint8Array([1]).buffer,
        { sourceInUs: 0, durationUs: 1000 },
        undefined,
        empty.create,
      ),
    ).rejects.toThrow(/empty/);
    expect(empty.dispose).toHaveBeenCalledTimes(1);
  });
  it('observes cancellation and disposes exactly once before processing the yielded sample', async () => {
    const controller = new AbortController();
    const reason = new Error('owned cancellation');
    const decodedSample = sample([new Float32Array(2)]);
    const source = input([decodedSample], { onNext: () => controller.abort(reason) });
    await expect(
      decodeLookAudioWindow(
        new Uint8Array([1]).buffer,
        { sourceInUs: 0, durationUs: 1000 },
        controller.signal,
        source.create,
      ),
    ).rejects.toBe(reason);
    expect(decodedSample.close).toHaveBeenCalledTimes(1);
    expect(source.dispose).toHaveBeenCalledTimes(1);
  });
  it('disposes a codec loaded after cancellation without opening its track', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled during codec load');
    const dispose = vi.fn();
    const getAudioTrack = vi.fn(async () => undefined);
    let finishLoad: ((input: LookAudioWindowInput) => void) | undefined;
    const loaded = new Promise<LookAudioWindowInput>((resolve) => {
      finishLoad = resolve;
    });
    const pending = decodeLookAudioWindow(
      new Uint8Array([1]).buffer,
      { sourceInUs: 0, durationUs: 1000 },
      controller.signal,
      () => loaded,
    );
    controller.abort(reason);
    if (finishLoad === undefined) throw new Error('Missing codec loader');
    finishLoad({ dispose, getAudioTrack });
    await expect(pending).rejects.toBe(reason);
    expect(getAudioTrack).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it('does not create a decoder after cancellation or for empty encoded input', async () => {
    const source = input([]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      decodeLookAudioWindow(
        new Uint8Array([1]).buffer,
        { sourceInUs: 0, durationUs: 1000 },
        controller.signal,
        source.create,
      ),
    ).rejects.toThrow();
    await expect(
      decodeLookAudioWindow(
        new ArrayBuffer(0),
        { sourceInUs: 0, durationUs: 1000 },
        undefined,
        source.create,
      ),
    ).rejects.toThrow(/encoded byte limit/);
    expect(source.create).not.toHaveBeenCalled();
  });
});
