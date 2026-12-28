/**
 * Deterministic, stateless `f(t)` beat-reactive math and visual reaction envelopes
 * for `openfilm-0.1` HTML scenes (`window.film.frame(t)`).
 *
 * Adapted from Google Creative Lab GemJam (`googlecreativelab/agent-skills`,
 * `gemjam/`, commit `837d0592e5c22efb611826f5cc3ddb150f5eae91`, Copyright 2026 Google LLC,
 * licensed under the Apache License, Version 2.0).
 *
 * Apache-2.0 Section 4 Notice of Modifications:
 * Re-authored for JOY Media as pure, zero-dependency, closed-form TypeScript and
 * browser ESM functions (`f(t)` with zero module-level mutable state, zero wall-clock
 * timers, and zero Web Audio APIs) from GemJam's `visual-stage.ts`, `gestures.ts`,
 * `audio-harmonic-analysis`, and `symbolic-midi-and-theory` patterns so out-of-order
 * parallel Chromium frame captures remain bit-identical to sequential playback.
 */

export interface BeatOnsetInputLike {
  readonly sourceTimeUs: number;
  readonly compositionTimeUs?: number | undefined;
  readonly strength?: number | undefined;
}

export interface BeatEnvelopeInputLike {
  readonly silent?: boolean | undefined;
  readonly hasBeatGrid?: boolean | undefined;
  readonly beatTimesUs: readonly number[];
  readonly compositionBeatTimesUs?: readonly number[] | undefined;
  readonly beatIntervalUs?: number | undefined;
  readonly compositionBeatIntervalUs?: number | undefined;
  readonly confidence?: number | undefined;
  readonly onsets?: readonly BeatOnsetInputLike[] | undefined;
}

export interface ExtractCueSecondsOptions {
  readonly useOnsetsFallback?: boolean | undefined;
}

export interface ExtractedBeatCues {
  readonly cuesSec: readonly number[];
  readonly strengths: readonly number[];
  readonly firstBeatSec: number | null;
  readonly bpm: number | null;
}

export interface BeatGridOptions {
  readonly bpm: number;
  readonly firstBeatSec?: number | undefined;
  readonly timeSignature?: readonly [number, number] | undefined;
}

export interface BeatGridPosition {
  readonly bpm: number;
  readonly firstBeatSec: number;
  readonly timeSignature: readonly [number, number];
  readonly secondsPerBeat: number;
  readonly beatsPerBar: number;
  readonly beat: number;
  readonly barIndex: number;
  readonly beatInBar: number;
  readonly beatPhase: number;
  readonly nearestBeatIndex: number;
  readonly nearestBeatSec: number;
}

export interface BeatSnapOptions extends BeatGridOptions {
  readonly toleranceSec?: number | undefined;
  readonly cuesSec?: readonly number[] | undefined;
}

export interface BeatSnapResult {
  readonly snappedTimeSec: number;
  readonly snapped: boolean;
  readonly deltaSec: number;
  readonly beatIndex: number;
}

export interface LayerEnvelopeOptions {
  readonly attackSec?: number | undefined;
  readonly holdSec?: number | undefined;
  readonly releaseSec?: number | undefined;
  readonly growth?: number | undefined;
  readonly reducedMotion?: boolean | undefined;
}

export interface LayerEnvelopeSample {
  readonly active: boolean;
  readonly intensity: number;
  readonly progress: number;
  readonly scale: number;
}

export interface BeatReactionOptions {
  readonly unit?: 'sec' | 'us' | undefined;
  readonly pulseDurationSec?: number | undefined;
  readonly rippleDurationSec?: number | undefined;
  readonly rippleSpread?: number | undefined;
  readonly decayRate?: number | undefined;
  readonly reducedMotion?: boolean | undefined;
  readonly useOnsetsFallback?: boolean | undefined;
}

export interface BeatRippleSample {
  readonly active: boolean;
  readonly progress: number;
  readonly opacity: number;
  readonly radiusScale: number;
}

export interface BeatReactionSample {
  readonly pulse: number;
  readonly accent: number;
  readonly ripple: BeatRippleSample;
  readonly bloom: number;
  readonly opening: number;
  readonly beatIndex: number;
  readonly timeSinceBeatSec: number | null;
  readonly progressToNextBeat: number | null;
}

const CUE_DEDUP_EPSILON_SEC = 1e-6;
const MIN_BPM = 20;
const MAX_BPM = 300;

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeStrength(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return clamp(value, 0, 1);
}

function sanitizeSortedSeconds(valuesSec: readonly number[]): number[] {
  const valid: number[] = [];
  for (let i = 0; i < valuesSec.length; i += 1) {
    const sec = valuesSec[i];
    if (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0) {
      valid.push(normalizeZero(sec));
    }
  }
  valid.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (let i = 0; i < valid.length; i += 1) {
    const sec = valid[i]!;
    if (deduped.length === 0 || sec - deduped[deduped.length - 1]! >= CUE_DEDUP_EPSILON_SEC) {
      deduped.push(sec);
    }
  }
  return deduped;
}

