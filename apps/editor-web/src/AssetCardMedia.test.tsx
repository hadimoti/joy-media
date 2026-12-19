// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetCardMedia, shouldShowLocateOriginalButton } from './AssetLibraryPanel.js';
import { libraryMediaSourceKey, missingLibraryMediaCache } from './missing-library-media-cache.js';
import type { BrowserAsset, BrowserDerivative } from './control-plane-client.js';
import type { AuthorizedDerivativeResolver } from './asset-resolver.js';
import type { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import type { DesktopJoyBridge } from './desktop-client.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const asset: BrowserAsset = {
  id: 'joylib-image-1',
  projectId: 'project-1',
  kind: 'image',
  displayName: 'Cover',
  sha256: 'a'.repeat(64),
  bytes: 100,
  descriptor: { mimeType: 'image/png' },
  createdAt: 1,
  cloudBacked: false,
  relativePath: 'images/Cover Art.png',
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let restoreBridge: (() => void) | undefined;

const resolver = {
  resolve: async () => ({ state: 'unavailable' as const }),
} as unknown as AuthorizedDerivativeResolver;
const originalCache = { get: async () => undefined } as unknown as OpfsOriginalAssetCache;

beforeEach(() => vi.stubGlobal('IntersectionObserver', undefined));

function setBridge(bridge: DesktopJoyBridge | undefined): void {
  const priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  if (bridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
  else {
    Object.defineProperty(window, 'joyDesktop', {
      value: bridge,
      configurable: true,
      writable: true,
    });
  }
  restoreBridge = () => {
    if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
    else Object.defineProperty(window, 'joyDesktop', priorBridge);
  };
}

async function mountAssetCardMedia(
  media = asset,
  onOpenDerivative?: () => void,
  retryKey = 0,
  localCache = originalCache,
  libraryRoot = '',
): Promise<void> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <AssetCardMedia
        asset={media}
        derivatives={[]}
        projectId="project-1"
        resolverPromise={Promise.resolve(resolver)}
        originalCachePromise={Promise.resolve(localCache)}
        libraryRoot={libraryRoot}
        retryKey={retryKey}
        {...(onOpenDerivative === undefined ? {} : { onOpenDerivative })}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  restoreBridge?.();
  restoreBridge = undefined;
  missingLibraryMediaCache.clearAll();
  vi.unstubAllGlobals();
});

