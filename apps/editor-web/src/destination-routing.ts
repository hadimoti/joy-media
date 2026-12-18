import {
  featureActivationRoute,
  type FeatureHubId,
  type FeatureToolId,
} from './feature-architecture.js';
import { PANEL_IDS, type PanelId } from './workspace.js';

export type DestinationFocus = 'preserve' | 'first-control' | 'restore-last';
export type DestinationIntent =
  | 'navigate'
  | 'clip-color'
  | 'output-color'
  | 'clip-audio'
  | 'audio-effects'
  | 'master-audio'
  | 'runtime-setup'
  | 'caption-edit'
  | 'caption-style'
  | 'caption-generate'
  | 'animation-curves'
  | 'spatial-path'
  | 'canvas-format'
  | 'delivery-settings'
  | 'motion-studio'
  | 'effect-studio';

/** An owner snapshot, never a document writer or an instruction to select an entity. */
export interface DestinationContext {
  readonly active: boolean;
  readonly projectId: string;
  readonly generationId: string;
  readonly revisionId: string;
  readonly compositionId: string;
  readonly occurrencePath: readonly string[];
  readonly selectedIds: readonly string[];
}

export interface DestinationTarget {
  readonly kind: 'clip' | 'track' | 'asset' | 'property' | 'brief' | 'scene';
  readonly id: string;
}

export interface DestinationOptions {
  readonly intent?: DestinationIntent;
  readonly focus?: DestinationFocus;
  readonly sectionId?: string;
  readonly drawerId?: string;
  readonly target?: DestinationTarget;
}

export interface DestinationRequest {
  readonly entry: string;
  readonly intent: DestinationIntent;
  readonly focus: DestinationFocus;
  readonly sectionId?: string;
  readonly drawerId?: string;
  readonly target?: DestinationTarget;
  readonly context: DestinationContext;
}

export interface EditorDestination {
  readonly dockPanelId: PanelId;
  readonly hub?: FeatureHubId;
  readonly toolId?: FeatureToolId;
  readonly sectionId?: string;
  readonly drawerId?: string;
  readonly focus: DestinationFocus;
  readonly selection: {
    readonly policy: 'preserve';
    readonly ids: readonly string[];
    readonly target?: DestinationTarget;
  };
  readonly history: 'preserve';
  readonly request: DestinationRequest;
}

export type DestinationGuard =
  | 'inactive-owner'
  | 'stale-context'
  | 'unknown-entry'
  | 'unknown-intent'
  | 'unknown-focus'
  | 'target-not-selected'
  | 'missing-target'
  | 'receiver-not-qualified';

export type DestinationResolution =
  | { readonly status: 'ready'; readonly destination: EditorDestination }
  | {
      readonly status: 'guarded';
      readonly reason: DestinationGuard;
      readonly request: DestinationRequest;
      readonly receiverId?: string;
      /** Existing launcher remains available until the receiving slice qualifies. */
      readonly legacyEntry?: string;
    };

const panelIds = new Set<string>(PANEL_IDS);
const legacyAliases: Readonly<Record<string, string>> = { cc: 'captions', graph: 'motion' };

/**
 * These are migration contracts, not feature flags enabling unbuilt receivers.
 * Their existing launchers remain in place. A receiving slice must install its
 * intent adapter and qualify target, draft and focus behavior before this guard
 * can be replaced by an actual destination.
 */
const pendingReceivers: Readonly<
  Record<
    Exclude<DestinationIntent, 'navigate'>,
    { receiverId: string; legacyEntry: string; clip?: boolean }
  >
> = {
  'clip-color': { receiverId: 'inspector.color.clip', legacyEntry: 'color', clip: true },
  'output-color': { receiverId: 'inspector.color.output', legacyEntry: 'color' },
  'clip-audio': { receiverId: 'inspector.audio.clip', legacyEntry: 'audio', clip: true },
  'audio-effects': { receiverId: 'enhance.audio', legacyEntry: 'audio' },
  'master-audio': { receiverId: 'timeline.mixer', legacyEntry: 'audio' },
  'runtime-setup': { receiverId: 'settings.local-runtimes', legacyEntry: 'audio' },
  'caption-edit': { receiverId: 'timeline.cc', legacyEntry: 'captions' },
  'caption-style': { receiverId: 'inspector.caption-style', legacyEntry: 'captions', clip: true },
  'caption-generate': { receiverId: 'create.voices', legacyEntry: 'captions' },
  'animation-curves': { receiverId: 'timeline.curves', legacyEntry: 'motion' },
  'spatial-path': { receiverId: 'monitor.spatial-path', legacyEntry: 'motion' },
  'canvas-format': { receiverId: 'monitor.format', legacyEntry: 'format' },
  'delivery-settings': { receiverId: 'export.dialog', legacyEntry: 'format' },
  'motion-studio': { receiverId: 'studio.motion-session', legacyEntry: 'motion-studio' },
  'effect-studio': { receiverId: 'studio.effect-session', legacyEntry: 'effect-studio' },
};

