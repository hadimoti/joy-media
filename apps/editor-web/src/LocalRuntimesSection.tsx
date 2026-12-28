import { useEffect, useRef, useState } from 'react';
import {
  LOCAL_RUNTIME_CATALOG,
  defaultUnavailableRuntimeStates,
  type LocalRuntimeBackendAuthority,
  type LocalRuntimeCancelOutcome,
  type LocalRuntimeId,
  type LocalRuntimeJobTracker,
  type LocalRuntimeState,
} from './local-runtime-registry.js';
import { humanRuntimeLabel, humanRuntimeStatusLabel } from './settings-labels.js';

export interface LocalRuntimesSectionProps {
  readonly authority?: LocalRuntimeBackendAuthority | undefined;
  readonly jobTracker?: LocalRuntimeJobTracker | undefined;
  readonly focusedRuntimeId?: LocalRuntimeId | undefined;
  readonly pendingTaskIntent?: string | undefined;
  readonly onJobCancelled?: ((outcome: LocalRuntimeCancelOutcome) => void) | undefined;
  /** When true, omits the outer section wrapper & h3 header so a parent tab header owns them. */
  readonly embedded?: boolean | undefined;
}

export function LocalRuntimesSection({
  authority,
  jobTracker,
  focusedRuntimeId,
  pendingTaskIntent,
  onJobCancelled,
  embedded = false,
}: LocalRuntimesSectionProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [states, setStates] = useState<readonly LocalRuntimeState[]>(() =>
    defaultUnavailableRuntimeStates(),
  );
  const [busyId, setBusyId] = useState<LocalRuntimeId | undefined>(undefined);
  const [statusNotice, setStatusNotice] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (focusedRuntimeId === undefined) return;
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-runtime-id="${focusedRuntimeId}"]`,
    );
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [focusedRuntimeId]);

  useEffect(() => {
    if (authority === undefined) {
      setStates(defaultUnavailableRuntimeStates());
      return;
    }
    let cancelled = false;
    void authority
      .inspectAll()
      .then((next) => {
        if (!cancelled && next.length > 0) {
          setStates(next);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStates(
            defaultUnavailableRuntimeStates(
              error instanceof Error ? error.message : 'Unable to inspect local runtimes.',
            ),
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [authority]);

  const stateFor = (id: LocalRuntimeId): LocalRuntimeState =>
    states.find((item) => item.id === id) ??
    defaultUnavailableRuntimeStates().find((item) => item.id === id)!;

  const replaceState = (updated: LocalRuntimeState): void => {
    setStates((current) => {
      const exists = current.some((item) => item.id === updated.id);
      if (!exists) return [...current, updated];
      return current.map((item) => (item.id === updated.id ? updated : item));
    });
  };

  const handleSetup = async (runtimeId: LocalRuntimeId): Promise<void> => {
    if (authority?.startSetup === undefined) return;
    setBusyId(runtimeId);
    setStatusNotice(undefined);
    try {
      const updated = await authority.startSetup(runtimeId);
      replaceState(updated);
      setStatusNotice(
        `${humanRuntimeLabel(runtimeId)}: ${humanRuntimeStatusLabel(updated.status)}`,
      );
    } catch (error: unknown) {
      setStatusNotice(
        error instanceof Error ? error.message : 'Local runtime setup could not start.',
      );
    } finally {
      setBusyId(undefined);
    }
  };

  const handleRecover = async (runtimeId: LocalRuntimeId): Promise<void> => {
    if (authority?.recoverRuntime === undefined) return;
    setBusyId(runtimeId);
    setStatusNotice(undefined);
    try {
      const updated = await authority.recoverRuntime(runtimeId);
      replaceState(updated);
      setStatusNotice(
        `${humanRuntimeLabel(runtimeId)}: ${humanRuntimeStatusLabel(updated.status)}`,
      );
    } catch (error: unknown) {
      setStatusNotice(error instanceof Error ? error.message : 'Runtime recovery failed.');
    } finally {
      setBusyId(undefined);
    }
  };

  const handleCancel = async (runtimeId: LocalRuntimeId, jobId: string): Promise<void> => {
    setBusyId(runtimeId);
    setStatusNotice(undefined);
    try {
      const outcome =
        jobTracker !== undefined
          ? await jobTracker.cancelJob(jobId, authority)
          : authority?.cancelJob !== undefined
            ? await authority.cancelJob(runtimeId, jobId)
            : { jobId, runtimeId, cancelled: false, status: 'unknown' as const };
      onJobCancelled?.(outcome);
      if (outcome.cancelled) {
        const current = stateFor(runtimeId);
        replaceState({
          ...current,
          status: 'ready',
          activeJobId: undefined,
          canCancel: false,
        });
        setStatusNotice(`Cancelled local job for ${humanRuntimeLabel(runtimeId)}.`);
      } else {
        setStatusNotice(`Job ${jobId} is no longer active (${outcome.status}).`);
      }
    } finally {
      setBusyId(undefined);
    }
  };

  const content = (
    <>
      {embedded ? (
        <div className="local-bridges-head">
          <h4>On-Device Media Runtimes</h4>
          <span className="local-bridges-subtitle">
            On-device only · Whisper, Voices, Demucs, Real-ESRGAN, SAM 2
          </span>
        </div>
      ) : (
        <div className="unified-settings-section-head">
          <h3>Local Models &amp; Runtimes</h3>
          <span className="unified-settings-scope-badge">On-device only · No remote trial</span>
        </div>
      )}
      {!embedded && pendingTaskIntent !== undefined && (
        <div
          className="unified-settings-intent-banner"
          data-pending-task-intent={pendingTaskIntent}
          dir="auto"
        >
          Pending task: {pendingTaskIntent}
        </div>
      )}
      {statusNotice !== undefined && (
        <div className="unified-settings-notice" role="status">
          {statusNotice}
        </div>
      )}
      <div
        ref={listRef}
        className="unified-runtime-list"
        role="list"
        aria-label="Local AI runtimes"
      >
        {LOCAL_RUNTIME_CATALOG.map((descriptor) => {
          const state = stateFor(descriptor.id);
          const trackedActiveJob = jobTracker
            ?.listActive()
            .find((job) => job.runtimeId === descriptor.id);
          const activeJobId = state.activeJobId ?? trackedActiveJob?.jobId;
          const isFocused = focusedRuntimeId === descriptor.id;
          const isBusy = busyId === descriptor.id;
          const canCancel =
            activeJobId !== undefined && (state.canCancel || trackedActiveJob !== undefined);
          const canSetup =
            state.status === 'setup-required' &&
            state.hardwareSupported &&
            state.canInstall &&
            authority?.startSetup !== undefined;
          const canRecover =
            state.status === 'error' && state.canRecover && authority?.recoverRuntime !== undefined;

          return (
            <div
              key={descriptor.id}
              role="listitem"
              className={`unified-runtime-row${isFocused ? ' is-focused' : ''}`}
              data-runtime-id={descriptor.id}
              data-runtime-status={state.status}
            >
              <div className="unified-runtime-info">
                <div className="unified-runtime-title-line">
                  <span className="unified-runtime-name">{humanRuntimeLabel(descriptor.id)}</span>
                  <span
                    className={`unified-runtime-status is-${state.status}`}
                    data-testid={`runtime-status-${descriptor.id}`}
                  >
                    {humanRuntimeStatusLabel(state.status)}
                  </span>
                </div>
                <div className="unified-runtime-meta">
                  <span>{descriptor.engineName}</span>
                  <span>{state.hardwareSummary}</span>
                  {state.cachePath !== undefined && (
                    <span>
                      <bdi>{state.cachePath}</bdi>
                    </span>
                  )}
                </div>
                {state.reason !== undefined && (
                  <div
                    className="unified-runtime-reason"
                    data-testid={`runtime-reason-${descriptor.id}`}
                  >
                    {state.reason}
                  </div>
                )}
              </div>
              <div className="unified-runtime-actions">
                {canCancel && activeJobId !== undefined && (
                  <button
                    type="button"
                    className="button-secondary button-sm"
                    disabled={isBusy}
                    onClick={() => void handleCancel(descriptor.id, activeJobId)}
                  >
                    Cancel job
                  </button>
                )}
                {state.status === 'error' && (
                  <button
                    type="button"
                    className="button-secondary button-sm"
                    disabled={!canRecover || isBusy}
                    title={!canRecover ? state.reason : undefined}
                    onClick={() => void handleRecover(descriptor.id)}
                  >
                    Retry recovery
                  </button>
                )}
                {state.status === 'setup-required' && (
                  <button
                    type="button"
                    className="button-secondary button-sm"
                    disabled={!canSetup || isBusy}
                    title={!canSetup ? state.reason : undefined}
                    onClick={() => void handleSetup(descriptor.id)}
                  >
                    Set up locally
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );

  if (embedded) return content;
  return (
    <div className="unified-settings-section" data-settings-section="local-runtimes">
      {content}
    </div>
  );
}
