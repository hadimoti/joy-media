import { useLayoutEffect, useRef } from 'react';

/** Invalidate the captured workspace synchronously when its keyed React tree unmounts. */
export function useSpeechReferenceScope(projectId: string, session: object): () => boolean {
  const current = useRef<{ projectId: string; session: object } | undefined>(undefined);
  useLayoutEffect(() => {
    const scope = { projectId, session };
    current.current = scope;
    return () => {
      if (current.current === scope) current.current = undefined;
    };
  }, [projectId, session]);
  return () => current.current?.session === session && current.current.projectId === projectId;
}
