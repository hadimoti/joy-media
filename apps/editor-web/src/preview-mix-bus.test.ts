import { describe, expect, it, vi } from 'vitest';
import {
  createPreviewMixBus,
  connectPreviewMixSource,
  createPreviewMeteredOutput,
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
});
