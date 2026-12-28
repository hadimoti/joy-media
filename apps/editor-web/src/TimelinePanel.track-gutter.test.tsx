// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, useState, type CSSProperties } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fitPixelsPerSecond } from '@joy-media/timeline-engine';
import { emptySpikeProject } from '@joy-media/test-fixtures';
import { TimelinePanel } from './TimelinePanel.js';
import {
  TIMELINE_TRACK_GUTTER_STORAGE_KEY,
  TimelineTrackGutterHandle,
  readStoredTimelineTrackGutterWidthPx,
  writeStoredTimelineTrackGutterWidthPx,
} from './TimelineTrackGutterHandle.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import {
  TIMELINE_AUDIO_TRACK_MIN_HEIGHT_PX,
  TIMELINE_TRACK_GUTTER_MIN_PX,
  TIMELINE_TRACK_GUTTER_WIDTH_PX,
  clampTimelineTrackGutterWidthPx,
  timelineTrackGutterMaxPx,
} from './timeline-layout.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// The name sits in a variable on purpose: a literal `new URL('./app.css', …)`
// is an asset import to the bundler, not a path on disk.
const appCssName = './app.css';
const appCss = readFileSync(fileURLToPath(new URL(appCssName, import.meta.url)), 'utf8');
const clipChromeCssName = './timeline-clip-chrome.css';
const clipChromeCss = readFileSync(
  fileURLToPath(new URL(clipChromeCssName, import.meta.url)),
  'utf8',
);

/** The body of the last top-level rule whose selector list is exactly `selector`. */
function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...appCss.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'g'))];
  const body = matches.at(-1)?.[1];
  if (body === undefined) throw new Error(`no rule for ${selector}`);
  return body;
}

const DURATION_US = 30_000_000;

interface Mounted {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly onViewportChange: ReturnType<typeof vi.fn>;
}

async function mount(
  options: { autoFit?: boolean; names?: readonly (string | undefined)[]; trackCount?: number } = {},
): Promise<Mounted> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onViewportChange = vi.fn();
  const noop = vi.fn();
  const project = emptySpikeProject({
    trackCount: options.trackCount ?? 2,
    durationUs: DURATION_US,
  });
  const rootComposition = project.compositions[project.rootCompositionId]!;
  const named = {
    ...project,
    compositions: {
      ...project.compositions,
      [rootComposition.id]: {
        ...rootComposition,
        tracks: rootComposition.tracks.map((track, index) => {
          const name = options.names?.[index];
          return name === undefined ? track : { ...track, name };
        }),
      },
    },
  };
  await act(async () => {
    root.render(
      <TimelinePanel
        project={named}
        playheadUs={0}
        playing={false}
        selectedIds={[]}
        viewport={{ originUs: 0, pixelsPerSecond: 20 }}
        onViewportChange={onViewportChange}
        autoFit={options.autoFit ?? false}
        onAutoFitChange={noop}
        onTogglePlayback={noop}
        onSeek={noop}
        onToggleSelection={noop}
        onClearSelection={noop}
        onDispatch={noop}
      />,
    );
  });
  return { container, root, onViewportChange };
}

async function unmount({ container, root }: Mounted): Promise<void> {
  await act(async () => root.unmount());
  container.remove();
}

const panelOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('.timeline-panel')!;
const handleOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[role="separator"][aria-label="Resize track titles"]')!;
const gutterOf = (container: HTMLElement) =>
  panelOf(container).style.getPropertyValue('--timeline-track-gutter-width');

async function press(target: HTMLElement, key: string, shiftKey = false): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }));
  });
}

function pointer(type: string, clientX: number): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
  Object.defineProperty(event, 'pointerId', { value: 7 });
  return event;
}

