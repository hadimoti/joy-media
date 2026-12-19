import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import type { RationalFrameRate } from '@joy-media/visual-effects';
import type { AgentPresenceState } from './agent-presence.js';

export type InspectorShellMode = 'edit' | 'color';
export type InspectorColorSubSectionId = 'primary' | 'wheels' | 'curves' | 'hsl' | 'look';

export interface AgentInspectorAccordionTargets {
  readonly mode?: InspectorShellMode;
  readonly sections: readonly InspectorAccordionSectionId[];
  readonly colorSubSections: readonly InspectorColorSubSectionId[];
}

export type InspectorTargetKind =
  | 'sequence'
  | 'video'
  | 'image'
  | 'audio'
  | 'text'
  | 'caption'
  | 'transition'
  | 'shape'
  | 'adjustment'
  | 'scene3d';

export type InspectorAccordionSectionId =
  | 'stage'
  | 'contents'
  | 'output-color'
  | 'transform'
  | 'animation'
  | 'crop-fill'
  | 'effects'
  | 'audio'
  | 'speed'
  | 'mask'
  | 'enhance'
  | 'adjustment'
  | 'clip-color'
  | 'text-content'
  | 'text-typography'
  | 'text-style'
  | 'text-spans'
  | 'caption-template'
  | 'caption-typography'
  | 'caption-placement'
  | 'caption-colors'
  | 'transition';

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
  stage: false,
  contents: false,
  'output-color': false,
  transform: false,
  animation: false,
  'crop-fill': false,
  effects: false,
  audio: false,
  speed: false,
  mask: false,
  enhance: false,
  adjustment: false,
  'clip-color': false,
  'text-content': false,
  'text-typography': false,
  'text-style': false,
  'text-spans': false,
  'caption-template': false,
  'caption-typography': false,
  'caption-placement': false,
  'caption-colors': false,
  transition: false,
});

const EMPTY_AGENT_TARGETS: AgentInspectorAccordionTargets = Object.freeze({
  sections: Object.freeze([]),
  colorSubSections: Object.freeze([]),
});

/**
 * Resolves which Inspector accordions (and Color sub-accordions) should temporarily
 * open while Joy Code is actively working on them. Returns empty arrays once the
 * agent moves away or completes/cancels/fails so agent-opened accordions auto-close.
 */
export function resolveAgentInspectorAccordionTargets(
  presence: AgentPresenceState,
  isSequenceIdle: boolean,
): AgentInspectorAccordionTargets {
  if (presence.status !== 'active') return EMPTY_AGENT_TARGETS;

  const inspectorTargets = presence.targets.filter(
    (target) => target.panelId === 'inspector' || target.panelId === 'color',
  );
  if (inspectorTargets.length === 0) return EMPTY_AGENT_TARGETS;

  const sections = new Set<InspectorAccordionSectionId>();
  const colorSubSections = new Set<InspectorColorSubSectionId>();
  let mode: InspectorShellMode | undefined;
  const op = (presence.operationKind ?? '').toLowerCase();

  const addColorTarget = (hint: string) => {
    mode = 'color';
    sections.add(isSequenceIdle ? 'output-color' : 'clip-color');
    if (
      hint.includes('wheel') ||
      hint.includes('lift') ||
      hint.includes('gamma') ||
      hint.includes('gain')
    ) {
      colorSubSections.add('wheels');
    } else if (hint.includes('curve')) {
      colorSubSections.add('curves');
    } else if (hint.includes('hsl') || hint.includes('qualifier')) {
      colorSubSections.add('hsl');
    } else if (hint.includes('lut') || hint.includes('look')) {
      colorSubSections.add('look');
    } else {
      colorSubSections.add('primary');
    }
  };

  for (const target of inspectorTargets) {
    const sec = (target.sectionId ?? '').toLowerCase();
    const combined = `${sec} ${op}`;
    if (target.panelId === 'color' || sec === 'color' || op.startsWith('color.')) {
      addColorTarget(combined);
      continue;
    }
    mode ??= 'edit';
    if (sec === 'effects' || op.includes('effect') || op.includes('filter')) {
      sections.add('effects');
    } else if (sec === 'audio' || op.startsWith('audio')) {
      sections.add('audio');
    } else if (
      sec === 'speed' ||
      op.includes('speed') ||
      op.includes('remap') ||
      op.includes('ratestretch')
    ) {
      sections.add('speed');
    } else if (sec === 'mask' || op.includes('mask') || op.includes('track')) {
      sections.add('mask');
    } else if (sec === 'enhance' || op.includes('upscale') || op.includes('enhance')) {
      sections.add('enhance');
    } else if (sec === 'crop' || sec === 'crop-fill' || op.includes('crop')) {
      sections.add('crop-fill');
    } else if (sec === 'adjust' || sec === 'adjustment' || op.includes('adjustment')) {
      sections.add('adjustment');
    } else if (sec === 'stage' || op.includes('framerate') || op.includes('composition')) {
      sections.add('stage');
    } else if (sec === 'contents') {
      sections.add('contents');
    } else if (isSequenceIdle) {
      sections.add('stage');
    } else {
      sections.add('transform');
    }
  }

  return {
    ...(mode === undefined ? {} : { mode }),
    sections: [...sections],
    colorSubSections: [...colorSubSections],
  };
}

