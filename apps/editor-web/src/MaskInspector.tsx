import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_VISION_MODEL_CATALOG,
  trackPlanarQuadSequence,
  trackPointSequence,
  type PlanarQuad,
  type PortraitMatteTier,
  type RationalFrameRate,
  type TrackerFrame,
  type VisionModelCatalogEntry,
} from '@joy-media/visual-effects';
import type { BrowserJob, BrowserWorker } from './control-plane-client.js';
import { BrowserControlPlaneClient } from './control-plane-client.js';
import { BoundedPollingLoop } from './bounded-polling.js';
import { InspectorSliderRow } from './components/InspectorSliderRow.js';
import {
  useTransientPropertyControl,
  type TransientControlAdapter,
} from './components/PropertyControlAdapters.js';
import { useNumberScrub } from './components/useNumberScrub.js';
import {
  AiEffectIcon,
  CloseIcon,
  MaskIcon,
  PointAddIcon,
  PointSubtractIcon,
  SelectionBoxIcon,
  SubjectIcon,
  TrackMaskIcon,
  TrashIcon,
} from './icons.js';
import {
  maskJobPayload,
  type LocalMotionTrackSettings,
  type MaskSettings,
  type MaskTarget,
  type MotionTrackKeyframeEntry,
} from './masking.js';
import {
  inspectMaskVisionModelInventory,
  verifyWorkerModelAgainstCatalog,
  visionModelStateBadge,
} from './mask-model-status.js';

export interface LocalMotionTrackRequest {
  readonly mode: 'point' | 'planar';
  readonly direction: 'forward' | 'backward' | 'both';
  readonly seedPoint: { readonly x: number; readonly y: number };
  readonly seedQuad: PlanarQuad;
  readonly seedTimeUs?: number;
  readonly frameRate?: RationalFrameRate;
}

export interface LocalMotionTrackResult {
  readonly status: 'completed' | 'canceled';
  readonly keyframes: readonly MotionTrackKeyframeEntry[];
}

export interface MaskInspectorProps {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly target: MaskTarget;
  readonly settings: MaskSettings;
  readonly onChange: (next: MaskSettings) => void;
  readonly onApplyResult: (
    job: BrowserJob,
    current: () => MaskSettings | undefined,
  ) => Promise<string | undefined>;
  readonly onClear: () => void;
  readonly client?: BrowserControlPlaneClient;
  readonly modelCatalog?: readonly VisionModelCatalogEntry[];
  readonly trackFrames?: readonly TrackerFrame[];
  readonly frameRate?: RationalFrameRate;
  readonly onTrackMotion?: (
    request: LocalMotionTrackRequest,
    signal: AbortSignal,
  ) => Promise<LocalMotionTrackResult>;
  /** 4B-06: Use concise runtime status + deep link to Settings -> Local Models & Runtimes inside contextual accordion. */
  readonly compactRuntimeStatus?: boolean;
  readonly onOpenRuntimeSettings?: (pendingTaskIntent: string) => void;
}

export type MaskRuntimeState = 'ready' | 'source-missing' | 'model-missing' | 'offline';

export interface MaskRuntimeStatus {
  readonly state: MaskRuntimeState;
  readonly label: string;
  readonly title: string;
}

/** Keep the Inspector's idea of a live Worker consistent with the Audio workspace. */
export const MASK_WORKER_FRESHNESS_MS = 35_000;

function freshPairedWorkers(
  workers: readonly BrowserWorker[],
  nowMs: number,
): readonly BrowserWorker[] {
  return workers.filter(
    (worker) =>
      worker.paired &&
      !worker.revoked &&
      worker.lastSeenAt !== undefined &&
      nowMs - worker.lastSeenAt >= 0 &&
      nowMs - worker.lastSeenAt < MASK_WORKER_FRESHNESS_MS,
  );
}

/**
 * Providers stay selectable on legacy Workers without an inventory. Once a
 * current Worker reports inventory, however, the inspector must not imply a
 * missing model can execute locally.
 */
export function maskProviderReady(
  provider: Exclude<MaskSettings['provider'], 'auto'>,
  workers: readonly BrowserWorker[],
  nowMs = Date.now(),
  catalog: readonly VisionModelCatalogEntry[] = DEFAULT_VISION_MODEL_CATALOG,
): boolean {
  const catalogEntry = catalog.find((entry) => entry.modelId === provider);
  if (catalogEntry?.revoked === true) return false;
  const current = freshPairedWorkers(workers, nowMs);
  const inventories = current
    .map((worker) => worker.modelInventory)
    .filter(
      (inventory): inventory is NonNullable<BrowserWorker['modelInventory']> =>
        inventory !== undefined,
    );
  if (inventories.length === 0) return true;
  return inventories.some((inventory) => {
    const item = inventory.models.find((model) => model.modelId === provider);
    return verifyWorkerModelAgainstCatalog(item, catalogEntry) === 'ready';
  });
}

