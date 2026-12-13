import { useId, type ReactNode } from 'react';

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

export function EditorStatusPage({
  title,
  description,
  tone,
  details,
  action,
}: EditorStatusPageProps) {
  const titleId = useId();
  return (
    <main className="editor-status-page" data-tone={tone}>
      <section className="editor-status-card" aria-labelledby={titleId}>
        <div className="editor-status-mark" aria-hidden="true">
          {tone === 'pending' ? '' : '!'}
        </div>
        <div role={tone === 'error' ? 'alert' : 'status'} aria-atomic="true">
          <h1 id={titleId}>{title}</h1>
          <p className="editor-status-description">{description}</p>
        </div>
        {details}
        {action !== undefined && (
          <button
            type="button"
            className="editor-status-action"
            aria-label={action.ariaLabel}
            onClick={action.onClick}
          >
            {action.label}
          </button>
        )}
      </section>
    </main>
  );
}
