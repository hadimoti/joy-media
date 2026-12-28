import { useCallback, useEffect, useState } from 'react';
import {
  STRATA_DEFAULT_BASE_URL,
  WANGP_DEFAULT_MCP_URL,
  WANGP_STANDALONE_MCP_URL,
  createDefaultLocalBridgesConfig,
  type LocalBridgesConfig,
  type StrataGpuCoexistenceMode,
  type StrataReasoningEffort,
  type WanGpAuthMode,
} from '@joy-media/provider-sdk';
import {
  clearDesktopLocalBridgeSecret,
  controlDesktopStrataBridge,
  discoverDesktopPersonalGeneration,
  getDesktopLocalBridges,
  inspectDesktopStrataBridge,
  isDesktopHost,
  saveDesktopAgentSlot,
  saveDesktopLocalBridges,
  saveDesktopProviderProfile,
  setDesktopLocalBridgeSecret,
  type DesktopPersonalGenerationModel,
  type DesktopStrataModelInfo,
} from './desktop-client.js';
import { ProviderLogo } from './joy-agent/ui/ProviderLogo.js';
import './LocalBridgesSection.css';

function formatContextShort(tokens: number | undefined): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K ctx`;
  }
  return `${tokens} ctx`;
}

export interface LocalBridgesSectionProps {
  readonly onSlotsChanged?: (() => void) | undefined;
}

export function LocalBridgesSection({ onSlotsChanged }: LocalBridgesSectionProps) {
  const desktop = isDesktopHost();
  const [config, setConfig] = useState<LocalBridgesConfig>(() => createDefaultLocalBridgesConfig());
  const [hasStrataKey, setHasStrataKey] = useState(false);
  const [hasWangpToken, setHasWangpToken] = useState(false);

  const [strataKeyDraft, setStrataKeyDraft] = useState('');
  const [wangpTokenDraft, setWangpTokenDraft] = useState('');

  const [strataModels, setStrataModels] = useState<readonly DesktopStrataModelInfo[]>([]);
  const [strataBusy, setStrataBusy] = useState(false);
  const [strataNotice, setStrataNotice] = useState<{
    readonly text: string;
    readonly error?: boolean;
  } | null>(null);

  const [wangpModels, setWangpModels] = useState<readonly DesktopPersonalGenerationModel[]>([]);
  const [wangpBusy, setWangpBusy] = useState(false);
  const [wangpNotice, setWangpNotice] = useState<{
    readonly text: string;
    readonly error?: boolean;
  } | null>(null);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void getDesktopLocalBridges()
      .then((snap) => {
        if (cancelled) return;
        setConfig(snap.config);
        setHasStrataKey(snap.hasStrataApiKey);
        setHasWangpToken(snap.hasWangpBearerToken);
      })
      .catch(() => {
        /* stay on safe disabled defaults when desktop bridge lacks channel */
      });
    return () => {
      cancelled = true;
    };
  }, [desktop]);

  const persistConfig = useCallback(
    async (next: LocalBridgesConfig): Promise<LocalBridgesConfig | null> => {
      setConfig(next);
      if (!desktop) return next;
      const saved = await saveDesktopLocalBridges(next);
      setConfig(saved.config);
      setHasStrataKey(saved.hasStrataApiKey);
      setHasWangpToken(saved.hasWangpBearerToken);
      return saved.config;
    },
    [desktop],
  );

  const updateStrata = useCallback(
    async (patch: Partial<LocalBridgesConfig['strata']>): Promise<void> => {
      const next: LocalBridgesConfig = {
        ...config,
        strata: { ...config.strata, ...patch },
      };
      try {
        await persistConfig(next);
      } catch (err) {
        setStrataNotice({
          text: err instanceof Error ? err.message : 'Could not save Strata bridge settings.',
          error: true,
        });
      }
    },
    [config, persistConfig],
  );

  const updateWangp = useCallback(
    async (patch: Partial<LocalBridgesConfig['wangp']>): Promise<void> => {
      const next: LocalBridgesConfig = {
        ...config,
        wangp: { ...config.wangp, ...patch },
      };
      try {
        await persistConfig(next);
      } catch (err) {
        setWangpNotice({
          text: err instanceof Error ? err.message : 'Could not save WanGP bridge settings.',
          error: true,
        });
      }
    },
    [config, persistConfig],
  );

  const handleSaveStrataKey = async (): Promise<void> => {
    const trimmed = strataKeyDraft.trim();
    if (!trimmed || !desktop) return;
    setStrataBusy(true);
    setStrataNotice(null);
    try {
      const res = await setDesktopLocalBridgeSecret('strata', trimmed);
      setHasStrataKey(res.hasStrataApiKey);
      setStrataKeyDraft('');
      setStrataNotice({ text: 'Strata API key saved in OS vault.' });
    } catch (err) {
      setStrataNotice({
        text: err instanceof Error ? err.message : 'Could not store Strata API key.',
        error: true,
      });
    } finally {
      setStrataBusy(false);
    }
  };

  const handleClearStrataKey = async (): Promise<void> => {
    if (!desktop) return;
    setStrataBusy(true);
    setStrataNotice(null);
    try {
      const res = await clearDesktopLocalBridgeSecret('strata');
      setHasStrataKey(res.hasStrataApiKey);
      setStrataKeyDraft('');
      setStrataNotice({ text: 'Strata API key cleared from OS vault.' });
    } catch (err) {
      setStrataNotice({
        text: err instanceof Error ? err.message : 'Could not clear Strata API key.',
        error: true,
      });
    } finally {
      setStrataBusy(false);
    }
  };

  const handleInspectStrata = async (): Promise<void> => {
    if (!desktop) return;
    setStrataBusy(true);
    setStrataNotice(null);
    try {
      await persistConfig(config);
      const res = await inspectDesktopStrataBridge({
        baseUrl: config.strata.baseUrl,
        allowLan: config.strata.allowLan,
      });
      setConfig(res.config);
      setStrataModels(res.inspection.models);
      const modelLabel =
        res.config.strata.defaultModelId || res.inspection.models[0]?.id || 'no model reported';
      setStrataNotice({
        text: `Connected (${res.inspection.loaded ? 'Loaded' : 'Sleeping'}) · ${modelLabel} · ${res.inspection.models.length} model(s)`,
      });
    } catch (err) {
      setStrataNotice({
        text: err instanceof Error ? err.message : 'Could not reach Strata server.',
        error: true,
      });
    } finally {
      setStrataBusy(false);
    }
  };

  const handleControlStrata = async (action: 'load' | 'unload'): Promise<void> => {
    if (!desktop) return;
    setStrataBusy(true);
    setStrataNotice(null);
    try {
      const res = await controlDesktopStrataBridge(action);
      setConfig(res.config);
      setStrataNotice({
        text:
          action === 'unload'
            ? 'Strata VRAM unloaded (OS page cache retains weights).'
            : 'Strata model loaded into GPU VRAM.',
      });
    } catch (err) {
      setStrataNotice({
        text: err instanceof Error ? err.message : `Strata ${action} failed.`,
        error: true,
      });
    } finally {
      setStrataBusy(false);
    }
  };

  const assignStrataToSlot = async (slotId: 'workhorse' | 'creative'): Promise<void> => {
    if (!desktop) return;
    const chosenModel =
      config.strata.defaultModelId.trim() || strataModels[0]?.id || 'strata-local';
    setStrataBusy(true);
    setStrataNotice(null);
    try {
      const savedProfile = await saveDesktopProviderProfile({
        ...(config.strata.profileId ? { id: config.strata.profileId } : {}),
        name: 'Strata Local',
        provider: 'strata',
        baseUrl: config.strata.baseUrl,
        modelId: chosenModel,
        allowExplicitLanBridge: config.strata.allowLan,
        ...(strataModels.length > 0 ? { cachedModels: strataModels.map((m) => m.id) } : {}),
      });
      await saveDesktopAgentSlot(slotId, {
        profileId: savedProfile.id,
        model: chosenModel,
        settings: {
          reasoningEffort: config.strata.defaultEffort,
        },
      });
      await persistConfig({
        ...config,
        strata: {
          ...config.strata,
          enabled: true,
          profileId: savedProfile.id,
          defaultModelId: chosenModel,
        },
      });
      onSlotsChanged?.();
      setStrataNotice({
        text:
          slotId === 'workhorse'
            ? `Strata (${chosenModel}) assigned as JoyCode Workhorse.`
            : `Strata (${chosenModel}) assigned as Quick Model.`,
      });
    } catch (err) {
      setStrataNotice({
        text: err instanceof Error ? err.message : 'Could not assign Strata slot.',
        error: true,
      });
    } finally {
      setStrataBusy(false);
    }
  };

  const handleSaveWangpToken = async (): Promise<void> => {
    const trimmed = wangpTokenDraft.trim();
    if (!trimmed || !desktop) return;
    setWangpBusy(true);
    setWangpNotice(null);
    try {
      const res = await setDesktopLocalBridgeSecret('wangp', trimmed);
      setHasWangpToken(res.hasWangpBearerToken);
      setWangpTokenDraft('');
      setWangpNotice({ text: 'WanGP Bearer token saved in OS vault.' });
    } catch (err) {
      setWangpNotice({
        text: err instanceof Error ? err.message : 'Could not store WanGP Bearer token.',
        error: true,
      });
    } finally {
      setWangpBusy(false);
    }
  };

  const handleClearWangpToken = async (): Promise<void> => {
    if (!desktop) return;
    setWangpBusy(true);
    setWangpNotice(null);
    try {
      const res = await clearDesktopLocalBridgeSecret('wangp');
      setHasWangpToken(res.hasWangpBearerToken);
      setWangpTokenDraft('');
      setWangpNotice({ text: 'WanGP Bearer token cleared from OS vault.' });
    } catch (err) {
      setWangpNotice({
        text: err instanceof Error ? err.message : 'Could not clear WanGP Bearer token.',
        error: true,
      });
    } finally {
      setWangpBusy(false);
    }
  };

  const handleSyncWangpModels = async (): Promise<void> => {
    if (!desktop) return;
    setWangpBusy(true);
    setWangpNotice(null);
    try {
      await persistConfig({
        ...config,
        wangp: { ...config.wangp, enabled: true },
      });
      const snap = await discoverDesktopPersonalGeneration('wangp');
      setWangpModels(snap.models);
      const firstVideo = snap.models.find((m) => m.mediaKind === 'video');
      const firstImage = snap.models.find((m) => m.mediaKind === 'image');
      if (
        (firstVideo && !config.wangp.defaultVideoModelId) ||
        (firstImage && !config.wangp.defaultImageModelId)
      ) {
        await persistConfig({
          ...config,
          wangp: {
            ...config.wangp,
            enabled: true,
            ...(firstVideo && !config.wangp.defaultVideoModelId
              ? { defaultVideoModelId: firstVideo.modelId }
              : {}),
            ...(firstImage && !config.wangp.defaultImageModelId
              ? { defaultImageModelId: firstImage.modelId }
              : {}),
          },
        });
      }
      setWangpNotice({
        text: `Synced ${snap.models.length} local model(s) & template(s) from WanGP.`,
      });
    } catch (err) {
      setWangpNotice({
        text: err instanceof Error ? err.message : 'Could not reach WanGP MCP server.',
        error: true,
      });
    } finally {
      setWangpBusy(false);
    }
  };

  const meta = config.strata.detectedMeta;
  const strataLoaded = meta?.engineLoaded === true && meta.isSleeping !== true;
  const telemetryParts = [
    meta === undefined ? 'Not synced' : strataLoaded ? 'Loaded' : 'Sleeping',
    config.strata.defaultModelId || undefined,
    formatContextShort(meta?.contextLength) ?? undefined,
    meta?.supportsTools ? 'Tools' : undefined,
    meta?.supportsVision ? 'Vision' : undefined,
  ].filter(Boolean);

  const videoModels = wangpModels.filter((m) => m.mediaKind === 'video');
  const imageModels = wangpModels.filter((m) => m.mediaKind === 'image');

  return (
    <section
      className="local-bridges-section"
      data-testid="local-bridges-section"
      aria-label="Local open-weight model bridges"
    >
      <div className="local-bridges-head">
        <h4>Local Model Bridges (Open-Weight)</h4>
        <span className="local-bridges-subtitle">
          Connect user-hosted Strata &amp; WanGP servers over loopback or opt-in LAN.
        </span>
      </div>

      {/* Card 1: Strata Local LLM Bridge */}
      <article className="local-bridge-card" data-testid="strata-bridge-card">
        <div className="local-bridge-card-head">
          <div className="local-bridge-identity">
            <ProviderLogo providerId="strata" size={18} />
            <h5 className="local-bridge-title">Strata Local LLM Bridge</h5>
            <span
              className={`local-bridge-badge${strataLoaded ? ' is-loaded' : ''}`}
              data-testid="strata-telemetry-pill"
            >
              {telemetryParts.join(' · ')}
            </span>
          </div>
          <label className="local-bridge-toggle">
            <input
              type="checkbox"
              data-testid="strata-enabled-toggle"
              checked={config.strata.enabled}
              onChange={(e) => void updateStrata({ enabled: e.target.checked })}
            />
            <span>Enabled</span>
          </label>
        </div>

        <div className="local-bridge-grid">
          <div className="local-bridge-field">
            <label htmlFor="strata-base-url">Base URL</label>
            <input
              id="strata-base-url"
              type="url"
              dir="ltr"
              data-testid="strata-base-url"
              value={config.strata.baseUrl}
              placeholder={STRATA_DEFAULT_BASE_URL}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  strata: { ...prev.strata, baseUrl: e.target.value },
                }))
              }
              onBlur={() => void updateStrata({ baseUrl: config.strata.baseUrl })}
            />
          </div>

          <div className="local-bridge-field">
            <label htmlFor="strata-api-key">
              API key (optional, OS vault){hasStrataKey ? ' · Saved' : ''}
            </label>
            <div className="local-bridge-inline-row">
              <input
                id="strata-api-key"
                type="password"
                dir="ltr"
                autoComplete="off"
                data-testid="strata-api-key-input"
                value={strataKeyDraft}
                placeholder={hasStrataKey ? 'Key stored in OS vault' : 'Optional bearer key'}
                onChange={(e) => setStrataKeyDraft(e.target.value)}
              />
              <button
                type="button"
                className="local-bridge-btn"
                data-testid="strata-save-key-btn"
                disabled={strataBusy || !desktop || strataKeyDraft.trim().length === 0}
                onClick={() => void handleSaveStrataKey()}
              >
                Save key
              </button>
              {hasStrataKey && (
                <button
                  type="button"
                  className="local-bridge-btn"
                  data-testid="strata-clear-key-btn"
                  disabled={strataBusy || !desktop}
                  onClick={() => void handleClearStrataKey()}
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        <label className="local-bridge-toggle">
          <input
            type="checkbox"
            data-testid="strata-allow-lan-toggle"
            checked={config.strata.allowLan}
            onChange={(e) => void updateStrata({ allowLan: e.target.checked })}
          />
          <span>Allow RFC1918 LAN bridge address (10.x / 172.16.x / 192.168.x)</span>
        </label>

        <div className="local-bridge-grid">
          <div className="local-bridge-field">
            <label htmlFor="strata-model-select">Model</label>
            {strataModels.length > 0 ? (
              <select
                id="strata-model-select"
                dir="ltr"
                data-testid="strata-model-select"
                value={config.strata.defaultModelId}
                onChange={(e) => void updateStrata({ defaultModelId: e.target.value })}
              >
                {strataModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="strata-model-select"
                type="text"
                dir="ltr"
                data-testid="strata-model-input"
                value={config.strata.defaultModelId}
                placeholder="Sync to detect loaded model"
                onChange={(e) =>
                  setConfig((prev) => ({
                    ...prev,
                    strata: { ...prev.strata, defaultModelId: e.target.value },
                  }))
                }
                onBlur={() => void updateStrata({ defaultModelId: config.strata.defaultModelId })}
              />
            )}
          </div>

          <div className="local-bridge-field">
            <label htmlFor="strata-effort-select">Default Effort</label>
            <select
              id="strata-effort-select"
              data-testid="strata-effort-select"
              value={config.strata.defaultEffort}
              onChange={(e) =>
                void updateStrata({ defaultEffort: e.target.value as StrataReasoningEffort })
              }
            >
              <option value="off">Off</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </div>
        </div>

        <div className="local-bridge-grid local-bridge-grid--single">
          <div className="local-bridge-field">
            <label htmlFor="strata-gpu-mode">GPU Coexistence</label>
            <select
              id="strata-gpu-mode"
              data-testid="strata-gpu-mode-select"
              value={config.strata.gpuCoexistenceMode}
              onChange={(e) =>
                void updateStrata({
                  gpuCoexistenceMode: e.target.value as StrataGpuCoexistenceMode,
                })
              }
            >
              <option value="unload-during-visual">Auto-unload during WanGP jobs (default)</option>
              <option value="elastic-vram">Elastic VRAM shrink</option>
              <option value="keep-loaded">Keep loaded</option>
            </select>
          </div>
        </div>

        <div className="local-bridge-actions">
          <button
            type="button"
            className="local-bridge-btn is-primary"
            data-testid="strata-test-sync-btn"
            disabled={strataBusy || !desktop}
            onClick={() => void handleInspectStrata()}
          >
            {strataBusy ? 'Working…' : 'Test & Sync'}
          </button>
          <button
            type="button"
            className="local-bridge-btn"
            data-testid="strata-vram-toggle-btn"
            disabled={strataBusy || !desktop}
            onClick={() => void handleControlStrata(strataLoaded ? 'unload' : 'load')}
          >
            {strataLoaded ? 'Unload VRAM' : 'Load'}
          </button>
          <button
            type="button"
            className="local-bridge-btn"
            data-testid="strata-set-workhorse-btn"
            disabled={strataBusy || !desktop}
            onClick={() => void assignStrataToSlot('workhorse')}
          >
            Set as JoyCode Workhorse
          </button>
          <button
            type="button"
            className="local-bridge-btn"
            data-testid="strata-set-quick-btn"
            disabled={strataBusy || !desktop}
            onClick={() => void assignStrataToSlot('creative')}
          >
            Set as Quick Model
          </button>
        </div>

        {strataNotice && (
          <div
            className={`local-bridge-notice${strataNotice.error ? ' is-error' : ''}`}
            role={strataNotice.error ? 'alert' : 'status'}
            data-testid="strata-notice"
          >
            {strataNotice.text}
          </div>
        )}
      </article>

      {/* Card 2: WanGP Local Visual Bridge */}
      <article className="local-bridge-card" data-testid="wangp-bridge-card">
        <div className="local-bridge-card-head">
          <div className="local-bridge-identity">
            <ProviderLogo providerId="wangp" size={18} />
            <h5 className="local-bridge-title">WanGP Local Visual Bridge</h5>
            <span className="local-bridge-badge" data-testid="wangp-status-badge">
              {wangpModels.length > 0
                ? `${wangpModels.length} model(s)`
                : config.wangp.enabled
                  ? 'Enabled'
                  : 'Off'}
            </span>
          </div>
          <label className="local-bridge-toggle">
            <input
              type="checkbox"
              data-testid="wangp-enabled-toggle"
              checked={config.wangp.enabled}
              onChange={(e) => void updateWangp({ enabled: e.target.checked })}
            />
            <span>Enabled</span>
          </label>
        </div>

        <div className="local-bridge-field">
          <div className="local-bridge-card-head">
            <label htmlFor="wangp-mcp-url">MCP URL</label>
            <div className="local-bridge-preset-pills" role="group" aria-label="WanGP URL presets">
              <button
                type="button"
                className={`local-bridge-pill${config.wangp.mcpUrl === WANGP_DEFAULT_MCP_URL ? ' is-active' : ''}`}
                data-testid="wangp-preset-webui"
                onClick={() => void updateWangp({ mcpUrl: WANGP_DEFAULT_MCP_URL })}
              >
                WebUI :8000/mcp
              </button>
              <button
                type="button"
                className={`local-bridge-pill${config.wangp.mcpUrl === WANGP_STANDALONE_MCP_URL ? ' is-active' : ''}`}
                data-testid="wangp-preset-standalone"
                onClick={() => void updateWangp({ mcpUrl: WANGP_STANDALONE_MCP_URL })}
              >
                Standalone :7866/mcp
              </button>
            </div>
          </div>
          <input
            id="wangp-mcp-url"
            type="url"
            dir="ltr"
            data-testid="wangp-mcp-url"
            value={config.wangp.mcpUrl}
            placeholder={WANGP_DEFAULT_MCP_URL}
            onChange={(e) =>
              setConfig((prev) => ({
                ...prev,
                wangp: { ...prev.wangp, mcpUrl: e.target.value },
              }))
            }
            onBlur={() => void updateWangp({ mcpUrl: config.wangp.mcpUrl })}
          />
        </div>

        <div className="local-bridge-grid">
          <div className="local-bridge-field">
            <label htmlFor="wangp-auth-mode">Auth mode</label>
            <select
              id="wangp-auth-mode"
              data-testid="wangp-auth-mode-select"
              value={config.wangp.authMode}
              onChange={(e) => void updateWangp({ authMode: e.target.value as WanGpAuthMode })}
            >
              <option value="none">None (loopback default)</option>
              <option value="bearer-token">Bearer Key (OS vault)</option>
              <option value="mcp-oauth">MCP OAuth 2.1</option>
            </select>
          </div>

          {config.wangp.authMode === 'bearer-token' && (
            <div className="local-bridge-field">
              <label htmlFor="wangp-bearer-token">
                Bearer token (OS vault){hasWangpToken ? ' · Saved' : ''}
              </label>
              <div className="local-bridge-inline-row">
                <input
                  id="wangp-bearer-token"
                  type="password"
                  dir="ltr"
                  autoComplete="off"
                  data-testid="wangp-bearer-token-input"
                  value={wangpTokenDraft}
                  placeholder={hasWangpToken ? 'Token stored in OS vault' : 'Enter bearer token'}
                  onChange={(e) => setWangpTokenDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="local-bridge-btn"
                  data-testid="wangp-save-token-btn"
                  disabled={wangpBusy || !desktop || wangpTokenDraft.trim().length === 0}
                  onClick={() => void handleSaveWangpToken()}
                >
                  Save token
                </button>
                {hasWangpToken && (
                  <button
                    type="button"
                    className="local-bridge-btn"
                    data-testid="wangp-clear-token-btn"
                    disabled={wangpBusy || !desktop}
                    onClick={() => void handleClearWangpToken()}
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <label className="local-bridge-toggle">
          <input
            type="checkbox"
            data-testid="wangp-allow-lan-toggle"
            checked={config.wangp.allowLan}
            onChange={(e) => void updateWangp({ allowLan: e.target.checked })}
          />
          <span>Allow RFC1918 LAN bridge address (10.x / 172.16.x / 192.168.x)</span>
        </label>

        <div className="local-bridge-grid">
          <div className="local-bridge-field">
            <label htmlFor="wangp-video-model">Default Video Model / Template</label>
            {videoModels.length > 0 ? (
              <select
                id="wangp-video-model"
                dir="ltr"
                data-testid="wangp-video-model-select"
                value={config.wangp.defaultVideoModelId ?? ''}
                onChange={(e) =>
                  void updateWangp({ defaultVideoModelId: e.target.value || undefined })
                }
              >
                <option value="">Auto</option>
                {videoModels.map((m) => (
                  <option key={m.modelId} value={m.modelId}>
                    {m.displayName}
                    {m.isTemplate ? ' (template)' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="wangp-video-model"
                type="text"
                dir="ltr"
                value={config.wangp.defaultVideoModelId ?? ''}
                placeholder="Sync models to choose"
                onChange={(e) =>
                  setConfig((prev) => ({
                    ...prev,
                    wangp: { ...prev.wangp, defaultVideoModelId: e.target.value || undefined },
                  }))
                }
                onBlur={() =>
                  void updateWangp({ defaultVideoModelId: config.wangp.defaultVideoModelId })
                }
              />
            )}
          </div>

          <div className="local-bridge-field">
            <label htmlFor="wangp-image-model">Default Image Model / Template</label>
            {imageModels.length > 0 ? (
              <select
                id="wangp-image-model"
                dir="ltr"
                data-testid="wangp-image-model-select"
                value={config.wangp.defaultImageModelId ?? ''}
                onChange={(e) =>
                  void updateWangp({ defaultImageModelId: e.target.value || undefined })
                }
              >
                <option value="">Auto</option>
                {imageModels.map((m) => (
                  <option key={m.modelId} value={m.modelId}>
                    {m.displayName}
                    {m.isTemplate ? ' (template)' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="wangp-image-model"
                type="text"
                dir="ltr"
                value={config.wangp.defaultImageModelId ?? ''}
                placeholder="Sync models to choose"
                onChange={(e) =>
                  setConfig((prev) => ({
                    ...prev,
                    wangp: { ...prev.wangp, defaultImageModelId: e.target.value || undefined },
                  }))
                }
                onBlur={() =>
                  void updateWangp({ defaultImageModelId: config.wangp.defaultImageModelId })
                }
              />
            )}
          </div>
        </div>

        <div className="local-bridge-actions">
          <button
            type="button"
            className="local-bridge-btn is-primary"
            data-testid="wangp-sync-models-btn"
            disabled={wangpBusy || !desktop}
            onClick={() => void handleSyncWangpModels()}
          >
            {wangpBusy ? 'Syncing…' : 'Test & Sync Models'}
          </button>
        </div>

        {wangpNotice && (
          <div
            className={`local-bridge-notice${wangpNotice.error ? ' is-error' : ''}`}
            role={wangpNotice.error ? 'alert' : 'status'}
            data-testid="wangp-notice"
          >
            {wangpNotice.text}
          </div>
        )}

        <p className="local-bridge-disclosure" data-testid="wangp-license-disclosure">
          Interoperability notice: WanGP is an external user-hosted tool by DeepBeepMeep licensed
          under WanGP Community License 2.0. Zero WanGP source code, models, or binaries are bundled
          in JOY Media. If you engage in Direct Output Sales under §6.2 of that license, include
          &ldquo;Made with WanGP&rdquo; attribution.
        </p>
      </article>
    </section>
  );
}
