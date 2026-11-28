// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { seedsForCatalogEntry } from './project-factory.js';
import { EditorSession } from './editor-session.js';
import { planSeedSceneClip } from './seed-scene-clip.js';
import { TextPanel } from './TextPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it('offers content editing for the materialized sample title', async () => {
  const seeds = seedsForCatalogEntry({
    id: 'local-editor-project',
    title: 'Local',
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    timelineProjectId: REFERENCE_PROJECT.id,
    visualProjectId: 'local-editor-project',
  });
  const storage = { getItem: () => null, setItem: () => {} };
  const session = new EditorSession(storage, seeds.timeline, seeds.visual);
  const plan = planSeedSceneClip(session.visualProject, session.timelineProject, 'intro')!;
  session.dispatchCompound(plan.label, { document: plan.document, timeline: plan.timeline });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <TextPanel
          project={session.visualProject}
          session={session}
          selectedIds={[plan.clipId]}
          playheadUs={0}
          onSelectClip={() => {}}
          onProjectChange={() => {}}
          onProjectRevision={() => {}}
        />,
      ),
    );
    const edit = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    );
    expect(edit).toBeDefined();
    expect(edit?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('persists edited scene words per instance, with Undo and a fresh session reopen', async () => {
  const seeds = seedsForCatalogEntry({
    id: 'local-editor-project',
    title: 'Local',
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    timelineProjectId: REFERENCE_PROJECT.id,
    visualProjectId: 'local-editor-project',
  });
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
  const session = new EditorSession(storage, seeds.timeline, seeds.visual);
  const plan = planSeedSceneClip(session.visualProject, session.timelineProject, 'intro')!;
  session.dispatchCompound(plan.label, { document: plan.document, timeline: plan.timeline });
  const beforeObject = structuredClone(session.visualProject.visualObjects['scene-title']);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    root.render(
      <TextPanel
        project={session.visualProject}
        session={session}
        selectedIds={[plan.clipId]}
        playheadUs={0}
        onSelectClip={() => {}}
        onProjectChange={(project) => {
          session.replaceVisualProject(project);
          render();
        }}
        onProjectRevision={() => {}}
      />,
    );
  try {
    await act(async () => render());
    const edit = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    )!;
    await act(async () => edit.click());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="title"]')!;
    expect(input.value).toBe('JOY Media');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'My synthetic title',
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(session.visualProject.pluginData['joy.seedSceneText.v1']).toEqual({
      'scene-title': { title: 'My synthetic title' },
    });
    expect(session.visualProject.visualObjects['scene-title']).toEqual(beforeObject);
    const reopened = new EditorSession(storage, seeds.timeline, seeds.visual);
    expect(reopened.visualProject.pluginData['joy.seedSceneText.v1']).toEqual({
      'scene-title': { title: 'My synthetic title' },
    });
    session.undo();
    expect(session.visualProject.pluginData['joy.seedSceneText.v1']).toBeUndefined();
    expect(session.visualProject.visualObjects['scene-title']).toEqual(beforeObject);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps direct text editable when a different selected clip is bound to a non-text object', async () => {
  const seeds = seedsForCatalogEntry({
    id: 'local-editor-project',
    title: 'Local',
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    timelineProjectId: REFERENCE_PROJECT.id,
    visualProjectId: 'local-editor-project',
  });
  const session = new EditorSession(
    { getItem: () => null, setItem: () => {} },
    seeds.timeline,
    seeds.visual,
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <TextPanel
          project={session.visualProject}
          session={session}
          selectedIds={['product', 'intro-title']}
          playheadUs={0}
          onSelectClip={() => {}}
          onProjectChange={() => {}}
          onProjectRevision={() => {}}
        />,
      ),
    );
    const edit = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    );
    expect(edit).toBeDefined();
    expect(edit?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
