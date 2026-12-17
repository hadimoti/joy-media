import { afterEach, expect, it, vi } from 'vitest';
import { evaluateFrame } from '@joy-media/evaluator';
import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import type { TimeRemapV2 } from '@joy-media/project-schema';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import * as decoder from './export-audio-window.js';
import { createExportOccurrenceAudioConfigs } from './audio-solo-eligibility.js';
import { prepareProjectedSavedRemapAudio } from './export-projected-remap-audio.js';
import {
  flattenRootTimelineVideoClips,
  flattenRootTimelineVideoClipsForFrameSampling,
} from './timeline-nested-playback.js';

const rate = 8_000;
const source = {
  url: 'https://fixture.invalid/audio.wav',
  mimeType: 'audio/wav',
  source: 'desktop' as const,
  provenance: 'project-folder-original' as const,
  savedRevision: 'revision',
};

function wav(frames = rate): Blob {
  const bytes = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(bytes);
  const text = (offset: number, value: string) =>
    [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames * 4, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, frames * 4, true);
  for (let i = 0; i < frames; i++) {
    view.setInt16(44 + i * 4, i * 2, true);
    view.setInt16(46 + i * 4, -i * 3, true);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

function fixture(direction: 'forward' | 'reverse') {
  const times = direction === 'forward' ? [100_000, 400_000, 700_000] : [700_000, 400_000, 100_000];
  const timeRemap: TimeRemapV2 = {
    version: 2,
    direction,
    keyframes: [
      { timeUs: 0, sourceTimeUs: times[0]!, interpolation: 'linear' },
      { timeUs: 400_000, sourceTimeUs: times[1]!, interpolation: 'hold' },
      { timeUs: 800_000, sourceTimeUs: times[2]!, interpolation: 'linear' },
    ],
  };
  const base = emptySpikeProject({ durationUs: 2_000_000 });
  const child = {
    ...base.compositions.root!,
    id: 'child',
    durationUs: 900_000,
    tracks: [
      {
        ...base.compositions.root!.tracks[0]!,
        clips: [makeVideoClip('leaf', 0, 1_000_000, { timeRemap })],
      },
    ],
  };
  const middle = {
    ...child,
    id: 'middle',
    tracks: [{ ...child.tracks[0]!, clips: [makeCompositionClip('inner', 0, 900_000, 'child')] }],
  };
  const root = withClips(base, 'track-0', [
    makeCompositionClip('first', 100_001, 550_000, 'middle', 200_000),
    makeCompositionClip('second', 900_003, 600_000, 'middle', 500_000),
  ]);
  return { ...root, compositions: { ...root.compositions, middle, child } };
}

function options(clip: ReturnType<typeof flattenRootTimelineVideoClipsForFrameSampling>[number]) {
  return {
    clip,
    source,
    revision: 'revision',
    replacementAssetId: undefined,
    outputSampleRate: rate,
    signal: new AbortController().signal,
    assertCurrent: vi.fn(async () => {}),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['forward', 'reverse'] as const)(
  'prepares stereo %s PCM on the root grid for reused nested clips',
  async (direction) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(wav())),
    );
    const project = fixture(direction);
    const before = JSON.stringify(project);
    expect(() => flattenRootTimelineVideoClips(project)).toThrow(/clipped time remap/i);
    const leaves = flattenRootTimelineVideoClipsForFrameSampling(project);
    for (const leaf of leaves) {
      const input = options(leaf);
      const result = await prepareProjectedSavedRemapAudio(input);
      expect(input.assertCurrent).toHaveBeenCalledTimes(2);
      expect(result.firstFrame).toBe(Math.ceil((leaf.startUs * rate) / 1_000_000));
      expect(result.endFrame).toBe(
        Math.ceil(((leaf.startUs + leaf.durationUs) * rate) / 1_000_000),
      );
      expect(result.sampleRate).toBe(rate);
      expect(result.channels).toHaveLength(2);
      expect(result.channels[0]).toHaveLength(result.endFrame - result.firstFrame);
      for (let frame = result.firstFrame; frame < result.endFrame; frame++) {
        const timeUs = Math.floor((frame * 1_000_000) / rate);
        const entry = evaluateFrame(project, 'root', timeUs).frames.find(
          (item) => item.clipPath.join('/') === leaf.compositionPath.join('/'),
        );
        expect(entry).toBeDefined();
        const position = (entry!.sourceTimeUs * rate) / 1_000_000;
        const index = frame - result.firstFrame;
        expect(result.channels[0]![index]).toBeCloseTo((position * 2) / 32768, 5);
        expect(result.channels[1]![index]).toBeCloseTo((-position * 3) / 32768, 5);
      }
    }
    expect(JSON.stringify(project)).toBe(before);
  },
);

