/**
 * Shared state bridge connecting Program Monitor crop mode to the Timeline toolbar Crop button.
 */
export interface MonitorCropBridgeSnapshot {
  readonly cropMode: boolean;
  readonly cropAvailable: boolean;
  readonly toggle: (() => void) | undefined;
}

const INITIAL_SNAPSHOT: MonitorCropBridgeSnapshot = {
  cropMode: false,
  cropAvailable: false,
  toggle: undefined,
};

let snapshot: MonitorCropBridgeSnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export const monitorCropBridge = {
  getSnapshot(): MonitorCropBridgeSnapshot {
    return snapshot;
  },
  getServerSnapshot(): MonitorCropBridgeSnapshot {
    return INITIAL_SNAPSHOT;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  publish(next: MonitorCropBridgeSnapshot): void {
    if (
      snapshot.cropMode === next.cropMode &&
      snapshot.cropAvailable === next.cropAvailable &&
      snapshot.toggle === next.toggle
    ) {
      return;
    }
    snapshot = next;
    emit();
  },
  reset(): void {
    if (snapshot === INITIAL_SNAPSHOT) return;
    snapshot = INITIAL_SNAPSHOT;
    emit();
  },
};
