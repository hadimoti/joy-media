import { useEffect, useRef, useState } from 'react';

export interface OwnedLifecycleResource {
  start(): void;
  dispose(): void;
  getSnapshot(): { readonly disposed: boolean };
}

/**
 * Owns a start/dispose resource across React StrictMode setup -> cleanup -> setup cycles
 * without running side effects in render or ever reusing a disposed instance.
 *
 * Callers must pass a memoized `create` callback (via `useCallback`) whose factory is pure
 * (e.g., `autoStart: false`). All subscriptions, storage writes, native loads, and IPC
 * registrations start strictly inside `useEffect` via `start()` and tear down on cleanup.
 */
export function useOwnedLifecycleResource<T extends OwnedLifecycleResource>(
  enabled: boolean,
  create: () => T,
): T | undefined {
  const [, setRevision] = useState(0);
  const holderRef = useRef<{
    readonly enabled: boolean;
    readonly create: () => T;
    value: T | undefined;
  } | null>(null);

  if (
    holderRef.current === null ||
    holderRef.current.enabled !== enabled ||
    holderRef.current.create !== create
  ) {
    holderRef.current = {
      enabled,
      create,
      value: enabled ? create() : undefined,
    };
  }

  useEffect(() => {
    if (!enabled) return;
    const holder = holderRef.current;
    if (holder === null || !holder.enabled || holder.create !== create) return;

    let active = holder.value;
    if (active === undefined || active.getSnapshot().disposed) {
      // StrictMode simulated unmount disposed the prior instance before re-running this effect:
      // allocate a brand-new active instance rather than reusing the disposed one.
      active = create();
      holder.value = active;
      active.start();
      setRevision((n) => n + 1);
    } else {
      active.start();
    }

    return () => {
      active.dispose();
    };
  }, [enabled, create]);

  return holderRef.current.value;
}