it('mixes prepared stereo root frames with legacy audio over clipped, unaligned export ranges', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  const [leaf] = flattenRootTimelineVideoClipsForFrameSampling(fixture('forward'));
  const prepared = await prepareProjectedSavedRemapAudio(options(leaf!));
  const frameUs = 1_000_000 / rate;
  const startUs = prepared.firstFrame * frameUs - 60;
  const legacy = new Float32Array(6).fill(0.125);
  const config = { gain: 1, pan: 0, mute: false, solo: false };
  const clips = [
    {
      clipId: 'legacy',
      samples: legacy,
      channelData: [legacy, legacy],
      startUs: startUs + frameUs,
      config,
      effects: [],
    },
    {
      clipId: 'projected',
      samples: prepared.channels[0]!,
      channelData: prepared.channels,
      startUs: leaf!.startUs,
      rootFrame: { firstFrame: prepared.firstFrame, sampleRate: prepared.sampleRate },
      config,
      effects: [],
    },
  ];
  const result = renderOfflineAudio(clips, [], {
    sampleRate: rate,
    channels: 2,
    startUs,
    endUs: startUs + 6 * frameUs,
  });
  expect(result.channelData[0]![0]).toBe(0);
  expect(result.channelData[1]![0]).toBe(0);
  for (let i = 1; i < 6; i++) {
    expect(result.channelData[0]![i]).toBeCloseTo(0.125 + prepared.channels[0]![i - 1]!);
    expect(result.channelData[1]![i]).toBeCloseTo(0.125 + prepared.channels[1]![i - 1]!);
  }

  const endStartUs = (prepared.endFrame - 2) * frameUs + 1;
  const end = renderOfflineAudio([clips[1]!], [], {
    sampleRate: rate,
    channels: 2,
    startUs: endStartUs,
    endUs: endStartUs + 4 * frameUs,
  });
  for (let channel = 0; channel < 2; channel++) {
    expect(end.channelData[channel]![0]).toBeCloseTo(
      prepared.channels[channel]![prepared.channels[channel]!.length - 2]!,
    );
    expect(end.channelData[channel]![1]).toBeCloseTo(
      prepared.channels[channel]![prepared.channels[channel]!.length - 1]!,
    );
    expect(end.channelData[channel]![2]).toBe(0);
    expect(end.channelData[channel]![3]).toBe(0);
  }
});

