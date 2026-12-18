import { useId, useState } from 'react';
import { SectionAccordion } from '../components/SectionAccordion.js';
import './TextTypographyReceiver.css';

export interface TextStyleAppearance {
  readonly fill: {
    readonly color: string;
    readonly opacity: number;
  };
  readonly stroke: {
    readonly enabled: boolean;
    readonly color: string;
    readonly widthPx: number;
  };
  readonly shadow: {
    readonly enabled: boolean;
    readonly color: string;
    readonly blurPx: number;
    readonly offsetX: number;
    readonly offsetY: number;
  };
  readonly plate: {
    readonly enabled: boolean;
    readonly color: string;
    readonly opacity: number;
    readonly paddingPx: number;
    readonly radiusPx: number;
  };
}

export type TextStyleSectionKey = 'fill' | 'stroke' | 'shadow' | 'plate';

export const DEFAULT_TEXT_STYLE_APPEARANCE: TextStyleAppearance = {
  fill: { color: '#ffffff', opacity: 1 },
  stroke: { enabled: false, color: '#000000', widthPx: 2 },
  shadow: { enabled: false, color: '#000000', blurPx: 8, offsetX: 0, offsetY: 4 },
  plate: { enabled: false, color: '#000000', opacity: 0.65, paddingPx: 12, radiusPx: 6 },
};

export interface TextStylePreset {
  readonly id: string;
  readonly label: string;
  readonly appearance: TextStyleAppearance;
}

export const BUILTIN_TEXT_STYLE_PRESETS: readonly TextStylePreset[] = [
  {
    id: 'clean-white',
    label: 'Clean White',
    appearance: DEFAULT_TEXT_STYLE_APPEARANCE,
  },
  {
    id: 'cinematic-shadow',
    label: 'Cinematic Shadow',
    appearance: {
      ...DEFAULT_TEXT_STYLE_APPEARANCE,
      shadow: { enabled: true, color: '#000000', blurPx: 14, offsetX: 0, offsetY: 6 },
    },
  },
  {
    id: 'caption-plate',
    label: 'High-Contrast Plate',
    appearance: {
      ...DEFAULT_TEXT_STYLE_APPEARANCE,
      plate: { enabled: true, color: '#000000', opacity: 0.85, paddingPx: 14, radiusPx: 8 },
    },
  },
];

export interface TextStyleCommitEvent {
  readonly objectId: string;
  readonly mutatesExistingObject: true;
  readonly createsReplacementObject: false;
  readonly appearance: TextStyleAppearance;
  readonly label: string;
}

export interface TextStyleReceiverProps {
  readonly objectId: string;
  readonly value: TextStyleAppearance;
  readonly keyedSections?: Readonly<Partial<Record<TextStyleSectionKey, boolean>>>;
  readonly onPreview?: (objectId: string, appearance: TextStyleAppearance) => void;
  readonly onCommit: (event: TextStyleCommitEvent) => void;
  readonly onToggleKeyframe?: (objectId: string, section: TextStyleSectionKey) => void;
}

/**
 * Compact Fill, Stroke, Shadow, and Plate text appearance receiver (4D-03).
 * Preserves presets, per-section Reset, transient preview, keyframe toggles, and
 * in-place editing of the selected text object without creating replacements.
 */