describe('AssetCardMedia library preview', () => {
  it('still checks OPFS after a cached library miss', async () => {
    setBridge({ channels: [], invoke: async () => undefined });
    await mountAssetCardMedia();
    const image = container?.querySelector<HTMLImageElement>('img');
    await act(async () => image?.dispatchEvent(new Event('error')));
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;

    const get = vi.fn(async () => new Blob(['cached image'], { type: 'image/png' }));
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:opfs-original'),
      revokeObjectURL: vi.fn(),
    });
    await mountAssetCardMedia(asset, undefined, 0, { get } as unknown as OpfsOriginalAssetCache);
    expect(get).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-source="opfs"]')).not.toBeNull();
  });

  it('counts one failure for two cards sharing the same backing source attempt', async () => {
    setBridge({ channels: [], invoke: async () => undefined });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <>
          <AssetCardMedia
            asset={asset}
            derivatives={[]}
            projectId="project-1"
            resolverPromise={Promise.resolve(resolver)}
            originalCachePromise={Promise.resolve(originalCache)}
          />
          <AssetCardMedia
            asset={asset}
            derivatives={[]}
            projectId="project-1"
            resolverPromise={Promise.resolve(resolver)}
            originalCachePromise={Promise.resolve(originalCache)}
          />
        </>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const images = container.querySelectorAll('img');
    expect(images).toHaveLength(2);
    await act(async () => images.forEach((image) => image.dispatchEvent(new Event('error'))));
    expect(missingLibraryMediaCache.get(libraryMediaSourceKey(asset, ''))?.attempts).toBe(1);
  });

  it('checks changed derivative metadata without bypassing the library retry cooldown', async () => {
    vi.useFakeTimers();
    setBridge({ channels: [], invoke: async () => undefined });
    const localGet = vi.fn(async () => undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const derivative: BrowserDerivative = {
      id: 'thumb-1',
      projectId: 'project-1',
      assetId: asset.id,
      kind: 'thumbnail',
      profile: 'preview',
      sha256: 'c'.repeat(64),
      bytes: 10,
      descriptor: { mimeType: 'image/png' },
      availability: 'available-local',
      verifiedAt: 1,
    };
    const render = async (derivatives: readonly BrowserDerivative[]) =>
      act(async () => {
        root?.render(
          <AssetCardMedia
            asset={asset}
            derivatives={derivatives}
            projectId="project-1"
            resolverPromise={Promise.resolve(resolver)}
            originalCachePromise={Promise.resolve({
              get: localGet,
            } as unknown as OpfsOriginalAssetCache)}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    await render([]);
    const first = container.querySelector('img');
    expect(first).not.toBeNull();
    await act(async () => first?.dispatchEvent(new Event('error')));
    await render([derivative]);
    expect(localGet).toHaveBeenCalled();
    expect(container.querySelector('img')).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(container.querySelector('[data-source="library"] img')).not.toBeNull();
  });

  it('keeps playback accessible without inventing peaks for unwitnessed audio', async () => {
    const open = vi.fn();
    await mountAssetCardMedia(
      {
        ...asset,
        kind: 'audio',
        displayName: 'Audio fixture',
        descriptor: { mimeType: 'audio/wav' },
      },
      open,
    );
    const card = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="Preview Audio fixture"]',
    );
    expect(card?.querySelector('canvas')).toBeNull();
    expect(card?.querySelector('svg')).not.toBeNull();
    await act(async () => card?.click());
    expect(open).toHaveBeenCalledOnce();
  });

  it('shows a desktop library image and returns to its placeholder on error', async () => {
    setBridge({ channels: [], invoke: async () => undefined });
    await mountAssetCardMedia();

    const mediaButton = container?.querySelector<HTMLButtonElement>('[data-source="library"]');
    const image = mediaButton?.querySelector<HTMLImageElement>('img');
    expect(image?.getAttribute('src')).toMatch(
      /^joy-asset:\/\/library\/images\/Cover%20Art\.png\?v=/u,
    );

    await act(async () => {
      image?.dispatchEvent(new Event('error'));
    });

    expect(mediaButton?.getAttribute('data-source')).toBe('none');
    expect(mediaButton?.querySelector('img')).toBeNull();
    expect(mediaButton?.querySelector('.asset-card-placeholder')).not.toBeNull();
  });

  it('retries a transient library read after a bounded delay and recovers the card', async () => {
    vi.useFakeTimers();
    setBridge({ channels: [], invoke: async () => undefined });
    await mountAssetCardMedia();

    const firstImage = container?.querySelector<HTMLImageElement>('img');
    await act(async () => firstImage?.dispatchEvent(new Event('error')));
    expect(container?.querySelector('[data-source="none"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(container?.querySelector('img')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    const retriedSrc = container?.querySelector('[data-source="library"] img')?.getAttribute('src');
    expect(retriedSrc).toMatch(/^joy-asset:\/\/library\/images\/Cover%20Art\.png\?v=/u);
    expect(retriedSrc).not.toBe(firstImage?.getAttribute('src'));
  });

  it('keeps one retry flight pending until the slow library image succeeds', async () => {
    vi.useFakeTimers();
    setBridge({ channels: [], invoke: async () => undefined });
    await mountAssetCardMedia();

    await act(async () => container?.querySelector('img')?.dispatchEvent(new Event('error')));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const pendingImage = container?.querySelector<HTMLImageElement>('img');
    expect(pendingImage).not.toBeNull();
    const pendingSrc = pendingImage?.src;

    for (let tick = 0; tick < 10; tick += 1) {
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container?.querySelector<HTMLImageElement>('img')?.src).toBe(pendingSrc);
    }

    await act(async () => pendingImage?.dispatchEvent(new Event('load')));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(container?.querySelector<HTMLImageElement>('img')?.src).toBe(pendingSrc);
    expect(missingLibraryMediaCache.get(libraryMediaSourceKey(asset, ''))).toBeUndefined();
  });

  it('keeps one retry flight pending until rejection schedules the next bounded retry', async () => {
    vi.useFakeTimers();
    setBridge({ channels: [], invoke: async () => undefined });
    await mountAssetCardMedia();

    await act(async () => container?.querySelector('img')?.dispatchEvent(new Event('error')));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const pendingImage = container?.querySelector<HTMLImageElement>('img');
    expect(pendingImage).not.toBeNull();
    const pendingSrc = pendingImage?.src;
    for (let tick = 0; tick < 10; tick += 1) {
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container?.querySelector<HTMLImageElement>('img')?.src).toBe(pendingSrc);
    }

    await act(async () => pendingImage?.dispatchEvent(new Event('error')));
    expect(missingLibraryMediaCache.get(libraryMediaSourceKey(asset, ''))?.attempts).toBe(2);
    await act(async () => vi.advanceTimersByTimeAsync(1_499));
    expect(container?.querySelector('img')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const nextImage = container?.querySelector<HTMLImageElement>('img');
    expect(nextImage).not.toBeNull();
    expect(nextImage?.src).not.toBe(pendingSrc);
    for (let tick = 0; tick < 10; tick += 1) {
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container?.querySelector<HTMLImageElement>('img')?.src).toBe(nextImage?.src);
    }
  });

  it('bounds automatic retries and restarts them immediately when the library changes', async () => {
    vi.useFakeTimers();
    setBridge({ channels: [], invoke: async () => undefined });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const render = async (retryKey: number) =>
      act(async () => {
        root?.render(
          <AssetCardMedia
            asset={asset}
            derivatives={[]}
            projectId="project-1"
            resolverPromise={Promise.resolve(resolver)}
            originalCachePromise={Promise.resolve(originalCache)}
            retryKey={retryKey}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    const failVisibleImage = async () => {
      const image = container?.querySelector<HTMLImageElement>('img');
      expect(image).not.toBeNull();
      await act(async () => image?.dispatchEvent(new Event('error')));
    };

    await render(0);
    await failVisibleImage();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await failVisibleImage();
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
    await failVisibleImage();
    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    await failVisibleImage();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(container?.querySelector('img')).toBeNull();

    await render(1);
    expect(container?.querySelector('[data-source="library"] img')).not.toBeNull();
  });

  it('keeps the placeholder in a browser without the desktop bridge', async () => {
    setBridge(undefined);
    await mountAssetCardMedia();

    const mediaButton = container?.querySelector<HTMLButtonElement>('.asset-card-media');
    expect(mediaButton?.getAttribute('data-source')).toBe('none');
    expect(mediaButton?.querySelector('img')).toBeNull();
    expect(mediaButton?.querySelector('.asset-card-placeholder')).not.toBeNull();
  });

  it('mounts and tears down an inline muted hover-to-play video element when hoverActive toggles', async () => {
    setBridge({ channels: [], invoke: async () => undefined });
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve());
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(() => undefined);
    const loadSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'load')
      .mockImplementation(() => undefined);
    const videoAsset: BrowserAsset = {
      ...asset,
      id: 'joylib-video-hover-1',
      kind: 'video',
      displayName: 'Boat Clip',
      descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
      relativePath: 'videos/boat.mp4',
    };
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderWithHover = async (hoverActive: boolean) =>
      act(async () => {
        root?.render(
          <AssetCardMedia
            asset={videoAsset}
            derivatives={[]}
            projectId="project-1"
            resolverPromise={Promise.resolve(resolver)}
            originalCachePromise={Promise.resolve(originalCache)}
            hoverActive={hoverActive}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

    await renderWithHover(false);
    expect(container.querySelector('video.asset-card-hover-video')).toBeNull();

    await renderWithHover(true);
    const hoverVideo = container.querySelector<HTMLVideoElement>('video.asset-card-hover-video');
    expect(hoverVideo).not.toBeNull();
    expect(hoverVideo?.muted).toBe(true);
    expect(hoverVideo?.loop).toBe(true);
    expect(hoverVideo?.getAttribute('crossorigin')).toBe('anonymous');
    expect(playSpy).toHaveBeenCalled();

    await renderWithHover(false);
    expect(container.querySelector('video.asset-card-hover-video')).toBeNull();
    expect(pauseSpy).toHaveBeenCalled();
    expect(loadSpy).toHaveBeenCalled();
  });

  it('renders video preview and hover-plays for OPFS octet-stream videos and JPEG thumbnail derivatives', async () => {
    setBridge({ channels: [], invoke: async () => undefined });
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:opfs-video'),
      revokeObjectURL: vi.fn(),
    });
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve());

    // 1. OPFS video asset stored as generic application/octet-stream:
    //    must still render a video preview (not dead <PlayIcon /> placeholder) and hover-play!
    const octetVideoAsset: BrowserAsset = {
      ...asset,
      id: 'joylib-video-octet-1',
      kind: 'video',
      displayName: 'Camera Roll MOV',
      descriptor: { mimeType: 'application/octet-stream', durationUs: 4_000_000 },
      relativePath: 'videos/camera-roll.mov',
    };
    const octetOpfsCache = {
      get: async () => new Blob(['mov-bytes'], { type: 'application/octet-stream' }),
    } as unknown as OpfsOriginalAssetCache;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AssetCardMedia
          asset={octetVideoAsset}
          derivatives={[]}
          projectId="project-1"
          resolverPromise={Promise.resolve(resolver)}
          originalCachePromise={Promise.resolve(octetOpfsCache)}
          hoverActive={false}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('.asset-card-placeholder')).toBeNull();
    expect(container.querySelector('video')).not.toBeNull();

    await act(async () => {
      root?.render(
        <AssetCardMedia
          asset={octetVideoAsset}
          derivatives={[]}
          projectId="project-1"
          resolverPromise={Promise.resolve(resolver)}
          originalCachePromise={Promise.resolve(octetOpfsCache)}
          hoverActive
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('video.asset-card-hover-video')).not.toBeNull();
    expect(playSpy).toHaveBeenCalled();

    // 2. Video asset with a resolved JPEG thumbnail derivative still plays desktop library video on hover!
    const thumbDerivative: BrowserDerivative = {
      id: 'thumb-vid-1',
      projectId: 'project-1',
      assetId: octetVideoAsset.id,
      kind: 'thumbnail',
      profile: 'preview',
      sha256: 'd'.repeat(64),
      bytes: 512,
      descriptor: { mimeType: 'image/jpeg' },
      availability: 'available-local',
      verifiedAt: 1,
    };
    const thumbResolver = {
      resolve: async () => ({
        state: 'available-local' as const,
        url: 'blob:thumb-jpeg',
        mimeType: 'image/jpeg',
        revoke: () => undefined,
      }),
    } as unknown as AuthorizedDerivativeResolver;

    await act(async () => {
      root?.render(
        <AssetCardMedia
          asset={octetVideoAsset}
          derivatives={[thumbDerivative]}
          projectId="project-1"
          resolverPromise={Promise.resolve(thumbResolver)}
          originalCachePromise={Promise.resolve(originalCache)}
          hoverActive={false}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:thumb-jpeg');

    await act(async () => {
      root?.render(
        <AssetCardMedia
          asset={octetVideoAsset}
          derivatives={[thumbDerivative]}
          projectId="project-1"
          resolverPromise={Promise.resolve(thumbResolver)}
          originalCachePromise={Promise.resolve(originalCache)}
          hoverActive
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const hoverVidFromThumb = container.querySelector<HTMLVideoElement>(
      'video.asset-card-hover-video',
    );
    expect(hoverVidFromThumb).not.toBeNull();
    expect(hoverVidFromThumb?.getAttribute('src')).toMatch(
      /^joy-asset:\/\/library\/videos\/camera-roll\.mov\?v=/u,
    );
  });

  it('shows Locate original only for browser OPFS-backed video assets, never for witnessed desktop library or saved project videos (BUG-07)', () => {
    expect(
      shouldShowLocateOriginalButton({
        kind: 'video',
        isAdditional: false,
        isProjectAsset: false,
        hasLibraryWitness: false,
      }),
    ).toBe(true);
    expect(
      shouldShowLocateOriginalButton({
        kind: 'video',
        isAdditional: false,
        isProjectAsset: false,
        hasLibraryWitness: true,
      }),
    ).toBe(false);
    expect(
      shouldShowLocateOriginalButton({
        kind: 'video',
        isAdditional: false,
        isProjectAsset: true,
        hasLibraryWitness: false,
      }),
    ).toBe(false);
    expect(
      shouldShowLocateOriginalButton({
        kind: 'audio',
        isAdditional: false,
        isProjectAsset: false,
        hasLibraryWitness: false,
      }),
    ).toBe(false);
  });
});
