import {
  resolveDestination,
  type DestinationContext,
  type DestinationRequest,
} from './destination-routing.js';
import { anchorPointForSurface, type SurfaceAnchorResolution } from './agent-presence-flight.js';
import { verifyResolvedTargetGeometry } from './agent-surface-specs.js';

type Location = Pick<DestinationContext, 'compositionId' | 'occurrencePath'>;
type Anchor = SurfaceAnchorResolution & { readonly match: 'entity' | 'panel' | 'stationary' };
const missing: Anchor = {
  verified: false,
  surface: 'timeline',
  match: 'stationary',
  diagnosticCode: 'unverified-target',
  reason: 'The active Timeline view is not uniquely visible.',
};

function sample(
  element: HTMLElement,
  root: ParentNode,
  match: 'entity' | 'panel',
): Anchor | undefined {
  const owner = element.ownerDocument;
  const view = owner.defaultView;
  if (!view || !element.isConnected || !root.contains(element)) return;
  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left),
    top = Math.max(0, rect.top),
    right = Math.min(view.innerWidth, rect.right),
    bottom = Math.min(view.innerHeight, rect.bottom);
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    if (
      parent.hidden ||
      parent.hasAttribute('inert') ||
      parent.getAttribute('aria-hidden') === 'true'
    )
      return;
    const style = view.getComputedStyle(parent);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return;
    if (parent === element) continue;
    const clipX = style.overflowX && style.overflowX !== 'visible';
    const clipY = style.overflowY && style.overflowY !== 'visible';
    if (clipX || clipY) {
      const bounds = parent.getBoundingClientRect();
      if (clipX) {
        left = Math.max(left, bounds.left);
        right = Math.min(right, bounds.right);
      }
      if (clipY) {
        top = Math.max(top, bounds.top);
        bottom = Math.min(bottom, bounds.bottom);
      }
    }
  }
  const check = verifyResolvedTargetGeometry(
    { left, top, width: right - left, height: bottom - top, visible: right > left && bottom > top },
    'timeline',
  );
  if (!check.verified) return;
  const point = anchorPointForSurface(check.rect, 'timeline');
  const anchor = { x: point.x, y: Math.min(point.y, top + (bottom - top) / 2) };
  const hit = owner.elementFromPoint?.(anchor.x, anchor.y);
  if (hit === null || (hit !== undefined && !element.contains(hit))) return;
  return { verified: true, match, surface: 'timeline', element, rect: check.rect, anchor };
}

/** One workspace generation. Resolve live children inside its registered composition only.
 * Virtualized clips never need individual observers, stored refs or document-wide IDs. */
export class TimelineSurfaceAnchors {
  private readonly listeners = new Set<() => void>();
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  invalidate() {
    for (const listener of this.listeners) listener();
  }
  private readonly mounted = new Set<{ key: string; panel: HTMLElement }>();
  constructor(
    private readonly projectId: string,
    private readonly generationId: string,
  ) {}
  private key(location: Location) {
    return JSON.stringify([
      this.projectId,
      this.generationId,
      'timeline',
      location.compositionId,
      location.occurrencePath,
    ]);
  }
  register(panel: HTMLElement, location: Location) {
    const entry = { key: this.key(location), panel };
    this.mounted.add(entry);
    this.invalidate();
    return () => {
      if (this.mounted.delete(entry)) this.invalidate();
    };
  }
  resolve(
    root: ParentNode | null,
    context: DestinationContext,
    request?: DestinationRequest,
  ): Anchor {
    if (
      !root ||
      !context.active ||
      context.generationId !== this.generationId ||
      context.projectId !== this.projectId
    )
      return missing;
    const key = this.key(context);
    let parent: Anchor | undefined;
    for (const entry of this.mounted) {
      if (entry.key !== key) continue;
      const candidate = sample(entry.panel, root, 'panel');
      if (!candidate) continue;
      if (parent) return missing;
      parent = candidate;
    }
    if (!parent?.verified) return missing;
    if (!request) return parent;
    const route = resolveDestination(request, context);
    if (route.status !== 'ready' || route.destination.dockPanelId !== 'timeline') return parent;
    const target = request.target;
    if (!target || !(target.kind === 'clip' || target.kind === 'track')) return parent;
    const clip = target.kind === 'clip';
    const selector = clip
      ? '.timeline-clip[data-clip-id]'
      : '.timeline-track-header[data-track-id]';
    let exact: Anchor | undefined;
    for (const node of parent.element.querySelectorAll<HTMLElement>(selector)) {
      if ((clip ? node.dataset.clipId : node.dataset.trackId) !== target.id) continue;
      const candidate = sample(node, root, 'entity');
      if (!candidate) continue;
      if (exact) return parent;
      exact = candidate;
    }
    return exact ?? parent;
  }
}
