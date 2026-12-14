import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VisualObjectV1 } from '@joy-media/project-schema';
import { HtmlSceneSurfaceCache } from './html-scene-surfaces.js';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@joy-media/html-scene-runtime/browser', () => ({
  createScenePreviewHost: mocks.create,
  findFirstPartyScene: (id: string) => (id === 'missing' ? undefined : { id }),
  defaultVariablesForScene: () => ({}),
  viewportForScene: () => ({ width: 1080, height: 1920 }),
}));
const scene = (id = 'scene'): VisualObjectV1 =>
  ({ id, kind: 'html-scene', scenePackageId: 'title' }) as VisualObjectV1;
const size = { width: 64, height: 36 };
function host(ready: Promise<void> = Promise.resolve()) {
  return {
    ready,
    update: vi.fn(() => true),
    destroy: vi.fn(),
    capture: vi.fn(async (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    })),
  };
}

describe('HTML scene export conformance', () => {
  beforeEach(() => {
    mocks.create.mockReset();
    mocks.create.mockImplementation(() => host());
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('captures a real target-sized RGBA plane, including 4K landscape exports', async () => {
    const cache = new HtmlSceneSurfaceCache();
    const frame = await cache.captureFull({ scene: scene() }, 12_345, {
      width: 3840,
      height: 2160,
    });
    expect(frame.get('scene')).toMatchObject({ width: 3840, height: 2160 });
    expect(frame.get('scene')!.data.byteLength).toBe(33_177_600);
    expect(mocks.create.mock.results[0]!.value.update).toHaveBeenCalledWith(12_345, {});
    cache.destroy();
    expect(cache.exportMetrics().retainedFrameBytes).toBe(0);
  });

  it('retains one current frame over a ten-minute 30fps sequence, and releases retired hosts', async () => {
    const cache = new HtmlSceneSurfaceCache();
    for (let frame = 0; frame < 18_000; frame++) {
      await cache.captureFull({ scene: scene() }, Math.floor((frame * 1_000_000) / 30), size);
    }
    expect(cache.exportMetrics()).toEqual({
      capturedFrames: 18_000,
      retainedFrameBytes: 9216,
      peakFrameBytes: 9216,
      hosts: 1,
    });
    const firstHost = mocks.create.mock.results[0]!.value;
    await cache.captureFull({ next: scene('next') }, 600_000_000, size);
    expect(firstHost.destroy).toHaveBeenCalledOnce();
    expect(cache.exportMetrics().hosts).toBe(1);
    cache.destroy();
    expect(cache.exportMetrics()).toMatchObject({ retainedFrameBytes: 0, hosts: 0 });
  });

  it('rejects excessive frame memory before creating any hosts', async () => {
    const cache = new HtmlSceneSurfaceCache();
    await expect(
      cache.captureFull({ scene: scene() }, 0, { ...size, maxFrameBytes: 100 }),
    ).rejects.toThrow('memory budget');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('serializes overlapping scenes instead of allocating all captures in parallel', async () => {
    let finish: () => void = () => undefined;
    const first = host(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    mocks.create.mockReturnValueOnce(first).mockImplementation(() => host());
    const cache = new HtmlSceneSurfaceCache();
    const capture = cache.captureFull({ a: scene('a'), b: scene('b') }, 0, size);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await expect(cache.captureFull({ a: scene('a') }, 0, size)).rejects.toThrow('in progress');
    finish();
    expect((await capture).size).toBe(2);
    cache.destroy();
  });

  it.each(['ready', 'capture'] as const)(
    'cancels during %s and destroys every owned host',
    async (phase) => {
      const pending = host(phase === 'ready' ? new Promise(() => undefined) : Promise.resolve());
      if (phase === 'capture')
        pending.capture.mockImplementation(() => new Promise(() => undefined));
      mocks.create.mockReturnValue(pending);
      const cache = new HtmlSceneSurfaceCache();
      const controller = new AbortController();
      const capture = cache.captureFull({ scene: scene() }, 0, {
        ...size,
        signal: controller.signal,
      });
      const assertion = expect(capture).rejects.toMatchObject({ name: 'AbortError' });
      await Promise.resolve();
      controller.abort();
      await assertion;
      expect(pending.destroy).toHaveBeenCalledOnce();
      expect(cache.exportMetrics()).toMatchObject({ retainedFrameBytes: 0, hosts: 0 });
    },
  );

  it('times out scene readiness and surfaces capture failures without accepting missing pixels', async () => {
    vi.useFakeTimers();
    const pending = host(new Promise(() => undefined));
    mocks.create.mockReturnValueOnce(pending);
    const cache = new HtmlSceneSurfaceCache();
    const assertion = expect(
      cache.captureFull({ scene: scene() }, 0, { ...size, timeoutMs: 10 }),
    ).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(pending.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    const failed = host();
    failed.capture.mockRejectedValue(new Error('raster failed'));
    mocks.create.mockReturnValueOnce(failed);
    await expect(cache.captureFull({ scene: scene() }, 0, size)).rejects.toThrow('raster failed');
    expect(failed.destroy).toHaveBeenCalledOnce();
    expect(cache.exportMetrics().capturedFrames).toBe(0);
  });
});

describe('Monitor scene capture density', () => {
  beforeEach(() => {
    mocks.create.mockReset();
    mocks.create.mockImplementation(() => host());
  });

  it('captures a paused zoomed scene at its displayed physical density', async () => {
    const cache = new HtmlSceneSurfaceCache();
    const frames = await cache.sync({ scene: scene() }, 0, { pixelScale: 0.8 * 1.75 });
    expect(frames.get('scene')).toMatchObject({ width: 1512, height: 2688 });
    expect(mocks.create.mock.results[0]!.value.capture).toHaveBeenCalledWith(1512, 2688);
    cache.destroy();
  });

  it('distinguishes Full, Half and Quarter density at a small fitted zoom', async () => {
    const cache = new HtmlSceneSurfaceCache();
    try {
      for (const [pixelScale, width, height] of [
        [0.2, 216, 384],
        [0.1, 108, 192],
        [0.05, 54, 96],
      ]) {
        const frames = await cache.sync({ scene: scene() }, 0, { pixelScale });
        expect(frames.get('scene')).toMatchObject({ width, height });
      }
    } finally {
      cache.destroy();
    }
  });

  it('retains quarter-size capture by default and bounds multi-scene memory', async () => {
    const cache = new HtmlSceneSurfaceCache();
    expect((await cache.sync({ scene: scene() }, 0)).get('scene')).toMatchObject({
      width: 270,
      height: 480,
    });
    const scenes = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`scene-${i}`, scene(`scene-${i}`)]),
    );
    const frames = await cache.sync(scenes, 1, { pixelScale: 2 });
    expect(
      [...frames.values()].reduce((sum, frame) => sum + frame.data.byteLength, 0),
    ).toBeLessThanOrEqual(64 * 1024 * 1024);
    expect([...frames.values()].every((frame) => frame.width <= 3072 && frame.height <= 3072)).toBe(
      true,
    );
    cache.destroy();
  });
});

it('does not let an older low-resolution capture replace a newer zoom capture', async () => {
  const instance = host();
  type CaptureFrame = Awaited<ReturnType<typeof instance.capture>>;
  let release!: (value: CaptureFrame) => void;
  const first = new Promise<CaptureFrame>((resolve) => {
    release = resolve;
  });
  instance.capture.mockImplementationOnce(() => first);
  mocks.create.mockReset();
  mocks.create.mockReturnValue(instance);
  const cache = new HtmlSceneSurfaceCache();
  const old = cache.sync({ scene: scene() }, 0);
  await vi.waitFor(() => expect(instance.capture).toHaveBeenCalledOnce());
  const next = cache.sync({ scene: scene() }, 0, { pixelScale: 1.4 });
  await next;
  release({ width: 270, height: 480, data: new Uint8ClampedArray(270 * 480 * 4) });
  await old;
  expect(cache.bitmaps().get('scene')).toMatchObject({ width: 1512, height: 2688 });
  cache.destroy();
});

it('accounts for an authored scene transform and limits extreme zoom', async () => {
  mocks.create.mockReset();
  mocks.create.mockImplementation(() => host());
  const cache = new HtmlSceneSurfaceCache();
  const transformed = { ...scene(), transform: { scaleX: 2, scaleY: 0.5 } } as VisualObjectV1;
  expect(
    (await cache.sync({ scene: transformed }, 0, { pixelScale: 0.4 })).get('scene'),
  ).toMatchObject({ width: 864, height: 1536 });
  expect(
    (await cache.sync({ scene: transformed }, 0, { pixelScale: 8 })).get('scene'),
  ).toMatchObject({ width: 1620, height: 2880 });
  cache.destroy();
});

it('sends instance-specific words to both preview and full capture without leaking to another scene', async () => {
  mocks.create.mockReset();
  mocks.create.mockImplementation(() => host());
  const cache = new HtmlSceneSurfaceCache();
  const variables = { a: { title: 'Edited intro' }, b: { title: 'Other title' } };
  await cache.sync({ a: scene('a'), b: scene('b') }, 5, { pixelScale: 1, variables });
  expect(mocks.create.mock.results[0]!.value.update).toHaveBeenLastCalledWith(5, {
    title: 'Edited intro',
  });
  expect(mocks.create.mock.results[1]!.value.update).toHaveBeenLastCalledWith(5, {
    title: 'Other title',
  });
  await cache.captureFull({ a: scene('a'), b: scene('b') }, 6, { ...size, variables });
  expect(mocks.create.mock.results[0]!.value.update).toHaveBeenLastCalledWith(6, {
    title: 'Edited intro',
  });
  expect(mocks.create.mock.results[1]!.value.update).toHaveBeenLastCalledWith(6, {
    title: 'Other title',
  });
  cache.destroy();
});
