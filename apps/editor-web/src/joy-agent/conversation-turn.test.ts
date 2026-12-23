import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  appendJoyCodePublicHistory,
  type JoyCodePublicEvent,
} from '@joy-media/joy-agent-engine/parts';
import type { JoyCodeProjectSession } from '@joy-media/project-persistence';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import { EditorSession } from '../editor-session.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { acpSelectionStore } from './acp-selection-store.js';
import type { JoyAgentContextSnapshot } from './context-snapshot.js';
import type {
  JoyAgentEngineClient,
  JoyAgentRunHost,
  JoyAgentRunIterator,
  JoyAgentRunLifecycleHooks,
} from './engine-client.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type ByokSessionStatus,
  type JoyAgentRunRequest,
  type JoyAgentSafeEvent,
} from './protocol.js';
import { createJoyAgentRunController } from './run-controller.js';
import { AgentRunUsageLedger } from './transfer-controls.js';
import { pointedContextStore } from './pointed-context-store.js';
import {
  runHeadlessAcpTurn,
  runHeadlessJoyCodeTurn,
  type ApprovedAcpConversationRoute,
  type ApprovedConversationRoute,
  type RemoteAcpTurnBroker,
} from './conversation-turn.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function makeEditorSession(projectId: string, fullTimeline = false): EditorSession {
  const baseTimeline = { ...buildReferenceSpikeProject(), id: projectId };
  const baseVisual = {
    ...INITIAL_EDITOR_PROJECT,
    id: `visual-${projectId}`,
  };
  if (fullTimeline) {
    const visualObjects: Record<string, (typeof baseVisual.visualObjects)[string]> = {
      ...baseVisual.visualObjects,
    };
    for (let i = 0; i < 128; i += 1) {
      visualObjects[`heavy-text-${i}`] = {
        id: `heavy-text-${i}`,
        kind: 'text',
        text: 'م'.repeat(420),
        transform: {
          x: i,
          y: i,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
        },
      } as never;
    }
    return new EditorSession(memoryStorage(), baseTimeline, {
      ...baseVisual,
      visualObjects,
    });
  }
  return new EditorSession(memoryStorage(), baseTimeline, baseVisual);
}

function makeProjectSession(
  sessionId: string,
  messages: JoyCodeProjectSession['conversation']['messages'],
  options: {
    readonly draft?: string;
    readonly archivedAt?: string;
    readonly publicHistory?: JoyCodeProjectSession['publicHistory'];
  } = {},
): JoyCodeProjectSession {
  return {
    id: sessionId,
    createdAt: '2026-12-21T01:00:00.000Z',
    updatedAt: '2026-12-21T01:05:00.000Z',
    ...(options.draft === undefined ? {} : { draft: options.draft }),
    ...(options.archivedAt === undefined ? {} : { archivedAt: options.archivedAt }),
    ...(options.publicHistory === undefined ? {} : { publicHistory: options.publicHistory }),
    conversation: {
      version: 1,
      id: sessionId,
      status: 'completed',
      messages,
      updatedAt: '2026-12-21T01:05:00.000Z',
    },
  };
}

function makeEventIterator(
  runId: string,
  events: readonly Omit<
    JoyAgentSafeEvent,
    'protocolVersion' | 'runId' | 'runEpoch' | 'seq' | 'at'
  >[],
  epoch = 1,
): JoyAgentRunIterator {
  const list: JoyAgentSafeEvent[] = events.map((entry, idx) => ({
    protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
    runId,
    runEpoch: epoch,
    seq: idx + 1,
    at: `2026-12-21T01:10:0${idx}.000Z`,
    ...entry,
  }));
  let index = 0;
  return {
    run: { runId, epoch },
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (index < list.length) return { value: list[index++]!, done: false };
      return { value: undefined, done: true };
    },
    async return() {
      return { value: undefined, done: true };
    },
  };
}

function makeMockEngineClient(options: {
  readonly status?: ByokSessionStatus | undefined;
  readonly profileId?: string | undefined;
  readonly onStartRun?: (
    request: Omit<JoyAgentRunRequest, 'runEpoch'>,
    host?: JoyAgentRunHost,
    lifecycleHooks?: JoyAgentRunLifecycleHooks,
  ) => JoyAgentRunIterator;
}) {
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
    ) => {
      capturedRequests.push({ request, host, lifecycleHooks });
      if (options.onStartRun !== undefined) {
        return options.onStartRun(request, host, lifecycleHooks);
      }
      return makeEventIterator(request.runId, [
        { phase: 'connecting' },
        { phase: 'thinking' },
        {
          phase: 'completed',
          result: { kind: 'answer', text: 'Cut the blue door opener to six seconds.' },
          usage: {
            accuracy: 'measured',
            inputTokens: 120,
            outputTokens: 24,
            totalTokens: 144,
          },
        },
      ]);
    },
  );
  const client = {
    getStatus: () => options.status,
    getConfiguredProfileId: () => options.profileId,
    getMediaCapabilities: () => undefined,
    startRun,
    cancel,
  } as unknown as JoyAgentEngineClient;
  return { client, startRun, cancel, capturedRequests };
}

