import {
  StereoMeterAccumulator,
  type StereoMeterSnapshot,
} from '@joy-media/audio-core';

/** The unity post-mix input; the caller owns any injected downstream node and its output. */
export function createPreviewMixBus(
  context: AudioContext,
  output: AudioNode = context.destination,
): GainNode {
  const input = context.createGain();
  input.connect(output);
  return input;
}

/** Route every source through the shared mix. */
export function connectPreviewMixSource(source: AudioNode, input: AudioNode): void {
  source.connect(input);
}

/** The meter reads the final output without adding a second route to the speakers. */
export function createPreviewMeteredOutput(
  context: AudioContext,
  analyser: AnalyserNode,
): GainNode {
  const output = context.createGain();
  output.connect(context.destination);
  output.connect(analyser);
  return output;
}

export type PreviewMeterSourceKind = 'embedded' | 'replacement' | 'separate-lane';

export interface PreviewStereoMeterTap {
  /** Single post-master unity output node; speakers have exactly one route from this node. */
  readonly output: GainNode;
  readonly splitter: ChannelSplitterNode;
  readonly leftAnalyser: AnalyserNode;
  readonly rightAnalyser: AnalyserNode;
  /** Route any audible source (embedded, replacement, or separate lane) into the shared master bus. */
  connectSource(bus: AudioNode, source: AudioNode, kind: PreviewMeterSourceKind): void;
  /** Recorded source kinds currently routed to this post-master meter (never assumes lane taps cover embedded). */
  connectedSourceKinds(): ReadonlySet<PreviewMeterSourceKind>;
  /** Poll both reusable L/R analyser buffers with zero per-call allocations and return stereo snapshot. */
  sample(options?: { readonly available?: boolean; readonly channelCount?: 1 | 2 }): StereoMeterSnapshot;
  /** Push an external post-master audio block directly (e.g. from AudioWorklet) so inter-paint impulses are captured. */
  pushBlock(
    left: Float32Array | undefined,
    right?: Float32Array | undefined,
    options?: { readonly available?: boolean; readonly channelCount?: 1 | 2 },
  ): void;
  resetOverload(): void;
  reset(): void;
  dispose(): void;
}

/**
 * Post-master stereo meter tap (5D-01):
 * - Taps L and R independently via a 2-channel splitter AFTER all master processing.
 * - Retains exactly one speaker route (`output -> context.destination`) across limiter enable/bypass/reset/recovery.
 * - Reuses pre-allocated L/R buffers (zero per-poll allocations) and distinguishes unavailable, silent, mono, and stereo.
 */
export function createPreviewStereoMeteredOutput(
  context: AudioContext,
  options?: { readonly fftSize?: number },
): PreviewStereoMeterTap {
  const fftSize = options?.fftSize ?? 2048;
  const output = context.createGain();
  const splitter = context.createChannelSplitter(2);
  const leftAnalyser = context.createAnalyser();
  const rightAnalyser = context.createAnalyser();
  leftAnalyser.fftSize = fftSize;
  rightAnalyser.fftSize = fftSize;
  leftAnalyser.smoothingTimeConstant = 0;
  rightAnalyser.smoothingTimeConstant = 0;

  // Exactly one audible path to speakers; meter tap branches in parallel and never connects to destination.
  output.connect(context.destination);
  output.connect(splitter);
  splitter.connect(leftAnalyser, 0);
  splitter.connect(rightAnalyser, 1);

  const leftBuffer = new Float32Array(fftSize);
  const rightBuffer = new Float32Array(fftSize);
  const accumulator = new StereoMeterAccumulator();
  const sourceKinds = new Set<PreviewMeterSourceKind>();
  let disposed = false;

  return {
    output,
    splitter,
    leftAnalyser,
    rightAnalyser,
    connectSource(bus, source, kind) {
      if (disposed) return;
      connectPreviewMixSource(source, bus);
      sourceKinds.add(kind);
    },
    connectedSourceKinds() {
      return new Set(sourceKinds);
    },
    pushBlock(left, right, blockOptions) {
      if (disposed) return;
      accumulator.pushBlock(left, right, blockOptions);
    },
    sample(sampleOptions) {
      if (disposed || sampleOptions?.available === false || context.state !== 'running') {
        accumulator.markUnavailable();
        return accumulator.readAndFlushWindow();
      }
      leftAnalyser.getFloatTimeDomainData(leftBuffer);
      if (sampleOptions?.channelCount === 1) {
        accumulator.pushBlock(leftBuffer, undefined, { available: true, channelCount: 1 });
      } else {
        rightAnalyser.getFloatTimeDomainData(rightBuffer);
        accumulator.pushBlock(leftBuffer, rightBuffer, { available: true, channelCount: 2 });
      }
      return accumulator.readAndFlushWindow();
    },
    resetOverload() {
      accumulator.resetOverload();
    },
    reset() {
      accumulator.reset();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      sourceKinds.clear();
      accumulator.reset();
      try {
        output.disconnect();
      } catch {
        /* already disconnected */
      }
      try {
        splitter.disconnect();
      } catch {
        /* already disconnected */
      }
      try {
        leftAnalyser.disconnect();
      } catch {
        /* already disconnected */
      }
      try {
        rightAnalyser.disconnect();
      } catch {
        /* already disconnected */
      }
    },
  };
}
