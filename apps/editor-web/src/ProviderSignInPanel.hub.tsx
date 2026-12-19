import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CONNECTIONS_HUB_STORAGE_KEY,
  HUB_MODALITY_CAPABILITIES,
  categorizeConnections,
  createConnectionDescriptor,
  findRegistryProvider,
  findRegistryRegion,
  isRemovedJoyAccountProvider,
  loadConnectionsHubSnapshot,
  saveConnectionsHubSnapshot,
  type ConnectionCategory,
  type ConnectionsHubSnapshot,
  type ConnectionsHubStorage,
  type EffortTier,
  type HubConnectionDescriptor,
  type HubModalityCapability,
} from '@joy-media/provider-sdk';
import {
  AgentRunUsageLedger,
  TransferControlGuard,
  type RunUsageSummary,
  type TransferControlSummary,
  type VisibleTransferRecord,
} from './joy-agent/transfer-controls.js';
import type { AgentPolicyPreferences } from './agent-policy-settings.js';
import { ChevronDownIcon, PlugIcon } from './icons.js';
import { ProviderLogo } from './joy-agent/ui/ProviderLogo.js';
import type { AcpSelectionState } from './joy-agent/ui/AcpHarnessesAccordion.js';

export type ConnectionsHubCategoryFilter = 'all' | ConnectionCategory;

export interface ConnectionsHubPanelProps {
  readonly connections: readonly HubConnectionDescriptor[];
  readonly selectedConnectionId?: string | undefined;
  readonly activeAcpSelection?: AcpSelectionState | null | undefined;
  readonly activeAcpDisplayName?: string | undefined;
  readonly onDisconnectAcp?: (() => void) | undefined;
  readonly snapshotDiagnostic?: string | undefined;
  readonly onSelectConnection?: ((connectionId: string) => void) | undefined;
  readonly onSelectModel?: ((connectionId: string, modelId: string) => void) | undefined;
  readonly onSelectEffort?: ((connectionId: string, effort: EffortTier) => void) | undefined;
  readonly onLogout?: ((connectionId: string) => void) | undefined;
  readonly onDeleteCredentials?: ((connectionId: string) => void) | undefined;
  readonly transferSummary?: TransferControlSummary | undefined;
  readonly transferRecords?: readonly VisibleTransferRecord[] | undefined;
  readonly onToggleFullOriginal?: ((enabled: boolean) => void) | undefined;
  readonly onRevokeTransfers?: (() => void) | undefined;
  readonly usageSummary?: RunUsageSummary | undefined;
}

export interface DialogHubProfileLike {
  readonly id: string;
  readonly name?: string | undefined;
  readonly provider: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly cachedModels?: readonly string[] | undefined;
  readonly bound?: boolean | undefined;
  readonly state?: 'active' | 'disabled-legacy' | 'credential-unavailable' | undefined;
}

const DEFAULT_LOCAL_RUNTIME_CONNECTION: HubConnectionDescriptor = createConnectionDescriptor({
  id: 'local-runtime-default',
  category: 'local-endpoint',
  routeKind: 'local-loopback',
  providerId: 'openai-compatible',
  displayName: 'Local loopback model runtime',
  baseUrl: 'http://127.0.0.1:11434/v1',
  modelId: 'local-unconfigured',
  authState: 'unconfigured',
  advertisedCapabilities: ['text', 'speech'],
});

export const DEFAULT_CONNECTIONS_HUB_PANEL_PROPS: ConnectionsHubPanelProps = {
  connections: [DEFAULT_LOCAL_RUNTIME_CONNECTION],
};

function getSafeDialogStorage(): ConnectionsHubStorage | undefined {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage denial in locked-down sandboxes.
  }
  return undefined;
}

