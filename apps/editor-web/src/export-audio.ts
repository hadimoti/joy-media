/**
 * Export/preview audio buffer allocation.
 *
 * Web Audio's `createBuffer(numberOfChannels, length, sampleRate)` takes
 * (channels, length, rate). JOY-001 was a regression where the *sample length*
 * was passed into the *channels* slot — a ~1.44M sample count became
 * "1.44M channels", which threw a Web Audio range error and failed every MP4
 * export. This helper pins the correct argument order and is unit-tested so the
 * mistake cannot be reintroduced.
 */

import {
  assertSingleRetimeStage,
  produceRetimedPcmForEncoder,
  renderQualifiedRetimePcm,
  type QualifiedRetimeAudioMode,
  type RetimeEncoderAdapterKind,
  type RetimedEncoderPcmPayload,
  type RetimeSamplePoint,
} from '@joy-media/audio-core';
import { validateTimeRemap, type VideoClip } from '@joy-media/project-schema';
import { absoluteAudioFrames, type AbsoluteAudioFrames } from './timeline-remap-audio-grid.js';

const US_PER_SECOND = 1_000_000n;
const MAX_REMAP_FRAMES = 1_000_000;
const BLOCK_FRAMES = 1024;

export interface RemappedAudioSelection {
  /** Root times for a marked render, independent of the clip's original domain. */
  readonly rootRange?: { readonly startUs: number; readonly endUs: number };
  /** An independent block or seek in the absolute output sample clock. */
  readonly frames?: AbsoluteAudioFrames;
  /** Map the visible occurrence back to its unmodified original clip. */
  readonly occurrence?: {
    readonly rootStartUs: number;
    readonly clipOffsetUs: number;
    readonly durationUs: number;
  };
}

function remappedAudioOccurrence(
  clip: Pick<VideoClip, 'startUs' | 'durationUs'>,
  selection?: RemappedAudioSelection,
) {
  const occurrence = selection?.occurrence ?? {
    rootStartUs: clip.startUs,
    clipOffsetUs: 0,
    durationUs: clip.durationUs,
  };
  if (
    !Number.isSafeInteger(clip.durationUs) ||
    !Number.isSafeInteger(occurrence.clipOffsetUs) ||
    occurrence.clipOffsetUs < 0 ||
    !Number.isSafeInteger(occurrence.durationUs) ||
    occurrence.durationUs <= 0 ||
    occurrence.durationUs > clip.durationUs - occurrence.clipOffsetUs
  ) {
    throw new RangeError('Invalid remapped audio occurrence');
  }
  return occurrence;
}

function intersectAudioFrames(
  owned: AbsoluteAudioFrames,
  range: AbsoluteAudioFrames,
): AbsoluteAudioFrames {
  const firstFrame = Math.min(owned.endFrame, Math.max(owned.firstFrame, range.firstFrame));
  return { firstFrame, endFrame: Math.max(firstFrame, Math.min(owned.endFrame, range.endFrame)) };
}

/** The returned PCM starts at firstFrame on the root clock, even after a seek or range cut. */
export function remappedAudioOutputFrames(
  clip: Pick<VideoClip, 'startUs' | 'durationUs'>,
  outputSampleRate: number,
  selection?: RemappedAudioSelection,
): AbsoluteAudioFrames {
  const { rootStartUs, durationUs } = remappedAudioOccurrence(clip, selection);
  let frames = absoluteAudioFrames(rootStartUs, rootStartUs + durationUs, outputSampleRate);
  const range = selection?.rootRange;
  if (range) {
    frames = intersectAudioFrames(
      frames,
      absoluteAudioFrames(range.startUs, range.endUs, outputSampleRate),
    );
  }
  const block = selection?.frames;
  if (block) {
    if (
      !Number.isSafeInteger(block.firstFrame) ||
      !Number.isSafeInteger(block.endFrame) ||
      block.firstFrame < 0 ||
      block.endFrame < block.firstFrame
    ) {
      throw new RangeError('Invalid remapped audio frame range');
    }
    frames = intersectAudioFrames(frames, block);
  }
  return frames;
}

type SourcePhase = {
  readonly sample: number;
  readonly fraction: number;
  readonly localRate: number;
  readonly direction: -1 | 0 | 1;
};

