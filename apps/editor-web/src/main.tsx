import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './content-fonts-css.js';
import { App } from './App.js';
import { AppDialogHost } from './AppDialogs.js';
import { EditorErrorBoundary } from './error-boundary.js';
import { PopupProvider } from './popup-manager.js';
import { ProjectWriterGate } from './project-writer-gate.js';
import { bootstrapCleanProfileAgentPolicy } from './agent-policy-settings.js';
import { installPointerFocusModality } from './focus-modality.js';
import './overlay-scrollbars.css';
import { installGlobalOverlayScrollbars } from './overlay-scrollbars.js';

const disposePointerFocus = installPointerFocusModality(document);
const disposeOverlayScrollbars = installGlobalOverlayScrollbars(document);
import.meta.hot?.dispose(() => {
  disposePointerFocus();
  disposeOverlayScrollbars();
});

// Seed autonomous reversible local-edit authority once on truly clean fresh profiles:
// managed Desktop profiles use the host's one-shot claim; clean fresh user profiles with
// no prior saved/legacy policy initialize cleanly without altering preexisting or broken storage.
try {
  const host = window.joyDesktop;
  const profileKind =
    typeof host?.claimFreshAgentPolicy === 'function' ? 'managed-desktop' : 'unverified-web';
  bootstrapCleanProfileAgentPolicy(window.localStorage, { profileKind, host });
} catch {
  /* Storage denial never creates fresh authority. */
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PopupProvider>
      <EditorErrorBoundary>
        <ProjectWriterGate>{(writer) => <App writer={writer} />}</ProjectWriterGate>
        <AppDialogHost />
      </EditorErrorBoundary>
    </PopupProvider>
  </StrictMode>,
);
