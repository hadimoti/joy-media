import { editableSeedScene, seedSceneText, updateSeedSceneText } from './seed-scene-text.js';
import { useEffect, useId, useLayoutEffect, useMemo, useState, type ComponentType } from 'react';
import type {
  JoyProjectV1,
  TextDocumentV1,
  TextRunV1,
  TextStyleV1,
  VisualObjectV1,
} from '@joy-media/project-schema';
import {
  CONTENT_FONT_CATALOG,
  DEFAULT_TEXT_STYLE_V1,
  canonicalizeContentFontFamily,
  declaredProjectFontFamilies,
  resolveContentFontFamily,
  textDocumentToString,
} from '@joy-media/project-schema';
import { PanelShell } from './PanelShell.js';
import { LibraryRail, libraryTabPanelProps, type LibraryRailItem } from './LibraryRail.js';
import { ColorSwatchPicker } from './ColorPickerPopover.js';
import { PropertyRow } from './components/PropertyRow.js';
import {
  SliderPropertyControl,
  useTransientPropertyControl,
} from './components/PropertyControlAdapters.js';
import {
  EnhanceIcon,
  LibraryIcon,
  LowerThirdIcon,
  SocialIcon,
  TextTabIcon,
} from './icons.js';
import {
  clearHtmlSceneTextOverrides,
  extractEditableHtmlSceneTexts,
  getAgentHtmlSceneRecord,
  upsertHtmlSceneTextOverride,
} from './html-scene-text-slots.js';
import { resolveObjectIdForSelection } from './sticker-bindings.js';
import { TEXT_TEMPLATES, type TextTemplateV1 } from './text-template-catalog.js';
import { insertTextTemplate } from './text-template-transaction.js';
import type { EditorSession } from './editor-session.js';
import './library-panels.css';

