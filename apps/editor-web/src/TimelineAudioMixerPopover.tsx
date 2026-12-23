import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AudioState } from '@joy-media/commands';
import {
  NEAR_FULL_SCALE_LINEAR,
  STEREO_METER_FLOOR_DB,
  evaluateAudioAudibilityMatrix,
  type StereoMeterSnapshot,
} from '@joy-media/audio-core';
import { CloseIcon } from './icons.js';
import { canRetireDuplicateAudioLaunchers } from './mixer-relocation-parity.js';
import './TimelineAudioMixerPopover.css';

export type MixerNormalizeTarget = 'off' | -14 | -16 | -24;

export interface MixerTrackDescriptor {
  /** Authoritative stable track ID (never bound to visual row index). */
  readonly trackId: string;
  /** Bottom-up NLE display code, e.g. `A1`, `A2`, or `V1` for embedded video-audio bus. */
  readonly badge: string;
  readonly name: string;
  readonly kind: 'audio' | 'embedded-video';
  readonly muted: boolean;
  readonly solo: boolean;
  readonly gain: number;
  readonly pan: number;
  readonly meter?: StereoMeterSnapshot | undefined;
}

export interface TimelineAudioMixerPopoverProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly audioState: AudioState;
  readonly tracks: readonly MixerTrackDescriptor[];
  readonly normalizeTarget?: MixerNormalizeTarget | undefined;
  readonly anchorEl?: HTMLElement | null | undefined;
  readonly onAudioStateChange: (next: AudioState) => void;
  readonly onTrackPatch: (
    trackId: string,
    patch: Partial<Pick<MixerTrackDescriptor, 'gain' | 'pan' | 'muted' | 'solo'>>,
  ) => void;
  readonly onNormalizeTargetChange?: ((target: MixerNormalizeTarget) => void) | undefined;
  readonly onOpenRuntimeSettings?: (() => void) | undefined;
  readonly onClose: () => void;
}

const MIN_GAIN_DB = -48;
const MAX_GAIN_DB = 12;

export function gainLinearToDb(linear: number): number {
  if (!Number.isFinite(linear) || linear <= 0) return MIN_GAIN_DB;
  const db = 20 * Math.log10(linear);
  return Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, db));
}

export function gainDbToLinear(db: number): number {
  if (!Number.isFinite(db) || db <= MIN_GAIN_DB) return 0;
  const clamped = Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, db));
  return Math.pow(10, clamped / 20);
}

/**
 * Evaluate effective track audibility across multiple solos, muted solos, and clearing last solo (5D-06).
 * Uses `@joy-media/audio-core`'s single unified audibility matrix so preview, meter, and export agree.
 */
export function evaluateMixerTrackAudibility(
  tracks: readonly MixerTrackDescriptor[],
  masterMuted: boolean,
): ReadonlyMap<string, boolean> {
  if (masterMuted) {
    return new Map(tracks.map((t) => [t.trackId, false]));
  }
  const matrix = evaluateAudioAudibilityMatrix(
    tracks.map((track) => ({
      id: track.trackId,
      trackId: track.trackId,
      family: track.kind === 'embedded-video' ? 'embedded' : 'separate-lane',
      assetValid: true,
      trackMuted: track.muted,
      trackSolo: track.solo,
      gain: track.gain,
    })),
  );
  return new Map(matrix.decisions.map((decision) => [decision.id, decision.audible]));
}

function meterBarPercent(peakDb: number): number {
  if (!Number.isFinite(peakDb) || peakDb <= STEREO_METER_FLOOR_DB) return 0;
  if (peakDb >= 0) return 100;
  return Math.round(((peakDb - STEREO_METER_FLOOR_DB) / (0 - STEREO_METER_FLOOR_DB)) * 100);
}

