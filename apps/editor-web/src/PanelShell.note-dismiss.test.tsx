// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PanelShell } from './PanelShell.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

describe('PanelShell dismissible note', () => {
  it('shows a close icon in front of the note and calls onDismissNote when it is clicked', () => {
    const dismiss = vi.fn();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <PanelShell title="Assets" note="clip.mp4 added to the timeline." onDismissNote={dismiss}>
          <p>Body</p>
        </PanelShell>,
      );
    });

    const note = host.querySelector('.joy-panel-note');
    const close = note?.querySelector<HTMLButtonElement>('button.joy-panel-note-close');
    expect(close).not.toBeNull();
    expect(close?.getAttribute('aria-label')).toBe('Dismiss message');
    expect(close?.querySelector('svg')).not.toBeNull();
    // The icon comes first, the text after it.
    expect(note?.firstElementChild).toBe(close);
    expect(note?.textContent).toContain('clip.mp4 added to the timeline.');

    act(() => close?.click());
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('announces loading and failed requests politely without treating filenames as errors', () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const renderNote = (note: string | { error: string }) => {
      act(() =>
        root?.render(
          <PanelShell title="Assets" note={note}>
            <p>Body</p>
          </PanelShell>,
        ),
      );
      return host?.querySelector('[role="status"][aria-live="polite"]');
    };
    expect(renderNote('Checking local services…')?.getAttribute('data-tone')).toBeNull();
    const failure = renderNote({ error: 'Could not open preview.' });
    expect(failure?.getAttribute('data-tone')).toBe('error');
    expect(failure?.textContent).toContain('Could not open preview.');
    expect(renderNote('Failed to open preview.mp4 added.')?.getAttribute('data-tone')).toBeNull();
  });

  it('shows no close icon when the note cannot be dismissed', () => {
    const markup = renderToStaticMarkup(
      <PanelShell title="Inspector" note="Select a clip">
        <p>Body</p>
      </PanelShell>,
    );
    expect(markup).toContain('Select a clip');
    expect(markup).not.toContain('joy-panel-note-close');
  });

  it('frames error banners with flex alignment and breathing room inside Create hub panels', () => {
    const srcDir = dirname(fileURLToPath(import.meta.url));
    const panelFeedbackCss = readFileSync(join(srcDir, 'panel-feedback.css'), 'utf8');
    const libraryPanelsCss = readFileSync(join(srcDir, 'library-panels.css'), 'utf8');
    const markup = renderToStaticMarkup(
      <PanelShell
        title="Assets"
        note={{ error: 'Could not add Abacus to this project.' }}
        onDismissNote={() => undefined}
      >
        <p>Body</p>
      </PanelShell>,
    );

    expect(markup).toContain('data-tone="error"');
    expect(markup).toContain('class="joy-panel-note-close"');
    expect(markup).toContain('class="joy-panel-note-text"');
    expect(panelFeedbackCss).toMatch(
      /\.joy-panel-note\[data-tone='error'\]\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*flex-start;[^}]*gap:\s*var\(--space-2\);/s,
    );
    expect(libraryPanelsCss).toMatch(
      /\.feature-hub--create\s+\.joy-panel-note\[data-tone='error'\]\s*\{[^}]*margin:\s*var\(--space-2\);[^}]*padding:\s*var\(--space-2\)\s+var\(--space-3\);/s,
    );
  });
});
