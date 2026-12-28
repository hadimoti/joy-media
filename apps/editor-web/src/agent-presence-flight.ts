import type { AgentPresenceState } from './agent-presence.js';
import {
  resolveScopedEntitySelectors,
  semanticSurfaceSpec,
  verifyResolvedTargetGeometry,
  WORKING_TARGET_MIGRATION_SPECS,
} from './agent-surface-specs.js';
import {
  scopedTargetRefKey,
  type JoyAgentRunTargetSurface,
  type JoyAgentScopedTargetRef,
  type JoyAgentTargetDiagnosticCode,
} from './joy-agent/run-events.js';

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface SurfaceLayoutRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface ResolvedSurfaceAnchor {
  readonly verified: true;
  readonly surface: JoyAgentRunTargetSurface;
  readonly element: HTMLElement;
  readonly rect: SurfaceLayoutRect;
  readonly anchor: Point2D;
}

export interface UnverifiedSurfaceAnchor {
  readonly verified: false;
  readonly surface: JoyAgentRunTargetSurface;
  readonly diagnosticCode: JoyAgentTargetDiagnosticCode;
  readonly reason: string;
}

export type SurfaceAnchorResolution = ResolvedSurfaceAnchor | UnverifiedSurfaceAnchor;

export type FlightMotionPhase =
  'idle' | 'flying' | 'arrived-wiggle' | 'returning' | 'settled' | 'reduced-stationary';

export interface WiggleTransform {
  readonly dx: number;
  readonly dy: number;
  readonly rotateDeg: number;
  readonly scale: number;
}

export const ZERO_WIGGLE_TRANSFORM: WiggleTransform = Object.freeze({
  dx: 0,
  dy: 0,
  rotateDeg: 0,
  scale: 1,
});

export const AGENT_PRESENCE_TIMING = Object.freeze({
  FLIGHT_DURATION_MS: 280,
  WIGGLE_DURATION_MS: 320,
  RETURN_DURATION_MS: 260,
  SETTLE_HIDE_DELAY_MS: 120,
  REDUCED_MOTION_HOLD_MS: 180,
  REVEAL_POLL_TIMEOUT_MS: 320,
});

const SURFACE_SELECTORS: Readonly<Record<JoyAgentRunTargetSurface, readonly string[]>> = {
  composer: [
    '[data-joy-surface="composer"]',
    '.joy-code-compose-dock',
    '[data-agent-section="composer"]',
    '.joy-code-activity-status',
    '.joy-code-composer',
    '.panel-tab[data-panel-id="agent"]',
    '.panel-tab[aria-label="Joy Code"]',
  ],
  timeline: [
    '[data-joy-surface="timeline"]',
    '.timeline-panel',
    '.panel-tab[data-panel-id="timeline"]',
    '.panel-tab[aria-label="Timeline"]',
  ],
  monitor: [
    '[data-joy-surface="monitor"]',
    '.monitor-panel',
    '.monitor-canvas',
    '.panel-tab[data-panel-id="monitor"]',
    '.panel-tab[aria-label="Program Monitor"]',
    '.panel-tab[aria-label="Monitor"]',
  ],
  captions: [
    '[data-joy-surface="captions"]',
    '.captions-panel',
    'button[data-feature-tool="captions"][aria-selected="true"]',
    '.panel-tab[data-panel-id="captions"]',
    '.panel-tab[aria-label="Captions"]',
  ],
  inspector: [
    '[data-joy-surface="inspector"]',
    '.inspector-panel',
    '.panel-tab[data-panel-id="inspector"]',
    '.panel-tab[aria-label="Inspector"]',
  ],
  effects: [
    '[data-joy-surface="effects"]',
    '.feature-hub--enhance',
    'button[data-feature-tool="transitions"][aria-selected="true"]',
    '.panel-tab[data-panel-id="effects"]',
    '.panel-tab[aria-label="Enhance"]',
  ],
  media: [
    '[data-joy-surface="media"]',
    '.feature-hub--create',
    'button[data-feature-tool="media"][aria-selected="true"]',
    '.panel-tab[data-panel-id="media"]',
    '.panel-tab[aria-label="Create"]',
    '.panel-tab[aria-label="Assets"]',
  ],
  scene3d: [
    '[data-joy-surface="scene3d"]',
    '.scene3d-panel',
    '.panel-tab[data-panel-id="scene3d"]',
    '.panel-tab[aria-label="3D Scene"]',
  ],
  flow: [
    '[data-joy-surface="flow"]',
    '.dual-lens-panel',
    '.flow-panel',
    '.panel-tab[data-panel-id="flow"]',
    '.panel-tab[aria-label="Flow"]',
    '.panel-tab[aria-label="Look"]',
  ],
  workflows: [
    '[data-joy-surface="workflows"]',
    '.workflows-panel',
    '.panel-tab[data-panel-id="workflows"]',
    '.panel-tab[aria-label="Workflows"]',
  ],
  jobs: [
    '[data-joy-surface="jobs"]',
    '.jobs-panel',
    '.panel-tab[data-panel-id="jobs"]',
    '.panel-tab[aria-label="Jobs"]',
  ],
};

