// @vitest-environment jsdom
// @vitest-environment-options {"url":"joy-media-app://renderer/"}
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DesktopProjectOpenGate } from './desktop-project-open.js';
import type { ProjectHeadLifecycle } from './project-head-lifecycle.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';

const mocks = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock('./saved-project-fonts.js', () => ({
  startDesktopSavedProjectFonts: mocks.start,
  supportsDesktopSavedProjectFonts: () => true,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('binds saved fonts to the mounted native project and disposes them on unmount', async () => {
  await import('./native-editor-draft-adoption.js');
  mocks.start.mockReturnValue(mocks.stop);
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: ['desktop.media.project.folder.font-read', 'desktop.media.project.head.get'],
      invoke: vi.fn(),
    },
  });
  const entry = {
    id: 'project',
    title: 'Project',
    createdAt: '',
    updatedAt: '',
    timelineProjectId: 'timeline',
    visualProjectId: 'visual',
  };
  const lifecycle = {
    open: async () => ({ kind: 'bound', revision: 'rev', localState: 'matched' }),
    cancel: vi.fn(),
    hasExternalRevision: async () => false,
  } as unknown as ProjectHeadLifecycle;
  const writer = { assertActive: () => undefined } as unknown as ProjectWriterHandle;
  const storage = { getItem: () => null } as unknown as ProjectWriterStorage;
  const root = createRoot(document.createElement('div'));
  await act(async () =>
    root.render(
      createElement(DesktopProjectOpenGate, {
        entry,
        storage,
        writer,
        createLifecycle: async () => lifecycle,
        onBack: () => undefined,
        children: () => null,
      }),
    ),
  );
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(mocks.start).toHaveBeenCalledWith(window.joyDesktop, 'project', 'rev');
  });
  act(() => root.unmount());
  expect(mocks.stop).toHaveBeenCalledOnce();
});
