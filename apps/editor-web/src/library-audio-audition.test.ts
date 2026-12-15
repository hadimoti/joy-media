// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { LibraryAudioAudition } from './library-audio-audition.js';

it('releases superseded resolutions and admits only the latest source across owners', async () => {
  const createAudio = vi.fn(() => {
    const node = document.createElement('audio');
    node.play = vi.fn(async () => {});
    node.pause = vi.fn();
    node.load = vi.fn();
    return node;
  });
  const owner1 = Symbol();
  const owner2 = Symbol();
  const audition = new LibraryAudioAudition(createAudio);
  type Media = { url: string; revoke: () => void };
  let resolveOld!: (media: Media) => void;
  let resolveLast!: (media: Media) => void;
  const old = new Promise<Media>((resolve) => {
    resolveOld = resolve;
  });
  const last = new Promise<Media>((resolve) => {
    resolveLast = resolve;
  });
  const earlyResolve = vi.fn((_signal: AbortSignal) => old);
  const skippedResolve = vi.fn();
  const lateResolve = vi.fn((_signal: AbortSignal) => last);
  audition.toggle({ owner: owner1, key: 'one', resolve: earlyResolve });
  audition.toggle({ owner: owner1, key: 'two', resolve: skippedResolve });
  audition.toggle({ owner: owner2, key: 'one', resolve: lateResolve });
  expect(earlyResolve.mock.calls[0]?.[0].aborted).toBe(true);
  expect(skippedResolve).not.toHaveBeenCalled();
  expect(lateResolve).not.toHaveBeenCalled();
  expect(audition.stop(owner1)).toBe(false);
  const oldRevoke = vi.fn();
  resolveOld({ url: 'blob:old', revoke: oldRevoke });
  await vi.waitFor(() => expect(lateResolve).toHaveBeenCalledOnce());
  expect(oldRevoke).toHaveBeenCalledOnce();
  expect(createAudio).not.toHaveBeenCalled();

  const currentRevoke = vi.fn();
  resolveLast({ url: 'blob:last', revoke: currentRevoke });
  await vi.waitFor(() => expect(audition.stateFor(owner2, 'one')?.phase).toBe('playing'));
  const media = createAudio.mock.results[0]!.value;
  expect(media.getAttribute('src')).toBe('blob:last');
  media.dispatchEvent(new Event('ended'));
  expect(media.getAttribute('src')).toBeNull();
  expect(media.pause).toHaveBeenCalledOnce();
  expect(media.load).toHaveBeenCalledOnce();
  expect(currentRevoke).toHaveBeenCalledOnce();
  expect(audition.stateFor(owner2, 'one')).toBeUndefined();
});