export function useDialogConnectionsHub<TProfile extends DialogHubProfileLike>(input: {
  readonly policy: AgentPolicyPreferences;
  readonly profiles: readonly TProfile[];
  readonly xaiSignIn?: { readonly profileId: string; readonly expiresAt: number } | undefined;
  readonly activeModelId?: string | undefined;
  readonly activeAcpSelection?: AcpSelectionState | null | undefined;
  readonly activeAcpDisplayName?: string | undefined;
  readonly onDisconnectAcp?: (() => void) | undefined;
  readonly onConnectProfile?: ((profile: TProfile) => Promise<void> | void) | undefined;
  readonly onModelSelected?: ((modelId: string) => void) | undefined;
  readonly onLogoutProfile?: ((connectionId: string) => Promise<void> | void) | undefined;
  readonly onDeleteProfile?: ((connectionId: string) => Promise<void> | void) | undefined;
}): ConnectionsHubPanelProps {
  const storage = useMemo(() => getSafeDialogStorage(), []);
  const [snapshot, setSnapshot] = useState<ConnectionsHubSnapshot>(() =>
    storage !== undefined ? loadConnectionsHubSnapshot(storage) : { version: 1, selections: {} },
  );

  const transferGuardRef = useRef<TransferControlGuard | undefined>(undefined);
  if (transferGuardRef.current === undefined) {
    transferGuardRef.current = new TransferControlGuard({
      runId: 'settings-session',
      projectId: 'editor-settings',
      allowRemoteTransfer: input.policy.privacyMode !== 'local-only',
      neverSendFramesToRemoteModel: input.policy.qualityCheck.neverSendFramesToRemoteModel,
    });
  }
  const [transferRev, setTransferRev] = useState(0);
  useEffect(() => {
    const prev = transferGuardRef.current;
    const next = new TransferControlGuard({
      runId: 'settings-session',
      projectId: 'editor-settings',
      allowRemoteTransfer: input.policy.privacyMode !== 'local-only',
      neverSendFramesToRemoteModel: input.policy.qualityCheck.neverSendFramesToRemoteModel,
      allowFullOriginalMedia: prev?.getSummary().allowFullOriginalMedia === true,
    });
    if (prev?.isRevoked()) next.revokeConsent();
    transferGuardRef.current = next;
    setTransferRev((v) => v + 1);
  }, [input.policy.privacyMode, input.policy.qualityCheck.neverSendFramesToRemoteModel]);

  const updateSnapshot = useCallback(
    (updater: (current: ConnectionsHubSnapshot) => ConnectionsHubSnapshot): void => {
      setSnapshot((current) => {
        const cleanCurrent: ConnectionsHubSnapshot = {
          version: 1,
          ...(current.selectedConnectionId === undefined
            ? {}
            : { selectedConnectionId: current.selectedConnectionId }),
          selections: current.selections,
        };
        const next = updater(cleanCurrent);
        if (storage !== undefined) {
          try {
            saveConnectionsHubSnapshot(storage, {
              version: 1,
              ...(next.selectedConnectionId === undefined
                ? {}
                : { selectedConnectionId: next.selectedConnectionId }),
              selections: next.selections,
            });
          } catch {
            // Do not crash UI if storage is read-only/full.
          }
        }
        return next;
      });
    },
    [storage],
  );

  const connections = useMemo(
    () =>
      buildDialogConnectionsHubConnections({
        profiles: input.profiles,
        snapshot,
        xaiSignIn: input.xaiSignIn,
      }),
    [input.profiles, input.xaiSignIn, snapshot],
  );

  const usageSummary = useMemo(() => {
    void transferRev;
    const ledger = new AgentRunUsageLedger(storage);
    const currentRunSummary = ledger.getRunSummary('settings-session');
    if (currentRunSummary.totalAttempts > 0) return currentRunSummary;
    // Check if storage has records for the latest active run; fall back cleanly to 0-cost settings summary.
    if (storage !== undefined) {
      try {
        const raw = storage.getItem('joy-media.agent-run-usage-ledger.v1');
        if (raw !== null) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const latest = parsed[parsed.length - 1] as { readonly runId?: unknown };
            if (typeof latest?.runId === 'string' && latest.runId.length > 0) {
              return ledger.getRunSummary(latest.runId);
            }
          }
        }
      } catch {
        // Malformed ledger fails closed cleanly to zero summary.
      }
    }
    return currentRunSummary;
  }, [storage, transferRev]);

  const transferSummary = useMemo(() => {
    void transferRev;
    return transferGuardRef.current?.getSummary();
  }, [transferRev]);

  const transferRecords = useMemo(() => {
    void transferRev;
    return transferGuardRef.current?.getTransferRecords() ?? [];
  }, [transferRev]);

  const onSelectConnection = useCallback(
    (connectionId: string): void => {
      updateSnapshot((cur) => ({ ...cur, selectedConnectionId: connectionId }));
      const matching = input.profiles.find((p) => p.id === connectionId);
      if (matching !== undefined) {
        void input.onConnectProfile?.(matching);
      }
    },
    [input, updateSnapshot],
  );

  const onSelectModel = useCallback(
    (connectionId: string, modelId: string): void => {
      updateSnapshot((cur) => {
        const prev = cur.selections[connectionId];
        return {
          ...cur,
          selections: {
            ...cur.selections,
            [connectionId]: {
              connectionId,
              modelId,
              effort: prev?.effort ?? 'auto',
              ...(prev?.authState === undefined ? {} : { authState: prev.authState }),
              ...(prev?.failureReason === undefined ? {} : { failureReason: prev.failureReason }),
            },
          },
        };
      });
      if (snapshot.selectedConnectionId === connectionId) {
        input.onModelSelected?.(modelId);
      }
    },
    [input, snapshot.selectedConnectionId, updateSnapshot],
  );

  const onSelectEffort = useCallback(
    (connectionId: string, effort: EffortTier): void => {
      const fallbackModel =
        connections.find((c) => c.id === connectionId)?.modelId ?? input.activeModelId ?? 'auto';
      updateSnapshot((cur) => {
        const prev = cur.selections[connectionId];
        return {
          ...cur,
          selections: {
            ...cur.selections,
            [connectionId]: {
              connectionId,
              modelId: prev?.modelId ?? fallbackModel,
              effort,
              ...(prev?.authState === undefined ? {} : { authState: prev.authState }),
              ...(prev?.failureReason === undefined ? {} : { failureReason: prev.failureReason }),
            },
          },
        };
      });
    },
    [connections, input.activeModelId, updateSnapshot],
  );

  const onLogout = useCallback(
    (connectionId: string): void => {
      updateSnapshot((cur) => {
        const prev = cur.selections[connectionId];
        const { selectedConnectionId: existingSelected, ...rest } = cur;
        return {
          ...rest,
          ...(existingSelected === undefined || existingSelected === connectionId
            ? {}
            : { selectedConnectionId: existingSelected }),
          selections: {
            ...cur.selections,
            [connectionId]: {
              connectionId,
              modelId: prev?.modelId ?? 'disconnected',
              effort: prev?.effort ?? 'auto',
              authState: 'logged-out',
              failureReason: {
                code: 'SESSION_LOGGED_OUT',
                message: 'Session was logged out and revoked.',
                retryable: false,
              },
            },
          },
        };
      });
      void input.onLogoutProfile?.(connectionId);
    },
    [input, updateSnapshot],
  );

  const onDeleteCredentials = useCallback(
    (connectionId: string): void => {
      updateSnapshot((cur) => {
        const nextSelections = { ...cur.selections };
        delete nextSelections[connectionId];
        const { selectedConnectionId: existingSelected, ...rest } = cur;
        return {
          ...rest,
          ...(existingSelected === undefined || existingSelected === connectionId
            ? {}
            : { selectedConnectionId: existingSelected }),
          selections: nextSelections,
        };
      });
      void input.onDeleteProfile?.(connectionId);
    },
    [input, updateSnapshot],
  );

  const onToggleFullOriginal = useCallback((enabled: boolean): void => {
    const guard = transferGuardRef.current;
    if (guard === undefined) return;
    try {
      guard.setFullOriginalOptIn({
        enabled,
        grantedByUser: true,
        runId: guard.runId,
      });
      setTransferRev((v) => v + 1);
    } catch {
      // Ignore toggle attempt if consent was already revoked.
    }
  }, []);

  const onRevokeTransfers = useCallback((): void => {
    transferGuardRef.current?.revokeConsent('User revoked transfer consent in settings.');
    setTransferRev((v) => v + 1);
  }, []);

  return useMemo(
    () => ({
      connections,
      selectedConnectionId:
        input.activeAcpSelection !== null && input.activeAcpSelection !== undefined
          ? undefined
          : snapshot.selectedConnectionId,
      ...(input.activeAcpSelection !== undefined
        ? { activeAcpSelection: input.activeAcpSelection }
        : {}),
      ...(input.activeAcpDisplayName !== undefined
        ? { activeAcpDisplayName: input.activeAcpDisplayName }
        : {}),
      ...(input.onDisconnectAcp !== undefined ? { onDisconnectAcp: input.onDisconnectAcp } : {}),
      ...(snapshot.corrupted && snapshot.diagnostic !== undefined
        ? { snapshotDiagnostic: snapshot.diagnostic }
        : {}),
      onSelectConnection,
      onSelectModel,
      onSelectEffort,
      onLogout,
      onDeleteCredentials,
      transferSummary,
      transferRecords,
      onToggleFullOriginal,
      onRevokeTransfers,
      usageSummary,
    }),
    [
      connections,
      input.activeAcpDisplayName,
      input.activeAcpSelection,
      input.onDisconnectAcp,
      onDeleteCredentials,
      onLogout,
      onRevokeTransfers,
      onSelectConnection,
      onSelectEffort,
      onSelectModel,
      onToggleFullOriginal,
      snapshot.corrupted,
      snapshot.diagnostic,
      snapshot.selectedConnectionId,
      transferRecords,
      transferSummary,
      usageSummary,
    ],
  );
}