it('refuses missing coverage, missing origin, replacements, stale revisions and aborts', async () => {
  const fetcher = vi.fn(async () => new Response(wav(1_000)));
  vi.stubGlobal('fetch', fetcher);
  const [leaf] = flattenRootTimelineVideoClipsForFrameSampling(fixture('forward'));
  const input = options(leaf!);
  await expect(prepareProjectedSavedRemapAudio(input)).rejects.toThrow(/coverage/i);
  await expect(
    prepareProjectedSavedRemapAudio({ ...input, clip: JSON.parse(JSON.stringify(leaf)) }),
  ).rejects.toThrow(/grid/i);
  await expect(
    prepareProjectedSavedRemapAudio({ ...input, replacementAssetId: 'other' }),
  ).rejects.toThrow(/replacement/i);
  await expect(prepareProjectedSavedRemapAudio({ ...input, revision: 'stale' })).rejects.toThrow(
    /saved folder/i,
  );
  await expect(
    prepareProjectedSavedRemapAudio({
      ...input,
      source: { ...source, provenance: 'legacy-unverified' },
    }),
  ).rejects.toThrow(/saved folder/i);
  const calls = fetcher.mock.calls.length;
  await expect(prepareProjectedSavedRemapAudio({ ...input, outputSampleRate: 1 })).rejects.toThrow(
    /frame count/i,
  );
  expect(fetcher).toHaveBeenCalledTimes(calls);
  const stale = options(leaf!);
  stale.assertCurrent.mockRejectedValueOnce(new Error('stale'));
  await expect(prepareProjectedSavedRemapAudio(stale)).rejects.toThrow(/stale/i);
  const controller = new AbortController();
  controller.abort();
  await expect(
    prepareProjectedSavedRemapAudio({ ...input, signal: controller.signal }),
  ).rejects.toThrow();
  vi.spyOn(decoder, 'decodeStrictExportAudioWindow').mockResolvedValue({
    status: 'incomplete',
    sampleRate: rate,
    firstSample: 0,
    channels: [new Float32Array(1)],
    missing: [{ startSample: 0, endSample: 1, reason: 'gap' }],
  });
  await expect(prepareProjectedSavedRemapAudio(input)).rejects.toThrow(/coverage/i);
  vi.mocked(decoder.decodeStrictExportAudioWindow).mockResolvedValue({ status: 'no-audio' });
  await expect(prepareProjectedSavedRemapAudio(input)).rejects.toThrow(/coverage/i);
});

it('checks the revision after rendering and observes cancellation during cooperative rendering', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  const [leaf] = flattenRootTimelineVideoClipsForFrameSampling(fixture('reverse'));
  const late = options(leaf!);
  late.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('stale'));
  await expect(prepareProjectedSavedRemapAudio(late)).rejects.toThrow(/stale/i);
  const controller = new AbortController();
  const input = options(leaf!);
  const original = decoder.decodeStrictExportAudioWindow;
  vi.spyOn(decoder, 'decodeStrictExportAudioWindow').mockImplementation(async (args) => {
    const result = await original(args);
    setTimeout(() => controller.abort(), 0);
    return result;
  });
  await expect(
    prepareProjectedSavedRemapAudio({ ...input, signal: controller.signal }),
  ).rejects.toThrow();
  expect(input.assertCurrent).toHaveBeenCalledTimes(1);
});

