import { expect, it } from 'vitest';
import { makeVideoClip } from '@joy-media/test-fixtures';
import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import { rational, type Clip, type SpikeProject } from '@joy-media/project-schema';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import { createExportOccurrenceAudioBindings } from './export-occurrence-audio.js';

it('routes authored track occurrences through post-sum track and master controls', () => {
  const media = (id: string) => ({
    kind: 'video' as const,
    id,
    assetId: id,
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
  });
  const track = (id: string, clips: ReturnType<typeof media>[]) => ({
    id,
    kind: 'video' as const,
    order: 0,
    enabled: true,
    clips,
  });
  const project: SpikeProject = {
    schemaVersion: 0,
    id: 'p',
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 100,
        height: 100,
        frameRate: rational(30, 1),
        durationUs: 1_000_000,
        tracks: [track('a', [media('positive'), media('negative')]), track('b', [media('other')])],
      },
    },
  };
  const clips = flattenRootTimelineVideoClips(project);
  expect(Object.fromEntries(clips.map((clip) => [clip.id, clip.sourceTrack]))).toEqual({
    positive: { compositionId: 'root', trackId: 'a' },
    negative: { compositionId: 'root', trackId: 'a' },
    other: { compositionId: 'root', trackId: 'b' },
  });
  const bus = (id: string, gain: number, trackId?: string) => ({
    id,
    name: id,
    gain,
    pan: 0,
    mute: false,
    solo: false,
    inputs: [],
    ...(trackId === undefined ? {} : { track: { compositionId: 'root', trackId } }),
  });
  const state = {
    clips: {},
    effects: [],
    buses: [bus('master', 0.5), bus('track-a', 1, 'a'), bus('track-b', 0.5, 'b')],
  };
  const binding = createExportOccurrenceAudioBindings(clips, 'rev', state);
  expect(binding.buses.map((b) => b.inputs.length)).toEqual([0, 2, 1]);
  for (const channels of [1, 2] as const) {
    const specs = clips.map((clip) => {
      const key = binding.key(clip);
      const value = clip.id === 'positive' ? 0.6 : clip.id === 'negative' ? -0.6 : 0.6;
      const samples = new Float32Array(4).fill(value);
      return {
        clipId: key,
        startUs: 0,
        samples,
        ...(channels === 2 ? { channelData: [samples, samples] } : {}),
        config: binding.get(key).config,
        effects: [],
      };
    });
    const result = renderOfflineAudio(specs, binding.buses, {
      sampleRate: 4,
      channels,
      startUs: 0,
      endUs: 1_000_000,
    });
    for (const channel of result.channelData)
      for (const sample of channel) expect(sample).toBeCloseTo(0.15);
    const muted = renderOfflineAudio(
      specs,
      binding.buses.map((b) => (b.id === 'track-b' ? { ...b, mute: true } : b)),
      { sampleRate: 4, channels, startUs: 0, endUs: 1_000_000 },
    );
    for (const channel of muted.channelData)
      for (const sample of channel) expect(sample).toBeCloseTo(0);
  }
  expect(() =>
    createExportOccurrenceAudioBindings(clips, 'rev', {
      ...state,
      buses: [...state.buses, { ...bus('legacy', 1), inputs: ['positive'] }],
    }),
  ).toThrow(/ambiguous/i);
});

it('binds a nested leaf to its authored composition and track on repeated occurrences', () => {
  const rate = rational(30, 1);
  const childClip = {
    kind: 'video' as const,
    id: 'leaf',
    assetId: 'media',
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
  };
  const lane = (id: string, clips: Clip[]) => ({
    id,
    kind: 'video' as const,
    order: 0,
    enabled: true,
    clips,
  });
  const compound = (id: string, startUs: number) => ({
    kind: 'composition' as const,
    id,
    compositionId: 'child',
    childOffsetUs: 0,
    startUs,
    durationUs: 1_000_000,
  });
  const project: SpikeProject = {
    schemaVersion: 0,
    id: 'p',
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 100,
        height: 100,
        frameRate: rate,
        durationUs: 2_000_000,
        tracks: [lane('root-track', [compound('one', 0), compound('two', 1_000_000)])],
      },
      child: {
        id: 'child',
        name: 'Child',
        width: 100,
        height: 100,
        frameRate: rate,
        durationUs: 1_000_000,
        tracks: [lane('child-track', [childClip])],
      },
    },
  };
  const clips = flattenRootTimelineVideoClips(project);
  expect(clips).toHaveLength(2);
  expect(
    clips.every(
      (clip) =>
        clip.sourceTrack?.compositionId === 'child' && clip.sourceTrack.trackId === 'child-track',
    ),
  ).toBe(true);
  const config = { gain: 1, pan: 0, mute: false, solo: false, inputs: [] };
  const binding = createExportOccurrenceAudioBindings(clips, 'rev', {
    clips: {},
    effects: [],
    buses: [
      { ...config, id: 'master', name: 'Master' },
      {
        ...config,
        id: 'child-bus',
        name: 'Child',
        track: { compositionId: 'child', trackId: 'child-track' },
      },
    ],
  });
  expect(binding.buses[1]!.inputs).toEqual(clips.map(binding.key));
});

it('lets bound tracks override implicit master membership and preserves valid empty solo', () => {
  const clip = {
    ...makeVideoClip('leaf', 0, 4),
    compositionPath: ['leaf'],
    sourceTrack: { compositionId: '__proto__', trackId: 'active' },
  };
  const base = (id: string) => ({
    id,
    name: id,
    gain: 1,
    pan: 0,
    mute: false,
    solo: false,
    inputs: [] as string[],
  });
  const state = {
    clips: {},
    effects: [],
    buses: [
      { ...base('master'), inputs: ['leaf'] },
      { ...base('bound'), track: { compositionId: '__proto__', trackId: 'active' } },
      { ...base('empty'), solo: true, track: { compositionId: '__proto__', trackId: 'empty' } },
      { ...base('deleted'), solo: true, track: { compositionId: '__proto__', trackId: 'deleted' } },
    ],
  };
  const compositions = Object.create(null) as Record<string, any>;
  compositions.__proto__ = {
    tracks: [
      { id: 'active', clips: [] },
      { id: 'empty', clips: [] },
    ],
  };
  const binding = createExportOccurrenceAudioBindings([clip], 'rev', state, { compositions });
  expect(binding.buses.map((item) => item.id)).toEqual(['master', 'bound', 'empty']);
  expect(binding.buses[0]!.inputs).toEqual([]);
  expect(binding.buses[1]!.inputs).toEqual([binding.key(clip)]);
  expect(binding.buses[2]!.solo).toBe(true);
  const samples = new Float32Array([1]);
  const output = renderOfflineAudio(
    [
      {
        clipId: binding.key(clip),
        samples,
        startUs: 0,
        config: binding.get(binding.key(clip)).config,
        effects: [],
      },
    ],
    binding.buses,
    { sampleRate: 1, channels: 1, startUs: 0, endUs: 1_000_000 },
  );
  expect(output.samples[0]).toBe(0);
  expect(() =>
    createExportOccurrenceAudioBindings(
      [clip],
      'rev',
      { ...state, buses: [{ ...state.buses[0]!, inputs: [binding.key(clip)] }, state.buses[1]!] },
      { compositions },
    ),
  ).toThrow(/ambiguous/i);
});
