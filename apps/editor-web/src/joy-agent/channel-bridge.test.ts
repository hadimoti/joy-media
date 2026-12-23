import { describe, expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import type {
  DesktopAcpBindingInspectionResult,
  DesktopTelegramApprovedAcpRoute,
  DesktopTelegramChannelOutcome,
  DesktopTelegramChannelRequest,
  DesktopTelegramRemoteAcpCancelRequest,
  DesktopTelegramRemoteAcpExecuteRequest,
  DesktopTelegramRemoteAcpExecuteResult,
  DesktopTelegramSessionGrant,
  DesktopTelegramStatus,
} from '../desktop-client.js';
import { EditorSession } from '../editor-session.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { createJoyCodeSessionProject } from '../joy-code-session-project.js';
import {
  mapContractProjectId,
  type JoyCodeProjectSessionNativeHost,
} from '../joy-code-session-native-adapter.js';
import type { JoyAgentEngineClient, JoyAgentRunIterator } from './engine-client.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type ByokSessionStatus,
  type JoyAgentSafeEvent,
} from './protocol.js';
import {
  createJoyCodeSessionCoordinator,
  type JoyCodeSessionCoordinator,
} from './session-coordinator.js';
import { acpSelectionStore } from './acp-selection-store.js';
import {
  createJoyCodeTelegramChannelBridge,
  isValidTelegramChannelRequest,
  type JoyCodeTelegramChannelTransport,
} from './channel-bridge.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function makeNativeHost(
  catalogProjectId: string,
  browserProjectId: string,
  initialRecord = createJoyCodeSessionProject(
    browserProjectId,
    'session-1',
    '2026-12-21T01:00:00.000Z',
  ),
): JoyCodeProjectSessionNativeHost & { readonly getUsedReceipts: () => number } {
  let stored = mapContractProjectId(initialRecord, catalogProjectId);
  let indexRevision = 'idx-0';
  let usedReceipts = 0;

  return {
    catalogProjectId,
    browserProjectId,
    getUsedReceipts: () => usedReceipts,
    async readProject() {
      return {
        status: 'ready',
        projectId: catalogProjectId,
        projectRevision: 'proj-rev-1',
        indexRevision,
        record: stored,
        receiptCapacity: { used: usedReceipts, limit: 256, remaining: 256 - usedReceipts },
      };
    },
    async commitProject(input) {
      if (input.expectedIndexRevision !== indexRevision) {
        return { status: 'stale', actualRevision: indexRevision };
      }
      stored = mapContractProjectId(input.record, catalogProjectId);
      indexRevision = input.indexRevision;
      usedReceipts += 1;
      return {
        status: 'committed',
        projectId: catalogProjectId,
        projectRevision: 'proj-rev-1',
        indexRevision,
        receiptCapacity: { used: usedReceipts, limit: 256, remaining: 256 - usedReceipts },
      };
    },
    async inspectCorruption() {
      return { projectRevision: 'proj-rev-1', result: { status: 'missing' } };
    },
    async recoverProject(input) {
      stored = mapContractProjectId(input.record, catalogProjectId);
      indexRevision = input.indexRevision;
      return { status: 'recovered', indexRevision };
    },
  };
}

function makeFakeTransport(
  options: {
    readonly available?: boolean;
    readonly initialStatus?: DesktopTelegramStatus;
    readonly initialGrants?: readonly DesktopTelegramSessionGrant[];
  } = {},
) {
  let currentStatus: DesktopTelegramStatus = options.initialStatus ?? {
    enabled: true,
    paused: false,
    connected: true,
    polling: true,
    localOnly: false,
    grantGeneration: 1,
    editorGeneration: 0,
    editorRegistered: false,
    bot: { id: '999', username: 'joy_test_bot', firstName: 'JOY Test Bot' },
    pairing: {
      confirmed: true,
      pairingId: 'pair-1',
      senderLabel: '@filmmaker',
      pairedAt: '2026-12-21T01:00:00.000Z',
      challenge: { status: 'idle' },
    },
    activeGrantCount: options.initialGrants?.length ?? 0,
  };
  let grants: DesktopTelegramSessionGrant[] = [...(options.initialGrants ?? [])];
  let editorGen = 0;
  const outcomes: DesktopTelegramChannelOutcome[] = [];
  const statusListeners = new Set<(status: DesktopTelegramStatus) => void>();
  const requestListeners = new Set<(request: DesktopTelegramChannelRequest) => void>();

  const registerEditor = vi.fn(async () => {
    editorGen += 1;
    currentStatus = { ...currentStatus, editorGeneration: editorGen, editorRegistered: true };
    return { ok: true as const, editorGeneration: editorGen };
  });
  const unregisterEditor = vi.fn(async () => true);
  const notifyLocalSwitch = vi.fn(async () => true);
  const sendOutcome = vi.fn(async (outcome: DesktopTelegramChannelOutcome) => {
    outcomes.push(outcome);
    return true;
  });

  const transport: JoyCodeTelegramChannelTransport = {
    isAvailable: () => options.available ?? true,
    getStatus: vi.fn(async () => currentStatus),
    subscribeStatus: (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribeRequests: (listener) => {
      requestListeners.add(listener);
      return () => requestListeners.delete(listener);
    },
    registerEditor,
    unregisterEditor,
    notifyLocalSwitch,
    sendOutcome,
    listGrants: vi.fn(async (scope) =>
      grants.filter(
        (g) =>
          g.status === 'active' &&
          g.catalogProjectId === scope.catalogProjectId &&
          g.timelineProjectId === scope.timelineProjectId,
      ),
    ),
    shareSession: vi.fn(async (input) => {
      currentStatus = { ...currentStatus, grantGeneration: currentStatus.grantGeneration + 1 };
      const record: DesktopTelegramSessionGrant = {
        ...input,
        profileId: 'profile-1',
        botId: '999',
        pairingId: currentStatus.pairing.pairingId ?? 'pair-1',
        grantGeneration: currentStatus.grantGeneration,
        status: 'active',
        createdAt: '2026-12-21T01:00:00.000Z',
        updatedAt: '2026-12-21T01:00:00.000Z',
      };
      grants = [...grants.filter((g) => g.sessionId !== input.sessionId), record];
      return record;
    }),
    revokeGrant: vi.fn(async (grantId) => {
      currentStatus = { ...currentStatus, grantGeneration: currentStatus.grantGeneration + 1 };
      const found = grants.some((g) => g.grantId === grantId);
      grants = grants.map((g) =>
        g.grantId === grantId ? { ...g, status: 'revoked' as const } : g,
      );
      return { revoked: found, status: currentStatus };
    }),
    setLocalOnly: vi.fn(async (localOnly) => {
      currentStatus = { ...currentStatus, localOnly };
      return currentStatus;
    }),
  };

  return {
    transport,
    outcomes,
    registerEditor,
    unregisterEditor,
    notifyLocalSwitch,
    sendOutcome,
    setGrants(next: DesktopTelegramSessionGrant[]) {
      grants = next;
    },
    emitStatus(next: DesktopTelegramStatus) {
      currentStatus = next;
      for (const listener of statusListeners) listener(next);
    },
    emitRequest(req: DesktopTelegramChannelRequest) {
      for (const listener of requestListeners) listener(req);
    },
  };
}

function makeEventIterator(
  runId: string,
  events: readonly Omit<
    JoyAgentSafeEvent,
    'protocolVersion' | 'runId' | 'runEpoch' | 'seq' | 'at'
  >[],
  delay?: Promise<void>,
): JoyAgentRunIterator {
  const list: JoyAgentSafeEvent[] = events.map((entry, idx) => ({
    protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
    runId,
    runEpoch: 1,
    seq: idx + 1,
    at: `2026-12-21T01:10:0${idx}.000Z`,
    ...entry,
  }));
  let idx = 0;
  return {
    run: { runId, epoch: 1 },
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (delay !== undefined && idx === 0) await delay;
      if (idx < list.length) return { value: list[idx++]!, done: false };
      return { value: undefined, done: true };
    },
    async return() {
      return { value: undefined, done: true };
    },
  };
}

const TESTED_STATUS: ByokSessionStatus = {
  provider: 'openai-compatible',
  modelId: 'gpt-test',
  capability: 'tool-loop',
};

function makeEngineClient(onStartRun?: (runId: string) => JoyAgentRunIterator): {
  readonly client: JoyAgentEngineClient;
  readonly cancel: ReturnType<typeof vi.fn>;
  readonly startRun: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn(async () => undefined);
  const startRun = vi.fn((request: { runId: string }) => {
    if (onStartRun !== undefined) return onStartRun(request.runId);
    return makeEventIterator(request.runId, [
      {
        phase: 'completed',
        result: { kind: 'answer', text: 'Cut the blue door opener to six seconds.' },
      },
    ]);
  });
  return {
    client: {
      getStatus: () => TESTED_STATUS,
      getConfiguredProfileId: () => 'conn-1',
      getMediaCapabilities: () => undefined,
      startRun,
      cancel,
    } as unknown as JoyAgentEngineClient,
    cancel,
    startRun,
  };
}

