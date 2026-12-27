// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import {
  acpLiveTurnStore,
  type AcpDailyFrame,
  type AcpLiveTurnState,
} from '../joy-agent/acp-live-turn-store.js';
import {
  EDITOR_UI_PREFERENCES_KEY,
  loadEditorUiPreferences,
  type UiPreferenceStorage,
} from '../ui-preferences.js';
import { EditorPanelContext, type EditorPanelContextValue } from '../editor-panel-context.js';
import { AgentPreviewProvider } from '../agent-preview-store.js';
import { appAgentPreviewStore } from '../editor-runtime-singletons.js';
import { MonitorAgentStage, TimelineAgentWhisper } from './MonitorAgentStage.js';
import { MonitorPanel } from './MonitorPanel.js';

// Pixi checks canvas blend support at import time. jsdom has no canvas backend.
vi.hoisted(() => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null));
vi.mock('@joy-media/renderer-pixi/browser', () => ({
  createBrowserPixiRenderer: async () => ({
    nodeBounds: vi.fn(),
    render: vi.fn(),
    setView: vi.fn(),
    setPixelScale: vi.fn(),
    readPixels: vi.fn(),
    destroy: vi.fn(),
    resolution: 1,
  }),
}));

function makeMemoryStorage(): UiPreferenceStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeTurn(overrides: Partial<AcpLiveTurnState> = {}): AcpLiveTurnState {
  return {
    reqId: 'req-1',
    threadId: 'thread-1',
    projectId: 'local-editor-project',
    catalogProjectId: 'proj-a',
    agentLabel: 'Joy Code',
    text: '',
    thought: '',
    activeTool: {
      id: 'tool-1',
      label: 'Read',
      status: 'running',
      argsSummary: 'C:\\Users\\HadiMoti\\joy-media-assets\\obsidian-compass.glb',
    },
    completedTools: [{ id: 'tool-0', label: 'joy_project_inspect', status: 'completed' }],
    steps: [
      { id: 's1', title: 'Scout local 3D & audio assets', status: 'done' },
      { id: 's2', title: 'Author hero WebGL scene', status: 'in_progress' },
      { id: 's3', title: 'Render proof frames', status: 'pending' },
    ],
    scoutedAssets: [
      {
        id: '3D:obsidian-compass.glb',
        department: '3D',
        label: 'obsidian-compass.glb',
        seenAtMs: 10,
      },
      { id: 'VFX:dust-motes.webm', department: 'VFX', label: 'dust-motes.webm', seenAtMs: 20 },
      { id: 'SFX:whoosh-low.wav', department: 'SFX', label: 'whoosh-low.wav', seenAtMs: 30 },
      {
        id: 'MUSIC:cinematic-bed.wav',
        department: 'MUSIC',
        label: 'cinematic-bed.wav',
        seenAtMs: 40,
      },
    ],
    startedAtMs: Date.now() - 106_000, // 00:01:46
    ...overrides,
  };
}

function makeDaily(overrides: Partial<AcpDailyFrame> = {}): AcpDailyFrame {
  return {
    frameId: 'frame-1',
    revision: 1,
    previewUrl: 'joy-acp-peek://frame/11111111-1111-4111-8111-111111111111',
    displayName: 'sc1_0.0s.png',
    folderLabel: 'proofs',
    sourceKind: 'proof',
    width: 1080,
    height: 1920,
    capturedAtMs: Date.now(),
    ...overrides,
  };
}

const FRAME_RECT = { left: '10px', top: '20px', width: '360px', height: '640px' };
const FRAME_SIZE_9_16 = { width: 1080, height: 1920 };
const FPS_30 = { num: 30, den: 1 };

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function mountElement(element: React.ReactElement): HTMLDivElement {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(element);
  });
  return mountedContainer;
}

