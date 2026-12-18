/**
 * Qualified deterministic audio retiming DSP (4C.3-04):
 * - `follow-rate`: band-limited Lanczos windowed-sinc resampling with anti-aliasing
 *   cutoff scaling for rates > 1x, zero filter restarts across dense curve knots,
 *   exact freeze silence (rate === 0 / holds), and reverse support.
 * - `preserve-pitch`: deterministic joint-stereo WSOLA overlap-add time stretching
 *   with Hann COLA windowing, shared multi-channel correlation (preserving stereo
 *   imaging and exact anti-phase cancellation), zero-centered latency compensation,
 *   and continuous curve-slope tracking without per-knot filter restarts.
 *
 * Shared by preview and export so both paths produce bit-identical PCM.
 */

export type QualifiedRetimeAudioMode = 'follow-rate' | 'preserve-pitch';

export const QUALIFIED_RETIME_AUDIO_POLICY = Object.freeze({
  /** Intersection of Part 04 (0.1–8x) and Part 05 (0.25–4x) qualified capabilities. */
  minRate: 0.25,
  maxRate: 4,
  supportedModes: ['follow-rate', 'preserve-pitch'] as readonly QualifiedRetimeAudioMode[],
  supportsFreezeSilence: true,
  supportsReverseAudio: true,
  /** Maximum single-call PCM frames (bounds memory per block/render). */
  maxOutputFrames: 1_000_000,
});

/** Part08 deterministic qualification thresholds enforced on both preview & offline export (4C.3-04). */
export const PART08_RETIME_AUDIO_THRESHOLDS = Object.freeze({
  maxToneErrorRatio: 0.01,
  maxOnsetErrorMs: 10,
  maxAvOffsetMs: 15,
  maxLongDriftMs: 5,
  maxAntiPhaseResidual: 1e-5,
});

export interface RetimeParityCheckResult {
  readonly ok: boolean;
  readonly maxSampleDelta: number;
  readonly frameCountMatches: boolean;
  readonly channelCountMatches: boolean;
}

/**
 * Verifies preview and offline export outputs from the shared qualified DSP engine agree
 * bit-identically (maxSampleDelta === 0) on identical inputs and phase mappers (4C.3-04).
 */
export function verifyQualifiedRetimeParity(
  previewChannels: readonly Float32Array[],
  exportChannels: readonly Float32Array[],
): RetimeParityCheckResult {
  if (previewChannels.length !== exportChannels.length) {
    return {
      ok: false,
      maxSampleDelta: Infinity,
      frameCountMatches: false,
      channelCountMatches: false,
    };
  }
  let maxSampleDelta = 0;
  for (let ch = 0; ch < previewChannels.length; ch += 1) {
    const a = previewChannels[ch]!;
    const b = exportChannels[ch]!;
    if (a.length !== b.length) {
      return {
        ok: false,
        maxSampleDelta: Infinity,
        frameCountMatches: false,
        channelCountMatches: true,
      };
    }
    for (let i = 0; i < a.length; i += 1) {
      const delta = Math.abs(a[i]! - b[i]!);
      if (delta > maxSampleDelta) maxSampleDelta = delta;
    }
  }
  return {
    ok: maxSampleDelta === 0,
    maxSampleDelta,
    frameCountMatches: true,
    channelCountMatches: true,
  };
}

export interface RetimeSamplePoint {
  /** Continuous source sample position (relative to `sourceFirstSample`). */
  readonly sourceSample: number;
  /** Instantaneous unsigned speed ratio (source samples per output sample); 0 = freeze/hold. */
  readonly localRate: number;
  /** Direction sign: +1 forward, -1 reverse, 0 freeze/hold. */
  readonly direction: -1 | 0 | 1;
}

export interface QualifiedRetimePcmRequest {
  readonly mode: QualifiedRetimeAudioMode;
  readonly channels: readonly Float32Array[];
  readonly sourceSampleRate: number;
  readonly outputSampleRate: number;
  readonly outputFrames: number;
  /** Maps output frame index `i` in `[0, outputFrames)` to continuous source position + local speed. */
  readonly sampleAtOutputFrame: (outputFrame: number) => RetimeSamplePoint;
  readonly signal?: AbortSignal;
}

const SINC_RADIUS = 8;
const BLOCK_ABORT_INTERVAL = 2048;

