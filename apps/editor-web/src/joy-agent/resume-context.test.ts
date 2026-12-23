import { describe, expect, it } from 'vitest';
import {
  appendJoyCodePublicHistory,
  type JoyCodePublicEvent,
} from '@joy-media/joy-agent-engine/parts';
import type { JoyCodeProjectSession } from '@joy-media/project-persistence';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { EditorSession } from '../editor-session.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { buildJoyAgentContextInput } from './context-input.js';
import {
  buildJoyCodeResumeContext,
  containsCredentialLikeSecret,
  JOY_AGENT_RESUME_MAX_ROW_CHARS,
  JOY_AGENT_RESUME_MAX_ROWS,
} from './resume-context.js';

function makeSession(
  overrides: Partial<JoyCodeProjectSession> & {
    readonly id?: string;
    readonly messages?: JoyCodeProjectSession['conversation']['messages'];
    readonly draft?: string;
  } = {},
): JoyCodeProjectSession {
  const id = overrides.id ?? 'session-1';
  const messages = overrides.messages ?? [];
  return {
    id,
    createdAt: '2026-12-21T01:00:00.000Z',
    updatedAt: '2026-12-21T01:05:00.000Z',
    ...(overrides.title === undefined ? {} : { title: overrides.title }),
    ...(overrides.archivedAt === undefined ? {} : { archivedAt: overrides.archivedAt }),
    ...(overrides.draft === undefined ? {} : { draft: overrides.draft }),
    ...(overrides.publicHistory === undefined ? {} : { publicHistory: overrides.publicHistory }),
    conversation: overrides.conversation ?? {
      version: 1,
      id,
      status: 'completed',
      messages,
      updatedAt: '2026-12-21T01:05:00.000Z',
    },
  };
}

function makePublicHistory(
  projectId: string,
  sessionId: string,
  attempts: readonly {
    readonly runId: string;
    readonly attemptId: string;
    readonly messageId: string;
    readonly at: string;
    readonly text?: string;
    readonly status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
    readonly includeApprovalPart?: boolean;
  }[],
) {
  const events: JoyCodePublicEvent[] = [];
  for (const item of attempts) {
    events.push({
      version: 1,
      projectId,
      sessionId,
      runId: item.runId,
      attemptId: item.attemptId,
      type: 'start',
      sequence: 0,
      messageId: item.messageId,
      at: item.at,
    });
    let seq = 1;
    if (item.includeApprovalPart) {
      events.push({
        version: 1,
        projectId,
        sessionId,
        runId: item.runId,
        attemptId: item.attemptId,
        type: 'part',
        sequence: seq++,
        part: {
          version: 1,
          kind: 'approval',
          approvalId: `approval-${item.attemptId}`,
          callId: `call-${item.attemptId}`,
          status: 'approved',
        },
      });
    }
    if (item.text !== undefined) {
      events.push({
        version: 1,
        projectId,
        sessionId,
        runId: item.runId,
        attemptId: item.attemptId,
        type: 'part',
        sequence: seq++,
        part: {
          version: 1,
          kind: 'text',
          text: item.text,
        },
      });
    }
    if (item.status !== 'running') {
      events.push({
        version: 1,
        projectId,
        sessionId,
        runId: item.runId,
        attemptId: item.attemptId,
        type: 'terminal',
        sequence: seq++,
        status: item.status,
      });
    }
  }
  const history = appendJoyCodePublicHistory(undefined, events);
  if (history === undefined) throw new Error('Expected valid public history fixture');
  return history;
}

