import type { AudioClipConfig, AudioBus, AudioEffect } from './graph.js';
import { applyFade } from './processing.js';
import {
  applyEq,
  applyCompressor,
  applyLimiter,
  applyStereoLimiter,
  applyGate,
  StereoPeakLimiter,
} from './effects.js';
import { measurePeak, measureIntegratedLoudness } from './analysis.js';

export interface OfflineRenderConfig {
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly startUs: number;
  readonly endUs: number;
  /** Emit only sample frames in [startUs, endUs) on the absolute timeline grid. */
  readonly outputInterval?: 'absolute-frame';
  /**
   * Optional time-varying mixer resolver. Hosts provide it from their
   * project/evaluator boundary; audio-core remains independent of that model.
   */
  readonly automation?: OfflineAudioAutomation;
  /** Post-sum effects for track-bound buses and the final master bus. */
  readonly busEffects?: ReadonlyMap<string, readonly AudioEffect[]>;
}

export interface OfflineAudioAutomation {
  /** Block size used for continuous gain/pan ramps (default 256 samples). */
  readonly blockSize?: number;
  readonly clipAt?: (clipId: string, timeUs: number, fallback: AudioClipConfig) => AudioClipConfig;
  readonly busAt?: (busId: string, timeUs: number, fallback: AudioBus) => AudioBus;
}

export interface AudioClipRenderSpec {
  readonly clipId: string;
  readonly samples: Float32Array;
  /** Planar source channels. Omit for mono sources. */
  readonly channelData?: readonly Float32Array[];
  readonly startUs: number;
  /** Prepared PCM indexed on the root timeline grid at this sample rate.
   * By default the first output frame contains config.startUs. In absolute-frame
   * mode it is the first frame at or after config.startUs. No resampling occurs.
   */
  readonly rootFrame?: {
    readonly firstFrame: number;
    readonly sampleRate: number;
  };
  readonly config: AudioClipConfig;
  readonly effects: readonly AudioEffect[];
}

const US_PER_SECOND = 1_000_000n;
const MASTER_LIMITER_BLOCK_FRAMES = 16_384;
const TRACK_MIX_BLOCK_FRAMES = 16_384;

/** Maximum live PCM in the full-array stereo mixer, including its resident input buffers. */
export const MAX_OFFLINE_STEREO_PCM_BYTES = 512 * 1024 * 1024;

interface OfflineStereoBudgetEstimate {
  readonly residentInputBytes?: number;
  /** Longest input channel that could allocate temporary clip effect or fade PCM. */
  readonly longestChannelFrames?: number;
  readonly hasBoundTracks?: boolean;
  /** A bound track with clip or bus effects needs a complete work buffer. */
  readonly usesFullTrackBuffer?: boolean;
}

function floorDiv(numerator: bigint, denominator: bigint): bigint {
  return numerator >= 0n
    ? numerator / denominator
    : -((-numerator + denominator - 1n) / denominator);
}

function safeNumber(value: bigint, message: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new RangeError(message);
  return number;
}

function absoluteFrameAtOrAfter(timeUs: number, sampleRate: bigint): bigint {
  if (!Number.isSafeInteger(timeUs)) throw new RangeError('Invalid absolute audio time');
  return -floorDiv(-BigInt(timeUs) * sampleRate, US_PER_SECOND);
}

function renderInterval(config: OfflineRenderConfig) {
  const durationUs = config.endUs - config.startUs;
  if (config.outputInterval !== 'absolute-frame') {
    return {
      durationUs,
      length: Math.floor((durationUs * config.sampleRate) / 1_000_000),
      firstFrame: undefined,
      timeUs: (sample: number) =>
        config.startUs + Math.floor((sample * 1_000_000) / config.sampleRate),
    };
  }
  if (!Number.isSafeInteger(config.sampleRate) || config.sampleRate <= 0 || durationUs < 0)
    throw new RangeError('Invalid absolute audio interval');
  const rate = BigInt(config.sampleRate);
  const firstFrame = absoluteFrameAtOrAfter(config.startUs, rate);
  const endFrame = absoluteFrameAtOrAfter(config.endUs, rate);
  return {
    durationUs,
    length: safeNumber(endFrame - firstFrame, 'Absolute audio interval exceeds safe frame range'),
    firstFrame,
    timeUs: (sample: number) =>
      safeNumber(
        floorDiv((firstFrame + BigInt(sample)) * US_PER_SECOND, rate),
        'Absolute audio sample exceeds safe time range',
      ),
  };
}

