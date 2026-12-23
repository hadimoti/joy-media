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

it('recovers unsupported saved mediaKind without blanking, preserves legacy tag search, and isolates user names/units (1A-04, 7A-11)', async () => {
  const saved = {
    ...DEFAULT_EDITOR_UI_PREFERENCES,
    assetLibrary: {
      ...DEFAULT_EDITOR_UI_PREFERENCES.assetLibrary,
      category: 'all',
      mediaKind: 'future-kind',
      collectionByCategory: { all: 'category:logo' },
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
                  id: 'rtl-track',
                  kind: 'audio',
                  displayName: 'صدا intro.wav',
                  bytes: 4096,
                  createdAt: 1,
                  projectId: 'p',
                  descriptor: { mimeType: 'audio/wav' },
                  tags: ['category-tracks', 'legacy-music'],
                },
                {
                  id: 'brand-logo',
                  kind: 'image',
                  displayName: 'Brand Mark',
                  bytes: 2048,
                  createdAt: 2,
                  projectId: 'p',
                  descriptor: { mimeType: 'image/png' },
                  tags: ['category-logo'],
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

    // No blank panel, no obsolete VPS bucket sidebar, no dead availability filter.
    expect(container.querySelector('.asset-library-sidebar')).toBeNull();
    expect(container.querySelector('[aria-label="Filter by availability"]')).toBeNull();
    expect(container.textContent).toContain('صدا intro.wav');
    expect(container.textContent).toContain('Brand Mark');

    // User-authored asset names use dir="auto" and byte sizes are wrapped in <bdi>.
    const names = Array.from(container.querySelectorAll<HTMLElement>('.asset-card-name'));
    expect(names.length).toBeGreaterThanOrEqual(2);
    expect(names.every((el) => el.getAttribute('dir') === 'auto')).toBe(true);
    expect(container.querySelector('.asset-card-meta bdi')).not.toBeNull();

    // Searching by legacy `category-*` tag and Persian text still matches cleanly.
    const searchToggle = container.querySelector<HTMLButtonElement>('button[aria-label*="Search"]');
    expect(searchToggle).not.toBeNull();
    await act(async () => searchToggle!.click());
    const search = container.querySelector<HTMLInputElement>('input[placeholder="Search media…"]');
    expect(search).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(search!, 'category-tracks');
      search!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('صدا intro.wav');
    expect(container.textContent).not.toContain('Brand Mark');

    await act(async () => {
      setter.call(search!, 'صدا');
      search!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('صدا intro.wav');
    expect(container.textContent).not.toContain('Brand Mark');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (prior) Object.defineProperty(window, 'joyDesktop', prior);
    else Reflect.deleteProperty(window, 'joyDesktop');
  }
});

it('hydrates saved 3d mediaKind with valid 3D index data, filters by category rail, and forwards libraryRoot on selection', async () => {
  const saved = {
    ...DEFAULT_EDITOR_UI_PREFERENCES,
    assetLibrary: {
      ...DEFAULT_EDITOR_UI_PREFERENCES.assetLibrary,
      category: 'all',
      mediaKind: '3d',
    },
  };
  const values = new Map([[EDITOR_UI_PREFERENCES_KEY, JSON.stringify(saved)]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
    removeItem: vi.fn(),
  };
  const onAdd3dModelToTimeline = vi.fn();
  const prior = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: ['desktop.asset-library.get-catalog', 'desktop.asset-library.get-3d-index'],
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'desktop.asset-library.get-catalog') {
          return {
            libraryRoot: 'C:/library',
            libraryWitness: 'witness-1',
            assets: [
              {
                id: 'img-1',
                kind: 'image',
                displayName: 'Poster.png',
                bytes: 1024,
                createdAt: 1,
                projectId: 'p',
                descriptor: { mimeType: 'image/png' },
              },
            ],
          };
        }
        if (channel === 'desktop.asset-library.get-3d-index') {
          return {
            version: 2,
            total: 2,
            libraryRoot: 'C:/library',
            models: [
              {
                id: 'mdl-car',
                sha256: 'a'.repeat(64),
                category: 'vehicles',
                title: 'Sports Car',
                relativePath: '3d/vehicles/sports-car.glb',
                bytes: 8192,
                tags: ['car', 'vehicle'],
              },
              {
                id: 'mdl-chair',
                sha256: 'b'.repeat(64),
                category: 'interiors',
                title: 'Lounge Chair',
                relativePath: '3d/interiors/lounge-chair.glb',
                bytes: 4096,
              },
            ],
          };
        }
        return undefined;
      }),
    },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <AssetLibraryPanel
          projectId="p"
          storage={storage}
          onAdd3dModelToTimeline={onAdd3dModelToTimeline}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[aria-label="3D model categories"]')).not.toBeNull();
    expect(container.textContent).toContain('Sports Car');
    expect(container.textContent).toContain('Lounge Chair');
    const allTab = container.querySelector<HTMLButtonElement>('[aria-label="All, 3 assets"]');
    const tab3d = container.querySelector<HTMLButtonElement>('[aria-label="3D, 2 assets"]');
    expect(allTab).not.toBeNull();
    expect(tab3d?.getAttribute('aria-selected')).toBe('true');

    const vehiclesTab = container.querySelector<HTMLButtonElement>('[aria-label="Vehicles (1)"]');
    expect(vehiclesTab).not.toBeNull();
    await act(async () => vehiclesTab!.click());
    expect(container.textContent).toContain('Sports Car');
    expect(container.textContent).not.toContain('Lounge Chair');

    const cardButton = container.querySelector<HTMLButtonElement>('.asset-3d-grid button');
    expect(cardButton).not.toBeNull();
    await act(async () => cardButton!.click());
    expect(onAdd3dModelToTimeline).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'mdl-car',
        relativePath: '3d/vehicles/sports-car.glb',
        libraryRoot: 'C:/library',
      }),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (prior) Object.defineProperty(window, 'joyDesktop', prior);
    else Reflect.deleteProperty(window, 'joyDesktop');
  }
});

