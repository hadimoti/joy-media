/**
 * Inspector — labeled property rows (transform + crop + selected-clip audio).
 *
 * DESIGN.md §3c: this panel is always mounted, with its header and tabs. With
 * nothing selected its body is one centred "Select a clip" line (no greyed
 * controls). Every property is one line on the fixed grid in InspectorPanel.css.
 */

import './InspectorPanel.css';
import { SpeedCurveEditor } from './SpeedCurveEditor.js';
import {
  SpeedTimeAccordion,
  type SpeedTimeAccordionValue,
} from './inspector/SpeedTimeAccordion.js';
import type {
  RetimeCurvePresetId,
  RetimePitchPolicy,
  SpeedCurveControlPoint,
} from './retime/speed-curve-lifecycle.js';
import { canRestoreConstant, editableSpeedPlacement } from './inspector-speed-curve.js';
import { SectionAccordion } from './components/SectionAccordion.js';
import type { InspectorTimelineCompositionSummaryInput } from './inspector-contextual-shell.js';
import { SlidingTabFrame } from './SlidingTabFrame.js';
import './designer-ui-polish.css';
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  audioClipPropertyBinding,
  canonicalBindingKey,
  type AnimatablePropertyV1,
  type CaptionClipStyleV2,
  type JoyProjectV1,
  type PropertyBindingV2,
  type SpeedCurvePlacement,
  type TextDirectionV1,
  type TransitionV1,
  type VideoClip,
  type TimeRemapV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { SceneOverridesSection } from './inspector/SceneOverridesSection.js';
import { getAgentHtmlSceneRecord } from './html-scene-text-slots.js';
import type { AudioCommand, AudioState } from '@joy-media/commands';
import { applyAudioCommand } from '@joy-media/commands';
import type {
  NumericTransformProperty,
  ResolvedVisualTransformAnimation,
  VisualObjectTransaction,
  VisualTransformAnimationEdit,
} from '@joy-media/property-system';
import {
  VISUAL_INSPECTOR,
  compileVisualTransformAnimationEdit,
  isVisualTransformAnimationProperty,
  resolveVisualTransformAnimation,
} from '@joy-media/property-system';
import { evaluateUniversalObjectTransform } from '@joy-media/evaluator';
import {
  hasKeyframeAtCurve,
  parentChain,
  removeKeyframe,
  resolveObjectTransformWithExpressions,
  sampleCurve,
  setKeyframe,
} from '@joy-media/motion-core';
import type { KeyframeInterpolationV1 } from '@joy-media/project-schema';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  InterpBezierIcon,
  InterpEasedIcon,
  InterpHoldIcon,
  GripIcon,
  InterpLinearIcon,
  PaletteIcon,
  SlidersIcon,
  TrashIcon,
  TuningIcon,
} from './icons.js';
import {
  effectRegistry,
  type EffectDescriptor,
  type RationalFrameRate,
  type TrackerFrame,
} from '@joy-media/visual-effects';
import { PanelShell, type PanelTabSpec } from './PanelShell.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import { AgentPreviewBadge } from './AgentPreviewBadge.js';
import { useAgentEntityPresence, useAgentPresenceSnapshot } from './agent-presence.js';
import { effectReorderTransaction } from './effect-reorder.js';
import { PropertyRow } from './components/PropertyRow.js';
import { EditorPanelContext } from './editor-panel-context.js';
import {
  currentVisualObjectEditProject,
  visualObjectEditBlockReason,
} from './visual-object-edit-scope.js';
import {
  NumericPropertyControl,
  SliderPropertyControl,
  useTransientPropertyControl,
} from './components/PropertyControlAdapters.js';
import { useNumberScrub } from './components/useNumberScrub.js';
import { audioKeyframeState, audioKeyframeTransaction } from './audio-keyframes.js';
import type { BrowserJob } from './control-plane-client.js';
import { MaskInspector, type MaskInspectorProps } from './MaskInspector.js';
import { createInspectorMaskMotionTracker } from './mask-motion-sampler.js';
import { readMaskSettings, type MaskSettings, type MaskTarget } from './masking.js';
import { EnhanceInspector } from './EnhanceInspector.js';
import { readUpscaleSettings, type UpscaleSettings, type UpscaleTarget } from './upscaling.js';
import {
  monitorTransformPreview,
  useMonitorTransformPreviewFor,
  type MonitorTransformPreviewStore,
} from './monitor/monitor-transform-preview.js';
import type { TransformPatches } from './monitor/monitor-transform-drag.js';
import type { LocalTransform } from './monitor/monitor-transform-maths.js';
import { buildMediaFitTransaction, mediaFitSelection } from './media-fit-transform.js';
import { ColorSwatchPicker } from './ColorPickerPopover.js';
import {
  linkedScalePair,
  opacityFromPercent,
  opacityToPercent,
  type ScaleAxis,
  type ScalePair,
} from './inspector-visual-rows.js';
import {
  DEFAULT_INSPECTOR_ACCORDION_OPEN,
  extractInspectorSequenceSummary,
  resolveAgentInspectorAccordionTargets,
  resolveInspectorContextualSelection,
  type InspectorAccordionSectionId,
  type InspectorShellMode,
} from './inspector-contextual-shell.js';
import { resolveContextualLockStrip } from './inspector-lock-strip.js';
import {
  InspectorColorReceiver,
  type InspectorColorGradeState,
  type InspectorColorReceiverProps,
} from './inspector-color-receiver.js';
import {
  buildClipAudioReceiverSummary,
  createMixerRouteIntent,
  type ClipAudioDspDescriptor,
  type MixerRouteIntent,
} from './inspector-audio-receiver.js';
import {
  collectAuthoritativeKeyframedProperties,
  resolveInspectorGraphNavigation,
  type InspectorGraphNavigationRequest,
} from './inspector-animation-receiver.js';
import { InspectorTextReceiver } from './inspector/InspectorTextReceiver.js';
import {
  InspectorCaptionReceiver,
  type CaptionStyleHandoffState,
} from './inspector/InspectorCaptionReceiver.js';
import {
  InspectorTransitionReceiver,
  type InspectorTransitionReceiverProps,
  type TransitionCutAlignment,
  type TransitionHandleBounds,
} from './inspector/InspectorTransitionReceiver.js';
import { resolveLegacyInspectorRoute } from './inspector/inspector-route-migration.js';

const TABS: readonly PanelTabSpec[] = [
  { id: 'visual', label: 'Visual', ariaLabel: 'Visual (Transform)' },
  { id: 'enhance', label: 'Enhance', ariaLabel: 'AI upscaling' },
  { id: 'mask', label: 'Mask', ariaLabel: 'Mask and background removal' },
  { id: 'adjust', label: 'Adjust', ariaLabel: 'Adjustment layer' },
  { id: 'effects', label: 'Effects' },
  { id: 'audio', label: 'Audio', ariaLabel: 'Clip audio' },
  { id: 'speed', label: 'Speed' },
];

/** The playback capabilities and current value of the selected timeline clip. */
export interface InspectorClipSpeed {
  readonly curveClip?: VideoClip | undefined;
  readonly curveAsset?: JoyProjectV1['assets'][string] | undefined;
  readonly authored?: boolean;
  readonly playheadUs?: number;
  /** A signed multiplier. Negative values represent reverse playback. */
  readonly rate: number;
  /** Reverse is exposed only when the timeline/media pipeline supports it. */
  readonly supportsReverse?: boolean | undefined;
  readonly timeRemap?: TimeRemapV2 | undefined;
  readonly durationUs?: number | undefined;
  readonly sourceInUs?: number | undefined;
}

/**
 * Asks the Inspector to show one of its tabs (Clip > Speed uses this). A new
 * serial makes a repeated request count again.
 */
export interface InspectorTabRequest {
  readonly tab: string;
  readonly serial: number;
}

/**
 * Clears a request once the Inspector has applied it. A newer request (a higher
 * serial) that arrived meanwhile stays. Without this, every remount of the
 * Inspector would show the same tab again.
 */
export function consumeInspectorTabRequest(
  current: InspectorTabRequest | null,
  appliedSerial: number,
): InspectorTabRequest | null {
  return current?.serial === appliedSerial ? null : current;
}

/** A small, controller-facing change request emitted by the Speed tab. */
export interface InspectorSpeedChange {
  readonly restoreConstant?: boolean;
  readonly placement?: SpeedCurvePlacement;
  /** When set, replace the selected clip's constant playback multiplier. */
  readonly rate?: number | undefined;
  /** When set on a static/non-media clip (e.g. Text), trim timeline duration without altering playbackRate. */
  readonly durationUs?: number | undefined;
  readonly timeRemap?: TimeRemapV2 | undefined;
}

export interface InspectorAdjustmentTarget {
  readonly clipId: string;
  readonly label: string;
  readonly kind: 'video' | 'picture';
}

export interface InspectorAdjustmentLayer {
  readonly targetClipId?: string;
  readonly targets: readonly InspectorAdjustmentTarget[];
}

export const SPEED_RATE_PRESETS = [0.25, 0.5, 1, 1.5, 2, 4] as const;
export const MIN_INSPECTOR_SPEED_RATE = 0.1;
export const MAX_INSPECTOR_SPEED_RATE = 8;

/**
 * Reject invalid manual input before it reaches the timeline controller.
 * Freeze frames remain a separate timeline operation: zero is never a speed
 * value, which avoids silently turning a typed rate into a different edit.
 */
export function validInspectorSpeedRate(
  value: number,
  supportsReverse = false,
): number | undefined {
  if (!Number.isFinite(value) || Math.abs(value) < MIN_INSPECTOR_SPEED_RATE) return undefined;
  if (Math.abs(value) > MAX_INSPECTOR_SPEED_RATE) return undefined;
  if (!supportsReverse && value < 0) return undefined;
  return value;
}

/**
 * Stand-in the rows bind to when nothing is selected (§3c). Values are the
 * schema defaults, so the disabled panel shows a truthful neutral transform
 * rather than stale numbers from a previous selection.
 */
const IDLE_OBJECT: VisualObjectV1 = {
  id: '',
  kind: 'null',
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
};

interface InspectorPanelProps {
  readonly object: VisualObjectV1 | undefined;
  readonly selectedClipId?: string;
  readonly savedAudioWaveform?: React.ReactNode;
  readonly compositionTiming?: React.ReactNode;
  readonly timelineComposition?: InspectorTimelineCompositionSummaryInput;
  readonly onMakeSampleTitleEditable?: (() => void) | undefined;
  /** Human-readable selection metadata supplied by the timeline controller. */
  readonly selectedKind?: string | undefined;
  readonly selectedName?: string | undefined;
  readonly selectedTrackName?: string | undefined;
  /** True when the selected clip's source file is missing from this profile (T-R03). */
  readonly selectedSourceMissing?: boolean | undefined;
  /** Opens the relink step for the missing source (the Assets panel's Review dialog). */
  readonly onRelinkSelectedSource?: (() => void) | undefined;
  readonly selectedSourceDurationUs?: number | undefined;
  readonly selectedTimelineDurationUs?: number | undefined;
  /** Present only for a selected clip whose controller can change speed. */
  readonly clipSpeed?: InspectorClipSpeed | undefined;
  /** Optional so Inspector remains usable in non-timeline surfaces. */
  readonly onSpeedChange?: ((change: InspectorSpeedChange, label: string) => void) | undefined;
  readonly allObjects: Readonly<Record<string, VisualObjectV1>>;
  readonly playheadUs: number;
  /** Shared durable map for audio keyframes; omitted in read-only embeddings. */
  readonly project?: JoyProjectV1;
  readonly maskTarget?: MaskTarget;
  readonly maskProjectId?: string;
  readonly maskProjectTitle?: string;
  readonly onMaskSettingsChange?: (next: MaskSettings) => void;
  readonly onApplyMaskResult?: (
    job: BrowserJob,
    current: () => MaskSettings | undefined,
  ) => Promise<string | undefined>;
  readonly onClearMask?: () => void;
  readonly maskTrackFrames?: readonly TrackerFrame[];
  readonly onMaskTrackMotion?: MaskInspectorProps['onTrackMotion'];
  readonly upscaleTarget?: UpscaleTarget;
  readonly upscaleProjectId?: string;
  readonly upscaleProjectTitle?: string;
  readonly onUpscaleSettingsChange?: (next: UpscaleSettings) => void;
  readonly onApplyUpscaleResult?: (job: BrowserJob, settings: UpscaleSettings) => Promise<string>;
  readonly audioState?: AudioState;
  readonly onAudioChange?: (next: AudioState, label: string) => void;
  readonly onSetStatic: (
    objectId: string,
    key: Exclude<NumericTransformProperty, 'positionZ'>,
    value: number,
  ) => void;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
  /** Present when the selected controller is a targeted Adjust layer. */
  readonly adjustmentLayer?: InspectorAdjustmentLayer;
  readonly onAdjustmentTargetChange?: (targetClipId: string) => void;
  /** Creates a separate timeline Adjust layer above the selected media. */
  readonly onCreateAdjustmentLayer?: () => void;
  /** Opens a durable animated transform in the shared Motion graph view. */
  readonly onOpenAnimationGraph?:
    ((objectId: string, channel: AnimatablePropertyV1) => void) | undefined;
  /** When set, the Inspector switches to the requested tab (if it is visible). */
  readonly tabRequest?: InspectorTabRequest | null | undefined;
  /** Called once with the serial of a request the Inspector has applied; the owner clears it. */
  readonly onTabRequestApplied?: ((serial: number) => void) | undefined;
  /** Enables the receiving contextual Edit/Color shell (4B-01) instead of legacy 7 subtabs. */
  readonly useContextualShell?: boolean;
  /** Controlled Edit/Color mode for the contextual shell. */
  readonly contextualMode?: InspectorShellMode;
  readonly onContextualModeChange?: (mode: InspectorShellMode) => void;
  /** Optional Output Color grading surface rendered in Color mode when idle or audio-only. */
  readonly outputColorControls?: ReactNode;
  /** Optional Clip Color grading surface rendered in Color mode for a selected visual clip. */
  readonly clipColorControls?: ReactNode;
  /** Owning track id when the selected clip's track is locked (4B-11). */
  readonly lockedTrackId?: string;
  /** Unlocks the owning track once and updates all dependent controls (4B-11). */
  readonly onUnlockTrack?: (trackId: string) => void;
  /** Shared Monitor crop mode state and toggle (4B-04). */
  readonly monitorCropActive?: boolean;
  readonly onToggleMonitorCrop?: () => void;
  /** Qualified Timeline/Enhance route for creating an Adjustment layer (4B-04). */
  readonly onNavigateCreateAdjustment?: () => void;
  /** Truthful clip audio DSP descriptors (4B-09). */
  readonly clipAudioDsp?: readonly ClipAudioDspDescriptor[];
  /** Routes track/master mixer requests without mutating clip state (4B-09). */
  readonly onOpenMixerRoute?: (intent: MixerRouteIntent) => void;
  /** Controlled color grade & utility callbacks for 4B-07. */
  readonly colorGrade?: InspectorColorGradeState;
  readonly onColorGradeChange?: InspectorColorReceiverProps['onChange'];
  readonly colorCompareActive?: boolean;
  readonly colorScopesActive?: boolean;
  readonly onToggleColorCompare?: () => void;
  readonly onToggleColorScopes?: () => void;
  /** Project-scoped font import callback for contextual Text receiver (4D-02). */
  readonly onImportProjectFont?: ((file: File, objectId: string) => Promise<void>) | undefined;
  /** Contextual Caption styling handoff (4D-05, 4D-06). */
  readonly captionStyleHandoff?: CaptionStyleHandoffState | undefined;
  readonly onCaptionStyleChange?: ((next: CaptionClipStyleV2, label: string) => void) | undefined;
  readonly onCaptionDirectionChange?: ((direction: TextDirectionV1) => void) | undefined;
  /** Contextual Transition cut receiver (4D-07). */
  readonly selectedTransition?: TransitionV1 | undefined;
  readonly transitionAlignment?: TransitionCutAlignment | undefined;
  readonly transitionHandleBounds?: TransitionHandleBounds | undefined;
  readonly onUpdateTransition?: InspectorTransitionReceiverProps['onUpdateTransition'] | undefined;
  /** Binding-aware Graph Editor navigation for V2/effect-instance bindings (4B-08). */
  readonly onOpenBindingGraph?: ((request: InspectorGraphNavigationRequest) => void) | undefined;
}

