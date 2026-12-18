// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentPresenceStore } from './agent-presence.js';
import { classifyPresenceReturnChoreography } from './agent-presence-flight.js';
import { AgentPresenceOverlay } from './AgentPresenceOverlay.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const activeRoots: Array<{ root: Root; host: HTMLElement }> = [];

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

afterEach(async () => {
  while (activeRoots.length > 0) {
    const entry = activeRoots.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('6E-04: decorative flight, warm amber aura, reduced-motion & CI pause distinction', () => {
  it('enforces warm amber aura, pure #000000 stationary badge, and pointer-transparent CSS contract', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'AgentPresenceOverlay.css'), 'utf8');
    expect(css).toContain('pointer-events: none;');
    expect(css).toContain('#e7be5d');
    expect(css).toMatch(/\.joy-presence-stationary-badge\s*\{[^}]*#000000/u);
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('distinguishes explicit CI pause (holding working anchor) from awaiting-approval and terminal return', () => {
    expect(
      classifyPresenceReturnChoreography({ status: 'active', phase: 'applying', ciPaused: true }),
    ).toEqual({
      mode: 'hold-working-anchor',
      shouldReturnToComposer: false,
      clearWorkingAnchor: false,
    });

    expect(
      classifyPresenceReturnChoreography({ status: 'active', phase: 'awaiting-approval' }),
    ).toEqual({
      mode: 'return-approval-stationary',
      shouldReturnToComposer: true,
      clearWorkingAnchor: false,
    });

    expect(classifyPresenceReturnChoreography({ status: 'completed', phase: 'completed' })).toEqual(
      {
        mode: 'return-terminal-settle',
        shouldReturnToComposer: true,
        clearWorkingAnchor: true,
      },
    );

    expect(classifyPresenceReturnChoreography({ status: 'cancelled', phase: 'cancelled' })).toEqual(
      {
        mode: 'return-terminal-settle',
        shouldReturnToComposer: true,
        clearWorkingAnchor: true,
      },
    );
  });

  it('keeps passive flight pointer-transparent, preserves typing focus, and renders truthful reduced-motion stationary badge', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

    const composer = document.createElement('div');
    composer.setAttribute('data-joy-surface', 'composer');
    composer.getBoundingClientRect = () => rect(900, 100, 300, 500);
    const input = document.createElement('textarea');
    composer.append(input);
    document.body.append(composer);
    input.focus();
    expect(document.activeElement).toBe(input);

    const store = createAgentPresenceStore();
    store.beginRun('run-rm', 1, 'proj-1');
    store.dispatch({
      protocolVersion: 1,
      projectId: 'proj-1',
      runId: 'run-rm',
      seq: 1,
      at: '2026-12-17T00:00:00.000Z',
      revision: 1,
      kind: 'activity',
      phase: 'applying',
      stepLabel: 'Trimming Intro clip',
      operationKind: 'timeline.trimClip',
      targetSurface: 'timeline',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
      canStop: true,
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    await act(async () => {
      root.render(<AgentPresenceOverlay store={store} ciPaused={true} />);
    });

    // Typing focus was never stolen by the presence overlay!
    expect(document.activeElement).toBe(input);

    const overlay = host.querySelector<HTMLElement>('.joy-presence-overlay');
    expect(overlay).not.toBeNull();
    expect(overlay?.style.pointerEvents).toBe('none');
    expect(overlay?.dataset.presenceMode).toBe('reduced-stationary');
    expect(overlay?.dataset.presenceChoreography).toBe('hold-working-anchor');
    expect(host.querySelector('.joy-presence-trail')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Trimming Intro clip');

    vi.unstubAllGlobals();
  });
});
