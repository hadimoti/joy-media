/**
 * Composition-map-driven preview transport & seek controller for curved/remapped audio (4C.3-09).
 *
 * Ensures seek, continuous playback, loop/restart, and nested occurrence projection all
 * evaluate the exact same composition-time -> source-time map (zero divergent constant-rate
 * fallback), while generation + draft-revision leases retire stale consumers on rapid mute/seek/play,
 * backward seeks, revision changes, source replacement, cancellation, and project close.
 */

export interface CompositionAudioSampleLookup {
  readonly sourceTimeUs: number;
  /** Instantaneous speed ratio (0 = freeze/hold silence). */
  readonly localRate: number;
  readonly direction: -1 | 0 | 1;
}

export interface CompositionAudioMapEntry {
  readonly clipId: string;
  readonly assetId: string;
  readonly revision: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly muted: boolean;
  /** Optional nested occurrence offset into the child clip's map. */
  readonly nestedOffsetUs?: number | undefined;
  /** Shared exact map evaluator used identically by seek AND continuous playback. */
  readonly evaluateAtCompositionUs: (
    compositionTimeUs: number,
  ) => CompositionAudioSampleLookup | undefined;
}

export interface TransportDecodeRequest {
  readonly clipId: string;
  readonly assetId: string;
  readonly revision: string;
  readonly compositionTimeUs: number;
  readonly sourceTimeUs: number;
  readonly localRate: number;
  readonly direction: -1 | 0 | 1;
  readonly generation: number;
  readonly signal: AbortSignal;
}

export interface TransportPlaybackStep {
  readonly generation: number;
  readonly revision: string;
  readonly compositionTimeUs: number;
  readonly mode: 'seek' | 'play' | 'loop-restart';
  readonly activeClips: readonly {
    readonly clipId: string;
    readonly assetId: string;
    readonly sourceTimeUs: number;
    readonly localRate: number;
    readonly direction: -1 | 0 | 1;
    readonly silent: boolean;
  }[];
  readonly retiredConsumerCount: number;
}

interface PendingConsumer {
  readonly generation: number;
  readonly revision: string;
  readonly controller: AbortController;
  settled: boolean;
}

export class RetimePreviewTransportController {
  private generation = 0;
  private revision: string;
  private entries: readonly CompositionAudioMapEntry[];
  private compositionTimeUs = 0;
  private playing = false;
  private closed = false;
  private readonly pending = new Set<PendingConsumer>();
  private readonly publishedOutputs: {
    readonly generation: number;
    readonly clipId: string;
    readonly sourceTimeUs: number;
  }[] = [];

