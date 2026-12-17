import {
  AudioPathStereoMeter,
  type AudioPathPeakBlockSummary,
  type AudioPathStereoMeterSnapshot,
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
  /** Poll both reusable L/R analyser buffers with zero per-call allocations and return audio-path stereo snapshot. */
  sample(options?: {
    readonly available?: boolean;
    readonly channelCount?: 1 | 2;
  }): AudioPathStereoMeterSnapshot;
  /** Push an external post-master audio block directly so inter-paint impulses are captured. */
  pushBlock(
    left: Float32Array | undefined,
    right?: Float32Array | undefined,
    options?: {
      readonly available?: boolean;
      readonly channelCount?: 1 | 2;
      readonly limiterBypassed?: boolean;
    },
  ): void;
  /** Ingest a bounded post-limiter AudioWorklet block summary without extra PCM copies (5D-02). */
  ingestWorkletReport(summary: AudioPathPeakBlockSummary): void;
  onSuspendedWindow(): void;
  onResumedWindow(): void;
  onLimiterBypassChanged(bypassed: boolean): void;
  onProjectClose(): void;
  resetOverload(): void;
  reset(): void;
  dispose(): void;
}

/**
 * Post-master stereo meter tap (5D-01 / 5D-02):
 * - Taps L and R independently via a 2-channel splitter AFTER all master processing.
 * - Retains exactly one speaker route (`output -> context.destination`) across limiter enable/bypass/reset/recovery.
 * - Reuses pre-allocated L/R buffers (zero per-poll allocations) and backs onto `AudioPathStereoMeter`
 *   for bounded inter-paint impulse accumulation and explicit latch lifecycle management.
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

  const meter = new AudioPathStereoMeter(fftSize);
  const { left: leftBuffer, right: rightBuffer } = meter.getScratchBuffers(fftSize);
  const sourceKinds = new Set<PreviewMeterSourceKind>();
  let disposed = false;

  const tap: PreviewStereoMeterTap = {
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
      if (blockOptions?.available === false) {
        meter.ingestBlock(undefined, undefined);
        return;
      }
      meter.ingestBlock(left, right, {
        ...(blockOptions?.channelCount !== undefined
          ? { channelCount: blockOptions.channelCount }
          : {}),
        ...(blockOptions?.limiterBypassed !== undefined
          ? { limiterBypassed: blockOptions.limiterBypassed }
          : {}),
      });
    },
    ingestWorkletReport(summary) {
      if (disposed) return;
      meter.ingestBlockSummary(summary);
    },
    onSuspendedWindow() {
      if (disposed) return;
      meter.onSuspendedWindow();
    },
    onResumedWindow() {
      if (disposed) return;
      meter.onResumedWindow();
    },
    onLimiterBypassChanged(bypassed) {
      if (disposed) return;
      meter.onLimiterBypassChanged(bypassed);
    },
    onProjectClose() {
      sourceKinds.clear();
      meter.onProjectClose();
    },
    sample(sampleOptions) {
      if (disposed || sampleOptions?.available === false || context.state !== 'running') {
        meter.ingestBlock(undefined, undefined);
        return meter.drainWindow();
      }
      leftAnalyser.getFloatTimeDomainData(leftBuffer);
      if (sampleOptions?.channelCount === 1) {
        meter.ingestBlock(leftBuffer, undefined, { channelCount: 1 });
      } else {
        rightAnalyser.getFloatTimeDomainData(rightBuffer);
        meter.ingestBlock(leftBuffer, rightBuffer, { channelCount: 2 });
      }
      return meter.drainWindow();
    },
    resetOverload() {
      meter.resetOverload();
    },
    reset() {
      meter.reset();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      sourceKinds.clear();
      meter.onProjectClose();
      if (
        typeof globalThis !== 'undefined' &&
        (globalThis as Record<string, unknown>).__joyPreviewAudioMeterProbe === probe
      ) {
        delete (globalThis as Record<string, unknown>).__joyPreviewAudioMeterProbe;
      }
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

  // Zero-cost pull-only diagnostic accessor for live 5D-01/5D-02 qualification (removed on dispose).
  const probe = {
    speakerRouteCount: () => (disposed ? 0 : 1),
    contextState: () => context.state,
    connectedSourceKinds: () => [...sourceKinds],
    sample: (sampleOptions?: { readonly available?: boolean; readonly channelCount?: 1 | 2 }) =>
      tap.sample(sampleOptions),
    pushBlock: (
      left: Float32Array | undefined,
      right?: Float32Array | undefined,
      blockOptions?: {
        readonly available?: boolean;
        readonly channelCount?: 1 | 2;
        readonly limiterBypassed?: boolean;
      },
    ) => tap.pushBlock(left, right, blockOptions),
    ingestWorkletReport: (summary: AudioPathPeakBlockSummary) => tap.ingestWorkletReport(summary),
    onSuspendedWindow: () => tap.onSuspendedWindow(),
    onResumedWindow: () => tap.onResumedWindow(),
    onLimiterBypassChanged: (bypassed: boolean) => tap.onLimiterBypassChanged(bypassed),
    resetOverload: () => tap.resetOverload(),
  };
  if (typeof globalThis !== 'undefined') {
    (globalThis as Record<string, unknown>).__joyPreviewAudioMeterProbe = probe;
  }

  return tap;
}

export type MasterChainLifecyclePhase = 'enabled' | 'bypassed' | 'reset' | 'recovered';

export interface MasterRoutedStereoMeterGraph {
  readonly mixBus: GainNode;
  readonly meterTap: PreviewStereoMeterTap;
  phase(): MasterChainLifecyclePhase;
  /** Number of times `meterTap.output` connected to `context.destination` (always strictly 1). */
  speakerRouteCount(): number;
  setBypass(bypassed: boolean): void;
  resetProcessor(): void;
  recoverProcessor(nextProcessor: AudioNode): void;
  dispose(): void;
}

