import {
  QUALIFIED_RETIME_AUDIO_POLICY,
  type AudioClipConfig,
  type WaveformBucket,
} from '@joy-media/audio-core';
import {
  absoluteAudioFrames,
  isValidPlaybackRate,
  MAX_SPEED_CURVE_REMAP_KEYS,
  validateTimeRemap,
  type AbsoluteAudioFrames,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  exportAudioSourceWindow,
  prepareExportAudioChannels,
  remappedAudioOutputFrames,
  renderQualifiedRetimedAudio,
  renderRemappedAudio,
  type RemappedAudioSelection,
} from './export-audio.js';
import type { StrictExportAudioWindowSession } from './export-audio-window.js';
import { remappedAudioBlocks, type RemappedAudioBlock } from './remapped-audio-blocks.js';
import { MAX_TIMELINE_WAVEFORM_BARS } from './timeline-waveform.js';

export const MAX_WAVEFORM_PCM_FRAMES = 65_536;
const MAX_PCM_READS = 64;
const MAX_ORDINARY_BLOCK_FRAMES = 16_384;
const US_PER_SECOND = 1_000_000n;

export interface WaveformPixelWindow {
  readonly startUs: number;
  readonly endUs: number;
  readonly pixels: number;
  readonly sampleRate: number;
}

export interface WaveformPixel extends WaveformBucket {
  /** One or more samples exceed the display ceiling before the drawing clamp. */
  readonly exceedsFullScale: boolean;
}

type WaveformBasis = 'predicted-clip' | 'measured-postmix';
export type WaveformPixels<Basis extends WaveformBasis> =
  | {
      readonly kind: 'ready';
      readonly basis: Basis;
      readonly pixels: readonly (WaveformPixel | undefined)[];
    }
  | { readonly kind: 'unavailable'; readonly reason: 'source' | 'coverage' }
  | {
      readonly kind: 'unsupported';
      readonly reason: 'budget' | 'invalid-request' | 'pitch-preserving' | 'replacement-audio';
    };

/** A caller-owned verified original; relinquishing the decoder is the caller's responsibility. */
type WaveformAudioSource = StrictExportAudioWindowSession & {
  /** An independently verified exact PCM end, when available. */
  readonly sampleCount?: number;
};

type PixelGrid = { readonly edges: number[]; readonly pixels: (WaveformPixel | undefined)[] };

function pixelGrid(
  window: WaveformPixelWindow,
  slice?: { readonly first: number; readonly end: number },
): PixelGrid | 'budget' | 'invalid-request' {
  const { startUs, endUs, pixels, sampleRate } = window;
  if (!Number.isSafeInteger(pixels) || pixels <= 0 || endUs <= startUs) return 'invalid-request';
  try {
    absoluteAudioFrames(startUs, endUs, sampleRate);
  } catch (error) {
    if (error instanceof RangeError) return 'invalid-request';
    throw error;
  }
  if (pixels > MAX_TIMELINE_WAVEFORM_BARS) return 'budget';
  const first = slice?.first ?? 0;
  const end = slice?.end ?? pixels;
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(end) ||
    first < 0 ||
    end <= first ||
    end > pixels
  )
    return 'invalid-request';

  // Compute fractional-us pixel boundaries directly on the absolute sample grid.
  const columns = BigInt(pixels);
  const step = BigInt(endUs - startUs) * BigInt(sampleRate);
  const offset = BigInt(startUs) * columns * BigInt(sampleRate);
  const denominator = columns * US_PER_SECOND;
  const edges = Array.from({ length: end - first + 1 }, (_, index) =>
    Number((offset + BigInt(first + index) * step + denominator - 1n) / denominator),
  );
  if (edges.at(-1)! - edges[0]! > MAX_WAVEFORM_PCM_FRAMES) return 'budget';
  return { edges, pixels: Array(end - first).fill(undefined) };
}

function addSilence(grid: PixelGrid, firstFrame: number, endFrame: number): void {
  if (endFrame <= firstFrame) return;
  for (let i = 0; i < grid.pixels.length; i++) {
    if (Math.max(firstFrame, grid.edges[i]!) >= Math.min(endFrame, grid.edges[i + 1]!)) continue;
    const pixel = grid.pixels[i];
    grid.pixels[i] = pixel
      ? { ...pixel, min: Math.min(0, pixel.min), max: Math.max(0, pixel.max) }
      : { min: 0, max: 0, exceedsFullScale: false };
  }
}

function pcmShape(channels: readonly Float32Array[], frames: number): boolean {
  return (
    channels.length >= 1 &&
    channels.length <= 2 &&
    channels.every((lane) => lane instanceof Float32Array && lane.length === frames)
  );
}

