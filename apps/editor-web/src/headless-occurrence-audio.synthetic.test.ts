import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import type * as OfflineAudio from '@joy-media/audio-core/offline';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { exportOccurrenceKey } from './export-occurrences.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import {
  headlessOutputRate,
  mixHeadlessAudio,
  planHeadlessFrames,
  renderHeadlessMp4,
} from './headless-mp4-render.js';

vi.mock('@joy-media/audio-core/offline', async (importOriginal) => {
  const actual = await importOriginal<typeof OfflineAudio>();
  return { ...actual, renderOfflineAudio: vi.fn(actual.renderOfflineAudio) };
});
vi.mock('./export-audio-window.js', () => ({
  decodeExportAudioWindow: vi.fn(async () => ({
    channels: [new Float32Array(4).fill(1), new Float32Array(4).fill(1)],
    sampleRate: 1_000_000,
    firstSample: 0,
  })),
}));

const revision = 'synthetic-revision';
const paths = [
  ['outer-a', 'inner', 'leaf'],
  ['outer-b', 'inner', 'leaf'],
] as const;
const keys = paths.map((path) => exportOccurrenceKey(path, revision));
const clipConfig = { gain: 1, pan: 0, mute: false, solo: false, sourceAssetId: 'replacement' };
const settings = {
  width: 640,
  height: 360,
  frameRate: 30,
  videoBitrate: 2_000_000,
  audio: { codec: 'aac' as const, sampleRate: 1_000_000, channels: 2, bitrate: 128_000 },
};

