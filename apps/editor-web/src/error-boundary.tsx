import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { EditorStatusPage } from './EditorStatusPage.js';
import './EditorStatusPage.css';

interface State {
  readonly error: Error | undefined;
}
export class EditorErrorBoundary extends Component<{ readonly children: ReactNode }, State> {
  override state: State = { error: undefined };
  static getDerivedStateFromError(error: Error): State {
    return { error };
  }
  override componentDidCatch(_error: Error, _info: ErrorInfo): void {}
  override render(): ReactNode {
    return this.state.error === undefined ? (
      this.props.children
    ) : (
      <EditorStatusPage
        title="Editor recovered safely"
        description="The editor hit an error."
        tone="error"
        details={
          <details className="editor-status-details">
            <summary>Technical details</summary>
            <p>
              <bdi>{this.state.error.message}</bdi>
            </p>
          </details>
        }
        action={{ label: 'Try again', onClick: () => this.setState({ error: undefined }) }}
      />
    );
  }
}