function isElementVisibleInLayout(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  let current: HTMLElement | null = element;
  while (current !== null) {
    if (current.hidden || current.hasAttribute('hidden')) return false;
    if (current.style.display === 'none' || current.style.visibility === 'hidden') return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    current = current.parentElement;
  }
  return true;
}

function isInactiveDockTabFallback(element: HTMLElement, selector: string): boolean {
  if (!selector.includes('.panel-tab')) return false;
  const dockTab = element.closest('.dv-tab');
  if (dockTab === null) return false;
  return !dockTab.classList.contains('dv-active-tab');
}

export function anchorPointForSurface(
  rect: Pick<SurfaceLayoutRect, 'left' | 'top' | 'width' | 'height'>,
  surface: JoyAgentRunTargetSurface,
): Point2D {
  if (surface === 'composer') {
    const x = rect.left + Math.max(24, rect.width - 26);
    const y = Math.max(16, rect.top - 16);
    return { x, y };
  }
  if (surface === 'monitor') {
    // BUG-DESKTOP-v123-07: Never park the floating activity pill over the Program Monitor center.
    // Keep it tucked into the top-right chrome edge outside the video frame.
    const x = rect.left + Math.max(24, rect.width - 72);
    const y = Math.max(16, rect.top + 16);
    return { x, y };
  }
  const x = rect.left + rect.width * 0.5;
  const y = rect.top + Math.min(Math.max(20, rect.height * 0.28), Math.max(20, rect.height - 16));
  return { x, y };
}

/**
 * Clamp an overlay pill position so it never obstructs the Program Monitor video
 * frame center or overlaps an active Joy Code approval card (`BUG-DESKTOP-v123-07`).
 */
export function clampOverlayPointToSafeArea(
  point: Point2D,
  root: ParentNode | null | undefined,
): Point2D {
  if (!root || typeof root.querySelector !== 'function') return point;
  let { x, y } = point;

  const monitorEl = root.querySelector<HTMLElement>(
    '.monitor-canvas, [data-joy-surface="monitor"]',
  );
  if (monitorEl && typeof monitorEl.getBoundingClientRect === 'function') {
    const mr = monitorEl.getBoundingClientRect();
    const insideMonitorBody =
      mr.width > 120 &&
      mr.height > 120 &&
      x >= mr.left + 8 &&
      x <= mr.right - 8 &&
      y >= mr.top + 32 &&
      y <= mr.bottom - 8;
    if (insideMonitorBody) {
      const composerAnchor = resolveSemanticSurfaceAnchor(root, 'composer');
      if (composerAnchor.verified) {
        x = composerAnchor.anchor.x;
        y = composerAnchor.anchor.y;
      } else {
        x = Math.max(mr.left + 24, mr.right - 72);
        y = Math.max(16, mr.top + 16);
      }
    }
  }

  const approvalCard = root.querySelector<HTMLElement>(
    '.joy-code-approval-card, [aria-label="ACP tool permission request"]',
  );
  if (approvalCard && typeof approvalCard.getBoundingClientRect === 'function') {
    const ar = approvalCard.getBoundingClientRect();
    if (
      ar.width > 0 &&
      ar.height > 0 &&
      x >= ar.left - 24 &&
      x <= ar.right + 24 &&
      y >= ar.top - 20 &&
      y <= ar.bottom + 20
    ) {
      y = Math.max(16, ar.top - 28);
    }
  }

  return { x, y };
}

