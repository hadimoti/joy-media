// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import * as agentPanel from './AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { createAgentPreviewStore } from './agent-preview-store.js';
import { AgentPresenceOverlay } from './AgentPresenceOverlay.js';
import { anchorPointForSurface } from './agent-presence-flight.js';
import { createAgentPresenceStore, type JoyAgentPresenceEvent } from './agent-presence.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import type { JoyAgentEngineClient, JoyAgentRunHost } from './joy-agent/engine-client.js';
import type { ByokSessionStatus } from './joy-agent/protocol.js';
import {
  createJoyAgentPresenceBridge,
  instrumentJoyAgentHostRpcMethods,
} from './joy-agent/presence-dispatch-bridge.js';
import { createJoyAgentLiveActivityTracker } from './joy-agent/run-events.js';
import type { HostRpcHandlerContext, HostRpcMethod, HostRpcMethods } from './joy-agent/host-rpc.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const panelSource = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), 'AgentPanel.tsx'),
  'utf8',
);

describe('AgentPanel durable execution boundary', () => {
  it('keeps the pre-receipt deterministic recipe executor permanently disabled', () => {
    expect(agentPanel.legacyRecipeExecutionEnabled()).toBe(false);
  });
});

describe('run-scoped presence handoff', () => {
  it('does not let an older completion timer clear a newer completed run', () => {
    expect(panelSource).toMatch(
      /window\.setTimeout\(\s*\(\)\s*=>\s*agentPresenceStore\?\.completeHandoff\(completedRunId\),\s*1200,?\s*\)/,
    );
    const store = createAgentPresenceStore();
    const completed = (runId: string): JoyAgentPresenceEvent => ({
      protocolVersion: 1,
      runId,
      seq: 0,
      at: '2026-12-03T00:00:00.000Z',
      revision: 1,
      kind: 'completed',
      phase: 'completed',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
    });

    store.beginRun('run-a', 1);
    store.dispatch(completed('run-a'));
    const finishRunA = () => store.completeHandoff('run-a');

    store.beginRun('run-b', 1);
    store.dispatch(completed('run-b'));
    const runBState = store.getState();
    finishRunA();

    expect(store.getState()).toBe(runBState);
    expect(store.getState().runId).toBe('run-b');
    expect(store.getState().status).toBe('completed');
    expect(store.getState().terminalTarget).toEqual({ panelId: 'timeline', sectionId: 'timeline' });
  });
});

describe('noEditsAppliedFailureMessage', () => {
  it('appends a no-edits-applied sentence to an Error message', () => {
    const result = agentPanel.noEditsAppliedFailureMessage(
      new Error('Provider returned 503.'),
      'The run failed safely.',
    );
    expect(result).toMatch(/no edits?\s+(?:were\s+)?applied/i);
    expect(result).toContain('Provider returned 503.');
    expect(result).not.toContain('The run failed safely.');
  });

  it('returns the supplied fallback when the argument is not an Error', () => {
    const result = agentPanel.noEditsAppliedFailureMessage(
      'plain string',
      'The run failed safely.',
    );
    expect(result).toMatch(/no edits?\s+(?:were\s+)?applied/i);
    expect(result).toContain('The run failed safely.');
  });
});

