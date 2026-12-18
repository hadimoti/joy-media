import { useId } from 'react';
import {
  IDENTITY_CAPTION_CLIP_STYLE,
  type CaptionClipStyleV2,
  type CaptionClipV1,
  type CaptionDocumentV1,
  type TextDirectionV1,
} from '@joy-media/project-schema';
import {
  applyCaptionTemplateToClipStyle,
  JOY_CAPTION_TEMPLATES,
  segmentTimelineRange,
} from '@joy-media/captions-core';
import { SectionAccordion } from '../components/SectionAccordion.js';
import { ColorSwatchPicker } from '../ColorPickerPopover.js';
import type { InspectorAccordionSectionId } from '../inspector-contextual-shell.js';
import './inspector-receivers.css';

export interface CaptionStyleHandoffState {
  readonly clipId: string;
  readonly occurrenceId: string;
  readonly documentId: string;
  readonly segmentId: string;
  readonly language: string;
  readonly draftText: string;
  readonly timeCursorUs: number;
  readonly style: CaptionClipStyleV2;
  readonly direction?: TextDirectionV1 | undefined;
}

export interface ResolvedCaptionHandoff {
  readonly ok: true;
  readonly occurrenceId: string;
  readonly clipId: string;
  readonly segmentId: string;
  readonly language: string;
  readonly draftText: string;
  readonly timeCursorUs: number;
  readonly timelineStartUs: number;
  readonly timelineDurationUs: number;
}

export interface RejectedCaptionHandoff {
  readonly ok: false;
  readonly reason:
    'occurrence-not-found' | 'segment-not-in-document' | 'segment-outside-clip-range';
}

/**
 * Resolves CC drawer -> Inspector Style handoff using exact `(occurrenceId, segmentId)`
 * and `segmentTimelineRange(...)` (`4D-06`).
 * NEVER substitutes a cue ID by matching identical text from another occurrence.
 */
export function resolveCaptionStyleHandoff(options: {
  readonly clips: readonly CaptionClipV1[];
  readonly documents: Readonly<Record<string, CaptionDocumentV1>>;
  readonly occurrenceId: string;
  readonly segmentId: string;
  readonly language: string;
  readonly draftText: string;
  readonly timeCursorUs: number;
}): ResolvedCaptionHandoff | RejectedCaptionHandoff {
  const clip = options.clips.find((candidate) => candidate.id === options.occurrenceId);
  if (clip === undefined) {
    return { ok: false, reason: 'occurrence-not-found' };
  }
  const doc = options.documents[clip.captionDocumentId];
  const segment = doc?.segments.find((candidate) => candidate.id === options.segmentId);
  if (doc === undefined || segment === undefined) {
    return { ok: false, reason: 'segment-not-in-document' };
  }
  const range = segmentTimelineRange(clip, segment);
  if (range === undefined) {
    return { ok: false, reason: 'segment-outside-clip-range' };
  }
  return Object.freeze({
    ok: true,
    occurrenceId: clip.id,
    clipId: clip.id,
    segmentId: segment.id,
    language: options.language || doc.language,
    draftText: options.draftText,
    timeCursorUs: options.timeCursorUs,
    timelineStartUs: range.startUs,
    timelineDurationUs: range.durationUs,
  });
}

export interface InspectorCaptionReceiverProps {
  readonly handoff: CaptionStyleHandoffState;
  readonly disabled?: boolean | undefined;
  readonly isOpen: (section: InspectorAccordionSectionId) => boolean;
  readonly onToggleOpen: (section: InspectorAccordionSectionId, open: boolean) => void;
  readonly onStyleChange: (next: CaptionClipStyleV2, label: string) => void;
  readonly onDirectionChange?: ((direction: TextDirectionV1) => void) | undefined;
}

/**
 * Contextual Caption Styling Receiver inside Inspector (`4D-05`, `4D-06`):
 * - 4 framed closed-by-default accordions: Style Template, Caption Typography, Placement, Colors & Plate.
 * - Preserves occurrence identity, language, draft text, and time cursor; cue text & timing stay in CC drawer.
 */