function TextRangeRow({
  targetKey,
  label,
  value,
  formatValue,
  min,
  max,
  step,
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
  readonly step?: number | undefined;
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
  return (
    <PropertyRow label={label} value={formatValue(displayed)}>
      <SliderPropertyControl
        value={displayed}
        adapter={adapter}
        ariaLabel={label}
        min={min}
        max={max}
        step={step}
        className=""
      />
    </PropertyRow>
  );
}

type TextTab = 'templates' | 'edit';
type TextCategory = 'All' | TextTemplateV1['category'];

export function createProjectFontSelectionGuard() {
  let objectId: string | undefined;
  let generation = 0;
  return {
    update(nextObjectId: string | undefined) {
      if (objectId === nextObjectId) return;
      objectId = nextObjectId;
      generation++;
    },
    capture(selectedObjectId: string) {
      const capturedGeneration = generation;
      return () => objectId === selectedObjectId && generation === capturedGeneration;
    },
    invalidate() {
      objectId = undefined;
      generation++;
    },
  };
}

const CATEGORY_VIEWS: readonly {
  readonly id: TextCategory;
  readonly label: string;
  readonly icon: ComponentType;
}[] = [
  { id: 'All', label: 'All', icon: LibraryIcon },
  { id: 'Titles', label: 'Titles', icon: TextTabIcon },
  { id: 'Lower thirds', label: 'Lower thirds', icon: LowerThirdIcon },
  { id: 'Highlights', label: 'Highlights', icon: EnhanceIcon },
  { id: 'Social', label: 'Social', icon: SocialIcon },
];
const SPAN_GRADIENT_PRESETS = [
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
] as const;

export function TextPanel({
  project,
  session,
  selectedIds,
  playheadUs,
  onSelectClip,
  onProjectChange,
  onProjectPreview,
  onProjectRevision,
  onImportProjectFont,
  onRequestInspectorEdit,
}: {
  readonly project: JoyProjectV1;
  readonly session: EditorSession;
  readonly selectedIds: readonly string[];
  readonly playheadUs: number;
  readonly onSelectClip: (clipIds: readonly string[]) => void;
  readonly onProjectChange: (project: JoyProjectV1) => void;
  readonly onProjectPreview?: ((project: JoyProjectV1 | undefined) => void) | undefined;
  readonly onProjectRevision: () => void;
  readonly onImportProjectFont?:
    ((file: File, objectId: string, stillSelected: () => boolean) => Promise<void>) | undefined;
  /** 1B-09: Direct Inspector edit handoff after inserting a text preset. */
  readonly onRequestInspectorEdit?: ((clipId: string) => void) | undefined;
}) {
  const railPanelId = useId();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<TextCategory>('All');
  const [activeTab, setActiveTab] = useState<TextTab>('templates');
  const boundId = resolveObjectIdForSelection(project, selectedIds);
  const boundObject = boundId === undefined ? undefined : project.visualObjects[boundId];
  const sceneId = editableSeedScene(project, boundObject);
  const selectedAgentHtmlSceneObject =
    boundObject?.kind === 'html-scene' && boundObject.agentSceneId !== undefined
      ? boundObject
      : undefined;
  const selectedAgentHtmlScene = getAgentHtmlSceneRecord(
    project,
    selectedAgentHtmlSceneObject?.agentSceneId,
  );
  const htmlSceneTextSlots = useMemo(
    () => extractEditableHtmlSceneTexts(selectedAgentHtmlScene),
    [selectedAgentHtmlScene],
  );
  const canEditHtmlSceneText = selectedAgentHtmlSceneObject !== undefined;
  const objectId = sceneId === undefined ? resolveTextObjectId(project, selectedIds) : sceneId;
  const selectedObject = objectId === undefined ? undefined : project.visualObjects[objectId];
  const selectedText = selectedObject?.kind === 'text' ? selectedObject : undefined;
  const projectFontSelection = useMemo(createProjectFontSelectionGuard, []);
  useLayoutEffect(() => {
    projectFontSelection.update(selectedText?.id);
  }, [projectFontSelection, selectedText?.id]);
  useLayoutEffect(() => () => projectFontSelection.invalidate(), [projectFontSelection]);

  useEffect(() => {
    if (
      selectedText === undefined &&
      sceneId === undefined &&
      !canEditHtmlSceneText &&
      activeTab === 'edit'
    )
      setActiveTab('templates');
  }, [activeTab, selectedText, sceneId, canEditHtmlSceneText]);

  const categoryRailItems: readonly LibraryRailItem[] = useMemo(
    () =>
      CATEGORY_VIEWS.map((item) => {
        const CategoryIcon = item.icon;
        return { id: item.id, label: item.label, icon: <CategoryIcon /> };
      }),
    [],
  );

  const filteredTemplates = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return TEXT_TEMPLATES.filter((template) => {
      if (category !== 'All' && template.category !== category) return false;
      if (normalized.length === 0) return true;
      return `${template.label} ${template.description} ${template.sample}`
        .toLowerCase()
        .includes(normalized);
    });
  }, [category, query]);

  const addTemplate = (template: TextTemplateV1) => {
    const inserted = insertTextTemplate(session, template, playheadUs);
    if (inserted === undefined) return;
    onSelectClip([inserted.clipId]);
    onProjectRevision();
    if (onRequestInspectorEdit !== undefined) {
      onRequestInspectorEdit(inserted.clipId);
    } else {
      setActiveTab('edit');
    }
  };

  return (
    <PanelShell
      title="Text"
      icon={<TextTabIcon />}
      className="text-panel"
      tabsInHeader
      search={{ value: query, onChange: setQuery, placeholder: 'Search text templates…' }}
      tabs={[
        { id: 'templates', label: 'Templates', ariaLabel: 'Text Templates' },
        {
          id: 'edit',
          label: 'Edit',
          disabled: selectedText === undefined && sceneId === undefined && !canEditHtmlSceneText,
        },
      ]}
      activeTab={activeTab}
      onTabChange={(id) => setActiveTab(id as TextTab)}
    >
      {activeTab === 'templates' ? (
        <div className="library-browser text-templates-browser">
          <LibraryRail
            label="Text template categories"
            items={categoryRailItems}
            selectedId={category}
            onSelect={(id) => setCategory(id as TextCategory)}
            panelId={railPanelId}
          />
          <div className="library-browser-main" {...libraryTabPanelProps(railPanelId, category)}>
            <section className="text-templates-view" aria-label="Text templates">
              <div className="text-template-grid">
                {filteredTemplates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    className="text-template-card"
                    aria-label={`Add ${template.label}`}
                    onClick={() => addTemplate(template)}
                  >
                    <TemplatePreview template={template} />
                    <span className="text-template-card-label">{template.label}</span>
                    <span className="text-template-card-description">{template.description}</span>
                  </button>
                ))}
              </div>
              {filteredTemplates.length === 0 && (
                <p className="text-empty-hint">No text templates match this search.</p>
              )}
            </section>
          </div>
        </div>
      ) : sceneId !== undefined ? (
        <section aria-label="Sample title text">
          {Object.entries(seedSceneText(project, sceneId)).map(([field, value]) => (
            <label key={field}>
              {field}
              <input
                aria-label={field}
                value={value}
                onChange={(event) =>
                  onProjectChange(
                    updateSeedSceneText(project, sceneId, field, event.currentTarget.value),
                  )
                }
              />
            </label>
          ))}
        </section>
      ) : selectedAgentHtmlSceneObject !== undefined ? (
        <section className="text-html-scene-editor" aria-label="HTML scene text">
          <div className="text-html-scene-editor-head">
            <strong className="text-html-scene-editor-title" dir="auto">
              {selectedAgentHtmlScene?.title ?? selectedAgentHtmlSceneObject.agentSceneId}
            </strong>
            {selectedAgentHtmlSceneObject.domOverrides?.some((ov) => ov.text !== undefined) && (
              <button
                type="button"
                className="text-html-scene-reset-btn"
                onClick={() => {
                  onProjectPreview?.(undefined);
                  onProjectChange({
                    ...project,
                    visualObjects: {
                      ...project.visualObjects,
                      [selectedAgentHtmlSceneObject.id]: {
                        ...selectedAgentHtmlSceneObject,
                        domOverrides: clearHtmlSceneTextOverrides(
                          selectedAgentHtmlSceneObject.domOverrides ?? [],
                        ),
                      },
                    },
                  });
                }}
              >
                Reset text
              </button>
            )}
          </div>
          {htmlSceneTextSlots.length === 0 ? (
            <p className="text-empty-hint">
              No static HTML text nodes found in this scene. Use Joy Code or Scene Overrides in the
              Inspector to adjust dynamic elements.
            </p>
          ) : (
            <div className="text-html-scene-slots">
              {htmlSceneTextSlots.map((slot) => {
                const activeOverride = selectedAgentHtmlSceneObject.domOverrides?.find(
                  (ov) => ov.at === slot.selector && ov.n === undefined && ov.text !== undefined,
                );
                const currentValue = activeOverride?.text ?? slot.defaultText;
                return (
                  <label key={slot.selector} className="text-html-scene-slot">
                    <span className="text-html-scene-slot-label">
                      <span>{slot.label}</span>
                      <code>{slot.selector}</code>
                    </span>
                    <input
                      type="text"
                      dir="auto"
                      className="text-html-scene-slot-input"
                      aria-label={`Edit ${slot.label}`}
                      value={currentValue}
                      onChange={(event) => {
                        const nextOverrides = upsertHtmlSceneTextOverride(
                          selectedAgentHtmlSceneObject.domOverrides ?? [],
                          slot.selector,
                          event.currentTarget.value,
                          slot.defaultText,
                        );
                        onProjectPreview?.(undefined);
                        onProjectChange({
                          ...project,
                          visualObjects: {
                            ...project.visualObjects,
                            [selectedAgentHtmlSceneObject.id]: {
                              ...selectedAgentHtmlSceneObject,
                              domOverrides: nextOverrides,
                            },
                          },
                        });
                      }}
                    />
                  </label>
                );
              })}
            </div>
          )}
        </section>
      ) : selectedText === undefined ? (
        <section className="text-empty-state">
          <TextTabIcon />
          <p>Select a text item to edit it.</p>
        </section>
      ) : (
        <TextEditor
          object={selectedText}
          projectFonts={Object.values(project.projectFonts ?? {}).flatMap((font) => {
            const family = `joy-project-${font.sha256}`;
            const asset = project.assets[font.assetId];
            return declaredProjectFontFamilies(project).has(family) && asset
              ? [{ family, label: asset.displayName ?? 'Project font' }]
              : [];
          })}
          onImportProjectFont={
            onImportProjectFont === undefined
              ? undefined
              : (file: File) =>
                  onImportProjectFont(
                    file,
                    selectedText.id,
                    projectFontSelection.capture(selectedText.id),
                  )
          }
          onPreview={
            onProjectPreview === undefined
              ? undefined
              : (next) =>
                  onProjectPreview(
                    next === undefined
                      ? undefined
                      : {
                          ...project,
                          visualObjects: { ...project.visualObjects, [next.id]: next },
                        },
                  )
          }
          onChange={(next) => {
            onProjectPreview?.(undefined);
            onProjectChange({
              ...project,
              visualObjects: { ...project.visualObjects, [next.id]: next },
            });
          }}
        />
      )}
    </PanelShell>
  );
}

