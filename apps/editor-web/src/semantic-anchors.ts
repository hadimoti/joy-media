import { anchorPointForSurface, type SurfaceAnchorResolution } from './agent-presence-flight.js';
import { verifyResolvedTargetGeometry } from './agent-surface-specs.js';
import {
  resolveDestination,
  type DestinationContext,
  type DestinationRequest,
  type DestinationTarget,
} from './destination-routing.js';
import type { JoyAgentRunTargetSurface } from './joy-agent/run-events.js';
import type { PanelId } from './workspace.js';

export type SemanticAnchorLocation = Partial<
  Pick<DestinationContext, 'compositionId' | 'occurrencePath'>
>;

export type SemanticAnchorEntityKind =
  | 'clip'
  | 'track'
  | 'section'
  | 'node'
  | 'asset'
  | 'control';

export interface SemanticAnchorEntity {
  readonly kind: SemanticAnchorEntityKind;
  readonly id: string;
}

export interface SemanticAnchorScope extends SemanticAnchorLocation {
  readonly projectId: string;
  readonly generationId: string;
  readonly surface: JoyAgentRunTargetSurface;
}

export type SemanticAnchorMatch = 'entity' | 'section' | 'panel' | 'stationary';

export type SemanticAnchorResolution = SurfaceAnchorResolution & {
  readonly match: SemanticAnchorMatch;
  readonly scopeKey: string;
  readonly entityKey?: string;
};

export interface SemanticAnchorQuery {
  readonly root: ParentNode | null;
  readonly context: DestinationContext;
  readonly surface?: JoyAgentRunTargetSurface;
  readonly request?: DestinationRequest;
  readonly entity?: SemanticAnchorEntity;
  readonly sectionId?: string;
}

export interface WaitForSemanticAnchorOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Minimum match quality required before settling early; defaults to 'any' (panel, section, or entity). */
  readonly requireMatch?: 'any' | 'entity' | 'section';
}

const PANEL_TO_SURFACE: Readonly<Partial<Record<PanelId, JoyAgentRunTargetSurface>>> = {
  agent: 'composer',
  timeline: 'timeline',
  monitor: 'monitor',
  captions: 'captions',
  inspector: 'inspector',
  effects: 'effects',
  media: 'media',
  scene3d: 'scene3d',
  flow: 'flow',
  workflows: 'workflows',
  jobs: 'jobs',
};

function normalizedOccurrencePath(path?: readonly string[]): readonly string[] {
  return path === undefined ? [] : [...path];
}

/** Canonical scoped key binding project, workspace generation, surface, composition, and occurrence path. */
export function semanticAnchorKey(
  scope: SemanticAnchorScope,
  entity?: SemanticAnchorEntity,
): string {
  const base = [
    scope.projectId,
    scope.generationId,
    scope.surface,
    scope.compositionId ?? '',
    normalizedOccurrencePath(scope.occurrencePath),
  ];
  return entity === undefined
    ? JSON.stringify(base)
    : JSON.stringify([...base, entity.kind, entity.id]);
}

function stationaryFallback(
  surface: JoyAgentRunTargetSurface,
  scopeKey: string,
  reason: string,
  entityKey?: string,
): SemanticAnchorResolution {
  return {
    verified: false,
    surface,
    match: 'stationary',
    scopeKey,
    ...(entityKey === undefined ? {} : { entityKey }),
    diagnosticCode: 'unverified-target',
    reason,
  };
}

function hasDuplicateDomId(element: HTMLElement, root: ParentNode): boolean {
  const domId = element.getAttribute('id');
  if (!domId) return false;
  let matches = 0;
  const searchRoot = root instanceof Document || root instanceof Element || root instanceof DocumentFragment
    ? root
    : element.ownerDocument;
  for (const candidate of searchRoot.querySelectorAll('[id]')) {
    if (candidate.getAttribute('id') === domId) {
      matches += 1;
      if (matches > 1) return true;
    }
  }
  return false;
}

