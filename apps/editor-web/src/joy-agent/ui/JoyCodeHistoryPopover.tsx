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
  const [diagnostics, setDiagnostics] = useState<SanitizedSessionDiagnostics | undefined>(undefined);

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
                  onClick={() => {
                    setEditingId(session.id);
                    setRenameDraft(session.title);
                  }}
                >
                  Rename
                </button>
                {session.archived ? (
                  <button
                    type="button"
                    className="joy-history-row-btn"
                    data-history-action="restore"
                    aria-label={`Restore ${session.title}`}
                    onClick={() => onRestoreSession(session.id)}
                  >
                    Restore
                  </button>
                ) : (
                  <button
                    type="button"
                    className="joy-history-row-btn"
                    data-history-action="archive"
                    aria-label={`Archive ${session.title}`}
                    onClick={() => onArchiveSession(session.id)}
                  >
                    Archive
                  </button>
                )}
                {onInspectDiagnostics !== undefined && (
                  <button
                    type="button"
                    className="joy-history-row-btn"
                    data-history-action="diagnostics"
                    aria-label={`Diagnostics for ${session.title}`}
                    onClick={() => setDiagnostics(onInspectDiagnostics(session.id))}
                  >
                    Diagnostics
                  </button>
                )}
                <button
                  type="button"
                  className="joy-history-row-btn"
                  data-history-action="delete"
                  aria-label={`Delete ${session.title}`}
                  onClick={() => onDeleteSession(session.id)}
                >
                  Delete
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
