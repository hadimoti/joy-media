export interface AudioMeter {
  readonly peak: number;
  readonly peakDb: number;
  readonly rms: number;
  readonly clipping: boolean;
}

export function computeMeter(samples: Float32Array): AudioMeter {
  let peak = 0;
  let sumSquares = 0;

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    const abs = Math.abs(sample);
    if (abs > peak) {
      peak = abs;
    }
    sumSquares += sample * sample;
  }

  const peakDb = 20 * Math.log10(peak + 1e-10);
  const rms = samples.length === 0 ? 0 : Math.sqrt(sumSquares / samples.length);
  const clipping = peak >= 1.0;

  return { peak, peakDb, rms, clipping };
}

/** Part 05 §4.3 near-full-scale warning threshold (-0.2 dBFS). */
export const NEAR_FULL_SCALE_DB = -0.2;

/** Near-full-scale warning threshold (-0.2 dBFS linear amplitude, ~0.977237). */
export const NEAR_FULL_SCALE_LINEAR = Math.pow(10, NEAR_FULL_SCALE_DB / 20);

/** Display floor (dBFS) for the vertical stereo master meter rail. */
export const STEREO_METER_FLOOR_DB = -48;

/** Peak-hold duration in milliseconds (Part 05 §4.3: 1.5 s). */
export const STEREO_METER_PEAK_HOLD_MS = 1500;

/** Elapsed-time bar falloff speed (dB/s). */
export const STEREO_METER_BAR_DECAY_DB_PER_SEC = 24;

/** Elapsed-time peak-hold falloff speed after hold expiry (dB/s). */
export const STEREO_METER_HOLD_DECAY_DB_PER_SEC = 18;

export type StereoMeterStatus = 'unavailable' | 'silent' | 'mono' | 'stereo';

export interface ChannelMeterReading {
  readonly peak: number;
  /** Exact `-Infinity` on digital silence (never a synthetic finite floor). */
  readonly peakDb: number;
  readonly rms: number;
  /** Exact `-Infinity` on digital silence. */
  readonly rmsDb: number;
  /** True when at least one sample reaches 0 dBFS (`>= 1.0`). */
  readonly overload: boolean;
  /** Cumulative number of samples reaching 0 dBFS in this measurement window/latch. */
  readonly overloadCount: number;
  /** True when peak reaches -1 dBFS proximity warning threshold. */
  readonly nearFullScale: boolean;
}

export interface StereoMeterSnapshot {
  readonly status: StereoMeterStatus;
  readonly left: ChannelMeterReading;
  readonly right: ChannelMeterReading;
  readonly peakHoldLeft: number;
  readonly peakHoldRight: number;
  readonly latchedOverloadLeft: boolean;
  readonly latchedOverloadRight: boolean;
  readonly isAudible: boolean;
}

const SILENT_CHANNEL: ChannelMeterReading = Object.freeze({
  peak: 0,
  peakDb: -Infinity,
  rms: 0,
  rmsDb: -Infinity,
  overload: false,
  overloadCount: 0,
  nearFullScale: false,
});

function linearToDbExact(amplitude: number): number {
  if (!Number.isFinite(amplitude) || amplitude <= 0) return -Infinity;
  return 20 * Math.log10(amplitude);
}

function measureChannelBlock(samples: Float32Array | undefined): ChannelMeterReading {
  if (!samples || samples.length === 0) return SILENT_CHANNEL;
  let peak = 0;
  let sumSquares = 0;
  let overloadCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (!Number.isFinite(sample)) continue;
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    if (abs >= 1.0) overloadCount += 1;
    sumSquares += sample * sample;
  }
  if (peak === 0) return SILENT_CHANNEL;
  const rms = Math.sqrt(sumSquares / samples.length);
  return {
    peak,
    peakDb: linearToDbExact(peak),
    rms,
    rmsDb: linearToDbExact(rms),
    overload: overloadCount > 0,
    overloadCount,
    nearFullScale: peak >= NEAR_FULL_SCALE_LINEAR,
  };
}

