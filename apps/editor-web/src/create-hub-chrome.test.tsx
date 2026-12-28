// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CreateHubChrome } from './create-hub-chrome.js';

const chromeCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'create-hub-chrome.css'),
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

describe('1A-03: Minimal Create hub chrome', () => {
  it('enforces one 32px hub strip, 34px toolbar, optional 28px scope strip, single scroller, and guarded focus-visible', () => {
    expect(chromeCss).toContain('height: 32px;');
    expect(chromeCss).toContain('height: 34px;');
    expect(chromeCss).toContain('height: 28px;');
    expect(chromeCss).toContain(':focus-visible:not([data-joy-pointer-focus])');

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onSelectTool = vi.fn();

    act(() => {
      root?.render(
        <CreateHubChrome
          activeTool="media"
          onSelectTool={onSelectTool}
          toolbarContent={<input aria-label="Search media" />}
        >
          <div data-testid="body">Items</div>
        </CreateHubChrome>,
      );
    });

    // Exactly one hub strip with 5 canonical tabs; no nested PanelShell; scope strip omitted when empty.
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"][data-create-tool]')];
    expect(tabs.map((tab) => tab.dataset.createTool)).toEqual([
      'media',
      'templates',
      'text',
      'voices',
      'generate',
    ]);
    expect(host.querySelectorAll('.joy-panel-header')).toHaveLength(0);
    expect(host.querySelectorAll('.create-hub-scope-strip')).toHaveLength(0);
    expect(host.querySelectorAll('.joy-single-scroll-viewport')).toHaveLength(1);

    // Clicking another tab triggers selection.
    act(() => {
      tabs[3]!.click();
    });
    expect(onSelectTool).toHaveBeenCalledWith('voices');

    // Keyboard reachability: ArrowRight moves roving focus to Templates tab.
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
      () =>
        ({
          length: 1,
          item: () => new DOMRect(0, 0, 60, 26),
          [Symbol.iterator]: function* () {
            yield new DOMRect(0, 0, 60, 26);
          },
        }) as unknown as DOMRectList,
    );
    tabs[0]!.focus();
    act(() => {
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    vi.restoreAllMocks();
  });

  it('renders the optional 28px scope pill strip when pills are provided', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onSelectScope = vi.fn();

    act(() => {
      root?.render(
        <CreateHubChrome
          activeTool="media"
          onSelectTool={vi.fn()}
          scopePills={[
            { id: 'project', label: 'Project', count: 3 },
            { id: 'library', label: 'Library', count: 12 },
          ]}
          activeScopePillId="project"
          onSelectScopePill={onSelectScope}
        >
          <div>Grid</div>
        </CreateHubChrome>,
      );
    });

    const scopeStrip = host.querySelector('.create-hub-scope-strip');
    expect(scopeStrip).not.toBeNull();
    const pills = [...scopeStrip!.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(pills).toHaveLength(2);
    act(() => {
      pills[1]!.click();
    });
    expect(onSelectScope).toHaveBeenCalledWith('library');
  });
});