const pendingEntries: Readonly<Record<string, Exclude<DestinationIntent, 'navigate'>>> = {
  format: 'canvas-format',
  export: 'delivery-settings',
  output: 'delivery-settings',
  studio: 'motion-studio',
  'motion-studio': 'motion-studio',
  'effect-studio': 'effect-studio',
};

const pendingSections: Readonly<Record<string, { receiverId: string; legacyEntry: string }>> = {
  'inspector.color': { receiverId: 'inspector.color', legacyEntry: 'color' },
  'inspector.caption-style': { receiverId: 'inspector.caption-style', legacyEntry: 'captions' },
  'inspector.animation': { receiverId: 'inspector.animation', legacyEntry: 'motion' },
  'timeline.cc': { receiverId: 'timeline.cc', legacyEntry: 'captions' },
  'timeline.curves': { receiverId: 'timeline.curves', legacyEntry: 'motion' },
  'timeline.mixer': { receiverId: 'timeline.mixer', legacyEntry: 'audio' },
  'monitor.format': { receiverId: 'monitor.format', legacyEntry: 'format' },
  'monitor.spatial-path': { receiverId: 'monitor.spatial-path', legacyEntry: 'motion' },
  'media.voices': { receiverId: 'create.voices', legacyEntry: 'captions' },
  'effects.looks': { receiverId: 'enhance.looks', legacyEntry: 'filters' },
  'effects.audio': { receiverId: 'enhance.audio', legacyEntry: 'audio' },
};

const INVALID_DYNAMIC_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
]);

/** Canonical legacy entry points preserved while receivers migrate and qualify. */
export const LEGACY_ROUTE_ENTRIES: readonly string[] = Object.freeze([
  'color',
  'audio',
  'cc',
  'captions',
  'graph',
  'motion',
  'format',
  'export',
  'output',
  'studio',
  'motion-studio',
  'effect-studio',
]);

/**
 * Disambiguates a legacy entry point into a typed intent without ever silently
 * promoting a clip-scoped edit target into an Output/Master route.
 */