/** Measure a single stereo or mono PCM block with exact silence (-Infinity) and 0 dBFS overload counts. */
export function measureStereoBlock(
  left: Float32Array | undefined,
  right?: Float32Array | undefined,
  options?: { readonly available?: boolean; readonly channelCount?: 1 | 2 },
): StereoMeterSnapshot {
  if (options?.available === false || (left === undefined && right === undefined)) {
    return {
      status: 'unavailable',
      left: SILENT_CHANNEL,
      right: SILENT_CHANNEL,
      peakHoldLeft: 0,
      peakHoldRight: 0,
      latchedOverloadLeft: false,
      latchedOverloadRight: false,
      isAudible: false,
    };
  }
  const mono = options?.channelCount === 1 || right === undefined;
  const leftReading = measureChannelBlock(left);
  const rightReading = mono ? leftReading : measureChannelBlock(right);
  const isAudible = leftReading.peak > 0 || rightReading.peak > 0;
  const status: StereoMeterStatus = !isAudible ? 'silent' : mono ? 'mono' : 'stereo';
  return {
    status,
    left: leftReading,
    right: rightReading,
    peakHoldLeft: leftReading.peak,
    peakHoldRight: rightReading.peak,
    latchedOverloadLeft: leftReading.overload,
    latchedOverloadRight: rightReading.overload,
    isAudible,
  };
}

/**
 * Per-block stereo meter accumulator & overload latch (5D-01).
 * Captures single-sample impulses & opposite-polarity L/R maxima independently of UI frame rate.
 */
export class StereoMeterAccumulator {
  private available = true;
  private mono = false;
  private blockPeakL = 0;
  private blockPeakR = 0;
  private blockRmsL = 0;
  private blockRmsR = 0;
  private blockOverloadCountL = 0;
  private blockOverloadCountR = 0;
  private peakHoldL = 0;
  private peakHoldR = 0;
  private latchedOverloadL = false;
  private latchedOverloadR = false;
  private hasBlocks = false;

  pushBlock(
    left: Float32Array | undefined,
    right?: Float32Array | undefined,
    options?: { readonly available?: boolean; readonly channelCount?: 1 | 2 },
  ): void {
    if (options?.available === false || (left === undefined && right === undefined)) {
      this.available = false;
      this.blockPeakL = 0;
      this.blockPeakR = 0;
      this.blockRmsL = 0;
      this.blockRmsR = 0;
      this.blockOverloadCountL = 0;
      this.blockOverloadCountR = 0;
      return;
    }
    this.available = true;
    this.mono = options?.channelCount === 1 || right === undefined;
    const leftReading = measureChannelBlock(left);
    const rightReading = this.mono ? leftReading : measureChannelBlock(right);
    this.hasBlocks = true;
    if (leftReading.peak > this.blockPeakL) this.blockPeakL = leftReading.peak;
    if (rightReading.peak > this.blockPeakR) this.blockPeakR = rightReading.peak;
    if (leftReading.rms > this.blockRmsL) this.blockRmsL = leftReading.rms;
    if (rightReading.rms > this.blockRmsR) this.blockRmsR = rightReading.rms;
    this.blockOverloadCountL += leftReading.overloadCount;
    this.blockOverloadCountR += rightReading.overloadCount;
    if (leftReading.peak > this.peakHoldL) this.peakHoldL = leftReading.peak;
    if (rightReading.peak > this.peakHoldR) this.peakHoldR = rightReading.peak;
    if (leftReading.overload) this.latchedOverloadL = true;
    if (rightReading.overload) this.latchedOverloadR = true;
  }

