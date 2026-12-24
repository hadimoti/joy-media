import {
  useEffect,
  useRef,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import { providerLabel } from '../../provider-labels.js';
import {
  isImeComposingKeyEvent,
  type ComposerTextDirection,
  type JoyComposerDraftStore,
} from './composer-draft-store.js';
import { ProviderLogo } from './ProviderLogo.js';
import './JoyComposer.css';

const COMPOSER_EFFORT_LABELS: Readonly<Record<AgentReasoningEffort, string>> = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
};

function composerProviderLabel(providerId: string | null | undefined): string {
  if (providerId === null || providerId === undefined || providerId.trim().length === 0) {
    return 'Not selected';
  }
  const normalized = providerId.trim().toLowerCase();
  if (normalized === 'openai-compatible' || normalized === 'custom') {
    return 'Custom / Local';
  }
  return providerLabel(normalized);
}

/** Binding height contract for the shared JoyComposer (`6C-01`). */
export const JOY_COMPOSER_MIN_HEIGHT_PX = 36 as const;
export const JOY_COMPOSER_MAX_HEIGHT_PX = 156 as const;

export function computeComposerHeightPx(scrollHeight: number, isEmpty: boolean): number {
  if (isEmpty || !Number.isFinite(scrollHeight) || scrollHeight <= JOY_COMPOSER_MIN_HEIGHT_PX) {
    return JOY_COMPOSER_MIN_HEIGHT_PX;
  }
  return Math.min(
    JOY_COMPOSER_MAX_HEIGHT_PX,
    Math.max(JOY_COMPOSER_MIN_HEIGHT_PX, Math.ceil(scrollHeight)),
  );
}

export interface JoyComposerProps {
  /** Controlled draft value owned by the docked panel or future floating contextual host. */
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly onSubmit: (prompt: string) => void;
  readonly onStop?: (() => void) | undefined;
  readonly onSecondaryAction?: (() => void) | undefined;
  readonly isRunning?: boolean | undefined;
  readonly showStopAction?: boolean | undefined;
  readonly 'data-agent-action'?: 'stop' | 'submit' | undefined;
  readonly showSecondaryStopIcon?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly sendDisabled?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly textareaAriaLabel?: string | undefined;
  readonly sendAriaLabel?: string | undefined;
  readonly sendTitle?: string | undefined;
  readonly stopAriaLabel?: string | undefined;
  readonly stopTitle?: string | undefined;
  readonly attachAriaLabel?: string | undefined;
  readonly attachTitle?: string | undefined;
  readonly attachDisabled?: boolean | undefined;
  readonly inputRowClassName?: string | undefined;
  readonly submitButtonClassName?: string | undefined;
  readonly submitButtonTestId?: string | undefined;
  readonly variant?: 'docked' | 'floating' | undefined;
  /** Explicit authored direction or `'auto'` for mixed Persian/English bidi text (`6C-02`). */
  readonly textDirection?: ComposerTextDirection | undefined;
  /** Optional shared draft store + scope key for reparent/remount caret preservation (`6C-02`). */
  readonly draftStore?: JoyComposerDraftStore | undefined;
  readonly draftScopeKey?: string | undefined;
  /** Active provider/model/effort identity rendered in the bottom-left picker trigger. */
  readonly providerId?: string | null | undefined;
  readonly harnessLabel?: string | null | undefined;
  readonly modelLabel?: string | null | undefined;
  readonly reasoningEffort?: AgentReasoningEffort | undefined;
  readonly providerIcon?: ReactNode | undefined;
  readonly modelPickerOpen?: boolean | undefined;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly onOpenAttach?: (() => void) | undefined;
  readonly attachmentsSlot?: ReactNode | undefined;
  readonly popoverSlot?: ReactNode | undefined;
  readonly footerAccessorySlot?: ReactNode | undefined;
  readonly textareaRef?: React.RefObject<HTMLTextAreaElement | null> | undefined;
  readonly textareaRole?: string | undefined;
  readonly textareaAriaAutocomplete?: 'none' | 'inline' | 'list' | 'both' | undefined;
  readonly textareaAriaHaspopup?:
    boolean | 'dialog' | 'menu' | 'listbox' | 'tree' | 'grid' | undefined;
  readonly textareaAriaExpanded?: boolean | undefined;
  readonly textareaAriaControls?: string | undefined;
  readonly textareaAriaActivedescendant?: string | undefined;
  readonly onBeforeKeyDown?:
    ((event: KeyboardEvent<HTMLTextAreaElement>) => boolean | void) | undefined;
  readonly onTextareaChangeMeta?: ((nextValue: string, cursor: number) => void) | undefined;
  readonly onTextareaClick?: ((event: MouseEvent<HTMLTextAreaElement>) => void) | undefined;
  readonly onTextareaSelect?: ((event: SyntheticEvent<HTMLTextAreaElement>) => void) | undefined;
  readonly onTextareaFocus?: ((event: FocusEvent<HTMLTextAreaElement>) => void) | undefined;
  readonly onTextareaBlur?: ((event: FocusEvent<HTMLTextAreaElement>) => void) | undefined;
  readonly onTextareaContextMenu?: ((event: MouseEvent<HTMLTextAreaElement>) => void) | undefined;
}