/**
 * Converts microsecond beat timestamps (`TimeUs`) to sorted, deduplicated seconds,
 * filtering out non-finite or negative entries and collapsing cues closer than `1e-6` s.
 */
export function beatTimesUsToSeconds(beatTimesUs: readonly number[]): number[] {
  if (!Array.isArray(beatTimesUs) || beatTimesUs.length === 0) return [];
  const seconds: number[] = [];
  for (let i = 0; i < beatTimesUs.length; i += 1) {
    const us = beatTimesUs[i];
    if (typeof us === 'number' && Number.isFinite(us) && us >= 0) {
      seconds.push(us / 1_000_000);
    }
  }
  return sanitizeSortedSeconds(seconds);
}

function lookupOnsetStrength(
  cueSec: number,
  onsets: readonly BeatOnsetInputLike[] | undefined,
): number {
  if (!Array.isArray(onsets) || onsets.length === 0) return 1;
  let matched = false;
  let bestStrength = 0;
  for (let i = 0; i < onsets.length; i += 1) {
    const onset = onsets[i];
    if (!onset) continue;
    const compUs = onset.compositionTimeUs;
    const srcUs = onset.sourceTimeUs;
    const compMatch =
      typeof compUs === 'number' &&
      Number.isFinite(compUs) &&
      compUs >= 0 &&
      Math.abs(compUs / 1_000_000 - cueSec) < CUE_DEDUP_EPSILON_SEC;
    const srcMatch =
      typeof srcUs === 'number' &&
      Number.isFinite(srcUs) &&
      srcUs >= 0 &&
      Math.abs(srcUs / 1_000_000 - cueSec) < CUE_DEDUP_EPSILON_SEC;
    if (compMatch || srcMatch) {
      matched = true;
      bestStrength = Math.max(bestStrength, normalizeStrength(onset.strength));
    }
  }
  return matched ? bestStrength : 1;
}

/**
 * Extracts normalized cue times (seconds), per-cue strengths, downbeat offset (`firstBeatSec`),
 * and conservative BPM from a `@joy-media/audio-core` `BeatEnvelopeEstimate`-shaped object.
 */
export function extractCueSecondsFromEnvelope(
  envelope: BeatEnvelopeInputLike,
  options: ExtractCueSecondsOptions = {},
): ExtractedBeatCues {
  if (!envelope || envelope.silent === true) {
    return { cuesSec: [], strengths: [], firstBeatSec: null, bpm: null };
  }

  const hasCompositionBeatTimes =
    Array.isArray(envelope.compositionBeatTimesUs) && envelope.compositionBeatTimesUs.length > 0;
  const preferredBeatUs = hasCompositionBeatTimes
    ? envelope.compositionBeatTimesUs!
    : (envelope.beatTimesUs ?? []);
  const beatCues = beatTimesUsToSeconds(preferredBeatUs);
  const cuesSec: number[] = [];
  const strengths: number[] = [];

  if (beatCues.length > 0) {
    for (let i = 0; i < beatCues.length; i += 1) {
      const cueSec = beatCues[i]!;
      cuesSec.push(cueSec);
      strengths.push(lookupOnsetStrength(cueSec, envelope.onsets));
    }
  } else if (options.useOnsetsFallback !== false && Array.isArray(envelope.onsets)) {
    const pairs: Array<{ readonly sec: number; readonly strength: number }> = [];
    for (let i = 0; i < envelope.onsets.length; i += 1) {
      const onset = envelope.onsets[i];
      if (!onset) continue;
      const rawUs = onset.compositionTimeUs ?? onset.sourceTimeUs;
      if (typeof rawUs === 'number' && Number.isFinite(rawUs) && rawUs >= 0) {
        pairs.push({
          sec: normalizeZero(rawUs / 1_000_000),
          strength: normalizeStrength(onset.strength),
        });
      }
    }
    pairs.sort((a, b) => a.sec - b.sec);
    for (let i = 0; i < pairs.length; i += 1) {
      const entry = pairs[i]!;
      const lastIdx = cuesSec.length - 1;
      if (lastIdx < 0 || entry.sec - cuesSec[lastIdx]! >= CUE_DEDUP_EPSILON_SEC) {
        cuesSec.push(entry.sec);
        strengths.push(entry.strength);
      } else {
        strengths[lastIdx] = Math.max(strengths[lastIdx]!, entry.strength);
      }
    }
  }

  const firstBeatSec = cuesSec.length > 0 ? cuesSec[0]! : null;
  const preferredIntervalUs =
    hasCompositionBeatTimes &&
    typeof envelope.compositionBeatIntervalUs === 'number' &&
    Number.isFinite(envelope.compositionBeatIntervalUs) &&
    envelope.compositionBeatIntervalUs > 0
      ? envelope.compositionBeatIntervalUs
      : envelope.beatIntervalUs;
  const bpm =
    envelope.hasBeatGrid !== false &&
    typeof preferredIntervalUs === 'number' &&
    Number.isFinite(preferredIntervalUs) &&
    preferredIntervalUs > 0
      ? 60_000_000 / preferredIntervalUs
      : null;

  return { cuesSec, strengths, firstBeatSec, bpm };
}

