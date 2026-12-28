import { describe, expect, it } from 'vitest';
import {
  JOY_CODE_SESSION_VALIDATION_MAX_BODY_CHARS,
  type JoyCodeProjectSessionContract,
} from '@joy-media/project-persistence';
import {
  inspectJoyCodePublicSessionFromV3,
  inspectJoyCodePublicSessionFromBrowser,
  projectJoyCodePublicSessionFromBrowser,
  projectJoyCodePublicSessionFromV3,
} from './joy-code-public-session-migration.js';
import { joyCodeConversationKey, joyCodeSessionStoreKey } from './joy-code-conversation.js';
import { projectJoyCodeSessionContractFromBrowser } from './joy-code-session-contract.js';

const projectId = 'project';
const at = '2026-12-15T00:00:00.000Z';
const conversation = {
  version: 1,
  id: 'legacy:thread',
  updatedAt: at,
  status: 'planning',
  messages: [
    {
      id: 'prompt',
      role: 'user',
      body: 'این کلیپ را کوتاه کن',
      createdAt: at,
    },
    {
      id: 'answer',
      role: 'assistant',
      body: 'Working',
      createdAt: at,
      failureKey: 'historical error',
      parts: [
        { kind: 'text', text: 'Working' },
        { kind: 'text', text: 'Public detail' },
        { kind: 'edit-receipt', version: 1, changes: ['timeline', 'caption'] },
        { kind: 'image', jobId: 'generation-1', label: 'Preview' },
        {
          kind: 'job',
          jobId: 'generation-1',
          state: 'failed',
          mediaKind: 'image',
          startedAt: at,
          endedAt: at,
          reason: 'sensitive adapter detail',
        },
      ],
    },
  ],
};

const expected = {
  version: 1,
  projectId,
  sessionId: 'legacy:thread',
  messages: [
    {
      version: 1,
      id: 'prompt',
      role: 'user',
      createdAt: at,
      parts: [{ version: 1, kind: 'text', text: 'این کلیپ را کوتاه کن' }],
    },
    {
      version: 1,
      id: 'answer',
      role: 'assistant',
      createdAt: at,
      parts: [
        { version: 1, kind: 'text', text: 'Working' },
        { version: 1, kind: 'text', text: 'Public detail' },
        { version: 1, kind: 'legacy-edit-receipt', changes: ['timeline', 'caption'] },
        {
          version: 1,
          kind: 'legacy-media',
          jobId: 'generation-1',
          mediaKind: 'image',
          label: 'Preview',
        },
        {
          version: 1,
          kind: 'legacy-media',
          jobId: 'generation-1',
          mediaKind: 'image',
          state: 'failed',
          startedAt: at,
          endedAt: at,
        },
        { version: 1, kind: 'legacy-failure', code: 'legacy-failure' },
      ],
    },
  ],
};

const oversizedBody = 'x'.repeat(JOY_CODE_SESSION_VALIDATION_MAX_BODY_CHARS + 1);
const oversizedRows = [
  { id: 'too-long', role: 'assistant', body: oversizedBody, createdAt: at },
  {
    id: 'too-many',
    role: 'assistant',
    body: '',
    createdAt: at,
    parts: Array.from({ length: 17 }, () => ({ kind: 'text', text: 'overflow' })),
  },
];

