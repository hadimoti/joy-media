import { useState } from 'react';
import { AccessibleSelect, type AccessibleSelectOption } from '../components/AccessibleSelect.js';
import { SectionAccordion } from '../components/SectionAccordion.js';
import './receivers.css';

export type CaptionStyleTemplateId =
  'clean-lower' | 'highlight-box' | 'cinematic-serif' | 'minimal-rtl';
export type CaptionPlacementAnchor = 'bottom' | 'middle' | 'top';
export type CaptionTextDirection = 'auto' | 'rtl' | 'ltr';

export interface CaptionStyleModel {
  readonly templateId: CaptionStyleTemplateId;
  readonly fontFamily: string;
  readonly fontSizePx: number;
  readonly fontWeight: 400 | 600 | 700;
  readonly direction: CaptionTextDirection;
  readonly anchor: CaptionPlacementAnchor;
  readonly offsetYPx: number;
  readonly textColor: string;
  readonly highlightColor: string;
  readonly plateColor: string;
  readonly plateOpacity: number;
}

export interface CaptionStyleReceiverProps {
  readonly targetId: string;
  readonly style: CaptionStyleModel;
  readonly locked?: boolean;
  readonly onCommitStyle: (targetId: string, nextStyle: CaptionStyleModel) => void;
  /** Cue text & timing remain owned by the Timeline CC receiver (`timeline.cc`). */
  readonly onOpenCueEditor?: () => void;
}

const TEMPLATE_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'clean-lower', label: 'Clean Lower' },
  { value: 'highlight-box', label: 'Highlight Box' },
  { value: 'cinematic-serif', label: 'Cinematic' },
  { value: 'minimal-rtl', label: 'Minimal RTL' },
];

const FONT_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'Vazirmatn, Inter, sans-serif', label: 'Vazirmatn / Inter' },
  { value: 'Inter, system-ui, sans-serif', label: 'Inter Sans' },
  { value: 'Georgia, serif', label: 'Georgia Serif' },
];

const WEIGHT_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: '400', label: 'Regular' },
  { value: '600', label: 'Semibold' },
  { value: '700', label: 'Bold' },
];

const DIRECTION_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'rtl', label: 'RTL' },
  { value: 'ltr', label: 'LTR' },
];

const PLACEMENT_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'bottom', label: 'Bottom' },
  { value: 'middle', label: 'Center' },
  { value: 'top', label: 'Top' },
];

const TEMPLATE_PRESETS: Readonly<Record<CaptionStyleTemplateId, Partial<CaptionStyleModel>>> = {
  'clean-lower': {
    anchor: 'bottom',
    textColor: '#ffffff',
    highlightColor: '#e9b949',
    plateColor: '#000000',
    plateOpacity: 0.65,
  },
  'highlight-box': {
    anchor: 'bottom',
    textColor: '#000000',
    highlightColor: '#e9b949',
    plateColor: '#e9b949',
    plateOpacity: 0.95,
  },
  'cinematic-serif': {
    fontFamily: 'Georgia, serif',
    anchor: 'bottom',
    textColor: '#f4f4f5',
    highlightColor: '#ffffff',
    plateColor: '#000000',
    plateOpacity: 0,
  },
  'minimal-rtl': {
    fontFamily: 'Vazirmatn, Inter, sans-serif',
    direction: 'rtl',
    anchor: 'bottom',
    textColor: '#ffffff',
    highlightColor: '#e9b949',
    plateColor: '#000000',
    plateOpacity: 0.55,
  },
};

/**
 * Contextual Inspector Caption Styling receiver (4D-05):
 * - Organizes caption appearance into the 4 specified accordions:
 *   Style Template, Typography, Placement, and Colors / Plate.
 * - Keeps cue text and timing exclusively in the CC receiver (`timeline.cc`).
 * - Emits pure serializable style commits that survive Undo/Redo/reopen & rendered subtitle output.
 */
