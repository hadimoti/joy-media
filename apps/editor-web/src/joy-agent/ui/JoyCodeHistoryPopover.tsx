import { useEffect, useRef, useState } from 'react';
import type {
  PersistedJoySessionRecord,
  SanitizedSessionDiagnostics,
} from '../session-history-store.js';
import './JoyCodeHistoryPopover.css';

export type JoyCodeTelegramContinuationMode = 'exact' | 'history' | 'unavailable';

export interface JoyCodeTelegramSessionShareInfo {
  readonly grantId: string;
  readonly alias: string;
  readonly modelLabel: string;
  readonly engineKind?: 'provider' | 'acp' | undefined;
  readonly continuationMode?: 'exact' | 'history' | undefined;
  readonly policy?: 'replies-only' | 'timeline-editing' | undefined;
  readonly allowAutoSafeAdditions?: boolean | undefined;
}

export interface JoyCodeTelegramSharePreparation {
  readonly status: 'loading' | 'ready' | 'unavailable';
  readonly routeKind: 'provider' | 'acp' | 'none';
  /** Human-readable route label, e.g. "Qwen Code · Qwen3.8-Flash" or "gpt-test". */
  readonly routeLabel?: string | undefined;
  /** Continuation mode for ACP routes. */
  readonly continuationMode?: JoyCodeTelegramContinuationMode | undefined;
  /** True when the user must check an explicit opt-in box before sharing (ACP history mode). */
  readonly requiresHistoryOptIn?: boolean | undefined;
  /** Plain-English explanation of what will run and what history may leave desktop. */
  readonly detail?: string | undefined;
  /** Actionable reason when status === 'unavailable'. */
  readonly reason?: string | undefined;
}

export interface JoyCodeTelegramShareSubmitOptions {
  readonly continuationMode?: 'exact' | 'history' | undefined;
  readonly historyOptInConfirmed?: boolean | undefined;
  readonly policy?: 'replies-only' | 'timeline-editing' | undefined;
  readonly allowAutoSafeAdditions?: boolean | undefined;
}

export type JoyCodeTelegramShareSubmitResult =
  void | { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface JoyCodeHistoryTelegramSharingProps {
  /** True only in desktop mode when Telegram bot is connected and paired. */
  readonly available: boolean;
  /** Currently configured desktop model label shown before confirming share. */
  readonly currentModelLabel?: string | undefined;
  /** Active Telegram grants indexed by session ID. */
  readonly sharedBySessionId: Readonly<Record<string, JoyCodeTelegramSessionShareInfo>>;
  /**
   * Optional per-session preparation callback invoked when opening the share panel
   * (for example, inspecting verified ACP bindings in main for this conversation).
   */
  readonly inspectSessionShare?:
    | ((
        sessionId: string,
      ) => JoyCodeTelegramSharePreparation | Promise<JoyCodeTelegramSharePreparation>)
    | undefined;
  /** Optional synchronous route preparation fallback when no async inspection is needed. */
  readonly defaultSharePreparation?: JoyCodeTelegramSharePreparation | undefined;
  readonly onShareSession: (
    sessionId: string,
    alias: string,
    options?: JoyCodeTelegramShareSubmitOptions,
  ) => JoyCodeTelegramShareSubmitResult | Promise<JoyCodeTelegramShareSubmitResult>;
  readonly onRevokeSessionShare: (sessionId: string, grantId: string) => void | Promise<void>;
}

export interface JoyCodeHistoryPopoverProps {
  readonly open: boolean;
  readonly sessions: readonly PersistedJoySessionRecord[];
  readonly activeSessionId: string;
  readonly hasActiveRun?: boolean | undefined;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onRenameSession: (sessionId: string, nextTitle: string) => void;
  readonly onArchiveSession: (sessionId: string) => void;
  readonly onRestoreSession: (sessionId: string) => void;
  readonly onDeleteSession: (sessionId: string) => void;
  readonly onInspectDiagnostics?: (sessionId: string) => SanitizedSessionDiagnostics | undefined;
  readonly telegramSharing?: JoyCodeHistoryTelegramSharingProps | undefined;
}

const MAX_TELEGRAM_ALIAS_CHARS = 64;

function sanitizeTelegramAlias(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TELEGRAM_ALIAS_CHARS);
}