  /** Directly accumulate a pre-reduced audio-path block summary without truncating counts or clobbering mono state. */
  pushSummary(summary: {
    readonly peakLeft: number;
    readonly peakRight: number;
    readonly overloadCountLeft: number;
    readonly overloadCountRight: number;
    readonly channelCount: 1 | 2;
  }): void {
    this.available = true;
    this.mono = summary.channelCount === 1;
    const peakL = Number.isFinite(summary.peakLeft) ? Math.abs(summary.peakLeft) : 0;
    const peakR = this.mono
      ? peakL
      : Number.isFinite(summary.peakRight)
        ? Math.abs(summary.peakRight)
        : 0;
    const overL =
      Number.isSafeInteger(summary.overloadCountLeft) && summary.overloadCountLeft > 0
        ? summary.overloadCountLeft
        : peakL >= 1
          ? 1
          : 0;
    const overR = this.mono
      ? overL
      : Number.isSafeInteger(summary.overloadCountRight) && summary.overloadCountRight > 0
        ? summary.overloadCountRight
        : peakR >= 1
          ? 1
          : 0;
    this.hasBlocks = true;
    if (peakL > this.blockPeakL) this.blockPeakL = peakL;
    if (peakR > this.blockPeakR) this.blockPeakR = peakR;
    if (peakL > this.blockRmsL) this.blockRmsL = peakL;
    if (peakR > this.blockRmsR) this.blockRmsR = peakR;
    this.blockOverloadCountL += overL;
    this.blockOverloadCountR += overR;
    if (peakL > this.peakHoldL) this.peakHoldL = peakL;
    if (peakR > this.peakHoldR) this.peakHoldR = peakR;
    if (overL > 0) this.latchedOverloadL = true;
    if (overR > 0) this.latchedOverloadR = true;
  }

  markUnavailable(): void {
    this.available = false;
    this.blockPeakL = 0;
    this.blockPeakR = 0;
    this.blockRmsL = 0;
    this.blockRmsR = 0;
    this.blockOverloadCountL = 0;
    this.blockOverloadCountR = 0;
  }

  /** Consume accumulated per-block peaks since the previous paint while preserving latched holds/overloads. */
  readAndFlushWindow(): StereoMeterSnapshot {
    if (!this.available || !this.hasBlocks) {
      return {
        status: 'unavailable',
        left: SILENT_CHANNEL,
        right: SILENT_CHANNEL,
        peakHoldLeft: this.peakHoldL,
        peakHoldRight: this.peakHoldR,
        latchedOverloadLeft: this.latchedOverloadL,
        latchedOverloadRight: this.latchedOverloadR,
        isAudible: false,
      };
    }
    const left: ChannelMeterReading =
      this.blockPeakL === 0
        ? SILENT_CHANNEL
        : {
            peak: this.blockPeakL,
            peakDb: linearToDbExact(this.blockPeakL),
            rms: this.blockRmsL,
            rmsDb: linearToDbExact(this.blockRmsL),
            overload: this.blockOverloadCountL > 0,
            overloadCount: this.blockOverloadCountL,
            nearFullScale: this.blockPeakL >= NEAR_FULL_SCALE_LINEAR,
          };
    const right: ChannelMeterReading =
      this.blockPeakR === 0
        ? SILENT_CHANNEL
        : {
            peak: this.blockPeakR,
            peakDb: linearToDbExact(this.blockPeakR),
            rms: this.blockRmsR,
            rmsDb: linearToDbExact(this.blockRmsR),
            overload: this.blockOverloadCountR > 0,
            overloadCount: this.blockOverloadCountR,
            nearFullScale: this.blockPeakR >= NEAR_FULL_SCALE_LINEAR,
          };
    const isAudible = left.peak > 0 || right.peak > 0;
    const status: StereoMeterStatus = !isAudible ? 'silent' : this.mono ? 'mono' : 'stereo';
    this.blockPeakL = 0;
    this.blockPeakR = 0;
    this.blockRmsL = 0;
    this.blockRmsR = 0;
    this.blockOverloadCountL = 0;
    this.blockOverloadCountR = 0;
    return {
      status,
      left,
      right,
      peakHoldLeft: this.peakHoldL,
      peakHoldRight: this.peakHoldR,
      latchedOverloadLeft: this.latchedOverloadL,
      latchedOverloadRight: this.latchedOverloadR,
      isAudible,
    };
  }

