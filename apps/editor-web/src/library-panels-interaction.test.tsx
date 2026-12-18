// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { AppDialogHost } from './AppDialogs.js';
import { SKIP_TEMPLATE_APPLY_CONFIRM_KEY, TemplatesPanel } from './TemplatesPanel.js';
import { EDITOR_UI_PREFERENCES_KEY } from './ui-preferences.js';
import { TransitionsPanel } from './TransitionsPanel.js';
import { TRANSITION_FAVORITES_KEY } from './transition-panel-state.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const storageMap = new Map<string, string>();
const storage = {
  getItem: (key: string) => storageMap.get(key) ?? null,
  setItem: (key: string, value: string) => storageMap.set(key, value),
  removeItem: (key: string) => storageMap.delete(key),
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  storageMap.clear();
});

async function mount(node: React.ReactNode): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
    await Promise.resolve();
  });
  return container;
}

async function setSearch(panel: HTMLDivElement, text: string): Promise<void> {
  await act(async () => {
    panel.querySelector<HTMLButtonElement>('button[aria-label^="Search "]')?.click();
  });
  const input = panel.querySelector<HTMLInputElement>('input[type="search"]');
  if (input === null) throw new Error('the panel has no search box');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function renderTransitions() {
  return (
    <TransitionsPanel
      project={INITIAL_EDITOR_PROJECT}
      timelineProject={buildReferenceSpikeProject()}
      selectedClipIds={[]}
      onAddTransition={() => undefined}
      onRemoveTransition={() => undefined}
      onUpdateTransition={() => undefined}
      showToast={() => undefined}
      storage={storage}
    />
  );
}

function renderTemplates() {
  return (
    <TemplatesPanel
      onApplyTemplate={() => undefined}
      showToast={() => undefined}
      storage={storage}
    />
  );
}

describe('Transitions and Templates library interactions', () => {
  it('searches transition cards by id and narrows the results', async () => {
    const panel = await mount(renderTransitions());
    await setSearch(panel, 'gl:fadegrayscale');

    expect(panel.querySelector('[data-library-id="gl:fadegrayscale"]')).not.toBeNull();
    expect(panel.querySelectorAll('.transition-card')).toHaveLength(1);
  });

  it('applies a transition on whole-card click with no + add overlay button', async () => {
    const panel = await mount(renderTransitions());
    const fadeCard = panel.querySelector<HTMLElement>('[data-library-id="gl:fade"]');
    expect(fadeCard).not.toBeNull();
    expect(fadeCard?.querySelector('.library-card-add')).toBeNull();
    await act(async () => {
      fadeCard?.click();
    });
    expect(panel.querySelector('[data-library-category="basic-fades"]')).not.toBeNull();
  });

  it("asks before a template is added, and the don't-ask tick skips the question after that", async () => {
    const applied: string[] = [];
    const panel = await mount(
      <>
        <TemplatesPanel
          onApplyTemplate={(seeded) => applied.push(seeded.template.id)}
          showToast={() => undefined}
          storage={storage}
        />
        <AppDialogHost />
      </>,
    );
    const templateCard = () => panel.querySelector<HTMLElement>('[data-library-id="joy.title"]');
    const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');

    // No +, favorite, or save buttons sit on template cards; clicking the card adds it.
    expect(panel.querySelector('[data-library-id="joy.title"] .library-card-add')).toBeNull();
    expect(panel.querySelector('[data-library-id="joy.title"] .library-card-favorite')).toBeNull();
    expect(panel.querySelector('[data-library-id="joy.title"] .template-card-save')).toBeNull();

    // The first click asks; Cancel adds nothing.
    await act(async () => templateCard()?.click());
    expect(dialog()).not.toBeNull();
    await act(async () => {
      Array.from(dialog()?.querySelectorAll('button') ?? [])
        .find((button) => button.textContent === 'Cancel')
        ?.click();
    });
    expect(applied).toHaveLength(0);

    // Click with the tick box ticked: the template is added and the choice is stored.
    await act(async () => templateCard()?.click());
    await act(async () =>
      dialog()?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click(),
    );
    await act(async () => {
      Array.from(dialog()?.querySelectorAll('button') ?? [])
        .find((button) => button.textContent === 'Add')
        ?.click();
    });
    expect(applied).toHaveLength(1);
    expect(storageMap.get(EDITOR_UI_PREFERENCES_KEY)).toContain(SKIP_TEMPLATE_APPLY_CONFIRM_KEY);

    // From now on clicking the card adds the template at once, with no question.
    await act(async () => templateCard()?.click());
    expect(dialog()).toBeNull();
    expect(applied).toHaveLength(2);
  });

  it('filters templates by category from the icon-only rail with no search or favorites chrome', async () => {
    const panel = await mount(renderTemplates());
    expect(panel.querySelector('button[aria-label^="Search "]')).toBeNull();
    expect(panel.querySelector('[data-library-category="favorites"]')).toBeNull();

    await act(async () => {
      panel.querySelector<HTMLButtonElement>('[data-library-category="Titles"]')?.click();
    });

    expect(panel.querySelector('[data-library-id="joy.title"]')).not.toBeNull();
    expect(panel.querySelector('[data-library-id="joy.neon-sign"]')).toBeNull();
  });
});