/**
 * A paired record is not evidence of a usable local runtime. A Worker must
 * have checked in recently, advertise the exact image/video capability, and
 * hold the selected source asset before the destructive-looking actions can
 * become enabled.
 */
export function maskRuntimeStatus(
  target: Pick<MaskTarget, 'kind' | 'assetId'>,
  workers: readonly BrowserWorker[],
  nowMs = Date.now(),
): MaskRuntimeStatus {
  const capability = target.kind === 'image' ? 'mask.image' : 'mask.video';
  const alternateCapability = target.kind === 'image' ? 'mask.video' : 'mask.image';
  const pairedWorkers = workers.filter((worker) => worker.paired && !worker.revoked);
  const onlineWorkers = freshPairedWorkers(workers, nowMs);
  const capableWorkers = onlineWorkers.filter((worker) => worker.capabilities.includes(capability));
  const readyWorker = capableWorkers.find(
    (worker) =>
      worker.holdsAllLocalAssets === true || (worker.localAssetIds ?? []).includes(target.assetId),
  );

  if (readyWorker !== undefined) {
    const label = target.kind === 'image' ? 'Photo ready' : 'Video ready';
    return { state: 'ready', label, title: 'The selected source is ready on this device.' };
  }
  if (capableWorkers.length > 0) {
    return {
      state: 'source-missing',
      label: 'Source missing',
      title: 'The selected source is not available on this device.',
    };
  }
  if (onlineWorkers.some((worker) => worker.capabilities.includes(alternateCapability))) {
    const label =
      target.kind === 'image'
        ? 'Video tracking ready · add image model'
        : 'Photo masks ready · add SAM 2';
    return { state: 'model-missing', label, title: label };
  }
  if (onlineWorkers.length > 0) {
    const label = target.kind === 'image' ? 'Add image masking model' : 'Add SAM 2 video tracking';
    return { state: 'model-missing', label, title: label };
  }
  return {
    state: 'offline',
    label: 'Local device offline',
    title:
      pairedWorkers.length > 0
        ? 'The paired device is not online.'
        : 'Connect a local device to enable masking.',
  };
}

