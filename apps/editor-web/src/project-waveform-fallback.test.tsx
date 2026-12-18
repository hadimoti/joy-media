// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectWaveform } from './LibraryWaveform.js';
import { clearTimelineMediaCaches } from './timeline-media-cache.js';
const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./desktop-client.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requestDesktopWaveformPeaks: api.request,
}));
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
class NodeAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly lanes: Float32Array[];
  constructor(o: { numberOfChannels: number; length: number; sampleRate: number }) {
    this.numberOfChannels = o.numberOfChannels;
    this.length = o.length;
    this.sampleRate = o.sampleRate;
    this.lanes = Array.from({ length: o.numberOfChannels }, () => new Float32Array(o.length));
  }
  copyToChannel(source: Float32Array, channel: number) {
    this.lanes[channel]!.set(source);
  }
  getChannelData(channel: number) {
    return this.lanes[channel]!;
  }
}
function source(impulse: boolean) {
  const frames = 8000,
    rate = 8000,
    bytes = new Uint8Array(44 + frames * 4),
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
  if (impulse) {
    view.setInt16(44 + 4000 * 4, 24576, true);
    view.setInt16(46 + 4000 * 4, -24576, true);
  }
  return {
    blob: new NodeBlob([bytes], { type: 'audio/wav' }) as unknown as Blob,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
afterEach(() => {
  clearTimelineMediaCaches();
  api.request.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup() {
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('AudioBuffer', NodeAudioBuffer);
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const node = document.createElement('div');
  document.body.appendChild(node);
  return { node, root: createRoot(node) };
}
it('decodes the verified same original when project packed decoding is unsupported', async () => {
  const real = source(true);
  const readOriginal = vi.fn(async () => real.blob);
  api.request.mockResolvedValue({ kind: 'unsupported' });
  const { node, root } = setup();
  try {
    await act(async () =>
      root.render(
        <ProjectWaveform
          projectId="p"
          projectAssetId="a"
          revision="r1"
          expectedHash={real.sha256}
          playing={false}
          readOriginal={readOriginal}
        />,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await vi.waitFor(() =>
      expect(node.querySelector('canvas')?.dataset.waveformState).toBe('ready'),
    );
    expect(readOriginal).toHaveBeenCalledOnce();
    expect(api.request).toHaveBeenCalledWith(
      { kind: 'project', projectId: 'p', projectAssetId: 'a', revision: 'r1' },
      expect.any(AbortSignal),
    );
  } finally {
    await act(async () => root.unmount());
    node.remove();
  }
});
it('rejects a wrong original hash and never falls back from stale or missing project authority', async () => {
  const real = source(true),
    wrong = source(false);
  const readOriginal = vi.fn(async () => wrong.blob);
  api.request
    .mockResolvedValueOnce({ kind: 'unsupported' })
    .mockResolvedValueOnce({ kind: 'stale' })
    .mockResolvedValueOnce({ kind: 'missing' });
  const { node, root } = setup();
  try {
    for (const [revision, expected] of [
      ['hash-mismatch', 'stale'],
      ['stale-revision', 'stale'],
      ['missing-revision', 'missing'],
    ] as const) {
      await act(async () =>
        root.render(
          <ProjectWaveform
            projectId="p"
            projectAssetId="a"
            revision={revision}
            expectedHash={real.sha256}
            playing={false}
            readOriginal={readOriginal}
          />,
        ),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await vi.waitFor(() =>
        expect(node.querySelector('canvas')?.dataset.waveformState).toBe(expected),
      );
    }
    expect(readOriginal).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    node.remove();
  }
});
it('aborts a pending original read and ignores its late result after revision replacement', async () => {
  const old = source(true);
  let finish!: (value: Blob) => void;
  let readSignal!: AbortSignal;
  const readOriginal = vi.fn((signal: AbortSignal) => {
    readSignal = signal;
    return new Promise<Blob>((r) => {
      finish = r;
    });
  });
  api.request
    .mockResolvedValueOnce({ kind: 'unsupported' })
    .mockResolvedValueOnce({ kind: 'missing' });
  const { node, root } = setup();
  try {
    await act(async () =>
      root.render(
        <ProjectWaveform
          projectId="p"
          projectAssetId="a"
          revision="old"
          expectedHash={old.sha256}
          playing={false}
          readOriginal={readOriginal}
        />,
      ),
    );
    await vi.waitFor(() => expect(readOriginal).toHaveBeenCalledOnce());
    await act(async () =>
      root.render(
        <ProjectWaveform
          projectId="p"
          projectAssetId="a"
          revision="new"
          expectedHash={old.sha256}
          playing={false}
          readOriginal={readOriginal}
        />,
      ),
    );
    expect(readSignal.aborted).toBe(true);
    await act(async () => {
      finish(old.blob);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await vi.waitFor(() =>
      expect(node.querySelector('canvas')?.dataset.waveformState).toBe('missing'),
    );
  } finally {
    await act(async () => root.unmount());
    node.remove();
  }
});
