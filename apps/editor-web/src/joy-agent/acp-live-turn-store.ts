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

export type AcpDailySourceKind = 'proof' | 'library' | 'render';

export interface AcpDailyFrame {
  readonly frameId: string;
  readonly revision: number;
  readonly previewUrl: string;
  readonly displayName: string;
  readonly folderLabel?: string | undefined;
  readonly sourceKind: AcpDailySourceKind;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly capturedAtMs: number;
}

export type AcpAssetDepartment =
  '3D' | 'VFX' | 'VIDEO' | 'SFX' | 'MUSIC' | 'LOOK' | 'FONT' | 'SCENE';

export interface AcpScoutedAssetChip {
  readonly id: string;
  readonly department: AcpAssetDepartment;
  /** Compact basename only (max 36 chars), e.g. `obsidian-compass.glb`. */
  readonly label: string;
  readonly seenAtMs: number;
}

export interface AcpExportReceipt {
  readonly exportId: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly createdAtMs?: number | undefined;
}

export interface AcpRetainedDailiesState {
  readonly projectKey: string;
  readonly projectId: string;
  readonly catalogProjectId: string;
  readonly dailies: readonly AcpDailyFrame[];
  readonly outcome: 'completed' | 'cancelled' | 'failed';
  readonly finishedAtMs: number;
  readonly agentLabel?: string | undefined;
}

export interface AcpLiveTurnState {
  readonly reqId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly catalogProjectId?: string | undefined;
  readonly agentLabel?: string | undefined;
  readonly text: string;
  readonly thought: string;
  readonly activeTool?: PublicToolPartItem | undefined;
  readonly completedTools: readonly PublicToolPartItem[];
  readonly steps: readonly PublicTaskStepItem[];
  readonly timeline?: readonly PublicTurnTimelineSegment[] | undefined;
  readonly dailies?: readonly AcpDailyFrame[] | undefined;
  readonly scoutedAssets?: readonly AcpScoutedAssetChip[] | undefined;
  readonly exports?: readonly AcpExportReceipt[] | undefined;
  readonly startedAtMs: number;
}

export interface AcpCompletedTurnMeta {
  readonly reasoning?: string | undefined;
  readonly completedTools?: readonly PublicToolPartItem[] | undefined;
  readonly steps?: readonly PublicTaskStepItem[] | undefined;
  readonly timeline?: readonly PublicTurnTimelineSegment[] | undefined;
  readonly exports?: readonly AcpExportReceipt[] | undefined;
}

export interface AcpPendingCompletedDelivery {
  readonly reqId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly catalogProjectId?: string | undefined;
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
  readonly retainedDailiesByProject: Readonly<Record<string, AcpRetainedDailiesState>>;
}

/** Canonical dual-key project identifier combining outer catalogProjectId and inner timeline projectId. */
export function buildAcpProjectKey(
  timelineProjectId: string,
  catalogProjectId?: string | undefined,
): string {
  const effectiveCatalogId =
    catalogProjectId !== undefined && catalogProjectId.trim().length > 0
      ? catalogProjectId
      : timelineProjectId;
  return `${effectiveCatalogId}\u0000${timelineProjectId}`;
}

/** Strict dual-key project scope check preventing cross-project leakage when inner projectIds collide. */
export function matchesAcpProjectScope(
  entry: { readonly projectId: string; readonly catalogProjectId?: string | undefined },
  timelineProjectId: string,
  catalogProjectId?: string | undefined,
): boolean {
  const activeCatalogId =
    catalogProjectId !== undefined && catalogProjectId.trim().length > 0
      ? catalogProjectId
      : timelineProjectId;
  const entryCatalogId =
    entry.catalogProjectId !== undefined && entry.catalogProjectId.trim().length > 0
      ? entry.catalogProjectId
      : entry.projectId;
  return entryCatalogId === activeCatalogId && entry.projectId === timelineProjectId;
}

