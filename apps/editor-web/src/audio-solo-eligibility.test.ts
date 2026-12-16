import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import { renderOfflineAudio } from '@joy-media/audio-core';
import {
  audioConfigForOccurrence,
  clipAudioAudibleBySolo,
  createExportOccurrenceAudioConfigs,
  evaluateUnifiedAudioEligibility,
  hasEligibleAudioClipSolo,
  hasEligibleClipSolo,
  isAuthoredVideoCurveAudioCandidate,
  isSupportedAudioClip,
} from './audio-solo-eligibility.js';

function authoredVideoCurve() {
  const asset = {
    id: 'camera',
    kind: 'video',
    displayName: 'Camera',
    sha256: 'a'.repeat(64),
    bytes: 42,
    descriptor: { durationUs: 1_000_000, mimeType: 'video/mp4' },
  } satisfies AssetRecordV1;
  const sourceFrameRate = { num: 30, den: 1 };
  const audioSampleRate = 8_000;
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'hold' },
        { at: 1, speed: 1, easing: 'hold' },
      ],
    },
    { startUs: 0, endUs: 1_000_000, mediaDurationUs: 1_000_000, direction: 'forward' },
    1_000_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate, audioSampleRate });
  if (!compiled.ok) throw new Error(compiled.reason);
  const clip = {
    id: 'curve',
    assetId: asset.id,
    compositionPath: ['curve'],
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      assetId: asset.id,
      kind: 'video',
      pitchMode: 'follow-rate',
      sha256: asset.sha256,
      bytes: asset.bytes,
      placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      sourceFrameRate,
      audioSampleRate,
    },
  } as const;
  return { clip, asset };
}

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

  it('requires an admitted delivery route before root curve Solo can suppress ordinary audio', () => {
    const { clip, asset } = authoredVideoCurve();
    const configs = { curve: { solo: true, mute: false } };
    expect(isAuthoredVideoCurveAudioCandidate(clip, asset, configs.curve)).toBe(true);
    expect(isSupportedAudioClip(clip)).toBe(false);
    expect(hasEligibleAudioClipSolo([clip], { camera: asset }, configs)).toBe(false);
    expect(hasEligibleAudioClipSolo([clip], { camera: asset }, configs, () => false)).toBe(false);
    expect(hasEligibleAudioClipSolo([clip], { camera: asset }, configs, () => true)).toBe(true);
  });

  it('excludes muted, hidden, replaced, nested, silent and stale-identity curves from Solo', () => {
    const { clip, asset } = authoredVideoCurve();
    const config = { solo: true };
    const { audioSampleRate: _audioSampleRate, ...silentSpeed } = clip.speedCurve;
    const cases = [
      { clip, asset, config: { ...config, mute: true } },
      { clip: { ...clip, isTrackMuted: true as const }, asset, config },
      { clip: { ...clip, isTrackHidden: true as const }, asset, config },
      { clip, asset, config: { ...config, sourceAssetId: 'replacement' } },
      { clip: { ...clip, compositionPath: ['compound', clip.id] }, asset, config },
      { clip: { ...clip, speedCurve: silentSpeed }, asset, config },
      { clip, asset: { ...asset, sha256: 'b'.repeat(64) }, config },
      { clip, asset: { ...asset, bytes: 99 }, config },
      {
        clip,
        asset: { ...asset, descriptor: { ...asset.descriptor, durationUs: 500_000 } },
        config,
      },
    ];
    for (const candidate of cases) {
      expect(
        isAuthoredVideoCurveAudioCandidate(candidate.clip, candidate.asset, candidate.config),
      ).toBe(false);
      expect(
        hasEligibleAudioClipSolo(
          [candidate.clip],
          { camera: candidate.asset },
          { curve: candidate.config },
          () => true,
        ),
      ).toBe(false);
    }
    const lane = { id: 'lane', assetId: 'wav' };
    const assets = { camera: asset, wav: { kind: 'audio' } };
    expect(
      hasEligibleAudioClipSolo(
        [clip, lane],
        assets,
        {
          curve: { solo: true, mute: true },
          lane: { solo: true },
        },
        () => true,
      ),
    ).toBe(true);
  });

  it('filters effective curve Solo for the offline mix without changing its source or authored mute', () => {
    const { clip } = authoredVideoCurve();
    const ordinary = { gain: 1, pan: 0, mute: false, solo: false };
    const bindings = createExportOccurrenceAudioConfigs();
    const mix = (config: typeof ordinary) => [
      ...renderOfflineAudio(
        [
          {
            clipId: 'lane',
            samples: new Float32Array([0.25, 0.25]),
            startUs: 0,
            effects: [],
            config: ordinary,
          },
          { clipId: clip.id, samples: new Float32Array([0, 0]), startUs: 0, effects: [], config },
        ],
        [],
        { sampleRate: 1_000_000, channels: 1, startUs: 0, endUs: 2 },
      ).samples,
    ];
    const solo = { ...ordinary, solo: true };
    const muted = { ...solo, mute: true };
    const replacement = { ...solo, sourceAssetId: 'wav' };
    expect(mix(bindings.forOccurrence(clip, muted, true))).toEqual([0.25, 0.25]);
    expect(mix(bindings.forOccurrence(clip, solo, false))).toEqual([0.25, 0.25]);
    expect(mix(bindings.forOccurrence(clip, solo, true))).toEqual([0, 0]);
    const unsupported = bindings.forOccurrence(clip, replacement, true);
    expect(unsupported).toEqual({ ...replacement, solo: false });
    expect(bindings.applyAutomation(unsupported, replacement)).toEqual({
      ...replacement,
      solo: false,
    });
    expect(clip.assetId).toBe('camera');
  });

  it('preserves offline Solo on a source that interactive preview does not support', () => {
    const config = { gain: 1, pan: 0, mute: false, solo: true };
    expect(audioConfigForOccurrence({ id: 'frozen', playbackRate: 0 }, config)).toBe(config);
  });

  it('unifies mute, track-solo, clip-solo and decode avoidance across all 5 source families (4C.3-07)', () => {
    const { clip: curveClip, asset: curveAsset } = authoredVideoCurve();
    const result = evaluateUnifiedAudioEligibility(
      [
        { ...curveClip, trackId: 'v-curve', isTrackMuted: true },
        { id: 'embedded', trackId: 'v1', assetId: 'cam', isTrackSolo: true },
        { id: 'replacement', trackId: 'v1', assetId: 'still' },
        { id: 'detached', trackId: 'a1', assetId: 'wav', isDetached: true },
        { id: 'lane', trackId: 'a2', assetId: 'music', isSeparateLane: true },
      ],
      {
        [curveClip.assetId]: curveAsset,
        cam: { kind: 'video' },
        still: { kind: 'image' },
        repWav: { kind: 'audio' },
        wav: { kind: 'audio' },
        music: { kind: 'audio' },
      },
      {
        [curveClip.id]: { mute: false, solo: true },
        embedded: { mute: false, solo: false },
        replacement: { mute: false, solo: false, sourceAssetId: 'repWav' },
        detached: { mute: false, solo: false },
        lane: { mute: false, solo: false },
      },
      () => true,
    );
    const byId = Object.fromEntries(result.decisions.map((d) => [d.id, d]));
    // Muted curve keeps assetValid=true, stays silent, skips decode, and does NOT suppress track v1!
    expect(byId[curveClip.id]).toMatchObject({
      family: 'remapped',
      assetValid: true,
      audible: false,
      shouldDecode: false,
      reason: 'track-muted',
    });
    expect(byId.embedded).toMatchObject({ family: 'embedded', audible: true, shouldDecode: true });
    expect(byId.replacement).toMatchObject({
      family: 'replacement',
      audible: true,
      shouldDecode: true,
    });
    expect(byId.detached).toMatchObject({
      family: 'detached',
      audible: false,
      shouldDecode: false,
      reason: 'suppressed-by-track-solo',
    });
    expect(byId.lane).toMatchObject({
      family: 'separate-lane',
      audible: false,
      shouldDecode: false,
      reason: 'suppressed-by-track-solo',
    });
  });
});
