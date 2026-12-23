import React from 'react';
import { ProviderLogo } from './joy-agent/ui/ProviderLogo.js';
import './PersonalProviderAccountPanel.css';

export interface PersonalProviderAccountOption {
  readonly accountRefId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
  readonly discoveredTools?: readonly string[] | undefined;
  readonly creditSummary?: string | undefined;
}

export interface PersonalProviderAccountEntry {
  readonly providerId: string;
  readonly displayName: string;
  readonly status:
    'connected' | 'disconnected' | 'reauth-required' | 'unsupported' | 'hold-disabled';
  readonly activeAccountRefId?: string | undefined;
  readonly accounts: readonly PersonalProviderAccountOption[];
  readonly oauthDisclosure: string;
  readonly creditDisclosure: string;
  readonly reason?: string | undefined;
}

export interface PersonalProviderAccountPanelProps {
  readonly providers: readonly PersonalProviderAccountEntry[];
  readonly busyProviderId?: string | null | undefined;
  readonly errorByProvider?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onConnect: (providerId: string) => void;
  readonly onRefresh: (providerId: string, accountRefId: string) => void;
  readonly onReconnect: (providerId: string, accountRefId: string) => void;
  readonly onSwitchAccount: (providerId: string, accountRefId: string) => void;
  readonly onDisconnect: (providerId: string, accountRefId: string) => void;
}

function statusLabel(status: PersonalProviderAccountEntry['status']): string {
  switch (status) {
    case 'connected':
      return 'Connected';
    case 'reauth-required':
      return 'Reconnect required';
    case 'hold-disabled':
      return 'Disabled (HOLD)';
    case 'unsupported':
      return 'Unsupported';
    default:
      return 'Not connected';
  }
}

function ProviderEmblem({ providerId }: { readonly providerId: string }) {
  return (
    <span className="pa-provider-emblem" aria-hidden="true">
      <ProviderLogo providerId={providerId} size={20} className="pa-provider-logo-img" />
    </span>
  );
}

/**
 * Settings Personal AI Provider connection & account controls (PA-U-01).
 *
 * - Keeps personal provider authorization strictly separate from ChatGPT sign-in.
 * - Keeps OAuth scope disclosures separate from generation credit estimates.
 * - Enforces disabled HOLD state so HOLD connectors cannot connect or generate.
 */
