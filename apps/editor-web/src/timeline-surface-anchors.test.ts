// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureDestinationRequest,
  type DestinationContext,
  type DestinationTarget,
} from './destination-routing.js';
import { TimelineSurfaceAnchors } from './timeline-surface-anchors.js';

const current: DestinationContext = {
  active: true,
  projectId: 'project',
  generationId: 'editor-mount',
  revisionId: 'revision',
  compositionId: 'child',
  occurrencePath: ['outer', 'first-instance'],
  selectedIds: ['shared-clip'],
};
const clip = { kind: 'clip', id: 'shared-clip' } as const;
const track = { kind: 'track', id: 'track-1' } as const;

function request(target: DestinationTarget = clip, context = current, entry = 'timeline') {
  return captureDestinationRequest(entry, context, { target });
}

function mount(
  parent: HTMLElement,
  className: string,
  [x, y, width, height]: readonly [number, number, number, number] = [40, 100, 440, 230],
) {
  const element = document.createElement('div');
  element.className = className;
  const bounds = new DOMRect(x, y, width, height);
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(bounds);
  vi.spyOn(element, 'getClientRects').mockReturnValue(
    Object.assign([bounds], { item: (index: number) => (index === 0 ? bounds : null) }),
  );
  parent.append(element);
  return element;
}

function mountClip(parent: HTMLElement, bounds?: readonly [number, number, number, number]) {
  const node = mount(parent, 'timeline-clip', bounds ?? [112, 225, 85, 32]);
  node.dataset.clipId = clip.id;
  return node;
}

function expectAnchor(
  result: ReturnType<TimelineSurfaceAnchors['resolve']>,
  match: 'entity' | 'panel',
  element: HTMLElement,
) {
  expect(result).toMatchObject({ match, verified: true, surface: 'timeline' });
  if (result.verified) expect(result.element).toBe(element);
}

