/**
 * Canonical Enhance treatment routes, legacy route handoff preserving pending intent,
 * and 0af4b1cb Owner UI Review LibraryRail disposition ledger (2C-07, 2C-08).
 */

export type CanonicalEnhanceToolId = 'effects' | 'transitions' | 'motion' | 'looks' | 'audio';

export interface CanonicalEnhanceToolSpec {
  readonly id: CanonicalEnhanceToolId;
  readonly label: string;
}

export const CANONICAL_ENHANCE_TOOLS: readonly CanonicalEnhanceToolSpec[] = [
  { id: 'effects', label: 'Effects' },
  { id: 'transitions', label: 'Transitions' },
  { id: 'motion', label: 'Animate' },
  { id: 'looks', label: 'Looks' },
  { id: 'audio', label: 'Audio' },
];

export type LegacyTreatmentCommand =
  | 'effects'
  | 'filters'
  | 'adjust'
  | 'transitions'
  | 'motion'
  | 'animate'
  | 'looks'
  | 'color'
  | 'scopes'
  | 'audio'
  | 'audio-enhance'
  | 'audio-mixer'
  | 'living-looks'
  | 'runtime-setup';

export interface TreatmentRouteHandoff {
  readonly destination:
    | 'enhance.effects'
    | 'enhance.transitions'
    | 'enhance.motion'
    | 'enhance.looks'
    | 'enhance.audio'
    | 'inspector.color'
    | 'monitor.scopes'
    | 'timeline.mixer'
    | 'joycode.living-looks'
    | 'settings.local-runtimes';
  readonly enhanceTool?: CanonicalEnhanceToolId;
  readonly pendingIntent?: string;
  readonly preservesPendingDraft: true;
  readonly preservesTargetAndHistory: true;
  readonly duplicateControllerMounted: false;
}

export function resolveTreatmentRouteHandoff(
  command: LegacyTreatmentCommand,
  options?: { readonly pendingIntent?: string },
): TreatmentRouteHandoff {
  const base = {
    preservesPendingDraft: true as const,
    preservesTargetAndHistory: true as const,
    duplicateControllerMounted: false as const,
  };
  switch (command) {
    case 'filters':
      return {
        ...base,
        destination: 'enhance.effects',
        enhanceTool: 'effects',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'adjust':
      return {
        ...base,
        destination: 'enhance.effects',
        enhanceTool: 'effects',
        pendingIntent: options?.pendingIntent ?? 'add-adjustment-layer',
      };
    case 'effects':
      return {
        ...base,
        destination: 'enhance.effects',
        enhanceTool: 'effects',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'transitions':
      return {
        ...base,
        destination: 'enhance.transitions',
        enhanceTool: 'transitions',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'motion':
    case 'animate':
      return {
        ...base,
        destination: 'enhance.motion',
        enhanceTool: 'motion',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'looks':
      return {
        ...base,
        destination: 'enhance.looks',
        enhanceTool: 'looks',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'color':
      return {
        ...base,
        destination: 'inspector.color',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'scopes':
      return {
        ...base,
        destination: 'monitor.scopes',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'audio':
    case 'audio-enhance':
      return {
        ...base,
        destination: 'enhance.audio',
        enhanceTool: 'audio',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'audio-mixer':
      return {
        ...base,
        destination: 'timeline.mixer',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'living-looks':
      return {
        ...base,
        destination: 'joycode.living-looks',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
    case 'runtime-setup':
      return {
        ...base,
        destination: 'settings.local-runtimes',
        ...(options?.pendingIntent === undefined ? {} : { pendingIntent: options.pendingIntent }),
      };
  }
}

/**
 * 2C-07 + 0af4b1cb Owner UI Review Disposition:
 * Per 02-enhance-tab-redesign.md lines 8-9, Owner UI Review 0af4b1cb explicitly preserved
 * the compact 38px icon-only vertical LibraryRail on EffectsPanel & TransitionsPanel while
 * TemplatesBrowser & retired FiltersPanel/AdjustmentLayersPanel no longer mount it.
 */
export const LIBRARY_RAIL_DISPOSITION = {
  ownerOverrideCommit: '0af4b1cb',
  preservedIconOnly38pxRailConsumers: ['EffectsPanel.tsx', 'TransitionsPanel.tsx'] as const,
  migratedZeroRailConsumers: [
    'TemplatesBrowser.tsx',
    'LooksPanel.tsx',
    'AudioEnhancementPanel.tsx',
  ] as const,
  distinctFrom31FileStudioRemoval: true,
} as const;

/**
 * 2B-07: Split Filters/Adjust retirement ledger — strictly distinct from the 31-file Studio manifest.
 * Legacy saved routes (`filters`, `adjust`) resolve through `resolveTreatmentRouteHandoff` into
 * unified `EffectsPanel` without mounting duplicate Filters/Adjust panels or cross-tab search redirects.
 */
export const RETIRED_SPLIT_ENHANCE_PANELS = {
  retiredPanelModules: ['FiltersPanel.tsx', 'AdjustmentLayersPanel.tsx'] as const,
  retiredSearchRedirectBehavior: 'library-search-cross-tab-ping-pong',
  redirectedLegacyCommands: ['filters', 'adjust'] as const,
  distinctFrom31FileStudioManifest: true,
} as const;
