// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import {
  createJoyCodeSessionProject,
  joyCodeLocalSessionIndexKey,
  updateJoyCodeSessionDraft,
} from './joy-code-session-project.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import type { JoyCodeProjectSessionNativeHost } from './joy-code-session-native-adapter.js';
import {
  addJoyCodeConversationMessage,
  createJoyCodeConversation,
  joyCodeConversationKey,
  saveJoyCodeConversation,
} from './joy-code-conversation.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = vi.fn();

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const sharedStorage = memoryStorage();

function mount(
  storage = sharedStorage,
  factory?: () => Promise<JoyCodeProjectSessionNativeHost | undefined>,
  onIdentity?: (sessionId: string) => void,
) {
  const project = buildReferenceSpikeProject();
  const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <AgentPanel
        project={project}
        selectedClipIds={[]}
        playheadUs={0}
        agentContext={buildEditorContext(project)}
        onUndo={() => undefined}
        session={session}
        settings={DEFAULT_AGENT_POLICY}
        storage={storage as never}
        {...(onIdentity === undefined ? {} : { onJoyCodeSessionIdentityChange: onIdentity })}
        {...(factory === undefined ? {} : { nativeProjectSessionHostFactory: factory })}
      />,
    ),
  );
}

function sessionSelect(): HTMLSelectElement {
  const select = container?.querySelector<HTMLSelectElement>(
    'select[aria-label="Project session"]',
  );
  if (select === null || select === undefined) throw new Error('session selector missing');
  return select;
}

function messageBox(): HTMLTextAreaElement {
  const textarea = container?.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Message Joy Code"]',
  );
  if (textarea === null || textarea === undefined) throw new Error('composer missing');
  return textarea;
}

