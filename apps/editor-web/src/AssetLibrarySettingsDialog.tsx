import { useEffect, useRef, useState } from 'react';
// Shared dialog chrome must be available before Joy Code settings is loaded.
import './JoyAgentSettingsDialog.css';
import { useModalKeys } from './AppDialogs.js';
import { CheckIcon, CloseIcon, InfoIcon, RefreshIcon, WarningIcon } from './icons.js';
import {
  isDesktopHost,
  hasDesktopStockBridge,
  getDesktopAssetLibrarySettings,
  addDesktopAssetLibraryDirectory,
  removeDesktopAssetLibraryDirectory,
  setDesktopAssetLibraryDirectory,
  selectDesktopAssetLibraryDirectory,
  resetDesktopAssetLibraryDirectory,
  openDesktopAssetLibraryDirectory,
  listDesktopStockProviders,
  setDesktopStockProviderKey,
  removeDesktopStockProviderKey,
  testDesktopStockProviderKey,
  DESKTOP_STOCK_PROVIDERS,
  type DesktopAssetLibrarySettings,
  type DesktopStockProviderStatus,
  type StockProviderId,
} from './desktop-client.js';
import {
  INTERMITTENT_DRIVE_WARNING,
  isIntermittentAssetLibraryDrive,
} from './asset-library-drive.js';

export interface AssetLibrarySettingsDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onDirectoryChanged?: () => void;
  readonly focusSection?: 'folders' | 'stock';
  readonly onStockKeysChanged?: () => void;
}

function defaultStockProviderStatuses(): readonly DesktopStockProviderStatus[] {
  return DESKTOP_STOCK_PROVIDERS.map((entry) => ({
    id: entry.id,
    label: entry.label,
    supports: entry.supports,
    configured: false,
    source: 'none',
    docsUrl: '',
  }));
}

function formatSupportsBadge(supports: readonly ('image' | 'video')[]): string {
  const hasImage = supports.includes('image');
  const hasVideo = supports.includes('video');
  if (hasImage && hasVideo) return 'Images · Video';
  if (hasImage) return 'Images';
  return 'Video';
}

