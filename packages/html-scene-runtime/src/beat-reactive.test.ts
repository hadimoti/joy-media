import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  activeCueIndicesAtTime,
  BEAT_REACTIVE_BROWSER_MODULE,
  beatTimesUsToSeconds,
  computeBeatGridPosition,
  evaluateLayerEnvelope,
  extractCueSecondsFromEnvelope,
  sampleBeatReaction,
  snapTimeSecToBeatGrid,
  type BeatEnvelopeInputLike,
} from './beat-reactive.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

describe('beat-reactive pure time & grid helpers', () => {
  it('converts microsecond beat times to sorted, deduplicated seconds and filters invalid entries', () => {
    expect(
      beatTimesUsToSeconds([
        1_500_000,
        -100,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        500_000,
        500_000.4,
        0,
        1_000_000,
      ]),
    ).toEqual([0, 0.5, 1, 1.5]);
    expect(beatTimesUsToSeconds([])).toEqual([]);
  });

  it('extracts cues, strengths, firstBeatSec, and BPM from BeatEnvelopeEstimate-shaped input', () => {
    const estimate: BeatEnvelopeInputLike = {
      silent: false,
      hasBeatGrid: true,
      beatTimesUs: [125_000, 625_000, 1_125_000, 1_625_000],
      beatIntervalUs: 500_000,
      confidence: 0.96,
      onsets: [
        { sourceTimeUs: 125_000, strength: 0.9 },
        { sourceTimeUs: 625_000, strength: 0.6 },
        { sourceTimeUs: 1_125_000, strength: 0.85 },
        { sourceTimeUs: 1_625_000, strength: 0.7 },
      ],
    };

    const extracted = extractCueSecondsFromEnvelope(estimate);
    expect(extracted.cuesSec).toEqual([0.125, 0.625, 1.125, 1.625]);
    expect(extracted.strengths).toEqual([0.9, 0.6, 0.85, 0.7]);
    expect(extracted.firstBeatSec).toBe(0.125);
    expect(extracted.bpm).toBeCloseTo(120, 8);
  });

  it('prefers compositionBeatTimesUs and compositionBeatIntervalUs when present with hasBeatGrid: true', async () => {
    const mapped: BeatEnvelopeInputLike = {
      silent: false,
      hasBeatGrid: true,
      beatTimesUs: [250_000, 750_000, 1_250_000],
      beatIntervalUs: 500_000,
      compositionBeatTimesUs: [2_125_000, 2_375_000, 2_625_000],
      compositionBeatIntervalUs: 250_000,
      onsets: [
        { sourceTimeUs: 250_000, compositionTimeUs: 2_125_000, strength: 0.8 },
        { sourceTimeUs: 750_000, compositionTimeUs: 2_375_000, strength: 0.5 },
        { sourceTimeUs: 1_250_000, compositionTimeUs: 2_625_000, strength: 0.9 },
      ],
    };
    const extracted = extractCueSecondsFromEnvelope(mapped);
    expect(extracted.cuesSec).toEqual([2.125, 2.375, 2.625]);
    expect(extracted.strengths).toEqual([0.8, 0.5, 0.9]);
    expect(extracted.firstBeatSec).toBe(2.125);
    expect(extracted.bpm).toBeCloseTo(240, 8);

    const dataUrl = `data:text/javascript;base64,${Buffer.from(
      BEAT_REACTIVE_BROWSER_MODULE,
      'utf8',
    ).toString('base64')}`;
    const browserMod = (await import(dataUrl)) as {
      extractCueSecondsFromEnvelope: typeof extractCueSecondsFromEnvelope;
    };
    expect(browserMod.extractCueSecondsFromEnvelope(mapped)).toEqual(extracted);
  });

  it('handles silent envelopes and onset fallback without inventing BPM when hasBeatGrid is false', () => {
    expect(
      extractCueSecondsFromEnvelope({
        silent: true,
        hasBeatGrid: true,
        beatTimesUs: [0, 500_000],
        beatIntervalUs: 500_000,
      }),
    ).toEqual({ cuesSec: [], strengths: [], firstBeatSec: null, bpm: null });

    const irregular: BeatEnvelopeInputLike = {
      silent: false,
      hasBeatGrid: false,
      beatTimesUs: [],
      beatIntervalUs: 500_000,
      onsets: [
        { sourceTimeUs: 200_000, compositionTimeUs: 1_200_000, strength: 0.75 },
        { sourceTimeUs: 900_000, compositionTimeUs: 1_900_000, strength: 0.5 },
      ],
    };
    const withFallback = extractCueSecondsFromEnvelope(irregular);
    expect(withFallback.cuesSec).toEqual([1.2, 1.9]);
    expect(withFallback.strengths).toEqual([0.75, 0.5]);
    expect(withFallback.firstBeatSec).toBe(1.2);
    expect(withFallback.bpm).toBeNull();

    const withoutFallback = extractCueSecondsFromEnvelope(irregular, { useOnsetsFallback: false });
    expect(withoutFallback).toEqual({ cuesSec: [], strengths: [], firstBeatSec: null, bpm: null });
  });

  it('computes beat grid position with firstBeatSec > 0 alignment, pickup beats, timeSignature, and BPM clamping', () => {
    // 120 BPM => 0.5s/beat, downbeat at 0.125s, 4/4 => 4 beats/bar
    const downbeat = computeBeatGridPosition(0.125, { bpm: 120, firstBeatSec: 0.125 });
    expect(downbeat.barIndex).toBe(0);
    expect(downbeat.beat).toBeCloseTo(0, 10);
    expect(downbeat.beatInBar).toBeCloseTo(0, 10);
    expect(downbeat.beatPhase).toBeCloseTo(0, 10);
    expect(downbeat.nearestBeatIndex).toBe(0);
    expect(downbeat.nearestBeatSec).toBeCloseTo(0.125, 10);

    // 2.375s = 0.125s + 4.5 beats => bar 1, beatInBar 0.5, phase 0.5
    const midBar2 = computeBeatGridPosition(2.375, { bpm: 120, firstBeatSec: 0.125 });
    expect(midBar2.barIndex).toBe(1);
    expect(midBar2.beat).toBeCloseTo(4.5, 10);
    expect(midBar2.beatInBar).toBeCloseTo(0.5, 10);
    expect(midBar2.beatPhase).toBeCloseTo(0.5, 10);

    // Pickup beat before firstBeatSec (0.0s is -0.25 beats before 0.125s)
    const pickup = computeBeatGridPosition(0, { bpm: 120, firstBeatSec: 0.125 });
    expect(pickup.barIndex).toBe(-1);
    expect(pickup.beatInBar).toBeCloseTo(3.75, 10);
    expect(pickup.beatPhase).toBeCloseTo(0.75, 10);
    expect(pickup.nearestBeatIndex).toBe(0);
    expect(pickup.nearestBeatSec).toBeCloseTo(0.125, 10);

    // 3/4 time signature & BPM clamping
    const waltz = computeBeatGridPosition(2.0, {
      bpm: 600, // clamped to 300 BPM (0.2s/beat)
      firstBeatSec: 0.2,
      timeSignature: [3, 4],
    });
    expect(waltz.bpm).toBe(300);
    expect(waltz.beatsPerBar).toBe(3);
    expect(waltz.barIndex).toBe(3);
    expect(waltz.beatInBar).toBeCloseTo(0, 10);

    const slow = computeBeatGridPosition(0, { bpm: 5 });
    expect(slow.bpm).toBe(20);
  });

  it('snaps timestamps to observed cues or regular beat grid within tolerance', () => {
    // Grid snap with firstBeatSec = 0.125 at 120 BPM (beats at 0.125, 0.625, 1.125)
    const snappedGrid = snapTimeSecToBeatGrid(0.65, {
      bpm: 120,
      firstBeatSec: 0.125,
      toleranceSec: 0.08,
    });
    expect(snappedGrid.snapped).toBe(true);
    expect(snappedGrid.snappedTimeSec).toBeCloseTo(0.625, 10);
    expect(snappedGrid.deltaSec).toBeCloseTo(-0.025, 10);
    expect(snappedGrid.beatIndex).toBe(1);

    const missedGrid = snapTimeSecToBeatGrid(0.85, {
      bpm: 120,
      firstBeatSec: 0.125,
      toleranceSec: 0.08,
    });
    expect(missedGrid).toEqual({
      snappedTimeSec: 0.85,
      snapped: false,
      deltaSec: 0,
      beatIndex: -1,
    });

    // Observed cues take precedence when cuesSec is non-empty
    const snappedCue = snapTimeSecToBeatGrid(1.04, {
      bpm: 120,
      cuesSec: [0.1, 0.52, 1.07],
      toleranceSec: 0.05,
    });
    expect(snappedCue.snapped).toBe(true);
    expect(snappedCue.snappedTimeSec).toBeCloseTo(1.07, 10);
    expect(snappedCue.deltaSec).toBeCloseTo(0.03, 10);
    expect(snappedCue.beatIndex).toBe(2);
  });

  it('finds active cue indices within [timeSec - maxLookbackSec, timeSec] via binary search', () => {
    const cues = [0.1, 0.5, 1.0, 1.25, 1.5, 2.0, 3.0];
    expect(activeCueIndicesAtTime(cues, 1.5, 0.5)).toEqual([2, 3, 4]);
    expect(activeCueIndicesAtTime(cues, 0.05, 0.5)).toEqual([]);
    expect(activeCueIndicesAtTime(cues, 2.5, 0.4)).toEqual([]);
    expect(activeCueIndicesAtTime([], 1.0, 0.5)).toEqual([]);
  });
});