/**
 * Computes closed-form bar, beat-in-bar, phase, and nearest beat position at `timeSec`
 * anchored to `firstBeatSec` (downbeat offset).
 */
export function computeBeatGridPosition(
  timeSec: number,
  options: BeatGridOptions,
): BeatGridPosition {
  if (typeof timeSec !== 'number' || !Number.isFinite(timeSec)) {
    throw new RangeError('timeSec must be a finite number');
  }
  if (!options || typeof options.bpm !== 'number' || !Number.isFinite(options.bpm)) {
    throw new RangeError('options.bpm must be a finite number');
  }
  const bpm = clamp(options.bpm, MIN_BPM, MAX_BPM);
  const firstBeatSec = options.firstBeatSec ?? 0;
  if (typeof firstBeatSec !== 'number' || !Number.isFinite(firstBeatSec)) {
    throw new RangeError('options.firstBeatSec must be a finite number');
  }
  const rawSig = options.timeSignature ?? ([4, 4] as const);
  const numerator = rawSig[0];
  const denominator = rawSig[1];
  if (
    typeof numerator !== 'number' ||
    typeof denominator !== 'number' ||
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    throw new RangeError('options.timeSignature entries must be positive finite numbers');
  }

  const secondsPerBeat = 60 / bpm;
  const beatsPerBar = (numerator * 4) / denominator;
  const beat = normalizeZero((timeSec - firstBeatSec) / secondsPerBeat);
  const barIndex = normalizeZero(Math.floor(beat / beatsPerBar));
  let beatInBar = normalizeZero(((beat % beatsPerBar) + beatsPerBar) % beatsPerBar);
  if (beatInBar >= beatsPerBar) beatInBar = 0;
  let beatPhase = normalizeZero(((beat % 1) + 1) % 1);
  if (beatPhase >= 1) beatPhase = 0;
  const nearestBeatIndex = normalizeZero(Math.round(beat));
  const nearestBeatSec = normalizeZero(firstBeatSec + nearestBeatIndex * secondsPerBeat);

  return {
    bpm,
    firstBeatSec: normalizeZero(firstBeatSec),
    timeSignature: [numerator, denominator] as const,
    secondsPerBeat,
    beatsPerBar,
    beat,
    barIndex,
    beatInBar,
    beatPhase,
    nearestBeatIndex,
    nearestBeatSec,
  };
}

/**
 * Snaps `timeSec` to the nearest observed cue in `options.cuesSec` (when non-empty)
 * or to the nearest beat on the regular beat grid when within `toleranceSec` (default `0.08` s).
 */
export function snapTimeSecToBeatGrid(timeSec: number, options: BeatSnapOptions): BeatSnapResult {
  if (typeof timeSec !== 'number' || !Number.isFinite(timeSec)) {
    throw new RangeError('timeSec must be a finite number');
  }
  const toleranceSec = options.toleranceSec ?? 0.08;
  if (typeof toleranceSec !== 'number' || !Number.isFinite(toleranceSec) || toleranceSec < 0) {
    throw new RangeError('options.toleranceSec must be a finite non-negative number');
  }

  if (Array.isArray(options.cuesSec) && options.cuesSec.length > 0) {
    let bestIndex = -1;
    let bestCueSec = 0;
    let bestAbsDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < options.cuesSec.length; i += 1) {
      const cueSec = options.cuesSec[i];
      if (typeof cueSec !== 'number' || !Number.isFinite(cueSec)) continue;
      const absDelta = Math.abs(cueSec - timeSec);
      if (absDelta < bestAbsDelta) {
        bestAbsDelta = absDelta;
        bestCueSec = cueSec;
        bestIndex = i;
      }
    }
    if (bestIndex >= 0 && bestAbsDelta <= toleranceSec) {
      return {
        snappedTimeSec: normalizeZero(bestCueSec),
        snapped: true,
        deltaSec: normalizeZero(bestCueSec - timeSec),
        beatIndex: bestIndex,
      };
    }
    return {
      snappedTimeSec: normalizeZero(timeSec),
      snapped: false,
      deltaSec: 0,
      beatIndex: -1,
    };
  }

  const position = computeBeatGridPosition(timeSec, options);
  const deltaSec = normalizeZero(position.nearestBeatSec - timeSec);
  if (Math.abs(deltaSec) <= toleranceSec) {
    return {
      snappedTimeSec: position.nearestBeatSec,
      snapped: true,
      deltaSec,
      beatIndex: position.nearestBeatIndex,
    };
  }
  return {
    snappedTimeSec: normalizeZero(timeSec),
    snapped: false,
    deltaSec: 0,
    beatIndex: -1,
  };
}

/**
 * Returns indices into ascending `sortedCuesSec` whose cue times fall within
 * `[timeSec - maxLookbackSec, timeSec]` using binary search + early exit (`O(log N + k)`).
 */