export function MaskInspector({
  projectId,
  projectTitle,
  target,
  settings,
  onChange,
  onApplyResult,
  onClear,
  client: suppliedClient,
  modelCatalog = DEFAULT_VISION_MODEL_CATALOG,
  trackFrames,
  frameRate,
  onTrackMotion,
  compactRuntimeStatus = false,
  onOpenRuntimeSettings,
}: MaskInspectorProps) {
  const client = useMemo(() => suppliedClient ?? new BrowserControlPlaneClient(), [suppliedClient]);
  const [workers, setWorkers] = useState<readonly BrowserWorker[]>([]);
  const [runtimeError, setRuntimeError] = useState<string | undefined>(undefined);
  const [running, setRunning] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [trackingBusy, setTrackingBusy] = useState(false);
  const [pointDraft, setPointDraft] = useState({ x: 0.5, y: 0.5 });
  const [pointLabel, setPointLabel] = useState<'foreground' | 'background'>('foreground');
  const appliedJobRef = useRef<string | undefined>(
    settings.lastJob?.resultAssetId === undefined ? undefined : settings.lastJob.id,
  );
  const settingsRef = useRef(settings);
  const callbacksRef = useRef({ onChange, onApplyResult });
  const scopeRef = useRef<object>({});
  const cancelGenerationRef = useRef(0);
  const cancelPendingRef = useRef(false);
  const trackAbortRef = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => {
    const scope = {};
    scopeRef.current = scope;
    appliedJobRef.current = undefined;
    cancelPendingRef.current = false;
    trackAbortRef.current?.abort();
    trackAbortRef.current = undefined;
    setRunning(false);
    setCanceling(false);
    setTrackingBusy(false);
    setRuntimeError(undefined);
    return () => {
      if (scopeRef.current === scope) scopeRef.current = {};
      trackAbortRef.current?.abort();
      trackAbortRef.current = undefined;
    };
  }, [projectId, target.targetId, target.assetId, target.kind, target.objectId, target.clipId]);

  useLayoutEffect(() => {
    settingsRef.current = settings;
    callbacksRef.current = { onChange, onApplyResult };
    if (settings.lastJob?.resultAssetId !== undefined) appliedJobRef.current = settings.lastJob.id;
  }, [onApplyResult, onChange, settings]);

  const refreshWorkers = useCallback(async () => {
    try {
      setWorkers(await client.workers());
      setRuntimeError(undefined);
    } catch (error) {
      setRuntimeError(error instanceof Error ? error.message : 'Local service status unavailable');
      throw error;
    }
  }, [client]);

  useEffect(() => {
    const polling = new BoundedPollingLoop(refreshWorkers);
    const syncVisibility = () => {
      void polling.setVisible(document.visibilityState === 'visible').catch(() => undefined);
    };
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
    polling.start();
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      polling.stop();
    };
  }, [refreshWorkers]);

  const runtime = maskRuntimeStatus(target, workers);
  const runtimeState = runtime.state;
  const modelInventoryStatus = useMemo(
    () =>
      inspectMaskVisionModelInventory(workers, MASK_WORKER_FRESHNESS_MS, Date.now(), modelCatalog),
    [workers, modelCatalog],
  );
  const providerReady =
    settings.provider === 'auto'
      ? true
      : maskProviderReady(settings.provider, workers, undefined, modelCatalog);
  const autoNeedsSam =
    settings.provider === 'auto' && ['prompt', 'points', 'box'].includes(settings.selection.mode);
  const autoSamReady =
    maskProviderReady('sam2-grounded', workers, undefined, modelCatalog) ||
    maskProviderReady('sam3', workers, undefined, modelCatalog);

  useEffect(() => {
    const jobId = settings.lastJob?.id;
    if (jobId === undefined || settings.lastJob?.resultAssetId !== undefined) return;
    const scope = scopeRef.current;
    let cancelled = false;
    const pollingRef: { current?: BoundedPollingLoop } = {};
    const poll = async () => {
      try {
        const job = (await client.jobs(projectId)).find((candidate) => candidate.id === jobId);
        if (
          cancelled ||
          scopeRef.current !== scope ||
          job === undefined ||
          settingsRef.current.lastJob?.id !== jobId ||
          cancelPendingRef.current ||
          settingsRef.current.lastJob.state === 'canceled'
        )
          return;
        const current = settingsRef.current;
        const next: MaskSettings = {
          ...current,
          lastJob: {
            id: job.id,
            state: job.state,
            progress: job.progress,
            ...(job.error === undefined ? {} : { error: job.error }),
            ...(current.lastJob?.resultAssetId === undefined
              ? {}
              : { resultAssetId: current.lastJob.resultAssetId }),
          },
        };
        if (
          current.lastJob?.state !== next.lastJob?.state ||
          current.lastJob?.progress !== next.lastJob?.progress ||
          current.lastJob?.error !== next.lastJob?.error
        )
          callbacksRef.current.onChange(next);
        if (
          job.state === 'completed' &&
          job.derivative !== undefined &&
          !cancelPendingRef.current &&
          appliedJobRef.current !== job.id
        ) {
          appliedJobRef.current = job.id;
          // The apply callback writes the imported result and the link in one project update. A second change
          // from here would rebuild the project from a render that predates it and drop the link.
          const cancelGeneration = cancelGenerationRef.current;
          await callbacksRef.current.onApplyResult(job, () => {
            const latest = settingsRef.current;
            return scopeRef.current === scope &&
              !cancelPendingRef.current &&
              cancelGenerationRef.current === cancelGeneration &&
              latest.lastJob?.id === job.id &&
              latest.lastJob.state !== 'canceled' &&
              latest.lastJob.resultAssetId === undefined
              ? latest
              : undefined;
          });
        }
        if (job.state !== 'queued' && job.state !== 'leased') pollingRef.current?.stop();
      } catch (error) {
        if (!cancelled && scopeRef.current === scope)
          setRuntimeError(error instanceof Error ? error.message : String(error));
        throw error;
      }
    };
    const polling = new BoundedPollingLoop(poll);
    pollingRef.current = polling;
    const syncVisibility = () => {
      void polling.setVisible(document.visibilityState === 'visible').catch(() => undefined);
    };
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
    polling.start();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', syncVisibility);
      polling.stop();
    };
  }, [
    client,
    projectId,
    target.targetId,
    target.assetId,
    target.kind,
    target.objectId,
    target.clipId,
    settings.lastJob?.id,
    settings.lastJob?.resultAssetId,
  ]);

  const patch = (next: Partial<MaskSettings>) => onChange({ ...settings, ...next });
  const patchSelection = (next: Partial<MaskSettings['selection']>) =>
    patch({ selection: { ...settings.selection, ...next } });
  const patchEdge = (next: Partial<MaskSettings['edge']>) => {
    const current = settingsRef.current;
    callbacksRef.current.onChange({ ...current, edge: { ...current.edge, ...next } });
  };
  const box = settings.selection.box ?? { x: 0.2, y: 0.2, width: 0.6, height: 0.6 };
  const motionTrack: LocalMotionTrackSettings = settings.motionTrack ?? {
    mode: 'point',
    direction: settings.video?.direction ?? 'forward',
    status: 'idle',
    seedPoint: { x: 0.5, y: 0.5 },
    seedQuad: quadFromBox(box),
  };
  const patchMotionTrack = (next: Partial<LocalMotionTrackSettings>) =>
    patch({ motionTrack: { ...motionTrack, ...next } });

  const runLocalMotionTrack = async () => {
    const canRunLocally =
      (trackFrames !== undefined && trackFrames.length > 0) || onTrackMotion !== undefined;
    if (!canRunLocally) {
      setRuntimeError('No decoded frames available for local motion tracking.');
      return;
    }
    trackAbortRef.current?.abort();
    const controller = new AbortController();
    trackAbortRef.current = controller;
    const scope = scopeRef.current;
    const seedPoint = motionTrack.seedPoint ?? { x: 0.5, y: 0.5 };
    const seedQuad = motionTrack.seedQuad ?? quadFromBox(box);
    const direction = settings.video?.direction ?? motionTrack.direction;
    setTrackingBusy(true);
    setRuntimeError(undefined);
    try {
      let result: LocalMotionTrackResult;
      if (onTrackMotion !== undefined) {
        result = await onTrackMotion(
          {
            mode: motionTrack.mode,
            direction,
            seedPoint,
            seedQuad,
            ...(target.playheadUs === undefined ? {} : { seedTimeUs: target.playheadUs }),
            ...(frameRate === undefined ? {} : { frameRate }),
          },
          controller.signal,
        );
      } else if (motionTrack.mode === 'planar') {
        const tracked = trackPlanarQuadSequence(trackFrames!, {
          seedQuad,
          direction,
          ...(frameRate === undefined ? {} : { frameRate }),
          signal: controller.signal,
        });
        result = {
          status: tracked.status,
          keyframes: tracked.keyframes.map((k) => ({
            frameIndex: k.frameIndex,
            timeUs: k.timeUs,
            x: k.center.x,
            y: k.center.y,
            scaleX: k.scaleX,
            scaleY: k.scaleY,
            rotationDeg: k.rotationDeg,
            confidence: k.confidence,
            status: k.status,
            outOfFrame: k.outOfFrame,
          })),
        };
      } else {
        const tracked = trackPointSequence(trackFrames!, {
          seedPoint,
          direction,
          ...(frameRate === undefined ? {} : { frameRate }),
          signal: controller.signal,
        });
        result = {
          status: tracked.status,
          keyframes: tracked.keyframes,
        };
      }

      if (scopeRef.current !== scope) return;
      const latest = settingsRef.current;
      const latestTrack = latest.motionTrack ?? motionTrack;
      callbacksRef.current.onChange({
        ...latest,
        motionTrack: {
          ...latestTrack,
          mode: motionTrack.mode,
          direction,
          status: result.status,
          seedPoint,
          seedQuad,
          keyframes: result.keyframes,
        },
      });
    } catch (error) {
      if (scopeRef.current === scope) {
        const msg = error instanceof Error ? error.message : String(error);
        setRuntimeError(msg);
      }
    } finally {
      if (trackAbortRef.current === controller) trackAbortRef.current = undefined;
      if (scopeRef.current === scope) setTrackingBusy(false);
    }
  };

  const cancelLocalMotionTrack = () => {
    trackAbortRef.current?.abort();
    trackAbortRef.current = undefined;
    setTrackingBusy(false);
    patchMotionTrack({ status: 'canceled' });
  };
  const queue = async (output: 'matte' | 'cutout') => {
    if (runtimeState !== 'ready') return;
    if (!providerReady) {
      setRuntimeError(`${settings.provider} is not installed on this device.`);
      return;
    }
    if (autoNeedsSam && !autoSamReady) {
      setRuntimeError('Prompt, point, and box selection require an installed SAM provider.');
      return;
    }
    if (settings.selection.mode === 'prompt' && !settings.selection.prompt?.trim()) {
      setRuntimeError('Enter the subject to select.');
      return;
    }
    if (settings.selection.mode === 'points' && (settings.selection.points?.length ?? 0) === 0) {
      setRuntimeError('Add at least one foreground or background point.');
      return;
    }
    setRunning(true);
    setRuntimeError(undefined);
    const scope = scopeRef.current;
    try {
      await client.ensureProject(projectId, projectTitle);
      if (scopeRef.current !== scope) return;
      const id = maskJobId(target.targetId);
      const job = await client.enqueueMask(
        projectId,
        id,
        target.kind === 'image' ? 'mask.image' : 'mask.video',
        target.assetId,
        maskJobPayload(settings, output, target.playheadUs) as unknown as Readonly<
          Record<string, unknown>
        >,
      );
      if (scopeRef.current !== scope) return;
      appliedJobRef.current = undefined;
      callbacksRef.current.onChange({
        ...settingsRef.current,
        output,
        lastJob: { id: job.id, state: job.state, progress: job.progress },
      });
    } catch (error) {
      if (scopeRef.current === scope)
        setRuntimeError(error instanceof Error ? error.message : String(error));
    } finally {
      if (scopeRef.current === scope) setRunning(false);
    }
  };
  const cancel = async () => {
    const job = settings.lastJob;
    if (job === undefined || (job.state !== 'queued' && job.state !== 'leased')) return;
    cancelGenerationRef.current += 1;
    cancelPendingRef.current = true;
    setCanceling(true);
    setRuntimeError(undefined);
    const scope = scopeRef.current;
    try {
      const canceled = await client.cancel(projectId, job.id);
      if (scopeRef.current !== scope || settingsRef.current.lastJob?.id !== job.id) return;
      callbacksRef.current.onChange({
        ...settingsRef.current,
        lastJob: {
          id: canceled.id,
          state: canceled.state,
          progress: canceled.progress,
          ...(canceled.error === undefined ? {} : { error: canceled.error }),
        },
      });
    } catch (error) {
      if (scopeRef.current === scope)
        setRuntimeError(error instanceof Error ? error.message : String(error));
    } finally {
      if (scopeRef.current === scope) {
        cancelPendingRef.current = false;
        setCanceling(false);
      }
    }
  };

  const points = settings.selection.points ?? [];
  const qualityTier: PortraitMatteTier = settings.qualityTier ?? 'balanced';
  const trackedKeyframes = motionTrack.keyframes ?? [];
  const trackedOutOfFrameCount = trackedKeyframes.filter((kf) => kf.outOfFrame).length;
  const trackedLowConfCount = trackedKeyframes.filter(
    (kf) => !kf.outOfFrame && kf.status !== 'tracked',
  ).length;
  return (
    <div className="mask-inspector" aria-label="Mask controls">
      <section className="inspector-section mask-runtime-section">
        <div className="mask-section-heading">
          <h3>Model</h3>
          <span
            className={`mask-runtime-state mask-runtime-state--${runtimeState}`}
            role="status"
            title={runtime.title}
          >
            <span aria-hidden="true" />
            {runtime.label}
          </span>
        </div>
        <select
          className="mask-select"
          aria-label="Masking model"
          value={settings.provider}
          onChange={(event) =>
            patch({ provider: event.currentTarget.value as MaskSettings['provider'] })
          }
        >
          <option value="auto">Auto · best installed</option>
          <option
            value="sam3"
            disabled={!maskProviderReady('sam3', workers, undefined, modelCatalog)}
          >
            SAM 3.1 · prompt + tracking
          </option>
          <option
            value="sam2-grounded"
            disabled={!maskProviderReady('sam2-grounded', workers, undefined, modelCatalog)}
          >
            SAM 2.1 + Grounding DINO
          </option>
          <option
            value="birefnet"
            disabled={!maskProviderReady('birefnet', workers, undefined, modelCatalog)}
          >
            BiRefNet · fine edges
          </option>
        </select>
        {compactRuntimeStatus
          ? (runtimeState !== 'ready' || modelInventoryStatus.hasIssues) && (
              <div
                className="mask-compact-runtime"
                role="status"
                data-testid="mask-compact-runtime"
              >
                <span>{runtime.label}</span>
                {onOpenRuntimeSettings !== undefined && (
                  <button
                    type="button"
                    className="button-secondary button-sm"
                    onClick={() => onOpenRuntimeSettings(`Mask ${target.kind}`)}
                  >
                    Runtime setup
                  </button>
                )}
              </div>
            )
          : (modelInventoryStatus.hasWorkerInventory ||
              modelInventoryStatus.models.some((m) => m.revoked)) && (
              <div className="mask-model-inventory" role="region" aria-label="Local model status">
                {modelInventoryStatus.models.map((model) => (
                  <div
                    key={model.modelId}
                    className={`mask-model-row mask-model-row--${model.state}`}
                    title={`${model.recoveryAction} Source: ${model.sourceUrl}`}
                  >
                    <span className="mask-model-name">{model.displayName}</span>
                    <span className="mask-model-license">{model.license}</span>
                    <span className="mask-model-badge">{visionModelStateBadge(model.state)}</span>
                  </div>
                ))}
                {modelInventoryStatus.hasIssues && (
                  <p className="mask-model-recovery" role="status">
                    {modelInventoryStatus.features.find((f) => f.state !== 'ready')
                      ?.recoveryAction ??
                      'Local model verification required; automatic downloads disabled.'}
                  </p>
                )}
              </div>
            )}
      </section>

      <section className="inspector-section">
        <h3>Selection</h3>
        <div className="mask-choice-grid" role="group" aria-label="Subject selection mode">
          <MaskChoice
            active={settings.selection.mode === 'subject'}
            label="Subject"
            icon={<SubjectIcon />}
            onClick={() => patchSelection({ mode: 'subject' })}
          />
          <MaskChoice
            active={settings.selection.mode === 'person'}
            label="Person"
            icon={<MaskIcon />}
            onClick={() => patchSelection({ mode: 'person' })}
          />
          <MaskChoice
            active={settings.selection.mode === 'prompt'}
            label="Prompt"
            icon={<AiEffectIcon />}
            onClick={() => patchSelection({ mode: 'prompt' })}
          />
        </div>
        {settings.selection.mode === 'prompt' && (
          <input
            className="mask-prompt-input"
            type="text"
            maxLength={500}
            value={settings.selection.prompt ?? ''}
            placeholder="e.g. the person in the yellow jacket"
            aria-label="Subject prompt"
            onChange={(event) => patchSelection({ prompt: event.currentTarget.value })}
          />
        )}
        <div className="mask-tool-row" role="group" aria-label="Mask refinement tool">
          <button
            type="button"
            className="icon-button icon-button-labeled"
            aria-pressed={settings.selection.mode === 'points' && pointLabel === 'foreground'}
            title="Foreground point"
            onClick={() => {
              setPointLabel('foreground');
              patchSelection({ mode: 'points' });
            }}
          >
            <PointAddIcon /> Add
          </button>
          <button
            type="button"
            className="icon-button icon-button-labeled"
            aria-pressed={settings.selection.mode === 'points' && pointLabel === 'background'}
            title="Background point"
            onClick={() => {
              setPointLabel('background');
              patchSelection({ mode: 'points' });
            }}
          >
            <PointSubtractIcon /> Subtract
          </button>
          <button
            type="button"
            className="icon-button icon-button-labeled"
            aria-pressed={settings.selection.mode === 'box'}
            title="Selection box"
            onClick={() => patchSelection({ mode: 'box', box })}
          >
            <SelectionBoxIcon /> Box
          </button>
        </div>
        {settings.selection.mode === 'points' && (
          <div className="mask-coordinate-editor">
            <Coordinate
              label="X"
              value={pointDraft.x}
              onChange={(x) => setPointDraft((p) => ({ ...p, x }))}
            />
            <Coordinate
              label="Y"
              value={pointDraft.y}
              onChange={(y) => setPointDraft((p) => ({ ...p, y }))}
            />
            <button
              type="button"
              className="icon-button icon-button-labeled"
              onClick={() =>
                patchSelection({
                  points: [...points, { ...pointDraft, label: pointLabel }].slice(-64),
                })
              }
            >
              {pointLabel === 'foreground' ? <PointAddIcon /> : <PointSubtractIcon />}
              {pointLabel === 'foreground' ? 'Keep' : 'Exclude'}
            </button>
            <span className="mask-point-count">{points.length} points</span>
            <button
              type="button"
              className="icon-button"
              aria-label="Clear mask points"
              title="Clear points"
              disabled={points.length === 0}
              onClick={() => patchSelection({ points: [] })}
            >
              <TrashIcon />
            </button>
          </div>
        )}
        {settings.selection.mode === 'box' && (
          <div className="mask-box-grid">
            {(['x', 'y', 'width', 'height'] as const).map((key) => (
              <Coordinate
                key={key}
                label={key === 'width' ? 'W' : key === 'height' ? 'H' : key.toUpperCase()}
                value={box[key]}
                onChange={(value) => patchSelection({ box: nextMaskBox(box, key, value) })}
              />
            ))}
          </div>
        )}
      </section>

      <section className="inspector-section">
        <h3>Edge</h3>
        {(
          [
            ['featherPx', 'Feather', 0, 100, 1, 'px'],
            ['expansionPx', 'Expand', -100, 100, 1, 'px'],
            ['detail', 'Detail', 0, 1, 0.01, undefined],
          ] as const
        ).map(([field, label, min, max, step, unit]) => (
          <MaskEdgeSliderRow
            key={JSON.stringify([
              projectId,
              target.targetId,
              target.assetId,
              target.kind,
              target.objectId,
              target.clipId,
              field,
            ])}
            label={label}
            value={settings.edge[field]}
            min={min}
            max={max}
            step={step}
            {...(unit === undefined ? {} : { unit })}
            onChange={(value) => patchEdge({ [field]: value })}
          />
        ))}
        <div className="mask-switch-row">
          <label>
            <input
              type="checkbox"
              checked={settings.edge.decontaminate}
              onChange={(event) => patchEdge({ decontaminate: event.currentTarget.checked })}
            />{' '}
            Decontaminate
          </label>
          <label>
            <input
              type="checkbox"
              checked={settings.invert}
              onChange={(event) => patch({ invert: event.currentTarget.checked })}
            />{' '}
            Invert
          </label>
        </div>
        <div className="mask-quality-row">
          <span className="mask-field-label">Quality</span>
          <div className="mask-segmented" role="group" aria-label="Matte quality tier">
            {(['fast', 'balanced', 'quality'] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                aria-pressed={qualityTier === tier}
                onClick={() => patch({ qualityTier: tier })}
              >
                {tier}
              </button>
            ))}
          </div>
        </div>
      </section>

      {target.kind === 'video' && settings.video !== undefined && (
        <section className="inspector-section">
          <div className="mask-section-heading">
            <h3>Tracking</h3>
            <TrackMaskIcon />
          </div>
          <div className="mask-segmented" role="group" aria-label="Tracking direction">
            {(['forward', 'both', 'backward'] as const).map((direction) => (
              <button
                key={direction}
                type="button"
                aria-pressed={settings.video!.direction === direction}
                onClick={() => patch({ video: { ...settings.video!, direction } })}
              >
                {direction}
              </button>
            ))}
          </div>
          <MaskRange
            label="Consistency"
            value={settings.video.temporalConsistency}
            min={0}
            max={1}
            step={0.01}
            onChange={(temporalConsistency) =>
              patch({ video: { ...settings.video!, temporalConsistency } })
            }
          />
          <div className="mask-segmented" role="group" aria-label="Motion tracking mode">
            {(['point', 'planar'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={motionTrack.mode === mode}
                onClick={() => patchMotionTrack({ mode })}
              >
                {mode === 'point' ? '2D Point' : 'Planar 4-Corner'}
              </button>
            ))}
          </div>
          {motionTrack.mode === 'point' && (
            <div className="mask-coordinate-editor">
              <label className="mask-motion-coordinate">
                <span>Seed X</span>
                <input
                  type="number"
                  min={0}
                  max={1}
                  step={0.01}
                  aria-label="Track seed X"
                  value={Math.round((motionTrack.seedPoint?.x ?? 0.5) * 100) / 100}
                  onChange={(event) => {
                    const next = event.currentTarget.valueAsNumber;
                    if (Number.isFinite(next)) {
                      patchMotionTrack({
                        seedPoint: {
                          x: Math.min(1, Math.max(0, next)),
                          y: motionTrack.seedPoint?.y ?? 0.5,
                        },
                      });
                    }
                  }}
                />
              </label>
              <label className="mask-motion-coordinate">
                <span>Seed Y</span>
                <input
                  type="number"
                  min={0}
                  max={1}
                  step={0.01}
                  aria-label="Track seed Y"
                  value={Math.round((motionTrack.seedPoint?.y ?? 0.5) * 100) / 100}
                  onChange={(event) => {
                    const next = event.currentTarget.valueAsNumber;
                    if (Number.isFinite(next)) {
                      patchMotionTrack({
                        seedPoint: {
                          x: motionTrack.seedPoint?.x ?? 0.5,
                          y: Math.min(1, Math.max(0, next)),
                        },
                      });
                    }
                  }}
                />
              </label>
            </div>
          )}
          <div className="mask-action-row">
            <button
              type="button"
              className="icon-button icon-button-labeled"
              disabled={trackingBusy}
              onClick={() => void runLocalMotionTrack()}
            >
              <TrackMaskIcon /> {motionTrack.mode === 'point' ? 'Track Point' : 'Track Planar'}
            </button>
            {trackingBusy && (
              <button
                type="button"
                className="icon-button"
                aria-label="Cancel motion tracking"
                title="Cancel motion tracking"
                onClick={cancelLocalMotionTrack}
              >
                <CloseIcon />
              </button>
            )}
            {trackedKeyframes.length > 0 && (
              <span className="mask-point-count" role="status">
                {trackedKeyframes.length} keys
                {trackedOutOfFrameCount > 0 ? ` · ${trackedOutOfFrameCount} out-of-frame` : ''}
                {trackedLowConfCount > 0 ? ` · ${trackedLowConfCount} low-conf` : ''}
              </span>
            )}
          </div>
          {trackedKeyframes.length > 0 && (
            <div className="mask-track-keyframes" aria-label="Tracked keyframes">
              {trackedKeyframes.slice(0, 6).map((kf, index) => (
                <div key={kf.frameIndex} className="mask-track-key-row">
                  <span>f{kf.frameIndex}</span>
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.01}
                    aria-label={`Keyframe ${kf.frameIndex} X`}
                    value={Math.round(kf.x * 1000) / 1000}
                    onChange={(event) => {
                      const nextX = event.currentTarget.valueAsNumber;
                      if (!Number.isFinite(nextX)) return;
                      const updated = trackedKeyframes.map((entry, idx) =>
                        idx === index ? { ...entry, x: Math.min(1, Math.max(0, nextX)) } : entry,
                      );
                      patchMotionTrack({ keyframes: updated });
                    }}
                  />
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.01}
                    aria-label={`Keyframe ${kf.frameIndex} Y`}
                    value={Math.round(kf.y * 1000) / 1000}
                    onChange={(event) => {
                      const nextY = event.currentTarget.valueAsNumber;
                      if (!Number.isFinite(nextY)) return;
                      const updated = trackedKeyframes.map((entry, idx) =>
                        idx === index ? { ...entry, y: Math.min(1, Math.max(0, nextY)) } : entry,
                      );
                      patchMotionTrack({ keyframes: updated });
                    }}
                  />
                  <span className="mask-track-key-status">{kf.status}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="inspector-section mask-output-section">
        {settings.lastJob !== undefined && (
          <div className="mask-job-status" aria-live="polite">
            <span>{settings.lastJob.state}</span>
            <progress max={100} value={settings.lastJob.progress} />
            <strong>{Math.round(settings.lastJob.progress)}%</strong>
            {(settings.lastJob.state === 'queued' || settings.lastJob.state === 'leased') && (
              <button
                type="button"
                className="icon-button"
                aria-label="Cancel mask job"
                title="Cancel"
                disabled={canceling}
                onClick={() => void cancel()}
              >
                <CloseIcon />
              </button>
            )}
          </div>
        )}
        {runtimeError !== undefined && <p className="inspector-expression-error">{runtimeError}</p>}
        <div className="mask-action-row">
          <button
            type="button"
            className="icon-button icon-button-labeled mask-primary-action"
            disabled={running || runtimeState !== 'ready'}
            title={runtimeState === 'ready' ? 'Create alpha matte' : runtime.title}
            onClick={() => void queue('matte')}
          >
            <MaskIcon /> Create Mask
          </button>
          <button
            type="button"
            className="icon-button icon-button-labeled"
            disabled={running || runtimeState !== 'ready'}
            title={runtimeState === 'ready' ? 'Remove background' : runtime.title}
            onClick={() => void queue('cutout')}
          >
            <SubjectIcon /> Remove BG
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Clear mask"
            title="Clear mask"
            onClick={onClear}
          >
            <TrashIcon />
          </button>
        </div>
      </section>
    </div>
  );
}

function MaskChoice({
  active,
  label,
  icon,
  onClick,
}: {
  readonly active: boolean;
  readonly label: string;
  readonly icon: React.ReactNode;
  readonly onClick: () => void;
}) {
  return (
    <button type="button" className="mask-choice" aria-pressed={active} onClick={onClick}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

function Coordinate({
  label,
  value,
  onChange,
  disabled = false,
}: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly disabled?: boolean;
}) {
  const [draftValue, setDraftValue] = useState(value);
  const draftRef = useRef(value);
  useEffect(() => {
    draftRef.current = value;
    setDraftValue(value);
  }, [value]);
  const adapter = useMemo<TransientControlAdapter<number>>(
    () => ({
      begin: () => {
        draftRef.current = value;
        setDraftValue(value);
      },
      preview: (next) => {
        draftRef.current = next;
        setDraftValue(next);
      },
      commit: () => onChange(draftRef.current),
      cancel: () => {
        draftRef.current = value;
        setDraftValue(value);
      },
    }),
    [onChange, value],
  );
  const { cursorStyle, ...scrub } = useNumberScrub({
    value,
    adapter,
    min: 0,
    max: 1,
    step: 0.01,
    disabled,
    normalize: (next) => Math.round(next * 100) / 100,
  });
  return (
    <label className="mask-coordinate">
      <span>{label}</span>
      <input
        type="number"
        min={0}
        max={1}
        step={0.01}
        disabled={disabled}
        style={{ cursor: cursorStyle }}
        value={Math.round(draftValue * 100) / 100}
        {...scrub}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (Number.isFinite(next)) {
            const normalized = Math.min(1, Math.max(0, next));
            draftRef.current = normalized;
            setDraftValue(normalized);
            onChange(normalized);
          }
        }}
      />
    </label>
  );
}

function MaskEdgeSliderRow({
  value,
  onChange,
  ...field
}: Pick<
  React.ComponentProps<typeof InspectorSliderRow>,
  'label' | 'value' | 'min' | 'max' | 'step' | 'unit'
> & {
  readonly onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  const draftRef = useRef<number | undefined>(undefined);
  const updateDraft = (next: number | undefined) => {
    draftRef.current = next;
    setDraft(next);
  };
  const interaction = useTransientPropertyControl<number>(
    {
      read: () => draftRef.current ?? value,
      preview: (next) => updateDraft(next === value ? undefined : next),
      restore: () => updateDraft(undefined),
      commit: ({ previous, next }) => {
        if (previous === value) onChange(next);
      },
    },
    `Edit mask edge ${field.label.toLowerCase()}`,
  );
  const adapter: TransientControlAdapter<number> = {
    ...interaction,
    commit: () => {
      try {
        interaction.commit();
      } finally {
        updateDraft(undefined);
      }
    },
  };
  return <InspectorSliderRow {...field} value={draft ?? value} adapter={adapter} />;
}

function MaskRange({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  onChange,
}: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly unit?: string;
  readonly onChange: (value: number) => void;
}) {
  return (
    <label className="mask-range">
      <span>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
      />
      <output>
        {step < 1 ? value.toFixed(2) : Math.round(value)}
        {unit}
      </output>
    </label>
  );
}

function maskJobId(targetId: string): string {
  const safe = targetId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 78);
  return `mask-${safe}-${Date.now().toString(36)}`;
}

function nextMaskBox(
  current: NonNullable<MaskSettings['selection']['box']>,
  key: 'x' | 'y' | 'width' | 'height',
  value: number,
): NonNullable<MaskSettings['selection']['box']> {
  const draft = { ...current, [key]: value };
  const x = Math.min(0.999, Math.max(0, draft.x));
  const y = Math.min(0.999, Math.max(0, draft.y));
  return {
    ...draft,
    x,
    y,
    width: Math.max(0.001, Math.min(draft.width, 1 - x)),
    height: Math.max(0.001, Math.min(draft.height, 1 - y)),
  };
}

function quadFromBox(box: NonNullable<MaskSettings['selection']['box']>): PlanarQuad {
  const x0 = Math.min(1, Math.max(0, box.x));
  const y0 = Math.min(1, Math.max(0, box.y));
  const x1 = Math.min(1, Math.max(x0 + 0.001, box.x + box.width));
  const y1 = Math.min(1, Math.max(y0 + 0.001, box.y + box.height));
  return {
    topLeft: { x: x0, y: y0 },
    topRight: { x: x1, y: y0 },
    bottomRight: { x: x1, y: y1 },
    bottomLeft: { x: x0, y: y1 },
  };
}