describe('JoyCode resume context builder (Task 2)', () => {
  it('merges completed public text, deduplicates duplicate legacy IDs, and excludes draft and current prompt', () => {
    const publicHistory = makePublicHistory('project-a', 'session-1', [
      {
        runId: 'run-1',
        attemptId: 'attempt-1',
        messageId: 'msg-public-1',
        at: '2026-12-21T01:01:00.000Z',
        text: 'Noted: our opener is the blue door.',
        status: 'completed',
        includeApprovalPart: true,
      },
      {
        runId: 'run-2',
        attemptId: 'attempt-2',
        messageId: 'msg-legacy-dup',
        at: '2026-12-21T01:02:00.000Z',
        text: 'Duplicate public text that must not appear twice.',
        status: 'completed',
      },
    ]);

    const session = makeSession({
      id: 'session-1',
      draft: 'Unsent desktop draft about secret red door',
      publicHistory,
      messages: [
        {
          id: 'msg-u1',
          role: 'user',
          body: 'Our opener is the blue door',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'msg-u1',
          role: 'user',
          body: 'Our opener is the blue door',
          createdAt: '2026-12-21T01:00:01.000Z',
        },
        {
          id: 'msg-legacy-dup',
          role: 'assistant',
          body: 'Keep the cut calm and bright.',
          createdAt: '2026-12-21T01:02:00.000Z',
        },
        {
          id: 'msg-current-retry',
          role: 'user',
          body: 'Shorten that opener.',
          createdAt: '2026-12-21T01:03:00.000Z',
        },
      ],
    });

    const result = buildJoyCodeResumeContext({
      projectId: 'project-a',
      session,
      currentPrompt: 'Shorten that opener.',
    });

    expect(result.requiredContextMissing).toBe(false);
    expect(result.messages).toEqual([
      { role: 'user', body: 'Our opener is the blue door' },
      { role: 'assistant', body: 'Noted: our opener is the blue door.' },
      { role: 'assistant', body: 'Keep the cut calm and bright.' },
    ]);
    const serialized = JSON.stringify(result.messages);
    expect(serialized.match(/Our opener is the blue door/g)).toHaveLength(1);
    expect(serialized).not.toContain('Unsent desktop draft');
    expect(serialized).not.toContain('Shorten that opener.');
    expect(serialized).not.toContain('approval-attempt-1');
    expect(serialized).not.toContain('Duplicate public text');
  });

  it('filters failed legacy cards, interrupted/running public attempts, and secret-bearing rows', () => {
    const publicHistory = makePublicHistory('project-a', 'session-1', [
      {
        runId: 'run-1',
        attemptId: 'attempt-1',
        messageId: 'msg-completed',
        at: '2026-12-21T01:01:00.000Z',
        text: 'Locked opener: blue door at 00:00.',
        status: 'completed',
      },
      {
        runId: 'run-2',
        attemptId: 'attempt-2',
        messageId: 'msg-interrupted',
        at: '2026-12-21T01:02:00.000Z',
        text: 'Partial interrupted reply that must be ignored.',
        status: 'interrupted',
      },
      {
        runId: 'run-3',
        attemptId: 'attempt-3',
        messageId: 'msg-failed',
        at: '2026-12-21T01:03:00.000Z',
        text: 'Failed partial output that must be ignored.',
        status: 'failed',
      },
      {
        runId: 'run-4',
        attemptId: 'attempt-4',
        messageId: 'msg-running',
        at: '2026-12-21T01:04:00.000Z',
        text: 'In-flight stream fragment that must be ignored.',
        status: 'running',
      },
    ]);

    const session = makeSession({
      id: 'session-1',
      publicHistory,
      messages: [
        {
          id: 'msg-u1',
          role: 'user',
          body: 'Our opener is the blue door',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'msg-fail-card',
          role: 'assistant',
          body: 'Network error card text',
          createdAt: '2026-12-21T01:01:30.000Z',
          failureKey: 'network',
        },
        {
          id: 'msg-secret',
          role: 'user',
          body: 'Use sk-live-1234567890abcdefghijklmnop for this edit',
          createdAt: '2026-12-21T01:01:45.000Z',
        },
        {
          id: 'msg-bot-token',
          role: 'user',
          body: 'Bot token 123456789:AAFakeTelegramToken1234567890abcd',
          createdAt: '2026-12-21T01:01:50.000Z',
        },
      ],
    });

    const result = buildJoyCodeResumeContext({
      projectId: 'project-a',
      session,
      currentPrompt: 'Shorten that opener.',
    });

    expect(result.messages).toEqual([
      { role: 'user', body: 'Our opener is the blue door' },
      { role: 'assistant', body: 'Locked opener: blue door at 00:00.' },
    ]);
    expect(result.filteredFailedOrPartialRows).toBeGreaterThanOrEqual(4);
    expect(result.screenedSecretRows).toBe(2);
    expect(JSON.stringify(result.messages)).not.toContain('sk-live');
    expect(JSON.stringify(result.messages)).not.toContain('AAFakeTelegramToken');
    expect(JSON.stringify(result.messages)).not.toContain('Partial interrupted');
    expect(JSON.stringify(result.messages)).not.toContain('Network error card');
  });

  it('rejects public history belonging to a different project even when session IDs match', () => {
    const projectBPublicHistory = makePublicHistory('project-b', 'shared-session-id', [
      {
        runId: 'run-b',
        attemptId: 'attempt-b',
        messageId: 'msg-b1',
        at: '2026-12-21T01:01:00.000Z',
        text: 'Project B answer: red barn.',
        status: 'completed',
      },
    ]);

    const sessionA = makeSession({
      id: 'shared-session-id',
      publicHistory: projectBPublicHistory,
      messages: [
        {
          id: 'msg-a1',
          role: 'user',
          body: 'Our opener is the blue door',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
      ],
    });

    const result = buildJoyCodeResumeContext({
      projectId: 'project-a',
      session: sessionA,
      currentPrompt: 'Shorten that opener.',
    });

    expect(result.messages).toEqual([{ role: 'user', body: 'Our opener is the blue door' }]);
    expect(JSON.stringify(result.messages)).not.toContain('red barn');
  });

  it('prefers up to 8 newest complete exchanges in chronological order and bounds per-row length', () => {
    const messages: JoyCodeProjectSession['conversation']['messages'][number][] = [];
    for (let turn = 1; turn <= 6; turn += 1) {
      messages.push({
        id: `u-${turn}`,
        role: 'user',
        body: turn === 6 ? `Turn 6 prompt ${'x'.repeat(1500)}` : `Turn ${turn} prompt`,
        createdAt: `2026-12-21T01:0${turn}:00.000Z`,
      });
      messages.push({
        id: `a-${turn}`,
        role: 'assistant',
        body: `Turn ${turn} answer`,
        createdAt: `2026-12-21T01:0${turn}:30.000Z`,
      });
    }
    // Trailing unanswered user row from an interrupted attempt
    messages.push({
      id: 'u-interrupted',
      role: 'user',
      body: 'Interrupted prompt with no reply',
      createdAt: '2026-12-21T01:09:00.000Z',
    });

    const session = makeSession({ id: 'session-1', messages });
    const result = buildJoyCodeResumeContext({
      projectId: 'project-a',
      session,
      currentPrompt: 'Follow up',
    });

    expect(result.messages).toHaveLength(JOY_AGENT_RESUME_MAX_ROWS);
    // Must pick newest 4 complete exchanges (turns 3, 4, 5, 6) in chronological order
    expect(result.messages.map((m) => m.body.slice(0, 14))).toEqual([
      'Turn 3 prompt',
      'Turn 3 answer',
      'Turn 4 prompt',
      'Turn 4 answer',
      'Turn 5 prompt',
      'Turn 5 answer',
      'Turn 6 prompt ',
      'Turn 6 answer',
    ]);
    expect(result.messages[6]!.body.length).toBeLessThanOrEqual(JOY_AGENT_RESUME_MAX_ROW_CHARS);
    expect(result.truncatedBodies).toBe(true);
    expect(result.omittedOlderRows).toBe(5);
  });

  it('reports cleanly and asks for clarification when required prior context cannot fit in byte budget', () => {
    const session = makeSession({
      id: 'session-1',
      messages: [
        {
          id: 'u-1',
          role: 'user',
          body: 'Our opener is the blue door '.repeat(25),
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'a-1',
          role: 'assistant',
          body: 'Understood, the blue door opens the film '.repeat(20),
          createdAt: '2026-12-21T01:01:00.000Z',
        },
      ],
    });

    const result = buildJoyCodeResumeContext({
      projectId: 'project-a',
      session,
      currentPrompt: 'Shorten that opener.',
      maxBytes: 64,
    });

    expect(result.messages).toEqual([]);
    expect(result.budgetExceeded).toBe(true);
    expect(result.requiredContextMissing).toBe(true);
    expect(result.clarificationMessage).toBeDefined();
    expect(result.clarificationMessage).toMatch(/clarif|restate|fit/i);
  });

  it('screens credential-like prompt fixtures without rejecting normal film editing prompts', () => {
    expect(containsCredentialLikeSecret('Shorten that opener.')).toBe(false);
    expect(containsCredentialLikeSecret('/apply shorten the blue door clip to 6 seconds')).toBe(
      false,
    );
    expect(containsCredentialLikeSecret('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')).toBe(true);
    expect(containsCredentialLikeSecret('api_key=supersecretvalue123456')).toBe(true);
    expect(containsCredentialLikeSecret('sk-proj-1234567890abcdefghijklmnop')).toBe(true);
    expect(containsCredentialLikeSecret('123456789:AAFakeTelegramBotToken_1234567890')).toBe(true);
  });

  it('integrates with buildJoyAgentContextInput via joyCodeSession without carrying draft or approvals', () => {
    const store = new Map<string, string>();
    const editorSession = new EditorSession(
      {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
      { ...buildReferenceSpikeProject(), id: 'project-a' },
      INITIAL_EDITOR_PROJECT,
    );
    const savedSession = makeSession({
      id: 'session-1',
      draft: 'Unsent draft must never appear',
      messages: [
        {
          id: 'm1',
          role: 'user',
          body: 'Our opener is the blue door',
          createdAt: '2026-12-21T01:00:00.000Z',
        },
        {
          id: 'm2',
          role: 'assistant',
          body: 'Confirmed blue door.',
          createdAt: '2026-12-21T01:01:00.000Z',
        },
      ],
    });

    const contextInput = buildJoyAgentContextInput({
      session: editorSession,
      joyCodeSession: {
        projectId: 'project-a',
        session: savedSession,
        currentPrompt: 'Shorten that opener.',
      },
    });

    expect(contextInput.conversation).toEqual([
      { role: 'user', body: 'Our opener is the blue door' },
      { role: 'assistant', body: 'Confirmed blue door.' },
    ]);
    expect(JSON.stringify(contextInput)).not.toContain('Unsent draft');
  });
});
