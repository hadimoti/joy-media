import { describe, expect, it } from 'vitest';
import {
  projectJoyCodeSessionSupportReport,
  serializeJoyCodeSessionSupportReport,
  type JoyCodeSessionSupportReport,
} from './joy-code-diagnostics.js';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';
import { appendJoyCodeSessionEvent } from './joy-code-session-contract.js';
import {
  appendJoyCodeSessionPublicEvents,
  createJoyCodeProjectSession,
  createJoyCodeSessionProject,
} from './joy-code-session-project.js';
import { parseJoyCodePublicEvent } from '@joy-media/joy-agent-engine/parts';

describe('Joy Code support diagnostics projection', () => {
  it('exports only one validated session and its matching safe run metadata', () => {
    const projectId = 'project-secret';
    let contract = createJoyCodeSessionProject(
      projectId,
      'session-safe-1',
      '2026-11-24T10:00:00.000Z',
    );
    contract = createJoyCodeProjectSession(
      contract,
      'session-other',
      '2026-11-24T10:00:30.000Z',
      'event-session-other',
    );
    contract = {
      ...contract,
      activeSessionId: 'session-safe-1',
    };
    contract = {
      ...contract,
      sessions: contract.sessions.map((session) =>
        session.id !== 'session-safe-1'
          ? session
          : {
              ...session,
              draft: 'draft prompt private',
              conversation: {
                ...session.conversation,
                status: 'failed' as const,
                messages: [
                  {
                    id: 'message-private',
                    role: 'user' as const,
                    createdAt: '2026-11-24T10:01:00.000Z',
                    body: 'raw prompt API_KEY=secret C:\\private\\project.json',
                  },
                ],
              },
            },
      ),
    };
    contract = appendJoyCodeSessionEvent(contract, projectId, {
      schemaVersion: 1,
      id: 'event-private',
      projectId,
      sessionId: 'session-safe-1',
      sequence: 2,
      revision: 2,
      at: '2026-11-24T10:02:00.000Z',
      kind: 'plan.applied',
      summaryCode: 'text-edit',
      runId: 'run-safe-1',
      baseRevision: 'head-base-1',
      resultRevision: 'head-result-2',
      operationCount: 1,
      artifactRefs: [{ id: 'asset-private', kind: 'media' }],
    });
    contract = appendJoyCodeSessionEvent(contract, projectId, {
      schemaVersion: 1,
      id: 'event-other-session',
      projectId,
      sessionId: 'session-other',
      sequence: 3,
      revision: 3,
      at: '2026-11-24T10:03:00.000Z',
      kind: 'run.failed',
      summaryCode: 'workflow-run',
      runId: 'run-other',
      operationCount: 0,
    });

    const report = projectJoyCodeSessionSupportReport(contract, 'session-safe-1', {
      version: 1,
      projectId,
      conversationId: 'session-safe-1',
      state: 'failed',
      run: {
        scope: { projectId, runId: 'run-safe-1', epoch: 2, seq: 5 },
        state: 'failed',
        changeSetVersion: 1,
        artifacts: [{ kind: 'verification', id: 'artifact-private', version: 1 }],
        updatedAt: '2026-11-24T10:04:00.000Z',
        display: 'A safe short summary',
        errorCode: 'JOY_AGENT_TIMEOUT',
      },
    });
    const serialized = JSON.stringify(report);

    expect(report).toMatchObject({
      schemaVersion: 1,
      status: 'ready',
      scope: { sessionId: 'session-safe-1' },
      session: { revision: 3, status: 'failed', messageCount: 1, eventCount: 1 },
      events: [
        {
          sequence: 2,
          revision: 2,
          kind: 'plan.applied',
          summaryCode: 'text-edit',
          runId: 'run-safe-1',
          baseRevision: 'head-base-1',
          resultRevision: 'head-result-2',
        },
      ],
      run: {
        runId: 'run-safe-1',
        epoch: 2,
        sequence: 5,
        stage: 'failed',
        errorCode: 'JOY_AGENT_TIMEOUT',
      },
    });
    expect(serialized).not.toMatch(
      /secret|private|raw prompt|draft prompt|API_KEY|Users|project\.json|asset-private|artifact-private|run-other/,
    );
  });

  it('keeps a legacy session run scoped without exporting its original identifier', () => {
    const sessionId = 'Private conversation فارسی';
    const projectId = 'saved-catalog-project';
    const embeddedProjectId = 'embedded-timeline-project';
    const contract = createJoyCodeSessionProject(
      embeddedProjectId,
      sessionId,
      '2026-11-24T10:00:00.000Z',
    );
    const snapshot = {
      version: 1,
      projectId,
      conversationId: joyCodeRunConversationId(sessionId),
      state: 'failed',
      run: {
        scope: { projectId, runId: 'run-legacy', epoch: 2, seq: 5 },
        state: 'failed',
        changeSetVersion: 1,
        artifacts: [],
        updatedAt: '2026-11-24T10:04:00.000Z',
        display: 'A safe short summary',
        errorCode: 'JOY_AGENT_TIMEOUT',
      },
    };
    expect(projectJoyCodeSessionSupportReport(contract, sessionId, snapshot)).not.toHaveProperty(
      'run',
    );
    const report = projectJoyCodeSessionSupportReport(contract, sessionId, snapshot, projectId);
    expect(report).toMatchObject({ run: { runId: 'run-legacy', errorCode: 'JOY_AGENT_TIMEOUT' } });
    expect(serializeJoyCodeSessionSupportReport(report)).not.toContain(sessionId);
  });

  it('refuses a session from another scope and omits malformed lifecycle data', () => {
    const contract = createJoyCodeSessionProject(
      'project-safe',
      'session-one',
      '2026-11-24T10:00:00.000Z',
    );
    expect(projectJoyCodeSessionSupportReport(contract, 'session-other')).toMatchObject({
      status: 'session-missing',
      scope: { sessionId: 'session-other' },
    });
    const corrupt = projectJoyCodeSessionSupportReport(
      { ...contract, sessions: 'raw secret path' },
      'session-one',
      { run: { display: 'raw secret path' } },
    );
    expect(corrupt.status).toBe('corrupt');
    expect(JSON.stringify(corrupt)).not.toMatch(/raw secret|path/);
  });

  it('rebuilds an allowlisted payload before serialization', () => {
    const safe = projectJoyCodeSessionSupportReport(
      createJoyCodeSessionProject('project-safe', 'session-safe', '2026-11-24T10:00:00.000Z'),
      'session-safe',
    );
    const injected = {
      ...safe,
      secret: 'raw provider key',
      session: { ...safe.session, prompt: 'private prompt' },
      events: [{ secret: 'private path', ...(safe.events[0] ?? {}) }],
    } as unknown as JoyCodeSessionSupportReport;

    const serialized = serializeJoyCodeSessionSupportReport(injected);
    expect(serialized).not.toMatch(/provider key|private prompt|private path|secret/);
    expect(JSON.parse(serialized)).not.toHaveProperty('secret');
  });

  it('reports only a matching current phase duration and an authoritative interrupted outcome', () => {
    const contract = createJoyCodeSessionProject(
      'project-safe',
      'session-safe',
      '2026-11-24T10:00:00.000Z',
    );
    const snapshot = {
      version: 1,
      projectId: 'project-safe',
      conversationId: 'session-safe',
      state: 'preparing',
      run: {
        scope: { projectId: 'project-safe', runId: 'run-safe', epoch: 1, seq: 2 },
        state: 'preparing',
        changeSetVersion: 0,
        artifacts: [],
        updatedAt: '2026-11-24T10:00:08.000Z',
      },
    };

    const report = projectJoyCodeSessionSupportReport(
      contract,
      'session-safe',
      snapshot,
      undefined,
      { runId: 'run-safe', phase: 'inspecting', phaseStartedAt: '2026-11-24T10:00:00.000Z' },
      Date.parse('2026-11-24T10:00:08.750Z'),
    );

    expect(report.run).toMatchObject({
      phase: 'inspecting',
      phaseElapsedMs: 8_750,
    });
    expect(
      serializeJoyCodeSessionSupportReport(report, Date.parse('2026-11-24T10:00:08.750Z')),
    ).toContain('"phaseElapsedMs": 8750');

    const interrupted = projectJoyCodeSessionSupportReport(
      contract,
      'session-safe',
      {
        ...snapshot,
        state: 'interrupted',
        run: {
          ...snapshot.run,
          state: 'interrupted',
          errorCode: 'JOY_AGENT_INTERRUPTED',
          updatedAt: '2026-11-24T10:00:08.000Z',
        },
      },
      undefined,
      { runId: 'run-safe', phase: 'inspecting', phaseStartedAt: '2026-11-24T10:00:00.000Z' },
      Date.parse('2026-11-24T10:00:08.750Z'),
    );
    expect(interrupted.run).toMatchObject({ recoveryOutcome: 'interrupted' });
    expect(interrupted.run).not.toHaveProperty('phaseElapsedMs');
  });

  it('clamps elapsed time, omits invalid or mismatched phase data, and strips injected fields', () => {
    const contract = createJoyCodeSessionProject(
      'project-safe',
      'session-safe',
      '2026-11-24T10:00:00.000Z',
    );
    const snapshot = {
      version: 1,
      projectId: 'project-safe',
      conversationId: 'session-safe',
      state: 'preparing',
      run: {
        scope: { projectId: 'project-safe', runId: 'run-safe', epoch: 1, seq: 1 },
        state: 'preparing',
        changeSetVersion: 0,
        artifacts: [],
        updatedAt: '2026-11-24T10:00:00.000Z',
      },
    };
    const clamped = projectJoyCodeSessionSupportReport(
      contract,
      'session-safe',
      snapshot,
      undefined,
      { runId: 'run-safe', phase: 'planning', phaseStartedAt: '2026-11-23T00:00:00.000Z' },
      Date.parse('2026-11-26T00:00:00.000Z'),
    );
    const missing = projectJoyCodeSessionSupportReport(
      contract,
      'session-safe',
      snapshot,
      undefined,
      { runId: 'other-run', phase: 'planning', phaseStartedAt: 'not a date' },
      Date.parse('2026-11-24T10:00:05.000Z'),
    );
    const invalidTimestamp = projectJoyCodeSessionSupportReport(
      contract,
      'session-safe',
      snapshot,
      undefined,
      { runId: 'run-safe', phase: 'planning', phaseStartedAt: 'not a date' },
      Date.parse('2026-11-24T10:00:05.000Z'),
    );
    const invalidClock = projectJoyCodeSessionSupportReport(
      contract,
      'session-safe',
      snapshot,
      undefined,
      { runId: 'run-safe', phase: 'planning', phaseStartedAt: '2026-11-24T10:00:00.000Z' },
      Number.POSITIVE_INFINITY,
    );
    const arrayPhase = projectJoyCodeSessionSupportReport(
      contract,
      'session-safe',
      snapshot,
      undefined,
      {
        runId: 'run-safe',
        phase: ['planning'] as unknown as string,
        phaseStartedAt: '2026-11-24T10:00:00.000Z',
      },
      Date.parse('2026-11-24T10:00:05.000Z'),
    );
    const hostile = {
      ...clamped,
      run: {
        ...clamped.run,
        phaseElapsedMs: Number.POSITIVE_INFINITY,
        phaseStartedAt: 'C:\\private\\project.json',
        secret: 'raw token',
        recoveryOutcome: 'interrupted',
      },
    } as unknown as JoyCodeSessionSupportReport;
    const arrayPhaseReport = {
      ...clamped,
      run: { ...clamped.run, phase: ['planning'], phaseElapsedMs: 5_000 },
    } as unknown as JoyCodeSessionSupportReport;

    expect(clamped.run?.phaseElapsedMs).toBe(86_400_000);
    expect(missing.run).not.toHaveProperty('phaseElapsedMs');
    expect(missing.run).not.toHaveProperty('phase');
    expect(invalidTimestamp.run).not.toHaveProperty('phaseElapsedMs');
    expect(invalidClock.run).not.toHaveProperty('phaseElapsedMs');
    expect(arrayPhase.run).not.toHaveProperty('phase');
    expect(arrayPhase.run).not.toHaveProperty('phaseElapsedMs');
    expect(
      serializeJoyCodeSessionSupportReport(hostile, Date.parse('2026-11-26T00:00:00.000Z')),
    ).not.toMatch(/Infinity|private|project\.json|raw token|phaseStartedAt|secret/);
    expect(JSON.parse(serializeJoyCodeSessionSupportReport(hostile)).run).not.toHaveProperty(
      'recoveryOutcome',
    );
    expect(
      JSON.parse(serializeJoyCodeSessionSupportReport(arrayPhaseReport)).run,
    ).not.toHaveProperty('phase');
  });

  it('keeps exported lifecycle history within the established event cap', () => {
    const projectId = 'project-safe';
    const sessionId = 'session-safe';
    let contract = createJoyCodeSessionProject(projectId, sessionId, '2026-11-24T10:00:00.000Z');
    for (let sequence = 1; sequence <= 45; sequence += 1) {
      contract = appendJoyCodeSessionEvent(contract, projectId, {
        schemaVersion: 1,
        id: `event-${sequence}`,
        projectId,
        sessionId,
        sequence,
        revision: sequence,
        at: '2026-11-24T10:00:00.000Z',
        kind: 'run.failed',
        summaryCode: 'workflow-run',
        runId: 'run-safe',
        operationCount: 0,
      });
    }

    const report = projectJoyCodeSessionSupportReport(contract, sessionId);

    expect(report.events).toHaveLength(40);
    expect(report.session).toMatchObject({ eventCount: 45, truncatedEventCount: 5 });
  });

  it('never leaks publicHistory text, private reasoning, tool args, or approvalId in support reports', () => {
    const projectId = 'project-public-diag';
    const sessionId = 'session-public-diag';
    const at = '2026-12-15T00:00:00.000Z';
    const base = createJoyCodeSessionProject(projectId, sessionId, at);
    const scope = {
      version: 1,
      projectId,
      sessionId,
      runId: 'run-diag-1',
      attemptId: 'attempt-diag-1',
    };
    const withPublicHistory = appendJoyCodeSessionPublicEvents(
      base,
      [
        parseJoyCodePublicEvent(
          JSON.stringify({
            ...scope,
            type: 'start',
            sequence: 0,
            messageId: 'reply-diag-1',
            at,
            userMessage: { id: 'prompt-diag-1', text: 'USER_PROMPT_SECRET_TEXT' },
          }),
        ),
        parseJoyCodePublicEvent(
          JSON.stringify({
            ...scope,
            type: 'part',
            sequence: 1,
            part: {
              version: 1,
              kind: 'approval',
              approvalId: 'approval-secret-id-999',
              callId: 'call-secret-id-888',
              status: 'approved',
            },
          }),
        ),
        parseJoyCodePublicEvent(
          JSON.stringify({
            ...scope,
            type: 'part',
            sequence: 2,
            part: {
              version: 1,
              kind: 'tool-status',
              callId: 'call-secret-id-888',
              toolId: 'trim-tool-secret',
              status: 'completed',
            },
          }),
        ),
        parseJoyCodePublicEvent(
          JSON.stringify({
            ...scope,
            type: 'part',
            sequence: 3,
            part: {
              version: 1,
              kind: 'text',
              text: 'ASSISTANT_PUBLIC_ANSWER_TEXT',
            },
          }),
        ),
        parseJoyCodePublicEvent(
          JSON.stringify({
            ...scope,
            type: 'terminal',
            sequence: 4,
            status: 'completed',
          }),
        ),
      ],
      at,
    );
    expect(withPublicHistory).toBeDefined();

    const report = projectJoyCodeSessionSupportReport(withPublicHistory, sessionId);
    const serialized = serializeJoyCodeSessionSupportReport(report);

    expect(report.status).toBe('ready');
    for (const forbidden of [
      'USER_PROMPT_SECRET_TEXT',
      'ASSISTANT_PUBLIC_ANSWER_TEXT',
      'approval-secret-id-999',
      'call-secret-id-888',
      'trim-tool-secret',
      'approvalId',
      'publicHistory',
      'rawArgs',
      'privateReasoning',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
