import { useCallback, useMemo, useState } from 'react';
import type { JoyAgentAttachedAsset } from './AgentPanel.js';

export interface JoyCodeAttachmentOwner {
  readonly projectId: string;
  readonly sessionId: string;
}

const EMPTY: readonly JoyAgentAttachedAsset[] = [];
const ownerKey = (owner: JoyCodeAttachmentOwner) =>
  JSON.stringify([owner.projectId, owner.sessionId]);

/** Chips are references owned by this mounted editor, not persisted session data. */
export function useJoyCodeAttachmentChips() {
  const [byOwner, setByOwner] = useState<ReadonlyMap<string, readonly JoyAgentAttachedAsset[]>>(
    () => new Map(),
  );
  const get = useCallback(
    (owner: JoyCodeAttachmentOwner) => byOwner.get(ownerKey(owner)) ?? EMPTY,
    [byOwner],
  );
  const attach = useCallback((asset: JoyAgentAttachedAsset, owner: JoyCodeAttachmentOwner) => {
    setByOwner((current) => {
      const key = ownerKey(owner);
      const assets = current.get(key) ?? EMPTY;
      if (assets.some((entry) => entry.assetId === asset.assetId)) return current;
      return new Map(current).set(key, [...assets, asset]);
    });
  }, []);
  const detach = useCallback((assetId: string, owner: JoyCodeAttachmentOwner) => {
    setByOwner((current) => {
      const key = ownerKey(owner);
      const assets = current.get(key) ?? EMPTY;
      const remaining = assets.filter((entry) => entry.assetId !== assetId);
      if (remaining.length === assets.length) return current;
      return new Map(current).set(key, remaining);
    });
  }, []);
  return useMemo(() => ({ get, attach, detach }), [get, attach, detach]);
}

export type JoyCodeAttachmentChips = ReturnType<typeof useJoyCodeAttachmentChips>;
