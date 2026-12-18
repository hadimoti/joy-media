import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cancelDesktopPersonalGenerationJob,
  discoverDesktopPersonalGeneration,
  isDesktopHost,
  listDesktopPersonalGenerationJobs,
  quoteDesktopPersonalGeneration,
  retryDesktopPersonalGenerationDownload,
  submitDesktopPersonalGeneration,
  type DesktopPersonalGenerationDiscovery,
  type DesktopPersonalGenerationJob,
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
import './PersonalGenerationStudio.css';

export interface PersonalGenerationStudioProps {
  readonly projectId: string;
  readonly approvedRootId?: string | undefined;
  readonly providers: readonly DesktopPersonalProviderEntry[];
  readonly onRevealLibraryAsset?: ((libraryAssetId: string) => void) | undefined;
  readonly onPlaceOnTimeline?: ((libraryAssetId: string) => void) | undefined;
}

export function PersonalGenerationStudio({
  projectId,
  approvedRootId,
  providers,
  onRevealLibraryAsset,
  onPlaceOnTimeline,
}: PersonalGenerationStudioProps) {
  const connectedProviders = useMemo(
    () => providers.filter((p) => p.status === 'connected'),
    [providers],
  );
  const [selectedProviderId, setSelectedProviderId] = useState<'runway' | 'kling'>(
    connectedProviders[0]?.providerId ?? 'runway',
  );
  const [mediaKind, setMediaKind] = useState<'video' | 'image'>('video');
  const [discoveryByProvider, setDiscoveryByProvider] = useState<
    Partial<Record<'runway' | 'kling', DesktopPersonalGenerationDiscovery>>
  >({});
  const [modelId, setModelId] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(5);
  const [aspectRatio, setAspectRatio] = useState('1280:720');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingQuote, setPendingQuote] = useState<DesktopPersonalGenerationQuote | null>(null);
  const [jobs, setJobs] = useState<readonly DesktopPersonalGenerationJob[]>([]);

  useEffect(() => {
    if (
      connectedProviders.length > 0 &&
      !connectedProviders.some((p) => p.providerId === selectedProviderId)
    ) {
      setSelectedProviderId(connectedProviders[0]!.providerId);
    }
  }, [connectedProviders, selectedProviderId]);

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
    if (!isDesktopHost()) return;
    const hasActive = jobs.some(
      (j) =>
        j.phase === 'queued' ||
        j.phase === 'submitting' ||
        j.phase === 'polling' ||
        j.phase === 'downloading' ||
        j.phase === 'importing',
    );
    if (!hasActive) return;
    const timer = window.setInterval(() => {
      void refreshJobs();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [jobs, refreshJobs]);

  const activeDiscovery = discoveryByProvider[selectedProviderId];
  const filteredModels = useMemo(
    () => (activeDiscovery?.models ?? []).filter((m) => m.mediaKind === mediaKind),
    [activeDiscovery, mediaKind],
  );

  useEffect(() => {
    if (filteredModels.length > 0 && !filteredModels.some((m) => m.modelId === modelId)) {
      setModelId(filteredModels[0]!.modelId);
    }
  }, [filteredModels, modelId]);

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

  const handleQuote = async () => {
    if (!isDesktopHost() || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const targetModel =
        modelId.trim() ||
        filteredModels[0]?.modelId ||
        (selectedProviderId === 'runway' ? 'gen4_turbo' : 'kling-v2-1');
      const quoted = await quoteDesktopPersonalGeneration({
        projectId,
        ...(approvedRootId ? { approvedRootId } : {}),
        providerId: selectedProviderId,
        modelId: targetModel,
        mediaKind,
        prompt: prompt.trim(),
        ...(mediaKind === 'video' ? { durationSeconds } : {}),
        aspectRatio,
      });
      setPendingQuote(quoted);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Quote failed.');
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
        approvedRootId: approvedRootId ?? 'default-library',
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
        ...(pendingQuote.quote.known
          ? {
              quoteId: pendingQuote.quote.quoteId,
              estimatedCredits: pendingQuote.quote.estimatedCredits,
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

  const activeProviderEntry = providers.find((p) => p.providerId === selectedProviderId);
  const activeAccountEntry = activeProviderEntry?.accounts.find(
    (a) => a.accountRefId === activeProviderEntry.activeAccountRefId,
  );

  const approvalSummary: GenerationApprovalSummary | undefined = pendingQuote
    ? {
        approvalDigest: pendingQuote.approvalDigest,
        providerLabel: pendingQuote.providerId === 'runway' ? 'Runway' : 'Kling',
        accountLabel: activeAccountEntry?.workspaceLabel ?? pendingQuote.accountRefId,
        destinationRootLabel: approvedRootId ?? 'Default Asset Library',
        modelLabel: pendingQuote.modelId,
        mediaKind: pendingQuote.mediaKind,
        inputFileLabels: [],
        count: 1,
        durationLabel:
          pendingQuote.durationSeconds !== undefined
            ? `${pendingQuote.durationSeconds}s`
            : undefined,
        resolutionLabel: pendingQuote.aspectRatio,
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
          'Cancelling or stopping tracking after remote submission does not guarantee a provider credit refund.',
      }
    : undefined;

  if (connectedProviders.length === 0) return null;

  return (
    <section
      className="pa-gen-studio"
      data-testid="pa-generation-studio"
      aria-label="Personal AI Generation Studio"
    >
      <div className="pa-gen-studio-head">
        <div
          className="pa-gen-provider-pills"
          role="tablist"
          aria-label="Connected personal providers"
        >
          {connectedProviders.map((entry) => {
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
          >
            <option value="video">Video</option>
            <option value="image">Image</option>
          </select>
        </label>
        <label className="pa-gen-field">
          <span>Model</span>
          {filteredModels.length > 0 ? (
            <select
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              aria-label="Generation model"
            >
              {filteredModels.map((m) => (
                <option key={m.modelId} value={m.modelId}>
                  {m.displayName}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={modelId}
              placeholder={selectedProviderId === 'runway' ? 'gen4_turbo' : 'kling-v2-1'}
              onChange={(e) => setModelId(e.target.value)}
              aria-label="Generation model"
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
            >
              <option value="5">5s</option>
              <option value="10">10s</option>
            </select>
          </label>
        )}
        <label className="pa-gen-field">
          <span>Aspect</span>
          <select
            value={aspectRatio}
            onChange={(e) => setAspectRatio(e.target.value)}
            aria-label="Aspect ratio"
          >
            <option value="1280:720">16:9 (1280×720)</option>
            <option value="720:1280">9:16 (720×1280)</option>
            <option value="1024:1024">1:1 (1024×1024)</option>
          </select>
        </label>
      </div>

      <div className="pa-gen-prompt-row">
        <textarea
          dir="auto"
          rows={2}
          value={prompt}
          placeholder="Describe the shot or image to generate (EN / فارسی)…"
          aria-label="Generation prompt"
          onChange={(e) => setPrompt(e.target.value)}
        />
        <button
          type="button"
          className="pa-gen-primary-btn"
          data-testid="pa-gen-quote-btn"
          disabled={busy || prompt.trim().length === 0}
          onClick={() => void handleQuote()}
        >
          Quote &amp; Approve
        </button>
      </div>

      {error && (
        <div className="pa-gen-error" role="alert" dir="auto">
          {error}
        </div>
      )}

      {jobs.length > 0 && (
        <div className="pa-gen-jobs-list">
          {jobs.slice(0, 6).map((job) => {
            const view: GenerationJobRecoveryView = {
              durableJobId: job.durableJobId,
              label: `${job.providerId === 'runway' ? 'Runway' : 'Kling'} · ${job.modelId} (${job.mediaKind})`,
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
