import { useMemo, useState } from 'react';
import { SectionAccordion } from './components/SectionAccordion.js';
import './AudioEnhancementPanel.css';

export type AudioEnhanceScopeKind = 'selected' | 'dialogue' | 'all-audio';
export type AudioEnhanceEngineKind = 'browser-dsp' | 'local-ai-worker';

export interface AudioEnhanceCandidateClip {
  readonly clipId: string;
  readonly label: string;
  readonly selected: boolean;
  readonly isDialogue: boolean;
  readonly hasAudio: boolean;
  readonly trackLocked: boolean;
}

export interface AudioScopeResolution {
  readonly scope: AudioEnhanceScopeKind;
  readonly eligibleClipIds: readonly string[];
  readonly skippedLockedIds: readonly string[];
  readonly skippedUnsupportedIds: readonly string[];
  readonly partialCoverage: boolean;
  readonly coverageLabel: string;
}

export interface AudioEnhancePresetSpec {
  readonly id: string;
  readonly label: string;
  readonly engine: AudioEnhanceEngineKind;
  readonly reversibleDirectUndo: boolean;
  readonly requiresReviewJob: boolean;
}

export const AUDIO_ENHANCE_PRESETS: readonly AudioEnhancePresetSpec[] = [
  {
    id: 'voice-polish',
    label: 'Voice Polish',
    engine: 'browser-dsp',
    reversibleDirectUndo: true,
    requiresReviewJob: false,
  },
  {
    id: 'loudness-r128',
    label: 'EBU R128 Loudness',
    engine: 'browser-dsp',
    reversibleDirectUndo: true,
    requiresReviewJob: false,
  },
  {
    id: 'deepfilternet-denoise',
    label: 'Noise Reduction (DeepFilterNet)',
    engine: 'local-ai-worker',
    reversibleDirectUndo: false,
    requiresReviewJob: true,
  },
];

/** 2C-05: Resolve unlocked compatible audio sources with explicit partial-coverage reporting. */
export function resolveAudioEnhancementScope(
  scope: AudioEnhanceScopeKind,
  clips: readonly AudioEnhanceCandidateClip[],
): AudioScopeResolution {
  const inScope = clips.filter((clip) => {
    if (scope === 'selected') return clip.selected;
    if (scope === 'dialogue') return clip.isDialogue;
    return true;
  });

  const eligibleClipIds: string[] = [];
  const skippedLockedIds: string[] = [];
  const skippedUnsupportedIds: string[] = [];

  for (const clip of inScope) {
    if (!clip.hasAudio) {
      skippedUnsupportedIds.push(clip.clipId);
    } else if (clip.trackLocked) {
      skippedLockedIds.push(clip.clipId);
    } else {
      eligibleClipIds.push(clip.clipId);
    }
  }

  const partialCoverage =
    eligibleClipIds.length > 0 && (skippedLockedIds.length > 0 || skippedUnsupportedIds.length > 0);
  const coverageLabel =
    eligibleClipIds.length === 0
      ? 'No unlocked audio clips in scope'
      : partialCoverage
        ? `${eligibleClipIds.length} ready · ${skippedLockedIds.length + skippedUnsupportedIds.length} skipped`
        : `${eligibleClipIds.length} clip${eligibleClipIds.length === 1 ? '' : 's'} ready`;

  return {
    scope,
    eligibleClipIds,
    skippedLockedIds,
    skippedUnsupportedIds,
    partialCoverage,
    coverageLabel,
  };
}

export interface ActiveAudioEnhanceJob {
  readonly jobId: string;
  readonly presetId: string;
  readonly progressPercent: number;
  readonly state: 'running' | 'review-ready' | 'failed';
  readonly error?: string;
}

export interface AudioEnhancementPanelProps {
  readonly clips: readonly AudioEnhanceCandidateClip[];
  readonly localWorkerReady: boolean;
  readonly activeJob?: ActiveAudioEnhanceJob;
  readonly onApplyBrowserDsp: (
    presetId: string,
    eligibleClipIds: readonly string[],
    options?: { readonly targetLufs?: '-14' | '-16' | '-24' },
  ) => void;
  readonly onStartLocalAiJob: (presetId: string, eligibleClipIds: readonly string[]) => void;
  readonly onCancelJob?: (jobId: string) => void;
  readonly onReviewJob?: (jobId: string) => void;
  readonly onOpenRuntimeSettings?: () => void;
}

/**
 * Concise Audio Enhancement accordions and truthful engine status controls (2C-05, 2C-06):
 * - Scope pills (`Selected clip`, `Dialogue`, `All audio`) with explicit partial-coverage readout.
 * - Direct one-click apply/Undo strictly for Browser DSP; local-AI worker keeps job progress, cancel & review.
 * - Zero developer capability cards or disabled download invitations.
 */
