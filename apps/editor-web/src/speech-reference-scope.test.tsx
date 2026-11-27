// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { useSpeechReferenceScope } from './speech-reference-scope.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('speech reference workspace lifetime', () => {
  it.each(['unmount', 'project switch'])(
    'refuses a delayed IPC result after %s',
    async (action) => {
      const element = document.createElement('div');
      const root = createRoot(element);
      const oldSession = {};
      const newSession = {};
      const mutations: string[] = [];
      let resolveIpc!: () => void;
      const ipc = new Promise<void>((resolve) => {
        resolveIpc = resolve;
      });
      function Workspace({ projectId, session }: { projectId: string; session: object }) {
        const active = useSpeechReferenceScope(projectId, session);
        useEffect(() => {
          void ipc.then(() => {
            if (active()) mutations.push(projectId);
          });
        }, [active, projectId]);
        return null;
      }
      await act(async () => {
        root.render(<Workspace key="old" projectId="old" session={oldSession} />);
      });
      await act(async () => {
        flushSync(() => {
          if (action === 'unmount') root.render(null);
          else root.render(<Workspace key="new" projectId="new" session={newSession} />);
        });
        resolveIpc();
        await ipc;
      });
      expect(mutations).not.toContain('old');
      await act(async () => root.unmount());
    },
  );
});