/**
 * Check a full-array stereo render before preparing its sources. Hosts may supply a
 * conservative estimate; the mixer checks again with actual input buffer sizes.
 * Returns the total reserved PCM bytes, including estimated resident input.
 */
export function assertOfflineStereoOutputBudget(
  config: OfflineRenderConfig,
  estimate: OfflineStereoBudgetEstimate = {},
): number {
  if (config.channels !== 2) throw new RangeError('The offline PCM budget requires stereo output');
  return checkStereoPcmBudget(config, renderInterval(config).length, estimate);
}

function hasStatefulEffects(effects: readonly AudioEffect[] = []): boolean {
  return effects.some((effect) => effect.kind !== 'eq' || effect.bands.length > 0);
}

function checkStereoPcmBudget(
  config: OfflineRenderConfig,
  frames: number,
  {
    residentInputBytes = 0,
    longestChannelFrames = 0,
    hasBoundTracks = true,
    usesFullTrackBuffer,
  }: OfflineStereoBudgetEstimate,
): number {
  if (
    !Number.isSafeInteger(frames) ||
    !Number.isSafeInteger(residentInputBytes) ||
    !Number.isSafeInteger(longestChannelFrames) ||
    Math.min(frames, residentInputBytes, longestChannelFrames) < 0
  )
    throw new RangeError('Invalid offline stereo PCM allocation size');

  const sampleBytes = Float32Array.BYTES_PER_ELEMENT;
  const outputBytes = sampleBytes * frames * 3; // Left, right and the mono compatibility result.
  let busEffectFrames = 0;
  for (const effects of config.busEffects?.values() ?? []) {
    if (hasStatefulEffects(effects)) {
      busEffectFrames = frames;
      break;
    }
  }
  const fullTrack = usesFullTrackBuffer ?? (longestChannelFrames > 0 || busEffectFrames > 0);
  const trackFrames = fullTrack ? frames : Math.min(frames, TRACK_MIX_BLOCK_FRAMES);
  const trackBytes = hasBoundTracks ? sampleBytes * trackFrames * 2 : 0;
  // FX stages run sequentially. A stereo EQ stage can hold two prior
  // channels plus four transient channels while constructing its result.
  const temporaryBytes =
    sampleBytes *
    Math.max(
      6 * longestChannelFrames,
      6 * busEffectFrames,
      Math.min(frames, MASTER_LIMITER_BLOCK_FRAMES) * 2,
    );
  const total = residentInputBytes + outputBytes + trackBytes + temporaryBytes;
  if (total > MAX_OFFLINE_STEREO_PCM_BYTES)
    throw new RangeError(
      `Offline stereo mix exceeds the ${MAX_OFFLINE_STEREO_PCM_BYTES / (1024 * 1024)} MiB PCM budget`,
    );
  return total;
}

