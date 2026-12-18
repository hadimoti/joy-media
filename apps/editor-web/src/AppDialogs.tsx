import { useEffect, useId, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import {
  getAppDialogQueue,
  settleAppDialog,
  subscribeAppDialogs,
  type ConfirmDialogOptions,
  type PromptDialogOptions,
} from './app-dialogs.js';
import { usePopupsClosedWhile } from './popup-manager.js';
import { EditIcon, InfoIcon, WarningIcon } from './icons.js';
import './AppDialogs.css';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select, textarea, a[href]';

export interface ModalKeyOptions {
  readonly active?: boolean;
  readonly dialogRef: RefObject<HTMLElement | null>;
  readonly primaryRef?: RefObject<HTMLElement | null>;
  /** Element that takes focus when the dialog opens. */
  readonly initialFocusRef: RefObject<HTMLElement | null>;
  readonly onConfirm?: () => void;
  readonly onCancel: () => void;
}

/**
 * Focus moves in on open and returns on close. Tab stays inside the focused modal and Escape cancels.
 * Dialogs with a confirm action also support Enter. Focused buttons keep their own activation.
 */
export function useModalKeys({
  active = true,
  dialogRef,
  primaryRef,
  initialFocusRef,
  onConfirm,
  onCancel,
}: ModalKeyOptions): void {
  const handlers = useRef({ onConfirm, onCancel });
  useEffect(() => {
    handlers.current = { onConfirm, onCancel };
  });

  useEffect(() => {
    if (!active || dialogRef.current === null) return;
    const returnFocusTo =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    initialFocusRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const dialog = dialogRef.current;
      const focusedDialog = document.activeElement?.closest('[aria-modal="true"]');
      if (dialog === null || (focusedDialog && focusedDialog !== dialog)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handlers.current.onCancel();
        return;
      }
      if (event.key === 'Enter' && handlers.current.onConfirm !== undefined) {
        const focused = document.activeElement;
        if (focused instanceof HTMLButtonElement && focused !== primaryRef?.current) return;
        event.preventDefault();
        event.stopPropagation();
        handlers.current.onConfirm();
        return;
      }
      if (event.key === 'Tab') {
        const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
        const first = items[0];
        const last = items[items.length - 1];
        if (first === undefined || last === undefined) return;
        const active = document.activeElement;
        const insideDialog = active !== null && dialog.contains(active);
        if (event.shiftKey && (!insideDialog || active === first)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (!insideDialog || active === last)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (returnFocusTo?.isConnected) returnFocusTo.focus();
    };
  }, [active, dialogRef, primaryRef, initialFocusRef]);
}

export type ConfirmDialogProps = ConfirmDialogOptions & {
  readonly onResolve: (value: boolean, remember?: boolean) => void;
};

/** Yes or no question. Enter and the confirm button resolve true; Esc and Cancel resolve false. */
export function ConfirmDialog({
  message,
  title,
  confirmLabel = 'OK',
  cancelLabel = 'Cancel',
  tone = 'default',
  rememberLabel,
  onResolve,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const [remember, setRemember] = useState(false);
  const titleId = useId();
  const messageId = useId();

  useModalKeys({
    dialogRef,
    primaryRef: confirmRef,
    initialFocusRef: confirmRef,
    onConfirm: () => onResolve(true, remember),
    onCancel: () => onResolve(false),
  });

  return (
    <div className="app-dialog-backdrop">
      <div
        ref={dialogRef}
        className="app-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={title === undefined ? undefined : titleId}
        aria-label={title === undefined ? 'Confirm' : undefined}
        aria-describedby={messageId}
      >
        {title !== undefined && (
          <div className="app-dialog-head">
            <span
              className={
                tone === 'danger' ? 'app-dialog-icon is-danger' : 'app-dialog-icon is-accent'
              }
              aria-hidden="true"
            >
              {tone === 'danger' ? <WarningIcon /> : <InfoIcon />}
            </span>
            <h2 id={titleId} className="app-dialog-title">
              {title}
            </h2>
          </div>
        )}
        <p id={messageId} className="app-dialog-message">
          {message}
        </p>
        {rememberLabel !== undefined && (
          <label className="app-dialog-remember">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.currentTarget.checked)}
            />
            <span>{rememberLabel}</span>
          </label>
        )}
        <div className="app-dialog-actions">
          <button type="button" className="app-dialog-button" onClick={() => onResolve(false)}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={
              tone === 'danger'
                ? 'app-dialog-button app-dialog-button-primary app-dialog-button-danger'
                : 'app-dialog-button app-dialog-button-primary'
            }
            onClick={() => onResolve(true, remember)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export type PromptDialogProps = PromptDialogOptions & {
  readonly onResolve: (value: string | null) => void;
};

/** One line of text. Enter resolves the typed text; Esc and Cancel resolve null. */
export function PromptDialog({
  message,
  title,
  defaultValue = '',
  confirmLabel = 'OK',
  cancelLabel = 'Cancel',
  onResolve,
}: PromptDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const [value, setValue] = useState(defaultValue);
  const titleId = useId();
  const messageId = useId();
  const inputId = useId();

  useModalKeys({
    dialogRef,
    primaryRef: confirmRef,
    initialFocusRef: inputRef,
    onConfirm: () => onResolve(value),
    onCancel: () => onResolve(null),
  });

  useEffect(() => {
    inputRef.current?.select();
  }, []);

  return (
    <div className="app-dialog-backdrop">
      <div
        ref={dialogRef}
        className="app-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title === undefined ? undefined : titleId}
        aria-label={title === undefined ? 'Enter a value' : undefined}
      >
        {title !== undefined && (
          <div className="app-dialog-head">
            <span className="app-dialog-icon is-accent" aria-hidden="true">
              <EditIcon />
            </span>
            <h2 id={titleId} className="app-dialog-title">
              {title}
            </h2>
          </div>
        )}
        <label id={messageId} htmlFor={inputId} className="app-dialog-message">
          {message}
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          className="app-dialog-input"
          value={value}
          onChange={(event) => setValue(event.currentTarget.value)}
          autoComplete="off"
        />
        <div className="app-dialog-actions">
          <button type="button" className="app-dialog-button" onClick={() => onResolve(null)}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="app-dialog-button app-dialog-button-primary"
            onClick={() => onResolve(value)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Draws the open dialog, if any. Mount it once at the app root. Only the oldest request is shown; the others wait in
 * the queue.
 */
export function AppDialogHost() {
  const queue = useSyncExternalStore(subscribeAppDialogs, getAppDialogQueue, getAppDialogQueue);
  const active = queue[0];
  // A confirm or prompt dialog is modal: it closes every open popup (OB-18).
  usePopupsClosedWhile(active !== undefined);
  if (active === undefined) return null;
  if (active.kind === 'confirm') {
    return (
      <ConfirmDialog
        key={active.id}
        {...active.options}
        onResolve={(value, remember) => settleAppDialog(active.id, value, remember)}
      />
    );
  }
  return (
    <PromptDialog
      key={active.id}
      {...active.options}
      onResolve={(value) => settleAppDialog(active.id, value)}
    />
  );
}
