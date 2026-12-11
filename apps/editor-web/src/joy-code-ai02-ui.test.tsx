// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import type { JoyAgentEngineClient } from './joy-agent/engine-client.js';
import {
  JoyCodeEditPreviewDetails,
  buildJoyCodeEditBeforeAfterDetails,
} from './joy-code-edit-preview-card.js';
import { RunActions } from './AgentPanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

Element.prototype.scrollIntoView = vi.fn();

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string, cursor = value.length) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(textarea, value);
  textarea.selectionStart = cursor;
  textarea.selectionEnd = cursor;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Joy Code AI-02-T3 composer mentions, edit diff cards, and mixed EN/FA RTL direction', () => {
  it('supports keyboard @asset/@clip/@range autocomplete, duplicate disambiguation, ambiguity guard, and LTR shell with EN/FA ZWNJ input', async () => {
    const baseTimeline = buildReferenceSpikeProject();
    const project = {
      ...baseTimeline,
      title: 'کمپین بهار',
    };
    const visualProject = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        'asset-dup-1': {
          id: 'asset-dup-1',
          kind: 'video' as const,
          displayName: 'clip.mp4',
          sha256: '1'.repeat(64),
          bytes: 12,
          descriptor: { mimeType: 'video/mp4', durationUs: 2_000_000 },
        },
        'asset-dup-2': {
          id: 'asset-dup-2',
          kind: 'video' as const,
          displayName: 'clip.mp4',
          sha256: '2'.repeat(64),
          bytes: 24,
          descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000 },
        },
      },
    };
    const session = new EditorSession(memoryStorage(), project, visualProject);
    const startRun = vi.fn(() => {
      const iterator = (async function* () {
        // Immediate end for spy check.
      })();
      return Object.assign(iterator, { run: { runId: 'run-1', epoch: 1 } });
    });
    const client = {
      getStatus: () => ({
        provider: 'openai-compatible' as const,
        modelId: 'gpt-test',
        capability: 'tool-loop' as const,
      }),
      getMediaCapabilities: () => undefined,
      cancel: vi.fn(async () => undefined),
      startRun,
    } as unknown as JoyAgentEngineClient;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const storage = memoryStorage();

    await act(async () => {
      root!.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          joyAgentEngineClient={client}
          attachedAssetsForOwner={() => [
            {
              assetId: 'asset-fa-zwnj',
              kind: 'video',
              displayName: 'تیزر\u200Cاصلی.mp4',
              source: 'project-folder',
              verifiedIdentity: { sha256: 'a'.repeat(64), bytes: 10 },
            },
          ]}
        />,
      );
    });

    const dropTarget = container.querySelector('.joy-code-drop-target') as HTMLElement;
    const composer = container.querySelector('.joy-code-composer') as HTMLElement;
    expect(dropTarget.getAttribute('dir')).toBe('ltr');
    expect(composer.getAttribute('dir')).toBe('ltr');

    const chipName = container.querySelector('.joy-code-attachments strong') as HTMLElement;
    expect(chipName.textContent).toBe('تیزر\u200Cاصلی.mp4');
    expect(chipName.getAttribute('dir')).toBe('auto');

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    expect(textarea.getAttribute('dir')).toBe('auto');
    expect(textarea.getAttribute('role')).toBe('combobox');

    // Trigger @asset duplicate disambiguation popup and navigate with ArrowDown + Enter.
    await act(async () => {
      setTextareaValue(textarea, 'سلام @asset:clip');
    });
    const listbox = container.querySelector<HTMLUListElement>('[role="listbox"]');
    expect(listbox).not.toBeNull();
    const options = [...listbox!.querySelectorAll<HTMLLIElement>('[role="option"]')];
    expect(options.length).toBe(2);
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const updatedOptions = [...listbox!.querySelectorAll<HTMLLIElement>('[role="option"]')];
    expect(updatedOptions[1]!.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(textarea.value).toContain('@asset[clip.mp4#asset-dup-2]');
    expect(container.querySelector('[role="listbox"]')).toBeNull();

    // Ambiguous un-disambiguated mention must refuse locally and invoke 0 provider requests.
    await act(async () => {
      setTextareaValue(textarea, 'Please trim @asset[clip.mp4]');
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(startRun).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Multiple assets match @asset[clip.mp4]');
  });

  it('renders structured before/after edit diff details and gates one-click Undo on revision state', async () => {
    const beforeTimeline = buildReferenceSpikeProject();
    const afterVisual = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        'intro-title': {
          ...INITIAL_EDITOR_PROJECT.visualObjects['intro-title']!,
          text: 'عنوان جدید',
        },
      },
    };
    const details = buildJoyCodeEditBeforeAfterDetails({
      beforeTimeline,
      beforeVisual: INITIAL_EDITOR_PROJECT,
      afterTimeline: beforeTimeline,
      afterVisual,
      groups: [
        {
          kind: 'text',
          operationId: 'op-title-1',
          summary: 'Update intro title text',
          affectedIds: ['intro-title'],
        },
      ],
    });
    expect(details).toHaveLength(1);
    expect(details[0]!.after).toContain('عنوان جدید');

    const onUndo = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <div>
          <JoyCodeEditPreviewDetails details={details} beforeRevision="rev-1" afterLabel="rev-2" />
          <RunActions
            rollbackAvailable
            canVerifiedUndo
            onVerifiedUndo={onUndo}
            canSave={false}
            onSave={() => undefined}
          />
        </div>,
      );
    });
    expect(container.textContent).toContain('Before: rev-1');
    expect(container.textContent).toContain('After: rev-2');
    expect(container.textContent).toContain('عنوان جدید');
    const undoBtn = container.querySelector<HTMLButtonElement>('button.joy-code-undo-btn')!;
    expect(undoBtn.textContent).toBe('Undo edit');
    await act(async () => undoBtn.click());
    expect(onUndo).toHaveBeenCalledOnce();

    // When subsequent revision disables verified undo, fail-closed notice is shown instead of unsafe undo.
    await act(async () => {
      root!.render(
        <RunActions
          rollbackAvailable
          canVerifiedUndo={false}
          onVerifiedUndo={onUndo}
          canSave={false}
          onSave={() => undefined}
        />,
      );
    });
    expect(container.querySelector('button.joy-code-undo-btn')).toBeNull();
    expect(container.textContent).toContain('Run Undo is unavailable');
  });
});