function meterBarZone(peak: number, peakDb: number): 'ok' | 'warn' | 'clip' {
  if (peak >= 1.0) return 'clip';
  if (peak >= NEAR_FULL_SCALE_LINEAR || peakDb >= -3) return 'warn';
  return 'ok';
}

function getMasterBus(audioState: AudioState) {
  return (
    audioState.buses.find((bus) => bus.id === 'master') ?? {
      id: 'master',
      name: 'Master',
      gain: 1,
      pan: 0,
      mute: false,
      solo: false,
      inputs: [],
    }
  );
}

/**
 * Anchored Master & Track Audio Mixer Popover (5D-05 / 5D-06 / 5D-07).
 *
 * - Hosts Master Bus gain/pan/mute, Master Limiter ceiling/release, and Normalize controls.
 * - Renders scrollable Per-Track strips bound strictly to stable `trackId` (never row index).
 * - Dismissing via Escape or Close restores focus to the Mixer anchor button with zero accidental edits.
 */
export function TimelineAudioMixerPopover({
  open,
  projectId,
  audioState,
  tracks,
  normalizeTarget = 'off',
  anchorEl,
  onAudioStateChange,
  onTrackPatch,
  onNormalizeTargetChange,
  onOpenRuntimeSettings,
  onClose,
}: TimelineAudioMixerPopoverProps) {
  const titleId = useId();
  const popoverRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const anchorElRef = useRef(anchorEl);
  anchorElRef.current = anchorEl;
  const prevProjectIdRef = useRef(projectId);

  const restoreAnchorFocus = useCallback(() => {
    const target =
      anchorElRef.current ??
      (typeof document !== 'undefined'
        ? document.querySelector<HTMLElement>('[data-testid="timeline-meter-mixer"]')
        : null);
    if (target && document.contains(target)) {
      target.focus();
    }
  }, []);

  const dismissPopover = useCallback(() => {
    onClose();
    restoreAnchorFocus();
  }, [onClose, restoreAnchorFocus]);

  const normalizeStorageKey = `joy-media.mixer-normalize.v1.${projectId}`;
  const [localNormalizeTarget, setLocalNormalizeTarget] = useState<MixerNormalizeTarget>(() => {
    if (normalizeTarget !== undefined) return normalizeTarget;
    try {
      const raw = globalThis.localStorage?.getItem(normalizeStorageKey);
      if (raw === '-14' || raw === '-16' || raw === '-24') return Number(raw) as -14 | -16 | -24;
    } catch {
      /* ignore storage errors */
    }
    return 'off';
  });
  const effectiveNormalizeTarget =
    onNormalizeTargetChange !== undefined ? (normalizeTarget ?? 'off') : localNormalizeTarget;

  useEffect(() => {
    if (onNormalizeTargetChange !== undefined) return;
    try {
      const raw = globalThis.localStorage?.getItem(normalizeStorageKey);
      if (raw === '-14' || raw === '-16' || raw === '-24') {
        setLocalNormalizeTarget(Number(raw) as -14 | -16 | -24);
      } else {
        setLocalNormalizeTarget('off');
      }
    } catch {
      setLocalNormalizeTarget('off');
    }
  }, [normalizeStorageKey, onNormalizeTargetChange]);

  const masterBus = useMemo(() => getMasterBus(audioState), [audioState]);
  const masterGainDb = gainLinearToDb(masterBus.gain);
  const masterPan = Number.isFinite(masterBus.pan) ? Math.max(-1, Math.min(1, masterBus.pan)) : 0;
  const limiterEnabled = masterBus.masterLimiter?.enabled === true;
  const limiterCeiling = masterBus.masterLimiter?.ceiling ?? -1;
  const limiterReleaseMs = Math.round((masterBus.masterLimiter?.releaseUs ?? 80_000) / 1000);

  const trackAudibility = useMemo(
    () => evaluateMixerTrackAudibility(tracks, masterBus.mute),
    [tracks, masterBus.mute],
  );

  const updateMasterBus = useCallback(
    (
      patch: Partial<Omit<typeof masterBus, 'masterLimiter'>> & {
        readonly masterLimiter?: typeof masterBus.masterLimiter | null;
      },
    ) => {
      const apply = (bus: typeof masterBus): typeof masterBus => {
        const { masterLimiter: nextLimiter, ...restPatch } = patch;
        const base = { ...bus, ...restPatch };
        if (nextLimiter === null) {
          const { masterLimiter: _removed, ...withoutLimiter } = base;
          return withoutLimiter;
        }
        if (nextLimiter !== undefined) {
          return { ...base, masterLimiter: nextLimiter };
        }
        return base;
      };
      const exists = audioState.buses.some((bus) => bus.id === 'master');
      const nextBuses = exists
        ? audioState.buses.map((bus) => (bus.id === 'master' ? apply(bus) : bus))
        : [apply(masterBus), ...audioState.buses];
      onAudioStateChange({
        ...audioState,
        buses: nextBuses,
      });
    },
    [audioState, masterBus, onAudioStateChange],
  );

  // Close cleanly on project switch so no stale track bus or subscription survives retirement (5D-07).
  useEffect(() => {
    if (prevProjectIdRef.current !== projectId) {
      prevProjectIdRef.current = projectId;
      if (open) onClose();
    }
  }, [open, onClose, projectId]);

  // Restore focus cleanly to the Mixer anchor button upon dismissal or conditional unmount with zero edits (5D-07).
  useEffect(() => {
    if (prevOpenRef.current && !open) {
      restoreAnchorFocus();
    }
    prevOpenRef.current = open;
  }, [open, restoreAnchorFocus]);

  useEffect(() => {
    return () => {
      if (openRef.current) {
        restoreAnchorFocus();
      }
    };
  }, [restoreAnchorFocus]);

  // Escape dismissal listener attached only while open (zero leaked listeners after close).
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissPopover();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, dismissPopover]);

  const relocationParity = useMemo(() => canRetireDuplicateAudioLaunchers(), []);

  if (!open) return null;

  return (
    <section
      ref={popoverRef}
      className="timeline-mixer-popover"
      role="dialog"
      aria-labelledby={titleId}
      data-testid="timeline-audio-mixer-popover"
      data-project-id={projectId}
      data-relocation-parity-ready={relocationParity.ready ? 'true' : 'false'}
    >
      <header className="timeline-mixer-header">
        <div className="timeline-mixer-header-title">
          <svg
            className="timeline-mixer-header-icon"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M3 2.5v11M8 2.5v11M13 2.5v11"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
            <circle cx="3" cy="6" r="1.7" fill="#ffd568" />
            <circle cx="8" cy="10.5" r="1.7" fill="#ffd568" />
            <circle cx="13" cy="5" r="1.7" fill="#ffd568" />
          </svg>
          <h3 id={titleId} className="timeline-mixer-title">
            Audio Mixer
          </h3>
          <span className="timeline-mixer-count-pill">
            {tracks.length} {tracks.length === 1 ? 'track' : 'tracks'}
          </span>
        </div>
        <div className="timeline-mixer-header-actions">
          {onOpenRuntimeSettings && (
            <button
              type="button"
              className="timeline-mixer-link-btn"
              data-testid="timeline-mixer-settings-link"
              onClick={onOpenRuntimeSettings}
            >
              Runtime Settings
            </button>
          )}
          <button
            type="button"
            className="timeline-mixer-close-btn"
            data-testid="timeline-mixer-close"
            aria-label="Close audio mixer"
            title="Close audio mixer"
            onClick={dismissPopover}
          >
            <CloseIcon />
          </button>
        </div>
      </header>

      <div className="timeline-mixer-body">
        <div
          className="timeline-mixer-section timeline-mixer-master-section"
          data-testid="timeline-mixer-master-strip"
          data-master-mute={masterBus.mute ? 'true' : 'false'}
          data-master-gain-db={masterGainDb.toFixed(1)}
          data-master-pan={masterPan.toFixed(2)}
          data-limiter-enabled={limiterEnabled ? 'true' : 'false'}
        >
          <div className="timeline-mixer-section-head">
            <span className="timeline-mixer-section-label">Master Bus</span>
            <button
              type="button"
              className="timeline-mixer-toggle-btn"
              data-testid="timeline-mixer-master-mute"
              data-kind="mute"
              aria-label="Mute master bus"
              aria-pressed={masterBus.mute}
              title="Mute master bus"
              onClick={() => updateMasterBus({ mute: !masterBus.mute })}
            >
              M
            </button>
          </div>

          <div className="timeline-mixer-control-row">
            <input
              type="range"
              className="timeline-mixer-slider"
              data-testid="timeline-mixer-master-gain-slider"
              aria-label="Master gain (dB)"
              min={MIN_GAIN_DB}
              max={MAX_GAIN_DB}
              step={0.5}
              value={Number(masterGainDb.toFixed(1))}
              onChange={(event) => {
                const db = Number(event.target.value);
                if (Number.isFinite(db)) updateMasterBus({ gain: gainDbToLinear(db) });
              }}
            />
            <input
              type="number"
              className="timeline-mixer-number"
              data-testid="timeline-mixer-master-gain-input"
              aria-label="Master gain dB value"
              min={MIN_GAIN_DB}
              max={MAX_GAIN_DB}
              step={0.5}
              value={Number(masterGainDb.toFixed(1))}
              onChange={(event) => {
                const db = Number(event.target.value);
                if (Number.isFinite(db)) updateMasterBus({ gain: gainDbToLinear(db) });
              }}
            />
            <span className="timeline-mixer-unit" aria-hidden="true">
              dB
            </span>
          </div>

          <div className="timeline-mixer-control-row">
            <span className="timeline-mixer-section-label">Pan</span>
            <span className="timeline-mixer-unit" aria-hidden="true">
              L
            </span>
            <input
              type="range"
              className="timeline-mixer-slider"
              data-testid="timeline-mixer-master-pan"
              aria-label="Master pan"
              min={-1}
              max={1}
              step={0.05}
              value={Number(masterPan.toFixed(2))}
              onChange={(event) => {
                const pan = Number(event.target.value);
                if (Number.isFinite(pan)) {
                  updateMasterBus({ pan: Math.max(-1, Math.min(1, pan)) });
                }
              }}
            />
            <span className="timeline-mixer-unit" aria-hidden="true">
              R
            </span>
          </div>

          <div className="timeline-mixer-control-row">
            <label className="timeline-mixer-checkbox-label">
              <input
                type="checkbox"
                className="timeline-mixer-checkbox"
                data-testid="timeline-mixer-limiter-toggle"
                checked={limiterEnabled}
                onChange={(event) => {
                  const enabled = event.target.checked;
                  updateMasterBus({
                    masterLimiter: enabled
                      ? {
                          enabled: true,
                          ceiling: limiterCeiling,
                          releaseUs: Math.max(1000, limiterReleaseMs * 1000),
                        }
                      : null,
                  });
                }}
              />
              <span>Limiter</span>
            </label>

            <select
              className="timeline-mixer-select"
              data-testid="timeline-mixer-limiter-ceiling"
              aria-label="Master limiter ceiling"
              disabled={!limiterEnabled}
              value={String(limiterCeiling)}
              onChange={(event) => {
                const ceiling = Number(event.target.value);
                if (Number.isFinite(ceiling) && ceiling <= 0 && ceiling >= -120) {
                  updateMasterBus({
                    masterLimiter: {
                      enabled: true,
                      ceiling,
                      releaseUs: Math.max(1000, limiterReleaseMs * 1000),
                    },
                  });
                }
              }}
            >
              <option value="-0.3">-0.3 dB</option>
              <option value="-1">-1.0 dB</option>
              <option value="-3">-3.0 dB</option>
            </select>

            <input
              type="number"
              className="timeline-mixer-number"
              data-testid="timeline-mixer-limiter-release"
              aria-label="Master limiter release (ms)"
              disabled={!limiterEnabled}
              min={5}
              max={1000}
              step={5}
              value={limiterReleaseMs}
              onChange={(event) => {
                const ms = Number(event.target.value);
                if (Number.isFinite(ms) && ms >= 1 && ms <= 5000) {
                  updateMasterBus({
                    masterLimiter: {
                      enabled: true,
                      ceiling: limiterCeiling,
                      releaseUs: Math.round(ms * 1000),
                    },
                  });
                }
              }}
            />
            <span className="timeline-mixer-unit" aria-hidden="true">
              ms
            </span>
          </div>

          <div className="timeline-mixer-control-row">
            <span className="timeline-mixer-section-label">Normalize</span>
            <select
              className="timeline-mixer-select"
              data-testid="timeline-mixer-normalize"
              aria-label="Master loudness normalization target"
              value={String(effectiveNormalizeTarget)}
              onChange={(event) => {
                const raw = event.target.value;
                const next: MixerNormalizeTarget =
                  raw === '-14' || raw === '-16' || raw === '-24'
                    ? (Number(raw) as -14 | -16 | -24)
                    : 'off';
                if (onNormalizeTargetChange) {
                  onNormalizeTargetChange(next);
                } else {
                  setLocalNormalizeTarget(next);
                  try {
                    globalThis.localStorage?.setItem(normalizeStorageKey, String(next));
                  } catch {
                    /* ignore storage errors */
                  }
                }
              }}
            >
              <option value="off">Off</option>
              <option value="-14">-14 LUFS</option>
              <option value="-16">-16 LUFS</option>
              <option value="-24">-24 LUFS</option>
            </select>
          </div>
        </div>

        <div
          className="timeline-mixer-section timeline-mixer-tracks-section"
          data-testid="timeline-mixer-tracks-section"
        >
          <div className="timeline-mixer-section-head">
            <span className="timeline-mixer-section-label">Tracks</span>
          </div>

          {tracks.length === 0 ? (
            <p className="timeline-mixer-empty" data-testid="timeline-mixer-tracks-empty">
              No active audio tracks.
            </p>
          ) : (
            <div className="timeline-mixer-tracks">
              {tracks.map((track) => {
                const trackDb = gainLinearToDb(track.gain);
                const audible = trackAudibility.get(track.trackId) ?? false;
                const leftPct =
                  audible && track.meter ? meterBarPercent(track.meter.left.peakDb) : 0;
                const rightPct =
                  audible && track.meter ? meterBarPercent(track.meter.right.peakDb) : 0;
                const leftZone = track.meter
                  ? meterBarZone(track.meter.left.peak, track.meter.left.peakDb)
                  : 'ok';
                const rightZone = track.meter
                  ? meterBarZone(track.meter.right.peak, track.meter.right.peakDb)
                  : 'ok';

                return (
                  <div
                    key={track.trackId}
                    className="timeline-mixer-track-strip"
                    data-testid={`timeline-mixer-track-${track.trackId}`}
                    data-track-id={track.trackId}
                    data-track-kind={track.kind}
                    data-muted={track.muted ? 'true' : 'false'}
                    data-solo={track.solo ? 'true' : 'false'}
                    data-gain-db={trackDb.toFixed(1)}
                    data-pan={track.pan.toFixed(2)}
                    data-meter-left-pct={leftPct}
                    data-meter-right-pct={rightPct}
                    data-audible={audible ? 'true' : 'false'}
                  >
                    <div className="timeline-mixer-track-head">
                      <span className="timeline-mixer-track-badge">{track.badge}</span>
                      {track.name.trim().length > 0 &&
                      track.name.trim().toLowerCase() !== track.badge.trim().toLowerCase() ? (
                        <span className="timeline-mixer-track-name" dir="auto">
                          {track.name}
                        </span>
                      ) : (
                        <span className="timeline-mixer-track-spacer" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        className="timeline-mixer-toggle-btn"
                        data-testid={`timeline-mixer-track-mute-${track.trackId}`}
                        data-kind="mute"
                        aria-label={`Mute ${track.name}`}
                        aria-pressed={track.muted}
                        title={`Mute ${track.name}`}
                        onClick={() => onTrackPatch(track.trackId, { muted: !track.muted })}
                      >
                        M
                      </button>
                      <button
                        type="button"
                        className="timeline-mixer-toggle-btn"
                        data-testid={`timeline-mixer-track-solo-${track.trackId}`}
                        data-kind="solo"
                        aria-label={`Solo ${track.name}`}
                        aria-pressed={track.solo}
                        title={`Solo ${track.name}`}
                        onClick={() => onTrackPatch(track.trackId, { solo: !track.solo })}
                      >
                        S
                      </button>
                    </div>

                    <div
                      className="timeline-mixer-mini-meter"
                      data-testid={`timeline-mixer-track-meter-${track.trackId}`}
                      aria-hidden="true"
                    >
                      <div
                        className="timeline-mixer-mini-bar"
                        data-zone={leftZone}
                        style={{ width: `${leftPct}%` }}
                      />
                      <div
                        className="timeline-mixer-mini-bar"
                        data-zone={rightZone}
                        style={{ width: `${rightPct}%` }}
                      />
                    </div>

                    <div className="timeline-mixer-control-row">
                      <input
                        type="range"
                        className="timeline-mixer-slider"
                        data-testid={`timeline-mixer-track-gain-slider-${track.trackId}`}
                        aria-label={`${track.name} gain (dB)`}
                        min={MIN_GAIN_DB}
                        max={MAX_GAIN_DB}
                        step={0.5}
                        value={Number(trackDb.toFixed(1))}
                        onChange={(event) => {
                          const db = Number(event.target.value);
                          if (Number.isFinite(db)) {
                            onTrackPatch(track.trackId, { gain: gainDbToLinear(db) });
                          }
                        }}
                      />
                      <input
                        type="number"
                        className="timeline-mixer-number"
                        data-testid={`timeline-mixer-track-gain-input-${track.trackId}`}
                        aria-label={`${track.name} gain dB value`}
                        min={MIN_GAIN_DB}
                        max={MAX_GAIN_DB}
                        step={0.5}
                        value={Number(trackDb.toFixed(1))}
                        onChange={(event) => {
                          const db = Number(event.target.value);
                          if (Number.isFinite(db)) {
                            onTrackPatch(track.trackId, { gain: gainDbToLinear(db) });
                          }
                        }}
                      />
                      <span className="timeline-mixer-unit" aria-hidden="true">
                        dB
                      </span>
                    </div>

                    <div className="timeline-mixer-control-row">
                      <span className="timeline-mixer-section-label">Pan</span>
                      <span className="timeline-mixer-unit" aria-hidden="true">
                        L
                      </span>
                      <input
                        type="range"
                        className="timeline-mixer-slider"
                        data-testid={`timeline-mixer-track-pan-${track.trackId}`}
                        aria-label={`${track.name} pan`}
                        min={-1}
                        max={1}
                        step={0.05}
                        value={Number(track.pan.toFixed(2))}
                        onChange={(event) => {
                          const pan = Number(event.target.value);
                          if (Number.isFinite(pan)) {
                            onTrackPatch(track.trackId, { pan: Math.max(-1, Math.min(1, pan)) });
                          }
                        }}
                      />
                      <span className="timeline-mixer-unit" aria-hidden="true">
                        R
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
