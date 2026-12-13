// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AssetLibraryPanel } from './AssetLibraryPanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it('reports a saved item and closes its preview on Escape', async () => {
  const item = (id: string) => ({
    id,
    provider: 'pexels',
    kind: 'image',
    title: id,
    author: 'A',
    width: 100,
    height: 100,
    thumbnailToken: id,
    previewToken: id,
  });
  const invoke = vi.fn(async (channel: string, args?: { page?: number }) => {
    if (channel === 'desktop.stock.list-providers') return [{ id: 'pexels', configured: true }];
    if (channel === 'desktop.stock.search-page')
      return { items: [item('first')], providerErrors: [] };
    if (channel === 'desktop.stock.download')
      return { provider: 'pexels', alreadyInLibrary: false };
    if (channel === 'desktop.asset-library.get-catalog') return { assets: [] };
    return undefined;
  });
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: { channels: ['desktop.stock.list-providers'], invoke },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  try {
    await act(async () => {
      root.render(<AssetLibraryPanel projectId="test" storage={storage} />);
    });
    const click = async (label: string) => {
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(button).not.toBeNull();
      await act(async () => {
        button!.click();
      });
    };
    await click('Cloud stock search');
    expect(container.querySelector('.asset-library-sidebar')).toBeNull();
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search cloud stock query"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'ocean',
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    // Enter submits immediately if React's debounced effect has not yet fired.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    await click('Preview first');
    expect(container.querySelector('[aria-label^="Preview: first"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[aria-label^="Preview: first"]')).toBeNull();
    await click('Save first to Asset Library');
    expect(container.textContent).toContain('Saved ✓');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, 'joyDesktop');
  }
});

it('appends results, cancels pagination on a new query, and ignores stale pages', async () => {
  const item = (id: string) => ({
    id,
    provider: 'pexels',
    kind: 'image',
    title: id,
    author: 'A',
    width: 100,
    height: 100,
    thumbnailToken: id,
    previewToken: id,
  });
  type Page = { items: ReturnType<typeof item>[]; providerErrors: []; nextCursor?: string };
  let releaseStale!: (data: Page) => void;
  const invoke = vi.fn(async (channel: string, args?: unknown) => {
    if (channel === 'desktop.stock.list-providers') return [{ id: 'pexels', configured: true }];
    if (channel === 'desktop.asset-library.get-catalog') return { assets: [] };
    if (channel !== 'desktop.stock.search-page') return undefined;
    const { query, cursor } = args as { query: string; cursor?: string };
    if (query === 'river') return { items: [item('fresh')], providerErrors: [] };
    if (cursor === 'next-2')
      return new Promise<Page>((resolve) => {
        releaseStale = resolve;
      });
    if (cursor === 'next-1')
      return { items: [item('added')], providerErrors: [], nextCursor: 'next-2' };
    return { items: [item('initial')], providerErrors: [], nextCursor: 'next-1' };
  });
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: { channels: ['desktop.stock.list-providers'], invoke },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  try {
    await act(async () => {
      root.render(<AssetLibraryPanel projectId="test" storage={storage} />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Cloud stock search"]')!.click();
    });
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Search cloud stock query"]',
    )!;
    const search = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
    };
    const loadMore = () => container.querySelector<HTMLButtonElement>('.asset-cloud-load-more');
    await search('ocean');
    expect(container.querySelector('[aria-label="Preview initial"]')).not.toBeNull();
    await act(async () => {
      loadMore()!.click();
    });
    expect(container.querySelector('[aria-label="Preview initial"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Preview added"]')).not.toBeNull();
    await act(async () => {
      loadMore()!.click();
    });
    expect(loadMore()!.disabled).toBe(true);
    await search('river');
    expect(container.querySelector('[aria-label="Preview fresh"]')).not.toBeNull();
    expect(loadMore()).toBeNull();
    expect(invoke).toHaveBeenCalledWith(
      'desktop.stock.cancel-search',
      (
        invoke.mock.calls.find(([channel]) => channel === 'desktop.stock.search-page')?.[1] as {
          searchId: string;
        }
      ).searchId,
    );
    await act(async () => {
      releaseStale({ items: [item('stale')], providerErrors: [] });
    });
    expect(container.querySelector('[aria-label="Preview stale"]')).toBeNull();
    expect(container.querySelector('[aria-label="Preview added"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, 'joyDesktop');
  }
});
