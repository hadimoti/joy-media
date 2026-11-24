import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './content-fonts-css.js';
import { App } from './App.js';
import { AppDialogHost } from './AppDialogs.js';
import { EditorErrorBoundary } from './error-boundary.js';
import { PopupProvider } from './popup-manager.js';
import { ProjectWriterGate } from './project-writer-gate.js';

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