const NUMERIC_PROPERTIES = VISUAL_INSPECTOR.filter((property) => property.kind === 'number');
function animationPropertyLabel(property: AnimatablePropertyV1): string {
  return VISUAL_INSPECTOR.find((candidate) => candidate.key === property)?.label ?? property;
}

const DEFAULTS: Record<string, number> = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
  opacity: 1,
};

/** The transform values the Monitor can preview live (the box and the picture). */
const LIVE_PREVIEW_KEYS: ReadonlySet<string> = new Set([
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotationDeg',
]);

/** A typed value the Monitor can draw: finite, and a scale above zero (no flip in v1.1.1). */
function drawableLiveValue(key: string, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  return key === 'scaleX' || key === 'scaleY' ? value > 0 : true;
}

/**
 * Removes the values a row put into the live store, but only while they are
 * still the store's current values (a Monitor drag that took over is left alone).
 */
function clearRowPreview(
  published: { current: TransformPatches | undefined },
  store: MonitorTransformPreviewStore,
): void {
  const patches = published.current;
  published.current = undefined;
  if (patches !== undefined && store.get() === patches) store.set(undefined);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function formatDuration(durationUs: number | undefined): string {
  if (durationUs === undefined || !Number.isFinite(durationUs) || durationUs < 0) return '—';
  const seconds = durationUs / 1_000_000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${(seconds % 60).toFixed(2).padStart(5, '0')}`;
}

/**
 * The Visual tab's linked-scale state for one selection (T-D08). Present only
 * while the link is on and both axes are plain values.
 */
interface LinkedScaleBinding {
  /** The pair a value on this axis produces, or undefined when it cannot be stored. */
  readonly pairFor: (axis: ScaleAxis, next: number) => ScalePair | undefined;
  /** Writes both axes in one transaction, so one undo step restores both. */
  readonly commitPair: (pair: ScalePair) => void;
}

function LinkChainIcon() {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 16 16" fill="none">
      <path
        d="M6.75 9.25 9.25 6.75M7.25 4.75l1-1a2.5 2.5 0 0 1 3.54 3.54l-1 1M8.75 11.25l-1 1a2.5 2.5 0 0 1-3.54-3.54l1-1"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

interface TransformPropertyRowProps {
  readonly property: {
    readonly key: Exclude<AnimatablePropertyV1, 'positionZ'>;
    readonly label: string;
    readonly min?: number | undefined;
    readonly max?: number | undefined;
  };
  /** Present on a scale row while the X/Y link is on (T-D08). */
  readonly linkedScale?: LinkedScaleBinding | undefined;
  readonly target: VisualObjectV1;
  readonly curve: ReturnType<typeof setKeyframe> | undefined;
  readonly useResolvedValue?: boolean;
  readonly writeBlocked?: boolean;
  readonly resolvedValue: number;
  /** The object's own (local) values at the playhead, without any live preview. */
  readonly previewBase: LocalTransform;
  readonly timeUs: number;
  readonly idle: boolean;
  readonly hasExpression: boolean;
  /** True while a Monitor drag shows live values for this object (T-M05b). */
  readonly monitorLive?: boolean;
  readonly diagnostic?: string | undefined;
  readonly onSetStatic: InspectorPanelProps['onSetStatic'];
  readonly onSetKeyframe: (
    property: AnimatablePropertyV1,
    keyframe: Parameters<typeof setKeyframe>[1],
  ) => void;
  readonly onKeyframePayload: (value: number) => Parameters<typeof setKeyframe>[1];
  readonly onToggleKeyframe: (property: AnimatablePropertyV1, value: number) => void;
  readonly expressionButton: ReactNode;
  readonly onOpenAnimationGraph?:
    ((objectId: string, channel: AnimatablePropertyV1) => void) | undefined;
  readonly children?: ReactNode;
}

/**
 * The first consumer of the universal property shell. Preview stays in this
 * row until the gesture completes, then exactly one legacy-compatible visual
 * object transaction is dispatched. WP34-17 supplies monitor/render preview.
 */
function TransformPropertyRow({
  property,
  linkedScale,
  target,
  curve,
  useResolvedValue = false,
  writeBlocked = false,
  resolvedValue,
  previewBase,
  timeUs,
  idle,
  hasExpression,
  monitorLive = false,
  diagnostic,
  onSetStatic,
  onSetKeyframe,
  onKeyframePayload,
  onToggleKeyframe,
  expressionButton,
  onOpenAnimationGraph,
  children,
}: TransformPropertyRowProps) {
  const agentPresence = useAgentEntityPresence('property', `${target.id}:${property.key}`);
  const animated = curve !== undefined;
  const keyed = animated && hasKeyframeAtCurve(curve, timeUs);
  // A Monitor drag on a keyframed value shows the value it will key on
  // release (T-M05b), so the number follows the drag like a static one does.
  const sourceValue =
    hasExpression || useResolvedValue
      ? resolvedValue
      : animated && !monitorLive
        ? sampleCurve(curve, timeUs)
        : resolvedValue;
  const [previewValue, setPreviewValue] = useState(sourceValue);

  useEffect(() => {
    setPreviewValue(sourceValue);
  }, [sourceValue, writeBlocked]);

  // One axis written on its own: a keyframe when the channel is animated, else the static value.
  const writeValue = (next: number) => {
    if (animated) onSetKeyframe(property.key, onKeyframePayload(next));
    else onSetStatic(target.id, property.key, next);
  };
  // A typed or slid scale value moves both axes while the link is on (T-D08).
  // Reset always writes its own axis only.
  const scaleAxis: ScaleAxis | undefined =
    property.key === 'scaleX' || property.key === 'scaleY' ? property.key : undefined;
  const commitValue = (next: number) => {
    const pair =
      scaleAxis !== undefined && linkedScale !== undefined
        ? linkedScale.pairFor(scaleAxis, next)
        : undefined;
    if (pair !== undefined && linkedScale !== undefined) linkedScale.commitPair(pair);
    else writeValue(next);
  };
  // Typing a transform value previews it in the Monitor too (T-M05a review):
  // the value goes into the same live store a Monitor drag uses, so the picture
  // and the box follow while typing. Commit (Enter or blur), Escape, or the row
  // going away clears it. A keyframed value is written as a keyframe on commit
  // and is not previewed while typed (a Monitor drag on it keys on release, T-M05b).
  const store = monitorTransformPreview;
  const publishedRef = useRef<TransformPatches | undefined>(undefined);
  const livePreview =
    !idle && !hasExpression && !writeBlocked && !animated && LIVE_PREVIEW_KEYS.has(property.key);
  const publishPreview = (next: number) => {
    if (!livePreview || !drawableLiveValue(property.key, next)) {
      clearRowPreview(publishedRef, store);
      return;
    }
    // A linked scale previews the partner axis too, so the picture and box follow both.
    const pair =
      scaleAxis !== undefined && linkedScale !== undefined
        ? linkedScale.pairFor(scaleAxis, next)
        : undefined;
    const local: LocalTransform =
      pair !== undefined
        ? { ...previewBase, scaleX: pair.scaleX, scaleY: pair.scaleY }
        : { ...previewBase, [property.key]: next };
    const patches: TransformPatches = new Map([[target.id, local]]);
    publishedRef.current = patches;
    store.set(patches);
  };
  useEffect(() => () => clearRowPreview(publishedRef, store), [store, target.id, property.key]);
  const interaction = useTransientPropertyControl(
    {
      read: () => previewValue,
      preview: (next) => {
        setPreviewValue(next);
        publishPreview(next);
      },
      restore: (previous) => {
        setPreviewValue(previous);
        clearRowPreview(publishedRef, store);
      },
      commit: ({ next }) => commitValue(next),
    },
    `Set ${property.label}`,
    target.id,
  );
  const adapter = {
    ...interaction,
    // The document now holds the value (or nothing changed): drop the preview.
    commit: () => {
      interaction.commit();
      clearRowPreview(publishedRef, store);
    },
    cancel: () => {
      interaction.cancel();
      clearRowPreview(publishedRef, store);
    },
  };
  const disabled = idle || hasExpression || writeBlocked;
  const modified = Math.abs(previewValue - (DEFAULTS[property.key] ?? 0)) > 0.0005;
  // Opacity is stored 0 to 1 but typed and slid as a percentage (T-D08). The
  // adapter converts on the way in; the interaction still records stored values.
  const isOpacity = property.key === 'opacity';
  const percentAdapter = {
    ...adapter,
    preview: (percent: number) => {
      const stored = opacityFromPercent(percent);
      if (stored !== undefined) adapter.preview(stored);
    },
  };
  const shown = isOpacity ? opacityToPercent(previewValue) : round(previewValue);

  return (
    <div className={`inspector-transform-property${modified ? ' modified' : ''}`}>
      <PropertyRow
        layout="grid"
        label={property.label}
        controlId={`insp-${property.key}`}
        disabled={disabled}
        error={diagnostic}
        onReset={() => writeValue(DEFAULTS[property.key] ?? 0)}
        onToggleAnimation={() => onToggleKeyframe(property.key, previewValue)}
        animationState={keyed ? 'keyed' : animated ? 'between' : 'none'}
        {...(animated && onOpenAnimationGraph !== undefined
          ? { onOpenGraph: () => onOpenAnimationGraph(target.id, property.key) }
          : {})}
        trailing={expressionButton}
        agentActive={agentPresence.active}
      >
        <div className="inspector-prop-row">
          <div className={`inspector-grid-value${isOpacity ? ' has-unit' : ''}`}>
            <NumericPropertyControl
              id={`insp-${property.key}`}
              value={shown}
              adapter={isOpacity ? percentAdapter : adapter}
              ariaLabel={property.label}
              min={isOpacity ? 0 : property.min}
              max={isOpacity ? 100 : property.max}
              step={isOpacity ? 1 : 'any'}
              scrubStep={1}
              disabled={disabled}
              scrub
            />
            {isOpacity && <span className="inspector-unit">%</span>}
          </div>
          {isOpacity && (
            <SliderPropertyControl
              value={shown}
              adapter={percentAdapter}
              ariaLabel={`${property.label} slider`}
              min={0}
              max={100}
              step={1}
              disabled={disabled}
            />
          )}
        </div>
      </PropertyRow>
      {children}
    </div>
  );
}

function CropPropertyControl({
  objectId,
  edge,
  value,
  crop,
  onDispatch,
}: {
  readonly objectId: string;
  readonly edge: 'left' | 'top' | 'right' | 'bottom';
  readonly value: number;
  readonly crop: VisualObjectV1['transform']['crop'];
  readonly onDispatch: InspectorPanelProps['onDispatch'];
}) {
  const [previewValue, setPreviewValue] = useState(value);
  useEffect(() => setPreviewValue(value), [value]);
  const adapter = useTransientPropertyControl(
    {
      read: () => previewValue,
      preview: (next) => setPreviewValue(Math.round(Math.min(0.49, Math.max(0, next)) * 100) / 100),
      restore: setPreviewValue,
      commit: ({ next }) =>
        onDispatch({
          label: `Crop ${edge}`,
          commands: [
            {
              type: 'object.setCrop',
              payload: {
                objectId,
                crop: {
                  ...crop,
                  [edge]: Math.round(Math.min(0.49, Math.max(0, next)) * 100) / 100,
                },
              },
            },
          ],
        }),
    },
    `Crop ${edge}`,
  );
  const scrub = useNumberScrub({
    value: previewValue,
    adapter,
    min: 0,
    max: 0.49,
    step: 0.01,
    normalize: (next) => Math.round(Math.min(0.49, Math.max(0, next)) * 100) / 100,
  });

  return (
    <input
      id={`crop-${edge}`}
      type="number"
      min={0}
      max={0.49}
      step={0.01}
      value={round(previewValue)}
      style={{ cursor: scrub.cursorStyle }}
      onChange={(event) => {
        const next = event.currentTarget.valueAsNumber;
        if (!Number.isFinite(next)) return;
        adapter.begin();
        adapter.preview(next);
      }}
      onBlur={() => adapter.commit()}
      onPointerDown={scrub.onPointerDown}
      onPointerMove={scrub.onPointerMove}
      onPointerUp={scrub.onPointerUp}
      onPointerCancel={scrub.onPointerCancel}
      onLostPointerCapture={scrub.onLostPointerCapture}
      onClickCapture={scrub.onClickCapture}
      onKeyDown={(event) => {
        if (scrub.onKeyDown(event)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          adapter.cancel();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          adapter.commit();
        }
      }}
    />
  );
}

export function InspectorPanel({
  object,
  savedAudioWaveform,
  selectedClipId,
  compositionTiming,
  onMakeSampleTitleEditable,
  selectedKind,
  selectedName,
  selectedTrackName,
  selectedSourceMissing,
  onRelinkSelectedSource,
  selectedSourceDurationUs,
  selectedTimelineDurationUs,
  clipSpeed,
  onSpeedChange,
  allObjects,
  playheadUs,
  project,
  maskTarget,
  maskProjectId,
  maskProjectTitle,
  onMaskSettingsChange,
  onApplyMaskResult,
  onClearMask,
  maskTrackFrames,
  onMaskTrackMotion,
  upscaleTarget,
  upscaleProjectId,
  upscaleProjectTitle,
  onUpscaleSettingsChange,
  onApplyUpscaleResult,
  audioState,
  onAudioChange,
  onSetStatic: dispatchStatic,
  onDispatch: dispatchProject,
  adjustmentLayer,
  onAdjustmentTargetChange,
  onCreateAdjustmentLayer,
  onOpenAnimationGraph,
  tabRequest,
  onTabRequestApplied,
  useContextualShell,
  contextualMode,
  onContextualModeChange,
  outputColorControls,
  clipColorControls,
  lockedTrackId,
  onUnlockTrack,
  monitorCropActive = false,
  onToggleMonitorCrop,
  onNavigateCreateAdjustment,
  clipAudioDsp,
  onOpenMixerRoute,
  colorGrade,
  onColorGradeChange,
  colorCompareActive = false,
  colorScopesActive = false,
  onToggleColorCompare,
  onToggleColorScopes,
  onImportProjectFont,
  captionStyleHandoff,
  onCaptionStyleChange,
  onCaptionDirectionChange,
  selectedTransition,
  transitionAlignment,
  transitionHandleBounds,
  onUpdateTransition,
  onOpenBindingGraph,
  timelineComposition,
}: InspectorPanelProps) {
  const editorContext = useContext(EditorPanelContext);
  const [, refreshOwnerLocks] = useState(0);
  const [editingExpression, setEditingExpression] = useState<AnimatablePropertyV1 | undefined>(
    undefined,
  );
  const [draftSource, setDraftSource] = useState('');
  const [commitError, setCommitError] = useState<string | undefined>(undefined);
  const [transformEditError, setTransformEditError] = useState<
    | {
        readonly objectId: string;
        readonly property: AnimatablePropertyV1;
        readonly message: string;
      }
    | undefined
  >(undefined);
  const [interpolation, setInterpolation] = useState<KeyframeInterpolationV1>('linear');
  const [transformOpen, setTransformOpen] = useState(true);
  // The Scale X/Y link is a per-session preference, not a document value (T-D08).
  const [scaleLinkOn, setScaleLinkOn] = useState(false);
  const [effectsOpen, setEffectsOpen] = useState(true);
  const [audioOpen, setAudioOpen] = useState(true);
  const [speedOpen, setSpeedOpen] = useState(true);
  const [tab, setTab] = useState(adjustmentLayer === undefined ? 'visual' : 'adjust');
  const [internalShellMode, setInternalShellMode] = useState<InspectorShellMode>('edit');
  const [contextualOpen, setContextualOpen] = useState<
    Readonly<Record<InspectorAccordionSectionId, boolean>>
  >(() => ({ ...DEFAULT_INSPECTOR_ACCORDION_OPEN }));
  const shellMode = contextualMode ?? internalShellMode;
  const setShellMode = (next: InspectorShellMode) => {
    setInternalShellMode(next);
    onContextualModeChange?.(next);
  };
  const setContextualSectionOpen = (section: InspectorAccordionSectionId, open: boolean) => {
    setContextualOpen((prev) => (prev[section] === open ? prev : { ...prev, [section]: open }));
  };

  // §3c — no early returns. `target` is the real selection or a neutral
  // stand-in; `idle` drives the disabled state, not the presence of markup.
  const target = object ?? IDLE_OBJECT;
  const idle = object === undefined;
  const ownerLockReason = idle
    ? undefined
    : visualObjectEditBlockReason(editorContext, project, target.id);
  const lockStrip = useMemo(
    () =>
      resolveContextualLockStrip({
        ...(ownerLockReason === undefined ? {} : { ownerLockReason }),
        ...(selectedTrackName === undefined ? {} : { selectedTrackName }),
        ...(lockedTrackId === undefined ? {} : { lockedTrackId }),
        ...(project === undefined ? {} : { project }),
      }),
    [lockedTrackId, ownerLockReason, project, selectedTrackName],
  );
  const canEdit = (objectId = target.id): boolean => {
    try {
      currentVisualObjectEditProject(editorContext, project, objectId);
      return true;
    } catch {
      // A lock may have changed without this docked panel rerendering.
      refreshOwnerLocks((revision) => revision + 1);
      return false;
    }
  };
  const onDispatch = (transaction: VisualObjectTransaction): boolean => {
    if (!canEdit()) return false;
    dispatchProject(transaction);
    return true;
  };
  const onSetStatic: InspectorPanelProps['onSetStatic'] = (objectId, key, value) => {
    if (canEdit(objectId)) dispatchStatic(objectId, key, value);
  };
  // A timeline controller may supply speed, caption style, or a transition cut before it has
  // a visual-object counterpart. Transform remains disabled through `idle`.
  const hasSelectedClipAudio =
    selectedClipId !== undefined && audioState?.clips[selectedClipId] !== undefined;
  const inspectorInactive =
    idle &&
    !hasSelectedClipAudio &&
    clipSpeed === undefined &&
    captionStyleHandoff === undefined &&
    selectedTransition === undefined;
  const isAdjustmentLayer = adjustmentLayer !== undefined;

  const timeUs = Math.max(0, Math.round(playheadUs));
  const mediaFit = useMemo(
    () => mediaFitSelection(project, idle ? undefined : target, selectedClipId),
    [project, idle, target, selectedClipId],
  );
  const maskFrameRate = useMemo<RationalFrameRate>(
    () => project?.compositions[project.rootCompositionId]?.frameRate ?? { num: 30, den: 1 },
    [project],
  );
  const resolvedMaskTrackMotion = useMemo(() => {
    if (onMaskTrackMotion !== undefined) return onMaskTrackMotion;
    if (maskTrackFrames !== undefined) return undefined;
    if (maskTarget === undefined || project === undefined) return undefined;
    return createInspectorMaskMotionTracker({
      project,
      target: maskTarget,
      ...(idle ? {} : { object: target }),
      frameRate: maskFrameRate,
      playheadUs: timeUs,
      ...(editorContext?.clipFrameCache === undefined
        ? {}
        : { clipFrameCache: editorContext.clipFrameCache }),
      ...(editorContext?.previewVideoFrame === undefined
        ? {}
        : { previewVideoFrame: editorContext.previewVideoFrame }),
      ...(editorContext?.loadProjectAssetBlob === undefined
        ? {}
        : { loadProjectAssetBlob: editorContext.loadProjectAssetBlob }),
    });
  }, [
    onMaskTrackMotion,
    maskTrackFrames,
    maskTarget,
    project,
    idle,
    target,
    maskFrameRate,
    timeUs,
    editorContext?.clipFrameCache,
    editorContext?.previewVideoFrame,
    editorContext?.loadProjectAssetBlob,
  ]);
  // Never a raw id (T-D16, row 7): the kind stands in when no clip name is known.
  const title =
    selectedName ?? (selectedKind !== undefined && selectedKind !== '' ? selectedKind : 'Clip');
  const transformAnimations = new Map<AnimatablePropertyV1, ResolvedVisualTransformAnimation>();
  const transformReadOnly = new Map<AnimatablePropertyV1, string>();
  if (project !== undefined && !idle) {
    for (const { key } of NUMERIC_PROPERTIES) {
      if (!isVisualTransformAnimationProperty(key)) continue;
      try {
        transformAnimations.set(key, resolveVisualTransformAnimation(project, target.id, key));
      } catch (error) {
        transformReadOnly.set(key, error instanceof Error ? error.message : String(error));
      }
    }
  }
  const curveFor = (property: AnimatablePropertyV1) => {
    const animation = transformAnimations.get(property);
    return animation === undefined ? target.animations?.[property] : animation.curve;
  };
  const animatedProperties = Array.from(
    new Set([...Object.keys(target.animations ?? {}), ...transformAnimations.keys()]),
  ).flatMap((property) => {
    const propertyId = property as AnimatablePropertyV1;
    const curve = curveFor(propertyId);
    if (curve === undefined || curve.keyframes.length === 0) return [];
    return [
      {
        property: propertyId,
        label: animationPropertyLabel(propertyId),
        keyframeCount: curve.keyframes.length,
      },
    ];
  });

  const clipAudio =
    selectedClipId !== undefined && audioState !== undefined
      ? (audioState.clips[selectedClipId] ?? {
          gain: 1,
          pan: 0,
          mute: false,
          solo: false,
        })
      : undefined;

  const visibleTabs = TABS.filter((candidate) => {
    if (isAdjustmentLayer) return candidate.id === 'adjust' || candidate.id === 'effects';
    if (candidate.id === 'adjust') return false;
    return (
      (candidate.id !== 'mask' ||
        (maskTarget !== undefined &&
          project !== undefined &&
          maskProjectId !== undefined &&
          maskProjectTitle !== undefined &&
          onMaskSettingsChange !== undefined &&
          onApplyMaskResult !== undefined &&
          onClearMask !== undefined)) &&
      (candidate.id !== 'enhance' ||
        (upscaleTarget !== undefined &&
          project !== undefined &&
          upscaleProjectId !== undefined &&
          upscaleProjectTitle !== undefined &&
          onUpscaleSettingsChange !== undefined &&
          onApplyUpscaleResult !== undefined)) &&
      (candidate.id !== 'audio' || clipAudio !== undefined) &&
      (candidate.id !== 'speed' || clipSpeed !== undefined)
    );
  });

  useEffect(() => {
    // Older sessions used the Transform tab id. Keep that selection usable
    // while exposing the clearer Visual label in the current IA, and never
    // strand the user on a capability tab after selection changes.
    if (tab === 'transform' || !visibleTabs.some((candidate) => candidate.id === tab))
      setTab('visual');
  }, [tab, visibleTabs]);

  useEffect(() => {
    setTab(isAdjustmentLayer ? 'adjust' : 'visual');
  }, [isAdjustmentLayer, target.id]);

  const tabRequestContextRef = useRef({
    inspectorInactive,
    useContextualShell,
    project,
    compositionTiming,
    setShellMode,
  });
  tabRequestContextRef.current = {
    inspectorInactive,
    useContextualShell,
    project,
    compositionTiming,
    setShellMode,
  };

  useEffect(() => {
    // A tab the selection does not offer is ignored by the visibility effect above.
    // The owner clears the request on the callback, so a remount does not replay it.
    if (tabRequest === undefined || tabRequest === null) return;
    const ctx = tabRequestContextRef.current;
    setTab(tabRequest.tab);
    const resolvedRoute = resolveLegacyInspectorRoute(tabRequest.tab, {
      isSequenceIdle:
        ctx.inspectorInactive &&
        (ctx.useContextualShell ??
          (ctx.project !== undefined || ctx.compositionTiming !== undefined)),
    });
    ctx.setShellMode(resolvedRoute.mode);
    setContextualSectionOpen(resolvedRoute.section, true);
    if (resolvedRoute.section === 'mask' && typeof document !== 'undefined') {
      requestAnimationFrame(() => {
        const maskSection = document.getElementById('inspector-mask');
        if (typeof maskSection?.scrollIntoView === 'function') {
          maskSection.scrollIntoView({ block: 'nearest' });
        }
      });
    }
    onTabRequestApplied?.(tabRequest.serial);
  }, [tabRequest, onTabRequestApplied]);

  const dispatchAudio = (command: AudioCommand, label: string) => {
    if (audioState === undefined || onAudioChange === undefined) return;
    try {
      const { state } = applyAudioCommand(audioState, command);
      onAudioChange(state, label);
    } catch (error) {
      console.warn('audio command rejected', error);
    }
  };

  const { transform: legacyTransform, diagnostics } = idle
    ? {
        transform: target.transform,
        diagnostics: [] as ReturnType<typeof resolveObjectTransformWithExpressions>['diagnostics'],
      }
    : resolveObjectTransformWithExpressions(target.id, allObjects, timeUs);
  const canonicalTransform =
    project === undefined || idle
      ? undefined
      : evaluateUniversalObjectTransform(target, allObjects, timeUs, project.propertyAnimations)
          .transform;
  // Match the renderer even when a channel is read-only because of its authority.
  // Opacity and no-project embeddings retain their existing legacy behavior.
  const documentTransform =
    canonicalTransform === undefined
      ? legacyTransform
      : {
          ...legacyTransform,
          x: canonicalTransform.x,
          y: canonicalTransform.y,
          scaleX: canonicalTransform.scaleX,
          scaleY: canonicalTransform.scaleY,
          rotationDeg: canonicalTransform.rotationDeg,
        };
  // While a Monitor drag (or typing in a transform field) moves this object,
  // its numbers follow live (T-M05a).
  const monitorDragValues = useMonitorTransformPreviewFor(idle ? undefined : target.id);
  const resolved =
    monitorDragValues === undefined
      ? documentTransform
      : { ...documentTransform, ...monitorDragValues };

  // Linked scale needs both axes to be plain values. A keyframed or expression-driven
  // axis has its own source, so the link is offered only when neither has one.
  const scaleLinkAvailable =
    !idle &&
    ownerLockReason === undefined &&
    curveFor('scaleX') === undefined &&
    curveFor('scaleY') === undefined &&
    !transformReadOnly.has('scaleX') &&
    !transformReadOnly.has('scaleY') &&
    target.expressions?.scaleX === undefined &&
    target.expressions?.scaleY === undefined;
  const scaleLinked = scaleLinkOn && scaleLinkAvailable;
  const linkedScale: LinkedScaleBinding | undefined = scaleLinked
    ? {
        pairFor: (axis, next) =>
          linkedScalePair(
            { scaleX: documentTransform.scaleX, scaleY: documentTransform.scaleY },
            axis,
            next,
          ),
        commitPair: (pair) =>
          onDispatch({
            label: 'Set scale',
            commands: [
              {
                type: 'object.setTransformProperty',
                payload: { objectId: target.id, key: 'scaleX', value: pair.scaleX },
              },
              {
                type: 'object.setTransformProperty',
                payload: { objectId: target.id, key: 'scaleY', value: pair.scaleY },
              },
            ],
          }),
      }
    : undefined;

  const dispatchCanonicalEdit = (
    property: AnimatablePropertyV1,
    edit: VisualTransformAnimationEdit,
    label: string,
  ): boolean => {
    if (project === undefined || !isVisualTransformAnimationProperty(property)) return false;
    try {
      const latestProject = currentVisualObjectEditProject(editorContext, project, target.id)!;
      const compiled = compileVisualTransformAnimationEdit(
        latestProject,
        target.id,
        property,
        edit,
      );
      if (!onDispatch({ label, commands: compiled.commands })) return true;
      setTransformEditError(undefined);
    } catch (error) {
      setTransformEditError({
        objectId: target.id,
        property,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  };

  const replaceChannel = (
    property: AnimatablePropertyV1,
    curve: ReturnType<typeof setKeyframe> | undefined,
  ) => {
    onDispatch({
      label: curve === undefined ? `Clear ${property} keyframes` : `Keyframe ${property}`,
      commands: [
        {
          type: 'object.replaceAnimation',
          payload:
            curve === undefined
              ? { objectId: target.id, property }
              : { objectId: target.id, property, curve },
        },
      ],
    });
  };

  const setChannelKeyframe = (
    property: AnimatablePropertyV1,
    keyframe: Parameters<typeof setKeyframe>[1],
  ) => {
    if (dispatchCanonicalEdit(property, { kind: 'set', ...keyframe }, 'Keyframe ' + property))
      return;
    replaceChannel(property, setKeyframe(curveFor(property), keyframe));
  };

  const removeAnimation = (property: AnimatablePropertyV1, label: string) => {
    if (dispatchCanonicalEdit(property, { kind: 'clear' }, 'Remove ' + label + ' animation'))
      return;
    onDispatch({
      label: `Remove ${label} animation`,
      commands: [
        {
          type: 'object.replaceAnimation',
          payload: { objectId: target.id, property },
        },
      ],
    });
  };

  const keyframePayload = (value: number) => {
    if (interpolation === 'bezier')
      return {
        timeUs,
        value,
        interpolation,
        bezier: { x1: 0.42, y1: 0, x2: 0.58, y2: 1 },
      } as const;
    return { timeUs, value, interpolation } as const;
  };

  const toggleKeyframe = (property: AnimatablePropertyV1, value: number) => {
    const curve = curveFor(property);
    if (curve !== undefined && hasKeyframeAtCurve(curve, timeUs)) {
      if (
        dispatchCanonicalEdit(
          property,
          { kind: 'remove', timeUs },
          'Remove ' + property + ' keyframe',
        )
      )
        return;
      replaceChannel(property, removeKeyframe(curve, timeUs));
      return;
    }
    setChannelKeyframe(property, keyframePayload(value));
  };

  const commitExpression = (property: AnimatablePropertyV1, source: string) => {
    const trimmed = source.trim();
    try {
      const applied = onDispatch({
        label: trimmed === '' ? `Clear ${property} expression` : `Set ${property} expression`,
        commands: [
          {
            type: 'object.setExpression',
            payload:
              trimmed === ''
                ? { objectId: target.id, property }
                : { objectId: target.id, property, source: trimmed },
          },
        ],
      });
      if (!applied) return;
      setEditingExpression(undefined);
      setCommitError(undefined);
    } catch (error) {
      setCommitError(error instanceof Error ? error.message : String(error));
    }
  };

  const applyMediaFit = (mode: 'fit' | 'fill') => {
    if (idle || mediaFit === undefined) return;
    if (mediaFit.requiresOriginalDimensions) {
      if (selectedClipId !== undefined && canEdit())
        editorContext?.applyOriginalImageFit?.(selectedClipId, target.id, mode);
      return;
    }
    const transaction = buildMediaFitTransaction(target.id, mediaFit, mode);
    if (transaction !== undefined) onDispatch(transaction);
  };

  // One Visual-tab transform row (T-D08). The Visual tab places these in pairs.
  const renderTransformRow = (key: Exclude<AnimatablePropertyV1, 'positionZ'>) => {
    const property = NUMERIC_PROPERTIES.find((candidate) => candidate.key === key);
    if (property === undefined) return null;
    const expressionSource = target.expressions?.[key];
    const hasExpression = expressionSource !== undefined;
    const channelDiagnostic = diagnostics.find((d) => d.property === key);
    const editDiagnostic =
      transformEditError?.objectId === target.id && transformEditError.property === key
        ? transformEditError.message
        : undefined;
    return (
      <TransformPropertyRow
        key={key}
        property={{ key, label: property.label, min: property.min, max: property.max }}
        linkedScale={key === 'scaleX' || key === 'scaleY' ? linkedScale : undefined}
        target={target}
        curve={curveFor(key)}
        useResolvedValue={project !== undefined && isVisualTransformAnimationProperty(key)}
        writeBlocked={ownerLockReason !== undefined || transformReadOnly.has(key)}
        resolvedValue={resolved[key]}
        previewBase={{
          x: documentTransform.x,
          y: documentTransform.y,
          scaleX: documentTransform.scaleX,
          scaleY: documentTransform.scaleY,
          rotationDeg: documentTransform.rotationDeg,
        }}
        timeUs={timeUs}
        idle={idle}
        hasExpression={hasExpression}
        monitorLive={monitorDragValues !== undefined && key in monitorDragValues}
        diagnostic={transformReadOnly.get(key) ?? editDiagnostic ?? channelDiagnostic?.message}
        onSetStatic={onSetStatic}
        onSetKeyframe={setChannelKeyframe}
        onKeyframePayload={keyframePayload}
        onToggleKeyframe={toggleKeyframe}
        expressionButton={
          <button
            type="button"
            className={hasExpression ? 'fx fx-on' : 'fx'}
            disabled={idle}
            aria-label={`${hasExpression ? 'Edit' : 'Add'} ${property.label} expression`}
            title="Expression"
            onClick={() => {
              setDraftSource(target.expressions?.[key] ?? '');
              setCommitError(undefined);
              setEditingExpression(editingExpression === key ? undefined : key);
            }}
          >
            ƒx
          </button>
        }
        onOpenAnimationGraph={onOpenAnimationGraph}
      >
        {editingExpression === key && (
          <div className="inspector-expression-editor" style={{ gridColumn: '1 / -1' }}>
            <input
              type="text"
              className="inspector-expression-input"
              value={draftSource}
              autoFocus
              placeholder="e.g. sin(time) * 10"
              onChange={(event) => setDraftSource(event.currentTarget.value)}
              onBlur={() => commitExpression(key, draftSource)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitExpression(key, draftSource);
                if (event.key === 'Escape') {
                  setEditingExpression(undefined);
                  setCommitError(undefined);
                }
              }}
            />
            {commitError !== undefined && (
              <p className="inspector-expression-error">{commitError}</p>
            )}
          </div>
        )}
        {channelDiagnostic !== undefined && (
          <p className="inspector-expression-error" style={{ gridColumn: '1 / -1' }}>
            {channelDiagnostic.message}
          </p>
        )}
      </TransformPropertyRow>
    );
  };

  const interpolationGroup = (
    <div
      className="preset-icon-group inspector-kf-row"
      role="group"
      aria-label="Keyframe interpolation"
    >
      {(
        [
          ['hold', InterpHoldIcon, 'Hold'],
          ['linear', InterpLinearIcon, 'Linear'],
          ['eased', InterpEasedIcon, 'Eased'],
          ['bezier', InterpBezierIcon, 'Bezier'],
        ] as const
      ).map(([id, Icon, label]) => (
        <button
          key={id}
          type="button"
          className="icon-button"
          aria-pressed={interpolation === id}
          aria-label={label}
          data-guide={label}
          onClick={() => setInterpolation(id)}
        >
          <Icon />
        </button>
      ))}
    </div>
  );

  const effectiveContextualShell =
    useContextualShell ?? (project !== undefined || compositionTiming !== undefined);
  const contextualSequenceIdle = inspectorInactive && effectiveContextualShell;
  const showContextualModeBar = effectiveContextualShell || contextualSequenceIdle;
  const agentPresence = useAgentPresenceSnapshot();
  const agentTargets = useMemo(
    () => resolveAgentInspectorAccordionTargets(agentPresence, contextualSequenceIdle),
    [agentPresence, contextualSequenceIdle],
  );
  const activeShellMode: InspectorShellMode = contextualMode ?? agentTargets.mode ?? shellMode;
  const isContextualOpen = (section: InspectorAccordionSectionId): boolean =>
    contextualOpen[section] || agentTargets.sections.includes(section);
  const effectiveTransformOpen = effectiveContextualShell
    ? isContextualOpen('transform')
    : transformOpen;
  const effectiveEffectsOpen = effectiveContextualShell ? isContextualOpen('effects') : effectsOpen;
  const effectiveAudioOpen = effectiveContextualShell ? isContextualOpen('audio') : audioOpen;
  const effectiveSpeedOpen = effectiveContextualShell ? isContextualOpen('speed') : speedOpen;
  const toggleTransformOpen = () => {
    if (effectiveContextualShell) setContextualSectionOpen('transform', !effectiveTransformOpen);
    else setTransformOpen((v) => !v);
  };
  const toggleEffectsOpen = () => {
    if (effectiveContextualShell) setContextualSectionOpen('effects', !effectiveEffectsOpen);
    else setEffectsOpen((v) => !v);
  };
  const toggleAudioOpen = () => {
    if (effectiveContextualShell) setContextualSectionOpen('audio', !effectiveAudioOpen);
    else setAudioOpen((v) => !v);
  };
  const toggleSpeedOpen = () => {
    if (effectiveContextualShell) setContextualSectionOpen('speed', !effectiveSpeedOpen);
    else setSpeedOpen((v) => !v);
  };
  const sequenceSummary = useMemo(
    () => extractInspectorSequenceSummary(project, timelineComposition),
    [project, timelineComposition],
  );
  const contextualSelection = useMemo(
    () =>
      resolveInspectorContextualSelection({
        ...(project === undefined ? {} : { project }),
        ...(timelineComposition === undefined ? {} : { timelineComposition }),
        ...(object === undefined ? {} : { object }),
        ...(selectedClipId === undefined ? {} : { selectedClipId }),
        ...(selectedKind === undefined ? {} : { selectedKind }),
        ...(selectedName === undefined ? {} : { selectedName }),
        hasAdjustmentLayer: isAdjustmentLayer,
        hasAudioClip:
          selectedClipId !== undefined && audioState?.clips[selectedClipId] !== undefined,
        hasSpeed: clipSpeed !== undefined,
        hasMask: maskTarget !== undefined,
        hasEnhance: upscaleTarget !== undefined,
      }),
    [
      audioState,
      clipSpeed,
      isAdjustmentLayer,
      maskTarget,
      object,
      project,
      selectedClipId,
      selectedKind,
      selectedName,
      timelineComposition,
      upscaleTarget,
    ],
  );

  const contextualModeSwitch = showContextualModeBar ? (
    <div
      className="inspector-contextual-mode-bar"
      role="tablist"
      aria-label="Inspector mode"
      data-inspector-target={contextualSelection.targetId}
    >
      <SlidingTabFrame activeKey={activeShellMode} />
      <button
        type="button"
        role="tab"
        className="inspector-mode-pill"
        aria-selected={activeShellMode === 'edit'}
        onClick={() => setShellMode('edit')}
      >
        <span className="inspector-mode-pill-icon" aria-hidden="true">
          <TuningIcon />
        </span>
        Edit
      </button>
      <button
        type="button"
        role="tab"
        className="inspector-mode-pill"
        aria-selected={activeShellMode === 'color'}
        onClick={() => setShellMode('color')}
      >
        <span className="inspector-mode-pill-icon" aria-hidden="true">
          <PaletteIcon />
        </span>
        Color
      </button>
    </div>
  ) : undefined;

  const accordionChevron = (
    <svg
      className="section-accordion-chevron"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
    >
      <path d="m5 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );

  const selectionKindIcon = (() => {
    const kind = (selectedKind ?? target.kind ?? '').toLowerCase();
    if (kind === 'audio') {
      return (
        <svg
          className="inspector-kind-icon"
          viewBox="0 0 16 16"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M2.5 9.5v-3M5.5 12V4M8.5 13.5v-11M11.5 11V5M14 9.5v-3" />
        </svg>
      );
    }
    if (kind === 'image') {
      return (
        <svg
          className="inspector-kind-icon"
          viewBox="0 0 16 16"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2" y="3" width="12" height="10" rx="1.8" />
          <circle cx="5.75" cy="6.25" r="1" />
          <path d="m3.5 11.5 3.1-3.1a.9.9 0 0 1 1.3 0L10 10.5l1.3-1.3a.9.9 0 0 1 1.3 0l.9.9" />
        </svg>
      );
    }
    if (kind === 'text' || kind === 'caption') {
      return (
        <svg
          className="inspector-kind-icon"
          viewBox="0 0 16 16"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 4h10M8 4v9M5.5 13h5" />
        </svg>
      );
    }
    if (kind === 'shape') {
      return (
        <svg
          className="inspector-kind-icon"
          viewBox="0 0 16 16"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2.5" y="2.5" width="7" height="7" rx="1.5" />
          <circle cx="10.5" cy="10.5" r="3" />
        </svg>
      );
    }
    return (
      <svg
        className="inspector-kind-icon"
        viewBox="0 0 16 16"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="2" y="3" width="12" height="10" rx="1.8" />
        <path d="M5 3v10M11 3v10M2 6.5h3M11 6.5h3M2 9.5h3M11 9.5h3" />
      </svg>
    );
  })();

  const sequenceIcon = (
    <svg
      className="inspector-kind-icon"
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="3.5" width="12" height="9" rx="1.8" />
      <path d="M2 6.5h12M6 3.5l1.5 3M10 3.5l1.5 3" />
    </svg>
  );

  return (
    <PanelShell
      title="Inspector"
      iconUrl={panelTabIconUrl('inspector')}
      className={`inspector-panel${showContextualModeBar ? ' is-contextual-shell' : ''}`}
      aboveBody={showContextualModeBar ? contextualModeSwitch : compositionTiming}
      tabs={showContextualModeBar ? undefined : visibleTabs}
      activeTab={showContextualModeBar ? undefined : tab}
      onTabChange={showContextualModeBar ? undefined : setTab}
      inactive={contextualSequenceIdle ? false : inspectorInactive}
      note={inspectorInactive && !contextualSequenceIdle ? 'Select a clip' : undefined}
      noteMode={inspectorInactive && !contextualSequenceIdle ? 'hint' : undefined}
    >
      <AgentPreviewBadge surface="Inspector" />
      {contextualSequenceIdle && (
        <div
          className="inspector-idle-sequence inspector-scroll-stack"
          data-testid="inspector-sequence-idle"
          data-inspector-mode={activeShellMode}
        >
          <div className="inspector-clip-header inspector-clip-header-compact">
            <div className="inspector-selection-row">
              <div className="inspector-selection-title-group">
                {sequenceIcon}
                <h2 className="inspector-selected-name" dir="auto">
                  {sequenceSummary.compositionName}
                </h2>
              </div>
              <p className="inspector-playhead-meta" dir="ltr">
                <bdi>
                  {sequenceSummary.width}×{sequenceSummary.height} ·{' '}
                  {sequenceSummary.frameRateLabel}
                </bdi>
              </p>
            </div>
          </div>
          {activeShellMode === 'edit' ? (
            <>
              <SectionAccordion
                title="Stage & Frame Rate"
                summary={`${sequenceSummary.width}×${sequenceSummary.height}`}
                anchorId="inspector-sequence-stage"
                open={isContextualOpen('stage')}
                onOpenChange={(open) => setContextualSectionOpen('stage', open)}
              >
                <div className="inspector-triplet-row" role="group" aria-label="Sequence stage">
                  <div className="inspector-black-stat">
                    <span>Width</span>
                    <strong dir="ltr">
                      <bdi>{sequenceSummary.width}px</bdi>
                    </strong>
                  </div>
                  <div className="inspector-black-stat">
                    <span>Height</span>
                    <strong dir="ltr">
                      <bdi>{sequenceSummary.height}px</bdi>
                    </strong>
                  </div>
                  <div className="inspector-black-stat">
                    <span>FPS</span>
                    <strong dir="ltr">
                      <bdi>{sequenceSummary.frameRateLabel}</bdi>
                    </strong>
                  </div>
                </div>
                {compositionTiming !== undefined && (
                  <div className="inspector-sequence-timing">{compositionTiming}</div>
                )}
              </SectionAccordion>
              <SectionAccordion
                title="Contents"
                summary={`${sequenceSummary.clipCount} ${sequenceSummary.clipCount === 1 ? 'clip' : 'clips'}`}
                anchorId="inspector-sequence-contents"
                open={isContextualOpen('contents')}
                onOpenChange={(open) => setContextualSectionOpen('contents', open)}
              >
                <div className="inspector-triplet-row" role="group" aria-label="Sequence contents">
                  <div className="inspector-black-stat">
                    <span>Tracks</span>
                    <strong dir="ltr">
                      <bdi>{sequenceSummary.trackCount}</bdi>
                    </strong>
                  </div>
                  <div className="inspector-black-stat">
                    <span>Clips</span>
                    <strong dir="ltr">
                      <bdi>{sequenceSummary.clipCount}</bdi>
                    </strong>
                  </div>
                  <div className="inspector-black-stat">
                    <span>Duration</span>
                    <strong dir="ltr">
                      <bdi>{formatDuration(sequenceSummary.durationUs)}</bdi>
                    </strong>
                  </div>
                </div>
              </SectionAccordion>
            </>
          ) : outputColorControls !== undefined ? (
            <div
              id="inspector-output-color"
              data-section-anchor="inspector-output-color"
              className="inspector-embedded-color"
            >
              {outputColorControls}
            </div>
          ) : (
            <SectionAccordion
              title="Output Color"
              summary={sequenceSummary.compositionName}
              anchorId="inspector-output-color"
              open={isContextualOpen('output-color')}
              onOpenChange={(open) => setContextualSectionOpen('output-color', open)}
            >
              <InspectorColorReceiver
                targetKind="output"
                targetId={project?.rootCompositionId ?? 'output'}
                targetLabel={sequenceSummary.compositionName}
                agentOpenSections={agentTargets.colorSubSections}
                {...(colorGrade === undefined ? {} : { value: colorGrade })}
                compareActive={colorCompareActive}
                scopesActive={colorScopesActive}
                {...(onToggleColorCompare === undefined
                  ? {}
                  : { onToggleCompare: onToggleColorCompare })}
                {...(onToggleColorScopes === undefined
                  ? {}
                  : { onToggleScopes: onToggleColorScopes })}
                {...(onColorGradeChange === undefined ? {} : { onChange: onColorGradeChange })}
              />
            </SectionAccordion>
          )}
        </div>
      )}
      {!inspectorInactive && (
        <div className="inspector-clip-header">
          <div className="inspector-selection-row">
            <div className="inspector-selection-title-group">
              {selectionKindIcon}
              <h2 className="inspector-selected-name" dir="auto">
                {title}
              </h2>
            </div>
            <span className="inspector-playhead-readout" title="Playhead">
              <span className="inspector-playhead-label" aria-hidden="true">
                Playhead{' '}
              </span>
              <p className="inspector-playhead-meta" dir="ltr" title="Playhead">
                {(timeUs / 1_000_000).toFixed(2)}s
              </p>
            </span>
          </div>
          <div className="inspector-selection-summary" aria-label="Selection details">
            <div className="inspector-selection-detail">
              <span>Kind</span>
              <strong>{selectedKind ?? target.kind}</strong>
            </div>
            <div className="inspector-selection-detail">
              <span>Track</span>
              <strong>{selectedTrackName ?? '—'}</strong>
            </div>
            <div className="inspector-selection-detail">
              <span>Source</span>
              <strong>{formatDuration(selectedSourceDurationUs)}</strong>
            </div>
            <div className="inspector-selection-detail">
              <span>Timeline</span>
              <strong>{formatDuration(selectedTimelineDurationUs)}</strong>
            </div>
          </div>
        </div>
      )}
      {!inspectorInactive &&
        effectiveContextualShell &&
        activeShellMode === 'color' &&
        (() => {
          const embeddedColorNode =
            contextualSelection.targetKind === 'audio'
              ? outputColorControls
              : (clipColorControls ?? outputColorControls);
          if (embeddedColorNode !== undefined) {
            return (
              <div
                id="inspector-clip-color"
                data-section-anchor="inspector-clip-color"
                className="inspector-embedded-color"
              >
                {embeddedColorNode}
              </div>
            );
          }
          return (
            <SectionAccordion
              title={contextualSelection.targetKind === 'audio' ? 'Output Color' : 'Clip Color'}
              summary={title}
              anchorId="inspector-clip-color"
              open={isContextualOpen('clip-color')}
              onOpenChange={(open) => setContextualSectionOpen('clip-color', open)}
            >
              <InspectorColorReceiver
                targetKind={contextualSelection.targetKind === 'audio' ? 'output' : 'clip'}
                targetId={
                  contextualSelection.targetKind === 'audio'
                    ? (project?.rootCompositionId ?? 'output')
                    : contextualSelection.targetId
                }
                targetLabel={title}
                agentOpenSections={agentTargets.colorSubSections}
                {...(colorGrade === undefined ? {} : { value: colorGrade })}
                compareActive={colorCompareActive}
                scopesActive={colorScopesActive}
                {...(onToggleColorCompare === undefined
                  ? {}
                  : { onToggleCompare: onToggleColorCompare })}
                {...(onToggleColorScopes === undefined
                  ? {}
                  : { onToggleScopes: onToggleColorScopes })}
                {...(onColorGradeChange === undefined ? {} : { onChange: onColorGradeChange })}
              />
            </SectionAccordion>
          );
        })()}
      {!inspectorInactive && lockStrip.locked && (
        <div
          className="inspector-lock-strip"
          role="status"
          aria-live="polite"
          data-testid="inspector-lock-strip"
        >
          <span className="inspector-lock-strip-message" dir="auto">
            {lockStrip.message}
          </span>
          {onUnlockTrack !== undefined && lockStrip.trackId !== undefined && (
            <button
              type="button"
              className="inspector-lock-unlock-btn"
              aria-label={lockStrip.unlockLabel}
              onClick={() => onUnlockTrack(lockStrip.trackId!)}
            >
              Unlock
            </button>
          )}
        </div>
      )}
      {onMakeSampleTitleEditable !== undefined && (
        <div className="inspector-missing-source" role="status">
          <span>A sample title is attached to this video.</span>
          <button
            type="button"
            className="inspector-missing-source-relink"
            onClick={onMakeSampleTitleEditable}
          >
            Make title editable
          </button>
        </div>
      )}
      {selectedSourceMissing === true && !inspectorInactive && (
        <div className="inspector-missing-source" role="status">
          <span>The source file is missing</span>
          {onRelinkSelectedSource !== undefined && (
            <button
              type="button"
              className="inspector-missing-source-relink"
              onClick={onRelinkSelectedSource}
            >
              Relink
            </button>
          )}
        </div>
      )}

      {!inspectorInactive &&
        effectiveContextualShell &&
        activeShellMode === 'edit' &&
        !idle &&
        target.kind === 'text' && (
          <InspectorTextReceiver
            object={target}
            {...(project === undefined ? {} : { project })}
            disabled={ownerLockReason !== undefined}
            isOpen={isContextualOpen}
            onToggleOpen={setContextualSectionOpen}
            onCommitObject={(next) => {
              if (project === undefined || editorContext?.replaceVisualProject === undefined)
                return;
              editorContext.replaceVisualProject({
                ...project,
                visualObjects: { ...project.visualObjects, [next.id]: next },
              });
            }}
            onCommitProject={(next) => {
              editorContext?.replaceVisualProject?.(next);
            }}
            {...(onImportProjectFont === undefined ? {} : { onImportProjectFont })}
          />
        )}

      {!inspectorInactive &&
        effectiveContextualShell &&
        activeShellMode === 'edit' &&
        !idle &&
        target.kind === 'html-scene' &&
        (target.agentSceneId !== undefined || (target.domOverrides?.length ?? 0) > 0) && (
          <SceneOverridesSection
            sceneId={target.agentSceneId ?? target.scenePackageId ?? target.id}
            agentScene={getAgentHtmlSceneRecord(project, target.agentSceneId)}
            overrides={target.domOverrides ?? []}
            onChange={(nextOverrides) => {
              if (project === undefined || editorContext?.replaceVisualProject === undefined)
                return;
              const nextObject: VisualObjectV1 = {
                ...target,
                domOverrides: nextOverrides,
              };
              editorContext.replaceVisualProject({
                ...project,
                visualObjects: { ...project.visualObjects, [target.id]: nextObject },
              });
            }}
          />
        )}

      {!inspectorInactive &&
        effectiveContextualShell &&
        activeShellMode === 'edit' &&
        captionStyleHandoff !== undefined &&
        onCaptionStyleChange !== undefined && (
          <InspectorCaptionReceiver
            handoff={captionStyleHandoff}
            disabled={ownerLockReason !== undefined}
            isOpen={isContextualOpen}
            onToggleOpen={setContextualSectionOpen}
            onStyleChange={onCaptionStyleChange}
            {...(onCaptionDirectionChange === undefined
              ? {}
              : { onDirectionChange: onCaptionDirectionChange })}
          />
        )}

      {!inspectorInactive &&
        effectiveContextualShell &&
        activeShellMode === 'edit' &&
        selectedTransition !== undefined &&
        onUpdateTransition !== undefined && (
          <InspectorTransitionReceiver
            transition={selectedTransition}
            {...(transitionAlignment === undefined ? {} : { alignment: transitionAlignment })}
            {...(transitionHandleBounds === undefined
              ? {}
              : { handleBounds: transitionHandleBounds })}
            disabled={ownerLockReason !== undefined}
            isOpen={isContextualOpen}
            onToggleOpen={setContextualSectionOpen}
            onUpdateTransition={onUpdateTransition}
          />
        )}

      {!inspectorInactive &&
        (effectiveContextualShell
          ? activeShellMode === 'edit' && contextualSelection.editSections.includes('transform')
          : tab === 'visual') && (
          <section className="inspector-section">
            <div className="inspector-section-head">
              <button
                type="button"
                className="inspector-section-toggle"
                aria-expanded={effectiveTransformOpen}
                onClick={toggleTransformOpen}
              >
                {accordionChevron}
                <h3>Transform</h3>
              </button>
              {effectiveTransformOpen && interpolationGroup}
            </div>
            {effectiveTransformOpen && (
              <>
                {mediaFit !== undefined && (
                  <div
                    className="inspector-media-fit-actions"
                    role="group"
                    aria-label="Media framing"
                  >
                    <button
                      type="button"
                      className="inspector-animation-action"
                      aria-label="Fit clip to frame"
                      title={mediaFit.disabledReason}
                      disabled={
                        mediaFit.disabledReason !== undefined ||
                        (mediaFit.requiresOriginalDimensions === true &&
                          editorContext?.applyOriginalImageFit === undefined)
                      }
                      onClick={() => applyMediaFit('fit')}
                    >
                      Fit
                    </button>
                    <button
                      type="button"
                      className="inspector-animation-action"
                      aria-label="Fill frame with clip"
                      title={mediaFit.disabledReason}
                      disabled={
                        mediaFit.disabledReason !== undefined ||
                        (mediaFit.requiresOriginalDimensions === true &&
                          editorContext?.applyOriginalImageFit === undefined)
                      }
                      onClick={() => applyMediaFit('fill')}
                    >
                      Fill
                    </button>
                  </div>
                )}
                <div className="inspector-grid-group" role="group" aria-label="Position">
                  {renderTransformRow('x')}
                  {renderTransformRow('y')}
                </div>
                <div
                  className="inspector-grid-group inspector-scale-group"
                  role="group"
                  aria-label="Scale"
                >
                  {renderTransformRow('scaleX')}
                  <button
                    type="button"
                    className={`inspector-link-toggle${scaleLinked ? ' is-on' : ''}`}
                    aria-pressed={scaleLinked}
                    aria-label="Link Scale X and Scale Y"
                    title={
                      !scaleLinkAvailable
                        ? 'Scale is keyframed or has an expression; it cannot be linked'
                        : scaleLinked
                          ? 'Unlink Scale X and Scale Y'
                          : 'Link Scale X and Scale Y to keep their proportions'
                    }
                    disabled={idle || !scaleLinkAvailable}
                    onClick={() => setScaleLinkOn((on) => !on)}
                  >
                    <LinkChainIcon />
                  </button>
                  {renderTransformRow('scaleY')}
                </div>
                {renderTransformRow('rotationDeg')}
                {renderTransformRow('opacity')}
              </>
            )}
          </section>
        )}

      {!inspectorInactive &&
        (effectiveContextualShell
          ? activeShellMode === 'edit' && contextualSelection.editSections.includes('transform')
          : tab === 'visual') &&
        !idle &&
        (() => {
          const authoritativeBindings = collectAuthoritativeKeyframedProperties(target, project);
          const effectBindings = authoritativeBindings.filter(
            (entry) => entry.effectInstanceId !== undefined,
          );
          const parentCandidates = Object.values(allObjects).filter(
            (candidate) =>
              candidate.id !== target.id &&
              !parentChain(candidate.id, allObjects).some((ancestor) => ancestor.id === target.id),
          );
          if (
            animatedProperties.length === 0 &&
            effectBindings.length === 0 &&
            !effectiveContextualShell
          ) {
            return null;
          }
          if (
            animatedProperties.length === 0 &&
            effectBindings.length === 0 &&
            parentCandidates.length === 0
          ) {
            return null;
          }
          const body = (
            <>
              {animatedProperties.length > 0 && (
                <div className="inspector-animations-list">
                  {animatedProperties.map(({ property, label, keyframeCount }) => (
                    <div
                      className="inspector-animation-entry"
                      data-animation-property={property}
                      key={property}
                    >
                      <div className="inspector-animation-property">
                        <strong>{label}</strong>
                        <span>
                          {keyframeCount} {keyframeCount === 1 ? 'keyframe' : 'keyframes'}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="inspector-animation-action"
                        aria-label={`Edit ${label} animation`}
                        title={`Edit ${label} animation`}
                        disabled={onOpenAnimationGraph === undefined}
                        onClick={() => onOpenAnimationGraph?.(target.id, property)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="inspector-animation-action"
                        aria-label={`Remove ${label} animation`}
                        title={`Remove ${label} animation`}
                        disabled={
                          idle || ownerLockReason !== undefined || transformReadOnly.has(property)
                        }
                        onClick={() => removeAnimation(property, label)}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {effectBindings.length > 0 && (
                <div
                  className="inspector-animations-list"
                  data-testid="inspector-v2-effect-bindings"
                >
                  {effectBindings.map((entry) => {
                    const nav = resolveInspectorGraphNavigation(entry, {
                      selectedObjectId: target.id,
                      timeCursorUs: timeUs,
                      undoOwnerId: project?.id ?? 'session',
                    });
                    return (
                      <div
                        className="inspector-animation-entry"
                        data-binding-key={entry.bindingKey}
                        key={entry.bindingKey}
                      >
                        <div className="inspector-animation-property">
                          <strong>{entry.label}</strong>
                          <span>
                            {entry.keyframeCount}{' '}
                            {entry.keyframeCount === 1 ? 'keyframe' : 'keyframes'}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="inspector-animation-action"
                          aria-label={`Graph ${entry.label}`}
                          disabled={!nav.ok || onOpenBindingGraph === undefined}
                          onClick={() => {
                            if (nav.ok) onOpenBindingGraph?.(nav.target);
                          }}
                        >
                          Graph
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {effectiveContextualShell && parentCandidates.length > 0 && (
                <div className="inspector-grid-row-plain" data-testid="inspector-parent-row">
                  <label htmlFor={`insp-parent-${target.id}`}>Parent</label>
                  <select
                    id={`insp-parent-${target.id}`}
                    aria-label="Parent layer"
                    value={target.parentId ?? ''}
                    disabled={ownerLockReason !== undefined}
                    onChange={(event) => {
                      const nextParentId = event.currentTarget.value || undefined;
                      onDispatch({
                        label:
                          nextParentId === undefined ? 'Clear parent layer' : 'Set parent layer',
                        commands: [
                          {
                            type: 'object.setParent',
                            payload: {
                              objectId: target.id,
                              ...(nextParentId === undefined ? {} : { parentId: nextParentId }),
                            },
                          },
                        ],
                      });
                    }}
                  >
                    <option value="">None</option>
                    {parentCandidates.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.text?.trim() || candidate.id}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          );
          if (effectiveContextualShell) {
            return (
              <SectionAccordion
                title="Animation & Parent"
                anchorId="inspector-animation"
                open={isContextualOpen('animation')}
                onOpenChange={(open) => setContextualSectionOpen('animation', open)}
              >
                {body}
              </SectionAccordion>
            );
          }
          return (
            <section className="inspector-section" aria-label="Animations">
              <h3>Animations</h3>
              {body}
            </section>
          );
        })()}

      {!inspectorInactive &&
        !idle &&
        (effectiveContextualShell
          ? activeShellMode === 'edit' && contextualSelection.editSections.includes('transform')
          : tab === 'visual') &&
        (target.kind === 'image' ||
          (effectiveContextualShell && onToggleMonitorCrop !== undefined)) && (
          <SectionAccordion
            title="Crop & fill"
            anchorId="inspector-crop-fill"
            open={effectiveContextualShell ? isContextualOpen('crop-fill') : true}
            onOpenChange={(open) => setContextualSectionOpen('crop-fill', open)}
          >
            {onToggleMonitorCrop !== undefined && (
              <div className="inspector-media-fit-actions">
                <button
                  type="button"
                  className="inspector-animation-action"
                  aria-pressed={monitorCropActive}
                  aria-label="Toggle Monitor crop mode"
                  onClick={onToggleMonitorCrop}
                >
                  {monitorCropActive ? 'Done Cropping' : 'Crop in Monitor'}
                </button>
              </div>
            )}
            {(['left', 'top', 'right', 'bottom'] as const).map((edge) => (
              <div key={edge} className="inspector-grid-row-plain">
                <label htmlFor={`crop-${edge}`}>{edge}</label>
                <CropPropertyControl
                  objectId={target.id}
                  edge={edge}
                  value={target.transform.crop[edge]}
                  crop={target.transform.crop}
                  onDispatch={onDispatch}
                />
              </div>
            ))}
          </SectionAccordion>
        )}

      {!inspectorInactive &&
        (effectiveContextualShell
          ? activeShellMode === 'edit' && contextualSelection.editSections.includes('transform')
          : tab === 'visual') &&
        (onNavigateCreateAdjustment !== undefined ||
          (!effectiveContextualShell && onCreateAdjustmentLayer !== undefined)) && (
          <section className="inspector-section" aria-label="Adjustment layer">
            <h3>Adjustment layer</h3>
            <button
              type="button"
              className="icon-button icon-button-labeled inspector-create-adjustment"
              aria-label={
                onNavigateCreateAdjustment !== undefined
                  ? 'Open Adjustment layer destination'
                  : 'Create Adjust layer for selected media'
              }
              title={
                onNavigateCreateAdjustment !== undefined
                  ? 'Navigate to Timeline/Enhance to create an Adjustment layer'
                  : 'Create a separate Adjust layer targeting this media'
              }
              onClick={onNavigateCreateAdjustment ?? onCreateAdjustmentLayer}
            >
              <SlidersIcon />
              {onNavigateCreateAdjustment !== undefined ? 'Add Adjust in Enhance' : 'Add Adjust'}
            </button>
          </section>
        )}

      {!inspectorInactive &&
        (effectiveContextualShell ? activeShellMode === 'edit' : tab === 'adjust') &&
        adjustmentLayer !== undefined &&
        (effectiveContextualShell ? (
          <SectionAccordion
            title="Adjustment Target"
            anchorId="inspector-adjustment"
            open={isContextualOpen('adjustment')}
            onOpenChange={(open) => setContextualSectionOpen('adjustment', open)}
          >
            <AdjustmentLayerSection
              object={target}
              adjustment={adjustmentLayer}
              playheadUs={timeUs}
              humanReadableTarget
              {...(project === undefined ? {} : { project })}
              {...(onAdjustmentTargetChange === undefined
                ? {}
                : { onTargetChange: onAdjustmentTargetChange })}
              onDispatch={onDispatch}
            />
          </SectionAccordion>
        ) : (
          <AdjustmentLayerSection
            object={target}
            adjustment={adjustmentLayer}
            playheadUs={timeUs}
            {...(project === undefined ? {} : { project })}
            {...(onAdjustmentTargetChange === undefined
              ? {}
              : { onTargetChange: onAdjustmentTargetChange })}
            onDispatch={onDispatch}
          />
        ))}

      {!inspectorInactive &&
        (effectiveContextualShell
          ? activeShellMode === 'edit' &&
            !idle &&
            contextualSelection.editSections.includes('effects')
          : tab === 'effects') && (
          <EffectsSection
            object={target}
            {...(project === undefined ? {} : { project })}
            open={effectiveEffectsOpen}
            onToggle={toggleEffectsOpen}
            playheadUs={timeUs}
            onDispatch={onDispatch}
          />
        )}

      {!inspectorInactive &&
        (effectiveContextualShell ? activeShellMode === 'edit' : tab === 'mask') &&
        maskTarget !== undefined &&
        project !== undefined &&
        maskProjectId !== undefined &&
        maskProjectTitle !== undefined &&
        onMaskSettingsChange !== undefined &&
        onApplyMaskResult !== undefined &&
        onClearMask !== undefined &&
        (effectiveContextualShell ? (
          <SectionAccordion
            title="Mask & Tracking"
            anchorId="inspector-mask"
            open={isContextualOpen('mask')}
            onOpenChange={(open) => setContextualSectionOpen('mask', open)}
          >
            <MaskInspector
              projectId={maskProjectId}
              projectTitle={maskProjectTitle}
              target={maskTarget}
              settings={readMaskSettings(project, maskTarget.targetId, maskTarget.kind)}
              onChange={onMaskSettingsChange}
              onApplyResult={onApplyMaskResult}
              onClear={onClearMask}
              frameRate={maskFrameRate}
              compactRuntimeStatus
              {...(maskTrackFrames === undefined ? {} : { trackFrames: maskTrackFrames })}
              {...(resolvedMaskTrackMotion === undefined
                ? {}
                : { onTrackMotion: resolvedMaskTrackMotion })}
            />
          </SectionAccordion>
        ) : (
          <MaskInspector
            projectId={maskProjectId}
            projectTitle={maskProjectTitle}
            target={maskTarget}
            settings={readMaskSettings(project, maskTarget.targetId, maskTarget.kind)}
            onChange={onMaskSettingsChange}
            onApplyResult={onApplyMaskResult}
            onClear={onClearMask}
            frameRate={maskFrameRate}
            {...(maskTrackFrames === undefined ? {} : { trackFrames: maskTrackFrames })}
            {...(resolvedMaskTrackMotion === undefined
              ? {}
              : { onTrackMotion: resolvedMaskTrackMotion })}
          />
        ))}

      {!inspectorInactive &&
        (effectiveContextualShell ? activeShellMode === 'edit' : tab === 'enhance') &&
        upscaleTarget !== undefined &&
        project !== undefined &&
        upscaleProjectId !== undefined &&
        upscaleProjectTitle !== undefined &&
        onUpscaleSettingsChange !== undefined &&
        onApplyUpscaleResult !== undefined &&
        (effectiveContextualShell ? (
          <SectionAccordion
            title="AI Upscale"
            anchorId="inspector-enhance"
            open={isContextualOpen('enhance')}
            onOpenChange={(open) => setContextualSectionOpen('enhance', open)}
          >
            <EnhanceInspector
              projectId={upscaleProjectId}
              projectTitle={upscaleProjectTitle}
              target={upscaleTarget}
              settings={readUpscaleSettings(project, upscaleTarget.targetId)}
              onChange={onUpscaleSettingsChange}
              onApplyResult={onApplyUpscaleResult}
            />
          </SectionAccordion>
        ) : (
          <EnhanceInspector
            projectId={upscaleProjectId}
            projectTitle={upscaleProjectTitle}
            target={upscaleTarget}
            settings={readUpscaleSettings(project, upscaleTarget.targetId)}
            onChange={onUpscaleSettingsChange}
            onApplyResult={onApplyUpscaleResult}
          />
        ))}

      {!inspectorInactive &&
        (effectiveContextualShell
          ? activeShellMode === 'edit' &&
            contextualSelection.editSections.includes('audio') &&
            clipAudio !== undefined
          : tab === 'audio') &&
        (clipAudio !== undefined && selectedClipId !== undefined ? (
          <AudioSection
            savedAudioWaveform={savedAudioWaveform}
            open={effectiveAudioOpen}
            onToggle={toggleAudioOpen}
            clipId={selectedClipId}
            clip={clipAudio}
            dispatch={dispatchAudio}
            playheadUs={timeUs}
            {...(selectedTrackName === undefined ? {} : { trackId: selectedTrackName })}
            {...(clipAudioDsp === undefined ? {} : { dspItems: clipAudioDsp })}
            {...(onOpenMixerRoute === undefined ? {} : { onOpenMixerRoute })}
            {...(project === undefined ? {} : { project, onProjectDispatch: onDispatch })}
          />
        ) : (
          <p className="empty-hint">Select a clip</p>
        ))}

      {!inspectorInactive &&
        (effectiveContextualShell
          ? activeShellMode === 'edit' && clipSpeed !== undefined
          : tab === 'speed') && (
          <SpeedSection
            key={selectedClipId}
            open={effectiveSpeedOpen}
            onToggle={toggleSpeedOpen}
            clipId={selectedClipId ?? 'none'}
            clipLabel={selectedName || title || selectedClipId || 'Clip'}
            isStaticDurationOnly={
              contextualSelection.targetKind === 'text' ||
              contextualSelection.targetKind === 'caption' ||
              contextualSelection.targetKind === 'image' ||
              contextualSelection.targetKind === 'shape'
            }
            speed={clipSpeed ?? { rate: 1, supportsReverse: false }}
            {...(clipSpeed === undefined || selectedClipId === undefined
              ? {}
              : { onChange: onSpeedChange })}
          />
        )}
    </PanelShell>
  );
}

function AdjustmentLayerSection({
  object,
  adjustment,
  project,
  playheadUs,
  humanReadableTarget = false,
  onTargetChange,
  onDispatch,
}: {
  readonly object: VisualObjectV1;
  readonly adjustment: InspectorAdjustmentLayer;
  readonly project?: Pick<JoyProjectV1, 'propertyAnimations'>;
  readonly playheadUs: number;
  readonly humanReadableTarget?: boolean;
  readonly onTargetChange?: (targetClipId: string) => void;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}) {
  const matchedAdjustmentTarget = adjustment.targets.find(
    (candidate) => candidate.clipId === adjustment.targetClipId,
  );
  const adjustmentEffects = (object.effects ?? []).filter(
    (effect) =>
      effect.effectId === 'brightness-contrast' ||
      effect.effectId === 'hue-saturation' ||
      effect.effectId === 'vibrance',
  );
  return (
    <>
      <section className="inspector-section inspector-adjustment-target" aria-label="Adjust target">
        <h3>Parent media</h3>
        <label className="inspector-adjustment-parent">
          <span>Target</span>
          <select
            aria-label="Adjustment parent media"
            value={adjustment.targetClipId ?? ''}
            disabled={onTargetChange === undefined || adjustment.targets.length === 0}
            onChange={(event) => onTargetChange?.(event.currentTarget.value)}
          >
            <option value="" disabled>
              Choose video or picture
            </option>
            {adjustment.targets.map((candidate) => (
              <option key={candidate.clipId} value={candidate.clipId}>
                {candidate.label} · {candidate.kind}
              </option>
            ))}
          </select>
        </label>
        <span className="inspector-adjustment-routing" role="status">
          Adjust →{' '}
          {humanReadableTarget
            ? matchedAdjustmentTarget !== undefined
              ? `${matchedAdjustmentTarget.label} · ${matchedAdjustmentTarget.kind}`
              : 'No parent selected'
            : (adjustment.targetClipId ?? 'No parent selected')}
        </span>
      </section>
      <section className="inspector-section" aria-label="Adjustments">
        <h3>Adjustments</h3>
        {adjustmentEffects.length === 0 ? (
          <div className="inspector-empty-state" role="status">
            <strong>No color adjustments</strong>
          </div>
        ) : (
          <div className="inspector-adjustment-stack">
            {adjustmentEffects.map((effect) => {
              const descriptor = effectRegistry.getEffect(effect.effectId);
              if (descriptor === undefined) return null;
              return (
                <div className="inspector-adjustment-group" key={effect.id}>
                  <strong>{descriptor.label}</strong>
                  <div className="inspector-effect-params">
                    {descriptor.params.map((param) => (
                      <EffectParamControl
                        key={param.key}
                        descriptor={descriptor}
                        param={param}
                        value={effect.params[param.key] ?? param.defaultValue}
                        effect={effect}
                        {...(project === undefined ? {} : { project })}
                        objectId={object.id}
                        playheadUs={playheadUs}
                        onDispatch={onDispatch}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}

export function EffectsSection({
  object,
  project,
  open,
  onToggle,
  playheadUs,
  onDispatch,
}: {
  readonly object: VisualObjectV1;
  readonly project?: Pick<JoyProjectV1, 'propertyAnimations'>;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly playheadUs: number;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}) {
  const effects = object.effects ?? [];
  const [draggedEffectId, setDraggedEffectId] = useState<string | null>(null);

  return (
    <SectionAccordion title="Effects" open={open} onOpenChange={onToggle}>
      {open && effects.length === 0 && (
        <div className="inspector-empty-state" role="status">
          <strong>No effects applied</strong>
        </div>
      )}
      {open && effects.length > 0 && (
        <ul className="inspector-effects-list">
          {effects.map((effect, index) => {
            const descriptor = effectRegistry.getEffect(effect.effectId);
            const label = descriptor?.label ?? effect.effectId;
            return (
              <li
                key={effect.id}
                className="inspector-effect-item"
                data-effect-instance-id={effect.id}
                data-effect-id={effect.effectId}
                onDragOver={(event) => {
                  if (draggedEffectId !== null && draggedEffectId !== effect.id) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                  }
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const effectInstanceId =
                    draggedEffectId ??
                    event.dataTransfer.getData('application/x-joy-effect-instance');
                  if (effectInstanceId === '' || effectInstanceId === effect.id) return;
                  const movedEffect = effects.find((item) => item.id === effectInstanceId);
                  if (movedEffect === undefined) return;
                  const movedLabel =
                    effectRegistry.getEffect(movedEffect.effectId)?.label ?? movedEffect.effectId;
                  onDispatch(
                    effectReorderTransaction(object.id, effectInstanceId, index, movedLabel),
                  );
                  setDraggedEffectId(null);
                }}
              >
                <div className="inspector-effect-header">
                  <button
                    type="button"
                    className="icon-button inspector-effect-drag"
                    aria-label={`Reorder ${label}`}
                    title="Drag to reorder"
                    data-drag-handle
                    draggable
                    onDragStart={(event) => {
                      setDraggedEffectId(effect.id);
                      event.dataTransfer.setData('application/x-joy-effect-instance', effect.id);
                      event.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragEnd={() => setDraggedEffectId(null)}
                  >
                    <GripIcon />
                  </button>
                  <span className="inspector-effect-label" title={effect.effectId}>
                    {label}
                  </span>
                  <div className="inspector-effect-actions">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${label} up`}
                      title="Move up"
                      disabled={index === 0}
                      onClick={() => {
                        onDispatch(
                          effectReorderTransaction(object.id, effect.id, index - 1, label),
                        );
                      }}
                    >
                      <ChevronUpIcon />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${label} down`}
                      title="Move down"
                      disabled={index === effects.length - 1}
                      onClick={() => {
                        onDispatch(
                          effectReorderTransaction(object.id, effect.id, index + 1, label),
                        );
                      }}
                    >
                      <ChevronDownIcon />
                    </button>
                    <button
                      type="button"
                      className="icon-button icon-button-labeled"
                      aria-pressed={effect.enabled}
                      onClick={() => {
                        onDispatch({
                          label: `${effect.enabled ? 'Disable' : 'Enable'} ${label}`,
                          commands: [
                            {
                              type: 'effect.toggle',
                              payload: {
                                objectId: object.id,
                                effectInstanceId: effect.id,
                                enabled: !effect.enabled,
                              },
                            },
                          ],
                        });
                      }}
                    >
                      {effect.enabled ? 'On' : 'Off'}
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Remove ${label}`}
                      title="Remove"
                      onClick={() => {
                        onDispatch({
                          label: `Remove ${label}`,
                          commands: [
                            {
                              type: 'effect.remove',
                              payload: {
                                objectId: object.id,
                                effectInstanceId: effect.id,
                              },
                            },
                          ],
                        });
                      }}
                    >
                      <TrashIcon />
                    </button>
                  </div>
                </div>
                {descriptor && (
                  <div className="inspector-effect-params">
                    {descriptor.params.map((param) => (
                      <EffectParamControl
                        key={param.key}
                        descriptor={descriptor}
                        param={param}
                        value={effect.params[param.key] ?? param.defaultValue}
                        effect={effect}
                        {...(project === undefined ? {} : { project })}
                        objectId={object.id}
                        playheadUs={playheadUs}
                        onDispatch={onDispatch}
                      />
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SectionAccordion>
  );
}

function EffectParamControl({
  descriptor,
  param,
  value,
  effect,
  project,
  objectId,
  playheadUs,
  onDispatch,
}: {
  readonly descriptor: EffectDescriptor;
  readonly param: EffectDescriptor['params'][number];
  readonly value: unknown;
  readonly effect: NonNullable<VisualObjectV1['effects']>[number];
  readonly project?: Pick<JoyProjectV1, 'propertyAnimations'>;
  readonly objectId: string;
  readonly playheadUs: number;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}) {
  const label = descriptor.id;
  const setValue = (next: unknown) => {
    onDispatch({
      label: `Set ${param.label} on ${label}`,
      commands: [
        {
          type: 'effect.setParam',
          payload: {
            objectId,
            effectInstanceId: effect.id,
            paramKey: param.key,
            value: next as never,
          },
        },
      ],
    });
  };

  if (param.type === 'number')
    return (
      <EffectNumericParamControl
        descriptor={descriptor}
        param={param}
        value={typeof value === 'number' ? value : (param.defaultValue as number)}
        effect={effect}
        {...(project === undefined ? {} : { project })}
        objectId={objectId}
        playheadUs={playheadUs}
        onDispatch={onDispatch}
      />
    );

  if (param.type === 'vector2') return null;

  if (param.type === 'boolean') {
    const boolValue = typeof value === 'boolean' ? value : (param.defaultValue as boolean);
    return (
      <div className="inspector-grid-row-plain">
        <label>{param.label}</label>
        <button
          type="button"
          className="icon-button icon-button-labeled"
          aria-pressed={boolValue}
          onClick={() => setValue(!boolValue)}
        >
          {boolValue ? 'On' : 'Off'}
        </button>
      </div>
    );
  }

  if (param.type === 'enum' && param.options) {
    const strValue = typeof value === 'string' ? value : String(param.defaultValue);
    return (
      <div className="inspector-grid-row-plain">
        <label>{param.label}</label>
        <select value={strValue} onChange={(e) => setValue(e.currentTarget.value)}>
          {param.options.map((opt) => (
            <option key={String(opt.value)} value={String(opt.value)}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
    );
  }

  if (param.type === 'color') {
    const strValue = typeof value === 'string' ? value : (param.defaultValue as string);
    return (
      <div className="inspector-grid-row-plain">
        <label>{param.label}</label>
        <div className="inspector-grid-wide">
          <ColorSwatchPicker label={param.label} value={strValue} onChange={setValue} />
        </div>
      </div>
    );
  }

  return null;
}

function EffectNumericParamControl({
  descriptor,
  param,
  value,
  effect,
  project,
  objectId,
  playheadUs,
  onDispatch,
}: {
  readonly descriptor: EffectDescriptor;
  readonly param: EffectDescriptor['params'][number];
  readonly value: number;
  readonly effect: NonNullable<VisualObjectV1['effects']>[number];
  readonly project?: Pick<JoyProjectV1, 'propertyAnimations'>;
  readonly objectId: string;
  readonly playheadUs: number;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}) {
  const binding: PropertyBindingV2 = {
    ownerKind: 'object-effect',
    ownerId: effect.id,
    propertyId: param.key,
    timeDomain: 'composition',
  };
  const animation = project?.propertyAnimations?.[canonicalBindingKey(binding)];
  const v2Curve = animation?.value.kind === 'scalar' ? animation.value.curve : undefined;
  const legacyCurve = effect.animations?.[param.key];
  const curve = v2Curve ?? legacyCurve;
  const animated = curve !== undefined;
  const keyed = animated && hasKeyframeAtCurve(curve, playheadUs);
  const sourceValue = animated ? sampleCurve(curve, playheadUs) : value;
  const [previewValue, setPreviewValue] = useState(sourceValue);
  useEffect(() => setPreviewValue(sourceValue), [sourceValue]);
  const replaceCurve = (next: ReturnType<typeof setKeyframe>, label: string) =>
    onDispatch({
      label,
      commands: [
        {
          type: 'propertyAnimation.replace',
          payload: { binding, value: { kind: 'scalar', curve: next } },
        },
      ],
    });
  const setPropertyKey = (keyframe: Parameters<typeof setKeyframe>[1], label: string) => {
    if (v2Curve === undefined && legacyCurve === undefined) {
      onDispatch({
        label,
        commands: [
          {
            type: 'propertyAnimation.enable',
            payload: {
              animation: {
                binding,
                value: { kind: 'scalar', curve: { keyframes: [keyframe] } },
              },
            },
          },
        ],
      });
      return;
    }
    onDispatch({
      label,
      commands: [
        {
          type: 'propertyAnimation.setKey',
          payload: { binding, key: { kind: 'scalar', keyframe } },
        },
      ],
    });
  };
  const removePropertyKey = (timeUs: number, next: ReturnType<typeof setKeyframe> | undefined) => {
    if (next === undefined) {
      onDispatch({
        label: `Remove ${param.label} keyframe`,
        commands: [{ type: 'propertyAnimation.removeKey', payload: { binding, timeUs } }],
      });
      return;
    }
    replaceCurve(next, `Remove ${param.label} keyframe`);
  };
  const commitValue = (next: number) => {
    if (animated) {
      const keyframe = { timeUs: playheadUs, value: next, interpolation: 'linear' as const };
      setPropertyKey(keyframe, `Set ${param.label} on ${descriptor.label}`);
      return;
    }
    onDispatch({
      label: `Set ${param.label} on ${descriptor.label}`,
      commands: [
        {
          type: 'effect.setParam',
          payload: { objectId, effectInstanceId: effect.id, paramKey: param.key, value: next },
        },
      ],
    });
  };
  const adapter = useTransientPropertyControl(
    {
      read: () => previewValue,
      preview: setPreviewValue,
      restore: setPreviewValue,
      commit: ({ next }) => commitValue(next),
    },
    `Set ${param.label} on ${descriptor.label}`,
  );
  const controlId = `effect-${effect.id}-${param.key}`;
  return (
    <PropertyRow
      layout="grid"
      label={param.label}
      controlId={controlId}
      onReset={() => commitValue(param.defaultValue as number)}
      {...(param.animatable
        ? {
            onToggleAnimation: () => {
              if (keyed) {
                const next = removeKeyframe(curve!, playheadUs);
                removePropertyKey(playheadUs, next);
              } else {
                const keyframe = {
                  timeUs: playheadUs,
                  value: previewValue,
                  interpolation: 'linear' as const,
                };
                setPropertyKey(keyframe, `Add ${param.label} keyframe`);
              }
            },
            animationState: keyed
              ? ('keyed' as const)
              : animated
                ? ('between' as const)
                : ('none' as const),
          }
        : {})}
    >
      <div className="inspector-prop-row">
        <div
          className={`inspector-grid-value${param.unit !== undefined && param.unit !== '' ? ' has-unit' : ''}`}
        >
          <NumericPropertyControl
            id={controlId}
            value={previewValue}
            adapter={adapter}
            ariaLabel={`${param.label} value`}
            min={param.min}
            max={param.max}
            step={param.step}
            scrub
          />
          {param.unit !== undefined && param.unit !== '' && (
            <span className="inspector-unit">{param.unit}</span>
          )}
        </div>
        <SliderPropertyControl
          value={previewValue}
          adapter={adapter}
          ariaLabel={param.label}
          min={param.min ?? -1}
          max={param.max ?? 1}
          step={param.step ?? 0.01}
        />
      </div>
    </PropertyRow>
  );
}

export function formatInspectorSpeedRate(rate: number): string {
  const magnitude = Math.abs(rate);
  const rounded = Math.round(magnitude * 100) / 100;
  return `${rate < 0 ? '−' : ''}${rounded}×`;
}

/**
 * Selected-clip speed controls. The Inspector deliberately requests semantic
 * changes through `onChange`; the timeline integration owns undoable edits.
 */
export function SpeedSection({
  open,
  onToggle,
  clipId,
  clipLabel,
  isStaticDurationOnly = false,
  speed,
  onChange,
}: {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly clipId: string;
  readonly clipLabel?: string | undefined;
  readonly isStaticDurationOnly?: boolean | undefined;
  readonly speed: InspectorClipSpeed;
  readonly onChange?: ((change: InspectorSpeedChange, label: string) => void) | undefined;
}) {
  const displayLabel =
    clipLabel !== undefined && clipLabel.trim().length > 0 ? clipLabel.trim() : clipId;
  const frozen = speed.rate === 0;
  const toolContext = useContext(EditorPanelContext);
  const stretching = toolContext?.editTool === 'rate-stretch';
  const [curveMode, setCurveMode] = useState(false);
  const placement = useMemo(
    () => speed.curveClip && editableSpeedPlacement(speed.curveClip, speed.curveAsset),
    [speed.curveClip, speed.curveAsset],
  );
  const showCurve = speed.authored || (curveMode && placement !== undefined);
  const canChange = onChange !== undefined && !frozen;
  const supportsReverse = speed.supportsReverse === true;
  const rate = frozen ? 0 : (validInspectorSpeedRate(speed.rate, supportsReverse) ?? 1);
  const remapDurationUs = Math.max(1, speed.durationUs ?? 1_000_000);
  const remapStartUs = speed.timeRemap?.keyframes[0]?.sourceTimeUs ?? speed.sourceInUs ?? 0;
  const remapEndUs =
    speed.timeRemap?.keyframes.at(-1)?.sourceTimeUs ??
    Math.max(0, remapStartUs + Math.round(remapDurationUs * rate));
  const formatSeconds = (microseconds: number) => {
    const whole = Math.floor(microseconds / 1_000_000);
    const fraction = String(microseconds % 1_000_000)
      .padStart(6, '0')
      .replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : String(whole);
  };
  const parseSeconds = (value: string): number | undefined => {
    if (!/^(?:\d{1,10}(?:\.\d{0,6})?|\.\d{1,6})$/.test(value)) return;
    const [whole, fraction = ''] = value.split('.');
    const microseconds = BigInt(whole!) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
    return microseconds <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(microseconds) : undefined;
  };
  const [draftRemapStartUs, setDraftRemapStartUs] = useState(formatSeconds(remapStartUs));
  const [draftRemapEndUs, setDraftRemapEndUs] = useState(formatSeconds(remapEndUs));
  const [remapError, setRemapError] = useState<string | undefined>();
  const rateInputMin = supportsReverse ? -MAX_INSPECTOR_SPEED_RATE : MIN_INSPECTOR_SPEED_RATE;
  const rateInputMax = MAX_INSPECTOR_SPEED_RATE;
  const rateControlId = `insp-speed-rate-${clipId}`;
  const rateOutputId = `${rateControlId}-value`;
  const [draftRate, setDraftRate] = useState(String(rate));
  const [sliderRate, setSliderRate] = useState<number>();
  const [rateError, setRateError] = useState<string | undefined>();
  const rateCommittedRef = useRef(false);
  const rateEscapeRef = useRef(false);
  const scrubDirectionRef = useRef(1);
  const [accordionPitchPolicy, setAccordionPitchPolicy] =
    useState<RetimePitchPolicy>('preserve-pitch');
  const [accordionPresetId, setAccordionPresetId] = useState<RetimeCurvePresetId>('constant');
  const [accordionPoints, setAccordionPoints] = useState<readonly SpeedCurveControlPoint[]>([
    { normalizedTime: 0, speedMultiplier: 1, easing: 'linear' },
    { normalizedTime: 1, speedMultiplier: 1, easing: 'linear' },
  ]);

  useEffect(() => {
    setAccordionPitchPolicy('preserve-pitch');
    setAccordionPresetId('constant');
    setAccordionPoints([
      { normalizedTime: 0, speedMultiplier: 1, easing: 'linear' },
      { normalizedTime: 1, speedMultiplier: 1, easing: 'linear' },
    ]);
  }, [clipId]);

  const sourceSpanUs = Math.max(1, Math.round(remapDurationUs * Math.max(0.1, Math.abs(rate))));
  const speedAccordionValue: SpeedTimeAccordionValue = {
    clipId,
    sourceSpanUs,
    mode: showCurve || curveMode ? 'curve' : 'constant',
    direction: rate < 0 ? 'reverse' : 'forward',
    speedMultiplier: Math.abs(rate),
    targetDurationUs: remapDurationUs,
    pitchPolicy: accordionPitchPolicy,
    presetId: accordionPresetId,
    points: accordionPoints,
    audioPitchQualified: true,
    rateStretchActive: stretching,
  };

  const handleSpeedAccordionCommit = (next: SpeedTimeAccordionValue, label: string) => {
    setAccordionPitchPolicy(next.pitchPolicy);
    setAccordionPresetId(next.presetId);
    setAccordionPoints(next.points);
    if (next.mode !== speedAccordionValue.mode) {
      if (next.mode === 'curve') {
        setCurveMode(true);
      } else {
        if (speed.authored) onChange?.({ restoreConstant: true }, 'Restore constant speed');
        setCurveMode(false);
      }
      return;
    }
    const nextDirectionSign = next.direction === 'reverse' ? -1 : 1;
    const nextSignedRate = nextDirectionSign * Math.abs(next.speedMultiplier);
    if (Math.abs(nextSignedRate - rate) > 1e-6) {
      const valid = validInspectorSpeedRate(nextSignedRate, supportsReverse);
      if (valid !== undefined) {
        onChange?.({ rate: valid }, label);
      }
    }
  };

  useEffect(() => {
    rateCommittedRef.current = false;
    setSliderRate(undefined);
    setDraftRate(String(rate));
    setRateError(undefined);
    setDraftRemapStartUs(formatSeconds(remapStartUs));
    setDraftRemapEndUs(formatSeconds(remapEndUs));
    setRemapError(undefined);
  }, [clipId, rate, remapStartUs, remapEndUs]);

  const requestRate = (next: number) => {
    const valid = validInspectorSpeedRate(next, supportsReverse);
    if (valid === undefined) {
      setRateError(
        `Enter a rate from ${supportsReverse ? '−' : ''}${MIN_INSPECTOR_SPEED_RATE}× to ${MAX_INSPECTOR_SPEED_RATE}×.`,
      );
      return;
    }
    rateCommittedRef.current = true;
    setRateError(undefined);
    setDraftRate(String(valid));
    onChange?.({ rate: valid }, `Speed ${displayLabel} → ${formatInspectorSpeedRate(valid)}`);
  };

  const commitDraftRate = () => {
    if (rateEscapeRef.current) {
      rateEscapeRef.current = false;
      return;
    }
    if (rateCommittedRef.current) return;
    const next = Number(draftRate);
    const valid = validInspectorSpeedRate(next, supportsReverse);
    if (valid === undefined) {
      setRateError(
        `Enter a rate from ${supportsReverse ? '−' : ''}${MIN_INSPECTOR_SPEED_RATE}× to ${MAX_INSPECTOR_SPEED_RATE}×.`,
      );
      return;
    }
    rateCommittedRef.current = true;
    requestRate(valid);
  };

  const rateAdapter = useTransientPropertyControl(
    {
      read: () => Number(draftRate),
      preview: (next) => setDraftRate(String(next)),
      restore: (previous) => setDraftRate(String(previous)),
      commit: ({ next }) => {
        const valid = validInspectorSpeedRate(next, supportsReverse);
        if (valid === undefined) return;
        rateCommittedRef.current = true;
        requestRate(valid);
      },
    },
    `Speed ${displayLabel}`,
  );
  const rateScrub = useNumberScrub({
    value: Number(draftRate),
    adapter: rateAdapter,
    min: rateInputMin,
    max: rateInputMax,
    step: 0.05,
    disabled: !canChange,
    normalize: (next) => {
      const direction = scrubDirectionRef.current;
      return direction < 0
        ? Math.min(-MIN_INSPECTOR_SPEED_RATE, next)
        : Math.max(MIN_INSPECTOR_SPEED_RATE, next);
    },
  });

  const requestTimeRemap = () => {
    const start = parseSeconds(draftRemapStartUs);
    const end = parseSeconds(draftRemapEndUs);
    if (start === undefined || end === undefined) {
      setRemapError('Enter non-negative seconds with up to six decimal places.');
      return;
    }
    setRemapError(undefined);
    onChange?.(
      {
        timeRemap: {
          version: 2,
          direction: end >= start ? 'forward' : 'reverse',
          keyframes: [
            { timeUs: 0, sourceTimeUs: start, interpolation: 'linear' },
            { timeUs: remapDurationUs, sourceTimeUs: end, interpolation: 'linear' },
          ],
        },
      },
      `Remap source time for ${displayLabel}`,
    );
  };

  const remapStartAdapter = useTransientPropertyControl(
    {
      read: () => Number(draftRemapStartUs),
      preview: (next) =>
        setDraftRemapStartUs(
          formatSeconds(
            Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(next * 1_000_000))),
          ),
        ),
      restore: (previous) => setDraftRemapStartUs(String(previous)),
      commit: () => undefined,
    },
    `Draft remap start for ${clipId}`,
  );
  const remapEndAdapter = useTransientPropertyControl(
    {
      read: () => Number(draftRemapEndUs),
      preview: (next) =>
        setDraftRemapEndUs(
          formatSeconds(
            Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(next * 1_000_000))),
          ),
        ),
      restore: (previous) => setDraftRemapEndUs(String(previous)),
      commit: () => undefined,
    },
    `Draft remap end for ${clipId}`,
  );
  const remapStartScrub = useNumberScrub({
    value: Number(draftRemapStartUs),
    adapter: remapStartAdapter,
    min: 0,
    max: Number.MAX_SAFE_INTEGER / 1_000_000,
    step: 0.000001,
    disabled: !canChange,
    normalize: (next) =>
      Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(next * 1_000_000))) / 1_000_000,
  });
  const remapEndScrub = useNumberScrub({
    value: Number(draftRemapEndUs),
    adapter: remapEndAdapter,
    min: 0,
    max: Number.MAX_SAFE_INTEGER / 1_000_000,
    step: 0.000001,
    disabled: !canChange,
    normalize: (next) =>
      Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(next * 1_000_000))) / 1_000_000,
  });

  return (
    <section className="inspector-section inspector-speed-section" aria-label="Speed">
      <button
        type="button"
        className="inspector-section-toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <svg
          className="section-accordion-chevron"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          aria-hidden="true"
          focusable="false"
        >
          <path d="m5 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        <h3>Speed &amp; Time</h3>
        {speed.durationUs !== undefined && (
          <span className="inspector-speed-value">
            {speed.timeRemap || isStaticDurationOnly ? '' : formatInspectorSpeedRate(rate) + ' · '}
            {formatDuration(speed.durationUs)}
          </span>
        )}
      </button>
      {open && !isStaticDurationOnly && (placement || speed.authored) && (
        <div className="inspector-speed-presets" role="group" aria-label="Speed mode">
          <button
            type="button"
            className="inspector-speed-preset"
            disabled={
              speed.authored && (!canChange || !placement || !canRestoreConstant(placement))
            }
            aria-pressed={!showCurve}
            onClick={() => {
              if (speed.authored) onChange?.({ restoreConstant: true }, 'Restore constant speed');
              setCurveMode(false);
            }}
          >
            Constant
          </button>
          <button
            type="button"
            className="inspector-speed-preset"
            aria-pressed={!!showCurve}
            onClick={() => setCurveMode(true)}
          >
            Curve
          </button>
        </div>
      )}
      {open && !isStaticDurationOnly && !placement && !speed.authored && (
        <p className="inspector-speed-support-note">
          Speed curves require a supported video with verified source timing.
        </p>
      )}
      {open &&
        !isStaticDurationOnly &&
        showCurve &&
        (placement ? (
          <SpeedCurveEditor
            placement={placement}
            disabled={!canChange}
            {...(speed.playheadUs === undefined ? {} : { playheadUs: speed.playheadUs })}
            onCommit={(placement) => onChange?.({ placement }, 'Edit speed curve')}
          />
        ) : (
          <p className="inspector-speed-support-note">
            This curve is read-only for the current selection.
          </p>
        ))}
      {open && !isStaticDurationOnly && placement && toolContext?.setEditTool && (
        <button
          type="button"
          className="inspector-speed-preset"
          aria-pressed={stretching}
          aria-keyshortcuts="R"
          onClick={() => toolContext.setEditTool?.(stretching ? undefined : 'rate-stretch')}
        >
          Stretch on timeline (R)
        </button>
      )}
      {open && (isStaticDurationOnly || !showCurve) && (
        <>
          {!isStaticDurationOnly && frozen && (
            <p className="inspector-speed-support-note" role="status">
              This is a freeze frame. Speed changes are read-only; use Undo to restore its source
              motion.
            </p>
          )}
          {!isStaticDurationOnly && (
            <div className="inspector-speed-control">
              <span className="inspector-speed-label">Direction</span>
              <div className="inspector-speed-presets" role="group" aria-label="Playback direction">
                <button
                  type="button"
                  className="inspector-speed-preset"
                  aria-pressed={rate >= 0}
                  disabled={!canChange}
                  onClick={() => requestRate(Math.abs(rate))}
                >
                  Forward
                </button>
                <button
                  type="button"
                  className="inspector-speed-preset inspector-speed-reverse"
                  aria-label="Set speed to reverse"
                  aria-pressed={rate < 0}
                  aria-description={
                    supportsReverse
                      ? 'Program Monitor reverse preview is silent; export reverses audio.'
                      : undefined
                  }
                  disabled={!canChange || !supportsReverse}
                  title={
                    supportsReverse ? 'Play backwards' : 'Reverse is unavailable for this clip'
                  }
                  onClick={() => requestRate(-Math.abs(rate))}
                >
                  Reverse
                </button>
              </div>
            </div>
          )}

          {!isStaticDurationOnly && !frozen && !speed.timeRemap && (
            <div className="inspector-speed-control">
              <span className="inspector-speed-label">Constant speed</span>
              <input
                aria-label="Speed multiplier"
                type="range"
                min={Math.log(MIN_INSPECTOR_SPEED_RATE)}
                max={Math.log(MAX_INSPECTOR_SPEED_RATE)}
                step="any"
                disabled={!canChange}
                value={Math.log(Math.abs(sliderRate ?? rate))}
                aria-valuetext={formatInspectorSpeedRate(sliderRate ?? rate)}
                onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
                onChange={(event) => {
                  const magnitude = Number(Math.exp(event.currentTarget.valueAsNumber).toFixed(3));
                  setSliderRate(rate < 0 ? -magnitude : magnitude);
                }}
                onPointerCancel={() => setSliderRate(undefined)}
                onPointerUp={() => {
                  if (sliderRate !== undefined && sliderRate !== rate) requestRate(sliderRate);
                  setSliderRate(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    setSliderRate(undefined);
                    return;
                  }
                  const step = {
                    ArrowLeft: -1,
                    ArrowDown: -1,
                    ArrowRight: 1,
                    ArrowUp: 1,
                    PageUp: 10,
                    PageDown: -10,
                    Home: -200,
                    End: 200,
                  }[event.key];
                  if (!step) return;
                  event.preventDefault();
                  event.stopPropagation();
                  requestRate(
                    Math.sign(rate) *
                      Math.max(
                        MIN_INSPECTOR_SPEED_RATE,
                        Math.min(
                          MAX_INSPECTOR_SPEED_RATE,
                          Number((Math.abs(rate) + step * 0.05).toFixed(3)),
                        ),
                      ),
                  );
                }}
              />
              <div className="inspector-grid-row-plain inspector-speed-rate">
                <label htmlFor={rateControlId}>Rate</label>
                <input
                  id={rateControlId}
                  type="number"
                  min={rateInputMin}
                  max={rateInputMax}
                  step={0.05}
                  inputMode="decimal"
                  value={draftRate}
                  disabled={!canChange}
                  style={{ cursor: rateScrub.cursorStyle }}
                  aria-describedby={rateOutputId}
                  onChange={(event) => {
                    rateCommittedRef.current = false;
                    rateEscapeRef.current = false;
                    setDraftRate(event.currentTarget.value);
                    setRateError(undefined);
                  }}
                  onBlur={commitDraftRate}
                  onPointerDown={(event) => {
                    scrubDirectionRef.current = Math.sign(Number(draftRate)) || 1;
                    rateScrub.onPointerDown(event);
                  }}
                  onPointerMove={rateScrub.onPointerMove}
                  onPointerUp={rateScrub.onPointerUp}
                  onPointerCancel={rateScrub.onPointerCancel}
                  onLostPointerCapture={rateScrub.onLostPointerCapture}
                  onClickCapture={rateScrub.onClickCapture}
                  onKeyDown={(event) => {
                    if (rateScrub.onKeyDown(event)) return;
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      rateEscapeRef.current = true;
                      setDraftRate(String(rate));
                      setRateError(undefined);
                    } else if (event.key === 'Enter') {
                      event.preventDefault();
                      commitDraftRate();
                    }
                  }}
                />
                <button
                  type="button"
                  className="icon-button icon-button-labeled inspector-speed-apply"
                  disabled={!canChange}
                  onClick={commitDraftRate}
                >
                  Set rate
                </button>
                <output id={rateOutputId} className="inspector-speed-value" aria-live="polite">
                  {formatInspectorSpeedRate(sliderRate ?? rate)}
                </output>
              </div>
              {rateError !== undefined && (
                <p className="inspector-speed-support-note inspector-speed-error" role="alert">
                  {rateError}
                </p>
              )}
            </div>
          )}

          {speed.durationUs !== undefined && !speed.timeRemap && !frozen && (
            <label className="inspector-speed-duration">
              Duration (s)
              <input
                key={speed.durationUs}
                type="number"
                min="0.000001"
                step="0.000001"
                defaultValue={formatSeconds(speed.durationUs)}
                disabled={!canChange}
                onKeyDown={(event) => {
                  if (event.key === 'Escape')
                    event.currentTarget.value = formatSeconds(remapDurationUs);
                  if (event.key === 'Escape' || event.key === 'Enter') {
                    event.stopPropagation();
                    event.currentTarget.blur();
                  }
                }}
                onBlur={(event) => {
                  const duration = parseSeconds(event.currentTarget.value);
                  event.currentTarget.value = formatSeconds(remapDurationUs);
                  if (!duration) {
                    setRateError('Enter a positive duration in seconds.');
                  } else if (duration !== remapDurationUs) {
                    setRateError(undefined);
                    if (isStaticDurationOnly) {
                      onChange?.(
                        { durationUs: duration },
                        `Duration ${displayLabel} → ${formatDuration(duration)}`,
                      );
                    } else {
                      requestRate((rate * remapDurationUs) / duration);
                    }
                  }
                }}
              />
            </label>
          )}
          {isStaticDurationOnly && rateError !== undefined && (
            <p className="inspector-speed-support-note inspector-speed-error" role="alert">
              {rateError}
            </p>
          )}
          {!isStaticDurationOnly && !speed.timeRemap && (
            <div className="inspector-speed-control">
              <span className="inspector-speed-label">Speed presets</span>
              <div className="inspector-speed-presets" role="group" aria-label="Speed presets">
                {SPEED_RATE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="inspector-speed-preset"
                    aria-label={`Set speed to ${formatInspectorSpeedRate(preset)}`}
                    aria-pressed={Math.abs(rate) === preset}
                    disabled={!canChange}
                    onClick={() => requestRate(rate < 0 ? -preset : preset)}
                  >
                    {formatInspectorSpeedRate(preset)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {!isStaticDurationOnly && (
            <div className="inspector-speed-control" aria-label="Time remap">
              <span className="inspector-speed-label">Time remap</span>
              <div className="inspector-grid-row-plain">
                <label htmlFor={`insp-remap-start-${clipId}`}>Start source (seconds)</label>
                <input
                  id={`insp-remap-start-${clipId}`}
                  type="number"
                  min={0}
                  step={0.000001}
                  value={draftRemapStartUs}
                  disabled={!canChange}
                  style={{ cursor: remapStartScrub.cursorStyle }}
                  onChange={(event) => setDraftRemapStartUs(event.currentTarget.value)}
                  onPointerDown={remapStartScrub.onPointerDown}
                  onPointerMove={remapStartScrub.onPointerMove}
                  onPointerUp={remapStartScrub.onPointerUp}
                  onPointerCancel={remapStartScrub.onPointerCancel}
                  onLostPointerCapture={remapStartScrub.onLostPointerCapture}
                  onClickCapture={remapStartScrub.onClickCapture}
                  onKeyDown={remapStartScrub.onKeyDown}
                />
              </div>
              <div className="inspector-grid-row-plain">
                <label htmlFor={`insp-remap-end-${clipId}`}>End source (seconds)</label>
                <input
                  id={`insp-remap-end-${clipId}`}
                  type="number"
                  min={0}
                  step={0.000001}
                  value={draftRemapEndUs}
                  disabled={!canChange}
                  style={{ cursor: remapEndScrub.cursorStyle }}
                  onChange={(event) => setDraftRemapEndUs(event.currentTarget.value)}
                  onPointerDown={remapEndScrub.onPointerDown}
                  onPointerMove={remapEndScrub.onPointerMove}
                  onPointerUp={remapEndScrub.onPointerUp}
                  onPointerCancel={remapEndScrub.onPointerCancel}
                  onLostPointerCapture={remapEndScrub.onLostPointerCapture}
                  onClickCapture={remapEndScrub.onClickCapture}
                  onKeyDown={remapEndScrub.onKeyDown}
                />
              </div>
              <div className="inspector-speed-actions">
                <button
                  type="button"
                  className="icon-button icon-button-labeled inspector-speed-apply"
                  disabled={!canChange}
                  onClick={requestTimeRemap}
                >
                  {speed.timeRemap === undefined ? 'Set source range' : 'Update source range'}
                </button>
                {speed.timeRemap !== undefined && (
                  <button
                    type="button"
                    className="icon-button icon-button-labeled inspector-speed-apply"
                    disabled={!canChange}
                    onClick={() =>
                      onChange?.({ timeRemap: undefined }, `Clear time remap for ${displayLabel}`)
                    }
                  >
                    Clear source range
                  </button>
                )}
              </div>
              {remapError !== undefined && (
                <p className="inspector-speed-support-note inspector-speed-error" role="alert">
                  {remapError}
                </p>
              )}
            </div>
          )}
        </>
      )}
      {open && !frozen && !isStaticDurationOnly && (
        <SpeedTimeAccordion
          value={speedAccordionValue}
          onCommit={handleSpeedAccordionCommit}
          {...(toolContext?.setEditTool === undefined
            ? {}
            : {
                onToggleRateStretch: (active: boolean) =>
                  toolContext.setEditTool?.(active ? 'rate-stretch' : undefined),
              })}
        />
      )}
    </section>
  );
}

function AudioNumericControl({
  id,
  clipId,
  property,
  value,
  dispatch,
}: {
  readonly id: 'insp-gain' | 'insp-pan';
  readonly clipId: string;
  readonly property: 'gain' | 'pan';
  readonly value: number;
  readonly dispatch: (command: AudioCommand, label: string) => void;
}) {
  const min = property === 'gain' ? 0 : -1;
  const max = property === 'gain' ? 2 : 1;
  const [previewValue, setPreviewValue] = useState(value);
  useEffect(() => setPreviewValue(value), [value]);
  const normalize = (next: number) => Math.round(Math.min(max, Math.max(min, next)) * 100) / 100;
  const adapter = useTransientPropertyControl(
    {
      read: () => previewValue,
      preview: (next) => setPreviewValue(normalize(next)),
      restore: setPreviewValue,
      commit: ({ next }) =>
        dispatch(
          property === 'gain'
            ? { type: 'audioClip.setGain', payload: { clipId, gain: normalize(next) } }
            : { type: 'audioClip.setPan', payload: { clipId, pan: normalize(next) } },
          `${property === 'gain' ? 'Gain' : 'Pan'} ${clipId}`,
        ),
    },
    `${property} ${clipId}`,
  );
  const scrub = useNumberScrub({ value: previewValue, adapter, min, max, step: 0.01, normalize });

  return (
    <input
      id={id}
      type="number"
      min={min}
      max={max}
      step={0.01}
      value={round(previewValue)}
      style={{ cursor: scrub.cursorStyle }}
      onChange={(event) => {
        const next = event.currentTarget.valueAsNumber;
        if (!Number.isFinite(next)) return;
        adapter.begin();
        adapter.preview(next);
      }}
      onBlur={() => adapter.commit()}
      onPointerDown={scrub.onPointerDown}
      onPointerMove={scrub.onPointerMove}
      onPointerUp={scrub.onPointerUp}
      onPointerCancel={scrub.onPointerCancel}
      onLostPointerCapture={scrub.onLostPointerCapture}
      onClickCapture={scrub.onClickCapture}
      onKeyDown={(event) => {
        if (scrub.onKeyDown(event)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          adapter.cancel();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          adapter.commit();
        }
      }}
    />
  );
}

function AudioSection({
  savedAudioWaveform,
  open,
  onToggle,
  clipId,
  clip,
  dispatch,
  playheadUs,
  project,
  onProjectDispatch,
  trackId,
  dspItems,
  onOpenMixerRoute,
}: {
  readonly savedAudioWaveform?: React.ReactNode;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly clipId: string;
  readonly clip: {
    readonly gain: number;
    readonly pan: number;
    readonly mute: boolean;
    readonly solo: boolean;
    readonly fadeInUs?: number;
    readonly fadeOutUs?: number;
  };
  readonly dispatch: (command: AudioCommand, label: string) => void;
  readonly playheadUs: number;
  readonly project?: Pick<JoyProjectV1, 'propertyAnimations'>;
  readonly onProjectDispatch?: (transaction: VisualObjectTransaction) => void;
  readonly trackId?: string;
  readonly dspItems?: readonly ClipAudioDspDescriptor[];
  readonly onOpenMixerRoute?: (intent: MixerRouteIntent) => void;
}) {
  const audioSummary = buildClipAudioReceiverSummary({
    clipId,
    ...(trackId === undefined ? {} : { trackId }),
    ...(clip.fadeInUs === undefined ? {} : { fadeInUs: clip.fadeInUs }),
    ...(clip.fadeOutUs === undefined ? {} : { fadeOutUs: clip.fadeOutUs }),
    ...(dspItems === undefined ? {} : { dspItems }),
  });
  const keyframe = (propertyId: 'gain' | 'pan' | 'mute', value: number | boolean) => {
    if (project === undefined || onProjectDispatch === undefined) return {};
    const binding = audioClipPropertyBinding(clipId, propertyId);
    const label =
      propertyId === 'gain' ? 'Clip gain' : propertyId === 'pan' ? 'Clip pan' : 'Clip mute';
    return {
      animationState: audioKeyframeState(project, binding, playheadUs),
      onToggleAnimation: () =>
        onProjectDispatch(audioKeyframeTransaction(project, binding, playheadUs, value, label)),
    };
  };
  return (
    <section className="inspector-section">
      <button
        type="button"
        className="inspector-section-toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <svg
          className="section-accordion-chevron"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          aria-hidden="true"
          focusable="false"
        >
          <path d="m5 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        <h3>Audio</h3>
        <span className="section-accordion-summary">
          {clip.mute ? 'Muted' : `${Math.round(clip.gain * 100)}%`}
        </span>
      </button>
      {open && (
        <>
          {savedAudioWaveform}
          <PropertyRow
            layout="grid"
            label="Volume"
            controlId="insp-gain"
            {...keyframe('gain', clip.gain)}
          >
            <AudioNumericControl
              id="insp-gain"
              clipId={clipId}
              property="gain"
              value={clip.gain}
              dispatch={dispatch}
            />
          </PropertyRow>
          <PropertyRow
            layout="grid"
            label="Pan"
            controlId="insp-pan"
            {...keyframe('pan', clip.pan)}
          >
            <AudioNumericControl
              id="insp-pan"
              clipId={clipId}
              property="pan"
              value={clip.pan}
              dispatch={dispatch}
            />
          </PropertyRow>
          <PropertyRow layout="grid" label="Mute" {...keyframe('mute', clip.mute)}>
            <button
              type="button"
              className="icon-button icon-button-labeled"
              aria-pressed={clip.mute}
              onClick={() =>
                dispatch(
                  { type: 'audioClip.setMute', payload: { clipId, mute: !clip.mute } },
                  `Mute ${clipId}`,
                )
              }
            >
              {clip.mute ? 'Muted' : 'On'}
            </button>
          </PropertyRow>
          <PropertyRow layout="grid" label="Solo">
            <button
              type="button"
              className="icon-button icon-button-labeled"
              aria-pressed={clip.solo}
              onClick={() =>
                dispatch(
                  { type: 'audioClip.setSolo', payload: { clipId, solo: !clip.solo } },
                  `Solo ${clipId}`,
                )
              }
            >
              {clip.solo ? 'Soloed' : 'Off'}
            </button>
          </PropertyRow>
          <div className="inspector-triplet-row" role="group" aria-label="Clip fades and DSP">
            <div className="inspector-black-stat">
              <span>Fade In</span>
              <strong dir="ltr">
                <bdi>{audioSummary.fadeInSec.toFixed(2)}s</bdi>
              </strong>
            </div>
            <div className="inspector-black-stat">
              <span>Fade Out</span>
              <strong dir="ltr">
                <bdi>{audioSummary.fadeOutSec.toFixed(2)}s</bdi>
              </strong>
            </div>
            <div className="inspector-black-stat">
              <span>Clip DSP</span>
              <strong
                dir="ltr"
                data-active-dsp={audioSummary.activeDspCount > 0 ? 'true' : 'false'}
              >
                {audioSummary.activeDspCount > 0 ? `${audioSummary.activeDspCount} Active` : 'Off'}
              </strong>
            </div>
          </div>
          {audioSummary.dspItems.length > 0 && (
            <ul className="inspector-audio-dsp-list" aria-label="Clip audio DSP">
              {audioSummary.dspItems.map((item) => (
                <li
                  key={item.id}
                  data-dsp-id={item.id}
                  data-dsp-available={item.available ? 'true' : 'false'}
                  data-dsp-active={item.isActiveProcessing ? 'true' : 'false'}
                >
                  <span>{item.label}</span>
                  <span>{item.statusText}</span>
                </li>
              ))}
            </ul>
          )}
          {onOpenMixerRoute !== undefined && (
            <div className="inspector-mixer-routes" role="group" aria-label="Mixer routes">
              <button
                type="button"
                className="inspector-animation-action"
                onClick={() => onOpenMixerRoute(createMixerRouteIntent('track-mixer', trackId))}
              >
                Track Mixer
              </button>
              <button
                type="button"
                className="inspector-animation-action"
                onClick={() => onOpenMixerRoute(createMixerRouteIntent('master-mixer'))}
              >
                Master Mixer
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
