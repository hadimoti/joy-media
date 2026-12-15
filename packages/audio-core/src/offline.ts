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
import { measurePeak, measureLoudness, detectClipping } from './analysis.js';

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
  const empty = new Float32Array(0);
  for (let start = 0; start < left.length; start += blockSize) {
    const end = Math.min(left.length, start + blockSize);
    const [limitedLeft, limitedRight] = limiter.process(
      left.subarray(start, end),
      right?.subarray(start, end) ?? empty,
    );
    left.set(limitedLeft, start);
    right?.set(limitedRight, start);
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
  const loudnessMeasurement = measureLoudness(output, config.sampleRate);
  const clippingDetection = detectClipping(output);

  return {
    samples: output,
    channelData: [output],
    sampleRate: config.sampleRate,
    channels: config.channels,
    durationUs,
    peakLevel: peakMeasurement.peakDb,
    loudness: loudnessMeasurement.integrated,
    clipping: clippingDetection.clipping,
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

function renderStereoAudio(
  clips: readonly AudioClipRenderSpec[],
  buses: readonly AudioBus[],
  config: OfflineRenderConfig,
): OfflineRenderResult {
  const { durationUs, length, firstFrame, timeUs } = renderInterval(config);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const blockSize = config.automation?.blockSize ?? 256;
  if (!Number.isSafeInteger(blockSize) || blockSize < 1)
    throw new RangeError('automation blockSize must be a positive safe integer');
  const phase = automationBlockPhase(firstFrame, blockSize);
  const anySolo = clips.some((clip) => clip.config.solo);
  const anyBusSolo = buses.some((bus) => bus.solo);
  const master =
    buses.find((bus) => bus.id === 'master') ?? buses.find((bus) => bus.track === undefined);
  const trackBuffers = new Map<string, [Float32Array, Float32Array]>();
  for (const bus of buses)
    if (bus.track !== undefined)
      trackBuffers.set(bus.id, [new Float32Array(length), new Float32Array(length)]);
  for (const clip of clips) {
    if (anySolo && !clip.config.solo) continue;
    const bus = buses.find((candidate) => candidate.inputs.includes(clip.clipId)) ?? master;
    if (anyBusSolo && !bus?.solo) continue;
    const channels = clip.channelData ?? [clip.samples];
    if (channels.length < 1 || channels.length > 2)
      throw new RangeError('offline audio supports mono or stereo sources');
    let processed = applyChannelEffects(channels, clip.effects, config.sampleRate);
    processed = processed.map((samples) =>
      applyClipConfig(samples, clip.config, config.sampleRate),
    );
    const offset = clipSampleOffset(clip, config, firstFrame);
    const first = Math.max(0, offset);
    const end = Math.min(length, offset + Math.max(...processed.map((channel) => channel.length)));
    for (
      let block = Math.floor((first + phase) / blockSize) * blockSize - phase;
      block < end;
      block += blockSize
    ) {
      if (first >= end) break;
      const blockEnd =
        firstFrame === undefined ? Math.min(length, block + blockSize) : block + blockSize;
      const startUs = timeUs(block);
      const endUs = timeUs(blockEnd);
      const from = config.automation?.clipAt?.(clip.clipId, startUs, clip.config) ?? clip.config;
      const to = config.automation?.clipAt?.(clip.clipId, endUs, clip.config) ?? clip.config;
      const clipBus = bus?.track === undefined ? bus : undefined;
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
          processed[0]![sourceIndex] ?? 0,
          processed[1]?.[sourceIndex] ?? 0,
          pan,
          channels.length === 1,
        );
        const target = bus?.track === undefined ? undefined : trackBuffers.get(bus.id);
        (target?.[0] ?? left)[i]! += l * gain;
        (target?.[1] ?? right)[i]! += r * gain;
      }
    }
  }
  // Bound buses are true post-sum groups. Legacy buses retain their existing path.
  for (const bus of buses) {
    const buffer = trackBuffers.get(bus.id);
    if (buffer === undefined) continue;
    const [trackBufferLeft, trackBufferRight] = applyChannelEffects(
      buffer,
      config.busEffects?.get(bus.id) ?? [],
      config.sampleRate,
    );
    for (let block = -phase; length > 0 && block < length; block += blockSize) {
      const end = Math.min(length, block + blockSize);
      const startUs = timeUs(block);
      const blockEnd = firstFrame === undefined ? end : block + blockSize;
      const endUs = timeUs(blockEnd);
      const from = config.automation?.busAt?.(bus.id, startUs, bus) ?? bus;
      const to = config.automation?.busAt?.(bus.id, endUs, bus) ?? bus;
      const masterFrom =
        master && (config.automation?.busAt?.(master.id, startUs, master) ?? master);
      const masterTo = master && (config.automation?.busAt?.(master.id, endUs, master) ?? master);
      if (from.mute || masterFrom?.mute) continue;
      for (let i = Math.max(0, block); i < end; i++) {
        const fraction = (i - block) / (blockEnd - block);
        const [trackLeft, trackRight] = stereoPan(
          trackBufferLeft![i]!,
          trackBufferRight![i]!,
          interpolate(from.pan, to.pan, fraction),
          false,
        );
        const [outLeft, outRight] = stereoPan(
          trackLeft,
          trackRight,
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
  const masterEffects = master === undefined ? [] : (config.busEffects?.get(master.id) ?? []);
  if (masterEffects.length > 0) {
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
  return {
    samples,
    channelData: [left, right],
    sampleRate: config.sampleRate,
    channels: 2,
    durationUs,
    peakLevel: Math.max(measurePeak(left).peakDb, measurePeak(right).peakDb),
    loudness: measureLoudness(samples, config.sampleRate).integrated,
    clipping: detectClipping(left).clipping || detectClipping(right).clipping,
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