function sameTextRunStyle(left: TextRunV1['style'], right: TextRunV1['style']): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const norm = (s: NonNullable<TextRunV1['style']>) =>
    JSON.stringify(
      Object.keys(s)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          const val = (s as Record<string, unknown>)[k];
          if (val !== undefined) acc[k] = val;
          return acc;
        }, {}),
    );
  return norm(left) === norm(right);
}

export function mergeAdjacentTextRuns(runs: readonly TextRunV1[]): TextRunV1[] {
  const merged: TextRunV1[] = [];
  for (const run of runs) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && sameTextRunStyle(prev.style, run.style)) {
      merged[merged.length - 1] =
        prev.style === undefined
          ? { text: prev.text + run.text }
          : { text: prev.text + run.text, style: prev.style };
    } else {
      merged.push(run);
    }
  }
  return merged.length > 0 ? merged : [{ text: '' }];
}

export function clearTextDocumentHighlights(document: TextDocumentV1): TextDocumentV1 {
  return {
    ...document,
    blocks: document.blocks.map((block) => ({
      ...block,
      runs: mergeAdjacentTextRuns(
        block.runs.map((run) => {
          if (run.style === undefined) return run;
          const nextStyle = { ...run.style };
          delete nextStyle.highlightColor;
          return Object.keys(nextStyle).length > 0
            ? ({ text: run.text, style: nextStyle } satisfies TextRunV1)
            : ({ text: run.text } satisfies TextRunV1);
        }),
      ),
    })),
  };
}