export function formatRationalFrameRate(rate: RationalFrameRate): string {
  if (!Number.isFinite(rate.num) || !Number.isFinite(rate.den) || rate.den <= 0) {
    return '30 fps';
  }
  const value = rate.num / rate.den;
  if (Number.isInteger(value)) return `${value} fps`;
  return `${value.toFixed(2)} fps`;
}

export interface InspectorTimelineCompositionSummaryInput {
  readonly name?: string;
  readonly width?: number;
  readonly height?: number;
  readonly frameRate?: RationalFrameRate;
  readonly durationUs?: number;
  readonly tracks?: readonly {
    readonly clips?: readonly {
      readonly startUs?: number;
      readonly durationUs?: number;
    }[];
  }[];
}

export function extractInspectorSequenceSummary(
  project?: JoyProjectV1,
  timelineComposition?: InspectorTimelineCompositionSummaryInput,
): InspectorSequenceSummary {
  const projectComp =
    project?.compositions !== undefined && project.rootCompositionId !== undefined
      ? project.compositions[project.rootCompositionId]
      : undefined;
  const comp = timelineComposition ?? projectComp;
  const width = comp?.width ?? projectComp?.width ?? 1920;
  const height = comp?.height ?? projectComp?.height ?? 1080;
  const frameRate: RationalFrameRate = comp?.frameRate ??
    projectComp?.frameRate ?? { num: 30, den: 1 };
  const tracks = comp?.tracks ?? [];
  let clipCount = 0;
  let maxClipEndUs = 0;
  for (const track of tracks) {
    const clips = track.clips ?? [];
    clipCount += clips.length;
    for (const clip of clips) {
      const endUs = (clip?.startUs ?? 0) + (clip?.durationUs ?? 0);
      if (endUs > maxClipEndUs) maxClipEndUs = endUs;
    }
  }
  const durationUs = Math.max(comp?.durationUs ?? 0, maxClipEndUs);
  return {
    width,
    height,
    frameRate,
    frameRateLabel: formatRationalFrameRate(frameRate),
    durationUs,
    trackCount: tracks.length,
    clipCount,
    compositionName: comp?.name || projectComp?.name || project?.title || 'Sequence',
  };
}

export function resolveInspectorContextualSelection(options: {
  readonly project?: JoyProjectV1;
  readonly timelineComposition?: InspectorTimelineCompositionSummaryInput;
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
    timelineComposition,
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
    const seq = extractInspectorSequenceSummary(project, timelineComposition);
    return {
      targetKind: 'sequence',
      targetId: project?.rootCompositionId ?? 'sequence',
      targetLabel: seq.compositionName,
      isSequenceIdle: true,
      editSections: ['stage', 'contents'],
      colorSections: ['output-color'],
    };
  }

  const rawKind = (
    hasAdjustmentLayer ? 'adjustment' : (selectedKind ?? object?.kind ?? 'video')
  ).toLowerCase();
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
  if (object !== undefined && targetKind !== 'audio') {
    editSections.push('transform', 'effects');
    if (hasMask) editSections.push('mask');
    if (hasEnhance) editSections.push('enhance');
  }
  const supportsClipAudio =
    targetKind === 'audio' || targetKind === 'video' || targetKind === 'scene3d';
  if (hasAudioClip && supportsClipAudio) editSections.push('audio');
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
