// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import type { VisualObjectV1 } from '@joy-media/project-schema';
import { EffectsSection } from './InspectorPanel.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it('toggles the Effects section without mounting closed effect controls', async () => {
  const object = {
    id: 'item',
    kind: 'text',
    text: 'Title',
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
    effects: [{ id: 'one', effectId: 'unknown', enabled: true, params: {} }],
  } as VisualObjectV1;
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <EffectsSection
        object={object}
        open={open}
        onToggle={() => setOpen(!open)}
        playheadUs={0}
        onDispatch={() => undefined}
      />
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Harness />));
  const button = host.querySelector<HTMLButtonElement>('.section-accordion-trigger')!;
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(host.querySelector('[data-effect-instance-id]')).toBeNull();
  await act(async () => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(host.querySelector('[data-effect-instance-id="one"]')).not.toBeNull();
  await act(async () => button.click());
  expect(host.querySelector('[data-effect-instance-id]')).toBeNull();
  await act(async () => root.unmount());
  host.remove();
});
