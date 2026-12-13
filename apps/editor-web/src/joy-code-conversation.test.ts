import { describe, expect, it } from 'vitest';
import {
  addJoyCodeConversationMessage,
  createJoyCodeConversation,
  joyCodeConversationKey,
  loadJoyCodeConversation,
  projectJoyCodeSessionStore,
  removeJoyCodeSessionStore,
  saveJoyCodeConversation,
  setJoyCodeConversationEntityReferences,
} from './joy-code-conversation.js';
import { joyCodeHistoryKey } from './joy-code-history.js';

function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial));
  return {
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
  };
}

describe('Joy Code project conversation', () => {
  it('restores a bounded receipt part through browser conversation storage', () => {
    const storage = memoryStorage();
    const conversation = addJoyCodeConversationMessage(
      createJoyCodeConversation('session-a', '2026-09-05T10:00:00.000Z'),
      {
        id: 'receipt-message',
        role: 'assistant',
        body: 'Approved and applied.',
        createdAt: '2026-09-05T10:01:00.000Z',
        parts: [{ kind: 'edit-receipt', version: 1, changes: ['scene', 'timeline'] }],
      },
    );
    saveJoyCodeConversation(storage, 'project-a', conversation);
    expect(loadJoyCodeConversation(storage, 'project-a')).toEqual(conversation);
  });

  it('creates and persists one conversation for a project', () => {
    const storage = memoryStorage();
    const conversation = addJoyCodeConversationMessage(
      createJoyCodeConversation('conversation-a', '2026-09-05T10:00:00.000Z'),
      {
        id: 'message-a',
        role: 'user',
        body: 'Make the intro faster',
        createdAt: '2026-09-05T10:01:00.000Z',
      },
    );
    saveJoyCodeConversation(storage, 'project-a', conversation);

    expect(loadJoyCodeConversation(storage, 'project-a')).toEqual(conversation);
    expect(storage.getItem(joyCodeConversationKey('project-a'))).not.toBeNull();
  });

  it('keeps message parts through save and load, and loads a conversation saved without them', () => {
    const storage = memoryStorage();
    const oldMessage = {
      id: 'old',
      role: 'user' as const,
      body: 'Make a picture',
      createdAt: '2026-11-15T10:00:00.000Z',
    };
    const withParts = addJoyCodeConversationMessage(
      addJoyCodeConversationMessage(
        createJoyCodeConversation('conversation-a', '2026-11-15T09:00:00.000Z'),
        oldMessage,
      ),
      {
        id: 'new',
        role: 'assistant',
        body: '',
        createdAt: '2026-11-15T10:01:00.000Z',
        parts: [
          { kind: 'image', jobId: 'job-1' },
          {
            kind: 'job',
            jobId: 'job-2',
            mediaKind: 'video',
            state: 'queued',
            startedAt: '2026-11-15T10:01:00.000Z',
          },
        ],
      },
    );
    saveJoyCodeConversation(storage, 'project-a', withParts);

    const loaded = loadJoyCodeConversation(storage, 'project-a');
    expect(loaded).toEqual(withParts);
    expect(loaded?.messages[0]).not.toHaveProperty('parts');
    expect(loaded?.messages[1]?.parts).toHaveLength(2);
  });

  it('ignores a conversation record with a malformed part and falls back to the legacy task', () => {
    const projectId = 'project-a';
    const legacy = [
      {
        id: 'legacy',
        title: 'Task',
        createdAt: '2026-09-05T10:00:00.000Z',
        updatedAt: '2026-09-05T11:00:00.000Z',
        status: 'completed',
        messages: [],
      },
    ];
    const bad = {
      version: 1,
      id: 'conversation-a',
      status: 'draft',
      updatedAt: '2026-11-15T10:00:00.000Z',
      messages: [
        {
          id: 'm',
          role: 'assistant',
          body: '',
          createdAt: '2026-11-15T10:00:00.000Z',
          parts: [{ kind: 'image' }],
        },
      ],
    };
    const storage = memoryStorage({
      [joyCodeConversationKey(projectId)]: JSON.stringify(bad),
      [joyCodeHistoryKey(projectId)]: JSON.stringify(legacy),
    });
    expect(loadJoyCodeConversation(storage, projectId)?.id).toBe('legacy');
  });

  it('seeds the newest legacy task without deleting the recoverable legacy record', () => {
    const projectId = 'project-a';
    const legacyKey = joyCodeHistoryKey(projectId);
    const legacy = [
      {
        id: 'legacy-newest',
        title: 'Newest task',
        createdAt: '2026-09-05T10:00:00.000Z',
        updatedAt: '2026-09-05T11:00:00.000Z',
        status: 'completed',
        messages: [],
      },
      {
        id: 'legacy-older',
        title: 'Older task',
        createdAt: '2026-09-05T08:00:00.000Z',
        updatedAt: '2026-09-05T09:00:00.000Z',
        status: 'draft',
        messages: [],
      },
    ];
    const storage = memoryStorage({ [legacyKey]: JSON.stringify(legacy) });

    expect(loadJoyCodeConversation(storage, projectId)).toMatchObject({
      id: 'legacy-newest',
      status: 'completed',
    });
    expect(storage.getItem(legacyKey)).toBe(JSON.stringify(legacy));
    expect(storage.getItem(joyCodeConversationKey(projectId))).toBeNull();
  });

  it('projects the valid v1 conversation to a deterministic v2 session without persisting it', () => {
    const storage = memoryStorage();
    const legacy = createJoyCodeConversation('v1-thread-id', '2026-11-15T10:00:00.000Z');
    saveJoyCodeConversation(storage, 'project-a', legacy);

    const projection = projectJoyCodeSessionStore(storage, 'project-a', legacy);
    const afterRestart = loadJoyCodeConversation(storage, 'project-a');

    expect(afterRestart).toEqual(legacy);
    expect(projection).not.toBeUndefined();
    expect(JSON.parse(projection!).activeSessionId).toBe('v1-thread-id');
    expect(JSON.parse(projection!).sessions).toHaveLength(1);
    expect(storage.getItem(joyCodeConversationKey('project-a'))).not.toBeNull();
    expect(storage.getItem('joy-media.joy-code-sessions.v2:project-a')).toBeNull();
  });

  it('does not overwrite a future session schema or cross project scope', () => {
    const future = JSON.stringify({ version: 3, projectId: 'project-a', keep: true });
    const storage = memoryStorage({
      'joy-media.joy-code-sessions.v2:project-a': future,
      'joy-media.joy-code-sessions.v2:project-b': JSON.stringify({
        version: 2,
        projectId: 'project-a',
      }),
    });
    const v1 = createJoyCodeConversation('v1', '2026-11-15T10:00:00.000Z');
    storage.setItem(joyCodeConversationKey('project-a'), JSON.stringify(v1));

    expect(loadJoyCodeConversation(storage, 'project-a')).toEqual(v1);
    saveJoyCodeConversation(storage, 'project-a', v1);
    expect(storage.getItem('joy-media.joy-code-sessions.v2:project-a')).toBe(future);
    expect(loadJoyCodeConversation(storage, 'project-b')).toBeUndefined();
  });

  it('rejects a v2 header whose active session reference is dangling', () => {
    const storage = memoryStorage({
      'joy-media.joy-code-sessions.v2:project-a': JSON.stringify({
        version: 2,
        projectId: 'project-a',
        activeSessionId: 'missing',
        sessions: [],
      }),
    });
    expect(loadJoyCodeConversation(storage, 'project-a')).toBeUndefined();
  });

  it('normal saves across projects write only the v1 authoritative records', () => {
    const entries = new Map<string, string>();
    const writes: string[] = [];
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writes.push(key);
        entries.set(key, value);
      },
    };
    const projectA = createJoyCodeConversation('thread-a', '2026-11-15T10:00:00.000Z');
    const projectB = createJoyCodeConversation('thread-b', '2026-11-15T10:00:00.000Z');

    saveJoyCodeConversation(storage, 'project-a', projectA);
    saveJoyCodeConversation(storage, 'project-b', projectB);

    expect(writes).toEqual([
      joyCodeConversationKey('project-a'),
      joyCodeConversationKey('project-b'),
    ]);
    expect(loadJoyCodeConversation(storage, 'project-a')).toEqual(projectA);
    expect(loadJoyCodeConversation(storage, 'project-b')).toEqual(projectB);
    expect(
      [...entries.keys()].some((key) => key.startsWith('joy-media.joy-code-sessions.v2:')),
    ).toBe(false);
  });

  it('does not write migration data from the load path or update v2 when the v1 write fails', () => {
    const projectId = 'project-a';
    const initial = createJoyCodeConversation('thread-a', '2026-11-15T10:00:00.000Z');
    const v2 = JSON.stringify({
      version: 2,
      projectId,
      activeSessionId: 'active',
      sessions: [
        {
          id: 'active',
          createdAt: initial.updatedAt,
          updatedAt: initial.updatedAt,
          conversation: initial,
        },
      ],
    });
    const entries = new Map<string, string>([['joy-media.joy-code-sessions.v2:project-a', v2]]);
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === joyCodeConversationKey(projectId)) throw new Error('quota exceeded');
        entries.set(key, value);
      },
    };

    expect(loadJoyCodeConversation(storage, projectId)).toEqual(initial);
    expect(entries.has(joyCodeConversationKey(projectId))).toBe(false);
    expect(() => saveJoyCodeConversation(storage, projectId, initial)).toThrow('quota exceeded');
    expect(entries.get('joy-media.joy-code-sessions.v2:project-a')).toBe(v2);
  });

  it('projects legacy threads with exact IDs and deduplicates the active thread', () => {
    const projectId = 'project-a';
    const legacy = [
      {
        id: 'legacy-active',
        title: 'Active',
        createdAt: '2026-11-14T10:00:00.000Z',
        updatedAt: '2026-11-14T11:00:00.000Z',
        status: 'draft',
        messages: [],
      },
      {
        id: 'legacy-other',
        title: 'Other',
        createdAt: '2026-11-13T10:00:00.000Z',
        updatedAt: '2026-11-13T11:00:00.000Z',
        status: 'completed',
        messages: [],
      },
    ];
    const active = createJoyCodeConversation('legacy-active', '2026-11-15T10:00:00.000Z');
    const storage = memoryStorage({
      [joyCodeHistoryKey(projectId)]: JSON.stringify(legacy),
      [joyCodeConversationKey(projectId)]: JSON.stringify(active),
    });

    const loaded = loadJoyCodeConversation(storage, projectId);
    expect(storage.getItem('joy-media.joy-code-sessions.v2:project-a')).toBeNull();
    const projection = projectJoyCodeSessionStore(storage, projectId, loaded!);
    const migrated = JSON.parse(projection!);

    expect(migrated.sessions).toHaveLength(2);
    expect(
      migrated.sessions.map((session: { legacyThreadId: string }) => session.legacyThreadId),
    ).toContain('legacy-other');
    expect(
      migrated.sessions.find(
        (session: { legacyThreadId: string }) => session.legacyThreadId === 'legacy-active',
      ).conversation.updatedAt,
    ).toBe(active.updatedAt);
    expect(storage.getItem(joyCodeHistoryKey(projectId))).toBe(JSON.stringify(legacy));
    expect(storage.getItem('joy-media.joy-code-sessions.v2:project-a')).toBeNull();
  });

  it('does not collide for legacy thread IDs that collided under FNV-32', () => {
    const projectId = 'project-a';
    const collisionIds = ['thread-1i16rpz', 'thread-1r33qxu'] as const;
    const legacy = collisionIds.map((id, index) => ({
      id,
      title: id,
      createdAt: `2026-11-${14 - index}T10:00:00.000Z`,
      updatedAt: `2026-11-${14 - index}T11:00:00.000Z`,
      status: 'draft',
      messages: [],
    }));
    const active = createJoyCodeConversation(collisionIds[0], '2026-11-15T10:00:00.000Z');
    const storage = memoryStorage({ [joyCodeHistoryKey(projectId)]: JSON.stringify(legacy) });

    const projected = JSON.parse(projectJoyCodeSessionStore(storage, projectId, active)!);

    expect(projected.sessions.map((session: { id: string }) => session.id)).toEqual(collisionIds);
    expect(new Set(projected.sessions.map((session: { id: string }) => session.id)).size).toBe(2);
  });

  it('rejects duplicate v2 session IDs and falls back to the legacy thread', () => {
    const projectId = 'project-a';
    const legacy = [
      {
        id: 'legacy-fallback',
        title: 'Fallback',
        createdAt: '2026-11-14T10:00:00.000Z',
        updatedAt: '2026-11-14T11:00:00.000Z',
        status: 'completed',
        messages: [],
      },
    ];
    const conversation = createJoyCodeConversation('same', '2026-11-15T10:00:00.000Z');
    const duplicateStore = {
      version: 2,
      projectId,
      activeSessionId: 'same',
      sessions: [
        {
          id: 'same',
          createdAt: conversation.updatedAt,
          updatedAt: conversation.updatedAt,
          conversation,
        },
        {
          id: 'same',
          createdAt: conversation.updatedAt,
          updatedAt: conversation.updatedAt,
          conversation,
        },
      ],
    };
    const storage = memoryStorage({
      [joyCodeHistoryKey(projectId)]: JSON.stringify(legacy),
      'joy-media.joy-code-sessions.v2:project-a': JSON.stringify(duplicateStore),
    });

    expect(loadJoyCodeConversation(storage, projectId)?.id).toBe('legacy-fallback');
  });

  it('isolates a failed v2 read and still loads the legacy thread', () => {
    const projectId = 'project-a';
    const legacy = [
      {
        id: 'legacy-after-read-error',
        title: 'Fallback',
        createdAt: '2026-11-14T10:00:00.000Z',
        updatedAt: '2026-11-14T11:00:00.000Z',
        status: 'completed',
        messages: [],
      },
    ];
    const storage = {
      getItem: (key: string) => {
        if (key === 'joy-media.joy-code-sessions.v2:project-a') throw new Error('storage denied');
        if (key === joyCodeHistoryKey(projectId)) return JSON.stringify(legacy);
        return null;
      },
      setItem: () => undefined,
    };

    expect(loadJoyCodeConversation(storage, projectId)?.id).toBe('legacy-after-read-error');
  });

  it('bounds the v2 session store by entries and bytes', () => {
    const storage = memoryStorage();
    let conversation = createJoyCodeConversation('bounded', '2026-11-15T10:00:00.000Z');
    for (let index = 0; index < 120; index += 1) {
      conversation = addJoyCodeConversationMessage(conversation, {
        id: `message-${index}`,
        role: 'user',
        body: 'x'.repeat(8_000),
        createdAt: '2026-11-15T10:00:00.000Z',
      });
    }
    const raw = projectJoyCodeSessionStore(storage, 'project-a', conversation)!;
    const stored = JSON.parse(raw);

    expect(raw.length * 2).toBeLessThanOrEqual(512 * 1024);
    expect(stored.sessions).toHaveLength(1);
    expect(stored.sessions[0].conversation.messages.length).toBeLessThan(120);
  });

  it('refuses to delete a session store carrying another embedded project scope', () => {
    const storage = memoryStorage({
      'joy-media.joy-code-sessions.v2:project-a': JSON.stringify({
        version: 2,
        projectId: 'project-b',
        activeSessionId: 'x',
        sessions: [],
      }),
    });
    removeJoyCodeSessionStore(storage, 'project-a');
    expect(storage.getItem('joy-media.joy-code-sessions.v2:project-a')).not.toBeNull();
  });

  it('persists only closed-vocabulary entity references for a future safe follow-up', () => {
    const storage = memoryStorage();
    const conversation = setJoyCodeConversationEntityReferences(
      createJoyCodeConversation('conversation-a', '2026-09-05T10:00:00.000Z'),
      [
        {
          version: 1,
          projectId: 'timeline-project-a',
          executionId: 'execution-a',
          resultRevision: 'revision-a',
          entityId: 'title-a',
          entityKind: 'visual-text',
          label: 'Text layer',
        },
        {
          version: 1,
          projectId: 'timeline-project-a',
          executionId: 'execution-a',
          resultRevision: 'revision-a',
          entityId: 'title-b',
          entityKind: 'visual-text',
          label: 'private title text',
        },
      ] as never,
      '2026-09-05T10:01:00.000Z',
    );
    saveJoyCodeConversation(storage, 'project-a', conversation);

    expect(loadJoyCodeConversation(storage, 'project-a')?.recentEntityReferences).toEqual([
      {
        version: 1,
        projectId: 'timeline-project-a',
        executionId: 'execution-a',
        resultRevision: 'revision-a',
        entityId: 'title-a',
        entityKind: 'visual-text',
        label: 'Text layer',
      },
    ]);
    expect(storage.getItem(joyCodeConversationKey('project-a'))).not.toContain(
      'private title text',
    );
  });
});
