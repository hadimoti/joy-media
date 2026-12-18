import { afterEach, expect, it, vi } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type VideoClip,
} from '@joy-media/project-schema';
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

function fixtureClip(
  endUs = 375_000,
  direction: 'forward' | 'reverse' = 'forward',
  durationUs = 500_000,
  mediaDurationUs = 1_000_000,
): VideoClip {
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 0.5, easing: 'hold' },
        { at: 1, speed: 0.5, easing: 'hold' },
      ],
    },
    { startUs: endUs - durationUs / 2, endUs, mediaDurationUs, direction },
    durationUs,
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
    durationUs,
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

function makeNode() {
  return {
    buffer: null,
    playbackRate: { value: 7 },
    onended: null as (() => void) | null,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  };
}

function setup(clip = fixtureClip()) {
  const nodes: ReturnType<typeof makeNode>[] = [];
  const createBuffer = vi.fn((channels: number, frames: number, _rate: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(frames));
    return { getChannelData: (index: number) => data[index]! };
  });
  const createBufferSource = vi.fn(() => {
    const node = makeNode();
    nodes.push(node);
    return node;
  });
  const context = { sampleRate, currentTime: 9, createBufferSource, createBuffer };
  const controller = new AbortController();
  const assertCurrent = vi.fn(async () => {});
  return {
    nodes,
    context,
    controller,
    assertCurrent,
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

async function silentWindow({
  startSample,
  endSample,
}: {
  startSample: number;
  endSample: number;
}) {
  return {
    status: 'complete' as const,
    sampleRate,
    firstSample: startSample,
    channels: [new Float32Array(endSample - startSample)],
  };
}

function mockDecoder() {
  const read = vi.fn(silentWindow);
  const dispose = vi.fn();
  const open = vi.spyOn(savedAudio, 'openVerifiedRemappedAudio').mockResolvedValue({
    status: 'ready',
    sampleRate,
    read,
    dispose,
  });
  return { read, dispose, open };
}

function longClip() {
  // At 8 kHz the remaining output exceeds the export buffer's one-million-frame cap.
  return fixtureClip(70_000_000, 'forward', 135_000_000, 90_000_000);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('seeks the real remapped original on the absolute sample grid and plays PCM at unity rate', async () => {
  const { nodes, context, controller, options } = setup();
  const fetcher = vi.fn(async () => new Response(rampWav()));
  vi.stubGlobal('fetch', fetcher);
  const playback = await startRemappedPreviewAudio(options);
  const [node] = nodes;
  expect(fetcher).toHaveBeenCalledOnce();
  expect(context.createBuffer).toHaveBeenCalledExactlyOnceWith(1, 3199, sampleRate);
  const pcm = context.createBuffer.mock.results[0]!.value.getChannelData(0);
  expect(pcm[0]).toBeCloseTo(1400.5 / 32768, 6);
  expect(pcm[1]).toBeCloseTo(1401 / 32768, 6);
  expect(node!.playbackRate.value).toBe(1);
  expect(node!.connect).toHaveBeenCalledExactlyOnceWith(options.destination);
  expect(node!.start).toHaveBeenCalledExactlyOnceWith(9.000124);

  node!.onended?.();
  await playback!.finished;
  controller.abort();
  expect(node!.stop).not.toHaveBeenCalled();
  expect(node!.disconnect).toHaveBeenCalledTimes(1);
});

it('stops and disconnects once when playback is aborted even if ended is already queued', async () => {
  const { nodes, controller, options } = setup();
  const { dispose } = mockDecoder();
  const playback = await startRemappedPreviewAudio(options);
  const [node] = nodes;
  const ended = node!.onended;
  controller.abort();
  ended?.();
  await playback!.finished;
  expect(node!.stop).toHaveBeenCalledTimes(1);
  expect(node!.disconnect).toHaveBeenCalledTimes(1);
  expect(node!.onended).toBeNull();
  expect(dispose).toHaveBeenCalledOnce();
});

it('never creates an audio node when a read completes after cancellation', async () => {
  const { context, controller, options } = setup();
  const { read, dispose } = mockDecoder();
  let finishRead!: () => void;
  read.mockImplementationOnce(
    (window) =>
      new Promise((resolve) => {
        finishRead = () => resolve(silentWindow(window));
      }),
  );
  const starting = startRemappedPreviewAudio(options);
  const failure = expect(starting).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  controller.abort();
  await failure;
  finishRead();
  expect(context.createBufferSource).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();
});

it('rechecks the saved revision before playback and disconnects a node if start fails', async () => {
  const { options, context, nodes, assertCurrent } = setup();
  mockDecoder();
  assertCurrent.mockRejectedValueOnce(new Error('Saved revision changed'));
  await expect(startRemappedPreviewAudio(options)).rejects.toThrow('Saved revision changed');
  expect(context.createBufferSource).not.toHaveBeenCalled();

  const node = makeNode();
  node.start.mockImplementationOnce(() => {
    throw new Error('AudioContext closed');
  });
  context.createBufferSource.mockImplementationOnce(() => {
    nodes.push(node);
    return node;
  });
  await expect(startRemappedPreviewAudio(options)).rejects.toThrow('AudioContext closed');
  expect(node.disconnect).toHaveBeenCalledTimes(1);
  expect(node.stop).not.toHaveBeenCalled();
});

it('does not open a window at the exclusive end of the clip', async () => {
  const { context, options } = setup();
  const { open } = mockDecoder();
  await startRemappedPreviewAudio({ ...options, playheadUs: 1_500_000 });
  expect(open).not.toHaveBeenCalled();
  expect(context.createBufferSource).not.toHaveBeenCalled();
});

it('queues bounded windows on one seek phase and refills only when a node ends', async () => {
  const { nodes, context, controller, options, assertCurrent } = setup(longClip());
  const { open, read, dispose } = mockDecoder();
  const playback = await startRemappedPreviewAudio(options);
  try {
    await vi.waitFor(() => expect(nodes).toHaveLength(3));
    expect(open).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(3);
    const anchor = 9.000124;
    expect(nodes[0]!.start).toHaveBeenCalledExactlyOnceWith(anchor);
    expect(nodes[1]!.start).toHaveBeenCalledExactlyOnceWith(anchor + 16384 / sampleRate);
    expect(nodes[2]!.start).toHaveBeenCalledExactlyOnceWith(anchor + 32768 / sampleRate);
    expect(context.createBuffer.mock.calls.every(([, frames]) => frames <= 16_384)).toBe(true);
    expect(
      read.mock.calls.every(([window]) => window.endSample - window.startSample <= 65_536),
    ).toBe(true);

    context.currentTime = anchor + 16384 / sampleRate;
    nodes[0]!.onended?.();
    await vi.waitFor(() => expect(nodes).toHaveLength(4));
    expect(nodes[3]!.start).toHaveBeenCalledExactlyOnceWith(anchor + 49152 / sampleRate);
    expect(assertCurrent).toHaveBeenCalledTimes(3);
    expect(nodes[0]!.stop).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await playback!.finished;
  }
  expect(nodes.slice(1).every((node) => node.stop.mock.calls.length === 1)).toBe(true);
  expect(nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
  expect(dispose).toHaveBeenCalledOnce();
});

it('unlinks all naturally ended windows and releases the decoder when the queue drains', async () => {
  const { nodes, options } = setup(fixtureClip(3_000_000, 'forward', 5_000_000, 4_000_000));
  const { dispose } = mockDecoder();
  const playback = await startRemappedPreviewAudio(options);
  await vi.waitFor(() => expect(nodes).toHaveLength(3));
  for (const node of nodes) {
    expect(dispose).not.toHaveBeenCalled();
    node.onended?.();
    expect(node.disconnect).toHaveBeenCalledOnce();
    expect(node.stop).not.toHaveBeenCalled();
    expect(node.onended).toBeNull();
  }
  await playback!.finished;
  expect(dispose).toHaveBeenCalledOnce();
});

it('cancels a pending refill immediately and ignores its late decoded result', async () => {
  const { nodes, controller, options } = setup(longClip());
  const { read, dispose } = mockDecoder();
  let finishRead!: () => void;
  read
    .mockImplementationOnce(silentWindow)
    .mockImplementationOnce(silentWindow)
    .mockImplementationOnce(
      (window) =>
        new Promise((resolve) => {
          finishRead = () => resolve(silentWindow(window));
        }),
    );
  const playback = await startRemappedPreviewAudio(options);
  controller.abort();
  await playback!.finished;
  expect(dispose).toHaveBeenCalledOnce();
  finishRead();
  await Promise.resolve();
  expect(nodes).toHaveLength(2);
  expect(nodes.every((node) => node.stop.mock.calls.length === 1)).toBe(true);
  expect(nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
});

it('rejects a future window if decoding drifts past its scheduled audio time', async () => {
  const { nodes, context, options } = setup(longClip());
  const { read, dispose } = mockDecoder();
  let finishRead!: () => void;
  read
    .mockImplementationOnce(silentWindow)
    .mockImplementationOnce(silentWindow)
    .mockImplementationOnce(
      (window) =>
        new Promise((resolve) => {
          finishRead = () => resolve(silentWindow(window));
        }),
    );
  const playback = await startRemappedPreviewAudio(options);
  const failure = expect(playback!.finished).rejects.toThrow('arrived too late');
  context.currentTime = 13.25; // The third window was due at 13.096124.
  finishRead();
  await failure;
  expect(nodes.filter((node) => node.start.mock.calls.length > 0)).toHaveLength(2);
  expect(nodes.slice(0, 2).every((node) => node.stop.mock.calls.length === 1)).toBe(true);
  expect(nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
  expect(dispose).toHaveBeenCalledOnce();
});

it('stops queued audio if the saved revision changes during a refill', async () => {
  const { nodes, options, assertCurrent } = setup(longClip());
  const { dispose } = mockDecoder();
  assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('Saved revision changed'));
  const playback = await startRemappedPreviewAudio(options);
  await expect(playback!.finished).rejects.toThrow('Saved revision changed');
  expect(nodes).toHaveLength(2);
  expect(nodes.every((node) => node.stop.mock.calls.length === 1)).toBe(true);
  expect(nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
  expect(dispose).toHaveBeenCalledOnce();
});
