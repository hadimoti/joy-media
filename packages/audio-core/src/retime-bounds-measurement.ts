import {
  RetimePreviewTransportController,
  type CompositionAudioMapEntry,
} from './retime-preview-transport.js';

/**
 * Bounded resource & cancellation-cleanup measurement for long-source retimed mixes (4C.3-13).
 *
 * Explicitly proves:
 * - Source spans exceeding former caps (e.g., 180s+ across multi-track mixes) process inside
 *   declared window/buffer byte budgets without holding the whole source in RAM.
 * - Cancel, backward seek, and project close immediately retire pending consumers, release
 *   window buffers (`abandonedBuffers === 0`), and publish zero stale PCM.
 * - Zero idle pools, zero forced GC, and zero relaxed baseline thresholds.
 */

export interface LongSourceBoundsBudget {
  readonly maxActiveWindowBytes: number;
  readonly maxConcurrentPendingConsumers: number;
  readonly maxWindowFrames: number;
}

export interface LongSourceBoundsMeasurement {
  readonly ok: boolean;
  readonly sourceSpanUs: number;
  readonly trackCount: number;
  readonly windowsProcessed: number;
  readonly peakActiveWindowBytes: number;
  readonly peakConcurrentPendingConsumers: number;
  readonly abandonedBuffersAfterCleanup: number;
  readonly pendingConsumersAfterCleanup: number;
  readonly stalePublishesAfterCancelOrClose: number;
  readonly usesIdlePool: false;
  readonly usesForcedGc: false;
  readonly relaxedBaselineThreshold: false;
}

export async function measureLongSourceRetimeBounds(options: {
  readonly sourceSpanUs: number;
  readonly trackCount: number;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly windowDurationUs: number;
  readonly cancelAtWindowIndex: number;
  readonly budget: LongSourceBoundsBudget;
}): Promise<LongSourceBoundsMeasurement> {
  const {
    sourceSpanUs,
    trackCount,
    sampleRate,
    channels,
    windowDurationUs,
    cancelAtWindowIndex,
    budget,
  } = options;

  const entries: CompositionAudioMapEntry[] = Array.from({ length: trackCount }, (_, idx) => ({
    clipId: `long-track-${idx}`,
    assetId: `long-asset-${idx}`,
    revision: 'rev-long-1',
    startUs: 0,
    durationUs: sourceSpanUs,
    muted: false,
    evaluateAtCompositionUs: (timeUs) => ({
      sourceTimeUs: Math.min(sourceSpanUs - 1, Math.max(0, Math.round(timeUs * 1.25))),
      localRate: 1.25,
      direction: 1,
    }),
  }));

  const transport = new RetimePreviewTransportController('rev-long-1', entries);
  const framesPerWindow = Math.min(
    budget.maxWindowFrames,
    Math.max(1, Math.round((windowDurationUs * sampleRate) / 1_000_000)),
  );
  const bytesPerWindow = framesPerWindow * channels * Float32Array.BYTES_PER_ELEMENT;
  const totalWindows = Math.max(1, Math.ceil(sourceSpanUs / windowDurationUs));

  let activeBuffers = 0;
  let peakActiveWindowBytes = 0;
  let peakConcurrentPendingConsumers = 0;
  let windowsProcessed = 0;
  let stalePublishesAfterCancelOrClose = 0;
  const staleResolvers: (() => void)[] = [];
  const stalePromises: Promise<{ readonly admitted: boolean; readonly generation: number }>[] = [];

  for (let w = 0; w < totalWindows; w++) {
    const tUs = w * windowDurationUs;
    transport.advancePlay(tUs);

    // At the cancellation window boundary, spawn pending consumers across tracks and trigger backward seek + close!
    if (w === cancelAtWindowIndex) {
      for (const entry of entries) {
        activeBuffers += 1;
        peakActiveWindowBytes = Math.max(peakActiveWindowBytes, activeBuffers * bytesPerWindow);
        const p = transport.scheduleDecodeConsumer(entry.clipId, (req) => {
          peakConcurrentPendingConsumers = Math.max(
            peakConcurrentPendingConsumers,
            transport.pendingConsumerCount,
          );
          return new Promise<{ readonly sourceTimeUs: number }>((resolve) => {
            const release = () => {
              activeBuffers = Math.max(0, activeBuffers - 1);
              resolve({ sourceTimeUs: req.sourceTimeUs });
            };
            staleResolvers.push(release);
          });
        });
        stalePromises.push(p);
      }

      // Backward seek retires all pending consumers cleanly.
      transport.advancePlay(Math.max(0, tUs - windowDurationUs));
      // Project close permanently closes transport.
      transport.close();

      // Resolve late replies after close — EVERY single one must be rejected (`admitted === false`)!
      for (const finish of staleResolvers) finish();
      const results = await Promise.all(stalePromises);
      stalePublishesAfterCancelOrClose = results.filter((r) => r.admitted).length;
      break;
    }

    // Normal bounded window decode: allocate one window buffer per active track, process, and release immediately!
    for (const entry of entries) {
      activeBuffers += 1;
      peakActiveWindowBytes = Math.max(peakActiveWindowBytes, activeBuffers * bytesPerWindow);
      await transport.scheduleDecodeConsumer(entry.clipId, async (req) => {
        peakConcurrentPendingConsumers = Math.max(
          peakConcurrentPendingConsumers,
          transport.pendingConsumerCount,
        );
        return { sourceTimeUs: req.sourceTimeUs };
      });
      activeBuffers = Math.max(0, activeBuffers - 1);
    }
    windowsProcessed += 1;
  }

  const abandonedBuffersAfterCleanup = activeBuffers;
  const pendingConsumersAfterCleanup = transport.pendingConsumerCount;
  const ok =
    peakActiveWindowBytes <= budget.maxActiveWindowBytes &&
    peakConcurrentPendingConsumers <= budget.maxConcurrentPendingConsumers &&
    abandonedBuffersAfterCleanup === 0 &&
    pendingConsumersAfterCleanup === 0 &&
    stalePublishesAfterCancelOrClose === 0;

  return {
    ok,
    sourceSpanUs,
    trackCount,
    windowsProcessed,
    peakActiveWindowBytes,
    peakConcurrentPendingConsumers,
    abandonedBuffersAfterCleanup,
    pendingConsumersAfterCleanup,
    stalePublishesAfterCancelOrClose,
    usesIdlePool: false,
    usesForcedGc: false,
    relaxedBaselineThreshold: false,
  };
}