async function setupCoordinator(catalogProjectId = 'cat-a', browserProjectId = 'tl-a') {
  const storage = memoryStorage();
  const baseContract = createJoyCodeSessionProject(
    browserProjectId,
    'session-1',
    '2026-12-21T01:00:00.000Z',
  );
  const seeded = {
    ...baseContract,
    sessions: [
      {
        ...baseContract.sessions[0]!,
        title: 'Rough cut',
        draft: 'Desktop unsent draft',
        conversation: {
          ...baseContract.sessions[0]!.conversation,
          messages: [
            {
              id: 'm1',
              role: 'user' as const,
              body: 'Our opener is the blue door',
              createdAt: '2026-12-21T01:00:00.000Z',
            },
            {
              id: 'm2',
              role: 'assistant' as const,
              body: 'Noted.',
              createdAt: '2026-12-21T01:01:00.000Z',
            },
          ],
        },
      },
      {
        id: 'session-same-title',
        title: 'Rough cut',
        createdAt: '2026-12-21T01:02:00.000Z',
        updatedAt: '2026-12-21T01:02:00.000Z',
        draft: '',
        conversation: {
          version: 1 as const,
          id: 'session-same-title',
          status: 'draft' as const,
          messages: [],
          updatedAt: '2026-12-21T01:02:00.000Z',
        },
      },
      {
        id: 'session-archived',
        title: 'Archived cut',
        createdAt: '2026-12-21T01:03:00.000Z',
        updatedAt: '2026-12-21T01:03:00.000Z',
        archivedAt: '2026-12-21T01:04:00.000Z',
        draft: '',
        conversation: {
          version: 1 as const,
          id: 'session-archived',
          status: 'draft' as const,
          messages: [],
          updatedAt: '2026-12-21T01:03:00.000Z',
        },
      },
    ],
  };
  const nativeHost = makeNativeHost(catalogProjectId, browserProjectId, seeded);
  const coordinator = createJoyCodeSessionCoordinator({
    browserProjectId,
    catalogProjectId,
    storage,
    nativeProjectSessionHostFactory: async () => nativeHost,
  });
  await coordinator.waitForNativeReady();
  const editorSession = new EditorSession(
    memoryStorage(),
    { ...buildReferenceSpikeProject(), id: browserProjectId },
    { ...INITIAL_EDITOR_PROJECT, id: `vis-${browserProjectId}` },
  );
  return { coordinator, editorSession, nativeHost };
}

