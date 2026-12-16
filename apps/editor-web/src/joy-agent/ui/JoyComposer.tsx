import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import { humanEffortLabel, humanProviderDisplayLabel } from '../../settings-labels.js';
import './JoyComposer.css';

/** Binding height contract for the shared JoyComposer (`6C-01`). */
export const JOY_COMPOSER_MIN_HEIGHT_PX = 36 as const;
export const JOY_COMPOSER_MAX_HEIGHT_PX = 156 as const;

export function computeComposerHeightPx(scrollHeight: number, isEmpty: boolean): number {
  if (isEmpty || !Number.isFinite(scrollHeight) || scrollHeight <= JOY_COMPOSER_MIN_HEIGHT_PX) {
    return JOY_COMPOSER_MIN_HEIGHT_PX;
  }
  return Math.min(JOY_COMPOSER_MAX_HEIGHT_PX, Math.max(JOY_COMPOSER_MIN_HEIGHT_PX, Math.ceil(scrollHeight)));
}

export interface JoyComposerProps {
  /** Controlled draft value owned by the docked panel or future floating contextual host. */
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly onSubmit: (prompt: string) => void;
  readonly onStop?: (() => void) | undefined;
  readonly isRunning?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly variant?: 'docked' | 'floating' | undefined;
  /** Active provider/model/effort identity rendered in the bottom-left picker trigger. */
  readonly providerId?: string | null | undefined;
  readonly modelLabel?: string | null | undefined;
  readonly reasoningEffort?: AgentReasoningEffort | undefined;
  readonly providerIcon?: ReactNode | undefined;
  readonly modelPickerOpen?: boolean | undefined;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly onOpenAttach?: (() => void) | undefined;
  readonly attachmentsSlot?: ReactNode | undefined;
  readonly textareaRef?: React.RefObject<HTMLTextAreaElement | null> | undefined;
}

export function JoyComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  isRunning = false,
  disabled = false,
  placeholder = 'Ask Joy Code…',
  variant = 'docked',
  providerId,
  modelLabel,
  reasoningEffort,
  providerIcon,
  modelPickerOpen = false,
  onOpenModelPicker,
  onOpenAttach,
  attachmentsSlot,
  textareaRef: externalRef,
}: JoyComposerProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = externalRef ?? internalRef;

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

  const canSend = !disabled && !isRunning && value.trim().length > 0;

  const submitCurrent = (): void => {
    const trimmed = value.trim();
    if (!canSend || trimmed.length === 0) return;
    onSubmit(trimmed);
    const el = inputRef.current;
    if (el !== null) {
      el.style.height = `${JOY_COMPOSER_MIN_HEIGHT_PX}px`;
      el.style.overflowY = 'hidden';
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (isRunning) return;
      submitCurrent();
    }
  };

  const providerName = humanProviderDisplayLabel(providerId);
  const displayModel =
    modelLabel !== undefined && modelLabel !== null && modelLabel.trim().length > 0
      ? modelLabel.trim()
      : 'Select model';

  return (
    <div
      className="joy-composer-shell"
      data-composer-variant={variant}
      data-testid="joy-composer-shell"
    >
      {attachmentsSlot}
      <div className="joy-composer-input-row">
        <textarea
          ref={inputRef}
          className="joy-composer-textarea"
          dir="auto"
          rows={1}
          aria-label="Prompt Joy Code"
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          style={{ height: `${JOY_COMPOSER_MIN_HEIGHT_PX}px`, overflowY: 'hidden' }}
        />
        {isRunning ? (
          <button
            type="button"
            className="joy-composer-submit-btn"
            data-composer-action="stop"
            aria-label="Stop response"
            title="Stop response"
            onClick={() => onStop?.()}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <rect x="2" y="2" width="8" height="8" rx="1.5" fill="currentColor" />
            </svg>
          </button>
        ) : (
          <button
            type="button"
            className="joy-composer-submit-btn"
            data-composer-action="send"
            aria-label="Send prompt"
            title="Send prompt"
            disabled={!canSend}
            onClick={submitCurrent}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M12.5 3.5V9.5H4M4 9.5L7 6.5M4 9.5L7 12.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </div>

      <div className="joy-composer-footer" data-testid="joy-composer-footer">
        <button
          type="button"
          className="joy-composer-model-trigger"
          aria-label={`Model selector: ${providerName} ${displayModel}`}
          aria-haspopup="menu"
          aria-expanded={modelPickerOpen}
          data-composer-provider-id={providerId ?? ''}
          data-composer-effort={reasoningEffort ?? ''}
          onClick={() => onOpenModelPicker?.()}
        >
          {providerIcon}
          <span>{displayModel}</span>
          {reasoningEffort !== undefined && (
            <span className="joy-composer-effort-tag">{humanEffortLabel(reasoningEffort)}</span>
          )}
        </button>

        <button
          type="button"
          className="joy-composer-attach-btn"
          aria-label="Attach files"
          title="Attach files"
          disabled={disabled}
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
