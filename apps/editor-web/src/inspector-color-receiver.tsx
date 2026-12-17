import { useState } from 'react';
import { SectionAccordion } from './components/SectionAccordion.js';
import type { InspectorColorSubSectionId } from './inspector-contextual-shell.js';

export type InspectorColorTargetKind = 'clip' | 'output';

export interface InspectorColorPrimaryValues {
  readonly exposure: number;
  readonly contrast: number;
  readonly highlights: number;
  readonly shadows: number;
  readonly whites: number;
  readonly blacks: number;
  readonly temperature: number;
  readonly tint: number;
  readonly saturation: number;
  readonly vibrance: number;
  readonly gamma: number;
  readonly gain: number;
}

export interface InspectorColorWheelValue {
  readonly x: number;
  readonly y: number;
  readonly luma: number;
}

export interface InspectorColorCurveState {
  readonly luma: readonly (readonly [number, number])[];
  readonly red: readonly (readonly [number, number])[];
  readonly green: readonly (readonly [number, number])[];
  readonly blue: readonly (readonly [number, number])[];
}

export interface InspectorColorHslRange {
  readonly hueShift: number;
  readonly saturation: number;
  readonly luminance: number;
}

export type InspectorColorHslBand =
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'cyan'
  | 'blue'
  | 'purple'
  | 'magenta';

export interface InspectorColorGradeState {
  readonly primary: InspectorColorPrimaryValues;
  readonly wheels: {
    readonly lift: InspectorColorWheelValue;
    readonly gamma: InspectorColorWheelValue;
    readonly gain: InspectorColorWheelValue;
  };
  readonly curves: InspectorColorCurveState;
  readonly hsl: Readonly<Record<InspectorColorHslBand, InspectorColorHslRange>>;
  readonly lutId: string;
  readonly lutIntensity: number;
  readonly bypassed: boolean;
}

export interface ColorPrimaryControlSpec {
  readonly key: keyof InspectorColorPrimaryValues;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly defaultValue: number;
}

export const COLOR_PRIMARY_CONTROLS: readonly ColorPrimaryControlSpec[] = [
  { key: 'exposure', label: 'Exposure', min: -4, max: 4, step: 0.05, defaultValue: 0 },
  { key: 'contrast', label: 'Contrast', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'highlights', label: 'Highlights', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'shadows', label: 'Shadows', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'whites', label: 'Whites', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'blacks', label: 'Blacks', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'temperature', label: 'Temperature', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'tint', label: 'Tint', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'saturation', label: 'Saturation', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'vibrance', label: 'Vibrance', min: -100, max: 100, step: 1, defaultValue: 0 },
  { key: 'gamma', label: 'Gamma', min: -1, max: 1, step: 0.02, defaultValue: 0 },
  { key: 'gain', label: 'Gain', min: 0, max: 2, step: 0.02, defaultValue: 1 },
];

export const COLOR_CURVE_CHANNELS = ['luma', 'red', 'green', 'blue'] as const;
export const COLOR_HSL_BANDS: readonly InspectorColorHslBand[] = [
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'blue',
  'purple',
  'magenta',
];

export const DEFAULT_INSPECTOR_COLOR_GRADE: InspectorColorGradeState = {
  primary: {
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    whites: 0,
    blacks: 0,
    temperature: 0,
    tint: 0,
    saturation: 0,
    vibrance: 0,
    gamma: 0,
    gain: 1,
  },
  wheels: {
    lift: { x: 0, y: 0, luma: 0 },
    gamma: { x: 0, y: 0, luma: 0 },
    gain: { x: 0, y: 0, luma: 0 },
  },
  curves: {
    luma: [
      [0, 0],
      [1, 1],
    ],
    red: [
      [0, 0],
      [1, 1],
    ],
    green: [
      [0, 0],
      [1, 1],
    ],
    blue: [
      [0, 0],
      [1, 1],
    ],
  },
  hsl: {
    red: { hueShift: 0, saturation: 0, luminance: 0 },
    orange: { hueShift: 0, saturation: 0, luminance: 0 },
    yellow: { hueShift: 0, saturation: 0, luminance: 0 },
    green: { hueShift: 0, saturation: 0, luminance: 0 },
    cyan: { hueShift: 0, saturation: 0, luminance: 0 },
    blue: { hueShift: 0, saturation: 0, luminance: 0 },
    purple: { hueShift: 0, saturation: 0, luminance: 0 },
    magenta: { hueShift: 0, saturation: 0, luminance: 0 },
  },
  lutId: 'none',
  lutIntensity: 1,
  bypassed: false,
};

