import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDownIcon, LockIcon } from '../../icons.js';
import './TelegramConnection.css';
import {
  beginDesktopTelegramPairing,
  cancelDesktopTelegramPairing,
  confirmDesktopTelegramPairing,
  connectDesktopTelegramBot,
  disconnectDesktopTelegram,
  getDesktopTelegramStatus,
  isDesktopTelegramAvailable,
  pauseDesktopTelegram,
  resumeDesktopTelegram,
  revokeDesktopTelegramPairing,
  setDesktopTelegramLocalOnly,
  subscribeDesktopTelegramStatus,
  type DesktopTelegramBeginPairingResult,
  type DesktopTelegramStatus,
} from '../../desktop-client.js';

export interface TelegramActiveRouteSummary {
  readonly kind: 'acp' | 'provider' | 'none';
  /** Human-readable route label, e.g. "Qwen Code · Qwen3.8-Flash (ACP · timeline editing)" or "gpt-test". */
  readonly label: string;
  /** Readiness state of the active route for Telegram remote control continuation. */
  readonly readiness?: 'ready' | 'needs-auth' | 'unavailable' | 'unverified' | 'unset' | undefined;
  /** Plain-English readiness, continuation limits, or quota implications. */
  readonly detail?: string | undefined;
}

export interface TelegramConnectionProps {
  /** Currently selected desktop JoyCode model label that may consume quota when shared. */
  readonly activeModelLabel?: string | undefined;
  /** Structured active route summary (ACP harness or tested provider model). */
  readonly activeRoute?: TelegramActiveRouteSummary | undefined;
  /** True when the desktop privacy policy is set to local-only. */
  readonly localOnly?: boolean | undefined;
  /** Keep closed by default in settings; tests may pass true to expand immediately. */
  readonly defaultOpen?: boolean | undefined;
  readonly onStatusChange?: ((status: DesktopTelegramStatus | null) => void) | undefined;
}

interface TelegramNotice {
  readonly kind: 'info' | 'success' | 'error';
  readonly message: string;
}

