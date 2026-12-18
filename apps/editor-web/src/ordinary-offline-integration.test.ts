import { expect, it } from 'vitest';
import { DEFAULT_CLIP_CONFIG } from '@joy-media/audio-core';
import { renderOfflineAudio, type AudioClipRenderSpec } from '@joy-media/audio-core/offline';
import {
  ordinaryAudioOutputFrames,
  prepareExportAudioChannels,
  type ExportAudioClipTiming,
  type RemappedAudioSelection,
} from './export-audio.js';
import { decodeExportAudioWindow } from './export-audio-window.js';

const RATE = 48_000;
const pcm = (frame: number) => frame - 12_000;

function rampWav(): Blob {
  const frames = RATE;
  const bytes = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(bytes);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames * 4, true);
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
  view.setUint32(40, frames * 4, true);
  for (let i = 0; i < frames; i++) {
    view.setInt16(44 + i * 4, pcm(i), true);
    view.setInt16(46 + i * 4, -pcm(i), true);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

async function prepare(
  id: string,
  clip: ExportAudioClipTiming,
  selection: RemappedAudioSelection,
): Promise<AudioClipRenderSpec | undefined> {
  const { firstFrame, endFrame } = ordinaryAudioOutputFrames(clip, RATE, selection);
  if (firstFrame === endFrame) return undefined;
  const decoded = await decodeExportAudioWindow({
    blob: rampWav(),
    clip,
    selection,
    outputSampleRate: RATE,
    label: id,
    signal: new AbortController().signal,
  });
  if (!decoded) throw new Error('Expected WAV audio');
  const channels = prepareExportAudioChannels(
    decoded.channels,
    decoded.sampleRate,
    RATE,
    clip,
    decoded.firstSample,
    selection,
  );
  expect(channels[0]).toHaveLength(endFrame - firstFrame);
  return {
    clipId: id,
    samples: channels[0]!,
    channelData: channels,
    startUs: selection.occurrence!.rootStartUs,
    rootFrame: { firstFrame, sampleRate: RATE },
    config: DEFAULT_CLIP_CONFIG,
    effects: [],
  };
}

function mix(clips: AudioClipRenderSpec[], startUs: number, endUs: number) {
  return renderOfflineAudio(clips, [], {
    sampleRate: RATE,
    channels: 2,
    startUs,
    endUs,
    outputInterval: 'absolute-frame',
  }).channelData;
}

function occurrence(rootStartUs: number, durationUs: number, clipOffsetUs = 0) {
  return { occurrence: { rootStartUs, durationUs, clipOffsetUs } };
}

it('mixes ordinary decoded PCM identically across a 501 us split and marked range', async () => {
  const start = 1_000_000;
  const duration = 10_000;
  const cut = 501;
  const sourceInUs = 100_000;
  const whole = (await prepare(
    'whole',
    { sourceInUs, durationUs: duration },
    occurrence(start, duration),
  ))!;
  const left = (await prepare('left', { sourceInUs, durationUs: cut }, occurrence(start, cut)))!;
  const right = (await prepare(
    'right',
    { sourceInUs: sourceInUs + cut, durationUs: duration - cut },
    occurrence(start + cut, duration - cut),
  ))!;
  const expected = mix([whole], start, start + duration);
  const split = mix([left, right], start, start + duration);
  for (let ch = 0; ch < 2; ch++) {
    expect(split[ch]).toHaveLength(expected[ch]!.length);
    expect(split[ch]!.findIndex((v, i) => Math.abs(v - expected[ch]![i]!) > 1e-7)).toBe(-1);
  }
  const range = { startUs: start + 501, endUs: start + 7_027 };
  const marked = (await prepare(
    'marked',
    { sourceInUs, durationUs: duration },
    { ...occurrence(start, duration), rootRange: range },
  ))!;
  const part = mix([marked], range.startUs, range.endUs);
  const first = Math.ceil((501 * RATE) / 1_000_000);
  for (let ch = 0; ch < 2; ch++) {
    const reference = expected[ch]!.slice(first, Math.ceil((7_027 * RATE) / 1_000_000));
    expect(part[ch]).toEqual(reference);
  }
});

it('preserves nested clip offset on the root sample grid and skips an empty span', async () => {
  const rootStartUs = 1_000_031;
  const durationUs = 5_000;
  const clip = { sourceInUs: 100_000, durationUs: 10_000 };
  const selection = occurrence(rootStartUs, durationUs, 2_000);
  const prepared = (await prepare('nested', clip, selection))!;
  const result = mix([prepared], rootStartUs, rootStartUs + durationUs);
  const firstFrame = Math.ceil((rootStartUs * RATE) / 1_000_000);
  const firstSource =
    (clip.sourceInUs / 1_000_000 +
      2_000 / 1_000_000 +
      firstFrame / RATE -
      rootStartUs / 1_000_000) *
    RATE;
  for (let i = 0; i < result[0]!.length; i++) {
    expect(result[0]![i]).toBeCloseTo((firstSource + i - 12_000) / 32768, 6);
  }
  const empty = await prepare('empty', clip, {
    ...selection,
    rootRange: { startUs: rootStartUs + 1, endUs: rootStartUs + 2 },
  });
  expect(empty).toBeUndefined();
});
