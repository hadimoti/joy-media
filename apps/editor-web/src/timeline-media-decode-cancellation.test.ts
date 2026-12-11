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
