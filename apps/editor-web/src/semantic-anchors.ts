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

export type SemanticAnchorEntityKind = 'clip' | 'track' | 'section' | 'node' | 'asset' | 'control';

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

export interface SemanticAnchorRegistryDiagnostics {
  readonly projectId: string;
  readonly generationId: string;
  readonly disposed: boolean;
  readonly surfaceRegistrationCount: number;
  readonly entityRegistrationCount: number;
  readonly listenerCount: number;
  readonly pendingWaiterCount: number;
  readonly activeObserverCount: number;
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
  const searchRoot =
    root instanceof Document || root instanceof Element || root instanceof DocumentFragment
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

function parseOccurrencePathAttr(raw: string): readonly string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        return parsed;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return trimmed.split('/').filter((segment) => segment.length > 0);
}

function sameOccurrencePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

/**
 * Verifies any explicit scope attributes declared on a candidate element or its ancestors inside
 * the parent surface so a duplicate clip/track/node in a different nested occurrence can never match.
 */
function matchesOptionalDomScope(
  element: HTMLElement,
  parentElement: HTMLElement,
  scope: SemanticAnchorScope,
): boolean {
  const expectedOccurrence = normalizedOccurrencePath(scope.occurrencePath);
  const expectedComposition = scope.compositionId ?? '';
  let checkedProject = false;
  let checkedGeneration = false;
  let checkedComposition = false;
  let checkedOccurrence = false;

  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (!checkedProject && current.dataset.projectId !== undefined) {
      checkedProject = true;
      if (current.dataset.projectId !== scope.projectId) return false;
    }
    if (!checkedGeneration && current.dataset.projectGeneration !== undefined) {
      checkedGeneration = true;
      if (current.dataset.projectGeneration !== scope.generationId) return false;
    }
    if (!checkedComposition && current.dataset.compositionId !== undefined) {
      checkedComposition = true;
      if (current.dataset.compositionId !== expectedComposition) return false;
    }
    if (!checkedOccurrence && current.dataset.occurrencePath !== undefined) {
      checkedOccurrence = true;
      const parsed = parseOccurrencePathAttr(current.dataset.occurrencePath);
      if (parsed === undefined || !sameOccurrencePath(parsed, expectedOccurrence)) return false;
    }
    if (current === parentElement) break;
  }
  return true;
}

function queryVirtualizedEntityCandidates(
  parentElement: HTMLElement,
  entity: SemanticAnchorEntity,
  scope: SemanticAnchorScope,
): HTMLElement[] {
  const collect = (selector: string, matchesId: (el: HTMLElement) => boolean): HTMLElement[] => {
    const out: HTMLElement[] = [];
    for (const node of parentElement.querySelectorAll<HTMLElement>(selector)) {
      if (matchesId(node) && matchesOptionalDomScope(node, parentElement, scope)) {
        out.push(node);
      }
    }
    return out;
  };

  switch (entity.kind) {
    case 'clip': {
      const explicitClips = collect(
        '.timeline-clip[data-clip-id]',
        (el) => el.dataset.clipId === entity.id,
      );
      if (
        explicitClips.length > 0 ||
        parentElement.querySelector('.timeline-clip[data-clip-id]') !== null
      ) {
        return explicitClips;
      }
      return collect('[data-clip-id]', (el) => el.dataset.clipId === entity.id);
    }
    case 'track': {
      // TimelinePanel emits data-track-id on both header and lane row; prefer canonical header
      // when headers are present so a valid track does not falsely collide with its own row.
      const headerMatches = collect(
        '.timeline-track-header[data-track-id]',
        (el) => el.dataset.trackId === entity.id,
      );
      if (
        headerMatches.length > 0 ||
        parentElement.querySelector('.timeline-track-header[data-track-id]') !== null
      ) {
        return headerMatches;
      }
      return collect('[data-track-id]', (el) => el.dataset.trackId === entity.id);
    }
    case 'section':
      return collect(
        '[data-section-anchor], [data-agent-section]',
        (el) => el.dataset.sectionAnchor === entity.id || el.dataset.agentSection === entity.id,
      );
    case 'node':
      return collect('[data-scene-node-id]', (el) => el.dataset.sceneNodeId === entity.id);
    case 'asset':
      return collect('[data-asset-id]', (el) => el.dataset.assetId === entity.id);
    case 'control':
      return collect('[data-anchor-id]', (el) => el.dataset.anchorId === entity.id);
  }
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

const WAIT_OBSERVER_ATTRIBUTES = [
  'hidden',
  'inert',
  'aria-hidden',
  'style',
  'class',
  'data-clip-id',
  'data-track-id',
  'data-section-anchor',
  'data-agent-section',
  'data-scene-node-id',
  'data-asset-id',
  'data-anchor-id',
  'data-composition-id',
  'data-occurrence-path',
];

interface RootObserverRecord {
  readonly observer: MutationObserver;
  readonly callbacks: Set<() => void>;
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
  private readonly rootObservers = new Map<Node, RootObserverRecord>();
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

  get activeObserverCount(): number {
    return this.rootObservers.size;
  }

  diagnostics(): SemanticAnchorRegistryDiagnostics {
    return {
      projectId: this.projectId,
      generationId: this.generationId,
      disposed: this.disposed,
      surfaceRegistrationCount: this.surfaces.size,
      entityRegistrationCount: this.entities.size,
      listenerCount: this.listeners.size,
      pendingWaiterCount: this.cancelWaiters.size,
      activeObserverCount: this.rootObservers.size,
    };
  }

  private observeRootWhileWaiting(root: ParentNode | null, onChange: () => void): () => void {
    if (
      this.disposed ||
      root === null ||
      typeof MutationObserver === 'undefined' ||
      !(root instanceof Node)
    ) {
      return () => undefined;
    }

    let record = this.rootObservers.get(root);
    if (record === undefined) {
      const callbacks = new Set<() => void>();
      const observer = new MutationObserver(() => {
        for (const callback of [...callbacks]) {
          callback();
        }
      });
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: WAIT_OBSERVER_ATTRIBUTES,
      });
      record = { observer, callbacks };
      this.rootObservers.set(root, record);
    }

    record.callbacks.add(onChange);
    return () => {
      const active = this.rootObservers.get(root);
      if (active === undefined) return;
      active.callbacks.delete(onChange);
      if (active.callbacks.size === 0) {
        active.observer.disconnect();
        this.rootObservers.delete(root);
      }
    };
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
        const mappedSurface = PANEL_TO_SURFACE[route.destination.dockPanelId];
        resolvedSurface ??= mappedSurface;
        if (resolvedSurface === undefined) {
          const fallbackScopeKey = semanticAnchorKey({
            projectId: this.projectId,
            generationId: this.generationId,
            surface: 'composer',
            compositionId: context.compositionId,
            occurrencePath: context.occurrencePath,
          });
          return stationaryFallback(
            'composer',
            fallbackScopeKey,
            `No semantic surface is registered for dock panel ${route.destination.dockPanelId}.`,
          );
        }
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
    const liveCandidates = queryVirtualizedEntityCandidates(
      parentAnchor.element,
      requestedTarget,
      scope,
    );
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
        stopObservingRoot();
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
      const stopObservingRoot = this.observeRootWhileWaiting(query.root, check);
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
    for (const record of this.rootObservers.values()) {
      record.callbacks.clear();
      record.observer.disconnect();
    }
    this.rootObservers.clear();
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