function replaceTextDocumentMergingSpans(
  object: VisualObjectV1,
  draftText: string,
): VisualObjectV1 {
  const existing = object.textDocument;
  const lines = draftText.split(/\r?\n/u);
  const blocks = lines.map((line, blockIndex) => {
    const prevBlock = existing?.blocks[blockIndex];
    return {
      id: prevBlock?.id ?? `text-block-${blockIndex + 1}`,
      ...(prevBlock?.align === undefined ? {} : { align: prevBlock.align }),
      ...(prevBlock?.direction === undefined ? {} : { direction: prevBlock.direction }),
      runs: [{ text: line }],
    };
  });
  return {
    ...object,
    text: draftText,
    textDocument: {
      ...(existing ?? { version: 1 as const }),
      version: 1 as const,
      blocks,
    },
  };
}

/** Apply a draft only when exactly one existing run can account for the change. */
export function textObjectWithDraftText(object: VisualObjectV1, draftText: string): VisualObjectV1 {
  const currentText =
    object.textDocument === undefined
      ? (object.text ?? '')
      : textDocumentToString(object.textDocument);
  if (draftText === currentText) return object;
  const validUnicode = (text: string) =>
    Array.from(text).every((character) => {
      const code = character.charCodeAt(0);
      return character.length > 1 || code < 0xd800 || code > 0xdfff;
    });
  const reject = () => {
    throw new Error(
      'This edit crosses styled text boundaries or cannot be mapped safely. Your draft was not saved.',
    );
  };
  if (!validUnicode(draftText)) return reject();
  // Invisible direction controls must not disappear as a side effect of editing.
  const bidiControls = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const oldControls = currentText.match(bidiControls) ?? [];
  const newControls = draftText.match(bidiControls) ?? [];
  let controlIndex = 0;
  for (const control of newControls) {
    if (control === oldControls[controlIndex]) controlIndex++;
  }
  if (controlIndex !== oldControls.length) return reject();
  if (object.textDocument !== undefined) {
    const document = object.textDocument;
    const candidates: { block: number; run: number; text: string }[] = [];
    let offset = 0;
    for (let blockIndex = 0; blockIndex < document.blocks.length; blockIndex++) {
      const block = document.blocks[blockIndex]!;
      for (let runIndex = 0; runIndex < block.runs.length; runIndex++) {
        const run = block.runs[runIndex]!;
        if (!validUnicode(run.text)) return reject();
        const prefix = currentText.slice(0, offset);
        const suffix = currentText.slice(offset + run.text.length);
        if (
          draftText.length >= prefix.length + suffix.length &&
          draftText.startsWith(prefix) &&
          draftText.endsWith(suffix)
        ) {
          const text = draftText.slice(prefix.length, draftText.length - suffix.length);
          if (validUnicode(text)) candidates.push({ block: blockIndex, run: runIndex, text });
        }
        offset += run.text.length;
      }
      if (blockIndex < document.blocks.length - 1) offset++;
    }
    if (candidates.length !== 1) return reject();
    const edit = candidates[0]!;
    return {
      ...object,
      text: draftText,
      textDocument: {
        ...document,
        blocks: document.blocks.map((block, blockIndex) =>
          blockIndex !== edit.block
            ? block
            : {
                ...block,
                runs: block.runs.map((run, runIndex) =>
                  runIndex !== edit.run ? run : { ...run, text: edit.text },
                ),
              },
        ),
      },
    };
  }
  return {
    ...object,
    text: draftText,
    textDocument: {
      version: 1,
      blocks: [
        {
          id: 'text-block-1',
          runs: [{ text: draftText }],
        },
      ],
    },
  };
}

/**
 * An outline style has a stroke around its letters. Its fill is often dark, so
 * on a dark tile the outline cannot be seen: such a template gets a mid-grey tile (T-D15).
 */
export function isOutlineTextTemplate(template: Pick<TextTemplateV1, 'style'>): boolean {
  return template.style.stroke !== undefined;
}

