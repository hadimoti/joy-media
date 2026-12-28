// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import {
  EMPTY_AGENT_PRESENCE,
  createAgentPresenceStore,
  reduceAgentPresence,
  type JoyAgentPresenceEvent,
} from './agent-presence.js';
import { AgentPresenceOverlay } from './AgentPresenceOverlay.js';
import { TimelineSurfaceAnchors } from './timeline-surface-anchors.js';
import {
  anchorPointForSurface,
  resolveSemanticSurfaceAnchor,
  scrollOverflowTargetTabIntoView,
} from './agent-presence-flight.js';
import { PanelTab } from './PanelTab.js';
import type { IDockviewPanelHeaderProps } from 'dockview';

const target = { panelId: 'timeline' as const, sectionId: 'timeline' };
const event = (overrides: Partial<JoyAgentPresenceEvent> = {}): JoyAgentPresenceEvent => ({
  protocolVersion: 1,
  runId: 'run-1',
  seq: 0,
  at: '2026-09-04T00:00:00.000Z',
  revision: 4,
  kind: 'activity',
  phase: 'thinking',
  targets: [target],
  ...overrides,
});

describe('JOY agent presence reducer', () => {
  it('preserves distinct target identities while removing exact duplicates', () => {
    const edit = { panelId: 'agent' as const, sectionId: 'composer', capability: 'edit' as const };
    const brief = { ...edit, capability: 'creative-brief' as const };
    const first = {
      panelId: 'timeline' as const,
      sectionId: 'a:clip',
      entity: { kind: 'clip' as const, id: 'b' },
    };
    const second = {
      panelId: 'timeline' as const,
      sectionId: 'a',
      entity: { kind: 'clip' as const, id: 'clip:b' },
    };
    const state = reduceAgentPresence(
      EMPTY_AGENT_PRESENCE,
      event({ targets: [edit, brief, first, second, { ...edit }] }),
    );

    expect(state.targets).toEqual([edit, brief, first, second]);
  });

  it('measures a phase from its first event and does not reset it for same-phase updates', () => {
    const started = reduceAgentPresence(
      EMPTY_AGENT_PRESENCE,
      event({ at: '2026-09-04T00:00:00.000Z', phase: 'thinking' }),
    );
    const repeated = reduceAgentPresence(
      started,
      event({ seq: 1, at: '2026-09-04T00:00:04.000Z', phase: 'thinking' }),
    );
    const nextPhase = reduceAgentPresence(
      repeated,
      event({ seq: 2, at: '2026-09-04T00:00:05.000Z', phase: 'planning' }),
    );

    expect(started.phaseStartedAt).toBe('2026-09-04T00:00:00.000Z');
    expect(repeated.phaseStartedAt).toBe(started.phaseStartedAt);
    expect(nextPhase.phaseStartedAt).toBe('2026-09-04T00:00:05.000Z');
  });

  it('accepts one monotonic run and ignores stale, wrong-run, and terminal events', () => {
    const first = reduceAgentPresence(EMPTY_AGENT_PRESENCE, event());
    expect(first.runId).toBe('run-1');
    expect(first.seq).toBe(0);
    expect(reduceAgentPresence(first, event({ seq: 0, phase: 'planning' }))).toBe(first);
    expect(reduceAgentPresence(first, event({ seq: 1, runId: 'run-2' }))).toBe(first);
    expect(reduceAgentPresence(first, event({ seq: 1, revision: 3 }))).toBe(first);

    const failed = reduceAgentPresence(
      first,
      event({ seq: 1, kind: 'failed', phase: 'failed', errorCode: 'JOY_AGENT_TIMEOUT' }),
    );
    expect(failed.status).toBe('failed');
    expect(failed.targets).toHaveLength(0);
    expect(failed.terminalTarget).toEqual(target);
    expect(reduceAgentPresence(failed, event({ seq: 2, phase: 'thinking' }))).toBe(failed);
  });

  it('retains a failed Creative Brief target for error navigation but clears cancelled targets', () => {
    const briefTarget = {
      panelId: 'agent' as const,
      sectionId: 'composer' as const,
      capability: 'creative-brief' as const,
    };
    const started = reduceAgentPresence(EMPTY_AGENT_PRESENCE, event({ targets: [briefTarget] }));
    const failed = reduceAgentPresence(
      started,
      event({ seq: 1, kind: 'failed', phase: 'failed', targets: [briefTarget] }),
    );
    const cancelled = reduceAgentPresence(
      started,
      event({ seq: 1, kind: 'cancelled', phase: 'cancelled', targets: [briefTarget] }),
    );

    expect(failed.terminalTarget).toEqual(briefTarget);
    expect(cancelled.terminalTarget).toBeUndefined();
  });

  it('keeps awaiting approval stable and only accepts measured progress', () => {
    const store = createAgentPresenceStore();
    store.beginRun('run-approval', 2);
    store.dispatch(
      event({
        runId: 'run-approval',
        seq: 1,
        revision: 2,
        kind: 'approval-required',
        phase: 'awaiting-approval',
        progress: { current: 1, total: 3 },
      }),
    );
    expect(store.getState().phase).toBe('awaiting-approval');
    expect(store.getState().progress).toEqual({ current: 1, total: 3 });
    store.dispatch(
      event({
        runId: 'run-approval',
        seq: 2,
        revision: 2,
        kind: 'progress',
        phase: 'applying',
        progress: { current: 4, total: 3 },
      }),
    );
    expect(store.getState().progress).toBeUndefined();
  });

  it('clears preview on invalidation and after completed handoff', () => {
    const store = createAgentPresenceStore();
    store.beginRun('run-preview', 10);
    store.dispatch(
      event({
        runId: 'run-preview',
        seq: 1,
        revision: 10,
        kind: 'preview',
        phase: 'previewing',
        preview: { revision: 10, summaryCode: 'timeline-diff', targetCount: 1 },
      }),
    );
    expect(store.getState().preview).toBeDefined();
    store.invalidatePreview(11);
    expect(store.getState().preview).toBeUndefined();
    store.dispatch(
      event({
        runId: 'run-preview',
        seq: 2,
        revision: 11,
        kind: 'completed',
        phase: 'completed',
        targets: [target],
      }),
    );
    expect(store.getState().terminalTarget).toEqual(target);
    store.completeHandoff();
    expect(store.getState()).toEqual(EMPTY_AGENT_PRESENCE);
  });

  it('notifies selector subscribers only when their slice changes', () => {
    const store = createAgentPresenceStore();
    store.beginRun('run-selectors', 1);
    const timeline = store.getPanelPresence('timeline');
    const listener = vi.fn();
    store.subscribeSelector(() => store.getPanelPresence('timeline'), listener);
    store.dispatch(
      event({
        runId: 'run-selectors',
        seq: 1,
        revision: 1,
        targets: [{ panelId: 'agent', sectionId: 'composer' }],
      }),
    );
    expect(listener).not.toHaveBeenCalled();
    expect(store.getPanelPresence('timeline')).toBe(timeline);
    store.dispatch(
      event({
        runId: 'run-selectors',
        seq: 2,
        revision: 1,
        targets: [target],
      }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('BUG-P14-JC-09: terminal completion clears active presence even when document revision rolled back via joy_undo or reload', () => {
    const store = createAgentPresenceStore();
    store.beginRun('run-acp-undo', 5, 'proj-1');
    store.dispatch(
      event({
        projectId: 'proj-1',
        runId: 'run-acp-undo',
        seq: 1,
        revision: 10,
        phase: 'planning',
        stepLabel: 'Working in Google Antigravity',
        targets: [{ panelId: 'agent', sectionId: 'composer' }],
      }),
    );
    expect(store.getState().status).toBe('active');
    expect(store.getState().revision).toBe(10);

    // Simulate joy_undo / live-head reload rolling session.historyCursorSequence back to 0.
    store.dispatch(
      event({
        projectId: 'proj-1',
        runId: 'run-acp-undo',
        seq: 2,
        revision: 0,
        kind: 'completed',
        phase: 'completed',
        stepLabel: 'Google Antigravity finished',
        canStop: false,
        targets: [{ panelId: 'agent', sectionId: 'composer' }],
      }),
    );
    expect(store.getState().status).toBe('completed');
    expect(store.getState().phase).toBe('completed');
    expect(store.getState().canStop).toBe(false);
    expect(store.getState().revision).toBe(10);

    store.completeHandoff('run-acp-undo');
    expect(store.getState().status).toBe('idle');
    expect(store.getState().phase).toBe('idle');
  });
});

interface MockPanelRects {
  composer: { left: number; top: number; width: number; height: number };
  timeline: { left: number; top: number; width: number; height: number };
  monitor: { left: number; top: number; width: number; height: number };
  captions: { left: number; top: number; width: number; height: number };
  inspector: { left: number; top: number; width: number; height: number };
}

function makeWorkspaceFixture(
  initialTab: 'media' | 'captions' | 'inspector' = 'media',
  mountCaptionsWhenOpened = true,
) {
  const rects: MockPanelRects = {
    composer: { left: 960, top: 620, width: 300, height: 140 },
    timeline: { left: 40, top: 460, width: 880, height: 260 },
    monitor: { left: 320, top: 48, width: 600, height: 380 },
    captions: { left: 16, top: 60, width: 280, height: 420 },
    inspector: { left: 680, top: 60, width: 260, height: 380 },
  };

  let activeTab: string = initialTab;
  const openTabs: string[] = [initialTab];
  const selectedClipIds = ['clip-hero-1', 'clip-hero-2'];

  const container = document.createElement('div');
  document.body.appendChild(container);

  const composerDock = document.createElement('div');
  composerDock.className = 'joy-code-compose-dock';
  const composerInput = document.createElement('textarea');
  composerInput.setAttribute('aria-label', 'Message Joy Code');
  composerDock.appendChild(composerInput);

  const timelinePanel = document.createElement('div');
  timelinePanel.className = 'timeline-panel';

  const monitorPanel = document.createElement('article');
  monitorPanel.className = 'monitor-panel';

  const captionsTabBtn = document.createElement('button');
  captionsTabBtn.type = 'button';
  captionsTabBtn.dataset.featureTool = 'captions';
  const scrollIntoViewMock = vi.fn();
  captionsTabBtn.scrollIntoView = scrollIntoViewMock;

  const captionsPanel = document.createElement('div');
  captionsPanel.className = 'captions-panel';

  const inspectorPanel = document.createElement('section');
  inspectorPanel.className = 'inspector-panel';

  const applyRectMock = (
    el: HTMLElement,
    getter: () => { left: number; top: number; width: number; height: number },
  ) => {
    el.getBoundingClientRect = () => {
      const r = getter();
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.left + r.width,
        bottom: r.top + r.height,
        x: r.left,
        y: r.top,
        toJSON: () => r,
      };
    };
  };

  applyRectMock(composerDock, () => rects.composer);
  applyRectMock(timelinePanel, () => rects.timeline);
  applyRectMock(monitorPanel, () => rects.monitor);
  applyRectMock(captionsPanel, () =>
    activeTab === 'captions' ? rects.captions : { left: 0, top: 0, width: 0, height: 0 },
  );
  applyRectMock(inspectorPanel, () =>
    activeTab === 'inspector' ? rects.inspector : { left: 0, top: 0, width: 0, height: 0 },
  );

  inspectorPanel.style.display = initialTab === 'inspector' ? 'block' : 'none';
  container.append(composerDock, timelinePanel, monitorPanel, inspectorPanel);
  if (mountCaptionsWhenOpened) {
    container.appendChild(captionsTabBtn);
  }
  if (initialTab === 'captions' && mountCaptionsWhenOpened) {
    container.appendChild(captionsPanel);
  }

  const revealSurface = vi.fn((surface: string) => {
    activeTab = surface;
    openTabs.push(surface);
    if (surface === 'captions') {
      captionsTabBtn.setAttribute('aria-selected', 'true');
      if (mountCaptionsWhenOpened && !captionsPanel.isConnected) {
        container.appendChild(captionsPanel);
      }
    }
    if (surface === 'inspector') {
      inspectorPanel.style.display = 'block';
    }
  });

  return {
    container,
    composerInput,
    scrollIntoViewMock,
    revealSurface,
    rects,
    getActiveTab: () => activeTab,
    getOpenTabs: () => [...openTabs],
    selectedClipIds,
  };
}

describe('AgentPresenceOverlay live flight & workspace fidelity (AI-03-T2)', () => {
  let activeRoot: Root | null = null;
  let cleanupContainer: HTMLElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    if (activeRoot !== null) {
      act(() => {
        activeRoot?.unmount();
      });
      activeRoot = null;
    }
    if (cleanupContainer !== null) {
      cleanupContainer.remove();
      cleanupContainer = null;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountOverlay(
    fixture: ReturnType<typeof makeWorkspaceFixture>,
    reducedMotion = false,
    anchors?: TimelineSurfaceAnchors,
  ) {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: reducedMotion,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    cleanupContainer = fixture.container;
    const store = createAgentPresenceStore();
    const overlayHost = document.createElement('div');
    fixture.container.appendChild(overlayHost);
    activeRoot = createRoot(overlayHost);
    act(() => {
      activeRoot!.render(
        createElement(AgentPresenceOverlay, {
          store,
          rootRef: { current: fixture.container },
          onRevealSurface: fixture.revealSurface,
          ...(anchors && {
            subscribeTimeline: anchors.subscribe,
            resolveTimeline: (root: ParentNode | null) =>
              anchors.resolve(root, {
                active: true,
                projectId: 'p',
                generationId: 'g',
                compositionId: 'c',
                revisionId: 'r',
                occurrencePath: [],
                selectedIds: [],
              }),
          }),
        }),
      );
    });
    const overlay = () => fixture.container.querySelector<HTMLElement>('.joy-presence-overlay');
    return { store, overlay };
  }

  it('resamples a registered Timeline after a dock swap and ignores an unregistered copy', () => {
    vi.useFakeTimers();
    const fixture = makeWorkspaceFixture();
    const panel = fixture.container.querySelector<HTMLElement>('.timeline-panel')!;
    const anchors = new TimelineSurfaceAnchors('p', 'g');
    const location = { compositionId: 'c', occurrencePath: [] };
    const retire = anchors.register(panel, location);
    const { store, overlay } = mountOverlay(fixture, false, anchors);
    fixture.composerInput.focus();
    act(() => {
      store.beginRun('run-1', 4);
      store.dispatch(event({ seq: 1, targetSurface: 'timeline' }));
    });
    act(() => vi.advanceTimersByTime(640));
    expect(Number(overlay()?.dataset.presenceX)).toBeCloseTo(480, 0);
    act(() => {
      retire();
      vi.advanceTimersByTime(64);
    });
    expect(overlay()?.dataset.presenceX).toBeUndefined();
    fixture.rects.timeline.left += 90;
    act(() => {
      anchors.register(panel, location);
      vi.advanceTimersByTime(640);
    });
    expect(Number(overlay()?.dataset.presenceX)).toBeCloseTo(570, 0);
    expect(document.activeElement).toBe(fixture.composerInput);
  });

  it.each([false, true])(
    'retires unverified coordinates and recovers on scroll (reduced motion %s)',
    (reduced) => {
      vi.useFakeTimers();
      const fixture = makeWorkspaceFixture();
      fixture.composerInput.value = 'Draft text';
      fixture.composerInput.focus();
      fixture.composerInput.setSelectionRange(2, 6);
      const { store, overlay } = mountOverlay(fixture, reduced);

      act(() => {
        store.beginRun('run-1', 4);
        store.dispatch(event({ seq: 1, targetSurface: 'timeline' }));
      });
      act(() => vi.advanceTimersByTime(640));
      const anchorSurface = reduced ? 'composer' : 'timeline';
      const original = fixture.rects[anchorSurface];
      expect(Number(overlay()?.dataset.presenceX)).toBeCloseTo(
        anchorPointForSurface(original, anchorSurface).x,
        0,
      );

      act(() => {
        fixture.rects[anchorSurface] = { left: 0, top: 0, width: 0, height: 0 };
        window.dispatchEvent(new Event('resize'));
      });
      expect(overlay()?.dataset.presenceX).toBeUndefined();
      expect(overlay()?.querySelector('.joy-presence-trail')).toBeFalsy();
      if (reduced) {
        expect(overlay()?.querySelector('[role="status"]')).not.toBeNull();
      } else {
        expect(overlay()?.querySelector('.joy-presence-logo')).toBeFalsy();
      }

      const recovered = { ...original, left: original.left + 90 };
      act(() => {
        fixture.rects[anchorSurface] = recovered;
        window.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(640);
      });
      expect(Number(overlay()?.dataset.presenceX)).toBeCloseTo(
        anchorPointForSurface(recovered, anchorSurface).x,
        0,
      );
      expect(document.activeElement).toBe(fixture.composerInput);
      expect([fixture.composerInput.selectionStart, fixture.composerInput.selectionEnd]).toEqual([
        2, 6,
      ]);
    },
  );

  it('settles a completed run if Composer disappears during the return flight', () => {
    vi.useFakeTimers();
    const fixture = makeWorkspaceFixture();
    const { store, overlay } = mountOverlay(fixture);
    act(() => {
      store.beginRun('run-1', 4);
      store.dispatch(event({ seq: 1, targetSurface: 'timeline' }));
    });
    act(() => vi.advanceTimersByTime(640));
    act(() => {
      store.dispatch(
        event({ seq: 2, kind: 'completed', phase: 'completed', targetSurface: 'composer' }),
      );
    });
    expect(overlay()?.dataset.presencePhase).toBe('returning');
    act(() => {
      fixture.rects.composer = { left: 0, top: 0, width: 0, height: 0 };
      window.dispatchEvent(new Event('resize'));
    });
    expect(overlay()).toBeNull();
    act(() => vi.advanceTimersByTime(140));
    expect(store.getState().status).toBe('idle');
    expect(overlay()).toBeNull();
  });

  it.each([false, true])(
    'rejects a pending same-run retry after a newer target (reduced motion %s)',
    (reduced) => {
      vi.useFakeTimers();
      const fixture = makeWorkspaceFixture('media', false);
      const { store } = mountOverlay(fixture, reduced);
      const clip = (id: string) => ({
        panelId: 'media' as const,
        sectionId: 'captions',
        entity: { kind: 'clip' as const, id },
      });
      act(() => {
        store.beginRun('run-1', 4);
        store.dispatch(
          event({
            seq: 1,
            operationKind: 'caption.setSegmentText',
            targetSurface: 'captions',
            targets: [clip('older')],
            autoOpenTarget: true,
          }),
        );
      });
      act(() => {
        store.dispatch(
          event({
            seq: 2,
            operationKind: 'caption.setSegmentTiming',
            targetSurface: 'captions',
            targets: [clip('newer')],
            autoOpenTarget: true,
          }),
        );
        // The store has advanced, but React has not committed the newer snapshot yet.
        vi.advanceTimersByTime(400);
      });
      expect(store.getState().seq).toBe(2);
      expect(store.getState().diagnostics).toHaveLength(0);
      expect(store.getState().targets).toEqual([clip('newer')]);
      act(() => vi.advanceTimersByTime(400));
      expect(store.getState().diagnostics).toHaveLength(1);
      expect(store.getState().diagnostics[0]?.operationKind).toBe('caption.setSegmentTiming');
    },
  );

  it('animates the real logo.png along validated targets, auto-opens hidden tabs, leaves the last opened tab open, preserves focus & selection, and returns home', () => {
    vi.useFakeTimers();
    const fixture = makeWorkspaceFixture('media', true);
    cleanupContainer = fixture.container;
    fixture.composerInput.focus();
    expect(document.activeElement).toBe(fixture.composerInput);

    const store = createAgentPresenceStore();
    const overlayHost = document.createElement('div');
    fixture.container.appendChild(overlayHost);
    activeRoot = createRoot(overlayHost);

    act(() => {
      activeRoot!.render(
        createElement(AgentPresenceOverlay, {
          store,
          rootRef: { current: fixture.container },
          onRevealSurface: fixture.revealSurface,
        }),
      );
    });

    act(() => {
      store.beginRun('run-flight', 1, 'proj-1');
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-flight',
        seq: 1,
        at: '2026-12-10T10:00:01.000Z',
        revision: 1,
        kind: 'activity',
        phase: 'inspecting',
        stepLabel: 'Trimming clip in Timeline',
        operationKind: 'timeline.trimClip',
        targetSurface: 'timeline',
        targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
        autoOpenTarget: true,
        canStop: true,
      });
    });

    const overlay = () => fixture.container.querySelector<HTMLElement>('.joy-presence-overlay');
    const logoImg = () => fixture.container.querySelector<HTMLImageElement>('.joy-moving-logo-img');

    expect(overlay()).not.toBeNull();
    expect(overlay()!.style.pointerEvents).toBe('none');
    expect(logoImg()!.getAttribute('src')).toBe('/assets/logo.png');
    expect(document.activeElement).toBe(fixture.composerInput);

    act(() => {
      vi.advanceTimersByTime(144);
    });
    const trail = overlay()!.querySelector<HTMLElement>('.joy-presence-trail')!;
    expect(trail.getAttribute('aria-hidden')).toBe('true');
    expect(parseFloat(trail.style.width)).toBeGreaterThan(0);
    expect(parseFloat(trail.style.width)).toBeLessThanOrEqual(144);

    act(() => {
      vi.advanceTimersByTime(166);
    });
    expect(overlay()!.querySelector('.joy-presence-trail')).toBeNull();
    const timelineAnchor = anchorPointForSurface(fixture.rects.timeline, 'timeline');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(timelineAnchor.x, -1);
    expect(Number(overlay()!.dataset.presenceY)).toBeCloseTo(timelineAnchor.y, -1);
    expect(overlay()!.dataset.presencePhase).toBe('arrived-wiggle');

    // Now target hidden Captions (starting from Assets/media): auto-opens tab & scrolls overflow without stealing focus.
    act(() => {
      vi.advanceTimersByTime(340);
    });
    act(() => {
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-flight',
        seq: 2,
        at: '2026-12-10T10:00:02.000Z',
        revision: 1,
        kind: 'activity',
        phase: 'applying',
        stepLabel: 'Updating caption text in Captions',
        operationKind: 'caption.setSegmentText',
        targetSurface: 'captions',
        targets: [{ panelId: 'media', sectionId: 'captions' }],
        autoOpenTarget: true,
        canStop: true,
      });
    });

    expect(fixture.revealSurface).toHaveBeenCalledWith('captions', {
      panelId: 'media',
      sectionId: 'captions',
    });
    expect(fixture.scrollIntoViewMock).toHaveBeenCalled();
    expect(fixture.getActiveTab()).toBe('captions');
    expect(document.activeElement).toBe(fixture.composerInput);

    act(() => {
      vi.advanceTimersByTime(320);
    });
    const captionsAnchor = anchorPointForSurface(fixture.rects.captions, 'captions');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(captionsAnchor.x, -1);
    expect(Number(overlay()!.dataset.presenceY)).toBeCloseTo(captionsAnchor.y, -1);

    // Move to Monitor and then hidden Inspector (flush React commit between dispatches).
    act(() => {
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-flight',
        seq: 3,
        at: '2026-12-10T10:00:03.000Z',
        revision: 1,
        kind: 'preview',
        phase: 'previewing',
        stepLabel: 'Verifying frame in Monitor',
        operationKind: 'render.preview',
        targetSurface: 'monitor',
        targets: [{ panelId: 'monitor', sectionId: 'preview' }],
        autoOpenTarget: true,
        canStop: true,
      });
    });
    act(() => {
      vi.advanceTimersByTime(320);
    });
    const monitorAnchor = anchorPointForSurface(fixture.rects.monitor, 'monitor');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(monitorAnchor.x, -1);

    act(() => {
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-flight',
        seq: 4,
        at: '2026-12-10T10:00:04.000Z',
        revision: 1,
        kind: 'activity',
        phase: 'applying',
        stepLabel: 'Setting keyframe in Inspector',
        operationKind: 'motion.setKeyframe',
        targetSurface: 'inspector',
        targets: [{ panelId: 'inspector', sectionId: 'visual' }],
        autoOpenTarget: true,
        canStop: true,
      });
    });
    act(() => {
      vi.advanceTimersByTime(350);
    });

    expect(fixture.getActiveTab()).toBe('inspector');
    const inspectorAnchor = anchorPointForSurface(fixture.rects.inspector, 'inspector');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(inspectorAnchor.x, -1);

    // Resize updates live target geometry cleanly.
    act(() => {
      vi.advanceTimersByTime(350);
      fixture.rects.inspector = { left: 740, top: 90, width: 280, height: 400 };
      window.dispatchEvent(new Event('resize'));
    });
    const resizedAnchor = anchorPointForSurface(fixture.rects.inspector, 'inspector');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(resizedAnchor.x, -1);
    expect(Number(overlay()!.dataset.presenceY)).toBeCloseTo(resizedAnchor.y, -1);

    // Run completes: logo returns smoothly to Composer and settles while leaving Inspector open.
    act(() => {
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-flight',
        seq: 5,
        at: '2026-12-10T10:00:05.000Z',
        revision: 1,
        kind: 'completed',
        phase: 'completed',
        stepLabel: 'Approved edits applied — returning to Joy Code',
        operationKind: 'run.complete',
        targetSurface: 'composer',
        targets: [{ panelId: 'agent', sectionId: 'composer' }],
        autoOpenTarget: false,
        canStop: false,
      });
    });
    act(() => {
      vi.advanceTimersByTime(280);
    });

    const composerAnchor = anchorPointForSurface(fixture.rects.composer, 'composer');
    expect(overlay()!.dataset.presencePhase).toBe('settled');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(composerAnchor.x, -1);
    expect(Number(overlay()!.dataset.presenceY)).toBeCloseTo(composerAnchor.y, -1);

    act(() => {
      vi.advanceTimersByTime(150);
    });

    expect(overlay()).toBeNull();
    expect(store.getState().status).toBe('idle');
    expect(fixture.getActiveTab()).toBe('inspector');
    expect(fixture.selectedClipIds).toEqual(['clip-hero-1', 'clip-hero-2']);
    expect(document.activeElement).toBe(fixture.composerInput);
  });

  it('returns the logo home cleanly on Stop cancellation and logs unavailable targets without fabricating (0, 0)', () => {
    vi.useFakeTimers();
    const fixture = makeWorkspaceFixture('media', false);
    cleanupContainer = fixture.container;

    const store = createAgentPresenceStore();
    const overlayHost = document.createElement('div');
    fixture.container.appendChild(overlayHost);
    activeRoot = createRoot(overlayHost);

    act(() => {
      activeRoot!.render(
        createElement(AgentPresenceOverlay, {
          store,
          rootRef: { current: fixture.container },
          onRevealSurface: fixture.revealSurface,
        }),
      );
    });

    // Attempt to visit unavailable Captions (mountCaptionsWhenOpened=false): must log diagnostic, never fly to (0,0).
    act(() => {
      store.beginRun('run-stop', 2, 'proj-1');
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-stop',
        seq: 1,
        at: '2026-12-10T10:01:00.000Z',
        revision: 2,
        kind: 'activity',
        phase: 'inspecting',
        stepLabel: 'Inspecting Captions',
        operationKind: 'caption.setSegmentText',
        targetSurface: 'captions',
        targets: [{ panelId: 'media', sectionId: 'captions' }],
        autoOpenTarget: true,
        canStop: true,
      });
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(store.getState().diagnostics).toHaveLength(1);
    expect(store.getState().diagnostics[0]).toMatchObject({
      surface: 'captions',
      code: 'unavailable',
    });
    expect(store.getState().visitedSurfaces).toEqual(['composer']);

    // Move to Monitor, then hit Stop mid-run.
    act(() => {
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-stop',
        seq: 3,
        at: '2026-12-10T10:01:01.000Z',
        revision: 2,
        kind: 'preview',
        phase: 'previewing',
        stepLabel: 'Previewing in Monitor',
        operationKind: 'render.preview',
        targetSurface: 'monitor',
        targets: [{ panelId: 'monitor', sectionId: 'preview' }],
        autoOpenTarget: true,
        canStop: true,
      });
    });
    act(() => {
      vi.advanceTimersByTime(310);
    });

    const overlay = () => fixture.container.querySelector<HTMLElement>('.joy-presence-overlay');
    const monitorAnchor = anchorPointForSurface(fixture.rects.monitor, 'monitor');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(monitorAnchor.x, -1);

    act(() => {
      store.dispatch({
        protocolVersion: 1,
        projectId: 'proj-1',
        runId: 'run-stop',
        seq: 4,
        at: '2026-12-10T10:01:02.000Z',
        revision: 2,
        kind: 'cancelled',
        phase: 'cancelled',
        stepLabel: 'Stopped Joy Code run — returning to composer',
        operationKind: 'run.cancel',
        targetSurface: 'composer',
        targets: [],
        autoOpenTarget: false,
        canStop: false,
      });
    });

    expect(overlay()!.dataset.presencePhase).toBe('returning');

    act(() => {
      vi.advanceTimersByTime(280);
    });
    const composerAnchor = anchorPointForSurface(fixture.rects.composer, 'composer');
    expect(overlay()!.dataset.presencePhase).toBe('settled');
    expect(Number(overlay()!.dataset.presenceX)).toBeCloseTo(composerAnchor.x, -1);

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(overlay()).toBeNull();
    expect(store.getState().status).toBe('idle');
  });

  it('matches real rendered PanelTab Dockview IDs and labels across Program Monitor, Create, Flow, Timeline, Inspector, and Captions', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    cleanupContainer = container;

    const tabsMount = document.createElement('div');
    container.appendChild(tabsMount);
    activeRoot = createRoot(tabsMount);

    const tabIds = ['agent', 'monitor', 'media', 'flow', 'timeline', 'inspector'] as const;
    const store = createAgentPresenceStore();

    act(() => {
      activeRoot!.render(
        createElement(
          'div',
          { className: 'tabs-strip' },
          ...tabIds.map((id) =>
            createElement(
              'div',
              { key: id, className: 'dv-tab dv-active-tab' },
              createElement(PanelTab, {
                ...({ api: { id } } as unknown as IDockviewPanelHeaderProps),
              }),
            ),
          ),
          createElement(
            'button',
            {
              type: 'button',
              role: 'tab',
              'data-feature-tool': 'captions',
              'aria-selected': 'true',
            },
            'Captions',
          ),
          createElement(AgentPresenceOverlay, { store, rootRef: { current: container } }),
        ),
      );
    });

    const tabRects: Record<string, { left: number; top: number; width: number; height: number }> = {
      agent: { left: 900, top: 8, width: 88, height: 28 },
      monitor: { left: 320, top: 8, width: 120, height: 28 },
      media: { left: 40, top: 8, width: 88, height: 28 },
      flow: { left: 160, top: 8, width: 88, height: 28 },
      timeline: { left: 480, top: 8, width: 88, height: 28 },
      inspector: { left: 680, top: 8, width: 88, height: 28 },
    };

    for (const id of tabIds) {
      const el = container.querySelector<HTMLElement>(`.panel-tab[data-panel-id="${id}"]`);
      expect(el, `PanelTab for ${id}`).not.toBeNull();
      const scrollSpy = vi.fn();
      el!.scrollIntoView = scrollSpy;
      const r = tabRects[id]!;
      el!.getBoundingClientRect = () => ({
        ...r,
        right: r.left + r.width,
        bottom: r.top + r.height,
        x: r.left,
        y: r.top,
        toJSON: () => r,
      });
    }
    const captionsBtn = container.querySelector<HTMLElement>(
      'button[data-feature-tool="captions"]',
    )!;
    const captionsScrollSpy = vi.fn();
    captionsBtn.scrollIntoView = captionsScrollSpy;
    captionsBtn.getBoundingClientRect = () => ({
      left: 120,
      top: 44,
      width: 90,
      height: 28,
      right: 210,
      bottom: 72,
      x: 120,
      y: 44,
      toJSON: () => ({}),
    });

    expect(
      container.querySelector('.panel-tab[data-panel-id="monitor"]')?.getAttribute('aria-label'),
    ).toBe('Program Monitor');
    expect(
      container.querySelector('.panel-tab[data-panel-id="media"]')?.getAttribute('aria-label'),
    ).toBe('Create');
    expect(
      container.querySelector('.panel-tab[data-panel-id="flow"]')?.getAttribute('aria-label'),
    ).toBe('Flow');

    for (const [surface, expectedLeft] of [
      ['monitor', 320],
      ['media', 40],
      ['flow', 160],
      ['timeline', 480],
      ['inspector', 680],
      ['captions', 120],
    ] as const) {
      const resolved = resolveSemanticSurfaceAnchor(container, surface);
      expect(resolved.verified).toBe(true);
      if (resolved.verified) {
        expect(resolved.rect.left).toBe(expectedLeft);
      }
      expect(scrollOverflowTargetTabIntoView(container, surface)).toBe(true);
    }
    expect(captionsScrollSpy).toHaveBeenCalled();
  });
});
