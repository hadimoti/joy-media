import { useId, useRef, useState } from 'react';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { useModalKeys } from './AppDialogs.js';
import type { DesktopProjectSaveStatus } from './desktop-project-open.js';
import type { PairedTitleInput } from './paired-title-client.js';

const feedback: Record<string, string> = {
  prepared: 'Title prepared. Apply it to the saved project when ready.',
  draft: 'Wait for your draft to save before using this action.',
  'check-revision': 'Check saved revision before continuing.',
  unavailable:
    'The title action is unavailable for this project. It requires an open, writable Desktop folder.',
  rejected: 'The saved project or prepared title could not be verified.',
  cancelled: 'Title action cancelled.',
  busy: 'A title action is already in progress.',
};

/** Dialog for File > Saved project title…. Track colour uses File > Apply CLI edit plan…. */
export function PairedTitleProjectAction(props: {
  save: DesktopProjectSaveStatus;
  readDraft: () => ProjectDocumentBundle | undefined;
  onClose: () => void;
}) {
  const { pairedTitle } = props.save;
  if (pairedTitle === undefined) return null;
  return <PairedTitleDialog {...props} action={pairedTitle} close={props.onClose} />;
}

function PairedTitleDialog({
  save,
  readDraft,
  action,
  close,
}: {
  save: DesktopProjectSaveStatus;
  readDraft: () => ProjectDocumentBundle | undefined;
  action: NonNullable<DesktopProjectSaveStatus['pairedTitle']>;
  close: () => void;
}) {
  const status = action.status?.revision === save.confirmedRevision ? action.status : undefined;
  const [title, setTitle] = useState(status?.kind === 'prepared' ? status.title : '');
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const label = useId();
  const inputId = useId();
  const verb =
    status?.kind === 'applied'
      ? 'undo'
      : status?.kind === 'prepared' && status.title === title
        ? 'apply'
        : 'prepare';
  const canRun = save.notice === undefined && !busy && (verb === 'undo' || title.trim().length > 0);
  const run = async () => {
    if (!canRun || running.current) return;
    running.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const request: PairedTitleInput = verb === 'prepare' ? { verb, title } : { verb };
      const result = await action.run(request, save.confirmedRevision, readDraft);
      setMessage(feedback[result]);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  useModalKeys({
    dialogRef: dialog,
    primaryRef: primary,
    initialFocusRef: verb === 'undo' || save.notice !== undefined ? primary : input,
    onConfirm: () => void run(),
    onCancel: () => {
      if (!running.current) close();
    },
  });
  return (
    <div className="app-dialog-backdrop">
      <div
        ref={dialog}
        className="app-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={label}
      >
        <h2 id={label} className="app-dialog-title">
          Saved project title
        </h2>
        {save.notice === undefined && verb !== 'undo' && (
          <>
            <label htmlFor={inputId} className="app-dialog-message">
              Title text for a centered title at 0–2 seconds
            </label>
            <input
              ref={input}
              id={inputId}
              className="app-dialog-input"
              maxLength={120}
              value={title}
              disabled={busy}
              autoComplete="off"
              dir="auto"
              onChange={(event) => setTitle(event.currentTarget.value)}
            />
          </>
        )}
        {(busy || (save.notice ?? message) !== undefined) && (
          <p role="status" className="app-dialog-message">
            {busy ? 'Waiting for the title action…' : (save.notice ?? message)}
          </p>
        )}
        <div className="app-dialog-actions">
          <button type="button" className="app-dialog-button" disabled={busy} onClick={close}>
            Close
          </button>
          {save.notice === undefined ? (
            <button
              ref={primary}
              type="button"
              className="app-dialog-button app-dialog-button-primary"
              disabled={!canRun}
              onClick={() => void run()}
            >
              {verb === 'apply' ? 'Apply title' : verb === 'undo' ? 'Undo title' : 'Prepare title'}
            </button>
          ) : (
            <button
              ref={primary}
              type="button"
              className="app-dialog-button app-dialog-button-primary"
              disabled={busy}
              onClick={save.reopen}
            >
              Check saved revision
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
