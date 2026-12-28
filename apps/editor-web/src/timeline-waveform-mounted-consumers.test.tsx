// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { extractWavWaveformPeaks } from '@joy-media/audio-core';
import { ProjectWaveform } from './LibraryWaveform.js';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { clearTimelineMediaCaches, TimelineMediaCacheScope } from './timeline-media-cache.js';
import {
  LIBRARY_WAVEFORM_MAX_HEIGHT_RATIO,
  LIBRARY_WAVEFORM_PALETTE,
} from './waveform-canvas-painter.js';

const desktop = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./desktop-client.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requestDesktopWaveformPeaks: desktop.request,
}));
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const rate = 8000,
  frames = 16001;
function wav(impulses: boolean) {
  const bytes = new Uint8Array(44 + frames * 4),
    view = new DataView(bytes.buffer);
  for (const [at, text] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ] as const)
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, frames * 4, true);
  if (impulses)
    for (const [frame, sample] of [
      [4000, 24576],
      [16000, 16384],
    ] as const) {
      view.setInt16(44 + frame * 4, sample, true);
      view.setInt16(46 + frame * 4, -sample, true);
    }
  return {
    bytes,
    blob: new NodeBlob([bytes], { type: 'audio/wav' }) as unknown as Blob,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
async function packed(source: ReturnType<typeof wav>) {
  async function* read() {
    for (let i = 0; i < source.bytes.length; i += 1024) yield source.bytes.subarray(i, i + 1024);
  }
  return extractWavWaveformPeaks(
    { sha256: source.sha256, sourceBytes: source.bytes.length },
    read(),
  );
}
class NodeAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly lanes: Float32Array[];
  constructor(options: { numberOfChannels: number; length: number; sampleRate: number }) {
    this.numberOfChannels = options.numberOfChannels;
    this.length = options.length;
    this.sampleRate = options.sampleRate;
    this.lanes = Array.from(
      { length: options.numberOfChannels },
      () => new Float32Array(options.length),
    );
  }
  copyToChannel(source: Float32Array, channel: number) {
    this.lanes[channel]!.set(source);
  }
  getChannelData(channel: number) {
    return this.lanes[channel]!;
  }
}
afterEach(() => {
  clearTimelineMediaCaches();
  desktop.request.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function exerciseMountedWaveform(fineZoom: boolean, sourceProgress = false) {
  const loud = wav(true),
    silent = wav(false);
  const [loudPacked, silentPacked] = await Promise.all([packed(loud), packed(silent)]);
  const sourceMap = new Map([
    ['w1', loudPacked],
    ['w2', silentPacked],
  ]);
  desktop.request.mockImplementation(async ({ revision }: { revision: string }) => {
    const result = sourceMap.get(revision)!;
    return { kind: 'ready', ...result };
  });
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('AudioBuffer', NodeAudioBuffer);
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() =>
          this.cb(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      disconnect() {}
      unobserve() {}
    },
  );
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    right: 160,
    top: 0,
    bottom: 40,
    width: 160,
    height: 40,
    toJSON: () => ({}),
  });
  let fills: string[] = [];
  let strokes: string[] = [];
  let points: { x: number; y: number }[] = [];
  let clipRects: { x: number; y: number; w: number; h: number }[] = [];
  const context = {
    setTransform() {},
    clearRect() {
      fills = [];
      strokes = [];
      points = [];
      clipRects = [];
    },
    fillText() {},
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    rect(x: number, y: number, w: number, h: number) {
      clipRects.push({ x, y, w, h });
    },
    clip() {},
    moveTo(x: number, y: number) {
      points.push({ x, y });
    },
    lineTo(x: number, y: number) {
      points.push({ x, y });
    },
    fill() {
      fills.push(this.fillStyle);
    },
    stroke() {
      strokes.push(this.strokeStyle);
    },
    fillRect() {},
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'miter',
  };
  const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const scope = new TimelineMediaCacheScope();
  let current = loud;
  const load = vi.fn(async () => current.blob);
  const render = (
    source: ReturnType<typeof wav>,
    revision: string,
    widthPx = 160,
    durationUs = 2_000_125,
    sourceTimeUs?: number,
  ) => {
    const witness = {
      source: {
        kind: 'project',
        projectId: 'project',
        projectAssetId: 'project-audio',
        revision,
      } as const,
      expectedHash: source.sha256,
      expectedBytes: source.blob.size,
    };
    root.render(
      <>
        <ProjectWaveform
          projectId={witness.source.projectId}
          projectAssetId={witness.source.projectAssetId}
          revision={revision}
          expectedHash={witness.expectedHash}
          expectedBytes={witness.expectedBytes}
          cacheScope={scope}
          readOriginal={load}
          playing={sourceTimeUs !== undefined}
          sourceTimeUs={sourceTimeUs}
        />
        <TimelineElementMedia
          kind="audio"
          widthPx={widthPx}
          pixelsPerSecond={80}
          media={{ assetId: 'project-audio', sourceInUs: 0, durationUs }}
          cacheScope={scope}
          projectWaveform={witness}
          loadAssetBlob={load}
        />
      </>,
    );
  };
  const origin = () =>
    host.querySelector<HTMLElement>('.timeline-clip-waveform')?.dataset.waveformOrigin;
  const heights = () =>
    [...host.querySelectorAll<HTMLElement>('.timeline-clip-wave-bar')].map((e) =>
      parseFloat(e.style.height),
    );
  try {
    await act(async () => render(loud, 'w1'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await vi.waitFor(() => {
      expect(host.querySelector('canvas')?.dataset.waveformState).toBe('ready');
      expect(heights()).toHaveLength(46);
      expect(origin()).toBe('packed');
      expect(desktop.request).toHaveBeenCalledOnce();
      expect(load).not.toHaveBeenCalled();
    });
    const baselineY = 39.5;
    const usableHeight = 38 * LIBRARY_WAVEFORM_MAX_HEIGHT_RATIO;
    // Deduplicate curve peaks (fill path + contour stroke path share vertices).
    const peakSamples = new Map<number, number>();
    for (const pt of points) {
      const amp = baselineY - pt.y;
      if (amp > 0.01) peakSamples.set(Math.round(pt.x * 100), amp);
    }
    expect(fills).toEqual([LIBRARY_WAVEFORM_PALETTE.fill]);
    expect(peakSamples.size).toBeLessThan(5);
    // PCM impulse at 0.5s, 75% magnitude; a separate 50% impulse is at the final sample.
    expect(
      [...peakSamples.entries()].some(
        ([x100, amp]) => x100 >= 3600 && x100 <= 4200 && Math.abs(amp - 0.75 * usableHeight) < 0.05,
      ),
    ).toBe(true);
    expect(
      [...peakSamples.entries()].some(
        ([x100, amp]) => x100 >= 15600 && Math.abs(amp - 0.5 * usableHeight) < 0.05,
      ),
    ).toBe(true);
    expect(heights().some((h, i) => i >= 10 && i <= 12 && Math.abs(h - 75) < 0.004)).toBe(true);
    expect(Math.abs(heights().at(-1)! - 50)).toBeLessThan(0.004);
    expect(heights().filter((h) => h > 0).length).toBeLessThan(5);
    if (sourceProgress) {
      await act(async () => render(loud, 'w1', 160, 2_000_125, 1_000_000));
      expect(fills).toEqual([LIBRARY_WAVEFORM_PALETTE.fill, LIBRARY_WAVEFORM_PALETTE.playedFill]);
      expect(strokes).toContain(LIBRARY_WAVEFORM_PALETTE.playedContour);
      expect(strokes).toContain(LIBRARY_WAVEFORM_PALETTE.playhead);
      expect(clipRects.some((r) => r.x === 0 && Math.abs(r.w - 80) < 0.1 && r.h === 40)).toBe(true);
      await act(async () => render(loud, 'w1'));
      expect(fills).toEqual([LIBRARY_WAVEFORM_PALETTE.fill]);
      expect(strokes).not.toContain(LIBRARY_WAVEFORM_PALETTE.playhead);
      expect(desktop.request).toHaveBeenCalledOnce();
      return;
    }
    // Zoom projects a fresh bar count from the same checked record.
    await act(async () => render(loud, 'w1', 240));
    expect(heights()).toHaveLength(68);
    expect(origin()).toBe('packed');
    expect(desktop.request).toHaveBeenCalledOnce();
    await act(async () => {
      render(loud, 'w1', 767, 1_000_000);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(origin()).toBe('packed');
    expect(heights()).toHaveLength(219);
    expect(heights().filter((h) => h > 0)).toEqual([75, 75]);
    expect(desktop.request).toHaveBeenCalledOnce();
    expect(load).not.toHaveBeenCalled();
    if (fineZoom) {
      // At this scale each bar spans less source time than a packed peak bucket.
      await act(async () => render(loud, 'w1', 3500, 1_000_000));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      expect(origin()).toBe('fine');
      expect(load).toHaveBeenCalledOnce();
      expect(load).toHaveBeenCalledWith('project-audio', expect.any(AbortSignal));
      expect(desktop.request).toHaveBeenCalledOnce();
      expect(heights().some((height) => Math.abs(height - 75) < 0.004)).toBe(true);
      return;
    }
    current = silent;
    await act(async () => {
      scope.invalidateAsset('project-audio');
      render(silent, 'w2');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await vi.waitFor(() => {
      expect(host.querySelector('canvas')?.dataset.waveformState).toBe('silent');
      expect(heights()).toEqual(Array(46).fill(0));
      expect(origin()).toBe('packed');
    });
    expect(fills).toHaveLength(0);
    expect(desktop.request).toHaveBeenCalledTimes(2);
    expect(load).not.toHaveBeenCalled();

    // Same native witness with a replacement generation must reacquire, then refuse wrong data.
    desktop.request.mockResolvedValueOnce({ kind: 'ready', ...loudPacked });
    await act(async () => scope.invalidateAsset('project-audio'));
    expect(desktop.request).toHaveBeenCalledTimes(3);
    expect(host.querySelector('canvas')?.dataset.waveformState).toBe('stale');
    expect(origin()).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

it('shares checked peaks across saved project card and timeline and retires them on replacement', async () => {
  await exerciseMountedWaveform(false);
});

it('loads the verified original for fine-zoom PCM waveform bars', async () => {
  await exerciseMountedWaveform(true);
});

it('paints saved source progress against the verified waveform duration', async () => {
  await exerciseMountedWaveform(false, true);
});

it('re-projects mounted packed timeline peaks synchronously on curve-only revision edits without re-fetching raw source data', async () => {
  const loud = wav(true);
  const loudPacked = await packed(loud);
  desktop.request.mockResolvedValue({ kind: 'ready', ...loudPacked });
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('AudioBuffer', NodeAudioBuffer);
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() =>
          this.cb(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      disconnect() {}
      unobserve() {}
    },
  );
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    right: 160,
    top: 0,
    bottom: 40,
    width: 160,
    height: 40,
    toJSON: () => ({}),
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const scope = new TimelineMediaCacheScope();
  const load = vi.fn(async () => loud.blob);
  const heights = () =>
    [...host.querySelectorAll<HTMLElement>('.timeline-clip-wave-bar')].map((e) =>
      parseFloat(e.style.height),
    );
  const render = (
    revision: string,
    timeRemap?: {
      readonly version: 2;
      readonly direction: 'forward' | 'reverse';
      readonly keyframes: readonly {
        readonly timeUs: number;
        readonly sourceTimeUs: number;
        readonly interpolation: 'linear' | 'hold';
      }[];
    },
  ) =>
    root.render(
      <TimelineElementMedia
        kind="audio"
        widthPx={160}
        pixelsPerSecond={80}
        media={{
          assetId: 'project-audio',
          sourceInUs: 0,
          durationUs: 2_000_125,
          ...(timeRemap === undefined ? {} : { timeRemap }),
        }}
        cacheScope={scope}
        projectWaveform={{
          source: {
            kind: 'project',
            projectId: 'project',
            projectAssetId: 'project-audio',
            revision,
          },
          expectedHash: loud.sha256,
          expectedBytes: loud.blob.size,
        }}
        loadAssetBlob={load}
      />,
    );
  try {
    await act(async () => render('rev-1'));
    await vi.waitFor(() => {
      expect(heights()).toHaveLength(46);
      expect(desktop.request).toHaveBeenCalledOnce();
    });
    const forwardHeights = heights();
    expect(forwardHeights.some((h, i) => i >= 10 && i <= 12 && Math.abs(h - 75) < 0.004)).toBe(
      true,
    );

    // Curve-only edit (reverse remap) even with a new project revision keeps raw packed peaks cached (ZERO re-fetch/re-decode).
    await act(async () =>
      render('rev-2', {
        version: 2,
        direction: 'reverse',
        keyframes: [
          { timeUs: 0, sourceTimeUs: 2_000_124, interpolation: 'linear' },
          { timeUs: 2_000_124, sourceTimeUs: 0, interpolation: 'linear' },
        ],
      }),
    );
    const reversedHeights = heights();
    expect(reversedHeights).toHaveLength(46);
    expect(reversedHeights).not.toEqual(forwardHeights);
    // The 0.5s impulse (75%) now appears near 1.5s (~bar 33-35) in reverse.
    expect(reversedHeights.some((h, i) => i >= 32 && i <= 36 && Math.abs(h - 75) < 0.004)).toBe(
      true,
    );
    expect(desktop.request).toHaveBeenCalledOnce();
    expect(load).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
