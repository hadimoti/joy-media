import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';

export interface ProjectTitleEditorProps {
  /** Active project identifier; switching projects resets any in-flight edit state. */
  readonly projectId: string;
  /** Current persisted project title (may be EN, FA/RTL, or mixed Unicode). */
  readonly title: string;
  /** True when the active project has uncommitted/unsaved changes. */
  readonly unsaved?: boolean;
  /** Disables opening the inline rename input while a save or transition blocks edits. */
  readonly disabled?: boolean;
  /**
   * Commits a trimmed, non-empty title through the project's single rename/save authority.
   * Rejecting or throwing reverts the displayed draft cleanly without mutating the title.
   */
  readonly onRename: (nextTitle: string) => void | Promise<void>;
}

const DEFAULT_FALLBACK_TITLE = 'Untitled Project';

/**
 * Centered header project title with inline `#000000` click-to-rename and a
 * quiet unsaved-changes indicator strictly scoped to `projectId`.
 */
export function ProjectTitleEditor({
  projectId,
  title,
  unsaved = false,
  disabled = false,
  onRename,
}: ProjectTitleEditorProps) {
  const displayTitle = title.trim().length > 0 ? title : DEFAULT_FALLBACK_TITLE;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(displayTitle);
  const [committing, setCommitting] = useState(false);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const displayTitleRef = useRef(displayTitle);
  displayTitleRef.current = displayTitle;
  const settledRef = useRef(true);
  const restoreFocusRef = useRef(false);

  // Reset all transient edit state whenever the active project changes so no
  // draft or pending commit can leak across project switches, close, or reopen.
  useEffect(() => {
    settledRef.current = true;
    restoreFocusRef.current = false;
    setEditing(false);
    setCommitting(false);
    setDraft(displayTitleRef.current);
  }, [projectId]);

  useEffect(() => {
    if (!editing && !committing) {
      setDraft(displayTitle);
    }
  }, [displayTitle, editing, committing]);

  useEffect(() => {
    if (!editing) {
      if (restoreFocusRef.current && !committing && !disabled) {
        restoreFocusRef.current = false;
        triggerRef.current?.focus();
      }
      return;
    }
    const input = inputRef.current;
    if (input !== null) {
      input.focus();
      input.select();
    }
  }, [editing, committing, disabled]);

  const startEditing = useCallback(() => {
    if (disabled || committing) return;
    settledRef.current = false;
    restoreFocusRef.current = false;
    setDraft(displayTitle);
    setEditing(true);
  }, [committing, disabled, displayTitle]);

  const cancelEditing = useCallback(
    (restoreFocus: boolean) => {
      if (settledRef.current) return;
      settledRef.current = true;
      restoreFocusRef.current = restoreFocus;
      setDraft(displayTitle);
      setEditing(false);
    },
    [displayTitle],
  );

  const commitEditing = useCallback(
    async (restoreFocus: boolean) => {
      if (settledRef.current) return;
      settledRef.current = true;
      restoreFocusRef.current = restoreFocus;
      const trimmed = draft.trim();
      setEditing(false);
      if (trimmed.length === 0 || trimmed === title.trim()) {
        setDraft(displayTitle);
        return;
      }
      const ownerProjectId = projectId;
      setCommitting(true);
      try {
        await onRename(trimmed);
      } catch {
        if (activeProjectIdRef.current === ownerProjectId) {
          setDraft(displayTitle);
        }
      } finally {
        if (activeProjectIdRef.current === ownerProjectId) {
          setCommitting(false);
        }
      }
    },
    [displayTitle, draft, onRename, projectId, title],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Keep global editor shortcuts (Space, Delete, etc.) isolated while typing.
    event.stopPropagation();
    const nativeEvent = event.nativeEvent as globalThis.KeyboardEvent & {
      readonly keyCode?: number;
    };
    if (nativeEvent.isComposing || nativeEvent.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void commitEditing(true);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelEditing(true);
    }
  };

  const handleBlur = (_event: FocusEvent<HTMLInputElement>) => {
    if (settledRef.current) return;
    void commitEditing(false);
  };

  const statusSuffix = unsaved ? ' (unsaved changes)' : '';

  return (
    <div
      className="app-header-title-editor"
      data-project-id={projectId}
      data-unsaved={unsaved ? 'true' : 'false'}
      data-editing={editing ? 'true' : 'false'}
    >
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          className="app-header-title-input"
          dir="auto"
          aria-label="Project title"
          value={draft}
          maxLength={140}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
        />
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className="app-header-title-btn"
          dir="auto"
          disabled={disabled || committing}
          aria-label={`Project title: ${displayTitle}${statusSuffix}. Click to rename`}
          title={`${displayTitle}${statusSuffix} — Click to rename`}
          data-unsaved={unsaved ? 'true' : 'false'}
          onClick={startEditing}
        >
          <span className="app-header-title-text" dir="auto">
            {displayTitle}
          </span>
          {unsaved && (
            <span
              className="app-header-title-unsaved-dot"
              data-testid="project-title-unsaved-dot"
              aria-hidden="true"
            />
          )}
        </button>
      )}
    </div>
  );
}
