// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSET_LIBRARY_CHANGED_EVENT, AssetLibraryPanel } from './AssetLibraryPanel.js';
import { libraryMediaSourceKey, missingLibraryMediaCache } from './missing-library-media-cache.js';
import type { BrowserAsset } from './control-plane-client.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const storage = {
  getItem: (): string | null => null,
  setItem: (): void => undefined,
  removeItem: (): void => undefined,
};

const CATALOG_CHANNEL = 'desktop.asset-library.get-catalog';
const LIBRARY_IMAGE: BrowserAsset = {
  id: 'joylib-image-panel-retry',
  projectId: 'project-1',
  kind: 'image',
  displayName: 'Panel retry image',
  sha256: 'a'.repeat(64),
  bytes: 100,
  descriptor: { mimeType: 'image/png' },
  createdAt: 1,
  cloudBacked: false,
  relativePath: 'images/panel-retry.png',
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let restoreBridge: (() => void) | undefined;

/** A desktop bridge whose catalog is empty. The returned mock counts the catalog reads. */
function installCatalogBridge(assets: readonly unknown[] = []) {
  const priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  let currentAssets = assets;
  let currentRoot = 'C:/library';
  const invoke = vi.fn(async (channel: string) =>
    channel === CATALOG_CHANNEL
      ? { assets: currentAssets }
      : channel === 'desktop.asset-library.get-settings'
        ? { directory: currentRoot }
        : undefined,
  );
  const bridge = {
    channels: [],
    invoke,
    importDroppedFiles: vi.fn(async () => undefined),
    onDroppedImportProgress: vi.fn(() => () => undefined),
  };
  Object.defineProperty(window, 'joyDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  restoreBridge = () => {
    if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
    else Object.defineProperty(window, 'joyDesktop', priorBridge);
    restoreBridge = undefined;
  };
  return {
    invoke,
    setAssets: (next: readonly unknown[]) => {
      currentAssets = next;
    },
    setRoot: (next: string) => {
      currentRoot = next;
    },
  };
}

function catalogReads(bridge: ReturnType<typeof installCatalogBridge>): number {
  return bridge.invoke.mock.calls.filter(([channel]) => channel === CATALOG_CHANNEL).length;
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function mountRoot(): void {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
}

async function renderPanel(): Promise<void> {
  await act(async () => {
    root?.render(<AssetLibraryPanel projectId="project-1" storage={storage} />);
    await flush();
  });
}

async function announceLibraryChange(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
    await flush();
  });
}