describe('beat-reactive closed-form visual envelopes & determinism', () => {
  it('evaluates attack/hold/release layer envelope and reducedMotion mode', () => {
    expect(evaluateLayerEnvelope(-0.01)).toEqual({
      active: false,
      intensity: 0,
      progress: 0,
      scale: 1,
    });

    const atPeak = evaluateLayerEnvelope(0.07);
    expect(atPeak.active).toBe(true);
    expect(atPeak.intensity).toBeCloseTo(1, 10);
    expect(atPeak.progress).toBeCloseTo(1 - Math.exp(-0.21), 10);
    expect(atPeak.scale).toBeCloseTo(1 + atPeak.progress * 0.25, 10);

    const midRelease = evaluateLayerEnvelope(0.42);
    expect(midRelease.active).toBe(true);
    expect(midRelease.intensity).toBeCloseTo(Math.pow(0.5, 1.5), 10);

    expect(evaluateLayerEnvelope(0.77)).toEqual({
      active: false,
      intensity: 0,
      progress: 0,
      scale: 1,
    });

    const reduced = evaluateLayerEnvelope(0.1, { reducedMotion: true });
    expect(reduced.active).toBe(true);
    expect(reduced.progress).toBe(0);
    expect(reduced.scale).toBe(1);
    expect(reduced.intensity).toBeGreaterThan(0);
  });

  it('produces bit-identical sampleBeatReaction outputs for out-of-order and sequential evaluation', () => {
    const envelope: BeatEnvelopeInputLike = {
      silent: false,
      hasBeatGrid: true,
      beatTimesUs: [125_000, 625_000, 1_125_000, 1_625_000],
      beatIntervalUs: 500_000,
      confidence: 0.94,
    };

    const sequentialTimes = [0, 0.125, 0.18, 0.375, 0.625, 0.72, 1.125, 1.5, 2.4];
    const shuffledTimes = [2.4, 0.625, 0, 1.125, 0.18, 1.5, 0.125, 0.72, 0.375];

    const seqMap = new Map(sequentialTimes.map((t) => [t, sampleBeatReaction(t, envelope)]));
    for (const t of shuffledTimes) {
      expect(sampleBeatReaction(t, envelope)).toEqual(seqMap.get(t));
    }

    // Before first beat (t = 0 < 0.125)
    expect(seqMap.get(0)).toEqual({
      pulse: 0,
      accent: 0,
      ripple: { active: false, progress: 0, opacity: 0, radiusScale: 1 },
      bloom: 1,
      opening: 0,
      beatIndex: -1,
      timeSinceBeatSec: null,
      progressToNextBeat: null,
    });

    // Exactly on first beat (t = 0.125)
    const onBeat = seqMap.get(0.125)!;
    expect(onBeat.beatIndex).toBe(0);
    expect(onBeat.timeSinceBeatSec).toBe(0);
    expect(onBeat.progressToNextBeat).toBe(0);
    expect(onBeat.pulse).toBeCloseTo(1, 10);
    expect(onBeat.accent).toBeCloseTo(1, 10);
    expect(onBeat.ripple).toEqual({ active: true, progress: 0, opacity: 1, radiusScale: 1 });
    expect(onBeat.bloom).toBeCloseTo(0.72, 10);
    expect(onBeat.opening).toBe(0);

    // Midpoint between beat 0 (0.125) and beat 1 (0.625)
    const mid = seqMap.get(0.375)!;
    expect(mid.beatIndex).toBe(0);
    expect(mid.timeSinceBeatSec).toBeCloseTo(0.25, 10);
    expect(mid.progressToNextBeat).toBeCloseTo(0.5, 10);
    expect(mid.pulse).toBe(0); // 0.25 >= default 0.24 pulseDurationSec
    expect(mid.ripple.active).toBe(true);
    expect(mid.ripple.progress).toBeCloseTo(0.25 / 0.65, 10);
    expect(mid.bloom).toBeCloseTo(1, 10);
    expect(mid.opening).toBeCloseTo(1 - Math.exp(-0.25 * 5), 10);

    // Raw TimeUs array with unit: 'us' matches envelope without onset strengths
    expect(sampleBeatReaction(0.18, envelope.beatTimesUs, { unit: 'us' })).toEqual(
      seqMap.get(0.18),
    );
  });

  it('handles silent, empty, and reducedMotion inputs safely', () => {
    const neutral = {
      pulse: 0,
      accent: 0,
      ripple: { active: false, progress: 0, opacity: 0, radiusScale: 1 },
      bloom: 1,
      opening: 0,
      beatIndex: -1,
      timeSinceBeatSec: null,
      progressToNextBeat: null,
    };

    expect(sampleBeatReaction(1.0, { silent: true, beatTimesUs: [0, 500_000] })).toEqual(neutral);
    expect(sampleBeatReaction(1.0, [])).toEqual(neutral);
    expect(sampleBeatReaction(Number.NaN, [0.5, 1.0])).toEqual(neutral);

    const reduced = sampleBeatReaction(0.55, [0.5, 1.0], { reducedMotion: true });
    expect(reduced.beatIndex).toBe(0);
    expect(reduced.accent).toBe(0);
    expect(reduced.ripple.active).toBe(true);
    expect(reduced.ripple.radiusScale).toBe(1);
    expect(reduced.ripple.opacity).toBeCloseTo(1 - 0.05 / 0.65, 10);
    expect(reduced.bloom).toBe(1);
    expect(reduced.opening).toBe(1);
    expect(reduced.pulse).toBeGreaterThan(0);
  });

  it('keeps browser ESM BEAT_REACTIVE_BROWSER_MODULE 100% parity with TS runtime and free of forbidden APIs', async () => {
    const tsSource = readFileSync(join(THIS_DIR, 'beat-reactive.ts'), 'utf8');
    for (const source of [tsSource, BEAT_REACTIVE_BROWSER_MODULE]) {
      expect(source).not.toMatch(/from\s+['"]node:/);
      expect(source).not.toMatch(/\bAudioContext\b|\bwebkitAudioContext\b|\bOfflineAudioContext\b/);
      expect(source).not.toMatch(/\bDate\.now\b|\bperformance\.now\b|\bMath\.random\b/);
    }

    const dataUrl = `data:text/javascript;base64,${Buffer.from(
      BEAT_REACTIVE_BROWSER_MODULE,
      'utf8',
    ).toString('base64')}`;
    const browserMod = (await import(dataUrl)) as Record<string, (...args: any[]) => any>;

    const expectedExports = [
      'beatTimesUsToSeconds',
      'extractCueSecondsFromEnvelope',
      'computeBeatGridPosition',
      'snapTimeSecToBeatGrid',
      'activeCueIndicesAtTime',
      'evaluateLayerEnvelope',
      'sampleBeatReaction',
    ];
    for (const name of expectedExports) {
      expect(typeof browserMod[name], `missing browser export ${name}`).toBe('function');
    }

    const envelope: BeatEnvelopeInputLike = {
      silent: false,
      hasBeatGrid: true,
      beatTimesUs: [125_000, 625_000, 1_125_000, 1_625_000],
      beatIntervalUs: 500_000,
      confidence: 0.92,
      onsets: [
        { sourceTimeUs: 125_000, strength: 0.95 },
        { sourceTimeUs: 625_000, strength: 0.65 },
        { sourceTimeUs: 1_125_000, strength: 0.8 },
        { sourceTimeUs: 1_625_000, strength: 0.7 },
      ],
    };

    expect(browserMod.beatTimesUsToSeconds!(envelope.beatTimesUs)).toEqual(
      beatTimesUsToSeconds(envelope.beatTimesUs),
    );
    expect(browserMod.extractCueSecondsFromEnvelope!(envelope)).toEqual(
      extractCueSecondsFromEnvelope(envelope),
    );
    expect(browserMod.computeBeatGridPosition!(1.4, { bpm: 120, firstBeatSec: 0.125 })).toEqual(
      computeBeatGridPosition(1.4, { bpm: 120, firstBeatSec: 0.125 }),
    );
    expect(
      browserMod.snapTimeSecToBeatGrid!(0.65, {
        bpm: 120,
        firstBeatSec: 0.125,
        toleranceSec: 0.08,
      }),
    ).toEqual(
      snapTimeSecToBeatGrid(0.65, {
        bpm: 120,
        firstBeatSec: 0.125,
        toleranceSec: 0.08,
      }),
    );
    expect(browserMod.activeCueIndicesAtTime!([0.125, 0.625, 1.125, 1.625], 1.2, 0.7)).toEqual(
      activeCueIndicesAtTime([0.125, 0.625, 1.125, 1.625], 1.2, 0.7),
    );
    expect(browserMod.evaluateLayerEnvelope!(0.15, { holdSec: 0.05 })).toEqual(
      evaluateLayerEnvelope(0.15, { holdSec: 0.05 }),
    );
    for (const t of [0, 0.125, 0.2, 0.65, 1.2, 1.8]) {
      expect(browserMod.sampleBeatReaction!(t, envelope)).toEqual(sampleBeatReaction(t, envelope));
      expect(browserMod.sampleBeatReaction!(t, envelope, { reducedMotion: true })).toEqual(
        sampleBeatReaction(t, envelope, { reducedMotion: true }),
      );
    }
  });
});
