// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { PERSONAL_LIBRARY_CATEGORIES } from '@joy-media/plugin-sdk/browser';
import { PluginsPanel } from './PluginsPanel.js';
import { createEditorPluginHost, type EditorPluginHost } from './plugin-host.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root !== undefined) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function createStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

function Harness({
  pluginHost,
  initialTab,
  onExposeRerender,
}: {
  readonly pluginHost: EditorPluginHost;
  readonly initialTab?: 'plugins' | 'library';
  readonly onExposeRerender: (fn: () => void) => void;
}) {
  const [, setTick] = useState(0);
  const bump = () => setTick((n) => n + 1);
  onExposeRerender(bump);
  return (
    <PluginsPanel
      pluginHost={pluginHost}
      onChange={bump}
      {...(initialTab === undefined ? {} : { initialTab })}
    />
  );
}

async function mountPanel(initialTab?: 'plugins' | 'library') {
  const storage = createStorage();
  const pluginHost = createEditorPluginHost(storage);
  let trigger: () => void = () => undefined;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <Harness
        pluginHost={pluginHost}
        {...(initialTab === undefined ? {} : { initialTab })}
        onExposeRerender={(fn) => {
          trigger = fn;
        }}
      />,
    );
  });
  const rerender = async () => {
    await act(async () => {
      trigger();
    });
  };
  return { container, pluginHost, rerender };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('EXT-01 PluginsPanel UI & offline personal library', () => {
  it('supports LTR shell, safe mode toggle, plugin install/dependency error, capability revocation, and accessible fallback (OF-113, OF-114)', async () => {
    const { container: panel, pluginHost, rerender } = await mountPanel('plugins');

    // Outer shell stays LTR with zero JOY cloud login wording.
    const canvas = panel.querySelector<HTMLElement>('.plugins-panel-canvas');
    expect(canvas?.getAttribute('dir')).toBe('ltr');
    expect(panel.textContent).not.toMatch(/sign in to joy|joy community/i);

    // Toggle safe mode off.
    await act(async () => {
      panel.querySelector<HTMLButtonElement>('button[aria-label="Disable safe mode"]')?.click();
    });
    expect(pluginHost.isSafeMode()).toBe(false);

    // Open local plugin installer and submit manifest with missing dependency -> visible alert explanation.
    await act(async () => {
      const btn = Array.from(panel.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Install local plugin'),
      );
      btn?.click();
    });
    const textarea = panel.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Plugin manifest JSON"]',
    )!;
    await act(async () => {
      setInputValue(
        textarea,
        JSON.stringify({
          manifestVersion: 1,
          id: 'example.missing-dep-wb',
          name: 'Blocked Workbench',
          version: '1.0.0',
          publisher: 'Local',
          joyApi: '>=1.0.0 <2.0.0',
          joyEngineRange: '>=1.1.4 <2.0.0',
          dependencies: [{ id: 'example.absent', versionRange: '>=1.0.0' }],
          entrypoints: { ui: 'ui/wb.js' },
          contributes: { workbenches: ['blocked.wb'] },
          permissions: ['ui.workbench'],
        }),
      );
    });
    await act(async () => {
      Array.from(panel.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('Install manifest'))
        ?.click();
    });
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain('safely disabled');

    // Install valid workbench + custom element plugin, enable, then revoke capability -> accessible fallback renders.
    await act(async () => {
      setInputValue(
        textarea,
        JSON.stringify({
          manifestVersion: 1,
          id: 'example.grade-ui',
          name: 'Grade Workbench',
          version: '1.0.0',
          publisher: 'Local',
          joyApi: '>=1.0.0 <2.0.0',
          joyEngineRange: '>=1.1.4 <2.0.0',
          entrypoints: { ui: 'ui/grade.js' },
          contributes: {
            workbenches: ['grade.wb'],
            customElements: ['joy-grade-wheel'],
          },
          permissions: ['ui.workbench', 'ui.element'],
        }),
      );
    });
    await act(async () => {
      Array.from(panel.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('Install manifest'))
        ?.click();
    });
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Enable Grade Workbench"]')
        ?.click();
    });
    expect(panel.textContent).toContain('Workbench active: grade.wb');
    expect(panel.textContent).toContain('Custom element mounted: <joy-grade-wheel>');

    // Expand grants and revoke ui.workbench -> accessible fallback appears immediately.
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Capabilities for Grade Workbench"]')
        ?.click();
    });
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Revoke ui.workbench for Grade Workbench"]',
        )
        ?.click();
    });
    expect(panel.querySelector('.plugins-fallback-card')?.textContent).toContain('revoked');

    // Simulate crash on element -> safe-disabled & Recover button restores clean state.
    pluginHost.registerCustomElementHandler('example.grade-ui', 'joy-grade-wheel', () => {
      throw new Error('render crash');
    });
    await rerender();
    expect(panel.querySelector('.plugins-fallback-card.is-alert')?.textContent).toContain(
      'render crash',
    );
    expect(panel.querySelector('button[aria-label="Recover Grade Workbench"]')).not.toBeNull();
  });

  it('supports 8-category EN/FA ZWNJ search, preview, install/uninstall with attribution, and double curated remix (OF-117, OF-118)', async () => {
    const { container: panel, pluginHost } = await mountPanel('library');

    // All 8 category filter chips render.
    for (const cat of PERSONAL_LIBRARY_CATEGORIES) {
      expect(panel.querySelector(`[data-library-category="${cat}"]`)).not.toBeNull();
    }

    // Search with Persian ZWNJ query -> matches Persian teaser item.
    const search = panel.querySelector<HTMLInputElement>(
      'input[aria-label="Search Personal Library"]',
    )!;
    expect(search.getAttribute('dir')).toBe('auto');
    await act(async () => {
      setInputValue(search, 'تیزر\u200Cمعرفی');
    });
    expect(
      panel.querySelector('[data-library-item-id="local.template.persian-teaser"]'),
    ).not.toBeNull();

    // Preview & Install & Uninstall preserving attribution.
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Preview Vertical Promo Teaser"]')
        ?.click();
    });
    expect(panel.querySelector('[aria-label="Asset preview"]')?.textContent).toContain(
      'Niloofar Parsa',
    );
    expect(panel.querySelector('[aria-label="Asset preview"]')?.textContent).toContain('CC-BY-4.0');

    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Install Vertical Promo Teaser"]')
        ?.click();
    });
    expect(pluginHost.listLibraryItems({ installedOnly: true })).toHaveLength(1);

    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Uninstall Vertical Promo Teaser"]')
        ?.click();
    });
    expect(pluginHost.listLibraryItems({ installedOnly: true })).toHaveLength(0);
    expect(panel.textContent).toContain('Niloofar Parsa · CC-BY-4.0');

    // Double remix creates two distinct project IDs and edits one without touching original.
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Remix Bilingual Product Storyboard"]')
        ?.click();
    });
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Remix Bilingual Product Storyboard"]')
        ?.click();
    });

    const remixes = pluginHost.listRemixedProjects();
    expect(remixes).toHaveLength(2);
    expect(remixes[0]!.projectId).not.toBe(remixes[1]!.projectId);

    const editInput = panel.querySelector<HTMLInputElement>(
      `input[aria-label="Title for remix ${remixes[0]!.projectId}"]`,
    )!;
    await act(async () => {
      setInputValue(editInput, 'عنوان\u200Cجدید');
    });
    await act(async () => {
      panel
        .querySelector<HTMLButtonElement>(
          `button[aria-label="Save remix ${remixes[0]!.projectId}"]`,
        )
        ?.click();
    });

    const updated = pluginHost.listRemixedProjects();
    expect(updated[0]!.title).toBe('عنوان\u200Cجدید');
    expect(updated[1]!.title).toBe('Bilingual Product Storyboard (Remix)');
    expect(pluginHost.verifyCuratedExampleSha256('curated.example.bilingual-reel')).toBe(true);
  });
});
