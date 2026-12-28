import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cancelDesktopPersonalGenerationJob,
  discoverDesktopPersonalGeneration,
  GENERATION_PROVIDERS_CHANGED_EVENT,
  getDesktopLocalBridges,
  isDesktopHost,
  listDesktopPersonalGenerationJobs,
  listDesktopPersonalProviders,
  quoteDesktopPersonalGeneration,
  retryDesktopPersonalGenerationDownload,
  submitDesktopPersonalGeneration,
  type DesktopPersonalGenerationDiscovery,
  type DesktopPersonalGenerationJob,
  type DesktopPersonalGenerationProviderId,
  type DesktopPersonalGenerationQuote,
  type DesktopPersonalProviderEntry,
} from './desktop-client.js';
import {
  GenerationApprovalDialog,
  type GenerationApprovalSummary,
} from './GenerationApprovalDialog.js';
import {
  GenerationJobRecoveryBar,
  type GenerationJobRecoveryView,
} from './GenerationJobRecoveryBar.js';
import { ProviderLogo } from './joy-agent/ui/ProviderLogo.js';
import { isLoopbackOrLocalHost } from './joy-agent/transfer-controls.js';
import './PersonalGenerationStudio.css';

const MAX_UINT32_SEED = 4_294_967_295;

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackOrLocalHost(new URL(rawUrl).host);
  } catch {
    return false;
  }
}

export interface GenerationLibraryImageOption {
  readonly refId: string;
  readonly label: string;
}

export interface PersonalGenerationStudioProps {
  readonly projectId: string;
  readonly approvedRootId?: string | undefined;
  readonly providers?: readonly DesktopPersonalProviderEntry[] | undefined;
  readonly standalone?: boolean | undefined;
  readonly privacyMode?: 'ask-before-remote' | 'local-only' | undefined;
  readonly libraryImageAssets?: readonly GenerationLibraryImageOption[] | undefined;
  readonly onCaptureMonitorFrame?:
    | (() =>
        Promise<{ refId: string; label: string } | null> | { refId: string; label: string } | null)
    | undefined;
  readonly onOpenLocalBridgesSettings?: (() => void) | undefined;
  readonly onRevealLibraryAsset?: ((libraryAssetId: string) => void) | undefined;
  readonly onPlaceOnTimeline?: ((libraryAssetId: string) => void) | undefined;
}

interface ProviderTabItem {
  readonly providerId: DesktopPersonalGenerationProviderId;
  readonly displayName: string;
  readonly isLocal: boolean;
}

const WANGP_RESOLUTION_PRESETS = [
  { value: '1080x1920', aspect: '9:16', label: '1080×1920 (9:16 Reel)' },
  { value: '720x1280', aspect: '9:16', label: '720×1280 (9:16 Fast)' },
  { value: '1280x720', aspect: '16:9', label: '1280×720 (16:9)' },
  { value: '1920x1080', aspect: '16:9', label: '1920×1080 (16:9 HD)' },
  { value: '1024x1024', aspect: '1:1', label: '1024×1024 (1:1)' },
] as const;

const WANGP_DURATION_OPTIONS = [2, 3, 4, 5, 8, 10, 15] as const;

function providerLabel(providerId: DesktopPersonalGenerationProviderId): string {
  switch (providerId) {
    case 'wangp':
      return 'WanGP (Local GPU)';
    case 'runway':
      return 'Runway';
    case 'kling':
      return 'Kling';
  }
}

