// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIRST_PARTY_SCENES } from '@joy-media/html-scene-runtime/first-party';
import { buildCanonicalTemplateEntries, TemplatesBrowser } from './TemplatesBrowser.js';

const browserCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'TemplatesBrowser.css'),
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

describe('1B-08: Single Templates browser and direct insertion UI', () => {
  it('mounts one canonical FIRST_PARTY_SCENES browser with horizontal pills, zero LibraryRail, 16:9 previews, and direct one-click insert', () => {
    expect(browserCss).toContain('aspect-ratio: 16 / 9;');
    expect(browserCss).toContain(':focus-visible:not([data-joy-pointer-focus])');

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onDirectInsert = vi.fn((entry) => ({
      templateId: entry.id,
      insertedTimelineItemId: `inserted-${entry.id}`,
      inspectorRoute: 'inspector.scene' as const,
      undoRemovesOnlyInsertion: true as const,
      skippedBlockingConfirm: true as const,
    }));
    const onToggleFavorite = vi.fn();
    const onSaveCopy = vi.fn();
    const onDeleteUserTemplate = vi.fn();

    act(() => {
      root?.render(
        <TemplatesBrowser
          userTemplates={[
            {
              id: 'user-tpl-1',
              sceneId: FIRST_PARTY_SCENES[0]!.id,
              title: 'My Custom Opener',
              category: 'Titles',
              isUserSaved: true,
            },
          ]}
          favoriteIds={new Set([FIRST_PARTY_SCENES[0]!.id])}
          onDirectInsert={onDirectInsert}
          onToggleFavorite={onToggleFavorite}
          onSaveCopy={onSaveCopy}
          onDeleteUserTemplate={onDeleteUserTemplate}
        />,
      );
    });

    // Zero nested LibraryRail; horizontal PanelPillStrip present; all canonical FIRST_PARTY_SCENES listed.
    expect(host.querySelector('.library-rail')).toBeNull();
    expect(host.querySelector('.panel-pill-strip')).not.toBeNull();
    const canonicalCount = buildCanonicalTemplateEntries().length;
    const cards = [...host.querySelectorAll<HTMLElement>('.templates-browser-card')];
    expect(cards.length).toBe(canonicalCount + 1);
    expect(
      cards.every(
        (card) =>
          card.querySelector<HTMLElement>('[data-preview-aspect]')?.dataset.previewAspect ===
          '16:9',
      ),
    ).toBe(true);

    // Direct one-click insert invokes immediately with zero blocking confirmation modal.
    const firstPreviewBtn = cards[0]!.querySelector<HTMLButtonElement>(
      '.templates-browser-preview-btn',
    )!;
    act(() => {
      firstPreviewBtn.click();
    });
    expect(onDirectInsert).toHaveBeenCalledTimes(1);
    expect(onDirectInsert.mock.results[0]?.value).toMatchObject({
      skippedBlockingConfirm: true,
      undoRemovesOnlyInsertion: true,
    });

    // Keyboard-reachable Favorite, Save, and user Delete actions work cleanly.
    const userCard = host.querySelector<HTMLElement>('[data-template-id="user-tpl-1"]')!;
    act(() => {
      userCard
        .querySelector<HTMLButtonElement>('[aria-label="Favorite My Custom Opener"]')
        ?.click();
      userCard
        .querySelector<HTMLButtonElement>('[aria-label="Save My Custom Opener copy"]')
        ?.click();
      userCard.querySelector<HTMLButtonElement>('[aria-label="Delete My Custom Opener"]')?.click();
    });
    expect(onToggleFavorite).toHaveBeenCalledWith('user-tpl-1');
    expect(onSaveCopy).toHaveBeenCalledTimes(1);
    expect(onDeleteUserTemplate).toHaveBeenCalledWith('user-tpl-1');
  });
});