export function TextStyleReceiver({
  objectId,
  value,
  keyedSections = {},
  onPreview,
  onCommit,
  onToggleKeyframe,
}: TextStyleReceiverProps) {
  const idPrefix = useId();
  const [open, setOpen] = useState<Readonly<Record<TextStyleSectionKey, boolean>>>({
    fill: true,
    stroke: false,
    shadow: false,
    plate: false,
  });

  const setSectionOpen = (section: TextStyleSectionKey, next: boolean) => {
    setOpen((prev) => ({ ...prev, [section]: next }));
  };

  const applyChange = (next: TextStyleAppearance, label: string) => {
    onPreview?.(objectId, next);
    onCommit({
      objectId,
      mutatesExistingObject: true,
      createsReplacementObject: false,
      appearance: next,
      label,
    });
  };

  const resetSection = (section: TextStyleSectionKey) => {
    applyChange(
      { ...value, [section]: DEFAULT_TEXT_STYLE_APPEARANCE[section] },
      `Reset text ${section}`,
    );
  };

  return (
    <div className="text-style-receiver" data-text-style-object-id={objectId}>
      <label className="text-receiver-field" htmlFor={`${idPrefix}-preset`}>
        <span>Style preset</span>
        <select
          id={`${idPrefix}-preset`}
          aria-label="Text style preset"
          defaultValue=""
          onChange={(event) => {
            const preset = BUILTIN_TEXT_STYLE_PRESETS.find(
              (p) => p.id === event.currentTarget.value,
            );
            if (preset !== undefined) {
              applyChange(preset.appearance, `Apply text preset ${preset.label}`);
            }
          }}
        >
          <option value="">Choose preset…</option>
          {BUILTIN_TEXT_STYLE_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </select>
      </label>

      <SectionAccordion
        title="Fill"
        summary={value.fill.color}
        anchorId="inspector-text-fill"
        open={open.fill}
        onOpenChange={(v) => setSectionOpen('fill', v)}
      >
        <div className="text-receiver-two-up">
          <label className="text-receiver-field" htmlFor={`${idPrefix}-fill-color`}>
            <span>Color</span>
            <input
              id={`${idPrefix}-fill-color`}
              type="color"
              aria-label="Text fill color"
              value={value.fill.color}
              onChange={(e) =>
                applyChange(
                  { ...value, fill: { ...value.fill, color: e.currentTarget.value } },
                  'Change text fill color',
                )
              }
            />
          </label>
          <label className="text-receiver-field" htmlFor={`${idPrefix}-fill-opacity`}>
            <span>Opacity</span>
            <input
              id={`${idPrefix}-fill-opacity`}
              type="number"
              aria-label="Text fill opacity"
              min={0}
              max={1}
              step={0.05}
              value={value.fill.opacity}
              onChange={(e) => {
                const n = Number(e.currentTarget.value);
                if (Number.isFinite(n)) {
                  applyChange(
                    { ...value, fill: { ...value.fill, opacity: Math.min(1, Math.max(0, n)) } },
                    'Change text fill opacity',
                  );
                }
              }}
            />
          </label>
        </div>
        <div className="text-receiver-two-up">
          <button
            type="button"
            className="text-receiver-btn"
            aria-label="Reset Fill"
            onClick={() => resetSection('fill')}
          >
            Reset Fill
          </button>
          {onToggleKeyframe !== undefined && (
            <button
              type="button"
              className="text-receiver-btn"
              aria-label="Toggle Fill keyframe"
              aria-pressed={keyedSections.fill === true}
              onClick={() => onToggleKeyframe(objectId, 'fill')}
            >
              {keyedSections.fill ? 'Keyed' : 'Keyframe'}
            </button>
          )}
        </div>
      </SectionAccordion>

      <SectionAccordion
        title="Stroke"
        summary={value.stroke.enabled ? `${value.stroke.widthPx}px` : 'Off'}
        anchorId="inspector-text-stroke"
        open={open.stroke}
        onOpenChange={(v) => setSectionOpen('stroke', v)}
      >
        <div className="text-receiver-two-up">
          <label className="text-receiver-field">
            <span>Enabled</span>
            <input
              type="checkbox"
              aria-label="Enable text stroke"
              checked={value.stroke.enabled}
              onChange={(e) =>
                applyChange(
                  { ...value, stroke: { ...value.stroke, enabled: e.currentTarget.checked } },
                  'Toggle text stroke',
                )
              }
            />
          </label>
          <label className="text-receiver-field" htmlFor={`${idPrefix}-stroke-width`}>
            <span>Width (px)</span>
            <input
              id={`${idPrefix}-stroke-width`}
              type="number"
              aria-label="Text stroke width"
              min={0}
              max={40}
              step={1}
              value={value.stroke.widthPx}
              onChange={(e) => {
                const n = Number(e.currentTarget.value);
                if (Number.isFinite(n) && n >= 0) {
                  applyChange(
                    { ...value, stroke: { ...value.stroke, enabled: true, widthPx: n } },
                    'Change text stroke width',
                  );
                }
              }}
            />
          </label>
        </div>
        <div className="text-receiver-two-up">
          <label className="text-receiver-field" htmlFor={`${idPrefix}-stroke-color`}>
            <span>Color</span>
            <input
              id={`${idPrefix}-stroke-color`}
              type="color"
              aria-label="Text stroke color"
              value={value.stroke.color}
              onChange={(e) =>
                applyChange(
                  {
                    ...value,
                    stroke: { ...value.stroke, enabled: true, color: e.currentTarget.value },
                  },
                  'Change text stroke color',
                )
              }
            />
          </label>
          <button
            type="button"
            className="text-receiver-btn"
            aria-label="Reset Stroke"
            onClick={() => resetSection('stroke')}
          >
            Reset Stroke
          </button>
        </div>
      </SectionAccordion>

      <SectionAccordion
        title="Shadow"
        summary={value.shadow.enabled ? `${value.shadow.blurPx}px` : 'Off'}
        anchorId="inspector-text-shadow"
        open={open.shadow}
        onOpenChange={(v) => setSectionOpen('shadow', v)}
      >
        <div className="text-receiver-two-up">
          <label className="text-receiver-field">
            <span>Enabled</span>
            <input
              type="checkbox"
              aria-label="Enable text shadow"
              checked={value.shadow.enabled}
              onChange={(e) =>
                applyChange(
                  { ...value, shadow: { ...value.shadow, enabled: e.currentTarget.checked } },
                  'Toggle text shadow',
                )
              }
            />
          </label>
          <label className="text-receiver-field" htmlFor={`${idPrefix}-shadow-blur`}>
            <span>Blur (px)</span>
            <input
              id={`${idPrefix}-shadow-blur`}
              type="number"
              aria-label="Text shadow blur"
              min={0}
              max={100}
              step={1}
              value={value.shadow.blurPx}
              onChange={(e) => {
                const n = Number(e.currentTarget.value);
                if (Number.isFinite(n) && n >= 0) {
                  applyChange(
                    { ...value, shadow: { ...value.shadow, enabled: true, blurPx: n } },
                    'Change text shadow blur',
                  );
                }
              }}
            />
          </label>
        </div>
        <button
          type="button"
          className="text-receiver-btn"
          aria-label="Reset Shadow"
          onClick={() => resetSection('shadow')}
        >
          Reset Shadow
        </button>
      </SectionAccordion>

      <SectionAccordion
        title="Plate"
        summary={value.plate.enabled ? `${value.plate.paddingPx}px` : 'Off'}
        anchorId="inspector-text-plate"
        open={open.plate}
        onOpenChange={(v) => setSectionOpen('plate', v)}
      >
        <div className="text-receiver-two-up">
          <label className="text-receiver-field">
            <span>Enabled</span>
            <input
              type="checkbox"
              aria-label="Enable text plate"
              checked={value.plate.enabled}
              onChange={(e) =>
                applyChange(
                  { ...value, plate: { ...value.plate, enabled: e.currentTarget.checked } },
                  'Toggle text plate',
                )
              }
            />
          </label>
          <label className="text-receiver-field" htmlFor={`${idPrefix}-plate-padding`}>
            <span>Padding (px)</span>
            <input
              id={`${idPrefix}-plate-padding`}
              type="number"
              aria-label="Text plate padding"
              min={0}
              max={64}
              step={1}
              value={value.plate.paddingPx}
              onChange={(e) => {
                const n = Number(e.currentTarget.value);
                if (Number.isFinite(n) && n >= 0) {
                  applyChange(
                    { ...value, plate: { ...value.plate, enabled: true, paddingPx: n } },
                    'Change text plate padding',
                  );
                }
              }}
            />
          </label>
        </div>
        <button
          type="button"
          className="text-receiver-btn"
          aria-label="Reset Plate"
          onClick={() => resetSection('plate')}
        >
          Reset Plate
        </button>
      </SectionAccordion>
    </div>
  );
}