export interface InspectorColorReceiverProps {
  readonly targetKind: InspectorColorTargetKind;
  readonly targetId: string;
  readonly targetLabel: string;
  readonly value?: InspectorColorGradeState;
  readonly compareActive?: boolean;
  readonly scopesActive?: boolean;
  readonly onToggleCompare?: () => void;
  readonly onToggleScopes?: () => void;
  readonly onChange?: (
    targetKind: InspectorColorTargetKind,
    targetId: string,
    next: InspectorColorGradeState,
    label: string,
  ) => void;
  readonly availableLuts?: readonly { readonly id: string; readonly label: string }[];
  readonly agentOpenSections?: readonly InspectorColorSubSectionId[];
}

const DEFAULT_LUTS = [
  { id: 'none', label: 'None' },
  { id: 'rec709-clean', label: 'Rec.709 Clean' },
  { id: 'film-warm', label: 'Film Warm' },
  { id: 'cinema-cool', label: 'Cinema Cool' },
] as const;

export function InspectorColorReceiver({
  targetKind,
  targetId,
  targetLabel,
  value,
  compareActive = false,
  scopesActive = false,
  onToggleCompare,
  onToggleScopes,
  onChange,
  availableLuts = DEFAULT_LUTS,
  agentOpenSections = [],
}: InspectorColorReceiverProps) {
  const [localGrade, setLocalGrade] = useState<InspectorColorGradeState>(
    () => value ?? DEFAULT_INSPECTOR_COLOR_GRADE,
  );
  const grade = value ?? localGrade;
  const [openPrimary, setOpenPrimary] = useState(false);
  const [openWheels, setOpenWheels] = useState(false);
  const [openCurves, setOpenCurves] = useState(false);
  const [openHsl, setOpenHsl] = useState(false);
  const [openLook, setOpenLook] = useState(false);
  const effectiveOpenPrimary = openPrimary || agentOpenSections.includes('primary');
  const effectiveOpenWheels = openWheels || agentOpenSections.includes('wheels');
  const effectiveOpenCurves = openCurves || agentOpenSections.includes('curves');
  const effectiveOpenHsl = openHsl || agentOpenSections.includes('hsl');
  const effectiveOpenLook = openLook || agentOpenSections.includes('look');
  const [curveChannel, setCurveChannel] = useState<(typeof COLOR_CURVE_CHANNELS)[number]>('luma');
  const [hslBand, setHslBand] = useState<InspectorColorHslBand>('red');

  const commit = (next: InspectorColorGradeState, label: string) => {
    setLocalGrade(next);
    onChange?.(targetKind, targetId, next, label);
  };

  const activeHsl = grade.hsl[hslBand];

  return (
    <div
      className="inspector-color-receiver inspector-scroll-stack"
      data-color-target={targetKind === 'output' ? 'output' : targetId}
      data-color-target-kind={targetKind}
    >
      <div
        className="inspector-color-utility-row"
        role="toolbar"
        aria-label="Color utilities"
      >
        <span
          className="inspector-color-target-pill"
          title={targetLabel}
          data-testid="inspector-color-target-badge"
        >
          {targetKind === 'output' ? 'Output' : 'Clip'}
        </span>
        <button
          type="button"
          className="inspector-color-util-btn"
          aria-pressed={compareActive}
          aria-label="Compare before and after"
          title="Compare before and after"
          onClick={onToggleCompare}
        >
          Compare
        </button>
        <button
          type="button"
          className="inspector-color-util-btn"
          aria-pressed={scopesActive}
          aria-label="Toggle video scopes"
          title="Toggle video scopes"
          onClick={onToggleScopes}
        >
          Scopes
        </button>
        <button
          type="button"
          className="inspector-color-util-btn"
          aria-pressed={grade.bypassed}
          aria-label="Bypass color grade"
          title="Bypass color grade"
          onClick={() =>
            commit({ ...grade, bypassed: !grade.bypassed }, grade.bypassed ? 'Enable color grade' : 'Bypass color grade')
          }
        >
          Bypass
        </button>
        <button
          type="button"
          className="inspector-color-util-btn"
          aria-label="Reset color grade"
          title="Reset color grade"
          onClick={() => commit(DEFAULT_INSPECTOR_COLOR_GRADE, `Reset ${targetKind} color grade`)}
        >
          Reset
        </button>
      </div>

      <SectionAccordion
        title="Primary"
        summary="12"
        anchorId="inspector-color-primary"
        open={effectiveOpenPrimary}
        onOpenChange={setOpenPrimary}
      >
        <div className="inspector-color-primary-list">
          {COLOR_PRIMARY_CONTROLS.map((spec) => (
            <label
              key={spec.key}
              className="inspector-color-slider-row"
              data-color-primary={spec.key}
            >
              <span>{spec.label}</span>
              <input
                type="range"
                aria-label={spec.label}
                min={spec.min}
                max={spec.max}
                step={spec.step}
                value={grade.primary[spec.key]}
                onChange={(event) => {
                  const num = Number(event.currentTarget.value);
                  if (!Number.isFinite(num)) return;
                  commit(
                    { ...grade, primary: { ...grade.primary, [spec.key]: num } },
                    `Adjust ${spec.label}`,
                  );
                }}
              />
              <input
                type="number"
                aria-label={`${spec.label} value`}
                min={spec.min}
                max={spec.max}
                step={spec.step}
                value={grade.primary[spec.key]}
                onChange={(event) => {
                  const num = Number(event.currentTarget.value);
                  if (!Number.isFinite(num)) return;
                  commit(
                    { ...grade, primary: { ...grade.primary, [spec.key]: num } },
                    `Set ${spec.label}`,
                  );
                }}
              />
            </label>
          ))}
        </div>
      </SectionAccordion>

      <SectionAccordion
        title="Color Wheels"
        summary="Lift / Gamma / Gain"
        anchorId="inspector-color-wheels"
        open={effectiveOpenWheels}
        onOpenChange={setOpenWheels}
      >
        <div className="inspector-triplet-row" role="group" aria-label="Color wheels">
          {(['lift', 'gamma', 'gain'] as const).map((wheel) => (
            <label key={wheel} className="inspector-black-stat">
              <span>{wheel}</span>
              <input
                type="number"
                aria-label={`${wheel} wheel luma`}
                min={-1}
                max={1}
                step={0.02}
                value={grade.wheels[wheel].luma}
                onChange={(event) => {
                  const luma = Number(event.currentTarget.value);
                  if (!Number.isFinite(luma)) return;
                  commit(
                    {
                      ...grade,
                      wheels: {
                        ...grade.wheels,
                        [wheel]: { ...grade.wheels[wheel], luma },
                      },
                    },
                    `Adjust ${wheel} wheel`,
                  );
                }}
              />
            </label>
          ))}
        </div>
      </SectionAccordion>

      <SectionAccordion
        title="RGB & Luma Curves"
        summary={curveChannel[0]!.toUpperCase() + curveChannel.slice(1)}
        anchorId="inspector-color-curves"
        open={effectiveOpenCurves}
        onOpenChange={setOpenCurves}
      >
        <div className="inspector-color-channel-pills" role="tablist" aria-label="Curve channels">
          {COLOR_CURVE_CHANNELS.map((ch) => (
            <button
              key={ch}
              type="button"
              role="tab"
              aria-selected={curveChannel === ch}
              className="inspector-color-util-btn"
              onClick={() => setCurveChannel(ch)}
            >
              {ch[0]!.toUpperCase() + ch.slice(1)}
            </button>
          ))}
        </div>
        <label className="inspector-color-slider-row inspector-color-slider-row--two">
          <span>Midtone lift</span>
          <input
            type="range"
            aria-label={`${curveChannel} curve midpoint`}
            min={0}
            max={1}
            step={0.02}
            value={grade.curves[curveChannel][1]?.[1] ?? 1}
            onChange={(event) => {
              const v = Number(event.currentTarget.value);
              if (!Number.isFinite(v)) return;
              commit(
                {
                  ...grade,
                  curves: {
                    ...grade.curves,
                    [curveChannel]: [
                      [0, 0],
                      [1, v],
                    ],
                  },
                },
                `Adjust ${curveChannel} curve`,
              );
            }}
          />
        </label>
      </SectionAccordion>

      <SectionAccordion
        title="HSL Qualifiers"
        summary={hslBand[0]!.toUpperCase() + hslBand.slice(1)}
        anchorId="inspector-color-hsl"
        open={effectiveOpenHsl}
        onOpenChange={setOpenHsl}
      >
        <select
          className="inspector-color-band-select"
          aria-label="HSL color band"
          value={hslBand}
          onChange={(event) => setHslBand(event.currentTarget.value as InspectorColorHslBand)}
        >
          {COLOR_HSL_BANDS.map((band) => (
            <option key={band} value={band}>
              {band[0]!.toUpperCase() + band.slice(1)}
            </option>
          ))}
        </select>
        <div className="inspector-triplet-row" role="group" aria-label="HSL band adjustments">
          {(
            [
              ['hueShift', 'Hue', -180, 180],
              ['saturation', 'Sat', -100, 100],
              ['luminance', 'Lum', -100, 100],
            ] as const
          ).map(([field, label, min, max]) => (
            <label key={field} className="inspector-black-stat">
              <span>{label}</span>
              <input
                type="number"
                aria-label={`HSL ${hslBand} ${label}`}
                min={min}
                max={max}
                step={1}
                value={activeHsl[field]}
                onChange={(event) => {
                  const val = Number(event.currentTarget.value);
                  if (!Number.isFinite(val)) return;
                  commit(
                    {
                      ...grade,
                      hsl: {
                        ...grade.hsl,
                        [hslBand]: { ...activeHsl, [field]: val },
                      },
                    },
                    `Adjust HSL ${hslBand} ${label}`,
                  );
                }}
              />
            </label>
          ))}
        </div>
      </SectionAccordion>

      <SectionAccordion
        title="Look & LUT"
        summary={availableLuts.find((l) => l.id === grade.lutId)?.label ?? 'None'}
        anchorId="inspector-color-look"
        open={effectiveOpenLook}
        onOpenChange={setOpenLook}
      >
        <label className="inspector-color-slider-row inspector-color-slider-row--two">
          <span>LUT</span>
          <select
            aria-label="Look LUT"
            value={grade.lutId}
            onChange={(event) =>
              commit({ ...grade, lutId: event.currentTarget.value }, 'Select Look LUT')
            }
          >
            {availableLuts.map((lut) => (
              <option key={lut.id} value={lut.id}>
                {lut.label}
              </option>
            ))}
          </select>
        </label>
        <label className="inspector-color-slider-row inspector-color-slider-row--two">
          <span>Intensity</span>
          <input
            type="range"
            aria-label="LUT intensity"
            min={0}
            max={1}
            step={0.05}
            disabled={grade.lutId === 'none'}
            value={grade.lutIntensity}
            onChange={(event) => {
              const v = Number(event.currentTarget.value);
              if (!Number.isFinite(v)) return;
              commit({ ...grade, lutIntensity: v }, 'Adjust LUT intensity');
            }}
          />
        </label>
      </SectionAccordion>
    </div>
  );
}
