// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeBoundedMediaWindow,
  computeMediaGridColumns,
  MediaCatalogGrid,
  type MediaCatalogCardItem,
} from './media-catalog-layout.js';

const layoutCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'media-catalog-layout.css'),
  'utf8',
);

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => root?.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

describe('1B-05: Matte Media card and list layouts (preserving 5:4 audio preview)', () => {
  it('computes 1/2/3 responsive columns and bounded virtualization window with zero dead scrollbar space', () => {
    expect(computeMediaGridColumns(260)).toBe(1);
    expect(computeMediaGridColumns(360)).toBe(2);
    expect(computeMediaGridColumns(540)).toBe(3);

    const win = computeBoundedMediaWindow({
      itemCount: 1_200,
      columns: 3,
      rowHeightPx: 120,
      scrollTopPx: 2_400,
      viewportHeightPx: 600,
      overscanRows: 1,
    });
    expect(win.totalHeightPx).toBe(400 * 120);
    expect(win.endIndex - win.startIndex).toBeLessThan(36);
    expect(win.offsetTopPx).toBeGreaterThan(0);

    expect(layoutCss).toContain('aspect-ratio: 5 / 4;');
    expect(layoutCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('uses cover for opaque video/photo, contain + checkerboard ONLY for real alpha, 5:4 for audio, and readable offline/selection ticks', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onToggleSelect = vi.fn();
    const onAdd = vi.fn();

    const items: readonly MediaCatalogCardItem[] = [
      {
        itemKey: 'k-video',
        assetId: 'a-video',
        kind: 'video',
        displayName: 'Drone Shot',
        durationUs: 12_000_000,
        thumbnailUrl: 'blob:video',
        hasAlpha: false,
        selected: true,
      },
      {
        itemKey: 'k-alpha',
        assetId: 'a-alpha',
        kind: 'image',
        displayName: 'Logo Overlay.png',
        thumbnailUrl: 'blob:alpha',
        hasAlpha: true,
      },
      {
        itemKey: 'k-audio',
        assetId: 'a-audio',
        kind: 'audio',
        displayName: 'Narrator Take',
        durationUs: 6_000_000,
      },
      {
        itemKey: 'k-offline',
        assetId: 'a-offline',
        kind: 'video',
        displayName: 'Disconnected Drive Clip',
        offline: true,
      },
    ];

    act(() => {
      root?.render(
        <MediaCatalogGrid
          items={items}
          viewMode="grid"
          containerWidthPx={520}
          bulkSelectActive={true}
          onToggleSelect={onToggleSelect}
          onAdd={onAdd}
        />,
      );
    });

    const surface = host.querySelector<HTMLElement>('.media-catalog-surface')!;
    expect(surface.dataset.mediaColumns).toBe('3');

    const videoCard = host.querySelector<HTMLElement>('[data-item-key="k-video"]')!;
    expect(videoCard.querySelector('img')?.dataset.objectFit).toBe('cover');
    expect(videoCard.querySelector('.has-alpha-checkerboard')).toBeNull();
    expect(videoCard.querySelector('[data-media-duration="true"]')?.textContent).toBe('0:12');

    const alphaCard = host.querySelector<HTMLElement>('[data-item-key="k-alpha"]')!;
    expect(alphaCard.querySelector('img')?.dataset.objectFit).toBe('contain');
    expect(alphaCard.querySelector('.has-alpha-checkerboard')).not.toBeNull();

    const audioCard = host.querySelector<HTMLElement>('[data-item-key="k-audio"]')!;
    expect(
      audioCard.querySelector<HTMLElement>('[data-preview-aspect]')?.dataset.previewAspect,
    ).toBe('5:4');

    const offlineCard = host.querySelector<HTMLElement>('[data-item-key="k-offline"]')!;
    expect(offlineCard.querySelector('[data-media-offline-badge="true"]')?.textContent).toBe(
      'Offline',
    );
    expect(offlineCard.querySelector<HTMLButtonElement>('.media-matte-add-btn')?.disabled).toBe(
      true,
    );

    // Bulk selection tick toggles without shifting layout.
    const tick = videoCard.querySelector<HTMLButtonElement>('.media-matte-select-tick')!;
    act(() => {
      tick.click();
    });
    expect(onToggleSelect).toHaveBeenCalledWith('k-video');
  });
});
