import { describe, expect, it, vi } from 'vitest';
import {
  createPreviewMixBus,
  connectPreviewMixSource,
  createPreviewMeteredOutput,
  createPreviewStereoMeteredOutput,
} from './preview-mix-bus.js';

describe('preview mix bus', () => {
  it('mixes video and replacement branches into one unity bus', () => {
    const destination = { label: 'destination' } as unknown as AudioNode;
    const bus = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    const context = { destination, createGain: vi.fn(() => bus) } as unknown as AudioContext;
    const video = { connect: vi.fn() } as unknown as AudioNode;
    const replacement = { connect: vi.fn() } as unknown as AudioNode;

    const input = createPreviewMixBus(context);
    connectPreviewMixSource(video, input);
    connectPreviewMixSource(replacement, input);

    expect(input).toBe(bus);
    expect(bus.gain.value).toBe(1);
    expect(bus.connect).toHaveBeenCalledOnce();
    expect(bus.connect).toHaveBeenCalledWith(destination);
    expect(video.connect).toHaveBeenCalledWith(input);
    expect(replacement.connect).toHaveBeenCalledWith(input);
    expect(video.connect).toHaveBeenCalledOnce();
    expect(replacement.connect).toHaveBeenCalledOnce();
    expect(video.connect).not.toHaveBeenCalledWith(destination);
    expect(replacement.connect).not.toHaveBeenCalledWith(destination);
  });

  it('taps the shared output without connecting the meter to the destination', () => {
    const destination = {} as AudioNode;
    const meter = { connect: vi.fn() } as unknown as AnalyserNode;
    const output = { connect: vi.fn() };
    const context = { destination, createGain: () => output } as unknown as AudioContext;
    expect(createPreviewMeteredOutput(context, meter)).toBe(output);
    expect(output.connect.mock.calls).toEqual([[destination], [meter]]);
    expect(meter.connect).not.toHaveBeenCalled();
  });

  it('routes the bus to an injected downstream node without connecting directly to destination', () => {
    const destination = { label: 'destination' } as unknown as AudioNode;
    const processor = { label: 'processor' } as unknown as AudioNode;
    const bus = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    const context = { destination, createGain: vi.fn(() => bus) } as unknown as AudioContext;

    createPreviewMixBus(context, processor);

    expect(bus.connect).toHaveBeenCalledOnce();
    expect(bus.connect).toHaveBeenCalledWith(processor);
    expect(bus.connect).not.toHaveBeenCalledWith(destination);
  });

  it('taps independent L/R post-master channels with one speaker route, covers all source kinds, and cleans up on dispose', () => {
    const destination = { label: 'destination' } as unknown as AudioNode;
    const output = { connect: vi.fn(), disconnect: vi.fn() };
    const splitter = { connect: vi.fn(), disconnect: vi.fn() };
    let leftData = new Float32Array(64);
    let rightData = new Float32Array(64);
    const makeAnalyser = (reader: () => Float32Array) => ({
      fftSize: 2048,
      smoothingTimeConstant: 0.8,
      connect: vi.fn(),
      disconnect: vi.fn(),
      getFloatTimeDomainData: vi.fn((target: Float32Array) => {
        target.fill(0);
        target.set(reader().subarray(0, target.length));
      }),
    });
    const leftAnalyser = makeAnalyser(() => leftData);
    const rightAnalyser = makeAnalyser(() => rightData);
    const analysers = [leftAnalyser, rightAnalyser];
    let state: AudioContextState = 'running';
    const context = {
      get state() {
        return state;
      },
      destination,
      createGain: () => output,
      createChannelSplitter: vi.fn(() => splitter),
      createAnalyser: vi.fn(() => analysers.shift()!),
    } as unknown as AudioContext;

    const tap = createPreviewStereoMeteredOutput(context, { fftSize: 64 });
    // Single speaker route + independent L/R channel splitter; neither analyser connects to speakers.
    expect(output.connect.mock.calls).toEqual([[destination], [splitter]]);
    expect(splitter.connect.mock.calls).toEqual([
      [leftAnalyser, 0],
      [rightAnalyser, 1],
    ]);
    expect(leftAnalyser.connect).not.toHaveBeenCalled();
    expect(rightAnalyser.connect).not.toHaveBeenCalled();
    expect(leftAnalyser.smoothingTimeConstant).toBe(0);
    expect(rightAnalyser.smoothingTimeConstant).toBe(0);

    // Embedded-only, replacement-only, and separate-lane sources all route into the shared bus.
    const bus = { connect: vi.fn() } as unknown as AudioNode;
    const embedded = { connect: vi.fn() } as unknown as AudioNode;
    const replacement = { connect: vi.fn() } as unknown as AudioNode;
    const lane = { connect: vi.fn() } as unknown as AudioNode;
    tap.connectSource(bus, embedded, 'embedded');
    tap.connectSource(bus, replacement, 'replacement');
    tap.connectSource(bus, lane, 'separate-lane');
    expect([...tap.connectedSourceKinds()].sort()).toEqual([
      'embedded',
      'replacement',
      'separate-lane',
    ]);

    // Silence -> silent (-Infinity), Left-only -> independent L/R, Opposite polarity -> non-zero both, Mono -> mono, Suspended -> unavailable.
    expect(tap.sample()).toMatchObject({ status: 'silent', isAudible: false });
    leftData = Float32Array.from({ length: 64 }, (_, i) => (i === 5 ? 0.9 : 0));
    rightData = new Float32Array(64);
    const leftOnly = tap.sample();
    expect(leftOnly.status).toBe('stereo');
    expect(leftOnly.left.peak).toBeCloseTo(0.9, 5);
    expect(leftOnly.left.nearFullScale).toBe(true);
    expect(leftOnly.right.peak).toBe(0);
    expect(leftOnly.right.peakDb).toBe(-Infinity);

    // Reusable buffers: repeated sampling reuses the exact same Float32Array instances.
    const firstLeftArg = leftAnalyser.getFloatTimeDomainData.mock.calls[0]![0];
    const secondLeftArg = leftAnalyser.getFloatTimeDomainData.mock.calls[1]![0];
    expect(secondLeftArg).toBe(firstLeftArg);

    const monoSnap = tap.sample({ channelCount: 1 });
    expect(monoSnap.status).toBe('mono');

    state = 'suspended';
    expect(tap.sample()).toMatchObject({ status: 'unavailable', isAudible: false });

    // Cleanup on project close disconnects all meter graph nodes.
    tap.dispose();
    expect(output.disconnect).toHaveBeenCalledOnce();
    expect(splitter.disconnect).toHaveBeenCalledOnce();
    expect(leftAnalyser.disconnect).toHaveBeenCalledOnce();
    expect(rightAnalyser.disconnect).toHaveBeenCalledOnce();
  });
});
