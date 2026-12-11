import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IsolatedCompositionCaptureInput } from './media-observation/isolated-composition-capture.js';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./media-observation/isolated-composition-capture.js', () => ({
  createIsolatedCompositionCapture: mocks.create,
}));
import { exportSavedStillPng } from './export-saved-still.js';

describe('saved still export handoff', () => {
  const signal = new AbortController().signal;
  let release: ReturnType<typeof vi.fn>;
  let download: ReturnType<typeof vi.fn>;
  let assertCurrent: ReturnType<typeof vi.fn>;
  let paintFrame: ReturnType<typeof vi.fn>;
  let check: ReturnType<typeof vi.fn>;
  const png = new Blob(['synthetic png'], { type: 'image/png' });
  beforeEach(() => {
    release = vi.fn();
    download = vi.fn();
    assertCurrent = vi.fn(async () => undefined);
    paintFrame = vi.fn(async () => ({
      toBlob: (callback: (blob: Blob | null) => void, type: string) => {
        expect(type).toBe('image/png');
        callback(png);
      },
    }));
    check = vi.fn(async () => ({ asset: 'ready', font: 'ready', scene: 'ready', shader: 'ready' }));
    mocks.create.mockReturnValue({
      composition: { snapshot: {}, readiness: { check } },
      paintFrame,
      release,
    });
  });
  function run(visualObjects: Record<string, unknown> = {}) {
    return exportSavedStillPng({
      visualProject: { visualObjects } as IsolatedCompositionCaptureInput['visualProject'],
      timelineProject: {} as IsolatedCompositionCaptureInput['timelineProject'],
      loadProjectAssetBlob: async () => undefined,
      timeUs: 123,
      signal,
      assertCurrent,
      download,
      filename: 'still.png',
    });
  }
  it('renders the requested frame and downloads the encoded PNG after revalidation', async () => {
    await run();
    expect(mocks.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ requireCustomLuts: true }),
    );
    expect(paintFrame).toHaveBeenCalledWith(123, signal);
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledWith(png, 'still.png');
    expect(release).toHaveBeenCalledOnce();
  });
  it('refuses missing readiness and releases capture', async () => {
    check.mockResolvedValue({ asset: 'missing', font: 'ready', scene: 'ready', shader: 'ready' });
    await expect(run()).rejects.toThrow(/dependencies/);
    expect(paintFrame).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('does not publish if the saved revision becomes stale', async () => {
    assertCurrent.mockRejectedValueOnce(undefined).mockRejectedValueOnce(new Error('stale'));
    assertCurrent
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('stale'));
    await expect(run()).rejects.toThrow('stale');
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('refuses HTML scenes whose resources bypass original provenance', async () => {
    await expect(run({ scene: { kind: 'html-scene' } })).rejects.toThrow(/HTML scenes/);
    expect(download).not.toHaveBeenCalled();
  });
  it('does not publish when capture cannot resolve a required original', async () => {
    paintFrame.mockRejectedValue(new Error('Required project media is unavailable'));
    await expect(run()).rejects.toThrow('Required project media is unavailable');
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('fails if PNG encoding returns no data', async () => {
    paintFrame.mockResolvedValue({
      toBlob: (callback: (blob: Blob | null) => void) => callback(null),
    });
    await expect(run()).rejects.toThrow('PNG encoding failed');
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
});