export function AssetLibrarySettingsDialog({
  open,
  onClose,
  onDirectoryChanged,
  focusSection = 'folders',
  onStockKeysChanged,
}: AssetLibrarySettingsDialogProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useModalKeys({ active: open, dialogRef, initialFocusRef: closeRef, onCancel: onClose });
  const [settings, setSettings] = useState<DesktopAssetLibrarySettings | undefined>(undefined);
  const [customPath, setCustomPath] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<
    { kind: 'info' | 'success' | 'error'; message: string } | undefined
  >(undefined);
  const [stockProviders, setStockProviders] = useState<readonly DesktopStockProviderStatus[]>(() =>
    defaultStockProviderStatuses(),
  );
  const [stockDraftKeys, setStockDraftKeys] = useState<Partial<Record<StockProviderId, string>>>(
    {},
  );
  const [stockBusy, setStockBusy] = useState<Partial<Record<StockProviderId, boolean>>>({});
  const [stockStatusMessages, setStockStatusMessages] = useState<
    Partial<
      Record<StockProviderId, { readonly kind: 'ok' | 'error' | 'info'; readonly text: string }>
    >
  >({});
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
  const stockSectionRef = useRef<HTMLElement>(null);
  const restorePickerFocus = useRef(false);

  const loadSettings = async () => {
    if (!isDesktopHost()) return;
    setLoading(true);
    try {
      const data = await getDesktopAssetLibrarySettings();
      setSettings(data);
      setCustomPath(data.directory);
    } catch (err: unknown) {
      setNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to load asset library settings',
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setNotice(undefined);
      void loadSettings();
    }
  }, [open]);

  useEffect(() => {
    if (!open || !isDesktopHost() || !hasDesktopStockBridge()) return;
    let cancelled = false;
    setStockDraftKeys({});
    setStockStatusMessages({});
    void listDesktopStockProviders()
      .then((list) => {
        if (!cancelled && Array.isArray(list) && list.length > 0) setStockProviders(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open || focusSection !== 'stock') return;
    stockSectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [open, focusSection]);

  const upsertProviderStatus = (updated: DesktopStockProviderStatus) => {
    setStockProviders((current) =>
      current.map((entry) => (entry.id === updated.id ? updated : entry)),
    );
  };

  const handleSaveStockKey = async (provider: StockProviderId) => {
    const rawKey = (stockDraftKeys[provider] ?? '').trim();
    if (!rawKey) return;
    setStockBusy((current) => ({ ...current, [provider]: true }));
    setStockStatusMessages((current) => ({
      ...current,
      [provider]: { kind: 'info', text: 'Saving key…' },
    }));
    try {
      const updated = await setDesktopStockProviderKey(provider, rawKey);
      upsertProviderStatus(updated);
      setStockDraftKeys((current) => ({ ...current, [provider]: '' }));
      setStockStatusMessages((current) => ({
        ...current,
        [provider]: { kind: 'ok', text: `${updated.label} API key saved.` },
      }));
      onStockKeysChanged?.();
    } catch (err: unknown) {
      setStockStatusMessages((current) => ({
        ...current,
        [provider]: {
          kind: 'error',
          text: err instanceof Error ? err.message : 'Failed to save API key.',
        },
      }));
    } finally {
      setStockBusy((current) => ({ ...current, [provider]: false }));
    }
  };

  const handleTestStockKey = async (provider: StockProviderId) => {
    const rawKey = (stockDraftKeys[provider] ?? '').trim();
    setStockBusy((current) => ({ ...current, [provider]: true }));
    setStockStatusMessages((current) => ({
      ...current,
      [provider]: { kind: 'info', text: 'Testing connection…' },
    }));
    try {
      const res = await testDesktopStockProviderKey(provider, rawKey || undefined);
      setStockStatusMessages((current) => ({
        ...current,
        [provider]: { kind: res.ok ? 'ok' : 'error', text: res.message },
      }));
    } catch (err: unknown) {
      setStockStatusMessages((current) => ({
        ...current,
        [provider]: {
          kind: 'error',
          text: err instanceof Error ? err.message : 'Connection test failed.',
        },
      }));
    } finally {
      setStockBusy((current) => ({ ...current, [provider]: false }));
    }
  };

  const handleClearStockKey = async (provider: StockProviderId) => {
    setStockBusy((current) => ({ ...current, [provider]: true }));
    setStockStatusMessages((current) => ({
      ...current,
      [provider]: { kind: 'info', text: 'Removing stored key…' },
    }));
    try {
      const updated = await removeDesktopStockProviderKey(provider);
      upsertProviderStatus(updated);
      setStockDraftKeys((current) => ({ ...current, [provider]: '' }));
      setStockStatusMessages((current) => ({
        ...current,
        [provider]: {
          kind: 'info',
          text:
            updated.source === 'env'
              ? 'Stored key cleared; still using environment key.'
              : 'Stored key removed.',
        },
      }));
      onStockKeysChanged?.();
    } catch (err: unknown) {
      setStockStatusMessages((current) => ({
        ...current,
        [provider]: {
          kind: 'error',
          text: err instanceof Error ? err.message : 'Failed to clear API key.',
        },
      }));
    } finally {
      setStockBusy((current) => ({ ...current, [provider]: false }));
    }
  };

  useEffect(() => {
    if (saving || !restorePickerFocus.current) return;
    restorePickerFocus.current = false;
    pickerButtonRef.current?.focus();
  }, [saving]);

  if (!open) return null;

  const handleSelectFolder = async () => {
    restorePickerFocus.current = true;
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await selectDesktopAssetLibraryDirectory();
      if (updated) {
        setSettings(updated);
        setCustomPath(updated.directory);
        setNotice({
          kind: 'success',
          message: `Asset library folder updated to: ${updated.directory}`,
        });
        onDirectoryChanged?.();
      }
    } catch (err: unknown) {
      setNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to select directory',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleApplyCustomPath = async () => {
    if (!customPath.trim()) return;
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await setDesktopAssetLibraryDirectory(customPath.trim());
      setSettings(updated);
      setCustomPath(updated.directory);
      setNotice({
        kind: 'success',
        message: `Asset library folder updated to: ${updated.directory}`,
      });
      onDirectoryChanged?.();
    } catch (err: unknown) {
      setNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to set directory',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleAddLibrary = async () => {
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await addDesktopAssetLibraryDirectory();
      if (updated !== null) {
        setSettings(updated);
        onDirectoryChanged?.();
      }
    } catch (err: unknown) {
      setNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Could not add library folder.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveLibrary = async (directory: string) => {
    setSaving(true);
    setNotice(undefined);
    try {
      setSettings(await removeDesktopAssetLibraryDirectory(directory));
      onDirectoryChanged?.();
    } catch (err: unknown) {
      setNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Could not remove library folder.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefault = async () => {
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await resetDesktopAssetLibraryDirectory();
      setSettings(updated);
      setCustomPath(updated.directory);
      setNotice({
        kind: 'success',
        message: 'Reset asset library folder to default location.',
      });
      onDirectoryChanged?.();
    } catch (err: unknown) {
      setNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to reset directory',
      });
    } finally {
      setSaving(false);
    }
  };

  // The desktop opens the folder the library is configured to use; the
  // renderer never names a path here.
  const handleOpenFolder = async () => {
    setNotice(undefined);
    try {
      await openDesktopAssetLibraryDirectory();
    } catch (err: unknown) {
      setNotice({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to open the asset library folder',
      });
    }
  };

  return (
    <div className="agent-settings-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        ref={dialogRef}
        className="agent-settings-dialog joy-agent-settings-dialog asset-library-storage-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="asset-library-settings-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="agent-settings-header">
          <div>
            <span className="agent-settings-kicker">Application Settings</span>
            <h2 id="asset-library-settings-title">Asset Library Storage</h2>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="agent-settings-close"
            onClick={onClose}
            aria-label="Close dialog"
            title="Close dialog"
          >
            <CloseIcon />
          </button>
        </header>

        <div className="agent-settings-body">
          <p className="agent-settings-hint asset-library-storage-hint">
            Choose the folder where JOY Media keeps your imported media.
          </p>

          {!isDesktopHost() ? (
            <div className="agent-settings-notice is-info">
              <span>
                Local asset storage configuration is available when running inside the JOY Media
                Desktop application.
              </span>
            </div>
          ) : (
            <>
              <section className="agent-settings-section">
                <div className="agent-settings-section-heading">
                  <div>
                    <span className="agent-settings-kicker">Storage Location</span>
                    <h3>Local Assets Folder</h3>
                  </div>
                  {settings?.isDefault && (
                    <span className="agent-settings-session-chip">Default Path</span>
                  )}
                </div>

                <div className="asset-library-storage-path-row">
                  <input
                    type="text"
                    value={customPath}
                    onChange={(e) => setCustomPath(e.target.value)}
                    placeholder="/path/to/asset/library"
                    className="asset-library-storage-path-input"
                  />
                  <button
                    type="button"
                    className="button-secondary asset-library-storage-open-btn"
                    onClick={() => void handleOpenFolder()}
                    disabled={saving || loading || !settings?.exists}
                    title="Open the asset library folder"
                  >
                    Open folder
                  </button>
                  <button
                    type="button"
                    className="button-primary asset-library-storage-picker-btn"
                    ref={pickerButtonRef}
                    onClick={() => void handleSelectFolder()}
                    disabled={saving || loading}
                  >
                    Change Folder…
                  </button>
                </div>

                <section aria-label="Additional library folders">
                  <h3>Additional library folders</h3>
                  <p>
                    Search these folders alongside the primary library. Removing a folder does not
                    delete its files.
                  </p>
                  <ul>
                    {(settings?.additionalDirectories ?? []).map((directory) => (
                      <li key={directory}>
                        <span>{directory}</span>{' '}
                        <button
                          type="button"
                          aria-label={`Remove library folder ${directory}`}
                          disabled={saving || loading}
                          onClick={() => void handleRemoveLibrary(directory)}
                        >
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    disabled={saving || loading}
                    onClick={() => void handleAddLibrary()}
                  >
                    Add library folder…
                  </button>
                </section>

                <div className="asset-library-storage-actions">
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => void handleApplyCustomPath()}
                    disabled={saving || loading || customPath === settings?.directory}
                  >
                    Apply Path
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => void handleResetDefault()}
                    disabled={saving || loading || settings?.isDefault}
                  >
                    Reset to Default
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => void loadSettings()}
                    disabled={saving || loading}
                    title="Refresh folder status"
                  >
                    <RefreshIcon />
                  </button>
                </div>
              </section>

              {notice && (
                <div
                  className={`agent-settings-notice is-${notice.kind} asset-library-storage-notice`}
                  role="status"
                  aria-live="polite"
                >
                  <span className="agent-settings-notice-icon" aria-hidden="true">
                    {notice.kind === 'success' ? (
                      <CheckIcon />
                    ) : notice.kind === 'error' ? (
                      <WarningIcon />
                    ) : (
                      <InfoIcon />
                    )}
                  </span>
                  <span>{notice.message}</span>
                </div>
              )}

              <section className="agent-settings-section asset-library-storage-inspection">
                <div className="agent-settings-section-heading">
                  <div>
                    <span className="agent-settings-kicker">Current Status</span>
                    <h3>Library Inspection</h3>
                  </div>
                  {settings?.exists && settings?.hasCatalog ? (
                    <span className="asset-library-storage-chip is-ready">
                      ● Connected &amp; Ready
                    </span>
                  ) : (
                    <span className="asset-library-storage-chip is-incomplete">● Incomplete</span>
                  )}
                </div>

                <div className="asset-library-storage-count-grid">
                  <div className="asset-library-storage-count-card">
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.video ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Video</div>
                  </div>
                  <div className="asset-library-storage-count-card">
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.image ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Images</div>
                  </div>
                  <div className="asset-library-storage-count-card">
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.audio ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Audio</div>
                  </div>
                  {(settings?.counts.other ?? 0) > 0 && (
                    <div className="asset-library-storage-count-card">
                      <div className="asset-library-storage-count-value">
                        {settings?.counts.other ?? 0}
                      </div>
                      <div className="asset-library-storage-count-label">Other</div>
                    </div>
                  )}
                  <div className="asset-library-storage-count-card is-total">
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.total ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Total</div>
                  </div>
                </div>

                {isIntermittentAssetLibraryDrive(settings?.driveType) && (
                  <p className="asset-library-storage-drive-notice" role="note">
                    {INTERMITTENT_DRIVE_WARNING}
                  </p>
                )}

                {!settings?.exists && (
                  <p className="asset-library-storage-warning">
                    Directory not found on this system. Please check your path or connect the
                    external drive.
                  </p>
                )}
                {settings?.exists && !settings?.hasCatalog && (
                  <p className="asset-library-storage-warning is-warning">
                    Directory exists, but no catalog.json was found. Make sure catalog.json is
                    present.
                  </p>
                )}
                {settings?.isDefault && !settings.hasCatalog && (
                  <p className="asset-library-storage-warning is-warning" role="note">
                    If you upgraded and your previous Asset Library is missing, use Change Folder…
                    to reconnect its existing folder. Changing this setting only points JOY Media to
                    that folder; files are not moved or deleted.
                  </p>
                )}
              </section>

              <section
                ref={stockSectionRef}
                className="agent-settings-section asset-library-stock-section"
                aria-label="Cloud Stock API Keys"
              >
                <div className="agent-settings-section-heading">
                  <div>
                    <span className="agent-settings-kicker">Cloud Integrations</span>
                    <h3>Cloud Stock API Keys</h3>
                  </div>
                </div>
                <p className="agent-settings-hint">
                  Optional free API keys for searching and importing stock photos &amp; videos.
                </p>
                <div className="asset-library-stock-list">
                  {stockProviders.map((provider) => {
                    const busy = stockBusy[provider.id] === true;
                    const draft = stockDraftKeys[provider.id] ?? '';
                    const rowMsg = stockStatusMessages[provider.id];
                    const stockBridgeReady = hasDesktopStockBridge();
                    const statusLabel =
                      provider.source === 'env'
                        ? 'Env'
                        : provider.configured
                          ? 'Connected'
                          : 'Not set';
                    return (
                      <div key={provider.id} className="asset-library-stock-row">
                        <div className="asset-library-stock-row-head">
                          <div className="asset-library-stock-row-title">
                            <strong>{provider.label}</strong>
                            <span className="asset-library-stock-media-badge">
                              {formatSupportsBadge(provider.supports)}
                            </span>
                          </div>
                          <div className="asset-library-stock-row-badges">
                            <span
                              className={
                                provider.configured
                                  ? 'asset-library-storage-chip is-ready'
                                  : 'asset-library-stock-status-chip'
                              }
                            >
                              {statusLabel}
                            </span>
                          </div>
                        </div>
                        <div className="asset-library-stock-row-controls">
                          <input
                            type="password"
                            value={draft}
                            onChange={(e) => {
                              const value = e.currentTarget.value;
                              setStockDraftKeys((current) => ({
                                ...current,
                                [provider.id]: value,
                              }));
                            }}
                            placeholder={
                              provider.id === 'unsplash'
                                ? `${provider.configured ? 'Replace' : 'Enter'} Access Key (Client-ID)…`
                                : provider.configured
                                  ? 'Replace API key…'
                                  : 'Enter API key…'
                            }
                            autoComplete="off"
                            aria-label={`${provider.label} ${provider.id === 'unsplash' ? 'Access Key (Client-ID)' : 'API key'}`}
                            disabled={busy || !stockBridgeReady}
                          />
                          <button
                            type="button"
                            className="button-secondary button-sm"
                            onClick={() => void handleSaveStockKey(provider.id)}
                            disabled={busy || !stockBridgeReady || draft.trim().length === 0}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="button-secondary button-sm"
                            onClick={() => void handleTestStockKey(provider.id)}
                            disabled={
                              busy ||
                              !stockBridgeReady ||
                              (!provider.configured && draft.trim().length === 0)
                            }
                          >
                            Test
                          </button>
                          <button
                            type="button"
                            className="button-secondary button-sm"
                            onClick={() => void handleClearStockKey(provider.id)}
                            disabled={busy || !stockBridgeReady || provider.source !== 'stored'}
                          >
                            Clear
                          </button>
                        </div>
                        {rowMsg !== undefined && (
                          <p className={`asset-library-stock-row-note is-${rowMsg.kind}`}>
                            {rowMsg.text}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          )}
        </div>

        <footer className="agent-settings-footer">
          <button type="button" className="button-primary" onClick={onClose}>
            Done
          </button>
        </footer>
      </section>
    </div>
  );
}
