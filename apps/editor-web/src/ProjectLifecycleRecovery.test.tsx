// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectLifecycleRecovery } from './ProjectLifecycleRecovery.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it('announces the recovery state and returns to the library on request', () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const onBackToLibrary = vi.fn();
  act(() => root.render(<ProjectLifecycleRecovery onBackToLibrary={onBackToLibrary} />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not be verified');
  const button = container.querySelector('button');
  expect(button?.textContent).toBe('Back to Library');
  act(() => button?.click());
  expect(onBackToLibrary).toHaveBeenCalledOnce();
  act(() => root.unmount());
  container.remove();
});
