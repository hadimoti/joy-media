import {
  captureDestinationRequest,
  resolveDestination,
  resolveDestinationFocusPolicy,
  resolveLegacyEntryIntent,
  type DestinationContext,
  type DestinationFocus,
  type DestinationGuard,
  type DestinationIntent,
  type DestinationRequest,
  type DestinationResolution,
  type DestinationTarget,
  type EditorDestination,
  type QualifiedReceiverMapping,
} from './destination-routing.js';
import {
  CANONICAL_CREATE_TOOLS,
  DEFAULT_CREATE_TOOL_ID,
  isCanonicalCreateToolId,
  type CanonicalCreateToolId,
} from './feature-architecture.js';

export {
  CANONICAL_CREATE_TOOLS,
  DEFAULT_CREATE_TOOL_ID,
  isCanonicalCreateToolId,
  type CanonicalCreateToolId,
};

/** Ordered canonical five-tool Create map: Media is the default. */
export const CANONICAL_CREATE_TOOL_IDS: readonly CanonicalCreateToolId[] = Object.freeze([
  'media',
  'templates',
  'text',
  'voices',
  'generate',
]);

/**
 * Qualified receiving-home mappings for Create tools and relocated legacy Caption/Audio/Text
 * intents (`1A-01`). Callers pass only the subset of receivers qualified in their host;
 * any omitted receiver stays fail-closed (`receiver-not-qualified`) with its `legacyEntry`.
 */
export const CREATE_QUALIFIED_RECEIVERS: Readonly<Record<string, QualifiedReceiverMapping>> =
  Object.freeze({
    'create.voices': Object.freeze({
      dockPanelId: 'media',
      hub: 'create',
      toolId: 'voices',
      sectionId: 'voices',
    }),
    'create.generate': Object.freeze({
      dockPanelId: 'media',
      hub: 'create',
      toolId: 'generate',
      sectionId: 'generate',
    }),
    'timeline.cc': Object.freeze({
      dockPanelId: 'timeline',
      sectionId: 'cc',
    }),
    'inspector.caption-style': Object.freeze({
      dockPanelId: 'inspector',
      sectionId: 'caption-style',
    }),
    'inspector.audio.clip': Object.freeze({
      dockPanelId: 'inspector',
      sectionId: 'audio',
    }),
    'enhance.audio': Object.freeze({
      dockPanelId: 'effects',
      hub: 'enhance',
      toolId: 'audio',
      sectionId: 'audio',
    }),
    'timeline.mixer': Object.freeze({
      dockPanelId: 'timeline',
      sectionId: 'mixer',
    }),
    'settings.local-runtimes': Object.freeze({
      dockPanelId: 'diagnostics',
      sectionId: 'local-runtimes',
      drawerId: 'settings.local-runtimes',
    }),
  });

/**
 * Normalizes any persisted or deep-linked Create tool ID into the canonical four-tool map
 * (`media` default, `templates`, `text`, `voices`) without ever recreating obsolete standalone
 * Create tabs (`captions`, `cc`, `audio`, unknown).
 */
export function normalizeCreateToolId(rawToolId: string | undefined): CanonicalCreateToolId {
  if (rawToolId === undefined) return DEFAULT_CREATE_TOOL_ID;
  const normalized = rawToolId.trim().toLowerCase();
  if (isCanonicalCreateToolId(normalized)) return normalized;
  if (normalized === 'captions' || normalized === 'cc' || normalized === 'speech') {
    return 'voices';
  }
  if (normalized === 'audio') {
    return DEFAULT_CREATE_TOOL_ID;
  }
  return DEFAULT_CREATE_TOOL_ID;
}

export interface CreateRouteOptions {
  readonly intent?: DestinationIntent;
  readonly focus?: DestinationFocus;
  readonly sectionId?: string;
  readonly drawerId?: string;
  readonly target?: DestinationTarget;
  /**
   * Receivers qualified in the current host. When omitted or missing a receiver key,
   * relocated legacy intents remain fail-closed (`receiver-not-qualified`).
   */
  readonly qualifiedReceivers?: Readonly<Record<string, QualifiedReceiverMapping>>;
  /** Optional live UI focus/draft context so navigation never steals active draft focus. */
  readonly activeElement?: Element | null;
  readonly hasActiveDraft?: boolean;
  readonly pinnedUserContext?: boolean;
}

