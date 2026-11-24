import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  capture: {
    composition: {
      snapshot: { kind: 'canonical' },
      readiness: { check: vi.fn(async () => ({ font: 'ready', asset: 'ready' })) },
    },
    paintFrame: vi.fn(),
    release: vi.fn(),
  },
  createCapture: vi.fn(),
}));

vi.mock('./media-observation/isolated-composition-capture.js', () => ({
  createIsolatedCompositionCapture: harness.createCapture,
}));

import { renderHeadlessFrame } from './headless-frame-render.js';

const PNG = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1])], { type: 'image/png' });

describe('headless sampled frame renderer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.createCapture.mockReturnValue(harness.capture);
    harness.capture.composition.readiness.check.mockResolvedValue({
      font: 'ready',
      asset: 'ready',
    });
    harness.capture.paintFrame.mockResolvedValue({
      width: 640,
      height: 360,
      toBlob: (callback: BlobCallback, type?: string) =>
        callback(type === 'image/png' ? PNG : null),
    });
  });

  it('samples the requested timestamp through the isolated composition capture and returns a bounded PNG', async () => {
    const signal = new AbortController().signal;
    const bundle = {
      visual: {
        rootCompositionId: 'root',
        compositions: { root: { width: 640, height: 360 } },
      },
      timeline: {},
    };

    const result = await renderHeadlessFrame({
      bundle: bundle as never,
      timeUs: 1_250_000,
      loadAsset: vi.fn(async () => undefined),
      signal,
    });

    expect(harness.createCapture).toHaveBeenCalledWith(
      expect.objectContaining({ cspSafe: true, requireCustomLuts: true }),
    );
    expect(harness.capture.composition.readiness.check).toHaveBeenCalledWith(
      harness.capture.composition.snapshot,
      signal,
    );
    expect(harness.capture.paintFrame).toHaveBeenCalledWith(1_250_000, signal);
    expect(result).toEqual({ blob: PNG, width: 640, height: 360 });
    expect(harness.capture.release).toHaveBeenCalledOnce();
  });

  it('rejects an unavailable project font and releases the renderer before the frame is published', async () => {
    harness.capture.composition.readiness.check.mockResolvedValue({
      font: 'missing',
      asset: 'ready',
    });
    const bundle = {
      visual: {
        rootCompositionId: 'root',
        compositions: { root: { width: 640, height: 360 } },
      },
      timeline: {},
    };

    await expect(
      renderHeadlessFrame({
        bundle: bundle as never,
        timeUs: 0,
        loadAsset: vi.fn(async () => undefined),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('A project font could not be loaded.');
    expect(harness.capture.paintFrame).not.toHaveBeenCalled();
    expect(harness.capture.release).toHaveBeenCalledOnce();
  });

  it('refuses a frame whose source disappeared during capture instead of publishing a placeholder', async () => {
    let loadVisibleAsset: ((id: string) => Promise<Blob | undefined>) | undefined;
    harness.createCapture.mockImplementationOnce(
      (input: { loadProjectAssetBlob: (id: string) => Promise<Blob | undefined> }) => {
        loadVisibleAsset = input.loadProjectAssetBlob;
        return harness.capture;
      },
    );
    harness.capture.paintFrame.mockImplementationOnce(async () => {
      expect(await loadVisibleAsset?.('active-picture')).toBeUndefined();
      return {
        width: 640,
        height: 360,
        toBlob: () => {
          throw new Error('unexpected publication');
        },
      };
    });
    const bundle = {
      visual: {
        rootCompositionId: 'root',
        compositions: { root: { width: 640, height: 360 } },
      },
      timeline: {},
    };
    await expect(
      renderHeadlessFrame({
        bundle: bundle as never,
        timeUs: 0,
        loadAsset: vi.fn(async () => undefined),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('A visible frame source is unavailable or changed.');
    expect(harness.capture.release).toHaveBeenCalledOnce();
  });
});
