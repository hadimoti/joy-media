// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LibraryRail } from './LibraryRail.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it('tracks rendered orientation on resize without stealing focus', async () => {
  let notify: ResizeObserverCallback = () => undefined;
  class Observer {
    constructor(callback: ResizeObserverCallback) {
      notify = callback;
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', Observer);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    const [selected, setSelected] = useState('one');
    return (
      <div className="library-panel">
        <LibraryRail
          label="Categories"
          panelId="items"
          selectedId={selected}
          onSelect={setSelected}
          items={[
            { id: 'one', label: 'One' },
            { id: 'two', label: 'Two' },
          ]}
        />
        <button id="outside">Outside</button>
      </div>
    );
  }
  await act(async () => root.render(<Harness />));
  const list = host.querySelector<HTMLDivElement>('[role=tablist]')!;
  list.style.flexDirection = 'column';
  await act(async () => notify([], {} as ResizeObserver));
  expect(list.getAttribute('aria-orientation')).toBe('vertical');
  const outside = host.querySelector<HTMLButtonElement>('#outside')!;
  outside.focus();
  list.style.flexDirection = 'row';
  await act(async () => notify([], {} as ResizeObserver));
  expect(list.getAttribute('aria-orientation')).toBe('horizontal');
  expect(document.activeElement).toBe(outside);
  const first = host.querySelector<HTMLButtonElement>('[role=tab]')!;
  first.focus();
  await act(async () =>
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })),
  );
  expect(host.querySelectorAll('[role=tab]')[1]?.getAttribute('aria-selected')).toBe('true');
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