export { CONNECTIONS_HUB_STORAGE_KEY };

function isLoopbackUrlString(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function buildDialogConnectionsHubConnections(input: {
  readonly profiles: readonly DialogHubProfileLike[];
  readonly snapshot: ConnectionsHubSnapshot;
  readonly xaiSignIn?: { readonly profileId: string; readonly expiresAt: number } | undefined;
}): readonly HubConnectionDescriptor[] {
  const descriptors: HubConnectionDescriptor[] = [];

  for (const profile of input.profiles) {
    if (isRemovedJoyAccountProvider(profile.provider)) continue;
    if (profile.state === 'disabled-legacy') continue;

    const saved = input.snapshot.selections[profile.id];
    const registryProvider = findRegistryProvider(profile.provider);
    const region = findRegistryRegion(profile.provider, profile.baseUrl);
    const isOAuth =
      registryProvider?.signInOnly === true ||
      region?.route === 'oauth' ||
      (profile.provider === 'xai' && input.xaiSignIn?.profileId === profile.id);
    const isLocal = isLoopbackUrlString(profile.baseUrl);
    const category: ConnectionCategory = isLocal
      ? 'local-endpoint'
      : isOAuth
        ? 'subscription-oauth'
        : 'api-key';
    const routeKind = isLocal ? 'local-loopback' : isOAuth ? 'oauth' : 'api-key';

    let authState: HubConnectionDescriptor['authState'] = saved?.authState ?? 'connected';
    let failureReason = saved?.failureReason;
    if (profile.state === 'credential-unavailable' || (!isLocal && profile.bound === false)) {
      authState = 'unconfigured';
      failureReason = {
        code: 'NOT_CONFIGURED',
        message: 'Stored credential requires re-entry.',
        retryable: false,
      };
    } else if (
      profile.provider === 'xai' &&
      input.xaiSignIn?.profileId === profile.id &&
      input.xaiSignIn.expiresAt <= Date.now()
    ) {
      authState = 'expired';
      failureReason = {
        code: 'TOKEN_EXPIRED',
        message: 'xAI OAuth token expired; sign in again.',
        retryable: true,
      };
    }

    try {
      descriptors.push(
        createConnectionDescriptor({
          id: profile.id,
          category,
          routeKind,
          providerId: isLocal ? 'openai-compatible' : profile.provider,
          displayName: profile.name?.trim() || registryProvider?.label || profile.provider,
          baseUrl: profile.baseUrl,
          modelId: saved?.modelId ?? profile.modelId,
          ...(profile.cachedModels !== undefined ? { availableModels: profile.cachedModels } : {}),
          effort: saved?.effort ?? 'auto',
          authState,
          acknowledgedPublicEndpoint: true,
          ...(failureReason === undefined ? {} : { failureReason }),
        }),
      );
    } catch {
      // Malformed profile URLs never crash the settings dialog.
    }
  }

  if (!descriptors.some((item) => item.category === 'local-endpoint')) {
    const savedLocal = input.snapshot.selections[DEFAULT_LOCAL_RUNTIME_CONNECTION.id];
    descriptors.push(
      savedLocal === undefined
        ? DEFAULT_LOCAL_RUNTIME_CONNECTION
        : createConnectionDescriptor({
            id: DEFAULT_LOCAL_RUNTIME_CONNECTION.id,
            category: 'local-endpoint',
            routeKind: 'local-loopback',
            providerId: 'openai-compatible',
            displayName: DEFAULT_LOCAL_RUNTIME_CONNECTION.displayName,
            baseUrl: DEFAULT_LOCAL_RUNTIME_CONNECTION.baseUrl,
            modelId: savedLocal.modelId,
            effort: savedLocal.effort,
            authState: savedLocal.authState ?? 'unconfigured',
            advertisedCapabilities: ['text', 'speech'],
          }),
    );
  }

  return descriptors;
}

const MODALITY_LABELS: Readonly<Record<HubModalityCapability, string>> = {
  text: 'Text',
  speech: 'Speech',
  music_sfx: 'Music/SFX',
  image: 'Image',
  video: 'Video',
  search: 'Search',
};

const EFFORT_OPTIONS: readonly { readonly value: EffortTier; readonly label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

const AUTH_STATUS_LABELS: Readonly<Record<HubConnectionDescriptor['authState'], string>> = {
  connected: 'Connected',
  unconfigured: 'Not configured',
  expired: 'Token expired',
  'invalid-key': 'Invalid key',
  'credit-exhausted': 'Credit exhausted',
  'quota-exhausted': 'Quota exhausted',
  cancelled: 'Cancelled',
  'logged-out': 'Logged out',
  deleted: 'Credentials deleted',
  unavailable: 'Unavailable',
};

const CATEGORY_FILTER_OPTIONS: readonly {
  readonly id: ConnectionsHubCategoryFilter;
  readonly label: string;
}[] = [
  { id: 'all', label: 'All connections' },
  { id: 'api-key', label: 'API keys (BYOK)' },
  { id: 'subscription-oauth', label: 'Subscriptions / CLI' },
  { id: 'local-endpoint', label: 'Local endpoints' },
];

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function ConnectionsHubView({
  connections,
  selectedConnectionId,
  activeAcpSelection,
  activeAcpDisplayName,
  onDisconnectAcp,
  snapshotDiagnostic,
  onSelectConnection,
  onSelectModel,
  onSelectEffort,
  onLogout,
  onDeleteCredentials,
  transferSummary,
  transferRecords = [],
  onToggleFullOriginal,
  onRevokeTransfers,
  usageSummary,
}: ConnectionsHubPanelProps) {
  const [categoryFilter, setCategoryFilter] = useState<ConnectionsHubCategoryFilter>('all');
  const [hubOpen, setHubOpen] = useState(false);
  // JOY-owned Community / account logins (EXT-02) remain permanently excluded.
  const permittedConnections = connections.filter(
    (connection) => !isRemovedJoyAccountProvider(connection.providerId),
  );
  const categories = categorizeConnections(permittedConnections);
  const hasActiveAcp = activeAcpSelection !== null && activeAcpSelection !== undefined;
  const totalEndpointCount = permittedConnections.length + (hasActiveAcp ? 1 : 0);

  return (
    <div
      className={`joy-accordion-item joy-connections-hub-accordion ${hubOpen ? 'is-open' : ''}`}
      dir="ltr"
      aria-label="Connections Hub"
    >
      <button
        type="button"
        className="button-secondary joy-accordion-trigger"
        onClick={() => setHubOpen((open) => !open)}
        aria-expanded={hubOpen}
      >
        <div className="joy-accordion-trigger-title">
          <span className="joy-accordion-icon">
            <PlugIcon />
          </span>
          <span>Connections Hub</span>
        </div>
        <div className="joy-accordion-trigger-meta">
          <span className={`joy-accordion-tag ${hasActiveAcp ? 'is-success' : ''}`}>
            {totalEndpointCount} {totalEndpointCount === 1 ? 'endpoint' : 'endpoints'}
          </span>
          <span className="joy-accordion-chevron">
            <ChevronDownIcon />
          </span>
        </div>
      </button>

      {hubOpen && (
        <div className="joy-accordion-content joy-connections-hub" dir="ltr">
          <div className="joy-connections-hub-header">
            <p className="joy-settings-hint-muted">
              Manage API keys (BYOK), OAuth/CLI sessions, local endpoints, transfer controls, and
              per-run usage.
            </p>
            {snapshotDiagnostic !== undefined && (
              <p role="alert" className="joy-settings-notice is-error">
                {snapshotDiagnostic}
              </p>
            )}
            <div
              className="joy-connections-category-filters"
              role="group"
              aria-label="Filter connection categories"
            >
              {CATEGORY_FILTER_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={
                    categoryFilter === option.id
                      ? 'button-primary button-sm'
                      : 'button-secondary button-sm'
                  }
                  aria-pressed={categoryFilter === option.id}
                  onClick={() => setCategoryFilter(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          {(categoryFilter === 'all' || categoryFilter === 'api-key') && (
            <ConnectionCategorySection
              title="API keys (BYOK)"
              ariaLabel="API-key connections (BYOK)"
              emptyMessage="No API-key connections configured."
              items={categories.apiKey}
              selectedConnectionId={selectedConnectionId}
              onSelectConnection={onSelectConnection}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
              onLogout={onLogout}
              onDeleteCredentials={onDeleteCredentials}
            />
          )}

          {(categoryFilter === 'all' || categoryFilter === 'subscription-oauth') && (
            <ConnectionCategorySection
              title="Subscription / OAuth & CLI sessions"
              ariaLabel="Subscription, OAuth, and CLI connections"
              emptyMessage="No third-party OAuth or signed-in CLI sessions connected."
              items={categories.subscriptionOAuth}
              selectedConnectionId={selectedConnectionId}
              activeAcpSelection={activeAcpSelection}
              activeAcpDisplayName={activeAcpDisplayName}
              onDisconnectAcp={onDisconnectAcp}
              onSelectConnection={onSelectConnection}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
              onLogout={onLogout}
              onDeleteCredentials={onDeleteCredentials}
            />
          )}

          {(categoryFilter === 'all' || categoryFilter === 'local-endpoint') && (
            <ConnectionCategorySection
              title="Local model endpoints"
              ariaLabel="Local model endpoints"
              emptyMessage="No local loopback or worker endpoints configured."
              items={categories.localEndpoint}
              selectedConnectionId={selectedConnectionId}
              onSelectConnection={onSelectConnection}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
              onLogout={onLogout}
              onDeleteCredentials={onDeleteCredentials}
            />
          )}

          {transferSummary !== undefined && (
            <section
              className="joy-provider-route joy-transfer-controls-panel"
              aria-label="Transfer controls and privacy"
            >
              <h4 className="joy-provider-route-title">Transfer controls and privacy</h4>
              <p className="joy-provider-capability-note">
                {transferSummary.allowFullOriginalMedia
                  ? 'Full original media opt-in is enabled for this run.'
                  : 'Excerpt-only by default: only bounded excerpts leave the project unless full originals are explicitly enabled.'}
              </p>
              <p className="joy-settings-hint-muted">
                Remote egress: {formatBytesShort(transferSummary.totalRemoteBytesSent)} · Hosts:{' '}
                {transferSummary.hostsContacted.length > 0
                  ? transferSummary.hostsContacted.join(', ')
                  : 'None (local only)'}{' '}
                · 3D reconstruction remote egress:{' '}
                {formatBytesShort(transferSummary.reconstructionRemoteBytesSent)}
              </p>

              <div className="joy-transfer-controls-actions">
                {onToggleFullOriginal !== undefined && (
                  <label className="joy-settings-cap-item">
                    <input
                      type="checkbox"
                      checked={transferSummary.allowFullOriginalMedia}
                      disabled={transferSummary.revoked}
                      onChange={(event) => onToggleFullOriginal(event.currentTarget.checked)}
                    />
                    <span>Allow full original media for this run (opt-in)</span>
                  </label>
                )}
                {onRevokeTransfers !== undefined && (
                  <button
                    type="button"
                    className="button-danger button-sm"
                    disabled={transferSummary.revoked}
                    onClick={onRevokeTransfers}
                  >
                    {transferSummary.revoked
                      ? 'Transfer consent revoked'
                      : 'Revoke transfer consent'}
                  </button>
                )}
              </div>

              {transferRecords.length > 0 && (
                <ul className="joy-transfer-log" aria-label="Visible transfer records">
                  {transferRecords.map((record) => (
                    <li key={record.recordId}>
                      <span>{record.host}</span> · <span>{record.modality}</span> ·{' '}
                      <span>{record.payloadKind}</span> ·{' '}
                      <span>{formatBytesShort(record.bytesSent)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {usageSummary !== undefined && (
            <section
              className="joy-provider-route joy-usage-ledger-panel"
              aria-label="Per-run usage and cost ledger"
            >
              <h4 className="joy-provider-route-title">Run usage and cost summary</h4>
              <p className="joy-settings-hint-muted">
                Run {usageSummary.runId}: {usageSummary.billableJobs} billable job
                {usageSummary.billableJobs === 1 ? '' : 's'} · {usageSummary.disabledOrLocalJobs}{' '}
                local or disabled · {usageSummary.retryAttempts} retr
                {usageSummary.retryAttempts === 1 ? 'y' : 'ies'} · {usageSummary.unknownJobs}{' '}
                unknown billing · Estimated cost:{' '}
                {usageSummary.estimatedCostUsd === null
                  ? 'unknown'
                  : `$${usageSummary.estimatedCostUsd.toFixed(2)}`}
              </p>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function ConnectionCategorySection({
  title,
  ariaLabel,
  emptyMessage,
  items,
  selectedConnectionId,
  activeAcpSelection,
  activeAcpDisplayName,
  onDisconnectAcp,
  onSelectConnection,
  onSelectModel,
  onSelectEffort,
  onLogout,
  onDeleteCredentials,
}: {
  readonly title: string;
  readonly ariaLabel: string;
  readonly emptyMessage: string;
  readonly items: readonly HubConnectionDescriptor[];
  readonly selectedConnectionId?: string | undefined;
  readonly activeAcpSelection?: AcpSelectionState | null | undefined;
  readonly activeAcpDisplayName?: string | undefined;
  readonly onDisconnectAcp?: (() => void) | undefined;
  readonly onSelectConnection?: ((connectionId: string) => void) | undefined;
  readonly onSelectModel?: ((connectionId: string, modelId: string) => void) | undefined;
  readonly onSelectEffort?: ((connectionId: string, effort: EffortTier) => void) | undefined;
  readonly onLogout?: ((connectionId: string) => void) | undefined;
  readonly onDeleteCredentials?: ((connectionId: string) => void) | undefined;
}) {
  const hasActiveAcp = activeAcpSelection !== null && activeAcpSelection !== undefined;
  return (
    <section className="joy-provider-route joy-connections-category" aria-label={ariaLabel}>
      <h4 className="joy-provider-route-title">{title}</h4>
      {items.length === 0 && !hasActiveAcp ? (
        <p className="joy-settings-hint-muted">{emptyMessage}</p>
      ) : (
        <div className="joy-connections-list">
          {hasActiveAcp && (
            <article
              key={`acp-${activeAcpSelection.agentId}`}
              className="joy-hub-connection-card is-active"
              data-connection-id={`acp:${activeAcpSelection.agentId}`}
              data-connection-category="subscription-oauth"
              data-auth-state="connected"
            >
              <div className="joy-settings-provider-meta">
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                  <ProviderLogo providerId={activeAcpSelection.agentId} size={16} />
                  <span>
                    {activeAcpDisplayName ??
                      activeAcpSelection.agentName ??
                      activeAcpSelection.agentId}
                  </span>
                </strong>
                <span className="joy-settings-hint-muted">
                  CLI session · Connected · Local coding harness (ACP)
                </span>
                <span className="joy-settings-hint-muted">
                  Model:{' '}
                  {activeAcpSelection.modelName ??
                    activeAcpSelection.modelOptionId ??
                    'CLI default'}{' '}
                  · Write safety:{' '}
                  {activeAcpSelection.writeApprovalPolicy === 'auto-apply-reversible'
                    ? 'Auto-apply reversible edits'
                    : 'Staged approval'}
                </span>
                <span className="joy-settings-hint-muted">
                  Boundary: Credentials remain inside the external CLI; JOY Media never reads or
                  stores CLI tokens.
                </span>
              </div>
              <div className="joy-settings-provider-actions">
                <span className="joy-accordion-tag is-success">Active</span>
                {onDisconnectAcp !== undefined && (
                  <button
                    type="button"
                    className="button-secondary button-sm"
                    onClick={onDisconnectAcp}
                  >
                    Disconnect
                  </button>
                )}
              </div>
            </article>
          )}
          {items.map((connection) => {
            const isSelected = connection.id === selectedConnectionId;
            return (
              <article
                key={connection.id}
                className={`joy-hub-connection-card ${isSelected ? 'is-active' : ''}`}
                data-connection-id={connection.id}
                data-connection-category={connection.category}
                data-auth-state={connection.authState}
              >
                <div className="joy-settings-provider-meta">
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                    <ProviderLogo
                      providerId={connection.providerId}
                      modelId={connection.modelId}
                      size={16}
                    />
                    <span>{connection.displayName}</span>
                  </strong>
                  <span className="joy-settings-hint-muted">
                    {connection.routeKind} · {AUTH_STATUS_LABELS[connection.authState]} ·{' '}
                    {connection.entitlement.planLabel}
                  </span>
                  {connection.entitlement.separateBillingNotice !== undefined && (
                    <span className="joy-provider-capability-note">
                      {connection.entitlement.separateBillingNotice}
                    </span>
                  )}
                  <span className="joy-settings-hint-muted">
                    Boundary: {connection.credentialBoundary}
                  </span>
                  <span className="joy-settings-hint-muted">
                    Data transfer: {connection.dataEgressDisclosure.summary}
                  </span>
                  <span className="joy-provider-risk-notice">
                    Terms ({connection.termsEvidence.sourceDate}):{' '}
                    {connection.termsEvidence.riskNotice}
                  </span>
                  {connection.failureReason !== undefined && (
                    <p role="alert" className="joy-settings-notice is-error">
                      {connection.failureReason.code}: {connection.failureReason.message}
                    </p>
                  )}

                  <div className="joy-settings-form-grid">
                    <div className="joy-settings-field">
                      <label>
                        <span>Model</span>
                        {connection.availableModels.length > 0 ? (
                          <select
                            aria-label={`${connection.displayName} model`}
                            value={connection.modelId}
                            onChange={(event) =>
                              onSelectModel?.(connection.id, event.currentTarget.value)
                            }
                          >
                            {connection.availableModels.map((model) => (
                              <option key={model} value={model}>
                                {model}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            aria-label={`${connection.displayName} model`}
                            type="text"
                            value={connection.modelId}
                            onChange={(event) =>
                              onSelectModel?.(connection.id, event.currentTarget.value)
                            }
                          />
                        )}
                      </label>
                    </div>

                    <div className="joy-settings-field">
                      <label>
                        <span>Effort</span>
                        <select
                          aria-label={`${connection.displayName} effort level`}
                          value={connection.effort}
                          onChange={(event) =>
                            onSelectEffort?.(connection.id, event.currentTarget.value as EffortTier)
                          }
                        >
                          {EFFORT_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  </div>

                  <div
                    className="joy-modality-badges"
                    aria-label={`${connection.displayName} modalities`}
                  >
                    {HUB_MODALITY_CAPABILITIES.map((capability) => {
                      const entry = connection.capabilities[capability];
                      return (
                        <span
                          key={capability}
                          className={`joy-accordion-tag ${entry.supported ? 'is-success' : ''}`}
                          data-modality={capability}
                          data-supported={String(entry.supported)}
                          title={
                            entry.supported
                              ? `${MODALITY_LABELS[capability]} supported`
                              : entry.reason
                          }
                        >
                          {MODALITY_LABELS[capability]}:{' '}
                          {entry.supported ? 'Supported' : `Unavailable (${entry.reason})`}
                        </span>
                      );
                    })}
                  </div>
                </div>

                <div className="joy-settings-provider-actions">
                  {onSelectConnection !== undefined && (
                    <button
                      type="button"
                      className={
                        isSelected ? 'button-primary button-sm' : 'button-secondary button-sm'
                      }
                      disabled={connection.authState !== 'connected'}
                      onClick={() => onSelectConnection(connection.id)}
                    >
                      {isSelected ? 'Active' : 'Use'}
                    </button>
                  )}
                  {connection.category === 'subscription-oauth' && onLogout !== undefined && (
                    <button
                      type="button"
                      className="button-secondary button-sm"
                      onClick={() => onLogout(connection.id)}
                    >
                      Log out
                    </button>
                  )}
                  {connection.category !== 'local-endpoint' &&
                    onDeleteCredentials !== undefined && (
                      <button
                        type="button"
                        className="button-danger button-sm"
                        onClick={() => onDeleteCredentials(connection.id)}
                      >
                        Delete credentials
                      </button>
                    )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
