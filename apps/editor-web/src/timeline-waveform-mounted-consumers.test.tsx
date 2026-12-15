// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { extractWavWaveformPeaks } from '@joy-media/audio-core';
import { LibraryWaveform } from './LibraryWaveform.js';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { clearTimelineMediaCaches, TimelineMediaCacheScope } from './timeline-media-cache.js';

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

it('mounts packed card and timeline for one real stereo source and retires it on replacement', async () => {
  const loud = wav(true),
    silent = wav(false);
  const [loudPacked, silentPacked] = await Promise.all([packed(loud), packed(silent)]);
  const sourceMap = new Map([
    ['w1', loudPacked],
    ['w2', silentPacked],
  ]);
  desktop.request.mockImplementation(async ({ libraryWitness }: { libraryWitness: string }) => {
    const result = sourceMap.get(libraryWitness)!;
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
  let draws: { x: number; y: number; w: number; h: number }[] = [];
  const context = {
    setTransform() {},
    clearRect() {
      draws = [];
    },
    fillText() {},
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fillRect(x: number, y: number, w: number, h: number) {
      draws.push({ x, y, w, h });
    },
    fillStyle: '',
  };
  const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const scope = new TimelineMediaCacheScope();
  let current = loud;
  const load = async () => current.blob;
  const render = (source: ReturnType<typeof wav>, witness: string) =>
    root.render(
      <>
        <LibraryWaveform
          libraryWitness={witness}
          assetId={'joylib-' + source.sha256}
          playing={false}
        />
        <TimelineElementMedia
          kind="audio"
          widthPx={160}
          pixelsPerSecond={80}
          media={{ assetId: 'project-audio', sourceInUs: 0, durationUs: 2_000_125 }}
          cacheScope={scope}
          loadAssetBlob={load}
        />
      </>,
    );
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
      expect(heights()).toHaveLength(107);
    });
    expect(draws).toHaveLength(80);
    // PCM impulse at 0.5s, 75% magnitude; a separate 50% impulse is at the final sample.
    expect(draws.some((d) => d.x >= 36 && d.x <= 42 && Math.abs(d.h - 30) < 0.01)).toBe(true);
    expect(draws.some((d) => d.x >= 156 && Math.abs(d.h - 20) < 0.01)).toBe(true);
    expect(heights().some((h, i) => i >= 25 && i <= 27 && h === 75)).toBe(true);
    expect(heights().at(-1)).toBe(50);
    expect(heights().filter((h) => h > 0).length).toBeLessThan(5);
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
      expect(heights().every((h) => h === 0)).toBe(true);
    });
    expect(draws).toHaveLength(80);
    expect(draws.every((d) => d.h === 1)).toBe(true);
    expect(desktop.request).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