export function InspectorCaptionReceiver({
  handoff,
  disabled = false,
  isOpen,
  onToggleOpen,
  onStyleChange,
  onDirectionChange,
}: InspectorCaptionReceiverProps) {
  const idPrefix = useId();
  const style = handoff.style ?? IDENTITY_CAPTION_CLIP_STYLE;
  const direction = handoff.direction ?? (handoff.language === 'fa' ? 'rtl' : 'auto');

  const patchStyle = (patch: Partial<CaptionClipStyleV2>, label: string) => {
    if (disabled) return;
    onStyleChange({ ...style, ...patch }, label);
  };

  return (
    <div
      className="inspector-receiver-stack"
      data-testid="inspector-caption-receiver"
      data-caption-occurrence-id={handoff.occurrenceId}
      data-caption-segment-id={handoff.segmentId}
      data-caption-language={handoff.language}
      data-caption-cursor-us={handoff.timeCursorUs}
    >
      {/* 4D-05.1: Style Template */}
      <SectionAccordion
        title="Style Template"
        anchorId="inspector-caption-template"
        open={isOpen('caption-template')}
        onOpenChange={(open) => onToggleOpen('caption-template', open)}
      >
        <div
          className="inspector-receiver-chip-group"
          role="group"
          aria-label="Caption style templates"
        >
          {JOY_CAPTION_TEMPLATES.map((template) => (
            <button
              key={template.id}
              type="button"
              className="inspector-receiver-chip"
              data-testid={`caption-template-${template.id}`}
              aria-pressed={style.templateId === template.id}
              disabled={disabled}
              onClick={() => {
                const applied = applyCaptionTemplateToClipStyle(template, style);
                onStyleChange(applied, `Apply caption template ${template.name}`);
              }}
            >
              {template.name}
            </button>
          ))}
        </div>
      </SectionAccordion>

      {/* 4D-05.2: Caption Typography */}
      <SectionAccordion
        title="Caption Typography"
        anchorId="inspector-caption-typography"
        open={isOpen('caption-typography')}
        onOpenChange={(open) => onToggleOpen('caption-typography', open)}
      >
        <div className="inspector-receiver-stack">
          <div className="inspector-receiver-two-up">
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-cap-size`}>Font scale</label>
              <input
                id={`${idPrefix}-cap-size`}
                type="number"
                data-testid="caption-style-font-size"
                min={0.5}
                max={3}
                step={0.05}
                disabled={disabled}
                value={style.fontSize}
                onChange={(event) => {
                  const next = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(next) && next >= 0.5) {
                    patchStyle({ fontSize: Math.round(next * 100) / 100 }, 'Set caption font size');
                  }
                }}
              />
            </div>
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-cap-lh`}>Line height</label>
              <input
                id={`${idPrefix}-cap-lh`}
                type="number"
                min={0.8}
                max={2.4}
                step={0.05}
                disabled={disabled}
                value={style.lineHeight}
                onChange={(event) => {
                  const next = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(next) && next >= 0.8) {
                    patchStyle(
                      { lineHeight: Math.round(next * 100) / 100 },
                      'Set caption line height',
                    );
                  }
                }}
              />
            </div>
          </div>

          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Direction</span>
            <div
              className="inspector-receiver-chip-group"
              role="group"
              aria-label="Caption direction"
            >
              {(['auto', 'rtl', 'ltr'] as const).map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className="inspector-receiver-chip"
                  data-testid={`caption-dir-${dir}`}
                  aria-pressed={direction === dir}
                  disabled={disabled || onDirectionChange === undefined}
                  onClick={() => onDirectionChange?.(dir)}
                >
                  {dir.toUpperCase()}
                </button>
              ))}
            </div>
          </div>
        </div>
      </SectionAccordion>

      {/* 4D-05.3: Placement */}
      <SectionAccordion
        title="Placement"
        anchorId="inspector-caption-placement"
        open={isOpen('caption-placement')}
        onOpenChange={(open) => onToggleOpen('caption-placement', open)}
      >
        <div className="inspector-receiver-stack">
          <div className="inspector-receiver-two-up">
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-cap-x`}>Offset X</label>
              <input
                id={`${idPrefix}-cap-x`}
                type="number"
                data-testid="caption-style-pos-x"
                min={-0.5}
                max={0.5}
                step={0.01}
                disabled={disabled}
                value={style.positionX}
                onChange={(event) => {
                  const next = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(next))
                    patchStyle({ positionX: next }, 'Set caption horizontal placement');
                }}
              />
            </div>
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-cap-y`}>Offset Y</label>
              <input
                id={`${idPrefix}-cap-y`}
                type="number"
                data-testid="caption-style-pos-y"
                min={-0.5}
                max={0.5}
                step={0.01}
                disabled={disabled}
                value={style.positionY}
                onChange={(event) => {
                  const next = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(next))
                    patchStyle({ positionY: next }, 'Set caption vertical placement');
                }}
              />
            </div>
          </div>

          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Align</span>
            <div
              className="inspector-receiver-chip-group"
              role="group"
              aria-label="Caption alignment"
            >
              {(['start', 'center', 'end'] as const).map((align) => (
                <button
                  key={align}
                  type="button"
                  className="inspector-receiver-chip"
                  aria-pressed={style.align === align}
                  disabled={disabled}
                  onClick={() => patchStyle({ align }, `Align captions ${align}`)}
                >
                  {align === 'start' ? 'Start' : align === 'center' ? 'Center' : 'End'}
                </button>
              ))}
            </div>
          </div>
        </div>
      </SectionAccordion>

      {/* 4D-05.4: Colors & Plate */}
      <SectionAccordion
        title="Colors & Plate"
        anchorId="inspector-caption-colors"
        open={isOpen('caption-colors')}
        onOpenChange={(open) => onToggleOpen('caption-colors', open)}
      >
        <div className="inspector-receiver-stack">
          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Text</span>
            <ColorSwatchPicker
              label="Caption text color"
              value={style.textColor}
              onChange={(hex) => patchStyle({ textColor: hex }, 'Set caption text color')}
            />
          </div>
          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Highlight</span>
            <ColorSwatchPicker
              label="Caption highlight color"
              value={style.highlightColor}
              onChange={(hex) => patchStyle({ highlightColor: hex }, 'Set caption highlight color')}
            />
          </div>
          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Plate</span>
            <ColorSwatchPicker
              label="Caption plate color"
              value={style.plateColor}
              onChange={(hex) => patchStyle({ plateColor: hex }, 'Set caption plate color')}
            />
          </div>
          <div className="inspector-receiver-field">
            <label htmlFor={`${idPrefix}-plate-opacity`}>Plate opacity</label>
            <input
              id={`${idPrefix}-plate-opacity`}
              type="number"
              data-testid="caption-style-plate-opacity"
              min={0}
              max={1}
              step={0.05}
              disabled={disabled}
              value={style.plateOpacity}
              onChange={(event) => {
                const next = event.currentTarget.valueAsNumber;
                if (Number.isFinite(next) && next >= 0 && next <= 1) {
                  patchStyle(
                    { plateOpacity: Math.round(next * 100) / 100 },
                    'Set caption plate opacity',
                  );
                }
              }}
            />
          </div>
        </div>
      </SectionAccordion>
    </div>
  );
}
