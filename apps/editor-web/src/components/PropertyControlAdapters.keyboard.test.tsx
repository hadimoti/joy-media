// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { NumericPropertyControl } from './PropertyControlAdapters.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('numeric property keyboard editing', () => {
  it('lets the enclosing sheet handle Escape when the native draft is clean', () => {
    const adapter = { begin: vi.fn(), preview: vi.fn(), commit: vi.fn(), cancel: vi.fn() };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <NumericPropertyControl
            id="value"
            value={0}
            ariaLabel="Value"
            adapter={adapter}
            preserveNativeDraft
          />,
        ),
      );
      const input = container.querySelector('input')!;
      input.focus();
      const escape = () => {
        const event = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        act(() => input.dispatchEvent(event));
        return event.defaultPrevented;
      };
      expect(escape()).toBe(false);
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(escape()).toBe(true);
      expect(input.value).toBe('0');
      expect(adapter.commit).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('commits a valid value once on Enter', () => {
    const adapter = { begin: vi.fn(), preview: vi.fn(), commit: vi.fn(), cancel: vi.fn() };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() =>
      root.render(
        <NumericPropertyControl
          id="value"
          value={1}
          ariaLabel="Value"
          adapter={adapter}
          min={0}
          max={10}
          step={0.5}
          scrub
        />,
      ),
    );
    const input = container.querySelector('input')!;
    input.focus();
    input.value = '1.5';
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(adapter.commit).toHaveBeenCalledOnce();
    expect(adapter.cancel).not.toHaveBeenCalled();
    act(() => root.unmount());
    container.remove();
  });

  it.each(['11', '0.3', ''])('cancels invalid draft %s on Enter', (draft) => {
    const adapter = { begin: vi.fn(), preview: vi.fn(), commit: vi.fn(), cancel: vi.fn() };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() =>
      root.render(
        <NumericPropertyControl
          id="value"
          value={1}
          ariaLabel="Value"
          adapter={adapter}
          min={0}
          max={10}
          step={0.5}
          scrub
        />,
      ),
    );
    const input = container.querySelector('input')!;
    input.focus();
    input.value = draft;
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(adapter.commit).not.toHaveBeenCalled();
    expect(adapter.cancel).toHaveBeenCalledOnce();
    act(() => root.unmount());
    container.remove();
  });
});
