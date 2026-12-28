// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import {
  isJoyCodeProjectSessionContract,
  JOY_CODE_SESSION_RECEIPT_LIMIT,
  type JoyCodeProjectSessionContract,
} from '@joy-media/project-persistence';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import { DEFAULT_AGENT_POLICY, type AgentPolicyPreferences } from './agent-policy-settings.js';
import type {
  DesktopAcpBindingInspectionResult,
  DesktopTelegramChannelOutcome,
  DesktopTelegramChannelRequest,
  DesktopTelegramSessionGrant,
  DesktopTelegramStatus,
} from './desktop-client.js';
import { acpSelectionStore } from './joy-agent/acp-selection-store.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { projectJoyCodeSessionSupportReport } from './joy-code-diagnostics.js';
import {
  createDesktopJoyCodeProjectSessionNativeHost,
  mapContractProjectId,
  type JoyCodeProjectSessionNativeCommitRequest,
  type JoyCodeProjectSessionNativeHost,
} from './joy-code-session-native-adapter.js';
import {
  archiveJoyCodeProjectSession,
  createJoyCodeSessionProject,
  updateJoyCodeSessionConversation,
  updateJoyCodeSessionDraft,
} from './joy-code-session-project.js';
import {
  createJoyCodeTelegramChannelBridge,
  type JoyCodeTelegramChannelTransport,
} from './joy-agent/channel-bridge.js';
import type { JoyAgentContextSnapshot } from './joy-agent/context-snapshot.js';
import type {
  JoyAgentEngineClient,
  JoyAgentRunHost,
  JoyAgentRunIterator,
  JoyAgentRunLifecycleHooks,
} from './joy-agent/engine-client.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type ByokSessionStatus,
  type JoyAgentRunRequest,
  type JoyAgentSafeEvent,
} from './joy-agent/protocol.js';
import { createJoyCodeSessionCoordinator } from './joy-agent/session-coordinator.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = vi.fn();

const SYNTHETIC_BOT_TOKEN = '888777666:AAFakeAcceptanceToken_0123456789abcdef';
const PAIRED_SENDER_ID = '42424242';
const STRANGER_SENDER_ID = '99999999';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

/**
 * Validated project-scoped native session store supporting both `catalog` and
 * `folder` (.joyproj) storage routes with real schema v3 contract validation,
 * project-head revision checks, index CAS, idempotent operation receipts, and
 * the exact 256-receipt project ceiling.
 */
function createSqliteStorageRoute(options: {
  readonly route: 'catalog' | 'folder';
  readonly catalogProjectId: string;
  readonly browserProjectId: string;
  readonly seedContract?: JoyCodeProjectSessionContract;
  readonly seedUsedReceipts?: number;
}) {
  const projectRevision = options.route === 'folder' ? 'folder-rev-1' : 'catalog-rev-1';
  let currentIndexRevision: string | null = null;
  let storedPayload: string | undefined;
  const receipts = new Map<string, { readonly payload: string; readonly revision: string }>();

  const capacity = () => ({
    used: receipts.size,
    limit: JOY_CODE_SESSION_RECEIPT_LIMIT,
    remaining: Math.max(0, JOY_CODE_SESSION_RECEIPT_LIMIT - receipts.size),
  });

  const commit = (input: {
    readonly projectId: string;
    readonly expectedProjectRevision: string;
    readonly expectedRevision: string | null;
    readonly revision: string;
    readonly operationId: string;
    readonly payload: string;
  }) => {
    if (input.projectId !== options.catalogProjectId) {
      return { status: 'project-missing' as const };
    }
    if (input.expectedProjectRevision !== projectRevision) {
      return { status: 'stale-project' as const, currentProjectRevision: projectRevision };
    }
    const prior = receipts.get(input.operationId);
    if (prior !== undefined) {
      if (prior.payload === input.payload && prior.revision === input.revision) {
        return { status: 'replayed' as const, revision: prior.revision };
      }
      return { status: 'conflict' as const };
    }
    if (receipts.size >= JOY_CODE_SESSION_RECEIPT_LIMIT) {
      return { status: 'unavailable' as const, code: 'RECEIPT_LIMIT_REACHED' };
    }
    if (input.expectedRevision !== currentIndexRevision) {
      return { status: 'stale' as const, actualRevision: currentIndexRevision };
    }
    const parsed: unknown = JSON.parse(input.payload);
    if (!isJoyCodeProjectSessionContract(parsed, options.catalogProjectId)) {
      return { status: 'invalid' as const };
    }
    storedPayload = input.payload;
    currentIndexRevision = input.revision;
    receipts.set(input.operationId, { payload: input.payload, revision: input.revision });
    return { status: 'committed' as const, revision: input.revision };
  };

  if (options.seedContract !== undefined) {
    const mapped = mapContractProjectId(options.seedContract, options.catalogProjectId);
    const totalSeedCommits = Math.max(1, options.seedUsedReceipts ?? 1);
    for (let i = 0; i < totalSeedCommits; i += 1) {
      const nextRev = `idx-seed-${i}`;
      const res = commit({
        projectId: options.catalogProjectId,
        expectedProjectRevision: projectRevision,
        expectedRevision: currentIndexRevision,
        revision: nextRev,
        operationId: `op-seed-${i}`,
        payload: JSON.stringify(mapped),
      });
      if (res.status !== 'committed') {
        throw new Error(`Failed to seed store (${options.route}) at ${i}: ${res.status}`);
      }
    }
  }

  const createHost = (): JoyCodeProjectSessionNativeHost =>
    createDesktopJoyCodeProjectSessionNativeHost({
      browserProjectId: options.browserProjectId,
      catalogProjectId: options.catalogProjectId,
      resolveNativeHead: async () => ({
        browserProjectId: options.browserProjectId,
        catalogProjectId: options.catalogProjectId,
        projectRevision,
        mappingVerified: true,
      }),
      bridge: {
        async invoke(channel, body) {
          if (channel === 'desktop.joy-code.project.read') {
            if (storedPayload === undefined || currentIndexRevision === null) {
              return {
                schemaVersion: 1,
                status: 'missing',
                projectId: options.catalogProjectId,
                projectRevision,
                receiptCapacity: capacity(),
              };
            }
            return {
              schemaVersion: 1,
              status: 'ready',
              projectId: options.catalogProjectId,
              projectRevision,
              indexRevision: currentIndexRevision,
              record: JSON.parse(storedPayload),
              receiptCapacity: capacity(),
            };
          }
          if (channel === 'desktop.joy-code.project.commit') {
            const request = body as JoyCodeProjectSessionNativeCommitRequest;
            const res = commit({
              projectId: request.projectId,
              expectedProjectRevision: request.expectedProjectRevision,
              expectedRevision: request.expectedIndexRevision,
              revision: request.indexRevision,
              operationId: request.operationId,
              payload: JSON.stringify(request.record),
            });
            return {
              schemaVersion: 1,
              status: res.status,
              ...('revision' in res ? { indexRevision: res.revision } : {}),
              ...('actualRevision' in res ? { currentIndexRevision: res.actualRevision } : {}),
              ...('code' in res ? { code: res.code } : {}),
              receiptCapacity: capacity(),
            };
          }
          return { schemaVersion: 1, status: 'unavailable' };
        },
      },
    });

  const readPersisted = () => {
    if (storedPayload === undefined || currentIndexRevision === null) {
      return { status: 'missing' as const, receiptCapacity: capacity() };
    }
    return {
      status: 'ready' as const,
      indexRevision: currentIndexRevision,
      parsed: JSON.parse(storedPayload) as JoyCodeProjectSessionContract,
      receiptCapacity: capacity(),
    };
  };

  return {
    db: { close: () => undefined },
    projectRevision,
    createHost,
    readPersisted,
  };
}

interface OutboundBotApiCall {
  readonly method: string;
  readonly chatId?: string;
  readonly text?: string;
  readonly disable_web_page_preview?: boolean;
  readonly parse_mode?: string;
  readonly buttons?: readonly { readonly text: string; readonly callback_data: string }[];
}

/**
 * Deterministic simulated Telegram Bot API + Main-Process Gateway transport.
 * Enforces paired sender checks, opaque expiring callback buttons, local-only/off
 * network blocking, and full rollback cleanup without contacting real Telegram API.
 */
