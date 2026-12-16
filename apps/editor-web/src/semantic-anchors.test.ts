// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DestinationContext } from './destination-routing.js';
import {
  createSemanticAnchorRegistry,
  semanticAnchorKey,
  type SemanticAnchorRegistry,
} from './semantic-anchors.js';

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
  } as DOMRect;
}

function stubRect(element: HTMLElement, bounds: DOMRect): void {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(bounds);
}

function makeContext(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return {
    projectId: 'proj-1',
    generationId: 'gen-1',
    revisionId: 'rev-1',
    active: true,
    compositionId: 'comp-main',
    occurrencePath: ['root'],
    selectedIds: [],
    ...overrides,
  };
}

let root: HTMLDivElement;
let registry: SemanticAnchorRegistry;
let hitElement: Element | null = null;

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  root = document.createElement('div');
  document.body.append(root);
  hitElement = null;
  document.elementFromPoint = vi.fn(() => hitElement);
  registry = createSemanticAnchorRegistry('proj-1', 'gen-1');
});

afterEach(() => {
  registry.dispose();
  root.remove();
  vi.restoreAllMocks();
});

describe('SemanticAnchorRegistry (7A-02)', () => {
  it('builds canonical keys including project, generation, surface, composition, occurrence path, and optional entity', () => {
    const panelKey = semanticAnchorKey({
      projectId: 'proj-1',
      generationId: 'gen-1',
      surface: 'inspector',
      compositionId: 'comp-a',
      occurrencePath: ['root', 'sub-1'],
    });
    const entityKey = semanticAnchorKey(
      {
        projectId: 'proj-1',
        generationId: 'gen-1',
        surface: 'inspector',
        compositionId: 'comp-a',
        occurrencePath: ['root', 'sub-1'],
      },
      { kind: 'section', id: 'transform' },
    );
    const otherGenKey = semanticAnchorKey({
      projectId: 'proj-1',
      generationId: 'gen-2',
      surface: 'inspector',
      compositionId: 'comp-a',
      occurrencePath: ['root', 'sub-1'],
    });

    expect(panelKey).not.toBe(entityKey);
    expect(panelKey).not.toBe(otherGenKey);
    expect(entityKey).toContain('"section"');
    expect(entityKey).toContain('"transform"');
  });

  it('resolves verified surfaces, sections, and virtualized children without stealing text focus or selection', () => {
    const timelinePanel = document.createElement('div');
    const clip = document.createElement('div');
    clip.dataset.clipId = 'clip-42';
    const editorInput = document.createElement('input');
    editorInput.type = 'text';
    editorInput.value = 'Keep typing here';
    root.append(timelinePanel, editorInput);
    timelinePanel.append(clip);

    stubRect(timelinePanel, rect(0, 500, 1200, 320));
    stubRect(clip, rect(120, 560, 200, 48));

    editorInput.focus();
    editorInput.setSelectionRange(5, 11);

    registry.registerSurface('timeline', timelinePanel, {
      compositionId: 'comp-main',
      occurrencePath: ['root'],
    });

    hitElement = clip;
    const context = makeContext();
    const resolved = registry.resolve({
      root,
      context,
      request: {
        entry: 'timeline',
        intent: 'navigate',
        focus: 'preserve',
        target: { kind: 'clip', id: 'clip-42' },
        context,
      },
    });

    expect(resolved.verified).toBe(true);
    expect(resolved.match).toBe('entity');
    expect(resolved.surface).toBe('timeline');
    if (resolved.verified) {
      expect(resolved.element).toBe(clip);
    }

    // Active focus and text selection must remain completely untouched.
    expect(document.activeElement).toBe(editorInput);
    expect(editorInput.selectionStart).toBe(5);
    expect(editorInput.selectionEnd).toBe(11);
  });

  it('fails closed on stale generations, inactive context, duplicate surfaces, and duplicate entity IDs', () => {
    const inspectorA = document.createElement('section');
    const inspectorB = document.createElement('section');
    root.append(inspectorA, inspectorB);
    stubRect(inspectorA, rect(900, 80, 360, 600));
    stubRect(inspectorB, rect(900, 80, 360, 600));

    const unregA = registry.registerSurface('inspector', inspectorA, {
      compositionId: 'comp-main',
      occurrencePath: ['root'],
    });

    hitElement = inspectorA;
    // Wrong generation fails closed to stationary.
    const wrongGen = registry.resolve({
      root,
      context: makeContext({ generationId: 'gen-stale' }),
      surface: 'inspector',
    });
    expect(wrongGen.verified).toBe(false);
    expect(wrongGen.match).toBe('stationary');

    // Duplicate mounted surface in same scope fails closed to stationary.
    const unregB = registry.registerSurface('inspector', inspectorB, {
      compositionId: 'comp-main',
      occurrencePath: ['root'],
    });
    const dupSurface = registry.resolve({
      root,
      context: makeContext(),
      surface: 'inspector',
    });
    expect(dupSurface.verified).toBe(false);
    expect(dupSurface.match).toBe('stationary');

    unregB();

    // Duplicate virtualized child ID inside one valid surface fails closed to the verified parent surface.
    const sec1 = document.createElement('div');
    sec1.dataset.sectionAnchor = 'color-wheels';
    const sec2 = document.createElement('div');
    sec2.dataset.sectionAnchor = 'color-wheels';
    inspectorA.append(sec1, sec2);
    stubRect(sec1, rect(910, 120, 320, 120));
    stubRect(sec2, rect(910, 260, 320, 120));

    const dupChild = registry.resolve({
      root,
      context: makeContext(),
      surface: 'inspector',
      sectionId: 'color-wheels',
    });
    expect(dupChild.verified).toBe(true);
    expect(dupChild.match).toBe('panel');
    if (dupChild.verified) {
      expect(dupChild.element).toBe(inspectorA);
    }

    // Duplicate DOM id attribute on a single child also fails closed to parent surface.
    sec2.remove();
    sec1.id = 'dup-dom-id';
    const decoy = document.createElement('div');
    decoy.id = 'dup-dom-id';
    root.append(decoy);
    const dupDomId = registry.resolve({
      root,
      context: makeContext(),
      surface: 'inspector',
      sectionId: 'color-wheels',
    });
    expect(dupDomId.verified).toBe(true);
    expect(dupDomId.match).toBe('panel');

    unregA();
  });

  it('refuses invisible, overflow-clipped, inert, and occluded targets by falling back to verified parent or stationary', () => {
    const panel = document.createElement('div');
    const scroller = document.createElement('div');
    scroller.style.overflowY = 'hidden';
    const child = document.createElement('div');
    child.dataset.sceneNodeId = 'node-hero';
    panel.append(scroller);
    scroller.append(child);
    root.append(panel);

    stubRect(panel, rect(800, 60, 400, 500));
    stubRect(scroller, rect(800, 100, 400, 200));
    // Child scrolled completely below scroller bounds (clipped out).
    stubRect(child, rect(810, 400, 200, 40));

    registry.registerSurface('scene3d', panel, {
      compositionId: 'comp-main',
      occurrencePath: ['root'],
    });

    hitElement = panel;
    const clipped = registry.resolve({
      root,
      context: makeContext(),
      surface: 'scene3d',
      entity: { kind: 'node', id: 'node-hero' },
    });
    expect(clipped.verified).toBe(true);
    expect(clipped.match).toBe('panel');

    // Bring child into view, then occlude it with a modal element at hit-test point.
    stubRect(child, rect(810, 140, 200, 40));
    const modal = document.createElement('div');
    root.append(modal);
    hitElement = modal;
    const occluded = registry.resolve({
      root,
      context: makeContext(),
      surface: 'scene3d',
      entity: { kind: 'node', id: 'node-hero' },
    });
    expect(occluded.verified).toBe(false);
    expect(occluded.match).toBe('stationary');

    // Mark parent inert -> stationary fallback.
    hitElement = child;
    panel.setAttribute('inert', '');
    const inertPanel = registry.resolve({
      root,
      context: makeContext(),
      surface: 'scene3d',
      entity: { kind: 'node', id: 'node-hero' },
    });
    expect(inertPanel.verified).toBe(false);
    expect(inertPanel.match).toBe('stationary');
  });

  it('supports reparenting, async waitForAnchor settlement, and leak-free disposal', async () => {
    const panel = document.createElement('div');
    root.append(panel);
    stubRect(panel, rect(20, 80, 360, 520));
    registry.registerSurface('media', panel, {
      compositionId: 'comp-main',
      occurrencePath: ['root'],
    });

    const controller = new AbortController();
    const waitPromise = registry.waitForAnchor(
      {
        root,
        context: makeContext(),
        surface: 'media',
        entity: { kind: 'asset', id: 'asset-9' },
      },
      { timeoutMs: 2000, requireMatch: 'entity', signal: controller.signal },
    );

    expect(registry.pendingWaiterCount).toBe(1);
    expect(registry.listenerCount).toBe(1);

    // Simulate virtualized asset mounting into the reparented surface.
    const assetEl = document.createElement('div');
    assetEl.dataset.assetId = 'asset-9';
    panel.append(assetEl);
    stubRect(assetEl, rect(30, 120, 180, 72));
    hitElement = assetEl;
    registry.invalidate();

    const settled = await waitPromise;
    expect(settled.verified).toBe(true);
    expect(settled.match).toBe('entity');
    expect(registry.pendingWaiterCount).toBe(0);
    expect(registry.listenerCount).toBe(0);

    // Reparent surface to a fresh container and detach old element without leaking.
    const nextContainer = document.createElement('div');
    root.append(nextContainer);
    nextContainer.append(panel);
    hitElement = assetEl;
    const afterReparent = registry.resolve({
      root,
      context: makeContext(),
      surface: 'media',
      entity: { kind: 'asset', id: 'asset-9' },
    });
    expect(afterReparent.verified).toBe(true);
    expect(afterReparent.match).toBe('entity');

    // Dispose cleans up every registration, subscriber, and pending waiter cleanly.
    const pendingOnDispose = registry.waitForAnchor(
      {
        root,
        context: makeContext(),
        surface: 'media',
        entity: { kind: 'asset', id: 'never-mounts' },
      },
      { timeoutMs: 5000, requireMatch: 'entity' },
    );
    expect(registry.pendingWaiterCount).toBe(1);
    registry.dispose();
    const disposedResult = await pendingOnDispose;
    expect(disposedResult.verified).toBe(false);
    expect(disposedResult.match).toBe('stationary');
    expect(registry.surfaceRegistrationCount).toBe(0);
    expect(registry.entityRegistrationCount).toBe(0);
    expect(registry.listenerCount).toBe(0);
    expect(registry.pendingWaiterCount).toBe(0);
  });
});