function TemplatePreview({ template }: { readonly template: TextTemplateV1 }) {
  const fill = template.style.fill;
  const outline = isOutlineTextTemplate(template);
  const previewRem = Math.max(0.68, Math.min(1.2, template.style.fontSizePx / 96));
  const previewPx = previewRem * 16;
  const strokeScale =
    template.style.fontSizePx > 0 ? Math.min(1, previewPx / template.style.fontSizePx) : 0.2;
  const scaledStrokePx =
    template.style.stroke === undefined
      ? 0
      : Math.max(0.75, Math.min(2, template.style.stroke.widthPx * strokeScale));
  const background =
    fill.kind === 'linear-gradient'
      ? `linear-gradient(${fill.angleDeg}deg, ${fill.stops.map((stop) => `${stop.color} ${Math.round(stop.offset * 100)}%`).join(', ')})`
      : undefined;
  return (
    <span
      className={`text-template-preview${outline ? ' is-outline' : ''}`}
      dir={template.style.direction}
      style={{
        color: fill.kind === 'solid' ? fill.color : 'transparent',
        WebkitTextFillColor: fill.kind === 'solid' ? fill.color : 'transparent',
        WebkitTextStroke:
          template.style.stroke === undefined
            ? undefined
            : `${scaledStrokePx.toFixed(2)}px ${template.style.stroke.color}`,
        paintOrder: 'stroke fill',
        backgroundImage: background,
        backgroundClip: fill.kind === 'linear-gradient' ? 'text' : undefined,
        WebkitBackgroundClip: fill.kind === 'linear-gradient' ? 'text' : undefined,
        fontFamily: resolveContentFontFamily(template.style.fontFamily),
        fontSize: `${previewRem}rem`,
        fontStyle: template.style.italic ? 'italic' : 'normal',
        fontWeight: template.style.fontWeight,
        letterSpacing: `${Math.min(2, template.style.tracking / 4)}px`,
        textShadow:
          template.style.glow === undefined
            ? undefined
            : `0 0 ${template.style.glow.radiusPx / 3}px ${template.style.glow.color}`,
      }}
    >
      {template.sample}
    </span>
  );
}