export function PersonalProviderAccountPanel({
  providers,
  busyProviderId,
  errorByProvider,
  onConnect,
  onRefresh,
  onReconnect,
  onSwitchAccount,
  onDisconnect,
}: PersonalProviderAccountPanelProps) {
  return (
    <div
      className="pa-account-panel"
      data-testid="personal-provider-account-panel"
      data-pa-panel="true"
    >
      <p className="pa-account-note" data-testid="pa-chatgpt-separation-note">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.3" />
          <path
            d="M8 7.2v3.6M8 4.8v.4"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
        <span>
          Personal media-generation providers use separate account authorization and credit billing
          from ChatGPT sign-in.
        </span>
      </p>

      <div className="pa-account-grid">
        {providers.map((provider) => {
          const isHoldOrUnsupported =
            provider.status === 'hold-disabled' || provider.status === 'unsupported';
          const isBusy = busyProviderId === provider.providerId;
          const providerError = errorByProvider?.[provider.providerId];
          const activeAccount =
            provider.accounts.find((a) => a.accountRefId === provider.activeAccountRefId) ??
            provider.accounts[0];
          const toolCount = activeAccount?.discoveredTools?.length ?? 0;
          const creditPillText =
            activeAccount?.creditSummary?.replace(/\s*available$/iu, '') ??
            (activeAccount ? activeAccount.creditClass : null);

          return (
            <section
              key={provider.providerId}
              className="pa-account-card"
              data-testid={`pa-provider-card-${provider.providerId}`}
              data-provider-status={provider.status}
            >
              <div className="pa-account-head">
                <div className="pa-account-brand">
                  <ProviderEmblem providerId={provider.providerId} />
                  <div className="pa-account-brand-text">
                    <h4 className="pa-account-title" dir="auto">
                      {provider.displayName}
                    </h4>
                    <span
                      className="pa-account-workspace"
                      dir="auto"
                      title={
                        activeAccount
                          ? `Connection generation ${activeAccount.connectionGeneration} · ${activeAccount.creditClass}`
                          : undefined
                      }
                    >
                      {activeAccount ? activeAccount.workspaceLabel : 'Not linked yet'}
                    </span>
                  </div>
                </div>
                <span
                  className="pa-account-status"
                  data-state={provider.status}
                  data-testid={`pa-provider-status-${provider.providerId}`}
                >
                  <span className="pa-status-dot" aria-hidden="true" />
                  {statusLabel(provider.status)}
                </span>
              </div>

              {(activeAccount && (creditPillText || toolCount > 0)) ||
              (provider.status !== 'disconnected' && !isHoldOrUnsupported) ? (
                <div className="pa-account-mid-row">
                  <div className="pa-account-metrics">
                    {activeAccount && creditPillText && (
                      <span className="pa-metric-pill pa-metric-credits" dir="auto">
                        <svg
                          viewBox="0 0 16 16"
                          width="12"
                          height="12"
                          fill="none"
                          aria-hidden="true"
                        >
                          <circle cx="8" cy="8" r="5.8" stroke="currentColor" strokeWidth="1.35" />
                          <path
                            d="M8 5.2v5.6M6.4 6.8h3.2M6.4 9.2h3.2"
                            stroke="currentColor"
                            strokeWidth="1.2"
                            strokeLinecap="round"
                          />
                        </svg>
                        {creditPillText}
                      </span>
                    )}
                    {activeAccount && toolCount > 0 && (
                      <span className="pa-metric-pill">
                        <svg
                          viewBox="0 0 16 16"
                          width="12"
                          height="12"
                          fill="none"
                          aria-hidden="true"
                        >
                          <rect
                            x="2.2"
                            y="2.2"
                            width="4.6"
                            height="4.6"
                            rx="1"
                            stroke="currentColor"
                            strokeWidth="1.3"
                          />
                          <rect
                            x="9.2"
                            y="2.2"
                            width="4.6"
                            height="4.6"
                            rx="1"
                            stroke="currentColor"
                            strokeWidth="1.3"
                          />
                          <rect
                            x="2.2"
                            y="9.2"
                            width="4.6"
                            height="4.6"
                            rx="1"
                            stroke="currentColor"
                            strokeWidth="1.3"
                          />
                          <rect
                            x="9.2"
                            y="9.2"
                            width="4.6"
                            height="4.6"
                            rx="1"
                            stroke="currentColor"
                            strokeWidth="1.3"
                          />
                        </svg>
                        {toolCount} tools
                      </span>
                    )}
                  </div>

                  {provider.status !== 'disconnected' && !isHoldOrUnsupported && (
                    <div
                      className="pa-account-icon-actions"
                      role="group"
                      aria-label={`${provider.displayName} account actions`}
                    >
                      <button
                        type="button"
                        className="pa-account-icon-btn"
                        data-testid={`pa-provider-refresh-${provider.providerId}`}
                        aria-label={
                          isBusy
                            ? `Syncing ${provider.displayName}`
                            : `Refresh ${provider.displayName}`
                        }
                        title={isBusy ? 'Syncing…' : 'Refresh'}
                        disabled={!activeAccount || isBusy}
                        onClick={() => {
                          if (activeAccount && !isBusy)
                            onRefresh(provider.providerId, activeAccount.accountRefId);
                        }}
                      >
                        <svg
                          viewBox="0 0 16 16"
                          width="14"
                          height="14"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path
                            d="M13 8a5 5 0 1 1-1.3-3.4M13 3v2.5h-2.5"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="pa-account-icon-btn"
                        data-primary={provider.status === 'reauth-required' ? 'true' : 'false'}
                        data-testid={`pa-provider-reconnect-${provider.providerId}`}
                        aria-label={`Reconnect ${provider.displayName}`}
                        title="Reconnect"
                        disabled={!activeAccount || isBusy}
                        onClick={() => {
                          if (activeAccount && !isBusy)
                            onReconnect(provider.providerId, activeAccount.accountRefId);
                        }}
                      >
                        <svg
                          viewBox="0 0 16 16"
                          width="14"
                          height="14"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path
                            d="M6.4 9.6l3.2-3.2M5.2 7.2l-1.3 1.3a2.4 2.4 0 0 0 3.4 3.4l1.3-1.3M10.8 8.8l1.3-1.3a2.4 2.4 0 0 0-3.4-3.4L7.4 5.4"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="pa-account-icon-btn pa-account-btn-danger"
                        data-testid={`pa-provider-disconnect-${provider.providerId}`}
                        aria-label={`Disconnect ${provider.displayName}`}
                        title="Disconnect"
                        disabled={!activeAccount || isBusy}
                        onClick={() => {
                          if (activeAccount && !isBusy)
                            onDisconnect(provider.providerId, activeAccount.accountRefId);
                        }}
                      >
                        <svg
                          viewBox="0 0 16 16"
                          width="14"
                          height="14"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path
                            d="M8 2.6v4.6M4.8 4.4a4.8 4.8 0 1 0 6.4 0"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                    </div>
                  )}
                </div>
              ) : null}

              {provider.reason && !activeAccount && (
                <span
                  className="pa-account-reason"
                  dir="auto"
                  data-testid={`pa-provider-reason-${provider.providerId}`}
                >
                  {provider.reason}
                </span>
              )}

              {providerError && (
                <span
                  className="pa-account-error"
                  dir="auto"
                  role="alert"
                  data-testid={`pa-provider-error-${provider.providerId}`}
                >
                  {providerError}
                </span>
              )}

              {provider.accounts.length > 1 && !isHoldOrUnsupported && (
                <select
                  className="pa-account-select"
                  data-testid={`pa-provider-select-${provider.providerId}`}
                  aria-label={`Select account for ${provider.displayName}`}
                  value={activeAccount?.accountRefId ?? ''}
                  onChange={(event) => onSwitchAccount(provider.providerId, event.target.value)}
                >
                  {provider.accounts.map((acct) => (
                    <option key={acct.accountRefId} value={acct.accountRefId}>
                      {acct.workspaceLabel} ({acct.creditClass})
                    </option>
                  ))}
                </select>
              )}

              <div className="pa-account-disclosures">
                <p
                  className="pa-account-disclosure"
                  data-testid={`pa-oauth-disclosure-${provider.providerId}`}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
                    <rect
                      x="3.5"
                      y="7"
                      width="9"
                      height="6.5"
                      rx="1.5"
                      stroke="currentColor"
                      strokeWidth="1.3"
                    />
                    <path
                      d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"
                      stroke="currentColor"
                      strokeWidth="1.3"
                    />
                  </svg>
                  <span>OAuth: {provider.oauthDisclosure}</span>
                </p>
                <p
                  className="pa-account-disclosure"
                  data-testid={`pa-credit-disclosure-${provider.providerId}`}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
                    <path
                      d="M8 2.2l1.6 3.7 3.9.4-3 2.6.9 3.9L8 10.7l-3.4 2.1.9-3.9-3-2.6 3.9-.4L8 2.2Z"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>Credits: {provider.creditDisclosure}</span>
                </p>
              </div>

              {(provider.status === 'disconnected' || isHoldOrUnsupported) && (
                <div className="pa-account-actions">
                  <button
                    type="button"
                    className="pa-account-btn"
                    data-primary="true"
                    data-testid={`pa-provider-connect-${provider.providerId}`}
                    aria-label={
                      isHoldOrUnsupported
                        ? `${provider.displayName} unavailable`
                        : isBusy
                          ? `Connecting ${provider.displayName}`
                          : `Connect ${provider.displayName}`
                    }
                    disabled={isHoldOrUnsupported || isBusy}
                    onClick={() => {
                      if (!isHoldOrUnsupported && !isBusy) onConnect(provider.providerId);
                    }}
                  >
                    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
                      <path
                        d="M9.5 3H13v3.5M13 3L7.5 8.5M6.5 4.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h6.6a1.2 1.2 0 0 0 1.2-1.2V9.5"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    {isHoldOrUnsupported
                      ? 'Unavailable (HOLD)'
                      : isBusy
                        ? 'Waiting for Chrome…'
                        : 'Connect'}
                  </button>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
