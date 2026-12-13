// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorErrorBoundary } from './error-boundary.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps diagnostics available on request and retries the editor', () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let shouldThrow = true;
  const diagnostic = 'Synthetic error <do not render as markup>';
  function Editor() {
    if (shouldThrow) throw new Error(diagnostic);
    return <p>Editor contents</p>;
  }

  try {
    act(() =>
      root.render(
        <EditorErrorBoundary>
          <Editor />
        </EditorErrorBoundary>,
      ),
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.querySelector('h1')?.textContent).toBe('Editor recovered safely');
    expect(alert?.textContent).not.toContain(diagnostic);
    const details = container.querySelector('details');
    expect(details?.open).toBe(false);
    act(() => details?.querySelector('summary')?.click());
    expect(details?.open).toBe(true);
    expect(details?.querySelector('bdi')?.textContent).toBe(diagnostic);
    expect(details?.querySelector('do')).toBeNull();

    shouldThrow = false;
    act(() => container.querySelector('button')?.click());
    expect(container.textContent).toBe('Editor contents');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    log.mockRestore();
    container.remove();
  }
});