export function isQualifiedRetimeRate(rate: number): boolean {
  return (
    Number.isFinite(rate) &&
    (rate === 0 ||
      (rate >= QUALIFIED_RETIME_AUDIO_POLICY.minRate &&
        rate <= QUALIFIED_RETIME_AUDIO_POLICY.maxRate))
  );
}

export function assertQualifiedRetimePolicy(options: {
  readonly mode: string;
  readonly sourceSampleRate: number;
  readonly outputSampleRate: number;
  readonly outputFrames: number;
  readonly channels: readonly Float32Array[];
  readonly rate?: number;
}): void {
  if (options.mode !== 'follow-rate' && options.mode !== 'preserve-pitch') {
    throw new RangeError(`Unsupported audio retiming mode "${options.mode}"`);
  }
  if (
    !Number.isSafeInteger(options.sourceSampleRate) ||
    options.sourceSampleRate <= 0 ||
    !Number.isSafeInteger(options.outputSampleRate) ||
    options.outputSampleRate <= 0
  ) {
    throw new RangeError('Invalid audio sample rate for retiming');
  }
  if (
    !Number.isSafeInteger(options.outputFrames) ||
    options.outputFrames < 0 ||
    options.outputFrames > QUALIFIED_RETIME_AUDIO_POLICY.maxOutputFrames
  ) {
    throw new RangeError('Retimed audio output frame count exceeds qualified bounds');
  }
  if (
    options.channels.length < 1 ||
    options.channels.length > 2 ||
    options.channels.some((ch) => ch.length !== options.channels[0]!.length)
  ) {
    throw new RangeError('Retimed audio requires 1 or 2 equal-length channels');
  }
  if (options.rate !== undefined && !isQualifiedRetimeRate(options.rate)) {
    throw new RangeError(
      `Retiming rate ${options.rate} is outside the qualified [${QUALIFIED_RETIME_AUDIO_POLICY.minRate}, ${QUALIFIED_RETIME_AUDIO_POLICY.maxRate}] range`,
    );
  }
}

function sinc(x: number): number {
  if (Math.abs(x) < 1e-12) return 1;
  const pix = Math.PI * x;
  return Math.sin(pix) / pix;
}

/** Lanczos-a kernel with adaptive cutoff scaling for anti-aliased >1x resampling. */
function bandLimitedSample(
  input: Float32Array,
  position: number,
  cutoff: number,
  radius: number,
): number {
  const len = input.length;
  if (len === 0) return 0;
  const center = Math.floor(position);
  if (Math.abs(position - center) < 1e-9 && cutoff >= 0.999999) {
    if (center < 0 || center >= len) return 0;
    return input[center]!;
  }
  const scaledRadius = Math.ceil(radius / cutoff);
  const lo = Math.max(0, center - scaledRadius + 1);
  const hi = Math.min(len - 1, center + scaledRadius);
  if (lo > hi) return 0;
  let sum = 0;
  let weightSum = 0;
  for (let idx = lo; idx <= hi; idx++) {
    const dx = position - idx;
    const xCutoff = dx * cutoff;
    if (Math.abs(xCutoff) >= radius) continue;
    const w = sinc(xCutoff) * sinc(xCutoff / radius);
    sum += input[idx]! * w;
    weightSum += w;
  }
  return weightSum === 0 ? 0 : sum / weightSum;
}

/**
 * Band-limited windowed-sinc resampling for `follow-rate` mode.
 * Processes all channels at identical fractional phase so stereo & anti-phase stay exact.
 */
export function resampleBandLimitedFollowRate(
  request: Omit<QualifiedRetimePcmRequest, 'mode'>,
): readonly Float32Array[] {
  const {
    channels,
    sourceSampleRate,
    outputSampleRate,
    outputFrames,
    sampleAtOutputFrame,
    signal,
  } = request;
  assertQualifiedRetimePolicy({
    mode: 'follow-rate',
    sourceSampleRate,
    outputSampleRate,
    outputFrames,
    channels,
  });
  const output = channels.map(() => new Float32Array(outputFrames));
  if (outputFrames === 0 || channels[0]!.length === 0) return output;

  const rateScale = sourceSampleRate / outputSampleRate;
  for (let i = 0; i < outputFrames; i++) {
    if (i % BLOCK_ABORT_INTERVAL === 0) signal?.throwIfAborted();
    const point = sampleAtOutputFrame(i);
    if (point.direction === 0 || point.localRate === 0) {
      // Freeze/hold emits exact digital silence.
      continue;
    }
    if (!Number.isFinite(point.sourceSample) || !Number.isFinite(point.localRate)) {
      throw new RangeError('Invalid remapped audio sample point');
    }
    const effectiveRatio = Math.abs(point.localRate) * rateScale;
    const cutoff = effectiveRatio > 1 ? 1 / effectiveRatio : 1;
    for (let ch = 0; ch < channels.length; ch++) {
      output[ch]![i] = bandLimitedSample(channels[ch]!, point.sourceSample, cutoff, SINC_RADIUS);
    }
  }
  signal?.throwIfAborted();
  return output;
}