it('keeps 2D catalog healthy when optional 3D index is missing, malformed, or rejected, while preserving primary catalog failure reporting', async () => {
  const storage = {
    getItem: () => null,
    setItem: vi.fn(),
    removeItem: vi.fn(),
  };
  const validAsset = {
    id: 'img-ok',
    kind: 'image',
    displayName: 'Healthy Image.png',
    bytes: 512,
    createdAt: 1,
    projectId: 'p',
    descriptor: { mimeType: 'image/png' },
    tags: ['category-logo'],
  };
  const validAsset2 = {
    id: 'img-ok-2',
    kind: 'image',
    displayName: 'Healthy Icon.png',
    bytes: 256,
    createdAt: 2,
    projectId: 'p',
    descriptor: { mimeType: 'image/png' },
    tags: ['category-icon'],
  };
  const optional3dCases: readonly {
    readonly name: string;
    readonly respond3d: () => Promise<unknown>;
    readonly expected3dCount: number;
    readonly expectedModelTitle?: string;
  }[] = [
    { name: 'undefined', respond3d: async () => undefined, expected3dCount: 0 },
    { name: 'malformed object', respond3d: async () => ({ bad: true }), expected3dCount: 0 },
    {
      name: 'rejected IPC',
      respond3d: async () => {
        throw new Error('Blocked IPC channel: desktop.asset-library.get-3d-index');
      },
      expected3dCount: 0,
    },
    {
      name: 'partially malformed entries',
      respond3d: async () => ({
        version: 2,
        total: 3,
        libraryRoot: 'C:/library',
        models: [
          null,
          { id: '', category: 'props', title: 'Broken', relativePath: '3d/x.glb', bytes: 10 },
          {
            id: 'mdl-good',
            sha256: 'c'.repeat(64),
            category: 'props',
            title: 'Valid Prop',
            relativePath: '3d/props/valid.glb',
            bytes: 2048,
            subcategory: null,
          },
        ],
      }),
      expected3dCount: 1,
      expectedModelTitle: 'Valid Prop',
    },
  ];
  const prior = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  try {
    for (const testCase of optional3dCases) {
      Object.defineProperty(window, 'joyDesktop', {
        configurable: true,
        value: {
          channels: [],
          invoke: vi.fn(async (channel: string) => {
            if (channel === 'desktop.asset-library.get-catalog') {
              return {
                libraryRoot: 'C:/library',
                libraryWitness: 'witness-ok',
                assets: [validAsset, validAsset2],
              };
            }
            if (channel === 'desktop.asset-library.get-3d-index') {
              return testCase.respond3d();
            }
            return undefined;
          }),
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
        expect(container.textContent, testCase.name).not.toContain('Failed to load media catalog');
        expect(container.textContent, testCase.name).toContain('Healthy Image.png');
        expect(container.textContent, testCase.name).toContain('Healthy Icon.png');
        const tab3d = container.querySelector<HTMLButtonElement>(
          `[aria-label="3D, ${testCase.expected3dCount} ${testCase.expected3dCount === 1 ? 'asset' : 'assets'}"]`,
        );
        expect(tab3d, testCase.name).not.toBeNull();
        await act(async () => tab3d!.click());
        if (testCase.expectedModelTitle !== undefined) {
          expect(container.textContent, testCase.name).toContain(testCase.expectedModelTitle);
        } else {
          expect(container.textContent, testCase.name).toContain(
            'No local 3D models found in your Asset Library.',
          );
        }
        // Compact SVG category rail filters subcategories under Images without reviving .asset-library-sidebar.
        const imagesTab = container.querySelector<HTMLButtonElement>(
          '[aria-label="Images, 2 assets"]',
        );
        expect(imagesTab, testCase.name).not.toBeNull();
        await act(async () => imagesTab!.click());
        expect(container.querySelector('.asset-library-sidebar'), testCase.name).toBeNull();
        expect(
          container.querySelector('[aria-label="image categories"]'),
          testCase.name,
        ).not.toBeNull();
        const iconsCategory = container.querySelector<HTMLButtonElement>(
          '[aria-label="Icons (1)"]',
        );
        expect(iconsCategory, testCase.name).not.toBeNull();
        await act(async () => iconsCategory!.click());
        expect(container.textContent, testCase.name).toContain('Healthy Icon.png');
        expect(container.textContent, testCase.name).not.toContain('Healthy Image.png');
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }

    // Real primary catalog failure still fails closed and does not display stale 3D counts.
    Object.defineProperty(window, 'joyDesktop', {
      configurable: true,
      value: {
        channels: [],
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'desktop.asset-library.get-catalog') {
            throw new Error('Primary catalog unreadable');
          }
          if (channel === 'desktop.asset-library.get-3d-index') {
            return {
              version: 2,
              total: 1,
              libraryRoot: 'C:/library',
              models: [
                {
                  id: 'mdl-stale',
                  sha256: 'd'.repeat(64),
                  category: 'props',
                  title: 'Should Not Appear',
                  relativePath: '3d/props/stale.glb',
                  bytes: 1024,
                },
              ],
            };
          }
          return undefined;
        }),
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
      expect(container.textContent).toContain(
        'Failed to load media catalog: Primary catalog unreadable',
      );
      expect(container.querySelector('[aria-label="3D, 0 assets"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  } finally {
    if (prior) Object.defineProperty(window, 'joyDesktop', prior);
    else Reflect.deleteProperty(window, 'joyDesktop');
  }
});
