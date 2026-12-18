import { useState } from 'react';
import type {
  PersistedJoySessionRecord,
  SanitizedSessionDiagnostics,
} from '../session-history-store.js';
import './JoyCodeHistoryPopover.css';

export interface JoyCodeHistoryPopoverProps {
  readonly open: boolean;
  readonly sessions: readonly PersistedJoySessionRecord[];
  readonly activeSessionId: string;
  readonly hasActiveRun?: boolean | undefined;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onRenameSession: (sessionId: string, nextTitle: string) => void;
  readonly onArchiveSession: (sessionId: string) => void;
  readonly onRestoreSession: (sessionId: string) => void;
  readonly onDeleteSession: (sessionId: string) => void;
  readonly onInspectDiagnostics?: (sessionId: string) => SanitizedSessionDiagnostics | undefined;
}

export function JoyCodeHistoryPopover({
  open,
  sessions,
  activeSessionId,
  hasActiveRun = false,
  onSelectSession,
  onRenameSession,
  onArchiveSession,
  onRestoreSession,
  onDeleteSession,
  onInspectDiagnostics,
}: JoyCodeHistoryPopoverProps) {
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [renameDraft, setRenameDraft] = useState('');
  const [diagnostics, setDiagnostics] = useState<SanitizedSessionDiagnostics | undefined>(
    undefined,
  );

  if (!open) return null;

  const needle = query.trim().toLowerCase();
  const visible = sessions.filter((s) => {
    if (!showArchived && s.archived) return false;
    if (needle.length === 0) return true;
    return (
      s.title.toLowerCase().includes(needle) ||
      s.messages.some((m) => m.body.toLowerCase().includes(needle))
    );
  });

  return (
    <div
      className="joy-history-popover"
      role="dialog"
      aria-label="Conversation history"
      data-testid="joy-history-popover"
    >
      <div className="joy-history-toolbar">
        <input
          type="search"
          dir="auto"
          className="joy-history-search"
          aria-label="Search conversations"
          placeholder="Search conversations…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="button"
          className="joy-history-toggle-btn"
          data-history-action="toggle-archived"
          aria-pressed={showArchived}
          onClick={() => setShowArchived((prev) => !prev)}
        >
          Archived
        </button>
      </div>

      {hasActiveRun && (
        <div className="joy-history-diagnostics-box" role="status">
          Active run in progress — finish or stop before switching conversations.
        </div>
      )}

      <div className="joy-history-list" role="list">
        {visible.map((session) => {
          const isActive = session.id === activeSessionId;
          const isEditing = editingId === session.id;
          return (
            <div
              key={session.id}
              role="listitem"
              className="joy-history-row"
              data-session-id={session.id}
              data-active={isActive ? 'true' : 'false'}
              data-archived={session.archived ? 'true' : 'false'}
            >
              {isEditing ? (
                <input
                  type="text"
                  dir="auto"
                  className="joy-history-search"
                  aria-label="Rename saved conversation"
                  value={renameDraft}
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      const trimmed = renameDraft.trim();
                      if (trimmed.length > 0) onRenameSession(session.id, trimmed);
                      setEditingId(undefined);
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      setEditingId(undefined);
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  dir="auto"
                  className="joy-history-select-btn"
                  disabled={hasActiveRun && !isActive}
                  onClick={() => onSelectSession(session.id)}
                >
                  {session.title}
                </button>
              )}

              <div className="joy-history-row-actions">
                <button
                  type="button"
                  className="joy-history-row-btn"
                  data-history-action="rename"
                  aria-label={`Rename ${session.title}`}
                  title="Rename"
                  onClick={() => {
                    setEditingId(session.id);
                    setRenameDraft(session.title);
                  }}
                >
                  <svg
                    aria-hidden="true"
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.45"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M11.4 2.6a1.4 1.4 0 0 1 2 2L5.3 12.7l-2.8.8.8-2.8 8.1-8.1Z" />
                  </svg>
                </button>
                {session.archived ? (
                  <button
                    type="button"
                    className="joy-history-row-btn"
                    data-history-action="restore"
                    aria-label={`Restore ${session.title}`}
                    title="Restore"
                    onClick={() => onRestoreSession(session.id)}
                  >
                    <svg
                      aria-hidden="true"
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.45"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M3.5 7.5A4.8 4.8 0 1 1 5 11.4" />
                      <path d="M3.5 4.2v3.3h3.3" />
                    </svg>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="joy-history-row-btn"
                    data-history-action="archive"
                    aria-label={`Archive ${session.title}`}
                    title="Archive"
                    onClick={() => onArchiveSession(session.id)}
                  >
                    <svg
                      aria-hidden="true"
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.45"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <rect x="2" y="2.5" width="12" height="3" rx="0.8" />
                      <path d="M3.2 5.5v7a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1v-7" />
                      <path d="M6.5 8.8h3" />
                    </svg>
                  </button>
                )}
                {onInspectDiagnostics !== undefined && (
                  <button
                    type="button"
                    className="joy-history-row-btn"
                    data-history-action="diagnostics"
                    aria-label={`Diagnostics for ${session.title}`}
                    title="Diagnostics"
                    onClick={() => setDiagnostics(onInspectDiagnostics(session.id))}
                  >
                    <svg
                      aria-hidden="true"
                      width="13"
                      height="13"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.45"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <circle cx="8" cy="8" r="5.8" />
                      <path d="M8 7.4v3.4" />
                      <circle cx="8" cy="5.1" r="0.65" fill="currentColor" stroke="none" />
                    </svg>
                  </button>
                )}
                <button
                  type="button"
                  className="joy-history-row-btn is-danger"
                  data-history-action="delete"
                  aria-label={`Delete ${session.title}`}
                  title="Delete"
                  onClick={() => onDeleteSession(session.id)}
                >
                  <svg
                    aria-hidden="true"
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.45"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M2.8 4.4h10.4" />
                    <path d="M6 4.4V3.1a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.3" />
                    <path d="M4.2 4.4l.7 8.4a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-8.4" />
                  </svg>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {diagnostics !== undefined && (
        <div
          className="joy-history-diagnostics-box"
          data-testid="joy-history-diagnostics"
          data-private-state={String(diagnostics.containsProviderPrivateState)}
        >
          Session {diagnostics.sessionId} · {diagnostics.status} · {diagnostics.messageCount}{' '}
          message(s) · Public state only
        </div>
      )}
    </div>
  );
}
