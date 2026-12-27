import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CONTENT_FONT_CATALOG,
  DEFAULT_TEXT_STYLE_V1,
  canonicalBindingKey,
  declaredProjectFontFamilies,
  textDocumentToString,
  type JoyProjectV1,
  type PropertyAnimationV2,
  type TextAlignV1,
  type TextDirectionV1,
  type TextDocumentV1,
  type TextFillV1,
  type TextRunStyleV1,
  type TextRunV1,
  type TextStyleV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { SectionAccordion } from '../components/SectionAccordion.js';
import { ColorSwatchPicker } from '../ColorPickerPopover.js';
import { normalizeHex } from '../color-convert.js';
import type { InspectorAccordionSectionId } from '../inspector-contextual-shell.js';
import './inspector-receivers.css';

export interface InspectorTextReceiverProps {
  readonly object: VisualObjectV1;
  readonly project?: JoyProjectV1 | undefined;
  readonly disabled?: boolean | undefined;
  readonly isOpen: (section: InspectorAccordionSectionId) => boolean;
  readonly onToggleOpen: (section: InspectorAccordionSectionId, open: boolean) => void;
  readonly onCommitObject: (next: VisualObjectV1, label: string) => void;
  readonly onCommitProject?: ((next: JoyProjectV1, label: string) => void) | undefined;
  readonly onImportProjectFont?: ((file: File, objectId: string) => Promise<void>) | undefined;
}

const INSPECTOR_SPAN_GRADIENT_PRESETS: readonly {
  readonly id: string;
  readonly label: string;
  readonly stops: readonly { readonly offset: number; readonly color: string }[];
}[] = [
  {
    id: 'emerald',
    label: 'Emerald',
    stops: [
      { offset: 0, color: '#059669' },
      { offset: 0.5, color: '#34d399' },
      { offset: 1, color: '#a7f3d0' },
    ],
  },
  {
    id: 'crimson',
    label: 'Crimson',
    stops: [
      { offset: 0, color: '#dc2626' },
      { offset: 0.5, color: '#f87171' },
      { offset: 1, color: '#fecaca' },
    ],
  },
  {
    id: 'cyan',
    label: 'Cyan',
    stops: [
      { offset: 0, color: '#0284c7' },
      { offset: 0.5, color: '#38bdf8' },
      { offset: 1, color: '#bae6fd' },
    ],
  },
  {
    id: 'gold',
    label: 'Gold',
    stops: [
      { offset: 0, color: '#d97706' },
      { offset: 0.5, color: '#fbbf24' },
      { offset: 1, color: '#fef08a' },
    ],
  },
];

const WEIGHT_OPTIONS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 400, label: 'Regular (400)' },
  { value: 500, label: 'Medium (500)' },
  { value: 600, label: 'SemiBold (600)' },
  { value: 700, label: 'Bold (700)' },
  { value: 800, label: 'ExtraBold (800)' },
];

function buildDocumentFromObject(object: VisualObjectV1): TextDocumentV1 {
  return (
    object.textDocument ?? {
      version: 1 as const,
      blocks: [{ id: 'text-block-1', runs: [{ text: object.text ?? '' }] }],
    }
  );
}

/**
 * Replaces plain text while preserving existing block/run span styles where possible (`4D-01`, `4D-04`, `BUG-P11-JC-22`).
 */
export function applyDraftTextPreservingSpans(
  object: VisualObjectV1,
  draftText: string,
): VisualObjectV1 {
  const existing = buildDocumentFromObject(object);
  const currentText = textDocumentToString(existing);
  if (draftText === currentText) return object;

  const lines = draftText.split(/\r?\n/);
  const blocks = lines.map((line, blockIndex) => {
    const prevBlock = existing.blocks[blockIndex];
    const prevBlockText = prevBlock?.runs.map((r) => r.text).join('');
    if (prevBlock !== undefined && prevBlockText === line) {
      return prevBlock;
    }
    const firstStyle = prevBlock?.runs[0]?.style;
    const run: TextRunV1 =
      firstStyle === undefined ? { text: line } : { text: line, style: firstStyle };
    return {
      id: prevBlock?.id ?? `text-block-${blockIndex + 1}`,
      ...(prevBlock?.align === undefined ? {} : { align: prevBlock.align }),
      ...(prevBlock?.direction === undefined ? {} : { direction: prevBlock.direction }),
      runs: [run],
    };
  });

  return {
    ...object,
    text: draftText,
    textDocument: { version: 1 as const, blocks },
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function extractUniqueTextWords(document: TextDocumentV1): readonly string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const block of document.blocks) {
    const line = block.runs.map((run) => run.text).join('');
    const matches = line.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];
    for (const word of matches) {
      const key = word.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        words.push(word);
      }
    }
  }
  return words;
}

/**
 * Isolates a single word inside `document` into its own run and applies `highlightColor` (`BUG-P11-JC-22`).
 * Preserves newlines, existing blocks, and every other run's overrides.
 */
