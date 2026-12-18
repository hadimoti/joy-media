import { useEffect, useRef, useState } from 'react';
// Shared dialog chrome must be available before Joy Code settings is loaded.
import './JoyAgentSettingsDialog.css';
import { useModalKeys } from './AppDialogs.js';
import {
  BoltIcon,
  BrowseIcon,
  CheckIcon,
  CloseIcon,
  CloudSearchIcon,
  ExternalOpenIcon,
  FilmIcon,
  FolderIcon,
  FolderPlusIcon,
  ImageIcon,
  InfoIcon,
  PlusIcon,
  RefreshIcon,
  SpeakerOnIcon,
  StorageFolderIcon,
  TrashIcon,
  UndoIcon,
  WarningIcon,
} from './icons.js';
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

  const additionalDirectories = settings?.additionalDirectories ?? [];
  const pathModified = customPath.trim() !== '' && customPath !== settings?.directory;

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
        <header className="agent-settings-header asset-library-storage-header">
          <div className="asset-library-storage-title-wrap">
            <span className="asset-library-storage-title-badge" aria-hidden="true">
              <StorageFolderIcon />
            </span>
            <div className="asset-library-storage-title-copy">
              <h2 id="asset-library-settings-title">Asset Library Storage</h2>
              <p className="asset-library-storage-subtitle">
                Choose the folder where JOY Media keeps your imported media.
              </p>
            </div>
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
          {!isDesktopHost() ? (
            <div className="agent-settings-notice is-info">
              <span className="agent-settings-notice-icon" aria-hidden="true">
                <InfoIcon />
              </span>
              <span>
                Local asset storage configuration is available when running inside the JOY Media
                Desktop application.
              </span>
            </div>
          ) : (
            <>
              <section className="agent-settings-section asset-library-storage-card">
                <div className="agent-settings-section-heading asset-library-storage-card-head">
                  <div className="asset-library-storage-section-title">
                    <span className="asset-library-storage-section-icon" aria-hidden="true">
                      <FolderIcon />
                    </span>
                    <h3>Local Assets Folder</h3>
                    {settings?.isDefault && (
                      <span className="agent-settings-session-chip asset-library-storage-default-chip">
                        Default Path
                      </span>
                    )}
                  </div>
                  <div className="asset-library-storage-head-actions">
                    <button
                      type="button"
                      className="button-secondary asset-library-storage-icon-btn"
                      onClick={() => void handleResetDefault()}
                      disabled={saving || loading || settings?.isDefault}
                      aria-label="Reset to Default"
                      title="Reset to Default"
                    >
                      <UndoIcon />
                      <span className="sr-only">Reset to Default</span>
                    </button>
                    <button
                      type="button"
                      className="button-secondary asset-library-storage-icon-btn"
                      onClick={() => void loadSettings()}
                      disabled={saving || loading}
                      aria-label="Refresh folder status"
                      title="Refresh folder status"
                    >
                      <RefreshIcon />
                    </button>
                  </div>
                </div>

                <div className="asset-library-storage-path-row">
                  <input
                    type="text"
                    value={customPath}
                    onChange={(e) => setCustomPath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && pathModified && !saving && !loading) {
                        e.preventDefault();
                        void handleApplyCustomPath();
                      }
                    }}
                    placeholder="/path/to/asset/library"
                    aria-label="Local assets folder path"
                    className="asset-library-storage-path-input"
                  />
                  <button
                    type="button"
                    className={`button-secondary asset-library-storage-icon-btn asset-library-storage-apply-btn${pathModified ? ' is-ready' : ''}`}
                    onClick={() => void handleApplyCustomPath()}
                    disabled={saving || loading || customPath === settings?.directory}
                    aria-label="Apply Path"
                    title="Apply Path"
                  >
                    <CheckIcon />
                    <span className="sr-only">Apply Path</span>
                  </button>
                  <button
                    type="button"
                    className="button-secondary asset-library-storage-icon-btn asset-library-storage-open-btn"
                    onClick={() => void handleOpenFolder()}
                    disabled={saving || loading || !settings?.exists}
                    aria-label="Open folder"
                    title="Open folder"
                  >
                    <ExternalOpenIcon />
                    <span className="sr-only">Open folder</span>
                  </button>
                  <button
                    type="button"
                    className="button-primary asset-library-storage-picker-btn"
                    ref={pickerButtonRef}
                    onClick={() => void handleSelectFolder()}
                    disabled={saving || loading}
                    title="Browse for a different asset library folder"
                  >
                    <FolderIcon />
                    <span>Change Folder…</span>
                  </button>
                </div>

                <section
                  className="asset-library-storage-extra"
                  aria-label="Additional library folders"
                >
                  <div className="asset-library-storage-extra-head">
                    <div className="asset-library-storage-extra-title">
                      <span className="asset-library-storage-extra-icon" aria-hidden="true">
                        <FolderPlusIcon />
                      </span>
                      <h4>Additional folders</h4>
                      {additionalDirectories.length > 0 && (
                        <span className="asset-library-storage-count-pill">
                          {additionalDirectories.length}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="button-secondary asset-library-storage-add-btn"
                      disabled={saving || loading}
                      onClick={() => void handleAddLibrary()}
                      title="Search another folder alongside the primary library"
                    >
                      <PlusIcon />
                      <span>Add folder</span>
                    </button>
                  </div>
                  {additionalDirectories.length > 0 ? (
                    <ul className="asset-library-storage-extra-list">
                      {additionalDirectories.map((directory) => (
                        <li key={directory} className="asset-library-storage-extra-item">
                          <span
                            className="asset-library-storage-extra-item-icon"
                            aria-hidden="true"
                          >
                            <FolderIcon />
                          </span>
                          <span className="asset-library-storage-extra-path" title={directory}>
                            {directory}
                          </span>
                          <button
                            type="button"
                            className="asset-library-storage-remove-btn"
                            aria-label={`Remove library folder ${directory}`}
                            title="Remove folder (keeps files on disk)"
                            disabled={saving || loading}
                            onClick={() => void handleRemoveLibrary(directory)}
                          >
                            <TrashIcon />
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="asset-library-storage-extra-empty">
                      No additional folders linked.
                    </p>
                  )}
                </section>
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

              <section className="agent-settings-section asset-library-storage-card asset-library-storage-inspection">
                <div className="agent-settings-section-heading asset-library-storage-card-head">
                  <div className="asset-library-storage-section-title">
                    <span className="asset-library-storage-section-icon" aria-hidden="true">
                      <BrowseIcon />
                    </span>
                    <h3>Library Inspection</h3>
                  </div>
                  {settings?.exists && settings?.hasCatalog ? (
                    <span className="asset-library-storage-chip is-ready">
                      <CheckIcon />
                      <span>Connected &amp; Ready</span>
                    </span>
                  ) : (
                    <span className="asset-library-storage-chip is-incomplete">
                      <WarningIcon />
                      <span>Incomplete</span>
                    </span>
                  )}
                </div>

                <div className="asset-library-storage-count-grid">
                  <div className="asset-library-storage-count-card">
                    <span className="asset-library-storage-count-icon" aria-hidden="true">
                      <FilmIcon />
                    </span>
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.video ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Video</div>
                  </div>
                  <div className="asset-library-storage-count-card">
                    <span className="asset-library-storage-count-icon" aria-hidden="true">
                      <ImageIcon />
                    </span>
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.image ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Images</div>
                  </div>
                  <div className="asset-library-storage-count-card">
                    <span className="asset-library-storage-count-icon" aria-hidden="true">
                      <SpeakerOnIcon />
                    </span>
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.audio ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Audio</div>
                  </div>
                  {(settings?.counts.other ?? 0) > 0 && (
                    <div className="asset-library-storage-count-card">
                      <span className="asset-library-storage-count-icon" aria-hidden="true">
                        <FolderIcon />
                      </span>
                      <div className="asset-library-storage-count-value">
                        {settings?.counts.other ?? 0}
                      </div>
                      <div className="asset-library-storage-count-label">Other</div>
                    </div>
                  )}
                  <div className="asset-library-storage-count-card is-total">
                    <span className="asset-library-storage-count-icon" aria-hidden="true">
                      <BrowseIcon />
                    </span>
                    <div className="asset-library-storage-count-value">
                      {settings?.counts.total ?? 0}
                    </div>
                    <div className="asset-library-storage-count-label">Total</div>
                  </div>
                </div>

                {isIntermittentAssetLibraryDrive(settings?.driveType) && (
                  <p className="asset-library-storage-callout is-accent" role="note">
                    <span className="asset-library-storage-callout-icon" aria-hidden="true">
                      <InfoIcon />
                    </span>
                    <span>{INTERMITTENT_DRIVE_WARNING}</span>
                  </p>
                )}

                {!settings?.exists && (
                  <p className="asset-library-storage-callout is-danger">
                    <span className="asset-library-storage-callout-icon" aria-hidden="true">
                      <WarningIcon />
                    </span>
                    <span>
                      Directory not found on this system. Check your path or reconnect the drive.
                    </span>
                  </p>
                )}
                {settings?.exists && !settings?.hasCatalog && (
                  <p className="asset-library-storage-callout is-accent">
                    <span className="asset-library-storage-callout-icon" aria-hidden="true">
                      <WarningIcon />
                    </span>
                    <span>
                      Directory exists, but no catalog.json was found. Make sure catalog.json is
                      present.
                    </span>
                  </p>
                )}
                {settings?.isDefault && !settings.hasCatalog && (
                  <p className="asset-library-storage-callout is-accent" role="note">
                    <span className="asset-library-storage-callout-icon" aria-hidden="true">
                      <InfoIcon />
                    </span>
                    <span>
                      If you upgraded and your previous Asset Library is missing, use Change Folder…
                      to reconnect it (files are not moved or deleted).
                    </span>
                  </p>
                )}
              </section>

              <section
                ref={stockSectionRef}
                className="agent-settings-section asset-library-storage-card asset-library-stock-section"
                aria-label="Cloud Stock API Keys"
              >
                <div className="agent-settings-section-heading asset-library-storage-card-head">
                  <div className="asset-library-storage-section-title">
                    <span className="asset-library-storage-section-icon" aria-hidden="true">
                      <CloudSearchIcon />
                    </span>
                    <h3>Cloud Stock API Keys</h3>
                  </div>
                </div>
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
                              {provider.configured && <CheckIcon />}
                              <span>{statusLabel}</span>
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
                            className="button-secondary asset-library-storage-icon-btn"
                            onClick={() => void handleSaveStockKey(provider.id)}
                            disabled={busy || !stockBridgeReady || draft.trim().length === 0}
                            aria-label={`Save ${provider.label} key`}
                            title="Save key"
                          >
                            <CheckIcon />
                            <span className="sr-only">Save</span>
                          </button>
                          <button
                            type="button"
                            className="button-secondary asset-library-storage-icon-btn"
                            onClick={() => void handleTestStockKey(provider.id)}
                            disabled={
                              busy ||
                              !stockBridgeReady ||
                              (!provider.configured && draft.trim().length === 0)
                            }
                            aria-label={`Test ${provider.label} connection`}
                            title="Test connection"
                          >
                            <BoltIcon />
                            <span className="sr-only">Test</span>
                          </button>
                          <button
                            type="button"
                            className="button-secondary asset-library-storage-icon-btn"
                            onClick={() => void handleClearStockKey(provider.id)}
                            disabled={busy || !stockBridgeReady || provider.source !== 'stored'}
                            aria-label={`Clear ${provider.label} stored key`}
                            title="Clear stored key"
                          >
                            <TrashIcon />
                            <span className="sr-only">Clear</span>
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

        <footer className="agent-settings-footer asset-library-storage-footer">
          <button
            type="button"
            className="button-primary asset-library-storage-done-btn"
            onClick={onClose}
          >
            <CheckIcon />
            <span>Done</span>
          </button>
        </footer>
      </section>
    </div>
  );
}
