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

  constructor(options?: { processorOptions?: { setting?: unknown } }) {
    super();
    const setting = options?.processorOptions?.setting;
    if (setting !== undefined && !validSetting(setting))
      throw new RangeError('Invalid master limiter setting');
    if (!Number.isFinite(sampleRate) || sampleRate <= 0)
      throw new RangeError('Invalid sample rate');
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
      return;
    }
    if (message.type === 'reset' && Number.isSafeInteger(message.id) && Number(message.id) > 0) {
      this.#resetId = Number(message.id);
      this.#reset();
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
    return true;
  }
}

registerProcessor('joy-master-limiter', MasterLimiterProcessor);
