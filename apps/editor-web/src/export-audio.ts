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
  sourceTimeAtVideoClipTime,
  validateTimeRemap,
  type VideoClip,
} from '@joy-media/project-schema';

/** Experimental, bounded PCM primitive. Export selection remains guarded until integration is proved. */
export function renderSyntheticRemappedAudio(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
): readonly Float32Array[] {
  const frames = prepareRemappedAudio(
    channels,
    sourceSampleRate,
    outputSampleRate,
    clip,
    sourceFirstSample,
    signal,
  );
  const output = channels.map(() => new Float32Array(frames));
  renderRemappedFrames(
    channels,
    sourceSampleRate,
    outputSampleRate,
    clip,
    sourceFirstSample,
    signal,
    output,
    0,
    frames,
  );
  signal.throwIfAborted();
  return output;
}

function prepareRemappedAudio(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
): number {
  signal.throwIfAborted();
  const remap = clip.timeRemap;
  if (
    remap === undefined ||
    !['forward', 'reverse'].includes(remap.direction) ||
    remap.keyframes.some((keyframe) => !['linear', 'hold'].includes(keyframe.interpolation)) ||
    validateTimeRemap(remap, clip.durationUs).length > 0
  )
    throw new Error('Unsupported audio time remap');
  if (
    !Number.isSafeInteger(clip.startUs) ||
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0 ||
    !Number.isSafeInteger(sourceSampleRate) ||
    sourceSampleRate <= 0 ||
    !Number.isSafeInteger(outputSampleRate) ||
    outputSampleRate <= 0 ||
    !Number.isSafeInteger(sourceFirstSample) ||
    sourceFirstSample < 0 ||
    channels.length < 1 ||
    channels.length > 2 ||
    channels.some((channel) => channel.length !== channels[0]!.length)
  )
    throw new Error('Invalid synthetic audio input');
  const frames = Math.ceil((clip.durationUs * outputSampleRate) / 1_000_000);
  if (!Number.isSafeInteger(frames) || frames > 1_000_000)
    throw new Error('Synthetic audio output too long');
  return frames;
}

function renderRemappedFrames(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
  output: readonly Float32Array[],
  start: number,
  end: number,
): void {
  for (let i = start; i < end; i++) {
    if (i % 1024 === 0) signal.throwIfAborted();
    const timeUs = clip.startUs + Math.floor((i * 1_000_000) / outputSampleRate);
    if (!Number.isSafeInteger(timeUs)) throw new Error('Invalid synthetic audio time');
    const product = sourceTimeAtVideoClipTime(clip, timeUs) * sourceSampleRate;
    if (!Number.isSafeInteger(product)) throw new Error('Invalid synthetic audio source time');
    const before = Math.floor(product / 1_000_000) - sourceFirstSample;
    const fraction = (product % 1_000_000) / 1_000_000;
    if (
      before < 0 ||
      before >= channels[0]!.length ||
      (fraction !== 0 && before + 1 >= channels[0]!.length)
    )
      throw new Error('Synthetic audio source window is incomplete');
    channels.forEach((channel, index) => {
      output[index]![i] =
        channel[before]! * (1 - fraction) + (fraction === 0 ? 0 : channel[before + 1]! * fraction);
    });
  }
}

/** Cooperative rendering yields to cancellation between bounded chunks. */
export async function renderRemappedAudio(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  outputSampleRate: number,
  clip: VideoClip,
  sourceFirstSample: number,
  signal: AbortSignal,
): Promise<readonly Float32Array[]> {
  const frames = prepareRemappedAudio(
    channels,
    sourceSampleRate,
    outputSampleRate,
    clip,
    sourceFirstSample,
    signal,
  );
  const output = channels.map(() => new Float32Array(frames));
  for (let start = 0; start < frames; start += 1024) {
    signal.throwIfAborted();
    renderRemappedFrames(
      channels,
      sourceSampleRate,
      outputSampleRate,
      clip,
      sourceFirstSample,
      signal,
      output,
      start,
      Math.min(start + 1024, frames),
    );
    if (start + 1024 < frames) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  signal.throwIfAborted();
  return output;
}

/** Exact sample interval consumed by the monotonic authoritative remap, end exclusive. */
export function remappedAudioSourceWindow(
  clip: VideoClip,
  sourceSampleRate: number,
  outputSampleRate: number,
): { readonly startSample: number; readonly endSample: number } {
  const frames = prepareRemappedAudio(
    [new Float32Array(0)],
    sourceSampleRate,
    outputSampleRate,
    clip,
    0,
    new AbortController().signal,
  );
  const position = (index: number): number => {
    const timeUs = clip.startUs + Math.floor((index * 1_000_000) / outputSampleRate);
    if (!Number.isSafeInteger(timeUs)) throw new Error('Invalid synthetic audio time');
    const product = sourceTimeAtVideoClipTime(clip, timeUs) * sourceSampleRate;
    if (!Number.isSafeInteger(product) || product < 0)
      throw new Error('Invalid synthetic audio source time');
    return product;
  };
  const first = position(0);
  const last = position(frames - 1);
  const startSample = Math.floor(Math.min(first, last) / 1_000_000);
  const maximum = Math.max(first, last);
  const endSample = Math.floor(maximum / 1_000_000) + (maximum % 1_000_000 === 0 ? 1 : 2);
  if (!Number.isSafeInteger(endSample) || endSample - startSample > 1_000_000)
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
function exportAudioFrameCount(durationUs: number, outputSampleRate: number): number {
  return Math.max(1, Math.ceil((durationUs * outputSampleRate) / 1_000_000));
}

/** Source sample position of one output frame. The window math shares this formula. */
function exportAudioSourceSample(
  clip: ExportAudioClipTiming,
  index: number,
  sourceSampleRate: number,
  outputSampleRate: number,
): number {
  const rate = exportAudioRate(clip.playbackRate);
  return (
    (clip.sourceInUs * sourceSampleRate) / 1_000_000 +
    ((clip.reversed ? -1 : 1) * index * rate * sourceSampleRate) / outputSampleRate
  );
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
): readonly Float32Array[] {
  const length = exportAudioFrameCount(clip.durationUs, outputSampleRate);
  return channels.map((channel) =>
    Float32Array.from({ length }, (_, index) => {
      const source = exportAudioSourceSample(clip, index, sourceSampleRate, outputSampleRate);
      const local = source - sourceFirstSample;
      if (source < 0 || local < 0 || local >= channel.length) return 0;
      const before = Math.floor(local);
      const fraction = local - before;
      return channel[before]! * (1 - fraction) + (channel[before + 1] ?? 0) * fraction;
    }),
  );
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
): { readonly startSample: number; readonly endSample: number } {
  const last = exportAudioFrameCount(clip.durationUs, outputSampleRate) - 1;
  const first = exportAudioSourceSample(clip, 0, sourceSampleRate, outputSampleRate);
  const end = exportAudioSourceSample(clip, last, sourceSampleRate, outputSampleRate);
  return {
    startSample: Math.max(0, Math.floor(Math.min(first, end)) - margin),
    endSample: Math.floor(Math.max(first, end)) + 1 + margin,
  };
}

/** One channel of silence, as long as the channels `prepareExportAudioChannels` returns. */
export function silentExportAudioChannels(
  clip: ExportAudioClipTiming,
  outputSampleRate: number,
): readonly Float32Array[] {
  return [new Float32Array(exportAudioFrameCount(clip.durationUs, outputSampleRate))];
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
