import { useContext, useMemo, useState } from 'react';
import {
  canonicalBindingKey,
  type AnimationCurveV1,
  type JoyProjectV1,
  type PropertyBindingV2,
  type Rational,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  boundedTimeToViewportX,
  boundedViewportXToTime,
  type BoundedTimelineViewport,
} from '@joy-media/timeline-engine';
import {
  compileVisualTransformAnimationEdit,
  isVisualTransformAnimationProperty,
  resolveVisualTransformAnimation,
  sampleVisualTransformAnimation,
  VISUAL_INSPECTOR,
  type ResolvedVisualTransformAnimation,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import {
  hasKeyframeAtCurve,
  removeKeyframe,
  sampleCurve,
  setKeyframe,
} from '@joy-media/motion-core';
import { EditorPanelContext } from './editor-panel-context.js';
import { KeyframeActiveIcon, KeyframeNoneIcon, KeyNextIcon, KeyPrevIcon } from './icons.js';
import { objectDisplayLabel } from './object-display-label.js';
import {
  findNextKeyframeUs,
  findPreviousKeyframeUs,
  projectCompositionFrameRate,
  snapUsToCanonicalFrame,
} from './rational-keyframe-time.js';
import {
  currentVisualObjectEditProject,
  visualObjectEditBlockReason,
} from './visual-object-edit-scope.js';

const TRANSFORM_KEYS = ['x', 'y', 'scaleX', 'scaleY', 'rotationDeg', 'opacity'] as const;
type TransformKey = (typeof TRANSFORM_KEYS)[number];

export interface TimelinePropertyKey {
  readonly timeUs: number;
  readonly value: number;
}

export interface TimelinePropertyLane {
  readonly property: TransformKey;
  readonly label: string;
  readonly keys: readonly TimelinePropertyKey[];
  readonly curve?: AnimationCurveV1 | undefined;
  readonly resolved?: ResolvedVisualTransformAnimation | undefined;
  readonly v2Binding?: PropertyBindingV2 | undefined;
  readonly blockedReason?: string | undefined;
}

export function buildLegacyTransformPropertyLanes(
  object: VisualObjectV1,
): readonly TimelinePropertyLane[] {
  return TRANSFORM_KEYS.map((property) => {
    const descriptor = VISUAL_INSPECTOR.find((candidate) => candidate.key === property);
    const curve = object.animations?.[property];
    return {
      property,
      label: descriptor?.label ?? property,
      curve,
      keys: curve?.keyframes.map((key) => ({ timeUs: key.timeUs, value: key.value })) ?? [],
    };
  });
}

/**
 * Resolve every transform lane through the canonical binding-aware V2/legacy resolver
 * shared by Inspector and GraphEditor (5E.1-01). Never shadows V2 curves or crashes on
 * expression/spatial-path ownership; records per-lane refusal reasons cleanly.
 */
export function buildResolvedTransformPropertyLanes(
  object: VisualObjectV1,
  project?: JoyProjectV1,
): readonly TimelinePropertyLane[] {
  if (project === undefined) return buildLegacyTransformPropertyLanes(object);
  return TRANSFORM_KEYS.map((property) => {
    const descriptor = VISUAL_INSPECTOR.find((candidate) => candidate.key === property);
    const label = descriptor?.label ?? property;
    if (isVisualTransformAnimationProperty(property)) {
      try {
        const resolved = resolveVisualTransformAnimation(project, object.id, property);
        const curve = resolved.curve;
        return {
          property,
          label,
          curve,
          resolved,
          keys: curve?.keyframes.map((key) => ({ timeUs: key.timeUs, value: key.value })) ?? [],
        };
      } catch (error) {
        return {
          property,
          label,
          keys: [],
          blockedReason: error instanceof Error ? error.message : 'Animation channel is read-only.',
        };
      }
    }
    if (object.expressions?.[property] !== undefined && object.expressions[property]!.trim() !== '') {
      return {
        property,
        label,
        keys: [],
        blockedReason: `${label} is driven by an expression.`,
      };
    }
    const namespacedBinding: PropertyBindingV2 = {
      ownerKind: 'visual-object',
      ownerId: object.id,
      propertyId: `visual.transform.${property}`,
      timeDomain: 'composition',
    };
    const shortBinding: PropertyBindingV2 = {
      ownerKind: 'visual-object',
      ownerId: object.id,
      propertyId: property,
      timeDomain: 'composition',
    };
    const v2Entry =
      project.propertyAnimations?.[canonicalBindingKey(namespacedBinding)] ??
      project.propertyAnimations?.[canonicalBindingKey(shortBinding)];
    if (v2Entry !== undefined && v2Entry.value.kind === 'scalar') {
      const curve = v2Entry.value.curve;
      return {
        property,
        label,
        curve,
        v2Binding: v2Entry.binding,
        keys: curve.keyframes.map((key) => ({ timeUs: key.timeUs, value: key.value })),
      };
    }
    const curve = object.animations?.[property];
    return {
      property,
      label,
      curve,
      keys: curve?.keyframes.map((key) => ({ timeUs: key.timeUs, value: key.value })) ?? [],
    };
  });
}

/** Returns only keys near the viewport — the lane never maps a full 10k-key curve to DOM. */
export function visiblePropertyKeys(
  keys: readonly TimelinePropertyKey[],
  viewportStartUs: number,
  viewportEndUs: number,
  overscanUs: number,
): readonly TimelinePropertyKey[] {
  const start = Math.max(0, viewportStartUs - overscanUs);
  const end = viewportEndUs + overscanUs;
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (keys[middle]!.timeUs < start) low = middle + 1;
    else high = middle;
  }
  const first = low;
  high = keys.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (keys[middle]!.timeUs <= end) low = middle + 1;
    else high = middle;
  }
  return keys.slice(first, low);
}

