import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioPathStereoMeter } from './meter.js';

type WorkletMessage = Record<string, unknown>;

interface ProcessorInstance {
  readonly port: {
    onmessage: ((event: { readonly data: unknown }) => void) | null;
    postMessage(message: unknown): void;
  };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

type ProcessorCtor = new (options?: {
  processorOptions?: { setting?: unknown; meterReportIntervalBlocks?: unknown };
}) => ProcessorInstance;

async function loadMasterLimiterProcessor(rate = 48_000): Promise<{
  readonly Processor: ProcessorCtor;
  readonly messagesOf: (instance: ProcessorInstance) => WorkletMessage[];
}> {
  let registered: ProcessorCtor | undefined;
  const sent = new WeakMap<ProcessorInstance, WorkletMessage[]>();

  class FakeAudioWorkletProcessor {
    readonly port: ProcessorInstance['port'];
    constructor() {
      const box: WorkletMessage[] = [];
      this.port = {
        onmessage: null,
        postMessage(message: unknown) {
          box.push(message as WorkletMessage);
        },
      };
      sent.set(this as unknown as ProcessorInstance, box);
    }
  }

  (globalThis as Record<string, unknown>).sampleRate = rate;
  (globalThis as Record<string, unknown>).AudioWorkletProcessor = FakeAudioWorkletProcessor;
  (globalThis as Record<string, unknown>).registerProcessor = (
    name: string,
    ctor: ProcessorCtor,
  ) => {
    if (name === 'joy-master-limiter') registered = ctor;
  };

  vi.resetModules();
  await import('./master-limiter-worklet.js');
  if (!registered) {
    throw new Error('joy-master-limiter processor was not registered');
  }
  return {
    Processor: registered,
    messagesOf: (instance) => sent.get(instance) ?? [],
  };
}

describe('master-limiter AudioWorklet audio-path metering (5D-02)', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).sampleRate;
    delete (globalThis as Record<string, unknown>).AudioWorkletProcessor;
    delete (globalThis as Record<string, unknown>).registerProcessor;
  });

  it('retains a one-sample inter-paint impulse with independent L/R peaks and feeds AudioPathStereoMeter', async () => {
    const { Processor, messagesOf } = await loadMasterLimiterProcessor(48_000);
    // Bypassed limiter (setting disabled) emits bounded meter-report every 4 blocks (512 frames).
    const proc = new Processor({
      processorOptions: {
        setting: { enabled: false, ceiling: -1, releaseUs: 50_000 },
        meterReportIntervalBlocks: 4,
      },
    });
    const messages = messagesOf(proc);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    const silent = new Float32Array(128);

    // Block 1: single-sample 0 dBFS+ impulse on left channel only; right is quiet (-6 dBFS).
    const impulseL = new Float32Array(128);
    const rightTone = new Float32Array(128);
    impulseL[19] = -1.04;
    rightTone[63] = 0.5;
    expect(proc.process([[impulseL, rightTone]], [[outL, outR]])).toBe(true);

    // Blocks 2..4: completely silent before the bounded report flushes.
    for (let b = 0; b < 3; b++) {
      expect(proc.process([[silent, silent]], [[outL, outR]])).toBe(true);
    }

    const reports = messages.filter((m) => m.type === 'meter-report');
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.peakLeft).toBeCloseTo(1.04, 5);
    expect(report.peakRight).toBeCloseTo(0.5, 5);
    expect(report.overloadCountLeft).toBe(1);
    expect(report.overloadCountRight).toBe(0);
    expect(report.frameCount).toBe(512);
    expect(report.channelCount).toBe(2);
    expect(report.limiterBypassed).toBe(true);

    // Feed directly into AudioPathStereoMeter — retains sample-peak latch without LUFS/true-peak claims.
    const meter = new AudioPathStereoMeter(128);
    meter.ingestBlockSummary({
      peakLeft: Number(report.peakLeft),
      peakRight: Number(report.peakRight),
      overloadCountLeft: Number(report.overloadCountLeft),
      overloadCountRight: Number(report.overloadCountRight),
      frameCount: Number(report.frameCount),
      channelCount: report.channelCount === 1 ? 1 : 2,
      limiterBypassed: report.limiterBypassed === true,
    });
    const snap = meter.drainWindow();
    expect(snap.measurementMethod).toBe('sample-peak');
    expect(snap.claimsLufs).toBe(false);
    expect(snap.claimsTruePeak).toBe(false);
    expect(snap.left.overload).toBe(true);
    expect(snap.left.overloadCount).toBe(1);
    expect(snap.right.overload).toBe(false);
    expect(snap.latchedOverloadLeft).toBe(true);
    expect(snap.latchedOverloadRight).toBe(false);
  });

  it('measures opposite-polarity stereo, mono inputs, active limiter clamping, seek reset, and dispose cleanly', async () => {
    const { Processor, messagesOf } = await loadMasterLimiterProcessor(48_000);
    const proc = new Processor({
      processorOptions: {
        setting: { enabled: true, ceiling: -6, releaseUs: 50_000 },
        meterReportIntervalBlocks: 0,
      },
    });
    const messages = messagesOf(proc);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Opposite polarity (R = -L) must measure full post-limiter amplitude on both channels.
    const left = new Float32Array(128).fill(0.95);
    const right = new Float32Array(128).fill(-0.95);
    proc.process([[left, right]], [[outL, outR]]);
    proc.port.onmessage?.({ data: { type: 'meter-flush' } });
    const limited = messages.at(-1)!;
    expect(limited.type).toBe('meter-report');
    expect(limited.limiterBypassed).toBe(false);
    expect(Number(limited.peakLeft)).toBeLessThanOrEqual(Math.pow(10, -6 / 20) + 1e-4);
    expect(Number(limited.peakRight)).toBeCloseTo(Number(limited.peakLeft), 5);
    expect(limited.overloadCountLeft).toBe(0);

    // Mono input after limiter bypass sets channelCount: 1 and mirrors both channels at unity.
    proc.port.onmessage?.({ data: { type: 'setting', setting: undefined } });
    const monoIn = new Float32Array(128).fill(0.25);
    proc.process([[monoIn]], [[outL, outR]]);
    proc.port.onmessage?.({ data: { type: 'meter-flush' } });
    const mono = messages.at(-1)!;
    expect(mono.channelCount).toBe(1);
    expect(mono.limiterBypassed).toBe(true);
    expect(Number(mono.peakLeft)).toBeCloseTo(0.25, 5);
    expect(Number(mono.peakRight)).toBeCloseTo(0.25, 5);

    // Seek reset clears transient meter window and acks reset/resume.
    proc.process([[left, right]], [[outL, outR]]);
    proc.port.onmessage?.({ data: { type: 'reset', id: 7 } });
    expect(messages.at(-1)).toEqual({ type: 'reset-ack', id: 7 });
    proc.port.onmessage?.({ data: { type: 'resume', id: 7 } });
    expect(messages.at(-1)).toEqual({ type: 'resume-ack', id: 7 });
    proc.port.onmessage?.({ data: { type: 'meter-flush' } });
    expect(messages.at(-1)).toMatchObject({
      type: 'meter-report',
      peakLeft: 0,
      peakRight: 0,
      frameCount: 0,
    });

    // Dispose returns false and zeroes output.
    proc.port.onmessage?.({ data: { type: 'dispose' } });
    expect(proc.process([[left, right]], [[outL, outR]])).toBe(false);
  });
});