function prepareRemappedAudio(
  clip: VideoClip,
  sourceSampleRate: number,
  outputSampleRate: number,
  selection?: RemappedAudioSelection,
) {
  const { timeRemap } = clip;
  if (
    timeRemap === undefined ||
    !['forward', 'reverse'].includes(timeRemap.direction) ||
    timeRemap.keyframes.some((key) => !['linear', 'hold'].includes(key.interpolation)) ||
    validateTimeRemap(timeRemap, clip.durationUs).length > 0
  ) {
    throw new Error('Unsupported audio time remap');
  }
  if (!Number.isSafeInteger(sourceSampleRate) || sourceSampleRate <= 0)
    throw new RangeError('Invalid audio source sample rate');

  const frames = remappedAudioOutputFrames(clip, outputSampleRate, selection);
  if (frames.endFrame - frames.firstFrame > MAX_REMAP_FRAMES)
    throw new Error('Remapped audio output too long');

  const { rootStartUs, clipOffsetUs } = remappedAudioOccurrence(clip, selection);
  const clock = BigInt(outputSampleRate);
  const sourceRate = BigInt(sourceSampleRate);
  // The last source sample owns the interval up to the exclusive authored edge.
  // Do not request its interpolation neighbour outside the verified source span.
  const endSample =
    clip.speedCurve?.audioSampleRate === sourceSampleRate
      ? Number(
          (BigInt(clip.speedCurve.placement.source.endUs) * sourceRate + US_PER_SECOND - 1n) /
            US_PER_SECOND,
        )
      : undefined;
  // Express output and key times in units of 1/outputSampleRate microseconds.
  // This retains both the sub-microsecond source phase and translation over
  // a large absolute root time without subtracting floating-point timestamps.
  const origin = (BigInt(clipOffsetUs) - BigInt(rootStartUs)) * clock;
  const keys = timeRemap.keyframes.map((key) => ({
    ...key,
    tick: BigInt(key.timeUs) * clock,
    source: BigInt(key.sourceTimeUs) * sourceRate,
  }));
  let rightIndex = 1;
  let previousTick: bigint | undefined;

  function sourcePhaseAtFrame(frame: number): SourcePhase {
    const tick = BigInt(frame) * US_PER_SECOND + origin;
    if (previousTick === undefined || tick < previousTick) {
      let lower = 1;
      let upper = keys.length;
      while (lower < upper) {
        const mid = lower + Math.floor((upper - lower) / 2);
        if (tick > keys[mid]!.tick) lower = mid + 1;
        else upper = mid;
      }
      rightIndex = lower;
    } else {
      while (rightIndex < keys.length && tick > keys[rightIndex]!.tick) rightIndex += 1;
    }
    previousTick = tick;
    const left = keys[rightIndex - 1]!;
    const right = keys[rightIndex];
    // The left key still holds at the exact right knot, as in the visual remap.
    let numerator = left.source;
    let denominator = US_PER_SECOND;
    let localRate = 0;
    let direction: -1 | 0 | 1 = 0;
    if (right !== undefined && left.interpolation === 'linear') {
      const span = right.tick - left.tick;
      const sourceDelta = right.source - left.source;
      numerator = left.source * span + sourceDelta * (tick - left.tick);
      denominator *= span;
      if (sourceDelta !== 0n) {
        direction = sourceDelta > 0n ? 1 : -1;
        localRate =
          (Math.abs(Number(sourceDelta)) / Number(span)) *
          (outputSampleRate / sourceSampleRate);
      }
    }
    const sample = Number(numerator / denominator);
    if (!Number.isSafeInteger(sample) || sample < 0)
      throw new RangeError('Invalid remapped audio source position');
    const remainder = numerator % denominator;
    if (endSample !== undefined && sample === endSample - 1)
      return { sample, fraction: 0, localRate, direction };
    return { sample, fraction: Number(remainder) / Number(denominator), localRate, direction };
  }
  return { ...frames, sourcePhaseAtFrame };
}

