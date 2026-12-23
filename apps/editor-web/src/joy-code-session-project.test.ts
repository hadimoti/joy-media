import { describe, expect, it } from 'vitest';
import {
  createJoyCodeConversation,
  joyCodeConversationKey,
  saveJoyCodeConversation,
} from './joy-code-conversation.js';
import {
  activateJoyCodeProjectSession,
  appendJoyCodeSessionMessage,
  appendJoyCodeSessionPublicEvents,
  archiveJoyCodeProjectSession,
  branchJoyCodeProjectSession,
  createJoyCodeProjectSession,
  createJoyCodeSessionProject,
  deleteJoyCodeProjectSession,
  getJoyCodePublicHistoryEvictedCount,
  joyCodeLocalSessionIndexKey,
  loadJoyCodeLocalSessionProject,
  renameJoyCodeProjectSession,
  restoreJoyCodeProjectSession,
  saveJoyCodeLocalSessionProject,
  updateJoyCodeSessionConversation,
  updateJoyCodeSessionDraft,
  updateJoyCodeSessionDraftForSession,
} from './joy-code-session-project.js';
import { parseJoyCodePublicEvent } from '@joy-media/joy-agent-engine/parts';

function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial));
  return {
    entries,
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
  };
}

describe('Browser project session fallback', () => {
  it('reopens the selected session and isolates session records by project', () => {
    const storage = memoryStorage();
    const projectA = 'browser-project-a';
    const projectB = 'browser-project-b';
    saveJoyCodeConversation(
      storage,
      projectA,
      createJoyCodeConversation('legacy-session-a', '2026-11-24T10:00:00.000Z'),
    );
    const a = loadJoyCodeLocalSessionProject(storage, projectA);
    expect(a.status).toBe('ready');
    if (a.status !== 'ready') throw new Error('project A did not load');

    let contract = createJoyCodeProjectSession(
      a.record,
      'session-b',
      '2026-11-24T10:01:00.000Z',
      'event-b',
    );
    contract = updateJoyCodeSessionDraft(contract, 'unsent message');
    contract = renameJoyCodeProjectSession(
      contract,
      'session-b',
      'Planning notes',
      '2026-11-24T10:02:00.000Z',
      'event-rename-b',
    );
    contract = archiveJoyCodeProjectSession(
      contract,
      'session-b',
      '2026-11-24T10:03:00.000Z',
      'event-archive-b',
    );
    contract = restoreJoyCodeProjectSession(
      contract,
      'session-b',
      '2026-11-24T10:04:00.000Z',
      'event-restore-b',
    );
    contract = activateJoyCodeProjectSession(
      contract,
      'legacy-session-a',
      '2026-11-24T10:05:00.000Z',
      'event-activate-a',
    );
    contract = updateJoyCodeSessionConversation(contract, {
      version: 1,
      id: 'legacy-session-a',
      status: 'draft',
      messages: [
        {
          id: 'message-a',
          role: 'user',
          body: 'Project A only',
          createdAt: '2026-11-24T10:05:00.000Z',
          parts: [],
        },
      ],
      updatedAt: '2026-11-24T10:05:00.000Z',
    });
    saveJoyCodeLocalSessionProject(storage, projectA, contract);

    const reopened = loadJoyCodeLocalSessionProject(storage, projectA);
    expect(reopened).toMatchObject({
      status: 'ready',
      source: 'local-index',
      record: {
        activeSessionId: 'legacy-session-a',
        sessions: [
          { id: 'session-b', title: 'Planning notes', draft: 'unsent message' },
          { id: 'legacy-session-a', conversation: { messages: [{ body: 'Project A only' }] } },
        ],
      },
    });
    expect(loadJoyCodeLocalSessionProject(storage, projectB)).toEqual({ status: 'missing' });
    expect(storage.getItem(joyCodeConversationKey(projectA))).not.toBeNull();
    expect(storage.getItem(joyCodeLocalSessionIndexKey(projectB))).toBeNull();
  });

  it('keeps a valid fallback available without overwriting a corrupt local index', () => {
    const projectId = 'project-corrupt-index';
    const storage = memoryStorage({
      [joyCodeLocalSessionIndexKey(projectId)]: '{corrupt',
    });
    saveJoyCodeConversation(
      storage,
      projectId,
      createJoyCodeConversation('legacy-session', '2026-11-24T10:00:00.000Z'),
    );
    const result = loadJoyCodeLocalSessionProject(storage, projectId);
    expect(result).toMatchObject({
      status: 'corrupt',
      fallback: { activeSessionId: 'legacy-session' },
    });
    expect(storage.getItem(joyCodeLocalSessionIndexKey(projectId))).toBe('{corrupt');
  });

  it('refuses to save an index after browser storage denies its atomic write', () => {
    const projectId = 'project-storage-denied';
    const storage = memoryStorage();
    const initial = createJoyCodeSessionProject(projectId, 'session-a', '2026-11-24T10:00:00.000Z');
    storage.setItem = () => {
      throw new Error('quota');
    };
    expect(() => saveJoyCodeLocalSessionProject(storage, projectId, initial)).toThrow(
      /could not be saved/i,
    );
    expect(storage.getItem(joyCodeLocalSessionIndexKey(projectId))).toBeNull();
  });

  it('rejects a stale Browser tab instead of overwriting the newer session index', () => {
    const storage = memoryStorage();
    const projectId = 'shared-project';
    const initial = createJoyCodeSessionProject(
      projectId,
      'session-one',
      '2026-11-24T10:00:00.000Z',
    );
    saveJoyCodeLocalSessionProject(storage, projectId, initial, null);
    const expected = storage.getItem(joyCodeLocalSessionIndexKey(projectId));
    if (expected === null) throw new Error('missing saved index');

    const newer = createJoyCodeProjectSession(
      initial,
      'session-two',
      '2026-11-24T10:01:00.000Z',
      'event-create-two',
    );
    saveJoyCodeLocalSessionProject(storage, projectId, newer, expected);
    const latest = storage.getItem(joyCodeLocalSessionIndexKey(projectId));
    expect(latest).not.toBe(expected);

    const stale = createJoyCodeProjectSession(
      initial,
      'session-stale',
      '2026-11-24T10:02:00.000Z',
      'event-create-stale',
    );
    expect(() => saveJoyCodeLocalSessionProject(storage, projectId, stale, expected)).toThrow(
      /CONFLICT/i,
    );
    expect(storage.getItem(joyCodeLocalSessionIndexKey(projectId))).toBe(latest);
  });

  it('deletes one session and only its event rows while keeping the remaining index valid', () => {
    let contract = createJoyCodeSessionProject(
      'project-delete',
      'session-a',
      '2026-11-24T10:00:00.000Z',
    );
    contract = createJoyCodeProjectSession(
      contract,
      'session-b',
      '2026-11-24T10:01:00.000Z',
      'event-b',
    );
    contract = activateJoyCodeProjectSession(
      contract,
      'session-a',
      '2026-11-24T10:02:00.000Z',
      'event-a-active',
    );
    contract = deleteJoyCodeProjectSession(
      contract,
      'session-b',
      'event-delete-active',
      '2026-11-24T10:03:00.000Z',
    );
    expect(contract.sessions.map((session) => session.id)).toEqual(['session-a']);
    expect(contract.events.every((event) => event.sessionId === 'session-a')).toBe(true);
    expect(contract.activeSessionId).toBe('session-a');
  });

  it('surfaces evictedMessageCount after public history folds past the 24-message cap', () => {
    const projectId = 'project-evict';
    const sessionId = 'session-evict';
    const at = '2026-12-15T00:00:00.000Z';
    let contract = createJoyCodeSessionProject(projectId, sessionId, at);
    expect(getJoyCodePublicHistoryEvictedCount(contract.sessions[0]?.publicHistory)).toBe(0);

    for (let turn = 0; turn < 27; turn++) {
      const scope = {
        version: 1,
        projectId,
        sessionId,
        runId: `run-${turn}`,
        attemptId: `attempt-${turn}`,
      };
      const next = appendJoyCodeSessionPublicEvents(
        contract,
        [
          parseJoyCodePublicEvent(
            JSON.stringify({
              ...scope,
              type: 'start',
              sequence: 0,
              messageId: `reply-${turn}`,
              at,
            }),
          ),
          parseJoyCodePublicEvent(
            JSON.stringify({
              ...scope,
              type: 'part',
              sequence: 1,
              part: { version: 1, kind: 'text', text: `Reply ${turn}` },
            }),
          ),
          parseJoyCodePublicEvent(
            JSON.stringify({
              ...scope,
              type: 'terminal',
              sequence: 2,
              status: 'completed',
            }),
          ),
        ],
        at,
      );
      expect(next).toBeDefined();
      contract = next!;
    }
    expect(getJoyCodePublicHistoryEvictedCount(contract.sessions[0]?.publicHistory)).toBe(3);
  });

  it('branches an active session at a chosen assistant message while preserving the original session intact', () => {
    const storage = memoryStorage();
    const projectId = 'project-branch';
    const baseId = 'session-main';
    let contract = createJoyCodeSessionProject(projectId, baseId, '2026-12-19T10:00:00.000Z');
    contract = renameJoyCodeProjectSession(
      contract,
      baseId,
      'Reel 5 grading',
      '2026-12-19T10:01:00.000Z',
      'event-rename-main',
    );
    contract = updateJoyCodeSessionConversation(contract, {
      version: 1,
      id: baseId,
      status: 'completed',
      messages: [
        {
          id: 'u-1',
          role: 'user',
          body: 'Build the 9:16 3D scene.',
          createdAt: '2026-12-19T10:02:00.000Z',
        },
        {
          id: 'a-1',
          role: 'assistant',
          body: 'First cut rendered and verified at 30fps.',
          createdAt: '2026-12-19T10:03:00.000Z',
        },
        {
          id: 'u-2',
          role: 'user',
          body: 'Now try a darker shadow pass.',
          createdAt: '2026-12-19T10:04:00.000Z',
        },
        {
          id: 'a-2',
          role: 'assistant',
          body: 'Darker shadow pass complete.',
          createdAt: '2026-12-19T10:05:00.000Z',
        },
      ],
      updatedAt: '2026-12-19T10:05:00.000Z',
    });

    const branched = branchJoyCodeProjectSession(
      contract,
      'session-branch-1',
      'a-1',
      '2026-12-19T10:10:00.000Z',
      'event-branch-1',
    );

    expect(branched.activeSessionId).toBe('session-branch-1');
    const branchedSession = branched.sessions.find((s) => s.id === 'session-branch-1')!;
    const originalSession = branched.sessions.find((s) => s.id === baseId)!;
    expect(branchedSession.title).toBe('Branch · Reel 5 grading');
    expect(branchedSession.conversation.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);
    expect(originalSession.conversation.messages.map((m) => m.id)).toEqual([
      'u-1',
      'a-1',
      'u-2',
      'a-2',
    ]);
    expect(branched.events.at(-1)?.kind).toBe('session.created');
    expect(branched.events.at(-1)?.sessionId).toBe('session-branch-1');

    // Must validate cleanly against the strict persisted session contract.
    expect(() => saveJoyCodeLocalSessionProject(storage, projectId, branched)).not.toThrow();
  });

  it('rejects scoped message appends outside the verified project or active session and preserves named session drafts', () => {
    let contract = createJoyCodeSessionProject(
      'project-a',
      'shared-id',
      '2026-12-21T00:00:00.000Z',
    );
    contract = createJoyCodeProjectSession(
      contract,
      'session-b',
      '2026-12-21T00:01:00.000Z',
      'ev-b',
    );
    const msg = {
      id: 'm-1',
      role: 'assistant' as const,
      body: 'Scoped message',
      createdAt: '2026-12-21T00:02:00.000Z',
    };

    expect(() =>
      appendJoyCodeSessionMessage(
        contract,
        { projectId: 'project-b', sessionId: 'session-b' },
        msg,
      ),
    ).toThrow(/SCOPE_MISMATCH/);
    expect(() =>
      appendJoyCodeSessionMessage(
        contract,
        { projectId: 'project-a', sessionId: 'shared-id' },
        msg,
      ),
    ).toThrow(/SCOPE_MISMATCH/);

    const appended = appendJoyCodeSessionMessage(
      contract,
      { projectId: 'project-a', sessionId: 'session-b' },
      msg,
    );
    expect(
      appended.sessions.find((s) => s.id === 'session-b')?.conversation.messages.map((m) => m.id),
    ).toEqual(['m-1']);

    const withOutgoingDraft = updateJoyCodeSessionDraftForSession(
      appended,
      'shared-id',
      'preserved outgoing draft',
    );
    expect(withOutgoingDraft.sessions.find((s) => s.id === 'shared-id')?.draft).toBe(
      'preserved outgoing draft',
    );
    expect(withOutgoingDraft.sessions.find((s) => s.id === 'session-b')?.draft).toBe('');
  });
});
