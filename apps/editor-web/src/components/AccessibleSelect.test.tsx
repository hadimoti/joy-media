// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PopupProvider, usePopup } from '../popup-manager.js';
import { POPUP_IDS } from '../popup-ids.js';
import { AccessibleSelect, type AccessibleSelectOption } from './AccessibleSelect.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CODEC_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'h264', label: 'H.264 MP4' },
  { value: 'hevc', label: 'HEVC MP4', disabled: true },
  { value: 'vp9', label: 'VP9 MP4' },
  { value: 'prores', label: 'ProRes 422' },
  { value: 'prores-hq', label: 'ProRes 422 HQ' },
];

let container: HTMLDivElement | undefined;
let root: Root | undefined;

async function render(element: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  container = undefined;
  root = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function ControlledSelect({
  initial = 'h264',
  disabled = false,
  onSelect,
}: {
  readonly initial?: string;
  readonly disabled?: boolean;
  readonly onSelect?: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <AccessibleSelect
      ariaLabel="Video codec"
      value={value}
      options={CODEC_OPTIONS}
      disabled={disabled}
      onChange={(next) => {
        setValue(next);
        onSelect?.(next);
      }}
    />
  );
}

async function pressKey(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('AccessibleSelect (7A-05 select-only combobox)', () => {
  it('toggles once per pointer click, semantic click, Enter or Space', async () => {
    await render(
      <PopupProvider>
        <ControlledSelect />
      </PopupProvider>,
    );
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    // Pointer click opens once.
    await act(async () => {
      trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      trigger.focus();
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelectorAll('[role="listbox"]')).toHaveLength(1);

    // Second semantic click closes once and returns focus.
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Space opens once (preventDefault avoids a second synthetic click).
    const space = await pressKey(trigger, ' ');
    expect(space.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Escape closes without changing value and restores focus.
    const escape = await pressKey(trigger, 'Escape');
    expect(escape.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    // Enter opens once.
    const enter = await pressKey(trigger, 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('skips disabled options on keyboard navigation and refuses disabled selection', async () => {
    const onSelect = vi.fn();
    await render(
      <PopupProvider>
        <ControlledSelect onSelect={onSelect} />
      </PopupProvider>,
    );
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    trigger.focus();

    // ArrowDown from h264 skips disabled hevc and highlights vp9.
    await pressKey(trigger, 'ArrowDown');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const activeId = trigger.getAttribute('aria-activedescendant');
    expect(document.getElementById(activeId!)?.textContent).toContain('VP9 MP4');

    // Clicking disabled option leaves listbox open and does not change selection.
    const disabledOption = Array.from(document.querySelectorAll('[role="option"]')).find(
      (opt) => opt.getAttribute('aria-disabled') === 'true',
    ) as HTMLElement;
    await act(async () => disabledOption.click());
    expect(onSelect).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Enter commits vp9 and returns focus to combobox trigger.
    await pressKey(trigger, 'Enter');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('vp9');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.dataset.value).toBe('vp9');
    expect(document.activeElement).toBe(trigger);

    // PageUp from vp9 skips adjacent disabled hevc to reach h264; PageDown skips hevc to reach prores-hq.
    await pressKey(trigger, 'Enter');
    await pressKey(trigger, 'PageUp');
    expect(
      document.getElementById(trigger.getAttribute('aria-activedescendant')!)?.textContent,
    ).toContain('H.264 MP4');
    await pressKey(trigger, 'PageDown');
    expect(
      document.getElementById(trigger.getAttribute('aria-activedescendant')!)?.textContent,
    ).toContain('ProRes 422 HQ');
  });

  it('preserves typeahead both closed and open, including multi-char and repeated-letter cycling', async () => {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    await render(
      <PopupProvider>
        <ControlledSelect onSelect={onSelect} />
      </PopupProvider>,
    );
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    trigger.focus();

    // Closed typeahead selects matching enabled option immediately.
    await pressKey(trigger, 'v');
    expect(onSelect).toHaveBeenLastCalledWith('vp9');
    expect(trigger.dataset.value).toBe('vp9');

    // Buffer expires after timeout.
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    // Repeated letter 'p' cycles ProRes 422 -> ProRes 422 HQ while open.
    await pressKey(trigger, 'Enter');
    await pressKey(trigger, 'p');
    expect(
      document.getElementById(trigger.getAttribute('aria-activedescendant')!)?.textContent,
    ).toContain('ProRes 422');
    await pressKey(trigger, 'p');
    expect(
      document.getElementById(trigger.getAttribute('aria-activedescendant')!)?.textContent,
    ).toContain('ProRes 422 HQ');

    // Escape discards highlighted option without calling onChange.
    await pressKey(trigger, 'Escape');
    expect(trigger.dataset.value).toBe('vp9');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
  });

  it('refuses interaction when disabled', async () => {
    const onSelect = vi.fn();
    await render(
      <PopupProvider>
        <ControlledSelect disabled onSelect={onSelect} />
      </PopupProvider>,
    );
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(trigger.disabled).toBe(true);
    await act(async () => trigger.click());
    await pressKey(trigger, 'ArrowDown');
    await pressKey(trigger, 'v');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('dismisses only the nested select listbox on Escape or outside click while keeping the parent popup open', async () => {
    function PopupWithSelect() {
      const popup = usePopup(POPUP_IDS.canvasFormat);
      return (
        <div ref={popup.rootRef}>
          <button
            type="button"
            data-testid="outer-trigger"
            onClick={(event) => popup.toggle(event.currentTarget)}
          >
            Format
          </button>
          {popup.open && (
            <div role="dialog" data-testid="outer-popover">
              <ControlledSelect />
            </div>
          )}
        </div>
      );
    }

    await render(
      <PopupProvider>
        <PopupWithSelect />
        <p data-testid="outside">Outside</p>
      </PopupProvider>,
    );

    const outerTrigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="outer-trigger"]',
    )!;
    await act(async () => outerTrigger.click());
    expect(document.querySelector('[data-testid="outer-popover"]')).not.toBeNull();

    const combobox = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    await act(async () => {
      combobox.focus();
      combobox.click();
    });
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();

    // Pointer down inside the portaled listbox keeps both the listbox and outer popup open.
    const option = document.querySelectorAll<HTMLElement>('[role="option"]')[2]!;
    await act(async () => {
      option.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="outer-popover"]')).not.toBeNull();

    // First Escape closes ONLY the select listbox and returns focus to the combobox.
    await pressKey(document.body, 'Escape');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.querySelector('[data-testid="outer-popover"]')).not.toBeNull();
    expect(document.activeElement).toBe(combobox);

    // Reopen select, click outside on plain background: closes ONLY the select listbox, parent stays open.
    await act(async () => combobox.click());
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    await act(async () => {
      document
        .querySelector('[data-testid="outside"]')!
        .dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.querySelector('[data-testid="outer-popover"]')).not.toBeNull();
    expect(document.activeElement).toBe(combobox);

    // Second Escape now closes the parent popup and restores focus to outerTrigger.
    await pressKey(document.body, 'Escape');
    expect(document.querySelector('[data-testid="outer-popover"]')).toBeNull();
    expect(document.activeElement).toBe(outerTrigger);
  });

  it('leaves zero stale window or document listeners across repeated open/close and unmount cycles', async () => {
    const winAdd = vi.spyOn(window, 'addEventListener');
    const winRemove = vi.spyOn(window, 'removeEventListener');
    const docAdd = vi.spyOn(document, 'addEventListener');
    const docRemove = vi.spyOn(document, 'removeEventListener');

    await render(<ControlledSelect />);
    const trigger = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;

    for (let cycle = 0; cycle < 5; cycle += 1) {
      await act(async () => trigger.click());
      expect(document.querySelector('[role="listbox"]')).not.toBeNull();
      await pressKey(trigger, 'Escape');
      expect(document.querySelector('[role="listbox"]')).toBeNull();
    }

    await act(async () => root?.unmount());
    root = undefined;

    expect(winAdd.mock.calls.length).toBe(winRemove.mock.calls.length);
    expect(docAdd.mock.calls.length).toBe(docRemove.mock.calls.length);
  });
});
