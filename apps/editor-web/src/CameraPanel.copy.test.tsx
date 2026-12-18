// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import type { CompositionV1 } from '@joy-media/project-schema';
import { CameraPanel } from './CameraPanel.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it('keeps actionable camera context while omitting developer coaching', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const composition: CompositionV1 = {
    id: 'main',
    name: 'Main',
    width: 1920,
    height: 1080,
    pixelAspectRatio: { num: 1, den: 1 },
    frameRate: { num: 30, den: 1 },
    durationUs: 1_000_000,
    background: '#000000',
    tracks: [],
  };
  await act(async () =>
    root.render(
      <CameraPanel allObjects={{}} composition={composition} onDispatch={() => undefined} />,
    ),
  );
  expect(host.textContent).toContain('No cameras yet.');
  const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === 'Transform',
  );
  expect(tab).toBeDefined();
  await act(async () => tab!.click());
  expect(host.textContent).toContain('Create or select a camera to edit.');
  expect(host.textContent).toContain('Only the active camera affects the render.');
  expect(host.textContent).not.toContain('ADR-0015');
  expect(host.textContent).not.toContain('positionZ');
  await act(async () => root.unmount());
  host.remove();
});