  constructor(initialRevision: string, entries: readonly CompositionAudioMapEntry[] = []) {
    this.revision = initialRevision;
    this.entries = [...entries];
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get currentRevision(): string {
    return this.revision;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingConsumerCount(): number {
    return this.pending.size;
  }

  get published(): readonly {
    readonly generation: number;
    readonly clipId: string;
    readonly sourceTimeUs: number;
  }[] {
    return this.publishedOutputs;
  }

  private retirePendingConsumers(): number {
    let count = 0;
    for (const consumer of this.pending) {
      if (!consumer.settled) {
        consumer.settled = true;
        consumer.controller.abort();
        count += 1;
      }
    }
    this.pending.clear();
    return count;
  }

  private evaluateMapAt(
    timeUs: number,
    mode: 'seek' | 'play' | 'loop-restart',
    retiredConsumerCount: number,
  ): TransportPlaybackStep {
    const activeClips: {
      readonly clipId: string;
      readonly assetId: string;
      readonly sourceTimeUs: number;
      readonly localRate: number;
      readonly direction: -1 | 0 | 1;
      readonly silent: boolean;
    }[] = [];

    for (const entry of this.entries) {
      if (timeUs < entry.startUs || timeUs >= entry.startUs + entry.durationUs) continue;
      const mappedTimeUs = timeUs + (entry.nestedOffsetUs ?? 0);
      const sample = entry.evaluateAtCompositionUs(mappedTimeUs);
      if (!sample) continue;
      activeClips.push({
        clipId: entry.clipId,
        assetId: entry.assetId,
        sourceTimeUs: sample.sourceTimeUs,
        localRate: sample.localRate,
        direction: sample.direction,
        silent: entry.muted || sample.localRate === 0 || sample.direction === 0,
      });
    }

    return {
      generation: this.generation,
      revision: this.revision,
      compositionTimeUs: timeUs,
      mode,
      activeClips,
      retiredConsumerCount,
    };
  }

  /** Seek forward or backward using the exact shared composition map (retires stale pending consumers). */
  seek(timeUs: number): TransportPlaybackStep {
    if (this.closed) {
      throw new Error('Cannot seek a closed preview transport.');
    }
    this.generation += 1;
    const retired = this.retirePendingConsumers();
    this.compositionTimeUs = Math.max(0, Math.round(timeUs));
    return this.evaluateMapAt(this.compositionTimeUs, 'seek', retired);
  }

  /** Advance continuous playback using the EXACT same composition map evaluator as seek(). */
  advancePlay(timeUs: number): TransportPlaybackStep {
    if (this.closed) {
      throw new Error('Cannot advance a closed preview transport.');
    }
    this.playing = true;
    const clamped = Math.max(0, Math.round(timeUs));
    const isBackwardJump = clamped < this.compositionTimeUs;
    const retired = isBackwardJump ? this.retirePendingConsumers() : 0;
    if (isBackwardJump) this.generation += 1;
    this.compositionTimeUs = clamped;
    return this.evaluateMapAt(
      this.compositionTimeUs,
      isBackwardJump ? 'loop-restart' : 'play',
      retired,
    );
  }

  /** Loop restart back to `loopStartUs` cleanly retires pending consumers and evaluates from the shared map. */
  loopRestart(loopStartUs: number): TransportPlaybackStep {
    if (this.closed) {
      throw new Error('Cannot loop-restart a closed preview transport.');
    }
    this.generation += 1;
    const retired = this.retirePendingConsumers();
    this.compositionTimeUs = Math.max(0, Math.round(loopStartUs));
    return this.evaluateMapAt(this.compositionTimeUs, 'loop-restart', retired);
  }

  /** Update draft revision or replaced source entries — immediately retires stale leases so old originals cannot be reused. */
  updateRevision(nextRevision: string, nextEntries: readonly CompositionAudioMapEntry[]): number {
    this.generation += 1;
    this.revision = nextRevision;
    this.entries = [...nextEntries];
    return this.retirePendingConsumers();
  }

  /** Toggle clip mute cleanly without stalling transport; retires stale pending consumers for the muted state transition. */
  setClipMuted(clipId: string, muted: boolean): number {
    this.generation += 1;
    this.entries = this.entries.map((entry) =>
      entry.clipId === clipId ? { ...entry, muted } : entry,
    );
    return this.retirePendingConsumers();
  }

  /**
   * Schedule an async decode consumer fenced by (generation, revision).
   * Late completions after seek, mute, revision change, cancellation, or project close are silently discarded.
   */
  async scheduleDecodeConsumer(
    clipId: string,
    decode: (req: TransportDecodeRequest) => Promise<{ readonly sourceTimeUs: number }>,
  ): Promise<{ readonly admitted: boolean; readonly generation: number }> {
    if (this.closed) return { admitted: false, generation: this.generation };
    const entry = this.entries.find((e) => e.clipId === clipId);
    if (!entry || entry.muted) return { admitted: false, generation: this.generation };
    const mappedTimeUs = this.compositionTimeUs + (entry.nestedOffsetUs ?? 0);
    const sample = entry.evaluateAtCompositionUs(mappedTimeUs);
    if (!sample || sample.localRate === 0 || sample.direction === 0) {
      return { admitted: false, generation: this.generation };
    }
    const generation = this.generation;
    const revision = this.revision;
    const controller = new AbortController();
    const consumer: PendingConsumer = { generation, revision, controller, settled: false };
    this.pending.add(consumer);
    try {
      const output = await decode({
        clipId: entry.clipId,
        assetId: entry.assetId,
        revision,
        compositionTimeUs: this.compositionTimeUs,
        sourceTimeUs: sample.sourceTimeUs,
        localRate: sample.localRate,
        direction: sample.direction,
        generation,
        signal: controller.signal,
      });
      if (
        this.closed ||
        consumer.settled ||
        controller.signal.aborted ||
        generation !== this.generation ||
        revision !== this.revision
      ) {
        return { admitted: false, generation };
      }
      this.publishedOutputs.push({
        generation,
        clipId: entry.clipId,
        sourceTimeUs: output.sourceTimeUs,
      });
      return { admitted: true, generation };
    } finally {
      consumer.settled = true;
      this.pending.delete(consumer);
    }
  }

  /** Cancel active playback and release all pending consumers. */
  cancel(): number {
    this.playing = false;
    this.generation += 1;
    return this.retirePendingConsumers();
  }

  /** Project close: permanently closes transport, releases all pending consumers, and blocks late revival. */
  close(): number {
    this.playing = false;
    this.closed = true;
    this.generation += 1;
    this.entries = [];
    return this.retirePendingConsumers();
  }
}
