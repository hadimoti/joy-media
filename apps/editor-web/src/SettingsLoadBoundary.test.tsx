// @vitest-environment jsdom
import { act, lazy, Suspense, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { SettingsLoadBoundary } from './SettingsLoadBoundary.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('settings load failure', () => {
  it.each([undefined, 'Asset Library settings'])(
    'keeps the editor draft mounted and lets the user close the local error (%s)',
    async (label) => {
      let rejectLoad!: (error: Error) => void;
      const loading = new Promise<{ default: () => null }>((_resolve, reject) => {
        rejectLoad = reject;
      });
      const failedDialog = lazy(() => loading);
      function Host() {
        const [open, setOpen] = useState(true);
        const Dialog = failedDialog;
        return (
          <>
            <input aria-label="Editor draft" defaultValue="unsaved draft" />
            {open && (
              <SettingsLoadBoundary
                {...(label === undefined ? {} : { label })}
                onClose={() => setOpen(false)}
              >
                <Suspense fallback={<span>Loading</span>}>
                  <Dialog />
                </Suspense>
              </SettingsLoadBoundary>
            )}
          </>
        );
      }
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await act(async () => {
          root.render(<Host />);
        });
        const draft = container.querySelector<HTMLInputElement>('input')!;
        draft.value = 'current unsaved draft';
        await act(async () => {
          rejectLoad(new Error('chunk unavailable'));
          await Promise.resolve();
        });
        const expected = label ?? 'Joy Code settings';
        expect(container.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(
          expected,
        );
        expect(
          container.querySelector('.app-dialog .app-dialog-message[role="alert"]'),
        ).not.toBeNull();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
          expected + ' could not be loaded',
        );
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('Save your work');
        expect(container.querySelector<HTMLInputElement>('input')).toBe(draft);
        const close = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent === 'Close',
        );
        expect(close).toBeDefined();
        await act(async () => {
          close!.click();
        });
        expect(container.querySelector('[role="dialog"]')).toBeNull();
        expect(container.querySelector<HTMLInputElement>('input')?.value).toBe(
          'current unsaved draft',
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
        consoleError.mockRestore();
      }
    },
  );
});