/**
 * Sample live DOM geometry for a semantic target surface inside `root`.
 * Refuses unmounted/hidden/zero-sized elements and never fabricates (0, 0).
 */
export function resolveSemanticSurfaceAnchor(
  root: ParentNode | null | undefined,
  surface: JoyAgentRunTargetSurface,
): SurfaceAnchorResolution {
  const label = semanticSurfaceSpec(surface).label;
  if (!root || typeof root.querySelectorAll !== 'function') {
    return {
      verified: false,
      surface,
      diagnosticCode: 'unavailable',
      reason: `${label} workspace root is not mounted.`,
    };
  }

  const selectors = SURFACE_SELECTORS[surface];
  let sawCandidateElement = false;

  for (const selector of selectors) {
    const matches = Array.from(root.querySelectorAll<HTMLElement>(selector));
    for (const element of matches) {
      if (isInactiveDockTabFallback(element, selector)) continue;
      sawCandidateElement = true;
      const visible = isElementVisibleInLayout(element);
      const raw = element.getBoundingClientRect();
      const check = verifyResolvedTargetGeometry(
        {
          left: raw.left,
          top: raw.top,
          width: raw.width,
          height: raw.height,
          visible,
        },
        surface,
        true,
      );
      if (check.verified) {
        return {
          verified: true,
          surface,
          element,
          rect: check.rect,
          anchor: anchorPointForSurface(check.rect, surface),
        };
      }
    }
  }

  if (sawCandidateElement) {
    return {
      verified: false,
      surface,
      diagnosticCode: 'unverified-target',
      reason: `${label} tab or panel is collapsed/zero-sized in the current layout.`,
    };
  }

  return {
    verified: false,
    surface,
    diagnosticCode: 'unavailable',
    reason: `${label} target element could not be mounted in the active view.`,
  };
}

export interface ActivePresenceScope {
  readonly projectId: string;
  readonly projectGeneration: string;
  readonly activeDockId: string;
  readonly compositionId: string;
  readonly occurrencePath: readonly string[];
}

export type ScopedPresenceAnchorResolution = SurfaceAnchorResolution & {
  readonly refKey: string;
  readonly match: 'entity' | 'surface' | 'stationary';
};

function sameOccurrencePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * 6E-01: Resolve a scoped presence target keyed by project generation, active
 * dock, composition, occurrence path, and entity. Enforces exact `data-clip-id`
 * and disjoint track-lane vs track-header selectors; fails closed on stale
 * scopes, wrong docks, hidden elements, or ambiguous duplicates.
 */