const APPROVED_ROUTE: ApprovedConversationRoute = {
  provider: 'openai-compatible',
  modelId: 'gpt-test',
  profileId: 'profile-1',
  connectionId: 'conn-1',
  baseUrl: 'https://provider.example/v1',
  category: 'api-key',
  routeKind: 'api-key',
};

const TESTED_STATUS: ByokSessionStatus = {
  provider: 'openai-compatible',
  modelId: 'gpt-test',
  capability: 'tool-loop',
};

afterEach(() => {
  acpSelectionStore.select(null);
  pointedContextStore.clear();
});

describe('Headless JoyCode conversation turn runner (Task 2)', () => {
  it('sends project A clue exactly once with no project B, no draft, no duplicate prompt, and no tool host or stream', async () => {
    const editorA = makeEditorSession('project-a', true);
    const sessionA = makeProjectSession(
      'shared-session',
      [
        {
          id: 'm1',
          role: 'user',
          body: 'Our opener is the blue door',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          body: 'Noted the opener.',
          createdAt: '2026-12-21T01:01:00.000Z',
        },
      ],
      { draft: 'Unsent desktop draft text that must stay local' },
    );
    // Project B has the exact same session ID and a different clue
    const _sessionB = makeProjectSession('shared-session', [
      {
        id: 'm1',
        role: 'user',
        body: 'Our opener is the red barn',
        createdAt: '2026-12-21T01:00:00.000Z',
      },
    ]);
    expect(_sessionB.id).toBe(sessionA.id);

    const { client, capturedRequests } = makeMockEngineClient({
      status: TESTED_STATUS,
      profileId: 'profile-1',
    });
    const usageLedger = new AgentRunUsageLedger();
    const runController = createJoyAgentRunController({
      projectId: 'project-a',
      conversationId: 'shared-session',
    });

    const outcome = await runHeadlessJoyCodeTurn({
      runId: 'run-headless-1',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'shared-session',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      activeConnectionRoute: {
        connectionId: 'conn-1',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      },
      acpSelection: null,
      usageLedger,
      runController,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('Expected ok outcome');
    expect(outcome.kind).toBe('answer');
    expect(outcome.text).toBe('Cut the blue door opener to six seconds.');
    expect(outcome.providerCalled).toBe(true);
    expect(outcome.publicUsage).toEqual({
      accuracy: 'measured',
      inputTokens: 120,
      outputTokens: 24,
      totalTokens: 144,
    });
    expect(outcome.usageSummary?.billableJobs).toBe(1);
    expect(outcome.transferSummary?.excerptTransfers).toBe(1);
    expect(runController.getSnapshot().state).toBe('completed');

    expect(capturedRequests).toHaveLength(1);
    const { request, host, lifecycleHooks } = capturedRequests[0]!;
    expect(request.taskKind).toBe('joy-code');
    expect(request.mode).toBe('plan-only');
    expect(request.baseRevision).toBe(editorA.projectRevisionId);
    expect(host).toBeUndefined();
    expect(lifecycleHooks?.stream).toBeUndefined();

    const snapshot = request.context as JoyAgentContextSnapshot;
    const snapshotBytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
    expect(snapshotBytes).toBeLessThanOrEqual(60_000);
    const fullPayload = JSON.stringify({ prompt: request.prompt, context: snapshot });
    expect(fullPayload.match(/Our opener is the blue door/g)).toHaveLength(1);
    expect(fullPayload).not.toContain('red barn');
    expect(fullPayload).not.toContain('Unsent desktop draft');
    expect(fullPayload.match(/Shorten that opener\./g)).toHaveLength(1);
  });

  it('merges completed public text and handles expired provider continuation without prior provider state', async () => {
    const editorA = makeEditorSession('project-a');
    const publicEvents: JoyCodePublicEvent[] = [
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'session-pub',
        runId: 'old-expired-run',
        attemptId: 'attempt-1',
        type: 'start',
        sequence: 0,
        messageId: 'pub-msg-1',
        at: '2026-12-21T01:01:00.000Z',
      },
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'session-pub',
        runId: 'old-expired-run',
        attemptId: 'attempt-1',
        type: 'part',
        sequence: 1,
        part: { version: 1, kind: 'text', text: 'Our opener is the blue door.' },
      },
      {
        version: 1,
        projectId: 'project-a',
        sessionId: 'session-pub',
        runId: 'old-expired-run',
        attemptId: 'attempt-1',
        type: 'terminal',
        sequence: 2,
        status: 'completed',
      },
    ];
    const publicHistory = appendJoyCodePublicHistory(undefined, publicEvents);
    const sessionA = makeProjectSession(
      'session-pub',
      [
        {
          id: 'u1',
          role: 'user',
          body: 'What is our opener?',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
      ],
      { publicHistory },
    );
    const { client, capturedRequests } = makeMockEngineClient({
      status: { ...TESTED_STATUS, capability: 'plan-only' },
      profileId: 'profile-1',
    });

    const outcome = await runHeadlessJoyCodeTurn({
      runId: 'run-fresh-after-expiry',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-pub',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });

    expect(outcome.ok).toBe(true);
    const serialized = JSON.stringify(capturedRequests[0]!.request);
    expect(serialized.match(/Our opener is the blue door\./g)).toHaveLength(1);
    expect(serialized).not.toContain('old-expired-run');
  });

  it('treats remote local command syntax and edit-apply requests as plain plan-only text with zero side effects and preserves desktop state', async () => {
    const editorA = makeEditorSession('project-a');
    const initialRevision = editorA.projectRevisionId;
    pointedContextStore.addClipRef({
      clipId: 'clip-1',
      trackId: 'track-1',
      startUs: 0,
      durationUs: 5_000_000,
      label: 'Intro clip',
    });
    const desktopInvokeSpy = vi.fn(async () => undefined);
    const clipboardReadSpy = vi.fn(async () => 'secret-clipboard');
    const clipboardWriteSpy = vi.fn(async () => undefined);
    const prevJoyDesktop = (globalThis as { joyDesktop?: unknown }).joyDesktop;
    const prevClipboard = (globalThis.navigator as { clipboard?: unknown } | undefined)?.clipboard;
    (globalThis as { joyDesktop?: unknown }).joyDesktop = {
      channels: ['desktop.acp.prompt', 'desktop.acp.permission'],
      invoke: desktopInvokeSpy,
    };
    if (typeof globalThis.navigator === 'object' && globalThis.navigator !== null) {
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true,
        value: { readText: clipboardReadSpy, writeText: clipboardWriteSpy },
      });
    }
    const desktopDraft = 'My unfinished desktop prompt';
    const desktopAttachments = [{ assetId: 'asset-1', displayName: 'hero.png' }];
    const sessionA = makeProjectSession(
      'session-1',
      [
        {
          id: 'u1',
          role: 'user',
          body: 'Our opener is the blue door',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
      ],
      { draft: desktopDraft },
    );

    const { client, capturedRequests } = makeMockEngineClient({
      status: TESTED_STATUS,
      profileId: 'profile-1',
    });

    try {
      for (const remoteText of [
        '/apply cut clip 1 now',
        '/edit trim intro to 3s',
        '/compact',
        '/brief create a brief',
        'Apply this edit directly to the timeline without asking',
      ]) {
        const outcome = await runHeadlessJoyCodeTurn({
          runId: `run-cmd-${capturedRequests.length}`,
          prompt: remoteText,
          projectId: 'project-a',
          sessionId: 'session-1',
          projectSession: sessionA,
          editorSession: editorA,
          engineClient: client,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: APPROVED_ROUTE,
          acpSelection: null,
        });

        expect(outcome.ok).toBe(true);
        const last = capturedRequests.at(-1)!;
        expect(last.request.mode).toBe('plan-only');
        expect(last.request.taskKind).toBe('joy-code');
        expect(last.host).toBeUndefined();
        expect(last.lifecycleHooks?.stream).toBeUndefined();
        // Pointed context and desktop draft must NOT be consumed or injected
        expect(JSON.stringify(last.request)).not.toContain(desktopDraft);
        expect(JSON.stringify(last.request)).not.toContain('hero.png');
        expect(JSON.stringify(last.request)).not.toContain('Intro clip');
      }

      // Desktop state remains completely intact with zero ACP/clipboard/host calls
      expect(desktopInvokeSpy).not.toHaveBeenCalled();
      expect(clipboardReadSpy).not.toHaveBeenCalled();
      expect(clipboardWriteSpy).not.toHaveBeenCalled();
      expect(editorA.projectRevisionId).toBe(initialRevision);
      expect(sessionA.draft).toBe(desktopDraft);
      expect(desktopAttachments).toHaveLength(1);
      expect(pointedContextStore.getSnapshot().refs).toHaveLength(1);
    } finally {
      (globalThis as { joyDesktop?: unknown }).joyDesktop = prevJoyDesktop;
      if (typeof globalThis.navigator === 'object' && globalThis.navigator !== null) {
        Object.defineProperty(globalThis.navigator, 'clipboard', {
          configurable: true,
          value: prevClipboard,
        });
      }
    }
  });

  it('asks for clarification without calling the provider when required prior context cannot fit in budget', async () => {
    const editorA = makeEditorSession('project-a');
    const sessionA = makeProjectSession('session-1', [
      {
        id: 'u1',
        role: 'user',
        body: 'Our opener is the blue door '.repeat(25),
        createdAt: '2026-12-21T01:00:00.000Z',
      },
      {
        id: 'a1',
        role: 'assistant',
        body: 'Understood, we will keep the blue door opener '.repeat(20),
        createdAt: '2026-12-21T01:01:00.000Z',
      },
    ]);
    const { client, startRun } = makeMockEngineClient({
      status: TESTED_STATUS,
      profileId: 'profile-1',
    });

    const outcome = await runHeadlessJoyCodeTurn({
      runId: 'run-tight-budget',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
      maxResumeBytes: 64,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('Expected clarification outcome');
    expect(outcome.kind).toBe('clarification');
    expect(outcome.providerCalled).toBe(false);
    expect(outcome.fromContextBudget).toBe(true);
    expect(outcome.text).toMatch(/restate|fit|budget/i);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('fails closed on credentials, ACP, mismatched model, disabled/untested connection, local-only, archived session, and unexpected results', async () => {
    const editorA = makeEditorSession('project-a');
    const sessionA = makeProjectSession('session-1', [
      {
        id: 'u1',
        role: 'user',
        body: 'Our opener is the blue door',
        createdAt: '2026-12-21T01:00:00.000Z',
      },
    ]);

    // 1. Credential fixture in prompt
    const credMock = makeMockEngineClient({ status: TESTED_STATUS, profileId: 'profile-1' });
    const credOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-cred',
      prompt: 'Use sk-live-1234567890abcdefghijklmnop please',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: credMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(credOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'CREDENTIAL_DETECTED',
      providerCalled: false,
    });
    expect(credMock.startRun).not.toHaveBeenCalled();

    // 2. Local-only policy
    const localOnlyMock = makeMockEngineClient({ status: TESTED_STATUS, profileId: 'profile-1' });
    const localOnlyOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-local-only',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: localOnlyMock.client,
      settings: { ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' },
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(localOnlyOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'LOCAL_ONLY_POLICY',
      providerCalled: false,
    });
    expect(localOnlyMock.startRun).not.toHaveBeenCalled();

    // 3. ACP active (via store or explicit param)
    acpSelectionStore.select({
      agentId: 'claude',
      agentName: 'Claude Code',
      writeApprovalPolicy: 'staged-proposal',
    });
    const acpMock = makeMockEngineClient({ status: TESTED_STATUS, profileId: 'profile-1' });
    const acpOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-acp',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: acpMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
    });
    expect(acpOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'ACP_UNSUPPORTED',
      providerCalled: false,
    });
    expect(acpMock.startRun).not.toHaveBeenCalled();
    acpSelectionStore.select(null);

    // 4. Mismatched model
    const mismatchMock = makeMockEngineClient({
      status: { ...TESTED_STATUS, modelId: 'other-model' },
      profileId: 'profile-1',
    });
    const mismatchOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-mismatch',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: mismatchMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(mismatchOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'MODEL_MISMATCH',
      providerCalled: false,
    });
    expect(mismatchMock.startRun).not.toHaveBeenCalled();

    // 4a. Same modelId but switched providerId fails closed with MODEL_MISMATCH
    const providerMismatchMock = makeMockEngineClient({
      status: { ...TESTED_STATUS, provider: 'openrouter', providerId: 'openrouter' },
      profileId: 'profile-1',
    });
    const providerMismatchOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-provider-mismatch',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: providerMismatchMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(providerMismatchOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'MODEL_MISMATCH',
      providerCalled: false,
    });
    expect(providerMismatchMock.startRun).not.toHaveBeenCalled();

    // 4b. Approved profileId fails closed when desktop has no configured profileId (undefined)
    const missingProfileMock = makeMockEngineClient({
      status: TESTED_STATUS,
      profileId: undefined,
    });
    const missingProfileOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-missing-profile',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: missingProfileMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(missingProfileOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'MODEL_MISMATCH',
      providerCalled: false,
    });
    expect(missingProfileMock.startRun).not.toHaveBeenCalled();

    // 4c. Approved connectionId fails closed when resolved desktop connectionId mismatches
    const connMismatchMock = makeMockEngineClient({
      status: TESTED_STATUS,
      profileId: 'profile-1',
    });
    const connMismatchOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-conn-mismatch',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: connMismatchMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      activeConnectionRoute: {
        connectionId: 'conn-different',
        baseUrl: 'https://provider.example/v1',
        category: 'api-key',
        routeKind: 'api-key',
      },
      acpSelection: null,
    });
    expect(connMismatchOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'MODEL_MISMATCH',
      providerCalled: false,
    });
    expect(connMismatchMock.startRun).not.toHaveBeenCalled();

    // 5. Untested or disabled connection
    const untestedMock = makeMockEngineClient({
      status: { ...TESTED_STATUS, capability: 'untested' },
      profileId: 'profile-1',
    });
    const untestedOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-untested',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: untestedMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(untestedOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'CONNECTION_UNTESTED',
      providerCalled: false,
    });
    expect(untestedMock.startRun).not.toHaveBeenCalled();

    const disabledOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-disabled',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: undefined,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(disabledOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'CONNECTION_DISABLED',
      providerCalled: false,
    });

    // 6. Unexpected result (generation handoff or proposal)
    const generationMock = makeMockEngineClient({
      status: TESTED_STATUS,
      profileId: 'profile-1',
      onStartRun: (req) =>
        makeEventIterator(req.runId, [
          {
            phase: 'completed',
            result: { kind: 'generation', requestId: 'gen-1', mediaKind: 'image' },
          },
        ]),
    });
    const generationOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-unexpected-gen',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: generationMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(generationOutcome).toMatchObject({
      ok: false,
      kind: 'failed',
      code: 'UNEXPECTED_RESULT',
    });
  });

  it('supports scoped cancellation and preserves the phone exchange for a subsequent desktop turn', async () => {
    const editorA = makeEditorSession('project-a');
    const sessionA = makeProjectSession('session-1', [
      {
        id: 'u1',
        role: 'user',
        body: 'Our opener is the blue door',
        createdAt: '2026-12-21T01:00:00.000Z',
      },
      {
        id: 'a1',
        role: 'assistant',
        body: 'Noted.',
        createdAt: '2026-12-21T01:01:00.000Z',
      },
    ]);

    // Step 1: Phone turn runs headless and produces reply
    const phoneMock = makeMockEngineClient({ status: TESTED_STATUS, profileId: 'profile-1' });
    const phoneOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-phone-1',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: sessionA,
      editorSession: editorA,
      engineClient: phoneMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(phoneOutcome.ok).toBe(true);
    if (!phoneOutcome.ok) throw new Error('Expected phone turn success');

    // Step 2: Persist the phone exchange onto the shared session and verify a subsequent desktop turn sees it
    const updatedSession = makeProjectSession('session-1', [
      ...sessionA.conversation.messages,
      {
        id: 'u-phone-1',
        role: 'user',
        body: 'Shorten that opener.',
        createdAt: '2026-12-21T01:05:00.000Z',
      },
      {
        id: 'a-phone-1',
        role: 'assistant',
        body: phoneOutcome.text,
        createdAt: '2026-12-21T01:05:05.000Z',
      },
    ]);
    const desktopMock = makeMockEngineClient({ status: TESTED_STATUS, profileId: 'profile-1' });
    const desktopFollowUp = await runHeadlessJoyCodeTurn({
      runId: 'run-desktop-2',
      prompt: 'Make it even tighter at four seconds.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: updatedSession,
      editorSession: editorA,
      engineClient: desktopMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
    });
    expect(desktopFollowUp.ok).toBe(true);
    const desktopSnapshot = desktopMock.capturedRequests[0]!.request
      .context as JoyAgentContextSnapshot;
    expect(desktopSnapshot.conversation).toEqual([
      { role: 'user', body: 'Our opener is the blue door' },
      { role: 'assistant', body: 'Noted.' },
      { role: 'user', body: 'Shorten that opener.' },
      { role: 'assistant', body: 'Cut the blue door opener to six seconds.' },
    ]);

    // Step 3: Scoped cancellation via AbortController
    const abortController = new AbortController();
    const cancelMock = makeMockEngineClient({
      status: TESTED_STATUS,
      profileId: 'profile-1',
      onStartRun: (req) => ({
        run: { runId: req.runId, epoch: 1 },
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          abortController.abort();
          return {
            value: {
              protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
              runId: req.runId,
              runEpoch: 1,
              seq: 1,
              at: '2026-12-21T01:10:00.000Z',
              phase: 'cancelled',
              errorCode: 'JOY_AGENT_ABORTED',
            },
            done: false,
          };
        },
        async return() {
          return { value: undefined, done: true };
        },
      }),
    });
    const cancelledOutcome = await runHeadlessJoyCodeTurn({
      runId: 'run-cancel-1',
      prompt: 'Shorten that opener.',
      projectId: 'project-a',
      sessionId: 'session-1',
      projectSession: updatedSession,
      editorSession: editorA,
      engineClient: cancelMock.client,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: APPROVED_ROUTE,
      acpSelection: null,
      signal: abortController.signal,
    });
    expect(cancelledOutcome).toMatchObject({ ok: false, kind: 'cancelled' });
    expect(cancelMock.cancel).toHaveBeenCalledWith('run-cancel-1');
  });
});

