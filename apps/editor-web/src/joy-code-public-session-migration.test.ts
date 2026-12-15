import { describe, expect, it } from 'vitest';
import {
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

describe('public Joy Code session migration', () => {
  it.each([1, 2])(
    'reads legacy browser v%i through the existing v3 projection without writes',
    (format) => {
      const raw =
        format === 1
          ? conversation
          : {
              version: 2,
              projectId,
              activeSessionId: 'legacy:thread',
              sessions: [{ id: 'legacy:thread', createdAt: at, updatedAt: at, conversation }],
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
      expect(projected?.version).toBe(1);
      expect(projected?.sessionId).toBe('legacy:thread');
      expect(projected?.messages).toHaveLength(2);
      expect(projected?.messages.every(({ attempt }) => attempt === undefined)).toBe(true);
      expect(projected?.messages[1]?.parts.map(({ kind }) => kind)).toEqual([
        'text',
        'text',
        'legacy-edit-receipt',
        'legacy-media',
        'legacy-media',
        'legacy-failure',
      ]);
      expect(JSON.stringify(projected)).not.toContain('sensitive adapter detail');
      const v3 = projectJoyCodeSessionContractFromBrowser(storage, projectId);
      expect(v3).toBeDefined();
      if (!v3) return;
      expect(projectJoyCodePublicSessionFromV3(v3, projectId)).toEqual(projected);
      expect(projectJoyCodePublicSessionFromV3(v3, 'another-project')).toBeUndefined();
      expect(projectJoyCodePublicSessionFromV3(v3, projectId, 'missing-session')).toBeUndefined();
      expect(projectJoyCodePublicSessionFromBrowser(storage, projectId)).toEqual(projected);
      expect(records.get(key)).toBe(original);
    },
  );
});
