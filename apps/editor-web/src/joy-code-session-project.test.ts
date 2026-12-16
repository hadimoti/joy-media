import { describe, expect, it } from 'vitest';
import {
  createJoyCodeConversation,
  joyCodeConversationKey,
  saveJoyCodeConversation,
} from './joy-code-conversation.js';
import {
  activateJoyCodeProjectSession,
  appendJoyCodeSessionPublicEvents,
  archiveJoyCodeProjectSession,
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
});
