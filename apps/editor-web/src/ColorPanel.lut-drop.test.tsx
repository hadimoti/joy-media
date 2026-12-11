// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { createIdentityColorGrade } from '@joy-media/project-schema';
import { LooksSection } from './ColorPanel.js';

it('captures the owner before either a dropped file or a picker result', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const events: string[] = [];
  const onImport = vi.fn(() => {
    events.push('import');
  });
  try {
    await act(async () =>
      root.render(
        <LooksSection
          draft={createIdentityColorGrade()}
          onChange={() => undefined}
          onCommit={() => undefined}
          animationStateFor={() => 'none'}
          onToggleReference={() => undefined}
          onToggleAnimation={() => undefined}
          canAnimate={false}
          referenceAvailable
          onBeginCubePick={() => {
            events.push('owner');
          }}
          onImportCube={onImport}
        />,
      ),
    );
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Import project LUT"]')!;
    for (const start of ['drop', 'click']) {
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File(['x'], 'x.cube')],
      });
      await act(async () => {
        input.dispatchEvent(new Event(start, { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    expect(events).toEqual(['owner', 'import', 'owner', 'import']);
    expect(onImport).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
