import { Component, type ReactNode } from 'react';

interface Props {
  readonly children: ReactNode;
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
    return (
      <div className="agent-settings-backdrop">
        <section
          className="agent-settings-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="Joy Code settings"
        >
          <div className="agent-settings-body">
            <p role="alert">
              Joy Code settings could not be loaded. Your editor is still open. Save your work and
              reopen JOY Media to try again.
            </p>
            <button type="button" onClick={this.props.onClose}>
              Close
            </button>
          </div>
        </section>
      </div>
    );
  }
}