function fixture() {
  const base = emptySpikeProject({ durationUs: 8 });
  const child = withClips(
    {
      ...base,
      rootCompositionId: 'child',
      compositions: {
        child: { ...base.compositions.root!, id: 'child', durationUs: 4 },
      },
    },
    'track-0',
    [makeVideoClip('leaf', 0, 4, { assetId: 'original', sourceInUs: 0 })],
  ).compositions.child!;
  const middle = withClips(
    {
      ...base,
      rootCompositionId: 'middle',
      compositions: {
        middle: { ...base.compositions.root!, id: 'middle', durationUs: 4 },
      },
    },
    'track-0',
    [makeCompositionClip('inner', 0, 4, 'child')],
  ).compositions.middle!;
  const root = withClips(base, 'track-0', [
    makeCompositionClip('outer-a', 0, 4, 'middle'),
    makeCompositionClip('outer-b', 4, 4, 'middle'),
  ]);
  const timeline = { ...root, compositions: { ...root.compositions, middle, child } };
  const initial = createEmptyEditorProject({
    projectId: 'synthetic',
    title: 'Synthetic',
    now: '2026-12-04T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  const visual = {
    ...initial.visual,
    assets: {
      replacement: { id: 'replacement', kind: 'audio' as const, displayName: 'Synthetic' },
    },
    audio: {
      clips: { leaf: clipConfig },
      effects: [],
      buses: [
        { id: 'a', name: 'A', gain: 0.25, pan: 0, mute: false, solo: false, inputs: [keys[0]!] },
        { id: 'b', name: 'B', gain: 0.75, pan: 0, mute: false, solo: false, inputs: [keys[1]!] },
      ],
    },
  };
  return { ...initial, timeline, visual, lookInstances: emptyLookInstancesDocument('synthetic') };
}

describe('headless audio occurrence boundary', () => {
  beforeEach(() => {
    vi.mocked(renderOfflineAudio).mockClear();
  });

  it('plans custom fractional frame windows on the saved root grid while fixed presets keep 30 fps', () => {
    const rate = headlessOutputRate('custom', 30, { num: 30000, den: 1001 });
    expect(rate).toEqual({ num: 30000, den: 1001 });
    expect(headlessOutputRate('reels-1080', 30, rate)).toEqual({ num: 30, den: 1 });
    const plan = planHeadlessFrames(2_000_000, rate, { startSeconds: 0.2, endSeconds: 0.4 });
    expect(plan).toMatchObject({
      firstFrame: 6,
      frameCount: 6,
      sourceRange: { startUs: 200200, endUs: 400400 },
      durationUs: 200200,
    });
    expect(
      planHeadlessFrames(
        1_000_000,
        { num: 30, den: 1 },
        { startSeconds: 1 / 30, endSeconds: 2 / 30 },
        true,
      ),
    ).toMatchObject({
      sourceRange: { startUs: 33333, endUs: 66667 },
      durationUs: 33334,
    });
    expect(planHeadlessFrames(1_000_000, rate).frameCount).toBe(30);
    expect(() =>
      planHeadlessFrames(1_000_000, rate, { startSeconds: 0.2, endSeconds: 0.201 }),
    ).toThrow(/no complete/);
  });

  it('prepares nested repeated leaves separately and routes their PCM by full path', async () => {
    const bundle = fixture();
    const clips = flattenRootTimelineVideoClips(bundle.timeline);
    expect(clips.map((clip) => clip.compositionPath)).toEqual(paths);
    const load = vi.fn(async (_id: string) => new Blob(['synthetic']));
    const channels = await mixHeadlessAudio(
      bundle,
      clips,
      load,
      settings,
      8,
      new AbortController().signal,
      revision,
    );
    expect(load.mock.calls.map(([id]) => id)).toEqual(['replacement', 'replacement']);
    expect([...channels[0]!]).toEqual([0.25, 0.25, 0.25, 0.25, 0.75, 0.75, 0.75, 0.75]);
    const [inputs, buses, options] = vi.mocked(renderOfflineAudio).mock.calls[0]!;
    expect(inputs.map((input) => input.clipId)).toEqual(keys);
    expect(buses.map((bus) => bus.inputs)).toEqual([[keys[0]], [keys[1]]]);
    expect(options.automation!.clipAt!(keys[0]!, 0, clipConfig)).toMatchObject(clipConfig);
    expect(() =>
      options.automation!.clipAt!(exportOccurrenceKey(paths[0], 'old-revision'), 0, clipConfig),
    ).toThrow(/revision/i);
    expect(() => options.automation!.clipAt!('leaf', 0, clipConfig)).toThrow(/revision/i);
  });

  it('preserves legacy routing for an ordinary clip and rejects duplicate bindings before loading', async () => {
    const bundle = fixture();
    const clip = flattenRootTimelineVideoClips(bundle.timeline)[0]!;
    const ordinary = {
      ...bundle,
      visual: {
        ...bundle.visual,
        audio: {
          ...bundle.visual.audio,
          buses: [{ ...bundle.visual.audio.buses[0]!, inputs: ['leaf'] }],
        },
      },
    };
    const load = vi.fn(async (_id: string) => new Blob(['synthetic']));
    const channels = await mixHeadlessAudio(
      ordinary,
      [clip],
      load,
      settings,
      8,
      new AbortController().signal,
      undefined,
    );
    expect([...channels[0]!]).toEqual([0.25, 0.25, 0.25, 0.25, 0, 0, 0, 0]);
    expect(vi.mocked(renderOfflineAudio).mock.calls[0]![1][0]!.inputs).toEqual([
      exportOccurrenceKey(paths[0], undefined),
    ]);
    load.mockClear();
    await expect(
      mixHeadlessAudio(
        ordinary,
        [clip, clip],
        load,
        settings,
        8,
        new AbortController().signal,
        revision,
      ),
    ).rejects.toThrow(/ambiguous/i);
    expect(load).not.toHaveBeenCalled();
  });

  it('mixes only audio clips intersecting the half-open source range', async () => {
    const bundle = fixture();
    const clips = flattenRootTimelineVideoClips(bundle.timeline);
    const load = vi.fn(async (_id: string) => new Blob(['synthetic']));
    const channels = await mixHeadlessAudio(
      bundle,
      clips,
      load,
      settings,
      4,
      new AbortController().signal,
      revision,
      { startUs: 4, endUs: 8 },
    );

    expect(load).toHaveBeenCalledTimes(1);
    expect([...channels[0]!]).toEqual([0.75, 0.75, 0.75, 0.75]);
    const [inputs, , options] = vi.mocked(renderOfflineAudio).mock.calls[0]!;
    expect(inputs.map((input) => input.clipId)).toEqual([keys[1]]);
    expect(options).toMatchObject({ startUs: 4, endUs: 8 });

    load.mockClear();
    vi.mocked(renderOfflineAudio).mockClear();
    const overlap = await mixHeadlessAudio(
      bundle,
      clips,
      load,
      settings,
      4,
      new AbortController().signal,
      revision,
      { startUs: 2, endUs: 6 },
    );
    expect(load).toHaveBeenCalledTimes(2);
    expect([...overlap[0]!]).toEqual([0.25, 0.25, 0.75, 0.75]);
    const [overlapInputs, , overlapOptions] = vi.mocked(renderOfflineAudio).mock.calls[0]!;
    expect(overlapInputs.map((input) => input.clipId)).toEqual(keys);
    expect(overlapOptions).toMatchObject({ startUs: 2, endUs: 6 });
  });

  it('applies saved master effects on normal exports and warms their marked slice', async () => {
    const original = fixture();
    const audio = {
      ...original.visual.audio,
      buses: [
        { ...original.visual.audio.buses[0]!, gain: 1 },
        { ...original.visual.audio.buses[1]!, gain: 0.1 },
        { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
      ],
    };
    const dry = { ...original, visual: { ...original.visual, audio } };
    const fx = {
      id: 'master-limiter',
      targetId: 'master',
      effect: { kind: 'limiter' as const, ceiling: -12, releaseUs: 100_000 },
    };
    const wet = { ...dry, visual: { ...dry.visual, audio: { ...audio, effects: [fx] } } };
    const clips = flattenRootTimelineVideoClips(wet.timeline);
    const load = vi.fn(async () => new Blob(['synthetic']));
    const signal = new AbortController().signal;
    const plain = await mixHeadlessAudio(dry, clips, load, settings, 8, signal, revision);
    const full = await mixHeadlessAudio(wet, clips, load, settings, 8, signal, revision);
    load.mockClear();
    const marked = await mixHeadlessAudio(wet, clips, load, settings, 4, signal, revision, {
      startUs: 4,
      endUs: 8,
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(marked).toEqual(full.map((channel) => channel.slice(4, 8)));
    expect(marked[0]![0]).toBeLessThan(plain[0]![4]!);
  });

  it('warms the marked-range master limiter from a completed prefix clip', async () => {
    const original = fixture();
    const lowThenHigh = {
      ...original,
      visual: {
        ...original.visual,
        audio: {
          ...original.visual.audio,
          buses: [
            { ...original.visual.audio.buses[0]!, gain: 1 },
            { ...original.visual.audio.buses[1]!, gain: 0.1 },
            {
              id: 'master',
              name: 'Master',
              gain: 1,
              pan: 0,
              mute: false,
              solo: false,
              inputs: [],
              masterLimiter: { enabled: true, ceiling: -12, releaseUs: 100_000 },
            },
          ],
        },
      },
    };
    const clips = flattenRootTimelineVideoClips(lowThenHigh.timeline);
    const load = vi.fn(async (_id: string) => new Blob(['synthetic']));
    const signal = new AbortController().signal;
    const full = await mixHeadlessAudio(lowThenHigh, clips, load, settings, 8, signal, revision);
    load.mockClear();
    const marked = await mixHeadlessAudio(lowThenHigh, clips, load, settings, 4, signal, revision, {
      startUs: 4,
      endUs: 8,
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(marked).toEqual(full.map((channel) => channel.slice(4, 8)));
    expect(marked[0]![0]).toBeLessThan(0.03);
  });

  it('keeps the headless repeated-ID refusal ahead of source loading', async () => {
    const loadAsset = vi.fn(async () => new Blob(['synthetic']));
    await expect(
      renderHeadlessMp4({
        bundle: fixture(),
        preset: 'custom',
        loadAsset,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/ambiguous.*leaf/i);
    expect(loadAsset).not.toHaveBeenCalled();
    expect(renderOfflineAudio).not.toHaveBeenCalled();
  });
});
