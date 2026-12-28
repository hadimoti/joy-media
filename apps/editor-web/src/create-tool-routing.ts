import {
  captureDestinationRequest,
  resolveDestination,
  resolveDestinationFocusPolicy,
  resolveLegacyEntryIntent,
  type DestinationContext,
  type DestinationFocus,
  type DestinationGuard,
  type DestinationIntent,
  type DestinationResolution,
  type DestinationTarget,
  type QualifiedReceiverMapping,
} from './destination-routing.js';
import {
  CANONICAL_CREATE_TOOLS,
  DEFAULT_CREATE_TOOL_ID,
  isCanonicalCreateToolId,
  type CanonicalCreateToolId,
} from './feature-architecture.js';

export interface CreateToolDraftPayload {
  readonly kind: 'text' | 'caption' | 'voice' | 'audio' | 'search';
  readonly value: string;
}

export interface CreateToolRouteRequest {
  readonly entry: string;
  readonly intent?: DestinationIntent;
  readonly target?: DestinationTarget;
  readonly draft?: CreateToolDraftPayload;
  readonly focus?: DestinationFocus;
}

export interface CreateToolRouteOutcome {
  readonly status: 'ready' | 'guarded';
  readonly canonicalCreateTool?: CanonicalCreateToolId;
  readonly recreatedObsoleteStandaloneTab: false;
  readonly mutatedDocument: false;
  readonly history: 'preserve';
  readonly focusPolicy: DestinationFocus;
  readonly preservedTarget?: DestinationTarget;
  readonly preservedDraft?: CreateToolDraftPayload;
  readonly resolution?: DestinationResolution;
  readonly guardReason?: DestinationGuard;
  readonly receiverId?: string;
  readonly legacyEntry?: string;
}

/**
 * Default receiving homes that are already qualified for Create-originated
 * legacy intents (Create -> Voices and Settings -> Local Runtimes).
 * Caption edit/style and Audio mix/effects remain guarded until their
 * respective timeline/inspector/enhance receivers qualify unless explicitly
 * supplied by the caller.
 */
export const DEFAULT_QUALIFIED_CREATE_RECEIVERS: Readonly<
  Record<string, QualifiedReceiverMapping>
> = Object.freeze({
  'create.voices': {
    dockPanelId: 'media',
    hub: 'create',
    toolId: 'voices',
    sectionId: 'voices',
  },
  'create.generate': {
    dockPanelId: 'media',
    hub: 'create',
    toolId: 'generate',
    sectionId: 'generate',
  },
  'settings.local-runtimes': {
    dockPanelId: 'media',
    sectionId: 'settings.local-runtimes',
    drawerId: 'local-runtimes',
  },
});

const OBSOLETE_CREATE_STANDALONE_TABS = new Set(['captions', 'cc', 'audio', 'stickers']);

export function canonicalCreateToolIds(): readonly CanonicalCreateToolId[] {
  return CANONICAL_CREATE_TOOLS.map((tool) => tool.id);
}

/**
 * Normalizes any Create hub tool selection to the canonical four-tool map
 * (`media` default, `templates`, `text`, `voices`). Never recreates obsolete
 * standalone `captions` or `audio` Create tabs.
 */
export function normalizeCreateToolSelection(rawTool: string | undefined): CanonicalCreateToolId {
  if (rawTool === undefined || rawTool.trim() === '') return DEFAULT_CREATE_TOOL_ID;
  const normalized = rawTool.trim().toLowerCase();
  if (isCanonicalCreateToolId(normalized)) return normalized;
  if (normalized === 'caption-generate' || normalized === 'speech' || normalized === 'tts') {
    return 'voices';
  }
  return DEFAULT_CREATE_TOOL_ID;
}

/**
 * Routes Create hub tools and relocates legacy Caption/Audio/Text intents via
 * the typed destination resolver (1A-01):
 * - Canonical four-tool Create map (`media` default, `templates`, `text`, `voices`).
 * - Saved/deep-link commands never recreate obsolete standalone `captions`/`audio` tabs.
 * - Legacy Caption/Audio/Text intents resolve to their receiving homes (or stay guarded
 *   when unavailable) while preserving target, draft, focus, and document/history purity.
 */