export function activeCueIndicesAtTime(
  sortedCuesSec: readonly number[],
  timeSec: number,
  maxLookbackSec: number,
): number[] {
  if (
    !Array.isArray(sortedCuesSec) ||
    sortedCuesSec.length === 0 ||
    typeof timeSec !== 'number' ||
    !Number.isFinite(timeSec) ||
    typeof maxLookbackSec !== 'number' ||
    !Number.isFinite(maxLookbackSec) ||
    maxLookbackSec < 0
  ) {
    return [];
  }
  const minTimeSec = timeSec - maxLookbackSec;
  let lo = 0;
  let hi = sortedCuesSec.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedCuesSec[mid]! < minTimeSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const indices: number[] = [];
  for (let i = lo; i < sortedCuesSec.length; i += 1) {
    const cueSec = sortedCuesSec[i]!;
    if (cueSec > timeSec) break;
    indices.push(i);
  }
  return indices;
}

/**
 * Evaluates a closed-form attack / hold / release visual layer envelope at `ageSec`.
 * Adapted from GemJam `visual-stage.ts`.
 */
export function evaluateLayerEnvelope(
  ageSec: number,
  options: LayerEnvelopeOptions = {},
): LayerEnvelopeSample {
  if (typeof ageSec !== 'number' || !Number.isFinite(ageSec) || ageSec < 0) {
    return { active: false, intensity: 0, progress: 0, scale: 1 };
  }
  const attackSec = options.attackSec ?? 0.07;
  const holdSec = options.holdSec ?? 0;
  const releaseSec = options.releaseSec ?? 0.7;
  const growth = options.growth ?? 0.25;
  const reducedMotion = options.reducedMotion === true;

  const sustainEnd = attackSec + holdSec;
  const fade =
    releaseSec <= 0
      ? ageSec >= sustainEnd
        ? 1
        : 0
      : Math.max(0, (ageSec - sustainEnd) / releaseSec);
  if (fade >= 1) {
    return { active: false, intensity: 0, progress: 0, scale: 1 };
  }
  const attack = attackSec <= 0 ? 1 : Math.min(1, ageSec / attackSec);
  const intensity = normalizeZero(attack * Math.pow(1 - fade, 1.5));
  const progress = reducedMotion ? 0 : normalizeZero(1 - Math.exp(-3 * ageSec));
  const scale = 1 + progress * growth;

  return {
    active: true,
    intensity,
    progress,
    scale,
  };
}

function inactiveBeatReaction(): BeatReactionSample {
  return {
    pulse: 0,
    accent: 0,
    ripple: { active: false, progress: 0, opacity: 0, radiusScale: 1 },
    bloom: 1,
    opening: 0,
    beatIndex: -1,
    timeSinceBeatSec: null,
    progressToNextBeat: null,
  };
}

function isReadonlyNumberArray(
  value: readonly number[] | BeatEnvelopeInputLike,
): value is readonly number[] {
  return Array.isArray(value);
}

/**
 * Samples deterministic closed-form beat-reactive signals (`pulse`, `accent`, `ripple`,
 * `bloom`, `opening`, and beat timing metadata) at `timeSec`.
 *
 * Accepts either a numeric cue array (default unit `'sec'`; pass `{ unit: 'us' }` for
 * raw `TimeUs[]`) or a `BeatEnvelopeInputLike` object (microseconds automatically).
 */