function clipSampleOffset(
  clip: AudioClipRenderSpec,
  config: OfflineRenderConfig,
  outputFirst: bigint | undefined,
): number {
  if (clip.rootFrame === undefined) {
    if (outputFirst === undefined)
      return Math.floor(((clip.startUs - config.startUs) * config.sampleRate) / 1_000_000);
    const clipFirst = absoluteFrameAtOrAfter(clip.startUs, BigInt(config.sampleRate));
    return safeNumber(clipFirst - outputFirst, 'Clip audio placement exceeds safe frame range');
  }

  const { firstFrame, sampleRate } = clip.rootFrame;
  if (
    !Number.isSafeInteger(firstFrame) ||
    firstFrame < 0 ||
    !Number.isSafeInteger(firstFrame + clip.samples.length) ||
    !Number.isSafeInteger(sampleRate) ||
    sampleRate <= 0 ||
    sampleRate !== config.sampleRate ||
    !Number.isSafeInteger(config.startUs)
  )
    throw new RangeError('Invalid root frame audio placement');
  if (
    clip.channelData !== undefined &&
    (clip.channelData.length < 1 ||
      clip.channelData.length > 2 ||
      clip.channelData.some((channel) => channel.length !== clip.samples.length))
  )
    throw new RangeError('Root frame audio channels must be aligned');

  const origin =
    outputFirst ?? floorDiv(BigInt(config.startUs) * BigInt(sampleRate), US_PER_SECOND);
  return safeNumber(
    BigInt(firstFrame) - origin,
    'Root frame audio placement exceeds safe frame range',
  );
}

function automationBlockPhase(firstFrame: bigint | undefined, blockSize: number): number {
  if (firstFrame === undefined) return 0;
  const size = BigInt(blockSize);
  return Number(((firstFrame % size) + size) % size);
}

export interface OfflineRenderResult {
  /** Mono compatibility mix; use channelData when writing multichannel audio. */
  readonly samples: Float32Array;
  readonly channelData: readonly Float32Array[];
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly durationUs: number;
  readonly peakLevel: number;
  readonly loudness: number;
  readonly clipping: boolean;
}

export interface AudioRenderJob {
  readonly jobId: string;
  readonly projectId: string;
  readonly config: OfflineRenderConfig;
  readonly clips: readonly AudioClipRenderSpec[];
  readonly buses: readonly AudioBus[];
  status: 'pending' | 'rendering' | 'completed' | 'failed';
  result?: OfflineRenderResult;
  error?: string;
  progress: number;
}

export interface AudioRenderRequest {
  readonly requestId: string;
  readonly jobId: string;
  readonly outputFormat: 'wav' | 'pcm16' | 'pcm32f';
  readonly destination: string;
}

function applyEffect(samples: Float32Array, effect: AudioEffect, sampleRate: number): Float32Array {
  switch (effect.kind) {
    case 'eq':
      return applyEq(samples, effect.bands, sampleRate);
    case 'compressor':
      return applyCompressor(
        samples,
        {
          threshold: effect.threshold,
          ratio: effect.ratio,
          attackUs: effect.attackUs,
          releaseUs: effect.releaseUs,
          knee: effect.knee,
        },
        sampleRate,
      );
    case 'limiter':
      return applyLimiter(samples, effect.ceiling, effect.releaseUs, sampleRate);
    case 'gate':
      return applyGate(
        samples,
        {
          threshold: effect.threshold,
          attackUs: effect.attackUs,
          releaseUs: effect.releaseUs,
          holdUs: effect.holdUs,
        },
        sampleRate,
      );
  }
}

function applyClipEffects(
  samples: Float32Array,
  effects: readonly AudioEffect[],
  sampleRate: number,
): Float32Array {
  let result = samples;
  for (const effect of effects) {
    result = applyEffect(result, effect, sampleRate);
  }
  return result;
}

function applyChannelEffects(
  channels: readonly Float32Array[],
  effects: readonly AudioEffect[],
  sampleRate: number,
): Float32Array[] {
  let processed = [...channels];
  for (const effect of effects) {
    processed =
      effect.kind === 'limiter' && processed.length === 2
        ? applyStereoLimiter(
            processed[0]!,
            processed[1]!,
            effect.ceiling,
            effect.releaseUs,
            sampleRate,
          )
        : processed.map((samples) => applyEffect(samples, effect, sampleRate));
  }
  return processed;
}

function applyClipConfig(
  samples: Float32Array,
  config: AudioClipConfig,
  sampleRate: number,
): Float32Array {
  let result = samples;

  if (config.fadeInUs || config.fadeOutUs) {
    result = applyFade(result, config.fadeInUs ?? 0, config.fadeOutUs ?? 0, sampleRate);
  }

  return result;
}

