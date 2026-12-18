import { describe, expect, it } from 'vitest';
import type { VideoClip } from '@joy-media/project-schema';
import { remappedAudioBlocks } from './remapped-audio-blocks.js';
import {
  renderRemappedAudio,
  remappedAudioOutputFrames,
  remappedAudioSourceWindow,
  type RemappedAudioSelection,
} from './export-audio.js';
const rate = 48_000;
function clip(from: number, to: number, durationUs = 30_000_000): VideoClip {
  return {
    id: 'clip',
    kind: 'video',
    assetId: 'source',
    startUs: 137,
    durationUs,
    sourceInUs: from,
    timeRemap: {
      version: 2,
      direction: to > from ? 'forward' : 'reverse',
      keyframes: [
        { timeUs: 0, sourceTimeUs: from, interpolation: 'linear' },
        { timeUs: durationUs, sourceTimeUs: to, interpolation: 'linear' },
      ],
    },
  };
}
function verify(c: VideoClip, selection?: RemappedAudioSelection, sourceRate = rate) {
  const blocks = [...remappedAudioBlocks(c, sourceRate, rate, selection)];
  const expected = remappedAudioOutputFrames(c, rate, selection);
  expect(blocks[0]?.firstFrame ?? expected.firstFrame).toBe(expected.firstFrame);
  expect(blocks.at(-1)?.endFrame ?? expected.endFrame).toBe(expected.endFrame);
  for (const [index, b] of blocks.entries()) {
    if (index) expect(b.firstFrame).toBe(blocks[index - 1]!.endFrame);
    expect(b.endFrame - b.firstFrame).toBeGreaterThan(0);
    expect(b.endFrame - b.firstFrame).toBeLessThanOrEqual(16_384);
    expect(b.endSample - b.startSample).toBeLessThanOrEqual(65_536);
    expect({ startSample: b.startSample, endSample: b.endSample }).toEqual(
      remappedAudioSourceWindow(c, sourceRate, rate, {
        ...selection,
        frames: { firstFrame: b.firstFrame, endFrame: b.endFrame },
      }),
    );
  }
  return blocks;
}
describe('bounded remapped audio windows', () => {
  it('covers a 30 second 2× clip using more than the old million-frame source limit', () => {
    const blocks = verify(clip(0, 60_000_000));
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.at(-1)!.endSample - blocks[0]!.startSample).toBeGreaterThan(1_000_000);
  });
  it('bisects blocks whose source span exceeds 65536 frames', () => {
    const blocks = verify(clip(0, 240_000_000));
    expect(blocks.some((b) => b.endFrame - b.firstFrame < 16_384)).toBe(true);
  });
  it('bisects when the source window helper rejects an over-million-frame window', () => {
    const blocks = verify(
      clip(0, 240_000_000),
      { rootRange: { startUs: 137, endUs: 100_137 } },
      4_000_000,
    );
    expect(blocks.length).toBeGreaterThan(1);
  });
  it('splits after the inclusive hold knot rather than decoding across a leap', () => {
    const c = clip(0, 30_000_000);
    const held: VideoClip = {
      ...c,
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 0, interpolation: 'hold' },
          { timeUs: 3_000_000, sourceTimeUs: 25_000_000, interpolation: 'linear' },
          { timeUs: 30_000_000, sourceTimeUs: 30_000_000, interpolation: 'linear' },
        ],
      },
    };
    const blocks = verify(held);
    const cut = Math.floor(((held.startUs + 3_000_000) * rate) / 1_000_000) + 1;
    expect(blocks.some((b) => b.endFrame === cut)).toBe(true);
    expect(blocks.some((b) => b.firstFrame < cut && b.endFrame > cut)).toBe(false);
  });
  it('covers reverse and marked ranges exactly', () => {
    const c = clip(60_000_000, 0);
    const blocks = verify(c, { rootRange: { startUs: 1_000_003, endUs: 5_000_007 } });
    expect(blocks[0]!.startSample).toBeGreaterThan(blocks.at(-1)!.startSample);
  });
  it('yields nothing for an empty root-grid interval', () => {
    expect([...remappedAudioBlocks(clip(0, 1, 1), rate, rate)]).toEqual([]);
  });
});

describe('remapped PCM block equivalence', () => {
  const duration = 1_003_001;
  const forward = clip(100_000, 2_100_000, duration);
  const reverse = clip(2_100_000, 100_000, duration);
  const held: VideoClip = {
    ...forward,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 100_000, interpolation: 'hold' },
        { timeUs: 401_001, sourceTimeUs: 1_500_000, interpolation: 'linear' },
        { timeUs: duration, sourceTimeUs: 2_100_000, interpolation: 'linear' },
      ],
    },
  };
  it.each([
    ['forward', forward],
    ['reverse', reverse],
    ['hold and jump', held],
  ] as const)(
    'renders %s identically in independently ordered partial windows',
    async (name, c) => {
      const source = Float32Array.from({ length: 3 * rate }, (_, i) =>
        i >= 0.2 * rate && i < 1.4 * rate ? 0.9375 : i / (4 * rate),
      );
      const signal = new AbortController().signal;
      const selection = { rootRange: { startUs: 1_003, endUs: c.startUs + duration - 19 } };
      const frames = remappedAudioOutputFrames(c, rate, selection);
      const whole = (await renderRemappedAudio([source], rate, rate, c, 0, signal, selection))[0]!;
      expect(whole).toHaveLength(frames.endFrame - frames.firstFrame);
      if (name === 'hold and jump') expect(whole.includes(0.9375)).toBe(false);

      for (const size of [137, 1_024, 5_003]) {
        const pieces: Array<{ firstFrame: number; endFrame: number }> = [];
        for (let firstFrame = frames.firstFrame; firstFrame < frames.endFrame; firstFrame += size) {
          pieces.push({ firstFrame, endFrame: Math.min(firstFrame + size, frames.endFrame) });
        }
        const joined = new Float32Array(whole.length);
        for (const piece of pieces.reverse()) {
          const partSelection = { ...selection, frames: piece };
          const window = remappedAudioSourceWindow(c, rate, rate, partSelection);
          const pcm = await renderRemappedAudio(
            [source.slice(window.startSample, window.endSample)],
            rate,
            rate,
            c,
            window.startSample,
            signal,
            partSelection,
          );
          expect(pcm[0]).toHaveLength(piece.endFrame - piece.firstFrame);
          joined.set(pcm[0]!, piece.firstFrame - frames.firstFrame);
        }
        expect(joined.findIndex((value, i) => value !== whole[i])).toBe(-1);
      }
    },
  );
});
