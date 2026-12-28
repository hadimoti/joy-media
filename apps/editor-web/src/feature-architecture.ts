import type { TimelineElementKind } from './timeline-element-kind.js';

export type CreateToolId = 'media' | 'text' | 'captions' | 'audio' | 'templates' | 'generate';
export type CanonicalCreateToolId = 'media' | 'templates' | 'text' | 'voices' | 'generate';
export type EnhanceToolId =
  'motion' | 'transitions' | 'effects' | 'filters' | 'color' | 'adjust' | 'looks';
export type CanonicalEnhanceToolId = 'effects' | 'transitions' | 'motion' | 'looks' | 'audio';
export type FeatureToolId = CreateToolId | CanonicalCreateToolId | EnhanceToolId;
export type FeatureHubId = 'create' | 'enhance';

export const DEFAULT_CREATE_TOOL_ID: CanonicalCreateToolId = 'media';

export interface CanonicalCreateToolDefinition {
  readonly id: CanonicalCreateToolId;
  readonly label: string;
  readonly shortLabel: string;
  readonly timelineKinds: readonly (TimelineElementKind | 'transition')[];
  readonly timelineBehavior: 'layer' | 'junction' | 'property-or-layer' | 'media';
}

/**
 * Canonical Create hub map (`Media` default, `Templates`, `Text`, `Voices`, `Generate`).
 * Kept alongside `FEATURE_HUBS` while legacy `captions`/`audio` receivers qualify.
 */
export const CANONICAL_CREATE_TOOLS: readonly CanonicalCreateToolDefinition[] = Object.freeze([
  {
    id: 'media',
    label: 'Media',
    shortLabel: 'Media',
    timelineKinds: ['video', 'overlay', 'audio'],
    timelineBehavior: 'media',
  },
  {
    id: 'templates',
    label: 'Templates',
    shortLabel: 'Templates',
    timelineKinds: ['text', 'motion', 'scene3d'],
    timelineBehavior: 'layer',
  },
  {
    id: 'text',
    label: 'Text',
    shortLabel: 'Text',
    timelineKinds: ['text'],
    timelineBehavior: 'layer',
  },
  {
    id: 'voices',
    label: 'Voices',
    shortLabel: 'Voices',
    timelineKinds: ['audio', 'caption'],
    timelineBehavior: 'media',
  },
  {
    id: 'generate',
    label: 'Generate',
    shortLabel: 'Generate',
    timelineKinds: ['video', 'overlay'],
    timelineBehavior: 'media',
  },
]);

export function isCanonicalCreateToolId(value: string): value is CanonicalCreateToolId {
  return (
    value === 'media' ||
    value === 'templates' ||
    value === 'text' ||
    value === 'voices' ||
    value === 'generate'
  );
}

/**
 * Canonical 2B/2C five-tool Enhance hub map (`Effects`, `Transitions`, `Animate`, `Looks`, `Audio`).
 * Retires legacy split `Filters`/`Adjust` tabs into unified `Effects` while keeping `FEATURE_HUBS`
 * readable for legacy route/command resolution.
 */
export const CANONICAL_ENHANCE_TOOLS: readonly FeatureToolDefinition[] = Object.freeze([
  {
    id: 'effects',
    label: 'Effects',
    shortLabel: 'Effects',
    timelineKinds: ['effect', 'filter', 'adjust'],
    timelineBehavior: 'property-or-layer',
  },
  {
    id: 'transitions',
    label: 'Transitions',
    shortLabel: 'Transition',
    timelineKinds: ['transition'],
    timelineBehavior: 'junction',
  },
  {
    id: 'motion',
    label: 'Animate / Motion',
    shortLabel: 'Animate',
    timelineKinds: ['motion'],
    timelineBehavior: 'property-or-layer',
  },
  {
    id: 'looks',
    label: 'Looks',
    shortLabel: 'Looks',
    timelineKinds: ['filter'],
    timelineBehavior: 'property-or-layer',
  },
  {
    id: 'audio',
    label: 'Audio',
    shortLabel: 'Audio',
    timelineKinds: ['audio'],
    timelineBehavior: 'property-or-layer',
  },
]);

export function normalizeEnhanceToolId(value: string): CanonicalEnhanceToolId {
  switch (value) {
    case 'effects':
    case 'filters':
    case 'adjust':
      return 'effects';
    case 'transitions':
      return 'transitions';
    case 'motion':
      return 'motion';
    case 'looks':
    case 'color':
      return 'looks';
    case 'audio':
      return 'audio';
    default:
      return 'effects';
  }
}

export interface FeatureToolDefinition {
  readonly id: FeatureToolId;
  readonly label: string;
  readonly shortLabel: string;
  readonly timelineKinds: readonly (TimelineElementKind | 'transition')[];
  /** Explains why a feature does or does not create a standalone timeline item. */
  readonly timelineBehavior: 'layer' | 'junction' | 'property-or-layer' | 'media';
}