function limitMasterOutput(
  left: Float32Array,
  right: Float32Array | undefined,
  master: AudioBus | undefined,
  sampleRate: number,
  blockSize: number,
): void {
  const setting = master?.masterLimiter;
  if (setting?.enabled !== true) return;

  const limiter = new StereoPeakLimiter(setting.ceiling, setting.releaseUs, sampleRate);
  const frames = Math.min(blockSize, left.length, MASTER_LIMITER_BLOCK_FRAMES);
  const limitedLeft = new Float32Array(frames);
  const limitedRight = new Float32Array(right === undefined ? 0 : frames);
  for (let start = 0; start < left.length; start += frames) {
    const end = Math.min(left.length, start + frames);
    const windowLeft = limitedLeft.subarray(0, end - start);
    const windowRight = limitedRight.subarray(0, end - start);
    limiter.processInto(
      left.subarray(start, end),
      right?.subarray(start, end) ?? limitedRight,
      windowLeft,
      windowRight,
    );
    left.set(windowLeft, start);
    right?.set(windowRight, start);
  }
}

export function renderOfflineAudio(
  clips: readonly AudioClipRenderSpec[],
  buses: readonly AudioBus[],
  config: OfflineRenderConfig,
): OfflineRenderResult {
  if (config.channels === 2) return renderStereoAudio(clips, buses, config);
  const { durationUs, length: totalSamples, firstFrame, timeUs } = renderInterval(config);
  const output = new Float32Array(totalSamples);

  const busBuffers = new Map<string, Float32Array>();
  for (const bus of buses) {
    busBuffers.set(bus.id, new Float32Array(totalSamples));
  }
  const anySolo = clips.some((clip) => clip.config.solo);
  const anyBusSolo = buses.some((bus) => bus.solo);
  const master =
    buses.find((bus) => bus.id === 'master') ?? buses.find((bus) => bus.track === undefined);
  const blockSize = config.automation?.blockSize ?? 256;
  if (!Number.isSafeInteger(blockSize) || blockSize < 1)
    throw new RangeError('automation blockSize must be a positive safe integer');
  const phase = automationBlockPhase(firstFrame, blockSize);

  for (const clip of clips) {
    if (config.automation?.clipAt === undefined && clip.config.mute) continue;
    if (anySolo && !clip.config.solo) continue;
    const bus = buses.find((candidate) => candidate.inputs.includes(clip.clipId)) ?? master;
    if (anyBusSolo && !bus?.solo) continue;

    if (
      firstFrame === undefined &&
      clip.rootFrame === undefined &&
      clip.startUs - config.startUs >= durationUs
    )
      continue;
    const sampleOffset = clipSampleOffset(clip, config, firstFrame);
    if (sampleOffset >= totalSamples) continue;

    let processed = applyClipEffects(clip.samples, clip.effects, config.sampleRate);
    processed = applyClipConfig(processed, clip.config, config.sampleRate);

    const targetBuffer = bus ? busBuffers.get(bus.id) : output;
    if (!targetBuffer) continue;

    const sourceStart = Math.max(0, -sampleOffset);
    const mixLength = Math.min(processed.length, totalSamples - sampleOffset);
    let blockIndex = -1;
    let startConfig = clip.config;
    let endConfig = clip.config;
    for (let i = sourceStart; i < mixLength; i++) {
      const outputSample = sampleOffset + i;
      const nextBlockIndex = Math.floor((outputSample + phase) / blockSize);
      const blockStart = nextBlockIndex * blockSize - phase;
      const blockEnd =
        firstFrame === undefined
          ? Math.min(totalSamples, blockStart + blockSize)
          : blockStart + blockSize;
      if (nextBlockIndex !== blockIndex) {
        blockIndex = nextBlockIndex;
        const startUs = timeUs(firstFrame === undefined ? outputSample : blockStart);
        const endUs = timeUs(blockEnd);
        startConfig = config.automation?.clipAt?.(clip.clipId, startUs, clip.config) ?? clip.config;
        endConfig = config.automation?.clipAt?.(clip.clipId, endUs, clip.config) ?? clip.config;
      }
      const fraction =
        blockEnd === blockStart ? 0 : (outputSample - blockStart) / (blockEnd - blockStart);
      if (startConfig.mute) continue;
      const gain = interpolate(startConfig.gain, endConfig.gain, fraction);
      const pan = interpolate(startConfig.pan, endConfig.pan, fraction);
      targetBuffer[outputSample]! += processed[i]! * gain * monoPanGain(pan);
    }
  }

  for (const bus of buses) {
    const buffer = busBuffers.get(bus.id);
    if (!buffer || (config.automation?.busAt === undefined && bus.mute)) continue;
    const processedBus = applyChannelEffects(
      [buffer],
      config.busEffects?.get(bus.id) ?? [],
      config.sampleRate,
    )[0]!;

    let blockIndex = -1;
    let startBus = bus;
    let endBus = bus;
    let startMaster = master;
    let endMaster = master;
    for (let i = 0; i < buffer.length; i++) {
      const nextBlockIndex = Math.floor((i + phase) / blockSize);
      const blockStart = nextBlockIndex * blockSize - phase;
      const blockEnd =
        firstFrame === undefined
          ? Math.min(totalSamples, blockStart + blockSize)
          : blockStart + blockSize;
      if (nextBlockIndex !== blockIndex) {
        blockIndex = nextBlockIndex;
        const startUs = timeUs(blockStart);
        const endUs = timeUs(blockEnd);
        startBus = config.automation?.busAt?.(bus.id, startUs, bus) ?? bus;
        endBus = config.automation?.busAt?.(bus.id, endUs, bus) ?? bus;
        if (bus.track !== undefined && master !== undefined) {
          startMaster = config.automation?.busAt?.(master.id, startUs, master) ?? master;
          endMaster = config.automation?.busAt?.(master.id, endUs, master) ?? master;
        }
      }
      if (startBus.mute) continue;
      const fraction = blockEnd === blockStart ? 0 : (i - blockStart) / (blockEnd - blockStart);
      let contribution =
        processedBus[i]! *
        interpolate(startBus.gain, endBus.gain, fraction) *
        monoPanGain(interpolate(startBus.pan, endBus.pan, fraction));
      if (bus.track !== undefined && startMaster !== undefined && endMaster !== undefined) {
        if (startMaster.mute) continue;
        contribution *=
          interpolate(startMaster.gain, endMaster.gain, fraction) *
          monoPanGain(interpolate(startMaster.pan, endMaster.pan, fraction));
      }
      output[i]! += contribution;
    }
  }

  const masterEffects = master === undefined ? [] : (config.busEffects?.get(master.id) ?? []);
  if (masterEffects.length > 0)
    output.set(applyChannelEffects([output], masterEffects, config.sampleRate)[0]!);

  limitMasterOutput(output, undefined, master, config.sampleRate, blockSize);
  const peakMeasurement = measurePeak(output);
  const loudness = measureIntegratedLoudness(output, config.sampleRate);

  return {
    samples: output,
    channelData: [output],
    sampleRate: config.sampleRate,
    channels: config.channels,
    durationUs,
    peakLevel: peakMeasurement.peakDb,
    loudness,
    clipping: peakMeasurement.clipping,
  };
}

