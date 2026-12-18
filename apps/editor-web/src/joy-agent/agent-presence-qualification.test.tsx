// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentPresenceStore } from '../agent-presence.js';
import { AgentPresenceOverlay } from '../AgentPresenceOverlay.js';
import {
  createPresenceGeometryObserver,
  resolveScopedPresenceAnchor,
  resolveSemanticSurfaceAnchor,
  resolveWorkingDrawerTarget,
  type ActivePresenceScope,
} from '../agent-presence-flight.js';
import {
  evaluatePresenceQualificationMatrix,
  resolveScopedEntitySelectors,
} from '../agent-surface-specs.js';
import {
  guardPresenceTargetAdmission,
  resolveValidatedOperationDispatch,
} from '../agent-ui-targets.js';
import { createJoyAgentPresenceBridge } from './presence-dispatch-bridge.js';
import {
  createJoyAgentLiveActivityTracker,
  scopedTargetRefKey,
  type JoyAgentRunTargetSurface,
  type JoyAgentScopedTargetRef,
} from './run-events.js';

function setRect(
  el: HTMLElement,
  rect: { left: number; top: number; width: number; height: number },
) {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  });
}

describe('6E-01 & 6E-05: Scoped presence target contract and workspace qualification suite', () => {
  let workspace: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    workspace = document.createElement('div');
    document.body.append(workspace);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    workspace?.remove();
    root = null;
    workspace = null;
    vi.restoreAllMocks();
  });

  it('6E-01: distinguishes exact data-clip-id and disjoint track-header vs track-lane selectors and ignores hidden duplicates', () => {
    expect(resolveScopedEntitySelectors({ kind: 'clip', id: 'clip-1' })).toEqual([
      '[data-clip-id="clip-1"]',
    ]);
    expect(resolveScopedEntitySelectors({ kind: 'track-header', id: 'track-v1' })).toContain(
      '.timeline-track-header[data-track-id="track-v1"]',
    );
    expect(resolveScopedEntitySelectors({ kind: 'track-lane', id: 'track-v1' })).toContain(
      '.timeline-track-lane[data-track-id="track-v1"]',
    );

    const dock = document.createElement('div');
    dock.dataset.dockId = 'dock-main';
    const timeline = document.createElement('div');
    timeline.dataset.joySurface = 'timeline';
    setRect(timeline, { left: 0, top: 400, width: 900, height: 240 });

    // Hidden duplicate clip alongside real visible clip -> MUST resolve ONLY visible clip!
    const hiddenClip = document.createElement('div');
    hiddenClip.dataset.clipId = 'clip-intro';
    hiddenClip.style.display = 'none';
    setRect(hiddenClip, { left: 10, top: 410, width: 100, height: 32 });

    const visibleClip = document.createElement('div');
    visibleClip.dataset.clipId = 'clip-intro';
    setRect(visibleClip, { left: 120, top: 450, width: 180, height: 36 });

    // Track header & track lane share identical data-track-id="track-v1" -> MUST NEVER collide!
    const trackHeader = document.createElement('div');
    trackHeader.className = 'timeline-track-header';
    trackHeader.dataset.trackId = 'track-v1';
    setRect(trackHeader, { left: 0, top: 450, width: 110, height: 36 });

    const trackLane = document.createElement('div');
    trackLane.className = 'timeline-track-lane';
    trackLane.dataset.trackId = 'track-v1';
    setRect(trackLane, { left: 110, top: 450, width: 790, height: 36 });

    timeline.append(hiddenClip, visibleClip, trackHeader, trackLane);
    dock.append(timeline);
    workspace!.append(dock);

    const activeScope: ActivePresenceScope = {
      projectId: 'proj-1',
      projectGeneration: 'gen-2',
      activeDockId: 'dock-main',
      compositionId: 'comp-main',
      occurrencePath: ['root'],
    };

    const clipRef: JoyAgentScopedTargetRef = {
      ...activeScope,
      surface: 'timeline',
      entity: { kind: 'clip', id: 'clip-intro' },
    };
    const clipRes = resolveScopedPresenceAnchor(workspace, clipRef, activeScope);
    expect(clipRes.verified).toBe(true);
    expect(clipRes.match).toBe('entity');
    if (clipRes.verified) {
      expect(clipRes.element).toBe(visibleClip);
    }

    const headerRes = resolveScopedPresenceAnchor(
      workspace,
      { ...activeScope, surface: 'timeline', entity: { kind: 'track-header', id: 'track-v1' } },
      activeScope,
    );
    expect(headerRes.verified).toBe(true);
    if (headerRes.verified) expect(headerRes.element).toBe(trackHeader);

    const laneRes = resolveScopedPresenceAnchor(
      workspace,
      { ...activeScope, surface: 'timeline', entity: { kind: 'track-lane', id: 'track-v1' } },
      activeScope,
    );
    expect(laneRes.verified).toBe(true);
    if (laneRes.verified) expect(laneRes.element).toBe(trackLane);

    // Stale projectGeneration or different occurrencePath MUST fail closed.
    const staleGen = resolveScopedPresenceAnchor(
      workspace,
      { ...clipRef, projectGeneration: 'gen-1' },
      activeScope,
    );
    expect(staleGen.verified).toBe(false);
    expect(scopedTargetRefKey(clipRef)).not.toBe(
      scopedTargetRefKey({ ...clipRef, occurrencePath: ['root', 'nested-1'] }),
    );
  });

  it('6E-01: admits only validated tool starts / committed operations and rejects speculative args, replay, and unseen targets', () => {
    const snapshot = {
      clipIds: ['clip-1'],
      trackIds: ['track-1'],
      assetIds: ['asset-1'],
      propertyKeys: ['exposure'],
      sceneIds: ['scene-1'],
    };

    expect(
      resolveValidatedOperationDispatch({
        source: 'host-tool',
        origin: 'speculative-plan',
        toolName: 'read_timeline',
        snapshot,
      }).accepted,
    ).toBe(false);

    expect(
      resolveValidatedOperationDispatch({
        source: 'transcript-replay',
        toolName: 'read_timeline',
        snapshot,
      }).accepted,
    ).toBe(false);

    expect(
      guardPresenceTargetAdmission({
        origin: 'validated-tool-start',
        scopedTarget: {
          projectId: 'p1',
          projectGeneration: 'g1',
          activeDockId: 'd1',
          surface: 'timeline',
          compositionId: 'c1',
          occurrencePath: ['root'],
          entity: { kind: 'clip', id: 'clip-unseen' },
        },
        snapshot,
      }).admitted,
    ).toBe(false);

    expect(
      resolveValidatedOperationDispatch({
        source: 'host-tool',
        origin: 'validated-tool-start',
        toolName: 'read_timeline',
        entityIds: ['clip-1'],
        snapshot,
      }).accepted,
    ).toBe(true);
  });

  it('6E-05: handles detached composer, concurrent reads, two superseding runs, virtualization, high DPI, zero post-disposal callbacks, and zero Monitor transform mutation', async () => {
    // 1. Detached composer fails closed with unavailable diagnostic and never fabricates (0,0).
    const detachedComposer = resolveSemanticSurfaceAnchor(workspace, 'composer');
    expect(detachedComposer.verified).toBe(false);
    if (!detachedComposer.verified) {
      expect(detachedComposer.diagnosticCode).toBe('unavailable');
    }

    // 2. Concurrent reads and two runs: Run 1 late events cannot hijack Run 2!
    const store = createAgentPresenceStore();
    const tracker = createJoyAgentLiveActivityTracker('proj-1');
    const bridge1 = createJoyAgentPresenceBridge({
      projectId: 'proj-1',
      runId: 'run-1',
      store,
      tracker,
    });
    bridge1.begin(1);
    bridge1.emitActivity({
      revision: 1,
      phase: 'inspecting',
      stepLabel: 'Reading timeline',
      operationKind: 'tool.read_timeline',
      targetSurface: 'timeline',
      origin: 'validated-tool-start',
    });
    bridge1.emitActivity({
      revision: 1,
      phase: 'inspecting',
      stepLabel: 'Reading inspector',
      operationKind: 'tool.read_inspector',
      targetSurface: 'inspector',
      origin: 'validated-tool-start',
    });
    expect(store.getState().targetSurface).toBe('inspector');

    const bridge2 = createJoyAgentPresenceBridge({
      projectId: 'proj-1',
      runId: 'run-2',
      store,
      tracker,
    });
    bridge2.begin(2);
    bridge2.emitActivity({
      revision: 2,
      phase: 'inspecting',
      stepLabel: 'Reading monitor',
      operationKind: 'tool.media_frames',
      targetSurface: 'monitor',
      origin: 'validated-tool-start',
    });
    // Late event from bridge1 must be dropped because bridge2 owns the store now.
    bridge1.emitActivity({
      revision: 1,
      phase: 'inspecting',
      stepLabel: 'Stale run-1 read',
      operationKind: 'tool.read_assets',
      targetSurface: 'media',
      origin: 'validated-tool-start',
    });
    expect(store.getState().runId).toBe('run-2');
    expect(store.getState().targetSurface).toBe('monitor');

    // 3. Geometry observer: virtualization + DPI + zero post-disposal callbacks.
    const onFrame = vi.fn();
    let externalListener: (() => void) | undefined;
    const rafQueue: FrameRequestCallback[] = [];
    const fakeWin = {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      devicePixelRatio: 2,
      matchMedia: vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    } as unknown as Window;

    const observer = createPresenceGeometryObserver({
      root: workspace,
      onFrame,
      win: fakeWin,
      subscribeExternal: (listener) => {
        externalListener = listener;
        return () => {
          externalListener = undefined;
        };
      },
    });
    expect(observer.activeSubscriptionCount()).toBeGreaterThan(0);

    // Virtualization burst: many schedules coalesce into 1 rAF callback.
    observer.schedule();
    observer.schedule();
    externalListener?.();
    expect(rafQueue.length).toBe(1);
    rafQueue.shift()?.(16);
    expect(onFrame).toHaveBeenCalledTimes(1);

    // After dispose: 0 active subscriptions and 0 post-disposal callbacks!
    observer.dispose();
    expect(observer.activeSubscriptionCount()).toBe(0);
    observer.schedule();
    expect(rafQueue.length).toBe(0);
    expect(onFrame).toHaveBeenCalledTimes(1);

    // 4. Zero Program Monitor transform mutation when AgentPresenceOverlay renders over Monitor.
    const monitorEl = document.createElement('div');
    monitorEl.dataset.joySurface = 'monitor';
    monitorEl.style.transform = 'scale(1)';
    monitorEl.setAttribute('data-monitor-stage', 'true');
    setRect(monitorEl, { left: 260, top: 40, width: 640, height: 360 });
    const overlayHost = document.createElement('div');
    workspace!.append(monitorEl, overlayHost);

    root = createRoot(overlayHost);
    await act(async () => {
      root?.render(<AgentPresenceOverlay store={store} rootRef={{ current: workspace }} />);
    });
    expect(monitorEl.style.transform).toBe('scale(1)');
    expect(monitorEl.getAttribute('data-monitor-stage')).toBe('true');

    // 5. Explicit unqualified reporting for missing migrated surfaces (never silent pass).
    const surfaces: readonly JoyAgentRunTargetSurface[] = [
      'composer',
      'timeline',
      'captions',
      'inspector',
      'effects',
      'media',
      'monitor',
      'scene3d',
    ];
    const report = evaluatePresenceQualificationMatrix(surfaces, (surface) =>
      resolveWorkingDrawerTarget(workspace, surface),
    );
    expect(report.allQualified).toBe(false);
    expect(report.qualifiedCount).toBe(1); // Only monitor is mounted above
    expect(report.unqualifiedCount).toBe(7);
    expect(report.entries.find((e) => e.surface === 'monitor')?.status).toBe('qualified');
    expect(report.entries.find((e) => e.surface === 'scene3d')?.status).toBe('unqualified');
  });
});