afterEach(() => {
  if (mountedRoot !== null) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer !== null) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  document.body.innerHTML = '';
  acpLiveTurnStore.resetForTest();
  appAgentPreviewStore.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('MonitorAgentStage', () => {
  it('renders Mode 1 Director Calibration Slate with 1 Hz timecode, phase, plan rail, factual counters, and typed asset chips', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-27T12:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);

    acpLiveTurnStore.setActiveTurn(makeTurn({ startedAtMs: baseNow - 106_000 }));

    const container = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-a"
      />,
    );

    const stage = container.querySelector('[data-testid="monitor-agent-stage"]');
    expect(stage?.getAttribute('data-stage-mode')).toBe('active-slate');
    expect(container.querySelector('[data-testid="monitor-stage-timecode"]')?.textContent).toBe(
      '00:01:46',
    );
    expect(container.querySelector('[data-testid="monitor-stage-format"]')?.textContent).toBe(
      '9:16 · 1080×1920 · 30fps',
    );
    expect(container.querySelector('[data-testid="monitor-stage-eyebrow"]')?.textContent).toBe(
      'SCOUTING ASSETS',
    );
    expect(container.querySelector('[data-testid="monitor-stage-counters"]')?.textContent).toBe(
      '2 actions · 4 assets scouted',
    );
    expect(container.textContent).not.toContain('%');

    const steps = container.querySelectorAll(
      '[data-testid="monitor-stage-plan-rail"] [role="listitem"]',
    );
    expect(steps.length).toBe(3);
    expect(steps[0]?.getAttribute('data-step-status')).toBe('done');
    expect(steps[1]?.getAttribute('data-step-status')).toBe('in_progress');
    expect(steps[2]?.getAttribute('data-step-status')).toBe('pending');

    const chips = container.querySelectorAll(
      '[data-testid="monitor-stage-asset-chips"] .monitor-stage-chip',
    );
    expect(chips.length).toBe(4);
    expect(chips[0]?.textContent).toContain('3D');
    expect(chips[0]?.textContent).toContain('obsidian-compass.glb');
    expect(chips[3]?.textContent).toContain('MUSIC');

    // Isolated 1 Hz timecode ticks cleanly
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(container.querySelector('[data-testid="monitor-stage-timecode"]')?.textContent).toBe(
      '00:01:48',
    );
  });

  it('transitions to Mode 2 Live Studio Dailies, supports auto-follow, pinning, keyboard navigation, Follow latest, and v2 revision badge', () => {
    acpLiveTurnStore.setActiveTurn(makeTurn());
    const container = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-a"
      />,
    );

    expect(
      container
        .querySelector('[data-testid="monitor-agent-stage"]')
        ?.getAttribute('data-stage-mode'),
    ).toBe('active-slate');

    // First scouted library image switches stage into Mode 2
    act(() => {
      acpLiveTurnStore.appendDailyFrame(
        'thread-1',
        'req-1',
        makeDaily({
          frameId: 'lib-1',
          previewUrl: 'joy-acp-peek://frame/lib-1',
          displayName: 'keyart.png',
          sourceKind: 'library',
        }),
      );
    });

    expect(
      container
        .querySelector('[data-testid="monitor-agent-stage"]')
        ?.getAttribute('data-stage-mode'),
    ).toBe('active-dailies');
    expect(
      container.querySelector<HTMLImageElement>('[data-testid="monitor-stage-daily-image"]')?.src,
    ).toBe('joy-acp-peek://frame/lib-1');
    expect(
      container.querySelector('[data-testid="monitor-stage-frame-tag"]')?.textContent,
    ).toContain('LIBRARY SCOUT · keyart.png');

    // Proof frame arrives -> auto-follow advances immediately to proof frame
    act(() => {
      acpLiveTurnStore.appendDailyFrame(
        'thread-1',
        'req-1',
        makeDaily({
          frameId: 'proof-1',
          previewUrl: 'joy-acp-peek://frame/proof-1',
          displayName: 'sc2_6.5s.png',
          sourceKind: 'proof',
        }),
      );
    });
    expect(
      container.querySelector<HTMLImageElement>('[data-testid="monitor-stage-daily-image"]')?.src,
    ).toBe('joy-acp-peek://frame/proof-1');

    // Pin earlier frame via click -> Follow latest appears
    const firstThumb = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-stage-thumb-0"]',
    );
    expect(firstThumb).not.toBeNull();
    act(() => {
      firstThumb!.click();
    });
    expect(
      container.querySelector<HTMLImageElement>('[data-testid="monitor-stage-daily-image"]')?.src,
    ).toBe('joy-acp-peek://frame/lib-1');
    expect(container.querySelector('[data-testid="monitor-stage-follow-latest"]')).not.toBeNull();

    // Another proof frame arrives while pinned -> view stays pinned on lib-1
    act(() => {
      acpLiveTurnStore.appendDailyFrame(
        'thread-1',
        'req-1',
        makeDaily({
          frameId: 'proof-2',
          revision: 2,
          previewUrl: 'joy-acp-peek://frame/proof-2-v2',
          displayName: 'sc3_11.2s.png',
          sourceKind: 'proof',
        }),
      );
    });
    expect(
      container.querySelector<HTMLImageElement>('[data-testid="monitor-stage-daily-image"]')?.src,
    ).toBe('joy-acp-peek://frame/lib-1');

    // Keyboard ArrowRight moves selection along filmstrip
    const strip = container.querySelector<HTMLDivElement>(
      '[data-testid="monitor-stage-filmstrip"]',
    );
    act(() => {
      strip!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(
      container.querySelector<HTMLImageElement>('[data-testid="monitor-stage-daily-image"]')?.src,
    ).toBe('joy-acp-peek://frame/proof-1');

    // Clicking Follow latest jumps to latest proof-2 and shows v2 UPDATED badge
    const followBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-stage-follow-latest"]',
    );
    act(() => {
      followBtn!.click();
    });
    expect(
      container.querySelector<HTMLImageElement>('[data-testid="monitor-stage-daily-image"]')?.src,
    ).toBe('joy-acp-peek://frame/proof-2-v2');
    expect(container.querySelector('[data-testid="monitor-stage-follow-latest"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="monitor-stage-revision-badge"]')?.textContent,
    ).toContain('v2 UPDATED');
    expect(container.querySelector('[data-testid="monitor-stage-thumb-2"]')?.textContent).toContain(
      'v2',
    );
  });

  it('flags dimension aspect mismatch with warning styling when daily frame differs from project frame', () => {
    acpLiveTurnStore.setActiveTurn(
      makeTurn({
        dailies: [
          makeDaily({
            frameId: 'wide-frame',
            displayName: 'wide_test.png',
            width: 1920,
            height: 1080,
          }),
        ],
      }),
    );

    const container = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-a"
      />,
    );

    const dims = container.querySelector('[data-testid="monitor-stage-dimensions"]');
    expect(dims?.textContent).toBe('1920×1080');
    expect(dims?.querySelector('[data-testid="monitor-stage-aspect-warning-icon"]')).not.toBeNull();
    expect(dims?.getAttribute('data-aspect-mismatch')).toBe('true');
    expect(dims?.className).toContain('is-warning');
  });

  it('enforces strict dual-key (catalogProjectId, timelineProjectId) isolation for active and retained turns', () => {
    acpLiveTurnStore.setActiveTurn(
      makeTurn({
        projectId: 'local-editor-project',
        catalogProjectId: 'proj-a',
        dailies: [makeDaily()],
      }),
    );

    const containerB = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-b"
      />,
    );
    expect(containerB.querySelector('[data-testid="monitor-agent-stage"]')).toBeNull();

    // Retained dailies on proj-a must also stay invisible on proj-b
    act(() => {
      acpLiveTurnStore.clearActiveTurn('thread-1', 'req-1');
      acpLiveTurnStore.retainDailiesForProject({
        projectId: 'local-editor-project',
        catalogProjectId: 'proj-a',
        dailies: [makeDaily()],
        outcome: 'completed',
        finishedAtMs: Date.now(),
      });
    });
    expect(containerB.querySelector('[data-testid="monitor-agent-stage"]')).toBeNull();
  });

  it('toggles Pure Blackout mode and persists monitorPreview.showAgentStage preference', () => {
    const storage = makeMemoryStorage();
    acpLiveTurnStore.setActiveTurn(makeTurn());

    const container = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-a"
        storage={storage}
      />,
    );

    const blackoutToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-stage-blackout-toggle"]',
    );
    expect(blackoutToggle).not.toBeNull();

    act(() => {
      blackoutToggle!.click();
    });

    expect(
      container
        .querySelector('[data-testid="monitor-agent-stage"]')
        ?.getAttribute('data-stage-mode'),
    ).toBe('blackout');
    expect(storage.map.has(EDITOR_UI_PREFERENCES_KEY)).toBe(true);
    expect(loadEditorUiPreferences(storage).monitorPreview?.showAgentStage).toBe(false);

    // Restore from blackout micro-pill
    const restoreBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-stage-blackout-restore"]',
    );
    expect(restoreBtn).not.toBeNull();
    act(() => {
      restoreBtn!.click();
    });

    expect(
      container
        .querySelector('[data-testid="monitor-agent-stage"]')
        ?.getAttribute('data-stage-mode'),
    ).toBe('active-slate');
    expect(loadEditorUiPreferences(storage).monitorPreview?.showAgentStage).toBe(true);
  });

  it('renders Option B retained dailies after turn completion and clears on × Dismiss', () => {
    acpLiveTurnStore.retainDailiesForProject({
      projectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
      dailies: [makeDaily({ frameId: 'r1' }), makeDaily({ frameId: 'r2', displayName: 'sc2.png' })],
      outcome: 'completed',
      finishedAtMs: Date.now(),
    });

    const container = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-a"
      />,
    );

    expect(
      container
        .querySelector('[data-testid="monitor-agent-stage"]')
        ?.getAttribute('data-stage-mode'),
    ).toBe('retained-dailies');
    expect(
      container.querySelector('[data-testid="monitor-stage-status-pill"]')?.textContent,
    ).toContain('CAPTURED DAILIES · 2 FRAMES');

    const dismissBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-stage-dismiss-btn"]',
    );
    expect(dismissBtn).not.toBeNull();
    act(() => {
      dismissBtn!.click();
    });
    expect(container.querySelector('[data-testid="monitor-agent-stage"]')).toBeNull();
  });

  it('activates agent panel and focuses [data-testid="joy-acp-permission-card"] when clicking AWAITING APPROVAL pill', () => {
    const activatePanel = vi.fn();
    const scrollIntoView = vi.fn();

    const permissionCard = document.createElement('div');
    permissionCard.setAttribute('data-testid', 'joy-acp-permission-card');
    permissionCard.scrollIntoView = scrollIntoView;
    const approveButton = document.createElement('button');
    approveButton.className = 'is-primary';
    approveButton.textContent = 'Allow once';
    const focusSpy = vi.spyOn(approveButton, 'focus');
    permissionCard.appendChild(approveButton);
    document.body.appendChild(permissionCard);

    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    acpLiveTurnStore.setActiveTurn(makeTurn());
    acpLiveTurnStore.setPendingPermission({
      permissionId: 'perm-1',
      conversationId: 'thread-1',
      requestId: 'req-1',
      title: 'Run render script',
      toolKind: 'execute',
      toolName: 'Bash',
    });

    const container = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-a"
        activatePanel={activatePanel}
      />,
    );

    const approvalPill = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-stage-approval-pill"]',
    );
    expect(approvalPill).not.toBeNull();
    expect(approvalPill?.textContent).toContain('AWAITING APPROVAL');

    act(() => {
      approvalPill!.click();
    });

    expect(activatePanel).toHaveBeenCalledWith('agent');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('enforces Persian/RTL Bi-Di attributes (dir="auto" on prose, dir="ltr" on timecode, dims, filenames, and filmstrip)', () => {
    acpLiveTurnStore.setActiveTurn(
      makeTurn({
        activeTool: undefined,
        completedTools: [],
        steps: [
          { id: 'fa-1', title: 'جستجوی دارایی‌های سه‌بعدی پروژه', status: 'in_progress' },
          { id: 'fa-2', title: 'رندر فریم‌های تست', status: 'pending' },
        ],
      }),
    );

    const container = mountElement(
      <MonitorAgentStage
        frameRect={FRAME_RECT}
        frameSize={FRAME_SIZE_9_16}
        frameRate={FPS_30}
        timelineProjectId="local-editor-project"
        catalogProjectId="proj-a"
      />,
    );

    expect(
      container.querySelector('[data-testid="monitor-stage-headline"]')?.getAttribute('dir'),
    ).toBe('auto');
    expect(
      container.querySelector('[data-testid="monitor-stage-timecode"]')?.getAttribute('dir'),
    ).toBe('ltr');
    expect(
      container.querySelector('[data-testid="monitor-stage-format"]')?.getAttribute('dir'),
    ).toBe('ltr');
    const stepLabels = container.querySelectorAll('.monitor-stage-plan-label');
    expect(stepLabels[0]?.getAttribute('dir')).toBe('auto');

    // Switch to Mode 2 and verify filmstrip & dims stay dir="ltr" while dock whisper is dir="auto"
    act(() => {
      acpLiveTurnStore.appendDailyFrame('thread-1', 'req-1', makeDaily({ frameId: 'f1' }));
      acpLiveTurnStore.appendDailyFrame(
        'thread-1',
        'req-1',
        makeDaily({ frameId: 'f2', displayName: 'sc2.png' }),
      );
    });

    expect(
      container.querySelector('[data-testid="monitor-stage-filmstrip"]')?.getAttribute('dir'),
    ).toBe('ltr');
    expect(
      container.querySelector('[data-testid="monitor-stage-dimensions"]')?.getAttribute('dir'),
    ).toBe('ltr');
    expect(
      container.querySelector('[data-testid="monitor-stage-frame-tag"]')?.getAttribute('dir'),
    ).toBe('ltr');
    expect(
      container.querySelector('[data-testid="monitor-stage-dock-whisper"]')?.getAttribute('dir'),
    ).toBe('auto');
  });

  it('renders TimelineAgentWhisper only for active dual-key project turns', () => {
    acpLiveTurnStore.setActiveTurn(
      makeTurn({ projectId: 'local-editor-project', catalogProjectId: 'proj-a' }),
    );

    const container = mountElement(
      <>
        <TimelineAgentWhisper timelineProjectId="local-editor-project" catalogProjectId="proj-a" />
      </>,
    );
    const whisper = container.querySelector('[data-testid="timeline-agent-whisper"]');
    expect(whisper).not.toBeNull();
    expect(whisper?.textContent).toContain('Joy Code active');

    // Mismatched catalog project must render nothing
    act(() => {
      mountedRoot!.render(
        <TimelineAgentWhisper timelineProjectId="local-editor-project" catalogProjectId="proj-b" />,
      );
    });
    expect(container.querySelector('[data-testid="timeline-agent-whisper"]')).toBeNull();
  });

  it('mounts between .monitor-canvas and MonitorOverlays in MonitorPanel and unmounts immediately when clips > 0', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );

    const { visual } = createEmptyEditorProject({
      projectId: 'local-editor-project',
      title: 'Empty Project',
      now: '2026-12-27T00:00:00.000Z',
      width: 1080,
      height: 1920,
      fps: 30,
    });
    const emptyTimeline = emptySpikeProject({ durationUs: 4_000_000 });
    const populatedTimeline = withClips(emptyTimeline, 'track-1', [
      makeVideoClip('clip-1', 0, 2_000_000),
    ]);
    const storage = makeMemoryStorage();

    const makeContext = (timeline: typeof emptyTimeline): EditorPanelContextValue =>
      ({
        storage,
        state: { selectedIds: [], playheadUs: 0, playing: false },
        missingAssetIds: new Set<string>(),
        confirmedMissingAssetIds: new Set<string>(),
        missingReviewRequested: false,
        missingReviewTargetAssetId: undefined,
        onMissingReviewRequestHandled: vi.fn(),
        previewVideoFrame: undefined,
        previewVideoFrames: [],
        clipFrameCache: new Map(),
        clipFrameTick: 0,
        timelineProject: timeline,
        visualProject: visual,
        loadProjectAssetBlob: vi.fn(async () => undefined),
        stickerTick: 0,
        dispatchProject: vi.fn(),
        replaceVisualProject: vi.fn(),
        session: {
          visualProject: visual,
          timelineProject: timeline,
          projectRevisionId: 'rev-1',
          historyEntries: [],
          historyCursorSequence: 0,
          dispatchCompound: vi.fn(),
        },
        bumpProjectRevision: vi.fn(),
        showToast: vi.fn(),
        selectClips: vi.fn(),
        toggleSelection: vi.fn(),
        clearSelection: vi.fn(),
        activatePanel: vi.fn(),
        joyAgentRunProjectId: 'proj-a',
      }) as unknown as EditorPanelContextValue;

    acpLiveTurnStore.setActiveTurn(
      makeTurn({
        projectId: emptyTimeline.id,
        catalogProjectId: 'proj-a',
        dailies: [makeDaily()],
      }),
    );

    const container = mountElement(
      <AgentPreviewProvider store={appAgentPreviewStore}>
        <EditorPanelContext.Provider value={makeContext(emptyTimeline)}>
          <MonitorPanel />
        </EditorPanelContext.Provider>
      </AgentPreviewProvider>,
    );

    // Resolve React.lazy dynamic import
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const stage = container.querySelector('[data-testid="monitor-agent-stage"]');
    const canvas = container.querySelector('.monitor-canvas');
    const overlays = container.querySelector('.monitor-overlay-layer');
    expect(stage).not.toBeNull();
    expect(canvas).not.toBeNull();
    expect(overlays).not.toBeNull();

    // Verify strict DOM order: .monitor-canvas -> MonitorAgentStage -> .monitor-overlay-layer
    expect(
      Boolean(canvas!.compareDocumentPosition(stage!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      Boolean(stage!.compareDocumentPosition(overlays!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Adding a single clip unmounts MonitorAgentStage immediately
    act(() => {
      mountedRoot!.render(
        <AgentPreviewProvider store={appAgentPreviewStore}>
          <EditorPanelContext.Provider value={makeContext(populatedTimeline)}>
            <MonitorPanel />
          </EditorPanelContext.Provider>
        </AgentPreviewProvider>,
      );
    });
    expect(container.querySelector('[data-testid="monitor-agent-stage"]')).toBeNull();

    // Hidden monitor surface also gates out MonitorAgentStage even at 0 clips
    act(() => {
      mountedRoot!.render(
        <AgentPreviewProvider store={appAgentPreviewStore}>
          <EditorPanelContext.Provider value={makeContext(emptyTimeline)}>
            <MonitorPanel agentPreviewSurfaceVisible={false} />
          </EditorPanelContext.Provider>
        </AgentPreviewProvider>,
      );
    });
    expect(container.querySelector('[data-testid="monitor-agent-stage"]')).toBeNull();
  });
});