function applyWordHighlightColor(
  document: TextDocumentV1,
  word: string,
  color: string,
): { readonly document: TextDocumentV1; readonly matchedKey: string | undefined } {
  const trimmedWord = word.trim();
  if (trimmedWord.length === 0) return { document, matchedKey: undefined };
  const escaped = escapeRegExp(trimmedWord);
  const boundaryRe = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu');

  let matchedKey: string | undefined;
  const blocks = document.blocks.map((block, blockIndex) => {
    if (matchedKey !== undefined) return block;
    const nextRuns: TextRunV1[] = [];
    for (const run of block.runs) {
      if (matchedKey !== undefined) {
        nextRuns.push(run);
        continue;
      }
      const match = boundaryRe.exec(run.text);
      if (match === null) {
        nextRuns.push(run);
        continue;
      }
      const start = match.index;
      const end = start + match[0].length;
      const before = run.text.slice(0, start);
      const target = run.text.slice(start, end);
      const after = run.text.slice(end);
      if (before.length > 0) {
        nextRuns.push(
          run.style === undefined ? { text: before } : { text: before, style: run.style },
        );
      }
      const targetRunIndex = nextRuns.length;
      nextRuns.push({
        text: target,
        style: { ...(run.style ?? {}), highlightColor: color },
      });
      matchedKey = `${blockIndex}:${targetRunIndex}`;
      if (after.length > 0) {
        nextRuns.push(
          run.style === undefined ? { text: after } : { text: after, style: run.style },
        );
      }
    }
    return matchedKey === undefined ? block : { ...block, runs: nextRuns };
  });

  if (matchedKey === undefined) return { document, matchedKey: undefined };
  return { document: { ...document, blocks }, matchedKey };
}

/**
 * Contextual Text Receiver inside Inspector (`4D-01`, `4D-02`, `4D-03`, `4D-04`):
 * - All 4 accordions start closed by default (`0af4b1cb`).
 * - Edits the selected `VisualObjectV1` in-place via `object.upsert` (never creates a replacement object).
 * - Preserves bidi editing (`dir="auto"` / `rtl` / `ltr`), IME composition, project-scoped font import,
 *   Fill/Stroke/Shadow/Plate with Reset, and per-span override inheritance.
 */