  resetOverload(): void {
    this.latchedOverloadL = false;
    this.latchedOverloadR = false;
    this.peakHoldL = 0;
    this.peakHoldR = 0;
  }

  reset(): void {
    this.resetOverload();
    this.blockPeakL = 0;
    this.blockPeakR = 0;
    this.blockRmsL = 0;
    this.blockRmsR = 0;
    this.blockOverloadCountL = 0;
    this.blockOverloadCountR = 0;
    this.hasBlocks = false;
    this.available = true;
  }
}

/** Part05 sample-peak definition: no LUFS or inter-sample true-peak claim. */
export type SamplePeakMeasurementMethod = 'sample-peak';

/** Fixed-size pre-allocated audio-block summary sent from the audio processing path to the UI. */
export interface AudioPathPeakBlockSummary {
  readonly peakLeft: number;
  readonly peakRight: number;
  readonly overloadCountLeft: number;
  readonly overloadCountRight: number;
  readonly frameCount: number;
  readonly channelCount: 1 | 2;
  readonly limiterBypassed: boolean;
}

export interface AudioPathStereoMeterSnapshot extends StereoMeterSnapshot {
  readonly measurementMethod: SamplePeakMeasurementMethod;
  readonly claimsLufs: false;
  readonly claimsTruePeak: false;
  readonly suspended: boolean;
  readonly limiterBypassed: boolean;
  readonly accumulatedBlocks: number;
  readonly accumulatedFrames: number;
}

/**
 * Bounded audio-path stereo peak & overload latch accumulator (5D-02).
 * Uses pre-allocated scratch buffers so scanning blocks never allocates per quantum,
 * retains single-sample L/R impulses independently of UI paint frequency, and models
 * explicit reset, suspended-window, limiter-bypass, and project-close latch lifecycles.
 */
export class AudioPathStereoMeter {
  private readonly accumulator = new StereoMeterAccumulator();
  private readonly scratchLeft: Float32Array<ArrayBuffer>;
  private readonly scratchRight: Float32Array<ArrayBuffer>;
  private readonly maxBlockFrames: number;
  private suspended = false;
  private limiterBypassed = false;
  private closed = false;
  private accumulatedBlocks = 0;
  private accumulatedFrames = 0;

  constructor(maxBlockFrames = 2048) {
    if (!Number.isSafeInteger(maxBlockFrames) || maxBlockFrames <= 0) {
      throw new RangeError('maxBlockFrames must be a positive integer');
    }
    this.maxBlockFrames = maxBlockFrames;
    this.scratchLeft = new Float32Array(maxBlockFrames);
    this.scratchRight = new Float32Array(maxBlockFrames);
  }

  /** Reusable scratch views for callers extracting time-domain samples without allocating. */
  getScratchBuffers(length: number): {
    readonly left: Float32Array<ArrayBuffer>;
    readonly right: Float32Array<ArrayBuffer>;
  } {
    const clamped = Math.max(0, Math.min(length, this.maxBlockFrames));
    return {
      left: this.scratchLeft.subarray(0, clamped),
      right: this.scratchRight.subarray(0, clamped),
    };
  }

  /** Scan an audio-path block directly into the accumulator (chunks automatically if > maxBlockFrames). */
  ingestBlock(
    left: Float32Array | undefined,
    right?: Float32Array | undefined,
    options?: { readonly channelCount?: 1 | 2; readonly limiterBypassed?: boolean },
  ): void {
    if (this.closed) return;
    if (options?.limiterBypassed !== undefined) {
      this.limiterBypassed = options.limiterBypassed;
    }
    if (left === undefined && right === undefined) {
      this.accumulator.markUnavailable();
      return;
    }
    const len = left?.length ?? right?.length ?? 0;
    const mono = options?.channelCount === 1 || right === undefined;
    if (len <= this.maxBlockFrames) {
      this.accumulator.pushBlock(left, right, { channelCount: mono ? 1 : 2 });
    } else {
      for (let offset = 0; offset < len; offset += this.maxBlockFrames) {
        const end = Math.min(len, offset + this.maxBlockFrames);
        const lSlice = left?.subarray(offset, end);
        const rSlice = right?.subarray(offset, end);
        this.accumulator.pushBlock(lSlice, rSlice, { channelCount: mono ? 1 : 2 });
      }
    }
    this.accumulatedBlocks += 1;
    this.accumulatedFrames += len;
  }