export function resolveCreateToolRoute(
  input: CreateToolRouteRequest,
  context: DestinationContext,
  options: {
    readonly qualifiedReceivers?: Readonly<Record<string, QualifiedReceiverMapping>>;
    readonly activeElement?: Element | null;
    readonly hasActiveDraft?: boolean;
  } = {},
): CreateToolRouteOutcome {
  const qualifiedReceivers = options.qualifiedReceivers ?? DEFAULT_QUALIFIED_CREATE_RECEIVERS;
  const rawEntry = input.entry.trim().toLowerCase();
  const requestedFocus = input.focus ?? 'preserve';

  // Direct canonical four-tool selection (Media default, Templates, Text, Voices).
  if (
    (rawEntry === '' || rawEntry === 'create' || isCanonicalCreateToolId(rawEntry)) &&
    input.intent === undefined
  ) {
    const toolId: CanonicalCreateToolId =
      rawEntry === '' || rawEntry === 'create' ? DEFAULT_CREATE_TOOL_ID : rawEntry;
    const dockEntry = toolId === 'voices' || toolId === 'generate' ? 'media' : toolId;
    const request = captureDestinationRequest(dockEntry, context, {
      focus: requestedFocus,
      sectionId: toolId,
      ...(input.target === undefined ? {} : { target: input.target }),
    });
    const resolution = resolveDestination(request, context, { qualifiedReceivers });
    if (resolution.status !== 'ready') {
      return {
        status: 'guarded',
        recreatedObsoleteStandaloneTab: false,
        mutatedDocument: false,
        history: 'preserve',
        focusPolicy: 'preserve',
        ...(input.target === undefined ? {} : { preservedTarget: input.target }),
        ...(input.draft === undefined ? {} : { preservedDraft: input.draft }),
        resolution,
        guardReason: resolution.reason,
        ...(resolution.receiverId === undefined ? {} : { receiverId: resolution.receiverId }),
        ...(resolution.legacyEntry === undefined ? {} : { legacyEntry: resolution.legacyEntry }),
      };
    }
    const focusPolicy = resolveDestinationFocusPolicy(resolution.destination, {
      activeElement: options.activeElement ?? null,
      ...(options.hasActiveDraft === undefined ? {} : { hasActiveDraft: options.hasActiveDraft }),
    });
    return {
      status: 'ready',
      canonicalCreateTool: toolId,
      recreatedObsoleteStandaloneTab: false,
      mutatedDocument: false,
      history: 'preserve',
      focusPolicy,
      ...(input.target === undefined ? {} : { preservedTarget: input.target }),
      ...(input.draft === undefined ? {} : { preservedDraft: input.draft }),
      resolution,
    };
  }

  // Legacy Create entries (`captions`, `cc`, `audio`) or explicit relocated intents.
  const inferredIntent =
    input.intent ??
    (OBSOLETE_CREATE_STANDALONE_TABS.has(rawEntry)
      ? resolveLegacyEntryIntent(rawEntry, input.target)
      : undefined);

  if (inferredIntent === undefined) {
    const request = captureDestinationRequest(rawEntry, context, {
      focus: requestedFocus,
      ...(input.target === undefined ? {} : { target: input.target }),
    });
    return {
      status: 'guarded',
      recreatedObsoleteStandaloneTab: false,
      mutatedDocument: false,
      history: 'preserve',
      focusPolicy: 'preserve',
      ...(input.target === undefined ? {} : { preservedTarget: input.target }),
      ...(input.draft === undefined ? {} : { preservedDraft: input.draft }),
      resolution: { status: 'guarded', reason: 'unknown-entry', request },
      guardReason: 'unknown-entry',
    };
  }

  const request = captureDestinationRequest(rawEntry, context, {
    intent: inferredIntent,
    focus: requestedFocus,
    ...(input.target === undefined ? {} : { target: input.target }),
  });
  const resolution = resolveDestination(request, context, { qualifiedReceivers });
  if (resolution.status !== 'ready') {
    return {
      status: 'guarded',
      recreatedObsoleteStandaloneTab: false,
      mutatedDocument: false,
      history: 'preserve',
      focusPolicy: 'preserve',
      ...(input.target === undefined ? {} : { preservedTarget: input.target }),
      ...(input.draft === undefined ? {} : { preservedDraft: input.draft }),
      resolution,
      guardReason: resolution.reason,
      ...(resolution.receiverId === undefined ? {} : { receiverId: resolution.receiverId }),
      ...(resolution.legacyEntry === undefined ? {} : { legacyEntry: resolution.legacyEntry }),
    };
  }

  const focusPolicy = resolveDestinationFocusPolicy(resolution.destination, {
    activeElement: options.activeElement ?? null,
    ...(options.hasActiveDraft === undefined ? {} : { hasActiveDraft: options.hasActiveDraft }),
  });
  const toolId = resolution.destination.toolId;
  return {
    status: 'ready',
    ...(toolId !== undefined && isCanonicalCreateToolId(toolId)
      ? { canonicalCreateTool: toolId }
      : {}),
    recreatedObsoleteStandaloneTab: false,
    mutatedDocument: false,
    history: 'preserve',
    focusPolicy,
    ...(input.target === undefined ? {} : { preservedTarget: input.target }),
    ...(input.draft === undefined ? {} : { preservedDraft: input.draft }),
    resolution,
  };
}
