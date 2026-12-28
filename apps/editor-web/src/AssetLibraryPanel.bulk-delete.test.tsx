// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppDialogHost } from './AppDialogs.js';
import { ASSET_LIBRARY_CHANGED_EVENT, AssetLibraryPanel } from './AssetLibraryPanel.js';
import type { BrowserAsset } from './control-plane-client.js';
import type { DesktopJoyBridge } from './desktop-client.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const asset: BrowserAsset = {
  id: `joylib-${'a'.repeat(64)}`,
  projectId: 'project-1',
  kind: 'image',
  displayName: 'unused.png',
  sha256: 'a'.repeat(64),
  bytes: 3,
  descriptor: { mimeType: 'image/png' },
  createdAt: 1,
  cloudBacked: false,
};

const video: BrowserAsset = {
  ...asset,
  id: `joylib-${'b'.repeat(64)}`,
  kind: 'video',
  displayName: 'scene.mp4',
  sha256: 'b'.repeat(64),
  descriptor: { mimeType: 'video/mp4' },
};

const storage = {
  getItem: (): string | null => null,
  setItem: (): void => undefined,
  removeItem: (): void => undefined,
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let restoreBridge: (() => void) | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  restoreBridge?.();
  restoreBridge = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AssetLibraryPanel bulk deletion', () => {
  async function openAssetMenu(rendered: HTMLElement, assetId: string) {
    const card = rendered.querySelector<HTMLElement>(`[data-asset-id="${assetId}"]`)!;
    await act(async () =>
      card.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10,
        }),
      ),
    );
  }
  it('moves per-asset actions into an accessible context menu without changing their targets', async () => {
    const fixture = await mountSyntheticCatalog([asset, video]);
    const card = fixture.rendered.querySelector<HTMLElement>(`[data-asset-id="${asset.id}"]`)!;
    expect(card.querySelector(`[aria-label="Edit ${asset.displayName} with AI"]`)).toBeNull();
    expect(card.querySelector(`[aria-label="Delete ${asset.displayName}"]`)).toBeNull();
    await act(async () =>
      card.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'F10',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const menu = document.body.querySelector('[role="menu"]')!;
    expect(menu).not.toBeNull();
    const edit = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) =>
      button.textContent?.includes('Edit with AI'),
    )!;
    expect(document.activeElement).toBe(edit);
    await act(async () => edit.click());
    expect(fixture.onEditWithAi).toHaveBeenCalledWith({
      assetId: asset.id,
      kind: 'image',
      displayName: asset.displayName,
    });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it('restores focus to the actual child opener after Escape', async () => {
    const fixture = await mountSyntheticCatalog([video]);
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')!
        .click(),
    );
    const card = fixture.rendered.querySelector<HTMLElement>(`[data-asset-id="${video.id}"]`)!;
    const child = card.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => child.focus());
    await act(async () =>
      child.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'F10',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      ),
    );
    expect(document.activeElement).toBe(child);
  });

  it('retires the menu when the library identity changes', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await openAssetMenu(fixture.rendered, asset.id);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    fixture.setRoot('other-root');
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(fixture.onEditWithAi).not.toHaveBeenCalled();
  });

  it('waits for the app confirmation before removing and refreshing the selected asset', async () => {
    let catalog: readonly BrowserAsset[] = [asset];
    const removeEntry = vi.fn(async () => {
      catalog = [];
      return { removed: true };
    });
    const priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
    const bridge: DesktopJoyBridge = {
      channels: [],
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'desktop.asset-library.get-catalog') {
          return {
            assets: catalog,
            libraryRoot: 'fixture-root',
            libraryWitness: 'fixture-witness',
          };
        }
        if (channel === 'desktop.asset-library.remove-entry') return removeEntry();
        return undefined;
      }),
    };
    Object.defineProperty(window, 'joyDesktop', {
      value: bridge,
      configurable: true,
      writable: true,
    });
    restoreBridge = () => {
      if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
      else Object.defineProperty(window, 'joyDesktop', priorBridge);
    };

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <>
          <AssetLibraryPanel projectId="project-1" storage={storage} />
          <AppDialogHost />
        </>,
      );
      await Promise.resolve();
    });

    const card = container.querySelector('.asset-card');
    expect(card?.textContent).toContain(asset.displayName);
    const checkbox = container.querySelector<HTMLInputElement>(
      `input[aria-label="Select ${asset.displayName}"]`,
    );
    expect(checkbox).not.toBeNull();
    await act(async () => {
      checkbox!.click();
    });
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')
        ?.click();
      await Promise.resolve();
    });

    expect(removeEntry).not.toHaveBeenCalled();
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Delete 1 selected media item(s) from the catalog?');
    await act(async () => {
      Array.from(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])
        .find((button) => button.textContent === 'Delete')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(removeEntry).toHaveBeenCalledOnce();
    expect(container.querySelector('.asset-card')).toBeNull();
    expect(container.textContent).toContain('Deleted 1 of 1 selected media items');
  });

  async function mountSyntheticCatalog(
    assets: readonly BrowserAsset[],
    remove: (id: string) => Promise<void> = async () => undefined,
    options: {
      readonly exposeRoot?: boolean;
      readonly exposeWitness?: boolean;
      readonly identityError?: string;
    } = {},
  ) {
    let currentRoot = 'fixture-root';
    let currentWitness = 'witness:fixture-root';
    const catalogs = new Map<string, BrowserAsset[]>([[currentRoot, [...assets]]]);
    let nextCatalogGate: Promise<void> | undefined;
    const removeEntry = vi.fn(async (id: string) => {
      const directory = currentRoot;
      await remove(id);
      catalogs.set(
        directory,
        (catalogs.get(directory) ?? []).filter((entry) => entry.id !== id),
      );
      return { removed: true };
    });
    const priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.asset-library.get-catalog') {
        const directory = currentRoot;
        const witness = currentWitness;
        const catalog = catalogs.get(directory) ?? [];
        const gate = nextCatalogGate;
        nextCatalogGate = undefined;
        await gate;
        return {
          assets: catalog,
          ...(options.exposeRoot === false ? {} : { libraryRoot: directory }),
          ...(options.exposeWitness === false ? {} : { libraryWitness: witness }),
          ...(options.identityError === undefined
            ? {}
            : { libraryIdentityError: options.identityError }),
        };
      }
      if (channel === 'desktop.asset-library.get-settings') return { directory: currentRoot };
      if (channel === 'desktop.asset-library.remove-entry') {
        const request = payload as { id: string; witness: string };
        if (request.witness !== currentWitness) {
          throw new Error('The asset library folder changed. Refresh and try again.');
        }
        return removeEntry(request.id);
      }
      return undefined;
    });
    const bridge: DesktopJoyBridge = { channels: [], invoke };
    Object.defineProperty(window, 'joyDesktop', { value: bridge, configurable: true });
    restoreBridge = () => {
      if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
      else Object.defineProperty(window, 'joyDesktop', priorBridge);
    };
    // Keep card previews from loading media in this selection-only test.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    const onEditWithAi = vi.fn();
    const rendered = document.createElement('div');
    container = rendered;
    document.body.append(rendered);
    root = createRoot(rendered);
    const renderPanel = (projectId: string) =>
      root?.render(
        <>
          <AssetLibraryPanel projectId={projectId} storage={storage} onEditWithAi={onEditWithAi} />
          <AppDialogHost />
        </>,
      );
    await act(async () => {
      renderPanel('project-1');
      await Promise.resolve();
      await Promise.resolve();
    });
    return {
      rendered,
      onEditWithAi,
      removeEntry,
      invoke,
      renderPanel,
      setRoot: (directory: string, entries: readonly BrowserAsset[] = assets) => {
        currentRoot = directory;
        currentWitness = `witness:${directory}`;
        catalogs.set(directory, [...entries]);
      },
      replaceRoot: () => {
        currentWitness = 'witness:replacement';
      },
      catalog: (directory: string) => catalogs.get(directory),
      holdNextCatalog: () => {
        let release!: () => void;
        nextCatalogGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        return release;
      },
    };
  }

  it('selects and clears all matching assets, including rows outside the mounted list', async () => {
    const images = Array.from({ length: 30 }, (_, index) => {
      const sha256 = (index + 1).toString(16).padStart(64, '0');
      return {
        ...asset,
        id: `joylib-${sha256}`,
        sha256,
        displayName: `Still ${index + 1}.png`,
      };
    });
    const { rendered, removeEntry } = await mountSyntheticCatalog([video, ...images]);
    const checkbox = (label: string) =>
      rendered.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`)!;
    await act(async () => {
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')!.click();
    });
    await act(async () => {
      checkbox('Select scene.mp4').click();
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')!.click();
      rendered.querySelector<HTMLButtonElement>('button[aria-label="List view"]')!.click();
    });
    expect(rendered.querySelectorAll('.asset-card[data-asset-index]').length).toBeLessThan(30);
    expect(checkbox('Select all matching assets').checked).toBe(false);
    await act(async () => checkbox('Select all matching assets').click());
    expect(checkbox('Clear matching selection').checked).toBe(true);
    expect(rendered.querySelector('[aria-label="30 selected in current results"]')).not.toBeNull();
    expect(rendered.textContent).toContain('1 outside current results');

    await act(async () => {
      rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click();
    });
    const dialog = rendered.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Delete 30 selected media item(s)');
    expect(removeEntry).not.toHaveBeenCalled();
    await act(async () => {
      [...(dialog?.querySelectorAll('button') ?? [])]
        .find((button) => button.textContent === 'Cancel')!
        .click();
    });
    await act(async () => checkbox('Clear matching selection').click());
    expect(checkbox('Select all matching assets').checked).toBe(false);
    expect(rendered.querySelector('[aria-label="0 selected in current results"]')).not.toBeNull();
    expect(rendered.textContent).toContain('1 outside current results');
  });

  it('cancels a filtered deletion when the library changes during confirmation, even while reload is pending', async () => {
    const fixture = await mountSyntheticCatalog([asset, video]);
    await act(async () => {
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click();
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')!
        .click();
    });
    await act(async () => {
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${video.displayName}"]`)!
        .click();
    });
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click(),
    );
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Delete 1 selected media item(s)');
    fixture.setRoot('other-root');
    const release = fixture.holdNextCatalog();
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
    });
    expect(fixture.removeEntry).not.toHaveBeenCalled();
    expect(
      fixture.invoke.mock.calls.filter(
        ([channel]) => channel === 'desktop.asset-library.remove-entry',
      ),
    ).toHaveLength(0);
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(fixture.catalog('other-root')).toEqual([asset, video]);
    expect(fixture.rendered.querySelector('[aria-label="Bulk asset actions"]')).toBeNull();
    expect(fixture.rendered.textContent).toContain('Delete stopped because the asset library');
  });

  it('sends the catalog witness to IPC so an unannounced root change cannot delete a matching ID', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click(),
    );
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click(),
    );
    fixture.setRoot('other-root');
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fixture.invoke).toHaveBeenCalledWith('desktop.asset-library.remove-entry', {
      id: asset.id,
      witness: 'witness:fixture-root',
    });
    expect(fixture.removeEntry).not.toHaveBeenCalled();
    expect(fixture.catalog('other-root')).toEqual([asset]);
    expect(fixture.rendered.textContent).toContain('asset library folder changed');
  });

  it('clears an old root selection before deleting a matching ID from a new root', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await act(async () => {
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click();
    });
    const otherAsset = { ...asset, displayName: 'other-root.png' };
    fixture.setRoot('other-root', [otherAsset]);
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await Promise.resolve();
      await Promise.resolve();
    });

    const otherCheckbox = fixture.rendered.querySelector<HTMLInputElement>(
      `input[aria-label="Select ${otherAsset.displayName}"]`,
    );
    expect(otherCheckbox?.checked).toBe(false);
    await act(async () => {
      otherCheckbox!.click();
    });
    await act(async () => {
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click();
    });
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fixture.invoke).toHaveBeenCalledWith('desktop.asset-library.remove-entry', {
      id: otherAsset.id,
      witness: 'witness:other-root',
    });
    expect(fixture.catalog('fixture-root')).toEqual([asset]);
    expect(fixture.catalog('other-root')).toEqual([]);
  });

  it('refuses deletion when catalog identity is unavailable', async () => {
    const fixture = await mountSyntheticCatalog([asset], undefined, { exposeWitness: false });
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click(),
    );
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click(),
    );
    expect(fixture.rendered.querySelector('[role="alertdialog"]')).toBeNull();
    expect(fixture.removeEntry).not.toHaveBeenCalled();
    expect(fixture.rendered.textContent).toContain('verify the asset library');
  });

  it('refuses a same-path replacement made while confirmation is open', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await openAssetMenu(fixture.rendered, asset.id);
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((button) => button.textContent?.includes('Remove'))!
        .click();
    });
    fixture.replaceRoot();
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
    });
    expect(fixture.invoke).toHaveBeenCalledWith('desktop.asset-library.remove-entry', {
      id: asset.id,
      witness: 'witness:fixture-root',
    });
    expect(fixture.removeEntry).not.toHaveBeenCalled();
    expect(fixture.catalog('fixture-root')).toEqual([asset]);
  });

  it('explains when the filesystem cannot supply a supported identity', async () => {
    const fixture = await mountSyntheticCatalog([asset], undefined, {
      exposeWitness: false,
      identityError:
        'This filesystem does not provide a supported asset library identity. Catalog deletion is unavailable.',
    });
    await openAssetMenu(fixture.rendered, asset.id);
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((button) => button.textContent?.includes('Remove'))!
        .click();
    });
    expect(fixture.rendered.textContent).toContain('filesystem does not provide a supported');
    expect(fixture.removeEntry).not.toHaveBeenCalled();
  });

  it('clears the selection when a refresh observes a replacement at the same path', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click(),
    );
    fixture.replaceRoot();
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await Promise.resolve();
    });
    expect(
      fixture.rendered.querySelector<HTMLInputElement>(
        `input[aria-label="Select ${asset.displayName}"]`,
      )?.checked,
    ).toBe(false);
  });

  it('retains the selection when the same library reloads', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click(),
    );
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await Promise.resolve();
    });
    expect(
      fixture.rendered.querySelector<HTMLInputElement>(
        `input[aria-label="Select ${asset.displayName}"]`,
      )?.checked,
    ).toBe(true);
  });

  it('cancels confirmation when the editor project changes', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click(),
    );
    await act(async () =>
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click(),
    );
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    await act(async () => {
      fixture.renderPanel('project-2');
      await Promise.resolve();
    });
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
    });
    expect(fixture.removeEntry).not.toHaveBeenCalled();
  });

  it('stops the remaining bulk items when the root changes during an in-flight deletion', async () => {
    let release!: () => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const firstMayFinish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const secondImage: BrowserAsset = {
      ...asset,
      id: `joylib-${'d'.repeat(64)}`,
      displayName: 'second.png',
      sha256: 'd'.repeat(64),
    };
    const fixture = await mountSyntheticCatalog([asset, secondImage], async () => {
      started();
      await firstMayFinish;
    });
    await act(async () => {
      for (const entry of [asset, secondImage]) {
        fixture.rendered
          .querySelector<HTMLInputElement>(`input[aria-label="Select ${entry.displayName}"]`)!
          .click();
      }
    });
    await act(async () => {
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click();
    });
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await firstStarted;
    });
    fixture.setRoot('other-root');
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await Promise.resolve();
    });
    await act(async () => {
      fixture.rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click();
    });
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(fixture.removeEntry).toHaveBeenCalledTimes(1);
    expect(fixture.catalog('other-root')).toEqual([asset, secondImage]);
    expect(
      fixture.rendered.querySelector<HTMLInputElement>(
        `input[aria-label="Select ${asset.displayName}"]`,
      )?.checked,
    ).toBe(true);
  });

  it('stops the batch when IPC detects an unannounced root switch between items', async () => {
    let switchRoot = () => {};
    const secondImage: BrowserAsset = {
      ...asset,
      id: `joylib-${'e'.repeat(64)}`,
      displayName: 'second.png',
      sha256: 'e'.repeat(64),
    };
    const fixture = await mountSyntheticCatalog([asset, secondImage], async () => switchRoot());
    switchRoot = () => fixture.setRoot('other-root');
    await act(async () => {
      for (const entry of [asset, secondImage]) {
        fixture.rendered
          .querySelector<HTMLInputElement>(`input[aria-label="Select ${entry.displayName}"]`)!
          .click();
      }
    });
    await act(async () => {
      fixture.rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click();
    });
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fixture.removeEntry).toHaveBeenCalledTimes(1);
    expect(
      fixture.invoke.mock.calls.filter(
        ([channel]) => channel === 'desktop.asset-library.remove-entry',
      ),
    ).toHaveLength(2);
    expect(fixture.catalog('other-root')).toEqual([asset, secondImage]);
    expect(fixture.rendered.textContent).toContain('asset library folder changed');
  });

  it('also binds a single-item confirmation to its original library', async () => {
    const fixture = await mountSyntheticCatalog([asset]);
    await openAssetMenu(fixture.rendered, asset.id);
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((button) => button.textContent?.includes('Remove'))!
        .click();
    });
    const dialog = fixture.rendered.querySelector('[role="alertdialog"]');
    fixture.setRoot('other-root');
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await Promise.resolve();
    });
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
    });
    expect(fixture.removeEntry).not.toHaveBeenCalled();
    expect(fixture.catalog('other-root')).toEqual([asset]);
  });

  it('shows selections outside search and type results and can clear them all', async () => {
    const { rendered, onEditWithAi } = await mountSyntheticCatalog([asset, video]);
    await act(async () => {
      rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click();
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')!.click();
    });
    await act(async () => {
      rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${video.displayName}"]`)!
        .click();
    });
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')?.textContent).toContain(
      '1 outside current results',
    );
    await act(async () =>
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')!.click(),
    );
    await act(async () =>
      rendered.querySelector<HTMLButtonElement>('button[aria-label="Search Assets"]')!.click(),
    );
    const search = rendered.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    const setQuery = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          search,
          value,
        );
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await setQuery('unused');
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
    await act(async () =>
      rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Edit selected with AI"]')!
        .click(),
    );
    expect(onEditWithAi).toHaveBeenCalledOnce();
    expect(onEditWithAi).toHaveBeenCalledWith({
      assetId: asset.id,
      kind: 'image',
      displayName: asset.displayName,
    });
    await setQuery('not-present');
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('0');
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')?.textContent).toContain(
      '2 outside current results',
    );
    expect(
      rendered.querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')
        ?.disabled,
    ).toBe(true);
    expect(
      rendered.querySelector<HTMLButtonElement>('button[aria-label="Edit selected with AI"]')
        ?.disabled,
    ).toBe(true);
    await setQuery('');
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
    await act(async () =>
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')!.click(),
    );
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')?.textContent).toContain(
      '1 outside current results',
    );
    await act(async () =>
      rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Clear all selections"]')!
        .click(),
    );
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')).toBeNull();
    expect(
      rendered.querySelector<HTMLInputElement>(`input[aria-label="Select ${video.displayName}"]`)
        ?.checked,
    ).toBe(false);
    await act(async () =>
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')!.click(),
    );
    expect(
      rendered.querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)
        ?.checked,
    ).toBe(false);
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')).toBeNull();
  });

  it('preserves hidden selections when toggling select-all and deleting filtered assets', async () => {
    const { rendered, removeEntry } = await mountSyntheticCatalog([asset, video]);
    await act(async () => {
      rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click();
      rendered.querySelector<HTMLButtonElement>('button[aria-label="List view"]')!.click();
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')!.click();
    });
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('0');
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')?.textContent).toContain(
      '1 outside current results',
    );
    await act(async () =>
      rendered
        .querySelector<HTMLInputElement>('input[aria-label="Select all matching assets"]')!
        .click(),
    );
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
    await act(async () =>
      rendered
        .querySelector<HTMLInputElement>('input[aria-label="Clear matching selection"]')!
        .click(),
    );
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('0');
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')?.textContent).toContain(
      '1 outside current results',
    );
    await act(async () =>
      rendered
        .querySelector<HTMLInputElement>('input[aria-label="Select all matching assets"]')!
        .click(),
    );
    await act(async () =>
      rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click(),
    );
    const dialog = rendered.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Delete 1 selected media item(s) from the catalog?');
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        rendered.querySelector<HTMLInputElement>(`input[aria-label="Select ${video.displayName}"]`),
      ).toBeNull();
    });
    expect(removeEntry).toHaveBeenCalledOnce();
    expect(removeEntry).toHaveBeenCalledWith(video.id);
    await act(async () =>
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')!.click(),
    );
    expect(
      rendered.querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)
        ?.checked,
    ).toBe(true);
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
  });

  it('retains failed and filtered-out selections after a partial bulk deletion', async () => {
    const failedVideo: BrowserAsset = {
      ...video,
      id: `joylib-${'c'.repeat(64)}`,
      displayName: 'second.mp4',
      sha256: 'c'.repeat(64),
    };
    const { rendered } = await mountSyntheticCatalog([asset, video, failedVideo], async (id) => {
      if (id === failedVideo.id) throw new Error('synthetic failure');
    });
    await act(async () => {
      rendered
        .querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)!
        .click();
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')!.click();
    });
    await act(async () => {
      for (const entry of [video, failedVideo]) {
        rendered
          .querySelector<HTMLInputElement>(`input[aria-label="Select ${entry.displayName}"]`)!
          .click();
      }
    });
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('2');
    await act(async () =>
      rendered
        .querySelector<HTMLButtonElement>('button[aria-label="Delete selected assets"]')!
        .click(),
    );
    const dialog = rendered.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Delete 2 selected media item(s) from the catalog?');
    await act(async () => {
      [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
        .find((button) => button.textContent === 'Delete')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        rendered.querySelector<HTMLInputElement>(`input[aria-label="Select ${video.displayName}"]`),
      ).toBeNull();
      expect(
        rendered.querySelector<HTMLInputElement>(
          `input[aria-label="Select ${failedVideo.displayName}"]`,
        )?.checked,
      ).toBe(true);
    });
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')?.textContent).toContain(
      '1 outside current results',
    );
    await act(async () =>
      rendered.querySelector<HTMLButtonElement>('button[data-panel-tab-id="image"]')!.click(),
    );
    expect(
      rendered.querySelector<HTMLInputElement>(`input[aria-label="Select ${asset.displayName}"]`)
        ?.checked,
    ).toBe(true);
    expect(rendered.querySelector('.asset-bulk-count')?.textContent).toBe('1');
    expect(rendered.querySelector('[aria-label="Bulk asset actions"]')?.textContent).toContain(
      '1 outside current results',
    );
  });
});