  /** Ingest a pre-reduced block summary emitted by AudioWorkletProcessor without extra PCM copies. */
  ingestBlockSummary(summary: AudioPathPeakBlockSummary): void {
    if (this.closed) return;
    this.limiterBypassed = summary.limiterBypassed;
    this.accumulator.pushSummary(summary);
    this.accumulatedBlocks += 1;
    this.accumulatedFrames += Math.max(0, summary.frameCount);
  }

  /** Drain inter-paint window maxima while keeping latched L/R overloads intact until explicit reset. */
  drainWindow(): AudioPathStereoMeterSnapshot {
    const base = this.accumulator.readAndFlushWindow();
    const blocks = this.accumulatedBlocks;
    const frames = this.accumulatedFrames;
    this.accumulatedBlocks = 0;
    this.accumulatedFrames = 0;
    if (this.closed) {
      return {
        status: 'unavailable',
        left: SILENT_CHANNEL,
        right: SILENT_CHANNEL,
        peakHoldLeft: 0,
        peakHoldRight: 0,
        latchedOverloadLeft: false,
        latchedOverloadRight: false,
        isAudible: false,
        measurementMethod: 'sample-peak',
        claimsLufs: false,
        claimsTruePeak: false,
        suspended: false,
        limiterBypassed: this.limiterBypassed,
        accumulatedBlocks: 0,
        accumulatedFrames: 0,
      };
    }
    if (this.suspended) {
      // Suspended window: transient bars report silent while latched overloads & peak holds remain preserved.
      return {
        status: 'silent',
        left: SILENT_CHANNEL,
        right: SILENT_CHANNEL,
        peakHoldLeft: base.peakHoldLeft,
        peakHoldRight: base.peakHoldRight,
        latchedOverloadLeft: base.latchedOverloadLeft,
        latchedOverloadRight: base.latchedOverloadRight,
        isAudible: false,
        measurementMethod: 'sample-peak',
        claimsLufs: false,
        claimsTruePeak: false,
        suspended: true,
        limiterBypassed: this.limiterBypassed,
        accumulatedBlocks: blocks,
        accumulatedFrames: frames,
      };
    }
    return {
      ...base,
      measurementMethod: 'sample-peak',
      claimsLufs: false,
      claimsTruePeak: false,
      suspended: false,
      limiterBypassed: this.limiterBypassed,
      accumulatedBlocks: blocks,
      accumulatedFrames: frames,
    };
  }

  /** Explicit user latch reset (clears latched L/R overload & peak hold). */
  resetOverload(): void {
    this.accumulator.resetOverload();
  }

  /** Explicit transport/seek reset (clears transient block window & latches). */
  reset(): void {
    this.closed = false;
    this.suspended = false;
    this.accumulatedBlocks = 0;
    this.accumulatedFrames = 0;
    this.accumulator.reset();
  }

  /** Window or AudioContext suspended: freeze transient readout without discarding latched overloads. */
  onSuspendedWindow(): void {
    this.suspended = true;
  }

  /** Window or AudioContext resumed: resume reporting live accumulated blocks. */
  onResumedWindow(): void {
    this.suspended = false;
  }

  /** Limiter bypass toggle preserves real latched overloads and updates post-master state. */
  onLimiterBypassChanged(bypassed: boolean): void {
    this.limiterBypassed = bypassed;
  }

