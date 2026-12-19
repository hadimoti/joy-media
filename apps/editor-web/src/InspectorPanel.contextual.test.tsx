// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import { afterEach, describe, expect, it } from 'vitest';
import { InspectorPanel } from './InspectorPanel.js';
import { AgentPresenceProvider, createAgentPresenceStore } from './agent-presence.js';
import {
  buildPairedSequenceFrameRateEdit,
  createInspectorContextualShellState,
  switchInspectorShellMode,
  toggleInspectorAccordion,
} from './inspector-contextual-shell.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(here, 'InspectorPanel.css');

function makeProject(): JoyProjectV1 {
  return {
    schemaVersion: 1,
    id: 'proj-4b',
    title: 'Main Sequence',
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-16T00:00:00Z',
    rootCompositionId: 'comp-1',
    settings: { defaultLocale: 'en-US' },
    compositions: {
      'comp-1': {
        id: 'comp-1',
        name: 'Hero Cut',
        width: 1920,
        height: 1080,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 24, den: 1 },
        durationUs: 12_000_000,
        background: '#000000',
        tracks: [
          {
            id: 'V1',
            name: 'V1',
            kind: 'video',
            muted: false,
            locked: false,
            clips: [{ id: 'c1' }] as never[],
          },
          {
            id: 'A1',
            name: 'A1',
            kind: 'audio',
            muted: false,
            locked: false,
            clips: [{ id: 'c2' }, { id: 'c3' }] as never[],
          },
        ],
      },
    },
    assets: {},
    visualObjects: {},
    variables: {},
    markers: [],
  } as unknown as JoyProjectV1;
}

