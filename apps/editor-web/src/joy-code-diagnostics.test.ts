import { describe, expect, it } from 'vitest';
import {
  projectJoyCodeSessionSupportReport,
  serializeJoyCodeSessionSupportReport,
  type JoyCodeSessionSupportReport,
} from './joy-code-diagnostics.js';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';
import { appendJoyCodeSessionEvent } from './joy-code-session-contract.js';
import {
  createJoyCodeProjectSession,
  createJoyCodeSessionProject,
} from './joy-code-session-project.js';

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
});