describe('AssetLibraryPanel reloads after the library changes outside it (defect 206)', () => {
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    restoreBridge?.();
    missingLibraryMediaCache.clearAll();
    vi.useRealTimers();
  });

  it('reloads the catalog when the editor announces a library change', async () => {
    const bridge = installCatalogBridge();
    mountRoot();
    await renderPanel();
    const readsAtMount = catalogReads(bridge);
    await announceLibraryChange();
    expect(catalogReads(bridge)).toBe(readsAtMount + 1);
  });

  it('stops listening once the panel is gone', async () => {
    const bridge = installCatalogBridge();
    mountRoot();
    await renderPanel();
    act(() => root?.unmount());
    root = undefined;
    const readsBeforeAnnouncement = catalogReads(bridge);
    await announceLibraryChange();
    expect(catalogReads(bridge)).toBe(readsBeforeAnnouncement);
  });

  it('keeps an unavailable card through unrelated reloads and exposes explicit retry', async () => {
    vi.useFakeTimers();
    const bridge = installCatalogBridge([LIBRARY_IMAGE]);
    mountRoot();
    await renderPanel();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    const firstImage = container?.querySelector<HTMLImageElement>('img');
    expect(firstImage).not.toBeNull();
    await act(async () => firstImage?.dispatchEvent(new Event('error')));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const secondImage = container?.querySelector<HTMLImageElement>('img');
    expect(secondImage).not.toBeNull();
    await act(async () => secondImage?.dispatchEvent(new Event('error')));
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
    const thirdImage = container?.querySelector<HTMLImageElement>('img');
    expect(thirdImage).not.toBeNull();
    await act(async () => thirdImage?.dispatchEvent(new Event('error')));
    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    const lastImage = container?.querySelector<HTMLImageElement>('img');
    expect(lastImage).not.toBeNull();
    await act(async () => lastImage?.dispatchEvent(new Event('error')));
    expect(container?.querySelector('img')).toBeNull();
    expect(container?.textContent).toContain('File unavailable');
    expect(
      missingLibraryMediaCache.get(libraryMediaSourceKey(LIBRARY_IMAGE, 'C:/library'))?.attempts,
    ).toBe(4);

    await announceLibraryChange();
    expect(container?.querySelector('img')).toBeNull();
    expect(container?.textContent).toContain('File unavailable');

    act(() => root?.unmount());
    root = undefined;
    mountRoot();
    await renderPanel();
    expect(
      missingLibraryMediaCache.get(libraryMediaSourceKey(LIBRARY_IMAGE, 'C:/library'))?.attempts,
    ).toBe(4);
    expect(container?.querySelector('img')).toBeNull();
    expect(container?.textContent).toContain('File unavailable');

    const retry = [...(container?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Retry',
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    expect(container?.querySelector('[data-source="library"] img')).not.toBeNull();
  });

  it('retries a cached missing source when the configured library root reconnects elsewhere', async () => {
    vi.useFakeTimers();
    const bridge = installCatalogBridge([LIBRARY_IMAGE]);
    mountRoot();
    await renderPanel();
    await act(async () => vi.runOnlyPendingTimersAsync());
    const originalLibraryUrl = container?.querySelector<HTMLImageElement>('img')?.src;
    for (const delay of [500, 1_500, 4_000, 0]) {
      const image = container?.querySelector<HTMLImageElement>('img');
      expect(image).not.toBeNull();
      await act(async () => image?.dispatchEvent(new Event('error')));
      if (delay > 0) await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(container?.textContent).toContain('File unavailable');

    bridge.setRoot('E:/reconnected-library');
    await announceLibraryChange();
    const reconnectedUrl = container?.querySelector<HTMLImageElement>(
      '[data-source="library"] img',
    )?.src;
    expect(reconnectedUrl).toBeDefined();
    expect(reconnectedUrl).not.toBe(originalLibraryUrl);
    expect(reconnectedUrl).not.toContain('reconnected-library');

    const urlBeforeReplacement = reconnectedUrl;
    const imageAfterReconnect = container?.querySelector<HTMLImageElement>('img');
    await act(async () => imageAfterReconnect?.dispatchEvent(new Event('error')));
    bridge.setAssets([
      {
        ...LIBRARY_IMAGE,
        id: 'joylib-replaced-image',
        sha256: 'b'.repeat(64),
        bytes: 101,
        relativePath: 'images/joylib-replaced-image',
      },
    ]);
    await announceLibraryChange();
    const replacementUrl = container?.querySelector<HTMLImageElement>(
      '[data-source="library"] img',
    )?.src;
    expect(replacementUrl).toBeDefined();
    expect(replacementUrl).not.toBe(urlBeforeReplacement);
  });

  it('keeps the short automatic retry when a missing file arrives shortly afterward', async () => {
    vi.useFakeTimers();
    installCatalogBridge([LIBRARY_IMAGE]);
    mountRoot();
    await renderPanel();
    await act(async () => vi.runOnlyPendingTimersAsync());
    const missingImage = container?.querySelector<HTMLImageElement>('img');
    expect(missingImage).not.toBeNull();
    await act(async () => missingImage?.dispatchEvent(new Event('error')));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const restoredImage = container?.querySelector<HTMLImageElement>('img');
    expect(restoredImage).not.toBeNull();
    await act(async () => restoredImage?.dispatchEvent(new Event('load')));
    expect(container?.textContent).not.toContain('File unavailable');
    expect(container?.textContent).not.toContain('Checking the asset library');
  });
});
