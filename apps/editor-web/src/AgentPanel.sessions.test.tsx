// @vitest-environment jsdom
import { act, StrictMode, useCallback, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  ApprovalEngine,
  analyseShortenIntro,
  buildEditorContext,
  createAutoApplyLowRiskPolicy,
  createToolRegistry,
  runPlanAtomically,
} from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { SqliteJoyCodeSessionStore } from '@joy-media/project-persistence/desktop';
import type { JoyCodeProjectSessionContract } from '@joy-media/project-persistence';
import { readJoyCodePublicHistory } from '@joy-media/joy-agent-engine/parts';
import type { JoyCodeStreamCommand } from '@joy-media/joy-agent-engine';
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
import {
  createDesktopJoyCodeProjectSessionNativeHost,
  type JoyCodeProjectSessionNativeCommitRequest,
  type JoyCodeProjectSessionNativeHost,
} from './joy-code-session-native-adapter.js';
import {
  addJoyCodeConversationMessage,
  createJoyCodeConversation,
  joyCodeConversationKey,
  saveJoyCodeConversation,
} from './joy-code-conversation.js';
import { ExternalAgentCoexistenceController } from './joy-agent/external-agent-coexistence.js';
import {
  createSingleWorkerEngineClient,
  type JoyAgentEngineClient,
} from './joy-agent/engine-client.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type ByokSessionStatus,
  type MainToWorkerMessage,
} from './joy-agent/protocol.js';
import {
  createJoyCodeSessionCoordinator,
  type JoyCodeSessionCoordinator,
} from './joy-agent/session-coordinator.js';
import {
  createJoyCodeTelegramChannelBridge,
  type JoyCodeTelegramChannelBridge,
  type JoyCodeTelegramChannelTransport,
} from './joy-agent/channel-bridge.js';
import { useOwnedLifecycleResource } from './joy-agent/ui/use-owned-resource.js';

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
  client?: JoyAgentEngineClient,
  sessionCoordinator?: JoyCodeSessionCoordinator,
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
        {...(sessionCoordinator === undefined ? {} : { sessionCoordinator })}
        {...(client === undefined
          ? {}
          : {
              joyAgentEngineClient: client,
              activeConnectionRoute: {
                category: 'local-endpoint',
                routeKind: 'local-loopback',
                baseUrl: 'http://127.0.0.1:8080/v1',
              },
            })}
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
  it('saves admitted desktop attempts and public answers through the project CAS and reopens without execution', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const catalogProjectId = 'synthetic-catalog-project';
    const projectRevision = 'head-1';
    const publicText = 'سلام، این پاسخ از تاریخچه بازگردانده شد.';
    const rawArguments = 'private-tool-arguments-marker';
    const privateReply = 'private-provider-transcript-marker';
    const streamDelta = 'temporary-provider-chunk';
    const approvalId = 'old-approval-marker';
    const baseUrl = 'http://127.0.0.1:8080/v1';
    const at = '2026-01-01T00:00:00.000Z';
    const protocolVersion = JOY_AGENT_PROTOCOL_VERSION;
    const localKey = joyCodeLocalSessionIndexKey(projectId);
    const legacy = addJoyCodeConversationMessage(createJoyCodeConversation('legacy-record', at), {
      id: 'preserved-legacy-row',
      role: 'assistant',
      body: 'A prior legacy response',
      createdAt: at,
    });
    const legacyKey = joyCodeConversationKey(projectId);
    const legacySource = JSON.stringify({
      ...legacy,
      messages: [
        ...legacy.messages,
        { id: 'malformed-row', role: 'assistant', body: 'x'.repeat(8001), createdAt: at },
      ],
    });
    storage.setItem(legacyKey, legacySource);

    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE project_heads (project_id TEXT PRIMARY KEY, revision TEXT NOT NULL)');
    db.prepare('INSERT INTO project_heads VALUES (?, ?)').run(catalogProjectId, projectRevision);
    // SQLite returns Node typed arrays. Keep its BLOB readback check in that realm in jsdom.
    const blob = db.prepare('SELECT zeroblob(1) AS payload').get()!.payload!;
    vi.stubGlobal('Uint8Array', blob.constructor);
    const sessionStore = new SqliteJoyCodeSessionStore(db);
    const getStored = () => {
      const read = sessionStore.readProjectInProjectScope(catalogProjectId, projectRevision);
      return read.status === 'ready'
        ? {
            indexRevision: read.record.revision,
            record: JSON.parse(read.record.payload) as JoyCodeProjectSessionContract,
          }
        : undefined;
    };
    const getPublic = () => {
      const record = getStored()?.record;
      const active = record?.sessions.find((entry) => entry.id === record.activeSessionId);
      return active && readJoyCodePublicHistory(active.publicHistory, catalogProjectId, active.id);
    };
    let pauseMirrorForRunningAttempt = false;
    let acknowledge: (() => void) | undefined;
    const host = createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: projectId,
      catalogProjectId,
      resolveNativeHead: async () => ({
        browserProjectId: projectId,
        catalogProjectId,
        projectRevision,
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel, body) {
          if (channel === 'desktop.joy-code.project.read') {
            const stored = getStored();
            return {
              status: stored === undefined ? 'missing' : 'ready',
              projectRevision,
              projectId: catalogProjectId,
              ...stored,
            };
          }
          expect(channel).toBe('desktop.joy-code.project.commit');
          const request = body as JoyCodeProjectSessionNativeCommitRequest;
          const result = sessionStore.commitProject({
            projectId: request.projectId,
            expectedProjectRevision: request.expectedProjectRevision,
            expectedRevision: request.expectedIndexRevision,
            revision: request.indexRevision,
            operationId: request.operationId,
            payload: JSON.stringify(request.record),
          });
          if (
            pauseMirrorForRunningAttempt &&
            getPublic()?.messages.at(-1)?.attempt?.status === 'running'
          ) {
            pauseMirrorForRunningAttempt = false;
            await new Promise<void>((resolve) => {
              acknowledge = resolve;
            });
          }
          return {
            status: result.status,
            indexRevision: result.status === 'committed' ? result.revision : undefined,
          };
        },
      },
    });
    const openNative = async () => host;
    const posts: MainToWorkerMessage[] = [];
    const worker = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage(message: MainToWorkerMessage) {
        posts.push(message);
        if (message.type === 'configure') {
          queueMicrotask(() =>
            this.emit({
              type: 'configured',
              protocolVersion,
              status: {
                provider: 'openai-compatible',
                modelId: 'local-fixture',
                capability: 'tool-loop',
              },
            }),
          );
        }
      },
      emit(data: unknown) {
        this.onmessage?.({ data });
      },
      terminate() {},
    };
    const client = createSingleWorkerEngineClient(() => worker as unknown as Worker);
    let receive: ((event: unknown) => void) | undefined;
    let openStream: Extract<JoyCodeStreamCommand, { type: 'start' }> | undefined;
    let reply: ((response: unknown) => void) | undefined;
    vi.stubGlobal('joyDesktop', {
      channels: ['desktop.agent.stream-v1.start', 'desktop.agent.stream-v1.cancel'],
      onAgentStreamV1(listener: (event: unknown) => void) {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      invoke(channel: string, payload: { command: typeof openStream }) {
        if (channel === 'desktop.agent.stream-v1.cancel') return Promise.resolve();
        expect(channel).toBe('desktop.agent.stream-v1.start');
        openStream = payload.command;
        receive?.({ ...openStream, type: 'accepted', capability: 'streaming' });
        return new Promise((resolve) => {
          reply = resolve;
        });
      },
    });
    const send = async (prompt: string) => {
      typeDraft(prompt);
      await act(async () =>
        container!.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click(),
      );
      const dispatched = [...posts].reverse().find((message) => message.type === 'run');
      if (dispatched?.type !== 'run') throw new Error('Expected composer request');
      return dispatched.request;
    };
    const startAttempt = async (request: Awaited<ReturnType<typeof send>>, requestId: string) => {
      await act(async () => {
        worker.emit({
          type: 'provider-request',
          protocolVersion,
          requestId,
          profileId: 'local-profile',
          baseUrl,
          modelId: 'local-fixture',
          run: { runId: request.runId, epoch: request.runEpoch },
          body: { messages: [{ role: 'user', content: rawArguments }] },
        });
        await vi.waitFor(() =>
          expect(openStream?.attemptId).toBe(`epoch-${request.runEpoch}.${requestId}`),
        );
      });
    };
    const completeAttempt = async (requestId: string) => {
      await act(async () => {
        receive?.({
          ...openStream,
          type: 'part',
          seq: 1,
          partId: 'text',
          kind: 'text',
          text: streamDelta,
        });
        receive?.({ ...openStream, type: 'approval', seq: 2, approvalId, callId: 'private-call' });
        receive?.({ ...openStream, type: 'terminal', seq: 3, status: 'completed' });
        reply?.({ ok: true, text: JSON.stringify({ reasoning: privateReply }) });
        await vi.waitFor(() =>
          expect(posts).toContainEqual(
            expect.objectContaining({ type: 'provider-response', requestId }),
          ),
        );
      });
    };
    const unmount = () => {
      act(() => root?.unmount());
      root = undefined;
      container?.remove();
      container = undefined;
    };

    try {
      await client.configure({
        provider: 'openai-compatible',
        profileId: 'local-profile',
        baseUrl,
        modelId: 'local-fixture',
      });
      mount(storage, openNative, undefined, client);
      await act(async () => undefined);
      const originalSession = sessionSelect().value;
      expect(getStored()?.record.activeSessionId, container?.textContent ?? '').toBe(
        originalSession,
      );
      const request = await send('What is in the current timeline?');
      await startAttempt(request, 'provider-first');
      await completeAttempt('provider-first');
      await startAttempt(request, 'provider-second');
      await completeAttempt('provider-second');
      expect(getStored()?.record.sessions).toContainEqual(
        expect.objectContaining({ id: originalSession, publicHistory: expect.any(Object) }),
      );
      expect(getPublic()?.messages.map((entry) => entry.attempt?.status)).toEqual([
        'continued',
        'running',
      ]);
      await act(async () =>
        worker.emit({
          type: 'event',
          protocolVersion,
          event: {
            protocolVersion,
            runId: request.runId,
            runEpoch: request.runEpoch,
            seq: 1,
            at: new Date().toISOString(),
            phase: 'completed',
            result: { kind: 'answer', text: publicText },
          },
        }),
      );
      const saved = getPublic()?.messages.at(-1);
      expect(saved).toMatchObject({
        attempt: { runId: request.runId, attemptId: openStream?.attemptId, status: 'completed' },
        parts: [{ version: 1, kind: 'text', text: publicText }],
      });
      const stored = JSON.stringify(getStored());
      expect(stored.split(publicText)).toHaveLength(2);
      expect(stored).not.toContain(rawArguments);
      expect(stored).not.toContain(privateReply);
      expect(stored).not.toContain(streamDelta);
      expect(stored).not.toContain(approvalId);

      const unfinished = await send('What is the current selection?');
      pauseMirrorForRunningAttempt = true;
      await startAttempt(unfinished, 'provider-interrupted');
      await vi.waitFor(() => expect(acknowledge).toBeDefined());
      expect(storage.getItem(localKey)).not.toContain(openStream?.attemptId);
      unmount();
      acknowledge?.();
      const runCount = posts.filter((message) => message.type === 'run').length;
      mount(storage, openNative, undefined, client);
      await act(async () => undefined);
      expect(sessionSelect().value).toBe(originalSession);
      expect(container!.textContent).toContain('JOY run interrupted');
      expect(container!.textContent!.split(publicText)).toHaveLength(2);
      expect(container!.textContent).toContain('A prior legacy response');
      expect(storage.getItem(legacyKey)).toBe(legacySource);
      expect(container!.textContent).not.toContain(approvalId);
      expect(posts.filter((message) => message.type === 'run')).toHaveLength(runCount);
      expect(storage.getItem(localKey)).toContain(openStream?.attemptId);

      await act(async () =>
        container!.querySelector<HTMLButtonElement>('[aria-label="New session"]')!.click(),
      );
      await act(async () => {
        sessionSelect().value = originalSession;
        sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
      });
      await act(async () =>
        container!.querySelector<HTMLButtonElement>('[aria-label="Delete"]')!.click(),
      );
      expect(getStored()?.record.sessions.some((entry) => entry.id === originalSession)).toBe(
        false,
      );
      expect(JSON.stringify(getStored())).not.toContain(publicText);
      expect(storage.getItem(localKey)).not.toContain(publicText);
    } finally {
      unmount();
      acknowledge?.();
      client.dispose();
      sessionStore.close();
      db.close();
      vi.unstubAllGlobals();
    }
  });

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

  it('surfaces public history eviction retention notice and explicit 256-receipt cap notice', async () => {
    const storage = memoryStorage();
    const projectId = buildReferenceSpikeProject().id;
    const sessionId = 'session-cap-ui';
    const at = '2026-12-15T00:00:00.000Z';
    const base = createJoyCodeSessionProject(projectId, sessionId, at);
    const withEvicted = {
      ...base,
      sessions: base.sessions.map((entry) => ({
        ...entry,
        publicHistory: {
          version: 1 as const,
          checkpoint: {
            version: 1 as const,
            projectId,
            sessionId,
            messages: [
              {
                version: 1 as const,
                id: 'reply-kept',
                role: 'assistant' as const,
                createdAt: at,
                parts: [{ version: 1 as const, kind: 'text' as const, text: 'Kept reply' }],
                attempt: {
                  runId: 'run-kept',
                  attemptId: 'attempt-kept',
                  lastSequence: 2,
                  status: 'completed' as const,
                },
              },
            ],
          },
          events: [],
          evictedMessageCount: 3,
        },
      })),
    };
    const commitProject = vi.fn(async () => ({
      schemaVersion: 1,
      status: 'unavailable',
      code: 'RECEIPT_LIMIT_REACHED',
    }));
    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectId,
      catalogProjectId: projectId,
      async readProject() {
        return {
          schemaVersion: 1,
          status: 'ready',
          projectId,
          projectRevision: 'head-1',
          indexRevision: 'index-256',
          record: withEvicted,
        };
      },
      async inspectCorruption() {
        throw new Error('not used');
      },
      async recoverProject() {
        throw new Error('not used');
      },
      commitProject,
    };
    mount(storage, async () => host);
    await act(async () => Promise.resolve());
    await act(async () => Promise.resolve());

    expect(container?.querySelector('.joy-code-session-retention-notice')?.textContent).toContain(
      '3 older messages were trimmed from saved history to stay within the storage limit.',
    );

    const create = [...container!.querySelectorAll('button')].find(
      (item) => item.getAttribute('aria-label') === 'New session',
    )!;
    await act(async () => {
      create.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(commitProject).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('.joy-code-session-notice')?.textContent).toContain(
      '256-receipt project limit',
    );
  });

  it('survives dock remount with one coordinator writer and blocks late callback after project switch even with identical session IDs', async () => {
    const storage = memoryStorage();
    const projectA = buildReferenceSpikeProject();
    const sharedSessionId = 'identical-session-id';
    let hostFactoryCalls = 0;
    let storedA: JoyCodeProjectSessionContract | undefined;
    let indexRevA: string | null = null;
    const hostA: JoyCodeProjectSessionNativeHost = {
      browserProjectId: projectA.id,
      catalogProjectId: 'catalog-project-a',
      async readProject() {
        return storedA === undefined
          ? {
              schemaVersion: 1,
              status: 'missing',
              projectId: 'catalog-project-a',
              projectRevision: 'head-a',
            }
          : {
              schemaVersion: 1,
              status: 'ready',
              projectId: 'catalog-project-a',
              projectRevision: 'head-a',
              indexRevision: indexRevA,
              record: storedA,
            };
      },
      async inspectCorruption() {
        throw new Error('not used');
      },
      async recoverProject() {
        throw new Error('not used');
      },
      async commitProject(request) {
        storedA = request.record;
        indexRevA = request.indexRevision;
        return { schemaVersion: 1, status: 'committed', indexRevision: request.indexRevision };
      },
    };
    const factoryA = vi.fn(async () => {
      hostFactoryCalls += 1;
      return hostA;
    });
    const coordinatorA = createJoyCodeSessionCoordinator({
      browserProjectId: projectA.id,
      catalogProjectId: 'catalog-project-a',
      storage,
      initialSessionId: sharedSessionId,
      nativeProjectSessionHostFactory: factoryA,
    });
    await coordinatorA.waitForNativeReady();
    await coordinatorA.flushNativeCommits();

    // Mount panel 1 -> start a turn via coordinator -> hide (unmount) panel -> remount panel.
    mount(storage, undefined, undefined, undefined, coordinatorA);
    expect(sessionSelect().value).toBe(sharedSessionId);

    const scopeA = coordinatorA.getVerifiedScope(sharedSessionId)!;
    let turnA!: ReturnType<JoyCodeSessionCoordinator['beginTurn']>;
    act(() => {
      turnA = coordinatorA.beginTurn(scopeA, 'desktop', 'req-a-1', { runId: 'run-a-1' });
    });
    expect(turnA.ok).toBe(true);
    if (!turnA.ok) throw new Error('expected turnA');

    // Dock remount: unmount and remount against the SAME project-lifetime coordinator.
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    expect(hostFactoryCalls).toBe(1);

    // Late message arrives while dock is hidden -> committed safely to A.
    const hiddenAppend = coordinatorA.append(turnA.lease, {
      id: 'msg-while-hidden',
      role: 'assistant',
      body: 'Completed while panel was hidden',
    });
    expect(hiddenAppend.ok).toBe(true);
    if (hiddenAppend.ok) await hiddenAppend.committed;

    mount(storage, undefined, undefined, undefined, coordinatorA);
    expect(hostFactoryCalls).toBe(1);
    expect(document.body.textContent).toContain('Completed while panel was hidden');

    // Switch to Project B which uses the IDENTICAL sessionId! Dispose coordinator A.
    const coordinatorB = createJoyCodeSessionCoordinator({
      browserProjectId: 'project-b-browser',
      catalogProjectId: 'catalog-project-b',
      storage,
      initialSessionId: sharedSessionId,
    });
    act(() => {
      coordinatorA.dispose();
    });

    // Late callback from turnA must append ZERO rows to either A or B.
    expect(
      coordinatorA.append(turnA.lease, { role: 'assistant', body: 'Stale after dispose' }),
    ).toEqual({ ok: false, reason: 'disposed' });
    expect(
      coordinatorB.append(turnA.lease, { role: 'assistant', body: 'Cross-project stale' }),
    ).toMatchObject({ ok: false });
    expect(coordinatorB.getSnapshot().activeConversation.messages).toHaveLength(0);
    coordinatorB.dispose();
  });

  it('admits only one winner for two simultaneous desktop submissions and keeps remote requests busy without disturbing local draft', async () => {
    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: project.id,
      catalogProjectId: 'catalog-simultaneous',
      storage,
      initialSessionId: 'session-one',
    });
    const posts: MainToWorkerMessage[] = [];
    const worker = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage(message: MainToWorkerMessage) {
        posts.push(message);
        if (message.type === 'configure') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: {
                type: 'configured',
                protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                status: {
                  provider: 'openai-compatible',
                  modelId: 'local-fixture',
                  capability: 'tool-loop',
                },
              },
            }),
          );
        }
      },
      terminate() {},
    };
    const client = createSingleWorkerEngineClient(() => worker as unknown as Worker);
    try {
      await client.configure({
        provider: 'openai-compatible',
        profileId: 'local-profile',
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'local-fixture',
      });
      mount(storage, undefined, undefined, client, coordinator);
      typeDraft('First simultaneous prompt');
      const sendButton = container!.querySelector<HTMLButtonElement>(
        '[aria-label="Send message"]',
      )!;
      await act(async () => {
        sendButton.click();
        sendButton.click();
      });
      expect(posts.filter((m) => m.type === 'run')).toHaveLength(1);
      expect(coordinator.getSnapshot().activeTurn?.origin).toBe('desktop');

      // Type a new draft while the desktop turn is active; a remote request must return busy
      // without cancelling the desktop turn or clearing the draft.
      typeDraft('New draft while running');
      const scope = coordinator.getVerifiedScope('session-one')!;
      expect(coordinator.beginTurn(scope, 'remote', 'remote-req-1')).toMatchObject({
        ok: false,
        reason: 'busy',
      });
      expect(messageBox().value).toBe('New draft while running');
      expect(coordinator.getSnapshot().activeTurn?.origin).toBe('desktop');
    } finally {
      act(() => {
        coordinator.dispose();
      });
      client.dispose();
    }
  });

  it('completes a hidden-panel remote turn and exposes both saved rows to a subsequent desktop turn on reopen', async () => {
    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    const at = '2026-12-21T00:00:00.000Z';
    let conv = createJoyCodeConversation('session-milestone-a', at);
    conv = addJoyCodeConversationMessage(conv, {
      id: 'desk-seed-u1',
      role: 'user',
      body: 'Our opener is the blue door.',
      createdAt: at,
    });
    conv = addJoyCodeConversationMessage(conv, {
      id: 'desk-seed-a1',
      role: 'assistant',
      body: 'Got it, blue door opener.',
      createdAt: '2026-12-21T00:00:05.000Z',
    });
    const seeded = {
      ...createJoyCodeSessionProject(project.id, 'session-milestone-a', at),
      sessions: [
        {
          id: 'session-milestone-a',
          createdAt: at,
          updatedAt: '2026-12-21T00:00:05.000Z',
          draft: 'desktop unfinished draft',
          conversation: conv,
        },
      ],
    };
    storage.setItem(joyCodeLocalSessionIndexKey(project.id), JSON.stringify(seeded));

    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: project.id,
      catalogProjectId: 'catalog-milestone-a',
      storage,
      initialSessionId: 'session-milestone-a',
    });

    const runRequests: Array<{
      readonly mode: string;
      readonly context?: unknown;
      readonly prompt: string;
      readonly hasHost: boolean;
      readonly hostMethods?: Readonly<Record<string, (...args: unknown[]) => unknown>>;
    }> = [];
    const status: ByokSessionStatus = {
      provider: 'openai-compatible',
      modelId: 'local-fixture',
      capability: 'tool-loop',
    };
    const fakeClient: JoyAgentEngineClient = {
      async configure() {
        return status;
      },
      async testConnection() {
        return status;
      },
      async probeMediaCapabilities() {
        return {
          modelId: status.modelId,
          image: 'unavailable',
          audio: 'unavailable',
          video: 'unavailable',
          modalities: [],
        };
      },
      getConfiguredProfileId: () => 'profile-local',
      getStatus: () => status,
      getMediaCapabilities: () => undefined,
      startRun(request, host) {
        runRequests.push({
          mode: request.mode ?? 'tool-loop',
          context: request.context,
          prompt: request.prompt,
          hasHost: host !== undefined,
          ...(host?.methods === undefined
            ? {}
            : {
                hostMethods: host.methods as unknown as Readonly<
                  Record<string, (...args: unknown[]) => unknown>
                >,
              }),
        });
        const iterator = (async function* () {
          yield {
            protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-21T00:05:00.000Z',
            phase: 'completed' as const,
            result: {
              kind: 'answer' as const,
              text:
                runRequests.length === 1
                  ? 'Trim the blue door opener to six seconds.'
                  : 'Confirmed the six-second blue door opener.',
            },
          };
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      },
      async cancel() {},
      clear() {},
      dispose() {},
      async registerObservationReviewLease() {
        return undefined;
      },
      async sendApprovedImageObservation() {
        throw new Error('not used');
      },
    };

    try {
      // Panel is hidden (not mounted): run remote follow-up via coordinator.
      const scope = coordinator.getVerifiedScope('session-milestone-a')!;
      const remoteOutcome = await coordinator.runRemoteTextTurn({
        scope,
        requestId: 'remote-hidden-1',
        prompt: 'Shorten that opener.',
        editorSession,
        engineClient: fakeClient,
        settings: DEFAULT_AGENT_POLICY,
        approvedRoute: {
          provider: 'openai-compatible',
          profileId: 'profile-local',
          modelId: 'local-fixture',
          category: 'local-endpoint',
          routeKind: 'local-loopback',
          baseUrl: 'http://127.0.0.1:8080/v1',
        },
        activeConnectionRoute: {
          category: 'local-endpoint',
          routeKind: 'local-loopback',
          baseUrl: 'http://127.0.0.1:8080/v1',
        },
        acpSelection: null,
      });
      expect(remoteOutcome.ok).toBe(true);
      expect(runRequests).toHaveLength(1);
      expect(JSON.stringify(runRequests[0]!.context)).toContain('Our opener is the blue door.');
      expect(JSON.stringify(runRequests[0]!.context)).not.toContain('desktop unfinished draft');

      // Mount AgentPanel on desktop: both remote rows and the prior draft are intact.
      mount(storage, undefined, undefined, fakeClient, coordinator);
      expect(document.body.textContent).toContain('Shorten that opener.');
      expect(document.body.textContent).toContain('Trim the blue door opener to six seconds.');
      expect(messageBox().value).toBe('desktop unfinished draft');

      // Desktop sends a return turn -> dispatches cleanly in the same session and its
      // bounded host context sees the saved remote exchange!
      typeDraft('Confirm that six-second plan.');
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click();
        await new Promise((resolve) => window.setTimeout(resolve, 20));
      });
      expect(runRequests).toHaveLength(2);
      expect(runRequests[0]).toMatchObject({ mode: 'plan-only', hasHost: false });
      expect(runRequests[1]).toMatchObject({
        mode: 'tool-loop',
        hasHost: true,
        prompt: 'Confirm that six-second plan.',
      });
      expect(coordinator.getSnapshot().activeConversation.messages.map((m) => m.body)).toEqual([
        'Our opener is the blue door.',
        'Got it, blue door opener.',
        'Shorten that opener.',
        'Trim the blue door opener to six seconds.',
        'Confirm that six-second plan.',
        'Confirmed the six-second blue door opener.',
      ]);
    } finally {
      act(() => {
        coordinator.dispose();
      });
    }
  });

  it('R4: restores New session creation, unflushed draft preservation, and restart restore under React StrictMode for panel-owned coordinator', async () => {
    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const renderStrictPanel = () => {
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      act(() => {
        root?.render(
          <StrictMode>
            <AgentPanel
              project={project}
              selectedClipIds={[]}
              playheadUs={0}
              agentContext={buildEditorContext(project)}
              onUndo={() => undefined}
              session={editorSession}
              settings={DEFAULT_AGENT_POLICY}
              storage={storage}
            />
          </StrictMode>,
        );
      });
    };

    renderStrictPanel();
    const first = sessionSelect().value;
    const createBtn = [...container!.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === 'New session',
    )!;
    await act(async () => createBtn.click());
    const second = sessionSelect().value;
    expect(second).not.toBe(first);

    // Unflushed draft survives session switch in StrictMode
    typeDraft('strictmode unflushed draft');
    await act(async () => {
      sessionSelect().value = first;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(messageBox().value).toBe('');
    await act(async () => {
      sessionSelect().value = second;
      sessionSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(messageBox().value).toBe('strictmode unflushed draft');

    // Unmount and remount in StrictMode restores session two + draft
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    renderStrictPanel();
    expect(sessionSelect().value).toBe(second);
    expect(messageBox().value).toBe('strictmode unflushed draft');
  });

  it('R4: keeps project-owned coordinator and channel bridge StrictMode-safe with one native load, one registration, hidden-dock remote continuity, and clean disposal', async () => {
    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    const createdCoordinators: JoyCodeSessionCoordinator[] = [];
    const createdBridges: JoyCodeTelegramChannelBridge[] = [];
    let hostFactoryCalls = 0;
    let commitCalls = 0;
    let storedContract = createJoyCodeSessionProject(
      project.id,
      'session-project-1',
      '2026-12-21T01:00:00.000Z',
    );
    let indexRev = 'idx-0';

    const hostFactory = vi.fn(async (): Promise<JoyCodeProjectSessionNativeHost> => {
      hostFactoryCalls += 1;
      return {
        catalogProjectId: 'cat-strict-1',
        browserProjectId: project.id,
        async readProject() {
          return {
            status: 'ready',
            projectId: 'cat-strict-1',
            projectRevision: 'rev-1',
            indexRevision: indexRev,
            record: { ...storedContract, projectId: 'cat-strict-1' },
            receiptCapacity: { used: commitCalls, limit: 256, remaining: 256 - commitCalls },
          };
        },
        async commitProject(input) {
          commitCalls += 1;
          storedContract = { ...input.record, projectId: project.id };
          indexRev = input.indexRevision;
          return {
            status: 'committed',
            projectId: 'cat-strict-1',
            projectRevision: 'rev-1',
            indexRevision: indexRev,
            receiptCapacity: { used: commitCalls, limit: 256, remaining: 256 - commitCalls },
          };
        },
        async inspectCorruption() {
          return { projectRevision: 'rev-1', result: { status: 'missing' } };
        },
        async recoverProject(input) {
          indexRev = input.indexRevision;
          return { status: 'recovered', indexRevision: indexRev };
        },
      };
    });

    const registerEditor = vi.fn(async () => ({ ok: true as const, editorGeneration: 1 }));
    const unregisterEditor = vi.fn(async () => true);
    let activeStatusListeners = 0;
    let activeRequestListeners = 0;
    const fakeTransport: JoyCodeTelegramChannelTransport = {
      isAvailable: () => true,
      getStatus: vi.fn(async () => ({
        enabled: true,
        paused: false,
        connected: true,
        polling: true,
        localOnly: false,
        grantGeneration: 1,
        editorGeneration: 0,
        editorRegistered: false,
        bot: { id: '999', username: 'joy_bot', firstName: 'Joy' },
        pairing: {
          confirmed: true,
          pairingId: 'pair-strict-1',
          senderLabel: 'Hadi',
          challenge: { status: 'idle' as const },
        },
        activeGrantCount: 0,
      })),
      subscribeStatus: () => {
        activeStatusListeners += 1;
        return () => {
          activeStatusListeners -= 1;
        };
      },
      subscribeRequests: () => {
        activeRequestListeners += 1;
        return () => {
          activeRequestListeners -= 1;
        };
      },
      registerEditor,
      unregisterEditor,
      notifyLocalSwitch: vi.fn(async () => true),
      sendOutcome: vi.fn(async () => true),
      listGrants: vi.fn(async () => []),
      shareSession: vi.fn(async () => null),
      revokeGrant: vi.fn(async () => null),
      setLocalOnly: vi.fn(async () => null),
    };

    let toggleDock!: (visible: boolean) => void;
    function ProjectOwnerHarness() {
      const [dockVisible, setDockVisible] = useState(true);
      toggleDock = setDockVisible;
      const createCoord = useCallback(() => {
        const c = createJoyCodeSessionCoordinator({
          browserProjectId: project.id,
          catalogProjectId: 'cat-strict-1',
          storage,
          nativeProjectSessionHostFactory: hostFactory,
          autoStart: false,
        });
        createdCoordinators.push(c);
        return c;
      }, []);
      const coord = useOwnedLifecycleResource<JoyCodeSessionCoordinator>(true, createCoord)!;
      const createBridge = useCallback(() => {
        const b = createJoyCodeTelegramChannelBridge({
          coordinator: coord,
          getEditorSession: () => editorSession,
          getEngineClient: () => undefined,
          getSettings: () => DEFAULT_AGENT_POLICY,
          transport: fakeTransport,
          autoStart: false,
        });
        createdBridges.push(b);
        return b;
      }, [coord]);
      const bridge = useOwnedLifecycleResource<JoyCodeTelegramChannelBridge>(true, createBridge)!;

      return dockVisible ? (
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={editorSession}
          settings={DEFAULT_AGENT_POLICY}
          storage={storage}
          sessionCoordinator={coord}
          telegramChannelBridge={bridge}
        />
      ) : null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <StrictMode>
          <ProjectOwnerHarness />
        </StrictMode>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const activeCoord = createdCoordinators.at(-1)!;
    const activeBridge = createdBridges.at(-1)!;
    await activeCoord.waitForNativeReady();
    await vi.waitFor(() => expect(activeBridge.getSnapshot().registered).toBe(true));

    // Strictly ONE native load, ONE editor registration, ONE active listener pair, and prior StrictMode probe instance is permanently disposed!
    expect(hostFactoryCalls).toBe(1);
    expect(registerEditor).toHaveBeenCalledTimes(1);
    expect(activeStatusListeners).toBe(1);
    expect(activeRequestListeners).toBe(1);
    expect(createdCoordinators[0]!.getSnapshot().disposed).toBe(true);
    expect(activeCoord.getSnapshot().disposed).toBe(false);

    // New session works on the active project-owned coordinator in StrictMode
    const beforeId = sessionSelect().value;
    const createBtn = [...container.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === 'New session',
    )!;
    await act(async () => createBtn.click());
    expect(sessionSelect().value).not.toBe(beforeId);

    // Hiding the dock preserves the active project-owned coordinator & bridge (no disposal, no extra registration)
    await act(async () => toggleDock(false));
    expect(activeCoord.getSnapshot().disposed).toBe(false);
    expect(activeBridge.getSnapshot().disposed).toBe(false);
    expect(registerEditor).toHaveBeenCalledTimes(1);

    // Full unmount disposes active coordinator & bridge and leaves zero leaked listeners
    await act(async () => root?.unmount());
    expect(activeCoord.getSnapshot().disposed).toBe(true);
    expect(activeBridge.getSnapshot().disposed).toBe(true);
    expect(activeStatusListeners).toBe(0);
    expect(activeRequestListeners).toBe(0);
    expect(unregisterEditor).toHaveBeenCalledTimes(1);
    // Disposed coordinator refuses late appends
    expect(activeCoord.getVerifiedScope()).toBeUndefined();
    container.remove();
    root = undefined;
    container = undefined;
  });
});