export interface FeatureHubDefinition {
  readonly id: FeatureHubId;
  readonly label: string;
  readonly tools: readonly FeatureToolDefinition[];
}

/**
 * One product map for the dock navigation and timeline semantics. Keeping the
 * relation explicit prevents a library tab from shipping without a matching
 * timeline representation (or inventing a layer for a cut transition).
 */
export const FEATURE_HUBS: Readonly<Record<FeatureHubId, FeatureHubDefinition>> = {
  create: {
    id: 'create',
    label: 'Create',
    tools: [
      {
        id: 'media',
        label: 'Media',
        shortLabel: 'Media',
        timelineKinds: ['video', 'overlay'],
        timelineBehavior: 'media',
      },
      {
        id: 'text',
        label: 'Text',
        shortLabel: 'Text',
        timelineKinds: ['text'],
        timelineBehavior: 'layer',
      },
      {
        id: 'captions',
        label: 'Captions',
        shortLabel: 'CC',
        timelineKinds: ['caption'],
        timelineBehavior: 'layer',
      },
      {
        id: 'audio',
        label: 'Audio',
        shortLabel: 'Audio',
        timelineKinds: ['audio'],
        timelineBehavior: 'media',
      },
      {
        id: 'templates',
        label: 'Templates',
        shortLabel: 'Templates',
        timelineKinds: ['text', 'motion', 'scene3d'],
        timelineBehavior: 'layer',
      },
      {
        id: 'generate',
        label: 'Generate',
        shortLabel: 'Generate',
        timelineKinds: ['video', 'overlay'],
        timelineBehavior: 'media',
      },
    ],
  },
  enhance: {
    id: 'enhance',
    label: 'Enhance',
    tools: [
      {
        id: 'motion',
        label: 'Animate / Motion',
        shortLabel: 'Animate',
        timelineKinds: ['motion'],
        timelineBehavior: 'property-or-layer',
      },
      {
        id: 'transitions',
        label: 'Transitions',
        shortLabel: 'Transition',
        timelineKinds: ['transition'],
        timelineBehavior: 'junction',
      },
      {
        id: 'effects',
        label: 'Effects',
        shortLabel: 'Effects',
        timelineKinds: ['effect'],
        timelineBehavior: 'property-or-layer',
      },
      {
        id: 'filters',
        label: 'Filters',
        shortLabel: 'Filters',
        timelineKinds: ['filter'],
        timelineBehavior: 'property-or-layer',
      },
      {
        id: 'color',
        label: 'Color',
        shortLabel: 'Color',
        timelineKinds: ['filter'],
        timelineBehavior: 'property-or-layer',
      },
      {
        id: 'adjust',
        label: 'Adjustment Layers',
        shortLabel: 'Adjust',
        timelineKinds: ['adjust'],
        timelineBehavior: 'layer',
      },
    ],
  },
};

export interface FeatureActivationRoute {
  readonly hub: FeatureHubId;
  readonly dockPanelId: 'media' | 'effects';
  readonly toolId: FeatureToolId;
}

/**
 * Routes former specialist panel IDs into the two compact feature hubs. This
 * keeps saved commands and internal links working without recreating the old
 * row of top-level tabs.
 */
const FEATURE_ACTIVATION_ROUTES: Readonly<Record<string, FeatureActivationRoute>> = {
  media: { hub: 'create', dockPanelId: 'media', toolId: 'media' },
  text: { hub: 'create', dockPanelId: 'media', toolId: 'text' },
  captions: { hub: 'create', dockPanelId: 'media', toolId: 'captions' },
  audio: { hub: 'create', dockPanelId: 'media', toolId: 'audio' },
  templates: { hub: 'create', dockPanelId: 'media', toolId: 'templates' },
  generate: { hub: 'create', dockPanelId: 'media', toolId: 'generate' },
  effects: { hub: 'enhance', dockPanelId: 'effects', toolId: 'effects' },
  motion: { hub: 'enhance', dockPanelId: 'effects', toolId: 'motion' },
  transitions: { hub: 'enhance', dockPanelId: 'effects', toolId: 'transitions' },
  filters: { hub: 'enhance', dockPanelId: 'effects', toolId: 'filters' },
  color: { hub: 'enhance', dockPanelId: 'effects', toolId: 'color' },
  adjust: { hub: 'enhance', dockPanelId: 'effects', toolId: 'adjust' },
};

export function featureActivationRoute(panelId: string): FeatureActivationRoute | undefined {
  return Object.hasOwn(FEATURE_ACTIVATION_ROUTES, panelId)
    ? FEATURE_ACTIVATION_ROUTES[panelId]
    : undefined;
}

export function featureTool(hub: FeatureHubId, id: string): FeatureToolDefinition | undefined {
  return FEATURE_HUBS[hub].tools.find((tool) => tool.id === id);
}
