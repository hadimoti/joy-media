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

/** Near-full-scale warning threshold (-1 dBFS linear amplitude). */
export const NEAR_FULL_SCALE_LINEAR = Math.pow(10, -1 / 20);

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
  private readonly scratchLeft: Float32Array;
  private readonly scratchRight: Float32Array;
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
    readonly left: Float32Array;
    readonly right: Float32Array;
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