function remappedAudioOutput(
  channels: readonly Float32Array[],
  sourceFirstSample: number,
  frames: AbsoluteAudioFrames,
): readonly Float32Array[] {
  if (
    !Number.isSafeInteger(sourceFirstSample) ||
    sourceFirstSample < 0 ||
    channels.length < 1 ||
    channels.length > 2 ||
    channels.some((channel) => channel.length !== channels[0]!.length)
  ) {
    throw new Error('Invalid remapped audio input');
  }
  return channels.map(() => new Float32Array(frames.endFrame - frames.firstFrame));
}

function renderRemappedFrames(
  channels: readonly Float32Array[],
  sourceFirstSample: number,
  signal: AbortSignal,
  output: readonly Float32Array[],
  firstFrame: number,
  sourcePhaseAtFrame: (frame: number) => SourcePhase,
  start: number,
  end: number,
): void {
  for (let i = start; i < end; i++) {
    if (i % BLOCK_FRAMES === 0) signal.throwIfAborted();
    const { sample, fraction } = sourcePhaseAtFrame(firstFrame + i);
    const before = sample - sourceFirstSample;
    if (
      before < 0 ||
      before >= channels[0]!.length ||
      (fraction !== 0 && before + 1 >= channels[0]!.length)
    ) {
      throw new Error('Remapped audio source window is incomplete');
    }
    for (let channel = 0; channel < channels.length; channel++) {
      const input = channels[channel]!;
      output[channel]![i] =
        input[before]! * (1 - fraction) + (fraction === 0 ? 0 : input[before + 1]! * fraction);
    }
  }
}

/** Linear PCM interpolation for a bounded, already decoded original window. */
export function renderSyntheticRemappedAudio(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
  selection?: RemappedAudioSelection,
): readonly Float32Array[] {
  signal.throwIfAborted();
  const clock = prepareRemappedAudio(clip, sourceSampleRate, outputSampleRate, selection);
  const output = remappedAudioOutput(channels, sourceFirstSample, clock);
  renderRemappedFrames(
    channels,
    sourceFirstSample,
    signal,
    output,
    clock.firstFrame,
    clock.sourcePhaseAtFrame,
    0,
    clock.endFrame - clock.firstFrame,
  );
  signal.throwIfAborted();
  return output;
}

