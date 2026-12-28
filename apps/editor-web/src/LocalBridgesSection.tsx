import { useCallback, useEffect, useRef, useState } from 'react';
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
  connectDesktopPersonalProvider,
  controlDesktopStrataBridge,
  disconnectDesktopPersonalProvider,
  discoverDesktopPersonalGeneration,
  getDesktopLocalBridges,
  inspectDesktopStrataBridge,
  isDesktopHost,
  listDesktopPersonalProviders,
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
  const [config, setConfigState] = useState<LocalBridgesConfig>(() =>
    createDefaultLocalBridgesConfig(),
  );
  const configRef = useRef<LocalBridgesConfig>(config);
  const setConfig = useCallback(
    (next: LocalBridgesConfig | ((prev: LocalBridgesConfig) => LocalBridgesConfig)) => {
      const resolved = typeof next === 'function' ? next(configRef.current) : next;
      configRef.current = resolved;
      setConfigState(resolved);
    },
    [],
  );
  const [hasStrataKey, setHasStrataKey] = useState(false);
  const [hasWangpToken, setHasWangpToken] = useState(false);
  const [wangpOAuthAccountRefId, setWangpOAuthAccountRefId] = useState<string | null>(null);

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
    void listDesktopPersonalProviders()
      .then((entries) => {
        if (cancelled) return;
        const wangpEntry = entries.find(
          (entry) => (entry.providerId as string) === 'wangp' && entry.status === 'connected',
        );
        setWangpOAuthAccountRefId(wangpEntry?.activeAccountRefId ?? null);
      })
      .catch(() => {
        /* ignore when OAuth provider channel does not expose wangp */
      });
    return () => {
      cancelled = true;
    };
  }, [desktop, setConfig]);

  const persistConfig = useCallback(
    async (next: LocalBridgesConfig): Promise<LocalBridgesConfig> => {
      setConfig(next);
      if (!desktop) return next;
      const saved = await saveDesktopLocalBridges(next);
      setConfig(saved.config);
      setHasStrataKey(saved.hasStrataApiKey);
      setHasWangpToken(saved.hasWangpBearerToken);
      return saved.config;
    },
    [desktop, setConfig],
  );

  const updateStrata = useCallback(
    async (patch: Partial<LocalBridgesConfig['strata']>): Promise<void> => {
      const current = configRef.current;
      const next: LocalBridgesConfig = {
        ...current,
        strata: { ...current.strata, ...patch },
      };
      try {
        const saved = await persistConfig(next);
        if (
          saved.strata.profileId &&
          (patch.baseUrl !== undefined ||
            patch.allowLan !== undefined ||
            patch.defaultModelId !== undefined ||
            patch.defaultEffort !== undefined)
        ) {
          onSlotsChanged?.();
        }
      } catch (err) {
        setStrataNotice({
          text: err instanceof Error ? err.message : 'Could not save Strata bridge settings.',
          error: true,
        });
      }
    },
    [onSlotsChanged, persistConfig],
  );

  const updateWangp = useCallback(
    async (patch: Partial<LocalBridgesConfig['wangp']>): Promise<void> => {
      const current = configRef.current;
      const next: LocalBridgesConfig = {
        ...current,
        wangp: { ...current.wangp, ...patch },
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
    [persistConfig],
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
      const saved = await persistConfig(configRef.current);
      const res = await inspectDesktopStrataBridge({
        baseUrl: saved.strata.baseUrl,
        allowLan: saved.strata.allowLan,
      });
      setConfig(res.config);
      setStrataModels(res.inspection.models);
      if (res.config.strata.profileId) {
        onSlotsChanged?.();
      }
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
    const current = configRef.current;
    const chosenModel =
      current.strata.defaultModelId.trim() || strataModels[0]?.id || 'strata-local';
    setStrataBusy(true);
    setStrataNotice(null);
    try {
      const savedProfile = await saveDesktopProviderProfile({
        ...(current.strata.profileId ? { id: current.strata.profileId } : {}),
        name: 'Strata Local',
        provider: 'strata',
        baseUrl: current.strata.baseUrl,
        modelId: chosenModel,
        allowExplicitLanBridge: current.strata.allowLan,
        ...(strataModels.length > 0 ? { cachedModels: strataModels.map((m) => m.id) } : {}),
      });
      await saveDesktopAgentSlot(slotId, {
        profileId: savedProfile.id,
        model: chosenModel,
        settings: {
          reasoningEffort: current.strata.defaultEffort,
        },
      });
      const saved = await persistConfig({
        ...current,
        strata: {
          ...current.strata,
          enabled: true,
          profileId: savedProfile.id,
          defaultModelId: chosenModel,
        },
      });
      onSlotsChanged?.();
      setStrataNotice({
        text:
          slotId === 'workhorse'
            ? `Strata (${saved.strata.defaultModelId || chosenModel}) assigned as JoyCode Workhorse.`
            : `Strata (${saved.strata.defaultModelId || chosenModel}) assigned as Quick Model.`,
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

  const handleConnectWangpOAuth = async (): Promise<void> => {
    if (!desktop) return;
    setWangpBusy(true);
    setWangpNotice(null);
    try {
      await persistConfig({
        ...configRef.current,
        wangp: { ...configRef.current.wangp, authMode: 'mcp-oauth' },
      });
      const entry = await connectDesktopPersonalProvider('wangp');
      setWangpOAuthAccountRefId(entry.activeAccountRefId ?? null);
      setWangpNotice({
        text:
          entry.status === 'connected'
            ? 'Connected WanGP via MCP OAuth 2.1.'
            : `WanGP OAuth status: ${entry.status}.`,
      });
    } catch (err) {
      setWangpNotice({
        text: err instanceof Error ? err.message : 'Could not connect WanGP OAuth 2.1.',
        error: true,
      });
    } finally {
      setWangpBusy(false);
    }
  };

  const handleDisconnectWangpOAuth = async (): Promise<void> => {
    if (!desktop || !wangpOAuthAccountRefId) return;
    setWangpBusy(true);
    setWangpNotice(null);
    try {
      await disconnectDesktopPersonalProvider('wangp', wangpOAuthAccountRefId);
      setWangpOAuthAccountRefId(null);
      setWangpNotice({ text: 'Disconnected WanGP OAuth 2.1 session.' });
    } catch (err) {
      setWangpNotice({
        text: err instanceof Error ? err.message : 'Could not disconnect WanGP OAuth 2.1.',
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
      const saved = await persistConfig({
        ...configRef.current,
        wangp: { ...configRef.current.wangp, enabled: true },
      });
      const snap = await discoverDesktopPersonalGeneration('wangp');
      setWangpModels(snap.models);
      const firstVideo = snap.models.find((m) => m.mediaKind === 'video');
      const firstImage = snap.models.find((m) => m.mediaKind === 'image');
      if (
        (firstVideo && !saved.wangp.defaultVideoModelId) ||
        (firstImage && !saved.wangp.defaultImageModelId)
      ) {
        await persistConfig({
          ...saved,
          wangp: {
            ...saved.wangp,
            enabled: true,
            ...(firstVideo && !saved.wangp.defaultVideoModelId
              ? { defaultVideoModelId: firstVideo.modelId }
              : {}),
            ...(firstImage && !saved.wangp.defaultImageModelId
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
              onBlur={() => void updateStrata({ baseUrl: configRef.current.strata.baseUrl })}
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
                onBlur={() =>
                  void updateStrata({ defaultModelId: configRef.current.strata.defaultModelId })
                }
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
            onBlur={() => void updateWangp({ mcpUrl: configRef.current.wangp.mcpUrl })}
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

          {config.wangp.authMode === 'mcp-oauth' && (
            <div className="local-bridge-field">
              <label>
                MCP OAuth 2.1{wangpOAuthAccountRefId ? ' · Connected' : ' · Not connected'}
              </label>
              <div className="local-bridge-inline-row">
                {wangpOAuthAccountRefId ? (
                  <button
                    type="button"
                    className="local-bridge-btn"
                    data-testid="wangp-oauth-disconnect-btn"
                    disabled={wangpBusy || !desktop}
                    onClick={() => void handleDisconnectWangpOAuth()}
                  >
                    Disconnect OAuth 2.1
                  </button>
                ) : (
                  <button
                    type="button"
                    className="local-bridge-btn is-primary"
                    data-testid="wangp-oauth-connect-btn"
                    disabled={wangpBusy || !desktop}
                    onClick={() => void handleConnectWangpOAuth()}
                  >
                    Connect OAuth 2.1
                  </button>
                )}
              </div>
            </div>
          )}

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
                  void updateWangp({
                    defaultVideoModelId: configRef.current.wangp.defaultVideoModelId,
                  })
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
                  void updateWangp({
                    defaultImageModelId: configRef.current.wangp.defaultImageModelId,
                  })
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