export type CreateRouteResolution =
  | {
      readonly status: 'ready';
      readonly destination: EditorDestination;
      readonly effectiveFocus: DestinationFocus;
      readonly documentMutated: false;
    }
  | {
      readonly status: 'guarded';
      readonly reason: DestinationGuard;
      readonly request: DestinationRequest;
      readonly receiverId?: string;
      readonly legacyEntry?: string;
      readonly documentMutated: false;
    };

function resolveEffectiveFocus(
  destination: EditorDestination,
  options: CreateRouteOptions,
): DestinationFocus {
  return resolveDestinationFocusPolicy(destination, {
    activeElement: options.activeElement ?? null,
    ...(options.hasActiveDraft === undefined ? {} : { hasActiveDraft: options.hasActiveDraft }),
    ...(options.pinnedUserContext === undefined
      ? {}
      : { pinnedUserContext: options.pinnedUserContext }),
  });
}

function finalizeResolution(
  resolution: DestinationResolution,
  options: CreateRouteOptions,
): CreateRouteResolution {
  if (resolution.status === 'guarded') {
    return {
      status: 'guarded',
      reason: resolution.reason,
      request: resolution.request,
      ...(resolution.receiverId === undefined ? {} : { receiverId: resolution.receiverId }),
      ...(resolution.legacyEntry === undefined ? {} : { legacyEntry: resolution.legacyEntry }),
      documentMutated: false,
    };
  }
  return {
    status: 'ready',
    destination: resolution.destination,
    effectiveFocus: resolveEffectiveFocus(resolution.destination, options),
    documentMutated: false,
  };
}

/**
 * Pure Create-hub & legacy-intent router (`1A-01`).
 *
 * - Routes canonical four-tool Create entries (`media`, `templates`, `text`, `voices`) through
 *   the typed destination resolver without recreating obsolete standalone tabs.
 * - Relocates legacy `captions`/`cc`, `audio`, and clip-scoped `text` intents to their
 *   designated receiving homes with target, draft, selection, history, and focus preserved.
 * - Stays fail-closed when a receiving home is unavailable/unqualified or context is stale.
 * - Pure navigation: NEVER edits a document or bumps project revision.
 */
export function resolveCreateToolRoute(
  rawEntry: string,
  capturedContext: DestinationContext,
  currentContext: DestinationContext,
  options: CreateRouteOptions = {},
): CreateRouteResolution {
  const entry = rawEntry.trim().toLowerCase();

  // Direct canonical `voices` entry routes via `create.voices` (fail-closed if unqualified).
  if (entry === 'voices' && (options.intent === undefined || options.intent === 'navigate')) {
    const request = captureDestinationRequest('media', capturedContext, {
      ...options,
      sectionId: 'voices',
    });
    return finalizeResolution(
      resolveDestination(request, currentContext, {
        ...(options.qualifiedReceivers === undefined
          ? {}
          : { qualifiedReceivers: options.qualifiedReceivers }),
      }),
      options,
    );
  }

  // Selected text-clip edit routes to Inspector Text section while preserving target/draft/focus.
  if (
    entry === 'text' &&
    options.target?.kind === 'clip' &&
    (options.intent === undefined || options.intent === 'navigate')
  ) {
    const request = captureDestinationRequest('inspector', capturedContext, {
      ...options,
      sectionId: options.sectionId ?? 'text',
    });
    const base = resolveDestination(request, currentContext, {
      ...(options.qualifiedReceivers === undefined
        ? {}
        : { qualifiedReceivers: options.qualifiedReceivers }),
    });
    if (base.status === 'guarded') return finalizeResolution(base, options);
    if (
      currentContext.selectedIds.length !== 1 ||
      currentContext.selectedIds[0] !== options.target.id
    ) {
      return {
        status: 'guarded',
        reason: 'target-not-selected',
        request,
        receiverId: 'inspector.text',
        legacyEntry: 'text',
        documentMutated: false,
      };
    }
    return finalizeResolution(base, options);
  }

  // Legacy `captions` / `cc` / `audio` entries disambiguate to typed intents so saved/deep-link
  // commands never recreate obsolete standalone Create tabs.
  const inferredIntent =
    options.intent ??
    (entry === 'captions' || entry === 'cc' || entry === 'audio'
      ? resolveLegacyEntryIntent(entry, options.target)
      : undefined);

  const request = captureDestinationRequest(entry, capturedContext, {
    ...options,
    ...(inferredIntent === undefined ? {} : { intent: inferredIntent }),
  });

  return finalizeResolution(
    resolveDestination(request, currentContext, {
      ...(options.qualifiedReceivers === undefined
        ? {}
        : { qualifiedReceivers: options.qualifiedReceivers }),
    }),
    options,
  );
}