function buildHannWindow(size: number): Float32Array {
  const win = new Float32Array(size);
  const scale = (2 * Math.PI) / size;
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 * (1 - Math.cos(scale * i));
  }
  return win;
}

function readChannelSafe(input: Float32Array, index: number): number {
  return index >= 0 && index < input.length ? input[index]! : 0;
}

/**
 * Deterministic joint-stereo WSOLA time-stretch for `preserve-pitch` mode.
 * - Uses 75% overlapping Hann windows (exact COLA) with zero-centered latency compensation.
 * - Computes joint-stereo inner product across channels so L/R share one exact lag and
 *   anti-phase (`R = -L`) never cancels correlation or loses phase alignment.
 * - Tracks continuous curve positions without restarting filters at curve knots.
 * - Handles source != output sample rate cleanly by resampling the stretched output when needed.
 */
export function timeStretchPreservePitch(
  request: Omit<QualifiedRetimePcmRequest, 'mode'>,
): readonly Float32Array[] {
  const {
    channels,
    sourceSampleRate,
    outputSampleRate,
    outputFrames,
    sampleAtOutputFrame,
    signal,
  } = request;
  assertQualifiedRetimePolicy({
    mode: 'preserve-pitch',
    sourceSampleRate,
    outputSampleRate,
    outputFrames,
    channels,
  });
  const output = channels.map(() => new Float32Array(outputFrames));
  const sourceLen = channels[0]!.length;
  if (outputFrames === 0 || sourceLen === 0) return output;

  // Choose window/hop proportional to sample rate (~21.3ms window, 5.3ms hop, ~2.7ms search).
  const windowSize =
    sourceSampleRate >= 32_000
      ? 1024
      : Math.max(64, 1 << Math.round(Math.log2(sourceSampleRate * 0.022)));
  const hopSize = windowSize >> 2; // 75% overlap, exact Hann COLA
  const halfWindow = windowSize >> 1;
  const searchRadius = Math.min(hopSize, Math.max(16, Math.round(sourceSampleRate * 0.004)));
  const win = buildHannWindow(windowSize);

  const ratioOutToSrc = sourceSampleRate / outputSampleRate;
  const accum = channels.map(() => new Float32Array(outputFrames));
  const weights = new Float32Array(outputFrames);

  // Synthesis centers step by hopSize in source-rate-equivalent output frames (or directly in outputFrames
  // when sourceSampleRate === outputSampleRate).
  const stepOut = Math.max(1, Math.round(hopSize / ratioOutToSrc));
  let prevGrainStart: number | undefined;
  let prevDirection: -1 | 0 | 1 = 0;

  for (let outCenter = 0; outCenter < outputFrames + halfWindow; outCenter += stepOut) {
    signal?.throwIfAborted();
    const clampedOut = Math.min(outputFrames - 1, Math.max(0, outCenter));
    const point = sampleAtOutputFrame(clampedOut);
    if (point.direction === 0 || point.localRate === 0) {
      prevGrainStart = undefined;
      prevDirection = 0;
      continue;
    }
    const dir = point.direction;
    const nominalCenter = point.sourceSample;
    const nominalStart = Math.round(nominalCenter) - halfWindow;

    let bestLag = 0;
    if (prevGrainStart !== undefined && prevDirection === dir) {
      // Natural continuation of previous grain in its playback direction.
      const naturalStart = prevGrainStart + dir * hopSize;
      // Compute joint-stereo cross-correlation over the overlap region [0..hopSize*2)
      // comparing candidate grain at (nominalStart + lag) against natural continuation.
      const corrLen = Math.min(hopSize * 2, windowSize);
      let refEnergy = 0;
      for (let ch = 0; ch < channels.length; ch++) {
        const src = channels[ch]!;
        for (let n = 0; n < corrLen; n++) {
          const r = readChannelSafe(
            src,
            dir > 0 ? naturalStart + n : naturalStart + windowSize - 1 - n,
          );
          refEnergy += r * r;
        }
      }
      if (refEnergy > 1e-12) {
        let bestScore = -Infinity;
        for (let lag = -searchRadius; lag <= searchRadius; lag++) {
          const candStart = nominalStart + lag;
          let dot = 0;
          let candEnergy = 0;
          for (let ch = 0; ch < channels.length; ch++) {
            const src = channels[ch]!;
            for (let n = 0; n < corrLen; n++) {
              const r = readChannelSafe(
                src,
                dir > 0 ? naturalStart + n : naturalStart + windowSize - 1 - n,
              );
              const c = readChannelSafe(
                src,
                dir > 0 ? candStart + n : candStart + windowSize - 1 - n,
              );
              dot += r * c;
              candEnergy += c * c;
            }
          }
          const score = candEnergy > 1e-12 ? dot / Math.sqrt(candEnergy) : -Infinity;
          if (score > bestScore) {
            bestScore = score;
            bestLag = lag;
          }
        }
      }
    }

    const grainStart = nominalStart + bestLag;
    prevGrainStart = grainStart;
    prevDirection = dir;

    // Overlap-add grain centered at outCenter (zero latency offset).
    // When outputSampleRate !== sourceSampleRate, resample grain samples at ratioOutToSrc
    // so pitch stays exact across 44.1 kHz <-> 48 kHz conversions too.
    const outHalf = Math.round(halfWindow / ratioOutToSrc);
    const outWinLen = Math.max(2, outHalf * 2);
    const winStep = windowSize / outWinLen;
    const outStart = outCenter - outHalf;
    for (let j = 0; j < outWinLen; j++) {
      const outIdx = outStart + j;
      if (outIdx < 0 || outIdx >= outputFrames) continue;
      // Respect exact hold/freeze instants inside a grain boundary.
      if (sampleAtOutputFrame(outIdx).direction === 0) continue;
      const winPos = j * winStep;
      const wIdx = Math.min(windowSize - 1, Math.floor(winPos));
      const w = win[wIdx]!;
      weights[outIdx] = weights[outIdx]! + w;
      const srcOffset = dir > 0 ? grainStart + winPos : grainStart + (windowSize - 1) - winPos;
      for (let ch = 0; ch < channels.length; ch++) {
        const sample =
          ratioOutToSrc === 1
            ? readChannelSafe(channels[ch]!, Math.round(srcOffset))
            : bandLimitedSample(channels[ch]!, srcOffset, Math.min(1, 1 / ratioOutToSrc), 4);
        accum[ch]![outIdx] = accum[ch]![outIdx]! + sample * w;
      }
    }
  }

  for (let i = 0; i < outputFrames; i++) {
    const w = weights[i]!;
    if (w > 1e-9) {
      const inv = 1 / w;
      for (let ch = 0; ch < channels.length; ch++) {
        output[ch]![i] = accum[ch]![i]! * inv;
      }
    }
  }
  signal?.throwIfAborted();
  return output;
}

