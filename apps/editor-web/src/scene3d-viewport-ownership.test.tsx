// @vitest-environment jsdom
import { act, StrictMode, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as THREE from 'three';
import type { TransformControls as ThreeTransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { BrowserPixiRenderer } from '@joy-media/renderer-pixi/browser';
import { EditorPanelContext, type EditorPanelContextValue } from './editor-panel-context.js';
import { AgentPreviewProvider } from './agent-preview-store.js';
import { appAgentPreviewStore } from './editor-runtime-singletons.js';
import { EditorSession } from './editor-session.js';
import { MonitorPanel } from './monitor/MonitorPanel.js';
import { Scene3DPanel } from './Scene3DPanel.js';
import { Scene3DWorkspaceProvider, useScene3DWorkspace } from './scene3d-workspace.js';
import type * as Viewer from './JoyCode3DViewer.js';
import type { JoyCode3DRenderAsset } from './JoyCode3DViewer.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';

const telemetry = vi.hoisted(() => ({
  failViewer: false,
  rendererCount: 0,
  disposeCount: 0,
  renderCalls: 0,
  lastCanvas: undefined as HTMLCanvasElement | undefined,
  lastOrbitControls: undefined as { enabled: boolean } | undefined,
  lastTransformControls: undefined as ThreeTransformControls | undefined,
}));

vi.mock('three', async (importOriginal) => {
  const three = await importOriginal<typeof THREE>();
  return {
    ...three,
    WebGLRenderer: class {
      domElement = document.createElement('canvas');
      shadowMap = { enabled: false };
      outputColorSpace = '';
      constructor() {
        telemetry.rendererCount += 1;
        telemetry.lastCanvas = this.domElement;
      }
      setSize() {}
      setPixelRatio() {}
      render() {
        telemetry.renderCalls += 1;
      }
      dispose() {
        telemetry.disposeCount += 1;
      }
    },
  };
});

vi.mock('three/examples/jsm/controls/OrbitControls.js', async () => {
  const { Vector3 } = await import('three');
  return {
    OrbitControls: class {
      target = new Vector3();
      enabled = true;
      enableDamping = false;
      dampingFactor = 0;
      constructor() {
        telemetry.lastOrbitControls = this;
      }
      update() {}
      dispose() {}
    },
  };
});

vi.mock('three/examples/jsm/controls/TransformControls.js', async (importOriginal) => {
  const { TransformControls } = await importOriginal<{
    TransformControls: typeof ThreeTransformControls;
  }>();
  return {
    TransformControls: class extends TransformControls {
      constructor(...args: ConstructorParameters<typeof TransformControls>) {
        super(...args);
        telemetry.lastTransformControls = this;
      }
    },
  };
});

vi.mock('./JoyCode3DViewer.js', async (importOriginal) => {
  const { createElement, useEffect: reactUseEffect } = await import('react');
  const actual = await importOriginal<typeof Viewer>();
  return {
    ...actual,
    JoyCode3DViewer: (props: Parameters<typeof actual.JoyCode3DViewer>[0]) => {
      reactUseEffect(() => {
        if (telemetry.failViewer) throw new Error('Simulated WebGL viewer crash');
      }, []);
      return telemetry.failViewer ? null : createElement(actual.JoyCode3DViewer, props);
    },
  };
});

vi.mock('@joy-media/renderer-pixi/browser', () => ({
  createBrowserPixiRenderer: async (): Promise<BrowserPixiRenderer> =>
    ({
      nodeBounds: vi.fn(),
      render: vi.fn(),
      setView: vi.fn(),
      setPixelScale: vi.fn(),
      destroy: vi.fn(),
      readPixels: vi.fn(),
      resolution: 1,
    }) as unknown as BrowserPixiRenderer,
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function createTestSession() {
  const seed = buildTimelineElementsShowcase();
  const kv = new Map<string, string>();
  return new EditorSession(
    {
      getItem: (key) => kv.get(key) ?? null,
      setItem: (key, value) => {
        kv.set(key, value);
      },
      removeItem: (key) => {
        kv.delete(key);
      },
    },
    seed.timeline,
    seed.visual,
  );
}

function makePanelContext(
  session: EditorSession,
  overrides: { selectedIds?: readonly string[]; playing?: boolean } = {},
): EditorPanelContextValue {
  const noop = () => undefined;
  return {
    session,
    timelineProject: session.timelineProject,
    visualProject: session.visualProject,
    storage: window.localStorage,
    state: {
      selectedIds: overrides.selectedIds ?? [],
      playheadUs: 0,
      playing: overrides.playing ?? false,
    },
    missingAssetIds: new Set<string>(),
    confirmedMissingAssetIds: new Set<string>(),
    clipFrameCache: new Map(),
    clipFrameTick: 0,
    loadProjectAssetBlob: async () => undefined,
    stickerTick: 0,
    togglePlayback: noop,
    seek: noop,
    dispatchProject: noop,
    bumpProjectRevision: noop,
    showToast: noop,
    selectClips: noop,
    toggleSelection: noop,
    clearSelection: noop,
  } as unknown as EditorPanelContextValue;
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  telemetry.failViewer = false;
  telemetry.rendererCount = 0;
  telemetry.disposeCount = 0;
  telemetry.renderCalls = 0;
  telemetry.lastCanvas = undefined;
  telemetry.lastOrbitControls = undefined;
  telemetry.lastTransformControls = undefined;

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  appAgentPreviewStore.clear();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  appAgentPreviewStore.clear();
});

describe('Scene3D single viewport and draft ownership (3C-03)', () => {
  it('keeps a single WebGLRenderer across Return to Program -> Resume Draft and hostA -> hostB reparenting', async () => {
    await import('./JoyCode3DViewer.js');
    const session = createTestSession();
    const hostA = document.createElement('div');
    hostA.dataset.host = 'A';
    const hostB = document.createElement('div');
    hostB.dataset.host = 'B';
    document.body.append(hostA, hostB);

    let workspaceRef: ReturnType<typeof useScene3DWorkspace>;
    function MonitorHostBridge({ host }: { readonly host: HTMLDivElement | null }) {
      const workspace = useScene3DWorkspace()!;
      workspaceRef = workspace;
      const tokenRef = useRef<symbol>(Symbol('bridge-monitor'));
      const registerMonitor = workspace.registerMonitor;
      const setViewportHost = workspace.setViewportHost;
      useEffect(() => {
        const token = tokenRef.current;
        registerMonitor(true, token);
        return () => registerMonitor(false, token);
      }, [registerMonitor]);
      useEffect(() => {
        setViewportHost(host);
        return () => setViewportHost(null, host);
      }, [host, setViewportHost]);
      return null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderWithHost = async (host: HTMLDivElement | null) => {
      await act(async () => {
        root!.render(
          <EditorPanelContext.Provider value={makePanelContext(session)}>
            <AgentPreviewProvider store={appAgentPreviewStore}>
              <Scene3DWorkspaceProvider>
                <MonitorHostBridge host={host} />
                <Scene3DPanel session={session} onAdd3DRender={async () => undefined} />
              </Scene3DWorkspaceProvider>
            </AgentPreviewProvider>
          </EditorPanelContext.Provider>,
        );
        await vi.dynamicImportSettled();
      });
    };

    try {
      await renderWithHost(hostA);
      const newSceneBtn = [...container.querySelectorAll('button')].find(
        (b) => b.textContent === 'New Scene',
      )!;
      await act(async () => {
        newSceneBtn.click();
        await vi.dynamicImportSettled();
      });

      expect(telemetry.rendererCount).toBe(1);
      expect(telemetry.disposeCount).toBe(0);
      expect(container.querySelectorAll('.scene3d-panel canvas')).toHaveLength(0);
      expect(hostA.querySelectorAll('canvas')).toHaveLength(1);
      expect(hostB.querySelectorAll('canvas')).toHaveLength(0);

      // Edit the New Scene draft so project.sceneDocuments[draft.sceneId] is committed.
      const addCube = container.querySelector<HTMLButtonElement>('[aria-label="Add cube"]')!;
      await act(async () => {
        addCube.click();
      });
      // Re-render so EditorPanelContext picks up the newly committed visualProject.
      await renderWithHost(hostA);
      const draftSceneId = workspaceRef!.draft!.sceneId;
      expect(session.visualProject.sceneDocuments?.[draftSceneId]).toBeDefined();

      // Return to Program: renderer stays alive (no dispose), Resume Draft is offered.
      await act(async () => {
        workspaceRef!.returnToProgram();
      });
      const resumeBtn = [...container.querySelectorAll('button')].find(
        (b) => b.textContent === 'Resume Draft',
      );
      expect(resumeBtn).toBeDefined();
      expect(telemetry.rendererCount).toBe(1);
      expect(telemetry.disposeCount).toBe(0);

      // Click Resume Draft: same renderer instance reused, zero disposes.
      await act(async () => {
        resumeBtn!.click();
        await vi.dynamicImportSettled();
      });
      expect(workspaceRef!.active).toBe(true);
      expect(telemetry.rendererCount).toBe(1);
      expect(telemetry.disposeCount).toBe(0);

      // Reparent from hostA -> hostB: 0 canvases in panel, 0 in hostA, 1 in hostB, still 1 renderer.
      await renderWithHost(hostB);
      expect(telemetry.rendererCount).toBe(1);
      expect(telemetry.disposeCount).toBe(0);
      expect(container.querySelectorAll('.scene3d-panel canvas')).toHaveLength(0);
      expect(hostA.querySelectorAll('canvas')).toHaveLength(0);
      expect(hostB.querySelectorAll('canvas')).toHaveLength(1);
    } finally {
      hostA.remove();
      hostB.remove();
    }
  });

  it('keeps monitorAvailable and the active draft intact across overlapping Monitor mounts/unmounts and StrictMode', async () => {
    await import('./JoyCode3DViewer.js');
    const session = createTestSession();
    let workspaceSnapshot: ReturnType<typeof useScene3DWorkspace>;
    function WorkspaceProbe() {
      workspaceSnapshot = useScene3DWorkspace();
      return null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderDock = async (
      monitors: readonly string[],
      inspectors: readonly string[] = ['inspector-a'],
    ) => {
      await act(async () => {
        root!.render(
          <StrictMode>
            <EditorPanelContext.Provider value={makePanelContext(session)}>
              <AgentPreviewProvider store={appAgentPreviewStore}>
                <Scene3DWorkspaceProvider>
                  <WorkspaceProbe />
                  {monitors.map((id) => (
                    <div key={id} data-dock-monitor={id}>
                      <MonitorPanel />
                    </div>
                  ))}
                  {inspectors.map((id) => (
                    <div key={id} data-dock-inspector={id}>
                      <Scene3DPanel session={session} onAdd3DRender={async () => undefined} />
                    </div>
                  ))}
                </Scene3DWorkspaceProvider>
              </AgentPreviewProvider>
            </EditorPanelContext.Provider>
          </StrictMode>,
        );
        await vi.dynamicImportSettled();
      });
    };

    // Start with Monitor A under StrictMode to verify double mount/unmount stays exact.
    await renderDock(['monitor-a']);
    expect(workspaceSnapshot!.canEdit).toBe(true);

    // Enter New Scene edit mode.
    const newSceneBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'New Scene',
    )!;
    await act(async () => {
      newSceneBtn.click();
      await vi.dynamicImportSettled();
    });
    const draftKeyBefore = workspaceSnapshot!.draftKey;
    expect(workspaceSnapshot!.active).toBe(true);
    expect(draftKeyBefore).toBeDefined();

    // Dock move phase 1: Monitor B mounts while Monitor A is still mounted (overlap).
    await renderDock(['monitor-a', 'monitor-b']);
    expect(workspaceSnapshot!.canEdit).toBe(true);
    expect(workspaceSnapshot!.active).toBe(true);
    expect(workspaceSnapshot!.draftKey).toBe(draftKeyBefore);

    // Dock move phase 2: Monitor A unmounts while Monitor B stays mounted.
    // Monitor A's cleanup must NOT clobber monitorAvailable or viewportHost!
    await renderDock(['monitor-b']);
    expect(workspaceSnapshot!.canEdit).toBe(true);
    expect(workspaceSnapshot!.active).toBe(true);
    expect(workspaceSnapshot!.draftKey).toBe(draftKeyBefore);
    expect(workspaceSnapshot!.viewportHost).not.toBeNull();
    expect(
      container.querySelectorAll('[data-dock-monitor="monitor-b"] .monitor-scene-edit-slot canvas'),
    ).toHaveLength(1);
    expect(container.querySelectorAll('.scene3d-panel canvas')).toHaveLength(0);

    // Overlapping Inspector dock move: Inspector B mounts before Inspector A unmounts.
    await renderDock(['monitor-b'], ['inspector-a', 'inspector-b']);
    expect(workspaceSnapshot!.canEdit).toBe(true);
    expect(workspaceSnapshot!.active).toBe(true);
    await renderDock(['monitor-b'], ['inspector-b']);
    expect(workspaceSnapshot!.canEdit).toBe(true);
    expect(workspaceSnapshot!.active).toBe(true);
    expect(workspaceSnapshot!.draftKey).toBe(draftKeyBefore);

    // Unmounting the last Inspector drops canEdit to false.
    await renderDock(['monitor-b'], []);
    expect(workspaceSnapshot!.canEdit).toBe(false);
    expect(workspaceSnapshot!.active).toBe(false);

    // Restoring Inspector restores canEdit, and unmounting the last Monitor drops canEdit to false.
    await renderDock(['monitor-b'], ['inspector-b']);
    expect(workspaceSnapshot!.canEdit).toBe(true);
    await renderDock([], ['inspector-b']);
    expect(workspaceSnapshot!.canEdit).toBe(false);
    expect(workspaceSnapshot!.active).toBe(false);
  });

  it('hands focus to Return to Program on edit entry and restores focus to MonitorViewport while preserving edits', async () => {
    await import('./JoyCode3DViewer.js');
    const session = createTestSession();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderWorkspace = async () => {
      await act(async () => {
        root!.render(
          <EditorPanelContext.Provider value={makePanelContext(session)}>
            <AgentPreviewProvider store={appAgentPreviewStore}>
              <Scene3DWorkspaceProvider>
                <MonitorPanel />
                <Scene3DPanel session={session} onAdd3DRender={async () => undefined} />
              </Scene3DWorkspaceProvider>
            </AgentPreviewProvider>
          </EditorPanelContext.Provider>,
        );
        await vi.dynamicImportSettled();
      });
    };

    await renderWorkspace();
    const newSceneBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'New Scene',
    )!;
    await act(async () => {
      newSceneBtn.click();
      await vi.dynamicImportSettled();
    });

    const returnBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Return to Program',
    )!;
    expect(returnBtn).toBeDefined();
    expect(document.activeElement).toBe(returnBtn);

    // Make an edit inside the draft (switch gizmo to Rotate and add a cube).
    const rotateBtn = container.querySelector<HTMLButtonElement>('[aria-label="Rotate gizmo"]')!;
    const addCubeBtn = container.querySelector<HTMLButtonElement>('[aria-label="Add cube"]')!;
    await act(async () => {
      rotateBtn.click();
      addCubeBtn.click();
    });
    expect(rotateBtn.getAttribute('aria-pressed')).toBe('true');

    // Focus Return to Program (matching real pointer/keyboard click) and click it.
    await act(async () => {
      returnBtn.focus();
      returnBtn.click();
    });

    const viewport = container.querySelector<HTMLElement>(
      '.monitor-canvas-wrap[data-monitor-stage]',
    );
    expect(viewport).not.toBeNull();
    expect(document.activeElement).toBe(viewport);

    // Draft edits and Resume Draft button are preserved.
    const resumeBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Resume Draft',
    );
    expect(resumeBtn).toBeDefined();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('[aria-label="Rotate gizmo"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('suspends rendering/controls on webglcontextlost, resumes on webglcontextrestored, and recovers via boundary Retry', async () => {
    await import('./JoyCode3DViewer.js');
    const rafCallbacks: FrameRequestCallback[] = [];
    const cancelRaf = vi.fn();
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      }),
    );
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);

    const session = createTestSession();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    // First verify boundary Retry recovery without changing viewerKey.
    telemetry.failViewer = true;
    await act(async () => {
      root!.render(<Scene3DPanel session={session} onAdd3DRender={async () => undefined} />);
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('3D preview unavailable.');
    const retryBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Retry',
    );
    expect(retryBtn).toBeDefined();

    telemetry.failViewer = false;
    await act(async () => {
      retryBtn!.click();
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('.joy-code-3d-viewport canvas')).not.toBeNull();
    expect(telemetry.rendererCount).toBe(1);

    const canvas = telemetry.lastCanvas!;
    const orbit = telemetry.lastOrbitControls!;
    const transform = telemetry.lastTransformControls!;
    expect(orbit.enabled).toBe(true);
    expect(transform.enabled).toBe(true);

    // Trigger webglcontextlost and verify preventDefault() + suspend.
    const lostEvent = new Event('webglcontextlost', { cancelable: true });
    await act(async () => {
      canvas.dispatchEvent(lostEvent);
    });
    expect(lostEvent.defaultPrevented).toBe(true);
    expect(cancelRaf).toHaveBeenCalled();
    expect(orbit.enabled).toBe(false);
    expect(transform.enabled).toBe(false);
    expect(container.querySelector('.joy-code-3d-status')?.textContent).toMatch(/context lost/i);

    const rendersWhileLost = telemetry.renderCalls;
    // Any queued rAF callback invoked while lost must NOT render.
    const queued = rafCallbacks.at(-1);
    queued?.(16);
    expect(telemetry.renderCalls).toBe(rendersWhileLost);

    // Trigger webglcontextrestored and verify rendering + controls resume cleanly.
    const rafBeforeRestore = rafCallbacks.length;
    await act(async () => {
      canvas.dispatchEvent(new Event('webglcontextrestored'));
    });
    expect(orbit.enabled).toBe(true);
    expect(transform.enabled).toBe(true);
    expect(container.querySelector('.joy-code-3d-status')?.textContent).toMatch(/restored/i);
    expect(telemetry.renderCalls).toBeGreaterThan(rendersWhileLost);
    expect(rafCallbacks.length).toBeGreaterThan(rafBeforeRestore);
  });

  it('rejects stale mid-capture commits when active state, project revision, or session changes', async () => {
    await import('./JoyCode3DViewer.js');
    const sessionA = createTestSession();
    const sessionB = createTestSession();
    const onAdd3DRender = vi.fn<(asset: JoyCode3DRenderAsset) => Promise<void>>(async () => {});

    let resolveBlob: ((blob: Blob | null) => void) | undefined;
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
      resolveBlob = callback;
    });

    let workspaceRef: ReturnType<typeof useScene3DWorkspace>;
    function Probe() {
      workspaceRef = useScene3DWorkspace();
      return null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderPanel = async (activeSession: EditorSession) => {
      await act(async () => {
        root!.render(
          <EditorPanelContext.Provider value={makePanelContext(activeSession)}>
            <AgentPreviewProvider store={appAgentPreviewStore}>
              <Scene3DWorkspaceProvider>
                <Probe />
                <MonitorPanel />
                <Scene3DPanel session={activeSession} onAdd3DRender={onAdd3DRender} />
              </Scene3DWorkspaceProvider>
            </AgentPreviewProvider>
          </EditorPanelContext.Provider>,
        );
        await vi.dynamicImportSettled();
      });
    };

    await renderPanel(sessionA);
    const newSceneBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'New Scene',
    )!;
    await act(async () => {
      newSceneBtn.click();
      await vi.dynamicImportSettled();
    });
    const addCubeBtn = container.querySelector<HTMLButtonElement>('[aria-label="Add cube"]')!;
    await act(async () => {
      addCubeBtn.click();
    });
    await renderPanel(sessionA);

    const captureBtn = () =>
      container!.querySelector<HTMLButtonElement>(
        '[aria-label="Add current 3D view to timeline"]',
      )!;

    // Case 1: Active switches to false (Return to Program) mid-capture.
    await act(async () => {
      captureBtn().click();
    });
    expect(resolveBlob).toBeDefined();
    await act(async () => {
      workspaceRef!.returnToProgram();
    });
    await act(async () => {
      resolveBlob!(new Blob(['png'], { type: 'image/png' }));
    });
    expect(onAdd3DRender).not.toHaveBeenCalled();

    // Resume and test Case 2: Project revision changes mid-capture.
    const resumeBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Resume Draft',
    )!;
    await act(async () => {
      resumeBtn.click();
    });
    resolveBlob = undefined;
    await act(async () => {
      captureBtn().click();
    });
    expect(resolveBlob).toBeDefined();
    sessionA.dispatchCompound('External edit during capture', {
      expectedVisualProject: sessionA.visualProject,
      document: { ...sessionA.visualProject, title: 'Mutated during capture' },
    });
    await act(async () => {
      resolveBlob!(new Blob(['png'], { type: 'image/png' }));
    });
    expect(onAdd3DRender).not.toHaveBeenCalled();

    // Case 3: Session switches mid-capture.
    resolveBlob = undefined;
    await act(async () => {
      captureBtn().click();
    });
    expect(resolveBlob).toBeDefined();
    await renderPanel(sessionB);
    await act(async () => {
      resolveBlob!(new Blob(['png'], { type: 'image/png' }));
    });
    expect(onAdd3DRender).not.toHaveBeenCalled();
  });
});