  /** Project close: clear all peaks, latches, and prevent any late block from resurrecting state. */
  onProjectClose(): void {
    this.accumulator.reset();
    this.accumulatedBlocks = 0;
    this.accumulatedFrames = 0;
    this.suspended = false;
    this.closed = true;
  }
}

/** Mutable in-place ballistics state updated inside rAF with zero per-frame allocations (5D-03). */
export interface StereoMeterBallisticsState {
  barDbLeft: number;
  barDbRight: number;
  holdDbLeft: number;
  holdDbRight: number;
  holdRemainingLeftMs: number;
  holdRemainingRightMs: number;
  latchedOverloadLeft: boolean;
  latchedOverloadRight: boolean;
  nearFullScaleLeft: boolean;
  nearFullScaleRight: boolean;
  status: StereoMeterStatus;
  atRest: boolean;
}

export function createStereoMeterBallisticsState(): StereoMeterBallisticsState {
  return {
    barDbLeft: -Infinity,
    barDbRight: -Infinity,
    holdDbLeft: -Infinity,
    holdDbRight: -Infinity,
    holdRemainingLeftMs: 0,
    holdRemainingRightMs: 0,
    latchedOverloadLeft: false,
    latchedOverloadRight: false,
    nearFullScaleLeft: false,
    nearFullScaleRight: false,
    status: 'silent',
    atRest: true,
  };
}

/** Reset peak-hold and overload latch visuals in-place without reallocating state. */
export function resetStereoMeterBallisticsLatch(state: StereoMeterBallisticsState): void {
  state.latchedOverloadLeft = false;
  state.latchedOverloadRight = false;
  state.holdDbLeft = state.barDbLeft;
  state.holdDbRight = state.barDbRight;
  state.holdRemainingLeftMs = 0;
  state.holdRemainingRightMs = 0;
  state.nearFullScaleLeft = state.barDbLeft >= NEAR_FULL_SCALE_DB;
  state.nearFullScaleRight = state.barDbRight >= NEAR_FULL_SCALE_DB;
}

/**
 * Advance stereo meter ballistics in-place using elapsed time `dtMs` (5D-03).
 * Never allocates per frame. Marks `state.atRest = true` once silent/unavailable
 * and both bars + peak holds have decayed to floor so rAF can stop cleanly.
 */