it.each(['forward', 'reverse'] as const)(
  'mixes reused %s projections at exact root-frame boundaries with occurrence mute automation',
  async (direction) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(wav())),
    );
    const project = fixture(direction);
    const leaves = flattenRootTimelineVideoClipsForFrameSampling(project);
    expect(leaves).toHaveLength(2);
    expect(leaves[0]!.id).toBe(leaves[1]!.id);
    expect(leaves[0]!.compositionPath).not.toEqual(leaves[1]!.compositionPath);
    const prepared = await Promise.all(
      leaves.map((leaf) => prepareProjectedSavedRemapAudio(options(leaf))),
    );
    const config = { gain: 1, pan: 0, mute: false, solo: false };
    for (const muteSecond of [false, true]) {
      const occurrenceConfigs = createExportOccurrenceAudioConfigs();
      const projected = leaves.map((leaf, index) => ({
        clipId: leaf.id,
        samples: prepared[index]!.channels[0]!,
        channelData: prepared[index]!.channels,
        startUs: leaf.startUs,
        rootFrame: {
          firstFrame: prepared[index]!.firstFrame,
          sampleRate: prepared[index]!.sampleRate,
        },
        // Automated unmute must not undo this occurrence's inherited track mute.
        config: occurrenceConfigs.forOccurrence(
          muteSecond && index === 1 ? { ...leaf, isTrackMuted: true } : leaf,
          { ...config },
        ),
        effects: [],
      }));
      const frameUs = 1_000_000 / rate;
      const boundaries = prepared.flatMap(({ firstFrame, endFrame }) => [firstFrame, endFrame]);
      for (const boundary of boundaries) {
        const firstFrame = boundary - 3;
        const legacy = new Float32Array(7).fill(0.03125);
        const mixed = renderOfflineAudio(
          [
            {
              clipId: 'legacy',
              samples: legacy,
              channelData: [legacy, legacy],
              startUs: firstFrame * frameUs,
              config,
              effects: [],
            },
            ...projected,
          ],
          [],
          {
            sampleRate: rate,
            channels: 2,
            startUs: firstFrame * frameUs,
            endUs: (firstFrame + 7) * frameUs,
            automation: {
              clipAt: (_id, _time, fallback) =>
                occurrenceConfigs.applyAutomation(fallback, { ...fallback, mute: false }),
            },
          },
        );
        expect(mixed.channelData[0]).toHaveLength(7);
        expect(mixed.channelData[1]).toHaveLength(7);
        for (let index = 0; index < 7; index++) {
          const rootFrame = firstFrame + index;
          const evaluated = evaluateFrame(project, 'root', rootFrame * frameUs).frames;
          const active = evaluated.find((entry) =>
            leaves.some(
              (leaf, leafIndex) =>
                (!muteSecond || leafIndex !== 1) &&
                entry.clipPath.join('/') === leaf.compositionPath.join('/'),
            ),
          );
          const sourcePosition =
            active === undefined ? undefined : (active.sourceTimeUs * rate) / 1_000_000;
          expect(mixed.channelData[0]![index]).toBeCloseTo(
            0.03125 + ((sourcePosition ?? 0) * 2) / 32768,
            5,
          );
          expect(mixed.channelData[1]![index]).toBeCloseTo(
            0.03125 - ((sourcePosition ?? 0) * 3) / 32768,
            5,
          );
        }
      }
    }
  },
);

it('shares the verified source-binding matrix on projected remap audio without weaker paths (4C.3-08)', async () => {
  const fetcher = vi.fn(async () => new Response(wav()));
  vi.stubGlobal('fetch', fetcher);
  const [leaf] = flattenRootTimelineVideoClipsForFrameSampling(fixture('forward'));
  const input = options(leaf!);

  await expect(prepareProjectedSavedRemapAudio({ ...input, isProxy: true })).rejects.toThrow(
    /BINDING_CLASS_UNSUPPORTED/i,
  );
  await expect(
    prepareProjectedSavedRemapAudio({ ...input, source: { ...source, source: 'opfs' } }),
  ).rejects.toThrow(/BINDING_CLASS_UNSUPPORTED/i);
  await expect(
    prepareProjectedSavedRemapAudio({ ...input, hashAndBytesVerified: false }),
  ).rejects.toThrow(/UNVERIFIED_IDENTITY/i);
  await expect(
    prepareProjectedSavedRemapAudio({
      ...input,
      isDetached: true,
      detachedProvenanceVerified: false,
    }),
  ).rejects.toThrow(/DETACHED_PROVENANCE_UNVERIFIED/i);
  expect(fetcher).not.toHaveBeenCalled();

  const baseline = await prepareProjectedSavedRemapAudio(input);
  const qualifiedReplacement = await prepareProjectedSavedRemapAudio({
    ...input,
    replacementAssetId: 'replacement-original',
    allowQualifiedReplacement: true,
  });
  const verifiedDetached = await prepareProjectedSavedRemapAudio({
    ...input,
    isDetached: true,
    detachedProvenanceVerified: true,
  });
  expect(qualifiedReplacement.channels[0]).toEqual(baseline.channels[0]);
  expect(verifiedDetached.channels[0]).toEqual(baseline.channels[0]);
});
