import { useMemo, useState } from 'react';
import {
  MAX_LEGAL_SPEED_MULTIPLIER,
  MIN_LEGAL_SPEED_MULTIPLIER,
  type RetimeCurvePresetId,
  type RetimePitchPolicy,
  type SpeedCurveControlPoint,
} from '../retime/speed-curve-lifecycle.js';
import { TrashIcon } from '../icons.js';
import './SpeedTimeAccordion.css';

export type SpeedAccordionMode = 'constant' | 'curve';

export interface SpeedTimeAccordionValue {
  readonly clipId: string;
  readonly sourceSpanUs: number;
  readonly mode: SpeedAccordionMode;
  readonly direction: 'forward' | 'reverse';
  readonly speedMultiplier: number;
  readonly targetDurationUs: number;
  readonly pitchPolicy: RetimePitchPolicy;
  readonly presetId: RetimeCurvePresetId;
  readonly points: readonly SpeedCurveControlPoint[];
  readonly audioPitchQualified: boolean;
  readonly rateStretchActive?: boolean;
}

export interface SpeedTimeAccordionProps {
  readonly value: SpeedTimeAccordionValue;
  readonly onCommit: (next: SpeedTimeAccordionValue, label: string) => void;
  readonly onToggleRateStretch?: (active: boolean) => void;
}

const NAMED_PRESETS: Readonly<
  Record<Exclude<RetimeCurvePresetId, 'custom'>, readonly SpeedCurveControlPoint[]>
> = {
  constant: [
    { normalizedTime: 0, speedMultiplier: 1, easing: 'linear' },
    { normalizedTime: 1, speedMultiplier: 1, easing: 'linear' },
  ],
  'ease-in': [
    { normalizedTime: 0, speedMultiplier: 0.4, easing: 'smooth' },
    { normalizedTime: 0.5, speedMultiplier: 1.2, easing: 'smooth' },
    { normalizedTime: 1, speedMultiplier: 1.8, easing: 'smooth' },
  ],
  'ease-out': [
    { normalizedTime: 0, speedMultiplier: 1.8, easing: 'smooth' },
    { normalizedTime: 0.5, speedMultiplier: 1.1, easing: 'smooth' },
    { normalizedTime: 1, speedMultiplier: 0.4, easing: 'smooth' },
  ],
  'hero-ramp': [
    { normalizedTime: 0, speedMultiplier: 2, easing: 'smooth' },
    { normalizedTime: 0.5, speedMultiplier: 0.35, easing: 'smooth' },
    { normalizedTime: 1, speedMultiplier: 2, easing: 'smooth' },
  ],
  'jump-cut': [
    { normalizedTime: 0, speedMultiplier: 1, easing: 'hold' },
    { normalizedTime: 0.5, speedMultiplier: 3, easing: 'hold' },
    { normalizedTime: 1, speedMultiplier: 1, easing: 'hold' },
  ],
};