export function resolveScopedPresenceAnchor(
  root: ParentNode | null | undefined,
  ref: JoyAgentScopedTargetRef,
  activeScope: ActivePresenceScope,
): ScopedPresenceAnchorResolution {
  const refKey = scopedTargetRefKey(ref);
  if (
    ref.projectId !== activeScope.projectId ||
    ref.projectGeneration !== activeScope.projectGeneration ||
    ref.activeDockId !== activeScope.activeDockId ||
    ref.compositionId !== activeScope.compositionId ||
    !sameOccurrencePath(ref.occurrencePath, activeScope.occurrencePath)
  ) {
    return {
      verified: false,
      surface: ref.surface,
      refKey,
      match: 'stationary',
      diagnosticCode: 'unverified-target',
      reason:
        'Scoped target does not match the active project generation, dock, or composition occurrence.',
    };
  }

  const dockContainer =
    root && typeof root.querySelector === 'function'
      ? root.querySelector<HTMLElement>(
          `[data-dock-id="${activeScope.activeDockId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
        )
      : null;
  const searchRoot: ParentNode | null | undefined = dockContainer ?? root;
  const surfaceAnchor = resolveSemanticSurfaceAnchor(searchRoot, ref.surface);
  if (!surfaceAnchor.verified) {
    return { ...surfaceAnchor, refKey, match: 'stationary' };
  }

  if (ref.entity === undefined) {
    return { ...surfaceAnchor, refKey, match: 'surface' };
  }

  const selectors = resolveScopedEntitySelectors(ref.entity);
  const candidates = new Set<HTMLElement>();
  for (const selector of selectors) {
    for (const candidate of surfaceAnchor.element.querySelectorAll<HTMLElement>(selector)) {
      if (
        ref.entity.kind === 'track-lane' &&
        candidate.classList.contains('timeline-track-header')
      ) {
        continue;
      }
      if (
        ref.entity.kind === 'track-header' &&
        candidate.classList.contains('timeline-track-lane')
      ) {
        continue;
      }
      if (!isElementVisibleInLayout(candidate)) continue;
      const raw = candidate.getBoundingClientRect();
      const check = verifyResolvedTargetGeometry(
        {
          left: raw.left,
          top: raw.top,
          width: raw.width,
          height: raw.height,
          visible: true,
        },
        ref.surface,
        true,
      );
      if (check.verified) candidates.add(candidate);
    }
  }

  if (candidates.size === 1) {
    const element = [...candidates][0]!;
    const raw = element.getBoundingClientRect();
    const check = verifyResolvedTargetGeometry(
      { left: raw.left, top: raw.top, width: raw.width, height: raw.height, visible: true },
      ref.surface,
      true,
    );
    if (check.verified) {
      return {
        verified: true,
        surface: ref.surface,
        element,
        rect: check.rect,
        anchor: anchorPointForSurface(check.rect, ref.surface),
        refKey,
        match: 'entity',
      };
    }
  }

  if (candidates.size > 1) {
    return {
      verified: false,
      surface: ref.surface,
      refKey,
      match: 'stationary',
      diagnosticCode: 'unverified-target',
      reason: `Ambiguous visible ${ref.entity.kind} anchors matched "${ref.entity.id}".`,
    };
  }

  return {
    verified: false,
    surface: ref.surface,
    refKey,
    match: 'stationary',
    diagnosticCode: 'unverified-target',
    reason: `Visible ${ref.entity.kind} "${ref.entity.id}" is not mounted in the active ${semanticSurfaceSpec(ref.surface).label} scope.`,
  };
}

export type WorkingSurfaceDrawerResolution = SurfaceAnchorResolution & {
  /** 'body' when the actual drawer/panel body is visible; 'parent' for verified parent fallback; 'stationary' when only a tab exists or nothing is mounted. */
  readonly granularity: 'body' | 'parent' | 'stationary';
};

/**
 * 6E-02: Visible tab existence is NOT proof that a drawer or panel body is
 * visible. Probes preferred body selectors first; if only a tab header exists
 * (drawer collapsed/hidden), falls back to a verified parent surface or
 * stationary status rather than reporting a false drawer anchor.
 */
export function resolveWorkingDrawerTarget(
  root: ParentNode | null | undefined,
  surface: JoyAgentRunTargetSurface,
  parentFallbackSurface?: JoyAgentRunTargetSurface,
): WorkingSurfaceDrawerResolution {
  const spec = WORKING_TARGET_MIGRATION_SPECS[surface];
  if (!root || typeof root.querySelectorAll !== 'function') {
    return {
      verified: false,
      surface,
      granularity: 'stationary',
      diagnosticCode: 'unavailable',
      reason: `${semanticSurfaceSpec(surface).label} workspace root is not mounted.`,
    };
  }

  for (const selector of spec.preferredSelectors) {
    for (const element of root.querySelectorAll<HTMLElement>(selector)) {
      if (selector.includes('.panel-tab')) continue;
      if (!isElementVisibleInLayout(element)) continue;
      const raw = element.getBoundingClientRect();
      const check = verifyResolvedTargetGeometry(
        { left: raw.left, top: raw.top, width: raw.width, height: raw.height, visible: true },
        surface,
        true,
      );
      if (check.verified) {
        return {
          verified: true,
          surface,
          granularity: 'body',
          element,
          rect: check.rect,
          anchor: anchorPointForSurface(check.rect, surface),
        };
      }
    }
  }

  if (parentFallbackSurface && parentFallbackSurface !== surface) {
    const parentSpec = WORKING_TARGET_MIGRATION_SPECS[parentFallbackSurface];
    for (const selector of parentSpec.preferredSelectors) {
      for (const element of root.querySelectorAll<HTMLElement>(selector)) {
        if (selector.includes('.panel-tab')) continue;
        if (!isElementVisibleInLayout(element)) continue;
        const raw = element.getBoundingClientRect();
        const check = verifyResolvedTargetGeometry(
          { left: raw.left, top: raw.top, width: raw.width, height: raw.height, visible: true },
          parentFallbackSurface,
          true,
        );
        if (check.verified) {
          return {
            verified: true,
            surface: parentFallbackSurface,
            granularity: 'parent',
            element,
            rect: check.rect,
            anchor: anchorPointForSurface(check.rect, parentFallbackSurface),
          };
        }
      }
    }
  }

  return {
    verified: false,
    surface,
    granularity: 'stationary',
    diagnosticCode: 'unverified-target',
    reason: `${semanticSurfaceSpec(surface).label} drawer body is not visible (tab-only presence cannot prove drawer visibility).`,
  };
}

export interface PresenceGeometryObserverHandle {
  /** Schedule one coalesced rAF resample (safe to call many times per frame). */
  readonly schedule: () => void;
  /** Update the currently tracked target element so splitter/container resizes trigger resamples. */
  readonly trackElement: (element: Element | null | undefined) => void;
  /** Disconnect all observers, DPI listeners, DOM listeners, and pending rAFs cleanly. */
  readonly dispose: () => void;
  /** Diagnostic count of active subscriptions (0 after dispose). */
  readonly activeSubscriptionCount: () => number;
}

/**
 * 6E-03: Coalesced single-rAF geometry observer covering splitter translation,
 * dock collapse, tab move, virtualization, scroll, resize, and DPI changes,
 * with complete lifecycle disposal and zero ghost callbacks after dispose.
 */
export function createPresenceGeometryObserver(options: {
  readonly root: ParentNode | null;
  readonly onFrame: () => void;
  readonly subscribeExternal?: (listener: () => void) => () => void;
  readonly win?: Window;
  /** When true, window resize/scroll sample immediately to retire lost targets without a 1-frame ghost delay. */
  readonly immediateWindowEvents?: boolean;
}): PresenceGeometryObserverHandle {
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  let disposed = false;
  let rafId: number | undefined;
  let trackedElement: Element | null = null;
  let subscriptions = 0;

  const schedule = () => {
    if (disposed || !win) return;
    if (rafId !== undefined) return;
    rafId = win.requestAnimationFrame(() => {
      rafId = undefined;
      if (disposed) return;
      options.onFrame();
    });
  };

  const onWindowLayoutEvent = () => {
    if (disposed) return;
    if (options.immediateWindowEvents) {
      if (rafId !== undefined && win) {
        win.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      options.onFrame();
      return;
    }
    schedule();
  };

  let resizeObserver: ResizeObserver | undefined;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(schedule);
    if (options.root instanceof Element) {
      resizeObserver.observe(options.root);
      subscriptions += 1;
    }
  }

  let mutationObserver: MutationObserver | undefined;
  if (typeof MutationObserver !== 'undefined' && options.root instanceof Node) {
    mutationObserver = new MutationObserver(schedule);
    mutationObserver.observe(options.root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'data-clip-id', 'data-joy-surface'],
    });
    subscriptions += 1;
  }

  let dprMediaQuery: MediaQueryList | undefined;
  const onDprChange = () => {
    bindDprWatcher();
    schedule();
  };
  const bindDprWatcher = () => {
    if (dprMediaQuery !== undefined) {
      dprMediaQuery.removeEventListener?.('change', onDprChange);
      dprMediaQuery = undefined;
      subscriptions = Math.max(0, subscriptions - 1);
    }
    if (disposed || !win || typeof win.matchMedia !== 'function') return;
    const dpr = win.devicePixelRatio || 1;
    dprMediaQuery = win.matchMedia(`(resolution: ${dpr}dppx)`);
    dprMediaQuery.addEventListener?.('change', onDprChange);
    subscriptions += 1;
  };
  bindDprWatcher();

  if (win) {
    win.addEventListener('resize', onWindowLayoutEvent, { passive: true });
    win.addEventListener('scroll', onWindowLayoutEvent, { capture: true, passive: true });
    subscriptions += 2;
  }

  const unsubscribeExternal = options.subscribeExternal?.(schedule);
  if (unsubscribeExternal !== undefined) subscriptions += 1;

  return {
    schedule,
    trackElement(element) {
      if (disposed || !resizeObserver) return;
      if (trackedElement === (element ?? null)) return;
      if (trackedElement !== null) {
        resizeObserver.unobserve(trackedElement);
        subscriptions = Math.max(0, subscriptions - 1);
      }
      trackedElement = element ?? null;
      if (trackedElement !== null) {
        resizeObserver.observe(trackedElement);
        subscriptions += 1;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId !== undefined && win) {
        win.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = undefined;
      }
      if (mutationObserver) {
        mutationObserver.disconnect();
        mutationObserver = undefined;
      }
      if (dprMediaQuery) {
        dprMediaQuery.removeEventListener?.('change', onDprChange);
        dprMediaQuery = undefined;
      }
      if (win) {
        win.removeEventListener('resize', onWindowLayoutEvent);
        win.removeEventListener('scroll', onWindowLayoutEvent, true);
      }
      unsubscribeExternal?.();
      trackedElement = null;
      subscriptions = 0;
    },
    activeSubscriptionCount: () => subscriptions,
  };
}

export type PresenceReturnChoreographyMode =
  | 'track-working-target'
  | 'hold-working-anchor'
  | 'return-approval-stationary'
  | 'return-terminal-settle';

export interface PresenceReturnChoreographyDecision {
  readonly mode: PresenceReturnChoreographyMode;
  readonly shouldReturnToComposer: boolean;
  readonly clearWorkingAnchor: boolean;
}

/**
 * 6E-04: Distinguish explicit CI contextual pause (which holds the working
 * anchor without returning or settling) from awaiting-approval return
 * (stationary status at composer) and terminal completion/stop/failure return.
 */
export function classifyPresenceReturnChoreography(input: {
  readonly status: AgentPresenceState['status'];
  readonly phase: AgentPresenceState['phase'];
  readonly ciPaused?: boolean;
}): PresenceReturnChoreographyDecision {
  if (input.ciPaused === true && input.status === 'active') {
    return {
      mode: 'hold-working-anchor',
      shouldReturnToComposer: false,
      clearWorkingAnchor: false,
    };
  }
  if (input.phase === 'awaiting-approval') {
    return {
      mode: 'return-approval-stationary',
      shouldReturnToComposer: true,
      clearWorkingAnchor: false,
    };
  }
  if (input.status === 'completed' || input.status === 'cancelled' || input.status === 'failed') {
    return {
      mode: 'return-terminal-settle',
      shouldReturnToComposer: true,
      clearWorkingAnchor: true,
    };
  }
  return {
    mode: 'track-working-target',
    shouldReturnToComposer: false,
    clearWorkingAnchor: false,
  };
}

export function easeInOutCubic(progress: number): number {
  const t = Math.max(0, Math.min(1, progress));
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

export function interpolatePoint(from: Point2D, to: Point2D, progress: number): Point2D {
  const eased = easeInOutCubic(progress);
  return {
    x: from.x + (to.x - from.x) * eased,
    y: from.y + (to.y - from.y) * eased,
  };
}

/**
 * Bounded micro-arrival wiggle applied once the real JOY logo reaches a
 * verified target surface.
 */
export function computeArrivalWiggle(
  elapsedMs: number,
  durationMs = AGENT_PRESENCE_TIMING.WIGGLE_DURATION_MS,
): WiggleTransform {
  if (durationMs <= 0 || elapsedMs <= 0 || elapsedMs >= durationMs) {
    return ZERO_WIGGLE_TRANSFORM;
  }
  const progress = elapsedMs / durationMs;
  const envelope = Math.sin(Math.PI * progress);
  const cycles = progress * Math.PI * 4;
  return {
    dx: Math.sin(cycles) * 4 * envelope,
    dy: Math.cos(cycles * 0.5) * 1.5 * envelope,
    rotateDeg: Math.sin(cycles) * 6 * envelope,
    scale: 1 + 0.08 * envelope,
  };
}

export function prefersReducedMotion(win: Pick<Window, 'matchMedia'> | undefined): boolean {
  if (!win || typeof win.matchMedia !== 'function') return false;
  try {
    return win.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

export function subscribeReducedMotion(
  win: Pick<Window, 'matchMedia'> | undefined,
  onChange: (reduced: boolean) => void,
): () => void {
  if (!win || typeof win.matchMedia !== 'function') return () => undefined;
  let query: MediaQueryList;
  try {
    query = win.matchMedia('(prefers-reduced-motion: reduce)');
  } catch {
    return () => undefined;
  }
  const handler = (event: MediaQueryListEvent) => onChange(event.matches);
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', handler);
    return () => query.removeEventListener('change', handler);
  }
  if (typeof query.addListener === 'function') {
    query.addListener(handler);
    return () => query.removeListener(handler);
  }
  return () => undefined;
}

/**
 * Run a DOM/React tab reveal callback without stealing the user's current
 * keyboard focus (`document.activeElement`) or text cursor selection.
 */
export function preserveFocusDuring<T>(doc: Document | undefined, action: () => T): T {
  const active =
    doc !== undefined && doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const selection =
    active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement
      ? { start: active.selectionStart, end: active.selectionEnd }
      : undefined;

  const result = action();

  const restore = () => {
    if (!doc || !active || !active.isConnected) return;
    if (doc.activeElement === active) return;
    try {
      active.focus({ preventScroll: true });
      if (
        selection !== undefined &&
        (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) &&
        selection.start !== null &&
        selection.end !== null
      ) {
        active.setSelectionRange(selection.start, selection.end);
      }
    } catch {
      // Ignore focus errors on unfocusable or detached elements.
    }
  };

  restore();
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(restore);
  }
  return result;
}

/**
 * Ensure any overflow-collapsed tab button representing `surface` is scrolled
 * horizontally into view without grabbing focus.
 */
export function scrollOverflowTargetTabIntoView(
  root: ParentNode | null | undefined,
  surface: JoyAgentRunTargetSurface,
): boolean {
  if (!root || typeof root.querySelector !== 'function') return false;
  const spec = semanticSurfaceSpec(surface);
  const candidateSelectors = [
    `button[data-feature-tool="${surface}"]`,
    ...(spec.featureTool === undefined ? [] : [`button[data-feature-tool="${spec.featureTool}"]`]),
    `.panel-tab[data-panel-id="${spec.panelId}"]`,
    `.panel-tab[aria-label="${spec.label}"]`,
  ];

  let scrolled = false;
  for (const selector of candidateSelectors) {
    const el = root.querySelector<HTMLElement>(selector);
    if (el === null) continue;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    scrolled = true;
  }
  return scrolled;
}

export function shouldRevealPresenceTarget(state: AgentPresenceState): boolean {
  return (
    state.status === 'active' &&
    state.autoOpenTarget &&
    state.targetSurface !== undefined &&
    state.targetSurface !== 'composer'
  );
}

export function formatPresenceStatusLabel(state: AgentPresenceState): string {
  const surfaceLabel =
    state.targetSurface !== undefined ? semanticSurfaceSpec(state.targetSurface).label : 'Joy Code';
  if (state.stepLabel && state.stepLabel.trim().length > 0) {
    return `${state.stepLabel} (${surfaceLabel})`;
  }
  if (state.status === 'completed') return 'Joy Code finished edits (Joy Code)';
  if (state.status === 'cancelled') return 'Joy Code run stopped (Joy Code)';
  if (state.status === 'failed') return 'Joy Code run failed (Joy Code)';
  return `Joy Code active on ${surfaceLabel}`;
}
