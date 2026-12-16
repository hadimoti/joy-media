import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import type { RationalFrameRate } from '@joy-media/visual-effects';

export type InspectorShellMode = 'edit' | 'color';

export type InspectorTargetKind =
  | 'sequence'
  | 'video'
  | 'image'
  | 'audio'
  | 'text'
  | 'caption'
  | 'shape'
  | 'adjustment'
  | 'scene3d';

export type InspectorAccordionSectionId =
  | 'stage'
  | 'contents'
  | 'output-color'
  | 'transform'
  | 'crop-fill'
  | 'effects'
  | 'audio'
  | 'speed'
  | 'mask'
  | 'enhance'
  | 'adjustment'
  | 'clip-color';

export interface InspectorSequenceSummary {
  readonly width: number;
  readonly height: number;
  readonly frameRate: RationalFrameRate;
  readonly frameRateLabel: string;
  readonly durationUs: number;
  readonly trackCount: number;
  readonly clipCount: number;
  readonly compositionName: string;
}

export interface InspectorContextualSelection {
  readonly targetKind: InspectorTargetKind;
  readonly targetId: string;
  readonly targetLabel: string;
  readonly isSequenceIdle: boolean;
  readonly editSections: readonly InspectorAccordionSectionId[];
  readonly colorSections: readonly InspectorAccordionSectionId[];
}

export interface InspectorContextualShellState {
  readonly mode: InspectorShellMode;
  readonly targetId: string;
  readonly openSections: Readonly<Record<InspectorAccordionSectionId, boolean>>;
}

export const DEFAULT_INSPECTOR_ACCORDION_OPEN: Readonly<
  Record<InspectorAccordionSectionId, boolean>
> = Object.freeze({
  stage: true,
  contents: true,
  'output-color': true,
  transform: true,
  'crop-fill': false,
  effects: true,
  audio: true,
  speed: false,
  mask: false,
  enhance: false,
  adjustment: true,
  'clip-color': true,
});

export function formatRationalFrameRate(rate: RationalFrameRate): string {
  if (!Number.isFinite(rate.num) || !Number.isFinite(rate.den) || rate.den <= 0) {
    return '30 fps';
  }
  const value = rate.num / rate.den;
  if (Number.isInteger(value)) return `${value} fps`;
  return `${value.toFixed(2)} fps`;
}

export function extractInspectorSequenceSummary(
  project?: JoyProjectV1,
): InspectorSequenceSummary {
  const comp =
    project?.compositions !== undefined && project.rootCompositionId !== undefined
      ? project.compositions[project.rootCompositionId]
      : undefined;
  const width = comp?.width ?? 1920;
  const height = comp?.height ?? 1080;
  const frameRate: RationalFrameRate = comp?.frameRate ?? { num: 30, den: 1 };
  const tracks = comp?.tracks ?? [];
  let clipCount = 0;
  for (const track of tracks) {
    clipCount += track.clips?.length ?? 0;
  }
  return {
    width,
    height,
    frameRate,
    frameRateLabel: formatRationalFrameRate(frameRate),
    durationUs: comp?.durationUs ?? 0,
    trackCount: tracks.length,
    clipCount,
    compositionName: comp?.name || project?.title || 'Sequence',
  };
}

export function resolveInspectorContextualSelection(options: {
  readonly project?: JoyProjectV1;
  readonly object?: VisualObjectV1;
  readonly selectedClipId?: string;
  readonly selectedKind?: string;
  readonly selectedName?: string;
  readonly hasAdjustmentLayer?: boolean;
  readonly hasAudioClip?: boolean;
  readonly hasSpeed?: boolean;
  readonly hasMask?: boolean;
  readonly hasEnhance?: boolean;
}): InspectorContextualSelection {
  const {
    project,
    object,
    selectedClipId,
    selectedKind,
    selectedName,
    hasAdjustmentLayer = false,
    hasAudioClip = false,
    hasSpeed = false,
    hasMask = false,
    hasEnhance = false,
  } = options;

  if (object === undefined && !hasSpeed && !hasAudioClip) {
    const seq = extractInspectorSequenceSummary(project);
    return {
      targetKind: 'sequence',
      targetId: project?.rootCompositionId ?? 'sequence',
      targetLabel: seq.compositionName,
      isSequenceIdle: true,
      editSections: ['stage', 'contents'],
      colorSections: ['output-color'],
    };
  }

  const rawKind = hasAdjustmentLayer ? 'adjustment' : (selectedKind ?? object?.kind ?? 'video');
  const targetKind: InspectorTargetKind =
    rawKind === 'audio' ||
    rawKind === 'image' ||
    rawKind === 'text' ||
    rawKind === 'caption' ||
    rawKind === 'shape' ||
    rawKind === 'adjustment' ||
    rawKind === 'scene3d'
      ? rawKind
      : 'video';

  const editSections: InspectorAccordionSectionId[] = [];
  if (hasAdjustmentLayer) editSections.push('adjustment');
  if (object !== undefined) {
    editSections.push('transform', 'effects');
    if (hasMask) editSections.push('mask');
    if (hasEnhance) editSections.push('enhance');
  }
  if (hasAudioClip) editSections.push('audio');
  if (hasSpeed) editSections.push('speed');

  return {
    targetKind,
    targetId: selectedClipId ?? object?.id ?? 'selected-clip',
    targetLabel: selectedName || object?.id || selectedClipId || 'Selected clip',
    isSequenceIdle: false,
    editSections,
    colorSections: [targetKind === 'audio' ? 'output-color' : 'clip-color'],
  };
}