export function resolveLegacyEntryIntent(
  entry: string,
  target?: DestinationTarget,
): DestinationIntent | undefined {
  if (Object.hasOwn(pendingEntries, entry)) return pendingEntries[entry];
  const normalized = Object.hasOwn(legacyAliases, entry) ? legacyAliases[entry]! : entry;
  switch (normalized) {
    case 'color':
      return target?.kind === 'clip' ? 'clip-color' : 'output-color';
    case 'audio':
      return target?.kind === 'clip' ? 'clip-audio' : 'master-audio';
    case 'captions':
      return target?.kind === 'clip' ? 'caption-style' : 'caption-edit';
    case 'motion':
      return 'animation-curves';
    default:
      return undefined;
  }
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Capture once before waiting for a mount, a popup, or an owner focus handoff. */
export function captureDestinationRequest(
  entry: string,
  context: DestinationContext,
  options: DestinationOptions = {},
): DestinationRequest {
  return Object.freeze({
    entry,
    intent: options.intent ?? 'navigate',
    focus: options.focus ?? 'preserve',
    ...(options.sectionId === undefined ? {} : { sectionId: options.sectionId }),
    ...(options.drawerId === undefined ? {} : { drawerId: options.drawerId }),
    ...(options.target === undefined ? {} : { target: Object.freeze({ ...options.target }) }),
    context: Object.freeze({
      ...context,
      occurrencePath: Object.freeze([...context.occurrencePath]),
      selectedIds: Object.freeze([...context.selectedIds]),
    }),
  });
}

export interface QualifiedReceiverMapping {
  readonly dockPanelId: PanelId;
  readonly hub?: FeatureHubId;
  readonly toolId?: FeatureToolId;
  readonly sectionId?: string;
  readonly drawerId?: string;
}

export interface ResolveDestinationOptions {
  /**
   * Optional registry of receiving homes that have qualified in the current host.
   * When absent, pending receivers stay fail-closed (`receiver-not-qualified`).
   */
  readonly qualifiedReceivers?: Readonly<Record<string, QualifiedReceiverMapping>>;
}

/** A pure navigation decision. It cannot change selection, history, drafts or the document. */
export function resolveDestination(
  request: DestinationRequest,
  current: DestinationContext,
  options: ResolveDestinationOptions = {},
): DestinationResolution {
  const guarded = (
    reason: DestinationGuard,
    receiver?: { receiverId: string; legacyEntry: string },
  ): DestinationResolution => ({
    status: 'guarded',
    reason,
    request,
    ...(receiver === undefined
      ? {}
      : { receiverId: receiver.receiverId, legacyEntry: receiver.legacyEntry }),
  });
  const captured = request.context;
  if (!['preserve', 'first-control', 'restore-last'].includes(request.focus))
    return guarded('unknown-focus');
  if (request.intent !== 'navigate' && !Object.hasOwn(pendingReceivers, request.intent))
    return guarded('unknown-intent');
  if (!captured.active || !current.active) return guarded('inactive-owner');
  if (
    captured.projectId !== current.projectId ||
    captured.generationId !== current.generationId ||
    captured.revisionId !== current.revisionId ||
    captured.compositionId !== current.compositionId ||
    !sameList(captured.occurrencePath, current.occurrencePath) ||
    !sameList(captured.selectedIds, current.selectedIds)
  )
    return guarded('stale-context');

  const intent =
    request.intent !== 'navigate'
      ? request.intent
      : Object.hasOwn(pendingEntries, request.entry)
        ? pendingEntries[request.entry]
        : undefined;
  if (intent !== undefined) {
    const receiver = pendingReceivers[intent];
    if (receiver.clip && request.target?.kind !== 'clip')
      return guarded('missing-target', receiver);
    if (
      receiver.clip &&
      (current.selectedIds.length !== 1 || current.selectedIds[0] !== request.target!.id)
    )
      return guarded('target-not-selected', receiver);
    const qualified =
      options.qualifiedReceivers !== undefined &&
      Object.hasOwn(options.qualifiedReceivers, receiver.receiverId)
        ? options.qualifiedReceivers[receiver.receiverId]
        : undefined;
    if (qualified !== undefined) {
      const resolvedSectionId = request.sectionId ?? qualified.sectionId;
      const resolvedDrawerId = request.drawerId ?? qualified.drawerId;
      return {
        status: 'ready',
        destination: Object.freeze({
          dockPanelId: qualified.dockPanelId,
          ...(qualified.hub === undefined ? {} : { hub: qualified.hub }),
          ...(qualified.toolId === undefined ? {} : { toolId: qualified.toolId }),
          ...(resolvedSectionId === undefined ? {} : { sectionId: resolvedSectionId }),
          ...(resolvedDrawerId === undefined ? {} : { drawerId: resolvedDrawerId }),
          focus: request.focus,
          selection: Object.freeze({
            policy: 'preserve' as const,
            ids: captured.selectedIds,
            ...(request.target === undefined ? {} : { target: request.target }),
          }),
          history: 'preserve',
          request,
        }),
      };
    }
    return guarded('receiver-not-qualified', receiver);
  }

  const requestedEntry = destinationEntryForTarget({
    panelId: request.entry,
    ...(request.sectionId === undefined ? {} : { sectionId: request.sectionId }),
  });
  const entry = Object.hasOwn(legacyAliases, requestedEntry)
    ? legacyAliases[requestedEntry]!
    : requestedEntry;
  if (
    request.drawerId !== undefined &&
    (request.drawerId.trim() === '' || INVALID_DYNAMIC_KEYS.has(request.drawerId))
  )
    return guarded('unknown-entry');
  const sectionKey = entry + '.' + (request.sectionId ?? '');
  if (Object.hasOwn(pendingSections, sectionKey)) {
    const pending = pendingSections[sectionKey]!;
    const qualified =
      options.qualifiedReceivers !== undefined &&
      Object.hasOwn(options.qualifiedReceivers, pending.receiverId)
        ? options.qualifiedReceivers[pending.receiverId]
        : undefined;
    if (qualified !== undefined) {
      const resolvedSectionId = request.sectionId ?? qualified.sectionId;
      const resolvedDrawerId = request.drawerId ?? qualified.drawerId;
      return {
        status: 'ready',
        destination: Object.freeze({
          dockPanelId: qualified.dockPanelId,
          ...(qualified.hub === undefined ? {} : { hub: qualified.hub }),
          ...(qualified.toolId === undefined ? {} : { toolId: qualified.toolId }),
          ...(resolvedSectionId === undefined ? {} : { sectionId: resolvedSectionId }),
          ...(resolvedDrawerId === undefined ? {} : { drawerId: resolvedDrawerId }),
          focus: request.focus,
          selection: Object.freeze({
            policy: 'preserve' as const,
            ids: captured.selectedIds,
            ...(request.target === undefined ? {} : { target: request.target }),
          }),
          history: 'preserve',
          request,
        }),
      };
    }
    return guarded('receiver-not-qualified', pending);
  }
  const drawerKey = request.drawerId === undefined ? '' : entry + '.' + request.drawerId;
  if (drawerKey !== '' && Object.hasOwn(pendingSections, drawerKey)) {
    const pending = pendingSections[drawerKey]!;
    const qualified =
      options.qualifiedReceivers !== undefined &&
      Object.hasOwn(options.qualifiedReceivers, pending.receiverId)
        ? options.qualifiedReceivers[pending.receiverId]
        : undefined;
    if (qualified !== undefined) {
      const resolvedSectionId = request.sectionId ?? qualified.sectionId;
      const resolvedDrawerId = request.drawerId ?? qualified.drawerId;
      return {
        status: 'ready',
        destination: Object.freeze({
          dockPanelId: qualified.dockPanelId,
          ...(qualified.hub === undefined ? {} : { hub: qualified.hub }),
          ...(qualified.toolId === undefined ? {} : { toolId: qualified.toolId }),
          ...(resolvedSectionId === undefined ? {} : { sectionId: resolvedSectionId }),
          ...(resolvedDrawerId === undefined ? {} : { drawerId: resolvedDrawerId }),
          focus: request.focus,
          selection: Object.freeze({
            policy: 'preserve' as const,
            ids: captured.selectedIds,
            ...(request.target === undefined ? {} : { target: request.target }),
          }),
          history: 'preserve',
          request,
        }),
      };
    }
    return guarded('receiver-not-qualified', pending);
  }
  const feature = featureActivationRoute(entry);
  if (feature === undefined && !panelIds.has(entry)) return guarded('unknown-entry');
  // A clip-owned edit launcher cannot become an Output edit after deselection.
  // This route does not select the clip or change the receiver's target mode.
  if (
    request.target?.kind === 'clip' &&
    ['color', 'audio', 'captions', 'motion'].includes(entry) &&
    (current.selectedIds.length !== 1 || current.selectedIds[0] !== request.target.id)
  )
    return guarded('target-not-selected');
  const sectionId = request.sectionId ?? feature?.toolId;
  return {
    status: 'ready',
    destination: Object.freeze({
      dockPanelId: feature?.dockPanelId ?? (entry as PanelId),
      ...(feature === undefined ? {} : { hub: feature.hub, toolId: feature.toolId }),
      ...(sectionId === undefined ? {} : { sectionId }),
      ...(request.drawerId === undefined ? {} : { drawerId: request.drawerId }),
      focus: request.focus,
      selection: Object.freeze({
        policy: 'preserve' as const,
        ids: captured.selectedIds,
        ...(request.target === undefined ? {} : { target: request.target }),
      }),
      history: 'preserve',
      request,
    }),
  };
}

/**
 * A section can choose a hub tool only within that hub. Inspector "color" is
 * still Inspector; it cannot silently become the legacy Color tool in Enhance.
 */
export function destinationEntryForTarget(target: {
  readonly panelId: string;
  readonly sectionId?: string;
}): string {
  const section = target.sectionId;
  if (section === undefined) return target.panelId;
  const feature = featureActivationRoute(section);
  return feature !== undefined &&
    (target.panelId === feature.dockPanelId || target.panelId === section)
    ? section
    : target.panelId;
}

/** Automatic navigation cannot replace the field or draft the owner is editing. */
export function destinationInputOwnsFocus(element: Element | null): boolean {
  if (element === null) return false;
  if (
    element.closest(
      'input, textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"], [data-monitor-draft-active]',
    ) !== null
  )
    return true;
  const editable = element.closest('[contenteditable]');
  return editable !== null && editable.getAttribute('contenteditable')?.toLowerCase() !== 'false';
}

/**
 * Effective focus policy for applying a resolved destination. Active drafts,
 * focused inputs, and pinned user context always retain current focus instead
 * of letting navigation steal it.
 */
export function resolveDestinationFocusPolicy(
  destination: EditorDestination,
  options: {
    readonly activeElement: Element | null;
    readonly hasActiveDraft?: boolean;
    readonly pinnedUserContext?: boolean;
  },
): DestinationFocus {
  if (destination.focus === 'preserve') return 'preserve';
  if (
    options.hasActiveDraft === true ||
    options.pinnedUserContext === true ||
    destinationInputOwnsFocus(options.activeElement)
  ) {
    return 'preserve';
  }
  return destination.focus;
}
