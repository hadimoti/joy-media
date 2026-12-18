// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { PanelShell } from './PanelShell.js';
import { focusPanelEntry } from './panel-tab-keyboard.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([false, true])('navigates the section list with tabsInHeader=%s', async (tabsInHeader) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onChange = vi.fn();
  function Fixture() {
    const [active, setActive] = useState('disabled');
    return (
      <PanelShell
        title="Audio"
        tabsInHeader={tabsInHeader}
        tabs={[
          { id: 'disabled', label: 'Disabled', disabled: true },
          { id: 'a', label: 'First' },
          { id: 'b', label: 'Second' },
          { id: 'c', label: 'Third' },
          { id: 'disabled-last', label: 'Disabled last', disabled: true },
        ]}
        activeTab={active}
        onTabChange={(id) => {
          onChange(id);
          setActive(id);
        }}
      >
        <p>Active section: {active}</p>
      </PanelShell>
    );
  }
  try {
    await act(async () => root.render(<Fixture />));
    const list = host.querySelector<HTMLElement>('[role="tablist"]')!;
    const [disabled, first, second, third] =
      list.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    for (const tab of [first!, second!, third!]) {
      vi.spyOn(tab, 'getClientRects').mockReturnValue([
        new DOMRect(0, 0, 20, 20),
      ] as unknown as DOMRectList);
    }
    const key = async (target: HTMLButtonElement, key: string, extra?: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key,
        ...extra,
      });
      await act(async () => target.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(disabled?.tabIndex).toBe(-1);
    expect(first?.tabIndex).toBe(0);
    expect(second?.tabIndex).toBe(-1);
    first!.focus();
    expect(await key(first!, 'End')).toBe(true);
    expect(document.activeElement).toBe(third);
    expect(third!.getAttribute('aria-selected')).toBe('true');
    expect(third!.tabIndex).toBe(0);
    expect(await key(third!, 'End')).toBe(true);
    expect(onChange.mock.calls).toEqual([['c']]);
    expect(await key(third!, 'Home', { shiftKey: true })).toBe(false);
    expect(await key(third!, 'Home', { isComposing: true })).toBe(false);
    expect(await key(third!, 'F6')).toBe(false);
    expect(await key(third!, 'Home')).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(await key(first!, 'ArrowRight')).toBe(true);
    expect(document.activeElement).toBe(second);
    expect(await key(second!, 'Home')).toBe(true);
    list.style.direction = 'rtl';
    expect(await key(first!, 'ArrowRight')).toBe(true);
    expect(document.activeElement).toBe(third);
    expect(onChange.mock.calls).toEqual([['c'], ['a'], ['b'], ['a'], ['c']]);
    for (const activation of ['Enter', ' ']) {
      expect(await key(third!, activation)).toBe(false);
      expect(await key(third!, activation, { repeat: true })).toBe(true);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('focuses an actual control inside the chosen dock content, skipping unavailable controls', () => {
  const container = document.createElement('div');
  container.innerHTML = `
    <button role="tab" aria-selected="true">Outer tab</button>
    <div class="dv-content-container">
      <button style="visibility:hidden">Hidden</button>
      <button disabled>Disabled</button>
      <button tabindex="-1">Skipped</button>
      <button>First action</button>
      <button role="tab" aria-selected="true">Section</button>
    </div>`;
  document.body.appendChild(container);
  try {
    for (const button of container.querySelectorAll('button')) {
      vi.spyOn(button, 'getClientRects').mockReturnValue([
        new DOMRect(0, 0, 20, 20),
      ] as unknown as DOMRectList);
    }
    const content = container.querySelector<HTMLElement>('.dv-content-container')!;
    const actions = content.querySelectorAll<HTMLButtonElement>('button');
    focusPanelEntry(content);
    expect(document.activeElement).toBe(actions[4]);
    actions[4]!.remove();
    focusPanelEntry(content);
    expect(document.activeElement).toBe(actions[3]);
    actions[3]!.remove();
    focusPanelEntry(content);
    expect(document.activeElement).toBe(content);
    expect(content.tabIndex).toBe(-1);
  } finally {
    container.remove();
  }
});

it('supports vertical tablists with ArrowUp/ArrowDown and focuses combobox entry controls (7A-04)', async () => {
  const { navigatePanelTabs } = await import('./panel-tab-keyboard.js');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const clicks: string[] = [];
  try {
    await act(async () =>
      root.render(
        <>
          <div role="tablist" aria-orientation="vertical">
            <button
              type="button"
              role="tab"
              aria-selected="true"
              tabIndex={0}
              onKeyDown={navigatePanelTabs}
            >
              One
            </button>
            <button
              type="button"
              role="tab"
              aria-selected="false"
              tabIndex={-1}
              onKeyDown={navigatePanelTabs}
              onClick={() => clicks.push('two')}
            >
              Two
            </button>
          </div>
          <div className="combo-host">
            <div role="combobox" tabIndex={0}>
              Select
            </div>
          </div>
        </>,
      ),
    );
    const [first, second] = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const combo = container.querySelector<HTMLElement>('[role="combobox"]')!;
    for (const el of [first!, second!, combo]) {
      vi.spyOn(el, 'getClientRects').mockReturnValue([
        new DOMRect(0, 0, 20, 20),
      ] as unknown as DOMRectList);
    }
    first!.focus();
    await act(async () => {
      first!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(second);
    expect(clicks).toEqual(['two']);

    focusPanelEntry(container.querySelector<HTMLElement>('.combo-host')!);
    expect(document.activeElement).toBe(combo);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
