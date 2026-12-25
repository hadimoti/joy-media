import type { JoyCodeSessionCoordinator } from './session-coordinator.js';
import type { JoyCodeMessagePart } from '../joy-code-history.js';
import type {
  PublicTaskStepItem,
  PublicToolPartItem,
  PublicTurnTimelineSegment,
} from './public-parts-view.js';

export interface AcpPendingPermissionState {
  readonly permissionId: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly title: string;
  readonly toolKind: string;
  readonly toolName?: string | undefined;
  readonly summary?: string | undefined;
  readonly destructive?: boolean | undefined;
  readonly arguments?: unknown;
}

export interface AcpLiveTurnState {
  readonly reqId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly text: string;
  readonly thought: string;
  readonly activeTool?: PublicToolPartItem | undefined;
  readonly completedTools: readonly PublicToolPartItem[];
  readonly steps: readonly PublicTaskStepItem[];
  readonly timeline?: readonly PublicTurnTimelineSegment[] | undefined;
  readonly startedAtMs: number;
}

export interface AcpCompletedTurnMeta {
  readonly reasoning?: string | undefined;
  readonly completedTools?: readonly PublicToolPartItem[] | undefined;
  readonly steps?: readonly PublicTaskStepItem[] | undefined;
  readonly timeline?: readonly PublicTurnTimelineSegment[] | undefined;
}

export interface AcpPendingCompletedDelivery {
  readonly reqId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly body: string;
  readonly outcome: 'completed' | 'failed' | 'cancelled';
  readonly parts?: readonly JoyCodeMessagePart[] | undefined;
  readonly meta?: AcpCompletedTurnMeta | undefined;
}

export interface AcpLiveTurnStoreSnapshot {
  readonly activeByThread: Readonly<Record<string, AcpLiveTurnState>>;
  readonly pendingPermissionByThread: Readonly<Record<string, AcpPendingPermissionState>>;
  readonly pendingPermissionCountByThread: Readonly<Record<string, number>>;
  readonly completedMetaByMessageId: Readonly<Record<string, AcpCompletedTurnMeta>>;
}

type Listener = () => void;

/**
 * Module-scoped ACP live-turn store (`BUG-DESKTOP-v123-12`).
 *
 * When a live `joy_edit` (`composition.setDuration`, etc.) commits a new project
 * head revision, `App.tsx` can reopen/remount `AgentPanel` to display the updated
 * timeline ruler. Keeping active in-flight ACP turn state, pending permissions,
 * completed-turn metadata, and any completion delivery buffered during remount
 * outside React local component state guarantees zero vanished progress turns,
 * zero lost streaming replies, and zero dropped completed messages.
 */
