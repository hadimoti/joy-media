import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import './JoyCodeHeader.css';

export const JOY_CODE_HEADER_HEIGHT_PX = 34 as const;

export interface JoyCodeHeaderContextPreservation {
  readonly projectId: string;
  readonly providerId?: string | null | undefined;
  readonly modelId?: string | null | undefined;
}

/**
 * Verified route ledger proving every retired multi-row Joy Code header/capability
 * control maps to a live trigger in `JoyCodeHeader` (`6D-01`).
 */
export const JOY_CODE_HEADER_ROUTE_LEDGER = Object.freeze([
  {
    retiredControl: 'New session button in .joy-code-session-controls',
    receivingAction: 'new-conversation',
    accessibleLabel: 'New conversation',
  },
  {
    retiredControl: 'Session switcher dropdown in .joy-code-session-controls',
    receivingAction: 'history',
    accessibleLabel: 'Conversation history',
  },
  {
    retiredControl: 'Capability tabs (Brief, Recipes, AI Looks) in .joy-code-capabilities',
    receivingAction: 'studio-tools',
    accessibleLabel: 'Studio tools',
  },
  {
    retiredControl: 'Settings button in .joy-code-capabilities',
    receivingAction: 'settings',
    accessibleLabel: 'Joy Code settings',
  },
] as const);

export interface JoyCodeTelegramHeaderState {
  readonly linked: boolean;
  readonly alias?: string | undefined;
  readonly running?: boolean | undefined;
  readonly onStopRemoteTurn?: (() => void) | undefined;
}

export interface JoyCodeHeaderProps {
  readonly title: string;
  readonly projectId: string;
  readonly providerId?: string | null | undefined;
  readonly modelId?: string | null | undefined;
  readonly onRenameTitle?: ((nextTitle: string) => void) | undefined;
  readonly onNewConversation: (preserved: JoyCodeHeaderContextPreservation) => void;
  readonly onToggleHistory: () => void;
  readonly onToggleStudioTools: () => void;
  readonly onOpenSettings?: (() => void) | undefined;
  readonly historyOpen?: boolean | undefined;
  readonly studioToolsOpen?: boolean | undefined;
  readonly newConversationAriaLabel?: string | undefined;
  readonly newConversationDisabled?: boolean | undefined;
  readonly settingsSlot?: ReactNode | undefined;
  readonly telegramState?: JoyCodeTelegramHeaderState | undefined;
}

export function JoyCodeHeader({
  title,
  projectId,
  providerId,
  modelId,
  onRenameTitle,
  onNewConversation,
  onToggleHistory,
  onToggleStudioTools,
  onOpenSettings,
  historyOpen = false,
  studioToolsOpen = false,
  newConversationAriaLabel = 'New conversation',
  newConversationDisabled = false,
  settingsSlot,
  telegramState,
}: JoyCodeHeaderProps) {
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(title);
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) {
      setDraftTitle(title);
    }
  }, [title, editing]);

  useEffect(() => {
    if (editing) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editing]);

  const commitTitle = (): void => {
    const trimmed = draftTitle.trim();
    setEditing(false);
    if (trimmed.length > 0 && trimmed !== title) {
      onRenameTitle?.(trimmed);
    } else {
      setDraftTitle(title);
    }
    queueMicrotask(() => titleBtnRef.current?.focus());
  };

  const cancelTitle = (): void => {
    setDraftTitle(title);
    setEditing(false);
    queueMicrotask(() => titleBtnRef.current?.focus());
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitTitle();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelTitle();
    }
  };

  return (
    <header
      className="joy-code-header"
      data-testid="joy-code-header"
      data-header-height-px={JOY_CODE_HEADER_HEIGHT_PX}
    >
      <div className="joy-code-header-title-wrap">
        {editing ? (
          <input
            ref={titleInputRef}
            type="text"
            dir="auto"
            className="joy-code-header-title-input"
            aria-label="Conversation title"
            value={draftTitle}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={handleTitleKeyDown}
            onBlur={commitTitle}
          />
        ) : (
          <button
            ref={titleBtnRef}
            type="button"
            dir="auto"
            className="joy-code-header-title-btn"
            aria-label={`Rename conversation: ${title}`}
            title={title}
            onClick={() => {
              if (onRenameTitle !== undefined) setEditing(true);
            }}
          >
            {title}
          </button>
        )}
      </div>

      <div className="joy-code-header-actions" role="toolbar" aria-label="Joy Code actions">
        {telegramState?.linked === true &&
          telegramState.running === true &&
          telegramState.onStopRemoteTurn !== undefined && (
            <button
              type="button"
              className="joy-code-telegram-stop-btn"
              data-header-action="stop-telegram-turn"
              data-testid="joy-code-telegram-stop"
              aria-label="Stop Telegram turn"
              title="Stop active Telegram turn"
              onClick={telegramState.onStopRemoteTurn}
            >
              Stop
            </button>
          )}
        <button
          type="button"
          className="joy-code-header-icon-btn"
          data-header-action="new-conversation"
          aria-label={newConversationAriaLabel}
          title={newConversationAriaLabel}
          disabled={newConversationDisabled}
          onClick={() =>
            onNewConversation(
              Object.freeze({
                projectId,
                ...(providerId === undefined ? {} : { providerId }),
                ...(modelId === undefined ? {} : { modelId }),
              }),
            )
          }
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

        <button
          type="button"
          className="joy-code-header-icon-btn"
          data-header-action="history"
          aria-label="Conversation history"
          aria-expanded={historyOpen}
          title="Conversation history"
          onClick={onToggleHistory}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
            <path
              d="M8 5V8.2L10.3 9.5"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
        </button>

        <button
          type="button"
          className="joy-code-header-icon-btn"
          data-header-action="studio-tools"
          aria-label="Studio tools"
          aria-expanded={studioToolsOpen}
          title="Studio tools"
          onClick={onToggleStudioTools}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 2L9.4 6.6L14 8L9.4 9.4L8 14L6.6 9.4L2 8L6.6 6.6L8 2Z"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        {settingsSlot !== undefined ? (
          settingsSlot
        ) : onOpenSettings !== undefined ? (
          <button
            type="button"
            className="joy-code-header-icon-btn"
            data-header-action="settings"
            aria-label="Joy Code settings"
            title="Joy Code settings"
            onClick={onOpenSettings}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="2.4" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M8 2.2V3.8M8 12.2V13.8M2.2 8H3.8M12.2 8H13.8M3.9 3.9L5 5M11 11L12.1 12.1M12.1 3.9L11 5M5 11L3.9 12.1"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
              />
            </svg>
          </button>
        ) : null}
      </div>
    </header>
  );
}
