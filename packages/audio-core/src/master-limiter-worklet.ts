import { StereoPeakLimiter } from './effects.js';
import type { AudioBus } from './graph.js';

type Setting = NonNullable<AudioBus['masterLimiter']>;
type Message = { readonly data: unknown };
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: {
    onmessage: ((event: Message) => void) | null;
    postMessage(message: unknown): void;
  };
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

function validSetting(value: unknown): value is Setting {
  if (typeof value !== 'object' || value === null) return false;
  const setting = value as Record<string, unknown>;
  return (
    typeof setting.enabled === 'boolean' &&
    typeof setting.ceiling === 'number' &&
    Number.isFinite(setting.ceiling) &&
    setting.ceiling >= -120 &&
    setting.ceiling <= 0 &&
    Number.isSafeInteger(setting.releaseUs) &&
    Number(setting.releaseUs) >= 0
  );
}

/** Module entry for an AudioWorkletNode with one stereo post-mix input and output. */
class MasterLimiterProcessor extends AudioWorkletProcessor {
  #setting: Setting | undefined;
  #limiter: StereoPeakLimiter | undefined;
  #silence = new Float32Array(0);
  #disposed = false;
  #resetId: number | undefined;
  #meterPeakLeft = 0;
  #meterPeakRight = 0;
  #meterOverloadLeft = 0;
  #meterOverloadRight = 0;
  #meterFrames = 0;
  #meterBlocks = 0;
  #meterChannelCount: 1 | 2 = 2;
  #meterIntervalBlocks = 0;

  constructor(options?: {
    processorOptions?: { setting?: unknown; meterReportIntervalBlocks?: unknown };
  }) {
    super();
    const setting = options?.processorOptions?.setting;
    const interval = options?.processorOptions?.meterReportIntervalBlocks;
    if (setting !== undefined && !validSetting(setting))
      throw new RangeError('Invalid master limiter setting');
    if (
      interval !== undefined &&
      (!Number.isSafeInteger(interval) || Number(interval) < 0)
    )
      throw new RangeError('Invalid meter report interval');
    if (!Number.isFinite(sampleRate) || sampleRate <= 0)
      throw new RangeError('Invalid sample rate');
    if (interval !== undefined) this.#meterIntervalBlocks = Number(interval);
    if (setting !== undefined) this.#setSetting(setting as Setting);
    this.port.onmessage = (event) => this.#onMessage(event.data);
  }

