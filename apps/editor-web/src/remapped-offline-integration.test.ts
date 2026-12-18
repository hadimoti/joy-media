import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_CLIP_CONFIG } from '@joy-media/audio-core';
import { renderOfflineAudio, type AudioClipRenderSpec } from '@joy-media/audio-core/offline';
import {
  createEmptyEditorProject,
  createSpeedCurvePlacement,
  emptyLookInstancesDocument,
  resolveSpeedCurveEdit,
  type VideoClip,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeCompositionClip, withClips } from '@joy-media/test-fixtures';
import { absoluteAudioFrames } from './timeline-remap-audio-grid.js';
import { mixHeadlessAudio } from './headless-mp4-render.js';
import { appendInterleavedPcm } from './headless-render-chunks.js';
import * as decoder from './export-audio-window.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import { remappedAudioOutputFrames, type RemappedAudioSelection } from './export-audio.js';
import { prepareSavedRemappedAudio } from './export-saved-remapped-audio.js';
import type { ExportMediaSource } from './project-media-resolver.js';

const RATE = 48_000;
const REVISION = 'fixture-head';
const SOURCE: ExportMediaSource = {
  url: 'https://fixture.invalid/folder-original.wav',
  mimeType: 'audio/wav',
  source: 'desktop',
  provenance: 'project-folder-original',
  savedRevision: REVISION,
};

function pcm16At(channel: number, frame: number) {
  return channel === 0 ? (frame % 307) * 55 - 8_000 : (frame % 509) * 30 - 7_000;
}

function mockFolderOriginal(frameCount: number) {
  const dataBytes = frameCount * 4;
  const bytes = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(bytes);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < frameCount; i++) {
    view.setInt16(44 + i * 4, pcm16At(0, i), true);
    view.setInt16(46 + i * 4, pcm16At(1, i), true);
  }
  const wav = new Blob([bytes], { type: SOURCE.mimeType });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      expect(url).toBe(SOURCE.url);
      return new Response(wav);
    }),
  );
  return wav;
}

function fastClip(
  id: string,
  startUs: number,
  durationUs: number,
  sourceInUs: number,
  rate = 2,
): VideoClip {
  return {
    id,
    kind: 'video',
    assetId: 'original',
    startUs,
    durationUs,
    sourceInUs,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: sourceInUs, interpolation: 'linear' },
        {
          timeUs: durationUs,
          sourceTimeUs: sourceInUs + rate * durationUs,
          interpolation: 'linear',
        },
      ],
    },
  };
}

async function prepare(
  clip: VideoClip,
  selection?: RemappedAudioSelection,
): Promise<AudioClipRenderSpec> {
  const assertCurrent = vi.fn(async () => {});
  const channelData = await prepareSavedRemappedAudio({
    clip,
    source: SOURCE,
    revision: REVISION,
    replacementAssetId: undefined,
    outputSampleRate: RATE,
    signal: new AbortController().signal,
    assertCurrent,
    ...(selection === undefined ? {} : { selection }),
  });
  expect(assertCurrent).toHaveBeenCalled();
  const { firstFrame, endFrame } = remappedAudioOutputFrames(clip, RATE, selection);
  expect(channelData.map((channel) => channel.length)).toEqual([
    endFrame - firstFrame,
    endFrame - firstFrame,
  ]);
  return {
    clipId: clip.id,
    samples: channelData[0]!,
    channelData,
    startUs: clip.startUs,
    rootFrame: { firstFrame, sampleRate: RATE },
    config: DEFAULT_CLIP_CONFIG,
    effects: [],
  };
}

function mix(clips: readonly AudioClipRenderSpec[], startUs: number, endUs: number) {
  return renderOfflineAudio(clips, [], {
    sampleRate: RATE,
    channels: 2,
    startUs,
    endUs,
    outputInterval: 'absolute-frame',
  }).channelData;
}