export function PersonalGenerationStudio({
  projectId,
  approvedRootId,
  providers: providersProp,
  standalone = false,
  privacyMode = 'ask-before-remote',
  libraryImageAssets = [],
  onCaptureMonitorFrame,
  onOpenLocalBridgesSettings,
  onRevealLibraryAsset,
  onPlaceOnTimeline,
}: PersonalGenerationStudioProps) {
  const [loadedProviders, setLoadedProviders] = useState<readonly DesktopPersonalProviderEntry[]>(
    providersProp ?? [],
  );
  const [wangpEnabled, setWangpEnabled] = useState(false);
  const [wangpAllowLan, setWangpAllowLan] = useState(false);
  const [wangpMcpUrl, setWangpMcpUrl] = useState('');
  const [defaultWangpVideoModel, setDefaultWangpVideoModel] = useState<string>('');
  const [defaultWangpImageModel, setDefaultWangpImageModel] = useState<string>('');

  useEffect(() => {
    if (providersProp !== undefined) {
      setLoadedProviders(providersProp);
      return;
    }
    if (!isDesktopHost()) return;
    let cancelled = false;
    const refreshProviders = () => {
      void listDesktopPersonalProviders()
        .then((entries) => {
          if (!cancelled) setLoadedProviders(entries);
        })
        .catch(() => undefined);
    };
    refreshProviders();
    window.addEventListener(GENERATION_PROVIDERS_CHANGED_EVENT, refreshProviders);
    return () => {
      cancelled = true;
      window.removeEventListener(GENERATION_PROVIDERS_CHANGED_EVENT, refreshProviders);
    };
  }, [providersProp]);

  useEffect(() => {
    if (!isDesktopHost()) return;
    let cancelled = false;
    const refreshLocalBridges = () => {
      void getDesktopLocalBridges()
        .then((snap) => {
          if (cancelled) return;
          setWangpEnabled(snap.config.wangp.enabled);
          setWangpAllowLan(snap.config.wangp.allowLan);
          setWangpMcpUrl(snap.config.wangp.mcpUrl);
          setDefaultWangpVideoModel(snap.config.wangp.defaultVideoModelId ?? '');
          setDefaultWangpImageModel(snap.config.wangp.defaultImageModelId ?? '');
        })
        .catch(() => undefined);
    };
    refreshLocalBridges();
    window.addEventListener(GENERATION_PROVIDERS_CHANGED_EVENT, refreshLocalBridges);
    return () => {
      cancelled = true;
      window.removeEventListener(GENERATION_PROVIDERS_CHANGED_EVENT, refreshLocalBridges);
    };
  }, []);

  const availableTabs = useMemo<readonly ProviderTabItem[]>(() => {
    const tabs: ProviderTabItem[] = [];
    if (wangpEnabled) {
      tabs.push({ providerId: 'wangp', displayName: 'WanGP (Local)', isLocal: true });
    }
    for (const p of loadedProviders) {
      if (p.status === 'connected') {
        tabs.push({ providerId: p.providerId, displayName: p.displayName, isLocal: false });
      }
    }
    return tabs;
  }, [loadedProviders, wangpEnabled]);

  const [selectedProviderId, setSelectedProviderId] = useState<DesktopPersonalGenerationProviderId>(
    availableTabs[0]?.providerId ?? 'wangp',
  );
  const [mediaKind, setMediaKind] = useState<'video' | 'image'>('video');
  const [discoveryByProvider, setDiscoveryByProvider] = useState<
    Partial<Record<DesktopPersonalGenerationProviderId, DesktopPersonalGenerationDiscovery>>
  >({});
  const [modelId, setModelId] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(5);
  const [resolution, setResolution] = useState<string>('1280x720');
  const [aspectRatio, setAspectRatio] = useState('1280:720');
  const [seedInput, setSeedInput] = useState('');
  const [startImageRef, setStartImageRef] = useState('');
  const [capturedFrame, setCapturedFrame] = useState<GenerationLibraryImageOption | null>(null);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingQuote, setPendingQuote] = useState<DesktopPersonalGenerationQuote | null>(null);
  const [jobs, setJobs] = useState<readonly DesktopPersonalGenerationJob[]>([]);

  useEffect(() => {
    if (
      availableTabs.length > 0 &&
      !availableTabs.some((t) => t.providerId === selectedProviderId)
    ) {
      setSelectedProviderId(availableTabs[0]!.providerId);
    }
  }, [availableTabs, selectedProviderId]);

  const refreshJobs = useCallback(async () => {
    if (!isDesktopHost()) return;
    try {
      const list = await listDesktopPersonalGenerationJobs();
      setJobs(list);
    } catch {
      /* ignore transient ipc errors */
    }
  }, []);

  useEffect(() => {
    void refreshJobs();
  }, [refreshJobs]);

  const hasActiveJobs = jobs.some(
    (j) =>
      j.phase === 'queued' ||
      j.phase === 'submitting' ||
      j.phase === 'polling' ||
      j.phase === 'downloading' ||
      j.phase === 'importing',
  );

  useEffect(() => {
    if (!isDesktopHost() || !hasActiveJobs) return;
    const timer = window.setInterval(() => {
      void refreshJobs();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs, refreshJobs]);

  const isLocalWanGp = selectedProviderId === 'wangp';
  const wangpIsStrictlyLoopback = !wangpAllowLan && isLoopbackUrl(wangpMcpUrl);
  const blockedByLocalOnly =
    privacyMode === 'local-only' && (!isLocalWanGp || !wangpIsStrictlyLoopback);
  const activeDiscovery = discoveryByProvider[selectedProviderId];
  const filteredModels = useMemo(
    () => (activeDiscovery?.models ?? []).filter((m) => m.mediaKind === mediaKind),
    [activeDiscovery, mediaKind],
  );

  useEffect(() => {
    if (filteredModels.length > 0 && !filteredModels.some((m) => m.modelId === modelId)) {
      setModelId(filteredModels[0]!.modelId);
      return;
    }
    if (isLocalWanGp && filteredModels.length === 0 && !modelId.trim()) {
      const fallback = mediaKind === 'video' ? defaultWangpVideoModel : defaultWangpImageModel;
      if (fallback) setModelId(fallback);
    }
  }, [
    defaultWangpImageModel,
    defaultWangpVideoModel,
    filteredModels,
    isLocalWanGp,
    mediaKind,
    modelId,
  ]);

  const handleDiscover = async () => {
    if (!isDesktopHost()) return;
    setBusy(true);
    setError(null);
    try {
      const snap = await discoverDesktopPersonalGeneration(selectedProviderId);
      setDiscoveryByProvider((prev) => ({ ...prev, [selectedProviderId]: snap }));
      const first = snap.models.find((m) => m.mediaKind === mediaKind) ?? snap.models[0];
      if (first) {
        setMediaKind(first.mediaKind);
        setModelId(first.modelId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Discovery failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleCaptureFrame = async () => {
    if (!onCaptureMonitorFrame) return;
    setBusy(true);
    setError(null);
    try {
      const frame = await onCaptureMonitorFrame();
      if (frame) {
        setCapturedFrame(frame);
        setStartImageRef(frame.refId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not capture Program Monitor frame.');
    } finally {
      setBusy(false);
    }
  };

  const resolveParsedSeed = (): number | undefined => {
    const trimmed = seedInput.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    return Number.isInteger(num) && num >= 0 && num <= MAX_UINT32_SEED ? num : undefined;
  };

  const handleGenerateOrQuote = async () => {
    if (!isDesktopHost() || !prompt.trim()) return;
    if (blockedByLocalOnly) {
      setError(
        isLocalWanGp
          ? 'Local-only privacy mode blocks LAN WanGP bridges. Switch WanGP to loopback (127.0.0.1 / localhost) or turn off Local-only mode.'
          : 'Local-only privacy mode blocks remote generation providers (Runway / Kling).',
      );
      return;
    }
    const rawSeed = seedInput.trim();
    if (rawSeed.length > 0 && resolveParsedSeed() === undefined) {
      setError(`Seed must be an integer between 0 and ${MAX_UINT32_SEED}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const targetModel =
        modelId.trim() ||
        filteredModels[0]?.modelId ||
        (selectedProviderId === 'wangp'
          ? mediaKind === 'video'
            ? defaultWangpVideoModel || 'wan2.1-t2v'
            : defaultWangpImageModel || 'flux'
          : selectedProviderId === 'runway'
            ? 'gen4_turbo'
            : 'kling-v2-1');
      const preset = WANGP_RESOLUTION_PRESETS.find((p) => p.value === resolution);
      const seed = resolveParsedSeed();
      const quoted = await quoteDesktopPersonalGeneration({
        projectId,
        ...(approvedRootId ? { approvedRootId } : {}),
        providerId: selectedProviderId,
        modelId: targetModel,
        mediaKind,
        prompt: prompt.trim(),
        ...(mediaKind === 'video' ? { durationSeconds } : {}),
        aspectRatio: isLocalWanGp ? (preset?.aspect ?? '16:9') : aspectRatio,
        ...(isLocalWanGp ? { resolution } : {}),
        ...(isLocalWanGp && seed !== undefined ? { seed } : {}),
        ...(isLocalWanGp && startImageRef ? { startImageRef } : {}),
      });

      // Local 0-credit WanGP jobs bypass the paid-credit approval modal after `wangp_validate` preflight succeeds.
      if (
        isLocalWanGp &&
        quoted.quote.known &&
        quoted.quote.estimatedCredits === 0 &&
        quoted.quote.blocksCharge === false
      ) {
        await submitDesktopPersonalGeneration({
          durableJobId: quoted.durableJobId,
          projectId,
          approvedRootId: quoted.approvedRootId ?? approvedRootId ?? 'default-library',
          providerId: 'wangp',
          accountRefId: quoted.accountRefId,
          connectionGeneration: quoted.connectionGeneration,
          modelId: quoted.modelId,
          mediaKind: quoted.mediaKind,
          prompt: quoted.prompt,
          ...(quoted.durationSeconds !== undefined
            ? { durationSeconds: quoted.durationSeconds }
            : {}),
          ...(quoted.aspectRatio ? { aspectRatio: quoted.aspectRatio } : {}),
          ...(quoted.resolution ? { resolution: quoted.resolution } : {}),
          ...(quoted.seed !== undefined ? { seed: quoted.seed } : {}),
          ...(quoted.startImageRef ? { startImageRef: quoted.startImageRef } : {}),
          quoteId: quoted.quote.quoteId,
          estimatedCredits: 0,
          pricingSource: 'free-local',
          blocksCharge: false,
          approvalDigest: quoted.approvalDigest,
        });
        await refreshJobs();
        return;
      }

      setPendingQuote(quoted);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preflight failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveSubmit = async (approvalDigest: string) => {
    if (!pendingQuote) return;
    setBusy(true);
    setError(null);
    try {
      await submitDesktopPersonalGeneration({
        durableJobId: pendingQuote.durableJobId,
        projectId,
        approvedRootId: pendingQuote.approvedRootId ?? approvedRootId ?? 'default-library',
        providerId: pendingQuote.providerId,
        accountRefId: pendingQuote.accountRefId,
        connectionGeneration: pendingQuote.connectionGeneration,
        modelId: pendingQuote.modelId,
        mediaKind: pendingQuote.mediaKind,
        prompt: pendingQuote.prompt,
        ...(pendingQuote.durationSeconds !== undefined
          ? { durationSeconds: pendingQuote.durationSeconds }
          : {}),
        ...(pendingQuote.aspectRatio ? { aspectRatio: pendingQuote.aspectRatio } : {}),
        ...(pendingQuote.resolution ? { resolution: pendingQuote.resolution } : {}),
        ...(pendingQuote.seed !== undefined ? { seed: pendingQuote.seed } : {}),
        ...(pendingQuote.startImageRef ? { startImageRef: pendingQuote.startImageRef } : {}),
        ...(pendingQuote.quote.known
          ? {
              quoteId: pendingQuote.quote.quoteId,
              estimatedCredits: pendingQuote.quote.estimatedCredits,
              ...(pendingQuote.quote.pricingSource
                ? { pricingSource: pendingQuote.quote.pricingSource }
                : {}),
              blocksCharge: false,
            }
          : {}),
        approvalDigest,
      });
      setPendingQuote(null);
      await refreshJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submission failed.');
    } finally {
      setBusy(false);
    }
  };

  const activeProviderEntry = loadedProviders.find((p) => p.providerId === selectedProviderId);
  const activeAccountEntry = activeProviderEntry?.accounts.find(
    (a) => a.accountRefId === activeProviderEntry.activeAccountRefId,
  );

  const imageChoices = useMemo(() => {
    const list = [...libraryImageAssets];
    if (capturedFrame && !list.some((item) => item.refId === capturedFrame.refId)) {
      list.unshift(capturedFrame);
    }
    return list;
  }, [capturedFrame, libraryImageAssets]);

  const approvalSummary: GenerationApprovalSummary | undefined = pendingQuote
    ? {
        approvalDigest: pendingQuote.approvalDigest,
        providerLabel: providerLabel(pendingQuote.providerId),
        accountLabel: activeAccountEntry?.workspaceLabel ?? pendingQuote.accountRefId,
        destinationRootLabel: approvedRootId ?? 'Default Asset Library',
        modelLabel: pendingQuote.modelId,
        mediaKind: pendingQuote.mediaKind,
        inputFileLabels: pendingQuote.startImageRef ? ['Start Frame'] : [],
        count: 1,
        durationLabel:
          pendingQuote.durationSeconds !== undefined
            ? `${pendingQuote.durationSeconds}s`
            : undefined,
        resolutionLabel: pendingQuote.resolution ?? pendingQuote.aspectRatio,
        estimatedCostLabel: pendingQuote.quote.known
          ? `${pendingQuote.quote.estimatedCredits} ${pendingQuote.quote.unitLabel}`
          : undefined,
        priceKnown: pendingQuote.quote.known,
        eligibleBalanceLabel:
          activeDiscovery?.eligibleBalanceKnown &&
          activeDiscovery.eligibleBalanceUnits !== undefined
            ? `${activeDiscovery.eligibleBalanceUnits} ${activeDiscovery.balanceUnitLabel ?? 'credits'}`
            : activeAccountEntry?.creditSummary,
        quoteAgeLabel: 'Just quoted',
        cancellationChargeDisclosure:
          pendingQuote.providerId === 'wangp'
            ? 'Runs locally on your GPU at 0 credit cost.'
            : 'Cancelling or stopping tracking after remote submission does not guarantee a provider credit refund.',
      }
    : undefined;

  if (availableTabs.length === 0) {
    if (!standalone) return null;
    return (
      <section
        className="pa-gen-studio"
        data-testid="pa-generation-studio-empty"
        aria-label="Visual Generation Studio"
      >
        <div className="pa-gen-empty">
          <p>
            No visual generator is enabled yet. Enable the local <strong>WanGP</strong> bridge (0
            credits, RTX GPU) or connect a personal Runway/Kling account in Settings.
          </p>
          {onOpenLocalBridgesSettings && (
            <div>
              <button
                type="button"
                className="pa-gen-primary-btn"
                data-testid="pa-gen-open-settings-btn"
                onClick={onOpenLocalBridgesSettings}
              >
                Open Local Bridges Settings
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      className="pa-gen-studio"
      data-testid="pa-generation-studio"
      aria-label="AI Generation Studio"
    >
      <div className="pa-gen-studio-head">
        <div
          className="pa-gen-provider-pills"
          role="tablist"
          aria-label="Available generation providers"
        >
          {availableTabs.map((entry) => {
            const active = entry.providerId === selectedProviderId;
            return (
              <button
                key={entry.providerId}
                type="button"
                role="tab"
                aria-selected={active}
                className={`pa-gen-provider-pill${active ? ' is-active' : ''}`}
                data-testid={`pa-gen-select-${entry.providerId}`}
                onClick={() => setSelectedProviderId(entry.providerId)}
              >
                <ProviderLogo providerId={entry.providerId} size={15} />
                <span>{entry.displayName}</span>
              </button>
            );
          })}
          {isLocalWanGp && <span className="pa-gen-badge">0 credits · Local GPU</span>}
        </div>
        <button
          type="button"
          className="pa-gen-secondary-btn"
          disabled={busy}
          data-testid="pa-gen-discover-btn"
          onClick={() => void handleDiscover()}
        >
          {busy ? 'Loading…' : 'Sync models'}
        </button>
      </div>

      <div className="pa-gen-row">
        <label className="pa-gen-field">
          <span>Media</span>
          <select
            value={mediaKind}
            onChange={(e) => setMediaKind(e.target.value as 'video' | 'image')}
            aria-label="Media kind"
            data-testid="pa-gen-media-kind"
          >
            <option value="video">{isLocalWanGp ? 'Video (T2V / I2V)' : 'Video'}</option>
            <option value="image">{isLocalWanGp ? 'Image (T2I / Edit)' : 'Image'}</option>
          </select>
        </label>
        <label className="pa-gen-field">
          <span>Model</span>
          {filteredModels.length > 0 ? (
            <select
              value={modelId}
              dir="ltr"
              onChange={(e) => setModelId(e.target.value)}
              aria-label="Generation model"
              data-testid="pa-gen-model-select"
            >
              {filteredModels.map((m) => (
                <option key={m.modelId} value={m.modelId}>
                  {m.displayName}
                  {m.isTemplate ? ' (template)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              dir="ltr"
              value={modelId}
              placeholder={
                selectedProviderId === 'wangp'
                  ? mediaKind === 'video'
                    ? 'wan2.1-t2v'
                    : 'flux'
                  : selectedProviderId === 'runway'
                    ? 'gen4_turbo'
                    : 'kling-v2-1'
              }
              onChange={(e) => setModelId(e.target.value)}
              aria-label="Generation model"
              data-testid="pa-gen-model-input"
            />
          )}
        </label>
        {mediaKind === 'video' && (
          <label className="pa-gen-field">
            <span>Duration (s)</span>
            <select
              value={String(durationSeconds)}
              onChange={(e) => setDurationSeconds(Number(e.target.value))}
              aria-label="Duration seconds"
              data-testid="pa-gen-duration"
            >
              {(isLocalWanGp ? WANGP_DURATION_OPTIONS : [5, 10]).map((sec) => (
                <option key={sec} value={String(sec)}>
                  {sec}s
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="pa-gen-field">
          <span>{isLocalWanGp ? 'Resolution / Aspect' : 'Aspect'}</span>
          {isLocalWanGp ? (
            <select
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
              aria-label="Resolution preset"
              data-testid="pa-gen-resolution"
            >
              {WANGP_RESOLUTION_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
            </select>
          ) : (
            <select
              value={aspectRatio}
              onChange={(e) => setAspectRatio(e.target.value)}
              aria-label="Aspect ratio"
            >
              <option value="1280:720">16:9 (1280×720)</option>
              <option value="720:1280">9:16 (720×1280)</option>
              <option value="1024:1024">1:1 (1024×1024)</option>
            </select>
          )}
        </label>
        {isLocalWanGp && (
          <label className="pa-gen-field">
            <span>Seed (optional)</span>
            <input
              type="text"
              dir="ltr"
              inputMode="numeric"
              value={seedInput}
              placeholder="Random"
              aria-label="Seed"
              data-testid="pa-gen-seed"
              onChange={(e) => {
                const digits = e.target.value.replaceAll(/[^\d]/gu, '');
                if (digits === '') {
                  setSeedInput('');
                  return;
                }
                const parsed = Number(digits);
                setSeedInput(
                  Number.isFinite(parsed) && parsed > MAX_UINT32_SEED
                    ? String(MAX_UINT32_SEED)
                    : digits,
                );
              }}
            />
          </label>
        )}
      </div>

      {isLocalWanGp && (
        <div className="pa-gen-frame-picker">
          <label className="pa-gen-field">
            <span>Start Frame / Reference Image (optional)</span>
            <select
              value={startImageRef}
              onChange={(e) => setStartImageRef(e.target.value)}
              aria-label="Start frame or reference image"
              data-testid="pa-gen-start-frame"
            >
              <option value="">None (Text-to-{mediaKind === 'video' ? 'Video' : 'Image'})</option>
              {imageChoices.map((img) => (
                <option key={img.refId} value={img.refId}>
                  {img.label}
                </option>
              ))}
            </select>
          </label>
          {onCaptureMonitorFrame && (
            <button
              type="button"
              className="pa-gen-secondary-btn"
              disabled={busy}
              data-testid="pa-gen-capture-frame-btn"
              onClick={() => void handleCaptureFrame()}
            >
              Use Monitor Frame
            </button>
          )}
        </div>
      )}

      <div className="pa-gen-prompt-row">
        <textarea
          dir="auto"
          rows={2}
          value={prompt}
          placeholder="Describe the shot or image to generate (EN / فارسی)…"
          aria-label="Generation prompt"
          data-testid="pa-gen-prompt"
          onChange={(e) => setPrompt(e.target.value)}
        />
        <button
          type="button"
          className="pa-gen-primary-btn"
          data-testid={isLocalWanGp ? 'pa-gen-local-btn' : 'pa-gen-quote-btn'}
          disabled={busy || blockedByLocalOnly || prompt.trim().length === 0}
          onClick={() => void handleGenerateOrQuote()}
        >
          {isLocalWanGp ? 'Generate Locally (0 credits)' : 'Quote & Approve'}
        </button>
      </div>

      {blockedByLocalOnly && (
        <div className="pa-gen-error" role="alert" dir="auto" data-testid="pa-gen-privacy-block">
          {isLocalWanGp
            ? 'Local-only privacy mode blocks LAN WanGP bridges. Use a loopback address (127.0.0.1 / localhost) or turn off Local-only mode.'
            : 'Local-only privacy mode blocks remote generation providers (Runway / Kling).'}
        </div>
      )}

      {error && (
        <div className="pa-gen-error" role="alert" dir="auto" data-testid="pa-gen-error">
          {error}
        </div>
      )}

      {jobs.length > 0 && (
        <div className="pa-gen-jobs-list">
          {jobs.slice(0, 6).map((job) => {
            if (job.providerId === 'wangp') {
              const active =
                job.phase === 'queued' ||
                job.phase === 'submitting' ||
                job.phase === 'polling' ||
                job.phase === 'downloading';
              const verifiedAssetId = job.importedOutputs[0]?.libraryAssetId;
              const pct =
                job.progressPercent !== undefined && Number.isFinite(job.progressPercent)
                  ? Math.max(0, Math.min(100, Math.round(job.progressPercent)))
                  : undefined;
              return (
                <article
                  key={job.durableJobId}
                  className="pa-gen-local-job"
                  data-testid={`wangp-job-${job.durableJobId}`}
                  data-job-phase={job.phase}
                >
                  <div className="pa-gen-local-job-head">
                    <span className="pa-gen-local-job-title" dir="auto">
                      WanGP · {job.modelId} ({job.mediaKind})
                    </span>
                    <span className="pa-gen-badge">
                      {pct !== undefined ? `${job.phase} · ${pct}%` : job.phase}
                    </span>
                  </div>
                  {active && pct !== undefined && (
                    <div className="pa-gen-local-progress" aria-label={`Progress ${pct}%`}>
                      <span style={{ width: `${pct}%` }} />
                    </div>
                  )}
                  {job.safeError && (
                    <div className="pa-gen-error" role="alert" dir="auto">
                      {job.safeError}
                    </div>
                  )}
                  <div className="pa-gen-local-job-actions">
                    {active && (
                      <button
                        type="button"
                        className="pa-gen-secondary-btn"
                        data-testid="pa-gen-cancel-gpu-btn"
                        onClick={() => {
                          void cancelDesktopPersonalGenerationJob(job.durableJobId, 'cancel').then(
                            () => refreshJobs(),
                          );
                        }}
                      >
                        Cancel GPU Job
                      </button>
                    )}
                    {job.phase === 'completed' && verifiedAssetId && (
                      <>
                        <button
                          type="button"
                          className="pa-gen-primary-btn"
                          data-testid="pa-gen-reveal-library-btn"
                          onClick={() => onRevealLibraryAsset?.(verifiedAssetId)}
                        >
                          Reveal in Library
                        </button>
                        {onPlaceOnTimeline && (
                          <button
                            type="button"
                            className="pa-gen-secondary-btn"
                            data-testid="pa-gen-place-timeline-btn"
                            onClick={() => onPlaceOnTimeline(verifiedAssetId)}
                          >
                            Place on Timeline
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </article>
              );
            }

            const view: GenerationJobRecoveryView = {
              durableJobId: job.durableJobId,
              label: `${providerLabel(job.providerId)} · ${job.modelId} (${job.mediaKind})`,
              phase: job.phase,
              progressPercent: job.progressPercent,
              libraryAssetId: job.importedOutputs[0]?.libraryAssetId,
              canCancel: job.phase === 'queued' || job.phase === 'polling',
              canStopTracking: job.phase === 'polling' || job.phase === 'uncertain-send',
              canRetryDownload: job.phase === 'failed' && job.providerTaskRef !== undefined,
              safeError: job.safeError,
            };
            return (
              <GenerationJobRecoveryBar
                key={job.durableJobId}
                job={view}
                onCancelJob={(id) => {
                  void cancelDesktopPersonalGenerationJob(id, 'cancel').then(() => refreshJobs());
                }}
                onStopTracking={(id) => {
                  void cancelDesktopPersonalGenerationJob(id, 'stop-tracking').then(() =>
                    refreshJobs(),
                  );
                }}
                onRetryDownload={(id) => {
                  void retryDesktopPersonalGenerationDownload(id).then(() => refreshJobs());
                }}
                onRevealInLibrary={(assetId) => onRevealLibraryAsset?.(assetId)}
                onPlaceOnTimeline={onPlaceOnTimeline}
              />
            );
          })}
        </div>
      )}

      <GenerationApprovalDialog
        open={pendingQuote !== null}
        summary={approvalSummary}
        errorMessage={
          pendingQuote && !pendingQuote.quote.known ? pendingQuote.quote.reason : undefined
        }
        onApprove={(digest) => void handleApproveSubmit(digest)}
        onCancel={() => setPendingQuote(null)}
      />
    </section>
  );
}
