import { describe, expect, it } from 'vitest';
import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import type { AudioState } from '@joy-media/commands';
import { makeVideoClip } from '@joy-media/test-fixtures';
import { createExportOccurrenceAudioBindings } from './export-occurrence-audio.js';
import { exportOccurrenceKey } from './export-occurrences.js';
import { selectExportAudioClips } from './export-audio.js';

const revision = 'saved-a';
const config = { gain: 1, pan: 0, mute: false, solo: false };
const first = { ...makeVideoClip('leaf', 0, 4), compositionPath: ['outer-a', 'inner', 'leaf'] };
const second = { ...makeVideoClip('leaf', 4, 4), compositionPath: ['outer-b', 'inner', 'leaf'] };
const firstKey = exportOccurrenceKey(first.compositionPath, revision);
const secondKey = exportOccurrenceKey(second.compositionPath, revision);
const bus = (id: string, gain: number, inputs: readonly string[]) => ({
  id,
  name: id,
  gain,
  pan: 0,
  mute: false,
  solo: false,
  inputs,
});

function mix(
  clips: readonly (typeof first)[],
  state: AudioState,
  evaluate: (key: string, timeUs: number) => typeof config = () => config,
) {
  const bindings = createExportOccurrenceAudioBindings(clips, revision, state);
  const pcm = new Float32Array(4).fill(1);
  const result = renderOfflineAudio(
    clips.map((clip) => {
      const key = bindings.key(clip);
      return {
        clipId: key,
        samples: pcm,
        channelData: [pcm, pcm],
        startUs: clip.startUs,
        config: bindings.get(key).config,
        effects: bindings.get(key).effects.map((effect) => effect.effect),
      };
    }),
    bindings.buses,
    {
      sampleRate: 1_000_000,
      channels: 2,
      startUs: 0,
      endUs: 8,
      automation: {
        blockSize: 2,
        clipAt: (key, time) => bindings.applyAutomation(key, evaluate(key, time)),
      },
    },
  );
  return { bindings, left: [...result.channelData[0]!] };
}

describe('revision-scoped export audio occurrences', () => {
  it('keeps reused leaves at their own placements and bus gains', () => {
    const state: AudioState = {
      clips: { leaf: config },
      effects: [],
      buses: [bus('track-a', 0.25, [firstKey]), bus('track-b', 0.75, [secondKey])],
    };
    const { bindings, left } = mix([first, second], state);
    expect(bindings.buses.map((item) => item.inputs)).toEqual([[firstKey], [secondKey]]);
    expect(left).toEqual([0.25, 0.25, 0.25, 0.25, 0.75, 0.75, 0.75, 0.75]);
  });

  it('does not leak a different legacy track gain into reused leaves', () => {
    const other = { ...makeVideoClip('other', 0, 4), compositionPath: ['other'] };
    const state: AudioState = {
      clips: { leaf: config, other: config },
      effects: [],
      buses: [bus('leaf-track', 0.25, ['leaf']), bus('other-track', 0.5, ['other'])],
    };
    const { left } = mix([first, second, other], state);
    expect(left).toEqual([0.75, 0.75, 0.75, 0.75, 0.25, 0.25, 0.25, 0.25]);
  });

  it('keeps inherited mute and solo eligibility through per-occurrence automation', () => {
    const muted = { ...first, isTrackMuted: true as const };
    const state: AudioState = {
      clips: { leaf: { ...config, solo: true } },
      effects: [],
      buses: [],
    };
    const { bindings, left } = mix([muted, second], state, (key, time) => ({
      ...config,
      solo: true,
      mute: key === secondKey && time < 6,
    }));
    expect(bindings.get(firstKey).config).toMatchObject({ mute: true, solo: false });
    expect(bindings.get(secondKey).config.solo).toBe(true);
    expect(left).toEqual([0, 0, 0, 0, 0, 0, 1, 1]);
    const withoutSolo: AudioState = { ...state, clips: { leaf: config } };
    expect(mix([muted, second], withoutSolo, () => ({ ...config, mute: false })).left).toEqual([
      0, 0, 0, 0, 1, 1, 1, 1,
    ]);
  });

  it('preserves legacy routing and replacement selection while rejecting stale or duplicate bindings', () => {
    const state: AudioState = {
      clips: { leaf: { ...config, sourceAssetId: 'replacement' } },
      effects: [],
      buses: [bus('legacy', 0.5, ['leaf'])],
    };
    const bindings = createExportOccurrenceAudioBindings([first, second], revision, state);
    expect(bindings.buses[0]!.inputs).toEqual([firstKey, secondKey]);
    expect(
      selectExportAudioClips(
        [first, second],
        {},
        {},
        {
          configForClip: (clip) => bindings.get(bindings.key(clip)).config,
        },
      ),
    ).toEqual([first, second]);
    expect(bindings.get(firstKey).config.sourceAssetId).toBe('replacement');
    expect(() => bindings.get(exportOccurrenceKey(first.compositionPath, 'saved-b'))).toThrow(
      /revision/i,
    );
    expect(() =>
      bindings.applyAutomation(exportOccurrenceKey(first.compositionPath, 'saved-b'), config),
    ).toThrow(/revision/i);
    expect(() => createExportOccurrenceAudioBindings([first, first], revision, state)).toThrow(
      /ambiguous/i,
    );
  });
});
