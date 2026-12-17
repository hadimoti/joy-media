import React from 'react';
import './PersonalProviderAccountPanel.css';

export interface PersonalProviderAccountOption {
  readonly accountRefId: string;
  readonly workspaceLabel: string;
  readonly connectionGeneration: number;
  readonly creditClass: 'personal-paid' | 'api-key' | 'ineligible' | 'unknown';
}

export interface PersonalProviderAccountEntry {
  readonly providerId: string;
  readonly displayName: string;
  readonly status: 'connected' | 'disconnected' | 'reauth-required' | 'unsupported' | 'hold-disabled';
  readonly activeAccountRefId?: string | undefined;
  readonly accounts: readonly PersonalProviderAccountOption[];
  readonly oauthDisclosure: string;
  readonly creditDisclosure: string;
  readonly reason?: string | undefined;
}

export interface PersonalProviderAccountPanelProps {
  readonly providers: readonly PersonalProviderAccountEntry[];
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

/**
 * Settings Personal AI Provider connection & account controls (PA-U-01).
 *
 * - Keeps personal provider authorization strictly separate from ChatGPT sign-in.
 * - Keeps OAuth scope disclosures separate from generation credit estimates.
 * - Enforces disabled HOLD state so HOLD connectors cannot connect or generate.
 */
export function PersonalProviderAccountPanel({
  providers,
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
      <p className="pa-account-disclosure" data-testid="pa-chatgpt-separation-note">
        Personal media-generation providers use separate account authorization and credit billing
        from ChatGPT sign-in.
      </p>

      {providers.map((provider) => {
        const isHoldOrUnsupported =
          provider.status === 'hold-disabled' || provider.status === 'unsupported';
        const activeAccount =
          provider.accounts.find((a) => a.accountRefId === provider.activeAccountRefId) ??
          provider.accounts[0];

        return (
          <section
            key={provider.providerId}
            className="pa-account-card"
            data-testid={`pa-provider-card-${provider.providerId}`}
            data-provider-status={provider.status}
          >
            <div className="pa-account-head">
              <h4 className="pa-account-title" dir="auto">
                {provider.displayName}
              </h4>
              <span
                className="pa-account-status"
                data-state={provider.status}
                data-testid={`pa-provider-status-${provider.providerId}`}
              >
                {statusLabel(provider.status)}
              </span>
            </div>

            <div className="pa-account-meta">
              {activeAccount ? (
                <span dir="auto">
                  Workspace: {activeAccount.workspaceLabel} (Gen {activeAccount.connectionGeneration} ·{' '}
                  {activeAccount.creditClass})
                </span>
              ) : (
                <span>No personal account bound.</span>
              )}
              {provider.reason && (
                <span dir="auto" data-testid={`pa-provider-reason-${provider.providerId}`}>
                  {provider.reason}
                </span>
              )}
            </div>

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

            <p className="pa-account-disclosure" data-testid={`pa-oauth-disclosure-${provider.providerId}`}>
              OAuth: {provider.oauthDisclosure}
            </p>
            <p className="pa-account-disclosure" data-testid={`pa-credit-disclosure-${provider.providerId}`}>
              Credits: {provider.creditDisclosure}
            </p>

            <div className="pa-account-actions">
              {provider.status === 'disconnected' || isHoldOrUnsupported ? (
                <button
                  type="button"
                  className="pa-account-btn"
                  data-primary="true"
                  data-testid={`pa-provider-connect-${provider.providerId}`}
                  disabled={isHoldOrUnsupported}
                  onClick={() => {
                    if (!isHoldOrUnsupported) onConnect(provider.providerId);
                  }}
                >
                  {isHoldOrUnsupported ? 'Unavailable (HOLD)' : 'Connect'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="pa-account-btn"
                    data-testid={`pa-provider-refresh-${provider.providerId}`}
                    disabled={!activeAccount}
                    onClick={() => {
                      if (activeAccount) onRefresh(provider.providerId, activeAccount.accountRefId);
                    }}
                  >
                    Refresh
                  </button>
                  <button
                    type="button"
                    className="pa-account-btn"
                    data-primary={provider.status === 'reauth-required' ? 'true' : 'false'}
                    data-testid={`pa-provider-reconnect-${provider.providerId}`}
                    disabled={!activeAccount}
                    onClick={() => {
                      if (activeAccount) onReconnect(provider.providerId, activeAccount.accountRefId);
                    }}
                  >
                    Reconnect
                  </button>
                  <button
                    type="button"
                    className="pa-account-btn"
                    data-testid={`pa-provider-disconnect-${provider.providerId}`}
                    disabled={!activeAccount}
                    onClick={() => {
                      if (activeAccount) onDisconnect(provider.providerId, activeAccount.accountRefId);
                    }}
                  >
                    Disconnect
                  </button>
                </>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
