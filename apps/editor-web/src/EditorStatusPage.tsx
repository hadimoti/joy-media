import { useId, type ReactNode } from 'react';
import { HistoryIcon, InfoIcon, LockIcon, WarningIcon } from './icons.js';

export interface EditorStatusPageProps {
  readonly title: string;
  readonly description: ReactNode;
  readonly tone: 'pending' | 'notice' | 'error';
  readonly details?: ReactNode;
  readonly action?: {
    readonly label: string;
    readonly ariaLabel?: string;
    readonly onClick: () => void;
  };
}

function renderStatusIcon(tone: EditorStatusPageProps['tone'], title: string): ReactNode {
  if (tone === 'pending') return null;
  if (tone === 'error') return <WarningIcon />;
  if (/access|tab|lock|busy/i.test(title)) return <LockIcon />;
  return <InfoIcon />;
}

export function EditorStatusPage({
  title,
  description,
  tone,
  details,
  action,
}: EditorStatusPageProps) {
  const titleId = useId();
  const eyebrow =
    tone === 'pending' ? 'Loading' : tone === 'error' ? 'Recovery notice' : 'Workspace status';
  return (
    <main className="editor-status-page" data-tone={tone}>
      <section className="editor-status-card" aria-labelledby={titleId}>
        <div role={tone === 'error' ? 'alert' : 'status'} aria-atomic="true">
          <div className="editor-status-head">
            <div className="editor-status-mark" aria-hidden="true">
              {renderStatusIcon(tone, title)}
            </div>
            <div className="editor-status-heading">
              <span className="editor-status-eyebrow">{eyebrow}</span>
              <h1 id={titleId}>{title}</h1>
            </div>
          </div>
          <p className="editor-status-description">{description}</p>
        </div>
        {details}
        {action !== undefined && (
          <div className="editor-status-actions">
            <button
              type="button"
              className="editor-status-action"
              aria-label={action.ariaLabel}
              onClick={action.onClick}
            >
              <HistoryIcon />
              <span>{action.label}</span>
            </button>
          </div>
        )}
      </section>
    </main>
  );
}
