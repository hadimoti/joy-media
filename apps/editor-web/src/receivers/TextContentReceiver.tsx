import { useEffect, useRef, useState, type CompositionEvent } from 'react';
import { AccessibleSelect, type AccessibleSelectOption } from '../components/AccessibleSelect.js';
import { SectionAccordion } from '../components/SectionAccordion.js';
import './receivers.css';

export type TextBidiDirection = 'auto' | 'rtl' | 'ltr';

export interface SelectedTextObject {
  readonly objectId: string;
  readonly text: string;
  readonly direction: TextBidiDirection;
  readonly locked?: boolean;
}

export interface TextContentDraftHandoff {
  readonly objectId: string;
  readonly text: string;
  readonly direction: TextBidiDirection;
}

export interface TextContentReceiverProps {
  readonly target: SelectedTextObject | undefined;
  /** Optional transient draft carried across a route handoff without losing unsaved typing. */
  readonly initialDraft?: TextContentDraftHandoff;
  /** Text creation stays explicitly separate in Create -> Text (`create.text`). */
  readonly onOpenCreateTextPresets?: () => void;
  readonly onDraftChange?: (draft: TextContentDraftHandoff) => void;
  readonly onCommitText: (
    objectId: string,
    patch: { readonly text: string; readonly direction: TextBidiDirection },
  ) => void;
}

const DIRECTION_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'auto', label: 'Auto (Bidi)' },
  { value: 'rtl', label: 'RTL (Persian / Arabic)' },
  { value: 'ltr', label: 'LTR (English)' },
];

/**
 * Contextual Inspector Text content receiver (4D-01):
 * - Edits the selected text object with Persian/Arabic/English direction and IME composition safety.
 * - Preserves selection, transient draft across route handoff, and undoable commits.
 * - Keeps new Text creation separate in Create -> Text (`create.text`).
 */
export function TextContentReceiver({
  target,
  initialDraft,
  onOpenCreateTextPresets,
  onDraftChange,
  onCommitText,
}: TextContentReceiverProps) {
  const [open, setOpen] = useState(true);
  const matchingInitial =
    target !== undefined && initialDraft?.objectId === target.objectId ? initialDraft : undefined;
  const [draftText, setDraftText] = useState(matchingInitial?.text ?? target?.text ?? '');
  const [direction, setDirection] = useState<TextBidiDirection>(
    matchingInitial?.direction ?? target?.direction ?? 'auto',
  );
  const composingRef = useRef(false);
  const lastObjectIdRef = useRef<string | undefined>(target?.objectId);
  const lastTargetContentRef = useRef<
    { readonly text: string; readonly direction: TextBidiDirection } | undefined
  >(target === undefined ? undefined : { text: target.text, direction: target.direction });

  useEffect(() => {
    if (target === undefined) {
      lastObjectIdRef.current = undefined;
      lastTargetContentRef.current = undefined;
      return;
    }
    const switchedTarget = lastObjectIdRef.current !== target.objectId;
    const targetChangedExternally =
      lastTargetContentRef.current?.text !== target.text ||
      lastTargetContentRef.current?.direction !== target.direction;
    lastObjectIdRef.current = target.objectId;
    lastTargetContentRef.current = { text: target.text, direction: target.direction };
    if (switchedTarget) {
      const handoff = initialDraft?.objectId === target.objectId ? initialDraft : undefined;
      setDraftText(handoff?.text ?? target.text);
      setDirection(handoff?.direction ?? target.direction);
    } else if (targetChangedExternally && !composingRef.current) {
      setDraftText(target.text);
      setDirection(target.direction);
    }
  }, [initialDraft, target]);

  if (target === undefined) {
    return (
      <div className="joy-receiver-stack" data-receiver="inspector.text-content">
        <p className="joy-receiver-hint">Select a text clip to edit its copy.</p>
        {onOpenCreateTextPresets !== undefined && (
          <button
            type="button"
            className="joy-receiver-btn"
            data-route-target="create.text"
            onClick={onOpenCreateTextPresets}
          >
            Browse Text Presets in Create
          </button>
        )}
      </div>
    );
  }

  const commit = (nextText: string, nextDirection: TextBidiDirection) => {
    if (target.locked) return;
    if (nextText === target.text && nextDirection === target.direction) return;
    onCommitText(target.objectId, { text: nextText, direction: nextDirection });
  };

  const handleCompositionStart = (_event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = true;
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    const finalized = event.currentTarget.value;
    setDraftText(finalized);
    onDraftChange?.({ objectId: target.objectId, text: finalized, direction });
    commit(finalized, direction);
  };

  return (
    <div
      className="joy-receiver-stack"
      data-receiver="inspector.text-content"
      data-target-object-id={target.objectId}
      data-creation-route="create.text"
    >
      <SectionAccordion
        title="Text Content"
        open={open}
        onOpenChange={setOpen}
        anchorId="inspector.text.content"
      >
        <div className="joy-receiver-field">
          <label className="joy-receiver-label" htmlFor="receiver-text-content-input">
            Copy
          </label>
          <textarea
            id="receiver-text-content-input"
            className="joy-receiver-textarea"
            dir={direction}
            disabled={target.locked === true}
            value={draftText}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onChange={(event) => {
              const next = event.target.value;
              setDraftText(next);
              onDraftChange?.({ objectId: target.objectId, text: next, direction });
              if (!composingRef.current) {
                commit(next, direction);
              }
            }}
            onBlur={() => {
              if (!composingRef.current) {
                commit(draftText, direction);
              }
            }}
          />
        </div>
        <div className="joy-receiver-field">
          <span className="joy-receiver-label">Direction</span>
          <AccessibleSelect
            id="receiver-text-direction"
            ariaLabel="Text direction"
            disabled={target.locked === true}
            value={direction}
            options={DIRECTION_OPTIONS}
            onChange={(next) => {
              const resolved: TextBidiDirection =
                next === 'rtl' || next === 'ltr' ? next : 'auto';
              setDirection(resolved);
              onDraftChange?.({ objectId: target.objectId, text: draftText, direction: resolved });
              commit(draftText, resolved);
            }}
          />
        </div>
        {onOpenCreateTextPresets !== undefined && (
          <button
            type="button"
            className="joy-receiver-btn"
            data-route-target="create.text"
            onClick={onOpenCreateTextPresets}
          >
            New Text Preset (Create)
          </button>
        )}
      </SectionAccordion>
    </div>
  );
}