function resolveEffectiveFrameRate(
  project: JoyProjectV1 | undefined,
  frameRate: Rational | undefined,
  frameUs: number,
): Rational {
  if (frameRate !== undefined && frameRate.num > 0 && frameRate.den > 0) return frameRate;
  if (project !== undefined) return projectCompositionFrameRate(project, frameRate);
  if (Number.isFinite(frameUs) && frameUs > 0) {
    return projectCompositionFrameRate(undefined, 1_000_000 / frameUs);
  }
  return projectCompositionFrameRate(undefined);
}

export function TimelinePropertyLanes({
  object,
  project,
  playheadUs,
  frameUs,
  frameRate,
  durationUs,
  sharedViewport,
  pixelsPerSecond,
  laneWidthPx,
  scrollLeft,
  viewportWidthPx,
  showAnimatedOnly,
  onShowAnimatedOnlyChange,
  onSeek,
  onDispatch,
}: {
  readonly object: VisualObjectV1;
  readonly project?: JoyProjectV1 | undefined;
  readonly playheadUs: number;
  readonly frameUs: number;
  readonly frameRate?: Rational | undefined;
  readonly durationUs?: number | undefined;
  /** Optional shared bounded timeline viewport so Dopesheet & Graph share exact scroll/zoom transform (5E.1-03). */
  readonly sharedViewport?: BoundedTimelineViewport | undefined;
  readonly pixelsPerSecond: number;
  readonly laneWidthPx: number;
  readonly scrollLeft: number;
  readonly viewportWidthPx: number;
  readonly showAnimatedOnly: boolean;
  readonly onShowAnimatedOnlyChange: (next: boolean) => void;
  readonly onSeek: (timeUs: number) => void;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}) {
  const editorContext = useContext(EditorPanelContext);
  const ownerLockReason = visualObjectEditBlockReason(editorContext, project, object.id);
  const [editError, setEditError] = useState<string | undefined>(undefined);
  const effectiveFrameRate = useMemo(
    () => resolveEffectiveFrameRate(project, frameRate, frameUs),
    [project, frameRate, frameUs],
  );
  const effectiveDurationUs =
    durationUs ??
    sharedViewport?.durationUs ??
    project?.compositions[project.rootCompositionId]?.durationUs;
  const lanes = useMemo(
    () => buildResolvedTransformPropertyLanes(object, project),
    [object, project],
  );
  const objectLabel = objectDisplayLabel(object);
  const visibleLanes = showAnimatedOnly ? lanes.filter((lane) => lane.keys.length > 0) : lanes;
  const viewportStartUs =
    sharedViewport !== undefined
      ? Math.max(0, boundedViewportXToTime(0, sharedViewport))
      : Math.max(0, (scrollLeft / pixelsPerSecond) * 1_000_000);
  const viewportEndUs =
    sharedViewport !== undefined
      ? boundedViewportXToTime(sharedViewport.viewportWidthPx, sharedViewport)
      : ((scrollLeft + viewportWidthPx) / pixelsPerSecond) * 1_000_000;
  const effectiveLaneWidthPx =
    sharedViewport !== undefined ? sharedViewport.viewportWidthPx : laneWidthPx;
  const overscanUs =
    sharedViewport !== undefined
      ? Math.max(1_000_000, (viewportEndUs - viewportStartUs) * 0.4)
      : Math.max(1_000_000, ((viewportWidthPx * 0.4) / pixelsPerSecond) * 1_000_000);

  const dispatchLegacyCurve = (
    property: TransformKey,
    curve: ReturnType<typeof setKeyframe> | undefined,
  ) =>
    onDispatch({
      label: curve === undefined ? `Clear ${property} keyframes` : `Keyframe ${property}`,
      commands: [
        {
          type: 'object.replaceAnimation',
          payload:
            curve === undefined
              ? { objectId: object.id, property }
              : { objectId: object.id, property, curve },
        },
      ],
    });

  const addOrRemove = (lane: TimelinePropertyLane) => {
    if (ownerLockReason !== undefined || lane.blockedReason !== undefined) {
      setEditError(ownerLockReason ?? lane.blockedReason);
      return;
    }
    const atUs = snapUsToCanonicalFrame(playheadUs, effectiveFrameRate, effectiveDurationUs);
    if (project !== undefined && isVisualTransformAnimationProperty(lane.property)) {
      try {
        const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
        if (latestProject === undefined) return;
        const resolved = resolveVisualTransformAnimation(latestProject, object.id, lane.property);
        const hasKey = resolved.curve !== undefined && hasKeyframeAtCurve(resolved.curve, atUs);
        const compiled = compileVisualTransformAnimationEdit(
          latestProject,
          object.id,
          lane.property,
          hasKey
            ? { kind: 'remove', timeUs: atUs }
            : {
                kind: 'set',
                timeUs: atUs,
                value: sampleVisualTransformAnimation(resolved, atUs),
                interpolation: 'linear',
              },
        );
        if (compiled.commands.length > 0) {
          onDispatch({
            label: hasKey ? `Remove ${lane.property} keyframe` : `Keyframe ${lane.property}`,
            commands: compiled.commands,
          });
        }
        setEditError(undefined);
      } catch (error) {
        setEditError(error instanceof Error ? error.message : 'Unable to edit animation channel.');
      }
      return;
    }
    if (project !== undefined && lane.v2Binding !== undefined) {
      try {
        const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
        if (latestProject === undefined) return;
        const latestEntry = latestProject.propertyAnimations?.[canonicalBindingKey(lane.v2Binding)];
        if (latestEntry !== undefined && latestEntry.value.kind === 'scalar') {
          const curve = latestEntry.value.curve;
          const hasKey = hasKeyframeAtCurve(curve, atUs);
          if (hasKey) {
            onDispatch({
              label: `Remove ${lane.property} keyframe`,
              commands: [
                curve.keyframes.length <= 1
                  ? {
                      type: 'propertyAnimation.disable',
                      payload: { binding: latestEntry.binding },
                    }
                  : {
                      type: 'propertyAnimation.removeKey',
                      payload: { binding: latestEntry.binding, timeUs: atUs },
                    },
              ],
            });
          } else {
            onDispatch({
              label: `Keyframe ${lane.property}`,
              commands: [
                {
                  type: 'propertyAnimation.setKey',
                  payload: {
                    binding: latestEntry.binding,
                    key: {
                      kind: 'scalar',
                      keyframe: {
                        timeUs: atUs,
                        value: sampleCurve(curve, atUs),
                        interpolation: 'linear',
                      },
                    },
                  },
                },
              ],
            });
          }
          setEditError(undefined);
          return;
        }
      } catch (error) {
        setEditError(error instanceof Error ? error.message : 'Unable to edit animation channel.');
        return;
      }
    }
    const curve = lane.curve ?? object.animations?.[lane.property];
    if (curve !== undefined && hasKeyframeAtCurve(curve, atUs)) {
      dispatchLegacyCurve(lane.property, removeKeyframe(curve, atUs));
      return;
    }
    const current =
      curve === undefined ? object.transform[lane.property] : sampleCurve(curve, atUs);
    dispatchLegacyCurve(
      lane.property,
      setKeyframe(curve, { timeUs: atUs, value: current, interpolation: 'linear' }),
    );
  };

  const seekKey = (keys: readonly TimelinePropertyKey[], direction: -1 | 1) => {
    const times = keys.map((key) => key.timeUs);
    const target =
      direction < 0
        ? findPreviousKeyframeUs(times, playheadUs)
        : findNextKeyframeUs(times, playheadUs);
    if (target !== undefined) onSeek(target);
  };

  if (visibleLanes.length === 0 && editError === undefined) return null;

  return (
    <section className="timeline-property-lanes" aria-label={`${objectLabel} animated properties`}>
      <header className="timeline-property-lanes-header">
        <div className="timeline-property-lanes-title">
          <strong>Properties</strong>
          <span title={objectLabel}>{objectLabel}</span>
        </div>
        <label className="timeline-property-lanes-filter">
          <input
            type="checkbox"
            checked={showAnimatedOnly}
            onChange={(event) => onShowAnimatedOnlyChange(event.currentTarget.checked)}
          />
          Show animated
        </label>
      </header>
      {editError !== undefined && (
        <p className="timeline-property-lanes-error" role="status">
          {editError}
        </p>
      )}
      {visibleLanes.map((lane) => {
          const curve = lane.curve;
          const atUs = snapUsToCanonicalFrame(playheadUs, effectiveFrameRate, effectiveDurationUs);
          const keyed = curve !== undefined && hasKeyframeAtCurve(curve, atUs);
          const blocked = ownerLockReason ?? lane.blockedReason;
          const keys = visiblePropertyKeys(lane.keys, viewportStartUs, viewportEndUs, overscanUs);
          return (
            <div
              className="timeline-property-lane"
              key={lane.property}
              data-property-lane={lane.property}
              data-animation-authority={
                lane.resolved?.authority.source ?? (lane.v2Binding !== undefined ? 'v2' : undefined)
              }
              data-animation-blocked={blocked !== undefined ? 'true' : undefined}
            >
              <div className="timeline-property-lane-header">
                <span>{lane.label}</span>
                <div role="group" aria-label={`${lane.label} keyframe controls`}>
                  <button
                    type="button"
                    aria-label={`Previous ${lane.label} keyframe`}
                    title={`Previous ${lane.label} keyframe`}
                    onClick={() => seekKey(lane.keys, -1)}
                  >
                    <KeyPrevIcon />
                  </button>
                  <button
                    type="button"
                    aria-label={`${keyed ? 'Remove' : 'Add'} ${lane.label} keyframe`}
                    title={blocked ?? `${keyed ? 'Remove' : 'Add'} ${lane.label} keyframe`}
                    aria-pressed={keyed}
                    disabled={blocked !== undefined}
                    onClick={() => addOrRemove(lane)}
                  >
                    {keyed ? <KeyframeActiveIcon /> : <KeyframeNoneIcon />}
                  </button>
                  <button
                    type="button"
                    aria-label={`Next ${lane.label} keyframe`}
                    title={`Next ${lane.label} keyframe`}
                    onClick={() => seekKey(lane.keys, 1)}
                  >
                    <KeyNextIcon />
                  </button>
                </div>
              </div>
              <div
                className="timeline-property-key-track"
                data-shared-viewport={sharedViewport !== undefined ? 'true' : undefined}
                style={{ minWidth: `${effectiveLaneWidthPx}px` }}
              >
                {keys.map((key) => {
                  const leftPx =
                    sharedViewport !== undefined
                      ? boundedTimeToViewportX(key.timeUs, sharedViewport)
                      : (key.timeUs / 1_000_000) * pixelsPerSecond;
                  return (
                    <button
                      key={key.timeUs}
                      type="button"
                      className="timeline-property-key"
                      data-key-time-us={key.timeUs}
                      aria-label={`${lane.label} keyframe at ${(key.timeUs / 1_000_000).toFixed(3)} seconds`}
                      style={{ left: `${leftPx}px` }}
                      onClick={() => onSeek(key.timeUs)}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}
    </section>
  );
}