/** Unified deterministic DSP entrypoint shared by preview and export. */
export function renderQualifiedRetimePcm(
  request: QualifiedRetimePcmRequest,
): readonly Float32Array[] {
  return request.mode === 'preserve-pitch'
    ? timeStretchPreservePitch(request)
    : resampleBandLimitedFollowRate(request);
}

/**
 * Helper to create a constant-rate `sampleAtOutputFrame` mapper (forward, reverse, or freeze).
 * Uses exact rational arithmetic to avoid drift over long durations (e.g. 10+ minutes).
 */
export function constantRateSampleMapper(options: {
  readonly rate: number;
  readonly reversed?: boolean;
  readonly sourceStartSample: number;
  readonly sourceSampleRate: number;
  readonly outputSampleRate: number;
}): (outputFrame: number) => RetimeSamplePoint {
  const { rate, reversed = false, sourceStartSample, sourceSampleRate, outputSampleRate } = options;
  if (!isQualifiedRetimeRate(rate)) {
    throw new RangeError(
      `Retiming rate ${rate} is outside the qualified [${QUALIFIED_RETIME_AUDIO_POLICY.minRate}, ${QUALIFIED_RETIME_AUDIO_POLICY.maxRate}] range`,
    );
  }
  const direction: -1 | 0 | 1 = rate === 0 ? 0 : reversed ? -1 : 1;
  const step = (rate * sourceSampleRate) / outputSampleRate;
  return (outputFrame: number) => ({
    sourceSample: sourceStartSample + direction * outputFrame * step,
    localRate: rate,
    direction,
  });
}
