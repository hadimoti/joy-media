import type { ProjectDocumentBundle } from '@joy-media/project-persistence';

export interface LiveHeadRefreshResult {
  readonly revision: string;
  readonly bundle: ProjectDocumentBundle;
}

export type LiveHeadRefreshOutcome =
  | { readonly kind: 'updated'; readonly head: LiveHeadRefreshResult }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'blocked-local-work' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'failed' };

export interface LiveHeadRefreshRequest {
  readonly readCurrentBundle?: () => ProjectDocumentBundle | undefined;
  readonly canCommit?: () => boolean;
}

export interface InPlaceHeadSyncRegistration {
  readonly readCurrentBundle: () => ProjectDocumentBundle | undefined;
  readonly canCommit: () => boolean;
  readonly applyInPlace: (result: LiveHeadRefreshResult) => void;
}

export interface LiveProjectHeadSubscriptionOptions {
  readonly projectId: string;
  readonly onAcpStreamEvent: (listener: (ev: Record<string, unknown>) => void) => () => void;
  readonly getConfirmedRevision: () => string | undefined;
  readonly hasUnsavedChanges: () => boolean;
  readonly getExportStatus: () => string | undefined;
  readonly matchesSavedDraft?:
    | ((revision: string, readDraft: () => ProjectDocumentBundle | undefined) => Promise<boolean>)
    | undefined;
  readonly readCurrentBundle: () => ProjectDocumentBundle | undefined;
  readonly refreshHeadInPlace?:
    ((request?: LiveHeadRefreshRequest) => Promise<LiveHeadRefreshOutcome>) | undefined;
  readonly registerInPlaceHeadSync?:
    ((sync: InPlaceHeadSyncRegistration | undefined) => void) | undefined;
  readonly applyInPlace: (result: LiveHeadRefreshResult) => void;
  readonly refreshLiveMediaResolver: () => void;
  readonly reopen: () => void;
  readonly showToast: (message: string, kind: 'info' | 'success' | 'error') => void;
  readonly busyRetryDelayMs?: number;
}

const ACTIVE_EXPORT_STATUS_RE = /preparing|exporting|rendering|encoding|choose where/iu;
const MAX_BUSY_RETRIES = 6;
const DEFAULT_BUSY_RETRY_DELAY_MS = 120;
const LOCAL_WORK_TOAST =
  'Project head updated while local work is active. Save or reload when ready without overwriting unsaved edits.';

/**
 * Subscribes to `live-project-head-updated` events for the active project and
 * refreshes the open session IN-PLACE without unmounting `<EditorWorkspace>`,
 * Pixi WebGL, AudioContext, or `<AgentPanel>` (`S1-ui`).
 *
 * Falls back to full `reopen()` only when in-place refresh is unavailable or fails.
 */
export function subscribeLiveProjectHeadUpdates(
  options: LiveProjectHeadSubscriptionOptions,
): () => void {
  let disposed = false;
  let inFlight = false;
  let pendingRevision: string | undefined;
  let busyRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let busyRetryCount = 0;
  const retryDelayMs = options.busyRetryDelayMs ?? DEFAULT_BUSY_RETRY_DELAY_MS;

  const isLocalWorkActive = (): boolean => {
    const exportStatus = options.getExportStatus();
    const isExportActive = exportStatus !== undefined && ACTIVE_EXPORT_STATUS_RE.test(exportStatus);
    return options.hasUnsavedChanges() || isExportActive;
  };
  const canCommitNow = (): boolean => !disposed && !isLocalWorkActive();

  const clearBusyRetry = (): void => {
    if (busyRetryTimer !== undefined) {
      clearTimeout(busyRetryTimer);
      busyRetryTimer = undefined;
    }
  };

  options.registerInPlaceHeadSync?.({
    readCurrentBundle: options.readCurrentBundle,
    canCommit: canCommitNow,
    applyInPlace: options.applyInPlace,
  });

  const syncNow = async (incomingRevision: string | undefined): Promise<void> => {
    if (disposed) return;
    if (incomingRevision !== undefined && incomingRevision === options.getConfirmedRevision()) {
      busyRetryCount = 0;
      return;
    }
    if (isLocalWorkActive()) {
      busyRetryCount = 0;
      options.showToast(LOCAL_WORK_TOAST, 'info');
      return;
    }
    if (options.refreshHeadInPlace !== undefined) {
      let outcome: LiveHeadRefreshOutcome;
      try {
        outcome = await options.refreshHeadInPlace({
          readCurrentBundle: options.readCurrentBundle,
          canCommit: canCommitNow,
        });
      } catch {
        if (disposed) return;
        outcome = { kind: 'failed' };
      }
      if (disposed) return;
      switch (outcome.kind) {
        case 'updated':
          busyRetryCount = 0;
          if (!canCommitNow()) {
            options.showToast(LOCAL_WORK_TOAST, 'info');
            return;
          }
          options.applyInPlace(outcome.head);
          return;
        case 'unchanged':
          busyRetryCount = 0;
          return;
        case 'blocked-local-work':
          busyRetryCount = 0;
          options.showToast(LOCAL_WORK_TOAST, 'info');
          return;
        case 'busy':
          if (busyRetryCount < MAX_BUSY_RETRIES) {
            busyRetryCount += 1;
            clearBusyRetry();
            busyRetryTimer = setTimeout(() => {
              busyRetryTimer = undefined;
              if (!disposed) scheduleSync(incomingRevision);
            }, retryDelayMs);
          }
          return;
        case 'failed':
          busyRetryCount = 0;
          options.refreshLiveMediaResolver();
          options.reopen();
          return;
      }
    }
    const confirmedRev = options.getConfirmedRevision();
    if (options.matchesSavedDraft !== undefined && confirmedRev !== undefined) {
      let clean = false;
      try {
        clean = await options.matchesSavedDraft(confirmedRev, options.readCurrentBundle);
      } catch {
        return;
      }
      if (disposed) return;
      if (!clean || !canCommitNow()) {
        options.showToast(
          'Project head updated while unsaved edits are present. Reload manually to sync.',
          'info',
        );
        return;
      }
    }
    if (!canCommitNow()) {
      options.showToast(LOCAL_WORK_TOAST, 'info');
      return;
    }
    options.refreshLiveMediaResolver();
    options.reopen();
  };

  const scheduleSync = (incomingRevision: string | undefined): void => {
    if (inFlight) {
      pendingRevision = incomingRevision;
      return;
    }
    clearBusyRetry();
    inFlight = true;
    void syncNow(incomingRevision).finally(() => {
      inFlight = false;
      if (!disposed && pendingRevision !== undefined) {
        const nextRev = pendingRevision;
        pendingRevision = undefined;
        if (nextRev !== options.getConfirmedRevision()) {
          scheduleSync(nextRev);
        }
      }
    });
  };

  const unsubscribe = options.onAcpStreamEvent((ev) => {
    if (
      disposed ||
      ev['kind'] !== 'live-project-head-updated' ||
      ev['projectId'] !== options.projectId
    )
      return;
    const incomingRevision = typeof ev['revision'] === 'string' ? ev['revision'] : undefined;
    if (ev['mediaImported'] === true) {
      options.refreshLiveMediaResolver();
    }
    if (incomingRevision !== undefined && incomingRevision === options.getConfirmedRevision()) {
      return;
    }
    busyRetryCount = 0;
    scheduleSync(incomingRevision);
  });

  return () => {
    disposed = true;
    pendingRevision = undefined;
    clearBusyRetry();
    options.registerInPlaceHeadSync?.(undefined);
    unsubscribe();
  };
}
