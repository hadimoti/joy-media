// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TRANSITION_CATEGORIES, listTransitionShaders } from '@joy-media/transition-shaders';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { TransitionsPanel } from './TransitionsPanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function renderPanel(): string {
  return renderToStaticMarkup(
    <TransitionsPanel
      project={INITIAL_EDITOR_PROJECT}
      timelineProject={buildReferenceSpikeProject()}
      selectedClipIds={[]}
      onAddTransition={() => undefined}
      onRemoveTransition={() => undefined}
      onUpdateTransition={() => undefined}
      showToast={() => undefined}
    />,
  );
}

describe('TransitionsPanel flattened browser & duration UI (2C-01)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('removes PanelShell header and 160px LibraryRail in favor of one-row toolbar + horizontal category pills', () => {
    const markup = renderPanel();
    expect(markup).not.toContain('joy-panel-header');
    expect(markup).not.toContain('library-rail');
    expect(markup).toContain('class="panel-toolbar transitions-toolbar"');
    expect(markup).toContain('aria-label="Search transitions"');
    expect(markup).toContain('aria-label="Default transition duration"');
    expect(markup).toContain('aria-label="Show favorite transitions"');
    expect(markup).toContain('class="panel-pill-strip"');
    expect(markup).toContain('aria-label="Transition categories"');
    for (const category of TRANSITION_CATEGORIES) {
      expect(markup).toContain(`data-transition-category="${category.id}"`);
      expect(markup).toContain(`<h5 class="transition-category-heading">${category.label}</h5>`);
    }
  });

  it('lists every catalogue entry once inside the single-scroll viewport with keyboard-reachable 24-frame scrub', () => {
    const markup = renderPanel();
    const group = markup.indexOf('joy-single-scroll-viewport library-browser-main transition-category-groups');
    expect(group).toBeGreaterThanOrEqual(0);
    for (const entry of listTransitionShaders()) {
      expect(markup.split(`data-library-id="${entry.id}"`).length - 1, entry.id).toBe(1);
      const section = markup.indexOf(
        `<section class="transition-category-section" data-transition-category="${entry.category}"`,
      );
      const card = markup.indexOf(`data-library-id="${entry.id}"`);
      expect(section, entry.id).toBeGreaterThanOrEqual(0);
      expect(card, entry.id).toBeGreaterThan(section);
    }
    expect(markup).toContain('class="transition-strip-scrub"');
  });

  it('applies selected toolbar duration on add and retains the inline SelectedTransitionInspector', () => {
    const timeline = buildReferenceSpikeProject();
    const onAddTransition = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <TransitionsPanel
          project={INITIAL_EDITOR_PROJECT}
          timelineProject={timeline}
          selectedClipIds={['intro', 'product']}
          onAddTransition={onAddTransition}
          onRemoveTransition={() => undefined}
          onUpdateTransition={() => undefined}
          showToast={() => undefined}
        />,
      );
    });

    // Change default duration to 1.0s via AccessibleSelect
    const durationTrigger = container.querySelector<HTMLButtonElement>(
      '[aria-label="Default transition duration"]',
    )!;
    expect(durationTrigger).not.toBeNull();
    act(() => {
      durationTrigger.click();
    });
    const oneSecOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (opt) => opt.textContent === '1.0s',
    )!;
    expect(oneSecOption).toBeDefined();
    act(() => {
      oneSecOption.click();
    });

    // Click Add on Fade card -> dispatches with 1_000_000 us duration
    const fadeCard = container.querySelector<HTMLElement>('[data-library-id="gl:fade"]')!;
    const addBtn = fadeCard.querySelector<HTMLButtonElement>('.library-card-add')!;
    act(() => {
      addBtn.click();
    });
    expect(onAddTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'gl:fade',
        durationUs: 1_000_000,
      }),
    );

    // Keyboard-reachable horizontal scrub updates strip frame
    const scrub = fadeCard.querySelector<HTMLInputElement>('.transition-strip-scrub')!;
    expect(scrub).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(scrub, '12');
      scrub.dispatchEvent(new Event('input', { bubbles: true }));
      scrub.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(fadeCard.querySelector('[data-strip-frame="12"]')).not.toBeNull();
  });
});