function sampleAnchorElement(
  element: HTMLElement,
  root: ParentNode,
  surface: JoyAgentRunTargetSurface,
  match: 'entity' | 'section' | 'panel',
  scopeKey: string,
  entityKey?: string,
): SemanticAnchorResolution | undefined {
  const owner = element.ownerDocument;
  const view = owner.defaultView;
  if (!view || !element.isConnected || !root.contains(element)) return undefined;
  if (hasDuplicateDomId(element, root)) return undefined;

  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(view.innerWidth, rect.right);
  let bottom = Math.min(view.innerHeight, rect.bottom);

  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    if (
      parent.hidden ||
      parent.hasAttribute('inert') ||
      parent.getAttribute('aria-hidden') === 'true'
    ) {
      return undefined;
    }
    const style = view.getComputedStyle(parent);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return undefined;
    }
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
    {
      left,
      top,
      width: right - left,
      height: bottom - top,
      visible: right > left && bottom > top,
    },
    surface,
  );
  if (!check.verified) return undefined;

  const point = anchorPointForSurface(check.rect, surface);
  const anchor = {
    x: Math.min(Math.max(point.x, check.rect.left), check.rect.right),
    y: Math.min(Math.max(point.y, check.rect.top), check.rect.top + check.rect.height / 2),
  };
  const hit = owner.elementFromPoint?.(anchor.x, anchor.y);
  if (hit === null || (hit !== undefined && !element.contains(hit))) return undefined;

  return {
    verified: true,
    match,
    surface,
    scopeKey,
    ...(entityKey === undefined ? {} : { entityKey }),
    element,
    rect: check.rect,
    anchor,
  };
}

function targetToEntity(target?: DestinationTarget): SemanticAnchorEntity | undefined {
  if (!target) return undefined;
  if (target.kind === 'clip') return { kind: 'clip', id: target.id };
  if (target.kind === 'track') return { kind: 'track', id: target.id };
  if (target.kind === 'scene') return { kind: 'node', id: target.id };
  if (target.kind === 'asset') return { kind: 'asset', id: target.id };
  return undefined;
}

function queryVirtualizedEntityCandidates(
  parentElement: HTMLElement,
  entity: SemanticAnchorEntity,
): HTMLElement[] {
  const candidates: HTMLElement[] = [];
  let selector: string;
  let matchesId: (el: HTMLElement) => boolean;

  switch (entity.kind) {
    case 'clip':
      selector = '[data-clip-id]';
      matchesId = (el) => el.dataset.clipId === entity.id;
      break;
    case 'track':
      selector = '[data-track-id]';
      matchesId = (el) => el.dataset.trackId === entity.id;
      break;
    case 'section':
      selector = '[data-section-anchor], [data-agent-section]';
      matchesId = (el) =>
        el.dataset.sectionAnchor === entity.id || el.dataset.agentSection === entity.id;
      break;
    case 'node':
      selector = '[data-scene-node-id]';
      matchesId = (el) => el.dataset.sceneNodeId === entity.id;
      break;
    case 'asset':
      selector = '[data-asset-id]';
      matchesId = (el) => el.dataset.assetId === entity.id;
      break;
    case 'control':
      selector = '[data-anchor-id]';
      matchesId = (el) => el.dataset.anchorId === entity.id;
      break;
  }

  for (const node of parentElement.querySelectorAll<HTMLElement>(selector)) {
    if (matchesId(node)) candidates.push(node);
  }
  return candidates;
}

interface MountedSurfaceEntry {
  readonly scopeKey: string;
  readonly surface: JoyAgentRunTargetSurface;
  readonly element: HTMLElement;
}

interface MountedEntityEntry {
  readonly entityKey: string;
  readonly scopeKey: string;
  readonly surface: JoyAgentRunTargetSurface;
  readonly entity: SemanticAnchorEntity;
  readonly element: HTMLElement;
}

/**
 * Shared workspace-scoped semantic anchor registry for every editor surface.
 *
 * Keys every registration by `[projectId, generationId, surface, compositionId, occurrencePath]`
 * (plus optional entity kind/id), resolves virtualized children live without per-item observers,
 * fails closed on duplicates/detachment/occlusion/stale generations, and never steals focus or selection.
 */
export class SemanticAnchorRegistry {
  private readonly listeners = new Set<() => void>();
  private readonly surfaces = new Set<MountedSurfaceEntry>();
  private readonly entities = new Set<MountedEntityEntry>();
  private readonly cancelWaiters = new Set<() => void>();
  private disposed = false;