export function stepStereoMeterBallisticsInPlace(
  state: StereoMeterBallisticsState,
  snapshot: StereoMeterSnapshot,
  dtMs: number,
  options?: {
    readonly floorDb?: number;
    readonly holdMs?: number;
    readonly barDecayDbPerSec?: number;
    readonly holdDecayDbPerSec?: number;
  },
): StereoMeterBallisticsState {
  const floorDb = options?.floorDb ?? STEREO_METER_FLOOR_DB;
  const holdMs = options?.holdMs ?? STEREO_METER_PEAK_HOLD_MS;
  const barDecayDbPerSec = options?.barDecayDbPerSec ?? STEREO_METER_BAR_DECAY_DB_PER_SEC;
  const holdDecayDbPerSec = options?.holdDecayDbPerSec ?? STEREO_METER_HOLD_DECAY_DB_PER_SEC;
  const clampedDtMs = Number.isFinite(dtMs) ? Math.max(0, Math.min(250, dtMs)) : 0;
  const dtSec = clampedDtMs / 1000;

  const liveActive = snapshot.status !== 'unavailable' && snapshot.status !== 'silent';
  const liveDbL =
    liveActive && snapshot.left.peak > 0 && Number.isFinite(snapshot.left.peakDb)
      ? snapshot.left.peakDb
      : -Infinity;
  const liveDbR =
    liveActive && snapshot.right.peak > 0 && Number.isFinite(snapshot.right.peakDb)
      ? snapshot.right.peakDb
      : -Infinity;

  // Bar levels: instant attack, elapsed-time decay.
  if (liveDbL >= state.barDbLeft && liveDbL > floorDb) {
    state.barDbLeft = liveDbL;
  } else if (state.barDbLeft > floorDb) {
    const next = state.barDbLeft - barDecayDbPerSec * dtSec;
    state.barDbLeft = next <= floorDb ? -Infinity : next;
  } else {
    state.barDbLeft = -Infinity;
  }

  if (liveDbR >= state.barDbRight && liveDbR > floorDb) {
    state.barDbRight = liveDbR;
  } else if (state.barDbRight > floorDb) {
    const next = state.barDbRight - barDecayDbPerSec * dtSec;
    state.barDbRight = next <= floorDb ? -Infinity : next;
  } else {
    state.barDbRight = -Infinity;
  }

  // Peak holds: 1.5 s hold, then elapsed-time decay.
  if (liveDbL >= state.holdDbLeft && liveDbL > floorDb) {
    state.holdDbLeft = liveDbL;
    state.holdRemainingLeftMs = holdMs;
  } else if (state.holdDbLeft > floorDb) {
    if (state.holdRemainingLeftMs > 0) {
      const remaining = state.holdRemainingLeftMs - clampedDtMs;
      if (remaining >= 0) {
        state.holdRemainingLeftMs = remaining;
      } else {
        state.holdRemainingLeftMs = 0;
        const overflowSec = -remaining / 1000;
        const next = state.holdDbLeft - holdDecayDbPerSec * overflowSec;
        state.holdDbLeft = next <= floorDb ? -Infinity : next;
      }
    } else {
      const next = state.holdDbLeft - holdDecayDbPerSec * dtSec;
      state.holdDbLeft = next <= floorDb ? -Infinity : next;
    }
  } else {
    state.holdDbLeft = -Infinity;
    state.holdRemainingLeftMs = 0;
  }

  if (liveDbR >= state.holdDbRight && liveDbR > floorDb) {
    state.holdDbRight = liveDbR;
    state.holdRemainingRightMs = holdMs;
  } else if (state.holdDbRight > floorDb) {
    if (state.holdRemainingRightMs > 0) {
      const remaining = state.holdRemainingRightMs - clampedDtMs;
      if (remaining >= 0) {
        state.holdRemainingRightMs = remaining;
      } else {
        state.holdRemainingRightMs = 0;
        const overflowSec = -remaining / 1000;
        const next = state.holdDbRight - holdDecayDbPerSec * overflowSec;
        state.holdDbRight = next <= floorDb ? -Infinity : next;
      }
    } else {
      const next = state.holdDbRight - holdDecayDbPerSec * dtSec;
      state.holdDbRight = next <= floorDb ? -Infinity : next;
    }
  } else {
    state.holdDbRight = -Infinity;
    state.holdRemainingRightMs = 0;
  }

  state.latchedOverloadLeft = snapshot.latchedOverloadLeft;
  state.latchedOverloadRight = snapshot.latchedOverloadRight;
  state.nearFullScaleLeft = snapshot.left.nearFullScale || state.barDbLeft >= NEAR_FULL_SCALE_DB;
  state.nearFullScaleRight = snapshot.right.nearFullScale || state.barDbRight >= NEAR_FULL_SCALE_DB;
  state.status = snapshot.status;
  state.atRest =
    !snapshot.isAudible &&
    state.barDbLeft === -Infinity &&
    state.barDbRight === -Infinity &&
    state.holdDbLeft === -Infinity &&
    state.holdDbRight === -Infinity;
  return state;
}

/** Format sample-peak dBFS readout with exact minus-infinity on silence (5D-04). */
export function formatSamplePeakReadout(
  peakDb: number,
  options?: {
    readonly status?: StereoMeterStatus;
    readonly pending?: boolean;
    readonly error?: boolean;
  },
): string {
  if (options?.pending === true) return '…';
  if (options?.error === true || options?.status === 'unavailable') return '—';
  if (!Number.isFinite(peakDb) || peakDb <= -Infinity) return '−∞';
  if (peakDb > 0.05) return `+${peakDb.toFixed(1)}`;
  if (peakDb >= -0.05) return '0.0';
  return peakDb.toFixed(1);
}
