import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  DEFAULT_TEXT_STYLE_V1,
  resolveContentFontFamily,
  textDocumentToString,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import type { MonitorOverlay } from './monitor-overlay-model.js';
import type { MonitorViewState } from './monitor-view-state.js';

export interface MonitorTextDraft {
  readonly object: VisualObjectV1;
  readonly originalText: string;
  readonly text: string;
}

export function monitorTextValue(object: VisualObjectV1): string {
  return object.textDocument === undefined
    ? (object.text ?? '')
    : textDocumentToString(object.textDocument);
}

export function monitorTextSourceMatches(draft: MonitorTextDraft, object: VisualObjectV1): boolean {
  return (
    object.id === draft.object.id &&
    object.kind === 'text' &&
    object.text === draft.object.text &&
    JSON.stringify(object.textDocument) === JSON.stringify(draft.object.textDocument)
  );
}

export interface MonitorTextDraftController {
  readonly draft: MonitorTextDraft | undefined;
  readonly begin: (object: VisualObjectV1) => boolean;
  readonly change: (text: string) => void;
  readonly save: () => void;
  readonly cancel: () => void;
  readonly focusSave: () => void;
  readonly focusCancel: () => void;
  readonly takeInitialFocus: (objectId: string) => boolean;
  readonly hasPendingDraft: () => boolean;
  readonly protectNavigation: () => boolean;
}

/** Mount once in the editor workspace, not in the remountable Monitor panel.
 * A selected overlay is only a view of the pending draft, never its owner.
 * The callback returns false when a conflict or write failure requires retaining it.
 */
export function useMonitorTextDraft(
  commit: (draft: MonitorTextDraft) => boolean,
): MonitorTextDraftController {
  const [draft, setDraft] = useState<MonitorTextDraft>();
  const pending = useRef<MonitorTextDraft | undefined>(undefined);
  const initialFocus = useRef<string | undefined>(undefined);
  const publish = useCallback((next: MonitorTextDraft | undefined) => {
    pending.current = next;
    setDraft(next);
  }, []);
  const focusSave = useCallback(() => {
    document.querySelector<HTMLButtonElement>('[data-monitor-draft-save]')?.focus();
  }, []);
  const focusCancel = useCallback(() => {
    document.querySelector<HTMLButtonElement>('[data-monitor-draft-cancel]')?.focus();
  }, []);
  const begin = useCallback(
    (object: VisualObjectV1) => {
      if (object.kind !== 'text') return false;
      const current = pending.current;
      if (current !== undefined && current.object.id !== object.id) {
        focusSave();
        return false;
      }
      if (current === undefined) {
        const text = monitorTextValue(object);
        initialFocus.current = object.id;
        publish({ object, originalText: text, text });
      } else {
        const editor = document.querySelector<HTMLTextAreaElement>('[data-monitor-text-editor]');
        if (editor !== null) editor.focus();
        else initialFocus.current = object.id;
      }
      return true;
    },
    [focusSave, publish],
  );
  const change = useCallback(
    (text: string) => {
      const current = pending.current;
      if (current !== undefined && current.text !== text) publish({ ...current, text });
    },
    [publish],
  );
  const cancel = useCallback(() => {
    initialFocus.current = undefined;
    publish(undefined);
  }, [publish]);
  const save = useCallback(() => {
    const current = pending.current;
    if (current !== undefined && commit(current)) cancel();
  }, [commit, cancel]);
  const takeInitialFocus = useCallback((objectId: string) => {
    if (initialFocus.current !== objectId) return false;
    initialFocus.current = undefined;
    return true;
  }, []);
  const hasPendingDraft = useCallback(() => pending.current !== undefined, []);
  const protectNavigation = useCallback(() => {
    if (!hasPendingDraft()) return false;
    focusSave();
    return true;
  }, [focusSave, hasPendingDraft]);
  return useMemo(
    () => ({
      draft,
      begin,
      change,
      save,
      cancel,
      focusSave,
      focusCancel,
      takeInitialFocus,
      hasPendingDraft,
      protectNavigation,
    }),
    [
      draft,
      begin,
      change,
      save,
      cancel,
      focusSave,
      focusCancel,
      takeInitialFocus,
      hasPendingDraft,
      protectNavigation,
    ],
  );
}

