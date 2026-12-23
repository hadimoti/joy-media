// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOpenFilmScenePreviewHost,
  createScenePreviewHost,
  findFirstPartyScene,
} from '@joy-media/html-scene-runtime/browser';
import type { AgentHtmlSceneRecordV1 } from '@joy-media/project-schema';

describe('browser scene host teardown', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.replaceChildren();
  });
  const createHost = () =>
    createScenePreviewHost({
      instanceId: 'fixture',
      scene: findFirstPartyScene('joy.firstparty.title')!,
    });

  const openFilmFixture = (): AgentHtmlSceneRecordV1 => ({
    id: 'of-fixture',
    title: 'OpenFilm Fixture',
    runtime: 'openfilm-0.1',
    width: 320,
    height: 180,
    fps: 30,
    durationUs: 2_000_000,
    transparentBackground: false,
    entryPath: 'index.html',
    inlineFiles: {
      'index.html':
        '<!doctype html><html><body><div id="box"></div><script>window.film={frame(){}}</script></body></html>',
    },
    contentRevision: 1,
    updatedAtIso: '2026-12-23T00:00:00.000Z',
  });

  it('commits parent layout once on offscreen mount for first-party and OpenFilm hosts without forcing layout on inline thumbnails or per frame', () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');

    const offscreen = createHost();
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(offscreen.iframe.getAttribute('sandbox')).toBe('allow-scripts');
    offscreen.update(0, {});
    expect(rectSpy).toHaveBeenCalledTimes(1);
    offscreen.destroy();

    rectSpy.mockClear();
    const inlineHost = createScenePreviewHost({
      instanceId: 'inline-fixture',
      scene: findFirstPartyScene('joy.firstparty.title')!,
      placement: 'inline',
    });
    expect(rectSpy).not.toHaveBeenCalled();
    inlineHost.destroy();

    rectSpy.mockClear();
    const openFilmOffscreen = createOpenFilmScenePreviewHost({
      instanceId: 'of-offscreen',
      scene: openFilmFixture(),
    });
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(openFilmOffscreen.iframe.getAttribute('sandbox')).toBe('allow-scripts');
    openFilmOffscreen.update(0);
    expect(rectSpy).toHaveBeenCalledTimes(1);
    openFilmOffscreen.destroy();

    rectSpy.mockClear();
    const openFilmInline = createOpenFilmScenePreviewHost({
      instanceId: 'of-inline',
      scene: openFilmFixture(),
      placement: 'inline',
    });
    expect(rectSpy).not.toHaveBeenCalled();
    openFilmInline.destroy();
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('rejects readiness and capture when removed before the iframe is ready', async () => {
    const host = createHost();
    const ready = expect(host.ready).rejects.toThrow('destroyed');
    const capture = expect(host.capture(32, 48)).rejects.toThrow('destroyed');
    host.destroy();
    host.destroy();
    await Promise.all([ready, capture]);
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
    expect(host.update(0, {})).toBe(false);
    await expect(host.capture(32, 48)).rejects.toThrow('destroyed');
  });

  it('rejects an in-flight capture, removes its timer, and ignores late iframe messages', async () => {
    vi.useFakeTimers();
    const host = createHost();
    window.dispatchEvent(
      new MessageEvent('message', {
        source: host.iframe.contentWindow,
        data: { type: 'joy.scene.ready.v1', instanceId: 'fixture' },
      }),
    );
    await host.ready;
    const capture = expect(host.capture(32, 48, 8000)).rejects.toThrow('destroyed');
    await Promise.resolve();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    host.destroy();
    await capture;
    // jsdom delivers already-posted iframe messages with a zero-delay timer.
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
  });
});