describe('Timeline surface anchors', () => {
  let root: HTMLElement;
  let registry: TimelineSurfaceAnchors;
  let originalHitTest: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = document.createElement('main');
    document.body.append(root);
    registry = new TimelineSurfaceAnchors(current.projectId, current.generationId);
    originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    if (originalHitTest === undefined) Reflect.deleteProperty(document, 'elementFromPoint');
    else Object.defineProperty(document, 'elementFromPoint', originalHitTest);
  });

  it('resolves registered clip bodies and canonical track headers by exact ID', () => {
    const panel = mount(root, 'timeline-panel');
    const body = mountClip(panel);
    const lane = mount(panel, 'timeline-lane', [78, 280, 350, 28]);
    lane.dataset.trackId = track.id;
    const header = mount(panel, 'timeline-track-header', [40, 280, 38, 28]);
    header.dataset.trackId = track.id;
    mountClip(root, [520, 200, 80, 32]);
    registry.register(panel, current);

    expectAnchor(registry.resolve(root, current), 'panel', panel);
    expectAnchor(registry.resolve(root, current, request()), 'entity', body);
    expectAnchor(registry.resolve(root, current, request(track)), 'entity', header);
    expectAnchor(
      registry.resolve(root, current, request({ ...clip, id: 'absent' })),
      'panel',
      panel,
    );
  });

  it('fences the registered project and generation and requires the current composition', () => {
    const panel = mount(root, 'timeline-panel');
    mountClip(panel);
    registry.register(panel, current);

    for (const mismatch of [
      { projectId: 'another-project' },
      { generationId: 'new-editor-mount' },
      { compositionId: 'different-child' },
      { active: false },
    ]) {
      expect(registry.resolve(root, { ...current, ...mismatch }, request())).toMatchObject({
        match: 'stationary',
        verified: false,
      });
    }
    expect(registry.resolve(null, current, request())).toMatchObject({
      match: 'stationary',
      verified: false,
    });
  });

  it('keeps repeated nested instances separate and limits stale requests to the verified current panel', () => {
    const repeat = { ...current, occurrencePath: ['outer', 'second-instance'] };
    const first = mount(root, 'timeline-panel');
    const second = mount(root, 'timeline-panel', [520, 100, 440, 230]);
    const firstBody = mountClip(first);
    const secondBody = mountClip(second, [581, 225, 85, 32]);
    registry.register(first, current);
    registry.register(second, repeat);

    expectAnchor(registry.resolve(root, current, request()), 'entity', firstBody);
    expectAnchor(registry.resolve(root, repeat, request()), 'panel', second);
    expectAnchor(registry.resolve(root, repeat, request(clip, repeat)), 'entity', secondBody);
    for (const stale of [
      { revisionId: 'old-revision' },
      { generationId: 'old-mount' },
      { selectedIds: ['previous-selection'] },
    ]) {
      expectAnchor(
        registry.resolve(root, repeat, request(clip, { ...repeat, ...stale })),
        'panel',
        second,
      );
    }
    expectAnchor(
      registry.resolve(root, repeat, request(clip, repeat, 'inspector')),
      'panel',
      second,
    );
  });

  it('ignores a hidden panel but falls back to stationary when two panels verify', () => {
    const first = mount(root, 'timeline-panel');
    const second = mount(root, 'timeline-panel', [520, 100, 440, 230]);
    const body = mountClip(first);
    mountClip(second, [581, 225, 85, 32]);
    registry.register(first, current);
    registry.register(second, current);

    expect(registry.resolve(root, current, request())).toMatchObject({
      match: 'stationary',
      verified: false,
    });
    second.hidden = true;
    expectAnchor(registry.resolve(root, current, request()), 'entity', body);
    first.setAttribute('inert', '');
    expect(registry.resolve(root, current, request())).toMatchObject({
      match: 'stationary',
      verified: false,
    });
  });

  it('requires a unique visible entity and never lets hidden duplicates cause ambiguity', () => {
    const panel = mount(root, 'timeline-panel');
    const body = mountClip(panel);
    const duplicate = mountClip(panel, [215, 225, 85, 32]);
    registry.register(panel, current);

    expectAnchor(registry.resolve(root, current, request()), 'panel', panel);
    duplicate.setAttribute('aria-hidden', 'true');
    expectAnchor(registry.resolve(root, current, request()), 'entity', body);
    body.style.visibility = 'hidden';
    expectAnchor(registry.resolve(root, current, request()), 'panel', panel);
  });

  it('uses the clipped visible rectangle and refuses offscreen or fully clipped entities', () => {
    const panel = mount(root, 'timeline-panel');
    const scrollport = mount(panel, 'timeline-scroll', [110, 200, 190, 100]);
    scrollport.style.overflowX = 'hidden';
    scrollport.style.overflowY = 'hidden';
    const partial = mountClip(scrollport, [270, 273, 75, 35]);
    mountClip(scrollport, [315, 220, 75, 30]);
    mountClip(panel, [-100, 220, 70, 30]);
    registry.register(panel, current);

    const result = registry.resolve(root, current, request());
    expectAnchor(result, 'entity', partial);
    expect(result).toMatchObject({
      rect: { left: 270, top: 273, right: 300, bottom: 300, width: 30, height: 27 },
    });
    partial.remove();
    expectAnchor(registry.resolve(root, current, request()), 'panel', panel);
  });

  it('rejects occlusion at the anchor point and accepts hits on entity descendants', () => {
    const panel = mount(root, 'timeline-panel');
    const body = mountClip(panel);
    const label = document.createElement('span');
    body.append(label);
    const overlay = document.createElement('div');
    root.append(overlay);
    registry.register(panel, current);
    let panelHit = panel;
    let clipHit: HTMLElement = label;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (x: number) => (x < 200 ? clipHit : panelHit),
    });

    expectAnchor(registry.resolve(root, current, request()), 'entity', body);
    clipHit = overlay;
    expectAnchor(registry.resolve(root, current, request()), 'panel', panel);
    panelHit = overlay;
    expect(registry.resolve(root, current, request())).toMatchObject({
      match: 'stationary',
      verified: false,
    });
  });

  it('handles disposal, virtualized replacement and reparenting without touching text focus', () => {
    const panel = mount(root, 'timeline-panel');
    const firstBody = mountClip(panel);
    const input = document.createElement('textarea');
    input.value = 'draft text';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(2, 6);
    const blur = vi.fn();
    input.addEventListener('blur', blur);

    const disposeOld = registry.register(panel, current);
    expectAnchor(registry.resolve(root, current, request()), 'entity', firstBody);
    firstBody.remove();
    expectAnchor(registry.resolve(root, current, request()), 'panel', panel);
    const replacement = mountClip(panel);
    const disposeNew = registry.register(panel, current);
    disposeOld();
    disposeOld();
    expectAnchor(registry.resolve(root, current, request()), 'entity', replacement);

    const movedRoot = mount(document.body, 'workspace', [0, 0, 980, 600]);
    movedRoot.append(panel);
    expect(registry.resolve(root, current, request())).toMatchObject({ match: 'stationary' });
    expectAnchor(registry.resolve(movedRoot, current, request()), 'entity', replacement);
    panel.remove();
    expect(registry.resolve(movedRoot, current, request())).toMatchObject({ match: 'stationary' });
    movedRoot.append(panel);
    expectAnchor(registry.resolve(movedRoot, current, request()), 'entity', replacement);

    disposeNew();
    expect(registry.resolve(movedRoot, current, request())).toMatchObject({ match: 'stationary' });
    expect(blur).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd, input.value]).toEqual([2, 6, 'draft text']);
  });
});
