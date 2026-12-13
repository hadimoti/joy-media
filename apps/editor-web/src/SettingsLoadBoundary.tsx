import './AppDialogs.css';
import { Component, type ReactNode } from 'react';

interface Props {
  readonly children: ReactNode;
  readonly label?: string;
  readonly onClose: () => void;
}

/** Contain a settings chunk failure without unmounting the editor or its draft. */
export class SettingsLoadBoundary extends Component<Props, { readonly failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { readonly failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const label = this.props.label ?? 'Joy Code settings';
    return (
      <div className="app-dialog-backdrop">
        <section
          className="app-dialog settings-load-failure"
          role="dialog"
          aria-modal="true"
          aria-label={label}
        >
          <p role="alert" className="app-dialog-message">
            {label} could not be loaded. Your editor is still open. Save your work and reopen JOY
            Media to try again.
          </p>
          <div className="app-dialog-actions">
            <button
              className="app-dialog-button app-dialog-button-primary"
              type="button"
              onClick={this.props.onClose}
            >
              Close
            </button>
          </div>
        </section>
      </div>
    );
  }
}