describe('public Joy Code session migration', () => {
  it.each([1, 2])(
    'reads legacy browser v%i through the existing v3 projection without writes',
    (format) => {
      const damaged = {
        ...conversation,
        messages: [conversation.messages[0], ...oversizedRows, conversation.messages[1]],
      };
      const raw =
        format === 1
          ? damaged
          : {
              version: 2,
              projectId,
              activeSessionId: 'legacy:thread',
              sessions: [
                { id: 'legacy:thread', createdAt: at, updatedAt: at, conversation: damaged },
              ],
            };
      const key =
        format === 1 ? joyCodeConversationKey(projectId) : joyCodeSessionStoreKey(projectId);
      const records = new Map([[key, JSON.stringify(raw)]]);
      const storage = {
        getItem: (key: string) => records.get(key) ?? null,
        setItem: () => {
          throw new Error('Migration must be read only');
        },
      };
      const original = records.get(key);
      const projected = projectJoyCodePublicSessionFromBrowser(storage, projectId);
      expect(projected).toEqual(expected);
      expect(inspectJoyCodePublicSessionFromBrowser(storage, projectId)).toMatchObject({
        session: expected,
        omittedLegacyRows: oversizedRows.length,
        ignoredSiblingSessions: 0,
      });
      expect(projectJoyCodeSessionContractFromBrowser(storage, projectId)).toBeUndefined();
      expect(projectJoyCodePublicSessionFromBrowser(storage, projectId)).toEqual(expected);
      expect(records.get(key)).toBe(original);
    },
  );

  it('recovers v3 rows independently and preserves valid siblings when the public byte budget fills', () => {
    const largest = (id: string) => ({
      id,
      role: 'assistant' as const,
      body: '',
      createdAt: at,
      parts: Array.from({ length: 16 }, () => ({ kind: 'text' as const, text: '字'.repeat(8000) })),
    });
    const source = {
      schemaVersion: 3,
      projectId,
      revision: 0,
      activeSessionId: 'legacy:thread',
      events: [],
      sessions: [
        {
          id: 'legacy:thread',
          createdAt: at,
          updatedAt: at,
          conversation: {
            ...conversation,
            messages: [
              conversation.messages[0],
              { ...conversation.messages[1], body: 'Superseded duplicate' },
              oversizedRows[0],
              largest('older'),
              conversation.messages[1],
              oversizedRows[1],
              largest('newer'),
            ],
          },
        },
      ],
    } as JoyCodeProjectSessionContract;
    const original = JSON.stringify(source);
    const projected = projectJoyCodePublicSessionFromV3(source, projectId);
    const report = inspectJoyCodePublicSessionFromV3(source, projectId);
    expect(report?.omittedLegacyRows).toBe(3);
    expect(report?.omittedForByteLimit).toBe(1);
    expect(projected?.messages.map(({ id }) => id)).toEqual(['prompt', 'answer', 'newer']);
    expect(projected?.messages.slice(0, 2)).toEqual(expected.messages);
    expect(projected?.messages[2]?.parts).toEqual(
      Array.from({ length: 16 }, () => ({ version: 1, kind: 'text', text: '字'.repeat(8000) })),
    );
    expect(projectJoyCodePublicSessionFromV3(source, 'another-project')).toBeUndefined();
    expect(projectJoyCodePublicSessionFromV3(source, projectId, 'missing-session')).toBeUndefined();
    expect(JSON.stringify(source)).toBe(original);
  });
  it('isolates malformed siblings and reports omitted rows without suppressing a later equal part', () => {
    const source = {
      schemaVersion: 3,
      projectId,
      revision: 0,
      activeSessionId: 'legacy:thread',
      events: [],
      sessions: [
        {
          id: 'legacy:thread',
          createdAt: at,
          updatedAt: at,
          conversation: {
            ...conversation,
            messages: [
              { id: 'bad', role: 'assistant', body: oversizedBody, createdAt: at },
              {
                id: 'repeat',
                role: 'assistant',
                body: 'Repeated',
                createdAt: at,
                parts: [
                  { kind: 'text', text: 'Different' },
                  { kind: 'text', text: 'Repeated' },
                ],
              },
            ],
          },
        },
        { id: 'damaged', conversation: null },
      ],
    } as unknown as JoyCodeProjectSessionContract;
    const report = inspectJoyCodePublicSessionFromV3(source, projectId);
    expect(report?.omittedLegacyRows).toBe(1);
    expect(report?.omittedInvalidPublicRows).toBe(0);
    expect(report?.omittedForByteLimit).toBe(0);
    expect(report?.session.messages[0]?.parts).toEqual([
      { version: 1, kind: 'text', text: 'Repeated' },
      { version: 1, kind: 'text', text: 'Different' },
      { version: 1, kind: 'text', text: 'Repeated' },
    ]);
    expect(inspectJoyCodePublicSessionFromV3(source, 'other')).toBeUndefined();
  });
  it('inspects an active V2 session with damaged siblings and reports target row omissions', () => {
    const active = {
      id: 'legacy:thread',
      createdAt: at,
      updatedAt: at,
      conversation: {
        ...conversation,
        messages: [conversation.messages[0], oversizedRows[0], conversation.messages[1]],
      },
    };
    const store = {
      version: 2,
      projectId,
      activeSessionId: active.id,
      sessions: [active, null, { id: 'broken', conversation: null }],
    };
    let raw = JSON.stringify(store);
    const storage = {
      getItem: (key: string) => (key === joyCodeSessionStoreKey(projectId) ? raw : null),
      setItem: () => {
        throw new Error('must stay read only');
      },
    };
    const original = raw;
    const report = inspectJoyCodePublicSessionFromBrowser(storage, projectId);
    expect(report?.session).toEqual(expected);
    expect(report?.omittedLegacyRows).toBe(1);
    expect(report?.omittedForByteLimit).toBe(0);
    expect(report?.ignoredSiblingSessions).toBe(2);
    expect(projectJoyCodePublicSessionFromBrowser(storage, projectId)).toEqual(expected);
    expect(raw).toBe(original);
    raw = JSON.stringify({ ...store, sessions: [active, { ...active }] });
    expect(inspectJoyCodePublicSessionFromBrowser(storage, projectId)).toBeUndefined();
    expect(projectJoyCodePublicSessionFromBrowser(storage, projectId)).toBeUndefined();
    raw = JSON.stringify({ ...store, sessions: [active, { id: 'other' }, { id: 'other' }] });
    expect(inspectJoyCodePublicSessionFromBrowser(storage, projectId)).toBeUndefined();
    raw = JSON.stringify({ ...store, projectId: 'other' });
    expect(inspectJoyCodePublicSessionFromBrowser(storage, projectId)).toBeUndefined();
  });
  it('preserves the valid V1 overlay in a mixed store without masking a duplicate V2 target', () => {
    const active = { id: 'legacy:thread', createdAt: at, updatedAt: at, conversation };
    const v2 = { version: 2, projectId, activeSessionId: active.id, sessions: [active] };
    const v1 = {
      ...conversation,
      messages: [{ id: 'v1-message', role: 'user', body: 'V1 wins', createdAt: at }],
    };
    const entries = new Map([
      [joyCodeConversationKey(projectId), JSON.stringify(v1)],
      [joyCodeSessionStoreKey(projectId), JSON.stringify(v2)],
    ]);
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: () => {
        throw new Error('must stay read only');
      },
    };
    expect(inspectJoyCodePublicSessionFromBrowser(storage, projectId)?.session).toEqual(expected);
    expect(
      projectJoyCodePublicSessionFromBrowser(storage, projectId)?.messages.map((m) => m.id),
    ).toEqual(['v1-message']);
    entries.set(
      joyCodeSessionStoreKey(projectId),
      JSON.stringify({ ...v2, sessions: [active, active] }),
    );
    expect(projectJoyCodePublicSessionFromBrowser(storage, projectId)).toBeUndefined();
  });

  it('chunks valid 64k-cap messages exceeding 24 KB UTF-8 into code-point-safe public text parts without dropping rows', () => {
    const longMultibyteBody = `${'字'.repeat(8_000)}🎬${'a'.repeat(6_000)}`;
    const source = {
      schemaVersion: 3,
      projectId,
      revision: 0,
      activeSessionId: 'legacy:thread',
      events: [],
      sessions: [
        {
          id: 'legacy:thread',
          createdAt: at,
          updatedAt: at,
          conversation: {
            ...conversation,
            messages: [
              {
                id: 'long-v123-reply',
                role: 'assistant',
                body: longMultibyteBody,
                createdAt: at,
                parts: [{ kind: 'text', text: longMultibyteBody }],
              },
            ],
          },
        },
      ],
    } as JoyCodeProjectSessionContract;

    const report = inspectJoyCodePublicSessionFromV3(source, projectId);
    expect(report?.omittedLegacyRows).toBe(0);
    expect(report?.omittedInvalidPublicRows).toBe(0);
    expect(report?.omittedForByteLimit).toBe(0);
    expect(report?.session.messages).toHaveLength(1);
    const projectedParts = report?.session.messages[0]?.parts ?? [];
    expect(projectedParts.length).toBe(2);
    expect(projectedParts.map((part) => (part.kind === 'text' ? part.text : '')).join('')).toBe(
      longMultibyteBody,
    );
  });
});