export function TextEditor({
  object,
  onPreview,
  onChange,
  projectFonts = [],
  onImportProjectFont,
}: {
  readonly object: VisualObjectV1;
  readonly onPreview?: ((next: VisualObjectV1 | undefined) => void) | undefined;
  readonly onChange: (next: VisualObjectV1) => void;
  readonly projectFonts?: readonly { readonly family: string; readonly label: string }[];
  readonly onImportProjectFont?: ((file: File) => Promise<void>) | undefined;
}) {
  const document = useMemo(
    () =>
      object.textDocument ?? {
        version: 1 as const,
        blocks: [{ id: 'text-block-1', runs: [{ text: object.text ?? '' }] }],
      },
    [object.text, object.textDocument],
  );
  const style = object.textStyle ?? DEFAULT_TEXT_STYLE_V1;
  const [draftText, setDraftText] = useState(textDocumentToString(document));
  const [draftError, setDraftError] = useState('');
  const [selectedRunKey, setSelectedRunKey] = useState('0:0');
  useEffect(() => {
    setDraftText(textDocumentToString(document));
    setDraftError('');
  }, [document]);
  useEffect(() => setSelectedRunKey('0:0'), [object.id]);

  const update = (patch: Partial<TextStyleV1>) =>
    onChange({ ...object, textStyle: { ...style, ...patch } });
  const previewStyle = (patch: Partial<TextStyleV1>) =>
    onPreview?.({ ...object, textStyle: { ...style, ...patch } });
  const clearPreview = () => onPreview?.(undefined);
  const updateDocument = (nextDocument: TextDocumentV1) =>
    onChange({ ...object, text: textDocumentToString(nextDocument), textDocument: nextDocument });
  const updateRuns = (
    mapper: (
      run: TextDocumentV1['blocks'][number]['runs'][number],
    ) => TextDocumentV1['blocks'][number]['runs'][number],
  ) =>
    updateDocument({
      ...document,
      blocks: document.blocks.map((block) => ({ ...block, runs: block.runs.map(mapper) })),
    });
  const textRuns = document.blocks.flatMap((block, blockIndex) =>
    block.runs.map((run, runIndex) => ({
      key: `${blockIndex}:${runIndex}`,
      blockIndex,
      runIndex,
      run,
      direction: block.direction ?? style.direction,
    })),
  );
  const selectedRun = textRuns.find((entry) => entry.key === selectedRunKey) ?? textRuns[0];
  const updateSelectedRun = (mapper: (run: TextRunV1) => TextRunV1) => {
    if (selectedRun === undefined) return;
    updateDocument({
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
    });
  };
  const updateSelectedRunStyle = (patch: NonNullable<TextRunV1['style']>) =>
    updateSelectedRun((run) => ({ ...run, style: { ...(run.style ?? {}), ...patch } }));
  const clearSelectedRunStyle = (key: keyof NonNullable<TextRunV1['style']>) =>
    updateSelectedRun((run) => {
      if (run.style?.[key] === undefined) return run;
      const nextStyle = { ...run.style };
      delete nextStyle[key];
      if (Object.keys(nextStyle).length > 0) return { ...run, style: nextStyle };
      const { style: _style, ...withoutStyle } = run;
      return withoutStyle;
    });

  const fill = style.fill;
  const solidColor = fill.kind === 'solid' ? fill.color : (fill.stops[0]?.color ?? '#ffffff');
  const selectedRunColor =
    selectedRun?.run.style?.highlightColor ??
    (selectedRun?.run.style?.fill?.kind === 'solid'
      ? selectedRun.run.style.fill.color
      : solidColor);
  const secondGradientColor =
    fill.kind === 'linear-gradient'
      ? (fill.stops[fill.stops.length - 1]?.color ?? '#f6c453')
      : '#f6c453';

  return (
    <section className="text-editor-view" aria-label="Edit text">
      <section className="text-editor-section">
        <h4>Content</h4>
        <textarea
          value={draftText}
          dir={style.direction}
          aria-label="Text content"
          aria-invalid={draftError !== ''}
          onChange={(event) => {
            setDraftText(event.currentTarget.value);
            setDraftError('');
          }}
          onBlur={() => {
            try {
              const next = textObjectWithDraftText(object, draftText);
              if (next !== object) onChange(next);
              setDraftError('');
            } catch (reason) {
              const currentCanonical = textDocumentToString(document);
              const isUnmodifiedTemplateSample = TEXT_TEMPLATES.some(
                (tpl) =>
                  tpl.sample === currentCanonical &&
                  tpl.document.blocks.some((b) => b.runs.length > 1),
              );
              const validUnicode = Array.from(draftText).every((ch) => {
                const c = ch.charCodeAt(0);
                return ch.length > 1 || c < 0xd800 || c > 0xdfff;
              });
              if (isUnmodifiedTemplateSample && validUnicode) {
                onChange(replaceTextDocumentMergingSpans(object, draftText));
                setDraftError('');
                return;
              }
              setDraftError(reason instanceof Error ? reason.message : String(reason));
            }
          }}
        />
        {draftError !== '' && (
          <div className="text-draft-alert-row">
            <p role="alert">{draftError}</p>
            <button
              type="button"
              className="text-inline-action"
              onClick={() => {
                onChange(replaceTextDocumentMergingSpans(object, draftText));
                setDraftError('');
              }}
            >
              Apply &amp; merge spans
            </button>
          </div>
        )}
        <div className="text-highlight-actions">
          <button
            type="button"
            className="text-inline-action"
            onClick={() =>
              updateRuns((run) => ({
                ...run,
                style: { ...(run.style ?? {}), highlightColor: '#f6c453' },
              }))
            }
          >
            Highlight runs
          </button>
          <button
            type="button"
            className="text-inline-action"
            onClick={() => {
              updateDocument(clearTextDocumentHighlights(document));
              setDraftError('');
            }}
          >
            Clear highlights
          </button>
        </div>
      </section>
      <section className="text-editor-section" aria-label="Selected text span">
        <h4>Span overrides</h4>
        {selectedRun === undefined ? (
          <p>No text spans to style.</p>
        ) : (
          <>
            <label className="text-editor-row">
              <span>Text span</span>
              <select
                aria-label="Text span"
                value={selectedRun.key}
                onChange={(event) => setSelectedRunKey(event.currentTarget.value)}
              >
                {textRuns.map(({ key, blockIndex, runIndex, run }) => {
                  const sample = run.text.replace(/\s+/g, ' ').trim();
                  return (
                    <option key={key} value={key}>
                      {`Block ${blockIndex + 1}, span ${runIndex + 1}: ${sample || '(empty)'}`}
                    </option>
                  );
                })}
              </select>
            </label>
            <span className="text-span-preview" dir={selectedRun.direction}>
              {selectedRun.run.text}
            </span>
            <label className="text-editor-row">
              <span>Span font</span>
              <select
                aria-label="Selected span font"
                value={selectedRun.run.style?.fontFamily ?? ''}
                onChange={(event) =>
                  event.currentTarget.value === ''
                    ? clearSelectedRunStyle('fontFamily')
                    : updateSelectedRunStyle({ fontFamily: event.currentTarget.value })
                }
              >
                <option value="">Use title font</option>
                {CONTENT_FONT_CATALOG.map((font) => (
                  <option key={font.family} value={font.family}>
                    {font.label} · {font.scripts}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-color-row">
              <span>Span accent</span>
              <ColorSwatchPicker
                label="Selected span accent"
                value={selectedRunColor}
                onChange={(hex) => updateSelectedRunStyle({ highlightColor: hex })}
              />
            </label>
            <div className="text-highlight-actions">
              <button
                type="button"
                className="text-inline-action"
                aria-label="Toggle selected span accent"
                aria-pressed={selectedRun.run.style?.highlightColor !== undefined}
                onClick={() =>
                  selectedRun.run.style?.highlightColor === undefined
                    ? updateSelectedRunStyle({ highlightColor: '#f6c453' })
                    : clearSelectedRunStyle('highlightColor')
                }
              >
                {selectedRun.run.style?.highlightColor === undefined
                  ? 'Emphasize selected span'
                  : 'Clear selected span accent'}
              </button>
              <button
                type="button"
                className="text-inline-action"
                aria-label="Toggle selected span italic"
                aria-pressed={Boolean(selectedRun.run.style?.italic)}
                onClick={() =>
                  selectedRun.run.style?.italic
                    ? clearSelectedRunStyle('italic')
                    : updateSelectedRunStyle({ italic: true })
                }
              >
                {selectedRun.run.style?.italic ? 'Span italic: On' : 'Italic span'}
              </button>
            </div>
            <div
              className="text-highlight-actions"
              role="group"
              aria-label="Selected span gradient"
            >
              {SPAN_GRADIENT_PRESETS.map((preset) => {
                const isActive =
                  selectedRun.run.style?.fill?.kind === 'linear-gradient' &&
                  selectedRun.run.style.fill.stops[0]?.color === preset.stops[0].color;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="text-inline-action"
                    aria-label={`Apply ${preset.label} gradient to selected span`}
                    aria-pressed={isActive}
                    onClick={() =>
                      updateSelectedRunStyle({
                        highlightColor: preset.stops[0].color,
                        fill: {
                          kind: 'linear-gradient',
                          angleDeg: 90,
                          stops: preset.stops.map((stop) => ({ ...stop })),
                        },
                      })
                    }
                  >
                    {preset.label}
                  </button>
                );
              })}
              {selectedRun.run.style?.fill?.kind === 'linear-gradient' && (
                <button
                  type="button"
                  className="text-inline-action"
                  aria-label="Clear selected span gradient"
                  onClick={() => clearSelectedRunStyle('fill')}
                >
                  Clear gradient
                </button>
              )}
            </div>
          </>
        )}
      </section>
      <section className="text-editor-section">
        <h4>Typography</h4>
        <label className="text-editor-row">
          <span>Font</span>
          <select
            value={canonicalizeContentFontFamily(style.fontFamily)}
            onChange={(event) => update({ fontFamily: event.currentTarget.value })}
          >
            {projectFonts.map((font) => (
              <option key={font.family} value={font.family}>
                {font.label} · Project
              </option>
            ))}
            {CONTENT_FONT_CATALOG.map((font) => (
              <option key={font.family} value={font.family}>
                {font.label} · {font.scripts}
              </option>
            ))}
          </select>
        </label>
        {onImportProjectFont !== undefined && (
          <label>
            Import project font
            <input
              type="file"
              aria-label="Import project font"
              accept=".ttf,.otf,.woff,.woff2"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file !== undefined) void onImportProjectFont(file);
              }}
            />
          </label>
        )}
        <TextRangeRow
          targetKey={`${object.id}:fontSizePx`}
          label="Size"
          value={style.fontSizePx}
          formatValue={(v) => `${Math.round(v)}px`}
          min={24}
          max={220}
          onPreview={(fontSizePx) => previewStyle({ fontSizePx })}
          onPreviewEnd={clearPreview}
          onCommit={(fontSizePx) => update({ fontSizePx })}
        />
        <TextRangeRow
          targetKey={`${object.id}:fontWeight`}
          label="Weight"
          value={style.fontWeight}
          formatValue={(v) => String(v)}
          min={300}
          max={900}
          step={50}
          onPreview={(fontWeight) => previewStyle({ fontWeight })}
          onPreviewEnd={clearPreview}
          onCommit={(fontWeight) => update({ fontWeight })}
        />
        <label className="text-editor-row">
          <span>Align</span>
          <select
            value={style.align}
            onChange={(event) =>
              update({ align: event.currentTarget.value as TextStyleV1['align'] })
            }
          >
            <option value="start">Start</option>
            <option value="center">Center</option>
            <option value="end">End</option>
          </select>
        </label>
        <label className="text-editor-row">
          <span>Direction</span>
          <select
            value={style.direction}
            onChange={(event) =>
              update({ direction: event.currentTarget.value as TextStyleV1['direction'] })
            }
          >
            <option value="auto">Auto</option>
            <option value="ltr">Left to right</option>
            <option value="rtl">Right to left</option>
          </select>
        </label>
      </section>
      <section className="text-editor-section">
        <h4>Fill</h4>
        <div className="text-fill-mode" role="group" aria-label="Text fill type">
          <button
            type="button"
            className="text-inline-action"
            aria-pressed={fill.kind === 'solid'}
            onClick={() => update({ fill: { kind: 'solid', color: solidColor } })}
          >
            Solid
          </button>
          <button
            type="button"
            className="text-inline-action"
            aria-pressed={fill.kind === 'linear-gradient'}
            onClick={() =>
              update({
                fill: {
                  kind: 'linear-gradient',
                  angleDeg: 20,
                  stops: [
                    { offset: 0, color: solidColor },
                    { offset: 1, color: secondGradientColor },
                  ],
                },
              })
            }
          >
            Gradient
          </button>
        </div>
        <label className="text-color-row">
          <span>Start</span>
          <ColorSwatchPicker
            label="Start"
            value={solidColor}
            onChange={(hex) =>
              update({
                fill:
                  fill.kind === 'solid'
                    ? { kind: 'solid', color: hex }
                    : {
                        ...fill,
                        stops: [{ ...fill.stops[0]!, color: hex }, ...fill.stops.slice(1)],
                      },
              })
            }
          />
        </label>
        {fill.kind === 'linear-gradient' && (
          <label className="text-color-row">
            <span>End</span>
            <ColorSwatchPicker
              label="End"
              value={secondGradientColor}
              onChange={(hex) =>
                update({
                  fill: {
                    ...fill,
                    stops: fill.stops.map((stop, index) =>
                      index === fill.stops.length - 1 ? { ...stop, color: hex } : stop,
                    ),
                  },
                })
              }
            />
          </label>
        )}
      </section>
      <section className="text-editor-section">
        <h4>Effects</h4>
        <label className="text-color-row">
          <span>Stroke</span>
          <ColorSwatchPicker
            label="Stroke"
            value={style.stroke?.color ?? '#f6c453'}
            onChange={(hex) =>
              update({
                stroke: {
                  color: hex,
                  widthPx: style.stroke?.widthPx ?? 2,
                  opacity: 1,
                },
              })
            }
          />
        </label>
        <TextRangeRow
          targetKey={`${object.id}:strokeWidthPx`}
          label="Stroke width"
          value={style.stroke?.widthPx ?? 0}
          formatValue={(v) => `${v}px`}
          min={0}
          max={12}
          step={1}
          onPreview={(widthPx) =>
            previewStyle({
              stroke: {
                color: style.stroke?.color ?? '#f6c453',
                widthPx,
                opacity: 1,
              },
            })
          }
          onPreviewEnd={clearPreview}
          onCommit={(widthPx) =>
            update({
              stroke: {
                color: style.stroke?.color ?? '#f6c453',
                widthPx,
                opacity: 1,
              },
            })
          }
        />
        <label className="text-color-row">
          <span>Shadow</span>
          <ColorSwatchPicker
            label="Shadow"
            value={style.shadow?.color ?? '#000000'}
            onChange={(hex) =>
              update({
                shadow: {
                  color: hex,
                  offsetX: style.shadow?.offsetX ?? 4,
                  offsetY: style.shadow?.offsetY ?? 4,
                  blurPx: style.shadow?.blurPx ?? 8,
                  opacity: style.shadow?.opacity ?? 0.55,
                },
              })
            }
          />
        </label>
        <TextRangeRow
          targetKey={`${object.id}:shadowBlurPx`}
          label="Shadow blur"
          value={style.shadow?.blurPx ?? 0}
          formatValue={(v) => `${v}px`}
          min={0}
          max={32}
          onPreview={(blurPx) =>
            previewStyle({
              shadow: {
                color: style.shadow?.color ?? '#000000',
                offsetX: style.shadow?.offsetX ?? 4,
                offsetY: style.shadow?.offsetY ?? 4,
                blurPx,
                opacity: style.shadow?.opacity ?? 0.55,
              },
            })
          }
          onPreviewEnd={clearPreview}
          onCommit={(blurPx) =>
            update({
              shadow: {
                color: style.shadow?.color ?? '#000000',
                offsetX: style.shadow?.offsetX ?? 4,
                offsetY: style.shadow?.offsetY ?? 4,
                blurPx,
                opacity: style.shadow?.opacity ?? 0.55,
              },
            })
          }
        />
        <label className="text-color-row">
          <span>Glow</span>
          <ColorSwatchPicker
            label="Glow"
            value={style.glow?.color ?? '#53d9ff'}
            onChange={(hex) =>
              update({
                glow: {
                  color: hex,
                  radiusPx: style.glow?.radiusPx ?? 18,
                  strength: style.glow?.strength ?? 0.8,
                },
              })
            }
          />
        </label>
        <TextRangeRow
          targetKey={`${object.id}:opacity`}
          label="Opacity"
          value={style.opacity}
          formatValue={(v) => v.toFixed(2)}
          min={0}
          max={1}
          step={0.01}
          onPreview={(opacity) => previewStyle({ opacity })}
          onPreviewEnd={clearPreview}
          onCommit={(opacity) => update({ opacity })}
        />
        <label className="text-editor-row">
          <span>Blend</span>
          <select
            value={style.blendMode}
            onChange={(event) =>
              update({ blendMode: event.currentTarget.value as TextStyleV1['blendMode'] })
            }
          >
            <option value="normal">Normal</option>
            <option value="multiply">Multiply</option>
            <option value="screen">Screen</option>
            <option value="overlay">Overlay</option>
            <option value="soft-light">Soft light</option>
            <option value="hard-light">Hard light</option>
            <option value="difference">Difference</option>
          </select>
        </label>
      </section>
    </section>
  );
}

function resolveTextObjectId(
  project: JoyProjectV1,
  selectedIds: readonly string[],
): string | undefined {
  const bound = resolveObjectIdForSelection(project, selectedIds);
  if (bound !== undefined && project.visualObjects[bound]?.kind === 'text') return bound;
  return selectedIds.find((id) => project.visualObjects[id]?.kind === 'text');
}