/** Cooperative rendering yields to cancellation between bounded chunks. */
export async function renderRemappedAudio(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
  selection?: RemappedAudioSelection,
): Promise<readonly Float32Array[]> {
  signal.throwIfAborted();
  const clock = prepareRemappedAudio(clip, sourceSampleRate, outputSampleRate, selection);
  const output = remappedAudioOutput(channels, sourceFirstSample, clock);
  const frames = clock.endFrame - clock.firstFrame;
  let lastYield = -Infinity;
  for (let start = 0; start < frames; start += BLOCK_FRAMES) {
    signal.throwIfAborted();
    renderRemappedFrames(
      channels,
      sourceFirstSample,
      signal,
      output,
      clock.firstFrame,
      clock.sourcePhaseAtFrame,
      start,
      Math.min(start + BLOCK_FRAMES, frames),
    );
    if (frames > 16_384 && start + BLOCK_FRAMES < frames && performance.now() - lastYield >= 5) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  signal.throwIfAborted();
  return output;
}

/**
 * Common single-pass encoder PCM producer over the shared rational TimeRemapV2 clock (4C.3-10).
 * Stamps `alreadyRetimed: true` & `encoderMustNotRetime: true` so browser/Desktop/CLI adapters
 * never add a second playback-rate or pitch transform.
 */
export function renderRetimedAudioForEncoder(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
  options: {
    readonly adapter: RetimeEncoderAdapterKind;
    readonly mode?: QualifiedRetimeAudioMode;
    readonly selection?: RemappedAudioSelection;
  },
): RetimedEncoderPcmPayload {
  signal.throwIfAborted();
  const mode: QualifiedRetimeAudioMode =
    options.mode ?? (clip.speedCurve?.pitchMode === 'preserve' ? 'preserve-pitch' : 'follow-rate');
  const clock = prepareRemappedAudio(clip, sourceSampleRate, outputSampleRate, options.selection);
  const outputFrames = clock.endFrame - clock.firstFrame;
  const firstPhase = outputFrames > 0 ? clock.sourcePhaseAtFrame(clock.firstFrame) : undefined;
  const lastPhase =
    outputFrames > 0 ? clock.sourcePhaseAtFrame(clock.endFrame - 1) : undefined;
  const sourceSpanSamples =
    firstPhase && lastPhase ? Math.abs(lastPhase.sample - firstPhase.sample) + 1 : 0;
  const sourceSpanUs = Math.round((sourceSpanSamples * 1_000_000) / sourceSampleRate);
  const outputDurationUs = Math.round((outputFrames * 1_000_000) / outputSampleRate);
  const payload = produceRetimedPcmForEncoder({
    adapter: options.adapter,
    sourceChannels: channels,
    sourceSampleRate,
    outputSampleRate,
    outputFrames,
    outputDurationUs,
    sourceSpanUs,
    mode,
    sourceFirstSample,
    sampleAtOutputFrame: (frameIndex: number): RetimeSamplePoint => {
      const phase = clock.sourcePhaseAtFrame(clock.firstFrame + frameIndex);
      return {
        sourceSample: phase.sample + phase.fraction,
        localRate: phase.localRate,
        direction: phase.direction,
      };
    },
  });
  assertSingleRetimeStage(payload, { adapter: options.adapter, playbackRate: 1 });
  signal.throwIfAborted();
  return payload;
}

/**
 * Qualified deterministic DSP path shared by preview and export (4C.3-04).
 * Uses band-limited windowed-sinc resampling for `follow-rate` and joint-stereo WSOLA
 * for `preserve-pitch` over the exact rational `TimeRemapV2` phase clock.
 */
export function renderQualifiedRetimedAudio(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
  options?: {
    readonly mode?: QualifiedRetimeAudioMode;
    readonly selection?: RemappedAudioSelection;
  },
): readonly Float32Array[] {
  signal.throwIfAborted();
  const mode: QualifiedRetimeAudioMode =
    options?.mode ?? (clip.speedCurve?.pitchMode === 'preserve' ? 'preserve-pitch' : 'follow-rate');
  const clock = prepareRemappedAudio(clip, sourceSampleRate, outputSampleRate, options?.selection);
  const outputFrames = clock.endFrame - clock.firstFrame;
  const sampleAtOutputFrame = (index: number): RetimeSamplePoint => {
    const phase = clock.sourcePhaseAtFrame(clock.firstFrame + index);
    return {
      sourceSample: phase.sample + phase.fraction - sourceFirstSample,
      localRate: phase.localRate,
      direction: phase.direction,
    };
  };
  return renderQualifiedRetimePcm({
    mode,
    channels,
    sourceSampleRate,
    outputSampleRate,
    outputFrames,
    sampleAtOutputFrame,
    signal,
  });
}

/** Exact sample interval used by the monotonic remap and the interpolation neighbour. */
export function remappedAudioSourceWindow(
  clip: VideoClip,
  sourceSampleRate: number,
  outputSampleRate: number,
  selection?: RemappedAudioSelection,
): { readonly startSample: number; readonly endSample: number } {
  const clock = prepareRemappedAudio(clip, sourceSampleRate, outputSampleRate, selection);
  if (clock.firstFrame === clock.endFrame) return { startSample: 0, endSample: 0 };
  const first = clock.sourcePhaseAtFrame(clock.firstFrame);
  const last = clock.sourcePhaseAtFrame(clock.endFrame - 1);
  const startSample = Math.min(first.sample, last.sample);
  const endSample = Math.max(
    first.sample + (first.fraction === 0 ? 1 : 2),
    last.sample + (last.fraction === 0 ? 1 : 2),
  );
  if (!Number.isSafeInteger(endSample) || endSample - startSample > MAX_REMAP_FRAMES)
    throw new Error('Remapped audio source window too long');
  return { startSample, endSample };
}

export interface MonoBufferAudioContext {
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer;
}

export function selectExportAudioClips<
  T extends {
    readonly id: string;
    readonly assetId: string;
    readonly timeRemap?: unknown;
  },
>(
  timelineClips: readonly T[],
  assets: Readonly<Record<string, { readonly kind: string }>>,
  configs: Readonly<Record<string, { readonly sourceAssetId?: string }>>,
  options?: {
    readonly allowRemappedForVerifiedEditorExport?: boolean;
    readonly configForClip?: (clip: T) => { readonly sourceAssetId?: string } | undefined;
  },
): readonly T[] {
  const selected = timelineClips.filter(
    (clip) =>
      assets[clip.assetId]?.kind === 'audio' ||
      assets[clip.assetId]?.kind === 'video' ||
      (options?.configForClip?.(clip) ?? configs[clip.id])?.sourceAssetId !== undefined,
  );
  const unsupported =
    options?.allowRemappedForVerifiedEditorExport === true
      ? undefined
      : selected.find((clip) => clip.timeRemap !== undefined);
  if (unsupported !== undefined)
    throw new Error(
      `Cannot export time-remapped audio for clip "${unsupported.id}": audio time remapping is not supported.`,
    );
  return selected;
}

/** Allocate and populate planar audio without collapsing stereo to mono. */
export function createExportAudioBuffer(
  audioContext: MonoBufferAudioContext,
  channels: readonly Float32Array[],
  sampleRate: number,
): AudioBuffer {
  const length = channels[0]?.length ?? 0;
  if (length === 0) throw new Error('cannot allocate a buffer for empty audio');
  if (!Number.isFinite(sampleRate) || sampleRate <= 0)
    throw new Error('sample rate must be positive');
  if (channels.length > 2 || channels.some((channel) => channel.length !== length))
    throw new Error('export audio requires one or two equally sized channels');
  const buffer = audioContext.createBuffer(channels.length, length, sampleRate);
  channels.forEach((channel, index) => buffer.getChannelData(index).set(channel));
  return buffer;
}

/** Where a clip plays in its source, as the export mix reads it. */
export interface ExportAudioClipTiming {
  readonly sourceInUs: number;
  readonly durationUs: number;
  readonly playbackRate?: number;
  readonly reversed?: boolean;
}

function exportAudioRate(playbackRate: number | undefined): number {
  return Number.isFinite(playbackRate) && (playbackRate ?? 0) > 0 ? playbackRate! : 1;
}

/** Output frames one clip fills. */
export function ordinaryAudioOutputFrames(
  clip: ExportAudioClipTiming,
  outputSampleRate: number,
  selection?: RemappedAudioSelection,
): AbsoluteAudioFrames {
  return remappedAudioOutputFrames(
    { startUs: 0, durationUs: clip.durationUs },
    outputSampleRate,
    selection,
  );
}

/** Exact binary rational for the playback rate accepted by the timeline. */
function rateRatio(value: number): [bigint, bigint] {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const mantissa = (bits & ((1n << 52n) - 1n)) | (exponent === 0 ? 0n : 1n << 52n);
  const shift = (exponent === 0 ? -1022 : exponent - 1023) - 52;
  return shift >= 0 ? [mantissa << BigInt(shift), 1n] : [mantissa, 1n << BigInt(-shift)];
}

/** Compute the integer source sample before converting its fractional phase to a number. */
function ordinarySourceClock(
  clip: ExportAudioClipTiming,
  sourceRate: number,
  outputRate: number,
  offsetUs: number,
) {
  if (
    ![clip.sourceInUs, sourceRate, outputRate, offsetUs].every(Number.isSafeInteger) ||
    sourceRate <= 0 ||
    outputRate <= 0
  )
    throw new RangeError('Invalid ordinary audio clock');
  const [rateNum, rateDen] = rateRatio(exportAudioRate(clip.playbackRate));
  const output = BigInt(outputRate);
  const denominator = US_PER_SECOND * output * rateDen;
  const base = BigInt(clip.sourceInUs) * output * rateDen;
  const direction = clip.reversed ? -1n : 1n;
  return (frame: number) => {
    const delta = BigInt(frame) * US_PER_SECOND + BigInt(offsetUs) * output;
    const numerator = BigInt(sourceRate) * (base + direction * delta * rateNum);
    const quotient =
      numerator >= 0n ? numerator / denominator : -((-numerator + denominator - 1n) / denominator);
    const sample = Number(quotient);
    if (!Number.isSafeInteger(sample))
      throw new RangeError('Invalid ordinary audio source position');
    return { sample, fraction: Number(numerator - quotient * denominator) / Number(denominator) };
  };
}

/**
 * Sample source time directly so trims, rate, reverse and end padding stay aligned. The channels
 * may be a window of the source that starts at `sourceFirstSample`; leave it 0 for the whole source.
 */
export function prepareExportAudioChannels(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: ExportAudioClipTiming,
  sourceFirstSample = 0,
  selection?: RemappedAudioSelection,
): readonly Float32Array[] {
  const frames = ordinaryAudioOutputFrames(clip, outputSampleRate, selection);
  const occurrence = remappedAudioOccurrence(
    { startUs: 0, durationUs: clip.durationUs },
    selection,
  );
  const phaseOffsetUs = occurrence.clipOffsetUs - occurrence.rootStartUs;
  const length = frames.endFrame - frames.firstFrame;
  const sourceAt = ordinarySourceClock(clip, sourceSampleRate, outputSampleRate, phaseOffsetUs);
  const output = channels.map(() => new Float32Array(length));
  const unitStep =
    sourceSampleRate === outputSampleRate && exportAudioRate(clip.playbackRate) === 1;
  const initial = length > 0 && unitStep ? sourceAt(frames.firstFrame) : undefined;
  if (initial && !Number.isSafeInteger(initial.sample + (clip.reversed ? -length : length)))
    throw new RangeError('Invalid ordinary audio source position');
  for (let index = 0; index < length; index++) {
    const { sample, fraction } =
      initial === undefined
        ? sourceAt(frames.firstFrame + index)
        : { sample: initial.sample + (clip.reversed ? -index : index), fraction: initial.fraction };
    if (sample < 0) continue;
    const before = sample - sourceFirstSample;
    for (let channelIndex = 0; channelIndex < channels.length; channelIndex++) {
      const channel = channels[channelIndex]!;
      if (before < 0 || before >= channel.length) continue;
      output[channelIndex]![index] =
        channel[before]! * (1 - fraction) + (channel[before + 1] ?? 0) * fraction;
    }
  }
  return output;
}

/**
 * The source samples `prepareExportAudioChannels` reads for a clip, with `endSample` exclusive.
 * The margin covers the interpolation neighbours at both ends.
 */
export function exportAudioSourceWindow(
  clip: ExportAudioClipTiming,
  sourceSampleRate: number,
  outputSampleRate: number,
  margin = 2,
  selection?: RemappedAudioSelection,
): { readonly startSample: number; readonly endSample: number } {
  const frames = ordinaryAudioOutputFrames(clip, outputSampleRate, selection);
  if (frames.firstFrame === frames.endFrame) return { startSample: 0, endSample: 0 };
  const occurrence = remappedAudioOccurrence(
    { startUs: 0, durationUs: clip.durationUs },
    selection,
  );
  const offset = occurrence.clipOffsetUs - occurrence.rootStartUs;
  const sourceAt = ordinarySourceClock(clip, sourceSampleRate, outputSampleRate, offset);
  const first = sourceAt(frames.firstFrame).sample;
  const end = sourceAt(frames.endFrame - 1).sample;
  return {
    startSample: Math.max(0, Math.min(first, end) - margin),
    endSample: Math.max(0, Math.max(first, end) + 1 + margin),
  };
}

/** One channel of silence, as long as the channels `prepareExportAudioChannels` returns. */
export function silentExportAudioChannels(
  clip: ExportAudioClipTiming,
  outputSampleRate: number,
  selection?: RemappedAudioSelection,
): readonly Float32Array[] {
  const frames = ordinaryAudioOutputFrames(clip, outputSampleRate, selection);
  return [new Float32Array(frames.endFrame - frames.firstFrame)];
}

/** Allocate a mono AudioBuffer in the correct `(1, length, sampleRate)` order. */
export function createMonoAudioBuffer(
  audioContext: MonoBufferAudioContext,
  samples: ArrayLike<number>,
  sampleRate: number,
): AudioBuffer {
  if (samples.length <= 0) throw new Error('cannot allocate a buffer for empty audio');
  if (!(sampleRate > 0)) throw new Error('sample rate must be positive');
  return audioContext.createBuffer(1, samples.length, sampleRate);
}
