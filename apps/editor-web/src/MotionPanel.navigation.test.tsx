// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { MotionPanel } from './MotionPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Animate without a selection', () => {
  it('keeps section navigation available while target actions are disabled', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const dispatch = vi.fn();
    const button = (label: string) => {
      const element = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      if (!element) throw new Error('Missing button ' + label);
      return element;
    };
    const visit = async (label: string) => {
      const tab = button(label);
      expect(tab.disabled).toBe(false);
      await act(async () => tab.click());
      expect(button(label).getAttribute('aria-selected')).toBe('true');
    };
    try {
      await act(async () =>
        root.render(
          <MotionPanel
            object={undefined}
            allObjects={{}}
            compositionDurationUs={1_000_000}
            playheadUs={0}
            onSeek={() => undefined}
            onDispatch={dispatch}
            onAddHtmlSceneToSelection={() => undefined}
          />,
        ),
      );
      await visit('Presets');
      expect(button('Apply motion preset').disabled).toBe(true);
      await act(async () => button('Apply motion preset').click());
      await visit('Spatial');
      expect(button('Save spatial path').disabled).toBe(true);
      await act(async () => button('Save spatial path').click());
      await visit('Scenes');
      await visit('Library');
      await visit('Presets');
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