const CLIP_OBJ = {
  id: 'clip-obj-1',
  kind: 'video',
  transform: {
    x: 10,
    y: 20,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
} as unknown as VisualObjectV1;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('Inspector contextual Edit/Color shell & black rows (4B-01 / 4B-02)', () => {
  it('exposes Stage/FPS/Contents and Output Color on idle sequence selection instead of dead Select-a-clip prose', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <InspectorPanel
          object={undefined}
          project={makeProject()}
          compositionTiming={<div data-testid="paired-fps-editor">FPS 24</div>}
          allObjects={{}}
          playheadUs={0}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });

    expect(container.textContent).not.toContain('Select a clip');
    expect(container.querySelector('[data-testid="inspector-sequence-idle"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="paired-fps-editor"]')).not.toBeNull();
    expect(container.textContent).toContain('1920px');
    expect(container.textContent).toContain('1080px');
    expect(container.textContent).toContain('24 fps');
    expect(container.textContent).toContain('3');

    // Toggle to Color mode -> shows Output Color while preserving sequence target.
    const colorTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent === 'Color',
    )!;
    expect(colorTab).toBeDefined();
    await act(async () => colorTab.click());
    expect(container.querySelector('[data-color-target="output"]')).not.toBeNull();
    expect(container.textContent).toContain('Output Color');
    expect(container.textContent).toContain('Primary');
  });

  it('replaces 7 subtabs in contextual shell mode and preserves clip target + accordion state across Edit/Color toggles', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <InspectorPanel
          object={CLIP_OBJ}
          selectedClipId="clip-1"
          selectedName="Hero Shot"
          selectedKind="video"
          selectedTrackName="V1"
          project={makeProject()}
          allObjects={{ [CLIP_OBJ.id]: CLIP_OBJ }}
          playheadUs={0}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });

    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(['Edit', 'Color']);

    // All accordions start closed by default in contextual shell mode.
    const transformToggle = container.querySelector<HTMLButtonElement>(
      '.inspector-section-toggle',
    )!;
    expect(transformToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => transformToggle.click());
    expect(transformToggle.getAttribute('aria-expanded')).toBe('true');

    // Toggle to Color, then back to Edit -> manually opened Transform stays open.
    await act(async () => tabs[1]!.click());
    expect(container.querySelector('[data-color-target="clip-1"]')).not.toBeNull();

    await act(async () => tabs[0]!.click());
    expect(
      container
        .querySelector<HTMLButtonElement>('.inspector-section-toggle')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
  });

  it('auto-opens targeted Inspector accordions while Joy Code is active and auto-closes them when Joy Code moves away or finishes', async () => {
    const store = createAgentPresenceStore();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AgentPresenceProvider store={store}>
          <InspectorPanel
            object={CLIP_OBJ}
            selectedClipId="clip-1"
            selectedName="Hero Shot"
            selectedKind="video"
            selectedTrackName="V1"
            project={makeProject()}
            allObjects={{ [CLIP_OBJ.id]: CLIP_OBJ }}
            playheadUs={0}
            onSetStatic={() => undefined}
            onDispatch={() => undefined}
          />
        </AgentPresenceProvider>,
      );
    });

    const transformToggle = () =>
      container!.querySelector<HTMLButtonElement>('.inspector-section-toggle')!;
    const effectsTrigger = () =>
      [...container!.querySelectorAll<HTMLButtonElement>('.section-accordion-trigger')].find(
        (btn) => btn.textContent?.includes('Effects'),
      )!;

    // Closed by default.
    expect(transformToggle().getAttribute('aria-expanded')).toBe('false');
    expect(effectsTrigger().getAttribute('aria-expanded')).toBe('false');

    // Joy Code actively targets Transform -> Transform auto-opens while Effects stays closed.
    await act(async () => {
      store.dispatch({
        protocolVersion: 1,
        runId: 'run-acc-1',
        seq: 1,
        at: '2026-12-17T08:00:00Z',
        revision: 1,
        kind: 'activity',
        phase: 'applying',
        operationKind: 'object.setTransformProperty',
        targets: [{ panelId: 'inspector', sectionId: 'visual' }],
      });
    });
    expect(transformToggle().getAttribute('aria-expanded')).toBe('true');
    expect(effectsTrigger().getAttribute('aria-expanded')).toBe('false');

    // Joy Code moves to Effects -> Transform auto-closes, Effects auto-opens.
    await act(async () => {
      store.dispatch({
        protocolVersion: 1,
        runId: 'run-acc-1',
        seq: 2,
        at: '2026-12-17T08:00:01Z',
        revision: 1,
        kind: 'activity',
        phase: 'applying',
        operationKind: 'effect.setParam',
        targets: [{ panelId: 'inspector', sectionId: 'effects' }],
      });
    });
    expect(transformToggle().getAttribute('aria-expanded')).toBe('false');
    expect(effectsTrigger().getAttribute('aria-expanded')).toBe('true');

    // Joy Code finishes -> Effects auto-closes cleanly back to all-closed state.
    await act(async () => {
      store.dispatch({
        protocolVersion: 1,
        runId: 'run-acc-1',
        seq: 3,
        at: '2026-12-17T08:00:02Z',
        revision: 1,
        kind: 'completed',
        phase: 'completed',
        targets: [{ panelId: 'agent', sectionId: 'composer' }],
      });
    });
    expect(transformToggle().getAttribute('aria-expanded')).toBe('false');
    expect(effectsTrigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('commits paired sequence FPS as one undoable edit preserving elapsed times and explicit export preset', () => {
    const state = toggleInspectorAccordion(
      createInspectorContextualShellState('clip-1'),
      'effects',
      true,
    );
    const inColor = switchInspectorShellMode(state, 'color');
    expect(inColor.targetId).toBe('clip-1');
    expect(inColor.openSections.effects).toBe(true);

    const edit = buildPairedSequenceFrameRateEdit(
      {
        timelineFrameRate: { num: 30, den: 1 },
        compositionFrameRate: { num: 30, den: 1 },
        authoredElapsedTimesUs: [1_500_000, 4_250_000],
        explicitExportPresetId: 'youtube-1080',
      },
      { num: 60, den: 1 },
    )!;
    expect(edit.commitCount).toBe(1);
    expect(edit.next.timelineFrameRate).toEqual({ num: 60, den: 1 });
    expect(edit.next.compositionFrameRate).toEqual({ num: 60, den: 1 });
    expect(edit.next.authoredElapsedTimesUs).toEqual([1_500_000, 4_250_000]);
    expect(edit.next.explicitExportPresetId).toBe('youtube-1080');
  });

  it('enforces opaque black fields/checkboxes, hidden spinners, non-absolute link button, and 3-column triplet rows (4B-02)', () => {
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('var(--joy-bg-input, #000000)');
    expect(css).toContain('-webkit-inner-spin-button');
    expect(css).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))');
    expect(css).toContain('overflow-y: auto');
    expect(css).not.toMatch(
      /\.inspector-grid-group\s+\.inspector-link-toggle\s*\{[^}]*position:\s*absolute/,
    );
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('reads live timelineComposition clip counts, scopes Audio vs Text accordions cleanly, and formats Speed & Time summary to 2 decimals (BUG-08, BUG-11, BUG-12)', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const emptyVisualProject: JoyProjectV1 = {
      ...makeProject(),
      compositions: {
        'comp-1': {
          ...makeProject().compositions['comp-1']!,
          tracks: [],
          durationUs: 0,
        },
      },
    };

    // 1. BUG-08: Idle sequence reads live timelineComposition tracks & clips instead of showing "0 clips"
    await act(async () => {
      root!.render(
        <InspectorPanel
          object={undefined}
          project={emptyVisualProject}
          timelineComposition={{
            name: 'Live Cut',
            width: 1920,
            height: 1080,
            frameRate: { num: 30, den: 1 },
            durationUs: 0,
            tracks: [
              { clips: [{ startUs: 0, durationUs: 11_000_000 }] },
              { clips: [] },
            ],
          }}
          allObjects={{}}
          playheadUs={0}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });
    expect(container.textContent).toContain('1 clip');
    expect(container.textContent).not.toContain('0 clips');

    // 2. BUG-11 + BUG-12: Pure Audio clip (Title-Case "Audio") hides visual Transform/Effects/Animation and shows clean 23.61s Speed summary
    await act(async () => {
      root!.render(
        <InspectorPanel
          object={CLIP_OBJ}
          selectedClipId="aud-clip-1"
          selectedName="01 servo small servo movement 0"
          selectedKind="Audio"
          selectedTrackName="A1"
          project={emptyVisualProject}
          audioState={{
            clips: { 'aud-clip-1': { gain: 1, pan: 0, mute: false, solo: false } },
            buses: [],
            effects: [],
          }}
          clipSpeed={{ rate: 1, supportsReverse: true, durationUs: 23_613_333 }}
          allObjects={{ [CLIP_OBJ.id]: CLIP_OBJ, other: { ...CLIP_OBJ, id: 'other' } }}
          playheadUs={0}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });
    expect(container.textContent).toContain('Audio');
    expect(container.textContent).toContain('23.61s');
    expect(container.textContent).not.toContain('23.613333 s');
    expect(container.textContent).not.toContain('Transform');
    expect(container.textContent).not.toContain('Animation & Parent');
    expect(container.textContent).not.toContain('Effects');

    // 3. BUG-11: Text clip hides bogus Audio 100% accordion
    const textObj = {
      ...CLIP_OBJ,
      id: 'txt-obj-1',
      kind: 'text',
      text: 'سلام دنیا — JOY Media',
    } as unknown as VisualObjectV1;
    await act(async () => {
      root!.render(
        <InspectorPanel
          object={textObj}
          selectedClipId="txt-clip-1"
          selectedName="سلام دنیا — JOY Media"
          selectedKind="Text"
          selectedTrackName="V2"
          project={emptyVisualProject}
          audioState={{
            clips: { 'txt-clip-1': { gain: 1, pan: 0, mute: false, solo: false } },
            buses: [],
            effects: [],
          }}
          allObjects={{ [textObj.id]: textObj }}
          playheadUs={0}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
        />,
      );
    });
    expect(container.textContent).toContain('Transform');
    expect(container.querySelector('#insp-gain')).toBeNull();
    const headings = [...container.querySelectorAll('h3')].map((h) => h.textContent?.trim());
    expect(headings).not.toContain('Audio');
  });
});