const firstFrameAt = (timeUs: number) => Math.ceil((timeUs * RATE) / 1_000_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([2, 3])('decodes 30 s of stereo source and mixes exactly one %i× retime', async (rate) => {
  mockFolderOriginal(30 * RATE);
  const clip = fastClip('fast', 1_003_000, 30_000_000 / rate, 0, rate);
  const prepared = await prepare(clip);
  const render = mix([prepared], clip.startUs, clip.startUs + clip.durationUs);
  for (const [channel, data] of render.entries()) {
    expect(data).toHaveLength((30 * RATE) / rate);
    // Scan without per-frame assertions to cover every decoder and render block boundary.
    const firstMismatch = data.findIndex(
      (sample, i) => Math.abs(sample - pcm16At(channel, rate * i) / 32_768) > 1e-7,
    );
    expect(firstMismatch, `channel ${channel} first mismatched sample`).toBe(-1);
  }
});

it('mixes an unaligned 2× split and independently prepared marked range as one root-grid signal', async () => {
  mockFolderOriginal(RATE);
  const startUs = 1_003_001;
  const durationUs = 113_027;
  const splitUs = 61_501;
  const sourceInUs = 20_000;
  const clip = fastClip('whole', startUs, durationUs, sourceInUs);
  const left = fastClip('left', startUs, splitUs, sourceInUs);
  const right = fastClip(
    'right',
    startUs + splitUs,
    durationUs - splitUs,
    sourceInUs + 2 * splitUs,
  );

  const projectStart = startUs - 977;
  const projectEnd = startUs + durationUs + 989;
  const [whole, head, tail] = await Promise.all([prepare(clip), prepare(left), prepare(right)]);
  const full = mix([whole], projectStart, projectEnd);
  expect(head.rootFrame!.firstFrame + head.samples.length).toBe(tail.rootFrame!.firstFrame);
  expect(head.samples.length + tail.samples.length).toBe(whole.samples.length);
  expect(mix([head, tail], projectStart, projectEnd)).toEqual(full);

  const ownedStart = firstFrameAt(startUs) - firstFrameAt(projectStart);
  expect(full[0]![ownedStart - 1]).toBe(0);
  expect(Math.abs(full[0]![ownedStart]!)).toBeGreaterThan(0.01);
  expect(full[0]![ownedStart]).not.toBe(full[1]![ownedStart]);
  expect(full[0]![ownedStart + whole.samples.length]).toBe(0);

  const rootRange = { startUs: startUs + 23_027, endUs: startUs + 93_111 };
  const [markedHead, markedTail] = await Promise.all([
    prepare(left, { rootRange }),
    prepare(right, { rootRange }),
  ]);
  const marked = mix([markedHead, markedTail], rootRange.startUs, rootRange.endUs);
  const begin = firstFrameAt(rootRange.startUs) - firstFrameAt(projectStart);
  const end = firstFrameAt(rootRange.endUs) - firstFrameAt(projectStart);
  expect(marked).toEqual(full.map((channel) => channel.slice(begin, end)));
});

it.each([false, true])(
  'feeds marked nested stereo PCM through the folder worker exactly once (dense map %s)',
  async (dense) => {
    const wav = mockFolderOriginal(RATE);
    const assetSha = 'a'.repeat(64);
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: false,
        points: [
          { at: 0, speed: dense ? 1 : 2, easing: dense ? 'smooth' : 'linear' },
          { at: 1, speed: dense ? 3 : 2, easing: 'linear' },
        ],
      },
      { startUs: 0, endUs: 600_000, mediaDurationUs: 1_000_000, direction: 'forward' },
      300_000,
    );
    const sourceFrameRate = { num: 30, den: 1 };
    const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate, audioSampleRate: RATE });
    if (!compiled.ok) throw new Error(compiled.reason);
    if (dense) expect(compiled.remap.keyframes.length).toBeGreaterThan(30);

    const childClip: VideoClip = {
      ...fastClip('curve', 3_000, placement.durationUs, 0),
      sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: compiled.remap,
      speedCurve: {
        version: 1,
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
        pitchMode: 'follow-rate',
        assetId: 'original',
        kind: 'video',
        sha256: assetSha,
        bytes: wav.size,
        sourceFrameRate,
        audioSampleRate: RATE,
      },
    };
    const initial = createEmptyEditorProject({
      projectId: 'folder-audio',
      title: 'Folder Audio',
      now: '2026-12-15T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const child = withClips(emptySpikeProject({ durationUs: 500_000 }), 'track-0', [childClip])
      .compositions.root!;
    const root = withClips(emptySpikeProject({ durationUs: 2_000_000 }), 'track-0', [
      makeCompositionClip('compound', 1_000_000, 500_000, 'child'),
    ]);
    const timeline = {
      ...root,
      compositions: { ...root.compositions, child: { ...child, id: 'child' } },
    };
    const visual = {
      ...initial.visual,
      assets: {
        original: {
          id: 'original',
          kind: 'video' as const,
          displayName: 'Verified synthetic source',
          sha256: assetSha,
          bytes: wav.size,
          descriptor: { durationUs: 1_000_000, mimeType: 'audio/wav' },
        },
      },
    };
    const bundle = {
      ...initial,
      visual,
      timeline,
      lookInstances: emptyLookInstancesDocument('folder-audio'),
    };
    const clips = flattenRootTimelineVideoClips(timeline);
    expect(clips[0]?.compositionPath).toEqual(['compound', 'curve']);
    expect(clips[0]?.startUs).toBe(1_003_000);
    const output = { startUs: 1_022_116, endUs: 1_286_134 };
    const signal = new AbortController().signal;
    const load = vi.fn(async () => wav);
    const settings = { audio: { sampleRate: RATE } };
    const duration = output.endUs - output.startUs;
    const decode = vi.spyOn(decoder, 'openStrictExportAudioWindowSession');
    await expect(
      mixHeadlessAudio(bundle, clips, load, settings, duration, signal, REVISION, output),
    ).rejects.toThrow(/time-remapped audio.*not supported/);
    expect(load).not.toHaveBeenCalled();
    const mixed = await mixHeadlessAudio(
      bundle,
      clips,
      load,
      settings,
      duration,
      signal,
      REVISION,
      output,
      undefined,
      true,
    );
    expect(decode).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledExactlyOnceWith('original');
    const { firstFrame, endFrame } = absoluteAudioFrames(output.startUs, output.endUs, RATE);
    expect(mixed.map((channel) => channel.length)).toEqual([
      endFrame - firstFrame,
      endFrame - firstFrame,
    ]);

    const editor = await prepare(clips[0]!, { rootRange: output });
    expect(mixed).toEqual(mix([editor], output.startUs, output.endUs));
    const chunks: Buffer[] = [];
    await appendInterleavedPcm(
      mixed,
      async (chunk) => {
        chunks.push(Buffer.from(chunk));
      },
      endFrame - firstFrame,
    );
    const wire = Buffer.concat(chunks);
    expect(wire.byteLength).toBe((endFrame - firstFrame) * 8);
    for (let frame = 0; frame < endFrame - firstFrame; frame++) {
      if (!dense) {
        const sourceFrame = (firstFrame + frame - firstFrameAt(clips[0]!.startUs)) * 2;
        expect(wire.readFloatLE(frame * 8)).toBeCloseTo(pcm16At(0, sourceFrame) / 32768, 6);
      }
      expect(wire.readFloatLE(frame * 8)).toBe(mixed[0]![frame]);
      expect(wire.readFloatLE(frame * 8 + 4)).toBe(mixed[1]![frame]);
    }
  },
);
