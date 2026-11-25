import { describe, expect, it, vi } from 'vitest';
import { resolveOptionalPlaybackSource } from './optional-playback-source.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('resolveOptionalPlaybackSource', () => {
  it('lets a decodable paused picture finish without waiting for deferred replacement audio', async () => {
    const audioSource = deferred<{ readonly url: string }>();
    const decodedFrame = deferred<string>();
    const resolveAudio = vi.fn(() => audioSource.promise);
    const pausedPicture = resolveOptionalPlaybackSource(
      false,
      'replacement-audio',
      resolveAudio,
    ).then(() => decodedFrame.promise);

    decodedFrame.resolve('decoded paused frame');

    await expect(pausedPicture).resolves.toBe('decoded paused frame');
    expect(resolveAudio).not.toHaveBeenCalled();
  });

  it('does not let unavailable optional replacement audio block a paused picture', async () => {
    const resolveAudio = vi.fn(async () => {
      throw new Error('replacement audio unavailable');
    });

    await expect(
      resolveOptionalPlaybackSource(false, 'missing-replacement-audio', resolveAudio),
    ).resolves.toBeUndefined();
    expect(resolveAudio).not.toHaveBeenCalled();
  });

  it('preserves replacement audio resolution when playback is requested', async () => {
    const resolveAudio = vi.fn(async (assetId: string) => ({ url: `blob:${assetId}` }));

    await expect(
      resolveOptionalPlaybackSource(true, 'replacement-audio', resolveAudio),
    ).resolves.toEqual({ url: 'blob:replacement-audio' });
    expect(resolveAudio).toHaveBeenCalledOnce();
  });
});
