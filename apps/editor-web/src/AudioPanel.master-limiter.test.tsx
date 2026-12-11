// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AudioPanel } from './AudioPanel.js';
import { EMPTY_AUDIO_STATE, loadAudioStateFromProject, withProjectAudio } from './audio-session.js';
import { BrowserControlPlaneClient } from './control-plane-client.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('master limiter mixer controls', () => {
  it('validates edits and persists, undoes, and redoes them through project history', async () => {
    vi.spyOn(BrowserControlPlaneClient.prototype, 'workers').mockResolvedValue([]);
    vi.spyOn(BrowserControlPlaneClient.prototype, 'reasoningProviders').mockResolvedValue([]);
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const timeline = buildReferenceSpikeProject();
    const visual = withProjectAudio(INITIAL_EDITOR_PROJECT, EMPTY_AUDIO_STATE);
    const session = new EditorSession(storage, timeline, visual);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    let calls = 0;
    const render = () =>
      root.render(
        <AudioPanel
          clipIds={['synthetic']}
          audioState={loadAudioStateFromProject(storage, visual.id, session.visualProject)}
          onAudioChange={(next) => {
            calls++;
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
      const toggle = () =>
        host.querySelector<HTMLButtonElement>('[aria-label="Enable master limiter"]')!;
      expect(toggle().getAttribute('aria-pressed')).toBe('false');
      expect(session.visualProject.audio?.buses[0]?.masterLimiter).toBeUndefined();
      act(() => toggle().click());
      expect(toggle().getAttribute('aria-pressed')).toBe('true');
      const edit = (label: string, value: string) => {
        const input = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
        act(() => {
          input.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
            input,
            value,
          );
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        act(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
        return input;
      };
      const beforeInvalid = calls;
      expect(edit('Limiter ceiling (dBFS)', '1').getAttribute('aria-invalid')).toBe('true');
      expect(edit('Limiter release (microseconds)', '-1').getAttribute('aria-invalid')).toBe(
        'true',
      );
      expect(edit('Limiter release (microseconds)', '0.5').getAttribute('aria-invalid')).toBe(
        'true',
      );
      expect(edit('Limiter ceiling (dBFS)', '').getAttribute('aria-invalid')).toBe('true');
      expect(calls).toBe(beforeInvalid);
      edit('Limiter ceiling (dBFS)', '-3');
      edit('Limiter release (microseconds)', '250000');
      expect(session.visualProject.audio?.buses[0]?.masterLimiter).toEqual({
        enabled: true,
        ceiling: -3,
        releaseUs: 250_000,
      });
      expect(
        new EditorSession(storage, timeline, visual).visualProject.audio?.buses[0]?.masterLimiter,
      ).toEqual({ enabled: true, ceiling: -3, releaseUs: 250_000 });
      act(() => {
        session.undo();
        render();
      });
      expect(session.visualProject.audio?.buses[0]?.masterLimiter?.releaseUs).toBe(100_000);
      act(() => {
        session.redo();
        render();
      });
      expect(session.visualProject.audio?.buses[0]?.masterLimiter?.releaseUs).toBe(250_000);
      act(() => toggle().click());
      expect(session.visualProject.audio?.buses[0]?.masterLimiter).toEqual({
        enabled: false,
        ceiling: -3,
        releaseUs: 250_000,
      });
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.restoreAllMocks();
    }
  });
});
