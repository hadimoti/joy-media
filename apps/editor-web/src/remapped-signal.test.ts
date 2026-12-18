import { describe, expect, it } from 'vitest';
import type { VideoClip } from '@joy-media/project-schema';
import { remappedAudioOutputFrames, renderSyntheticRemappedAudio } from './export-audio.js';

const signal = new AbortController().signal;
const rates = [44_100, 48_000, 96_000];
function clip(
  startUs: number,
  durationUs: number,
  sourceStartUs: number,
  sourceEndUs: number,
): VideoClip {
  return {
    id: 'synthetic',
    kind: 'video',
    assetId: 'audio',
    startUs,
    durationUs,
    sourceInUs: sourceStartUs,
    timeRemap: {
      version: 2,
      direction: sourceEndUs >= sourceStartUs ? 'forward' : 'reverse',
      keyframes: [
        { timeUs: 0, sourceTimeUs: sourceStartUs, interpolation: 'linear' },
        {
          timeUs: durationUs,
          sourceTimeUs: sourceEndUs,
          interpolation: 'linear',
        },
      ],
    },
  };
}
function render(
  channels: readonly Float32Array[],
  rate: number,
  c: VideoClip,
  selection?: Parameters<typeof renderSyntheticRemappedAudio>[6],
) {
  return renderSyntheticRemappedAudio(channels, rate, rate, c, 0, signal, selection);
}
function concat(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
function crossings(a: Float32Array) {
  let count = 0;
  for (let i = 1; i < a.length; i++) if (a[i - 1]! <= 0 && a[i]! > 0) count++;
  return count;
}

describe.each(rates)('root-clock stereo remap at %i Hz', (rate) => {
  it('partitions a 501 µs cut without a missing or duplicated frame and retains impulse phase', () => {
    const source = [new Float32Array(rate / 10), new Float32Array(rate / 10)];
    const impulse = Math.round(rate * 0.0007);
    source[0]![impulse] = 1;
    source[1]![impulse] = -1;
    const whole = clip(0, 1000, 0, 1000);
    const left = clip(0, 501, 0, 501);
    const right = clip(501, 499, 501, 1000);
    const full = render(source, rate, whole);
    const first = render(source, rate, left);
    const second = render(source, rate, right);
    expect(first[0]!.length + second[0]!.length).toBe(Math.ceil(rate / 1000));
    for (let channel = 0; channel < 2; channel++) {
      const joined = concat(first[channel]!, second[channel]!);
      expect(joined.length).toBe(full[channel]!.length);
      for (let frame = 0; frame < joined.length; frame++)
        expect(joined[frame]).toBeCloseTo(full[channel]![frame]!, 5);
    }
    expect(Math.max(...full[0]!)).toBeGreaterThan(0.5);
    for (let i = 0; i < full[0]!.length; i++) expect(full[0]![i]! + full[1]![i]!).toBeCloseTo(0, 7);
  });

  it.each([0.5, 2])('follows rate %s for a stereo tone and retains opposite phase', (speed) => {
    const tone = Float32Array.from({ length: rate * 2 + 2 }, (_, i) =>
      Math.sin((2 * Math.PI * 200 * i) / rate),
    );
    const c = clip(137, 500_000, 100_000, 100_000 + 500_000 * speed);
    const output = render([tone, Float32Array.from(tone, (n) => -n)], rate, c);
    const expectedFrames =
      Math.ceil(((c.startUs + c.durationUs) * rate) / 1_000_000) -
      Math.ceil((c.startUs * rate) / 1_000_000);
    expect(output[0]!.length).toBe(expectedFrames);
    expect(Math.abs(crossings(output[0]!) - 200 * speed * 0.5)).toBeLessThanOrEqual(1);
    for (let i = 0; i < output[0]!.length; i++)
      expect(output[0]![i]! + output[1]![i]!).toBeCloseTo(0, 7);
  });

  it('renders silence unchanged and reverses a stereo impulse', () => {
    const silent = [new Float32Array(rate + 2), new Float32Array(rate + 2)];
    const reverse = clip(0, 500_000, 750_000, 250_000);
    const quiet = render(silent, rate, reverse);
    expect(quiet[0]!.every((v) => v === 0)).toBe(true);
    expect(quiet[1]!.every((v) => v === 0)).toBe(true);
    const impulse = Math.round(rate * 0.6);
    silent[0]![impulse] = 1;
    silent[1]![impulse] = -1;
    const reversed = render(silent, rate, reverse);
    const peak = reversed[0]!.indexOf(Math.max(...reversed[0]!));
    expect(Math.abs(peak - Math.round(rate * 0.15))).toBeLessThanOrEqual(1);
    expect(reversed[0]![peak]! + reversed[1]![peak]!).toBeCloseTo(0, 7);
  });

  it('preserves the inclusive hold boundary and jumps on the next sample', () => {
    const source = Float32Array.from({ length: rate + 2 }, (_, i) => i / rate);
    const held: VideoClip = {
      ...clip(0, 300_000, 100_000, 600_000),
      timeRemap: {
        version: 2,
        direction: 'forward',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 100_000, interpolation: 'linear' },
          { timeUs: 100_000, sourceTimeUs: 200_000, interpolation: 'hold' },
          { timeUs: 200_000, sourceTimeUs: 500_000, interpolation: 'linear' },
          { timeUs: 300_000, sourceTimeUs: 600_000, interpolation: 'linear' },
        ],
      },
    };
    const output = render([source], rate, held)[0]!;
    const start = rate / 10;
    const end = rate / 5;
    expect(output[start]).toBeCloseTo(0.2, 6);
    expect(output[end - 1]).toBeCloseTo(0.2, 6);
    expect(output[end]).toBeCloseTo(0.2, 6);
    expect(output[end + 1]).toBeGreaterThan(0.5);
  });

  it('allows a positive clip shorter than one root sample to own zero frames', () => {
    const c = clip(1, 1, 0, 1);
    const output = render([new Float32Array(2)], rate, c);
    expect(remappedAudioOutputFrames(c, rate)).toEqual({ firstFrame: 1, endFrame: 1 });
    expect(output[0]).toHaveLength(0);
  });

  it('matches full output across blocks, backward seeks and a marked interval', () => {
    const tone = Float32Array.from({ length: rate + 2 }, (_, i) =>
      Math.sin((2 * Math.PI * 233 * i) / rate),
    );
    const c = clip(137, 500_000, 100_000, 600_000);
    const full = render([tone], rate, c)[0]!;
    const { firstFrame, endFrame } = remappedAudioOutputFrames(c, rate);
    const middle = firstFrame + Math.floor((endFrame - firstFrame) * 0.43);
    const tail = render([tone], rate, c, {
      frames: { firstFrame: middle, endFrame },
    })[0]!;
    const head = render([tone], rate, c, {
      frames: { firstFrame, endFrame: middle },
    })[0]!;
    expect([...concat(head, tail)]).toEqual([...full]);
    const mark = { startUs: 100_003, endUs: 350_007 };
    const selected = render([tone], rate, c, { rootRange: mark })[0]!;
    const start = Math.ceil((mark.startUs * rate) / 1_000_000) - firstFrame;
    const end = Math.ceil((mark.endUs * rate) / 1_000_000) - firstFrame;
    expect([...selected]).toEqual([...full.slice(start, end)]);
  });
});