  constructor(
    readonly projectId: string,
    readonly generationId: string,
  ) {}

  get isDisposed(): boolean {
    return this.disposed;
  }

  get surfaceRegistrationCount(): number {
    return this.surfaces.size;
  }

  get entityRegistrationCount(): number {
    return this.entities.size;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  get pendingWaiterCount(): number {
    return this.cancelWaiters.size;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  invalidate(): void {
    if (this.disposed) return;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  registerSurface(
    surface: JoyAgentRunTargetSurface,
    element: HTMLElement,
    location?: SemanticAnchorLocation,
  ): () => void {
    if (this.disposed) return () => undefined;
    const scopeKey = semanticAnchorKey({
      projectId: this.projectId,
      generationId: this.generationId,
      surface,
      ...location,
    });
    const entry: MountedSurfaceEntry = { scopeKey, surface, element };
    this.surfaces.add(entry);
    this.invalidate();
    return () => {
      if (this.surfaces.delete(entry)) {
        this.invalidate();
      }
    };
  }

  registerEntity(
    surface: JoyAgentRunTargetSurface,
    entity: SemanticAnchorEntity,
    element: HTMLElement,
    location?: SemanticAnchorLocation,
  ): () => void {
    if (this.disposed) return () => undefined;
    const scope: SemanticAnchorScope = {
      projectId: this.projectId,
      generationId: this.generationId,
      surface,
      ...location,
    };
    const scopeKey = semanticAnchorKey(scope);
    const entityKey = semanticAnchorKey(scope, entity);
    const entry: MountedEntityEntry = { entityKey, scopeKey, surface, entity, element };
    this.entities.add(entry);
    this.invalidate();
    return () => {
      if (this.entities.delete(entry)) {
        this.invalidate();
      }
    };
  }

  registerSection(
    surface: JoyAgentRunTargetSurface,
    sectionId: string,
    element: HTMLElement,
    location?: SemanticAnchorLocation,
  ): () => void {
    return this.registerEntity(surface, { kind: 'section', id: sectionId }, element, location);
  }

  resolve(query: SemanticAnchorQuery): SemanticAnchorResolution {
    const { root, context, request } = query;
    let resolvedSurface = query.surface;
    let derivedEntity = query.entity;
    let derivedSectionId = query.sectionId;

    if (request !== undefined) {
      const route = resolveDestination(request, context);
      if (route.status === 'ready') {
        resolvedSurface ??= PANEL_TO_SURFACE[route.destination.dockPanelId];
        derivedSectionId ??= route.destination.sectionId;
        derivedEntity ??= targetToEntity(request.target);
      } else {
        const fallbackSurface = resolvedSurface ?? 'composer';
        const fallbackScopeKey = semanticAnchorKey({
          projectId: this.projectId,
          generationId: this.generationId,
          surface: fallbackSurface,
          compositionId: context.compositionId,
          occurrencePath: context.occurrencePath,
        });
        return stationaryFallback(
          fallbackSurface,
          fallbackScopeKey,
          `Destination is ${route.status} (${route.reason}).`,
        );
      }
    }

    const surface = resolvedSurface ?? 'composer';
    const scope: SemanticAnchorScope = {
      projectId: this.projectId,
      generationId: this.generationId,
      surface,
      compositionId: context.compositionId,
      occurrencePath: context.occurrencePath,
    };
    const scopeKey = semanticAnchorKey(scope);

    if (
      this.disposed ||
      !root ||
      !context.active ||
      context.projectId !== this.projectId ||
      context.generationId !== this.generationId
    ) {
      return stationaryFallback(
        surface,
        scopeKey,
        this.disposed
          ? 'Anchor registry has been disposed.'
          : 'Workspace context is inactive or belongs to a different project/generation.',
      );
    }

    // Resolve the unique verified parent surface for this exact scope.
    let parentAnchor: SemanticAnchorResolution | undefined;
    let liveSurfaceCount = 0;
    for (const entry of this.surfaces) {
      if (entry.scopeKey !== scopeKey) continue;
      if (!entry.element.isConnected || !root.contains(entry.element)) continue;
      liveSurfaceCount += 1;
      if (liveSurfaceCount > 1) {
        return stationaryFallback(
          surface,
          scopeKey,
          `Multiple live surfaces are registered for ${surface} in the same workspace scope.`,
        );
      }
      parentAnchor = sampleAnchorElement(entry.element, root, surface, 'panel', scopeKey);
    }

    if (!parentAnchor?.verified) {
      return stationaryFallback(
        surface,
        scopeKey,
        `No uniquely visible surface is mounted for ${surface}.`,
      );
    }

    const requestedTarget: SemanticAnchorEntity | undefined =
      derivedEntity ??
      (derivedSectionId !== undefined ? { kind: 'section', id: derivedSectionId } : undefined);

    if (requestedTarget === undefined) {
      return parentAnchor;
    }

    const targetMatch: 'entity' | 'section' =
      requestedTarget.kind === 'section' ? 'section' : 'entity';
    const entityKey = semanticAnchorKey(scope, requestedTarget);

    // 1. Check direct registrations for this exact entity/section key.
    const directLiveElements: HTMLElement[] = [];
    for (const entry of this.entities) {
      if (entry.entityKey !== entityKey) continue;
      if (!entry.element.isConnected || !root.contains(entry.element)) continue;
      directLiveElements.push(entry.element);
    }
    if (directLiveElements.length > 1) {
      // Ambiguous duplicate registration: fail closed to the verified parent surface.
      return parentAnchor;
    }
    if (directLiveElements.length === 1) {
      const sampled = sampleAnchorElement(
        directLiveElements[0]!,
        root,
        surface,
        targetMatch,
        scopeKey,
        entityKey,
      );
      return sampled ?? parentAnchor;
    }

    // 2. Virtualized / dynamic live child lookup strictly inside the verified parent surface.
    const liveCandidates = queryVirtualizedEntityCandidates(parentAnchor.element, requestedTarget);
    if (liveCandidates.length !== 1) {
      // Zero matches or duplicate IDs inside the surface -> fail closed to verified parent surface.
      return parentAnchor;
    }

    const sampledChild = sampleAnchorElement(
      liveCandidates[0]!,
      root,
      surface,
      targetMatch,
      scopeKey,
      entityKey,
    );
    return sampledChild ?? parentAnchor;
  }

  /**
   * Waits for an anchor to become visible/verified through invalidation notifications.
   * Always cleans up subscriptions, timers, and abort listeners on settle, abort, or disposal.
   */
  waitForAnchor(
    query: SemanticAnchorQuery,
    options: WaitForSemanticAnchorOptions = {},
  ): Promise<SemanticAnchorResolution> {
    const { timeoutMs = 320, signal, requireMatch = 'any' } = options;

    const satisfies = (result: SemanticAnchorResolution): boolean => {
      if (!result.verified) return false;
      if (requireMatch === 'any') return true;
      return result.match === requireMatch;
    };

    const initial = this.resolve(query);
    if (satisfies(initial) || this.disposed || signal?.aborted) {
      return Promise.resolve(initial);
    }

    return new Promise<SemanticAnchorResolution>((resolvePromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        unsubscribe();
        signal?.removeEventListener('abort', onAbort);
        this.cancelWaiters.delete(onDispose);
      };

      const finish = (resolution: SemanticAnchorResolution) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(resolution);
      };

      const check = () => {
        const current = this.resolve(query);
        if (satisfies(current)) finish(current);
      };

      const onAbort = () => {
        finish(this.resolve(query));
      };

      const onDispose = () => {
        finish(this.resolve(query));
      };

      const unsubscribe = this.subscribe(check);
      this.cancelWaiters.add(onDispose);
      signal?.addEventListener('abort', onAbort, { once: true });

      if (timeoutMs <= 0) {
        finish(this.resolve(query));
        return;
      }

      timer = setTimeout(() => {
        finish(this.resolve(query));
      }, timeoutMs);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const waiters = [...this.cancelWaiters];
    this.cancelWaiters.clear();
    this.surfaces.clear();
    this.entities.clear();
    this.listeners.clear();
    for (const cancel of waiters) {
      cancel();
    }
  }
}

export function createSemanticAnchorRegistry(
  projectId: string,
  generationId: string,
): SemanticAnchorRegistry {
  return new SemanticAnchorRegistry(projectId, generationId);
}
