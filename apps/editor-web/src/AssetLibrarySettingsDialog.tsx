import { useEffect, useRef, useState } from 'react';
// Shared dialog chrome must be available before Joy Code settings is loaded.
import './JoyAgentSettingsDialog.css';
import { CheckIcon, CloseIcon, InfoIcon, RefreshIcon, WarningIcon } from './icons.js';
import {
  isDesktopHost,
  getDesktopAssetLibrarySettings,
  addDesktopAssetLibraryDirectory,
  removeDesktopAssetLibraryDirectory,
  setDesktopAssetLibraryDirectory,
  selectDesktopAssetLibraryDirectory,
  resetDesktopAssetLibraryDirectory,
  openDesktopAssetLibraryDirectory,
  type DesktopAssetLibrarySettings,
} from './desktop-client.js';
import {
  INTERMITTENT_DRIVE_WARNING,
  isIntermittentAssetLibraryDrive,
} from './asset-library-drive.js';

export interface AssetLibrarySettingsDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onDirectoryChanged?: () => void;
}

export function AssetLibrarySettingsDialog({
  open,
  onClose,
  onDirectoryChanged,
}: AssetLibrarySettingsDialogProps) {
  const [settings, setSettings] = useState<DesktopAssetLibrarySettings | undefined>(undefined);
  const [customPath, setCustomPath] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<
    { kind: 'info' | 'success' | 'error'; message: string } | undefined
  >(undefined);
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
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