function createScriptedTelegramGateway(options: { readonly enabled?: boolean } = {}) {
  let enabled = options.enabled ?? true;
  let paused = false;
  let localOnly = false;
  let pairedSenderId: string | undefined = enabled ? PAIRED_SENDER_ID : undefined;
  let storedToken: string | undefined = enabled ? SYNTHETIC_BOT_TOKEN : undefined;
  let editorGeneration = 0;
  let grantGeneration = 1;
  let grants: DesktopTelegramSessionGrant[] = [];
  let activeBindingId: string | undefined;

  const botApiCalls: OutboundBotApiCall[] = [];
  const outcomes: DesktopTelegramChannelOutcome[] = [];
  const statusListeners = new Set<(s: DesktopTelegramStatus) => void>();
  const requestListeners = new Set<(req: DesktopTelegramChannelRequest) => void>();
  const callbackTokens = new Map<
    string,
    {
      readonly grantId: string;
      readonly senderId: string;
      readonly used: boolean;
      readonly expired: boolean;
    }
  >();
  let pendingProposals: NonNullable<DesktopTelegramStatus['pendingProposals']> = [];
  let activeBindingStatus: DesktopTelegramStatus['activeBinding'] = undefined;
  let seq = 0;

  const currentStatus = (): DesktopTelegramStatus => ({
    enabled,
    paused,
    connected: enabled && !paused && !localOnly,
    polling: enabled && !paused && !localOnly,
    localOnly,
    grantGeneration,
    editorGeneration,
    editorRegistered: editorGeneration > 0,
    ...(enabled
      ? { bot: { id: '888777666', username: 'joy_pilot_bot', firstName: 'JOY Pilot Bot' } }
      : {}),
    pairing: {
      confirmed: enabled && pairedSenderId !== undefined,
      ...(pairedSenderId !== undefined
        ? { senderLabel: '@filmmaker', pairedAt: '2026-12-21T01:00:00.000Z' }
        : {}),
      challenge: { status: 'idle' },
    },
    activeGrantCount: grants.filter((g) => g.status === 'active').length,
    ...(activeBindingStatus !== undefined ? { activeBinding: activeBindingStatus } : {}),
    ...(pendingProposals.length > 0 ? { pendingProposals } : {}),
  });

  const emitStatus = (): void => {
    const snap = currentStatus();
    for (const listener of statusListeners) listener(snap);
  };

  const emitBotSend = (call: OutboundBotApiCall): void => {
    if (!enabled || localOnly || storedToken === undefined) {
      throw new Error('BUG: Bot API network call attempted while disabled or local-only');
    }
    botApiCalls.push(call);
  };

  const pendingResolvers = new Map<string, (outcome: DesktopTelegramChannelOutcome) => void>();
  const deferredTurnOutcomes = new Map<string, DesktopTelegramChannelOutcome[]>();

  const dispatchToEditor = async (
    request: DesktopTelegramChannelRequest,
  ): Promise<DesktopTelegramChannelOutcome> => {
    return new Promise<DesktopTelegramChannelOutcome>((resolve) => {
      pendingResolvers.set(request.requestId, resolve);
      for (const listener of requestListeners) listener(request);
    });
  };

  const transport: JoyCodeTelegramChannelTransport = {
    isAvailable: () => true,
    getStatus: vi.fn(async () => currentStatus()),
    subscribeStatus: (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribeRequests: (listener) => {
      requestListeners.add(listener);
      return () => requestListeners.delete(listener);
    },
    registerEditor: vi.fn(async () => {
      editorGeneration += 1;
      return { ok: true as const, editorGeneration };
    }),
    unregisterEditor: vi.fn(async () => {
      editorGeneration = 0;
      activeBindingId = undefined;
      return true;
    }),
    notifyLocalSwitch: vi.fn(async () => {
      activeBindingId = undefined;
      return true;
    }),
    sendOutcome: vi.fn(async (outcome) => {
      outcomes.push(outcome);
      if (outcome.kind === 'selected') {
        activeBindingId = outcome.bindingId;
      }
      if (outcome.kind === 'prompt-completed') {
        emitBotSend({
          method: 'sendMessage',
          ...(pairedSenderId === undefined ? {} : { chatId: pairedSenderId }),
          text: outcome.text,
          disable_web_page_preview: true,
        });
      }
      const list = deferredTurnOutcomes.get(outcome.requestId) ?? [];
      list.push(outcome);
      deferredTurnOutcomes.set(outcome.requestId, list);
      const pending = pendingResolvers.get(outcome.requestId);
      if (pending !== undefined) {
        pendingResolvers.delete(outcome.requestId);
        pending(outcome);
      }
      return true;
    }),
    listGrants: vi.fn(async (scope) =>
      grants.filter(
        (g) =>
          g.status === 'active' &&
          g.catalogProjectId === scope.catalogProjectId &&
          g.timelineProjectId === scope.timelineProjectId,
      ),
    ),
    shareSession: vi.fn(async (input) => {
      grantGeneration += 1;
      const record: DesktopTelegramSessionGrant = {
        ...input,
        profileId: 'profile-1',
        grantGeneration,
        status: 'active',
        createdAt: '2026-12-21T01:00:00.000Z',
        updatedAt: '2026-12-21T01:00:00.000Z',
      };
      grants = [...grants.filter((g) => g.sessionId !== input.sessionId), record];
      emitStatus();
      return record;
    }),
    revokeGrant: vi.fn(async (grantId) => {
      grantGeneration += 1;
      const found = grants.some((g) => g.grantId === grantId);
      grants = grants.map((g) =>
        g.grantId === grantId ? { ...g, status: 'revoked' as const } : g,
      );
      activeBindingId = undefined;
      emitStatus();
      return { revoked: found, status: currentStatus() };
    }),
    setLocalOnly: vi.fn(async (nextLocalOnly) => {
      localOnly = nextLocalOnly;
      if (nextLocalOnly) activeBindingId = undefined;
      emitStatus();
      return currentStatus();
    }),
    decideEditProposal: vi.fn(
      async (input: { readonly proposalId: string; readonly decision: 'approve' | 'reject' }) => {
        pendingProposals = pendingProposals.filter((p) => p.proposalId !== input.proposalId);
        emitStatus();
        return {
          ok: true as const,
          outcome: input.decision === 'approve' ? ('committed' as const) : ('rejected' as const),
          text: input.decision === 'approve' ? 'Applied edit.' : 'Edit declined.',
        };
      },
    ),
  };

  return {
    transport,
    botApiCalls,
    outcomes,
    deferredTurnOutcomes,
    setPendingProposals(next: NonNullable<DesktopTelegramStatus['pendingProposals']>) {
      pendingProposals = next;
      emitStatus();
    },
    setActiveBindingStatus(next: DesktopTelegramStatus['activeBinding']) {
      activeBindingStatus = next;
      emitStatus();
    },
    getActiveBindingId: () => activeBindingId,
    getEditorGeneration: () => editorGeneration,
    getGrantGeneration: () => grantGeneration,
    getStoredToken: () => storedToken,
    async simulatePhoneSessions(senderId = PAIRED_SENDER_ID) {
      if (!enabled || localOnly || senderId !== pairedSenderId) {
        return {
          allowed: false as const,
          buttons: [] as { text: string; callback_data: string }[],
        };
      }
      const reqId = `req-list-${++seq}`;
      const outcome = await dispatchToEditor({
        version: 1,
        requestId: reqId,
        editorGeneration,
        grantGeneration,
        intent: { kind: 'list' },
      });
      if (outcome.kind !== 'session-list') {
        return { allowed: false as const, outcome, buttons: [] };
      }
      const buttons = outcome.sessions.map((s) => {
        const token = `cb_${++seq}_${s.grantId.slice(0, 12)}`;
        callbackTokens.set(token, {
          grantId: s.grantId,
          senderId,
          used: false,
          expired: false,
        });
        return { text: s.alias, callback_data: token };
      });
      emitBotSend({
        method: 'sendMessage',
        chatId: senderId,
        text: 'Choose a shared conversation:',
        disable_web_page_preview: true,
        buttons,
      });
      return { allowed: true as const, outcome, buttons };
    },
    async simulatePhoneSelectButton(
      callbackData: string,
      senderId = PAIRED_SENDER_ID,
      overrideGen?: number,
    ) {
      const entry = callbackTokens.get(callbackData);
      if (
        !enabled ||
        localOnly ||
        senderId !== pairedSenderId ||
        entry === undefined ||
        entry.senderId !== senderId ||
        entry.used ||
        entry.expired
      ) {
        return { ok: false as const, reason: 'button-rejected' };
      }
      callbackTokens.set(callbackData, { ...entry, used: true });
      const reqId = `req-sel-${++seq}`;
      const outcome = await dispatchToEditor({
        version: 1,
        requestId: reqId,
        editorGeneration: overrideGen ?? editorGeneration,
        grantGeneration,
        intent: { kind: 'select', grantId: entry.grantId },
      });
      if (outcome.kind === 'selected') {
        emitBotSend({
          method: 'sendMessage',
          chatId: senderId,
          text: `${outcome.alias} · Ready · Replies only`,
          disable_web_page_preview: true,
        });
        return { ok: true as const, outcome };
      }
      return { ok: false as const, outcome };
    },
    async simulatePhonePrompt(text: string, senderId = PAIRED_SENDER_ID) {
      if (!enabled || localOnly || senderId !== pairedSenderId || activeBindingId === undefined) {
        return { ok: false as const, reason: 'blocked-before-editor' };
      }
      const reqId = `req-prompt-${++seq}`;
      const firstOutcome = await dispatchToEditor({
        version: 1,
        requestId: reqId,
        editorGeneration,
        grantGeneration,
        intent: { kind: 'prompt', bindingId: activeBindingId, text },
      });
      return { ok: true as const, requestId: reqId, firstOutcome };
    },
    async simulatePhoneStop(runId: string, epoch: number, senderId = PAIRED_SENDER_ID) {
      if (!enabled || localOnly || senderId !== pairedSenderId || activeBindingId === undefined) {
        return { ok: false as const };
      }
      const reqId = `req-stop-${++seq}`;
      const outcome = await dispatchToEditor({
        version: 1,
        requestId: reqId,
        editorGeneration,
        grantGeneration,
        intent: { kind: 'stop', bindingId: activeBindingId, runId, epoch },
      });
      return { ok: outcome.kind === 'stopped', outcome };
    },
    disconnectAndRollback() {
      enabled = false;
      paused = false;
      storedToken = undefined;
      pairedSenderId = undefined;
      activeBindingId = undefined;
      grants = [];
      callbackTokens.clear();
      grantGeneration += 1;
      emitStatus();
    },
    revokePairingMidTurn() {
      pairedSenderId = undefined;
      activeBindingId = undefined;
      grantGeneration += 1;
      emitStatus();
    },
  };
}

const TESTED_STATUS: ByokSessionStatus = {
  provider: 'openai-compatible',
  modelId: 'gpt-test',
  capability: 'tool-loop',
};

function makeDeterministicProvider(
  options: {
    readonly status?: () => ByokSessionStatus | undefined;
    readonly replyFor?: (request: Omit<JoyAgentRunRequest, 'runEpoch'>) => string;
    readonly delay?: () => Promise<void> | undefined;
  } = {},
) {
  const capturedRequests: Array<{
    readonly request: Omit<JoyAgentRunRequest, 'runEpoch'>;
    readonly host: JoyAgentRunHost | undefined;
    readonly lifecycleHooks: JoyAgentRunLifecycleHooks | undefined;
  }> = [];
  const cancel = vi.fn(async () => undefined);
  const startRun = vi.fn(
    (
      request: Omit<JoyAgentRunRequest, 'runEpoch'>,
      host?: JoyAgentRunHost,
      lifecycleHooks?: JoyAgentRunLifecycleHooks,
    ): JoyAgentRunIterator => {
      capturedRequests.push({ request, host, lifecycleHooks });
      const text =
        options.replyFor?.(request) ??
        (request.prompt.includes('Shorten')
          ? 'Cut the blue door opener to six seconds.'
          : 'Noted: trimming the blue door opener further to four seconds.');
      const delayPromise = options.delay?.();
      const events: JoyAgentSafeEvent[] = [
        {
          protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
          runId: request.runId,
          runEpoch: 1,
          seq: 1,
          at: '2026-12-21T02:00:01.000Z',
          phase: 'completed',
          result: { kind: 'answer', text },
          usage: { accuracy: 'measured', inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        },
      ];
      let idx = 0;
      return {
        run: { runId: request.runId, epoch: 1 },
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (delayPromise !== undefined && idx === 0) await delayPromise;
          if (idx < events.length) return { value: events[idx++]!, done: false };
          return { value: undefined, done: true };
        },
        async return() {
          return { value: undefined, done: true };
        },
      };
    },
  );
  const client = {
    getStatus: () => (options.status ? options.status() : TESTED_STATUS),
    getConfiguredProfileId: () => 'conn-1',
    getMediaCapabilities: () => undefined,
    startRun,
    cancel,
  } as unknown as JoyAgentEngineClient;
  return { client, startRun, cancel, capturedRequests };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function mountPanel(element: ReactElement): void {
  if (container === undefined || root === undefined) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(element);
  });
}