export function sampleBeatReaction(
  timeSec: number,
  cuesOrEnvelope: readonly number[] | BeatEnvelopeInputLike,
  options: BeatReactionOptions = {},
): BeatReactionSample {
  if (typeof timeSec !== 'number' || !Number.isFinite(timeSec)) {
    return inactiveBeatReaction();
  }

  let cuesSec: readonly number[];
  let strengths: readonly number[];
  if (isReadonlyNumberArray(cuesOrEnvelope)) {
    const unit = options.unit ?? 'sec';
    cuesSec =
      unit === 'us' ? beatTimesUsToSeconds(cuesOrEnvelope) : sanitizeSortedSeconds(cuesOrEnvelope);
    strengths = cuesSec.map(() => 1);
  } else if (cuesOrEnvelope && typeof cuesOrEnvelope === 'object') {
    const extracted = extractCueSecondsFromEnvelope(cuesOrEnvelope, {
      useOnsetsFallback: options.useOnsetsFallback,
    });
    cuesSec = extracted.cuesSec;
    strengths = extracted.strengths;
  } else {
    return inactiveBeatReaction();
  }

  if (cuesSec.length === 0) {
    return inactiveBeatReaction();
  }

  // Binary search for latest cue <= timeSec
  let lo = 0;
  let hi = cuesSec.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cuesSec[mid]! <= timeSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const beatIndex = lo - 1;
  if (beatIndex < 0) {
    return inactiveBeatReaction();
  }

  const pulseDurationSec = options.pulseDurationSec ?? 0.24;
  const rippleDurationSec = options.rippleDurationSec ?? 0.65;
  const rippleSpread = options.rippleSpread ?? 0.24;
  const decayRate = options.decayRate ?? 10;
  const reducedMotion = options.reducedMotion === true;

  const latestCueSec = cuesSec[beatIndex]!;
  const latestHitAge = normalizeZero(Math.max(0, timeSec - latestCueSec));
  const progressToNextBeat =
    beatIndex + 1 < cuesSec.length
      ? (() => {
          const span = cuesSec[beatIndex + 1]! - latestCueSec;
          return span > 0 ? clamp((timeSec - latestCueSec) / span, 0, 1) : 0;
        })()
      : null;

  const accentLookback = decayRate > 0 ? Math.min(30, 16 / decayRate) : Number.POSITIVE_INFINITY;
  const maxWindow = Math.max(pulseDurationSec, rippleDurationSec, accentLookback);

  let pulse = 0;
  let accent = 0;
  if (Number.isFinite(maxWindow)) {
    const activeIndices = activeCueIndicesAtTime(cuesSec, timeSec, maxWindow);
    for (let i = 0; i < activeIndices.length; i += 1) {
      const idx = activeIndices[i]!;
      const hitAge = Math.max(0, timeSec - cuesSec[idx]!);
      const strength = strengths[idx] ?? 1;
      if (pulseDurationSec > 0 && hitAge < pulseDurationSec) {
        const candidatePulse = Math.pow(Math.max(0, 1 - hitAge / pulseDurationSec), 1.5) * strength;
        if (candidatePulse > pulse) pulse = candidatePulse;
      }
      const candidateAccent = (reducedMotion ? 0 : Math.exp(-decayRate * hitAge)) * strength;
      if (candidateAccent > accent) accent = candidateAccent;
    }
  } else {
    for (let idx = 0; idx <= beatIndex; idx += 1) {
      const hitAge = Math.max(0, timeSec - cuesSec[idx]!);
      const strength = strengths[idx] ?? 1;
      if (pulseDurationSec > 0 && hitAge < pulseDurationSec) {
        const candidatePulse = Math.pow(Math.max(0, 1 - hitAge / pulseDurationSec), 1.5) * strength;
        if (candidatePulse > pulse) pulse = candidatePulse;
      }
      const candidateAccent = (reducedMotion ? 0 : Math.exp(-decayRate * hitAge)) * strength;
      if (candidateAccent > accent) accent = candidateAccent;
    }
  }

  const rippleActive = rippleDurationSec > 0 && latestHitAge < rippleDurationSec;
  const rippleProgress = rippleActive ? clamp(latestHitAge / rippleDurationSec, 0, 1) : 0;
  const ripple: BeatRippleSample = {
    active: rippleActive,
    progress: normalizeZero(rippleProgress),
    opacity: rippleActive ? normalizeZero(1 - rippleProgress) : 0,
    radiusScale: rippleActive ? 1 + (reducedMotion ? 0 : rippleProgress * rippleSpread) : 1,
  };

  const bloom = reducedMotion ? 1 : 0.72 + 0.28 * Math.min(1, latestHitAge / 0.09);
  const opening = reducedMotion ? 1 : normalizeZero(1 - Math.exp(-latestHitAge * 5));

  return {
    pulse: normalizeZero(pulse),
    accent: normalizeZero(accent),
    ripple,
    bloom,
    opening,
    beatIndex,
    timeSinceBeatSec: latestHitAge,
    progressToNextBeat: progressToNextBeat === null ? null : normalizeZero(progressToNextBeat),
  };
}

/**
 * Self-contained, zero-dependency ES2022 module served at `/__joy/libs/beat-reactive.js`
 * (and aliases `/__joy/libs/beat-reactive.mjs`, `/__joy/libs/beat-reactive/index.js`).
 * Exports the exact 7 deterministic beat-reactive functions with identical math to the
 * TypeScript runtime above.
 */