export function InspectorTextReceiver({
  object,
  project,
  disabled = false,
  isOpen,
  onToggleOpen,
  onCommitObject,
  onCommitProject,
  onImportProjectFont,
}: InspectorTextReceiverProps) {
  const idPrefix = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);

  const document = useMemo(() => buildDocumentFromObject(object), [object]);
  const style: TextStyleV1 = object.textStyle ?? DEFAULT_TEXT_STYLE_V1;
  const canonicalText = useMemo(() => textDocumentToString(document), [document]);

  const [draftText, setDraftText] = useState(canonicalText);
  const [selectedRunKey, setSelectedRunKey] = useState('0:0');
  const [selectedAccentWord, setSelectedAccentWord] = useState('');
  const [spanColorHexDraft, setSpanColorHexDraft] = useState('#ea3943');
  const [fontStatus, setFontStatus] = useState<string | undefined>(undefined);
  const latestDraftRef = useRef({ object, draftText, disabled, onCommitObject });
  if (latestDraftRef.current.object.id === object.id) {
    latestDraftRef.current = { object, draftText, disabled, onCommitObject };
  }

  useLayoutEffect(() => {
    latestDraftRef.current = { object, draftText, disabled, onCommitObject };
  });

  useLayoutEffect(
    () => () => {
      const {
        object: prevObject,
        draftText: prevDraft,
        disabled: wasDisabled,
        onCommitObject: commit,
      } = latestDraftRef.current;
      if (!wasDisabled && !composingRef.current) {
        const next = applyDraftTextPreservingSpans(prevObject, prevDraft);
        if (next !== prevObject) commit(next, 'Edit text content');
      }
    },
    [object.id],
  );

  useEffect(() => {
    if (!composingRef.current) setDraftText(canonicalText);
  }, [canonicalText, object.id]);

  useEffect(() => {
    setSelectedRunKey('0:0');
    setFontStatus(undefined);
  }, [object.id]);

  const projectFontFamilies = useMemo(() => {
    if (project === undefined) return [] as readonly string[];
    return declaredProjectFontFamilies(project);
  }, [project]);

  const fontChoices = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ readonly value: string; readonly label: string }> = [];
    for (const family of projectFontFamilies) {
      if (!seen.has(family)) {
        seen.add(family);
        list.push({ value: family, label: `${family} (Project)` });
      }
    }
    for (const item of CONTENT_FONT_CATALOG) {
      if (!seen.has(item.family)) {
        seen.add(item.family);
        list.push({ value: item.family, label: item.label });
      }
    }
    if (!seen.has(style.fontFamily)) {
      list.unshift({ value: style.fontFamily, label: style.fontFamily });
    }
    return list;
  }, [projectFontFamilies, style.fontFamily]);

  const commitObject = (next: VisualObjectV1, label: string) => {
    if (disabled) return;
    onCommitObject(next, label);
  };

  const commitStylePatch = (patch: Partial<TextStyleV1>, label: string) => {
    commitObject({ ...object, textStyle: { ...style, ...patch } }, label);
  };

  const commitDraftText = (nextDraft: string) => {
    const next = applyDraftTextPreservingSpans(object, nextDraft);
    if (next !== object) commitObject(next, 'Edit text content');
  };

  const textRuns = useMemo(
    () =>
      document.blocks.flatMap((block, blockIndex) =>
        block.runs.map((run, runIndex) => ({
          key: `${blockIndex}:${runIndex}`,
          blockIndex,
          runIndex,
          run,
        })),
      ),
    [document],
  );
  const selectedRun = textRuns.find((entry) => entry.key === selectedRunKey) ?? textRuns[0];
  const uniqueWords = useMemo(() => extractUniqueTextWords(document), [document]);
  const effectiveAccentWord =
    selectedAccentWord.length > 0 && uniqueWords.includes(selectedAccentWord)
      ? selectedAccentWord
      : (uniqueWords[0] ?? '');
  const selectedRunAccentHex =
    selectedRun?.run.style?.highlightColor ??
    (selectedRun?.run.style?.fill?.kind === 'solid'
      ? selectedRun.run.style.fill.color
      : undefined) ??
    normalizeHex(spanColorHexDraft) ??
    '#ea3943';

  useEffect(() => {
    const runColor = selectedRun?.run.style?.highlightColor;
    if (runColor !== undefined) {
      setSpanColorHexDraft(runColor);
    }
  }, [selectedRun?.key, selectedRun?.run.style?.highlightColor]);

  const updateSelectedRun = (mapper: (run: TextRunV1) => TextRunV1, label: string) => {
    if (selectedRun === undefined) return;
    const nextDoc: TextDocumentV1 = {
      ...document,
      blocks: document.blocks.map((block, blockIndex) =>
        blockIndex !== selectedRun.blockIndex
          ? block
          : {
              ...block,
              runs: block.runs.map((run, runIndex) =>
                runIndex === selectedRun.runIndex ? mapper(run) : run,
              ),
            },
      ),
    };
    commitObject({ ...object, text: textDocumentToString(nextDoc), textDocument: nextDoc }, label);
  };

  const updateSelectedRunStyle = (patch: Partial<TextRunStyleV1>, label: string) =>
    updateSelectedRun((run) => ({ ...run, style: { ...(run.style ?? {}), ...patch } }), label);

  const clearSelectedRunOverrides = () =>
    updateSelectedRun((run) => {
      const { style: _removed, ...clean } = run;
      return clean;
    }, 'Clear span overrides');

  const fill = style.fill;
  const solidColor = fill.kind === 'solid' ? fill.color : (fill.stops[0]?.color ?? '#ffffff');
  const gradientEndColor =
    fill.kind === 'linear-gradient'
      ? (fill.stops[fill.stops.length - 1]?.color ?? '#ffd568')
      : '#ffd568';
  const plateColor = document.blocks[0]?.runs[0]?.style?.highlightColor;

  const setPlateForAllRuns = (color: string | undefined, label: string) => {
    const nextDoc: TextDocumentV1 = {
      ...document,
      blocks: document.blocks.map((block) => ({
        ...block,
        runs: block.runs.map((run) => {
          if (color === undefined) {
            if (run.style?.highlightColor === undefined) return run;
            const nextRunStyle = { ...run.style };
            delete nextRunStyle.highlightColor;
            if (Object.keys(nextRunStyle).length === 0) {
              const { style: _dropped, ...clean } = run;
              return clean;
            }
            return { ...run, style: nextRunStyle };
          }
          return { ...run, style: { ...(run.style ?? {}), highlightColor: color } };
        }),
      })),
    };
    commitObject({ ...object, text: textDocumentToString(nextDoc), textDocument: nextDoc }, label);
  };

  const selectedRunOverrideCount = Object.keys(selectedRun?.run.style ?? {}).length;
  const hasAnyGradientFill =
    fill.kind === 'linear-gradient' ||
    textRuns.some((entry) => entry.run.style?.fill?.kind === 'linear-gradient');
  const gradientPhaseBinding = useMemo(
    () => ({
      ownerKind: 'visual-object' as const,
      ownerId: object.id,
      propertyId: 'text.gradientPhase',
      timeDomain: 'composition' as const,
    }),
    [object.id],
  );
  const gradientPhaseKey = canonicalBindingKey(gradientPhaseBinding);
  const hasLivingGradientShimmer = project?.propertyAnimations?.[gradientPhaseKey] !== undefined;

  const toggleLivingGradientShimmer = () => {
    if (disabled || project === undefined || onCommitProject === undefined) return;
    const currentAnimations = project.propertyAnimations ?? {};
    if (hasLivingGradientShimmer) {
      const nextAnimations: Record<string, PropertyAnimationV2> = { ...currentAnimations };
      delete nextAnimations[gradientPhaseKey];
      const nextProject: JoyProjectV1 = { ...project };
      if (Object.keys(nextAnimations).length === 0) {
        delete (nextProject as { propertyAnimations?: unknown }).propertyAnimations;
      } else {
        (
          nextProject as { propertyAnimations?: Readonly<Record<string, PropertyAnimationV2>> }
        ).propertyAnimations = nextAnimations;
      }
      onCommitProject(nextProject, 'Disable living text gradient shimmer');
      return;
    }
    const boundItem = (project.universalTimeline?.items ?? []).find(
      (item) => item.source.kind === 'object' && item.source.id === object.id,
    );
    const startUs = boundItem?.startUs ?? 0;
    const endUs =
      boundItem !== undefined && boundItem.durationUs > 0
        ? boundItem.startUs + boundItem.durationUs
        : 4_000_000;
    const shimmerAnimation: PropertyAnimationV2 = {
      binding: gradientPhaseBinding,
      value: {
        kind: 'scalar',
        curve: {
          keyframes: [
            { timeUs: startUs, value: 0, interpolation: 'linear' },
            { timeUs: endUs, value: 1, interpolation: 'linear' },
          ],
        },
      },
    };
    onCommitProject(
      {
        ...project,
        propertyAnimations: {
          ...currentAnimations,
          [gradientPhaseKey]: shimmerAnimation,
        },
      },
      'Enable living text gradient shimmer',
    );
  };

  return (
    <div
      className="inspector-receiver-stack"
      data-testid="inspector-text-receiver"
      data-object-id={object.id}
    >
      {/* 4D-01: Text Content with bidi & IME preservation */}
      <SectionAccordion
        title="Text Content"
        anchorId="inspector-text-content"
        open={isOpen('text-content')}
        onOpenChange={(open) => onToggleOpen('text-content', open)}
      >
        <div className="inspector-receiver-stack">
          <textarea
            className="inspector-receiver-textarea"
            data-testid="inspector-text-content-input"
            aria-label="Inspector text content"
            rows={3}
            wrap="soft"
            dir={style.direction}
            disabled={disabled}
            value={draftText}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const nextValue = event.currentTarget.value;
              setDraftText(nextValue);
              commitDraftText(nextValue);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.stopPropagation();
              }
            }}
            onChange={(event) => {
              const nextValue = event.currentTarget.value;
              setDraftText(nextValue);
            }}
            onBlur={() => {
              if (!composingRef.current) commitDraftText(draftText);
            }}
          />
          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Direction</span>
            <div className="inspector-receiver-chip-group" role="group" aria-label="Text direction">
              {(['auto', 'ltr', 'rtl'] as const).map((dir: TextDirectionV1) => (
                <button
                  key={dir}
                  type="button"
                  className="inspector-receiver-chip"
                  data-testid={`inspector-text-dir-${dir}`}
                  aria-pressed={style.direction === dir}
                  disabled={disabled}
                  onClick={() => commitStylePatch({ direction: dir }, `Set text direction ${dir}`)}
                >
                  {dir.toUpperCase()}
                </button>
              ))}
            </div>
          </div>
        </div>
      </SectionAccordion>

      {/* 4D-02: Typography & Project Font Import (full-width 2-up rows) */}
      <SectionAccordion
        title="Typography"
        anchorId="inspector-text-typography"
        open={isOpen('text-typography')}
        onOpenChange={(open) => onToggleOpen('text-typography', open)}
      >
        <div className="inspector-receiver-stack">
          <div className="inspector-receiver-two-up">
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-font`}>Font</label>
              <select
                id={`${idPrefix}-font`}
                data-testid="inspector-text-font-select"
                aria-label="Text font family"
                disabled={disabled}
                value={style.fontFamily}
                onChange={(event) =>
                  commitStylePatch({ fontFamily: event.currentTarget.value }, 'Change font family')
                }
              >
                {fontChoices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-font-import`}>Project font</label>
              <input
                ref={fileInputRef}
                id={`${idPrefix}-font-import`}
                type="file"
                accept=".ttf,.otf,.woff,.woff2"
                hidden
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file === undefined || onImportProjectFont === undefined) return;
                  setFontStatus(`Importing ${file.name}...`);
                  void onImportProjectFont(file, object.id)
                    .then(() => setFontStatus(`Imported ${file.name}`))
                    .catch((err) =>
                      setFontStatus(err instanceof Error ? err.message : 'Font import failed'),
                    );
                }}
              />
              <button
                type="button"
                className="inspector-receiver-btn"
                data-testid="inspector-text-import-font"
                disabled={disabled || onImportProjectFont === undefined}
                title="Import a project-scoped font (.ttf, .otf, .woff, .woff2)"
                onClick={() => fileInputRef.current?.click()}
              >
                Import Font
              </button>
            </div>
          </div>
          {fontStatus !== undefined && (
            <p className="inspector-receiver-status" role="status">
              {fontStatus}
            </p>
          )}

          <div className="inspector-receiver-two-up">
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-size`}>Size (px)</label>
              <input
                id={`${idPrefix}-size`}
                type="number"
                data-testid="inspector-text-font-size"
                min={8}
                max={400}
                step={1}
                disabled={disabled}
                value={style.fontSizePx}
                onChange={(event) => {
                  const next = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(next) && next >= 8) {
                    commitStylePatch({ fontSizePx: Math.round(next) }, 'Set text size');
                  }
                }}
              />
            </div>
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-weight`}>Weight</label>
              <select
                id={`${idPrefix}-weight`}
                data-testid="inspector-text-font-weight"
                disabled={disabled}
                value={String(style.fontWeight)}
                onChange={(event) =>
                  commitStylePatch(
                    { fontWeight: Number(event.currentTarget.value) },
                    'Set text weight',
                  )
                }
              >
                {WEIGHT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={String(opt.value)}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="inspector-receiver-two-up">
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-lh`}>Line height</label>
              <input
                id={`${idPrefix}-lh`}
                type="number"
                min={0.7}
                max={3}
                step={0.05}
                disabled={disabled}
                value={style.lineHeight}
                onChange={(event) => {
                  const next = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(next) && next >= 0.7) {
                    commitStylePatch(
                      { lineHeight: Math.round(next * 100) / 100 },
                      'Set line height',
                    );
                  }
                }}
              />
            </div>
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-tracking`}>Tracking</label>
              <input
                id={`${idPrefix}-tracking`}
                type="number"
                min={-10}
                max={40}
                step={0.5}
                disabled={disabled}
                value={style.tracking}
                onChange={(event) => {
                  const next = event.currentTarget.valueAsNumber;
                  if (Number.isFinite(next)) {
                    commitStylePatch({ tracking: next }, 'Set tracking');
                  }
                }}
              />
            </div>
          </div>

          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Align</span>
            <div className="inspector-receiver-chip-group" role="group" aria-label="Text alignment">
              {(['start', 'center', 'end'] as const).map((align: TextAlignV1) => (
                <button
                  key={align}
                  type="button"
                  className="inspector-receiver-chip"
                  aria-pressed={style.align === align}
                  disabled={disabled}
                  onClick={() => commitStylePatch({ align }, `Align text ${align}`)}
                >
                  {align === 'start' ? 'Start' : align === 'center' ? 'Center' : 'End'}
                </button>
              ))}
            </div>
          </div>
        </div>
      </SectionAccordion>

      {/* 4D-03: Fill, Stroke, Shadow & Plate */}
      <SectionAccordion
        title="Fill, Stroke & Plate"
        anchorId="inspector-text-style"
        open={isOpen('text-style')}
        onOpenChange={(open) => onToggleOpen('text-style', open)}
      >
        <div className="inspector-receiver-stack">
          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Fill</span>
            <div className="inspector-receiver-chip-group" role="group" aria-label="Text fill mode">
              <button
                type="button"
                className="inspector-receiver-chip"
                data-testid="inspector-text-fill-solid"
                aria-pressed={fill.kind === 'solid'}
                disabled={disabled}
                onClick={() =>
                  commitStylePatch(
                    { fill: { kind: 'solid', color: solidColor } },
                    'Set solid text fill',
                  )
                }
              >
                Solid
              </button>
              <button
                type="button"
                className="inspector-receiver-chip"
                data-testid="inspector-text-fill-gradient"
                aria-pressed={fill.kind === 'linear-gradient'}
                disabled={disabled}
                onClick={() =>
                  commitStylePatch(
                    {
                      fill: {
                        kind: 'linear-gradient',
                        angleDeg: fill.kind === 'linear-gradient' ? fill.angleDeg : 90,
                        stops: [
                          { offset: 0, color: solidColor },
                          { offset: 1, color: gradientEndColor },
                        ],
                      },
                    },
                    'Set gradient text fill',
                  )
                }
              >
                Gradient
              </button>
            </div>
          </div>

          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">
              {fill.kind === 'linear-gradient' ? 'Gradient start' : 'Fill color'}
            </span>
            <ColorSwatchPicker
              label="Text fill color"
              value={solidColor}
              onChange={(hex) =>
                commitStylePatch(
                  {
                    fill:
                      fill.kind === 'solid'
                        ? { kind: 'solid', color: hex }
                        : {
                            ...fill,
                            stops: [{ offset: 0, color: hex }, ...fill.stops.slice(1)],
                          },
                  },
                  'Set text fill color',
                )
              }
            />
          </div>

          {fill.kind === 'linear-gradient' && (
            <>
              <div className="inspector-receiver-row">
                <span className="inspector-receiver-label">Gradient end</span>
                <ColorSwatchPicker
                  label="Text gradient end color"
                  value={gradientEndColor}
                  onChange={(hex) =>
                    commitStylePatch(
                      {
                        fill: {
                          ...fill,
                          stops: [
                            ...fill.stops.slice(0, Math.max(1, fill.stops.length - 1)),
                            { offset: 1, color: hex },
                          ],
                        },
                      },
                      'Set text gradient end color',
                    )
                  }
                />
              </div>
              <div className="inspector-receiver-field">
                <label htmlFor={`${idPrefix}-grad-angle`}>Gradient angle (°)</label>
                <input
                  id={`${idPrefix}-grad-angle`}
                  type="number"
                  data-testid="inspector-text-gradient-angle"
                  min={0}
                  max={360}
                  step={5}
                  disabled={disabled}
                  value={Math.round(fill.angleDeg)}
                  onChange={(event) => {
                    const angleDeg = event.currentTarget.valueAsNumber;
                    if (!Number.isFinite(angleDeg)) return;
                    commitStylePatch(
                      {
                        fill: {
                          ...fill,
                          angleDeg,
                        },
                      },
                      'Set text gradient angle',
                    );
                  }}
                />
              </div>
            </>
          )}

          {hasAnyGradientFill && project !== undefined && onCommitProject !== undefined && (
            <div className="inspector-receiver-row">
              <span className="inspector-receiver-label">Shimmer</span>
              <button
                type="button"
                className="inspector-receiver-chip"
                data-testid="inspector-text-gradient-shimmer"
                aria-pressed={hasLivingGradientShimmer}
                disabled={disabled}
                onClick={toggleLivingGradientShimmer}
              >
                {hasLivingGradientShimmer ? 'Living Shimmer On' : 'Animate Gradient'}
              </button>
            </div>
          )}

          <div className="inspector-receiver-two-up">
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-stroke-w`}>Stroke (px)</label>
              <input
                id={`${idPrefix}-stroke-w`}
                type="number"
                data-testid="inspector-text-stroke-width"
                min={0}
                max={20}
                step={1}
                disabled={disabled}
                value={style.stroke?.widthPx ?? 0}
                onChange={(event) => {
                  const widthPx = event.currentTarget.valueAsNumber;
                  if (!Number.isFinite(widthPx) || widthPx < 0) return;
                  if (widthPx === 0) {
                    const nextStyle = { ...style };
                    delete (nextStyle as { stroke?: unknown }).stroke;
                    commitObject({ ...object, textStyle: nextStyle }, 'Clear text stroke');
                    return;
                  }
                  commitStylePatch(
                    {
                      stroke: {
                        color: style.stroke?.color ?? '#ffd568',
                        widthPx,
                        opacity: style.stroke?.opacity ?? 1,
                      },
                    },
                    'Set text stroke',
                  );
                }}
              />
            </div>
            <div className="inspector-receiver-field">
              <label htmlFor={`${idPrefix}-shadow-b`}>Shadow blur</label>
              <input
                id={`${idPrefix}-shadow-b`}
                type="number"
                data-testid="inspector-text-shadow-blur"
                min={0}
                max={48}
                step={1}
                disabled={disabled}
                value={style.shadow?.blurPx ?? 0}
                onChange={(event) => {
                  const blurPx = event.currentTarget.valueAsNumber;
                  if (!Number.isFinite(blurPx) || blurPx < 0) return;
                  if (blurPx === 0) {
                    const nextStyle = { ...style };
                    delete (nextStyle as { shadow?: unknown }).shadow;
                    commitObject({ ...object, textStyle: nextStyle }, 'Clear text shadow');
                    return;
                  }
                  commitStylePatch(
                    {
                      shadow: {
                        color: style.shadow?.color ?? '#000000',
                        offsetX: style.shadow?.offsetX ?? 4,
                        offsetY: style.shadow?.offsetY ?? 4,
                        blurPx,
                        opacity: style.shadow?.opacity ?? 0.65,
                      },
                    },
                    'Set text shadow',
                  );
                }}
              />
            </div>
          </div>

          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Plate</span>
            <div className="inspector-receiver-chip-group">
              <button
                type="button"
                className="inspector-receiver-chip"
                data-testid="inspector-text-plate-toggle"
                aria-pressed={plateColor !== undefined}
                disabled={disabled}
                onClick={() =>
                  setPlateForAllRuns(
                    plateColor === undefined ? '#191919' : undefined,
                    plateColor === undefined ? 'Enable text plate' : 'Disable text plate',
                  )
                }
              >
                {plateColor !== undefined ? 'Plate On' : 'Plate Off'}
              </button>
              <button
                type="button"
                className="inspector-receiver-btn"
                data-testid="inspector-text-style-reset"
                disabled={disabled}
                onClick={() => {
                  const nextStyle: TextStyleV1 = {
                    ...style,
                    fill: DEFAULT_TEXT_STYLE_V1.fill,
                  };
                  delete (nextStyle as { stroke?: unknown }).stroke;
                  delete (nextStyle as { shadow?: unknown }).shadow;
                  delete (nextStyle as { glow?: unknown }).glow;
                  commitObject({ ...object, textStyle: nextStyle }, 'Reset text visual style');
                }}
              >
                Reset style
              </button>
            </div>
          </div>
        </div>
      </SectionAccordion>

      {/* 4D-04: Span Overrides & Inherited Text Styling */}
      <SectionAccordion
        title="Span Overrides"
        anchorId="inspector-text-spans"
        open={isOpen('text-spans')}
        onOpenChange={(open) => onToggleOpen('text-spans', open)}
      >
        <div className="inspector-receiver-stack">
          <div className="inspector-receiver-row">
            <label className="inspector-receiver-label" htmlFor={`${idPrefix}-span-select`}>
              Span
            </label>
            <span
              className="inspector-receiver-badge"
              data-testid="inspector-span-inheritance-badge"
              data-override-count={selectedRunOverrideCount}
            >
              {selectedRunOverrideCount > 0 ? `${selectedRunOverrideCount} explicit` : 'Inherited'}
            </span>
          </div>
          <div className="inspector-receiver-field">
            <select
              id={`${idPrefix}-span-select`}
              data-testid="inspector-text-span-select"
              aria-label="Selected text span"
              value={selectedRun?.key ?? '0:0'}
              onChange={(event) => setSelectedRunKey(event.currentTarget.value)}
            >
              {textRuns.map((entry, idx) => (
                <option key={entry.key} value={entry.key}>
                  {`Span ${idx + 1}: ${(entry.run.text || '(empty)').slice(0, 24)}`}
                </option>
              ))}
            </select>
          </div>
          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Span color</span>
            <div className="inspector-receiver-chip-group">
              <ColorSwatchPicker
                label="Span accent color"
                value={selectedRunAccentHex}
                disabled={disabled || selectedRun === undefined}
                onChange={(hex) => {
                  setSpanColorHexDraft(hex);
                  updateSelectedRunStyle({ highlightColor: hex }, 'Set span accent color');
                }}
              />
              <input
                type="text"
                className="inspector-receiver-hex-input"
                data-testid="inspector-span-color-hex"
                aria-label="Span accent hex color"
                placeholder="#EA3943"
                disabled={disabled}
                value={spanColorHexDraft}
                onChange={(event) => {
                  const raw = event.currentTarget.value;
                  setSpanColorHexDraft(raw);
                }}
                onBlur={() => {
                  const normalized = normalizeHex(spanColorHexDraft);
                  if (normalized !== undefined) {
                    setSpanColorHexDraft(normalized);
                  }
                }}
              />
            </div>
          </div>
          {uniqueWords.length > 0 && (
            <div className="inspector-receiver-two-up">
              <div className="inspector-receiver-field">
                <label htmlFor={`${idPrefix}-span-word`}>Accent word</label>
                <select
                  id={`${idPrefix}-span-word`}
                  data-testid="inspector-span-word-select"
                  aria-label="Accent word"
                  disabled={disabled}
                  value={effectiveAccentWord}
                  onChange={(event) => setSelectedAccentWord(event.currentTarget.value)}
                >
                  {uniqueWords.map((word) => (
                    <option key={word} value={word}>
                      {word}
                    </option>
                  ))}
                </select>
              </div>
              <div className="inspector-receiver-field">
                <label htmlFor={`${idPrefix}-span-apply-word`}>Word color</label>
                <button
                  id={`${idPrefix}-span-apply-word`}
                  type="button"
                  className="inspector-receiver-btn"
                  data-testid="inspector-span-apply-word-color"
                  disabled={disabled || effectiveAccentWord.length === 0}
                  onClick={() => {
                    const normalized = normalizeHex(spanColorHexDraft);
                    if (normalized === undefined) return;
                    const applied = applyWordHighlightColor(
                      document,
                      effectiveAccentWord,
                      normalized,
                    );
                    if (applied.matchedKey === undefined) return;
                    setSpanColorHexDraft(normalized);
                    setSelectedRunKey(applied.matchedKey);
                    commitObject(
                      {
                        ...object,
                        text: textDocumentToString(applied.document),
                        textDocument: applied.document,
                      },
                      `Color word "${effectiveAccentWord}"`,
                    );
                  }}
                >
                  Color word
                </button>
              </div>
            </div>
          )}
          <div className="inspector-receiver-field">
            <label htmlFor={`${idPrefix}-span-font`}>Span font</label>
            <select
              id={`${idPrefix}-span-font`}
              data-testid="inspector-span-font-select"
              aria-label="Selected span font"
              disabled={disabled || selectedRun === undefined}
              value={selectedRun?.run.style?.fontFamily ?? ''}
              onChange={(event) => {
                const nextFamily = event.currentTarget.value;
                if (nextFamily === '') {
                  updateSelectedRun((run) => {
                    if (run.style === undefined) return run;
                    const nextStyle = { ...run.style };
                    delete nextStyle.fontFamily;
                    if (Object.keys(nextStyle).length === 0) {
                      const { style: _removed, ...clean } = run;
                      return clean;
                    }
                    return { ...run, style: nextStyle };
                  }, 'Clear span font override');
                } else {
                  updateSelectedRunStyle({ fontFamily: nextFamily }, 'Set span font override');
                }
              }}
            >
              <option value="">Use title font</option>
              {fontChoices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          </div>
          <div className="inspector-receiver-chip-group">
            <button
              type="button"
              className="inspector-receiver-chip"
              data-testid="inspector-span-bold-toggle"
              aria-pressed={(selectedRun?.run.style?.fontWeight ?? style.fontWeight) >= 700}
              disabled={disabled || selectedRun === undefined}
              onClick={() =>
                updateSelectedRunStyle(
                  {
                    fontWeight:
                      (selectedRun?.run.style?.fontWeight ?? style.fontWeight) >= 700 ? 400 : 700,
                  },
                  'Toggle span bold override',
                )
              }
            >
              Bold override
            </button>
            <button
              type="button"
              className="inspector-receiver-chip"
              data-testid="inspector-span-italic-toggle"
              aria-pressed={Boolean(selectedRun?.run.style?.italic ?? style.italic)}
              disabled={disabled || selectedRun === undefined}
              onClick={() => {
                const nextItalic = !(selectedRun?.run.style?.italic ?? style.italic);
                updateSelectedRunStyle({ italic: nextItalic }, 'Toggle span italic override');
              }}
            >
              Italic
            </button>
            <button
              type="button"
              className="inspector-receiver-chip"
              data-testid="inspector-span-highlight-toggle"
              aria-pressed={selectedRun?.run.style?.highlightColor !== undefined}
              disabled={disabled || selectedRun === undefined}
              onClick={() => {
                if (selectedRun?.run.style?.highlightColor !== undefined) {
                  updateSelectedRun((run) => {
                    if (run.style === undefined) return run;
                    const nextStyle = { ...run.style };
                    delete nextStyle.highlightColor;
                    if (Object.keys(nextStyle).length === 0) {
                      const { style: _removed, ...clean } = run;
                      return clean;
                    }
                    return { ...run, style: nextStyle };
                  }, 'Clear span highlight override');
                } else {
                  updateSelectedRunStyle(
                    { highlightColor: '#ffd568' },
                    'Set span highlight override',
                  );
                }
              }}
            >
              Highlight
            </button>
            <button
              type="button"
              className="inspector-receiver-btn"
              data-testid="inspector-span-clear-override"
              disabled={disabled || selectedRunOverrideCount === 0}
              onClick={clearSelectedRunOverrides}
            >
              Clear override
            </button>
          </div>
          <div className="inspector-receiver-row">
            <span className="inspector-receiver-label">Span gradient</span>
            <div
              className="inspector-receiver-chip-group"
              role="group"
              aria-label="Span gradient presets"
            >
              {INSPECTOR_SPAN_GRADIENT_PRESETS.map((preset) => {
                const spanFill = selectedRun?.run.style?.fill;
                const isActive =
                  spanFill?.kind === 'linear-gradient' &&
                  spanFill.stops[0]?.color === preset.stops[0]?.color;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="inspector-receiver-chip"
                    data-testid={`inspector-span-gradient-preset-${preset.id}`}
                    aria-pressed={isActive}
                    disabled={disabled || selectedRun === undefined}
                    onClick={() => {
                      const gradientFill: TextFillV1 = {
                        kind: 'linear-gradient',
                        angleDeg: 90,
                        stops: preset.stops.map((stop) => ({ ...stop })),
                      };
                      updateSelectedRunStyle(
                        {
                          highlightColor: preset.stops[0]?.color ?? '#34d399',
                          fill: gradientFill,
                        },
                        `Set ${preset.label} span gradient`,
                      );
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
              {selectedRun?.run.style?.fill?.kind === 'linear-gradient' && (
                <button
                  type="button"
                  className="inspector-receiver-btn"
                  data-testid="inspector-span-gradient-clear"
                  disabled={disabled}
                  onClick={() =>
                    updateSelectedRun((run) => {
                      if (run.style === undefined) return run;
                      const nextStyle = { ...run.style };
                      delete nextStyle.fill;
                      if (Object.keys(nextStyle).length === 0) {
                        const { style: _removed, ...clean } = run;
                        return clean;
                      }
                      return { ...run, style: nextStyle };
                    }, 'Clear span gradient')
                  }
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>
      </SectionAccordion>
    </div>
  );
}