describe('JoyCode Telegram channel bridge (Task 5/6)', () => {
  it('stays completely dormant with zero IPC when Telegram is unavailable in browser mode', async () => {
    const { coordinator, editorSession } = await setupCoordinator();
    const fake = makeFakeTransport({ available: false });
    const { client } = makeEngineClient();

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      transport: fake.transport,
    });

    await Promise.resolve();
    expect(bridge.getSnapshot().available).toBe(false);
    expect(bridge.getSnapshot().registered).toBe(false);
    expect(fake.registerEditor).not.toHaveBeenCalled();
    expect(fake.sendOutcome).not.toHaveBeenCalled();
    bridge.dispose();
    coordinator.dispose();
  });

  it('isolates same-title, unshared, archived, and copied-project sessions and rejects stale editorGeneration', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-a', 'tl-a');
    const grants: DesktopTelegramSessionGrant[] = [
      {
        grantId: 'grant-a1',
        profileId: 'profile-1',
        botId: '999',
        pairingId: 'pair-1',
        catalogProjectId: 'cat-a',
        timelineProjectId: 'tl-a',
        sessionId: 'session-1',
        alias: 'Rough cut A',
        approvedRoute: {
          connectionId: 'conn-1',
          profileId: 'conn-1',
          provider: 'openai-compatible',
          modelId: 'gpt-test',
          modelLabel: 'gpt-test',
        },
        grantGeneration: 1,
        status: 'active',
        createdAt: '2026-12-21T01:00:00.000Z',
        updatedAt: '2026-12-21T01:00:00.000Z',
      },
      {
        grantId: 'grant-archived',
        profileId: 'profile-1',
        botId: '999',
        pairingId: 'pair-1',
        catalogProjectId: 'cat-a',
        timelineProjectId: 'tl-a',
        sessionId: 'session-archived',
        alias: 'Archived cut',
        approvedRoute: {
          connectionId: 'conn-1',
          profileId: 'conn-1',
          provider: 'openai-compatible',
          modelId: 'gpt-test',
          modelLabel: 'gpt-test',
        },
        grantGeneration: 1,
        status: 'active',
        createdAt: '2026-12-21T01:00:00.000Z',
        updatedAt: '2026-12-21T01:00:00.000Z',
      },
      {
        grantId: 'grant-copied-project',
        profileId: 'profile-1',
        botId: '999',
        pairingId: 'pair-1',
        catalogProjectId: 'cat-copy-b',
        timelineProjectId: 'tl-a',
        sessionId: 'session-1',
        alias: 'Copied folder project',
        approvedRoute: {
          connectionId: 'conn-1',
          profileId: 'conn-1',
          provider: 'openai-compatible',
          modelId: 'gpt-test',
          modelLabel: 'gpt-test',
        },
        grantGeneration: 1,
        status: 'active',
        createdAt: '2026-12-21T01:00:00.000Z',
        updatedAt: '2026-12-21T01:00:00.000Z',
      },
    ];
    const fake = makeFakeTransport({ initialGrants: grants });
    const { client } = makeEngineClient();

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      transport: fake.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    // LIST returns ONLY grant-a1 (excludes unshared same-title session, archived session, copied project)
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-list-1',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'list' },
    });
    expect(fake.outcomes.at(-1)).toEqual({
      version: 1,
      requestId: 'req-list-1',
      editorGeneration: 1,
      kind: 'session-list',
      sessions: [
        {
          grantId: 'grant-a1',
          alias: 'Rough cut A',
          modelLabel: 'gpt-test',
          policy: 'timeline-editing',
          allowAutoSafeAdditions: true,
        },
      ],
    });

    // Stale editorGeneration (two windows / old generation) is refused
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-stale-gen',
      editorGeneration: 99,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-a1' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-stale-gen',
      kind: 'refused',
      code: 'STALE_GENERATION',
    });

    // Selecting archived grant is refused
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-archived',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-archived' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-archived',
      kind: 'refused',
      code: 'SESSION_ARCHIVED',
    });

    // Selecting copied-project grant is refused
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-copied',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-copied-project' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-copied',
      kind: 'refused',
      code: 'GRANT_NOT_FOUND',
    });

    bridge.dispose();
    coordinator.dispose();
  });

  it('runs two-phase prompt-accepted -> prompt-completed, detaches on local switch, and blocks remote /stop on desktop runs', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-a', 'tl-a');
    const grant: DesktopTelegramSessionGrant = {
      grantId: 'grant-a1',
      profileId: 'profile-1',
      botId: '999',
      pairingId: 'pair-1',
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
      sessionId: 'session-1',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        profileId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
      grantGeneration: 1,
      status: 'active',
      createdAt: '2026-12-21T01:00:00.000Z',
      updatedAt: '2026-12-21T01:00:00.000Z',
    };
    const fake = makeFakeTransport({ initialGrants: [grant] });
    const { client } = makeEngineClient();

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getConfiguredProfileId: () => 'profile-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: fake.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    // Select grant-a1
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-1',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-a1' },
    });
    const selected = fake.outcomes.at(-1);
    expect(selected?.kind).toBe('selected');
    if (selected?.kind !== 'selected') throw new Error('Expected selected outcome');

    // Prompt emits prompt-accepted first, then prompt-completed
    const outcomesBeforePrompt = fake.outcomes.length;
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-prompt-1',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Shorten that opener.' },
    });
    const promptOutcomes = fake.outcomes.slice(outcomesBeforePrompt);
    expect(promptOutcomes.some((o) => o.kind === 'prompt-accepted')).toBe(true);
    expect(promptOutcomes.at(-1)).toMatchObject({
      requestId: 'req-prompt-1',
      kind: 'prompt-completed',
      bindingId: selected.bindingId,
      text: 'Cut the blue door opener to six seconds.',
      kindDetail: 'answer',
    });
    // Desktop draft stays intact
    expect(coordinator.getSnapshot().activeDraft).toBe('Desktop unsent draft');

    // Desktop run in progress: remote prompt returns DESKTOP_BUSY and remote /stop returns RUN_NOT_OWNED
    const scope = coordinator.getVerifiedScope()!;
    const desktopLease = coordinator.beginTurn(scope, 'desktop', 'desktop-req-1');
    expect(desktopLease.ok).toBe(true);
    if (!desktopLease.ok) throw new Error('Expected desktop lease');

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-busy',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Another prompt' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-busy',
      kind: 'refused',
      code: 'DESKTOP_BUSY',
    });

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-stop-desktop',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: {
        kind: 'stop',
        bindingId: selected.bindingId,
        runId: desktopLease.lease.runId,
        epoch: desktopLease.lease.epoch,
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-stop-desktop',
      kind: 'refused',
      code: 'RUN_NOT_OWNED',
    });
    expect(coordinator.isLeaseCurrent(desktopLease.lease)).toBe(true);
    coordinator.finish(desktopLease.lease, 'completed');

    // Local desktop session switch immediately auto-detaches the phone
    await coordinator.select(scope, 'session-same-title', 'desktop');
    expect(bridge.getSnapshot().binding).toBeUndefined();
    expect(fake.notifyLocalSwitch).toHaveBeenCalledTimes(1);

    bridge.dispose();
    coordinator.dispose();
  });

  it('suppresses delivery on mid-turn revocation while preserving saved user row and supports desktop Stop on remote run', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-a', 'tl-a');
    const grant: DesktopTelegramSessionGrant = {
      grantId: 'grant-a1',
      profileId: 'profile-1',
      botId: '999',
      pairingId: 'pair-1',
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
      sessionId: 'session-1',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        profileId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
      grantGeneration: 1,
      status: 'active',
      createdAt: '2026-12-21T01:00:00.000Z',
      updatedAt: '2026-12-21T01:00:00.000Z',
    };
    const fake = makeFakeTransport({ initialGrants: [grant] });

    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const { client } = makeEngineClient((runId) =>
      makeEventIterator(
        runId,
        [
          {
            phase: 'completed',
            result: { kind: 'answer', text: 'Late answer after revocation.' },
          },
        ],
        modelGate,
      ),
    );

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getConfiguredProfileId: () => 'profile-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: fake.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-a1' },
    });
    const selected = fake.outcomes.at(-1);
    if (selected?.kind !== 'selected') throw new Error('Expected selected outcome');

    const promptPromise = bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-mid-revoke',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Mid-turn prompt' },
    });

    await vi.waitFor(() => expect(bridge.getSnapshot().headerState.running).toBe(true));
    // Revoke grant mid-turn via desktop
    await bridge.revokeGrant('grant-a1');
    releaseModel();
    await promptPromise;

    // Must NEVER emit prompt-completed after revocation
    expect(fake.outcomes.some((o) => o.kind === 'prompt-completed')).toBe(false);
    // Saved user row remains preserved in local conversation history
    const savedBodies = coordinator.getSnapshot().activeConversation.messages.map((m) => m.body);
    expect(savedBodies).toContain('Mid-turn prompt');

    bridge.dispose();
    coordinator.dispose();
  });

  it('stops an active remote turn cleanly via the desktop Stop action without cancelling desktop runs', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-a', 'tl-a');
    const grant: DesktopTelegramSessionGrant = {
      grantId: 'grant-a1',
      profileId: 'profile-1',
      botId: '999',
      pairingId: 'pair-1',
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
      sessionId: 'session-1',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        profileId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
      grantGeneration: 1,
      status: 'active',
      createdAt: '2026-12-21T01:00:00.000Z',
      updatedAt: '2026-12-21T01:00:00.000Z',
    };
    const fake = makeFakeTransport({ initialGrants: [grant] });

    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const { client, cancel } = makeEngineClient((runId) =>
      makeEventIterator(runId, [{ phase: 'cancelled', errorCode: 'JOY_AGENT_ABORTED' }], modelGate),
    );

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getConfiguredProfileId: () => 'profile-1',
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: fake.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-stop',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-a1' },
    });
    const selected = fake.outcomes.at(-1);
    if (selected?.kind !== 'selected') throw new Error('Expected selected outcome');

    const promptPromise = bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-desktop-stop',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Long running prompt' },
    });

    await vi.waitFor(() => expect(bridge.getSnapshot().headerState.running).toBe(true));
    const stopped = bridge.stopActiveRemoteTurn();
    expect(stopped).toBe(true);
    releaseModel();
    await promptPromise;

    expect(cancel).toHaveBeenCalled();
    expect(bridge.getSnapshot().headerState.running).toBe(false);
    bridge.dispose();
    coordinator.dispose();
  });

  it('refuses same-modelId provider or connection switches pre-dispatch with MODEL_UNAVAILABLE, 0 provider calls, 0 saved rows, and 0 consumed receipts', async () => {
    const { coordinator, editorSession, nativeHost } = await setupCoordinator('cat-a', 'tl-a');
    const grant: DesktopTelegramSessionGrant = {
      grantId: 'grant-a1',
      profileId: 'profile-1',
      botId: '999',
      pairingId: 'pair-1',
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
      sessionId: 'session-1',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        profileId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
      grantGeneration: 1,
      status: 'active',
      createdAt: '2026-12-21T01:00:00.000Z',
      updatedAt: '2026-12-21T01:00:00.000Z',
    };
    const fake = makeFakeTransport({ initialGrants: [grant] });

    let liveStatus: ByokSessionStatus = {
      provider: 'openai-compatible',
      modelId: 'gpt-test',
      capability: 'tool-loop',
    };
    let liveConnectionId = 'conn-1';
    let liveProfileId = 'conn-1';
    const startRun = vi.fn();
    const client = {
      getStatus: () => liveStatus,
      getConfiguredProfileId: () => liveProfileId,
      getMediaCapabilities: () => undefined,
      startRun,
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getActiveConnectionRoute: () => ({
        connectionId: liveConnectionId,
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: fake.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-route',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-a1' },
    });
    const selected = fake.outcomes.at(-1);
    if (selected?.kind !== 'selected') throw new Error('Expected selected outcome');

    const receiptsBefore = nativeHost.getUsedReceipts();
    const rowsBefore = coordinator.getSnapshot().activeConversation.messages.length;

    // 1. Same modelId + same connectionId, but desktop switched provider
    liveStatus = {
      provider: 'openrouter',
      providerId: 'openrouter',
      modelId: 'gpt-test',
      capability: 'tool-loop',
    };
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-provider-switch',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Same model, other provider' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-provider-switch',
      kind: 'refused',
      code: 'MODEL_UNAVAILABLE',
    });

    // 2. Same modelId + same provider, but desktop switched connectionId
    liveStatus = {
      provider: 'openai-compatible',
      modelId: 'gpt-test',
      capability: 'tool-loop',
    };
    liveConnectionId = 'conn-other';
    liveProfileId = 'conn-other';
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-conn-switch',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: {
        kind: 'prompt',
        bindingId: selected.bindingId,
        text: 'Same model, other connection',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-conn-switch',
      kind: 'refused',
    });
    expect(['MODEL_UNAVAILABLE', 'NO_ACTIVE_BINDING']).toContain(
      (fake.outcomes.at(-1) as { code?: string })?.code,
    );

    expect(startRun).not.toHaveBeenCalled();
    expect(nativeHost.getUsedReceipts()).toBe(receiptsBefore);
    expect(coordinator.getSnapshot().activeConversation.messages).toHaveLength(rowsBefore);

    bridge.dispose();
    coordinator.dispose();
  });

  it('keeps remote turn admission fenced across stop until Stage 2 finishes', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-a', 'tl-a');
    const grant: DesktopTelegramSessionGrant = {
      grantId: 'grant-a1',
      profileId: 'profile-1',
      botId: '999',
      pairingId: 'pair-1',
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
      sessionId: 'session-1',
      alias: 'Rough cut',
      approvedRoute: {
        connectionId: 'conn-1',
        profileId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
      grantGeneration: 1,
      status: 'active',
      createdAt: '2026-12-21T01:00:00.000Z',
      updatedAt: '2026-12-21T01:00:00.000Z',
    };
    const fake = makeFakeTransport({ initialGrants: [grant] });

    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let callCount = 0;
    const { client, startRun } = makeEngineClient((runId) => {
      callCount += 1;
      if (callCount === 1) {
        return makeEventIterator(
          runId,
          [{ phase: 'cancelled', errorCode: 'JOY_AGENT_ABORTED' }],
          firstTurnGate,
        );
      }
      return makeEventIterator(runId, [
        { phase: 'completed', result: { kind: 'answer', text: 'Second turn reply.' } },
      ]);
    });

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: fake.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-fence',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-a1' },
    });
    const selected = fake.outcomes.at(-1);
    if (selected?.kind !== 'selected') throw new Error('Expected selected outcome');

    const turn1Promise = bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-turn-1',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'First prompt' },
    });

    await vi.waitFor(() => expect(bridge.getSnapshot().binding?.activeRun).toBeDefined());
    const activeRun = bridge.getSnapshot().binding!.activeRun!;

    // Stop from Telegram while Stage 2 has not yet unwound.
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-stop-1',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: {
        kind: 'stop',
        bindingId: selected.bindingId,
        runId: activeRun.runId,
        epoch: activeRun.epoch,
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-stop-1',
      kind: 'stopped',
    });
    // Admission fence MUST remain active until Stage 2 finishes!
    expect(bridge.getSnapshot().binding?.activeRun).toBeDefined();

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-turn-2-too-early',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Concurrent prompt' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-turn-2-too-early',
      kind: 'refused',
      code: 'REMOTE_BUSY',
    });
    expect(startRun).toHaveBeenCalledTimes(1);

    // Release Stage 2; fence clears and subsequent prompt succeeds.
    releaseFirstTurn();
    await turn1Promise;
    expect(bridge.getSnapshot().binding?.activeRun).toBeUndefined();
    expect(bridge.getSnapshot().headerState.running).toBe(false);

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-turn-3-after-settle',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Follow-up after settle' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-turn-3-after-settle',
      kind: 'prompt-completed',
      text: 'Second turn reply.',
    });

    bridge.dispose();
    coordinator.dispose();
  });

  it('R2: rejects stale visible route when engine profile switches pre-dispatch or mid-Stage-1 save, rejects legacy unpinned grants, and completes once on valid route', async () => {
    const { coordinator, editorSession, nativeHost } = await setupCoordinator('cat-a', 'tl-a');
    let actualProfileId: string | undefined = 'conn-1';
    const liveStatus: ByokSessionStatus = {
      provider: 'openai-compatible',
      modelId: 'gpt-test',
      capability: 'tool-loop',
    };
    const { client, startRun } = makeEngineClient();
    client.getStatus = () => liveStatus;
    client.getConfiguredProfileId = () => actualProfileId;

    const legacyGrant: DesktopTelegramSessionGrant = {
      grantId: 'grant-legacy-no-profile',
      profileId: 'profile-1',
      botId: '999',
      pairingId: 'pair-1',
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
      sessionId: 'session-1',
      alias: 'Legacy unpinned',
      approvedRoute: {
        connectionId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
      grantGeneration: 1,
      status: 'active',
      createdAt: '2026-12-21T01:00:00.000Z',
      updatedAt: '2026-12-21T01:00:00.000Z',
    };
    const validGrant: DesktopTelegramSessionGrant = {
      ...legacyGrant,
      grantId: 'grant-pinned',
      alias: 'Pinned route',
      approvedRoute: {
        connectionId: 'conn-1',
        profileId: 'conn-1',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        modelLabel: 'gpt-test',
      },
    };
    const fake = makeFakeTransport({ initialGrants: [legacyGrant, validGrant] });

    // Intentionally keep visible activeConnectionRoute STALE at conn-1 while engine switches!
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => client,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getActiveConnectionRoute: () => ({
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      }),
      transport: fake.transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    // 1. Ambiguous legacy grant missing approvedRoute.profileId is refused on select
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-legacy',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-legacy-no-profile' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-sel-legacy',
      kind: 'refused',
      code: 'MODEL_UNAVAILABLE',
    });

    // 2. Select valid pinned grant while engine is conn-1
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-valid',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-pinned' },
    });
    const selected1 = fake.outcomes.at(-1);
    expect(selected1?.kind).toBe('selected');
    if (selected1?.kind !== 'selected') throw new Error('expected selected');

    // 3. Initial mismatch: switch engine profile conn-1 -> conn-2 while visible route/provider/model stay unchanged
    const receiptsBefore = nativeHost.getUsedReceipts();
    const rowsBefore = coordinator.getSnapshot().activeConversation.messages.length;
    actualProfileId = 'conn-2';
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-mismatch-pre',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: {
        kind: 'prompt',
        bindingId: selected1.bindingId,
        text: 'Should never save or dispatch',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-mismatch-pre',
      kind: 'refused',
      code: 'MODEL_UNAVAILABLE',
    });
    expect(startRun).toHaveBeenCalledTimes(0);
    expect(nativeHost.getUsedReceipts()).toBe(receiptsBefore);
    expect(coordinator.getSnapshot().activeConversation.messages).toHaveLength(rowsBefore);
    // Stale mobile binding is withdrawn on mismatch!
    expect(bridge.getSnapshot().binding).toBeUndefined();

    // 4. Switch back to conn-1 and verify valid shared route completes once (not a blanket refusal!)
    actualProfileId = 'conn-1';
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-valid-2',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'select', grantId: 'grant-pinned' },
    });
    const selected2 = fake.outcomes.at(-1);
    expect(selected2?.kind).toBe('selected');
    if (selected2?.kind !== 'selected') throw new Error('expected selected');

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-valid-ok',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: { kind: 'prompt', bindingId: selected2.bindingId, text: 'Valid route question' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-valid-ok',
      kind: 'prompt-completed',
      text: 'Cut the blue door opener to six seconds.',
    });
    expect(startRun).toHaveBeenCalledTimes(1);

    // 5. Switch engine profile DURING Stage 1 save (visible route unchanged): zero dispatch, committed user row preserved as interrupted, replay blocked!
    const origCommit = nativeHost.commitProject.bind(nativeHost);
    let flippedDuringStage1 = false;
    nativeHost.commitProject = async (input) => {
      const res = await origCommit(input);
      if (!flippedDuringStage1) {
        flippedDuringStage1 = true;
        actualProfileId = 'conn-2';
      }
      return res;
    };

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-mid-save-switch',
      editorGeneration: 1,
      grantGeneration: 1,
      intent: {
        kind: 'prompt',
        bindingId: selected2.bindingId,
        text: 'Prompt during profile switch',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-mid-save-switch',
      kind: 'refused',
      code: 'MODEL_UNAVAILABLE',
    });
    // Zero extra model calls!
    expect(startRun).toHaveBeenCalledTimes(1);
    const msgsAfterMidSwitch = coordinator.getSnapshot().activeConversation.messages;
    expect(
      msgsAfterMidSwitch.some(
        (m) => m.role === 'user' && m.body === 'Prompt during profile switch',
      ),
    ).toBe(true);
    expect(
      msgsAfterMidSwitch.some(
        (m) => m.role === 'assistant' && m.body.includes('Turn interrupted before dispatch'),
      ),
    ).toBe(true);
    expect(coordinator.getSnapshot().autoResubmitBlocked).toBe(true);
    expect(bridge.getSnapshot().binding).toBeUndefined();

    // 6. Unavailable profile cannot share
    actualProfileId = undefined;
    expect(
      await bridge.shareSession({
        sessionId: 'session-1',
        alias: 'Should refuse',
        approvedRoute: {
          connectionId: 'conn-1',
          profileId: 'conn-1',
          provider: 'openai-compatible',
          modelId: 'gpt-test',
          modelLabel: 'gpt-test',
        },
      }),
    ).toBeNull();

    bridge.dispose();
    coordinator.dispose();
  });

  it('supports Qwen ACP exact & history continuation with zero saved provider profiles, dock hidden, scoped cancel, live drift invalidation, and no legacy ACP inference', async () => {
    const { coordinator, editorSession, nativeHost } = await setupCoordinator('cat-a', 'tl-a');
    const acpListeners = new Set<() => void>();
    let liveAcpSelection: {
      readonly agentId: string;
      readonly modelOptionId?: string;
      readonly reasoningEffort?: string;
    } | null = {
      agentId: 'qwen',
      modelOptionId: 'qwen3.8-flash',
    };
    const setLiveAcp = (next: typeof liveAcpSelection): void => {
      liveAcpSelection = next;
      for (const listener of acpListeners) listener();
    };

    const executeCalls: DesktopTelegramRemoteAcpExecuteRequest[] = [];
    const cancelCalls: DesktopTelegramRemoteAcpCancelRequest[] = [];
    let nextExecuteBehavior:
      | ((
          req: DesktopTelegramRemoteAcpExecuteRequest,
        ) => Promise<DesktopTelegramRemoteAcpExecuteResult>)
      | undefined = undefined;

    const fake = makeFakeTransport();
    const inspectAcpBinding = vi.fn(async (): Promise<DesktopAcpBindingInspectionResult> => ({
      agentId: 'qwen',
      adapterKind: 'cli-stream-json',
      continuationMode: 'exact',
      bindingRefId: 'bindref-qwen-exact',
      bindingRevision: 1,
      configGeneration: 1,
      modelId: 'qwen3.8-flash',
      supportsRemotePlanOnly: true,
      exactResumeSupported: true,
      historyContinuationSupported: true,
    }));
    const executeRemoteAcp = vi.fn(async (req: DesktopTelegramRemoteAcpExecuteRequest) => {
      executeCalls.push(req);
      if (nextExecuteBehavior !== undefined) {
        return nextExecuteBehavior(req);
      }
      return {
        ok: true as const,
        text:
          req.historyContextText !== undefined
            ? 'History Qwen reply: blue door.'
            : 'Exact Qwen reply: blue door.',
        kindDetail: 'answer' as const,
        continuationMode: (req.historyContextText !== undefined ? 'history' : 'exact') as
          'exact' | 'history',
        bindingRefId: 'bindref-qwen-exact',
        bindingRevision: 2,
        modelId: 'qwen3.8-flash',
        usageKind: 'unknown' as const,
      };
    });
    const cancelRemoteAcp = vi.fn(async (req: DesktopTelegramRemoteAcpCancelRequest) => {
      cancelCalls.push(req);
      return { cancelled: true };
    });

    const acpTransport: JoyCodeTelegramChannelTransport = {
      ...fake.transport,
      inspectAcpBinding,
      executeRemoteAcp,
      cancelRemoteAcp,
    };

    let currentSettings = { ...DEFAULT_AGENT_POLICY };

    // ZERO engine client (no saved provider profiles, no Active/Creative slots, AgentPanel unmounted!)
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => currentSettings,
      getAcpSelection: () => liveAcpSelection,
      subscribeAcpSelection: (listener) => {
        acpListeners.add(listener);
        return () => acpListeners.delete(listener);
      },
      transport: acpTransport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    // 1. Inspect binding scopes automatically to current verified native project
    const inspected = await bridge.inspectAcpBinding({
      sessionId: 'session-1',
      agentId: 'qwen',
      modelId: 'qwen3.8-flash',
    });
    expect(inspected?.continuationMode).toBe('exact');
    expect(inspectAcpBinding).toHaveBeenCalledWith({
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
      sessionId: 'session-1',
      conversationId: 'session-1',
      agentId: 'qwen',
      modelId: 'qwen3.8-flash',
    });

    // 2. Share session with ACP exact route succeeds with zero provider profiles
    const exactAcpRoute: DesktopTelegramApprovedAcpRoute = {
      engineKind: 'acp',
      acpAgentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      modelLabel: 'Qwen Code · Qwen3.8-Flash',
      configGeneration: 1,
      bindingRefId: 'bindref-qwen-exact',
      bindingRevision: 1,
      continuationMode: 'exact',
      policy: 'replies-only',
    };
    const sharedExact = await bridge.shareSession({
      sessionId: 'session-1',
      alias: 'Rough cut Qwen',
      approvedRoute: exactAcpRoute,
    });
    expect(sharedExact).not.toBeNull();
    const grantGen1 = bridge.getSnapshot().grantGeneration;

    // 3. /sessions list & select include routeKind: 'acp' and continuationMode: 'exact'
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-list',
      editorGeneration: 1,
      grantGeneration: grantGen1,
      intent: { kind: 'list' },
    });
    expect(fake.outcomes.at(-1)).toEqual({
      version: 1,
      requestId: 'req-acp-list',
      editorGeneration: 1,
      kind: 'session-list',
      sessions: [
        {
          grantId: sharedExact!.grantId,
          alias: 'Rough cut Qwen',
          modelLabel: 'Qwen Code · Qwen3.8-Flash',
          routeKind: 'acp',
          continuationMode: 'exact',
        },
      ],
    });

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-sel',
      editorGeneration: 1,
      grantGeneration: grantGen1,
      intent: { kind: 'select', grantId: sharedExact!.grantId },
    });
    const selectedExact = fake.outcomes.at(-1);
    expect(selectedExact).toMatchObject({
      kind: 'selected',
      alias: 'Rough cut Qwen',
      routeKind: 'acp',
      continuationMode: 'exact',
    });
    if (selectedExact?.kind !== 'selected') throw new Error('expected selected');

    // 4. Exact prompt executes through authorized remote ACP broker (NO historyContextText), preserves draft
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-prompt-exact',
      editorGeneration: 1,
      grantGeneration: grantGen1,
      intent: { kind: 'prompt', bindingId: selectedExact.bindingId, text: 'Recall our opener.' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-acp-prompt-exact',
      kind: 'prompt-completed',
      text: 'Exact Qwen reply: blue door.',
    });
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]!.historyContextText).toBeUndefined();
    expect(coordinator.getSnapshot().activeDraft).toBe('Desktop unsent draft');
    expect(coordinator.getSnapshot().activeConversation.messages.map((m) => m.body)).toContain(
      'Exact Qwen reply: blue door.',
    );

    // 5. Local-only policy blocks ACP prompt with 0 broker calls
    currentSettings = { ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' };
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-local-only',
      editorGeneration: 1,
      grantGeneration: grantGen1,
      intent: { kind: 'prompt', bindingId: selectedExact.bindingId, text: 'Blocked in local-only' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-acp-local-only',
      kind: 'refused',
      code: 'LOCAL_ONLY_POLICY',
    });
    expect(executeCalls).toHaveLength(1);
    currentSettings = { ...DEFAULT_AGENT_POLICY };

    // 6. Live ACP model drift immediately detaches the active binding via subscribeAcpSelection
    setLiveAcp({ agentId: 'qwen', modelOptionId: 'qwen4-max' });
    expect(bridge.getSnapshot().binding).toBeUndefined();
    expect(fake.notifyLocalSwitch).toHaveBeenCalled();

    // Re-selecting with drifted model refuses with MODEL_UNAVAILABLE and 0 broker calls
    const receiptsBeforeDrift = nativeHost.getUsedReceipts();
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-sel-drift',
      editorGeneration: 1,
      grantGeneration: grantGen1,
      intent: { kind: 'select', grantId: sharedExact!.grantId },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-acp-sel-drift',
      kind: 'refused',
      code: 'MODEL_UNAVAILABLE',
    });
    expect(nativeHost.getUsedReceipts()).toBe(receiptsBeforeDrift);

    // 7. History mode share & prompt sends bounded screened context (no draft) + /stop cancels remote ACP run
    setLiveAcp({ agentId: 'qwen', modelOptionId: 'qwen3.8-flash' });
    const historyAcpRoute: DesktopTelegramApprovedAcpRoute = {
      engineKind: 'acp',
      acpAgentId: 'qwen',
      adapterKind: 'cli-stream-json',
      modelId: 'qwen3.8-flash',
      modelLabel: 'Qwen Code · Qwen3.8-Flash',
      configGeneration: 1,
      continuationMode: 'history',
      policy: 'replies-only',
    };
    const sharedHistory = await bridge.shareSession({
      sessionId: 'session-1',
      alias: 'Rough cut History',
      approvedRoute: historyAcpRoute,
    });
    expect(sharedHistory).not.toBeNull();
    const grantGen2 = bridge.getSnapshot().grantGeneration;

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-sel-hist',
      editorGeneration: 1,
      grantGeneration: grantGen2,
      intent: { kind: 'select', grantId: sharedHistory!.grantId },
    });
    const selectedHist = fake.outcomes.at(-1);
    if (selectedHist?.kind !== 'selected') throw new Error('expected selected history');
    expect(selectedHist.continuationMode).toBe('history');

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-prompt-hist',
      editorGeneration: 1,
      grantGeneration: grantGen2,
      intent: { kind: 'prompt', bindingId: selectedHist.bindingId, text: 'Use history mode' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-acp-prompt-hist',
      kind: 'prompt-completed',
      text: 'History Qwen reply: blue door.',
    });
    expect(executeCalls).toHaveLength(2);
    expect(executeCalls[1]!.historyContextText).toContain('Our opener is the blue door');
    expect(executeCalls[1]!.historyContextText).not.toContain('Desktop unsent draft');

    // 8. In-flight /stop routes to cancelRemoteAcp with exact correlation
    let releaseCancelledRun!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancelledRun = resolve;
    });
    nextExecuteBehavior = async () => {
      await cancelGate;
      return {
        ok: false,
        code: 'CANCELLED',
        message: 'Stopped by user.',
        dispatchStarted: true,
      };
    };
    const slowPromptPromise = bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-slow',
      editorGeneration: 1,
      grantGeneration: grantGen2,
      intent: { kind: 'prompt', bindingId: selectedHist.bindingId, text: 'Slow ACP turn' },
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().binding?.activeRun).toBeDefined());
    const activeRun = bridge.getSnapshot().binding!.activeRun!;

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-acp-stop',
      editorGeneration: 1,
      grantGeneration: grantGen2,
      intent: {
        kind: 'stop',
        bindingId: selectedHist.bindingId,
        runId: activeRun.runId,
        epoch: activeRun.epoch,
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-acp-stop',
      kind: 'stopped',
    });
    expect(cancelCalls).toHaveLength(1);
    expect(cancelCalls[0]).toEqual({
      version: 1,
      requestId: 'req-acp-slow',
      editorGeneration: 1,
      bindingId: selectedHist.bindingId,
      runId: activeRun.runId,
      epoch: activeRun.epoch,
    });
    releaseCancelledRun();
    await slowPromptPromise;
    nextExecuteBehavior = undefined;

    // 9. Legacy engine grant is NEVER inferred as ACP while Qwen ACP is active
    fake.setGrants([
      {
        grantId: 'grant-legacy-engine',
        profileId: 'profile-1',
        botId: '999',
        pairingId: 'pair-1',
        catalogProjectId: 'cat-a',
        timelineProjectId: 'tl-a',
        sessionId: 'session-1',
        alias: 'Legacy Engine Grant',
        approvedRoute: {
          connectionId: 'conn-1',
          profileId: 'conn-1',
          provider: 'openai-compatible',
          modelId: 'qwen3.8-flash',
          modelLabel: 'qwen3.8-flash',
        },
        grantGeneration: grantGen2,
        status: 'active',
        createdAt: '2026-12-21T01:00:00.000Z',
        updatedAt: '2026-12-21T01:00:00.000Z',
      },
    ]);
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-legacy-while-acp',
      editorGeneration: 1,
      grantGeneration: grantGen2,
      intent: { kind: 'select', grantId: 'grant-legacy-engine' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-legacy-while-acp',
      kind: 'refused',
      code: 'MODEL_UNAVAILABLE',
    });

    bridge.dispose();
    coordinator.dispose();
  });

  it('promotes a history-mode ACP live binding to exact in place after turn #1 (turn #2 sends no history) and maps broker BUSY to DESKTOP_BUSY', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-a', 'tl-a');
    const liveAcpSelection = {
      agentId: 'qwen',
      modelOptionId: 'qwen3.8-flash',
    };

    const executeCalls: DesktopTelegramRemoteAcpExecuteRequest[] = [];
    let forceBusy = false;

    const fake = makeFakeTransport();
    const executeRemoteAcp = vi.fn(
      async (
        req: DesktopTelegramRemoteAcpExecuteRequest,
      ): Promise<DesktopTelegramRemoteAcpExecuteResult> => {
        executeCalls.push(req);
        if (forceBusy) {
          return {
            ok: false,
            code: 'BUSY',
            message: 'Another turn is already active for this ACP session.',
            dispatchStarted: false,
          };
        }
        return {
          ok: true,
          text:
            executeCalls.length === 1
              ? 'Turn 1 promoted to exact.'
              : 'Turn 2 resumed exact without history.',
          kindDetail: 'answer',
          continuationMode: 'exact',
          bindingRefId: 'bindref-promoted-1',
          bindingRevision: executeCalls.length,
          modelId: 'qwen3.8-flash',
          usageKind: 'unknown',
        };
      },
    );
    const cancelRemoteAcp = vi.fn(async () => ({ cancelled: true }));

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => liveAcpSelection,
      transport: {
        ...fake.transport,
        executeRemoteAcp,
        cancelRemoteAcp,
      },
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const sharedHistory = await bridge.shareSession({
      sessionId: 'session-1',
      alias: 'Legacy Qwen',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        configGeneration: 1,
        continuationMode: 'history',
        policy: 'replies-only',
      },
    });
    expect(sharedHistory).not.toBeNull();
    const grantGen = bridge.getSnapshot().grantGeneration;

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-promote',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'select', grantId: sharedHistory!.grantId },
    });
    const selected = fake.outcomes.at(-1);
    if (selected?.kind !== 'selected') throw new Error('Expected selected outcome');
    expect(selected.continuationMode).toBe('history');

    // Phone turn #1 runs in history mode (sends screened prior history) and main promotes it to exact.
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-turn1-history',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'First phone turn' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-turn1-history',
      kind: 'prompt-completed',
      text: 'Turn 1 promoted to exact.',
    });
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]!.historyContextText).toContain('Our opener is the blue door');

    // Live binding MUST remain attached (same bindingId) and upgraded in place to exact + bindingRefId/Rev!
    const snapAfterTurn1 = bridge.getSnapshot();
    expect(snapAfterTurn1.binding?.bindingId).toBe(selected.bindingId);
    expect(snapAfterTurn1.binding?.approvedRoute).toMatchObject({
      engineKind: 'acp',
      continuationMode: 'exact',
      bindingRefId: 'bindref-promoted-1',
      bindingRevision: 1,
    });
    expect(
      snapAfterTurn1.grants.find((g) => g.grantId === sharedHistory!.grantId)?.approvedRoute,
    ).toMatchObject({
      engineKind: 'acp',
      continuationMode: 'exact',
      bindingRefId: 'bindref-promoted-1',
      bindingRevision: 1,
    });

    // Phone turn #2 on the SAME bindingId executes directly in exact mode (NO historyContextText!).
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-turn2-exact',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Second phone turn' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-turn2-exact',
      kind: 'prompt-completed',
      text: 'Turn 2 resumed exact without history.',
    });
    expect(executeCalls).toHaveLength(2);
    expect(executeCalls[1]!.historyContextText).toBeUndefined();
    expect(bridge.getSnapshot().binding?.approvedRoute).toMatchObject({
      continuationMode: 'exact',
      bindingRefId: 'bindref-promoted-1',
      bindingRevision: 2,
    });

    // Broker BUSY maps cleanly to DESKTOP_BUSY without detaching the live binding.
    forceBusy = true;
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-turn3-busy',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'While session busy' },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      requestId: 'req-turn3-busy',
      kind: 'refused',
      code: 'DESKTOP_BUSY',
    });
    expect(bridge.getSnapshot().binding?.bindingId).toBe(selected.bindingId);

    bridge.dispose();
    coordinator.dispose();
  });

  it('executes /model (same-agent only + no detach), /effort, real /compact reduction, isolated /btw, and /rename cleanly on channel-bridge', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-ctrl', 'tl-ctrl');
    const verifiedScope = coordinator.getVerifiedScope()!;
    // Seed 4 realistic multi-sentence messages + unsent draft so real compaction genuinely reduces tokens!
    const detailPad =
      'Detailed diagnostic log confirming discount calculation inputs, test assertions, stack trace lines, and file hashes across src/calc.js and test/calc.test.js. '.repeat(
        4,
      );
    for (let i = 1; i <= 2; i++) {
      const turn = coordinator.beginTurn(verifiedScope, 'desktop', `seed-req-${i}`);
      if (!turn.ok) throw new Error('beginTurn failed');
      coordinator.append(turn.lease, {
        role: 'user',
        body: `Seed user turn ${i}: remember project detail ALPHA_${i}. ${detailPad}`,
      });
      coordinator.append(turn.lease, {
        role: 'assistant',
        body: `Noted ALPHA_${i}. Verified calculator discount calculation across src/calc.js. ${detailPad}`,
      });
      coordinator.finish(turn.lease, 'completed');
    }
    coordinator.noteDraftInput('Keep this unsent draft intact');
    await coordinator.flushNativeCommits();

    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      reasoningEffort: 'medium',
      writeApprovalPolicy: 'staged-proposal',
    });

    const btwCalls: DesktopTelegramRemoteAcpExecuteRequest[] = [];
    const fake = makeFakeTransport();
    const transport: JoyCodeTelegramChannelTransport = {
      ...fake.transport,
      executeRemoteAcp: async (req) => {
        btwCalls.push(req);
        return {
          ok: true,
          text: 'Isolated BTW reply: calculator lives in src/calc.js.',
          kindDetail: 'answer',
          continuationMode: 'exact',
          usageKind: 'unknown',
        };
      },
      cancelRemoteAcp: async () => ({ cancelled: true }),
    };

    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const activeSessionId = coordinator.getSnapshot().activeSessionId;
    const shared = await bridge.shareSession({
      sessionId: activeSessionId,
      alias: 'Coding Session',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        effort: 'medium',
        configGeneration: 1,
        continuationMode: 'exact',
        bindingRefId: 'bindref-ctrl-1',
        bindingRevision: 1,
        policy: 'timeline-editing',
        allowAutoSafeAdditions: true,
      },
    });
    expect(shared).not.toBeNull();
    const grantGen = bridge.getSnapshot().grantGeneration;

    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-ctrl',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'select', grantId: shared!.grantId },
    });
    const selected = fake.outcomes.at(-1) as Extract<
      DesktopTelegramChannelOutcome,
      { readonly kind: 'selected' }
    >;
    expect(selected.kind).toBe('selected');

    // 1. Cross-provider /model is refused and keeps current selection intact
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-bad-model',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: {
        kind: 'control',
        bindingId: selected.bindingId,
        action: 'set-model',
        value: 'claude-opus-4',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({ kind: 'refused', code: 'MODEL_UNAVAILABLE' });
    expect(acpSelectionStore.getSnapshot()?.modelOptionId).toBe('qwen3.8-flash');

    // 2. Same-agent /model updates desktop acpSelectionStore & live binding WITHOUT detaching!
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-good-model',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: {
        kind: 'control',
        bindingId: selected.bindingId,
        action: 'set-model',
        value: 'qwen4-max',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      kind: 'control-result',
      updatedModelId: 'qwen4-max',
      updatedContinuationMode: 'history',
    });
    expect(acpSelectionStore.getSnapshot()?.modelOptionId).toBe('qwen4-max');
    expect(bridge.getSnapshot().binding?.bindingId).toBe(selected.bindingId);

    // 3. /effort updates desktop acpSelectionStore & live binding WITHOUT detaching!
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-effort',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: {
        kind: 'control',
        bindingId: selected.bindingId,
        action: 'set-effort',
        value: 'high',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      kind: 'control-result',
      updatedEffort: 'high',
    });
    expect(acpSelectionStore.getSnapshot()?.reasoningEffort).toBe('high');
    expect(bridge.getSnapshot().binding?.bindingId).toBe(selected.bindingId);

    // 4. Real /compact reduces messages/tokens via compactClosedContextChains
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-compact',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'control', bindingId: selected.bindingId, action: 'compact' },
    });
    const compOut = fake.outcomes.at(-1) as Extract<
      DesktopTelegramChannelOutcome,
      { readonly kind: 'control-result' }
    >;
    expect(compOut.kind).toBe('control-result');
    expect(compOut.text).toContain('Compacted JOY history: 6 -> 3 messages');
    const tokMatch = /~(\d+) -> ~(\d+) est\. tokens/.exec(compOut.text);
    expect(tokMatch).not.toBeNull();
    expect(Number(tokMatch![2])).toBeLessThan(Number(tokMatch![1]));

    // 5. /btw answers cleanly with ZERO main conversation pollution and ZERO draft change!
    const msgCountBeforeBtw = coordinator.getSnapshot().activeConversation.messages.length;
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-btw',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: {
        kind: 'control',
        bindingId: selected.bindingId,
        action: 'btw',
        value: '[BTW side question] Where is calc.js?',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      kind: 'control-result',
      action: 'btw',
      text: 'Isolated BTW reply: calculator lives in src/calc.js.',
    });
    expect(btwCalls).toHaveLength(1);
    expect(coordinator.getSnapshot().activeConversation.messages.length).toBe(msgCountBeforeBtw);
    expect(coordinator.getLiveDraft().text).toBe('Keep this unsent draft intact');

    // 6. /rename updates session title on desktop & binding alias
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-rename',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: {
        kind: 'control',
        bindingId: selected.bindingId,
        action: 'rename',
        value: 'Calc Fix',
      },
    });
    expect(fake.outcomes.at(-1)).toMatchObject({
      kind: 'control-result',
      updatedAlias: 'Calc Fix',
    });
    expect(bridge.getSnapshot().binding?.alias).toBe('Calc Fix');

    acpSelectionStore.select(null);
    bridge.dispose();
    coordinator.dispose();
  });

  it('Fix 1 (Stale /undo): binds timeline confirmation to exact history entry and head, blocks same-label replacement / no-op / failed save, and allows fresh single-use undo', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-undo-1', 'tl-undo-1');
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      reasoningEffort: 'medium',
      writeApprovalPolicy: 'staged-proposal',
    });
    const fake = makeFakeTransport();
    const transport: JoyCodeTelegramChannelTransport = {
      ...fake.transport,
      executeRemoteAcp: async () => ({
        ok: true,
        text: 'OK',
        kindDetail: 'answer',
        continuationMode: 'exact',
        usageKind: 'unknown',
      }),
      cancelRemoteAcp: async () => ({ cancelled: true }),
    };
    let undoMode: 'real' | 'noop' | 'save-fail' = 'real';
    let nativeObservedRev = 'native-rev-1';
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      getNativeApproval: () => ({
        host: {} as never,
        catalogProjectId: 'cat-undo-1',
        observedRevision: nativeObservedRev,
        beginApprovedWrite: () => () => undefined,
        acceptProjectedHead: async () => true,
      }),
      onUndoTimeline: async () => {
        if (undoMode === 'noop') return { ok: true };
        if (undoMode === 'save-fail') {
          editorSession.undo();
          return { ok: false, error: 'Disk save failed.' };
        }
        editorSession.undo();
        nativeObservedRev = 'native-rev-after-undo';
        return { ok: true, savedRevision: nativeObservedRev };
      },
      transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const activeSessionId = coordinator.getSnapshot().activeSessionId;
    const shared = await bridge.shareSession({
      sessionId: activeSessionId,
      alias: 'Undo Guard',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        effort: 'medium',
        configGeneration: 1,
        continuationMode: 'exact',
        bindingRefId: 'bindref-undo-1',
        bindingRevision: 1,
        policy: 'timeline-editing',
        allowAutoSafeAdditions: true,
      },
    });
    expect(shared).not.toBeNull();
    const grantGen = bridge.getSnapshot().grantGeneration;
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-undo',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'select', grantId: shared!.grantId },
    });
    const selected = fake.outcomes.at(-1) as Extract<
      DesktopTelegramChannelOutcome,
      { readonly kind: 'selected' }
    >;

    const ctrl = async (reqId: string, action: 'undo-preview' | 'undo-apply', value?: string) => {
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: reqId,
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action,
          ...(value !== undefined ? { value } : {}),
        },
      });
      return fake.outcomes.at(-1);
    };

    try {
      // 1. Preview edit A, then make desktop edit B with the SAME label -> old confirmation MUST fail and preserve B!
      editorSession.replaceVisualProject({ ...editorSession.visualProject, title: 'Edit A' });
      const previewA = (await ctrl('req-up-1', 'undo-preview')) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      expect(previewA).toMatchObject({ kind: 'control-result', undoAvailable: true });
      expect(typeof previewA.undoToken).toBe('string');

      editorSession.replaceVisualProject({ ...editorSession.visualProject, title: 'Edit B' });
      expect(editorSession.visualProject.title).toBe('Edit B');

      const staleRes = await ctrl('req-ua-stale', 'undo-apply', previewA.undoToken);
      expect(staleRes).toMatchObject({ kind: 'refused', code: 'STALE_GENERATION' });
      expect(editorSession.visualProject.title).toBe('Edit B');

      // 2. Preview B -> undo A/B? Test no-op refusal (never reports success!)
      undoMode = 'noop';
      const previewNoop = (await ctrl('req-up-noop', 'undo-preview')) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      const noopRes = await ctrl('req-ua-noop', 'undo-apply', previewNoop.undoToken);
      expect(noopRes).toMatchObject({ kind: 'refused', code: 'INTERNAL_ERROR' });
      expect(editorSession.visualProject.title).toBe('Edit B');

      // 3. Failed disk save -> MUST refuse and never emit success receipt!
      undoMode = 'save-fail';
      const previewFail = (await ctrl('req-up-fail', 'undo-preview')) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      const failRes = await ctrl('req-ua-fail', 'undo-apply', previewFail.undoToken);
      expect(failRes).toMatchObject({ kind: 'refused', code: 'INTERNAL_ERROR' });
      // Re-apply Edit B for positive control
      editorSession.replaceVisualProject({ ...editorSession.visualProject, title: 'Edit B2' });

      // 4. Positive control: fresh preview + confirm undoes Edit B2 cleanly ONCE, and a second tap refuses as stale!
      undoMode = 'real';
      const previewFresh = (await ctrl('req-up-fresh', 'undo-preview')) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      expect(previewFresh.undoAvailable).toBe(true);
      const applied = await ctrl('req-ua-fresh', 'undo-apply', previewFresh.undoToken);
      expect(applied).toMatchObject({ kind: 'control-result' });
      expect(editorSession.visualProject.title).toBe('Edit A');

      const doubleTap = await ctrl('req-ua-double', 'undo-apply', previewFresh.undoToken);
      expect(doubleTap).toMatchObject({ kind: 'refused', code: 'STALE_GENERATION' });
      expect(editorSession.visualProject.title).toBe('Edit A');
    } finally {
      bridge.dispose();
      coordinator.dispose();
    }
  });

  it('Fix 4 rollback (channel-bridge): preserves divergent prior desktop title and grant alias separately, never overwrites newer desktop renames, restores untitled sessions, and surfaces rollback failures', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-ren-rb', 'tl-ren-rb');
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      reasoningEffort: 'medium',
      writeApprovalPolicy: 'staged-proposal',
    });
    const fake = makeFakeTransport();
    const transport: JoyCodeTelegramChannelTransport = {
      ...fake.transport,
      executeRemoteAcp: async () => ({
        ok: true,
        text: 'OK',
        kindDetail: 'answer',
        continuationMode: 'exact',
        usageKind: 'unknown',
      }),
      cancelRemoteAcp: async () => ({ cancelled: true }),
    };
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const activeSessionId = coordinator.getSnapshot().activeSessionId;
    const verifiedScope = coordinator.getVerifiedScope(activeSessionId)!;
    // Start with an untitled desktop session (title === undefined) shared under a distinct Telegram alias
    await coordinator.restoreSessionTitle(verifiedScope, activeSessionId, undefined, 'desktop');
    expect(
      coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
    ).toBeUndefined();

    const shared = await bridge.shareSession({
      sessionId: activeSessionId,
      alias: 'Shared Telegram Alias',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        effort: 'medium',
        configGeneration: 1,
        continuationMode: 'exact',
        bindingRefId: 'bindref-ren-1',
        bindingRevision: 1,
        policy: 'timeline-editing',
        allowAutoSafeAdditions: true,
      },
    });
    expect(shared).not.toBeNull();
    const grantGen = bridge.getSnapshot().grantGeneration;
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-ren',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'select', grantId: shared!.grantId },
    });
    const selected = fake.outcomes.at(-1) as Extract<
      DesktopTelegramChannelOutcome,
      { readonly kind: 'selected' }
    >;

    try {
      // 1. Untitled desktop session + divergent Telegram alias -> rollback clears desktop title back to undefined
      //    and restores local grant alias cache to "Shared Telegram Alias".
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-ren-untitled',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename',
          value: 'Temp Untitled Rename',
        },
      });
      const untitledRes = fake.outcomes.at(-1) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      expect(untitledRes).toMatchObject({
        kind: 'control-result',
        updatedAlias: 'Temp Untitled Rename',
        previousDesktopTitle: null,
      });
      expect(typeof untitledRes.renameRollbackToken).toBe('string');

      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-untitled',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: null,
          expectedValue: 'Temp Untitled Rename',
          rollbackToken: untitledRes.renameRollbackToken!,
        },
      });
      expect(fake.outcomes.at(-1)).toMatchObject({
        kind: 'control-result',
        action: 'rename-rollback',
        rollbackStatus: 'reverted',
      });
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBeUndefined();
      expect(bridge.getSnapshot().binding?.alias).toBe('Shared Telegram Alias');

      // 2. Divergent explicit desktop title ("Different desktop title") vs grant alias ("Shared Telegram Alias")
      const divScope = coordinator.getVerifiedScope(activeSessionId)!;
      const divRename = await coordinator.renameSession(
        divScope,
        activeSessionId,
        'Different desktop title',
        'desktop',
      );
      expect(divRename.ok).toBe(true);
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-ren-div',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename',
          value: 'Should Rollback',
        },
      });
      const divRes = fake.outcomes.at(-1) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      expect(divRes).toMatchObject({
        kind: 'control-result',
        updatedAlias: 'Should Rollback',
        previousDesktopTitle: 'Different desktop title',
      });

      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-div',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Different desktop title',
          expectedValue: 'Should Rollback',
          rollbackToken: divRes.renameRollbackToken!,
        },
      });
      expect(fake.outcomes.at(-1)).toMatchObject({
        kind: 'control-result',
        action: 'rename-rollback',
        rollbackStatus: 'reverted',
      });
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBe('Different desktop title');
      expect(bridge.getSnapshot().binding?.alias).toBe('Shared Telegram Alias');

      // 3. Newer desktop rename during recovery -> NEVER overwrite the newer desktop title!
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-ren-newer',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename',
          value: 'Stale Candidate',
        },
      });
      const newerRes = fake.outcomes.at(-1) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      // Desktop user renames concurrently before rollback runs
      const newerScope = coordinator.getVerifiedScope(activeSessionId)!;
      const newerDesktopRename = await coordinator.renameSession(
        newerScope,
        activeSessionId,
        'Newer Desktop Rename',
        'desktop',
      );
      expect(newerDesktopRename.ok).toBe(true);

      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-newer',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Different desktop title',
          expectedValue: 'Stale Candidate',
          rollbackToken: newerRes.renameRollbackToken!,
        },
      });
      expect(fake.outcomes.at(-1)).toMatchObject({
        kind: 'control-result',
        action: 'rename-rollback',
        rollbackStatus: 'skipped-newer-rename',
      });
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBe('Newer Desktop Rename');
      expect(bridge.getSnapshot().binding?.alias).toBe('Shared Telegram Alias');

      // 4. Failed rollback on desktop (coordinator.renameSession fails) -> refuses honestly, never claims reverted!
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-ren-failrb',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename',
          value: 'Will Fail Rollback',
        },
      });
      const failRbRes = fake.outcomes.at(-1) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      const failSpy = vi.spyOn(coordinator, 'renameSession').mockResolvedValueOnce({
        ok: false,
        reason: 'commit-failed',
        message: 'Native commit failed during rollback.',
      });
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-failrb',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Newer Desktop Rename',
          expectedValue: 'Will Fail Rollback',
          rollbackToken: failRbRes.renameRollbackToken!,
        },
      });
      failSpy.mockRestore();
      expect(fake.outcomes.at(-1)).toMatchObject({
        kind: 'refused',
        code: 'DESKTOP_BUSY',
      });
      expect(bridge.getSnapshot().binding?.alias).toBe('Shared Telegram Alias');
    } finally {
      bridge.dispose();
      coordinator.dispose();
    }
  });

  it('Fix 4 rollback token matching (channel-bridge): refuses missing or stale tokens without consuming staged rollback, allows subsequent valid token once, and refuses replay', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-ren-tok', 'tl-ren-tok');
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      reasoningEffort: 'medium',
      writeApprovalPolicy: 'staged-proposal',
    });
    const fake = makeFakeTransport();
    const transport: JoyCodeTelegramChannelTransport = {
      ...fake.transport,
      executeRemoteAcp: async () => ({
        ok: true,
        text: 'OK',
        kindDetail: 'answer',
        continuationMode: 'exact',
        usageKind: 'unknown',
      }),
      cancelRemoteAcp: async () => ({ cancelled: true }),
    };
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const activeSessionId = coordinator.getSnapshot().activeSessionId;
    const verifiedScope = coordinator.getVerifiedScope(activeSessionId)!;
    const seedRename = await coordinator.renameSession(
      verifiedScope,
      activeSessionId,
      'Different desktop title',
      'desktop',
    );
    expect(seedRename.ok).toBe(true);

    const shared = await bridge.shareSession({
      sessionId: activeSessionId,
      alias: 'Shared Telegram Alias',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        effort: 'medium',
        configGeneration: 1,
        continuationMode: 'exact',
        bindingRefId: 'bindref-ren-tok',
        bindingRevision: 1,
        policy: 'timeline-editing',
        allowAutoSafeAdditions: true,
      },
    });
    expect(shared).not.toBeNull();
    const grantGen = bridge.getSnapshot().grantGeneration;
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-tok',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'select', grantId: shared!.grantId },
    });
    const selected = fake.outcomes.at(-1) as Extract<
      DesktopTelegramChannelOutcome,
      { readonly kind: 'selected' }
    >;

    try {
      // Establish an older rename token first, then supersede it with the current rename.
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-ren-old',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename',
          value: 'Older Attempt',
        },
      });
      const olderRes = fake.outcomes.at(-1) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      expect(typeof olderRes.renameRollbackToken).toBe('string');

      // Revert the older rename back to the divergent baseline so we have a clean divergent rename.
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-old-clean',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Different desktop title',
          expectedValue: 'Older Attempt',
          rollbackToken: olderRes.renameRollbackToken!,
        },
      });
      expect(fake.outcomes.at(-1)).toMatchObject({
        kind: 'control-result',
        action: 'rename-rollback',
        rollbackStatus: 'reverted',
      });
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBe('Different desktop title');
      expect(bridge.getSnapshot().binding?.alias).toBe('Shared Telegram Alias');

      // Perform the current divergent-title rename.
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-ren-current',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename',
          value: 'Attempted Divergent Rename',
        },
      });
      const currentRes = fake.outcomes.at(-1) as Extract<
        DesktopTelegramChannelOutcome,
        { readonly kind: 'control-result' }
      >;
      expect(currentRes).toMatchObject({
        kind: 'control-result',
        updatedAlias: 'Attempted Divergent Rename',
        previousDesktopTitle: 'Different desktop title',
      });
      expect(typeof currentRes.renameRollbackToken).toBe('string');
      expect(currentRes.renameRollbackToken).not.toBe(olderRes.renameRollbackToken);

      // 1. Missing rollbackToken on divergent-title rollback is rejected at validation and receipt:
      //    leaves desktop title, alias, and staged rollback entry intact.
      const missingTokenReq = {
        version: 1,
        requestId: 'req-rb-missing-tok',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Different desktop title',
          expectedValue: 'Attempted Divergent Rename',
        },
      };
      expect(isValidTelegramChannelRequest(missingTokenReq)).toBe(false);
      expect(
        isValidTelegramChannelRequest({
          ...missingTokenReq,
          intent: { ...missingTokenReq.intent, rollbackToken: '' },
        }),
      ).toBe(false);
      const outcomesBeforeMissing = fake.outcomes.length;
      await bridge.handleIncomingRequest(missingTokenReq);
      expect(fake.outcomes).toHaveLength(outcomesBeforeMissing);
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBe('Attempted Divergent Rename');
      expect(bridge.getSnapshot().binding?.alias).toBe('Attempted Divergent Rename');

      // 2. Stale/older rollbackToken under a fresh requestId is refused AND leaves staged entry intact!
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-stale-tok',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Different desktop title',
          expectedValue: 'Attempted Divergent Rename',
          rollbackToken: olderRes.renameRollbackToken!,
        },
      });
      expect(fake.outcomes.at(-1)).toMatchObject({
        requestId: 'req-rb-stale-tok',
        kind: 'refused',
        code: 'STALE_GENERATION',
      });
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBe('Attempted Divergent Rename');
      expect(bridge.getSnapshot().binding?.alias).toBe('Attempted Divergent Rename');

      // 3. Subsequent valid current rollbackToken STILL succeeds and reverts both desktop title & local alias!
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-valid-after-stale',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Different desktop title',
          expectedValue: 'Attempted Divergent Rename',
          rollbackToken: currentRes.renameRollbackToken!,
        },
      });
      expect(fake.outcomes.at(-1)).toMatchObject({
        requestId: 'req-rb-valid-after-stale',
        kind: 'control-result',
        action: 'rename-rollback',
        rollbackStatus: 'reverted',
      });
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBe('Different desktop title');
      expect(bridge.getSnapshot().binding?.alias).toBe('Shared Telegram Alias');

      // 4. Replay of the already-used valid token after success is still refused!
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-rb-replay',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: {
          kind: 'control',
          bindingId: selected.bindingId,
          action: 'rename-rollback',
          previousValue: 'Different desktop title',
          expectedValue: 'Attempted Divergent Rename',
          rollbackToken: currentRes.renameRollbackToken!,
        },
      });
      expect(fake.outcomes.at(-1)).toMatchObject({
        requestId: 'req-rb-replay',
        kind: 'refused',
        code: 'STALE_GENERATION',
      });
      expect(
        coordinator.getSnapshot().contract.sessions.find((s) => s.id === activeSessionId)?.title,
      ).toBe('Different desktop title');
      expect(bridge.getSnapshot().binding?.alias).toBe('Shared Telegram Alias');
    } finally {
      acpSelectionStore.select(null);
      bridge.dispose();
      coordinator.dispose();
    }
  });

  it('carries trusted screened hostSummary on refused INTERNAL_ERROR outcomes and never forwards arbitrary untrusted error messages as hostSummary', async () => {
    const { coordinator, editorSession } = await setupCoordinator('cat-host-sum', 'tl-host-sum');
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen3.8-flash',
      modelName: 'Qwen3.8-Flash',
      reasoningEffort: 'medium',
      writeApprovalPolicy: 'staged-proposal',
    });
    const fake = makeFakeTransport();
    const partialSummary =
      'Partial edit: modified x.js; failed y.js (patch_file failed: STALE_FILE; not modified). Targeted check passed: `node --test green.test.js` (exit 0).';
    let mode: 'trusted' | 'untrusted' | 'tainted-path' | 'tainted-control' | 'oversized' =
      'trusted';
    const transport: JoyCodeTelegramChannelTransport = {
      ...fake.transport,
      executeRemoteAcp: async () =>
        mode === 'trusted'
          ? {
              ok: false,
              code: 'INTERNAL_ERROR',
              message: `${partialSummary}\nRaw stack line should not leak`,
              hostSummary: partialSummary,
              dispatchStarted: true,
            }
          : mode === 'tainted-path'
            ? {
                ok: false,
                code: 'INTERNAL_ERROR',
                message: 'Generic',
                hostSummary:
                  'Partial edit: modified D:/Users/example/a.ts at runLoop (coding-loop.ts:1)',
                dispatchStarted: true,
              }
            : mode === 'tainted-control'
              ? {
                  ok: false,
                  code: 'INTERNAL_ERROR',
                  message: 'Generic',
                  hostSummary: 'Partial edit: modified x.js\twith tab',
                  dispatchStarted: true,
                }
              : mode === 'oversized'
                ? {
                    ok: false,
                    code: 'INTERNAL_ERROR',
                    message: 'Generic',
                    hostSummary: `Modified ${'a'.repeat(420)}.js. Verification failed: \`node --test\` (full, cwd=., exited 1).`,
                    dispatchStarted: true,
                  }
                : {
                    ok: false,
                    code: 'INTERNAL_ERROR',
                    message: 'Partial edit: forged in untrusted message D:\\Users\\example\\a.ts',
                    dispatchStarted: true,
                  },
      cancelRemoteAcp: async () => ({ cancelled: true }),
    };
    const bridge = createJoyCodeTelegramChannelBridge({
      coordinator,
      getEditorSession: () => editorSession,
      getEngineClient: () => undefined,
      getSettings: () => DEFAULT_AGENT_POLICY,
      getAcpSelection: () => acpSelectionStore.getSnapshot(),
      subscribeAcpSelection: acpSelectionStore.subscribe,
      transport,
    });
    await vi.waitFor(() => expect(bridge.getSnapshot().registered).toBe(true));

    const activeSessionId = coordinator.getSnapshot().activeSessionId;
    const shared = await bridge.shareSession({
      sessionId: activeSessionId,
      alias: 'Host Summary Test',
      approvedRoute: {
        engineKind: 'acp',
        acpAgentId: 'qwen',
        adapterKind: 'cli-stream-json',
        modelId: 'qwen3.8-flash',
        modelLabel: 'Qwen Code · Qwen3.8-Flash',
        effort: 'medium',
        configGeneration: 1,
        continuationMode: 'exact',
        bindingRefId: 'bindref-hs-1',
        bindingRevision: 1,
        policy: 'replies-only',
        allowAutoSafeAdditions: false,
      },
    });
    expect(shared).not.toBeNull();
    const grantGen = bridge.getSnapshot().grantGeneration;
    await bridge.handleIncomingRequest({
      version: 1,
      requestId: 'req-sel-hs',
      editorGeneration: 1,
      grantGeneration: grantGen,
      intent: { kind: 'select', grantId: shared!.grantId },
    });
    const selected = fake.outcomes.at(-1) as Extract<
      DesktopTelegramChannelOutcome,
      { readonly kind: 'selected' }
    >;

    try {
      // 1. Trusted hostSummary is carried cleanly on kind: 'refused' (single-line, screened)
      mode = 'trusted';
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-hs-trusted',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Apply partial edit' },
      });
      await vi.waitFor(() =>
        expect(
          fake.outcomes.some((o) => o.requestId === 'req-hs-trusted' && o.kind === 'refused'),
        ).toBe(true),
      );
      const trustedOutcome = fake.outcomes.find(
        (o) => o.requestId === 'req-hs-trusted' && o.kind === 'refused',
      ) as Extract<DesktopTelegramChannelOutcome, { readonly kind: 'refused' }>;
      expect(trustedOutcome.code).toBe('INTERNAL_ERROR');
      expect(trustedOutcome.hostSummary).toBe(partialSummary);
      expect(trustedOutcome.message).toBe(
        'Unable to complete this turn right now. Check Joy Code on desktop.',
      );

      // 2. Untrusted INTERNAL_ERROR without hostSummary NEVER gets promoted into hostSummary
      mode = 'untrusted';
      await bridge.handleIncomingRequest({
        version: 1,
        requestId: 'req-hs-untrusted',
        editorGeneration: 1,
        grantGeneration: grantGen,
        intent: { kind: 'prompt', bindingId: selected.bindingId, text: 'Trigger raw error' },
      });
      await vi.waitFor(() =>
        expect(
          fake.outcomes.some((o) => o.requestId === 'req-hs-untrusted' && o.kind === 'refused'),
        ).toBe(true),
      );
      const untrustedOutcome = fake.outcomes.find(
        (o) => o.requestId === 'req-hs-untrusted' && o.kind === 'refused',
      ) as Extract<DesktopTelegramChannelOutcome, { readonly kind: 'refused' }>;
      expect(untrustedOutcome.code).toBe('INTERNAL_ERROR');
      expect(untrustedOutcome.hostSummary).toBeUndefined();
      expect(untrustedOutcome.message).toBe(
        'Unable to complete this turn right now. Check Joy Code on desktop.',
      );

      // 3. Tainted or oversized (>400 chars) hostSummary is dropped cleanly instead of sliced
      for (const [taintMode, reqId] of [
        ['tainted-path', 'req-hs-taint-path'],
        ['tainted-control', 'req-hs-taint-ctrl'],
        ['oversized', 'req-hs-oversized'],
      ] as const) {
        mode = taintMode;
        await bridge.handleIncomingRequest({
          version: 1,
          requestId: reqId,
          editorGeneration: 1,
          grantGeneration: grantGen,
          intent: {
            kind: 'prompt',
            bindingId: selected.bindingId,
            text: 'Trigger tainted summary',
          },
        });
        await vi.waitFor(() =>
          expect(fake.outcomes.some((o) => o.requestId === reqId && o.kind === 'refused')).toBe(
            true,
          ),
        );
        const taintedOutcome = fake.outcomes.find(
          (o) => o.requestId === reqId && o.kind === 'refused',
        ) as Extract<DesktopTelegramChannelOutcome, { readonly kind: 'refused' }>;
        expect(taintedOutcome.code).toBe('INTERNAL_ERROR');
        expect(taintedOutcome.hostSummary).toBeUndefined();
        expect(taintedOutcome.message).toBe(
          'Unable to complete this turn right now. Check Joy Code on desktop.',
        );
      }
    } finally {
      acpSelectionStore.select(null);
      bridge.dispose();
      coordinator.dispose();
    }
  });
});