export const BEAT_REACTIVE_BROWSER_MODULE = `/**
 * JOY Media offline virtual module: /__joy/libs/beat-reactive.js
 * Deterministic stateless f(t) beat-reactive math for openfilm-0.1 HTML scenes.
 *
 * Adapted from Google Creative Lab GemJam (googlecreativelab/agent-skills,
 * gemjam/, commit 837d0592e5c22efb611826f5cc3ddb150f5eae91, Copyright 2026 Google LLC,
 * Apache License, Version 2.0). Re-authored as pure closed-form ES2022 functions
 * with zero mutable state, zero wall-clock APIs, and zero Web Audio APIs.
 */

const CUE_DEDUP_EPSILON_SEC = 1e-6;
const MIN_BPM = 20;
const MAX_BPM = 300;

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeStrength(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return clamp(value, 0, 1);
}

function sanitizeSortedSeconds(valuesSec) {
  const valid = [];
  for (let i = 0; i < valuesSec.length; i += 1) {
    const sec = valuesSec[i];
    if (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0) {
      valid.push(normalizeZero(sec));
    }
  }
  valid.sort((a, b) => a - b);
  const deduped = [];
  for (let i = 0; i < valid.length; i += 1) {
    const sec = valid[i];
    if (deduped.length === 0 || sec - deduped[deduped.length - 1] >= CUE_DEDUP_EPSILON_SEC) {
      deduped.push(sec);
    }
  }
  return deduped;
}

export function beatTimesUsToSeconds(beatTimesUs) {
  if (!Array.isArray(beatTimesUs) || beatTimesUs.length === 0) return [];
  const seconds = [];
  for (let i = 0; i < beatTimesUs.length; i += 1) {
    const us = beatTimesUs[i];
    if (typeof us === 'number' && Number.isFinite(us) && us >= 0) {
      seconds.push(us / 1_000_000);
    }
  }
  return sanitizeSortedSeconds(seconds);
}

function lookupOnsetStrength(cueSec, onsets) {
  if (!Array.isArray(onsets) || onsets.length === 0) return 1;
  let matched = false;
  let bestStrength = 0;
  for (let i = 0; i < onsets.length; i += 1) {
    const onset = onsets[i];
    if (!onset) continue;
    const compUs = onset.compositionTimeUs;
    const srcUs = onset.sourceTimeUs;
    const compMatch =
      typeof compUs === 'number' &&
      Number.isFinite(compUs) &&
      compUs >= 0 &&
      Math.abs(compUs / 1_000_000 - cueSec) < CUE_DEDUP_EPSILON_SEC;
    const srcMatch =
      typeof srcUs === 'number' &&
      Number.isFinite(srcUs) &&
      srcUs >= 0 &&
      Math.abs(srcUs / 1_000_000 - cueSec) < CUE_DEDUP_EPSILON_SEC;
    if (compMatch || srcMatch) {
      matched = true;
      bestStrength = Math.max(bestStrength, normalizeStrength(onset.strength));
    }
  }
  return matched ? bestStrength : 1;
}

export function extractCueSecondsFromEnvelope(envelope, options = {}) {
  if (!envelope || envelope.silent === true) {
    return { cuesSec: [], strengths: [], firstBeatSec: null, bpm: null };
  }

  const hasCompositionBeatTimes =
    Array.isArray(envelope.compositionBeatTimesUs) && envelope.compositionBeatTimesUs.length > 0;
  const preferredBeatUs = hasCompositionBeatTimes
    ? envelope.compositionBeatTimesUs
    : (envelope.beatTimesUs ?? []);
  const beatCues = beatTimesUsToSeconds(preferredBeatUs);
  const cuesSec = [];
  const strengths = [];

  if (beatCues.length > 0) {
    for (let i = 0; i < beatCues.length; i += 1) {
      const cueSec = beatCues[i];
      cuesSec.push(cueSec);
      strengths.push(lookupOnsetStrength(cueSec, envelope.onsets));
    }
  } else if (options.useOnsetsFallback !== false && Array.isArray(envelope.onsets)) {
    const pairs = [];
    for (let i = 0; i < envelope.onsets.length; i += 1) {
      const onset = envelope.onsets[i];
      if (!onset) continue;
      const rawUs = onset.compositionTimeUs ?? onset.sourceTimeUs;
      if (typeof rawUs === 'number' && Number.isFinite(rawUs) && rawUs >= 0) {
        pairs.push({
          sec: normalizeZero(rawUs / 1_000_000),
          strength: normalizeStrength(onset.strength),
        });
      }
    }
    pairs.sort((a, b) => a.sec - b.sec);
    for (let i = 0; i < pairs.length; i += 1) {
      const entry = pairs[i];
      const lastIdx = cuesSec.length - 1;
      if (lastIdx < 0 || entry.sec - cuesSec[lastIdx] >= CUE_DEDUP_EPSILON_SEC) {
        cuesSec.push(entry.sec);
        strengths.push(entry.strength);
      } else {
        strengths[lastIdx] = Math.max(strengths[lastIdx], entry.strength);
      }
    }
  }

  const firstBeatSec = cuesSec.length > 0 ? cuesSec[0] : null;
  const preferredIntervalUs =
    hasCompositionBeatTimes &&
    typeof envelope.compositionBeatIntervalUs === 'number' &&
    Number.isFinite(envelope.compositionBeatIntervalUs) &&
    envelope.compositionBeatIntervalUs > 0
      ? envelope.compositionBeatIntervalUs
      : envelope.beatIntervalUs;
  const bpm =
    envelope.hasBeatGrid !== false &&
    typeof preferredIntervalUs === 'number' &&
    Number.isFinite(preferredIntervalUs) &&
    preferredIntervalUs > 0
      ? 60_000_000 / preferredIntervalUs
      : null;

  return { cuesSec, strengths, firstBeatSec, bpm };
}

export function computeBeatGridPosition(timeSec, options) {
  if (typeof timeSec !== 'number' || !Number.isFinite(timeSec)) {
    throw new RangeError('timeSec must be a finite number');
  }
  if (!options || typeof options.bpm !== 'number' || !Number.isFinite(options.bpm)) {
    throw new RangeError('options.bpm must be a finite number');
  }
  const bpm = clamp(options.bpm, MIN_BPM, MAX_BPM);
  const firstBeatSec = options.firstBeatSec ?? 0;
  if (typeof firstBeatSec !== 'number' || !Number.isFinite(firstBeatSec)) {
    throw new RangeError('options.firstBeatSec must be a finite number');
  }
  const rawSig = options.timeSignature ?? [4, 4];
  const numerator = rawSig[0];
  const denominator = rawSig[1];
  if (
    typeof numerator !== 'number' ||
    typeof denominator !== 'number' ||
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    throw new RangeError('options.timeSignature entries must be positive finite numbers');
  }

  const secondsPerBeat = 60 / bpm;
  const beatsPerBar = (numerator * 4) / denominator;
  const beat = normalizeZero((timeSec - firstBeatSec) / secondsPerBeat);
  const barIndex = normalizeZero(Math.floor(beat / beatsPerBar));
  let beatInBar = normalizeZero(((beat % beatsPerBar) + beatsPerBar) % beatsPerBar);
  if (beatInBar >= beatsPerBar) beatInBar = 0;
  let beatPhase = normalizeZero(((beat % 1) + 1) % 1);
  if (beatPhase >= 1) beatPhase = 0;
  const nearestBeatIndex = normalizeZero(Math.round(beat));
  const nearestBeatSec = normalizeZero(firstBeatSec + nearestBeatIndex * secondsPerBeat);

  return {
    bpm,
    firstBeatSec: normalizeZero(firstBeatSec),
    timeSignature: [numerator, denominator],
    secondsPerBeat,
    beatsPerBar,
    beat,
    barIndex,
    beatInBar,
    beatPhase,
    nearestBeatIndex,
    nearestBeatSec,
  };
}

export function snapTimeSecToBeatGrid(timeSec, options) {
  if (typeof timeSec !== 'number' || !Number.isFinite(timeSec)) {
    throw new RangeError('timeSec must be a finite number');
  }
  const toleranceSec = options.toleranceSec ?? 0.08;
  if (typeof toleranceSec !== 'number' || !Number.isFinite(toleranceSec) || toleranceSec < 0) {
    throw new RangeError('options.toleranceSec must be a finite non-negative number');
  }

  if (Array.isArray(options.cuesSec) && options.cuesSec.length > 0) {
    let bestIndex = -1;
    let bestCueSec = 0;
    let bestAbsDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < options.cuesSec.length; i += 1) {
      const cueSec = options.cuesSec[i];
      if (typeof cueSec !== 'number' || !Number.isFinite(cueSec)) continue;
      const absDelta = Math.abs(cueSec - timeSec);
      if (absDelta < bestAbsDelta) {
        bestAbsDelta = absDelta;
        bestCueSec = cueSec;
        bestIndex = i;
      }
    }
    if (bestIndex >= 0 && bestAbsDelta <= toleranceSec) {
      return {
        snappedTimeSec: normalizeZero(bestCueSec),
        snapped: true,
        deltaSec: normalizeZero(bestCueSec - timeSec),
        beatIndex: bestIndex,
      };
    }
    return {
      snappedTimeSec: normalizeZero(timeSec),
      snapped: false,
      deltaSec: 0,
      beatIndex: -1,
    };
  }

  const position = computeBeatGridPosition(timeSec, options);
  const deltaSec = normalizeZero(position.nearestBeatSec - timeSec);
  if (Math.abs(deltaSec) <= toleranceSec) {
    return {
      snappedTimeSec: position.nearestBeatSec,
      snapped: true,
      deltaSec,
      beatIndex: position.nearestBeatIndex,
    };
  }
  return {
    snappedTimeSec: normalizeZero(timeSec),
    snapped: false,
    deltaSec: 0,
    beatIndex: -1,
  };
}

export function activeCueIndicesAtTime(sortedCuesSec, timeSec, maxLookbackSec) {
  if (
    !Array.isArray(sortedCuesSec) ||
    sortedCuesSec.length === 0 ||
    typeof timeSec !== 'number' ||
    !Number.isFinite(timeSec) ||
    typeof maxLookbackSec !== 'number' ||
    !Number.isFinite(maxLookbackSec) ||
    maxLookbackSec < 0
  ) {
    return [];
  }
  const minTimeSec = timeSec - maxLookbackSec;
  let lo = 0;
  let hi = sortedCuesSec.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedCuesSec[mid] < minTimeSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const indices = [];
  for (let i = lo; i < sortedCuesSec.length; i += 1) {
    const cueSec = sortedCuesSec[i];
    if (cueSec > timeSec) break;
    indices.push(i);
  }
  return indices;
}

export function evaluateLayerEnvelope(ageSec, options = {}) {
  if (typeof ageSec !== 'number' || !Number.isFinite(ageSec) || ageSec < 0) {
    return { active: false, intensity: 0, progress: 0, scale: 1 };
  }
  const attackSec = options.attackSec ?? 0.07;
  const holdSec = options.holdSec ?? 0;
  const releaseSec = options.releaseSec ?? 0.7;
  const growth = options.growth ?? 0.25;
  const reducedMotion = options.reducedMotion === true;

  const sustainEnd = attackSec + holdSec;
  const fade =
    releaseSec <= 0 ? (ageSec >= sustainEnd ? 1 : 0) : Math.max(0, (ageSec - sustainEnd) / releaseSec);
  if (fade >= 1) {
    return { active: false, intensity: 0, progress: 0, scale: 1 };
  }
  const attack = attackSec <= 0 ? 1 : Math.min(1, ageSec / attackSec);
  const intensity = normalizeZero(attack * Math.pow(1 - fade, 1.5));
  const progress = reducedMotion ? 0 : normalizeZero(1 - Math.exp(-3 * ageSec));
  const scale = 1 + progress * growth;

  return {
    active: true,
    intensity,
    progress,
    scale,
  };
}

function inactiveBeatReaction() {
  return {
    pulse: 0,
    accent: 0,
    ripple: { active: false, progress: 0, opacity: 0, radiusScale: 1 },
    bloom: 1,
    opening: 0,
    beatIndex: -1,
    timeSinceBeatSec: null,
    progressToNextBeat: null,
  };
}

export function sampleBeatReaction(timeSec, cuesOrEnvelope, options = {}) {
  if (typeof timeSec !== 'number' || !Number.isFinite(timeSec)) {
    return inactiveBeatReaction();
  }

  let cuesSec;
  let strengths;
  if (Array.isArray(cuesOrEnvelope)) {
    const unit = options.unit ?? 'sec';
    cuesSec =
      unit === 'us'
        ? beatTimesUsToSeconds(cuesOrEnvelope)
        : sanitizeSortedSeconds(cuesOrEnvelope);
    strengths = cuesSec.map(() => 1);
  } else if (cuesOrEnvelope && typeof cuesOrEnvelope === 'object') {
    const extracted = extractCueSecondsFromEnvelope(cuesOrEnvelope, {
      useOnsetsFallback: options.useOnsetsFallback,
    });
    cuesSec = extracted.cuesSec;
    strengths = extracted.strengths;
  } else {
    return inactiveBeatReaction();
  }

  if (cuesSec.length === 0) {
    return inactiveBeatReaction();
  }

  let lo = 0;
  let hi = cuesSec.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cuesSec[mid] <= timeSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const beatIndex = lo - 1;
  if (beatIndex < 0) {
    return inactiveBeatReaction();
  }

  const pulseDurationSec = options.pulseDurationSec ?? 0.24;
  const rippleDurationSec = options.rippleDurationSec ?? 0.65;
  const rippleSpread = options.rippleSpread ?? 0.24;
  const decayRate = options.decayRate ?? 10;
  const reducedMotion = options.reducedMotion === true;

  const latestCueSec = cuesSec[beatIndex];
  const latestHitAge = normalizeZero(Math.max(0, timeSec - latestCueSec));
  const progressToNextBeat =
    beatIndex + 1 < cuesSec.length
      ? (() => {
          const span = cuesSec[beatIndex + 1] - latestCueSec;
          return span > 0 ? clamp((timeSec - latestCueSec) / span, 0, 1) : 0;
        })()
      : null;

  const accentLookback = decayRate > 0 ? Math.min(30, 16 / decayRate) : Number.POSITIVE_INFINITY;
  const maxWindow = Math.max(pulseDurationSec, rippleDurationSec, accentLookback);

  let pulse = 0;
  let accent = 0;
  if (Number.isFinite(maxWindow)) {
    const activeIndices = activeCueIndicesAtTime(cuesSec, timeSec, maxWindow);
    for (let i = 0; i < activeIndices.length; i += 1) {
      const idx = activeIndices[i];
      const hitAge = Math.max(0, timeSec - cuesSec[idx]);
      const strength = strengths[idx] ?? 1;
      if (pulseDurationSec > 0 && hitAge < pulseDurationSec) {
        const candidatePulse = Math.pow(Math.max(0, 1 - hitAge / pulseDurationSec), 1.5) * strength;
        if (candidatePulse > pulse) pulse = candidatePulse;
      }
      const candidateAccent = (reducedMotion ? 0 : Math.exp(-decayRate * hitAge)) * strength;
      if (candidateAccent > accent) accent = candidateAccent;
    }
  } else {
    for (let idx = 0; idx <= beatIndex; idx += 1) {
      const hitAge = Math.max(0, timeSec - cuesSec[idx]);
      const strength = strengths[idx] ?? 1;
      if (pulseDurationSec > 0 && hitAge < pulseDurationSec) {
        const candidatePulse = Math.pow(Math.max(0, 1 - hitAge / pulseDurationSec), 1.5) * strength;
        if (candidatePulse > pulse) pulse = candidatePulse;
      }
      const candidateAccent = (reducedMotion ? 0 : Math.exp(-decayRate * hitAge)) * strength;
      if (candidateAccent > accent) accent = candidateAccent;
    }
  }

  const rippleActive = rippleDurationSec > 0 && latestHitAge < rippleDurationSec;
  const rippleProgress = rippleActive ? clamp(latestHitAge / rippleDurationSec, 0, 1) : 0;
  const ripple = {
    active: rippleActive,
    progress: normalizeZero(rippleProgress),
    opacity: rippleActive ? normalizeZero(1 - rippleProgress) : 0,
    radiusScale: rippleActive ? 1 + (reducedMotion ? 0 : rippleProgress * rippleSpread) : 1,
  };

  const bloom = reducedMotion ? 1 : 0.72 + 0.28 * Math.min(1, latestHitAge / 0.09);
  const opening = reducedMotion ? 1 : normalizeZero(1 - Math.exp(-latestHitAge * 5));

  return {
    pulse: normalizeZero(pulse),
    accent: normalizeZero(accent),
    ripple,
    bloom,
    opening,
    beatIndex,
    timeSinceBeatSec: latestHitAge,
    progressToNextBeat: progressToNextBeat === null ? null : normalizeZero(progressToNextBeat),
  };
}
`;