  #setSetting(setting: Setting | undefined): void {
    if (
      setting?.enabled === this.#setting?.enabled &&
      setting?.ceiling === this.#setting?.ceiling &&
      setting?.releaseUs === this.#setting?.releaseUs
    )
      return;
    this.#setting = setting === undefined ? undefined : { ...setting };
    this.#reset();
  }

  #reset(): void {
    this.#limiter =
      this.#setting?.enabled === true
        ? new StereoPeakLimiter(this.#setting.ceiling, this.#setting.releaseUs, sampleRate)
        : undefined;
  }

  #clearMeterWindow(): void {
    this.#meterPeakLeft = 0;
    this.#meterPeakRight = 0;
    this.#meterOverloadLeft = 0;
    this.#meterOverloadRight = 0;
    this.#meterFrames = 0;
    this.#meterBlocks = 0;
  }

  #flushMeterReport(): void {
    this.port.postMessage({
      type: 'meter-report',
      peakLeft: this.#meterPeakLeft,
      peakRight: this.#meterPeakRight,
      overloadCountLeft: this.#meterOverloadLeft,
      overloadCountRight: this.#meterOverloadRight,
      frameCount: this.#meterFrames,
      channelCount: this.#meterChannelCount,
      limiterBypassed: this.#limiter === undefined,
    });
    this.#clearMeterWindow();
  }

  #error(message: string): void {
    this.port.postMessage({ type: 'error', message });
  }

  #fail(output: Float32Array[] | undefined): boolean {
    for (const channel of output ?? []) channel.fill(0);
    this.#reset();
    this.#error('Invalid audio block');
    return true;
  }

  #onMessage(value: unknown): void {
    if (this.#disposed) return;
    if (typeof value !== 'object' || value === null) {
      this.#error('Invalid message');
      return;
    }
    const message = value as Record<string, unknown>;
    if (message.type === 'dispose') {
      this.#disposed = true;
      this.#limiter = undefined;
      this.#clearMeterWindow();
      return;
    }
    if (message.type === 'meter-flush') {
      this.#flushMeterReport();
      return;
    }
    if (message.type === 'meter-reset') {
      this.#clearMeterWindow();
      return;
    }
    if (
      message.type === 'meter-config' &&
      Number.isSafeInteger(message.intervalBlocks) &&
      Number(message.intervalBlocks) >= 0
    ) {
      this.#meterIntervalBlocks = Number(message.intervalBlocks);
      return;
    }
    if (message.type === 'reset' && Number.isSafeInteger(message.id) && Number(message.id) > 0) {
      this.#resetId = Number(message.id);
      this.#reset();
      this.#clearMeterWindow();
      this.port.postMessage({ type: 'reset-ack', id: this.#resetId });
      return;
    }
    if (message.type === 'resume' && message.id === this.#resetId && this.#resetId !== undefined) {
      // No pre-seek input processed while the renderer was synchronizing can
      // contribute to the first audible post-seek block.
      this.#reset();
      this.#resetId = undefined;
      this.port.postMessage({ type: 'resume-ack', id: message.id });
      return;
    }
    if (message.type === 'resume' && Number.isSafeInteger(message.id) && Number(message.id) > 0)
      return;
    if (
      message.type === 'setting' &&
      (message.setting === undefined || validSetting(message.setting))
    ) {
      this.#setSetting(message.setting as Setting | undefined);
      return;
    }
    this.#error('Invalid message or master limiter setting');
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (this.#disposed) {
      for (const channel of output ?? []) channel.fill(0);
      return false;
    }
    if (this.#resetId !== undefined) {
      for (const channel of output ?? []) channel.fill(0);
      return true;
    }
    const input = inputs[0];
    const leftOut = output?.[0];
    const rightOut = output?.[1];
    if (
      output?.length !== 2 ||
      leftOut === undefined ||
      rightOut === undefined ||
      leftOut.length !== rightOut.length ||
      (input?.length ?? 0) > 2
    )
      return this.#fail(output);
    if (this.#silence.length !== leftOut.length) this.#silence = new Float32Array(leftOut.length);
    const left = input?.[0] ?? this.#silence;
    const right = input?.[1] ?? left;
    if (left.length !== leftOut.length || right.length !== rightOut.length)
      return this.#fail(output);
    for (let i = 0; i < left.length; i++) {
      if (!Number.isFinite(left[i]!) || !Number.isFinite(right[i]!)) return this.#fail(output);
    }
    if (this.#limiter === undefined) {
      leftOut.set(left);
      rightOut.set(right);
    } else {
      this.#limiter.processInto(left, right, leftOut, rightOut);
    }
    // Zero-allocation post-limiter L/R sample-peak & overload accumulation (5D-02).
    this.#meterChannelCount = input?.length === 1 ? 1 : 2;
    for (let i = 0; i < leftOut.length; i++) {
      const aL = Math.abs(leftOut[i]!);
      const aR = Math.abs(rightOut[i]!);
      if (aL > this.#meterPeakLeft) this.#meterPeakLeft = aL;
      if (aR > this.#meterPeakRight) this.#meterPeakRight = aR;
      if (aL >= 1) this.#meterOverloadLeft += 1;
      if (aR >= 1) this.#meterOverloadRight += 1;
    }
    this.#meterFrames += leftOut.length;
    this.#meterBlocks += 1;
    if (this.#meterIntervalBlocks > 0 && this.#meterBlocks >= this.#meterIntervalBlocks) {
      this.#flushMeterReport();
    }
    return true;
  }
}

registerProcessor('joy-master-limiter', MasterLimiterProcessor);
