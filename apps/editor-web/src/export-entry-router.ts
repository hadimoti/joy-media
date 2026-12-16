import type { ExportPresetId } from '@joy-media/project-schema';
import {
  captureDestinationRequest,
  resolveDestination,
  resolveDestinationFocusPolicy,
  type DestinationContext,
  type DestinationFocus,
  type DestinationResolution,
  type QualifiedReceiverMapping,
} from './destination-routing.js';
import {
  createExportDraft,
  DEFAULT_EXPORT_DELIVERY_DEFAULTS,
  updateExportDraft,
  validateExportDraft,
  type ExportAudioNormalizationPolicy,
  type ExportCodecCapabilities,
  type ExportDeliveryDefaults,
  type ExportDraft,
  type ExportRangeMode,
  type ExportStageContext,
  type ExportTargetKind,
} from './export-draft.js';

export type ExportLauncherSource =
  | 'header-button'
  | 'app-menu'
  | 'command-palette'
  | 'legacy-export-entry'
  | 'legacy-output-entry'
  | 'legacy-format-export-action';

export interface ExportLaunchIntent {
  readonly source: ExportLauncherSource;
  readonly targetKind?: ExportTargetKind;
  readonly rangeMode?: ExportRangeMode;
  readonly presetId?: ExportPresetId;
  readonly audioNormalization?: ExportAudioNormalizationPolicy;
  readonly focus?: DestinationFocus;
  readonly returnFocusElement?: HTMLElement | null;
}

export interface ExportDialogControllerState {
  readonly open: boolean;
  readonly controllerId: string;
  readonly draft: ExportDraft | undefined;
  readonly launchedFrom: ExportLauncherSource | undefined;
  /** Every launch enters explicit codec/range/audio review before executing. */
  readonly requiresReview: true;
  readonly focusPolicy: DestinationFocus;
  readonly returnFocusElement: HTMLElement | null;
  /** Old canvas/format retirement stays owned by 3C / 7B.2 handoff gates. */
  readonly legacyCanvasFormatRetained: true;
  readonly retirementOwnedBy: readonly ['3C', '7B.2'];
}

export interface ExportLaunchResult {
  readonly status: 'opened' | 'guarded';
  readonly resolution: DestinationResolution;
  readonly state: ExportDialogControllerState;
  readonly bypassedReview: false;
  readonly createdSecondController: false;
}

export const QUALIFIED_EXPORT_RECEIVERS: Readonly<Record<string, QualifiedReceiverMapping>> =
  Object.freeze({
    'export.dialog': {
      dockPanelId: 'monitor',
      sectionId: 'export.dialog',
      drawerId: 'export-sheet',
    },
  });

const LAUNCHER_ENTRY_MAP: Readonly<Record<ExportLauncherSource, string>> = Object.freeze({
  'header-button': 'export',
  'app-menu': 'export',
  'command-palette': 'export',
  'legacy-export-entry': 'export',
  'legacy-output-entry': 'output',
  'legacy-format-export-action': 'export',
});

/**
 * Single authoritative Export dialog launcher router (7B.1-06).
 * Every header, menu, command, and legacy export entry converges on one
 * ExportDialog draft/focus controller without bypassing review or prematurely
 * retiring legacy canvas/format settings owned by 3C / 7B.2.
 */
export interface ExportEntryController {
  readonly controllerId: string;
  getState(): ExportDialogControllerState;
  launch(
    intent: ExportLaunchIntent,
    context: DestinationContext,
    stage: ExportStageContext,
    capabilities: ExportCodecCapabilities,
    options?: {
      readonly defaults?: ExportDeliveryDefaults;
      readonly activeElement?: Element | null;
      readonly hasActiveDraft?: boolean;
    },
  ): ExportLaunchResult;
  close(): ExportDialogControllerState;
  /** Legacy canvas/format entry remains explicitly guarded until 3C / 7B.2 handoff qualifies. */
  resolveLegacyCanvasFormatEntry(context: DestinationContext): DestinationResolution;
}