export function AudioEnhancementPanel({
  clips,
  localWorkerReady,
  activeJob,
  onApplyBrowserDsp,
  onStartLocalAiJob,
  onCancelJob,
  onReviewJob,
  onOpenRuntimeSettings,
}: AudioEnhancementPanelProps) {
  const [scope, setScope] = useState<AudioEnhanceScopeKind>('selected');
  const [targetLufs, setTargetLufs] = useState<'-14' | '-16' | '-24'>('-16');
  const [dspOpen, setDspOpen] = useState(true);
  const [localAiOpen, setLocalAiOpen] = useState(true);

  const resolution = useMemo(() => resolveAudioEnhancementScope(scope, clips), [clips, scope]);
  const hasEligible = resolution.eligibleClipIds.length > 0;
  const browserDspPresets = AUDIO_ENHANCE_PRESETS.filter((p) => p.engine === 'browser-dsp');
  const localAiPresets = AUDIO_ENHANCE_PRESETS.filter((p) => p.engine === 'local-ai-worker');

  return (
    <section
      className="joy-audio-enhance-panel"
      aria-label="Audio Enhancement"
      data-testid="enhance-audio-panel"
      data-scope={scope}
      data-target-lufs={targetLufs}
      data-coverage-partial={resolution.partialCoverage ? 'true' : 'false'}
      data-eligible-count={resolution.eligibleClipIds.length}
      data-skipped-locked-count={resolution.skippedLockedIds.length}
      data-local-worker-ready={localWorkerReady ? 'true' : 'false'}
    >
      <div className="joy-audio-enhance-header">
        <div className="joy-audio-enhance-scopes" role="group" aria-label="Audio enhancement scope">
          {(
            [
              ['selected', 'Selected clip'],
              ['dialogue', 'Dialogue'],
              ['all-audio', 'All audio'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`joy-audio-scope-pill${scope === id ? ' is-active' : ''}`}
              aria-pressed={scope === id}
              onClick={() => setScope(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="joy-audio-status-row" role="status">
          <span className="joy-audio-coverage">{resolution.coverageLabel}</span>
          <span className="joy-audio-engine-chip">
            {localWorkerReady ? 'Browser DSP & Local AI Ready' : 'Browser DSP Ready'}
          </span>
          {!localWorkerReady && onOpenRuntimeSettings !== undefined && (
            <button
              type="button"
              className="joy-audio-setup-btn"
              onClick={onOpenRuntimeSettings}
            >
              Setup
            </button>
          )}
        </div>
      </div>

      <div className="joy-audio-enhance-body">
        <SectionAccordion
          title="Voice & Loudness"
          summary="Browser DSP"
          open={dspOpen}
          onOpenChange={setDspOpen}
          anchorId="enhance.audio.dsp"
        >
          <div className="joy-audio-row-controls">
            <label className="joy-audio-row-label" htmlFor="joy-audio-lufs-select">
              Loudness target
            </label>
            <select
              id="joy-audio-lufs-select"
              className="joy-audio-select"
              aria-label="Loudness target LUFS"
              value={targetLufs}
              onChange={(event) =>
                setTargetLufs(event.currentTarget.value as '-14' | '-16' | '-24')
              }
            >
              <option value="-14">-14 LUFS (Web)</option>
              <option value="-16">-16 LUFS (Standard)</option>
              <option value="-24">-24 LUFS (Broadcast)</option>
            </select>
          </div>

          <div className="joy-audio-preset-list">
            {browserDspPresets.map((preset) => (
              <div key={preset.id} className="joy-audio-preset-row">
                <div className="joy-audio-preset-meta">
                  <span className="joy-audio-preset-name">{preset.label}</span>
                  <span className="joy-audio-preset-engine">Browser DSP</span>
                </div>
                <button
                  type="button"
                  className="joy-audio-apply-btn"
                  disabled={!hasEligible}
                  data-preset-id={preset.id}
                  onClick={() => {
                    if (preset.id === 'loudness-r128') {
                      onApplyBrowserDsp(preset.id, resolution.eligibleClipIds, { targetLufs });
                    } else {
                      onApplyBrowserDsp(preset.id, resolution.eligibleClipIds);
                    }
                  }}
                >
                  Apply
                </button>
              </div>
            ))}
          </div>
        </SectionAccordion>

        <SectionAccordion
          title="Local AI Cleanup"
          summary={localWorkerReady ? 'Ready' : 'Setup required'}
          open={localAiOpen}
          onOpenChange={setLocalAiOpen}
          anchorId="enhance.audio.local-ai"
        >
          <div className="joy-audio-preset-list">
            {localAiPresets.map((preset) => {
              const disabled = !hasEligible || !localWorkerReady;
              return (
                <div key={preset.id} className="joy-audio-preset-row">
                  <div className="joy-audio-preset-meta">
                    <span className="joy-audio-preset-name">{preset.label}</span>
                    <span className="joy-audio-preset-engine">Local AI Worker</span>
                  </div>
                  <button
                    type="button"
                    className="joy-audio-apply-btn"
                    disabled={disabled}
                    data-preset-id={preset.id}
                    onClick={() => onStartLocalAiJob(preset.id, resolution.eligibleClipIds)}
                  >
                    Queue
                  </button>
                </div>
              );
            })}
          </div>
        </SectionAccordion>

        {activeJob !== undefined && (
          <div className="joy-audio-job-bar" role="status" data-testid="audio-enhance-job-bar">
            <span>
              {activeJob.state === 'failed'
                ? activeJob.error ?? 'Audio enhancement failed'
                : activeJob.state === 'review-ready'
                  ? 'Enhancement ready for review'
                  : `Enhancing audio (${Math.round(activeJob.progressPercent)}%)`}
            </span>
            <div className="joy-audio-job-actions">
              {activeJob.state === 'running' && onCancelJob !== undefined && (
                <button
                  type="button"
                  className="joy-audio-setup-btn"
                  aria-label="Cancel audio enhancement job"
                  onClick={() => onCancelJob(activeJob.jobId)}
                >
                  Cancel
                </button>
              )}
              {activeJob.state === 'review-ready' && onReviewJob !== undefined && (
                <button
                  type="button"
                  className="joy-audio-apply-btn"
                  onClick={() => onReviewJob(activeJob.jobId)}
                >
                  Review
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
