type LimiterSetting = {
  readonly enabled: boolean;
  readonly ceiling: number;
  readonly releaseUs: number;
};
export type PreviewLimiterStatus = 'disabled' | 'loading' | 'active' | 'error';

export interface WorkletMeterReport {
  readonly peakLeft: number;
  readonly peakRight: number;
  readonly overloadCountLeft: number;
  readonly overloadCountRight: number;
  readonly frameCount: number;
  readonly channelCount: 1 | 2;
  readonly limiterBypassed: boolean;
}
type SeekGate = {
  ready: Promise<void>;
  resolve: () => void;
  finished: boolean;
  requestId: number | undefined;
  acknowledged: boolean;
  resuming: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/** Owns only the post-mix edge. Media element sources and the mix input remain untouched. */
export class PreviewMasterLimiter {
  private revision = 0;
  private node: AudioWorkletNode | undefined;
  private setting: LimiterSetting | undefined;
  private module: Promise<void> | undefined;
  private loaded = false;
  private disposed = false;
  private nextResetId = 0;
  private seekGate: SeekGate | undefined;
  private meterReportListener: ((report: WorkletMeterReport) => void) | undefined;
  private meterIntervalBlocks = 0;
  private readonly onContextStateChange = () => {
    if (this.context.state === 'closed' && this.setting?.enabled === true) this.fail(this.revision);
  };

  constructor(
    private readonly context: AudioContext,
    private readonly input: AudioNode,
    private readonly url: string,
    private readonly report: (status: PreviewLimiterStatus) => void,
    private readonly createNode: (
      context: AudioContext,
      options: AudioWorkletNodeOptions,
    ) => AudioWorkletNode = (context, options) =>
      new AudioWorkletNode(context, 'joy-master-limiter', options),
    private readonly output: AudioNode = context.destination,
  ) {
    this.context.addEventListener('statechange', this.onContextStateChange);
  }

  private clear(): void {
    const gate = this.seekGate;
    if (gate?.timer !== undefined) clearTimeout(gate.timer);
    if (gate !== undefined) {
      gate.timer = undefined;
      gate.requestId = undefined;
      gate.acknowledged = false;
      gate.resuming = false;
    }
    this.input.disconnect();
    const node = this.node;
    this.node = undefined;
    if (node !== undefined) {
      node.onprocessorerror = null;
      node.port.onmessage = null;
      try {
        node.port.postMessage({ type: 'dispose' });
      } catch {
        /* already closed */
      }
      node.disconnect();
      node.port.close();
    }
  }

  private fail(revision: number): void {
    if (this.disposed || revision !== this.revision) return;
    this.clear();
    this.seekGate?.resolve();
    this.report('error');
  }

  set(setting: LimiterSetting | undefined): void {
    if (this.disposed) return;
    const enabled = setting?.enabled === true;
    if (
      enabled &&
      this.setting?.enabled === true &&
      setting.ceiling === this.setting.ceiling &&
      setting.releaseUs === this.setting.releaseUs
    )
      return;
    const revision = ++this.revision;
    this.setting = enabled ? { ...setting } : undefined;
    this.clear();
    if (!enabled) {
      if (this.context.state !== 'closed') this.input.connect(this.output);
      this.seekGate?.resolve();
      if (this.seekGate !== undefined) this.finishSeek(this.seekGate);
      this.report('disabled');
      return;
    }
    this.report('loading');
    if (
      !Number.isFinite(setting.ceiling) ||
      setting.ceiling < -120 ||
      setting.ceiling > 0 ||
      !Number.isSafeInteger(setting.releaseUs) ||
      setting.releaseUs < 0 ||
      this.context.state === 'closed'
    ) {
      this.fail(revision);
      return;
    }
    const attach = () => {
      if (this.disposed || revision !== this.revision) return;
      if (this.context.state === 'closed') {
        this.fail(revision);
        return;
      }
      try {
        const node = this.createNode(this.context, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
          processorOptions: {
            setting: { ...setting },
            ...(this.meterIntervalBlocks > 0
              ? { meterReportIntervalBlocks: this.meterIntervalBlocks }
              : {}),
          },
        });
        this.node = node;
        node.onprocessorerror = () => this.fail(revision);
        node.port.onmessage = (event: MessageEvent<unknown>) => {
          if (
            this.node !== node ||
            revision !== this.revision ||
            typeof event.data !== 'object' ||
            event.data === null
          )
            return;
          const message = event.data as Record<string, unknown>;
          if (message.type === 'error') {
            this.fail(revision);
            return;
          }
          if (message.type === 'meter-report') {
            if (
              this.meterReportListener !== undefined &&
              typeof message.peakLeft === 'number' &&
              typeof message.peakRight === 'number'
            ) {
              this.meterReportListener({
                peakLeft: message.peakLeft,
                peakRight: message.peakRight,
                overloadCountLeft:
                  typeof message.overloadCountLeft === 'number' ? message.overloadCountLeft : 0,
                overloadCountRight:
                  typeof message.overloadCountRight === 'number' ? message.overloadCountRight : 0,
                frameCount: typeof message.frameCount === 'number' ? message.frameCount : 0,
                channelCount: message.channelCount === 1 ? 1 : 2,
                limiterBypassed: message.limiterBypassed === true,
              });
            }
            return;
          }
          const gate = this.seekGate;
          if (gate === undefined || message.id !== gate.requestId) return;
          if (message.type === 'resume-ack' && gate.resuming) {
            if (gate.timer !== undefined) clearTimeout(gate.timer);
            this.seekGate = undefined;
            try {
              this.input.connect(node);
              this.report('active');
            } catch {
              this.fail(revision);
            }
            return;
          }
          if (message.type !== 'reset-ack' || gate.resuming || gate.acknowledged) return;
          if (gate.timer !== undefined) clearTimeout(gate.timer);
          gate.timer = undefined;
          gate.acknowledged = true;
          gate.resolve();
          this.finishSeek(gate);
        };
        node.connect(this.output);
        if (this.seekGate !== undefined) this.requestReset(this.seekGate, node, revision);
        else {
          this.input.connect(node);
          this.report('active');
        }
      } catch {
        this.fail(revision);
      }
    };
    if (this.loaded) {
      attach();
      return;
    }
    try {
      this.module ??= this.context.audioWorklet.addModule(this.url).then(() => {
        this.loaded = true;
      });
      void this.module.then(attach, () => {
        this.module = undefined;
        this.fail(revision);
      });
    } catch {
      this.module = undefined;
      this.fail(revision);
    }
  }

  private requestReset(gate: SeekGate, node: AudioWorkletNode, revision: number): void {
    const id = ++this.nextResetId;
    gate.requestId = id;
    gate.acknowledged = false;
    gate.resuming = false;
    this.report('loading');
    gate.timer = setTimeout(() => {
      if (this.seekGate === gate && gate.requestId === id) this.fail(revision);
    }, 1000);
    try {
      node.port.postMessage({ type: 'reset', id });
    } catch {
      this.fail(revision);
    }
  }

  private finishSeek(gate: SeekGate): void {
    if (this.seekGate !== gate || !gate.finished) return;
    const node = this.node;
    if (node !== undefined && !gate.acknowledged) return;
    if (node === undefined) {
      this.seekGate = undefined;
      return;
    }
    if (gate.resuming) return;
    gate.resuming = true;
    const revision = this.revision;
    gate.timer = setTimeout(() => {
      if (this.seekGate === gate && gate.resuming) this.fail(revision);
    }, 1000);
    try {
      node.port.postMessage({ type: 'resume', id: gate.requestId });
    } catch {
      this.fail(revision);
    }
  }

  /** Gate audio before media synchronization; release only after it completes. */
  reset(): { ready: Promise<void>; finish: () => void } {
    const old = this.seekGate;
    if (old !== undefined) {
      if (old.timer !== undefined) clearTimeout(old.timer);
      old.resolve();
    }
    let resolve!: () => void;
    const ready = new Promise<void>((done) => {
      resolve = done;
    });
    const gate: SeekGate = {
      ready,
      resolve,
      finished: false,
      requestId: undefined,
      acknowledged: false,
      resuming: false,
      timer: undefined,
    };
    this.seekGate = gate;
    if (this.disposed || this.node === undefined) resolve();
    else {
      this.input.disconnect();
      this.requestReset(gate, this.node, this.revision);
    }
    return {
      ready,
      finish: () => {
        gate.finished = true;
        this.finishSeek(gate);
      },
    };
  }

  /** Invalidate asynchronous work immediately, including during React's deferred graph teardown. */
  cancel(): void {
    if (this.disposed) return;
    ++this.revision;
    this.setting = undefined;
    this.clear();
    this.seekGate?.resolve();
    this.seekGate = undefined;
  }

  /** Subscribe to post-limiter stereo peak/overload reports from the audio processing path (5D-02). */
  setMeterReportListener(
    listener: ((report: WorkletMeterReport) => void) | undefined,
    intervalBlocks = 0,
  ): void {
    this.meterReportListener = listener;
    this.meterIntervalBlocks =
      Number.isSafeInteger(intervalBlocks) && intervalBlocks > 0 ? intervalBlocks : 0;
    if (this.node !== undefined) {
      try {
        this.node.port.postMessage({
          type: 'meter-config',
          intervalBlocks: this.meterIntervalBlocks,
        });
      } catch {
        /* port closed */
      }
    }
  }

  /** Request an immediate post-limiter block-peak flush from the active AudioWorkletNode. */
  flushMeter(): void {
    if (this.disposed || this.node === undefined) return;
    try {
      this.node.port.postMessage({ type: 'meter-flush' });
    } catch {
      /* port closed */
    }
  }

  /** Clear accumulated worklet window maxima without changing limiter release state. */
  resetMeter(): void {
    if (this.disposed || this.node === undefined) return;
    try {
      this.node.port.postMessage({ type: 'meter-reset' });
    } catch {
      /* port closed */
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.meterReportListener = undefined;
    this.cancel();
    this.disposed = true;
    this.context.removeEventListener('statechange', this.onContextStateChange);
  }
}
