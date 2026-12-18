// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PanelPillStrip, PanelToolbar, SingleScrollShell } from './PanelToolbar.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
  vi.restoreAllMocks();
});

describe('shared toolbar, pill strip, and single-scroller shell (7A-08)', () => {
  it('renders a single-row toolbar, keyboard-operable pill strip, and single-scroller host/viewport', async () => {
    const selected: string[] = [];
    function Fixture() {
      const [active, setActive] = useState('all');
      return (
        <SingleScrollShell
          viewportId="test-results"
          header={
            <>
              <PanelToolbar
                leadingActions={
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Upload"
                    title="Upload"
                  />
                }
                actions={
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Favorites"
                    title="Favorites"
                  />
                }
              >
                <div className="joy-panel-search">
                  <input type="search" aria-label="Search items" />
                </div>
              </PanelToolbar>
              <PanelPillStrip
                ariaLabel="Categories"
                activeId={active}
                onSelect={(id) => {
                  selected.push(id);
                  setActive(id);
                }}
                items={[
                  { id: 'all', label: 'All', count: 12 },
                  { id: 'titles', label: 'Titles', count: 5 },
                  { id: 'locked', label: 'Locked', disabled: true },
                  { id: 'social', label: 'Social', count: 7 },
                ]}
              />
            </>
          }
        >
          <p>Scrollable content</p>
        </SingleScrollShell>
      );
    }

    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(<Fixture />));

    expect(host.querySelector('.panel-toolbar')).not.toBeNull();
    expect(host.querySelector('.joy-single-scroll-host')).not.toBeNull();
    expect(host.querySelector('#test-results.joy-single-scroll-viewport')).not.toBeNull();

    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    for (const tab of tabs) {
      vi.spyOn(tab, 'getClientRects').mockReturnValue([
        new DOMRect(0, 0, 48, 24),
      ] as unknown as DOMRectList);
    }
    expect(tabs[0]!.tabIndex).toBe(0);
    expect(tabs[1]!.tabIndex).toBe(-1);

    // ArrowRight moves to Titles; clicking already-active tab causes zero duplicate call.
    tabs[0]!.focus();
    await act(async () => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    await act(async () => tabs[1]!.click());
    expect(selected).toEqual(['titles']);

    // ArrowRight skips disabled pill and lands on Social.
    await act(async () => {
      tabs[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[3]);
    expect(selected).toEqual(['titles', 'social']);
  });

  it('enforces 34px toolbar, 28px pills, single-scroller gutters, and zero viewport max-height caps in app.css', () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'app.css'),
      'utf8',
    );
    expect(css).toMatch(/\.panel-toolbar\s*\{[^}]*flex:\s*0\s+0\s+34px/s);
    expect(css).toMatch(/\.panel-pill-strip\s*\{[^}]*flex:\s*0\s+0\s+28px/s);
    expect(css).toMatch(
      /\.joy-single-scroll-host\s*\{[^}]*overflow:\s*hidden;[^}]*scrollbar-gutter:\s*auto/s,
    );
    expect(css).toMatch(
      /\.joy-single-scroll-viewport\s*\{[^}]*overflow-y:\s*auto;[^}]*scrollbar-gutter:\s*stable/s,
    );
    expect(css).not.toContain('max-height: min(48vh, 28rem)');
  });
});