const MAX_DAILIES_PER_TURN = 12;
const MAX_SCOUTED_ASSETS_PER_TURN = 6;
const MAX_EXPORTS_PER_TURN = 8;
const MAX_RETAINED_PROJECTS = 8;

type Listener = () => void;

/**
 * Module-scoped ACP live-turn store (`BUG-DESKTOP-v123-12`).
 *
 * When a live `joy_edit` (`composition.setDuration`, etc.) commits a new project
 * head revision, `App.tsx` can reopen/remount `AgentPanel` to display the updated
 * timeline ruler. Keeping active in-flight ACP turn state, pending permissions,
 * completed-turn metadata, live dailies/scouted chips, Option B retained dailies,
 * and any completion delivery buffered during remount outside React local
 * component state guarantees zero vanished progress turns, zero lost streaming
 * replies, and zero dropped completed messages.
 */
class AcpLiveTurnStore {
  #activeByThread = new Map<string, AcpLiveTurnState>();
  #pendingPermissionsByThread = new Map<string, AcpPendingPermissionState[]>();
  #completedMetaByMessageId = new Map<string, AcpCompletedTurnMeta>();
  #retainedDailiesByProject = new Map<string, AcpRetainedDailiesState>();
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
    retainedDailiesByProject: {},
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
      retainedDailiesByProject: Object.fromEntries(this.#retainedDailiesByProject),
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
    const existing = this.#activeByThread.get(turn.threadId);
    const sameReq = existing !== undefined && existing.reqId === turn.reqId;
    const merged: AcpLiveTurnState = {
      ...turn,
      ...(turn.dailies === undefined && sameReq && existing.dailies !== undefined
        ? { dailies: existing.dailies }
        : {}),
      ...(turn.scoutedAssets === undefined && sameReq && existing.scoutedAssets !== undefined
        ? { scoutedAssets: existing.scoutedAssets }
        : {}),
      ...(turn.exports === undefined && sameReq && existing.exports !== undefined
        ? { exports: existing.exports }
        : {}),
    };
    this.#activeByThread.set(turn.threadId, merged);
    if (stopHandler !== undefined) {
      this.#activeStopHandlers.set(turn.reqId, stopHandler);
    }
    this.#emit();
  }

  appendDailyFrame(threadId: string, reqId: string, frame: AcpDailyFrame): void {
    const existing = this.#activeByThread.get(threadId);
    if (existing === undefined || existing.reqId !== reqId) return;
    const prev = existing.dailies ?? [];
    const idx = prev.findIndex((item) => item.frameId === frame.frameId);
    const next =
      idx >= 0
        ? prev.map((item, i) => (i === idx ? frame : item))
        : [...prev, frame].slice(-MAX_DAILIES_PER_TURN);
    this.#activeByThread.set(threadId, { ...existing, dailies: next });
    this.#emit();
  }

