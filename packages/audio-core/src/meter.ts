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