export function createInspectorContextualShellState(
  initialTargetId = 'sequence',
  initialMode: InspectorShellMode = 'edit',
): InspectorContextualShellState {
  return {
    mode: initialMode,
    targetId: initialTargetId,
    openSections: { ...DEFAULT_INSPECTOR_ACCORDION_OPEN },
  };
}

/**
 * Switches between Edit and Color while preserving the active clip/sequence target
 * and every accordion open/closed preference.
 */
export function switchInspectorShellMode(
  state: InspectorContextualShellState,
  nextMode: InspectorShellMode,
): InspectorContextualShellState {
  if (state.mode === nextMode) return state;
  return {
    ...state,
    mode: nextMode,
  };
}

export function toggleInspectorAccordion(
  state: InspectorContextualShellState,
  section: InspectorAccordionSectionId,
  open?: boolean,
): InspectorContextualShellState {
  const nextOpen = open ?? !state.openSections[section];
  if (state.openSections[section] === nextOpen) return state;
  return {
    ...state,
    openSections: {
      ...state.openSections,
      [section]: nextOpen,
    },
  };
}

export interface PairedFrameRateSnapshot {
  readonly timelineFrameRate: RationalFrameRate;
  readonly compositionFrameRate: RationalFrameRate;
  readonly authoredElapsedTimesUs: readonly number[];
  readonly explicitExportPresetId?: string;
}

export interface PairedFrameRateEditResult {
  readonly undoLabel: string;
  readonly commitCount: 1;
  readonly next: PairedFrameRateSnapshot;
  readonly previous: PairedFrameRateSnapshot;
}

/**
 * Computes a single undoable paired FPS update across both timeline and composition
 * representations while preserving authored elapsed times and any explicit export preset.
 */
export function buildPairedSequenceFrameRateEdit(
  current: PairedFrameRateSnapshot,
  nextFrameRate: RationalFrameRate,
): PairedFrameRateEditResult | undefined {
  if (
    !Number.isFinite(nextFrameRate.num) ||
    !Number.isFinite(nextFrameRate.den) ||
    nextFrameRate.num <= 0 ||
    nextFrameRate.den <= 0
  ) {
    return undefined;
  }
  const sameTimeline =
    current.timelineFrameRate.num === nextFrameRate.num &&
    current.timelineFrameRate.den === nextFrameRate.den;
  const sameComp =
    current.compositionFrameRate.num === nextFrameRate.num &&
    current.compositionFrameRate.den === nextFrameRate.den;
  if (sameTimeline && sameComp) return undefined;

  const rateCopy: RationalFrameRate = { num: nextFrameRate.num, den: nextFrameRate.den };
  return {
    undoLabel: `Set sequence frame rate to ${formatRationalFrameRate(rateCopy)}`,
    commitCount: 1,
    previous: {
      timelineFrameRate: { ...current.timelineFrameRate },
      compositionFrameRate: { ...current.compositionFrameRate },
      authoredElapsedTimesUs: [...current.authoredElapsedTimesUs],
      ...(current.explicitExportPresetId === undefined
        ? {}
        : { explicitExportPresetId: current.explicitExportPresetId }),
    },
    next: {
      timelineFrameRate: rateCopy,
      compositionFrameRate: { ...rateCopy },
      // Elapsed microsecond timing and explicit export preset remain strictly preserved.
      authoredElapsedTimesUs: [...current.authoredElapsedTimesUs],
      ...(current.explicitExportPresetId === undefined
        ? {}
        : { explicitExportPresetId: current.explicitExportPresetId }),
    },
  };
}
