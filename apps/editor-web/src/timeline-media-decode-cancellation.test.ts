import { describe, expect, it, vi } from 'vitest';
import { decodeTimelineFilmstripFrames, decodeTimelineWaveform } from './timeline-media-cache.js';

const browser = vi.hoisted(() => ({
  inputs: [] as { dispose: ReturnType<typeof vi.fn> }[],
  waits: [] as Array<() => void>,
}));
vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {},
  Input: class {
    dispose = vi.fn();
    constructor() {
      browser.inputs.push(this);
    }
    getPrimaryVideoTrack() {
      return new Promise<null>((resolve) => browser.waits.push(() => resolve(null)));
    }
    getPrimaryAudioTrack() {
      return new Promise<null>((resolve) => browser.waits.push(() => resolve(null)));
    }
  },
  VideoSampleSink: class {},
  AudioBufferSink: class {},
}));

describe('browser decoder cancellation', () => {
  it('reuses one filmstrip worker per mounted workspace and terminates only the closed scope', async () => {
    const instances: LocalWorker[] = [];
    class LocalWorker {
      onmessage?: (event: { data: { id: number; frames: Map<number, string> } }) => void;
      readonly sent: { kind: string; id: number }[] = [];
      readonly terminate = vi.fn();
      constructor() {
        instances.push(this);
      }
      postMessage(message: { kind: string; id: number }) {
        this.sent.push(message);
      }
      finish(time: number, value: string) {
        this.onmessage?.({
          data: { id: this.sent.at(-1)!.id, frames: new Map([[time, value]]) },
        });
      }
    }

    vi.stubGlobal('document', {});
    vi.stubGlobal('window', { joyDesktop: {} });
    vi.stubGlobal('Worker', LocalWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
    try {
      const owner = new AbortController();
      const sibling = new AbortController();
      const file = new Blob(['synthetic']);
      const first = decodeTimelineFilmstripFrames(file, [0], undefined, owner.signal);
      instances[0]!.finish(0, 'first');
      expect(await first).toEqual(new Map([[0, 'first']]));
      const inFlight = decodeTimelineFilmstripFrames(file, [1], undefined, owner.signal);
      const other = decodeTimelineFilmstripFrames(file, [1], undefined, sibling.signal);
      expect(instances).toHaveLength(2);
      expect(instances[0]!.sent.map((message) => message.id)).toEqual([1, 2]);
      owner.abort();
      expect(await inFlight).toEqual(new Map());
      expect(instances[0]!.terminate).toHaveBeenCalledOnce();
      expect(instances[1]!.terminate).not.toHaveBeenCalled();
      instances[1]!.finish(1, 'sibling');
      expect(await other).toEqual(new Map([[1, 'sibling']]));
      sibling.abort();
      expect(instances[1]!.terminate).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['video', 'audio'] as const)(
    'disposes the %s decoder while its track lookup is pending',
    async (kind) => {
      vi.stubGlobal('document', {});
      const controller = new AbortController();
      const result =
        kind === 'video'
          ? decodeTimelineFilmstripFrames(
              new Blob([], { type: 'video/mp4' }),
              [0],
              controller.signal,
            )
          : decodeTimelineWaveform(new Blob([], { type: 'audio/wav' }), controller.signal);
      await vi.waitFor(() => expect(browser.waits.length).toBeGreaterThan(0));
      const input = browser.inputs.at(-1)!;
      controller.abort();
      expect(input.dispose).toHaveBeenCalled();
      browser.waits.shift()!();
      await result;
      vi.unstubAllGlobals();
    },
  );
});