function scrubTokenForUi(text: string, transientToken?: string): string {
  let clean = text
    .replace(
      /https?:\/\/api\.telegram\.org\/bot[^\s/?#]+/gi,
      'https://api.telegram.org/bot[REDACTED]',
    )
    .replace(/\b\d{5,15}(?::|%3A)[A-Za-z0-9_-]{12,128}\b/gi, '[REDACTED]');
  if (transientToken !== undefined && transientToken.length > 0) {
    clean = clean.split(transientToken).join('[REDACTED]');
    const encoded = encodeURIComponent(transientToken);
    if (encoded !== transientToken) clean = clean.split(encoded).join('[REDACTED]');
  }
  return clean;
}

/**
 * Telegram session continuation setup & lifecycle panel for JoyCode Settings.
 *
 * - Off by default; zero network calls on startup or mount.
 * - Desktop-only: browser sessions show a clear refusal with no token input.
 * - Bot token input is strictly transient: cleared immediately on submit, collapse, and unmount.
 */
export function TelegramConnection({
  activeModelLabel,
  activeRoute,
  localOnly = false,
  defaultOpen = false,
  onStatusChange,
}: TelegramConnectionProps) {
  const desktopAvailable = isDesktopTelegramAvailable();
  const [open, setOpen] = useState(defaultOpen);
  const [status, setStatus] = useState<DesktopTelegramStatus | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<TelegramNotice | null>(null);
  const [activeDeepLink, setActiveDeepLink] = useState<{
    readonly challengeId: string;
    readonly deepLinkUrl: string;
    readonly confirmationCode: string;
    readonly expiresAtMs: number;
  } | null>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const statusEpochRef = useRef(0);

  const applyStatusUpdate = useCallback(
    (next: DesktopTelegramStatus | null, expectedEpoch?: number): void => {
      if (expectedEpoch !== undefined && statusEpochRef.current !== expectedEpoch) {
        return;
      }
      statusEpochRef.current += 1;
      setStatus(next);
      if (next === null || next.pairing.confirmed || next.pairing.challenge.status === 'idle') {
        setActiveDeepLink(null);
      } else if (next.pairing.challenge.challengeId !== undefined) {
        setActiveDeepLink((prev) =>
          prev !== null && prev.challengeId !== next.pairing.challenge.challengeId ? null : prev,
        );
      }
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  const clearTransientToken = (): void => {
    setTokenInput('');
    if (tokenInputRef.current !== null) {
      tokenInputRef.current.value = '';
    }
  };

  useEffect(() => {
    const input = tokenInputRef.current;
    return () => {
      if (input !== null) {
        input.value = '';
      }
    };
  }, [open]);

  useEffect(() => {
    if (!desktopAvailable) {
      statusEpochRef.current += 1;
      setStatus(null);
      return;
    }
    let cancelled = false;
    const unsubscribe = subscribeDesktopTelegramStatus((next) => {
      if (cancelled) return;
      applyStatusUpdate(next);
    });
    const fetchEpoch = statusEpochRef.current;
    void getDesktopTelegramStatus().then((next) => {
      if (cancelled) return;
      applyStatusUpdate(next, fetchEpoch);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [desktopAvailable, applyStatusUpdate]);

  const statusLocalOnly = status?.localOnly;

  useEffect(() => {
    if (!desktopAvailable || statusLocalOnly === undefined || statusLocalOnly === localOnly) {
      return;
    }
    let cancelled = false;
    const syncEpoch = statusEpochRef.current;
    void setDesktopTelegramLocalOnly(localOnly).then((next) => {
      if (cancelled || next === null) return;
      applyStatusUpdate(next, syncEpoch);
    });
    return () => {
      cancelled = true;
    };
  }, [desktopAvailable, localOnly, statusLocalOnly, applyStatusUpdate]);

  const toggleOpen = (): void => {
    setOpen((prev) => {
      if (prev) clearTransientToken();
      return !prev;
    });
  };

  const refreshStatus = async (): Promise<DesktopTelegramStatus | null> => {
    const fetchEpoch = statusEpochRef.current;
    const next = await getDesktopTelegramStatus();
    applyStatusUpdate(next, fetchEpoch);
    return next;
  };

  const handleConnect = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const submitted = tokenInput.trim();
    // Clear transient credential immediately BEFORE async IPC call.
    clearTransientToken();
    if (submitted.length === 0) {
      setNotice({ kind: 'error', message: 'Paste a dedicated BotFather bot token first.' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const result = await connectDesktopTelegramBot(submitted);
      if (!result.ok) {
        setNotice({
          kind: 'error',
          message: scrubTokenForUi(result.message, submitted),
        });
      } else {
        setActiveDeepLink(null);
        await refreshStatus();
        setNotice({
          kind: 'success',
          message: `Connected @${result.bot.username} (${result.bot.firstName}). Pair your private Telegram account before sharing any session.`,
        });
      }
    } catch (error) {
      setNotice({
        kind: 'error',
        message: scrubTokenForUi(
          error instanceof Error ? error.message : 'Unable to connect Telegram bot.',
          submitted,
        ),
      });
    } finally {
      clearTransientToken();
      setBusy(false);
    }
  };

  const handleBeginPairing = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const result: DesktopTelegramBeginPairingResult | null = await beginDesktopTelegramPairing();
      if (result === null || !result.ok) {
        setNotice({
          kind: 'error',
          message: result?.message ?? 'Unable to start Telegram pairing right now.',
        });
        return;
      }
      setActiveDeepLink({
        challengeId: result.challengeId,
        deepLinkUrl: result.deepLinkUrl,
        confirmationCode: result.confirmationCode,
        expiresAtMs: result.expiresAtMs,
      });
      await refreshStatus();
      setNotice({
        kind: 'info',
        message:
          'Open the 5-minute single-use link in Telegram, tap Start, compare the code, then confirm on desktop.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPairing = async (): Promise<void> => {
    const challenge = status?.pairing.challenge;
    const challengeId = challenge?.challengeId ?? activeDeepLink?.challengeId;
    const confirmationCode = challenge?.confirmationCode ?? activeDeepLink?.confirmationCode;
    if (!challengeId || !confirmationCode) {
      setNotice({ kind: 'error', message: 'No pending Telegram pairing request to confirm.' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const result = await confirmDesktopTelegramPairing({ challengeId, confirmationCode });
      if (result === null || !result.ok) {
        setNotice({
          kind: 'error',
          message: result?.message ?? 'Unable to confirm pairing.',
        });
        return;
      }
      setActiveDeepLink(null);
      await refreshStatus();
      setNotice({
        kind: 'success',
        message: `Paired with ${result.pairing.senderLabel}. Choose "Continue in Telegram" in Conversation History to share a specific session.`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelPairing = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      setActiveDeepLink(null);
      const next = await cancelDesktopTelegramPairing();
      setStatus(next);
      onStatusChange?.(next);
      setNotice({ kind: 'info', message: 'Pending Telegram pairing cancelled.' });
    } finally {
      setBusy(false);
    }
  };

  const handleRevokePairing = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      setActiveDeepLink(null);
      const res = await revokeDesktopTelegramPairing();
      if (res !== null) {
        setStatus(res.status);
        onStatusChange?.(res.status);
      }
      setNotice({
        kind: 'info',
        message:
          'Telegram pairing revoked. Already delivered Telegram messages remain outside JOY’s control.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const next = await pauseDesktopTelegram();
      setStatus(next);
      onStatusChange?.(next);
      setNotice({ kind: 'info', message: 'Telegram continuation paused.' });
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await resumeDesktopTelegram();
      if (res !== null) {
        setStatus(res.status);
        onStatusChange?.(res.status);
        setNotice({
          kind: res.ok ? 'success' : 'error',
          message: res.ok
            ? 'Telegram continuation resumed.'
            : (res.message ?? 'Unable to resume Telegram continuation.'),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      clearTransientToken();
      setActiveDeepLink(null);
      const next = await disconnectDesktopTelegram();
      setStatus(next);
      onStatusChange?.(next);
      setNotice({
        kind: 'info',
        message:
          'Telegram bot disconnected. Local bot token, pairing, and session access grants were removed while project history was preserved. Already delivered Telegram messages remain outside JOY’s control.',
      });
    } finally {
      setBusy(false);
    }
  };

  const effectiveLocalOnly = localOnly || status?.localOnly === true;
  const effectiveRouteLabel =
    activeRoute?.kind !== undefined && activeRoute.kind !== 'none'
      ? activeRoute.label
      : activeModelLabel;
  const isAcpRoute = activeRoute?.kind === 'acp';
  const routeReadinessLabel =
    activeRoute?.readiness === 'ready'
      ? 'Ready'
      : activeRoute?.readiness === 'needs-auth'
        ? 'Sign-in required'
        : activeRoute?.readiness === 'unavailable'
          ? 'Unavailable'
          : activeRoute?.readiness === 'unverified'
            ? 'Checking readiness'
            : undefined;
  const challenge = status?.pairing.challenge;
  const statusTag = !desktopAvailable
    ? 'Desktop only'
    : !status?.enabled
      ? 'Off'
      : status.paused
        ? 'Paused'
        : status.pairing.confirmed
          ? 'Paired'
          : 'Not paired';

  return (
    <div
      className={`agent-settings-section joy-accordion-item ${open ? 'is-open' : ''}`}
      data-testid="telegram-connection-section"
    >
      <button
        type="button"
        className="button-secondary joy-accordion-trigger"
        data-testid="telegram-accordion-trigger"
        onClick={toggleOpen}
        aria-expanded={open}
      >
        <div className="joy-accordion-trigger-title">
          <span className="joy-accordion-icon joy-telegram-accordion-icon">
            <img
              src="/assets/ai-icons/telegram.svg"
              width={18}
              height={18}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="joy-telegram-brand-icon"
            />
          </span>
          <span>Telegram Continuation</span>
        </div>
        <div className="joy-accordion-trigger-meta">
          <span
            className={`joy-accordion-tag ${status?.enabled && status.pairing.confirmed && !status.paused ? 'is-success' : ''}`}
            data-testid="telegram-status-tag"
          >
            {statusTag}
          </span>
          <span className="joy-accordion-chevron">
            <ChevronDownIcon />
          </span>
        </div>
      </button>

      {open && (
        <div
          className="joy-accordion-content joy-telegram-content"
          data-testid="telegram-connection-panel"
        >
          {!desktopAvailable ? (
            <p className="joy-telegram-banner" data-testid="telegram-desktop-only-notice">
              Telegram continuation is only available in JOY Media Desktop. Browser token entry is
              disabled for safety.
            </p>
          ) : (
            <>
              <div className="joy-telegram-disclosure" data-testid="telegram-data-disclosure">
                <p className="joy-telegram-lead">
                  Continue shared JoyCode conversations and edit timelines from your paired private
                  Telegram DM. Control edit approvals anytime in Telegram with <code>/approve</code>{' '}
                  (off, auto, or all).
                </p>
                {activeRoute !== undefined && activeRoute.kind !== 'none' && (
                  <p className="joy-telegram-note" data-testid="telegram-active-route">
                    <strong>Active route:</strong> {activeRoute.label}
                    {routeReadinessLabel !== undefined ? ` · ${routeReadinessLabel}` : ''}
                    {activeRoute.detail ? ` — ${activeRoute.detail}` : ''}
                  </p>
                )}
                <p className="joy-telegram-note">
                  <strong>Two outbound destinations:</strong>{' '}
                  {isAcpRoute ? (
                    <>
                      (1) Your active local coding harness ({effectiveRouteLabel}) receives your
                      prompt and minimal composition summary (tools disabled) and may use your local
                      agent account quota.
                    </>
                  ) : (
                    <>
                      (1) Your configured model provider (
                      {effectiveRouteLabel ? effectiveRouteLabel : 'no tested model selected yet'})
                      receives your prompt, bounded recent conversation, and allowed project summary
                      and may consume quota.
                    </>
                  )}{' '}
                  (2) Telegram servers carry your messages, session label, status, screened replies,
                  diffs, action summaries, and approval details for your paired private chat. Your
                  bot token stays in OS-encrypted local storage on desktop, and model requests go
                  directly to your selected provider or local harness.
                </p>
                <p className="joy-telegram-note">
                  Create a dedicated bot via BotFather. The bot token alone grants zero session
                  access until you pair one private account on desktop and share individual
                  conversations.
                </p>
              </div>

              {effectiveLocalOnly && (
                <p
                  className="joy-telegram-banner is-warning"
                  role="status"
                  data-testid="telegram-local-only-notice"
                >
                  Local-only privacy mode is active. Telegram network traffic and remote turns are
                  blocked until Local-only mode is turned off.
                </p>
              )}

              {status?.enabled && status.bot !== undefined ? (
                <div className="joy-telegram-connected" data-testid="telegram-bot-summary">
                  <div className="joy-telegram-summary-card">
                    <div className="joy-telegram-summary-head">
                      <span className="joy-telegram-bot-identity-row">
                        <img
                          src="/assets/ai-icons/telegram.svg"
                          width={16}
                          height={16}
                          alt=""
                          aria-hidden="true"
                          draggable={false}
                          className="joy-telegram-brand-icon"
                        />
                        <span>Bot:</span>
                        <span data-testid="telegram-bot-identity">
                          {status.bot.username ? `@${status.bot.username}` : status.bot.firstName} (
                          {status.bot.firstName})
                        </span>
                      </span>
                      <span
                        className={`joy-accordion-tag ${!effectiveLocalOnly && !status.paused && status.polling ? 'is-success' : ''}`}
                      >
                        {effectiveLocalOnly
                          ? 'Suspended (local-only)'
                          : status.paused && status.pauseReason === 'local-only'
                            ? 'Paused after local-only mode'
                            : status.paused
                              ? 'Paused'
                              : status.polling
                                ? 'Listening'
                                : 'Idle'}
                      </span>
                    </div>

                    <p className="joy-telegram-state-meta">
                      State:{' '}
                      {effectiveLocalOnly
                        ? 'Suspended (local-only)'
                        : status.paused && status.pauseReason === 'local-only'
                          ? 'Paused after local-only mode'
                          : status.paused
                            ? 'Paused'
                            : status.polling
                              ? 'Listening'
                              : 'Idle'}{' '}
                      · Shared sessions: {status.activeGrantCount}
                      {status.activeBinding !== undefined
                        ? ` · Selected: ${status.activeBinding.alias} (${
                            status.activeBinding.approvalMode === 'auto-all'
                              ? 'Auto all'
                              : status.activeBinding.approvalMode === 'auto-safe'
                                ? 'Auto safe'
                                : 'Review all'
                          })${status.activeBinding.running ? ' (running)' : ''}`
                        : ''}
                      {(status.pendingProposals?.length ?? 0) > 0
                        ? ` · Pending approvals: ${status.pendingProposals!.length}`
                        : ''}
                    </p>

                    <div className="joy-telegram-divider-section">
                      {status.pairing.confirmed ? (
                        <div
                          className="joy-telegram-paired-row"
                          data-testid="telegram-paired-state"
                        >
                          <p className="joy-telegram-note">
                            Paired account: <strong>{status.pairing.senderLabel}</strong>
                          </p>
                          <button
                            type="button"
                            className="button-secondary"
                            data-testid="telegram-revoke-pairing-btn"
                            disabled={busy}
                            onClick={() => void handleRevokePairing()}
                          >
                            Revoke pairing
                          </button>
                        </div>
                      ) : (
                        <div data-testid="telegram-pairing-controls">
                          {challenge?.status === 'awaiting-confirmation' ? (
                            <div
                              className="joy-telegram-pairing-box"
                              data-testid="telegram-pairing-confirm-box"
                            >
                              <p className="joy-telegram-lead">
                                Pending Telegram account:{' '}
                                {challenge.pendingSender?.senderLabel ?? 'Unknown sender'}
                              </p>
                              <div className="joy-telegram-code-row">
                                <span>Confirmation code:</span>
                                <strong
                                  className="joy-telegram-code-badge"
                                  data-testid="telegram-confirmation-code"
                                >
                                  {challenge.confirmationCode}
                                </strong>
                              </div>
                              <div className="joy-telegram-actions-row">
                                <button
                                  type="button"
                                  className="button-primary"
                                  data-testid="telegram-confirm-pairing-btn"
                                  disabled={busy}
                                  onClick={() => void handleConfirmPairing()}
                                >
                                  Confirm pairing
                                </button>
                                <button
                                  type="button"
                                  className="button-secondary"
                                  data-testid="telegram-cancel-pairing-btn"
                                  disabled={busy}
                                  onClick={() => void handleCancelPairing()}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : activeDeepLink !== null ||
                            challenge?.status === 'challenge-active' ? (
                            <div
                              className="joy-telegram-pairing-box joy-settings-field"
                              data-testid="telegram-pairing-challenge-box"
                            >
                              <p className="joy-telegram-note">
                                Single-use 5-minute pairing link (open in Telegram and tap Start):
                              </p>
                              {activeDeepLink !== null && (
                                <input
                                  type="text"
                                  readOnly
                                  aria-label="Telegram pairing link"
                                  data-testid="telegram-pairing-link"
                                  value={activeDeepLink.deepLinkUrl}
                                />
                              )}
                              <div className="joy-telegram-code-row">
                                <span>Expected confirmation code:</span>
                                <strong
                                  className="joy-telegram-code-badge"
                                  data-testid="telegram-confirmation-code"
                                >
                                  {challenge?.confirmationCode ?? activeDeepLink?.confirmationCode}
                                </strong>
                              </div>
                              <div className="joy-telegram-actions-row">
                                <button
                                  type="button"
                                  className="button-secondary"
                                  data-testid="telegram-cancel-pairing-btn"
                                  disabled={busy}
                                  onClick={() => void handleCancelPairing()}
                                >
                                  Cancel pairing
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="joy-telegram-actions-row">
                              <button
                                type="button"
                                className="button-primary"
                                data-testid="telegram-begin-pairing-btn"
                                disabled={busy || effectiveLocalOnly}
                                onClick={() => void handleBeginPairing()}
                              >
                                Pair my Telegram
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="joy-telegram-divider-section">
                      <div className="joy-telegram-actions-row">
                        {status.paused || !status.polling ? (
                          <button
                            type="button"
                            className="button-secondary"
                            data-testid="telegram-resume-btn"
                            disabled={busy || effectiveLocalOnly}
                            onClick={() => void handleResume()}
                          >
                            Resume
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="button-secondary"
                            data-testid="telegram-pause-btn"
                            disabled={busy}
                            onClick={() => void handlePause()}
                          >
                            Pause
                          </button>
                        )}
                        <button
                          type="button"
                          className="button-secondary"
                          data-testid="telegram-disconnect-btn"
                          disabled={busy}
                          onClick={() => void handleDisconnect()}
                        >
                          Disconnect
                        </button>
                      </div>
                    </div>
                  </div>

                  <p className="joy-telegram-note" data-testid="telegram-disconnect-warning">
                    Disconnecting removes the local token, pairing, and session grants while keeping
                    your project history. Messages already delivered to Telegram remain outside
                    JOY’s control.
                  </p>
                </div>
              ) : (
                <form
                  className="joy-telegram-connect-form joy-settings-field"
                  data-testid="telegram-connect-form"
                  onSubmit={(event) => void handleConnect(event)}
                >
                  <label htmlFor="joy-telegram-bot-token">Dedicated BotFather token</label>
                  <div className="joy-telegram-input-row">
                    <input
                      ref={tokenInputRef}
                      id="joy-telegram-bot-token"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label="Telegram bot token"
                      data-testid="telegram-token-input"
                      placeholder="Paste BotFather token"
                      value={tokenInput}
                      disabled={busy || effectiveLocalOnly}
                      onChange={(event) => setTokenInput(event.target.value)}
                    />
                    <button
                      type="submit"
                      className="button-primary"
                      data-testid="telegram-connect-submit"
                      disabled={busy || effectiveLocalOnly || tokenInput.trim().length === 0}
                    >
                      Connect bot
                    </button>
                  </div>
                  <span className="joy-settings-hint-muted joy-settings-hint-line">
                    <LockIcon /> Transient — stored only in your OS encrypted keychain on this PC.
                  </span>
                </form>
              )}

              {status?.lastError !== undefined && (
                <p
                  className="joy-telegram-banner is-error"
                  role="alert"
                  data-testid="telegram-last-error"
                >
                  {scrubTokenForUi(status.lastError.message)}
                </p>
              )}

              {notice !== null && (
                <p
                  className={`joy-telegram-banner ${
                    notice.kind === 'error'
                      ? 'is-error'
                      : notice.kind === 'success'
                        ? 'is-success'
                        : ''
                  }`}
                  role={notice.kind === 'error' ? 'alert' : 'status'}
                  data-testid="telegram-notice"
                >
                  {notice.message}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