function continuationModeLabel(mode: JoyCodeTelegramContinuationMode): string {
  if (mode === 'exact') return 'Exact agent resume';
  if (mode === 'history') return 'Continue from saved JoyCode history';
  return 'Unavailable';
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function JoyCodeHistoryPopover({
  open,
  sessions,
  activeSessionId,
  hasActiveRun = false,
  onSelectSession,
  onRenameSession,
  onArchiveSession,
  onRestoreSession,
  onDeleteSession,
  onInspectDiagnostics,
  telegramSharing,
}: JoyCodeHistoryPopoverProps) {
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [renameDraft, setRenameDraft] = useState('');
  const [sharingSessionId, setSharingSessionId] = useState<string | undefined>(undefined);
  const [shareAliasDraft, setShareAliasDraft] = useState('');
  const [sharePreparation, setSharePreparation] = useState<
    JoyCodeTelegramSharePreparation | undefined
  >(undefined);
  const [historyOptInChecked, setHistoryOptInChecked] = useState(false);
  const [submittingShare, setSubmittingShare] = useState(false);
  const [shareError, setShareError] = useState<string | undefined>(undefined);
  const inspectEpochRef = useRef(0);
  const [diagnostics, setDiagnostics] = useState<SanitizedSessionDiagnostics | undefined>(
    undefined,
  );

  const inspectSessionShare = telegramSharing?.inspectSessionShare;
  const inspectSessionShareRef = useRef(inspectSessionShare);
  inspectSessionShareRef.current = inspectSessionShare;
  const activeShareInfo =
    sharingSessionId !== undefined
      ? telegramSharing?.sharedBySessionId[sharingSessionId]
      : undefined;
  const isAlreadyShared = activeShareInfo !== undefined;

  useEffect(() => {
    if (!open || sharingSessionId === undefined || isAlreadyShared) {
      inspectEpochRef.current += 1;
      setSharePreparation(undefined);
      return;
    }
    setHistoryOptInChecked(false);
    setShareError(undefined);
    setSubmittingShare(false);
    const inspect = inspectSessionShareRef.current;
    if (inspect === undefined) {
      setSharePreparation(undefined);
      return;
    }
    const epoch = ++inspectEpochRef.current;
    try {
      const result = inspect(sharingSessionId);
      if (isPromiseLike(result)) {
        setSharePreparation({ status: 'loading', routeKind: 'none' });
        void result
          .then((resolved) => {
            if (inspectEpochRef.current === epoch) {
              setSharePreparation(resolved);
            }
          })
          .catch((error: unknown) => {
            if (inspectEpochRef.current === epoch) {
              setSharePreparation({
                status: 'unavailable',
                routeKind: 'none',
                continuationMode: 'unavailable',
                reason:
                  error instanceof Error && error.message.trim().length > 0
                    ? error.message
                    : 'Could not verify the active route for this conversation.',
              });
            }
          });
      } else {
        setSharePreparation(result);
      }
    } catch (error) {
      setSharePreparation({
        status: 'unavailable',
        routeKind: 'none',
        continuationMode: 'unavailable',
        reason:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Could not verify the active route for this conversation.',
      });
    }
  }, [open, sharingSessionId, isAlreadyShared]);

  if (!open) return null;

  const needle = query.trim().toLowerCase();
  const visible = sessions.filter((s) => {
    if (!showArchived && s.archived) return false;
    if (needle.length === 0) return true;
    return (
      s.title.toLowerCase().includes(needle) ||
      s.messages.some((m) => m.body.toLowerCase().includes(needle))
    );
  });

  return (
    <div
      className="joy-history-popover"
      role="dialog"
      aria-label="Conversation history"
      data-testid="joy-history-popover"
    >
      <div className="joy-history-toolbar">
        <input
          type="search"
          dir="auto"
          className="joy-history-search"
          aria-label="Search conversations"
          placeholder="Search conversations…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="button"
          className="joy-history-toggle-btn"
          data-history-action="toggle-archived"
          aria-pressed={showArchived}
          onClick={() => setShowArchived((prev) => !prev)}
        >
          Archived
        </button>
      </div>

      {hasActiveRun && (
        <div className="joy-history-diagnostics-box" role="status">
          Active run in progress — finish or stop before switching conversations.
        </div>
      )}

      <div className="joy-history-list" role="list">
        {visible.map((session) => {
          const isActive = session.id === activeSessionId;
          const isEditing = editingId === session.id;
          const shareInfo = telegramSharing?.sharedBySessionId[session.id];
          const canShareTelegram = telegramSharing?.available === true && !session.archived;
          const isSharingPanelOpen = canShareTelegram && sharingSessionId === session.id;
          return (
            <div key={session.id} className="joy-history-row-group">
              <div
                role="listitem"
                className="joy-history-row"
                data-session-id={session.id}
                data-active={isActive ? 'true' : 'false'}
                data-archived={session.archived ? 'true' : 'false'}
                data-telegram-shared={shareInfo !== undefined ? 'true' : 'false'}
              >
                {isEditing ? (
                  <input
                    type="text"
                    dir="auto"
                    className="joy-history-search"
                    aria-label="Rename saved conversation"
                    value={renameDraft}
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        const trimmed = renameDraft.trim();
                        if (trimmed.length > 0) onRenameSession(session.id, trimmed);
                        setEditingId(undefined);
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        setEditingId(undefined);
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    dir="auto"
                    className="joy-history-select-btn"
                    disabled={hasActiveRun && !isActive}
                    onClick={() => onSelectSession(session.id)}
                  >
                    {session.title}
                  </button>
                )}

                <div className="joy-history-row-actions">
                  <button
                    type="button"
                    className="joy-history-row-btn"
                    data-history-action="rename"
                    aria-label={`Rename ${session.title}`}
                    title="Rename"
                    onClick={() => {
                      setEditingId(session.id);
                      setRenameDraft(session.title);
                    }}
                  >
                    <svg
                      aria-hidden="true"
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.45"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M11.4 2.6a1.4 1.4 0 0 1 2 2L5.3 12.7l-2.8.8.8-2.8 8.1-8.1Z" />
                    </svg>
                  </button>
                  {session.archived ? (
                    <button
                      type="button"
                      className="joy-history-row-btn"
                      data-history-action="restore"
                      aria-label={`Restore ${session.title}`}
                      title="Restore"
                      onClick={() => onRestoreSession(session.id)}
                    >
                      <svg
                        aria-hidden="true"
                        width="13"
                        height="13"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M3.5 7.5A4.8 4.8 0 1 1 5 11.4" />
                        <path d="M3.5 4.2v3.3h3.3" />
                      </svg>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="joy-history-row-btn"
                      data-history-action="archive"
                      aria-label={`Archive ${session.title}`}
                      title="Archive"
                      onClick={() => onArchiveSession(session.id)}
                    >
                      <svg
                        aria-hidden="true"
                        width="13"
                        height="13"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <rect x="2" y="2.5" width="12" height="3" rx="0.8" />
                        <path d="M3.2 5.5v7a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1v-7" />
                        <path d="M6.5 8.8h3" />
                      </svg>
                    </button>
                  )}
                  {canShareTelegram && (
                    <button
                      type="button"
                      className={`joy-history-row-btn${shareInfo !== undefined ? ' is-telegram-shared' : ''}`}
                      data-history-action="telegram-share"
                      aria-label={
                        shareInfo !== undefined
                          ? `Telegram sharing for ${session.title}`
                          : `Continue in Telegram: ${session.title}`
                      }
                      aria-expanded={isSharingPanelOpen}
                      title={
                        shareInfo !== undefined
                          ? `Shared in Telegram as "${shareInfo.alias}"`
                          : 'Continue in Telegram'
                      }
                      onClick={() => {
                        if (isSharingPanelOpen) {
                          setSharingSessionId(undefined);
                        } else {
                          setSharingSessionId(session.id);
                          setShareAliasDraft(
                            sanitizeTelegramAlias(shareInfo?.alias ?? session.title) || 'Session',
                          );
                        }
                      }}
                    >
                      <svg
                        aria-hidden="true"
                        width="13"
                        height="13"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M14 2.5L2.2 7.2l4.1 1.6L14 2.5Z" />
                        <path d="M6.3 8.8l1.6 4.7 1.8-2.8" />
                        <path d="M6.3 8.8L14 2.5l-2.3 10.2-5.4-3.9Z" />
                      </svg>
                    </button>
                  )}
                  {onInspectDiagnostics !== undefined && (
                    <button
                      type="button"
                      className="joy-history-row-btn"
                      data-history-action="diagnostics"
                      aria-label={`Diagnostics for ${session.title}`}
                      title="Diagnostics"
                      onClick={() => setDiagnostics(onInspectDiagnostics(session.id))}
                    >
                      <svg
                        aria-hidden="true"
                        width="13"
                        height="13"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <circle cx="8" cy="8" r="5.8" />
                        <path d="M8 7.4v3.4" />
                        <circle cx="8" cy="5.1" r="0.65" fill="currentColor" stroke="none" />
                      </svg>
                    </button>
                  )}
                  <button
                    type="button"
                    className="joy-history-row-btn is-danger"
                    data-history-action="delete"
                    aria-label={`Delete ${session.title}`}
                    title="Delete"
                    onClick={() => onDeleteSession(session.id)}
                  >
                    <svg
                      aria-hidden="true"
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.45"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M2.8 4.4h10.4" />
                      <path d="M6 4.4V3.1a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.3" />
                      <path d="M4.2 4.4l.7 8.4a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-8.4" />
                    </svg>
                  </button>
                </div>
              </div>

              {isSharingPanelOpen &&
                telegramSharing !== undefined &&
                (() => {
                  const effectivePreparation: JoyCodeTelegramSharePreparation =
                    sharePreparation ??
                    telegramSharing.defaultSharePreparation ??
                    (telegramSharing.currentModelLabel
                      ? {
                          status: 'ready',
                          routeKind: 'provider',
                          routeLabel: telegramSharing.currentModelLabel,
                        }
                      : {
                          status: 'unavailable',
                          routeKind: 'none',
                          continuationMode: 'unavailable',
                          reason: 'No tested model selected.',
                        });
                  const displayedRouteLabel =
                    effectivePreparation.routeLabel ??
                    telegramSharing.currentModelLabel ??
                    'No tested model selected';
                  const mode = effectivePreparation.continuationMode;
                  const isLoading = effectivePreparation.status === 'loading';
                  const isUnavailable =
                    effectivePreparation.status === 'unavailable' || mode === 'unavailable';
                  const isAcpRoute = effectivePreparation.routeKind === 'acp';
                  const needsHistoryOptIn =
                    !isUnavailable &&
                    !isLoading &&
                    (effectivePreparation.requiresHistoryOptIn === true || mode === 'history');
                  const canConfirmShare =
                    !isLoading &&
                    !isUnavailable &&
                    !submittingShare &&
                    sanitizeTelegramAlias(shareAliasDraft).length > 0 &&
                    (!needsHistoryOptIn || historyOptInChecked);

                  return (
                    <div
                      className="joy-history-telegram-share-panel"
                      data-testid={`telegram-share-panel-${session.id}`}
                    >
                      {shareInfo !== undefined ? (
                        <>
                          <div className="joy-history-telegram-card-head">
                            <div className="joy-history-telegram-card-title-group">
                              <span className="joy-history-telegram-card-title">
                                Shared in Telegram
                              </span>
                              <span className="joy-history-telegram-route-pill">
                                {shareInfo.modelLabel}
                              </span>
                            </div>
                            {shareInfo.continuationMode !== undefined && (
                              <span
                                className={`joy-history-telegram-mode-badge is-${shareInfo.continuationMode}`}
                              >
                                {continuationModeLabel(shareInfo.continuationMode)}
                              </span>
                            )}
                          </div>
                          <p className="joy-history-telegram-meta">
                            <strong>{shareInfo.alias}</strong> · Approvals controlled via{' '}
                            <code>/approve</code> in Telegram
                          </p>
                          <div className="joy-history-telegram-actions">
                            <button
                              type="button"
                              className="joy-history-toggle-btn is-danger"
                              data-history-action="telegram-revoke"
                              onClick={() => {
                                void telegramSharing.onRevokeSessionShare(
                                  session.id,
                                  shareInfo.grantId,
                                );
                                setSharingSessionId(undefined);
                              }}
                            >
                              Stop sharing
                            </button>
                            <button
                              type="button"
                              className="joy-history-toggle-btn"
                              onClick={() => setSharingSessionId(undefined)}
                            >
                              Close
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="joy-history-telegram-card-head">
                            <div className="joy-history-telegram-card-title-group">
                              <span className="joy-history-telegram-card-title">
                                Continue in Telegram
                              </span>
                              <span className="joy-history-telegram-route-pill">
                                {displayedRouteLabel}
                              </span>
                            </div>
                            {!isLoading && mode !== undefined && (
                              <span
                                className={`joy-history-telegram-mode-badge is-${mode}`}
                                data-testid="telegram-share-mode-badge"
                                data-continuation-mode={mode}
                              >
                                {continuationModeLabel(mode)}
                              </span>
                            )}
                          </div>

                          {isLoading ? (
                            <p
                              className="joy-history-telegram-meta"
                              role="status"
                              data-testid="telegram-share-loading"
                            >
                              Checking session…
                            </p>
                          ) : isUnavailable ? (
                            <p
                              className="joy-history-telegram-error"
                              role="alert"
                              data-testid="telegram-share-unavailable-reason"
                            >
                              {effectivePreparation.reason ??
                                effectivePreparation.detail ??
                                'This conversation cannot be shared in Telegram right now.'}
                            </p>
                          ) : (
                            <>
                              <input
                                type="text"
                                dir="auto"
                                maxLength={MAX_TELEGRAM_ALIAS_CHARS}
                                className="joy-history-search"
                                aria-label="Phone-safe session alias"
                                data-testid="telegram-share-alias-input"
                                placeholder="Session name in Telegram"
                                value={shareAliasDraft}
                                onChange={(event) => {
                                  setShareAliasDraft(event.target.value);
                                  setShareError(undefined);
                                }}
                              />

                              {mode === 'history' && (
                                <label className="joy-history-telegram-opt-in">
                                  <input
                                    type="checkbox"
                                    data-testid="telegram-history-opt-in"
                                    checked={historyOptInChecked}
                                    onChange={(event) => {
                                      setHistoryOptInChecked(event.target.checked);
                                      setShareError(undefined);
                                    }}
                                  />
                                  <span>Continue from saved conversation history</span>
                                </label>
                              )}
                            </>
                          )}

                          {shareError !== undefined && (
                            <p
                              className="joy-history-telegram-error"
                              role="alert"
                              data-testid="telegram-share-error"
                            >
                              {shareError}
                            </p>
                          )}

                          <div className="joy-history-telegram-actions">
                            <button
                              type="button"
                              className="joy-history-toggle-btn is-primary"
                              data-history-action="telegram-confirm-share"
                              disabled={!canConfirmShare}
                              onClick={() => {
                                const safeAlias = sanitizeTelegramAlias(shareAliasDraft);
                                if (safeAlias.length === 0 || !canConfirmShare) return;
                                setShareError(undefined);
                                setSubmittingShare(true);
                                const invokeShare = async () => {
                                  try {
                                    const outcome =
                                      isAcpRoute && (mode === 'exact' || mode === 'history')
                                        ? await telegramSharing.onShareSession(
                                            session.id,
                                            safeAlias,
                                            {
                                              continuationMode: mode,
                                              ...(needsHistoryOptIn
                                                ? { historyOptInConfirmed: historyOptInChecked }
                                                : {}),
                                              policy: 'timeline-editing' as const,
                                              allowAutoSafeAdditions: true,
                                            },
                                          )
                                        : await telegramSharing.onShareSession(
                                            session.id,
                                            safeAlias,
                                          );
                                    if (
                                      outcome !== undefined &&
                                      typeof outcome === 'object' &&
                                      outcome.ok === false
                                    ) {
                                      setShareError(outcome.error);
                                      return;
                                    }
                                    setSharingSessionId(undefined);
                                  } catch (error) {
                                    setShareError(
                                      error instanceof Error && error.message.trim().length > 0
                                        ? error.message
                                        : 'Unable to share this conversation in Telegram.',
                                    );
                                  } finally {
                                    setSubmittingShare(false);
                                  }
                                };
                                void invokeShare();
                              }}
                            >
                              {submittingShare ? 'Sharing…' : 'Share in Telegram'}
                            </button>
                            <button
                              type="button"
                              className="joy-history-toggle-btn"
                              onClick={() => {
                                setShareError(undefined);
                                setSharingSessionId(undefined);
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })()}
            </div>
          );
        })}
      </div>

      {diagnostics !== undefined && (
        <div
          className="joy-history-diagnostics-box"
          data-testid="joy-history-diagnostics"
          data-private-state={String(diagnostics.containsProviderPrivateState)}
        >
          Session {diagnostics.sessionId} · {diagnostics.status} · {diagnostics.messageCount}{' '}
          message(s) · Public state only
        </div>
      )}
    </div>
  );
}
