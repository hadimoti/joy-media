// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AssetLibraryPanel } from './AssetLibraryPanel.js';
import { DEFAULT_EDITOR_UI_PREFERENCES, EDITOR_UI_PREFERENCES_KEY } from './ui-preferences.js';
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.restoreAllMocks());
it('reopens twice without overwriting saved collection or sort while the catalog arrives late', async () => {
  const saved = {
    ...DEFAULT_EDITOR_UI_PREFERENCES,
    assetLibrary: {
      ...DEFAULT_EDITOR_UI_PREFERENCES.assetLibrary,
      category: 'audio',
      sort: 'recent',
      collectionByCategory: { audio: 'category:tracks' },
    },
  };
  const values = new Map([[EDITOR_UI_PREFERENCES_KEY, JSON.stringify(saved)]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
    removeItem: vi.fn(),
  };
  const prior = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  const assets = [
    {
      id: 'one',
      kind: 'audio',
      displayName: 'Track One',
      bytes: 12,
      createdAt: 1,
      projectId: 'p',
      descriptor: { mimeType: 'audio/wav' },
      tags: ['category-tracks'],
    },
    {
      id: 'two',
      kind: 'audio',
      displayName: 'Other Audio',
      bytes: 12,
      createdAt: 2,
      projectId: 'p',
      descriptor: { mimeType: 'audio/wav' },
      tags: ['category-review'],
    },
  ];
  try {
    for (let pass = 0; pass < 2; pass++) {
      let deliver!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        deliver = resolve;
      });
      Object.defineProperty(window, 'joyDesktop', {
        configurable: true,
        value: {
          channels: [],
          invoke: vi.fn((channel: string) =>
            channel === 'desktop.asset-library.get-catalog' ? pending : Promise.resolve(undefined),
          ),
        },
      });
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(<AssetLibraryPanel projectId="p" storage={storage} />);
          await Promise.resolve();
        });
        expect(storage.setItem).not.toHaveBeenCalled();
        await act(async () => {
          deliver({ assets, libraryRoot: 'root', libraryWitness: 'witness' });
          await pending;
          await Promise.resolve();
        });
        // 1A-04: obsolete bucket rail and dead availability filter are retired; all audio assets remain visible
        // while legacy saved collectionByCategory & sort stay intact in storage without overwriting.
        expect(container.querySelector('.asset-library-sidebar')).toBeNull();
        expect(container.querySelector('[aria-label="Filter by availability"]')).toBeNull();
        expect(container.textContent).toContain('Track One');
        expect(container.textContent).toContain('Other Audio');
        expect(storage.setItem).not.toHaveBeenCalled();
        expect(JSON.parse(values.get(EDITOR_UI_PREFERENCES_KEY)!).assetLibrary).toMatchObject({
          sort: 'recent',
          collectionByCategory: { audio: 'category:tracks' },
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  } finally {
    if (prior) Object.defineProperty(window, 'joyDesktop', prior);
    else Reflect.deleteProperty(window, 'joyDesktop');
  }
});
it('uses Browse when a saved collection no longer exists, without erasing it', async () => {
  const saved = {
    ...DEFAULT_EDITOR_UI_PREFERENCES,
    assetLibrary: {
      ...DEFAULT_EDITOR_UI_PREFERENCES.assetLibrary,
      category: 'audio',
      sort: 'recent',
      collectionByCategory: { audio: 'category:missing' },
    },
  };
  const values = new Map([[EDITOR_UI_PREFERENCES_KEY, JSON.stringify(saved)]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
    removeItem: vi.fn(),
  };
  const prior = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: [],
      invoke: vi.fn(async (channel: string) =>
        channel === 'desktop.asset-library.get-catalog'
          ? {
              assets: [
                {
                  id: 'one',
                  kind: 'audio',
                  displayName: 'Available audio',
                  bytes: 12,
                  createdAt: 1,
                  projectId: 'p',
                  descriptor: { mimeType: 'audio/wav' },
                },
              ],
            }
          : undefined,
      ),
    },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<AssetLibraryPanel projectId="p" storage={storage} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Available audio');
    expect(container.querySelector('.asset-library-sidebar')).toBeNull();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(
      JSON.parse(values.get(EDITOR_UI_PREFERENCES_KEY)!).assetLibrary.collectionByCategory.audio,
    ).toBe('category:missing');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (prior) Object.defineProperty(window, 'joyDesktop', prior);
    else Reflect.deleteProperty(window, 'joyDesktop');
  }
});
it('hydrates Stock and persists an explicit return to Library without changing legacy origin', async () => {
  const saved = {
    ...DEFAULT_EDITOR_UI_PREFERENCES,
    assetLibrary: {
      ...DEFAULT_EDITOR_UI_PREFERENCES.assetLibrary,
      source: 'cloud',
      location: 'stock',
    },
  };
  const values = new Map([[EDITOR_UI_PREFERENCES_KEY, JSON.stringify(saved)]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
    removeItem: vi.fn(),
  };
  const prior = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: [],
      invoke: vi.fn(async (channel: string) =>
        channel === 'desktop.asset-library.get-catalog' ? { assets: [] } : undefined,
      ),
    },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<AssetLibraryPanel projectId="p" storage={storage} />);
      await Promise.resolve();
    });
    const stock = container.querySelector<HTMLButtonElement>('[aria-label="Cloud stock search"]')!;
    expect(stock.getAttribute('aria-pressed')).toBe('true');
    expect(storage.setItem).not.toHaveBeenCalled();
    await act(async () => stock.click());
    expect(JSON.parse(values.get(EDITOR_UI_PREFERENCES_KEY)!).assetLibrary).toMatchObject({
      source: 'cloud',
      location: 'library',
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (prior) Object.defineProperty(window, 'joyDesktop', prior);
    else Reflect.deleteProperty(window, 'joyDesktop');
  }
});
