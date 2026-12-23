// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ContextType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import {
  VisualObjectProjectHistory,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { EditorPanelContext } from './editor-panel-context.js';
import { MotionPanel } from './MotionPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const here = dirname(fileURLToPath(import.meta.url));

function makeProject(): JoyProjectV1 {
  const obj: VisualObjectV1 = {
    id: 'clip-1',
    kind: 'text',
    text: 'Title',
    transform: {
      x: 960,
      y: 540,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
  };
  return {
    schemaVersion: 1,
    id: 'proj-1',
    title: 'Quiet Motion',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rootCompositionId: 'root',
    settings: { defaultLocale: 'en' },
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 1920,
        height: 1080,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 4_000_000,
        background: '#000000',
        tracks: [],
      },
    },
    assets: {},
    variables: {},
    markers: [],
    visualObjects: { 'clip-1': obj },
    captionDocuments: {},
    pluginData: {},
  };
}

describe('MotionPanel quiet cards and direct preset application (2B-02, 2B-03)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('renders >= 24 quiet idle cards that animate only on hover/focus, filters by category/duration, and applies coexisting In+Out presets', async () => {
    const project = makeProject();
    const history = new VisualObjectProjectHistory(project);
    let currentProject = history.present;
    const onDispatch = vi.fn((tx: VisualObjectTransaction) => {
      history.apply(tx);
      currentProject = history.present;
    });

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderWith = async (proj: JoyProjectV1) => {
      const ctx = { visualProject: proj } as NonNullable<ContextType<typeof EditorPanelContext>>;
      await act(async () => {
        root!.render(
          <EditorPanelContext.Provider value={ctx}>
            <MotionPanel
              object={proj.visualObjects['clip-1']}
              allObjects={proj.visualObjects}
              compositionDurationUs={4_000_000}
              playheadUs={0}
              onSeek={vi.fn()}
              onDispatch={onDispatch}
              onAddHtmlSceneToSelection={vi.fn()}
            />
          </EditorPanelContext.Provider>,
        );
      });
    };

    await renderWith(currentProject);

    const cards = [...container.querySelectorAll<HTMLElement>('.motion-card.is-quiet')];
    expect(cards.length).toBeGreaterThanOrEqual(24);
    for (const card of cards) {
      expect(card.querySelector('.motion-card-live img')?.getAttribute('src')).toBe(
        '/assets/motion-plane.webp',
      );
      expect(card.style.getPropertyValue('--joy-motion-preview-anim')).toMatch(/^m-/);
    }
    // Idle cards NEVER animate continuously at rest.
    expect(cards.every((c) => c.getAttribute('data-preview-animating') === 'false')).toBe(true);

    // Focus/hover activates preview on that card only.
    const fadeInCard = container.querySelector<HTMLElement>('[data-motion-id="joy-fade-in"]')!;
    await act(async () => {
      fadeInCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(fadeInCard.getAttribute('data-preview-animating')).toBe('true');

    // Change duration to 0.5s
    const durationSelect = container.querySelector<HTMLSelectElement>(
      '#motion-preset-duration-select',
    )!;
    await act(async () => {
      durationSelect.value = '500000';
      durationSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(fadeInCard.style.getPropertyValue('--joy-motion-preview-anim')).toMatch(/500ms .* 1$/);
    // Click Fade In card -> applies through shared authority, shows subtle active hairline
    const applyFadeIn = fadeInCard.querySelector<HTMLButtonElement>('.motion-card-apply-surface')!;
    await act(async () => applyFadeIn.click());
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(fadeInCard.getAttribute('data-active-preset')).toBe('true');

    await renderWith(currentProject);

    // Filter to Out category and apply Fade Out -> coexists on opacity without overwriting In keys!
    const outTab = container.querySelector<HTMLButtonElement>('[data-motion-category="out"]')!;
    await act(async () => outTab.click());
    const fadeOutCard = container.querySelector<HTMLElement>('[data-motion-id="joy-fade-out"]')!;
    const applyFadeOut = fadeOutCard.querySelector<HTMLButtonElement>(
      '.motion-card-apply-surface',
    )!;
    await act(async () => applyFadeOut.click());
    expect(onDispatch).toHaveBeenCalledTimes(2);

    const opacityKeys =
      currentProject.visualObjects['clip-1']?.animations?.opacity?.keyframes ?? [];
    expect(opacityKeys.map((k) => k.timeUs)).toEqual(
      expect.arrayContaining([0, 500_000, 3_500_000, 4_000_000]),
    );

    await renderWith(currentProject);
    const clearBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear motion"]',
    )!;
    expect(clearBtn.disabled).toBe(false);
    await act(async () => clearBtn.click());
    expect(onDispatch).toHaveBeenCalledTimes(3);

    const css = readFileSync(join(here, 'MotionPanel.css'), 'utf8');
    expect(css).toContain('animation: none !important;');
    expect(css).toContain('background: var(--joy-bg-input, #000000);');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('produces non-blocking status feedback when applying with no selection without locking navigation', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const onDispatch = vi.fn();

    await act(async () => {
      root!.render(
        <MotionPanel
          object={undefined}
          allObjects={{}}
          compositionDurationUs={4_000_000}
          playheadUs={0}
          onSeek={vi.fn()}
          onDispatch={onDispatch}
          onAddHtmlSceneToSelection={vi.fn()}
        />,
      );
    });

    const fadeInBtn = container.querySelector<HTMLButtonElement>(
      '[data-motion-id="joy-fade-in"] .motion-card-apply-surface',
    )!;
    await act(async () => fadeInBtn.click());
    expect(onDispatch).not.toHaveBeenCalled();
    expect(container.querySelector('.motion-feedback-bar')?.textContent).toContain(
      'Select a visual clip',
    );
    // Category tabs remain fully navigable.
    const outTab = container.querySelector<HTMLButtonElement>('[data-motion-category="out"]')!;
    await act(async () => outTab.click());
    expect(outTab.getAttribute('aria-selected')).toBe('true');
  });

  it('anchors Fade In and Fade Out presets to the selected clip start/end even when playhead is elsewhere on a 60s composition (BUG-QA-08)', async () => {
    const base = makeProject();
    const project: JoyProjectV1 = {
      ...base,
      compositions: {
        root: {
          ...base.compositions.root!,
          durationUs: 60_000_000,
        },
      },
      pluginData: {
        'joy.clipObjects': { 'beat-4-clip': 'clip-1' },
      },
      universalTimeline: {
        schemaVersion: 1,
        items: [
          {
            id: 'beat-4-clip',
            compositionId: 'root',
            trackId: 'V2',
            elementKind: 'text',
            startUs: 12_000_000,
            durationUs: 4_000_000,
            source: { kind: 'object', id: 'clip-1' },
            withinTrackOrder: 0,
          },
        ],
      },
    };
    const history = new VisualObjectProjectHistory(project);
    let currentProject = history.present;
    const onDispatch = vi.fn((tx: VisualObjectTransaction) => {
      history.apply(tx);
      currentProject = history.present;
    });

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const renderPanel = async (proj: JoyProjectV1) => {
      const ctx = { visualProject: proj } as NonNullable<ContextType<typeof EditorPanelContext>>;
      await act(async () => {
        root!.render(
          <EditorPanelContext.Provider value={ctx}>
            <MotionPanel
              object={proj.visualObjects['clip-1']}
              allObjects={proj.visualObjects}
              selectedClipId="beat-4-clip"
              compositionDurationUs={60_000_000}
              playheadUs={2_000_000}
              onSeek={vi.fn()}
              onDispatch={onDispatch}
              onAddHtmlSceneToSelection={vi.fn()}
            />
          </EditorPanelContext.Provider>,
        );
      });
    };

    await renderPanel(currentProject);
    const durationSelect = container.querySelector<HTMLSelectElement>(
      '#motion-preset-duration-select',
    )!;
    await act(async () => {
      durationSelect.value = '500000';
      durationSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Apply Fade In while playhead is at 2.0s -> MUST start at clip start (12.0s..12.5s), NOT 2.0s!
    const applyFadeIn = container.querySelector<HTMLButtonElement>(
      '[data-motion-id="joy-fade-in"] .motion-card-apply-surface',
    )!;
    await act(async () => applyFadeIn.click());
    await renderPanel(currentProject);

    // Apply Fade Out -> MUST end at clip end (15.5s..16.0s), NOT 59.5s..60.0s!
    const outTab = container.querySelector<HTMLButtonElement>('[data-motion-category="out"]')!;
    await act(async () => outTab.click());
    const applyFadeOut = container.querySelector<HTMLButtonElement>(
      '[data-motion-id="joy-fade-out"] .motion-card-apply-surface',
    )!;
    await act(async () => applyFadeOut.click());

    const opacityKeys =
      currentProject.visualObjects['clip-1']?.animations?.opacity?.keyframes ?? [];
    expect(opacityKeys.map((k) => k.timeUs)).toEqual(
      expect.arrayContaining([12_000_000, 12_500_000, 15_500_000, 16_000_000]),
    );
  });
});