/** Web Audio StereoPanner law, including stereo crossfeed at the extremes. */
function stereoPan(left: number, right: number, pan: number, mono: boolean): [number, number] {
  const p = Math.max(-1, Math.min(1, pan));
  if (mono) {
    const angle = ((p + 1) * Math.PI) / 4;
    return [left * Math.cos(angle), left * Math.sin(angle)];
  }
  const angle = ((p <= 0 ? p + 1 : p) * Math.PI) / 2;
  return p <= 0
    ? [left + right * Math.cos(angle), right * Math.sin(angle)]
    : [left * Math.cos(angle), right + left * Math.sin(angle)];
}

/** Match the two separate Float32 writes in applyFade, including overlapping fades. */
function fadedStereoSample(
  channel: Float32Array | undefined,
  index: number,
  fadeInFrames: number,
  fadeOutFrames: number,
): number {
  if (channel === undefined || index >= channel.length) return 0;
  let sample = channel[index]!;
  if (index < fadeInFrames) sample = Math.fround(sample * (index / fadeInFrames));
  const tail = index - (channel.length - fadeOutFrames);
  if (tail >= 0) sample = Math.fround(sample * (1 - tail / fadeOutFrames));
  return sample;
}

function renderStereoAudio(
  clips: readonly AudioClipRenderSpec[],
  buses: readonly AudioBus[],
  config: OfflineRenderConfig,
): OfflineRenderResult {
  const { durationUs, length, firstFrame, timeUs } = renderInterval(config);
  const blockSize = config.automation?.blockSize ?? 256;
  if (!Number.isSafeInteger(blockSize) || blockSize < 1)
    throw new RangeError('automation blockSize must be a positive safe integer');
  const phase = automationBlockPhase(firstFrame, blockSize);
  const anySolo = clips.some((clip) => clip.config.solo);
  const anyBusSolo = buses.some((bus) => bus.solo);
  const master =
    buses.find((bus) => bus.id === 'master') ?? buses.find((bus) => bus.track === undefined);

  const firstBusByInput = new Map<string, AudioBus>();
  for (const bus of buses)
    for (const input of bus.inputs)
      if (!firstBusByInput.has(input)) firstBusByInput.set(input, bus);

  const trackClips = new Map<string, AudioClipRenderSpec[]>();
  const wetTracks = new Set<string>();
  const directClips: { clip: AudioClipRenderSpec; bus: AudioBus | undefined }[] = [];
  const inputBuffers = new Set<ArrayBufferLike>();
  let longestChannelFrames = 0;
  for (const clip of clips) {
    inputBuffers.add(clip.samples.buffer);
    for (const channel of clip.channelData ?? []) inputBuffers.add(channel.buffer);
    if (anySolo && !clip.config.solo) continue;
    const bus = firstBusByInput.get(clip.clipId) ?? master;
    if (anyBusSolo && !bus?.solo) continue;
    const clipHasEffects = hasStatefulEffects(clip.effects);
    if (clipHasEffects) {
      for (const channel of clip.channelData ?? [clip.samples])
        longestChannelFrames = Math.max(longestChannelFrames, channel.length);
    }
    if (bus?.track === undefined) directClips.push({ clip, bus });
    else {
      if (clipHasEffects || hasStatefulEffects(config.busEffects?.get(bus.id)))
        wetTracks.add(bus.id);
      const group = trackClips.get(bus.id);
      if (group === undefined) trackClips.set(bus.id, [clip]);
      else group.push(clip);
    }
  }
  let residentInputBytes = 0;
  for (const buffer of inputBuffers) residentInputBytes += buffer.byteLength;
  checkStereoPcmBudget(config, length, {
    residentInputBytes,
    longestChannelFrames,
    hasBoundTracks: trackClips.size > 0,
    usesFullTrackBuffer: wetTracks.size > 0,
  });

  const left = new Float32Array(length);
  const right = new Float32Array(length);

  function prepareClip(clip: AudioClipRenderSpec) {
    const channels = clip.channelData ?? [clip.samples];
    if (channels.length < 1 || channels.length > 2)
      throw new RangeError('offline audio supports mono or stereo sources');
    const processed = hasStatefulEffects(clip.effects)
      ? applyChannelEffects(channels, clip.effects, config.sampleRate)
      : channels;
    const offset = clipSampleOffset(clip, config, firstFrame);
    const fadeInFrames = Math.floor(((clip.config.fadeInUs ?? 0) * config.sampleRate) / 1_000_000);
    const fadeOutFrames = Math.floor(
      ((clip.config.fadeOutUs ?? 0) * config.sampleRate) / 1_000_000,
    );
    return {
      clip,
      channels: processed,
      offset,
      fadeInFrames,
      fadeOutFrames,
      first: Math.max(0, offset),
      end: Math.min(length, offset + Math.max(...processed.map((channel) => channel.length))),
    };
  }

  function mixClip(
    prepared: ReturnType<typeof prepareClip>,
    destinationLeft: Float32Array,
    destinationRight: Float32Array,
    windowStart: number,
    windowEnd: number,
    clipBus?: AudioBus,
  ) {
    const { clip, channels, offset, fadeInFrames, fadeOutFrames } = prepared;
    const first = Math.max(prepared.first, windowStart);
    const end = Math.min(prepared.end, windowEnd);
    if (first >= end) return;
    for (
      let block = Math.floor((first + phase) / blockSize) * blockSize - phase;
      block < end;
      block += blockSize
    ) {
      const blockEnd =
        firstFrame === undefined ? Math.min(length, block + blockSize) : block + blockSize;
      const startUs = timeUs(block);
      const endUs = timeUs(blockEnd);
      const from = config.automation?.clipAt?.(clip.clipId, startUs, clip.config) ?? clip.config;
      const to = config.automation?.clipAt?.(clip.clipId, endUs, clip.config) ?? clip.config;
      const busFrom =
        clipBus && (config.automation?.busAt?.(clipBus.id, startUs, clipBus) ?? clipBus);
      const busTo = clipBus && (config.automation?.busAt?.(clipBus.id, endUs, clipBus) ?? clipBus);
      if (from.mute || busFrom?.mute) continue;
      for (let i = Math.max(first, block); i < Math.min(end, blockEnd); i++) {
        const fraction = (i - block) / (blockEnd - block);
        const gain =
          interpolate(from.gain, to.gain, fraction) *
          interpolate(busFrom?.gain ?? 1, busTo?.gain ?? 1, fraction);
        // Preview combines clip and master pan before the StereoPannerNode.
        const pan =
          interpolate(from.pan, to.pan, fraction) +
          interpolate(busFrom?.pan ?? 0, busTo?.pan ?? 0, fraction);
        const sourceIndex = i - offset;
        const [l, r] = stereoPan(
          fadedStereoSample(channels[0], sourceIndex, fadeInFrames, fadeOutFrames),
          fadedStereoSample(channels[1], sourceIndex, fadeInFrames, fadeOutFrames),
          pan,
          channels.length === 1,
        );
        destinationLeft[i - windowStart]! += l * gain;
        destinationRight[i - windowStart]! += r * gain;
      }
    }
  }

  function sumTrack(
    bus: AudioBus,
    [trackLeft, trackRight]: [Float32Array, Float32Array],
    windowStart: number,
    windowEnd: number,
  ) {
    for (
      let block = Math.floor((windowStart + phase) / blockSize) * blockSize - phase;
      block < windowEnd;
      block += blockSize
    ) {
      const end = Math.min(windowEnd, block + blockSize);
      const startUs = timeUs(block);
      const blockEnd =
        firstFrame === undefined ? Math.min(length, block + blockSize) : block + blockSize;
      const endUs = timeUs(blockEnd);
      const from = config.automation?.busAt?.(bus.id, startUs, bus) ?? bus;
      const to = config.automation?.busAt?.(bus.id, endUs, bus) ?? bus;
      const masterFrom =
        master && (config.automation?.busAt?.(master.id, startUs, master) ?? master);
      const masterTo = master && (config.automation?.busAt?.(master.id, endUs, master) ?? master);
      if (from.mute || masterFrom?.mute) continue;
      for (let i = Math.max(windowStart, block); i < end; i++) {
        const fraction = (i - block) / (blockEnd - block);
        const [pannedLeft, pannedRight] = stereoPan(
          trackLeft[i - windowStart]!,
          trackRight[i - windowStart]!,
          interpolate(from.pan, to.pan, fraction),
          false,
        );
        const [outLeft, outRight] = stereoPan(
          pannedLeft,
          pannedRight,
          interpolate(masterFrom?.pan ?? 0, masterTo?.pan ?? 0, fraction),
          false,
        );
        const gain =
          interpolate(from.gain, to.gain, fraction) *
          interpolate(masterFrom?.gain ?? 1, masterTo?.gain ?? 1, fraction);
        left[i]! += outLeft * gain;
        right[i]! += outRight * gain;
      }
    }
  }

  // Direct clips contribute first, followed by each bound track in bus order.
  for (const { clip, bus } of directClips) mixClip(prepareClip(clip), left, right, 0, length, bus);

  if (trackClips.size > 0) {
    const trackFrames = wetTracks.size > 0 ? length : Math.min(length, TRACK_MIX_BLOCK_FRAMES);
    const track: [Float32Array, Float32Array] = [
      new Float32Array(trackFrames),
      new Float32Array(trackFrames),
    ];
    for (const bus of buses) {
      const group = trackClips.get(bus.id);
      if (group === undefined) continue;
      if (wetTracks.has(bus.id)) {
        // Preserve uninterrupted effect history while sharing one full track pair.
        track[0].fill(0);
        track[1].fill(0);
        for (const clip of group) mixClip(prepareClip(clip), ...track, 0, length);
        const processed = applyChannelEffects(
          track,
          config.busEffects?.get(bus.id) ?? [],
          config.sampleRate,
        );
        sumTrack(bus, [processed[0]!, processed[1]!], 0, length);
        continue;
      }

      // Dry clips need only source references and offsets. Accumulate in fixed
      // windows without repeating PCM preparation or resetting automation phase.
      const prepared = group.map(prepareClip);
      let first = length;
      let end = 0;
      for (const clip of prepared) {
        if (clip.first >= clip.end) continue;
        first = Math.min(first, clip.first);
        end = Math.max(end, clip.end);
      }
      for (let start = first; start < end; start += TRACK_MIX_BLOCK_FRAMES) {
        const windowEnd = Math.min(end, start + TRACK_MIX_BLOCK_FRAMES);
        track[0].fill(0, 0, windowEnd - start);
        track[1].fill(0, 0, windowEnd - start);
        for (const clip of prepared) mixClip(clip, ...track, start, windowEnd);
        sumTrack(bus, track, start, windowEnd);
      }
    }
  }
  const masterEffects = master === undefined ? [] : (config.busEffects?.get(master.id) ?? []);
  if (hasStatefulEffects(masterEffects)) {
    const [masterLeft, masterRight] = applyChannelEffects(
      [left, right],
      masterEffects,
      config.sampleRate,
    );
    left.set(masterLeft!);
    right.set(masterRight!);
  }
  limitMasterOutput(left, right, master, config.sampleRate, blockSize);
  const samples = Float32Array.from(left, (sample, i) => (sample + right[i]!) / 2);
  const peakLeft = measurePeak(left);
  const peakRight = measurePeak(right);
  return {
    samples,
    channelData: [left, right],
    sampleRate: config.sampleRate,
    channels: 2,
    durationUs,
    peakLevel: Math.max(peakLeft.peakDb, peakRight.peakDb),
    loudness: measureIntegratedLoudness(samples, config.sampleRate),
    clipping: peakLeft.clipping || peakRight.clipping,
  };
}

function interpolate(start: number, end: number, fraction: number): number {
  return start + (end - start) * fraction;
}

/** Equivalent mono contribution of the existing linear stereo pan law. */
function monoPanGain(pan: number): number {
  const clamped = Math.max(-1, Math.min(1, pan));
  const left = clamped >= 0 ? 1 - clamped : 1;
  const right = clamped <= 0 ? 1 + clamped : 1;
  return (left + right) * 0.5;
}
