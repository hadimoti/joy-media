import { describe, expect, it, vi } from 'vitest';
import { collectDecodedVideoEvidence } from './decoded-video-evidence.js';

describe('decoded video evidence', () => {
  it('reports the first decoded frame dimensions and counts every frame', async () => {
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    async function* frames() {
      yield { timestamp: 0, displayWidth: 640, displayHeight: 360, close: closeFirst };
      yield { timestamp: 1 / 30, displayWidth: 320, displayHeight: 180, close: closeSecond };
    }
    expect(await collectDecodedVideoEvidence(frames(), new AbortController().signal)).toEqual({
      decodedFrames: 2,
      firstDecodedFrame: { width: 640, height: 360 },
    });
    expect(closeFirst).toHaveBeenCalledOnce();
    expect(closeSecond).toHaveBeenCalledOnce();
  });

  it('does not invent decoded dimensions for an empty stream', async () => {
    async function* frames(): AsyncGenerator<never> {
      /* no decoded frames */
    }
    expect(await collectDecodedVideoEvidence(frames(), new AbortController().signal)).toEqual({
      decodedFrames: 0,
    });
  });

  it('closes the frame when the planned cadence is violated', async () => {
    const close = vi.fn();
    async function* frames() {
      yield { timestamp: 1, displayWidth: 16, displayHeight: 16, close };
    }
    await expect(
      collectDecodedVideoEvidence(frames(), new AbortController().signal, 30),
    ).rejects.toThrow('Decoded video cadence did not match the planned output.');
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes the current frame when verification is aborted', async () => {
    const close = vi.fn();
    const controller = new AbortController();
    controller.abort();
    async function* frames() {
      yield { timestamp: 0, displayWidth: 16, displayHeight: 16, close };
    }
    await expect(collectDecodedVideoEvidence(frames(), controller.signal)).rejects.toThrow();
    expect(close).toHaveBeenCalledOnce();
  });
});