export function createExportEntryController(
  controllerId = 'joy-primary-export-dialog',
): ExportEntryController {
  let state: ExportDialogControllerState = Object.freeze({
    open: false,
    controllerId,
    draft: undefined,
    launchedFrom: undefined,
    requiresReview: true,
    focusPolicy: 'first-control',
    returnFocusElement: null,
    legacyCanvasFormatRetained: true,
    retirementOwnedBy: Object.freeze(['3C', '7B.2'] as const),
  });

  return {
    controllerId,
    getState(): ExportDialogControllerState {
      return state;
    },
    launch(
      intent,
      context,
      stage,
      capabilities,
      options = {},
    ): ExportLaunchResult {
      const entry = LAUNCHER_ENTRY_MAP[intent.source];
      const requestedFocus = intent.focus ?? 'first-control';
      const request = captureDestinationRequest(entry, context, {
        intent: 'delivery-settings',
        focus: requestedFocus,
      });
      const resolution = resolveDestination(request, context, {
        qualifiedReceivers: QUALIFIED_EXPORT_RECEIVERS,
      });
      if (resolution.status !== 'ready') {
        return {
          status: 'guarded',
          resolution,
          state,
          bypassedReview: false,
          createdSecondController: false,
        };
      }

      const defaults = options.defaults ?? DEFAULT_EXPORT_DELIVERY_DEFAULTS;
      let draft = createExportDraft(stage, defaults);
      const patch = {
        ...(intent.targetKind === undefined ? {} : { targetKind: intent.targetKind }),
        ...(intent.rangeMode === undefined ? {} : { rangeMode: intent.rangeMode }),
        ...(intent.presetId === undefined ? {} : { presetId: intent.presetId }),
        ...(intent.audioNormalization === undefined
          ? {}
          : { audioNormalization: intent.audioNormalization }),
      };
      if (Object.keys(patch).length > 0) {
        draft = updateExportDraft(draft, patch);
      }
      // Run capability validation without executing or bypassing interactive review.
      validateExportDraft(draft, stage, capabilities);

      const focusPolicy = resolveDestinationFocusPolicy(resolution.destination, {
        activeElement: options.activeElement ?? null,
        ...(options.hasActiveDraft === undefined ? {} : { hasActiveDraft: options.hasActiveDraft }),
      });

      state = Object.freeze({
        open: true,
        controllerId,
        draft,
        launchedFrom: intent.source,
        requiresReview: true,
        focusPolicy,
        returnFocusElement: intent.returnFocusElement ?? null,
        legacyCanvasFormatRetained: true,
        retirementOwnedBy: Object.freeze(['3C', '7B.2'] as const),
      });

      return {
        status: 'opened',
        resolution,
        state,
        bypassedReview: false,
        createdSecondController: false,
      };
    },
    close(): ExportDialogControllerState {
      const restoreTarget = state.returnFocusElement;
      state = Object.freeze({
        open: false,
        controllerId,
        draft: undefined,
        launchedFrom: undefined,
        requiresReview: true,
        focusPolicy: 'restore-last',
        returnFocusElement: null,
        legacyCanvasFormatRetained: true,
        retirementOwnedBy: Object.freeze(['3C', '7B.2'] as const),
      });
      if (restoreTarget !== null && typeof restoreTarget.focus === 'function') {
        restoreTarget.focus();
      }
      return state;
    },
    resolveLegacyCanvasFormatEntry(context: DestinationContext): DestinationResolution {
      const request = captureDestinationRequest('format', context, {
        intent: 'canvas-format',
        focus: 'preserve',
      });
      // Deliberately do NOT qualify `monitor.format` here: owned by 3C / 7B.2 handoff gates.
      return resolveDestination(request, context, {
        qualifiedReceivers: QUALIFIED_EXPORT_RECEIVERS,
      });
    },
  };
}