class AcpLiveTurnStore {
  #activeByThread = new Map<string, AcpLiveTurnState>();
  #pendingPermissionsByThread = new Map<string, AcpPendingPermissionState[]>();
  #completedMetaByMessageId = new Map<string, AcpCompletedTurnMeta>();
  #pendingDeliveries = new Map<string, AcpPendingCompletedDelivery>();
  #activeStopHandlers = new Map<
    string,
    (opts?: { readonly keepPresenceForPause?: boolean }) => void
  >();
  #hostCoordinators = new Map<string, JoyCodeSessionCoordinator>();
  #listeners = new Set<Listener>();
  #snapshot: AcpLiveTurnStoreSnapshot = {
    activeByThread: {},
    pendingPermissionByThread: {},
    pendingPermissionCountByThread: {},
    completedMetaByMessageId: {},
  };

  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): AcpLiveTurnStoreSnapshot => this.#snapshot;

  #emit(): void {
    const pendingHeads: Record<string, AcpPendingPermissionState> = {};
    const pendingCounts: Record<string, number> = {};
    for (const [threadId, queue] of this.#pendingPermissionsByThread) {
      if (queue.length > 0) {
        pendingHeads[threadId] = queue[0]!;
        pendingCounts[threadId] = queue.length;
      }
    }
    this.#snapshot = {
      activeByThread: Object.fromEntries(this.#activeByThread),
      pendingPermissionByThread: pendingHeads,
      pendingPermissionCountByThread: pendingCounts,
      completedMetaByMessageId: Object.fromEntries(this.#completedMetaByMessageId),
    };
    for (const listener of this.#listeners) listener();
  }

  getActiveTurn(threadId: string | undefined): AcpLiveTurnState | undefined {
    return threadId === undefined ? undefined : this.#activeByThread.get(threadId);
  }

  getPendingPermission(threadId: string | undefined): AcpPendingPermissionState | undefined {
    if (threadId === undefined) return undefined;
    return this.#pendingPermissionsByThread.get(threadId)?.[0];
  }

  getPendingPermissions(threadId: string | undefined): readonly AcpPendingPermissionState[] {
    if (threadId === undefined) return [];
    return this.#pendingPermissionsByThread.get(threadId) ?? [];
  }

  setActiveTurn(
    turn: AcpLiveTurnState,
    stopHandler?: (opts?: { readonly keepPresenceForPause?: boolean }) => void,
  ): void {
    this.#activeByThread.set(turn.threadId, turn);
    if (stopHandler !== undefined) {
      this.#activeStopHandlers.set(turn.reqId, stopHandler);
    }
    this.#emit();
  }

  clearActiveTurn(threadId: string, reqId: string): void {
    const existing = this.#activeByThread.get(threadId);
    if (existing?.reqId === reqId) {
      this.#activeByThread.delete(threadId);
    }
    const queue = this.#pendingPermissionsByThread.get(threadId);
    if (queue !== undefined) {
      const remaining = queue.filter((perm) => perm.requestId !== reqId);
      if (remaining.length === 0) this.#pendingPermissionsByThread.delete(threadId);
      else this.#pendingPermissionsByThread.set(threadId, remaining);
    }
    this.#activeStopHandlers.delete(reqId);
    this.#emit();
  }

  setPendingPermission(permission: AcpPendingPermissionState): void {
    const existing = this.#pendingPermissionsByThread.get(permission.conversationId) ?? [];
    if (existing.some((entry) => entry.permissionId === permission.permissionId)) {
      return;
    }
    this.#pendingPermissionsByThread.set(permission.conversationId, [...existing, permission]);
    this.#emit();
  }

  clearPermissionById(permissionId: string): void {
    let changed = false;
    for (const [threadId, queue] of this.#pendingPermissionsByThread) {
      const remaining = queue.filter((perm) => perm.permissionId !== permissionId);
      if (remaining.length !== queue.length) {
        if (remaining.length === 0) this.#pendingPermissionsByThread.delete(threadId);
        else this.#pendingPermissionsByThread.set(threadId, remaining);
        changed = true;
      }
    }
    if (changed) this.#emit();
  }

  clearPermissionsForThread(threadId: string): void {
    if (this.#pendingPermissionsByThread.delete(threadId)) {
      this.#emit();
    }
  }

  stopActiveTurnForThread(
    threadId: string,
    opts?: { readonly keepPresenceForPause?: boolean },
  ): boolean {
    const active = this.#activeByThread.get(threadId);
    if (active === undefined) return false;
    const handler = this.#activeStopHandlers.get(active.reqId);
    if (handler !== undefined) {
      handler(opts);
      return true;
    }
    this.clearActiveTurn(threadId, active.reqId);
    return true;
  }

  saveCompletedTurnMeta(messageId: string, meta: AcpCompletedTurnMeta): void {
    if (
      (meta.reasoning === undefined || meta.reasoning.length === 0) &&
      (meta.completedTools === undefined || meta.completedTools.length === 0) &&
      (meta.steps === undefined || meta.steps.length < 2) &&
      (meta.timeline === undefined || meta.timeline.length === 0)
    ) {
      return;
    }
    if (this.#completedMetaByMessageId.size >= 64) {
      const oldest = this.#completedMetaByMessageId.keys().next().value;
      if (oldest !== undefined) this.#completedMetaByMessageId.delete(oldest);
    }
    this.#completedMetaByMessageId.set(messageId, meta);
    this.#emit();
  }

  getCompletedTurnMeta(messageId: string): AcpCompletedTurnMeta | undefined {
    return this.#completedMetaByMessageId.get(messageId);
  }

  queueCompletedDelivery(delivery: AcpPendingCompletedDelivery): void {
    this.#pendingDeliveries.set(delivery.reqId, delivery);
  }

  takePendingDeliveries(projectId: string, threadId: string): AcpPendingCompletedDelivery[] {
    const matched: AcpPendingCompletedDelivery[] = [];
    for (const [reqId, delivery] of this.#pendingDeliveries) {
      if (delivery.projectId === projectId && delivery.threadId === threadId) {
        matched.push(delivery);
        this.#pendingDeliveries.delete(reqId);
      }
    }
    return matched;
  }

  setHostCoordinator(projectId: string, coordinator: JoyCodeSessionCoordinator): () => void {
    this.#hostCoordinators.set(projectId, coordinator);
    return () => {
      if (this.#hostCoordinators.get(projectId) === coordinator) {
        this.#hostCoordinators.delete(projectId);
      }
    };
  }

  getHostCoordinator(projectId: string): JoyCodeSessionCoordinator | undefined {
    const coord = this.#hostCoordinators.get(projectId);
    if (coord === undefined || coord.getSnapshot().disposed) return undefined;
    return coord;
  }

  resetForTest(): void {
    this.#activeByThread.clear();
    this.#pendingPermissionsByThread.clear();
    this.#completedMetaByMessageId.clear();
    this.#pendingDeliveries.clear();
    this.#activeStopHandlers.clear();
    this.#hostCoordinators.clear();
    this.#emit();
  }
}

export const acpLiveTurnStore = new AcpLiveTurnStore();