describe('Headless ACP conversation turn runner (Telegram ACP continuation)', () => {
  const EXACT_ACP_ROUTE: ApprovedAcpConversationRoute = {
    engineKind: 'acp',
    acpAgentId: 'qwen',
    adapterKind: 'cli-stream-json',
    modelId: 'qwen3.8-flash',
    modelLabel: 'Qwen Code · Qwen3.8-Flash',
    effort: 'medium',
    configGeneration: 1,
    bindingRefId: 'bindref-qwen-1',
    bindingRevision: 2,
    continuationMode: 'exact',
    policy: 'replies-only',
  };

  const HISTORY_ACP_ROUTE: ApprovedAcpConversationRoute = {
    engineKind: 'acp',
    acpAgentId: 'qwen',
    adapterKind: 'cli-stream-json',
    modelId: 'qwen3.8-flash',
    modelLabel: 'Qwen Code · Qwen3.8-Flash',
    effort: 'medium',
    configGeneration: 1,
    continuationMode: 'history',
    policy: 'replies-only',
  };

  const LIVE_QWEN_SELECTION = {
    agentId: 'qwen' as const,
    modelOptionId: 'qwen3.8-flash',
    reasoningEffort: 'medium',
  };

  const BASE_AUTH = {
    requestId: 'req-acp-1',
    editorGeneration: 2,
    grantGeneration: 3,
    grantId: 'grant-qwen-1',
    bindingId: 'bind-qwen-1',
    catalogProjectId: 'cat-a',
    timelineProjectId: 'project-a',
    conversationId: 'session-acp-1',
  };

  it('exact mode sends ONLY authenticated prompt text via authorized broker (no history, no desktop.acp.prompt) and never auto-downgrades on RESUME_FAILED', async () => {
    const editorA = makeEditorSession('project-a');
    const sessionA = makeProjectSession(
      'session-acp-1',
      [
        {
          id: 'm1',
          role: 'user',
          body: 'Our opener is the cobalt bridge.',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          body: 'Got it: cobalt bridge.',
          createdAt: '2026-12-21T01:01:00.000Z',
        },
      ],
      { draft: 'Unsent desktop draft must never leave desktop' },
    );

    const executeCalls: Parameters<RemoteAcpTurnBroker['execute']>[0][] = [];
    const broker: RemoteAcpTurnBroker = {
      execute: vi.fn<RemoteAcpTurnBroker['execute']>(async (req) => {
        executeCalls.push(req);
        return {
          ok: true,
          text: 'Trim the cobalt bridge opener to 5 seconds.',
          kindDetail: 'answer',
          continuationMode: 'exact',
          bindingRefId: 'bindref-qwen-1',
          bindingRevision: 3,
          modelId: 'qwen3.8-flash',
          usageKind: 'unknown',
        };
      }),
      cancel: vi.fn(async () => ({ cancelled: true })),
    };

    const outcome = await runHeadlessAcpTurn({
      runId: 'run-acp-exact-1',
      epoch: 1,
      prompt: 'What should we do with the opener?',
      sessionId: 'session-acp-1',
      projectSession: sessionA,
      editorSession: editorA,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: EXACT_ACP_ROUTE,
      authorization: BASE_AUTH,
      acpBroker: broker,
      acpSelection: LIVE_QWEN_SELECTION,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('Expected ok outcome');
    expect(outcome.text).toBe('Trim the cobalt bridge opener to 5 seconds.');
    expect(outcome.providerCalled).toBe(true);
    expect(outcome.acpContinuationMode).toBe('exact');
    expect(outcome.acpBindingRefId).toBe('bindref-qwen-1');
    expect(outcome.acpBindingRevision).toBe(3);
    expect(outcome.usageKind).toBe('unknown');
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]).toEqual({
      version: 1,
      requestId: 'req-acp-1',
      editorGeneration: 2,
      grantGeneration: 3,
      grantId: 'grant-qwen-1',
      bindingId: 'bind-qwen-1',
      runId: 'run-acp-exact-1',
      epoch: 1,
      catalogProjectId: 'cat-a',
      timelineProjectId: 'project-a',
      sessionId: 'session-acp-1',
      conversationId: 'session-acp-1',
      promptText: 'What should we do with the opener?',
    });
    expect(executeCalls[0]!.historyContextText).toBeUndefined();

    // RESUME_FAILED must fail closed without retrying or downgrading to history mode.
    const failBroker: RemoteAcpTurnBroker = {
      execute: vi.fn<RemoteAcpTurnBroker['execute']>(async () => ({
        ok: false,
        code: 'RESUME_FAILED',
        message: 'Upstream Qwen session could not be resumed.',
        dispatchStarted: false,
      })),
      cancel: vi.fn(async () => ({ cancelled: false })),
    };
    const failedOutcome = await runHeadlessAcpTurn({
      runId: 'run-acp-exact-fail',
      epoch: 1,
      prompt: 'Continue please',
      sessionId: 'session-acp-1',
      projectSession: sessionA,
      editorSession: editorA,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: EXACT_ACP_ROUTE,
      authorization: BASE_AUTH,
      acpBroker: failBroker,
      acpSelection: LIVE_QWEN_SELECTION,
    });
    expect(failedOutcome).toMatchObject({
      ok: false,
      kind: 'failed',
      code: 'ACP_RESUME_FAILED',
      providerCalled: false,
    });
    expect(failBroker.execute).toHaveBeenCalledTimes(1);
  });

  it('history mode sends bounded screened context excluding drafts, secrets, failed rows, and duplicate current prompt', async () => {
    const editorA = makeEditorSession('project-a');
    const sessionA = makeProjectSession(
      'session-acp-1',
      [
        {
          id: 'm1',
          role: 'user',
          body: 'Our secret opener is the golden lighthouse.',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          body: 'Noted golden lighthouse.',
          createdAt: '2026-12-21T01:01:00.000Z',
        },
        {
          id: 'm3',
          role: 'user',
          body: 'api_key=sk-proj-1234567890abcdef123456',
          createdAt: '2026-12-21T01:02:00.000Z',
        },
        {
          id: 'm4',
          role: 'assistant',
          body: 'Failed partial output',
          failureKey: 'failed-turn',
          createdAt: '2026-12-21T01:03:00.000Z',
        },
        {
          id: 'm5',
          role: 'user',
          body: 'Recall the opener now.',
          createdAt: '2026-12-21T01:04:00.000Z',
        },
      ],
      { draft: 'Unsent draft text that must stay local' },
    );

    const executeCalls: Parameters<RemoteAcpTurnBroker['execute']>[0][] = [];
    const broker: RemoteAcpTurnBroker = {
      execute: vi.fn<RemoteAcpTurnBroker['execute']>(async (req) => {
        executeCalls.push(req);
        return {
          ok: true,
          text: 'The opener is the golden lighthouse.',
          kindDetail: 'answer',
          continuationMode: 'history',
          bindingRefId: 'bindref-new-history',
          bindingRevision: 1,
          usageKind: 'unknown',
        };
      }),
      cancel: vi.fn(async () => ({ cancelled: true })),
    };

    const outcome = await runHeadlessAcpTurn({
      runId: 'run-acp-hist-1',
      epoch: 1,
      prompt: 'Recall the opener now.',
      sessionId: 'session-acp-1',
      projectSession: sessionA,
      editorSession: editorA,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: HISTORY_ACP_ROUTE,
      authorization: BASE_AUTH,
      acpBroker: broker,
      acpSelection: LIVE_QWEN_SELECTION,
    });

    expect(outcome.ok).toBe(true);
    expect(executeCalls).toHaveLength(1);
    const historyText = executeCalls[0]!.historyContextText ?? '';
    expect(historyText).toContain('User: Our secret opener is the golden lighthouse.');
    expect(historyText).toContain('Assistant: Noted golden lighthouse.');
    expect(historyText).not.toContain('Unsent draft text');
    expect(historyText).not.toContain('sk-proj-');
    expect(historyText).not.toContain('Failed partial output');
    expect(historyText).not.toContain('Recall the opener now.');
  });

  it('refuses drift, local-only, missing exact bindingRefId, provider-runner misuse, and routes abort to scoped remote ACP cancel', async () => {
    const editorA = makeEditorSession('project-a');
    const sessionA = makeProjectSession('session-acp-1', []);
    const broker: RemoteAcpTurnBroker = {
      execute: vi.fn<RemoteAcpTurnBroker['execute']>(async () => ({
        ok: true,
        text: 'Should not execute',
        kindDetail: 'answer',
        continuationMode: 'exact',
        usageKind: 'unknown',
      })),
      cancel: vi.fn(async () => ({ cancelled: true })),
    };

    // 1. Local-only policy blocks ACP remote turn
    expect(
      await runHeadlessAcpTurn({
        runId: 'run-local',
        epoch: 1,
        prompt: 'Hi',
        sessionId: 'session-acp-1',
        projectSession: sessionA,
        editorSession: editorA,
        settings: { ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' },
        approvedRoute: EXACT_ACP_ROUTE,
        authorization: BASE_AUTH,
        acpBroker: broker,
        acpSelection: LIVE_QWEN_SELECTION,
      }),
    ).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'LOCAL_ONLY_POLICY',
      providerCalled: false,
    });

    // 2. Model drift & agent drift & effort drift & disconnected ACP all refuse with 0 broker calls
    for (const drifted of [
      null,
      { agentId: 'claude', modelOptionId: 'qwen3.8-flash', reasoningEffort: 'medium' },
      { agentId: 'qwen', modelOptionId: 'qwen4-max', reasoningEffort: 'medium' },
      { agentId: 'qwen', modelOptionId: 'qwen3.8-flash', reasoningEffort: 'high' },
    ]) {
      expect(
        await runHeadlessAcpTurn({
          runId: 'run-drift',
          epoch: 1,
          prompt: 'Hi',
          sessionId: 'session-acp-1',
          projectSession: sessionA,
          editorSession: editorA,
          settings: DEFAULT_AGENT_POLICY,
          approvedRoute: EXACT_ACP_ROUTE,
          authorization: BASE_AUTH,
          acpBroker: broker,
          acpSelection: drifted,
        }),
      ).toMatchObject({
        ok: false,
        kind: 'refused',
        code: 'MODEL_MISMATCH',
        providerCalled: false,
      });
    }

    // 3. Exact mode without opaque bindingRefId refuses
    expect(
      await runHeadlessAcpTurn({
        runId: 'run-no-ref',
        epoch: 1,
        prompt: 'Hi',
        sessionId: 'session-acp-1',
        projectSession: sessionA,
        editorSession: editorA,
        settings: DEFAULT_AGENT_POLICY,
        approvedRoute: { ...EXACT_ACP_ROUTE, bindingRefId: undefined },
        authorization: BASE_AUTH,
        acpBroker: broker,
        acpSelection: LIVE_QWEN_SELECTION,
      }),
    ).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'ROUTE_NOT_APPROVED',
      providerCalled: false,
    });

    // 4. Engine turn runner refuses ACP route directly (never silently falls back)
    const engineMock = makeMockEngineClient({ status: TESTED_STATUS, profileId: 'profile-1' });
    expect(
      await runHeadlessJoyCodeTurn({
        runId: 'run-wrong-executor',
        prompt: 'Hi',
        projectId: 'project-a',
        sessionId: 'session-acp-1',
        projectSession: sessionA,
        editorSession: editorA,
        engineClient: engineMock.client,
        settings: DEFAULT_AGENT_POLICY,
        approvedRoute: EXACT_ACP_ROUTE,
        acpSelection: null,
      }),
    ).toMatchObject({ ok: false, kind: 'refused', code: 'ACP_UNSUPPORTED', providerCalled: false });
    expect(engineMock.startRun).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();

    // 5. Abort routes to scoped remote ACP cancel
    const abortController = new AbortController();
    const cancelBroker: RemoteAcpTurnBroker = {
      execute: vi.fn<RemoteAcpTurnBroker['execute']>(async () => {
        abortController.abort();
        return {
          ok: false,
          code: 'CANCELLED',
          message: 'Cancelled by Telegram stop.',
          dispatchStarted: true,
        };
      }),
      cancel: vi.fn(async () => ({ cancelled: true })),
    };
    const cancelOutcome = await runHeadlessAcpTurn({
      runId: 'run-acp-cancel',
      epoch: 4,
      prompt: 'Cancel me',
      sessionId: 'session-acp-1',
      projectSession: sessionA,
      editorSession: editorA,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: EXACT_ACP_ROUTE,
      authorization: BASE_AUTH,
      acpBroker: cancelBroker,
      acpSelection: LIVE_QWEN_SELECTION,
      signal: abortController.signal,
    });
    expect(cancelOutcome).toMatchObject({
      ok: false,
      kind: 'cancelled',
      code: 'JOY_AGENT_ABORTED',
      providerCalled: true,
    });
    expect(cancelBroker.cancel).toHaveBeenCalledWith({
      version: 1,
      requestId: 'req-acp-1',
      editorGeneration: 2,
      bindingId: 'bind-qwen-1',
      runId: 'run-acp-cancel',
      epoch: 4,
    });

    // 6. Broker BUSY maps to ACP_BUSY refusal (never INTERNAL_ERROR)
    const busyBroker: RemoteAcpTurnBroker = {
      execute: vi.fn<RemoteAcpTurnBroker['execute']>(async () => ({
        ok: false,
        code: 'BUSY',
        message: 'Another turn is already active on this ACP session.',
        dispatchStarted: false,
      })),
      cancel: vi.fn(async () => ({ cancelled: false })),
    };
    const busyOutcome = await runHeadlessAcpTurn({
      runId: 'run-acp-busy',
      epoch: 1,
      prompt: 'While busy',
      sessionId: 'session-acp-1',
      projectSession: sessionA,
      editorSession: editorA,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: EXACT_ACP_ROUTE,
      authorization: BASE_AUTH,
      acpBroker: busyBroker,
      acpSelection: LIVE_QWEN_SELECTION,
    });
    expect(busyOutcome).toMatchObject({
      ok: false,
      kind: 'refused',
      code: 'ACP_BUSY',
      providerCalled: false,
    });

    // 7. Qwen canonical slug normalization: qwen-subscription/qwen3.8-flash matches pinned qwen3.8-flash
    const normBroker: RemoteAcpTurnBroker = {
      execute: vi.fn<RemoteAcpTurnBroker['execute']>(async () => ({
        ok: true,
        text: 'Normalized Qwen ok.',
        kindDetail: 'answer',
        continuationMode: 'exact',
        bindingRefId: 'bindref-qwen-1',
        bindingRevision: 3,
        modelId: 'qwen3.8-flash',
        usageKind: 'unknown',
      })),
      cancel: vi.fn(async () => ({ cancelled: false })),
    };
    const normOutcome = await runHeadlessAcpTurn({
      runId: 'run-acp-norm',
      epoch: 1,
      prompt: 'Check slug match',
      sessionId: 'session-acp-1',
      projectSession: sessionA,
      editorSession: editorA,
      settings: DEFAULT_AGENT_POLICY,
      approvedRoute: EXACT_ACP_ROUTE,
      authorization: BASE_AUTH,
      acpBroker: normBroker,
      acpSelection: {
        agentId: 'qwen',
        modelOptionId: 'qwen-subscription/qwen3.8-flash',
        reasoningEffort: 'medium',
      },
    });
    expect(normOutcome).toMatchObject({ ok: true, text: 'Normalized Qwen ok.' });
  });
});
