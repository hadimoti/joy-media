import { useContext, useMemo, useState } from 'react';
import {
  canonicalBindingKey,
  type JoyProjectV1,
  type Rational,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  compileVisualTransformAnimationEdit,
  isVisualTransformAnimationProperty,
  resolveVisualTransformAnimation,
  sampleVisualTransformAnimation,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { setKeyframe } from '@joy-media/motion-core';
import type { BoundedTimelineViewport } from '@joy-media/timeline-engine';
import { EditorPanelContext } from './editor-panel-context.js';
import { GraphEditor } from './GraphEditor.js';
import { CloseIcon, KeyframeNoneIcon } from './icons.js';
import { projectCompositionFrameRate, snapUsToCanonicalFrame } from './rational-keyframe-time.js';
import {
  buildResolvedTransformPropertyLanes,
  TimelinePropertyLanes,
} from './TimelinePropertyLanes.js';
import {
  currentVisualObjectEditProject,
  visualObjectEditBlockReason,
} from './visual-object-edit-scope.js';
import './TimelineCurvesDrawer.css';

export type TimelineCurvesDrawerMode = 'dopesheet' | 'curves';
export type TimelineCurvesChannel = 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotationDeg' | 'opacity';

export interface TimelineCurvesDrawerProps {
  /** Drawer starts collapsed (zero height) and opens only via explicit toggle or Inspector graph jump. */
  readonly open: boolean;
  readonly mode: TimelineCurvesDrawerMode;
  readonly onModeChange: (mode: TimelineCurvesDrawerMode) => void;
  readonly onClose: () => void;
  readonly object?: VisualObjectV1 | undefined;
  readonly project?: JoyProjectV1 | undefined;
  readonly selectedChannel: TimelineCurvesChannel;
  readonly onSelectedChannelChange: (channel: TimelineCurvesChannel) => void;
  readonly durationUs: number;
  readonly playheadUs: number;
  readonly frameUs: number;
  readonly frameRate?: Rational | undefined;
  readonly sharedViewport?: BoundedTimelineViewport | undefined;
  readonly pixelsPerSecond: number;
  readonly laneWidthPx: number;
  readonly scrollLeft: number;
  readonly viewportWidthPx: number;
  readonly showAnimatedOnly: boolean;
  readonly onShowAnimatedOnlyChange: (next: boolean) => void;
  readonly onSeek: (timeUs: number) => void;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}

const CHANNEL_LABELS: Readonly<Record<TimelineCurvesChannel, string>> = {
  x: 'Position X',
  y: 'Position Y',
  scaleX: 'Scale X',
  scaleY: 'Scale Y',
  rotationDeg: 'Rotation',
  opacity: 'Opacity',
};

const CHANNELS: readonly TimelineCurvesChannel[] = [
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotationDeg',
  'opacity',
];

/**
 * Default-collapsed Properties & Curves receiver (5E.1-05 / 5E.2-04):
 * - Zero height (`return null`) when closed; opens only on explicit toggle or Inspector graph jump.
 * - Keeps selected property/binding, time cursor, and Undo ownership across open/close/resize.
 * - Time-locks Dopesheet (`TimelinePropertyLanes`) and Curves (`GraphEditor`) onto the shared
 *   `BoundedTimelineViewport`.
 * - Offers a real `Add Keyframe` action in no-key state; never shows a misleading graph on
 *   expression/spatial-path/locked properties and never adds an unrequested velocity editor.
 */
export function TimelineCurvesDrawer({
  open,
  mode,
  onModeChange,
  onClose,
  object,
  project,
  selectedChannel,
  onSelectedChannelChange,
  durationUs,
  playheadUs,
  frameUs,
  frameRate,
  sharedViewport,
  pixelsPerSecond,
  laneWidthPx,
  scrollLeft,
  viewportWidthPx,
  showAnimatedOnly,
  onShowAnimatedOnlyChange,
  onSeek,
  onDispatch,
}: TimelineCurvesDrawerProps) {
  const editorContext = useContext(EditorPanelContext);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const effectiveFrameRate = useMemo(
    () => projectCompositionFrameRate(project, frameRate),
    [project, frameRate],
  );

  const lanes = useMemo(
    () => (object !== undefined ? buildResolvedTransformPropertyLanes(object, project) : []),
    [object, project],
  );

  if (!open) return null;

  const ownerLockReason =
    object !== undefined
      ? visualObjectEditBlockReason(editorContext, project, object.id)
      : undefined;
  const activeLane = lanes.find((lane) => lane.property === selectedChannel);
  const blockedReason = ownerLockReason ?? activeLane?.blockedReason;
  const hasActiveCurve = activeLane !== undefined && activeLane.keys.length > 0;

  const handleAddKeyframeAtPlayhead = () => {
    if (object === undefined) return;
    if (blockedReason !== undefined) {
      setActionError(blockedReason);
      return;
    }
    const atUs = snapUsToCanonicalFrame(playheadUs, effectiveFrameRate, durationUs);
    try {
      if (project !== undefined && isVisualTransformAnimationProperty(selectedChannel)) {
        const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
        if (latestProject === undefined) return;
        const resolved = resolveVisualTransformAnimation(latestProject, object.id, selectedChannel);
        const compiled = compileVisualTransformAnimationEdit(
          latestProject,
          object.id,
          selectedChannel,
          {
            kind: 'set',
            timeUs: atUs,
            value: sampleVisualTransformAnimation(resolved, atUs),
            interpolation: 'linear',
          },
        );
        if (compiled.commands.length > 0) {
          onDispatch({
            label: `Keyframe ${selectedChannel}`,
            commands: compiled.commands,
          });
        }
        setActionError(undefined);
        return;
      }
      if (project !== undefined && activeLane?.v2Binding !== undefined) {
        const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
        if (latestProject === undefined) return;
        const entry = latestProject.propertyAnimations?.[canonicalBindingKey(activeLane.v2Binding)];
        if (entry !== undefined && entry.value.kind === 'scalar') {
          onDispatch({
            label: `Keyframe ${selectedChannel}`,
            commands: [
              {
                type: 'propertyAnimation.setKey',
                payload: {
                  binding: entry.binding,
                  key: {
                    kind: 'scalar',
                    keyframe: {
                      timeUs: atUs,
                      value: object.transform[selectedChannel],
                      interpolation: 'linear',
                    },
                  },
                },
              },
            ],
          });
          setActionError(undefined);
          return;
        }
      }
      const nextCurve = setKeyframe(object.animations?.[selectedChannel], {
        timeUs: atUs,
        value: object.transform[selectedChannel],
        interpolation: 'linear',
      });
      onDispatch({
        label: `Keyframe ${selectedChannel}`,
        commands: [
          {
            type: 'object.replaceAnimation',
            payload: { objectId: object.id, property: selectedChannel, curve: nextCurve },
          },
        ],
      });
      setActionError(undefined);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Unable to add keyframe.');
    }
  };

  return (
    <section
      className="timeline-curves-drawer"
      data-testid="timeline-curves-drawer"
      data-drawer-mode={mode}
      data-object-id={object?.id ?? ''}
      data-selected-channel={selectedChannel}
      data-active-key-count={activeLane?.keys.length ?? 0}
      aria-label="Properties and Curves drawer"
    >
      <header className="timeline-curves-drawer-header">
        <div className="timeline-curves-drawer-left">
          <span className="timeline-curves-drawer-title">Curves &amp; Keys</span>
          <div
            className="timeline-curves-mode-group"
            role="tablist"
            aria-label="Keyframe view mode"
          >
            <button
              type="button"
              role="tab"
              data-testid="curves-mode-dopesheet"
              aria-selected={mode === 'dopesheet'}
              className={`timeline-curves-mode-btn${mode === 'dopesheet' ? ' is-active' : ''}`}
              onClick={() => onModeChange('dopesheet')}
            >
              Dopesheet
            </button>
            <button
              type="button"
              role="tab"
              data-testid="curves-mode-curves"
              aria-selected={mode === 'curves'}
              className={`timeline-curves-mode-btn${mode === 'curves' ? ' is-active' : ''}`}
              onClick={() => onModeChange('curves')}
            >
              Curves
            </button>
          </div>
          <select
            data-testid="curves-channel-select"
            aria-label="Animated property channel"
            className="timeline-curves-channel-select"
            value={selectedChannel}
            onChange={(event) =>
              onSelectedChannelChange(event.currentTarget.value as TimelineCurvesChannel)
            }
          >
            {CHANNELS.map((channel) => (
              <option key={channel} value={channel}>
                {CHANNEL_LABELS[channel]}
              </option>
            ))}
          </select>
        </div>

        <div className="timeline-curves-drawer-right">
          {mode === 'dopesheet' && (
            <label className="timeline-curves-checkbox-label">
              <input
                type="checkbox"
                className="timeline-curves-checkbox"
                checked={showAnimatedOnly}
                onChange={(event) => onShowAnimatedOnlyChange(event.currentTarget.checked)}
              />
              Animated only
            </label>
          )}
          <button
            type="button"
            className="timeline-curves-action-btn"
            data-testid="curves-add-keyframe"
            disabled={object === undefined || blockedReason !== undefined}
            title={
              object === undefined
                ? 'Select an animated layer or clip to add keyframes'
                : (blockedReason ?? `Add ${CHANNEL_LABELS[selectedChannel]} keyframe at playhead`)
            }
            onClick={handleAddKeyframeAtPlayhead}
          >
            <KeyframeNoneIcon />
            Add Keyframe
          </button>
          <button
            type="button"
            className="timeline-curves-icon-btn"
            aria-label="Close Properties and Curves drawer"
            title="Close Properties and Curves drawer"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
      </header>

      {actionError !== undefined && (
        <p className="timeline-curves-status" role="status">
          {actionError}
        </p>
      )}

      <div className="timeline-curves-body">
        {object === undefined ? (
          <p className="timeline-curves-status" role="status" data-testid="curves-empty-selection">
            Select an animated layer or clip to edit curves and keyframes.
          </p>
        ) : mode === 'dopesheet' ? (
          <TimelinePropertyLanes
            object={object}
            project={project}
            playheadUs={playheadUs}
            frameUs={frameUs}
            frameRate={effectiveFrameRate}
            durationUs={durationUs}
            sharedViewport={sharedViewport}
            pixelsPerSecond={pixelsPerSecond}
            laneWidthPx={laneWidthPx}
            scrollLeft={scrollLeft}
            viewportWidthPx={viewportWidthPx}
            showAnimatedOnly={showAnimatedOnly}
            onShowAnimatedOnlyChange={onShowAnimatedOnlyChange}
            onSeek={onSeek}
            onDispatch={onDispatch}
          />
        ) : blockedReason !== undefined ? (
          <p className="timeline-curves-status" role="status">
            {blockedReason}
          </p>
        ) : !hasActiveCurve ? (
          <div className="timeline-curves-nokey" data-testid="curves-nokey-state">
            <span>{CHANNEL_LABELS[selectedChannel]} has no keyframes yet.</span>
            <button
              type="button"
              className="timeline-curves-action-btn"
              onClick={handleAddKeyframeAtPlayhead}
            >
              <KeyframeNoneIcon />
              Add Keyframe
            </button>
          </div>
        ) : (
          <GraphEditor
            object={object}
            {...(project === undefined ? {} : { project })}
            frameRate={effectiveFrameRate}
            channel={selectedChannel}
            duration={durationUs}
            playheadUs={playheadUs}
            sharedViewport={sharedViewport}
            onSeek={onSeek}
            onDispatch={onDispatch}
          />
        )}
      </div>
    </section>
  );
}