describe('Timeline track titles resize', () => {
  let widths: { panel: number; tracks: number };

  beforeEach(() => {
    class ResizeObserverStub {
      constructor(private readonly callback: (entries: unknown[], observer: unknown) => void) {}
      observe() {
        this.callback([], this);
      }
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    widths = { panel: 0, tracks: 0 };
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains('timeline-panel')) return widths.panel;
        if (this.classList.contains('timeline-tracks')) return widths.tracks;
        return 0;
      },
    });
    window.localStorage.clear();
  });

  afterEach(() => {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  async function mountHandleHarness(panelWidthPx = 0): Promise<{
    readonly container: HTMLElement;
    readonly root: Root;
  }> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      const [widthPx, setWidthPx] = useState(() =>
        clampTimelineTrackGutterWidthPx(readStoredTimelineTrackGutterWidthPx(), panelWidthPx),
      );
      const maxPx = timelineTrackGutterMaxPx(panelWidthPx);
      return (
        <div
          className="timeline-panel"
          style={{ '--timeline-track-gutter-width': `${widthPx}px` } as CSSProperties}
        >
          <div className="timeline-tracks-frame">
            <div className="timeline-tracks" />
            <TimelineTrackGutterHandle
              widthPx={widthPx}
              maxPx={maxPx}
              onResize={(next, commit) => {
                const clamped = clampTimelineTrackGutterWidthPx(next, panelWidthPx);
                setWidthPx(clamped);
                if (commit) writeStoredTimelineTrackGutterWidthPx(clamped);
              }}
            />
          </div>
        </div>
      );
    }
    await act(async () => {
      root.render(<Harness />);
    });
    return { container, root };
  }

  it('writes the static gutter width to TimelinePanel without a draggable splitter and keeps the handle contract intact', async () => {
    const mounted = await mount();
    expect(gutterOf(mounted.container)).toBe('192px');
    // TimelinePanel intentionally keeps a static 192px track header gutter so tracks are not accidentally resized.
    expect(handleOf(mounted.container)).toBeNull();
    await unmount(mounted);

    const standalone = await mountHandleHarness();
    expect(gutterOf(standalone.container)).toBe('192px');
    const handle = handleOf(standalone.container);
    expect(handle).not.toBeNull();
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.getAttribute('aria-valuenow')).toBe('192');
    expect(handle.getAttribute('aria-valuemin')).toBe('176');
    expect(handle.getAttribute('aria-valuemax')).toBe('420');
    expect(handle.tabIndex).toBe(0);
    // Outside the scroll container, so it never scrolls away with the tracks.
    expect(handle.closest('.timeline-tracks')).toBeNull();
    expect(handle.parentElement?.classList.contains('timeline-tracks-frame')).toBe(true);
    // Not inside a draggable track header: dragging it never starts a track reorder.
    expect(handle.closest('[draggable="true"]')).toBeNull();
    await act(async () => standalone.root.unmount());
    standalone.container.remove();
  });

  it('resizes by 8 px with the arrows, 32 px with Shift, resets with Home and holds the limits', async () => {
    const mounted = await mountHandleHarness();
    const handle = handleOf(mounted.container);
    await press(handle, 'ArrowRight');
    expect(gutterOf(mounted.container)).toBe('200px');
    await press(handle, 'ArrowRight', true);
    expect(gutterOf(mounted.container)).toBe('232px');
    await press(handle, 'ArrowLeft');
    expect(gutterOf(mounted.container)).toBe('224px');
    await press(handle, 'ArrowLeft', true);
    expect(gutterOf(mounted.container)).toBe('192px');
    for (let index = 0; index < 20; index += 1) await press(handle, 'ArrowLeft', true);
    expect(gutterOf(mounted.container)).toBe('176px');
    for (let index = 0; index < 20; index += 1) await press(handle, 'ArrowRight', true);
    expect(gutterOf(mounted.container)).toBe('420px');
    expect(handle.getAttribute('aria-valuenow')).toBe('420');
    await press(handle, 'Home');
    expect(gutterOf(mounted.container)).toBe('192px');
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
  });

  it('caps the titles at 40 percent of a narrow panel', async () => {
    const mounted = await mountHandleHarness(600);
    const handle = handleOf(mounted.container);
    expect(handle.getAttribute('aria-valuemax')).toBe('240');
    for (let index = 0; index < 10; index += 1) await press(handle, 'ArrowRight', true);
    expect(gutterOf(mounted.container)).toBe('240px');
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
  });

  it('follows a pointer drag live, remembers the width, and resets on double click', async () => {
    const mounted = await mountHandleHarness();
    const handle = handleOf(mounted.container);
    await act(async () => {
      handle.dispatchEvent(pointer('pointerdown', 100));
    });
    expect(handle.classList.contains('is-dragging')).toBe(true);
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', 160));
    });
    expect(gutterOf(mounted.container)).toBe('252px');
    expect(window.localStorage.getItem(TIMELINE_TRACK_GUTTER_STORAGE_KEY)).toBeNull();
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', 900));
    });
    expect(gutterOf(mounted.container)).toBe('420px');
    await act(async () => {
      handle.dispatchEvent(pointer('pointermove', 150));
      handle.dispatchEvent(pointer('pointerup', 150));
    });
    expect(handle.classList.contains('is-dragging')).toBe(false);
    expect(gutterOf(mounted.container)).toBe('242px');
    expect(window.localStorage.getItem(TIMELINE_TRACK_GUTTER_STORAGE_KEY)).toBe('242');

    await act(async () => {
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    expect(gutterOf(mounted.container)).toBe('192px');
    expect(window.localStorage.getItem(TIMELINE_TRACK_GUTTER_STORAGE_KEY)).toBe('192');
    await act(async () => mounted.root.unmount());
    mounted.container.remove();
  });

  it('restores the remembered width in gutter storage helpers and keeps TimelinePanel static', async () => {
    window.localStorage.setItem(TIMELINE_TRACK_GUTTER_STORAGE_KEY, '260');
    const panelMounted = await mount();
    expect(gutterOf(panelMounted.container)).toBe('192px');
    await unmount(panelMounted);

    const restored = await mountHandleHarness();
    expect(gutterOf(restored.container)).toBe('260px');
    await act(async () => restored.root.unmount());
    restored.container.remove();

    window.localStorage.setItem(TIMELINE_TRACK_GUTTER_STORAGE_KEY, '120');
    const legacy = await mountHandleHarness();
    expect(gutterOf(legacy.container)).toBe(`${TIMELINE_TRACK_GUTTER_MIN_PX}px`);
    expect(window.localStorage.getItem(TIMELINE_TRACK_GUTTER_STORAGE_KEY)).toBe(
      String(TIMELINE_TRACK_GUTTER_MIN_PX),
    );
    await act(async () => legacy.root.unmount());
    legacy.container.remove();

    window.localStorage.setItem(TIMELINE_TRACK_GUTTER_STORAGE_KEY, 'wide');
    const garbage = await mountHandleHarness();
    expect(gutterOf(garbage.container)).toBe('192px');
    await act(async () => garbage.root.unmount());
    garbage.container.remove();

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const blocked = await mountHandleHarness();
    expect(gutterOf(blocked.container)).toBe('192px');
    await press(handleOf(blocked.container), 'ArrowRight');
    expect(gutterOf(blocked.container)).toBe('200px');
    await act(async () => blocked.root.unmount());
    blocked.container.remove();
  });

  it('fits the lanes to the scroll width minus the static gutter', async () => {
    widths.tracks = 1_000;
    const mounted = await mount({ autoFit: true });
    const lastPps = () =>
      (mounted.onViewportChange.mock.calls.at(-1)?.[0] as { pixelsPerSecond: number })
        .pixelsPerSecond;
    expect(lastPps()).toBeCloseTo(
      fitPixelsPerSecond(DURATION_US, 1_000 - TIMELINE_TRACK_GUTTER_WIDTH_PX),
    );
    await unmount(mounted);
  });
});