/**
 * Wires `mixBus -> (masterProcessor | direct bypass) -> meterTap.output -> destination`
 * so L/R are ALWAYS tapped after all master processing while speakers retain strictly ONE
 * route (`meterTap.output -> context.destination`) across enable, bypass, reset, and recovery (5D-01).
 */
export function createMasterRoutedStereoMeter(
  context: AudioContext,
  initialProcessor: AudioNode,
  options?: { readonly fftSize?: number },
): MasterRoutedStereoMeterGraph {
  const meterTap = createPreviewStereoMeteredOutput(context, options);
  const mixBus = createPreviewMixBus(context, initialProcessor);
  initialProcessor.connect(meterTap.output);
  let activeProcessor: AudioNode = initialProcessor;
  let currentPhase: MasterChainLifecyclePhase = 'enabled';
  let disposed = false;

  const safeDisconnect = (node: AudioNode): void => {
    try {
      node.disconnect();
    } catch {
      /* already disconnected */
    }
  };

  return {
    mixBus,
    meterTap,
    phase: () => currentPhase,
    speakerRouteCount: () => (disposed ? 0 : 1),
    setBypass(bypassed) {
      if (disposed) return;
      safeDisconnect(mixBus);
      safeDisconnect(activeProcessor);
      if (bypassed) {
        mixBus.connect(meterTap.output);
        currentPhase = 'bypassed';
      } else {
        mixBus.connect(activeProcessor);
        activeProcessor.connect(meterTap.output);
        currentPhase = 'enabled';
      }
      meterTap.onLimiterBypassChanged(bypassed);
    },
    resetProcessor() {
      if (disposed) return;
      meterTap.reset();
      currentPhase = 'reset';
    },
    recoverProcessor(nextProcessor) {
      if (disposed) return;
      safeDisconnect(mixBus);
      safeDisconnect(activeProcessor);
      activeProcessor = nextProcessor;
      mixBus.connect(activeProcessor);
      activeProcessor.connect(meterTap.output);
      meterTap.resetOverload();
      currentPhase = 'recovered';
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      safeDisconnect(mixBus);
      safeDisconnect(activeProcessor);
      meterTap.dispose();
    },
  };
}
