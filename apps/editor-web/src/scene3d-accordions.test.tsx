// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addPrimitiveNodeToScene,
  createDefaultEditableSceneDocument,
} from './scene3d-authoring.js';
import { JoyCode3DViewer } from './JoyCode3DViewer.js';

vi.mock('three', async (importOriginal) => {
  const three = await importOriginal<typeof THREE>();
  return {
    ...three,
    WebGLRenderer: class {
      domElement = document.createElement('canvas');
      shadowMap = { enabled: false };
      outputColorSpace = '';
      setSize() {}
      setPixelRatio() {}
      render() {}
      dispose() {}
    },
  };
});

vi.mock('three/examples/jsm/controls/OrbitControls.js', async () => {
  const { Vector3 } = await import('three');
  return {
    OrbitControls: class {
      target = new Vector3();
      enableDamping = false;
      dampingFactor = 0;
      update() {}
      dispose() {}
    },
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(here, 'scene3d-accordions.css');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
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
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('3D Scene accordions & full-width parameter groups (3C-05)', () => {
  it('renders SectionAccordion sections with multi-open toggling, zero fieldset boxes, and human-readable labels', async () => {
    const baseDoc = createDefaultEditableSceneDocument('scene-3c05');
    const docWithCube = addPrimitiveNodeToScene(baseDoc, {
      spec: { kind: 'cube', width: 1, height: 1, depth: 1 },
    }).scene;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <JoyCode3DViewer
          editableScene={docWithCube}
          onAddToTimeline={vi.fn(async () => undefined)}
        />,
      );
    });

    const sidebar = container.querySelector('.joy-code-3d-sidebar')!;
    expect(sidebar).not.toBeNull();
    // Boxed fieldset cards are completely replaced by shared SectionAccordion sections.
    expect(sidebar.querySelectorAll('fieldset.joy-code-3d-section')).toHaveLength(0);

    const sections = [...sidebar.querySelectorAll<HTMLElement>('section.section-accordion')];
    const titles = sections.map((section) => section.getAttribute('aria-label'));
    expect(titles).toEqual([
      'Outliner',
      'Transform',
      'Presets & Framing',
      'Primitives',
      'Material',
      'Camera & Path',
      'Lighting',
    ]);

    // Default open state: Outliner + Transform open, secondary groups collapsed.
    const triggerFor = (label: string) =>
      sidebar.querySelector<HTMLButtonElement>(
        `section[aria-label="${label}"] > h3 > button.section-accordion-trigger`,
      )!;

    expect(triggerFor('Outliner').getAttribute('aria-expanded')).toBe('true');
    expect(triggerFor('Transform').getAttribute('aria-expanded')).toBe('true');
    expect(triggerFor('Presets & Framing').getAttribute('aria-expanded')).toBe('false');
    expect(triggerFor('Lighting').getAttribute('aria-expanded')).toBe('false');

    // Multi-open independent toggling: opening Lighting and Presets keeps Outliner & Transform open.
    await act(async () => {
      triggerFor('Presets & Framing').click();
      triggerFor('Lighting').click();
    });
    expect(triggerFor('Outliner').getAttribute('aria-expanded')).toBe('true');
    expect(triggerFor('Transform').getAttribute('aria-expanded')).toBe('true');
    expect(triggerFor('Presets & Framing').getAttribute('aria-expanded')).toBe('true');
    expect(triggerFor('Lighting').getAttribute('aria-expanded')).toBe('true');

    // Human-readable preset and framing labels without raw kebab-case slugs.
    const presetSelect = sidebar.querySelector<HTMLSelectElement>('[aria-label="Scene preset"]')!;
    const presetLabels = [...presetSelect.options].map((o) => o.textContent);
    expect(presetLabels).toContain('Proportioned Human');
    expect(presetLabels.every((label) => !label?.includes('-'))).toBe(true);

    const shotSelect = sidebar.querySelector<HTMLSelectElement>(
      '[aria-label="Camera framing preset"]',
    )!;
    const shotLabels = [...shotSelect.options].map((o) => o.textContent);
    expect(shotLabels).toEqual(['Full Body 3/4', 'Medium Reaction', 'Fit']);

    // Full-width CompactFieldGroup rows used across Outliner, Transform, Primitives, Material, Camera, and Lighting.
    expect(sidebar.querySelectorAll('.compact-field-group').length).toBeGreaterThanOrEqual(8);
    expect(sidebar.querySelectorAll('.joy-code-3d-row')).toHaveLength(0);
  });

  it('uses solid-black field interiors, hides native spinners, and respects pointer-vs-keyboard focus law', () => {
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('var(--joy-bg-input, #000000)');
    expect(css).toContain('-webkit-inner-spin-button');
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) auto');
    expect(css).toMatch(
      /\.joy-code-3d-sidebar \.section-accordion-content\[hidden\]\s*\{\s*display:\s*none;\s*\}/,
    );
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });
});