describe('Timeline track rows and the bottom of the panel', () => {
  beforeEach(() => {
    class ResizeObserverStub {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('draws audio rows tall enough for code, name and one chip line; visual rows keep their height', async () => {
    const { timeline, visual } = buildTimelineElementsShowcase();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const noop = vi.fn();
    await act(async () => {
      root.render(
        <TimelinePanel
          project={timeline}
          elementKinds={readTimelineElementKindMap(visual)}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          trackFlags={timeline.compositions.root!.tracks.map((track, order) => ({
            id: track.id,
            heightPx: 44,
            locked: false,
            visible: true,
            solo: false,
            order,
          }))}
          viewport={{ originUs: 0, pixelsPerSecond: 20 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />,
      );
    });
    const audioRows = container.querySelectorAll<HTMLElement>(
      '.timeline-track[data-track-family="audio"]',
    );
    const visualRows = container.querySelectorAll<HTMLElement>(
      '.timeline-track[data-track-family="visual"]:not(.timeline-runway)',
    );
    expect(audioRows.length).toBeGreaterThan(0);
    expect(visualRows.length).toBeGreaterThan(0);
    for (const row of audioRows) {
      if (row.classList.contains('timeline-runway')) continue;
      expect(row.style.height).toBe(`${TIMELINE_AUDIO_TRACK_MIN_HEIGHT_PX}px`);
      expect(row.querySelector('.timeline-audio-dsp-pills')).toBeNull();
      expect(row.querySelectorAll('.timeline-track-controls button')).toHaveLength(5);
    }
    for (const row of visualRows) expect(row.style.height).toBe('62px');
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps the name and all five track controls in one unwrapped row', () => {
    const header = ruleBody(
      '.timeline-panel .timeline-track-header:has(> .timeline-track-controls)',
    );
    expect(header).toMatch(/flex-flow:\s*row nowrap;/);
    expect(header).not.toMatch(/grid/);
    const controls = ruleBody('.timeline-track-controls');
    expect(controls).toMatch(/flex:\s*none;/);
    expect(controls).toMatch(/flex-wrap:\s*nowrap;/);
    expect(controls).not.toMatch(/position:\s*absolute;|pointer-events:\s*none;/);
  });

  it('renders crisp video/audio SVG track icons without visible V1/A1/name text while preserving accessible labels', async () => {
    const custom = 'تدوین — A very long custom track name';
    const mounted = await mount({ names: ['V1', custom] });
    const automatic = mounted.container.querySelector('[aria-label="V1 track"]')!;
    expect(automatic.querySelector('.timeline-track-label')?.textContent).toBe('');
    expect(automatic.querySelector('.timeline-track-family-icon svg')).not.toBeNull();
    expect(automatic.querySelector('.timeline-track-label')?.getAttribute('title')).toBe('V1');
    expect(automatic.querySelectorAll('.timeline-track-controls button')).toHaveLength(5);
    const named = mounted.container.querySelector(`[aria-label="V2 ${custom} track"]`)!;
    expect(named.querySelector('.timeline-track-label')?.textContent).toBe('');
    expect(named.querySelector('.timeline-track-family-icon svg')).not.toBeNull();
    expect(named.querySelector('.timeline-track-label')?.getAttribute('title')).toBe(
      `V2 ${custom}`,
    );
    await unmount(mounted);
  });

  it('keeps the icon-only track label compact and center-aligned even with 100 tracks', async () => {
    const persianName = 'لایه گرافیکی خیلی طولانی برای عنوان فارسی تدوین در تایم‌لاین';
    const names = Array.from({ length: 100 }, (_, i) => (i === 99 ? persianName : undefined));
    const mounted = await mount({ trackCount: 100, names });
    const v100Row = mounted.container.querySelector<HTMLElement>(
      `[aria-label="V100 ${persianName} track"]`,
    );
    expect(v100Row).not.toBeNull();
    expect(v100Row!.querySelector('.timeline-track-label')?.textContent).toBe('');
    expect(v100Row!.querySelector('.timeline-track-family-icon svg')).not.toBeNull();
    expect(v100Row!.querySelectorAll('.timeline-track-controls button')).toHaveLength(5);

    const labelRule = ruleBody('.timeline-track-label');
    expect(labelRule).toMatch(/align-items:\s*center;/);
    expect(labelRule).toMatch(/min-width:\s*0;/);
    expect(labelRule).toMatch(/overflow:\s*hidden;/);

    const familyIconRule = ruleBody('.timeline-track-family-icon');
    expect(familyIconRule).toMatch(/flex:\s*none;/);

    await unmount(mounted);
  });

  it('lets the lane area and the titles column run to the rounded bottom of the panel', () => {
    const frame = ruleBody('.timeline-tracks-frame');
    expect(frame).toMatch(/flex:\s*1 1 auto;/);
    expect(frame).toMatch(/min-height:\s*0;/);
    expect(frame).toMatch(/border-radius:\s*var\(--joy-radius-inner\);/);
    // The titles column and the lane surface are painted by the frame itself.
    expect(frame).toMatch(/var\(--timeline-gutter-bg\) 0 var\(--timeline-track-gutter-width\)/);
    expect(frame).toMatch(/var\(--timeline-lane-bg\)/);

    const tracks = ruleBody('.timeline-tracks');
    expect(tracks).toMatch(/flex-direction:\s*column;/);
    expect(tracks).toMatch(/overflow:\s*auto;/);
    expect(tracks).toMatch(/min-height:\s*0;/);

    const inner = ruleBody('.timeline-tracks-inner');
    expect(inner).toMatch(/flex:\s*1 0 auto;/);
    expect(inner).toMatch(/align-content:\s*start;/);

    const panel = ruleBody('.timeline-panel');
    const padding = /padding:\s*([\d.]+)rem ([\d.]+)rem ([\d.]+)rem;/.exec(panel)!;
    expect(padding[3]).toBe(padding[2]);

    const header = ruleBody('.timeline-panel .timeline-track-header');
    expect(header).toMatch(/position:\s*sticky;/);
    expect(header).toMatch(/left:\s*0;/);
    expect(header).toMatch(/align-self:\s*stretch;/);
  });

  it('gives the resize handle an 8 px hit area with a 1 px line that turns theme yellow', () => {
    const handle = ruleBody('.timeline-gutter-resizer');
    expect(parseFloat(/width:\s*(\d+)px;/.exec(handle)![1]!)).toBeGreaterThanOrEqual(8);
    expect(handle).toMatch(/cursor:\s*col-resize;/);
    expect(handle).toMatch(/left:\s*calc\(var\(--timeline-track-gutter-width\) - 8px\);/);
    expect(ruleBody('.timeline-gutter-resizer::after')).toMatch(/width:\s*1px;/);
    expect(appCss).toMatch(
      /\.timeline-gutter-resizer:hover::after,\s*\.timeline-gutter-resizer:focus-visible:not\(\[data-joy-pointer-focus\]\)::after,\s*\.timeline-gutter-resizer\.is-dragging::after\s*\{\s*background:\s*var\(--joy-accent\);/,
    );
  });

  it('seals the #262626 gutter with a permanent 1px vertical seam, non-inheriting --timeline-scroll-left, uniform 0px row gaps, video-only default color dots, and gutter-inset scrollbar', async () => {
    expect(appCss).toMatch(/@property\s+--timeline-scroll-left\s*\{[\s\S]*?inherits:\s*false;/u);

    const scopeTokens = ruleBody('.timeline-panel,\n.dual-time');
    expect(scopeTokens).toMatch(/--timeline-gutter-bg:\s*var\(--joy-bg-panel\);/);
    expect(scopeTokens).toMatch(/--timeline-lane-bg:\s*var\(--joy-bg-panel\);/);
    expect(scopeTokens).not.toContain('#202020');

    const seam = ruleBody('.timeline-tracks-frame::after');
    expect(seam).toMatch(/position:\s*absolute;/);
    expect(seam).toMatch(/top:\s*0;/);
    expect(seam).toMatch(/bottom:\s*0;/);
    expect(seam).toMatch(/left:\s*calc\(var\(--timeline-track-gutter-width\) - 1px\);/);
    expect(seam).toMatch(/width:\s*1px;/);
    expect(seam).toMatch(/background:\s*var\(--joy-border-strong\);/);
    expect(seam).toMatch(/z-index:\s*15;/);

    const inner = ruleBody('.timeline-tracks-inner');
    expect(inner).toMatch(/gap:\s*0;/);
    const audioFirst = ruleBody('.timeline-track--audio-first');
    expect(audioFirst).toMatch(/margin-top:\s*0;/);

    const lane = ruleBody('.timeline-lane');
    expect(lane).toMatch(/z-index:\s*1;/);
    expect(lane).toMatch(/isolation:\s*isolate;/);
    expect(appCss).not.toContain('clip-path: inset(0 0 0 var(--timeline-scroll-left');

    const propHeader = ruleBody('.timeline-property-lanes-header');
    expect(propHeader).toMatch(/width:\s*var\(--timeline-track-gutter-width\);/);

    expect(clipChromeCss).toMatch(
      /\.timeline-clip\[data-clip-chrome-v116='true'\]\s+\.timeline-clip-name-sticky\s*\{[^}]*left:\s*calc\(var\(--timeline-track-gutter-width, 192px\) \+ 6px\);/u,
    );
    expect(clipChromeCss).toMatch(
      /\.timeline-clip\[data-clip-chrome-v116='true'\]\s*\{[^}]*box-shadow:\s*none;/u,
    );

    const { timeline, visual } = buildTimelineElementsShowcase();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const noop = vi.fn();
    await act(async () => {
      root.render(
        <TimelinePanel
          project={timeline}
          elementKinds={readTimelineElementKindMap(visual)}
          playheadUs={0}
          playing={false}
          selectedIds={[]}
          viewport={{ originUs: 0, pixelsPerSecond: 20 }}
          onViewportChange={noop}
          autoFit={false}
          onAutoFitChange={noop}
          onTogglePlayback={noop}
          onSeek={noop}
          onToggleSelection={noop}
          onClearSelection={noop}
          onDispatch={noop}
        />,
      );
    });
    const scroller = container.querySelector<HTMLElement>('.timeline-tracks')!;
    expect(scroller.getAttribute('data-overlay-scrollbar-inset-left')).toBe('192');

    // Visual tracks carry their clip-type --track-dot-default and VideoIcon, while Audio tracks use beamed eighth-note MusicNoteIcon and default to neutral gray.
    const visualTrack = container.querySelector<HTMLElement>(
      '.timeline-track[data-track-family="visual"]:not(.timeline-runway)',
    )!;
    const visualDot = visualTrack.querySelector<HTMLElement>('.timeline-track-color-trigger-dot')!;
    expect(visualDot.style.getPropertyValue('--track-dot-default')).not.toBe('');

    const audioTrack = container.querySelector<HTMLElement>(
      '.timeline-track[data-track-family="audio"]:not(.timeline-runway)',
    )!;
    const audioDot = audioTrack.querySelector<HTMLElement>('.timeline-track-color-trigger-dot')!;
    expect(audioDot.style.getPropertyValue('--track-dot-default')).toBe('');
    // MusicNoteIcon draws two notehead circles (distinct from SpeakerOnIcon cone path on Mute button).
    expect(audioTrack.querySelectorAll('.timeline-track-family-icon svg circle')).toHaveLength(2);

    await act(async () => root.unmount());
    container.remove();
  });
});