export function CaptionStyleReceiver({
  targetId,
  style,
  locked = false,
  onCommitStyle,
  onOpenCueEditor,
}: CaptionStyleReceiverProps) {
  const [openSections, setOpenSections] = useState({
    template: true,
    typography: true,
    placement: true,
    colors: true,
  });

  const patchStyle = (patch: Partial<CaptionStyleModel>) => {
    if (locked) return;
    onCommitStyle(targetId, { ...style, ...patch });
  };

  return (
    <div
      className="joy-receiver-stack"
      data-receiver="inspector.caption-style"
      data-target-id={targetId}
      data-cue-timing-owner="timeline.cc"
    >
      <SectionAccordion
        title="Style Template"
        open={openSections.template}
        onOpenChange={(open) => setOpenSections((prev) => ({ ...prev, template: open }))}
        anchorId="inspector.caption-style.template"
      >
        <div className="joy-receiver-field">
          <span className="joy-receiver-label">Template</span>
          <AccessibleSelect
            id="caption-style-template"
            ariaLabel="Caption style template"
            disabled={locked}
            value={style.templateId}
            options={TEMPLATE_OPTIONS}
            onChange={(next) => {
              const templateId = (
                Object.hasOwn(TEMPLATE_PRESETS, next) ? next : 'clean-lower'
              ) as CaptionStyleTemplateId;
              patchStyle({ templateId, ...TEMPLATE_PRESETS[templateId] });
            }}
          />
        </div>
        {onOpenCueEditor !== undefined && (
          <button
            type="button"
            className="joy-receiver-btn"
            data-route-target="timeline.cc"
            onClick={onOpenCueEditor}
          >
            Edit Cue Text & Timing (CC)
          </button>
        )}
      </SectionAccordion>

      <SectionAccordion
        title="Typography"
        open={openSections.typography}
        onOpenChange={(open) => setOpenSections((prev) => ({ ...prev, typography: open }))}
        anchorId="inspector.caption-style.typography"
      >
        <div className="joy-receiver-field">
          <span className="joy-receiver-label">Font</span>
          <AccessibleSelect
            id="caption-style-font"
            ariaLabel="Caption font"
            disabled={locked}
            value={style.fontFamily}
            options={FONT_OPTIONS}
            onChange={(fontFamily) => patchStyle({ fontFamily })}
          />
        </div>
        <div className="joy-receiver-row-3">
          <div className="joy-receiver-field">
            <label className="joy-receiver-label" htmlFor="caption-style-size">
              Size
            </label>
            <input
              id="caption-style-size"
              type="number"
              className="joy-receiver-input"
              min={12}
              max={120}
              disabled={locked}
              value={style.fontSizePx}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed) && parsed >= 12 && parsed <= 120) {
                  patchStyle({ fontSizePx: Math.round(parsed) });
                }
              }}
            />
          </div>
          <div className="joy-receiver-field">
            <span className="joy-receiver-label">Weight</span>
            <AccessibleSelect
              id="caption-style-weight"
              ariaLabel="Caption weight"
              disabled={locked}
              value={String(style.fontWeight)}
              options={WEIGHT_OPTIONS}
              onChange={(next) => {
                const weight = next === '700' ? 700 : next === '600' ? 600 : 400;
                patchStyle({ fontWeight: weight });
              }}
            />
          </div>
          <div className="joy-receiver-field">
            <span className="joy-receiver-label">Direction</span>
            <AccessibleSelect
              id="caption-style-direction"
              ariaLabel="Caption direction"
              disabled={locked}
              value={style.direction}
              options={DIRECTION_OPTIONS}
              onChange={(next) =>
                patchStyle({ direction: next === 'rtl' || next === 'ltr' ? next : 'auto' })
              }
            />
          </div>
        </div>
      </SectionAccordion>

      <SectionAccordion
        title="Placement"
        open={openSections.placement}
        onOpenChange={(open) => setOpenSections((prev) => ({ ...prev, placement: open }))}
        anchorId="inspector.caption-style.placement"
      >
        <div className="joy-receiver-row-2">
          <div className="joy-receiver-field">
            <span className="joy-receiver-label">Position</span>
            <AccessibleSelect
              id="caption-style-anchor"
              ariaLabel="Caption placement"
              disabled={locked}
              value={style.anchor}
              options={PLACEMENT_OPTIONS}
              onChange={(next) =>
                patchStyle({ anchor: next === 'top' || next === 'middle' ? next : 'bottom' })
              }
            />
          </div>
          <div className="joy-receiver-field">
            <label className="joy-receiver-label" htmlFor="caption-style-offset-y">
              Y Offset (px)
            </label>
            <input
              id="caption-style-offset-y"
              type="number"
              className="joy-receiver-input"
              min={-400}
              max={400}
              disabled={locked}
              value={style.offsetYPx}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed) && parsed >= -400 && parsed <= 400) {
                  patchStyle({ offsetYPx: Math.round(parsed) });
                }
              }}
            />
          </div>
        </div>
      </SectionAccordion>

      <SectionAccordion
        title="Colors & Plate"
        open={openSections.colors}
        onOpenChange={(open) => setOpenSections((prev) => ({ ...prev, colors: open }))}
        anchorId="inspector.caption-style.colors"
      >
        <div className="joy-receiver-row-3">
          <div className="joy-receiver-field">
            <label className="joy-receiver-label" htmlFor="caption-style-text-color">
              Text
            </label>
            <input
              id="caption-style-text-color"
              type="text"
              className="joy-receiver-input"
              disabled={locked}
              value={style.textColor}
              onChange={(event) => patchStyle({ textColor: event.target.value })}
            />
          </div>
          <div className="joy-receiver-field">
            <label className="joy-receiver-label" htmlFor="caption-style-highlight-color">
              Highlight
            </label>
            <input
              id="caption-style-highlight-color"
              type="text"
              className="joy-receiver-input"
              disabled={locked}
              value={style.highlightColor}
              onChange={(event) => patchStyle({ highlightColor: event.target.value })}
            />
          </div>
          <div className="joy-receiver-field">
            <label className="joy-receiver-label" htmlFor="caption-style-plate-color">
              Plate
            </label>
            <input
              id="caption-style-plate-color"
              type="text"
              className="joy-receiver-input"
              disabled={locked}
              value={style.plateColor}
              onChange={(event) => patchStyle({ plateColor: event.target.value })}
            />
          </div>
        </div>
        <div className="joy-receiver-field">
          <label className="joy-receiver-label" htmlFor="caption-style-plate-opacity">
            Plate Opacity ({Math.round(style.plateOpacity * 100)}%)
          </label>
          <input
            id="caption-style-plate-opacity"
            type="number"
            className="joy-receiver-input"
            min={0}
            max={100}
            disabled={locked}
            value={Math.round(style.plateOpacity * 100)}
            onChange={(event) => {
              const pct = Number(event.target.value);
              if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
                patchStyle({ plateOpacity: Math.round(pct) / 100 });
              }
            }}
          />
        </div>
      </SectionAccordion>
    </div>
  );
}
