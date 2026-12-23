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
