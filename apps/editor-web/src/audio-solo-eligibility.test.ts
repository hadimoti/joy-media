import { describe, expect, it } from 'vitest';
import { renderOfflineAudio } from '@joy-media/audio-core';
import {
  audioConfigForOccurrence,
  clipAudioAudibleBySolo,
  createExportOccurrenceAudioConfigs,
  hasEligibleAudioClipSolo,
  hasEligibleClipSolo,
} from './audio-solo-eligibility.js';

describe('audio clip Solo eligibility', () => {
  it('renders clip mute automation while retaining occurrence-specific track mute', () => {
    const configs = createExportOccurrenceAudioConfigs();
    const authored = { gain: 1, pan: -1, mute: true, solo: false };
    const audibleTrack = configs.forOccurrence({ id: 'voice' }, authored);
    const mutedTrack = configs.forOccurrence({ id: 'voice', isTrackMuted: true }, authored);
    const render = (fallback: typeof authored) =>
      renderOfflineAudio(
        [
          {
            clipId: 'voice',
            samples: new Float32Array(4).fill(1),
            startUs: 0,
            config: fallback,
            effects: [],
          },
        ],
        [],
        {
          sampleRate: 1_000_000,
          channels: 2,
          startUs: 0,
          endUs: 4,
          automation: {
            blockSize: 2,
            clipAt: (_id, timeUs, original) =>
              configs.applyAutomation(original, { ...original, mute: timeUs < 2 }),
          },
        },
      );
    expect([...render(audibleTrack).channelData[0]!]).toEqual([0, 0, 1, 1]);
    expect([...render(mutedTrack).channelData[0]!]).toEqual([0, 0, 0, 0]);
  });

  it('ignores a soloed clip when every occurrence is track-muted', () => {
    expect(
      hasEligibleClipSolo([{ id: 'voice', isTrackMuted: true }], {
        voice: { solo: true },
      }),
    ).toBe(false);
  });

  it('keeps a reused clip Solo eligible when one occurrence remains audible', () => {
    expect(
      hasEligibleClipSolo([{ id: 'voice', isTrackMuted: true }, { id: 'voice' }], {
        voice: { solo: true },
      }),
    ).toBe(true);
  });

  it('retains track mute while removing only its occurrence from Solo selection', () => {
    expect(
      audioConfigForOccurrence(
        { id: 'voice', isTrackMuted: true },
        { gain: 0.5, pan: -0.2, mute: false, solo: true },
      ),
    ).toEqual({ gain: 0.5, pan: -0.2, mute: true, solo: false });
  });

  it('preserves clip-only Solo and clip mute on an audible occurrence', () => {
    const config = { gain: 0.5, pan: 0.2, mute: true, solo: true };
    expect(audioConfigForOccurrence({ id: 'voice' }, config)).toBe(config);
    expect(hasEligibleClipSolo([{ id: 'voice' }], { voice: config })).toBe(true);
  });

  it('does not let an unsupported clip enter Solo selection', () => {
    expect(
      hasEligibleClipSolo([{ id: 'voice', playbackRate: 0 }], {
        voice: { solo: true },
      }),
    ).toBe(false);
  });

  it('lets embedded video audio enter the same clip-Solo group as detached audio', () => {
    expect(
      hasEligibleAudioClipSolo(
        [{ id: 'embedded-video', assetId: 'camera.mp4' }],
        { 'camera.mp4': { kind: 'video' } },
        { 'embedded-video': { solo: true } },
      ),
    ).toBe(true);
  });

  it('requires an audio source or replacement before an unconfigured clip joins the Solo group', () => {
    expect(
      hasEligibleAudioClipSolo(
        [{ id: 'still', assetId: 'poster.png' }],
        { 'poster.png': { kind: 'image' } },
        {},
      ),
    ).toBe(false);
    expect(clipAudioAudibleBySolo(true, undefined)).toBe(false);
  });

  it('includes an image clip when it has a configured audio replacement', () => {
    expect(
      hasEligibleAudioClipSolo(
        [{ id: 'still', assetId: 'poster.png' }],
        { 'poster.png': { kind: 'image' } },
        { still: { solo: true, sourceAssetId: 'voice.wav' } },
      ),
    ).toBe(true);
  });

  it.each(['video', 'audio', 'override'] as const)(
    'ignores a remapped %s occurrence without hiding an ordinary solo',
    (kind) => {
      const remap = {
        version: 2 as const,
        direction: 'forward' as const,
        keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' as const }],
      };
      const remapped = { id: 'remapped', assetId: 'source', timeRemap: remap };
      const assets = {
        source: { kind: kind === 'override' ? 'image' : kind },
        ordinary: { kind: 'audio' },
      };
      const configs = {
        remapped: { solo: true, ...(kind === 'override' ? { sourceAssetId: 'voice' } : {}) },
        normal: { solo: true },
      };
      expect(hasEligibleAudioClipSolo([remapped], assets, configs)).toBe(false);
      expect(
        hasEligibleAudioClipSolo(
          [remapped, { id: 'normal', assetId: 'ordinary' }],
          assets,
          configs,
        ),
      ).toBe(true);
    },
  );

  it('preserves offline Solo on a source that interactive preview does not support', () => {
    const config = { gain: 1, pan: 0, mute: false, solo: true };
    expect(audioConfigForOccurrence({ id: 'frozen', playbackRate: 0 }, config)).toBe(config);
  });
});