/** Accumulate only the output frames owned by each pixel; combine lanes as extrema. */
function addPcm(
  grid: PixelGrid,
  channels: readonly Float32Array[],
  firstFrame: number,
  endFrame: number,
  shape: (sample: number, frame: number) => number,
): boolean {
  for (let i = 0; i < grid.pixels.length; i++) {
    const start = Math.max(firstFrame, grid.edges[i]!);
    const end = Math.min(endFrame, grid.edges[i + 1]!);
    if (start >= end) continue;
    const pixel = grid.pixels[i];
    let min = pixel?.min ?? Infinity;
    let max = pixel?.max ?? -Infinity;
    for (const lane of channels) {
      for (let frame = start; frame < end; frame++) {
        const sample = lane[frame - firstFrame]!;
        if (!Number.isFinite(sample)) return false;
        const value = shape(sample, frame);
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
    grid.pixels[i] = {
      min: Math.max(-1, Math.min(1, min)),
      max: Math.max(-1, Math.min(1, max)),
      exceedsFullScale: pixel?.exceedsFullScale === true || min < -1 || max > 1,
    };
  }
  return true;
}

/** Bins already mixed output. It does not evaluate clip gain, fades, pan or effects. */
export function measurePostmixWaveformPixels(
  window: WaveformPixelWindow,
  pcm: { readonly firstFrame: number; readonly channels: readonly Float32Array[] },
): WaveformPixels<'measured-postmix'> {
  const grid = pixelGrid(window);
  if (typeof grid === 'string') return { kind: 'unsupported', reason: grid };
  const frames = pcm.channels[0]?.length ?? 0;
  const end = pcm.firstFrame + frames;
  if (
    !Number.isSafeInteger(pcm.firstFrame) ||
    pcm.firstFrame < 0 ||
    !Number.isSafeInteger(end) ||
    !pcmShape(pcm.channels, frames) ||
    pcm.firstFrame > grid.edges[0]! ||
    end < grid.edges.at(-1)!
  )
    return { kind: 'unavailable', reason: 'coverage' };
  return addPcm(grid, pcm.channels, pcm.firstFrame, end, (sample) => sample)
    ? { kind: 'ready', basis: 'measured-postmix', pixels: grid.pixels }
    : { kind: 'unavailable', reason: 'coverage' };
}

function fadeGain(
  config: Partial<AudioClipConfig> | undefined,
  sampleRate: number,
  clipFrames: AbsoluteAudioFrames,
) {
  const gain = config?.gain ?? 1;
  const fadeInUs = config?.fadeInUs ?? 0;
  const fadeOutUs = config?.fadeOutUs ?? 0;
  if (
    !Number.isFinite(gain) ||
    gain < 0 ||
    ![fadeInUs, fadeOutUs].every((us) => Number.isSafeInteger(us) && us >= 0)
  )
    return;
  const fadeIn = Number((BigInt(fadeInUs) * BigInt(sampleRate)) / US_PER_SECOND);
  const fadeOut = Number((BigInt(fadeOutUs) * BigInt(sampleRate)) / US_PER_SECOND);
  if (!Number.isSafeInteger(fadeIn) || !Number.isSafeInteger(fadeOut)) return;
  const tailStart = clipFrames.endFrame - fadeOut;
  // Same sample indices and separate Float32 rounding as applyFade. The window
  // position is irrelevant: a viewport cut never restarts either fade.
  return (sample: number, frame: number) => {
    const local = frame - clipFrames.firstFrame;
    if (local < fadeIn) sample = Math.fround(sample * (local / fadeIn));
    if (frame >= tailStart) sample = Math.fround(sample * (1 - (frame - tailStart) / fadeOut));
    return gain === 0 ? 0 : sample * gain;
  };
}

function* ordinaryBlocks(
  clip: VideoClip,
  sourceRate: number,
  sampleRate: number,
  owned: AbsoluteAudioFrames,
  selection: RemappedAudioSelection,
  sampleCount: number | undefined,
): Generator<RemappedAudioBlock> {
  let firstFrame = owned.firstFrame;
  while (firstFrame < owned.endFrame) {
    let endFrame = Math.min(owned.endFrame, firstFrame + MAX_ORDINARY_BLOCK_FRAMES);
    while (true) {
      const window = exportAudioSourceWindow(clip, sourceRate, sampleRate, 1, {
        ...selection,
        frames: { firstFrame, endFrame },
      });
      const endSample = Math.min(window.endSample, sampleCount ?? Infinity);
      const startSample = Math.min(window.startSample, endSample);
      if (endSample - startSample <= MAX_WAVEFORM_PCM_FRAMES) {
        yield { firstFrame, endFrame, startSample, endSample };
        firstFrame = endFrame;
        break;
      }
      if (endFrame - firstFrame <= 1) throw new RangeError('Waveform source frame budget exceeded');
      endFrame = firstFrame + Math.floor((endFrame - firstFrame) / 2);
    }
  }
}

export type WaveformRetimePolicyMode = 'strict-legacy' | 'qualified-audio-engine';

export type WaveformRetimeSupportDecision =
  | {
      readonly supported: true;
      readonly mode: 'silence' | 'follow-rate' | 'preserve-pitch';
      readonly policyBounds: { readonly minRate: number; readonly maxRate: number };
    }
  | {
      readonly supported: false;
      readonly reason: 'pitch-preserving' | 'replacement-audio' | 'invalid-request';
      readonly policyBounds: { readonly minRate: number; readonly maxRate: number };
    };

/**
 * Evaluates a clip against the qualified audio engine support contract (5B-04 / 4C.3-04)
 * so waveform pixel prediction never stretches a contiguous peak slice for pitch-preserving,
 * reverse, freeze, or replacement-audio material.
 */
export function evaluateWaveformRetimeSupport(
  clip: VideoClip,
  config?: Partial<AudioClipConfig>,
  retimePolicy: WaveformRetimePolicyMode = 'qualified-audio-engine',
): WaveformRetimeSupportDecision {
  const policyBounds = {
    minRate: QUALIFIED_RETIME_AUDIO_POLICY.minRate,
    maxRate: QUALIFIED_RETIME_AUDIO_POLICY.maxRate,
  };
  if (config?.mute || config?.gain === 0 || (!clip.timeRemap && clip.playbackRate === 0)) {
    return { supported: true, mode: 'silence', policyBounds };
  }
  if (config?.sourceAssetId !== undefined) {
    return { supported: false, reason: 'replacement-audio', policyBounds };
  }
  const preservePitch = clip.speedCurve?.pitchMode === 'preserve';
  if (!preservePitch) {
    return { supported: true, mode: 'follow-rate', policyBounds };
  }
  if (retimePolicy !== 'qualified-audio-engine') {
    return { supported: false, reason: 'pitch-preserving', policyBounds };
  }
  const remap = clip.timeRemap;
  if (remap !== undefined) {
    if (validateTimeRemap(remap, clip.durationUs).length > 0) {
      return { supported: false, reason: 'invalid-request', policyBounds };
    }
    let hasActiveSegment = false;
    for (let i = 1; i < remap.keyframes.length; i += 1) {
      const left = remap.keyframes[i - 1]!;
      const right = remap.keyframes[i]!;
      if (left.interpolation === 'hold') continue;
      const dt = right.timeUs - left.timeUs;
      const ds = Math.abs(right.sourceTimeUs - left.sourceTimeUs);
      if (dt <= 0 || ds === 0) continue;
      hasActiveSegment = true;
      const rate = ds / dt;
      if (rate < policyBounds.minRate - 1e-6 || rate > policyBounds.maxRate + 1e-6) {
        return { supported: false, reason: 'pitch-preserving', policyBounds };
      }
    }
    if (!hasActiveSegment) {
      return { supported: true, mode: 'silence', policyBounds };
    }
    return { supported: true, mode: 'preserve-pitch', policyBounds };
  }
  const rate = clip.speedCurve?.effectiveSpeedScale ?? clip.playbackRate ?? 1;
  if (
    !Number.isFinite(rate) ||
    rate < policyBounds.minRate - 1e-6 ||
    rate > policyBounds.maxRate + 1e-6
  ) {
    return { supported: false, reason: 'pitch-preserving', policyBounds };
  }
  return { supported: true, mode: 'preserve-pitch', policyBounds };
}

/** Predict a clip's pre-mix waveform from the same absolute PCM clock used by audio export. */
export async function predictClipWaveformPixels({
  window,
  clip,
  source,
  config,
  signal,
  pixelSlice,
  retimePolicy = 'strict-legacy',
}: {
  readonly window: WaveformPixelWindow;
  readonly clip: VideoClip;
  readonly source?: WaveformAudioSource;
  readonly config?: Partial<AudioClipConfig>;
  readonly signal: AbortSignal;
  readonly pixelSlice?: { readonly first: number; readonly end: number };
  readonly retimePolicy?: WaveformRetimePolicyMode;
}): Promise<WaveformPixels<'predicted-clip'>> {
  signal.throwIfAborted();
  const grid = pixelGrid(window, pixelSlice);
  if (typeof grid === 'string') return { kind: 'unsupported', reason: grid };
  const rate = window.sampleRate;
  const rootRange = { startUs: window.startUs, endUs: window.endUs };
  const selection = {
    rootRange,
    occurrence: { rootStartUs: clip.startUs, clipOffsetUs: 0, durationUs: clip.durationUs },
    ...(pixelSlice === undefined
      ? {}
      : { frames: { firstFrame: grid.edges[0]!, endFrame: grid.edges.at(-1)! } }),
  };
  let owned: AbsoluteAudioFrames;
  let clipFrames: AbsoluteAudioFrames;
  try {
    owned = remappedAudioOutputFrames(clip, rate, selection);
    clipFrames = remappedAudioOutputFrames(clip, rate);
  } catch (error) {
    if (error instanceof RangeError) return { kind: 'unsupported', reason: 'invalid-request' };
    throw error;
  }
  const shape = fadeGain(config, rate, clipFrames);
  if (!shape) return { kind: 'unsupported', reason: 'invalid-request' };
  const ready = () => ({ kind: 'ready', basis: 'predicted-clip', pixels: grid.pixels }) as const;
  if (owned.firstFrame === owned.endFrame) return ready();
  const support = evaluateWaveformRetimeSupport(clip, config, retimePolicy);
  if (!support.supported) {
    return { kind: 'unsupported', reason: support.reason };
  }
  if (support.mode === 'silence') {
    addSilence(grid, owned.firstFrame, owned.endFrame);
    return ready();
  }
  if (source?.status === 'no-audio' && (!clip.timeRemap || clip.speedCurve?.kind === 'video')) {
    addSilence(grid, owned.firstFrame, owned.endFrame);
    return ready();
  }
  const remap = clip.timeRemap;
  if (
    remap
      ? remap.keyframes.length > MAX_SPEED_CURVE_REMAP_KEYS ||
        (remap.direction !== 'forward' && remap.direction !== 'reverse') ||
        remap.keyframes.some(
          (key) => key.interpolation !== 'linear' && key.interpolation !== 'hold',
        ) ||
        validateTimeRemap(remap, clip.durationUs).length > 0
      : !isValidPlaybackRate(clip.playbackRate ?? 1)
  )
    return { kind: 'unsupported', reason: 'invalid-request' };
  if (
    source?.status !== 'ready' ||
    (clip.speedCurve?.audioSampleRate !== undefined &&
      clip.speedCurve.audioSampleRate !== source.sampleRate)
  )
    return { kind: 'unavailable', reason: 'source' };
  if (
    !Number.isSafeInteger(source.sampleRate) ||
    source.sampleRate <= 0 ||
    (source.sampleCount !== undefined &&
      (!Number.isSafeInteger(source.sampleCount) || source.sampleCount < 1))
  )
    return { kind: 'unavailable', reason: 'source' };

  const reads: RemappedAudioBlock[] = [];
  try {
    const blocks = remap
      ? remappedAudioBlocks(clip, source.sampleRate, rate, selection)
      : ordinaryBlocks(clip, source.sampleRate, rate, owned, selection, source.sampleCount);
    for (const block of blocks) {
      signal.throwIfAborted();
      if (reads.length >= MAX_PCM_READS) return { kind: 'unsupported', reason: 'budget' };
      if (source.sampleCount !== undefined && block.endSample > source.sampleCount)
        return { kind: 'unavailable', reason: 'coverage' };
      reads.push(block);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RangeError) return { kind: 'unsupported', reason: 'budget' };
    throw error;
  }
  let channelCount: number | undefined;
  for (const { firstFrame, endFrame, startSample, endSample } of reads) {
    signal.throwIfAborted();
    if (startSample === endSample) {
      addSilence(grid, firstFrame, endFrame);
      continue;
    }

    try {
      const pcm = await source.read({ startSample, endSample });
      signal.throwIfAborted();
      if (
        pcm.status !== 'complete' ||
        pcm.sampleRate !== source.sampleRate ||
        pcm.firstSample !== startSample ||
        !pcmShape(pcm.channels, endSample - startSample) ||
        (channelCount !== undefined && pcm.channels.length !== channelCount)
      )
        return { kind: 'unavailable', reason: 'coverage' };
      channelCount = pcm.channels.length;
      const selectionForBlock = { ...selection, frames: { firstFrame, endFrame } };
      const rendered =
        support.mode === 'preserve-pitch'
          ? renderQualifiedRetimedAudio(
              pcm.channels,
              pcm.sampleRate,
              rate,
              clip,
              startSample,
              signal,
              { mode: 'preserve-pitch', selection: selectionForBlock },
            )
          : remap
            ? await renderRemappedAudio(
                pcm.channels,
                pcm.sampleRate,
                rate,
                clip,
                startSample,
                signal,
                selectionForBlock,
              )
            : prepareExportAudioChannels(
                pcm.channels,
                pcm.sampleRate,
                rate,
                clip,
                startSample,
                selectionForBlock,
              );
      signal.throwIfAborted();
      if (
        !pcmShape(rendered, endFrame - firstFrame) ||
        !addPcm(grid, rendered, firstFrame, endFrame, shape)
      )
        return { kind: 'unavailable', reason: 'coverage' };
    } catch {
      signal.throwIfAborted();
      return { kind: 'unavailable', reason: 'coverage' };
    }
  }
  return ready();
}