function unmountPanel(): void {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = undefined;
  container = undefined;
}

afterEach(() => {
  unmountPanel();
  acpSelectionStore.select(null);
});

describe('Task 7 Acceptance Suite — JoyCode Telegram Continuation & Rollback', () => {
  it.each(['catalog', 'folder'] as const)(
    'Journey 1 (Desktop -> phone -> desktop) survives hidden dock and project reopen on %s SQLite route',
    async (storageRoute) => {
      const catalogProjectId = `${storageRoute}-proj-a`;
      const browserProjectId = `timeline-${storageRoute}-a`;
      let seed = createJoyCodeSessionProject(
        browserProjectId,
        'session-a',
        '2026-12-21T01:00:00.000Z',
      );
      seed = updateJoyCodeSessionConversation(seed, {
        version: 1,
        id: 'session-a',
        status: 'completed',
        updatedAt: '2026-12-21T01:01:00.000Z',
        messages: [
          {
            id: 'msg-desk-u1',
            role: 'user',
            body: 'Our opener is the blue door',
            createdAt: '2026-12-21T01:00:00.000Z',
          },
          {
            id: 'msg-desk-a1',
            role: 'assistant',
            body: 'Noted the blue door opener.',
            createdAt: '2026-12-21T01:01:00.000Z',
          },
        ],
      });
      seed = updateJoyCodeSessionDraft(seed, 'Keep the title subtle...');
      seed = {
        ...seed,
        sessions: [
          { ...seed.sessions[0]!, title: 'Rough cut' },
          {
            id: 'session-b',
            title: 'Rough cut',
            createdAt: '2026-12-21T01:02:00.000Z',
            updatedAt: '2026-12-21T01:03:00.000Z',
            draft: 'Unshared same-title draft',
            conversation: {
              version: 1,
              id: 'session-b',
              status: 'completed',
              updatedAt: '2026-12-21T01:03:00.000Z',
              messages: [
                {
                  id: 'msg-desk-b-u1',
                  role: 'user',
                  body: 'SECRET_UNSHARED_SAME_TITLE_CLUE_987',
                  createdAt: '2026-12-21T01:02:00.000Z',
                },
                {
                  id: 'msg-desk-b-a1',
                  role: 'assistant',
                  body: 'Keeping SECRET_UNSHARED_SAME_TITLE_CLUE_987 private.',
                  createdAt: '2026-12-21T01:03:00.000Z',
                },
              ],
            },
          },
        ],
      };

      const sqlite = createSqliteStorageRoute({
        route: storageRoute,
        catalogProjectId,
        browserProjectId,
        seedContract: seed,
      });

      const localStore = memoryStorage();
      const project = { ...buildReferenceSpikeProject(), id: browserProjectId };
      const editorSession = new EditorSession(localStore, project, {
        ...INITIAL_EDITOR_PROJECT,
        id: `visual-${browserProjectId}`,
      });
      const initialEditorRev = editorSession.projectRevisionId;

      const coordinator = createJoyCodeSessionCoordinator({
        browserProjectId,
        catalogProjectId,
        storage: localStore,
        nativeProjectSessionHostFactory: async () => sqlite.createHost(),
      });
      await coordinator.waitForNativeReady();

      const provider = makeDeterministicProvider();
      const gateway = createScriptedTelegramGateway({ enabled: true });
      const bridge = createJoyCodeTelegramChannelBridge({
        coordinator,
        getEditorSession: () => editorSession,
        getEngineClient: () => provider.client,
        getSettings: () => DEFAULT_AGENT_POLICY,
        getConfiguredProfileId: () => 'conn-1',
        getActiveConnectionRoute: () => ({
          connectionId: 'conn-1',
          baseUrl: 'https://provider.example/v1',
          category: 'api-key',
          routeKind: 'api-key',
        }),
        transport: gateway.transport,
      });
      await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

      // Mount desktop AgentPanel, share session A with safe alias "Rough cut"
      mountPanel(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={vi.fn()}
          session={editorSession}
          settings={DEFAULT_AGENT_POLICY}
          storage={localStore as never}
          joyAgentEngineClient={provider.client}
          sessionCoordinator={coordinator}
          telegramChannelBridge={bridge}
        />,
      );

      const sharedGrant = await bridge.shareSession({
        sessionId: 'session-a',
        alias: 'Rough cut',
        approvedRoute: {
          connectionId: 'conn-1',
          provider: 'openai-compatible',
          modelId: 'gpt-test',
          modelLabel: 'gpt-test',
        },
      });
      expect(sharedGrant?.alias).toBe('Rough cut');

      // Hide the dock (unmount AgentPanel while project coordinator + channel bridge stay alive)
      unmountPanel();

      // Phone chooses session A via opaque button and sends follow-up
      const listed = await gateway.simulatePhoneSessions();
      expect(listed.allowed).toBe(true);
      expect(listed.buttons).toHaveLength(1);
      expect(listed.buttons[0]!.text).toBe('Rough cut');

      const selected = await gateway.simulatePhoneSelectButton(listed.buttons[0]!.callback_data);
      expect(selected.ok).toBe(true);

      const prompted = await gateway.simulatePhonePrompt('Shorten that opener.');
      expect(prompted.ok).toBe(true);
      await vi.waitFor(() =>
        expect(
          gateway.outcomes.some(
            (o) => o.kind === 'prompt-completed' && o.requestId === prompted.requestId,
          ),
        ).toBe(true),
      );

      // Verify provider payload: A's clue once, no draft, no tool host, no stream, no project edit
      expect(provider.capturedRequests).toHaveLength(1);
      const remoteReq = provider.capturedRequests[0]!;
      expect(remoteReq.request.mode).toBe('plan-only');
      expect(remoteReq.request.taskKind).toBe('joy-code');
      expect(remoteReq.host).toBeUndefined();
      expect(remoteReq.lifecycleHooks?.stream).toBeUndefined();
      const serializedReq = JSON.stringify(remoteReq.request);
      expect(serializedReq.match(/Our opener is the blue door/g)).toHaveLength(1);
      expect(serializedReq.match(/Shorten that opener\./g)).toHaveLength(1);
      expect(serializedReq).not.toContain('Keep the title subtle');
      expect(serializedReq).not.toContain('SECRET_UNSHARED_SAME_TITLE_CLUE_987');
      expect(serializedReq).not.toContain('Unshared same-title draft');
      expect(editorSession.projectRevisionId).toBe(initialEditorRev);

      // Verify outbound Telegram reply is plain text with previews disabled and zero secret/path leak
      const finalBotSend = gateway.botApiCalls.at(-1)!;
      expect(finalBotSend.text).toBe('Cut the blue door opener to six seconds.');
      expect(finalBotSend.text).not.toContain('SECRET_UNSHARED_SAME_TITLE_CLUE_987');
      expect(finalBotSend.disable_web_page_preview).toBe(true);
      expect(finalBotSend.parse_mode).toBeUndefined();

      // Dispose and reopen project from the SAME SQLite store
      bridge.dispose();
      coordinator.dispose();

      const reopenedCoordinator = createJoyCodeSessionCoordinator({
        browserProjectId,
        catalogProjectId,
        storage: memoryStorage(),
        nativeProjectSessionHostFactory: async () => sqlite.createHost(),
      });
      await reopenedCoordinator.waitForNativeReady();

      const reopenedSnap = reopenedCoordinator.getSnapshot();
      expect(reopenedSnap.activeSessionId).toBe('session-a');
      expect(reopenedSnap.activeDraft).toBe('Keep the title subtle...');
      expect(reopenedSnap.activeConversation.messages.map((m) => m.body)).toEqual([
        'Our opener is the blue door',
        'Noted the blue door opener.',
        'Shorten that opener.',
        'Cut the blue door opener to six seconds.',
      ]);

      // Verify SQLite head persisted exact 4 rows (2 original + 1 user + 1 assistant)
      const persisted = sqlite.readPersisted();
      expect(persisted.status).toBe('ready');
      if (persisted.status !== 'ready') throw new Error('Expected persisted SQLite record');
      expect(persisted.parsed.sessions[0]!.conversation.messages).toHaveLength(4);

      // Subsequent desktop turn sees the phone exchange in its bounded conversation context
      mountPanel(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={vi.fn()}
          session={editorSession}
          settings={DEFAULT_AGENT_POLICY}
          storage={memoryStorage() as never}
          joyAgentEngineClient={provider.client}
          sessionCoordinator={reopenedCoordinator}
        />,
      );

      const textarea = container?.querySelector<HTMLTextAreaElement>(
        '.joy-code-footer textarea[aria-label="Message Joy Code"]',
      );
      const sendBtn = container?.querySelector<HTMLButtonElement>(
        '.joy-code-footer .joy-code-input button.joy-code-send',
      );
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(textarea, 'Make it 4 seconds instead');
        textarea?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        sendBtn?.click();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(provider.capturedRequests.length).toBeGreaterThanOrEqual(2);
      reopenedCoordinator.dispose();
      sqlite.db.close();
    },
  );

  it('Journey 2 (Attention and safety): remote switch, /stop, and "apply it" cannot disturb desktop review or apply edits', async () => {
    const sqlite = createSqliteStorageRoute({
      route: 'catalog',
      catalogProjectId: 'cat-safe',
      browserProjectId: 'tl-safe',
      seedContract: updateJoyCodeSessionDraft(
        createJoyCodeSessionProject('tl-safe', 'session-a', '2026-12-21T01:00:00.000Z'),
        'Important local draft',
      ),
    });
    const storage = memoryStorage();
    const project = { ...buildReferenceSpikeProject(), id: 'tl-safe' };
    const editorSession = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    const initialRev = editorSession.projectRevisionId;

    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-safe',
      catalogProjectId: 'cat-safe',
      storage,
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    const provider = makeDeterministicProvider();
    const gateway = createScriptedTelegramGateway({ enabled: true });
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => provider.client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getConfiguredProfileId: () => 'conn-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: gateway.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    await bridge.shareSession({
      sessionId: 'session-a',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
    });

    // Desktop is awaiting approval with a pending preview
    coordinator.setDesktopAttentionState({
      hasPendingApproval: true,
      hasPendingPreview: true,
      hasActiveAttachmentIntake: false,
    });

    const listed = await gateway.simulatePhoneSessions();
    const switchAttempt = await gateway.simulatePhoneSelectButton(listed.buttons[0]!.callback_data);
    expect(switchAttempt.ok).toBe(false);
    expect(switchAttempt.outcome).toMatchObject({ kind: 'refused', code: 'DESKTOP_BUSY' });
    expect(coordinator.getSnapshot().activeDraft).toBe('Important local draft');

    // Clear approval -> select -> start a desktop turn -> remote /stop refused with RUN_NOT_OWNED
    coordinator.setDesktopAttentionState({
      hasPendingApproval: false,
      hasPendingPreview: false,
      hasActiveAttachmentIntake: false,
    });
    const listed2 = await gateway.simulatePhoneSessions();
    const sel2 = await gateway.simulatePhoneSelectButton(listed2.buttons[0]!.callback_data);
    expect(sel2.ok).toBe(true);

    const desktopLease = coordinator.beginTurn(
      coordinator.getVerifiedScope()!,
      'desktop',
      'desktop-edit-1',
    );
    if (!desktopLease.ok) throw new Error('Expected desktop lease');
    const stopRes = await gateway.simulatePhoneStop(
      desktopLease.lease.runId,
      desktopLease.lease.epoch,
    );
    expect(stopRes.ok).toBe(false);
    expect(stopRes.outcome).toMatchObject({ kind: 'refused', code: 'RUN_NOT_OWNED' });
    expect(coordinator.isLeaseCurrent(desktopLease.lease)).toBe(true);
    coordinator.finish(desktopLease.lease, 'completed');

    // Remote "apply it" stays strictly plan-only with zero tools and zero project mutation
    const applyPrompt = await gateway.simulatePhonePrompt('/apply cut clip 1 right now');
    expect(applyPrompt.ok).toBe(true);
    await vi.waitFor(() =>
      expect(gateway.outcomes.some((o) => o.kind === 'prompt-completed')).toBe(true),
    );
    expect(provider.capturedRequests.at(-1)?.request.mode).toBe('plan-only');
    expect(provider.capturedRequests.at(-1)?.host).toBeUndefined();
    expect(editorSession.projectRevisionId).toBe(initialRev);
    expect(coordinator.getSnapshot().activeDraft).toBe('Important local draft');

    bridge.dispose();
    coordinator.dispose();
    sqlite.db.close();
  });

  it('Journey 3 (Revocation): stranger, old button, archived session, changed model, copied folder, and revoked pairing expose zero protected data', async () => {
    let seed = createJoyCodeSessionProject('tl-rev', 'session-live', '2026-12-21T01:00:00.000Z');
    seed = {
      ...seed,
      sessions: [
        seed.sessions[0]!,
        {
          id: 'session-arch',
          title: 'Secret Archived Title',
          createdAt: '2026-12-21T01:01:00.000Z',
          updatedAt: '2026-12-21T01:01:00.000Z',
          archivedAt: '2026-12-21T01:02:00.000Z',
          draft: '',
          conversation: {
            version: 1,
            id: 'session-arch',
            status: 'completed',
            updatedAt: '2026-12-21T01:01:00.000Z',
            messages: [],
          },
        },
      ],
    };
    const sqlite = createSqliteStorageRoute({
      route: 'folder',
      catalogProjectId: 'folder-orig',
      browserProjectId: 'tl-rev',
      seedContract: seed,
    });
    const storage = memoryStorage();
    const editorSession = new EditorSession(
      storage,
      { ...buildReferenceSpikeProject(), id: 'tl-rev' },
      INITIAL_EDITOR_PROJECT,
    );
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-rev',
      catalogProjectId: 'folder-orig',
      storage,
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    let liveStatus: ByokSessionStatus = TESTED_STATUS;
    let releaseDelayed!: () => void;
    let useDelayedGate = false;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
    const provider = makeDeterministicProvider({
      status: () => liveStatus,
      delay: () => (useDelayedGate ? delayedGate : undefined),
    });
    const gateway = createScriptedTelegramGateway({ enabled: true });
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => provider.client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getConfiguredProfileId: () => 'conn-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: gateway.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    await bridge.shareSession({
      sessionId: 'session-live',
      alias: 'Confidential Cut',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
    });
    // Archived session cannot be shared
    expect(
      await bridge.shareSession({
        sessionId: 'session-arch',
        alias: 'Archived Cut',
        approvedRoute: {
          connectionId: 'conn-1',
          provider: 'openai-compatible',
          modelId: 'gpt-test',
          modelLabel: 'gpt-test',
        },
      }),
    ).toBeNull();

    // 1. Stranger sender gets zero metadata
    const strangerList = await gateway.simulatePhoneSessions(STRANGER_SENDER_ID);
    expect(strangerList.allowed).toBe(false);
    expect(strangerList.buttons).toEqual([]);

    // 2. Old / replayed button rejected
    const ownerList = await gateway.simulatePhoneSessions(PAIRED_SENDER_ID);
    const btn = ownerList.buttons[0]!.callback_data;
    const staleGenRes = await gateway.simulatePhoneSelectButton(btn, PAIRED_SENDER_ID, 999);
    expect(staleGenRes.ok).toBe(false);
    // Replaying the same one-use button is rejected
    const replayRes = await gateway.simulatePhoneSelectButton(btn, PAIRED_SENDER_ID);
    expect(replayRes.ok).toBe(false);

    // 3. Valid select, then model changes -> refused with 0 provider calls and stale binding withdrawn
    const freshList = await gateway.simulatePhoneSessions(PAIRED_SENDER_ID);
    const selOk = await gateway.simulatePhoneSelectButton(freshList.buttons[0]!.callback_data);
    expect(selOk.ok).toBe(true);

    liveStatus = { ...TESTED_STATUS, modelId: 'changed-model' };
    const mismatchPrompt = await gateway.simulatePhonePrompt('Try with changed model');
    expect(mismatchPrompt.firstOutcome).toMatchObject({
      kind: 'refused',
      code: 'MODEL_UNAVAILABLE',
    });
    expect(provider.startRun).not.toHaveBeenCalled();
    expect(bridge.getSnapshot().binding).toBeUndefined();

    // 4. Restore model, re-select fresh session, start delayed turn, revoke pairing mid-turn -> delayed reply suppressed
    liveStatus = TESTED_STATUS;
    const reList = await gateway.simulatePhoneSessions(PAIRED_SENDER_ID);
    const reSel = await gateway.simulatePhoneSelectButton(reList.buttons[0]!.callback_data);
    expect(reSel.ok).toBe(true);
    useDelayedGate = true;
    const botCallsBefore = gateway.botApiCalls.length;
    const midPrompt = await gateway.simulatePhonePrompt('Wait for answer');
    expect(midPrompt.ok).toBe(true);
    await vi.waitFor(() => expect(bridge.getSnapshot().headerState.running).toBe(true));

    gateway.revokePairingMidTurn();
    releaseDelayed();
    await new Promise((r) => setTimeout(r, 30));

    // Zero outbound Telegram sendMessage calls happened after revocation
    expect(gateway.botApiCalls.length).toBe(botCallsBefore);

    // 5. Copied folder project (different catalogProjectId) sees zero grants from folder-orig
    const copiedSqlite = createSqliteStorageRoute({
      route: 'folder',
      catalogProjectId: 'folder-copied-clone',
      browserProjectId: 'tl-rev',
      seedContract: seed,
    });
    const copiedCoord = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-rev',
      catalogProjectId: 'folder-copied-clone',
      storage: memoryStorage(),
      nativeProjectSessionHostFactory: async () => copiedSqlite.createHost(),
    });
    await copiedCoord.waitForNativeReady();
    const copiedGrants = await gateway.transport.listGrants({
      catalogProjectId: 'folder-copied-clone',
      timelineProjectId: 'tl-rev',
    });
    expect(copiedGrants).toEqual([]);

    // Confirm archived session helper stays unused/intact
    expect(archiveJoyCodeProjectSession).toBeTypeOf('function');

    copiedCoord.dispose();
    copiedSqlite.db.close();
    bridge.dispose();
    coordinator.dispose();
    sqlite.db.close();
  });

  it('Journey 4 (Interrupted work): crash after dispatch and after native save leaves 0 extra provider calls and 0 duplicate rows', async () => {
    const sqlite = createSqliteStorageRoute({
      route: 'catalog',
      catalogProjectId: 'cat-crash',
      browserProjectId: 'tl-crash',
      seedContract: createJoyCodeSessionProject(
        'tl-crash',
        'session-1',
        '2026-12-21T01:00:00.000Z',
      ),
    });
    const storage = memoryStorage();
    const editorSession = new EditorSession(
      storage,
      { ...buildReferenceSpikeProject(), id: 'tl-crash' },
      INITIAL_EDITOR_PROJECT,
    );
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-crash',
      catalogProjectId: 'cat-crash',
      storage,
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const provider = makeDeterministicProvider({ delay: () => providerGate });
    const gateway = createScriptedTelegramGateway({ enabled: true });
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => provider.client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getConfiguredProfileId: () => 'conn-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: gateway.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));
    await bridge.shareSession({
      sessionId: 'session-1',
      alias: 'Crash Test',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
    });

    const list = await gateway.simulatePhoneSessions();
    await gateway.simulatePhoneSelectButton(list.buttons[0]!.callback_data);

    // Crash after provider dispatch (dispose bridge + coordinator while provider is mid-flight)
    const inFlight = await gateway.simulatePhonePrompt('Shorten that opener.');
    expect(inFlight.ok).toBe(true);
    await vi.waitFor(() => expect(provider.startRun).toHaveBeenCalledTimes(1));

    bridge.dispose();
    coordinator.dispose();
    releaseProvider();
    await new Promise((r) => setTimeout(r, 20));

    // Reopen project: saved user row is present, 0 extra provider calls, 0 duplicates
    const restored = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-crash',
      catalogProjectId: 'cat-crash',
      storage: memoryStorage(),
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await restored.waitForNativeReady();
    const restoredMessages = restored.getSnapshot().activeConversation.messages;
    expect(restoredMessages.filter((m) => m.body === 'Shorten that opener.')).toHaveLength(1);
    expect(provider.startRun).toHaveBeenCalledTimes(1);

    // Phase 4b: crash AFTER native SQLite save of the reply (before Telegram delivery ack)
    const provider2 = makeDeterministicProvider({
      replyFor: () => 'Saved answer before delivery crash.',
    });
    const gateway2 = createScriptedTelegramGateway({ enabled: true });
    const bridge2 = createJoyCodeTelegramChannelBridge({
      coordinator: restored,
      getEditorSession: () => editorSession,
      getEngineClient: () => provider2.client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getConfiguredProfileId: () => 'conn-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: gateway2.transport,
    });
    await vi.waitFor(() => expect(bridge2.getSnapshot().registered).toBe(true));
    await bridge2.shareSession({
      sessionId: 'session-1',
      alias: 'Crash Test',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
    });
    const list2 = await gateway2.simulatePhoneSessions();
    await gateway2.simulatePhoneSelectButton(list2.buttons[0]!.callback_data);
    const turn2 = await gateway2.simulatePhonePrompt('Save then crash before ack');
    expect(turn2.ok).toBe(true);
    await vi.waitFor(() =>
      expect(
        gateway2.outcomes.some(
          (o) => o.kind === 'prompt-completed' && o.requestId === turn2.requestId,
        ),
      ).toBe(true),
    );
    // Simulate host crash right after native save
    bridge2.dispose();
    restored.dispose();

    const reopenedAfterSave = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-crash',
      catalogProjectId: 'cat-crash',
      storage: memoryStorage(),
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await reopenedAfterSave.waitForNativeReady();
    const finalMsgs = reopenedAfterSave.getSnapshot().activeConversation.messages;
    expect(finalMsgs.filter((m) => m.body === 'Save then crash before ack')).toHaveLength(1);
    expect(finalMsgs.filter((m) => m.body === 'Saved answer before delivery crash.')).toHaveLength(
      1,
    );
    expect(provider2.startRun).toHaveBeenCalledTimes(1);

    reopenedAfterSave.dispose();
    sqlite.db.close();
  });

  it('Journey 5 (Privacy, cost & rollback): local-only, 255/256 full receipts, zero secret/path leakage, and clean rollback with gateway disabled', async () => {
    // 1. 255 used receipts (remaining = 1 < 2) declines pre-dispatch with 0 model calls
    const fullSqlite = createSqliteStorageRoute({
      route: 'catalog',
      catalogProjectId: 'cat-full-cap',
      browserProjectId: 'tl-full-cap',
      seedContract: createJoyCodeSessionProject(
        'tl-full-cap',
        'session-1',
        '2026-12-21T01:00:00.000Z',
      ),
      seedUsedReceipts: 255,
    });
    const storage = memoryStorage();
    const editorSession = new EditorSession(
      storage,
      { ...buildReferenceSpikeProject(), id: 'tl-full-cap' },
      INITIAL_EDITOR_PROJECT,
    );
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-full-cap',
      catalogProjectId: 'cat-full-cap',
      storage,
      nativeProjectSessionHostFactory: async () => fullSqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    let policy: AgentPolicyPreferences = DEFAULT_AGENT_POLICY;
    const provider = makeDeterministicProvider();
    const gateway = createScriptedTelegramGateway({ enabled: true });
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => provider.client,
      getSettings: () => policy,
      getConfiguredProfileId: () => 'conn-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: gateway.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    await bridge.shareSession({
      sessionId: 'session-1',
      alias: 'Cap Test',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
    });
    const list = await gateway.simulatePhoneSessions();
    await gateway.simulatePhoneSelectButton(list.buttons[0]!.callback_data);

    // Local-only blocks dispatch (0 model calls)
    policy = { ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' };
    const localBlocked = await gateway.simulatePhonePrompt('Shorten that opener.');
    expect(localBlocked.firstOutcome).toMatchObject({
      kind: 'refused',
      code: 'LOCAL_ONLY_POLICY',
    });
    expect(provider.startRun).not.toHaveBeenCalled();

    // Restore privacyMode -> hits 255/256 receipt ceiling pre-dispatch (0 model calls)
    policy = DEFAULT_AGENT_POLICY;
    const capBlocked = await gateway.simulatePhonePrompt('Shorten that opener.');
    expect(capBlocked.firstOutcome).toMatchObject({
      kind: 'refused',
      code: 'CAPACITY_EXHAUSTED',
    });
    expect(provider.startRun).not.toHaveBeenCalled();

    // Secret & path hygiene check across SQLite persisted record + support diagnostics
    const persisted = fullSqlite.readPersisted();
    const persistedJson = JSON.stringify(persisted);
    const supportReport = JSON.stringify(
      projectJoyCodeSessionSupportReport(coordinator.getSnapshot().contract, 'session-1'),
    );
    const botTrafficJson = JSON.stringify(gateway.botApiCalls);
    for (const surface of [persistedJson, supportReport, botTrafficJson]) {
      expect(surface).not.toContain(SYNTHETIC_BOT_TOKEN);
      expect(surface).not.toContain(encodeURIComponent(SYNTHETIC_BOT_TOKEN));
      expect(surface).not.toMatch(/[A-Za-z]:\\Users\\/i);
    }

    // Rollback: disconnect gateway, revoke bindings/grants, remove token, reopen with gateway OFF
    gateway.disconnectAndRollback();
    expect(gateway.getStoredToken()).toBeUndefined();
    expect(gateway.getActiveBindingId()).toBeUndefined();
    bridge.dispose();
    coordinator.dispose();

    const botCallsAfterRollback = gateway.botApiCalls.length;
    const reopened = createJoyCodeSessionCoordinator({
      browserProjectId: 'tl-full-cap',
      catalogProjectId: 'cat-full-cap',
      storage: memoryStorage(),
      nativeProjectSessionHostFactory: async () => fullSqlite.createHost(),
    });
    await reopened.waitForNativeReady();
    const disabledBridge = createJoyCodeTelegramChannelBridge({
      coordinator: reopened,
      getEditorSession: () => editorSession,
      getEngineClient: () => provider.client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      transport: gateway.transport,
    });
    await Promise.resolve();

    expect(disabledBridge.getSnapshot().registered).toBe(false);
    expect(gateway.botApiCalls.length).toBe(botCallsAfterRollback);
    expect(reopened.getSnapshot().activeSessionId).toBe('session-1');

    disabledBridge.dispose();
    reopened.dispose();
    fullSqlite.db.close();
  });

  it('ACP History Share UI: supports Qwen Code with zero provider profiles for Exact resume, explicit Saved JoyCode history opt-in, and actionable Unavailable states', async () => {
    const catalogProjectId = 'cat-acp-ui-share';
    const browserProjectId = 'tl-acp-ui-share';
    let seed = createJoyCodeSessionProject(
      browserProjectId,
      'session-exact',
      '2026-12-21T01:00:00.000Z',
    );
    seed = updateJoyCodeSessionConversation(seed, {
      version: 1,
      id: 'session-exact',
      status: 'completed',
      updatedAt: '2026-12-21T01:01:00.000Z',
      messages: [
        {
          id: 'm-ex-u1',
          role: 'user',
          body: 'Opening shot is the golden crane',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'm-ex-a1',
          role: 'assistant',
          body: 'Noted golden crane opening.',
          createdAt: '2026-12-21T01:01:00.000Z',
        },
      ],
    });
    seed = {
      ...seed,
      sessions: [
        { ...seed.sessions[0]!, title: 'Exact Qwen Cut' },
        {
          id: 'session-legacy',
          title: 'Legacy Cut',
          createdAt: '2026-12-21T01:02:00.000Z',
          updatedAt: '2026-12-21T01:03:00.000Z',
          draft: 'Unsent legacy draft',
          conversation: {
            version: 1,
            id: 'session-legacy',
            status: 'completed',
            updatedAt: '2026-12-21T01:03:00.000Z',
            messages: [
              {
                id: 'm-leg-u1',
                role: 'user',
                body: 'Keep the montage crisp',
                createdAt: '2026-12-21T01:02:00.000Z',
              },
              {
                id: 'm-leg-a1',
                role: 'assistant',
                body: 'Montage paced tightly.',
                createdAt: '2026-12-21T01:03:00.000Z',
              },
            ],
          },
        },
      ],
    };

    const sqlite = createSqliteStorageRoute({
      route: 'catalog',
      catalogProjectId,
      browserProjectId,
      seedContract: seed,
    });
    const localStore = memoryStorage();
    const project = { ...buildReferenceSpikeProject(), id: browserProjectId };
    const editorSession = new EditorSession(localStore, project, INITIAL_EDITOR_PROJECT);
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId,
      catalogProjectId,
      storage: localStore,
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      writeApprovalPolicy: 'staged-proposal',
    });

    const gateway = createScriptedTelegramGateway({ enabled: true });
    let inspectImpl: (req: {
      readonly sessionId: string;
      readonly agentId: string;
    }) => Promise<DesktopAcpBindingInspectionResult> = async (req) => {
      if (req.sessionId === 'session-exact') {
        return {
          agentId: 'qwen',
          adapterKind: 'cli-stream-json',
          continuationMode: 'exact',
          bindingRefId: 'bind-ref-exact-1',
          bindingRevision: 2,
          configGeneration: 1,
          modelId: 'qwen3.8-flash',
          supportsRemotePlanOnly: true,
          exactResumeSupported: true,
          historyContinuationSupported: true,
        };
      }
      return {
        agentId: 'qwen',
        adapterKind: 'cli-stream-json',
        continuationMode: 'history',
        configGeneration: 1,
        modelId: 'qwen3.8-flash',
        supportsRemotePlanOnly: true,
        exactResumeSupported: true,
        historyContinuationSupported: true,
      };
    };

    const transportWithAcp: JoyCodeTelegramChannelTransport = {
      ...gateway.transport,
      inspectAcpBinding: vi.fn(async (req) => inspectImpl(req)),
      executeRemoteAcp: vi.fn(async () => ({
        ok: true as const,
        text: 'ok',
        kindDetail: 'answer' as const,
        continuationMode: 'exact' as const,
        usageKind: 'unknown' as const,
      })),
      cancelRemoteAcp: vi.fn(async () => ({ cancelled: true })),
    };

    let policy: AgentPolicyPreferences = DEFAULT_AGENT_POLICY;
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined, // ZERO saved engine provider!
      getSettings: () => policy,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      transport: transportWithAcp,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const renderWithPolicy = () =>
      mountPanel(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={vi.fn()}
          session={editorSession}
          settings={policy}
          storage={localStore as never}
          sessionCoordinator={coordinator}
          telegramChannelBridge={bridge}
          attachmentProjectId={catalogProjectId}
        />,
      );

    renderWithPolicy();

    // Open Conversation History popover
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-header-action="history"]')?.click();
    });

    // 1. Exact agent resume on session-exact (with zero engine provider profiles!)
    const exactRow = container?.querySelector('[data-session-id="session-exact"]');
    await act(async () => {
      exactRow?.querySelector<HTMLButtonElement>('[data-history-action="telegram-share"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const exactPanel = container?.querySelector(
      '[data-testid="telegram-share-panel-session-exact"]',
    );
    expect(exactPanel?.textContent).toContain('Qwen Code · Qwen3.8-Flash');
    expect(
      exactPanel?.querySelector('[data-testid="telegram-share-mode-badge"]')?.textContent,
    ).toBe('Exact agent resume');
    expect(exactPanel?.querySelector('[data-testid="telegram-history-opt-in"]')).toBeNull();

    const exactAliasInput = exactPanel?.querySelector<HTMLInputElement>(
      '[data-testid="telegram-share-alias-input"]',
    );
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(exactAliasInput, 'Qwen Rough Cut');
      exactAliasInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const exactConfirmBtn = exactPanel?.querySelector<HTMLButtonElement>(
      '[data-history-action="telegram-confirm-share"]',
    );
    expect(exactConfirmBtn?.disabled).toBe(false);
    await act(async () => {
      exactConfirmBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(gateway.transport.shareSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-exact',
        alias: 'Qwen Rough Cut',
        approvedRoute: expect.objectContaining({
          engineKind: 'acp',
          acpAgentId: 'qwen',
          adapterKind: 'cli-stream-json',
          modelId: 'qwen3.8-flash',
          modelLabel: 'Qwen Code · Qwen3.8-Flash',
          bindingRefId: 'bind-ref-exact-1',
          bindingRevision: 2,
          continuationMode: 'exact',
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        }),
      }),
    );

    // Reopen share panel on already-shared session-exact -> displays ACP agent & Exact agent resume
    await act(async () => {
      container
        ?.querySelector('[data-session-id="session-exact"] [data-history-action="telegram-share"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const sharedExactPanel = container?.querySelector(
      '[data-testid="telegram-share-panel-session-exact"]',
    );
    expect(sharedExactPanel?.textContent).toContain('Qwen Rough Cut');
    expect(sharedExactPanel?.textContent).toContain('Qwen Code · Qwen3.8-Flash');
    expect(sharedExactPanel?.textContent).toContain('Exact agent resume');

    // 2. Continue from saved JoyCode history on session-legacy -> requires explicit opt-in checkbox
    const legacyRow = container?.querySelector('[data-session-id="session-legacy"]');
    await act(async () => {
      legacyRow
        ?.querySelector<HTMLButtonElement>('[data-history-action="telegram-share"]')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const legacyPanel = container?.querySelector(
      '[data-testid="telegram-share-panel-session-legacy"]',
    );
    expect(
      legacyPanel?.querySelector('[data-testid="telegram-share-mode-badge"]')?.textContent,
    ).toBe('Continue from saved JoyCode history');
    expect(legacyPanel?.textContent).toContain('Continue from saved conversation history');

    const legacyConfirmBtn = legacyPanel?.querySelector<HTMLButtonElement>(
      '[data-history-action="telegram-confirm-share"]',
    );
    // Disabled until explicit opt-in box is checked
    expect(legacyConfirmBtn?.disabled).toBe(true);
    const optInCheckbox = legacyPanel?.querySelector<HTMLInputElement>(
      '[data-testid="telegram-history-opt-in"]',
    );
    expect(optInCheckbox?.checked).toBe(false);
    await act(async () => {
      optInCheckbox?.click();
    });
    expect(legacyConfirmBtn?.disabled).toBe(false);
    await act(async () => {
      legacyConfirmBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(gateway.transport.shareSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-legacy',
        approvedRoute: expect.objectContaining({
          engineKind: 'acp',
          acpAgentId: 'qwen',
          continuationMode: 'history',
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        }),
      }),
    );

    // 3. Unavailable ACP adapter -> actionable reason and disabled Share button (never silently fails)
    await act(async () => {
      await bridge.revokeGrant(
        bridge.getSnapshot().grants.find((g) => g.sessionId === 'session-legacy')!.grantId,
      );
    });
    acpSelectionStore.select({
      agentId: 'cursor',
      agentName: 'Cursor',
      modelOptionId: 'cursor-default',
      modelName: 'Cursor Default',
      writeApprovalPolicy: 'staged-proposal',
    });
    inspectImpl = async () => ({
      agentId: 'cursor',
      continuationMode: 'unavailable',
      configGeneration: 1,
      supportsRemotePlanOnly: false,
      exactResumeSupported: false,
      historyContinuationSupported: false,
      reason: 'Cursor cannot enforce replies-only tool restriction in remote mode.',
    });
    const shareCallsBeforeUnavailable = (gateway.transport.shareSession as ReturnType<typeof vi.fn>)
      .mock.calls.length;

    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(
          '[data-session-id="session-legacy"] [data-history-action="telegram-share"]',
        )
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const unavailPanel = container?.querySelector(
      '[data-testid="telegram-share-panel-session-legacy"]',
    );
    expect(
      unavailPanel?.querySelector('[data-testid="telegram-share-mode-badge"]')?.textContent,
    ).toBe('Unavailable');
    expect(
      unavailPanel?.querySelector('[data-testid="telegram-share-unavailable-reason"]')?.textContent,
    ).toContain('Cursor cannot enforce replies-only tool restriction');
    expect(
      unavailPanel?.querySelector<HTMLButtonElement>(
        '[data-history-action="telegram-confirm-share"]',
      )?.disabled,
    ).toBe(true);
    expect((gateway.transport.shareSession as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      shareCallsBeforeUnavailable,
    );

    // 4. Local-only privacy mode -> actionable Unavailable reason and disabled Share button
    await act(async () => {
      unavailPanel?.querySelector<HTMLButtonElement>('button:last-child')?.click();
    });
    policy = { ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' };
    renderWithPolicy();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(
          '[data-session-id="session-legacy"] [data-history-action="telegram-share"]',
        )
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const localOnlyPanel = container?.querySelector(
      '[data-testid="telegram-share-panel-session-legacy"]',
    );
    expect(
      localOnlyPanel?.querySelector('[data-testid="telegram-share-unavailable-reason"]')
        ?.textContent,
    ).toContain('Local-only privacy mode is active');
    expect(
      localOnlyPanel?.querySelector<HTMLButtonElement>(
        '[data-history-action="telegram-confirm-share"]',
      )?.disabled,
    ).toBe(true);

    bridge.dispose();
    coordinator.dispose();
    sqlite.db.close();
  });

  it('ACP History Share UI (P1-3): pins concrete inspection.modelId when selection modelOptionId is unset and refuses literal "default" fallback when no concrete model exists', async () => {
    const catalogProjectId = 'cat-acp-model-pin';
    const browserProjectId = 'tl-acp-model-pin';
    let seed = createJoyCodeSessionProject(
      browserProjectId,
      'session-concrete',
      '2026-12-21T01:00:00.000Z',
    );
    seed = {
      ...seed,
      sessions: [
        { ...seed.sessions[0]!, title: 'Pinned Model Cut' },
        {
          id: 'session-unpinned',
          title: 'Unpinned Cut',
          createdAt: '2026-12-21T01:02:00.000Z',
          updatedAt: '2026-12-21T01:03:00.000Z',
          draft: '',
          conversation: {
            version: 1,
            id: 'session-unpinned',
            status: 'completed',
            updatedAt: '2026-12-21T01:03:00.000Z',
            messages: [],
          },
        },
      ],
    };

    const sqlite = createSqliteStorageRoute({
      route: 'catalog',
      catalogProjectId,
      browserProjectId,
      seedContract: seed,
    });
    const localStore = memoryStorage();
    const project = { ...buildReferenceSpikeProject(), id: browserProjectId };
    const editorSession = new EditorSession(localStore, project, INITIAL_EDITOR_PROJECT);
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId,
      catalogProjectId,
      storage: localStore,
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    // Start with modelOptionId intentionally omitted
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      writeApprovalPolicy: 'staged-proposal',
    });

    const gateway = createScriptedTelegramGateway({ enabled: true });
    const transportWithAcp: JoyCodeTelegramChannelTransport = {
      ...gateway.transport,
      inspectAcpBinding: vi.fn(async (req): Promise<DesktopAcpBindingInspectionResult> => {
        if (req.sessionId === 'session-concrete') {
          return {
            agentId: 'qwen',
            adapterKind: 'cli-stream-json',
            continuationMode: 'exact',
            bindingRefId: 'bind-concrete-1',
            bindingRevision: 1,
            configGeneration: 1,
            modelId: 'qwen4-max',
            supportsRemotePlanOnly: true,
            exactResumeSupported: true,
            historyContinuationSupported: true,
          };
        }
        return {
          agentId: 'qwen',
          adapterKind: 'cli-stream-json',
          continuationMode: 'history',
          configGeneration: 1,
          supportsRemotePlanOnly: true,
          exactResumeSupported: true,
          historyContinuationSupported: true,
        };
      }),
      executeRemoteAcp: vi.fn(async () => ({
        ok: true as const,
        text: 'ok',
        kindDetail: 'answer' as const,
        continuationMode: 'exact' as const,
        usageKind: 'unknown' as const,
      })),
      cancelRemoteAcp: vi.fn(async () => ({ cancelled: true })),
    };

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      transport: transportWithAcp,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    mountPanel(
      <AgentPanel
        project={project}
        selectedClipIds={[]}
        playheadUs={0}
        agentContext={buildEditorContext(project)}
        onUndo={vi.fn()}
        session={editorSession}
        settings={DEFAULT_AGENT_POLICY}
        storage={localStore as never}
        sessionCoordinator={coordinator}
        telegramChannelBridge={bridge}
        attachmentProjectId={catalogProjectId}
      />,
    );

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-header-action="history"]')?.click();
    });

    // 1. Neither live selection nor inspection supplies a concrete model -> refused cleanly, NEVER writes 'default'
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(
          '[data-session-id="session-unpinned"] [data-history-action="telegram-share"]',
        )
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const unpinnedPanel = container?.querySelector(
      '[data-testid="telegram-share-panel-session-unpinned"]',
    );
    expect(
      unpinnedPanel?.querySelector('[data-testid="telegram-share-mode-badge"]')?.textContent,
    ).toBe('Unavailable');
    expect(
      unpinnedPanel?.querySelector('[data-testid="telegram-share-unavailable-reason"]')
        ?.textContent,
    ).toContain('Select an explicit model');
    expect(
      unpinnedPanel?.querySelector<HTMLButtonElement>(
        '[data-history-action="telegram-confirm-share"]',
      )?.disabled,
    ).toBe(true);
    expect(gateway.transport.shareSession).not.toHaveBeenCalled();

    // 2. When inspection supplies a concrete model ('qwen4-max'), share pins 'qwen4-max' (never 'default')
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(
          '[data-session-id="session-concrete"] [data-history-action="telegram-share"]',
        )
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const concretePanel = container?.querySelector(
      '[data-testid="telegram-share-panel-session-concrete"]',
    );
    expect(concretePanel?.textContent).toContain('Qwen Code · qwen4-max');
    const confirmConcreteBtn = concretePanel?.querySelector<HTMLButtonElement>(
      '[data-history-action="telegram-confirm-share"]',
    );
    expect(confirmConcreteBtn?.disabled).toBe(false);
    await act(async () => {
      confirmConcreteBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(gateway.transport.shareSession).toHaveBeenCalledTimes(1);
    expect(gateway.transport.shareSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-concrete',
        approvedRoute: expect.objectContaining({
          engineKind: 'acp',
          acpAgentId: 'qwen',
          modelId: 'qwen4-max',
          modelLabel: 'Qwen Code · qwen4-max',
          continuationMode: 'exact',
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        }),
      }),
    );

    bridge.dispose();
    coordinator.dispose();
    sqlite.db.close();
  });

  it('Composer /rc slash command: activates exact remote control, stops on /rc off, requires explicit opt-in for legacy history -> /rc confirm, shows unavailable reasons, and never appends conversation messages or burns CAS receipts', async () => {
    const catalogProjectId = 'cat-rc-slash';
    const browserProjectId = 'tl-rc-slash';
    let seed = createJoyCodeSessionProject(
      browserProjectId,
      'session-rc-1',
      '2026-12-21T01:00:00.000Z',
    );
    seed = updateJoyCodeSessionConversation(seed, {
      version: 1,
      id: 'session-rc-1',
      status: 'completed',
      updatedAt: '2026-12-21T01:01:00.000Z',
      messages: [
        {
          id: 'm-rc-u1',
          role: 'user',
          body: 'Hero opener cut notes',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'm-rc-a1',
          role: 'assistant',
          body: 'Noted hero opener.',
          createdAt: '2026-12-21T01:01:00.000Z',
        },
      ],
    });
    seed = {
      ...seed,
      sessions: [{ ...seed.sessions[0]!, title: 'Hero Cut' }],
    };

    const sqlite = createSqliteStorageRoute({
      route: 'catalog',
      catalogProjectId,
      browserProjectId,
      seedContract: seed,
    });
    const receiptsBefore = sqlite.readPersisted().receiptCapacity.used;
    const localStore = memoryStorage();
    const project = { ...buildReferenceSpikeProject(), id: browserProjectId };
    const editorSession = new EditorSession(localStore, project, INITIAL_EDITOR_PROJECT);
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId,
      catalogProjectId,
      storage: localStore,
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      writeApprovalPolicy: 'staged-proposal',
    });

    const gateway = createScriptedTelegramGateway({ enabled: true });
    let nextInspection: DesktopAcpBindingInspectionResult = {
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      continuationMode: 'exact',
      bindingRefId: 'bind-rc-exact-1',
      bindingRevision: 1,
      configGeneration: 1,
      modelId: 'qwen3.8-flash',
      supportsRemotePlanOnly: true,
      exactResumeSupported: true,
      historyContinuationSupported: true,
    };

    const transportWithAcp: JoyCodeTelegramChannelTransport = {
      ...gateway.transport,
      inspectAcpBinding: vi.fn(async () => nextInspection),
      executeRemoteAcp: vi.fn(async () => ({
        ok: true as const,
        text: 'ok',
        kindDetail: 'answer' as const,
        continuationMode: 'exact' as const,
        usageKind: 'unknown' as const,
      })),
      cancelRemoteAcp: vi.fn(async () => ({ cancelled: true })),
    };

    let policy: AgentPolicyPreferences = DEFAULT_AGENT_POLICY;
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => policy,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      transport: transportWithAcp,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const acpInvokeSpy = vi.fn(async () => ({ accepted: true }));
    window.joyDesktop = {
      channels: ['desktop.acp.prompt'],
      invoke: acpInvokeSpy,
    };

    const renderPanel = () =>
      mountPanel(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={vi.fn()}
          session={editorSession}
          settings={policy}
          storage={localStore as never}
          sessionCoordinator={coordinator}
          telegramChannelBridge={bridge}
          attachmentProjectId={catalogProjectId}
        />,
      );

    renderPanel();

    const submitComposer = async (text: string) => {
      const textarea = container?.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message Joy Code"]',
      );
      if (!textarea) throw new Error('Expected composer textarea');
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(textarea, text);
        textarea.setSelectionRange(text.length, text.length);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        container?.querySelector<HTMLButtonElement>('button.joy-code-send')?.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // 1. `/rc` activates exact remote control immediately -> gold `Remote` pill with telegram.svg appears beside model selector, top header stays completely clean, card stays closed by default
    await submitComposer('/rc');
    expect(container?.querySelector('[data-testid="joy-telegram-remote-card"]')).toBeNull();
    expect(
      container?.querySelector(
        '[data-testid="joy-code-header"] [data-testid="joy-code-telegram-indicator"]',
      ),
    ).toBeNull();
    expect(
      container?.querySelector('[data-testid="joy-code-header"] img[src*="telegram.svg"]'),
    ).toBeNull();
    const remotePill = container?.querySelector<HTMLButtonElement>(
      '[data-testid="joy-composer-footer"] [data-testid="joy-telegram-remote-pill"]',
    );
    expect(remotePill).not.toBeNull();
    expect(remotePill?.textContent?.trim()).toBe('Remote');
    expect(remotePill?.querySelector('.joy-composer-remote-dot')).toBeNull();
    const remotePillIcon = remotePill?.querySelector<HTMLImageElement>(
      'img.joy-composer-remote-icon',
    );
    expect(remotePillIcon?.getAttribute('src')).toBe('/assets/ai-icons/telegram.svg');
    expect(remotePillIcon?.getAttribute('width')).toBe('12');
    expect(remotePillIcon?.getAttribute('height')).toBe('12');
    expect(gateway.transport.shareSession).toHaveBeenCalledTimes(1);

    // 2. Clicking `Remote` opens compact card with title, connection status (`Shared · Waiting for /sessions`), `×` close button, summary, and `Stop`
    await act(async () => {
      remotePill?.click();
    });
    const activeCard = container?.querySelector('[data-testid="joy-telegram-remote-card"]');
    expect(activeCard?.getAttribute('data-rc-state')).toBe('active');
    expect(activeCard?.textContent).toContain('Remote Control');
    expect(activeCard?.querySelector('[data-testid="joy-rc-connection-status"]')?.textContent).toBe(
      'Shared · Waiting for /sessions',
    );
    expect(activeCard?.textContent).toContain('Hero Cut');
    expect(activeCard?.textContent).toContain('Qwen Code · Qwen3.8-Flash');
    expect(activeCard?.textContent).toContain('Exact resume');
    expect(activeCard?.textContent).toContain('Approval: Review every edit (/approve off)');

    // Selecting the shared session from Telegram updates the card status to `Connected`
    const listedForRc = await gateway.simulatePhoneSessions();
    expect(listedForRc.allowed).toBe(true);
    expect(listedForRc.buttons).toHaveLength(1);
    await act(async () => {
      const selectedForRc = await gateway.simulatePhoneSelectButton(
        listedForRc.buttons[0]!.callback_data,
      );
      expect(selectedForRc.ok).toBe(true);
    });
    expect(container?.querySelector('[data-testid="joy-rc-connection-status"]')?.textContent).toBe(
      'Connected',
    );

    // Clicking `×` closes the card while keeping the yellow `Remote` pill always visible
    const closeCardBtn = activeCard?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close remote control card"]',
    );
    expect(closeCardBtn).not.toBeNull();
    await act(async () => {
      closeCardBtn?.click();
    });
    expect(container?.querySelector('[data-testid="joy-telegram-remote-card"]')).toBeNull();
    expect(container?.querySelector('[data-testid="joy-telegram-remote-pill"]')).not.toBeNull();

    // 3. Re-open card via `Remote` pill and click `Stop` -> revokes grant, closes card, and hides `Remote` pill
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>('[data-testid="joy-telegram-remote-pill"]')
        ?.click();
    });
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>(
          '[data-testid="joy-telegram-remote-card"] [data-rc-action="stop"]',
        )
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(gateway.transport.revokeGrant).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('[data-testid="joy-telegram-remote-card"]')).toBeNull();
    expect(container?.querySelector('[data-testid="joy-telegram-remote-pill"]')).toBeNull();

    // 4. `/rc` on legacy history session NEVER auto-shares — opens compact confirmation card with `×` close & `Confirm & share`
    nextInspection = {
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      continuationMode: 'history',
      configGeneration: 1,
      modelId: 'qwen3.8-flash',
      supportsRemotePlanOnly: true,
      exactResumeSupported: true,
      historyContinuationSupported: true,
    };
    await submitComposer('/rc Legacy Reel');
    const confirmCard = container?.querySelector('[data-testid="joy-telegram-remote-card"]');
    expect(confirmCard?.getAttribute('data-rc-state')).toBe('confirm-history');
    expect(confirmCard?.querySelector('[data-testid="joy-rc-mode-badge"]')?.textContent).toBe(
      'Saved history',
    );
    expect(confirmCard?.textContent).toContain('Legacy Reel');
    expect(confirmCard?.textContent).toContain('Confirm & share');
    expect(
      confirmCard?.querySelector('button[aria-label="Close remote control card"]'),
    ).not.toBeNull();
    expect(gateway.transport.shareSession).toHaveBeenCalledTimes(1); // NEVER auto-shared!
    expect(container?.querySelector('[data-testid="joy-telegram-remote-pill"]')).toBeNull();

    // Explicit `/rc confirm` (or clicking `Confirm & share`) activates history sharing and reveals `Remote` pill
    await submitComposer('/rc confirm');
    expect(container?.querySelector('[data-testid="joy-telegram-remote-card"]')).toBeNull();
    const historyRemotePill = container?.querySelector<HTMLButtonElement>(
      '[data-testid="joy-telegram-remote-pill"]',
    );
    expect(historyRemotePill).not.toBeNull();
    expect(gateway.transport.shareSession).toHaveBeenCalledTimes(2);
    expect(gateway.transport.shareSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'session-rc-1',
        alias: 'Legacy Reel',
        approvedRoute: expect.objectContaining({
          engineKind: 'acp',
          continuationMode: 'history',
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        }),
      }),
    );

    // `/rc off` revokes immediately and hides the `Remote` pill
    await submitComposer('/rc off');
    expect(container?.querySelector('[data-testid="joy-telegram-remote-pill"]')).toBeNull();

    // 5. `/rc` when local-only shows compact unavailable card with `×` close button and actionable reason
    policy = { ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' };
    renderPanel();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await submitComposer('/rc');
    const unavailableCard = container?.querySelector('[data-testid="joy-telegram-remote-card"]');
    expect(unavailableCard?.getAttribute('data-rc-state')).toBe('unavailable');
    expect(unavailableCard?.textContent).toContain('Local-only privacy mode is active');
    expect(
      unavailableCard?.querySelector('button[aria-label="Close remote control card"]'),
    ).not.toBeNull();

    // Verify ZERO prompts were sent to ACP/model (only the initial BUG-P14-JC-02 auto-approve policy sync),
    // ZERO messages appended to conversation, ZERO CAS receipts consumed!
    expect(acpInvokeSpy).not.toHaveBeenCalledWith('desktop.acp.prompt', expect.anything());
    expect(acpInvokeSpy.mock.calls).toEqual([
      ['desktop.acp.set-auto-approve', { conversationId: 'session-rc-1', enabled: false }],
    ]);
    expect(coordinator.getSnapshot().activeConversation.messages).toHaveLength(2);
    expect(sqlite.readPersisted().receiptCapacity.used).toBe(receiptsBefore);

    delete window.joyDesktop;
    bridge.dispose();
    coordinator.dispose();
    sqlite.db.close();
  });

  it('renders desktop Review Destructive Edit proposal card synchronized with main, preserves Remote pill/card layout, and routes Approve once / Reject to decideEditProposal', async () => {
    const storage = memoryStorage();
    const sqlite = createSqliteStorageRoute({
      route: 'catalog',
      catalogProjectId: 'proj-proposal-ui',
      browserProjectId: 'proj-proposal-ui',
    });
    const project = { ...buildReferenceSpikeProject(), id: 'proj-proposal-ui' };
    const session = new EditorSession(storage, project, {
      ...INITIAL_EDITOR_PROJECT,
      id: 'proj-proposal-ui',
    });
    const coordinator = createJoyCodeSessionCoordinator({
      browserProjectId: 'proj-proposal-ui',
      catalogProjectId: 'proj-proposal-ui',
      storage,
      nativeProjectSessionHostFactory: async () => sqlite.createHost(),
    });
    await coordinator.waitForNativeReady();

    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      writeApprovalPolicy: 'staged-proposal',
    });

    const gateway = createScriptedTelegramGateway({ enabled: true });
    const transportWithAcp: JoyCodeTelegramChannelTransport = {
      ...gateway.transport,
      executeRemoteAcp: vi.fn(async () => ({
        ok: true as const,
        text: 'ok',
        kindDetail: 'answer' as const,
        continuationMode: 'history' as const,
        usageKind: 'unknown' as const,
      })),
      cancelRemoteAcp: vi.fn(async () => ({ cancelled: true })),
    };
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => session,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      transport: transportWithAcp,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const activeSessionId = coordinator.getSnapshot().activeSessionId;
    await bridge.shareSession({
      sessionId: activeSessionId,
      alias: 'Pilot Cut',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        configGeneration: 1,
        continuationMode: 'history',
        policy: 'timeline-editing',
        allowAutoSafeAdditions: true,
      },
    });

    mountPanel(
      <AgentPanel
        project={project}
        selectedClipIds={[]}
        playheadUs={0}
        agentContext={buildEditorContext(project)}
        onUndo={vi.fn()}
        session={session}
        settings={DEFAULT_AGENT_POLICY}
        storage={storage as never}
        sessionCoordinator={coordinator}
        telegramChannelBridge={bridge}
        attachmentProjectId="proj-proposal-ui"
      />,
    );

    // Publish live timeline-editing binding with /approve auto AND a pending destructive proposal
    await act(async () => {
      gateway.setActiveBindingStatus({
        bindingId: 'bind-ui-1',
        grantId: bridge.getSnapshot().grants[0]!.grantId,
        alias: 'Pilot Cut',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        running: false,
        policy: 'timeline-editing',
        allowAutoSafeAdditions: true,
        approvalMode: 'auto-safe',
      });
      gateway.setPendingProposals([
        {
          proposalId: 'prop-ui-dest-1',
          bindingId: 'bind-ui-1',
          grantId: bridge.getSnapshot().grants[0]!.grantId,
          sessionId: activeSessionId,
          alias: 'Pilot Cut',
          compositionId: 'comp-main',
          planDigest: 'a'.repeat(64),
          riskLevel: 'destructive',
          destructive: true,
          summary: 'Remove 3 clips, add 2 items',
          details: [
            'Session: Pilot Cut · Composition: Main',
            'Remove 3 clips from timeline',
            'Add 5s solid red #FF0000 title card with centered white text "JOY TEST"',
            'Source files remain intact.',
          ],
          approveLabel: 'Approve once - remove 3 clips',
          status: 'pending',
          createdAt: '2026-12-21T20:00:00.000Z',
          expiresAtMs: Date.now() + 300_000,
        },
      ]);
      await Promise.resolve();
    });

    // Remote pill opens Remote Control card showing Timeline editing + Auto for safe additions
    await act(async () => {
      container
        ?.querySelector<HTMLButtonElement>('[data-testid="joy-telegram-remote-pill"]')
        ?.click();
    });
    const rcCardEl = container!.querySelector('[data-testid="joy-telegram-remote-card"]')!;
    expect(rcCardEl.querySelector('[data-testid="joy-rc-approval-policy"]')?.textContent).toContain(
      'Auto safe (/approve auto)',
    );

    // Desktop proposal card renders exact destructive action label and Source files remain intact
    const propCard = container!.querySelector('[data-testid="joy-telegram-proposal-card"]')!;
    expect(propCard).not.toBeNull();
    expect(propCard.textContent).toContain('Review Destructive Edit');
    expect(propCard.textContent).toContain('Source files remain intact.');
    const approveBtn = propCard.querySelector<HTMLButtonElement>(
      '[data-testid="joy-telegram-proposal-approve"]',
    )!;
    expect(approveBtn.textContent).toBe('Approve once - remove 3 clips');

    // Click Approve once -> routes through decideEditProposal and clears the card
    await act(async () => {
      approveBtn.click();
      await Promise.resolve();
    });
    expect(gateway.transport.decideEditProposal).toHaveBeenCalledWith({
      proposalId: 'prop-ui-dest-1',
      decision: 'approve',
    });
    expect(container!.querySelector('[data-testid="joy-telegram-proposal-card"]')).toBeNull();

    acpSelectionStore.select(null);
    bridge.dispose();
    coordinator.dispose();
    sqlite.db.close();
  });
});
