import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import { audioConfigForOccurrence, hasEligibleAudioClipSolo } from './audio-solo-eligibility.js';
import { selectExportAudioClips } from './export-audio.js';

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
  {
    startUs: 0,
    endUs: 1_000_000,
    mediaDurationUs: 1_000_000,
    direction: 'forward',
  },
  1_000_000,
);
const compiled = resolveSpeedCurveEdit(placement, {
  sourceFrameRate,
  audioSampleRate,
});
if (!compiled.ok) throw new Error(compiled.reason);
const curve = {
  id: 'curve',
  assetId: 'camera',
  compositionPath: ['curve'],
  timeRemap: compiled.remap,
  speedCurve: {
    version: 1,
    assetId: 'camera',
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
const assets = {
  camera: asset,
  audio: { kind: 'audio' },
  image: { kind: 'image' },
};
const normal = { id: 'normal', assetId: 'audio' };
const base = { gain: 1, pan: 0, mute: false, solo: false };

describe('source-family mute and solo qualification', () => {
  it.each([
    ['embedded video', { id: 'source', assetId: 'camera' }, {}],
    ['audio lane or detached audio', { id: 'source', assetId: 'audio' }, {}],
    ['replacement on image', { id: 'source', assetId: 'image' }, { sourceAssetId: 'audio' }],
  ] as const)('%s participates in clip Solo and respects track mute', (_, source, replacement) => {
    const solo = { ...base, ...replacement, solo: true };
    const muted = { ...source, isTrackMuted: true as const };
    const configs = { source: solo, normal: base };
    expect(hasEligibleAudioClipSolo([source, normal], assets, configs)).toBe(true);
    expect(hasEligibleAudioClipSolo([muted, normal], assets, configs)).toBe(false);
    expect(audioConfigForOccurrence(muted, solo)).toMatchObject({
      mute: true,
      solo: false,
    });
    expect(selectExportAudioClips([muted], assets, { source: replacement })).toHaveLength(1);
  });

  it('keeps muted or unverified curves out of Solo and does not request their audible route', () => {
    const route = vi.fn(() => true);
    const solo = { ...base, solo: true };
    for (const [candidate, config] of [
      [{ ...curve, isTrackMuted: true as const }, solo],
      [curve, { ...solo, mute: true }],
      [curve, { ...solo, sourceAssetId: 'audio' }],
      [{ ...curve, compositionPath: ['nested', 'curve'] }, solo],
    ] as const) {
      expect(hasEligibleAudioClipSolo([candidate, normal], assets, { curve: config }, route)).toBe(
        false,
      );
      expect(audioConfigForOccurrence(candidate, config, true).solo).toBe(false);
    }
    expect(route).not.toHaveBeenCalled();
    // Validation selection remains independent from the audible route.
    expect(
      selectExportAudioClips(
        [curve],
        assets,
        {},
        {
          allowRemappedForVerifiedEditorExport: true,
        },
      ),
    ).toEqual([curve]);
    expect(hasEligibleAudioClipSolo([curve, normal], assets, { curve: solo }, route)).toBe(true);
    expect(route).toHaveBeenCalledOnce();
  });

  it('mixes multiple eligible clip solos and leaves a muted curve unable to silence the lane', () => {
    const solo = { ...base, solo: true };
    const mutedCurve = audioConfigForOccurrence({ ...curve, isTrackMuted: true }, solo, true);
    const lane = audioConfigForOccurrence(normal, base);
    const render = (configs: (typeof base)[]) =>
      renderOfflineAudio(
        configs.map((config, index) => ({
          clipId: String(index),
          samples: new Float32Array(4).fill(index ? 0.25 : 0.5),
          startUs: 0,
          config,
          effects: [],
        })),
        [],
        { sampleRate: 1_000_000, channels: 1, startUs: 0, endUs: 4 },
      ).samples;
    expect([...render([mutedCurve, lane])]).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect([...render([solo, solo])]).toEqual([0.75, 0.75, 0.75, 0.75]);
  });
});

it('projects track solos independently by family and keeps muted tracks silent', () => {
  const media = (id: string) => ({
    kind: 'video' as const,
    id,
    assetId: 'audio',
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
  });
  const track = (id: string, family: 'audio' | 'visual', solo = false, muted = false) => ({
    id,
    family,
    kind: 'video' as const,
    order: 0,
    enabled: true,
    solo,
    muted,
    clips: [media(id)],
  });
  const project = {
    schemaVersion: 0 as const,
    id: 'p',
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 100,
        height: 100,
        frameRate: { num: 30, den: 1 },
        durationUs: 1_000_000,
        tracks: [
          track('a', 'audio', true),
          track('b', 'audio', true, true),
          track('c', 'audio'),
          track('v', 'visual'),
        ],
      },
    },
  };
  const clips = flattenRootTimelineVideoClips(project);
  const muted = Object.fromEntries(clips.map((clip) => [clip.id, clip.isTrackMuted === true]));
  expect(muted).toEqual({ a: false, b: true, c: true, v: false });
  // Track solo is applied during projection, independently of clip Solo.
  expect(hasEligibleAudioClipSolo(clips, assets, { c: { ...base, solo: true } })).toBe(false);
  expect(hasEligibleAudioClipSolo(clips, assets, { v: { ...base, solo: true } })).toBe(true);
});

it.each(['audio', 'visual'] as const)(
  'keeps muted %s track Solo active until cleared',
  (family) => {
    const media = (id: string) => ({
      kind: 'video' as const,
      id,
      assetId: 'audio',
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 0,
    });
    const track = (id: string, f: 'audio' | 'visual', solo = false, muted = false) => ({
      id,
      family: f,
      kind: 'video' as const,
      order: 0,
      enabled: true,
      solo,
      muted,
      clips: [media(id)],
    });
    const otherFamily = family === 'audio' ? 'visual' : 'audio';
    const tracks = [
      track('solo', family, true, true),
      track('other', family),
      track('other-family', otherFamily),
    ];
    const project = {
      schemaVersion: 0 as const,
      id: 'p',
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 100,
          height: 100,
          frameRate: { num: 30, den: 1 },
          durationUs: 1_000_000,
          tracks,
        },
      },
    };
    const flags = (p: typeof project) =>
      Object.fromEntries(
        flattenRootTimelineVideoClips(p).map((clip) => [clip.id, clip.isTrackMuted === true]),
      );
    expect(flags(project)).toEqual({ solo: true, other: true, 'other-family': false });
    const clips = flattenRootTimelineVideoClips(project);
    expect(hasEligibleAudioClipSolo(clips, assets, { solo: { ...base, solo: true } })).toBe(false);
    const cleared = {
      ...project,
      compositions: {
        root: {
          ...project.compositions.root,
          tracks: [{ ...tracks[0]!, solo: false }, ...tracks.slice(1)],
        },
      },
    };
    expect(flags(cleared)).toEqual({ solo: true, other: false, 'other-family': false });
  },
);
