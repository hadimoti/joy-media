import { afterEach, expect, it, vi } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type VideoClip,
} from '@joy-media/project-schema';
import { remappedAudioOutputFrames } from './export-audio.js';
import * as savedAudio from './export-saved-remapped-audio.js';
import type { ExportMediaSource } from './project-media-resolver.js';
import { startRemappedPreviewAudio } from './remapped-preview-audio.js';

const sampleRate = 8_000;
const seekUs = 1_100_001;
const source: ExportMediaSource = {
  source: 'desktop',
  provenance: 'project-folder-original',
  savedRevision: 'fixture-revision',
  mimeType: 'audio/wav',
  url: 'https://fixture.invalid/speed-preview.wav',
};

function fixtureClip(endUs = 375_000, direction: 'forward' | 'reverse' = 'forward'): VideoClip {
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 0.5, easing: 'hold' },
        { at: 1, speed: 0.5, easing: 'hold' },
      ],
    },
    { startUs: endUs - 250_000, endUs, mediaDurationUs: 1_000_000, direction },
    500_000,
  );
  const sourceFrameRate = { num: 30, den: 1 };
  const compiled = resolveSpeedCurveEdit(placement, {
    sourceFrameRate,
    audioSampleRate: sampleRate,
  });
  if (!compiled.ok) throw new Error(compiled.reason);
  return {
    id: 'authored',
    kind: 'video',
    assetId: 'original',
    startUs: 1_000_000,
    durationUs: 500_000,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      assetId: 'original',
      kind: 'video',
      placement: compiled.placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      sha256: 'a'.repeat(64),
      bytes: 44 + sampleRate * 2,
      sourceFrameRate,
      audioSampleRate: sampleRate,
    },
  };
}

function rampWav(): Blob {
  const bytes = new ArrayBuffer(44 + sampleRate * 2);
  const view = new DataView(bytes);
  const text = (offset: number, value: string) =>
    [...value].forEach((character, i) => view.setUint8(offset + i, character.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, sampleRate * 2, true);
  for (let frame = 0; frame < sampleRate; frame++) view.setInt16(44 + frame * 2, frame, true);
  return new Blob([bytes], { type: 'audio/wav' });
}

it.each(['forward', 'reverse'] as const)(
  'holds the last real sample at a fractional %s endpoint',
  async (direction) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(rampWav())),
    );
    const clip = fixtureClip(1_000_000, direction);
    const [pcm] = await savedAudio.prepareSavedRemappedAudio({
      clip,
      source,
      revision: source.savedRevision,
      replacementAssetId: undefined,
      outputSampleRate: sampleRate,
      signal: new AbortController().signal,
      assertCurrent: async () => {},
    });
    expect(pcm).toHaveLength(4_000);
    expect(pcm![direction === 'forward' ? 3999 : 0]).toBe(7999 / 32768);
  },
);

function setup() {
  const node = {
    buffer: null,
    playbackRate: { value: 7 },
    onended: null as (() => void) | null,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  };
  const createBuffer = vi.fn((channels: number, frames: number, _rate: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(frames));
    return { getChannelData: (index: number) => data[index]! };
  });
  const createBufferSource = vi.fn(() => node);
  const context = { sampleRate, currentTime: 9, createBufferSource, createBuffer };
  const controller = new AbortController();
  const assertCurrent = vi.fn(async () => {});
  const clip = fixtureClip();
  const { firstFrame, endFrame } = remappedAudioOutputFrames(clip, sampleRate, {
    rootRange: { startUs: seekUs, endUs: clip.startUs + clip.durationUs },
  });
  const pcm = [new Float32Array(endFrame - firstFrame)];
  return {
    node,
    context,
    controller,
    assertCurrent,
    pcm,
    options: {
      clip,
      playheadUs: seekUs,
      context: context as unknown as AudioContext,
      destination: {} as AudioNode,
      source,
      revision: 'fixture-revision',
      signal: controller.signal,
      assertCurrent,
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('seeks the real remapped original on the absolute sample grid and plays PCM at unity rate', async () => {
  const { node, context, controller, options } = setup();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(rampWav())),
  );
  const prepare = vi.spyOn(savedAudio, 'prepareSavedRemappedAudio');
  await startRemappedPreviewAudio(options);
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({ selection: { rootRange: { startUs: seekUs, endUs: 1_500_000 } } }),
  );
  expect(context.createBuffer).toHaveBeenCalledExactlyOnceWith(1, 3199, sampleRate);
  const pcm = context.createBuffer.mock.results[0]!.value.getChannelData(0);
  expect(pcm[0]).toBeCloseTo(1400.5 / 32768, 6);
  expect(pcm[1]).toBeCloseTo(1401 / 32768, 6);
  expect(node.playbackRate.value).toBe(1);
  expect(node.connect).toHaveBeenCalledExactlyOnceWith(options.destination);
  expect(node.start).toHaveBeenCalledExactlyOnceWith(9.000124);

  node.onended?.();
  controller.abort();
  expect(node.stop).not.toHaveBeenCalled();
  expect(node.disconnect).toHaveBeenCalledTimes(1);
});

it('stops and disconnects once when playback is aborted even if ended is already queued', async () => {
  const { node, controller, options, pcm } = setup();
  vi.spyOn(savedAudio, 'prepareSavedRemappedAudio').mockResolvedValue(pcm);
  await startRemappedPreviewAudio(options);
  const ended = node.onended;
  controller.abort();
  ended?.();
  expect(node.stop).toHaveBeenCalledTimes(1);
  expect(node.disconnect).toHaveBeenCalledTimes(1);
  expect(node.onended).toBeNull();
});

it('never creates an audio node when a read completes after cancellation', async () => {
  const { context, controller, options, pcm } = setup();
  let finishRead!: (value: readonly Float32Array[]) => void;
  const read = new Promise<readonly Float32Array[]>((resolve) => {
    finishRead = resolve;
  });
  vi.spyOn(savedAudio, 'prepareSavedRemappedAudio').mockReturnValue(read);
  const starting = startRemappedPreviewAudio(options);
  controller.abort();
  finishRead(pcm);
  await expect(starting).rejects.toMatchObject({ name: 'AbortError' });
  expect(context.createBufferSource).not.toHaveBeenCalled();
});

it('rechecks the saved revision before playback and disconnects a node if start fails', async () => {
  const { node, context, assertCurrent, controller, options, pcm } = setup();
  vi.spyOn(savedAudio, 'prepareSavedRemappedAudio').mockResolvedValue(pcm);
  assertCurrent.mockRejectedValueOnce(new Error('Saved revision changed'));
  await expect(startRemappedPreviewAudio(options)).rejects.toThrow('Saved revision changed');
  expect(context.createBufferSource).not.toHaveBeenCalled();

  node.start.mockImplementationOnce(() => {
    throw new Error('AudioContext closed');
  });
  await expect(startRemappedPreviewAudio(options)).rejects.toThrow('AudioContext closed');
  controller.abort();
  expect(node.disconnect).toHaveBeenCalledTimes(1);
  expect(node.stop).not.toHaveBeenCalled();
});

it('does not open a window at the exclusive end of the clip', async () => {
  const { context, options } = setup();
  const prepare = vi.spyOn(savedAudio, 'prepareSavedRemappedAudio');
  await startRemappedPreviewAudio({ ...options, playheadUs: 1_500_000 });
  expect(prepare).not.toHaveBeenCalled();
  expect(context.createBufferSource).not.toHaveBeenCalled();
});