describe('AgentPanel stop cancellation messaging', () => {
  it('does not target a run that remains only in terminal presence and lifecycle state', () => {
    expect(
      agentPanel.selectActiveJoyAgentRunId(
        'completed-run',
        { runId: 'completed-run', status: 'completed' },
        { scope: { runId: 'completed-run' }, state: 'completed' },
      ),
    ).toBeUndefined();
  });

  it('accepts Stop only for the exact run ID and rejects absent or replaced IDs', () => {
    expect(agentPanel.isExpectedJoyAgentRun('run-a', 'run-a')).toBe(true);
    expect(agentPanel.isExpectedJoyAgentRun('run-a', 'run-b')).toBe(false);
    expect(agentPanel.isExpectedJoyAgentRun(undefined, 'run-a')).toBe(false);
    expect(agentPanel.isExpectedJoyAgentRun('run-a', undefined)).toBe(false);
  });

  it('uses the active presence run when the stored agent id belongs to a completed run', () => {
    expect(
      agentPanel.selectActiveJoyAgentRunId(
        'completed-run',
        { runId: 'active-run', status: 'active' },
        { scope: { runId: 'completed-run' }, state: 'completed' },
      ),
    ).toBe('active-run');
  });

  it('prefers the new active run over a stale id when its lifecycle has moved on', () => {
    expect(
      agentPanel.selectActiveJoyAgentRunId(
        'completed-run',
        { runId: 'active-run', status: 'active' },
        { scope: { runId: 'active-run' }, state: 'inspecting' },
      ),
    ).toBe('active-run');
  });

  it('prefers the active presence run over a stale id before lifecycle state exists', () => {
    expect(
      agentPanel.selectActiveJoyAgentRunId(
        'completed-run',
        { runId: 'active-run', status: 'active' },
        undefined,
      ),
    ).toBe('active-run');
  });

  it('does not resurrect an older id after a later run has completed', () => {
    expect(
      agentPanel.selectActiveJoyAgentRunId(
        'older-run',
        { runId: 'newer-run', status: 'completed' },
        { scope: { runId: 'newer-run' }, state: 'completed' },
      ),
    ).toBeUndefined();
  });

  it('does not select a stored id when presence is idle without an active lifecycle', () => {
    expect(
      agentPanel.selectActiveJoyAgentRunId(
        'stale-run',
        { runId: undefined, status: 'idle' },
        undefined,
      ),
    ).toBeUndefined();
  });

  it('keeps the current run stoppable during presence warm-up', () => {
    expect(
      agentPanel.selectActiveJoyAgentRunId(
        'starting-run',
        { runId: 'starting-run', status: 'idle' },
        undefined,
      ),
    ).toBe('starting-run');
  });

  it('keeps Stop confirmation immediate because cancelling revokes the async event stream', () => {
    expect(panelSource).toContain(
      "appendMessage(activeThread.id, 'assistant', 'JOY run cancelled.');",
    );
    expect(panelSource).toContain(
      "if (event.phase === 'cancelled')\n              appendMessage(threadId, 'assistant', 'JOY run cancelled. No edits were applied.');",
    );
  });

  it('rejects a pending proposal before reaching engine cancellation', () => {
    const pendingStopStart = panelSource.indexOf('function stopActiveRun(');
    const runCancellationStart = panelSource.indexOf(
      'if (!cancelRecipeInvocation(expectedRunId))',
      pendingStopStart,
    );
    const pendingStop = panelSource.slice(pendingStopStart, runCancellationStart);

    expect(pendingStopStart).toBeGreaterThanOrEqual(0);
    expect(runCancellationStart).toBeGreaterThan(pendingStopStart);
    expect(pendingStop).toContain('setPending(undefined);');
    expect(pendingStop).toContain('clearAgentPreviewForSourceRun(pending.runId);');
    expect(pendingStop).toContain('return;');
    expect(pendingStop).toContain(
      'isExpectedJoyAgentRun(expectedRunId, pending?.runId ?? activeRunId)',
    );
  });

  it('validates a menu Stop against the current active run before cancelling', () => {
    expect(panelSource).toContain('stopFromMenu(command.runId)');
    expect(panelSource).toContain(
      'isExpectedJoyAgentRun(expectedRunId, pending?.runId ?? activeRunId)',
    );
    expect(panelSource.replace(/\s+/gu, ' ')).toContain(
      'const stopActionActive = (liveAgentBusy && activeRunId !== undefined) || acpBusyOnThread;',
    );
    const actionBinding = panelSource.match(/data-agent-action=\{([^}]+)\}/u)?.[1];
    expect(actionBinding?.replace(/\s+/gu, ' ').trim()).toBe(
      "stopActionActive ? 'stop' : 'submit'",
    );
    expect(panelSource).not.toContain('Live engine activity');
  });
});