  appendScoutedAssets(
    threadId: string,
    reqId: string,
    chips: readonly AcpScoutedAssetChip[],
  ): void {
    if (chips.length === 0) return;
    const existing = this.#activeByThread.get(threadId);
    if (existing === undefined || existing.reqId !== reqId) return;
    const prev = [...(existing.scoutedAssets ?? [])];
    let changed = false;
    for (const chip of chips) {
      const dedupeKey = `${chip.department}:${chip.label.toLowerCase()}`;
      const existingIdx = prev.findIndex(
        (item) => `${item.department}:${item.label.toLowerCase()}` === dedupeKey,
      );
      if (existingIdx >= 0) {
        if (prev[existingIdx]!.seenAtMs !== chip.seenAtMs) {
          prev[existingIdx] = chip;
          changed = true;
        }
      } else {
        prev.push(chip);
        changed = true;
      }
    }
    if (!changed) return;
    this.#activeByThread.set(threadId, {
      ...existing,
      scoutedAssets: prev.slice(-MAX_SCOUTED_ASSETS_PER_TURN),
    });
    this.#emit();
  }

  appendExportReceipt(threadId: string, reqId: string, receipt: AcpExportReceipt): void {
    const existing = this.#activeByThread.get(threadId);
    if (existing === undefined || existing.reqId !== reqId) return;
    const prev = existing.exports ?? [];
    const idx = prev.findIndex((item) => item.exportId === receipt.exportId);
    const next =
      idx >= 0
        ? prev.map((item, i) => (i === idx ? receipt : item))
        : [...prev, receipt].slice(-MAX_EXPORTS_PER_TURN);
    this.#activeByThread.set(threadId, { ...existing, exports: next });
    this.#emit();
  }

  retainDailiesForProject(input: {
    readonly projectKey?: string | undefined;
    readonly projectId: string;
    readonly catalogProjectId: string;
    readonly dailies: readonly AcpDailyFrame[];
    readonly outcome: 'completed' | 'cancelled' | 'failed';
    readonly finishedAtMs: number;
    readonly agentLabel?: string | undefined;
  }): void {
    if (input.dailies.length === 0) return;
    const projectKey =
      input.projectKey ?? buildAcpProjectKey(input.projectId, input.catalogProjectId);
    if (
      !this.#retainedDailiesByProject.has(projectKey) &&
      this.#retainedDailiesByProject.size >= MAX_RETAINED_PROJECTS
    ) {
      const oldestKey = this.#retainedDailiesByProject.keys().next().value;
      if (oldestKey !== undefined) this.#retainedDailiesByProject.delete(oldestKey);
    }
    this.#retainedDailiesByProject.set(projectKey, {
      projectKey,
      projectId: input.projectId,
      catalogProjectId: input.catalogProjectId,
      dailies: input.dailies.slice(-MAX_DAILIES_PER_TURN),
      outcome: input.outcome,
      finishedAtMs: input.finishedAtMs,
      ...(input.agentLabel !== undefined ? { agentLabel: input.agentLabel } : {}),
    });
    this.#emit();
  }

  dismissRetainedDailies(projectKey: string): void {
    if (this.#retainedDailiesByProject.delete(projectKey)) {
      this.#emit();
    }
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
      (meta.timeline === undefined || meta.timeline.length === 0) &&
      (meta.exports === undefined || meta.exports.length === 0)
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

  takePendingDeliveries(
    projectId: string,
    threadId: string,
    catalogProjectId?: string | undefined,
  ): AcpPendingCompletedDelivery[] {
    const matched: AcpPendingCompletedDelivery[] = [];
    for (const [reqId, delivery] of this.#pendingDeliveries) {
      if (
        matchesAcpProjectScope(delivery, projectId, catalogProjectId) &&
        delivery.threadId === threadId
      ) {
        matched.push(delivery);
        this.#pendingDeliveries.delete(reqId);
      }
    }
    return matched;
  }

  setHostCoordinator(
    projectId: string,
    coordinator: JoyCodeSessionCoordinator,
    catalogProjectId?: string | undefined,
  ): () => void {
    const projectKey = buildAcpProjectKey(projectId, catalogProjectId);
    this.#hostCoordinators.set(projectKey, coordinator);
    return () => {
      if (this.#hostCoordinators.get(projectKey) === coordinator) {
        this.#hostCoordinators.delete(projectKey);
      }
    };
  }

  getHostCoordinator(
    projectId: string,
    catalogProjectId?: string | undefined,
  ): JoyCodeSessionCoordinator | undefined {
    const projectKey = buildAcpProjectKey(projectId, catalogProjectId);
    const coord = this.#hostCoordinators.get(projectKey);
    if (coord === undefined || coord.getSnapshot().disposed) return undefined;
    return coord;
  }

  resetForTest(): void {
    this.#activeByThread.clear();
    this.#pendingPermissionsByThread.clear();
    this.#completedMetaByMessageId.clear();
    this.#retainedDailiesByProject.clear();
    this.#pendingDeliveries.clear();
    this.#activeStopHandlers.clear();
    this.#hostCoordinators.clear();
    this.#emit();
  }
}

export const acpLiveTurnStore = new AcpLiveTurnStore();