function typeDraft(text: string) {
  const textarea = messageBox();
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  if (setter === undefined) throw new Error('textarea setter missing');
  act(() => {
    setter.call(textarea, text);
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function flushDraft() {
  await act(async () => new Promise((resolve) => window.setTimeout(resolve, 300)));
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('AgentPanel project sessions', () => {
  it('lets each conversation message determine its own text direction', () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const at = '2026-11-24T10:00:00.000Z';
    let conversation = createJoyCodeConversation('rtl-test', at);
    conversation = addJoyCodeConversationMessage(conversation, {
      id: 'persian',
      role: 'user',
      body: 'سلام، متن فارسی',
      createdAt: at,
    });
    conversation = addJoyCodeConversationMessage(conversation, {
      id: 'english',
      role: 'assistant',
      body: 'English reply',
      createdAt: at,
    });
    saveJoyCodeConversation(storage, projectId, conversation);
    mount(storage);
    const paragraphs = container?.querySelectorAll<HTMLParagraphElement>(
      'article.joy-code-message p',
    );
    expect([...paragraphs!].map((paragraph) => paragraph.dir)).toEqual(['auto', 'auto']);
  });

  it('uses the draft text to determine composer direction', () => {
    mount(memoryStorage());
    typeDraft('سلام، متن فارسی برای ویرایش');
    expect(messageBox().dir).toBe('auto');
    expect(messageBox().value).toBe('سلام، متن فارسی برای ویرایش');
  });

  it('opens a selected-session support report without exposing the composer draft', async () => {
    const storage = memoryStorage();
    mount(storage);
    const privateDraft = 'do not export this prompt or file C:\\private\\draft.txt';
    typeDraft(privateDraft);
    await flushDraft();

    const support = [...(container?.querySelectorAll('button') ?? [])].find(
      (candidate) => candidate.textContent === 'Support info',
    );
    if (support === undefined) throw new Error('support info button missing');
    await act(async () => support.click());
    const dialog = container?.querySelector('[role="dialog"]');
    const serialized = dialog?.querySelector('pre')?.textContent ?? '';

    expect(dialog?.textContent).toContain(sessionSelect().value);
    expect(serialized).toContain('"sessionId"');
    expect(serialized).toContain('"draftPresent": true');
    expect(serialized).not.toContain(privateDraft);
    expect(serialized).not.toContain('private');
  });

  it('switches, persists drafts, and reopens the active Browser session after restart', async () => {
    const identities: string[] = [];
    mount(sharedStorage, undefined, (sessionId) => identities.push(sessionId));
    const first = sessionSelect().value;
    const create = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === 'New session',
    );
    if (create === undefined) throw new Error('new session button missing');
    await act(async () => create.click());
    const second = sessionSelect().value;
    expect(second).not.toBe(first);
    typeDraft('draft for session two');
    await flushDraft();
    await act(async () => {
      sessionSelect().value = first;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(messageBox().value).toBe('');
    await act(async () => {
      sessionSelect().value = second;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(messageBox().value).toBe('draft for session two');
    expect(identities).toContain(first);
    expect(identities).toContain(second);
    act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    mount();
    expect(sessionSelect().value).toBe(second);
    expect(messageBox().value).toBe('draft for session two');
  });

  it('keeps the current composer available when native session transport fails', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const legacy = createJoyCodeConversation('legacy-conversation', '2026-11-24T10:00:00.000Z');
    saveJoyCodeConversation(storage, projectId, legacy);
    const legacyRaw = storage.getItem(joyCodeConversationKey(projectId));
    mount(storage, async () => {
      throw new Error('native transport offline');
    });
    typeDraft('keep this draft');
    await flushDraft();
    await act(async () => Promise.resolve());
    expect(messageBox().value).toBe('keep this draft');
    expect(container?.textContent).toContain('Native sessions are unavailable');
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBe(legacyRaw);
  });

  it('adopts a previously native conversation with no project index revision', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const sessionId = 'native-unindexed';
    const record = updateJoyCodeSessionDraft(
      createJoyCodeSessionProject(projectId, sessionId, '2026-11-24T10:00:00.000Z'),
      'recover this draft',
    );
    let adopted: unknown;
    mount(storage, async () => ({
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        await new Promise((resolve) => window.setTimeout(resolve, 325));
        return {
          schemaVersion: 1,
          status: 'ready',
          projectId,
          projectRevision: 'head-1',
          indexRevision: null,
          record,
        };
      },
      async commitProject(request) {
        expect(request.expectedIndexRevision).toBeNull();
        adopted = request.record;
        return { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision };
      },
    }));
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 400)));
    expect(sessionSelect().value).toBe(sessionId);
    expect(messageBox().value).toBe('recover this draft');
    expect(adopted).toMatchObject({ activeSessionId: sessionId });
  });

  it('does not switch the active session when the native index CAS is stale', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const commits: Array<{ expectedIndexRevision: string | null; indexRevision: string }> = [];
    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        return { schemaVersion: 1, status: 'missing', projectId, projectRevision: 'head-1' };
      },
      async commitProject(request) {
        commits.push(request);
        return commits.length === 1
          ? { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision }
          : { schemaVersion: 1, status: 'stale', currentIndexRevision: 'other-writer' };
      },
    };
    mount(storage, async () => host);
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 20)));
    expect(commits).toHaveLength(1);
    const initialSessionId = sessionSelect().value;
    const create = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === 'New session',
    );
    if (create === undefined) throw new Error('new session button missing');
    await act(async () => {
      create.click();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(commits).toHaveLength(2);
    expect(sessionSelect().value).toBe(initialSessionId);
    expect(JSON.parse(storage.getItem(joyCodeLocalSessionIndexKey(projectId))!)).toMatchObject({
      activeSessionId: initialSessionId,
      sessions: [{ id: initialSessionId }],
    });
    expect(container?.textContent).toContain('Native session save conflicted or failed');
  });

  it('locks the composer and session controls while a native session transition is pending', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    let commits = 0;
    let signalSecondCommit!: () => void;
    let releaseSecondCommit!: () => void;
    const secondCommitStarted = new Promise<void>((resolve) => {
      signalSecondCommit = resolve;
    });
    const secondCommitGate = new Promise<void>((resolve) => {
      releaseSecondCommit = resolve;
    });
    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        return { schemaVersion: 1, status: 'missing', projectId, projectRevision: 'head-1' };
      },
      async commitProject(request) {
        commits += 1;
        if (commits === 2) {
          signalSecondCommit();
          await secondCommitGate;
        }
        return { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision };
      },
    };
    mount(storage, async () => host);
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 20)));
    expect(commits).toBe(1);
    const firstSession = sessionSelect().value;
    const create = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === 'New session',
    );
    if (create === undefined) throw new Error('new session button missing');
    await act(async () => {
      create.click();
      await secondCommitStarted;
    });
    expect(sessionSelect().disabled).toBe(true);
    expect(messageBox().readOnly).toBe(true);
    expect(sessionSelect().value).toBe(firstSession);
    await act(async () => {
      releaseSecondCommit();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(sessionSelect().value).not.toBe(firstSession);
  });
});