function installMatchMediaMock(initialReduced: boolean) {
  let reduced = initialReduced;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) =>
      ({
        matches: query.includes('prefers-reduced-motion: reduce') ? reduced : false,
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
          listeners.add(listener);
        },
        removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
          listeners.delete(listener);
        },
        addListener: (listener: (event: MediaQueryListEvent) => void) => {
          listeners.add(listener);
        },
        removeListener: (listener: (event: MediaQueryListEvent) => void) => {
          listeners.delete(listener);
        },
        dispatchEvent: () => true,
      }) as MediaQueryList,
  });

  return {
    setReduced(next: boolean) {
      reduced = next;
      const event = {
        matches: next,
        media: '(prefers-reduced-motion: reduce)',
      } as MediaQueryListEvent;
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

function makeReducedMotionWorkspace() {
  const container = document.createElement('div');
  document.body.appendChild(container);

  const composerDock = document.createElement('div');
  composerDock.className = 'joy-code-compose-dock';
  const composerInput = document.createElement('textarea');
  composerInput.setAttribute('aria-label', 'Message Joy Code');
  composerDock.appendChild(composerInput);

  const captionsPanel = document.createElement('div');
  captionsPanel.className = 'captions-panel';
  const monitorPanel = document.createElement('div');
  monitorPanel.className = 'monitor-panel';
  const inspectorPanel = document.createElement('div');
  inspectorPanel.className = 'inspector-panel';

  const composerRect = { left: 900, top: 640, width: 320, height: 120 };
  const panelRects: Record<string, { left: number; top: number; width: number; height: number }> = {
    composer: composerRect,
    captions: { left: 20, top: 60, width: 260, height: 340 },
    monitor: { left: 320, top: 60, width: 540, height: 340 },
    inspector: { left: 680, top: 60, width: 240, height: 340 },
  };
  let activeTab = 'media';

  const bindRect = (el: HTMLElement, key: keyof typeof panelRects) => {
    el.getBoundingClientRect = () => {
      const active =
        key === 'composer' || key === 'monitor' || activeTab === key
          ? panelRects[key]!
          : { left: 0, top: 0, width: 0, height: 0 };
      return {
        ...active,
        right: active.left + active.width,
        bottom: active.top + active.height,
        x: active.left,
        y: active.top,
        toJSON: () => active,
      };
    };
  };

  bindRect(composerDock, 'composer');
  bindRect(monitorPanel, 'monitor');
  bindRect(captionsPanel, 'captions');
  bindRect(inspectorPanel, 'inspector');

  container.append(composerDock, monitorPanel, inspectorPanel);
  const revealSurface = vi.fn((surface: string) => {
    activeTab = surface;
    if (surface === 'captions' && !captionsPanel.isConnected) {
      container.appendChild(captionsPanel);
    }
  });

  return {
    container,
    composerInput,
    composerRect,
    revealSurface,
    getActiveTab: () => activeTab,
  };
}

describe('reduced-motion stationary presence & multi-run/project fencing (AI-03-T3)', () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    if (root !== null) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (host !== null) {
      host.remove();
      host = null;
    }
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps stationary accessible status at composer under prefers-reduced-motion: reduce while auto-opening targets and preserving focus', () => {
    vi.useFakeTimers();
    installMatchMediaMock(true);
    const workspace = makeReducedMotionWorkspace();
    host = workspace.container;
    workspace.composerInput.focus();

    const store = createAgentPresenceStore();
    const overlayMount = document.createElement('div');
    workspace.container.appendChild(overlayMount);
    root = createRoot(overlayMount);

    act(() => {
      root!.render(
        createElement(AgentPresenceOverlay, {
          store,
          rootRef: { current: workspace.container },
          onRevealSurface: workspace.revealSurface,
        }),
      );
    });

    const tracker = createJoyAgentLiveActivityTracker('proj-rm');
    const bridge = createJoyAgentPresenceBridge({
      projectId: 'proj-rm',
      runId: 'run-rm-1',
      store,
      tracker,
    });

    act(() => {
      bridge.begin(1, '2026-12-10T11:00:00.000Z');
      bridge.emitValidatedOperations({
        source: 'active-dispatch',
        phase: 'applying',
        revision: 1,
        at: '2026-12-10T11:00:01.000Z',
        operations: [{ kind: 'caption.setSegmentText', captionClipId: 'clip-1' }],
      });
    });

    const overlay = workspace.container.querySelector<HTMLElement>('.joy-presence-overlay')!;
    const status = overlay.querySelector<HTMLElement>('[role="status"]')!;
    const composerAnchor = anchorPointForSurface(workspace.composerRect, 'composer');

    expect(overlay.dataset.presenceMode).toBe('reduced-stationary');
    expect(overlay.dataset.presencePhase).toBe('reduced-stationary');
    expect(overlay.querySelector('.is-arrived-wiggle')).toBeNull();
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toContain('Captions');
    expect(Number(overlay.dataset.presenceX)).toBeCloseTo(composerAnchor.x, 0);
    expect(Number(overlay.dataset.presenceY)).toBeCloseTo(composerAnchor.y, 0);
    expect(workspace.revealSurface).toHaveBeenCalledWith('captions', expect.anything());
    expect(workspace.getActiveTab()).toBe('captions');
    expect(document.activeElement).toBe(workspace.composerInput);

    // Move to Inspector and complete without spatial flight motion.
    act(() => {
      bridge.emitValidatedOperations({
        source: 'committed-operation',
        phase: 'applying',
        revision: 1,
        at: '2026-12-10T11:00:02.000Z',
        operations: [
          { kind: 'motion.setKeyframe', binding: { ownerId: 'clip-1', propertyId: 'x' } },
        ],
      });
    });

    expect(status.textContent).toContain('Inspector');
    expect(Number(overlay.dataset.presenceX)).toBeCloseTo(composerAnchor.x, 0);
    expect(workspace.getActiveTab()).toBe('inspector');

    act(() => {
      bridge.emitTerminal({
        status: 'completed',
        revision: 1,
        at: '2026-12-10T11:00:03.000Z',
      });
    });
    act(() => {
      vi.advanceTimersByTime(220);
    });

    expect(workspace.container.querySelector('.joy-presence-overlay')).toBeNull();
    expect(store.getState().status).toBe('idle');
    expect(workspace.getActiveTab()).toBe('inspector');
  });

  it('fences interleaved runs, uncommitted validate_proposal, Stop/error/restart, and cancels all timers/RAFs on project switch', () => {
    vi.useFakeTimers();
    installMatchMediaMock(false);
    const workspace = makeReducedMotionWorkspace();
    host = workspace.container;

    const activeTimeouts = new Set<number>();
    const activeRafs = new Set<number>();
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCancelRaf = window.cancelAnimationFrame.bind(window);

    vi.spyOn(window, 'setTimeout').mockImplementation(((cb: TimerHandler, delay?: number) => {
      const id = origSetTimeout(() => {
        activeTimeouts.delete(id);
        if (typeof cb === 'function') cb();
      }, delay);
      activeTimeouts.add(id);
      return id;
    }) as typeof window.setTimeout);
    vi.spyOn(window, 'clearTimeout').mockImplementation(((id?: number) => {
      if (id !== undefined) activeTimeouts.delete(id);
      origClearTimeout(id);
    }) as typeof window.clearTimeout);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(((cb: FrameRequestCallback) => {
      const id = origRaf((ts) => {
        activeRafs.delete(id);
        cb(ts);
      });
      activeRafs.add(id);
      return id;
    }) as typeof window.requestAnimationFrame);
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      activeRafs.delete(id);
      origCancelRaf(id);
    });

    const store = createAgentPresenceStore();
    const tracker = createJoyAgentLiveActivityTracker('proj-alpha');
    const overlayMount = document.createElement('div');
    workspace.container.appendChild(overlayMount);
    root = createRoot(overlayMount);

    act(() => {
      root!.render(
        createElement(AgentPresenceOverlay, {
          store,
          rootRef: { current: workspace.container },
          onRevealSurface: workspace.revealSurface,
        }),
      );
    });

    const bridgeA = createJoyAgentPresenceBridge({
      projectId: 'proj-alpha',
      runId: 'run-alpha-1',
      store,
      tracker,
    });
    const fakeMethods = {
      validate_proposal: {
        parseArgs: (v: unknown) => v,
        execute: async () => ({ ok: true }),
        parseResult: (v: unknown) => v,
      },
      media_transcript: {
        parseArgs: (v: unknown) => v,
        execute: async () => ({ ok: true }),
        parseResult: (v: unknown) => v,
      },
    } as unknown as HostRpcMethods;

    let currentRunId = 'run-alpha-1';
    const instrumented = instrumentJoyAgentHostRpcMethods(fakeMethods, {
      bridge: bridgeA,
      getRevision: () => 5,
      isRunCurrent: () => currentRunId === 'run-alpha-1',
    });

    // validate_proposal stays on composer & never auto-opens Captions.
    act(() => {
      bridgeA.begin(5, '2026-12-10T12:00:00.000Z');
      void instrumented.validate_proposal!.execute(
        {},
        {
          requestId: 'req-1',
          deadlineAt: Date.now() + 5000,
          run: { runId: 'run-alpha-1', epoch: 1 },
          signal: new AbortController().signal,
        },
      );
    });
    expect(store.getState().targetSurface).toBe('composer');
    expect(workspace.revealSurface).not.toHaveBeenCalled();

    // Validated media_transcript auto-opens Captions cleanly.
    act(() => {
      void instrumented.media_transcript!.execute(
        {},
        {
          requestId: 'req-2',
          deadlineAt: Date.now() + 5000,
          run: { runId: 'run-alpha-1', epoch: 1 },
          signal: new AbortController().signal,
        },
      );
    });
    expect(store.getState().targetSurface).toBe('captions');
    expect(workspace.getActiveTab()).toBe('captions');
    expect(activeRafs.size).toBeGreaterThan(0);

    // Interleave stale older run / different project -> completely fenced out.
    const bridgeStaleProject = createJoyAgentPresenceBridge({
      projectId: 'proj-beta',
      runId: 'run-beta-99',
      store,
    });
    act(() => {
      bridgeStaleProject.emitPreviewRender({ revision: 9 });
    });
    expect(store.getState().runId).toBe('run-alpha-1');
    expect(store.getState().projectId).toBe('proj-alpha');
    expect(store.getState().targetSurface).toBe('captions');

    // Switch project while RAF/timers are live -> resets presence & cancels EVERY active timer/RAF!
    currentRunId = 'run-alpha-stopped';
    act(() => {
      store.resetForProjectSwitch('proj-beta');
      tracker.resetForProjectSwitch('proj-beta');
    });

    expect(workspace.container.querySelector('.joy-presence-overlay')).toBeNull();
    expect(store.getState().projectId).toBe('proj-beta');
    expect(store.getState().status).toBe('idle');
    expect(activeRafs.size).toBe(0);
    expect(activeTimeouts.size).toBe(0);

    // Restart clean run on proj-beta and fail terminally -> returns home & settles cleanly with 0 leaks.
    const bridgeB = createJoyAgentPresenceBridge({
      projectId: 'proj-beta',
      runId: 'run-beta-1',
      store,
      tracker,
    });
    act(() => {
      bridgeB.begin(1, '2026-12-10T12:01:00.000Z');
      bridgeB.emitPreviewRender({ revision: 1, at: '2026-12-10T12:01:01.000Z' });
    });
    act(() => {
      vi.advanceTimersByTime(310);
    });
    act(() => {
      bridgeB.emitTerminal({
        status: 'failed',
        revision: 1,
        at: '2026-12-10T12:01:02.000Z',
        errorCode: 'JOY_AGENT_TIMEOUT',
      });
    });
    act(() => {
      vi.advanceTimersByTime(450);
    });

    expect(workspace.container.querySelector('.joy-presence-overlay')).toBeNull();
    expect(store.getState().status).toBe('idle');
    expect(store.getState().projectId).toBe('proj-beta');
    expect(activeRafs.size).toBe(0);
    expect(activeTimeouts.size).toBe(0);
  });

  it('survives EditorSession revision bump on real AgentPanel multi-target commit, steps targets sequentially, and animates return home on complete & cancel', async () => {
    vi.useFakeTimers();
    installMatchMediaMock(false);
    Element.prototype.scrollIntoView = vi.fn();

    const memoryStorage = (withDualLens = false) => {
      const map = new Map<string, string>();
      if (withDualLens) map.set(DUAL_LENS_FLAG_KEY, 'on');
      return {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => map.set(key, value),
        removeItem: (key: string) => map.delete(key),
      };
    };

    const baseProject = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(true), baseProject, INITIAL_EDITOR_PROJECT);
    const initialRevision = session.projectRevisionId;

    const rootComp =
      session.timelineProject.compositions[session.timelineProject.rootCompositionId]!;
    const targetTrack = rootComp.tracks.find((t) => t.clips.length > 0)!;
    const targetClip = targetTrack.clips[0]!;

    const workspace = makeReducedMotionWorkspace();
    host = workspace.container;
    const timelineEl = document.createElement('div');
    timelineEl.className = 'timeline-panel';
    timelineEl.getBoundingClientRect = () => ({
      left: 40,
      top: 460,
      width: 600,
      height: 220,
      right: 640,
      bottom: 680,
      x: 40,
      y: 460,
      toJSON: () => ({}),
    });
    workspace.container.appendChild(timelineEl);

    const store = createAgentPresenceStore();
    const resetSpy = vi.spyOn(store, 'resetForProjectSwitch');
    const previewStore = createAgentPreviewStore();
    const storage = memoryStorage(true);
    const status: ByokSessionStatus = {
      provider: 'openai-compatible',
      modelId: 'gpt-test',
      capability: 'tool-loop',
    };

    let stageMode: 'approve' | 'stop' = 'approve';
    const fakeClient = {
      getStatus: () => status,
      getMediaCapabilities: () => undefined,
      cancel: vi.fn(async () => undefined),
      startRun: (request: { readonly runId?: string }, runHost?: JoyAgentRunHost) => {
        const runId = request.runId ?? 'run-real-panel-1';
        const iterator = (async function* () {
          await Promise.resolve();
          yield {
            protocolVersion: 1,
            runId,
            runEpoch: 1,
            seq: 1,
            at: new Date().toISOString(),
            phase: 'planning',
          };
          if (stageMode === 'stop') {
            await new Promise<void>(() => undefined);
          }
          const validate = runHost?.methods.validate_proposal as
            HostRpcMethod<Record<string, unknown>, Record<string, unknown>> | undefined;
          if (validate === undefined) throw new Error('validate_proposal missing');
          const rpcContext: HostRpcHandlerContext = {
            requestId: 'req-stage-1',
            deadlineAt: Date.now() + 10_000,
            run: { runId, epoch: 1 },
            signal: new AbortController().signal,
          };
          const parsedProposal = validate.parseArgs({
            summary: 'Trim intro and fade opacity',
            operations: [
              {
                id: 'op-trim',
                dependsOn: [],
                kind: 'timeline.trimClip',
                compositionId: rootComp.id,
                trackId: targetTrack.id,
                clipId: targetClip.id,
                newStartUs: targetClip.startUs + 50_000,
                newEndUs: targetClip.startUs + targetClip.durationUs - 50_000,
              },
              {
                id: 'op-title',
                dependsOn: [],
                kind: 'text.insertTemplate',
                templateId: 'clean-title',
                content: 'Opening Card',
                startUs: 0,
                durationUs: 1_000_000,
                placementPreset: 'center',
              },
            ],
          });
          const staged = await validate.execute(parsedProposal, rpcContext);
          yield {
            protocolVersion: 1,
            runId,
            runEpoch: 1,
            seq: 2,
            at: new Date().toISOString(),
            phase: 'previewing',
            proposal: staged,
          } as never;
          yield {
            protocolVersion: 1,
            runId,
            runEpoch: 1,
            seq: 3,
            at: new Date().toISOString(),
            phase: 'awaiting-approval',
          } as never;
        })();
        return Object.assign(iterator, { run: { runId, epoch: 1 } });
      },
    } as unknown as JoyAgentEngineClient;

    function PanelHarness() {
      const [, setRevisionTick] = useState(0);
      return createElement(
        'div',
        null,
        createElement(agentPanel.AgentPanel, {
          project: session.timelineProject,
          selectedClipIds: [targetClip.id],
          playheadUs: targetClip.startUs,
          agentContext: buildEditorContext(session.timelineProject),
          onUndo: () => session.undo(),
          onProjectRevision: () => setRevisionTick((n) => n + 1),
          session,
          settings: { ...DEFAULT_AGENT_POLICY, privacyMode: 'ask-before-remote' },
          storage: storage as never,
          joyAgentEngineClient: fakeClient,
          agentPresenceStore: store,
          agentPreviewStore: previewStore,
        }),
        createElement(AgentPresenceOverlay, {
          store,
          rootRef: { current: workspace.container },
          onRevealSurface: workspace.revealSurface,
        }),
      );
    }

    const mount = document.createElement('div');
    workspace.container.appendChild(mount);
    root = createRoot(mount);
    act(() => {
      root!.render(createElement(PanelHarness));
    });

    const sendPrompt = async (text: string) => {
      const textarea = mount.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message Joy Code"]',
      )!;
      const sendBtn = mount.querySelector<HTMLButtonElement>(
        '.joy-code-footer .joy-code-input button.joy-code-send',
      )!;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      act(() => {
        setter.call(textarea, text);
        textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
      expect(sendBtn.disabled).toBe(false);
      await act(async () => {
        sendBtn.click();
        await vi.advanceTimersByTimeAsync(25);
        for (let i = 0; i < 15; i += 1) await Promise.resolve();
      });
    };

    await sendPrompt('Trim the opening clip, animate opacity, and add an opening title');
    // Acknowledge preview render so the approval card & button transition cleanly.
    const bundle = previewStore.getBundle();
    expect(bundle).toBeDefined();
    await act(async () => {
      previewStore.acknowledgeRender(bundle!.runId, bundle!.version, 'timeline');
      previewStore.acknowledgeRender(bundle!.runId, bundle!.version, 'document');
      await Promise.resolve();
    });

    const approveBtn = Array.from(mount.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
      btn.textContent?.includes('Approve & apply'),
    );
    expect(approveBtn).toBeDefined();
    expect(approveBtn!.disabled).toBe(false);

    resetSpy.mockClear();
    // Click Approve & apply: steps sequentially across timeline -> inspector instead of collapsing in one turn.
    await act(async () => {
      approveBtn!.click();
      await Promise.resolve();
    });
    expect(store.getState().status).toBe('active');
    expect(store.getState().targetSurface).toBe('timeline');

    await act(async () => {
      vi.advanceTimersByTime(190);
      await Promise.resolve();
    });
    expect(store.getState().status).toBe('active');
    expect(store.getState().targetSurface).toBe('inspector');

    await act(async () => {
      vi.advanceTimersByTime(190);
      await Promise.resolve();
    });

    // Edit committed -> session.projectRevisionId bumped -> resetForProjectSwitch MUST NOT fire!
    expect(session.projectRevisionId).not.toBe(initialRevision);
    expect(resetSpy).not.toHaveBeenCalled();
    expect(store.getState().status).toBe('completed');
    expect(store.getState().targetSurface).toBe('composer');
    const overlay = () => workspace.container.querySelector<HTMLElement>('.joy-presence-overlay');
    expect(overlay()).not.toBeNull();
    expect(overlay()!.dataset.presencePhase).toBe('returning');

    await act(async () => {
      vi.advanceTimersByTime(1300);
    });
    expect(store.getState().status).toBe('idle');
    expect(overlay()).toBeNull();

    // Now trigger Stop cancellation mid-run: must dispatch 'cancelled' return presence instead of premature clear().
    stageMode = 'stop';
    await sendPrompt('Hold in active planning');
    const stopBtn = mount.querySelector<HTMLButtonElement>('button[data-agent-action="stop"]')!;
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(store.getState().status).toBe('cancelled');
    expect(store.getState().targetSurface).toBe('composer');
    expect(overlay()!.dataset.presencePhase).toBe('returning');

    await act(async () => {
      vi.advanceTimersByTime(1300);
    });
    expect(store.getState().status).toBe('idle');
    expect(overlay()).toBeNull();
  });
});
