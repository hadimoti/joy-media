import { BrowserControlPlaneClient } from './control-plane-client.js';
import { getDesktopWorkerStatus, isDesktopHost } from './desktop-client.js';
import { hasLocalGpuWorker, workerPresence } from './jobs-panel-state.js';
import {
  LOCAL_RUNTIME_CATALOG,
  defaultUnavailableRuntimeStates,
  type LocalRuntimeBackendAuthority,
  type LocalRuntimeState,
} from './local-runtime-registry.js';

export const BUNDLED_MODEL_MISSING_REASON =
  'Optional on-device model is not bundled in this build.';

/**
 * Queries the same desktop worker status and control-plane endpoints used by
 * JobsPanel so Settings → Local Models & Runtimes never falsely claims the
 * worker is offline while Jobs shows it connected (V122-02).
 */
export function createLiveDesktopRuntimeAuthority(): LocalRuntimeBackendAuthority {
  return {
    async inspectAll(): Promise<readonly LocalRuntimeState[]> {
      if (!isDesktopHost()) {
        return defaultUnavailableRuntimeStates();
      }
      const client = new BrowserControlPlaneClient();
      const [status, workers] = await Promise.all([
        getDesktopWorkerStatus().catch(() => undefined),
        client.workers().catch(() => []),
      ]);
      const connected =
        status?.connection === 'online' ||
        workers.some((worker) => workerPresence(worker) === 'connected');
      if (!connected) {
        return defaultUnavailableRuntimeStates();
      }
      const gpuReady = hasLocalGpuWorker(workers);
      const hardwareSummary = gpuReady
        ? 'Local worker connected · GPU ready'
        : 'Local worker connected';
      return Object.freeze(
        LOCAL_RUNTIME_CATALOG.map((item) =>
          Object.freeze({
            id: item.id,
            status: 'unavailable' as const,
            hardwareSupported: false,
            hardwareSummary,
            reason: BUNDLED_MODEL_MISSING_REASON,
            canInstall: false,
            canRecover: false,
            canCancel: false,
          }),
        ),
      );
    },
  };
}