function draftKeys(
  event: KeyboardEvent,
  controller: MonitorTextDraftController,
  handoffTab = false,
) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    controller.cancel();
  } else if (handoffTab && event.key === 'Tab') {
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey) controller.focusCancel();
    else controller.focusSave();
  } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    event.stopPropagation();
    controller.save();
  }
}

/** Persistent root-level controls. The alternate text field is usable even
 * when the original title is offscreen, deselected, or its panel was closed.
 */
export function MonitorTextDraftControls({
  controller,
}: {
  readonly controller: MonitorTextDraftController;
}) {
  const [expanded, setExpanded] = useState(false);
  const alternate = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (expanded) alternate.current?.focus();
  }, [expanded]);
  const draft = controller.draft;
  if (draft === undefined) return null;
  return (
    <section
      className="monitor-text-draft-bar"
      data-monitor-draft-active=""
      data-monitor-draft-actions=""
      role="group"
      aria-label="Finish monitor text edit"
      onKeyDown={(event) => draftKeys(event, controller)}
    >
      <span className="monitor-text-draft-label">
        Monitor text draft — Save or Cancel. Selection changes keep your draft.
      </span>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
        {expanded ? 'Hide draft editor' : 'Edit draft'}
      </button>
      <button type="button" data-monitor-draft-save="" onClick={controller.save}>
        Save text
      </button>
      <button type="button" data-monitor-draft-cancel="" onClick={controller.cancel}>
        Cancel text
      </button>
      {expanded && (
        <textarea
          ref={alternate}
          aria-label="Monitor draft text"
          data-monitor-draft-editor=""
          dir={draft.object.textStyle?.direction ?? 'auto'}
          value={draft.text}
          onChange={(event) => controller.change(event.currentTarget.value)}
          onKeyDown={(event) => draftKeys(event, controller, true)}
          rows={2}
        />
      )}
    </section>
  );
}

/** A controlled textarea positioned over the rendered title. */
export function MonitorTextInlineEditor({
  object,
  overlay,
  view,
  controller,
  projectFontFamilies,
}: {
  readonly object: VisualObjectV1;
  readonly projectFontFamilies?: ReadonlySet<string>;
  readonly overlay: MonitorOverlay;
  readonly view: MonitorViewState;
  readonly controller: MonitorTextDraftController;
}) {
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const { takeInitialFocus } = controller;
  useLayoutEffect(() => {
    if (editorRef.current !== null && takeInitialFocus(object.id)) editorRef.current.focus();
  }, [takeInitialFocus, object.id]);

  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = overlay.localToCanvas;
  const width = Math.hypot(a, b);
  const height = Math.hypot(c, d);
  if (width <= 0 || height <= 0 || controller.draft?.object.id !== object.id) return null;
  const font = object.textStyle ?? DEFAULT_TEXT_STYLE_V1;
  const fill = font.fill.kind === 'solid' ? font.fill.color : (font.fill.stops[0]?.color ?? '#fff');
  return (
    <textarea
      ref={editorRef}
      className="monitor-inline-text-editor"
      data-monitor-text-editor=""
      aria-label="Edit text on Monitor"
      value={controller.draft.text}
      dir={font.direction}
      wrap="soft"
      spellCheck={false}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width,
        height,
        transformOrigin: 'top left',
        transform: `matrix(${(a * view.zoom) / width}, ${(b * view.zoom) / width}, ${(c * view.zoom) / height}, ${(d * view.zoom) / height}, ${e * view.zoom + view.panX}, ${f * view.zoom + view.panY})`,
        boxSizing: 'border-box',
        margin: 0,
        padding: 0,
        resize: 'none',
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
        background: 'rgba(25, 25, 25, 0.72)',
        border: '2px solid var(--joy-accent)',
        borderRadius: '2px',
        color: fill,
        fontFamily: projectFontFamilies?.has(font.fontFamily)
          ? font.fontFamily
          : resolveContentFontFamily(font.fontFamily),
        fontSize: `${font.fontSizePx}px`,
        fontWeight: font.fontWeight,
        fontStyle: font.italic ? 'italic' : 'normal',
        lineHeight: font.lineHeight,
        letterSpacing: `${font.tracking}px`,
        textAlign: font.align,
        zIndex: 20,
      }}
      onChange={(event) => controller.change(event.currentTarget.value)}
      onKeyDown={(event) => draftKeys(event, controller, true)}
    />
  );
}
