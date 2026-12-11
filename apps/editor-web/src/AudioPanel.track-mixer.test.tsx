// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AudioPanel } from './AudioPanel.js';
import { EMPTY_AUDIO_STATE, loadAudioStateFromProject, withProjectAudio } from './audio-session.js';
import { BrowserControlPlaneClient } from './control-plane-client.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it('creates a track binding on the first edit and restores it through undo and redo', async () => {
  vi.spyOn(BrowserControlPlaneClient.prototype, 'workers').mockResolvedValue([]);
  vi.spyOn(BrowserControlPlaneClient.prototype, 'reasoningProviders').mockResolvedValue([]);
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const visual = withProjectAudio(INITIAL_EDITOR_PROJECT, EMPTY_AUDIO_STATE);
  const session = new EditorSession(storage, buildReferenceSpikeProject(), visual);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = () =>
    root.render(
      <AudioPanel
        clipIds={[]}
        trackRows={[{ compositionId: 'root', trackId: 'A1', label: 'Voice', available: true }]}
        audioState={loadAudioStateFromProject(storage, visual.id, session.visualProject)}
        onAudioChange={(next) => {
          session.replaceVisualProject(withProjectAudio(session.visualProject, next));
          render();
        }}
      />,
    );
  try {
    await act(async () => render());
    act(() =>
      Array.from(host.querySelectorAll('button'))
        .find((button) => button.textContent === 'Mix')!
        .click(),
    );
    expect(session.visualProject.audio!.buses).toHaveLength(1);
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Mute Voice track"]')!.click());
    expect(session.visualProject.audio!.buses[1]).toMatchObject({
      mute: true,
      track: { compositionId: 'root', trackId: 'A1' },
    });
    act(() => {
      session.undo();
      render();
    });
    expect(session.visualProject.audio!.buses).toHaveLength(1);
    act(() => {
      session.redo();
      render();
    });
    expect(session.visualProject.audio!.buses[1]!.mute).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});