export function JoyComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  onSecondaryAction,
  isRunning = false,
  showStopAction,
  'data-agent-action': dataAgentAction,
  showSecondaryStopIcon = false,
  disabled = false,
  readOnly = false,
  sendDisabled,
  placeholder = 'Ask Joy Code…',
  textareaAriaLabel = 'Prompt Joy Code',
  sendAriaLabel = 'Send prompt',
  sendTitle = 'Send prompt',
  stopAriaLabel = 'Stop response',
  stopTitle = 'Stop response',
  attachAriaLabel = 'Attach files',
  attachTitle,
  attachDisabled,
  inputRowClassName,
  submitButtonClassName,
  submitButtonTestId,
  variant = 'docked',
  textDirection = 'auto',
  draftStore,
  draftScopeKey,
  providerId,
  harnessLabel,
  modelLabel,
  reasoningEffort,
  providerIcon,
  modelPickerOpen = false,
  onOpenModelPicker,
  onOpenAttach,
  attachmentsSlot,
  popoverSlot,
  footerAccessorySlot,
  textareaRef: externalRef,
  textareaRole,
  textareaAriaAutocomplete,
  textareaAriaHaspopup,
  textareaAriaExpanded,
  textareaAriaControls,
  textareaAriaActivedescendant,
  onBeforeKeyDown,
  onTextareaChangeMeta,
  onTextareaClick,
  onTextareaSelect,
  onTextareaFocus,
  onTextareaBlur,
  onTextareaContextMenu,
}: JoyComposerProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = externalRef ?? internalRef;
  const composingRef = useRef(false);

  // Restore saved caret position on mount or scope switch (reparent / remount preservation — 6C-02).
  useEffect(() => {
    const el = inputRef.current;
    if (el === null || draftStore === undefined || draftScopeKey === undefined) return;
    const saved = draftStore.getDraft(draftScopeKey);
    try {
      el.setSelectionRange(saved.selection.start, saved.selection.end, saved.selection.direction);
    } catch {
      // Ignore if element is not selectable in current DOM state.
    }
  }, [draftStore, draftScopeKey, inputRef]);

  useEffect(() => {
    const el = inputRef.current;
    if (el === null) return;
    if (value.length === 0) {
      el.style.height = `${JOY_COMPOSER_MIN_HEIGHT_PX}px`;
      el.style.overflowY = 'hidden';
      return;
    }
    el.style.height = `${JOY_COMPOSER_MIN_HEIGHT_PX}px`;
    const nextHeight = computeComposerHeightPx(el.scrollHeight, false);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > JOY_COMPOSER_MAX_HEIGHT_PX ? 'auto' : 'hidden';
  }, [value, inputRef]);

  const effectiveShowStop =
    dataAgentAction !== undefined ? dataAgentAction === 'stop' : (showStopAction ?? isRunning);
  const canSend =
    sendDisabled !== undefined ? !sendDisabled : !disabled && !isRunning && value.trim().length > 0;

  const submitCurrent = (): void => {
    const trimmed = value.trim();
    if (!canSend || (variant !== 'floating' && trimmed.length === 0)) return;
    onSubmit(trimmed);
    const el = inputRef.current;
    if (el !== null) {
      el.style.height = `${JOY_COMPOSER_MIN_HEIGHT_PX}px`;
      el.style.overflowY = 'hidden';
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Never submit or swallow keys during IME composition (6C-02).
    if (isImeComposingKeyEvent(event, composingRef.current)) return;
    // Space inside textarea stays strictly local to text entry and never triggers transport (6C-02).
    if (event.key === ' ') {
      event.stopPropagation();
      return;
    }
    if (onBeforeKeyDown?.(event) === true || event.defaultPrevented) {
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (isRunning) return;
      submitCurrent();
    }
  };

  const syncSelection = (el: HTMLTextAreaElement): void => {
    if (draftStore === undefined || draftScopeKey === undefined) return;
    draftStore.setSelection(draftScopeKey, {
      start: el.selectionStart ?? el.value.length,
      end: el.selectionEnd ?? el.value.length,
      direction:
        el.selectionDirection === 'forward' ||
        el.selectionDirection === 'backward' ||
        el.selectionDirection === 'none'
          ? el.selectionDirection
          : 'none',
    });
  };

  const providerName = composerProviderLabel(providerId);
  const selectorProviderLabel =
    harnessLabel !== undefined && harnessLabel !== null && harnessLabel.trim().length > 0
      ? harnessLabel.trim()
      : providerName;
  const displayModel =
    modelLabel !== undefined && modelLabel !== null && modelLabel.trim().length > 0
      ? modelLabel.trim()
      : 'Select model';
  const effortLabel =
    reasoningEffort !== undefined ? COMPOSER_EFFORT_LABELS[reasoningEffort] : undefined;
  const modelSelectorAriaLabel =
    effortLabel !== undefined
      ? `Model selector: ${selectorProviderLabel} ${displayModel} ${effortLabel}`
      : `Model selector: ${selectorProviderLabel} ${displayModel}`;

  return (
    <div
      className="joy-composer-shell"
      data-composer-variant={variant}
      data-testid="joy-composer-shell"
    >
      {popoverSlot}
      {attachmentsSlot}
      <div
        className={
          inputRowClassName === undefined
            ? 'joy-composer-input-row'
            : `joy-composer-input-row ${inputRowClassName}`
        }
      >
        <textarea
          ref={inputRef}
          className="joy-composer-textarea"
          dir={textDirection}
          rows={1}
          spellCheck={false}
          aria-label={textareaAriaLabel}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          readOnly={readOnly}
          role={textareaRole}
          aria-autocomplete={textareaAriaAutocomplete}
          aria-haspopup={textareaAriaHaspopup}
          aria-expanded={textareaAriaExpanded}
          aria-controls={textareaAriaControls}
          aria-activedescendant={textareaAriaActivedescendant}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onChange={(event) => {
            const nextVal = event.target.value;
            const nextCursor = event.target.selectionStart ?? nextVal.length;
            if (draftStore !== undefined && draftScopeKey !== undefined) {
              draftStore.setText(draftScopeKey, nextVal, {
                start: nextCursor,
                end: event.target.selectionEnd ?? nextVal.length,
              });
            }
            onTextareaChangeMeta?.(nextVal, nextCursor);
            onChange(nextVal);
          }}
          onClick={onTextareaClick}
          onSelect={(event) => {
            syncSelection(event.currentTarget);
            onTextareaSelect?.(event);
          }}
          onFocus={onTextareaFocus}
          onBlur={onTextareaBlur}
          onContextMenu={onTextareaContextMenu}
          onKeyUp={(event) => syncSelection(event.currentTarget)}
          onKeyDown={handleKeyDown}
          style={{ height: `${JOY_COMPOSER_MIN_HEIGHT_PX}px`, overflowY: 'hidden' }}
        />
        {effectiveShowStop ? (
          <button
            type="button"
            className={
              submitButtonClassName === undefined
                ? 'joy-composer-submit-btn'
                : `joy-composer-submit-btn ${submitButtonClassName}`
            }
            data-composer-action="stop"
            data-agent-action="stop"
            aria-label={stopAriaLabel}
            title={stopTitle}
            onClick={() => onStop?.()}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <rect x="2" y="2" width="8" height="8" rx="1.5" fill="currentColor" />
            </svg>
          </button>
        ) : (
          <button
            type="button"
            className={
              submitButtonClassName === undefined
                ? 'joy-composer-submit-btn'
                : `joy-composer-submit-btn ${submitButtonClassName}`
            }
            data-composer-action="send"
            data-agent-action="submit"
            data-testid={submitButtonTestId}
            aria-label={sendAriaLabel}
            title={sendTitle}
            disabled={!canSend}
            onClick={() => {
              if (onSecondaryAction !== undefined) onSecondaryAction();
              else submitCurrent();
            }}
          >
            {showSecondaryStopIcon ? (
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <rect x="2" y="2" width="8" height="8" rx="1.5" fill="currentColor" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M12.5 3.5V9.5H4M4 9.5L7 6.5M4 9.5L7 12.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        )}
      </div>

      <div className="joy-composer-footer" data-testid="joy-composer-footer">
        <div className="joy-composer-footer-left">
          <button
            type="button"
            className="joy-composer-model-trigger"
            aria-label={modelSelectorAriaLabel}
            aria-controls={modelPickerOpen ? 'joy-model-quick-picker' : undefined}
            data-composer-provider-id={providerId ?? ''}
            data-composer-harness={harnessLabel ?? ''}
            data-composer-effort={reasoningEffort ?? ''}
            onClick={() => onOpenModelPicker?.()}
            onKeyDown={(event) => {
              if (event.key === 'ArrowUp' && !modelPickerOpen) {
                event.preventDefault();
                onOpenModelPicker?.();
              }
            }}
          >
            {providerIcon ?? (
              <ProviderLogo providerId={providerId} modelId={modelLabel} size={15} />
            )}
            {harnessLabel !== undefined &&
              harnessLabel !== null &&
              harnessLabel.trim().length > 0 && (
                <span className="joy-composer-harness-tag">{harnessLabel.trim()}</span>
              )}
            <span>{displayModel}</span>
            {reasoningEffort !== undefined && (
              <span className="joy-composer-effort-tag">
                {COMPOSER_EFFORT_LABELS[reasoningEffort]}
              </span>
            )}
            <svg
              className="joy-composer-model-chevron"
              viewBox="0 0 12 12"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M3 4.5L6 7.5L9 4.5"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          {footerAccessorySlot}
        </div>

        <button
          type="button"
          className="joy-composer-attach-btn"
          aria-label={attachAriaLabel}
          title={attachTitle ?? attachAriaLabel}
          disabled={attachDisabled ?? disabled}
          onClick={() => onOpenAttach?.()}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 3V13M3 8H13"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}
