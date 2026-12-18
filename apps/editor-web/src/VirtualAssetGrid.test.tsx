// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { AssetLibraryItem } from './asset-library-state.js';
import { VirtualAssetGrid } from './VirtualAssetGrid.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('VirtualAssetGrid', () => {
  it('covers the mid-scroll viewport with one overscan row and retains the focused row', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480);
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ height: 128 } as DOMRect);
    const computed = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      gridTemplateColumns: '200px 200px 200px',
      rowGap: '0px',
    } as CSSStyleDeclaration);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const items: AssetLibraryItem[] = Array.from({ length: 1810 }, (_, index) => ({
      asset: {
        id: String(index),
        projectId: 'fixture-project',
        kind: 'audio',
        displayName: `Audio ${index}.wav`,
        sha256: 'f'.repeat(64),
        bytes: 42,
        descriptor: { mimeType: 'audio/wav' },
        createdAt: index,
        cloudBacked: false,
      },
      derivatives: [],
    }));
    try {
      await act(async () =>
        root.render(
          <VirtualAssetGrid
            items={items}
            viewMode="list"
            resetKey="audio"
            renderItem={(_, index) => (
              <li key={index} data-asset-index={index}>
                <button>{index}</button>
              </li>
            )}
          />,
        ),
      );
      const viewport = container.querySelector<HTMLElement>('.asset-grid-viewport')!;
      const first = container.querySelector<HTMLButtonElement>('button')!;
      await act(async () => first.focus());
      await act(async () => {
        viewport.scrollTop = 20 * 128 + 64;
        viewport.dispatchEvent(new Event('scroll'));
      });
      const indexes = Array.from(
        container.querySelectorAll<HTMLElement>('[data-asset-index]'),
        (card) => Number(card.dataset.assetIndex),
      );
      expect(indexes).toEqual([0, 1, 2, ...Array.from({ length: 21 }, (_, i) => 57 + i)]);
      expect(document.activeElement).toBe(first);
      expect(container.querySelectorAll('*').length).toBeLessThan(400);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      height.mockRestore();
      width.mockRestore();
      rect.mockRestore();
      computed.mockRestore();
    }
  });
});