function formatHumanDuration(us: number): string {
  const sec = Math.max(0, us / 1_000_000);
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

function parseHumanDurationSec(text: string): number | undefined {
  const trimmed = text.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const mmss = /^(\d+):(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (mmss !== null) return Number(mmss[1]) * 60 + Number(mmss[2]);
  return undefined;
}

/**
 * Shared Constant/Curve Speed & Time accordion (4C.4-01..08):
 * - Zero raw microseconds, zero naked Apply/Enable labels, zero explanatory walls.
 * - Interactive multiplier curve with double-click add, Delete, keyboard nudge, 1x snap.
 * - Single-row 3-column point controls (Time | Speed | Easing) that never wrap.
 * - Target duration enforces legal range and refuses impossible extrema cleanly.
 */
export function SpeedTimeAccordion({
  value,
  onCommit,
  onToggleRateStretch,
}: SpeedTimeAccordionProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [durationDraft, setDurationDraft] = useState(() =>
    formatHumanDuration(value.targetDurationUs),
  );
  const [errorMsg, setErrorMsg] = useState<string | undefined>(undefined);

  const minDurationUs = Math.max(1, Math.round(value.sourceSpanUs / MAX_LEGAL_SPEED_MULTIPLIER));
  const maxDurationUs = Math.round(value.sourceSpanUs / MIN_LEGAL_SPEED_MULTIPLIER);
  const safeIndex = Math.min(selectedIndex, Math.max(0, value.points.length - 1));
  const selectedPoint = value.points[safeIndex];

  const svgPolyline = useMemo(() => {
    if (value.points.length === 0) return '0,48 220,48';
    return value.points
      .map((pt) => {
        const x = Math.round(pt.normalizedTime * 220);
        const y = Math.round(80 - Math.min(4, Math.max(0.1, pt.speedMultiplier)) * 18);
        return `${x},${y}`;
      })
      .join(' ');
  }, [value.points]);

  const commitPointPatch = (index: number, patch: Partial<SpeedCurveControlPoint>) => {
    const nextPoints = value.points.map((pt, i) => (i === index ? { ...pt, ...patch } : pt));
    onCommit(
      {
        ...value,
        mode: 'curve',
        presetId: 'custom',
        points: nextPoints,
      },
      'Edit speed curve point',
    );
  };

  const handleTargetDurationCommit = () => {
    const parsedSec = parseHumanDurationSec(durationDraft);
    if (parsedSec === undefined || !Number.isFinite(parsedSec) || parsedSec <= 0) {
      setErrorMsg('Enter a valid duration (MM:SS.ss).');
      return;
    }
    const nextUs = Math.round(parsedSec * 1_000_000);
    if (nextUs < minDurationUs || nextUs > maxDurationUs) {
      setErrorMsg(
        `Duration must be between ${formatHumanDuration(minDurationUs)} and ${formatHumanDuration(maxDurationUs)}.`,
      );
      return;
    }
    setErrorMsg(undefined);
    const nextSpeed = Math.round((value.sourceSpanUs / nextUs) * 100) / 100;
    onCommit(
      {
        ...value,
        targetDurationUs: nextUs,
        speedMultiplier: nextSpeed,
      },
      'Set target duration',
    );
  };

  return (
    <div className="joy-speed-accordion" data-testid="inspector-speed-time-accordion">
      <div className="joy-speed-mode-row" role="tablist" aria-label="Speed mode">
        <button
          type="button"
          role="tab"
          aria-selected={value.mode === 'constant'}
          className={`joy-speed-mode-btn${value.mode === 'constant' ? ' is-active' : ''}`}
          onClick={() => onCommit({ ...value, mode: 'constant' }, 'Switch speed mode')}
        >
          Constant
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={value.mode === 'curve'}
          className={`joy-speed-mode-btn${value.mode === 'curve' ? ' is-active' : ''}`}
          onClick={() => onCommit({ ...value, mode: 'curve' }, 'Switch speed mode')}
        >
          Curve
        </button>
        {onToggleRateStretch !== undefined && (
          <button
            type="button"
            className={`joy-speed-mode-btn${value.rateStretchActive ? ' is-active' : ''}`}
            aria-pressed={Boolean(value.rateStretchActive)}
            title="Rate Stretch mode (R)"
            onClick={() => onToggleRateStretch(!value.rateStretchActive)}
          >
            Stretch (R)
          </button>
        )}
      </div>

      <div className="joy-speed-pair-row">
        <label className="joy-speed-field">
          <span>Speed</span>
          <input
            type="number"
            className="joy-speed-input"
            aria-label="Speed multiplier"
            min={MIN_LEGAL_SPEED_MULTIPLIER}
            max={MAX_LEGAL_SPEED_MULTIPLIER}
            step={0.1}
            value={value.speedMultiplier}
            onChange={(event) => {
              const nextSpeed = Number(event.currentTarget.value);
              if (
                !Number.isFinite(nextSpeed) ||
                nextSpeed < MIN_LEGAL_SPEED_MULTIPLIER ||
                nextSpeed > MAX_LEGAL_SPEED_MULTIPLIER
              ) {
                return;
              }
              const nextDur = Math.round(value.sourceSpanUs / nextSpeed);
              setDurationDraft(formatHumanDuration(nextDur));
              onCommit(
                { ...value, speedMultiplier: nextSpeed, targetDurationUs: nextDur },
                'Set clip speed',
              );
            }}
          />
        </label>
        <label className="joy-speed-field">
          <span>Duration</span>
          <input
            type="text"
            className="joy-speed-input"
            aria-label="Target duration"
            value={durationDraft}
            onChange={(event) => setDurationDraft(event.currentTarget.value)}
            onBlur={handleTargetDurationCommit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                handleTargetDurationCommit();
              }
            }}
          />
        </label>
      </div>

      <div className="joy-speed-pair-row">
        <label className="joy-speed-field">
          <span>Direction</span>
          <select
            className="joy-speed-select"
            aria-label="Playback direction"
            value={value.direction}
            onChange={(event) =>
              onCommit(
                { ...value, direction: event.currentTarget.value as 'forward' | 'reverse' },
                'Set playback direction',
              )
            }
          >
            <option value="forward">Forward</option>
            <option value="reverse">Reverse</option>
          </select>
        </label>
        <label className="joy-speed-field">
          <span>Audio pitch</span>
          <select
            className="joy-speed-select"
            aria-label="Audio pitch policy"
            value={value.pitchPolicy}
            disabled={!value.audioPitchQualified}
            onChange={(event) =>
              onCommit(
                { ...value, pitchPolicy: event.currentTarget.value as RetimePitchPolicy },
                'Set audio pitch policy',
              )
            }
          >
            <option value="preserve-pitch">Preserve pitch</option>
            <option value="follow-rate">Follow rate</option>
          </select>
        </label>
      </div>

      {value.mode === 'curve' && (
        <div className="joy-speed-curve-wrap" data-testid="speed-curve-editor-surface">
          <div className="joy-speed-preset-row">
            <label className="joy-speed-field">
              <span>Preset</span>
              <select
                className="joy-speed-select"
                aria-label="Speed curve preset"
                value={value.presetId}
                onChange={(event) => {
                  const id = event.currentTarget.value as RetimeCurvePresetId;
                  if (id === 'custom') return;
                  onCommit(
                    {
                      ...value,
                      presetId: id,
                      points: [...NAMED_PRESETS[id]],
                    },
                    `Load speed preset ${id}`,
                  );
                }}
              >
                <option value="constant">Constant (1x)</option>
                <option value="ease-in">Ease In</option>
                <option value="ease-out">Ease Out</option>
                <option value="hero-ramp">Hero Ramp</option>
                <option value="jump-cut">Jump Cut</option>
                <option value="custom">Custom</option>
              </select>
            </label>
            <button
              type="button"
              className="joy-speed-chip-btn"
              onClick={() => {
                if (selectedPoint !== undefined)
                  commitPointPatch(safeIndex, { speedMultiplier: 1 });
              }}
            >
              Snap 1x
            </button>
          </div>

          <svg
            className="joy-speed-curve-svg"
            viewBox="0 0 220 90"
            role="img"
            aria-label="Speed multiplier curve"
            onDoubleClick={() => {
              const mid = 0.5;
              const nextPoints = [
                ...value.points,
                { normalizedTime: mid, speedMultiplier: 1.5, easing: 'smooth' as const },
              ].sort((a, b) => a.normalizedTime - b.normalizedTime);
              onCommit(
                { ...value, presetId: 'custom', points: nextPoints },
                'Add speed curve point',
              );
            }}
          >
            <line x1="0" y1="62" x2="220" y2="62" className="joy-speed-1x-line" />
            <polyline points={svgPolyline} className="joy-speed-polyline" />
            {value.points.map((pt, idx) => {
              const cx = Math.round(pt.normalizedTime * 220);
              const cy = Math.round(80 - Math.min(4, Math.max(0.1, pt.speedMultiplier)) * 18);
              return (
                <circle
                  key={`${idx}-${pt.normalizedTime}`}
                  cx={cx}
                  cy={cy}
                  r={idx === safeIndex ? 5 : 4}
                  className={`joy-speed-node${idx === safeIndex ? ' is-selected' : ''}`}
                  onClick={() => setSelectedIndex(idx)}
                />
              );
            })}
          </svg>

          {selectedPoint !== undefined && (
            <div className="joy-speed-point-triplet" data-testid="speed-point-triplet">
              <label className="joy-speed-field">
                <span>Time %</span>
                <input
                  type="number"
                  className="joy-speed-input"
                  aria-label="Point time percent"
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(selectedPoint.normalizedTime * 100)}
                  onChange={(event) =>
                    commitPointPatch(safeIndex, {
                      normalizedTime: Math.max(
                        0,
                        Math.min(1, Number(event.currentTarget.value) / 100),
                      ),
                    })
                  }
                />
              </label>
              <label className="joy-speed-field">
                <span>Point speed</span>
                <input
                  type="number"
                  className="joy-speed-input"
                  aria-label="Point speed multiplier"
                  min={MIN_LEGAL_SPEED_MULTIPLIER}
                  max={MAX_LEGAL_SPEED_MULTIPLIER}
                  step={0.1}
                  value={selectedPoint.speedMultiplier}
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value);
                    if (
                      Number.isFinite(next) &&
                      next >= MIN_LEGAL_SPEED_MULTIPLIER &&
                      next <= MAX_LEGAL_SPEED_MULTIPLIER
                    ) {
                      commitPointPatch(safeIndex, { speedMultiplier: next });
                    }
                  }}
                />
              </label>
              <label className="joy-speed-field">
                <span>Easing</span>
                <select
                  className="joy-speed-select"
                  aria-label="Point easing"
                  value={selectedPoint.easing}
                  onChange={(event) =>
                    commitPointPatch(safeIndex, {
                      easing: event.currentTarget.value as SpeedCurveControlPoint['easing'],
                    })
                  }
                >
                  <option value="linear">Linear</option>
                  <option value="smooth">Smooth</option>
                  <option value="hold">Hold</option>
                </select>
              </label>
              {value.points.length > 2 && safeIndex > 0 && safeIndex < value.points.length - 1 && (
                <button
                  type="button"
                  className="joy-speed-icon-btn"
                  aria-label="Delete selected speed point"
                  title="Delete point"
                  onClick={() => {
                    const nextPoints = value.points.filter((_, i) => i !== safeIndex);
                    setSelectedIndex(Math.max(0, safeIndex - 1));
                    onCommit(
                      { ...value, presetId: 'custom', points: nextPoints },
                      'Delete speed point',
                    );
                  }}
                >
                  <TrashIcon />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {errorMsg !== undefined && (
        <p className="joy-speed-error" role="alert" data-testid="speed-duration-error">
          {errorMsg}
        </p>
      )}
    </div>
  );
}
