// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApprovalEngine,
  analyseShortenIntro,
  buildEditorContext,
  createAutoApplyLowRiskPolicy,
  createToolRegistry,
  runPlanAtomically,
} from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel, RunActions } from './AgentPanel.js';
import { createAgentCommandBus } from './agent-command-bus.js';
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
import { ExternalAgentCoexistenceController } from './joy-agent/external-agent-coexistence.js';
import type { JoyAgentEngineClient } from './joy-agent/engine-client.js';
import type { ByokSessionStatus } from './joy-agent/protocol.js';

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
  it('does not expose run Undo when a human edit follows a synthetic agent transaction', () => {
    const session = new EditorSession(
      memoryStorage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const baseProject = session.timelineProject;
    const baseRevision = session.projectRevisionId;
    const analysed = analyseShortenIntro(baseProject, { byUs: 2_000_000 });
    if (!analysed.ok) throw new Error(analysed.reason);
    const bus = createAgentCommandBus(session);
    const result = runPlanAtomically(analysed.plan, {
      registry: createToolRegistry(),
      approvalEngine: new ApprovalEngine(createAutoApplyLowRiskPolicy()),
      actor: { type: 'agent', id: 'synthetic-agent' },
      projectId: baseProject.id,
      baseRevision,
      baseProject,
      contextFor: (project) => buildEditorContext(project),
      currentRevision: () => session.projectRevisionId,
      idempotency: session.agentIdempotency,
      commit: (transaction) => bus.dispatchTimeline(transaction.commands, transaction.label),
    });
    expect(result.committed).toBe(true);
    session.dispatchVisualObjects({
      label: 'Human moves title',
      commands: [
        {
          type: 'object.setTransformProperty',
          payload: { objectId: 'intro-title', key: 'x', value: 32 },
        },
      ],
    });
    const revision = session.projectRevisionId;
    const entries = session.historyEntries;
    expect(entries.at(-1)?.label).toBe('Human moves title');

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <RunActions rollbackAvailable={result.committed} canSave onSave={() => undefined} />,
      ),
    );
    expect(container.textContent).toContain('Run Undo is unavailable');
    expect([...container.querySelectorAll('button')].map((button) => button.textContent)).toEqual([
      'Save workflow',
    ]);
    expect(session.projectRevisionId).toBe(revision);
    expect(session.historyEntries).toEqual(entries);
  });

  it('requires confirmation and verifies recovery from the unchanged Browser index', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const record = updateJoyCodeSessionDraft(
      createJoyCodeSessionProject(projectId, 'saved', '2026-11-24T10:00:00.000Z'),
      'saved draft',
    );
    const key = joyCodeLocalSessionIndexKey(projectId);
    const original = JSON.stringify(record);
    storage.setItem(key, original);
    let recoveredRevision: string | undefined;
    const recover = vi.fn(
      async (request: Parameters<JoyCodeProjectSessionNativeHost['recoverProject']>[0]) => {
        recoveredRevision = request.indexRevision;
        return {
          schemaVersion: 1,
          status: 'recovered',
          projectRevision: 'head-1',
          indexRevision: request.indexRevision,
        };
      },
    );
    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        return recoveredRevision === undefined
          ? { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' }
          : {
              schemaVersion: 1,
              status: 'ready',
              projectId,
              projectRevision: 'head-1',
              indexRevision: recoveredRevision,
              record,
            };
      },
      async inspectCorruption() {
        return {
          projectRevision: 'head-1',
          result: { schemaVersion: 1, status: 'corrupt', fingerprint: 'a'.repeat(64) },
        };
      },
      recoverProject: recover,
      async commitProject(request) {
        return { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision };
      },
    };
    mount(storage, async () => host);
    await act(async () => Promise.resolve());
    const button = (label: string) =>
      [...container!.querySelectorAll('button')].find((item) => item.textContent === label);
    expect(button('Restore native sessions from local session copy')).toBeDefined();
    expect(recover).not.toHaveBeenCalled();
    button('Restore native sessions from local session copy')!.focus();
    await act(async () => button('Restore native sessions from local session copy')!.click());
    expect(button('Confirm restore')).toBeDefined();
    expect(document.activeElement).toBe(button('Cancel restore'));
    await act(async () =>
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(recover).not.toHaveBeenCalled();
    await act(async () =>
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(button('Confirm restore'));
    await act(async () =>
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(document.activeElement).toBe(button('Restore native sessions from local session copy'));
    expect(recover).not.toHaveBeenCalled();
    await act(async () => button('Restore native sessions from local session copy')!.click());
    await act(async () => {
      button('Confirm restore')!.click();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(recover).toHaveBeenCalledOnce();
    expect(storage.getItem(key)).toBe(original);
    expect(container?.textContent).toContain('Native sessions restored');
    expect(document.activeElement).toBe(
      container?.querySelector('[role="status"].joy-code-session-notice'),
    );
    expect(messageBox().value).toBe('saved draft');
  });

  it('does not offer recovery without a valid persisted Browser index', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        return { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' };
      },
      async inspectCorruption() {
        throw new Error('not used');
      },
      async recoverProject() {
        throw new Error('not used');
      },
      async commitProject() {
        throw new Error('not used');
      },
    };
    mount(storage, async () => host);
    await act(async () => Promise.resolve());
    expect(container?.textContent).not.toContain('Restore native sessions from local session copy');
  });

  it('allows local session creation while native sessions are corrupt', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const record = createJoyCodeSessionProject(projectId, 'saved', '2026-11-24T10:00:00.000Z');
    storage.setItem(joyCodeLocalSessionIndexKey(projectId), JSON.stringify(record));
    const nativeCommit = vi.fn();
    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        return { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' };
      },
      async inspectCorruption() {
        throw new Error('not used');
      },
      async recoverProject() {
        throw new Error('not used');
      },
      commitProject: nativeCommit,
    };
    mount(storage, async () => host);
    await act(async () => Promise.resolve());
    const create = [...container!.querySelectorAll('button')].find(
      (item) => item.getAttribute('aria-label') === 'New session',
    )!;
    await act(async () => {
      create.click();
      await Promise.resolve();
    });
    expect(sessionSelect().value).not.toBe('saved');
    expect(
      JSON.parse(storage.getItem(joyCodeLocalSessionIndexKey(projectId))!).sessions,
    ).toHaveLength(2);
    expect(nativeCommit).not.toHaveBeenCalled();
  });

  it('refuses recovery when the open draft differs from the captured local session copy', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const record = createJoyCodeSessionProject(projectId, 'saved', '2026-11-24T10:00:00.000Z');
    storage.setItem(joyCodeLocalSessionIndexKey(projectId), JSON.stringify(record));
    const recover = vi.fn();
    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        return { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' };
      },
      async inspectCorruption() {
        return {
          projectRevision: 'head-1',
          result: { schemaVersion: 1, status: 'corrupt', fingerprint: 'a'.repeat(64) },
        };
      },
      recoverProject: recover,
      async commitProject() {
        throw new Error('must not commit');
      },
    };
    mount(storage, async () => host);
    await act(async () => Promise.resolve());
    typeDraft('unsaved draft');
    const button = (label: string) =>
      [...container!.querySelectorAll('button')].find((item) => item.textContent === label)!;
    await act(async () => button('Restore native sessions from local session copy').click());
    await act(async () => button('Confirm restore').click());
    expect(recover).not.toHaveBeenCalled();
    expect(messageBox().value).toBe('unsaved draft');
    expect(container?.textContent).toContain('open session differs');
    expect(document.activeElement).toBe(
      container?.querySelector('[role="status"].joy-code-session-notice'),
    );
  });

  it.each(['source changed', 'incorrect readback'] as const)(
    'preserves the local session copy and blocks native saves when %s',
    async (failure) => {
      const storage = memoryStorage();
      const projectId = buildReferenceSpikeProject().id;
      const record = createJoyCodeSessionProject(projectId, 'saved', '2026-11-24T10:00:00.000Z');
      const key = joyCodeLocalSessionIndexKey(projectId);
      storage.setItem(key, JSON.stringify(record));
      let reads = 0;
      let commits = 0;
      let recoverCalls = 0;
      let inspections = 0;
      const host: JoyCodeProjectSessionNativeHost = {
        browserProjectId: projectId,
        catalogProjectId: projectId,
        async readProject() {
          reads += 1;
          return reads === 1
            ? { schemaVersion: 1, status: 'corrupt', code: 'INVALID_STORED_RECORD' }
            : {
                schemaVersion: 1,
                status: 'ready',
                projectId,
                projectRevision: 'head-1',
                indexRevision: 'wrong',
                record,
              };
        },
        async inspectCorruption() {
          inspections += 1;
          if (failure === 'source changed' && inspections > 1)
            storage.setItem(key, JSON.stringify({ ...record, revision: 2 }));
          return {
            projectRevision: 'head-1',
            result: { schemaVersion: 1, status: 'corrupt', fingerprint: 'a'.repeat(64) },
          };
        },
        async recoverProject(request) {
          recoverCalls += 1;
          return {
            schemaVersion: 1,
            status: 'recovered',
            projectRevision: 'head-1',
            indexRevision: request.indexRevision,
          };
        },
        async commitProject() {
          commits += 1;
          throw new Error('must not write');
        },
      };
      mount(storage, async () => host);
      await act(async () => Promise.resolve());
      const button = (label: string) =>
        [...container!.querySelectorAll('button')].find((item) => item.textContent === label)!;
      await act(async () => button('Restore native sessions from local session copy').click());
      await act(async () => {
        button('Confirm restore').click();
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
      expect(container?.textContent).toContain('recovery could not be verified');
      expect(document.activeElement).toBe(
        container?.querySelector('[role="status"].joy-code-session-notice'),
      );
      expect(recoverCalls).toBe(failure === 'source changed' ? 0 : 1);
      expect(commits).toBe(0);
      expect(JSON.parse(storage.getItem(key)!).revision).toBe(failure === 'source changed' ? 2 : 0);
    },
  );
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
      (candidate) => candidate.getAttribute('aria-label') === 'Support info',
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

  it('restores two read-only receipts in their original turns after switching and remounting', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const at = '2026-11-24T10:00:00.000Z';
    let conversation = createJoyCodeConversation('legacy-receipts', at);
    for (const message of [
      {
        id: 'legacy',
        role: 'assistant' as const,
        body: 'Older message without parts',
        createdAt: at,
      },
      {
        id: 'first',
        role: 'assistant' as const,
        body: 'First completion. The edit was read back successfully; one Undo restores the prior state.',
        createdAt: at,
        parts: [
          { kind: 'edit-receipt' as const, version: 1 as const, changes: ['scene' as const] },
        ],
      },
      { id: 'between', role: 'user' as const, body: 'Later request', createdAt: at },
      {
        id: 'second',
        role: 'assistant' as const,
        body: 'Second completion',
        createdAt: at,
        parts: [{ kind: 'edit-receipt' as const, version: 1 as const, changes: ['text' as const] }],
      },
      { id: 'newer', role: 'assistant' as const, body: 'Newer message', createdAt: at },
    ])
      conversation = addJoyCodeConversationMessage(conversation, message);
    saveJoyCodeConversation(storage, projectId, conversation);
    const assertReceipts = () => {
      const messages = [...container!.querySelectorAll<HTMLElement>('.joy-code-message')];
      expect(messages.map((item) => item.textContent)).toEqual([
        expect.stringContaining('Older message without parts'),
        expect.stringContaining('First completion'),
        expect.stringContaining('Later request'),
        expect.stringContaining('Second completion'),
        expect.stringContaining('Newer message'),
      ]);
      expect(messages[0]!.querySelector('[aria-label="Committed Joy Code edit"]')).toBeNull();
      expect(
        messages[1]!.querySelector('[aria-label="Committed Joy Code edit"]')?.textContent,
      ).toContain('3D scene change');
      expect(
        messages[3]!.querySelector('[aria-label="Committed Joy Code edit"]')?.textContent,
      ).toContain('text change');
      expect(container!.querySelectorAll('[aria-label="Committed Joy Code edit"]')).toHaveLength(2);
      expect(messages[1]!.textContent).toContain('Previously applied edit');
      expect(messages[1]!.textContent).not.toContain('one Undo restores');
      expect(messages[3]!.textContent).toContain('Previously applied edit');
      expect(
        container!.querySelectorAll('[aria-label="Committed Joy Code edit"] button'),
      ).toHaveLength(0);
    };
    mount(storage);
    assertReceipts();
    const original = sessionSelect().value;
    const create = [...container!.querySelectorAll('button')].find(
      (item) => item.getAttribute('aria-label') === 'New session',
    )!;
    await act(async () => create.click());
    expect(container!.querySelectorAll('[aria-label="Committed Joy Code edit"]')).toHaveLength(0);
    await act(async () => {
      sessionSelect().value = original;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    assertReceipts();
    act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    mount(storage);
    expect(sessionSelect().value).toBe(original);
    assertReceipts();
  });

  it('switches, persists drafts, and reopens the active Browser session after restart', async () => {
    const identities: string[] = [];
    mount(sharedStorage, undefined, (sessionId) => identities.push(sessionId));
    const first = sessionSelect().value;
    const create = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.getAttribute('aria-label') === 'New session',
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

  it('preserves an unflushed draft when switching sessions', async () => {
    const storage = memoryStorage();
    mount(storage);
    const first = sessionSelect().value;
    const create = [...container!.querySelectorAll('button')].find(
      (button) => button.getAttribute('aria-label') === 'New session',
    )!;
    await act(async () => create.click());
    const second = sessionSelect().value;
    typeDraft('draft before switching');
    await act(async () => {
      sessionSelect().value = first;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    const key = joyCodeLocalSessionIndexKey(buildReferenceSpikeProject().id);
    const saved = JSON.parse(storage.getItem(key)!);
    expect(saved.sessions.find((entry: { id: string }) => entry.id === second).draft).toBe(
      'draft before switching',
    );
    await act(async () => {
      sessionSelect().value = second;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(messageBox().value).toBe('draft before switching');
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
      async inspectCorruption() {
        throw new Error('not used');
      },
      async recoverProject() {
        throw new Error('not used');
      },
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
      async inspectCorruption() {
        throw new Error('not used');
      },
      async recoverProject() {
        throw new Error('not used');
      },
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
      (button) => button.getAttribute('aria-label') === 'New session',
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

  it('preserves queued outgoing draft input while creating a native session', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    let commits = 0;
    let nativeRecord:
      Parameters<JoyCodeProjectSessionNativeHost['commitProject']>[0]['record'] | undefined;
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
      async inspectCorruption() {
        throw new Error('not used');
      },
      async recoverProject() {
        throw new Error('not used');
      },
      async readProject() {
        return { schemaVersion: 1, status: 'missing', projectId, projectRevision: 'head-1' };
      },
      async commitProject(request) {
        commits += 1;
        if (commits === 2) {
          signalSecondCommit();
          await secondCommitGate;
        }
        nativeRecord = request.record;
        return { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision };
      },
    };
    mount(storage, async () => host);
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 20)));
    expect(commits).toBe(1);
    const firstSession = sessionSelect().value;
    const create = Array.from(container?.querySelectorAll('button') ?? []).find(
      (button) => button.getAttribute('aria-label') === 'New session',
    );
    if (create === undefined) throw new Error('new session button missing');
    await act(async () => {
      create.click();
      await secondCommitStarted;
    });
    expect(sessionSelect().disabled).toBe(true);
    expect(messageBox().readOnly).toBe(true);
    expect(sessionSelect().value).toBe(firstSession);
    typeDraft('queued outgoing draft');
    await act(async () => {
      releaseSecondCommit();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(sessionSelect().value).not.toBe(firstSession);
    const saved = JSON.parse(storage.getItem(joyCodeLocalSessionIndexKey(projectId))!);
    expect(saved.sessions.find((entry: { id: string }) => entry.id === firstSession).draft).toBe(
      'queued outgoing draft',
    );
    expect(nativeRecord?.sessions.find((entry) => entry.id === firstSession)?.draft).toBe(
      'queued outgoing draft',
    );
    await act(async () => {
      sessionSelect().value = firstSession;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(messageBox().value).toBe('queued outgoing draft');
  });

  it('enforces CAS revision conflict, verified non-overlapping rebase, idempotency, and exact inverse with human edits (JOY-12)', () => {
    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    const compId = project.rootCompositionId;
    const bridge = new ExternalAgentCoexistenceController(session, {
      agentId: 'codex',
      slotId: 'workhorse',
      routeKind: 'cli-session',
      modelId: 'gpt-5-codex',
    });

    const initialInspect = bridge.handleLocalTransportRequest({
      method: 'inspectProject',
    }) as { revision: string; activeAgent: { agentId: string } };
    expect(initialInspect.activeAgent.agentId).toBe('codex');
    const staleRevision = initialInspect.revision;

    // Interleave a human edit on track-0 (intro trimmed from 10s -> 8s).
    session.dispatchTimeline({
      label: 'Human trims intro',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: compId,
            trackId: 'track-0',
            clipId: 'intro',
            newEndUs: 8_000_000,
          },
        },
      ],
    });
    const afterHumanRevision = session.projectRevisionId;
    expect(afterHumanRevision).not.toBe(staleRevision);

    // 1. Strict CAS rejects stale expectedRevision with REVISION_CONFLICT.
    const strictConflict = bridge.handleLocalTransportRequest({
      method: 'applyCommands',
      params: {
        requestId: 'req-strict',
        idempotencyKey: 'idem-strict-1',
        expectedRevision: staleRevision,
        label: 'External trim b-roll-a',
        conflictPolicy: 'reject',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: compId,
              trackId: 'track-1',
              clipId: 'b-roll-a',
              newEndUs: 12_000_000,
            },
          },
        ],
      },
    });
    expect(strictConflict).toMatchObject({
      ok: false,
      status: 'conflict',
      code: 'REVISION_CONFLICT',
      expectedRevision: staleRevision,
      currentRevision: afterHumanRevision,
    });

    // 2. Overlapping edit against human-modified clip 'intro' also fails closed under rebase.
    const overlapConflict = bridge.handleLocalTransportRequest({
      method: 'applyCommands',
      params: {
        requestId: 'req-overlap',
        idempotencyKey: 'idem-overlap-1',
        expectedRevision: staleRevision,
        label: 'External conflicting trim intro',
        conflictPolicy: 'rebase-non-overlapping',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: compId,
              trackId: 'track-0',
              clipId: 'intro',
              newEndUs: 6_000_000,
            },
          },
        ],
      },
    });
    expect(overlapConflict).toMatchObject({
      ok: false,
      status: 'conflict',
      code: 'REVISION_CONFLICT',
      overlappingEntityIds: ['intro'],
    });

    // 3. Disjoint non-overlapping edit on track-1 ('b-roll-a') rebases cleanly and preserves human edit!
    const rebased = bridge.applyCommands({
      requestId: 'req-rebase-ok',
      idempotencyKey: 'idem-rebase-ok',
      expectedRevision: staleRevision,
      label: 'External trim b-roll-a',
      conflictPolicy: 'rebase-non-overlapping',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: compId,
            trackId: 'track-1',
            clipId: 'b-roll-a',
            newEndUs: 12_000_000,
          },
        },
      ],
    });
    expect(rebased.ok).toBe(true);
    if (!rebased.ok) throw new Error(rebased.reason);
    expect(rebased.status).toBe('rebased');
    expect(rebased.preservedHumanEntityIds).toContain('intro');
    expect(rebased.inverses).toHaveLength(1);
    expect(rebased.receipt.resultRevision).toBe(session.projectRevisionId);

    // 4. Same idempotency key replays exact receipt without mutating state.
    const replayed = bridge.applyCommands({
      requestId: 'req-rebase-ok',
      idempotencyKey: 'idem-rebase-ok',
      expectedRevision: staleRevision,
      label: 'External trim b-roll-a',
      conflictPolicy: 'rebase-non-overlapping',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: compId,
            trackId: 'track-1',
            clipId: 'b-roll-a',
            newEndUs: 12_000_000,
          },
        },
      ],
    });
    expect(replayed).toMatchObject({
      ok: true,
      status: 'replayed',
      idempotentReplay: true,
      receipt: rebased.receipt,
    });

    // 5. Verify exact inverse restores 'b-roll-a' to 15s while keeping human's 'intro' at 8s!
    const undone = bridge.undoTurn(rebased.receipt.executionId);
    expect(undone.ok).toBe(true);
    const comp = session.timelineProject.compositions[compId]!;
    const intro = comp.tracks[0]!.clips.find((c) => c.id === 'intro');
    const bRollA = comp.tracks[1]!.clips.find((c) => c.id === 'b-roll-a');
    expect(intro?.durationUs).toBe(8_000_000);
    expect(bRollA?.durationUs).toBe(15_000_000);
  });

  it('undoes a turn, switches agent/model in the same session, and continues cleanly in LTR shell (OF-032)', () => {
    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    const compId = project.rootCompositionId;
    const bridge = new ExternalAgentCoexistenceController(session, {
      agentId: 'codex',
      slotId: 'workhorse',
      routeKind: 'cli-session',
      modelId: 'gpt-5-codex',
    });

    let currentStatus: ByokSessionStatus = {
      provider: 'openai-compatible',
      modelId: 'gpt-5-codex',
      capability: 'tool-loop',
    };
    const fakeClient: JoyAgentEngineClient = {
      async configure(cfg) {
        currentStatus = {
          provider: cfg.provider,
          modelId: cfg.modelId,
          capability: 'tool-loop',
        };
        return currentStatus;
      },
      async testConnection() {
        return currentStatus;
      },
      async probeMediaCapabilities() {
        return {
          modelId: currentStatus.modelId,
          image: 'unavailable',
          audio: 'unavailable',
          video: 'unavailable',
          modalities: [],
        };
      },
      startRun() {
        throw new Error('not needed');
      },
      async cancel() {},
      clear() {},
      dispose() {},
      getStatus: () => currentStatus,
      getMediaCapabilities: () => undefined,
      async registerObservationReviewLease() {
        return undefined;
      },
      async sendApprovedImageObservation() {
        throw new Error('not needed');
      },
    };

    const renderPanel = (connectionId: string, modelId: string) => {
      if (container === undefined) {
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
      }
      act(() =>
        root?.render(
          <AgentPanel
            project={session.timelineProject}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(session.timelineProject)}
            onUndo={() => session.undo()}
            session={session}
            settings={DEFAULT_AGENT_POLICY}
            storage={storage as never}
            joyAgentEngineClient={fakeClient}
            activeConnectionRoute={{
              connectionId,
              category: 'subscription-oauth',
              routeKind: 'cli-session',
              baseUrl: `local://${connectionId}`,
            }}
          />,
        ),
      );
      expect(container.querySelector('.joy-code-drop-target')?.getAttribute('dir')).toBe('ltr');
      const composer = container.querySelector('.joy-code-composer');
      expect(composer?.getAttribute('dir')).toBe('ltr');
      expect(composer?.getAttribute('data-active-agent-id')).toBe(connectionId);
      expect(composer?.getAttribute('data-active-model-id')).toBe(modelId);
    };

    const revBeforeTurn1 = session.projectRevisionId;
    renderPanel('ext-codex', 'gpt-5-codex');

    // Turn 1 on Codex (gpt-5-codex): trims 'intro' to 7s.
    const turn1 = bridge.applyCommands({
      requestId: 'turn-1',
      idempotencyKey: 'turn-1-idem',
      expectedRevision: revBeforeTurn1,
      label: 'Codex shorten intro',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: compId,
            trackId: 'track-0',
            clipId: 'intro',
            newEndUs: 7_000_000,
          },
        },
      ],
    });
    expect(turn1.ok).toBe(true);
    if (!turn1.ok) throw new Error(turn1.reason);
    const revAfterTurn1 = session.projectRevisionId;
    expect(revAfterTurn1).not.toBe(revBeforeTurn1);
    renderPanel('ext-codex', 'gpt-5-codex');
    expect(
      container!.querySelector('.joy-code-composer')?.getAttribute('data-project-revision'),
    ).toBe(revAfterTurn1);

    // Undo Turn 1 cleanly.
    const undoRes = bridge.undoTurn(turn1.receipt.executionId);
    expect(undoRes.ok).toBe(true);
    const revAfterUndo = session.projectRevisionId;
    expect(
      session.timelineProject.compositions[compId]!.tracks[0]!.clips.find((c) => c.id === 'intro')
        ?.durationUs,
    ).toBe(10_000_000);

    // Switch model & agent in the SAME project session (Claude Code / claude-sonnet-4).
    const switched = bridge.switchAgent({
      agentId: 'claude-code',
      slotId: 'creative',
      routeKind: 'cli-session',
      modelId: 'claude-sonnet-4',
    });
    currentStatus = {
      provider: 'openai-compatible',
      modelId: 'claude-sonnet-4',
      capability: 'tool-loop',
    };
    renderPanel('ext-claude-code', 'claude-sonnet-4');
    expect(switched.agentId).toBe('claude-code');
    expect(switched.modelId).toBe('claude-sonnet-4');
    expect(
      container!.querySelector('.joy-code-composer')?.getAttribute('data-project-revision'),
    ).toBe(revAfterUndo);

    // Continue with Turn 2 on the newly selected model/agent.
    const turn2 = bridge.applyCommands({
      requestId: 'turn-2',
      idempotencyKey: 'turn-2-idem',
      expectedRevision: revAfterUndo,
      label: 'Claude shorten intro differently',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: compId,
            trackId: 'track-0',
            clipId: 'intro',
            newEndUs: 8_500_000,
          },
        },
      ],
    });
    expect(turn2.ok).toBe(true);
    if (!turn2.ok) throw new Error(turn2.reason);
    expect(turn2.turn.agent).toMatchObject({ agentId: 'claude-code', modelId: 'claude-sonnet-4' });
    expect(
      session.timelineProject.compositions[compId]!.tracks[0]!.clips.find((c) => c.id === 'intro')
        ?.durationUs,
    ).toBe(8_500_000);
    renderPanel('ext-claude-code', 'claude-sonnet-4');
    expect(
      container!.querySelector('.joy-code-composer')?.getAttribute('data-project-revision'),
    ).toBe(session.projectRevisionId);
  });
});
