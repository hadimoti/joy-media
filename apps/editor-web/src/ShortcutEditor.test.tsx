// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { ShortcutEditor } from './ShortcutEditor.js';
import type { ShortcutOverrides } from './custom-shortcuts.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('captures a binding, reports a conflict, and resets it using the dialog controls', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Fixture() {
    const [overrides, setOverrides] = useState<ShortcutOverrides>({});
    return <ShortcutEditor overrides={overrides} onChange={setOverrides} />;
  }
  await act(async () => root.render(<Fixture />));
  const change = host.querySelector<HTMLButtonElement>(
    '[aria-label="Change Split clip shortcut"]',
  )!;
  const press = async (key: string, ctrlKey = false) =>
    act(async () => {
      change.dispatchEvent(
        new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }),
      );
    });
  await act(async () => change.click());
  await press('z', true);
  expect(host.querySelector('[role="status"]')?.textContent).toContain('Undo');
  await press('q');
  expect(change.textContent).toBe('Q');
  const reset = host.querySelector<HTMLButtonElement>('[aria-label="Reset Split clip shortcut"]')!;
  await act(async () => reset.click());
  expect(change.textContent).toBe('S');
  expect(host.textContent).not.toContain('Choose Change');
  await act(async () => root.unmount());
  host.remove();
});

it('cancels active shortcut recording on Escape while letting idle Escape bubble to close the Keyboard Shortcuts modal (BUG-P11-JC-20)', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let modalOpen = true;
  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    modalOpen = false;
  };
  window.addEventListener('keydown', onWindowKeyDown);
  try {
    function Fixture() {
      const [overrides, setOverrides] = useState<ShortcutOverrides>({});
      return <ShortcutEditor overrides={overrides} onChange={setOverrides} />;
    }
    await act(async () => root.render(<Fixture />));
    const change = host.querySelector<HTMLButtonElement>(
      '[aria-label="Change Split clip shortcut"]',
    )!;

    // 1. While recording a shortcut, Escape cancels recording and keeps the modal open.
    await act(async () => change.click());
    expect(change.textContent).toBe('Press keys…');
    await act(async () => {
      change.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(modalOpen).toBe(true);
    expect(change.textContent).toBe('S');

    // 2. When idle, Escape is NOT swallowed and closes the modal cleanly.
    await act(async () => {
      change.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(modalOpen).toBe(false);
  } finally {
    window.removeEventListener('keydown', onWindowKeyDown);
    await act(async () => root.unmount());
    host.remove();
  }
});
