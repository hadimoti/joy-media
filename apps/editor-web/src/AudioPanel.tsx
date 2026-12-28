/**
 * Audio Studio: local-worker-first architecture surface plus Fairlight-lite mixer.
 */

import { useContext, useEffect, useId, useMemo, useState } from 'react';
import { EditorPanelContext } from './editor-panel-context.js';
import { computeMeter } from '@joy-media/audio-core';
import { meterFill } from './monitor/monitor-transport-model.js';
import type { AudioCommand, AudioState } from '@joy-media/commands';
import { applyAudioCommand } from '@joy-media/commands';
import {
  audioBusPropertyBinding,
  audioClipPropertyBinding,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import {
  AudioIcon,
  AudioWorkerIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  CloudIcon,
  DeviceProcessorIcon,
  DownloadIcon,
  InfoIcon,
  LayersIcon,
  MasterBusIcon,
  MuteIcon,
  SlidersIcon,
  SoloIcon,
  SpeakerOnIcon,
  StorageFolderIcon,
  TuningIcon,
  WorkflowPathIcon,
} from './icons.js';
import { PanelShell, type PanelTabSpec } from './PanelShell.js';
import {
  SliderPropertyControl,
  useTransientPropertyControl,
} from './components/PropertyControlAdapters.js';
import { usePopup } from './popup-manager.js';
import { POPUP_IDS } from './popup-ids.js';
import { panelTabIconUrl, panelTabSvgIcon } from './panel-tab-icons.js';
import {
  BrowserControlPlaneClient,
  type BrowserReasoningProvider,
  type BrowserWorker,
} from './control-plane-client.js';
import {
  AUDIO_ATOMIC_CAPABILITIES,
  AUDIO_MODEL_CATALOG,
  AUDIO_WORKFLOW_PRESETS,
  DEFAULT_MODEL_CACHE_PATH,
  audioExecutionTargetLabel,
  buildAudioWorkflowGraph,
  buildAudioWorkflowExecutionPlan,
  getAudioCapability,
  summarizeLocalAudioResources,
  type AudioAtomicCapability,
  type AudioEnhanceScopeId,
  type AudioExecutionTarget,
  type AudioModelSpec,
} from './audio-studio-runtime.js';
import { ensureClipAudio } from './audio-session.js';
import { audioKeyframeState, audioKeyframeTransaction } from './audio-keyframes.js';
import { PropertyRow } from './components/PropertyRow.js';
import { BoundedPollingLoop } from './bounded-polling.js';
import { createJoyMediaJobBridge } from './joy-agent/media-job-bridge.js';

const TABS: readonly PanelTabSpec[] = [
  { id: 'enhance', label: 'Enhance' },
  { id: 'mix', label: 'Mix' },
  { id: 'runtime', label: 'Runtime' },
];

type CapabilityFilter = 'all' | AudioExecutionTarget;

const DEFAULT_MASTER_LIMITER = { enabled: false, ceiling: -1, releaseUs: 100_000 };

function LimiterNumber({
  label,
  value,
  valid,
  help,
  min,
  max,
  step,
  onCommit,
}: {
  readonly label: string;
  readonly value: number;
  readonly valid: (value: number) => boolean;
  readonly help: string;
  readonly min: number;
  readonly max: number;
  readonly step: number | 'any';
  readonly onCommit: (value: number) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(String(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setDraft(String(value));
    setInvalid(false);
  }, [value]);
  return (
    <div className="audio-limiter-field">
      <div className="audio-limiter-row">
        <label htmlFor={id} className="audio-limiter-label">
          {label}
        </label>
        <input
          id={id}
          type="number"
          className="audio-limiter-input"
          min={min}
          max={max}
          step={step}
          aria-label={label}
          aria-invalid={invalid}
          aria-describedby={`${id}-help`}
          value={draft}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setInvalid(false);
          }}
          onBlur={() => {
            const parsed = draft.trim() === '' ? NaN : Number(draft);
            if (!valid(parsed)) {
              setInvalid(true);
              return;
            }
            setInvalid(false);
            setDraft(String(parsed));
            if (parsed !== value) onCommit(parsed);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
        />
      </div>
      <span
        id={`${id}-help`}
        className={`audio-limiter-help${invalid ? ' is-invalid' : ''}`}
        role={invalid ? 'alert' : undefined}
      >
        {invalid ? `Invalid value. ${help}` : help}
      </span>
    </div>
  );
}

const CAPABILITY_FILTERS: readonly {
  readonly id: CapabilityFilter;
  readonly label: string;
}[] = [
  { id: 'all', label: 'All' },
  { id: 'local-worker', label: 'Local device' },
  { id: 'browser-dsp', label: 'Browser DSP' },
  { id: 'vps-orchestrated', label: 'Remote Provider' },
];

interface AudioPanelProps {
  readonly clipIds: readonly string[];
  readonly trackRows?:
    | readonly {
        readonly compositionId: string;
        readonly trackId: string;
        readonly label: string;
        readonly available: boolean;
      }[]
    | undefined;
  readonly readTrackAnalyser?:
    | ((
        compositionId: string,
        trackId: string,
      ) => { readonly left: AnalyserNode; readonly right: AnalyserNode } | null | undefined)
    | undefined;
  readonly meterClipIds?: readonly string[] | undefined;
  readonly meterScope?: string | undefined;
  readonly readClipAnalyser?:
    | ((clipId: string) =>
        | {
            readonly left: AnalyserNode;
            readonly right: AnalyserNode;
            readonly position: 'pre-track' | 'post-master';
          }
        | null
        | undefined)
    | undefined;
  /** Clip names by clip id (media name without extension). Unnamed clips read "Audio N". */
  readonly clipLabels?: Readonly<Record<string, string>>;
  readonly enhanceScopes?: readonly AudioEnhanceScopeOption[];
  readonly audioState: AudioState;
  readonly onAudioChange: (next: AudioState, label: string) => void;
  readonly onAudioPreview?: ((next: AudioState | undefined) => void) | undefined;
  /** Shared durable animation map; omitted in simple/read-only embeddings. */
  readonly project?: Pick<JoyProjectV1, 'propertyAnimations'>;
  readonly playheadUs?: number;
  readonly onDispatch?: (transaction: VisualObjectTransaction) => void;
  readonly onRunBrowserDsp?: (
    workflowId: string,
    clipIds: readonly string[],
  ) => void | Promise<void>;
  readonly onRunLocalWorker?: (workflowId: string) => void | Promise<void>;
  readonly onRunRemoteMediaJob?: (workflowId: string) => void | Promise<void>;
}

export interface AudioEnhanceScopeOption {
  readonly id: AudioEnhanceScopeId;
  readonly label: string;
  readonly description: string;
  readonly clipIds: readonly string[];
}

/**
 * Timeline clips can arrive one render before their mixer rows. Hydrate the
 * command input as well as the display fallback so a visible edit cannot be
 * rejected as an unknown target and then disappear on reopen.
 */
export function prepareAudioCommandState(
  state: AudioState,
  clipIds: readonly string[],
): AudioState {
  return ensureClipAudio(state, clipIds);
}

function installLabel(state: AudioModelSpec['installState']): string {
  switch (state) {
    case 'installed':
      return 'Installed';
    case 'available':
      return 'Download';
    case 'setup-required':
      return 'Runtime setup required';
    case 'update':
      return 'Update';
  }
}

function ResourcePill({ value, label }: { readonly value: string; readonly label: string }) {
  return (
    <span className="audio-resource-pill">
      <strong>{value}</strong>
      {label}
    </span>
  );
}

/**
 * Select a recent paired Worker that actually advertises the audio denoise
 * capability. The API may return several connected Workers (for example a
 * render Worker alongside an audio Worker); choosing the first record makes
 * readiness depend on list ordering and incorrectly reports a capable Worker
 * as missing.
 */
export function selectConnectedAudioWorker(
  workers: readonly BrowserWorker[],
  now = Date.now(),
): BrowserWorker | undefined {
  return workers.find(
    (worker) =>
      worker.paired &&
      !worker.revoked &&
      worker.lastSeenAt !== undefined &&
      now - worker.lastSeenAt < 35_000 &&
      worker.capabilities.includes('audio.ml-denoise'),
  );
}

export function selectAudioReasoningProvider(
  providers: readonly BrowserReasoningProvider[],
): BrowserReasoningProvider | undefined {
  return providers.find(
    (provider) =>
      provider.providerId !== 'joy-hosted' &&
      provider.providerId !== 'kilo' &&
      (provider.state === 'healthy' || provider.state === 'configured'),
  );
}

function AudioWorkflowStepIcon({
  capabilityId,
}: {
  readonly capabilityId: AudioAtomicCapability['id'];
}) {
  switch (capabilityId) {
    case 'audio.eq':
      return <TuningIcon />;
    case 'audio.compress':
    case 'audio.limit':
    case 'audio.normalize':
    case 'audio.mix':
    case 'audio.master':
      return <MasterBusIcon />;
    case 'audio.clone_voice':
    case 'audio.tts':
    case 'audio.convert_voice':
      return <AudioIcon />;
    default:
      return <AudioWorkerIcon />;
  }
}

function CapabilityTile({ capability }: { readonly capability: AudioAtomicCapability }) {
  const model =
    capability.modelId === undefined
      ? undefined
      : AUDIO_MODEL_CATALOG.find((item) => item.id === capability.modelId);
  return (
    <li className="audio-capability-tile" data-target={capability.target}>
      <div className="audio-capability-topline">
        <strong>{capability.label}</strong>
        <span>{audioExecutionTargetLabel(capability.target)}</span>
      </div>
      <div className="audio-capability-id">{capability.id}</div>
      <div className="audio-capability-provider">{capability.provider}</div>
      <div className="audio-capability-foot">
        <ResourcePill value={`${capability.resources.ramGb}G`} label="RAM" />
        <ResourcePill value={`${capability.resources.vramGb}G`} label="VRAM" />
        {model !== undefined && <span className="audio-model-chip">{model.name}</span>}
      </div>
    </li>
  );
}

function ModelRow({ model }: { readonly model: AudioModelSpec }) {
  const installed = model.installState === 'installed';
  return (
    <li className="audio-model-row">
      <div className="audio-model-main">
        <strong>{model.name}</strong>
        <span>{model.provider}</span>
      </div>
      <div className="audio-model-meta">
        <span>{model.version}</span>
        <span>{model.sizeGb.toFixed(1)} GB</span>
        <span>{model.ramGb}G RAM</span>
        <span>{model.vramGb}G VRAM</span>
        <span>{model.gpu}</span>
      </div>
      <div className="audio-model-caps">
        {model.capabilities.map((capabilityId) => (
          <span key={capabilityId}>{getAudioCapability(capabilityId).label}</span>
        ))}
      </div>
      <div className="audio-model-path" title={model.localPath}>
        {model.localPath}
      </div>
      <button
        type="button"
        className="icon-button audio-model-action"
        aria-label={`${installLabel(model.installState)} ${model.name}`}
        title={installLabel(model.installState)}
        data-guide={installLabel(model.installState)}
        disabled={!installed}
      >
        {installed ? <CheckIcon /> : <DownloadIcon />}
      </button>
    </li>
  );
}

const METER_CHANGE_EPSILON = 1e-4;

function TwoPhaseRangeRow({
  targetKey,
  label,
  value,
  formatValue,
  min,
  max,
  step,
  ariaLabel,
  title,
  disabled = false,
  wrapControl = false,
  keyframeProps,
  onPreview,
  onPreviewEnd,
  onCommit,
}: {
  readonly targetKey: string;
  readonly label: string;
  readonly value: number;
  readonly formatValue: (v: number) => string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly ariaLabel: string;
  readonly title?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly wrapControl?: boolean | undefined;
  readonly keyframeProps?: Record<string, unknown> | undefined;
  readonly onPreview?: ((next: number) => void) | undefined;
  readonly onPreviewEnd?: (() => void) | undefined;
  readonly onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const displayed = draft ?? value;
  useEffect(() => {
    setDraft(null);
  }, [targetKey]);
  const adapter = useTransientPropertyControl<number>(
    {
      read: () => displayed,
      preview: (next) => {
        setDraft(next);
        onPreview?.(next);
      },
      restore: () => {
        setDraft(null);
        onPreviewEnd?.();
      },
      commit: ({ next }) => {
        setDraft(null);
        onPreviewEnd?.();
        onCommit(next);
      },
    },
    label,
    targetKey,
  );
  const input = (
    <SliderPropertyControl
      value={displayed}
      adapter={adapter}
      ariaLabel={ariaLabel}
      title={title}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      className=""
    />
  );
  return (
    <PropertyRow
      label={label}
      value={formatValue(displayed)}
      layout="inline"
      disabled={disabled}
      {...(keyframeProps ?? {})}
    >
      {wrapControl ? <div className="audio-mix-control">{input}</div> : input}
    </PropertyRow>
  );
}

function TrackMeter({
  compositionId,
  trackId,
  read,
  playing,
}: {
  readonly compositionId: string;
  readonly trackId: string;
  readonly read: AudioPanelProps['readTrackAnalyser'];
  readonly playing?: boolean | undefined;
}) {
  const [level, setLevel] = useState<{ peak: number; rms: number } | undefined>();
  useEffect(() => {
    if (read === undefined) return;
    let active = true;
    let timer: number | undefined;
    let scratchLeft = new Float32Array(0);
    let scratchRight = new Float32Array(0);
    const stopTimer = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const sample = () => {
      if (!active || document.visibilityState === 'hidden') return;
      const tap = read(compositionId, trackId);
      if (tap === undefined) {
        setLevel((prev) => (prev === undefined ? prev : undefined));
        if (playing === false) stopTimer();
        return;
      }
      if (tap === null) {
        setLevel((prev) =>
          prev !== undefined &&
          Math.abs(prev.peak) < METER_CHANGE_EPSILON &&
          Math.abs(prev.rms) < METER_CHANGE_EPSILON
            ? prev
            : { peak: 0, rms: 0 },
        );
        if (playing === false) stopTimer();
        return;
      }
      try {
        if (scratchLeft.length !== tap.left.fftSize) {
          scratchLeft = new Float32Array(tap.left.fftSize);
        }
        if (scratchRight.length !== tap.right.fftSize) {
          scratchRight = new Float32Array(tap.right.fftSize);
        }
        tap.left.getFloatTimeDomainData(scratchLeft);
        tap.right.getFloatTimeDomainData(scratchRight);
        const l = computeMeter(scratchLeft),
          r = computeMeter(scratchRight);
        const nextPeak = Math.round(meterFill(Math.max(l.peakDb, r.peakDb)) * 100);
        const nextRms = Math.sqrt((l.rms ** 2 + r.rms ** 2) / 2);
        setLevel((prev) =>
          prev !== undefined &&
          Math.abs(prev.peak - nextPeak) < METER_CHANGE_EPSILON &&
          Math.abs(prev.rms - nextRms) < METER_CHANGE_EPSILON
            ? prev
            : { peak: nextPeak, rms: nextRms },
        );
        if (playing === false && nextPeak === 0 && nextRms < METER_CHANGE_EPSILON) {
          stopTimer();
        }
      } catch {
        setLevel((prev) => (prev === undefined ? prev : undefined));
        if (playing === false) stopTimer();
      }
    };
    sample();
    if (playing !== false) {
      timer = window.setInterval(sample, 100);
    }
    return () => {
      active = false;
      stopTimer();
    };
  }, [compositionId, trackId, read, playing]);
  if (level === undefined)
    return <span className="audio-track-meter-idle">Meter unavailable until track playback</span>;
  return (
    <div
      className="audio-track-meter"
      role="meter"
      aria-label="Track preview peak"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={level.peak}
      aria-valuetext={`Peak ${level.peak}%, stereo RMS ${level.rms.toFixed(3)}`}
      title={`Stereo RMS ${level.rms.toFixed(3)}`}
    >
      <div className="audio-track-meter-bar">
        <span style={{ width: `${level.peak}%` }} />
      </div>
      <span className="audio-track-meter-readout">
        Peak {level.peak}% · RMS {level.rms.toFixed(3)}
      </span>
    </div>
  );
}

export function AudioPanel({
  clipIds,
  trackRows,
  readTrackAnalyser,
  meterClipIds,
  meterScope,
  readClipAnalyser,
  clipLabels,
  enhanceScopes,
  audioState,
  onAudioChange,
  onAudioPreview,
  project,
  playheadUs = 0,
  onDispatch,
  onRunBrowserDsp,
  onRunLocalWorker,
  onRunRemoteMediaJob,
}: AudioPanelProps) {
  const editorContext = useContext(EditorPanelContext);
  const playing = editorContext?.state?.playing;
  const [tab, setTab] = useState('enhance');
  const meterKey = JSON.stringify(meterClipIds ?? []);
  const [meterState, setMeterState] = useState<{
    scope: string | undefined;
    values: Readonly<
      Record<
        string,
        | { readonly peak: number; readonly position: 'pre-track' | 'post-master' | 'silent' }
        | undefined
      >
    >;
  }>({ scope: undefined, values: {} });
  const clipMeters = meterState.scope === meterScope ? meterState.values : {};
  useEffect(() => {
    if (tab !== 'mix' || readClipAnalyser === undefined) return;
    const ids = JSON.parse(meterKey) as string[];
    let active = true;
    let timer: number | undefined;
    let scratchLeft = new Float32Array(0);
    let scratchRight = new Float32Array(0);
    const stopTimer = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const sample = () => {
      if (!active || document.visibilityState === 'hidden') return;
      const next: Record<
        string,
        { peak: number; position: 'pre-track' | 'post-master' | 'silent' } | undefined
      > = {};
      let anySignal = false;
      for (const id of ids) {
        const meter = readClipAnalyser(id);
        if (meter === undefined) {
          next[id] = undefined;
          continue;
        }
        if (meter === null) {
          next[id] = { peak: 0, position: 'silent' };
          continue;
        }
        try {
          if (scratchLeft.length !== meter.left.fftSize) {
            scratchLeft = new Float32Array(meter.left.fftSize);
          }
          if (scratchRight.length !== meter.right.fftSize) {
            scratchRight = new Float32Array(meter.right.fftSize);
          }
          meter.left.getFloatTimeDomainData(scratchLeft);
          meter.right.getFloatTimeDomainData(scratchRight);
          const peak = Math.round(
            meterFill(
              Math.max(computeMeter(scratchLeft).peakDb, computeMeter(scratchRight).peakDb),
            ) * 100,
          );
          if (peak > 0) anySignal = true;
          next[id] = { peak, position: meter.position };
        } catch {
          next[id] = undefined;
        }
      }
      setMeterState((prev) => {
        if (prev.scope === meterScope) {
          const same = ids.every((id) => {
            const a = prev.values[id];
            const b = next[id];
            if (a === undefined && b === undefined) return true;
            if (a === undefined || b === undefined) return false;
            return a.position === b.position && Math.abs(a.peak - b.peak) < METER_CHANGE_EPSILON;
          });
          if (same) return prev;
        }
        return { scope: meterScope, values: next };
      });
      if (playing === false && !anySignal) {
        stopTimer();
      }
    };
    sample();
    if (playing !== false) {
      timer = window.setInterval(sample, 100);
    }
    return () => {
      active = false;
      stopTimer();
    };
  }, [tab, meterKey, meterScope, readClipAnalyser, playing]);

  const [workflowId, setWorkflowId] = useState(AUDIO_WORKFLOW_PRESETS[0]!.id);
  // The processing plan and Apply appear only after a preset is chosen (T-D15).
  const [chosenWorkflowId, setChosenWorkflowId] = useState<string | null>(null);
  // The engine status is one shared popup: Escape, an outside click and a second popup close it (T-P05).
  const engineStatus = usePopup(POPUP_IDS.audioEngineStatus);
  const [scopeId, setScopeId] = useState<AudioEnhanceScopeId>('timeline');
  const [device, setDevice] = useState<'gpu' | 'cpu'>('gpu');
  const [modelCachePath, setModelCachePath] = useState(DEFAULT_MODEL_CACHE_PATH);
  const [capabilityFilter, setCapabilityFilter] = useState<CapabilityFilter>('all');
  const [workers, setWorkers] = useState<readonly BrowserWorker[]>([]);
  const [providers, setProviders] = useState<readonly BrowserReasoningProvider[]>([]);
  const [remoteConfirmWorkflowId, setRemoteConfirmWorkflowId] = useState<string | null>(null);
  const [runningTarget, setRunningTarget] = useState<AudioExecutionTarget | null>(null);
  const [reviewingWorkflow, setReviewingWorkflow] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const client = useMemo(() => new BrowserControlPlaneClient(), []);
  useEffect(() => {
    let cancelled = false;
    const refreshRuntime = async () => {
      const [workerResult, providerResult] = await Promise.allSettled([
        client.workers(),
        client.reasoningProviders(),
      ]);
      if (cancelled) return;
      if (workerResult.status === 'fulfilled') setWorkers(workerResult.value);
      if (providerResult.status === 'fulfilled') setProviders(providerResult.value);
      if (workerResult.status === 'rejected' && providerResult.status === 'rejected') {
        throw workerResult.reason ?? providerResult.reason;
      }
    };
    const polling = new BoundedPollingLoop(refreshRuntime);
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
  }, [client]);
  useEffect(() => {
    if (remoteConfirmWorkflowId === null) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRemoteConfirmWorkflowId(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [remoteConfirmWorkflowId]);
  const dispatch = (command: AudioCommand, label: string) => {
    try {
      const { state } = applyAudioCommand(prepareAudioCommandState(audioState, clipIds), command);
      onAudioPreview?.(undefined);
      onAudioChange(state, label);
    } catch (error) {
      console.warn('audio command rejected', error);
    }
  };
  const previewCommand = (command: AudioCommand) => {
    if (onAudioPreview === undefined) return;
    try {
      const { state } = applyAudioCommand(prepareAudioCommandState(audioState, clipIds), command);
      onAudioPreview(state);
    } catch {
      /* ignore transient preview error */
    }
  };
  const clearPreview = () => onAudioPreview?.(undefined);

  const selectedWorkflow =
    AUDIO_WORKFLOW_PRESETS.find((preset) => preset.id === workflowId) ?? AUDIO_WORKFLOW_PRESETS[0]!;
  const resolvedEnhanceScopes = useMemo<readonly AudioEnhanceScopeOption[]>(
    () =>
      enhanceScopes ?? [
        {
          id: 'selection',
          label: 'Selected',
          description: 'Select timeline clips to target them directly.',
          clipIds: [],
        },
        {
          id: 'track',
          label: 'Track',
          description: 'Select a timeline clip to target its track.',
          clipIds: [],
        },
        {
          id: 'timeline',
          label: 'Timeline',
          description: `${clipIds.length} timeline clip${clipIds.length === 1 ? '' : 's'}`,
          clipIds,
        },
      ],
    [clipIds, enhanceScopes],
  );
  const selectedScope =
    resolvedEnhanceScopes.find((scope) => scope.id === scopeId) ??
    resolvedEnhanceScopes.find((scope) => scope.id === 'timeline') ??
    resolvedEnhanceScopes[0]!;
  const workflowGraph = useMemo(
    () => buildAudioWorkflowGraph(selectedWorkflow.id),
    [selectedWorkflow.id],
  );
  const workflowResources = useMemo(
    () => summarizeLocalAudioResources(selectedWorkflow.steps),
    [selectedWorkflow.steps],
  );
  const visibleCapabilities = useMemo(
    () =>
      capabilityFilter === 'all'
        ? AUDIO_ATOMIC_CAPABILITIES
        : AUDIO_ATOMIC_CAPABILITIES.filter(({ target }) => target === capabilityFilter),
    [capabilityFilter],
  );
  const master = audioState.buses.find((bus) => bus.id === 'master') ?? audioState.buses[0];
  const limiter = master?.masterLimiter ?? DEFAULT_MASTER_LIMITER;
  const keyframe = (
    binding:
      ReturnType<typeof audioClipPropertyBinding> | ReturnType<typeof audioBusPropertyBinding>,
    value: number | boolean,
    label: string,
  ) => {
    if (project === undefined || onDispatch === undefined) return {};
    return {
      animationState: audioKeyframeState(project, binding, playheadUs),
      onToggleAnimation: () =>
        onDispatch(audioKeyframeTransaction(project, binding, playheadUs, value, label)),
    };
  };
  const noClips = clipIds.length === 0;
  const clipsInactive = tab === 'mix' && noClips;
  const now = Date.now();
  const connectedWorker = selectConnectedAudioWorker(workers, now);
  const localWorkerReady = connectedWorker !== undefined;
  const hasRecentPairedWorker = workers.some(
    (worker) =>
      worker.paired &&
      !worker.revoked &&
      worker.lastSeenAt !== undefined &&
      now - worker.lastSeenAt < 35_000,
  );
  const localWorkerLabel = localWorkerReady
    ? 'Connected'
    : hasRecentPairedWorker
      ? 'Missing audio.ml-denoise'
      : 'Disconnected';
  const remoteProvider = selectAudioReasoningProvider(providers);
  const remoteProviderLabel = remoteProvider === undefined ? 'Unavailable' : 'Online';
  const browserDspReady = selectedScope.clipIds.length > 0 && onRunBrowserDsp !== undefined;
  const localRunReady =
    selectedScope.clipIds.length > 0 && localWorkerReady && onRunLocalWorker !== undefined;
  const remoteRunReady =
    selectedScope.clipIds.length > 0 &&
    remoteProvider !== undefined &&
    onRunRemoteMediaJob !== undefined;
  const runReadinessId = `audio-${selectedWorkflow.id}-runtime-readiness`;
  const remoteConfirmWorkflow = AUDIO_WORKFLOW_PRESETS.find(
    (workflow) => workflow.id === remoteConfirmWorkflowId,
  );
  const executionPlan = useMemo(
    () =>
      buildAudioWorkflowExecutionPlan(selectedWorkflow.id, {
        browserDsp: browserDspReady,
        localWorker: localWorkerReady && onRunLocalWorker !== undefined,
        remoteProvider: remoteProvider !== undefined && onRunRemoteMediaJob !== undefined,
      }),
    [
      browserDspReady,
      remoteProvider,
      localWorkerReady,
      onRunRemoteMediaJob,
      onRunLocalWorker,
      selectedWorkflow.id,
    ],
  );
  const applyBrowserWorkflow = async () => {
    if (
      onRunBrowserDsp === undefined ||
      !executionPlan.browserDspRunnable ||
      selectedScope.clipIds.length === 0 ||
      runningTarget !== null
    )
      return;
    setRunError(null);
    setRunningTarget('browser-dsp');
    try {
      await onRunBrowserDsp(selectedWorkflow.id, selectedScope.clipIds);
      setReviewingWorkflow(null);
    } catch (error) {
      console.warn('browser audio workflow rejected', error);
      setRunError(error instanceof Error ? error.message : 'Could not apply Browser DSP workflow');
    } finally {
      setRunningTarget(null);
    }
  };
  const runExternalWorkflow = async (
    target: 'local-worker' | 'vps-orchestrated',
    workflow: string,
    callback: ((workflowId: string) => void | Promise<void>) | undefined,
  ) => {
    if (callback === undefined || runningTarget !== null) return;
    setRunError(null);
    setRunningTarget(target);
    try {
      if (target === 'vps-orchestrated') {
        const bridge = createJoyMediaJobBridge({
          submit: async (request) => {
            await callback(request.jobId);
          },
        });
        await bridge.submit({
          jobId: workflow,
          kind: 'audio',
          providerId: remoteProvider?.providerId ?? '',
          remoteUpload: true,
          // This path is reached only from the explicit confirmation dialog.
          approved: true,
        });
      } else {
        await callback(workflow);
      }
    } catch (error) {
      console.warn(`audio ${target} workflow rejected`, error);
      setRunError(error instanceof Error ? error.message : `Could not run ${target} workflow`);
    } finally {
      setRunningTarget(null);
    }
  };

  return (
    <PanelShell
      title="Audio"
      iconUrl={panelTabIconUrl('audio')}
      icon={(() => {
        const Svg = panelTabSvgIcon('audio');
        return Svg === undefined ? undefined : <Svg />;
      })()}
      className="audio-panel"
      tabs={TABS}
      activeTab={tab}
      onTabChange={setTab}
      {...(clipsInactive ? { note: 'Place clips on the timeline to mix audio.' } : {})}
    >
      {tab === 'enhance' && (
        <div className="audio-studio-stack audio-enhance-workspace">
          <section className="audio-enhance-target" aria-label="Enhance target">
            <div className="audio-enhance-target-heading">
              <div className="audio-enhance-heading-main">
                <span className="icon-tool audio-enhance-heading-icon" aria-hidden="true">
                  <LayersIcon />
                </span>
                <div className="audio-enhance-target-copy">
                  <strong>Enhance target</strong>
                  <span>{selectedScope.description}</span>
                </div>
              </div>
              <span className="audio-source-status" data-state={noClips ? 'idle' : 'ready'}>
                {noClips
                  ? 'Add clips first'
                  : `${selectedScope.clipIds.length} clip${selectedScope.clipIds.length === 1 ? '' : 's'}`}
              </span>
            </div>
            <div
              className="audio-enhance-scope-options"
              role="group"
              aria-label="Enhancement scope"
            >
              {resolvedEnhanceScopes.map((scope) => (
                <button
                  key={scope.id}
                  type="button"
                  className="audio-enhance-scope-button"
                  aria-pressed={scope.id === selectedScope.id}
                  disabled={scope.clipIds.length === 0}
                  onClick={() => {
                    setScopeId(scope.id);
                    setReviewingWorkflow(null);
                  }}
                >
                  {scope.label}
                  <span>{scope.clipIds.length}</span>
                </button>
              ))}
            </div>
          </section>

          <section className="audio-enhance-route-summary" aria-label="Enhancement runtime summary">
            <div className="audio-engine-status" ref={engineStatus.rootRef}>
              <button
                type="button"
                className="icon-button audio-engine-status-button"
                aria-label="Engine status"
                title="Engine status"
                aria-expanded={engineStatus.open}
                aria-haspopup="dialog"
                aria-controls="audio-engine-status-popover"
                data-popup-trigger={POPUP_IDS.audioEngineStatus}
                onClick={(event) => engineStatus.toggle(event.currentTarget)}
              >
                <InfoIcon />
              </button>
              {engineStatus.open && (
                <section
                  id="audio-engine-status-popover"
                  role="dialog"
                  className="audio-engine-status-popover"
                  aria-label="Engine status"
                >
                  <div className="audio-engine-status-heading">
                    <strong>Engine status</strong>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="Close engine status"
                      title="Close"
                      onClick={() => engineStatus.close()}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                  <span data-state={browserDspReady ? 'ready' : 'blocked'}>
                    <DeviceProcessorIcon />
                    <span>Browser DSP {browserDspReady ? 'ready' : 'needs clips'}</span>
                  </span>
                  <span data-state={localWorkerReady ? 'ready' : 'blocked'}>
                    <AudioWorkerIcon />
                    <span>Local device {localWorkerReady ? 'connected' : 'disconnected'}</span>
                  </span>
                </section>
              )}
            </div>
            <div
              className="timeline-audio-dsp-pills"
              title="Real-time Audio DSP: DeepFilterNet & Normalization"
            >
              <span
                className={`audio-dsp-pill dsp-dfn ${!noClips ? 'is-active' : 'is-ready'}`}
                title="Noise reduction (DeepFilterNet), real time"
              >
                Noise reduction
              </span>
              <span
                className={`audio-dsp-pill dsp-norm ${!noClips ? 'is-active' : 'is-ready'}`}
                title="Loudness normalization (EBU R128)"
              >
                Loudness
              </span>
            </div>
            <button
              type="button"
              className="icon-button audio-enhance-runtime-button"
              aria-label="Open Audio Runtime"
              title="Open Audio Runtime"
              data-guide="Open Runtime"
              onClick={() => setTab('runtime')}
            >
              <TuningIcon />
            </button>
          </section>

          <section className="audio-workflow-section" aria-label="Audio AI workflows">
            <div className="audio-section-heading">
              <span className="icon-tool audio-workflow-icon" aria-hidden="true">
                <WorkflowPathIcon />
              </span>
              <div>
                <strong>Choose an enhancement</strong>
                <span>Review exact coverage before audio is changed</span>
              </div>
            </div>
            <div
              className="audio-workflow-pickers"
              role="group"
              aria-label="Audio workflow presets"
            >
              {AUDIO_WORKFLOW_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="audio-workflow-choice"
                  aria-pressed={preset.id === selectedWorkflow.id}
                  title={preset.command}
                  onClick={() => {
                    setWorkflowId(preset.id);
                    setChosenWorkflowId(preset.id);
                    setReviewingWorkflow(null);
                  }}
                >
                  <strong>{preset.label}</strong>
                  <span>{preset.steps.length} steps</span>
                </button>
              ))}
            </div>
            <div className="audio-workflow-card">
              <div className="audio-workflow-card-heading">
                <div className="audio-workflow-card-title">
                  <span className="icon-tool audio-workflow-card-icon" aria-hidden="true">
                    <AudioIcon />
                  </span>
                  <div className="audio-workflow-card-copy">
                    <strong>{selectedWorkflow.label}</strong>
                    <span>{selectedWorkflow.steps.length} processing steps</span>
                  </div>
                </div>
                <p className="audio-workflow-command">“{selectedWorkflow.command}”</p>
              </div>
              <ol
                className="audio-workflow-steps"
                aria-label={`${selectedWorkflow.label} workflow path`}
              >
                {workflowGraph.nodes.map((node, index) => (
                  <li key={node.id}>
                    <span className="audio-workflow-step-icon" aria-hidden="true">
                      <AudioWorkflowStepIcon capabilityId={node.id} />
                    </span>
                    <span className="audio-workflow-step-label">{node.label}</span>
                    {index < workflowGraph.nodes.length - 1 && (
                      <span className="audio-workflow-step-connector" aria-hidden="true">
                        <ChevronRightIcon />
                      </span>
                    )}
                  </li>
                ))}
              </ol>
              <div className="audio-workflow-resources" aria-label="Workflow resource estimate">
                {workflowResources.modelCount === 0 ? (
                  <ResourcePill value="Browser" label="DSP" />
                ) : (
                  <>
                    <ResourcePill value={`${workflowResources.ramGb}G`} label="RAM" />
                    <ResourcePill value={`${workflowResources.vramGb}G`} label="VRAM" />
                    <ResourcePill value={`${workflowResources.diskGb}G`} label="Disk" />
                    <ResourcePill value={String(workflowResources.modelCount)} label="models" />
                  </>
                )}
              </div>
              {chosenWorkflowId !== null && (
                <section className="audio-execution-plan" aria-label="Processing plan">
                  <div className="audio-execution-plan-heading">
                    <strong>Processing plan</strong>
                    <span data-state={executionPlan.blockedSteps === 0 ? 'ready' : 'blocked'}>
                      {executionPlan.readySteps}/{executionPlan.steps.length} ready
                    </span>
                  </div>
                  <ul>
                    {executionPlan.steps.map((step) => (
                      <li key={step.id} data-state={step.ready ? 'ready' : 'blocked'}>
                        <span>{step.label}</span>
                        <span>{audioExecutionTargetLabel(step.target)}</span>
                        <small>{step.ready ? 'Ready' : step.reason}</small>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {chosenWorkflowId !== null && (
                <div className="audio-enhance-apply">
                  {selectedScope.clipIds.length === 0 ? (
                    <span>Select a target with clips to continue.</span>
                  ) : executionPlan.browserDspRunnable ? (
                    reviewingWorkflow === selectedWorkflow.id ? (
                      <div className="audio-enhance-review" data-audio-review>
                        <span>
                          Review: apply {selectedWorkflow.label} to {selectedScope.clipIds.length}{' '}
                          clip
                          {selectedScope.clipIds.length === 1 ? '' : 's'}.
                        </span>
                        <div>
                          <button
                            type="button"
                            className="icon-button"
                            aria-label="Back to enhancement review"
                            title="Back to enhancement review"
                            data-guide="Back"
                            onClick={() => setReviewingWorkflow(null)}
                          >
                            <CloseIcon />
                          </button>
                          <button
                            type="button"
                            className="icon-button icon-button-labeled is-primary"
                            aria-label={
                              runningTarget === 'browser-dsp' ? 'Applying changes' : 'Apply changes'
                            }
                            title={
                              runningTarget === 'browser-dsp' ? 'Applying changes' : 'Apply changes'
                            }
                            data-guide={
                              runningTarget === 'browser-dsp' ? 'Applying changes' : 'Apply changes'
                            }
                            disabled={runningTarget !== null}
                            onClick={() => void applyBrowserWorkflow()}
                          >
                            <CheckIcon />
                            <span>{runningTarget === 'browser-dsp' ? 'Applying…' : 'Apply'}</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="icon-button icon-button-labeled audio-enhance-primary"
                        aria-label={`Review ${selectedWorkflow.label} changes`}
                        title={`Review ${selectedWorkflow.label} changes`}
                        data-guide="Review changes"
                        data-audio-review-workflow
                        onClick={() => setReviewingWorkflow(selectedWorkflow.id)}
                      >
                        <SlidersIcon />
                        <span>Review</span>
                      </button>
                    )
                  ) : (
                    <span>
                      This preset is not fully wired. Review the blocked steps or open Runtime.
                    </span>
                  )}
                  {runError !== null && (
                    <span className="audio-run-error" role="alert" data-audio-run-error>
                      {runError}
                    </span>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {tab === 'runtime' && (
        <div className="audio-model-manager audio-runtime-tab">
          <section className="audio-runtime-summary" aria-label="Runtime summary">
            <div className="audio-runtime-summary-head">
              <span className="icon-tool audio-card-badge" aria-hidden="true">
                <DeviceProcessorIcon />
              </span>
              <strong>Runtime readiness</strong>
            </div>
            <div className="audio-runtime-summary-rows">
              <div className="audio-runtime-summary-row">
                <span className="audio-runtime-summary-key">Browser DSP:</span>
                <span
                  className="audio-runtime-status-pill"
                  data-state={clipIds.length > 0 ? 'ready' : 'idle'}
                >
                  {clipIds.length > 0 ? 'Ready' : 'Needs clips'}
                </span>
              </div>
              <div className="audio-runtime-summary-row">
                <span className="audio-runtime-summary-key">Local device:</span>
                <span
                  className="audio-runtime-status-pill"
                  data-state={localWorkerReady ? 'ready' : 'warn'}
                  title={localWorkerLabel}
                >
                  {localWorkerLabel}
                </span>
              </div>
              <div className="audio-runtime-summary-row">
                <span className="audio-runtime-summary-key">Remote Provider:</span>
                <span
                  className="audio-runtime-status-pill"
                  data-state={remoteProvider === undefined ? 'idle' : 'ready'}
                >
                  {remoteProviderLabel}
                </span>
              </div>
            </div>
          </section>
          <section className="audio-runtime-section" aria-label="Audio runtime controls">
            <div className="audio-runtime-grid">
              <div
                className="audio-runtime-cell"
                data-state={localWorkerReady ? 'online' : 'pairing'}
              >
                <span className="icon-tool" aria-hidden="true">
                  <AudioWorkerIcon />
                </span>
                <strong>Local device</strong>
                <span title={localWorkerLabel}>{localWorkerLabel}</span>
              </div>
              <div
                className="audio-runtime-cell"
                data-state={remoteProvider === undefined ? 'offline' : 'online'}
              >
                <span className="icon-tool" aria-hidden="true">
                  <CloudIcon />
                </span>
                <strong>Remote Provider</strong>
                <span>{remoteProviderLabel}</span>
              </div>
              <label className="audio-runtime-cell audio-runtime-control">
                <span className="icon-tool audio-device-icon" aria-hidden="true">
                  <DeviceProcessorIcon />
                </span>
                <strong>Device</strong>
                <select
                  value={device}
                  aria-label="Audio processing device"
                  onChange={(event) =>
                    setDevice(event.currentTarget.value === 'cpu' ? 'cpu' : 'gpu')
                  }
                >
                  <option value="gpu">GPU</option>
                  <option value="cpu">CPU</option>
                </select>
              </label>
            </div>
            <details className="audio-runtime-settings">
              <summary>
                <StorageFolderIcon />
                <strong>Runtime settings</strong>
                <span>Local model cache</span>
              </summary>
              <label className="audio-runtime-path">
                <span className="audio-runtime-path-label">
                  <StorageFolderIcon />
                  Model Cache
                </span>
                <input
                  type="text"
                  value={modelCachePath}
                  aria-label="Audio model cache path"
                  onChange={(event) => setModelCachePath(event.currentTarget.value)}
                />
              </label>
            </details>
            <div className="audio-run-action audio-runtime-run-action">
              <span className="audio-run-readiness" id={runReadinessId}>
                {selectedScope.clipIds.length === 0
                  ? 'Select clips in Enhance before routing audio'
                  : 'Run the selected enhancement on an external target'}
              </span>
              <div
                className="audio-route-actions"
                role="group"
                aria-label="Runtime execution target"
              >
                <button
                  type="button"
                  className="audio-run-button"
                  data-audio-route="local-worker"
                  aria-label={`Run ${selectedWorkflow.label} on this device`}
                  aria-describedby={runReadinessId}
                  title={
                    localRunReady
                      ? 'Run on this device'
                      : !localWorkerReady
                        ? 'Connect a local device to run'
                        : 'Local device execution is not connected'
                  }
                  disabled={!localRunReady || runningTarget !== null}
                  onClick={() => {
                    if (localRunReady) {
                      void runExternalWorkflow(
                        'local-worker',
                        selectedWorkflow.id,
                        onRunLocalWorker,
                      );
                    }
                  }}
                >
                  <AudioWorkerIcon />
                  <span>{runningTarget === 'local-worker' ? 'Running…' : 'Run Local'}</span>
                </button>
                <button
                  type="button"
                  className="audio-run-button"
                  data-audio-route="vps-orchestrated"
                  aria-label={`Run ${selectedWorkflow.label} with Remote Provider`}
                  aria-describedby={runReadinessId}
                  title={
                    remoteRunReady
                      ? `Confirm remote provider run with ${remoteProvider?.providerId ?? 'provider'}`
                      : remoteProvider === undefined
                        ? 'Configure a remote provider to run'
                        : 'Remote provider execution is not connected'
                  }
                  disabled={!remoteRunReady || runningTarget !== null}
                  onClick={() => {
                    if (remoteRunReady) setRemoteConfirmWorkflowId(selectedWorkflow.id);
                  }}
                >
                  <CloudIcon />
                  <span>{runningTarget === 'vps-orchestrated' ? 'Running…' : 'Run Cloud'}</span>
                </button>
              </div>
              {runError !== null && (
                <span className="audio-run-error" role="alert" data-audio-run-error>
                  {runError}
                </span>
              )}
            </div>
          </section>
          <section className="audio-model-summary" aria-label="Audio model manager">
            <div className="audio-model-summary-head">
              <div className="audio-model-summary-title">
                <span className="icon-tool audio-card-badge" aria-hidden="true">
                  <AudioIcon />
                </span>
                <strong>Audio Models</strong>
              </div>
              <ResourcePill value={String(AUDIO_MODEL_CATALOG.length)} label="models" />
            </div>
            <ResourcePill value={modelCachePath} label="cache" />
          </section>
          <ul className="audio-model-list">
            {AUDIO_MODEL_CATALOG.map((model) => (
              <ModelRow key={model.id} model={model} />
            ))}
          </ul>
          <details className="audio-capability-library">
            <summary>
              <div className="audio-capability-summary-top">
                <span className="icon-tool audio-card-badge" aria-hidden="true">
                  <SlidersIcon />
                </span>
                <strong>Capability Library</strong>
                <span className="audio-capability-count">
                  {AUDIO_ATOMIC_CAPABILITIES.length} capabilities
                </span>
              </div>
              <small>Browse routes and future building blocks</small>
            </summary>
            <div className="audio-capability-section" aria-label="Audio capabilities">
              <div
                className="audio-capability-filters"
                role="group"
                aria-label="Filter capabilities by target"
              >
                {CAPABILITY_FILTERS.map((filter) => {
                  const count =
                    filter.id === 'all'
                      ? AUDIO_ATOMIC_CAPABILITIES.length
                      : AUDIO_ATOMIC_CAPABILITIES.filter(({ target }) => target === filter.id)
                          .length;
                  return (
                    <button
                      key={filter.id}
                      type="button"
                      className="audio-capability-filter"
                      aria-label={`${filter.label}: ${count} ${count === 1 ? 'capability' : 'capabilities'}`}
                      aria-pressed={capabilityFilter === filter.id}
                      onClick={() => setCapabilityFilter(filter.id)}
                    >
                      {filter.label}
                      <span aria-hidden="true">{count}</span>
                    </button>
                  );
                })}
              </div>
              <ul className="audio-capability-grid">
                {visibleCapabilities.map((capability) => (
                  <CapabilityTile key={capability.id} capability={capability} />
                ))}
              </ul>
            </div>
          </details>
        </div>
      )}

      {remoteConfirmWorkflowId !== null && remoteConfirmWorkflow !== undefined && (
        <div className="audio-cloud-confirm-backdrop">
          <section
            className="audio-cloud-confirm-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="audio-cloud-confirm-title"
            aria-describedby="audio-cloud-confirm-description"
            data-audio-cloud-confirmation
          >
            <h3 id="audio-cloud-confirm-title">Run with a remote provider?</h3>
            <p id="audio-cloud-confirm-description">
              {remoteConfirmWorkflow.label} sends selected audio to{' '}
              {remoteProvider?.providerId ?? 'the configured remote provider'} and may use paid
              credits.
            </p>
            <div className="audio-cloud-confirm-actions">
              <button type="button" onClick={() => setRemoteConfirmWorkflowId(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="is-primary"
                autoFocus
                onClick={() => {
                  const workflow = remoteConfirmWorkflowId;
                  setRemoteConfirmWorkflowId(null);
                  void runExternalWorkflow('vps-orchestrated', workflow, onRunRemoteMediaJob);
                }}
              >
                Run remote job
              </button>
            </div>
          </section>
        </div>
      )}

      {tab === 'mix' && (
        <div className="audio-mix-workspace">
          <div className="audio-mix-header">
            <div className="audio-mix-header-meta">
              <div className="audio-mix-header-title-wrap">
                <span className="icon-tool audio-card-badge" aria-hidden="true">
                  <MasterBusIcon />
                </span>
                <span className="audio-mix-header-title">Clip mixer</span>
              </div>
              <div
                className="timeline-audio-dsp-pills"
                title="Real-time Audio DSP: DeepFilterNet & Normalization"
              >
                <span
                  className={`audio-dsp-pill dsp-dfn ${!noClips ? 'is-active' : 'is-ready'}`}
                  title="Noise reduction (DeepFilterNet), real time"
                >
                  Noise reduction
                </span>
                <span
                  className={`audio-dsp-pill dsp-norm ${!noClips ? 'is-active' : 'is-ready'}`}
                  title="Loudness normalization (EBU R128)"
                >
                  Loudness
                </span>
              </div>
            </div>
          </div>

          {master !== undefined && (
            <div className="audio-strip audio-strip-master">
              <div className="audio-strip-head">
                <strong>Master bus</strong>
                <span className="audio-strip-status">{master.mute ? 'Muted' : 'Live'}</span>
              </div>
              <TwoPhaseRangeRow
                targetKey={`master:${master.id}:gain`}
                label="Master gain"
                value={master.gain}
                formatValue={(v) => v.toFixed(2)}
                min={0}
                max={2}
                step={0.01}
                ariaLabel="Master gain"
                title="Master gain"
                wrapControl
                keyframeProps={keyframe(
                  audioBusPropertyBinding(master.id, 'gain'),
                  master.gain,
                  'Master gain',
                )}
                onPreview={(gain) =>
                  previewCommand({ type: 'audioBus.setGain', payload: { busId: master.id, gain } })
                }
                onPreviewEnd={clearPreview}
                onCommit={(gain) =>
                  dispatch(
                    {
                      type: 'audioBus.setGain',
                      payload: { busId: master.id, gain },
                    },
                    `Master gain ${gain.toFixed(2)}`,
                  )
                }
              />
              <TwoPhaseRangeRow
                targetKey={`master:${master.id}:pan`}
                label="Master pan"
                value={master.pan}
                formatValue={(v) => v.toFixed(2)}
                min={-1}
                max={1}
                step={0.01}
                ariaLabel="Master pan"
                title="Master pan"
                wrapControl
                keyframeProps={keyframe(
                  audioBusPropertyBinding(master.id, 'pan'),
                  master.pan,
                  'Master pan',
                )}
                onPreview={(pan) =>
                  previewCommand({ type: 'audioBus.setPan', payload: { busId: master.id, pan } })
                }
                onPreviewEnd={clearPreview}
                onCommit={(pan) =>
                  dispatch(
                    {
                      type: 'audioBus.setPan',
                      payload: { busId: master.id, pan },
                    },
                    `Master pan ${pan.toFixed(2)}`,
                  )
                }
              />
              <PropertyRow
                label="Master mute"
                value={master.mute ? 'Muted' : 'Live'}
                layout="inline"
                {...keyframe(
                  audioBusPropertyBinding(master.id, 'mute'),
                  master.mute,
                  'Master mute',
                )}
              >
                <button
                  type="button"
                  className="icon-button audio-mix-toggle"
                  aria-pressed={master.mute}
                  aria-label="Mute master bus"
                  title="Mute master bus"
                  data-guide="Mute master bus"
                  onClick={() =>
                    dispatch(
                      {
                        type: 'audioBus.setMute',
                        payload: { busId: master.id, mute: !master.mute },
                      },
                      `Mute master bus`,
                    )
                  }
                >
                  {master.mute ? <MuteIcon /> : <SpeakerOnIcon />}
                </button>
              </PropertyRow>
              <PropertyRow
                label="Master limiter"
                value={limiter.enabled ? 'On' : 'Off'}
                layout="inline"
              >
                <button
                  type="button"
                  className={`audio-mix-pill-toggle${limiter.enabled ? ' is-on' : ''}`}
                  aria-label="Enable master limiter"
                  aria-pressed={limiter.enabled}
                  onClick={() =>
                    dispatch(
                      {
                        type: 'audioBus.setMasterLimiter',
                        payload: {
                          busId: master.id,
                          masterLimiter: { ...limiter, enabled: !limiter.enabled },
                        },
                      },
                      limiter.enabled ? 'Disable master limiter' : 'Enable master limiter',
                    )
                  }
                >
                  {limiter.enabled ? 'On' : 'Off'}
                </button>
              </PropertyRow>
              <div className="audio-limiter-group">
                <LimiterNumber
                  key={`ceiling-${master.id}`}
                  label="Limiter ceiling (dBFS)"
                  value={limiter.ceiling}
                  min={-120}
                  max={0}
                  step="any"
                  valid={(value) => Number.isFinite(value) && value >= -120 && value <= 0}
                  help="Sample-peak ceiling before encoding: -120 to 0 dBFS. Encoded audio may peak higher."
                  onCommit={(ceiling) =>
                    dispatch(
                      {
                        type: 'audioBus.setMasterLimiter',
                        payload: { busId: master.id, masterLimiter: { ...limiter, ceiling } },
                      },
                      'Set limiter ceiling',
                    )
                  }
                />
                <LimiterNumber
                  key={`release-${master.id}`}
                  label="Limiter release (microseconds)"
                  value={limiter.releaseUs}
                  min={0}
                  max={Number.MAX_SAFE_INTEGER}
                  step={1}
                  valid={(value) => Number.isSafeInteger(value) && value >= 0}
                  help="Release: a whole number of microseconds from 0 to 9007199254740991."
                  onCommit={(releaseUs) =>
                    dispatch(
                      {
                        type: 'audioBus.setMasterLimiter',
                        payload: { busId: master.id, masterLimiter: { ...limiter, releaseUs } },
                      },
                      'Set limiter release',
                    )
                  }
                />
              </div>
            </div>
          )}
          {trackRows?.map((row) => {
            const bus = audioState.buses.find(
              (item) =>
                item.track?.compositionId === row.compositionId &&
                item.track.trackId === row.trackId,
            );
            const previewTrackEdit = (property: 'gain' | 'pan', value: number) => {
              if (!row.available || onAudioPreview === undefined) return;
              if (bus === undefined) {
                previewCommand({
                  type: 'audioBus.create',
                  payload: {
                    id: `track-preview:${row.compositionId}:${row.trackId}`,
                    name: row.label,
                    track: { compositionId: row.compositionId, trackId: row.trackId },
                    [property]: value,
                  },
                });
              } else if (property === 'gain') {
                previewCommand({
                  type: 'audioBus.setGain',
                  payload: { busId: bus.id, gain: value },
                });
              } else {
                previewCommand({ type: 'audioBus.setPan', payload: { busId: bus.id, pan: value } });
              }
            };
            const edit = (property: 'gain' | 'pan' | 'mute', value: number | boolean) => {
              if (!row.available) return;
              if (bus === undefined) {
                let id = `track-${crypto.randomUUID()}`;
                while (audioState.buses.some((item) => item.id === id))
                  id = `track-${crypto.randomUUID()}`;
                const payload = {
                  id,
                  name: row.label,
                  track: { compositionId: row.compositionId, trackId: row.trackId },
                  [property]: value,
                };
                dispatch({ type: 'audioBus.create', payload }, `Set ${row.label} ${property}`);
              } else if (property === 'mute')
                dispatch(
                  { type: 'audioBus.setMute', payload: { busId: bus.id, mute: value as boolean } },
                  `Set ${row.label} mute`,
                );
              else if (property === 'gain')
                dispatch(
                  { type: 'audioBus.setGain', payload: { busId: bus.id, gain: value as number } },
                  `Set ${row.label} gain`,
                );
              else
                dispatch(
                  { type: 'audioBus.setPan', payload: { busId: bus.id, pan: value as number } },
                  `Set ${row.label} pan`,
                );
            };
            const trackMuted = bus?.mute ?? false;
            return (
              <div
                className="audio-strip audio-strip-track"
                key={`${row.compositionId}:${row.trackId}`}
              >
                <div className="audio-strip-head">
                  <strong>{row.label} track</strong>
                  {row.available && (
                    <button
                      type="button"
                      className={`audio-mix-pill-toggle${trackMuted ? ' is-muted' : ''}`}
                      aria-label={`Mute ${row.label} track`}
                      aria-pressed={trackMuted}
                      onClick={() => edit('mute', !trackMuted)}
                    >
                      {trackMuted ? <MuteIcon /> : <SpeakerOnIcon />}
                      <span>Mute</span>
                    </button>
                  )}
                </div>
                {!row.available ? (
                  <span className="audio-strip-unavailable">
                    Track mixing and meter unavailable for this track
                  </span>
                ) : (
                  <>
                    <TwoPhaseRangeRow
                      targetKey={`track:${row.compositionId}:${row.trackId}:gain`}
                      label="Track gain"
                      value={bus?.gain ?? 1}
                      formatValue={(v) => v.toFixed(2)}
                      min={0}
                      max={2}
                      step={0.01}
                      ariaLabel={`${row.label} track gain`}
                      keyframeProps={
                        bus === undefined
                          ? undefined
                          : keyframe(
                              audioBusPropertyBinding(bus.id, 'gain'),
                              bus.gain,
                              'Track gain',
                            )
                      }
                      onPreview={(gain) => previewTrackEdit('gain', gain)}
                      onPreviewEnd={clearPreview}
                      onCommit={(gain) => edit('gain', gain)}
                    />
                    <TwoPhaseRangeRow
                      targetKey={`track:${row.compositionId}:${row.trackId}:pan`}
                      label="Track pan"
                      value={bus?.pan ?? 0}
                      formatValue={(v) => v.toFixed(2)}
                      min={-1}
                      max={1}
                      step={0.01}
                      ariaLabel={`${row.label} track pan`}
                      keyframeProps={
                        bus === undefined
                          ? undefined
                          : keyframe(audioBusPropertyBinding(bus.id, 'pan'), bus.pan, 'Track pan')
                      }
                      onPreview={(pan) => previewTrackEdit('pan', pan)}
                      onPreviewEnd={clearPreview}
                      onCommit={(pan) => edit('pan', pan)}
                    />
                    <TrackMeter
                      compositionId={row.compositionId}
                      trackId={row.trackId}
                      read={readTrackAnalyser}
                      playing={playing}
                    />
                  </>
                )}
              </div>
            );
          })}
          {(noClips ? ['-'] : clipIds).map((clipId, index) => {
            // Names are shown and announced; the clip id only keys the commands.
            const clipName = noClips ? '-' : (clipLabels?.[clipId] ?? `Audio ${index + 1}`);
            const clip = audioState.clips[clipId] ?? {
              gain: 1,
              pan: 0,
              mute: false,
              solo: false,
            };
            return (
              <div className="audio-strip audio-strip-clip" key={clipId}>
                <div className="audio-strip-flags">
                  <strong className="sr-only">{clipName}</strong>
                  <span className="audio-clip-id" title={clipName}>
                    {clipName.length > 14 ? `${clipName.slice(0, 12)}...` : clipName}
                  </span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-pressed={clip.solo}
                    aria-label={`${clip.solo ? 'Unsolo' : 'Solo'} ${clipName}`}
                    title={`${clip.solo ? 'Unsolo' : 'Solo'} ${clipName}`}
                    data-guide="Solo"
                    disabled={noClips}
                    onClick={() =>
                      dispatch(
                        { type: 'audioClip.setSolo', payload: { clipId, solo: !clip.solo } },
                        `Solo ${clipName}`,
                      )
                    }
                  >
                    <SoloIcon active={clip.solo} />
                  </button>
                </div>
                <TwoPhaseRangeRow
                  targetKey={`clip:${clipId}:gain`}
                  label="Gain"
                  value={clip.gain}
                  formatValue={(v) => v.toFixed(2)}
                  min={0}
                  max={2}
                  step={0.01}
                  ariaLabel={`Gain ${clipName}`}
                  title="Gain"
                  disabled={noClips}
                  wrapControl
                  keyframeProps={keyframe(
                    audioClipPropertyBinding(clipId, 'gain'),
                    clip.gain,
                    'Clip gain',
                  )}
                  onPreview={(gain) =>
                    previewCommand({ type: 'audioClip.setGain', payload: { clipId, gain } })
                  }
                  onPreviewEnd={clearPreview}
                  onCommit={(gain) =>
                    dispatch(
                      {
                        type: 'audioClip.setGain',
                        payload: { clipId, gain },
                      },
                      `Gain ${clipName}`,
                    )
                  }
                />
                <TwoPhaseRangeRow
                  targetKey={`clip:${clipId}:pan`}
                  label="Pan"
                  value={clip.pan}
                  formatValue={(v) => v.toFixed(2)}
                  min={-1}
                  max={1}
                  step={0.01}
                  ariaLabel={`Pan ${clipName}`}
                  title="Pan"
                  disabled={noClips}
                  wrapControl
                  keyframeProps={keyframe(
                    audioClipPropertyBinding(clipId, 'pan'),
                    clip.pan,
                    'Clip pan',
                  )}
                  onPreview={(pan) =>
                    previewCommand({ type: 'audioClip.setPan', payload: { clipId, pan } })
                  }
                  onPreviewEnd={clearPreview}
                  onCommit={(pan) =>
                    dispatch(
                      {
                        type: 'audioClip.setPan',
                        payload: { clipId, pan },
                      },
                      `Pan ${clipName}`,
                    )
                  }
                />
                <PropertyRow
                  label="Mute"
                  value={clip.mute ? 'Muted' : 'Live'}
                  layout="inline"
                  disabled={noClips}
                  {...keyframe(audioClipPropertyBinding(clipId, 'mute'), clip.mute, 'Clip mute')}
                >
                  <button
                    type="button"
                    className="icon-button audio-mix-toggle"
                    aria-pressed={clip.mute}
                    aria-label={`Mute ${clipName}`}
                    title={`Mute ${clipName}`}
                    data-guide="Mute"
                    disabled={noClips}
                    onClick={() =>
                      dispatch(
                        { type: 'audioClip.setMute', payload: { clipId, mute: !clip.mute } },
                        `Mute ${clipName}`,
                      )
                    }
                  >
                    {clip.mute ? <MuteIcon /> : <SpeakerOnIcon />}
                  </button>
                </PropertyRow>
                <div className="audio-fade-grid">
                  <PropertyRow label="Fade in" layout="inline" disabled={noClips}>
                    <div className="audio-mix-control">
                      <input
                        type="number"
                        min={0}
                        step={50}
                        value={Math.round((clip.fadeInUs ?? 0) / 1000)}
                        aria-label={`Fade in ${clipName} (ms)`}
                        title="Fade in (ms)"
                        disabled={noClips}
                        onChange={(event) =>
                          dispatch(
                            {
                              type: 'audioClip.setFade',
                              payload: {
                                clipId,
                                fadeInUs: Math.max(0, event.currentTarget.valueAsNumber) * 1000,
                                fadeInUsWasSet: true,
                              },
                            },
                            `Fade in ${clipName}`,
                          )
                        }
                      />
                      <span className="audio-mix-unit">ms</span>
                    </div>
                  </PropertyRow>
                  <PropertyRow label="Fade out" layout="inline" disabled={noClips}>
                    <div className="audio-mix-control">
                      <input
                        type="number"
                        min={0}
                        step={50}
                        value={Math.round((clip.fadeOutUs ?? 0) / 1000)}
                        aria-label={`Fade out ${clipName} (ms)`}
                        title="Fade out (ms)"
                        disabled={noClips}
                        onChange={(event) =>
                          dispatch(
                            {
                              type: 'audioClip.setFade',
                              payload: {
                                clipId,
                                fadeOutUs: Math.max(0, event.currentTarget.valueAsNumber) * 1000,
                                fadeOutUsWasSet: true,
                              },
                            },
                            `Fade out ${clipName}`,
                          )
                        }
                      />
                      <span className="audio-mix-unit">ms</span>
                    </div>
                  </PropertyRow>
                </div>
                {meterClipIds?.includes(clipId) && clipMeters[clipId] !== undefined ? (
                  <div
                    className="audio-meter"
                    role="meter"
                    aria-label={`Preview level ${clipName}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={clipMeters[clipId]!.peak}
                    aria-valuetext={`${clipMeters[clipId]!.peak}% — ${clipMeters[clipId]!.position === 'pre-track' ? 'before track and master controls' : clipMeters[clipId]!.position === 'post-master' ? 'after master controls' : 'silent'}`}
                    title={
                      clipMeters[clipId]!.position === 'pre-track'
                        ? 'Stereo preview peak before track and master controls'
                        : clipMeters[clipId]!.position === 'post-master'
                          ? 'Stereo preview peak after master controls'
                          : 'Preview silent'
                    }
                  >
                    <span style={{ width: `${clipMeters[clipId]!.peak}%` }} />
                  </div>
                ) : (
                  <div className="audio-meter-unavailable">Preview meter unavailable</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </PanelShell>
  );
}
