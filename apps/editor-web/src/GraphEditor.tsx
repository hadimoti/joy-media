/**
 * Editable AE-style value graph: drag keys, multi-select, bezier handles,
 * interpolation, and copy/paste via motion-core.
 */

import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnimationCurveV1,
  AnimatablePropertyV1,
  KeyframeInterpolationV1,
  KeyframeV1,
  JoyProjectV1,
  PropertyBindingV2,
  Rational,
  VisualObjectV1,
} from '@joy-media/project-schema';
import {
  findNextKeyframeUs,
  findPreviousKeyframeUs,
  projectCompositionFrameRate,
  snapUsToCanonicalFrame,
} from './rational-keyframe-time.js';
import {
  boundedTimeToViewportX,
  boundedViewportXToTime,
  type BoundedTimelineViewport,
} from '@joy-media/timeline-engine';
import { canonicalBindingKey, frameIndexAtUs, frameStartUs } from '@joy-media/project-schema';
import {
  compileVisualTransformAnimationEdit,
  isVisualTransformAnimationProperty,
  resolveVisualTransformAnimation,
  visualTransformAnimationAuthoritiesEqual,
  type VisualObjectTransaction,
  type VisualTransformAnimationAuthority,
} from '@joy-media/property-system';
import { TransientPropertyInteraction } from './property-interaction.js';
import { EditorPanelContext } from './editor-panel-context.js';
import {
  currentVisualObjectEditProject,
  visualObjectEditBlockReason,
} from './visual-object-edit-scope.js';
import { JOY_COLORS } from './theme.js';
import {
  copySelectedKeyframes as motionCopySelectedKeyframes,
  pasteKeyframesWithPolicy,
  sampleCurve,
  sampleWrappedCurve,
  setKeyframe,
  type KeyframeClipboard,
  type KeyframePasteCollisionPolicy,
} from '@joy-media/motion-core';
import {
  CopyIcon,
  InterpBezierIcon,
  InterpEasedIcon,
  InterpHoldIcon,
  InterpLinearIcon,
  KeyNextIcon,
  KeyPrevIcon,
  PasteIcon,
} from './icons.js';

const LANE_WIDTH = 280;
const GRAPH_HEIGHT = 120;

export type { KeyframePasteCollisionPolicy };

/**
 * Copy ONLY the explicitly selected keyframe indices without grabbing unselected
 * intermediate keyframes (5E.1-04). Delegates to canonical `@joy-media/motion-core`.
 */
export function copySelectedKeyframes(
  curve: AnimationCurveV1,
  selectedIndices: readonly number[],
): KeyframeClipboard | undefined {
  return motionCopySelectedKeyframes(curve, selectedIndices);
}

/**
 * Paste copied keyframes at the canonical playhead frame with an explicit collision policy (5E.1-04).
 * Delegates to `@joy-media/motion-core`'s `pasteKeyframesWithPolicy` using the shared rational grid.
 */
export function pasteSelectedKeyframes(
  curve: AnimationCurveV1,
  clipboard: KeyframeClipboard,
  playheadUs: number,
  frameRate: Rational,
  durationUs: number,
  collisionPolicy: KeyframePasteCollisionPolicy = 'overwrite',
): AnimationCurveV1 {
  return pasteKeyframesWithPolicy(curve, clipboard, playheadUs, {
    collisionPolicy,
    durationUs,
    snapTimeUs: (timeUs) => snapUsToCanonicalFrame(timeUs, frameRate, durationUs),
    nextFrameTimeUs: (timeUs) => frameStartUs(frameIndexAtUs(timeUs, frameRate) + 1, frameRate),
  });
}

let graphClipboard: KeyframeClipboard | undefined;

interface GraphEditorProps {
  readonly object: VisualObjectV1;
  readonly project?: JoyProjectV1;
  readonly frameRate?: Rational;
  readonly channel: AnimatablePropertyV1;
  readonly duration: number;
  readonly playheadUs: number;
  /** Optional shared bounded timeline viewport so Graph & Timeline share exact scroll/zoom transform (5E.1-03). */
  readonly sharedViewport?: BoundedTimelineViewport | undefined;
  readonly pasteCollisionPolicy?: KeyframePasteCollisionPolicy | undefined;
  readonly onSeek: (timeUs: number) => void;
  readonly onDispatch: (transaction: VisualObjectTransaction) => void;
}

function defaultBezier(): NonNullable<KeyframeV1['bezier']> {
  return { x1: 0.42, y1: 0, x2: 0.58, y2: 1 };
}

export function graphKeyDragCurve(
  curve: AnimationCurveV1,
  index: number,
  keyframe: KeyframeV1,
): AnimationCurveV1 {
  return setKeyframe(
    { keyframes: curve.keyframes.filter((_, candidateIndex) => candidateIndex !== index) },
    keyframe,
  );
}

export function graphHandleDragCurve(
  curve: AnimationCurveV1,
  index: number,
  which: 'in' | 'out',
  x: number,
  y: number,
): AnimationCurveV1 | undefined {
  const key = curve.keyframes[index];
  if (
    key === undefined ||
    curve.keyframes[index + 1] === undefined ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  )
    return undefined;
  const bezier = key.bezier ?? defaultBezier();
  const nextX = Math.max(0, Math.min(1, x));
  const nextBezier =
    which === 'out' ? { ...bezier, x1: nextX, y1: y } : { ...bezier, x2: nextX, y2: y };
  return setKeyframe(curve, {
    ...key,
    interpolation: 'bezier',
    bezier: nextBezier,
  });
}

/** Both handles belong to the segment leaving the left key. */
function graphSegment(curve: AnimationCurveV1, index: number, wrapped: boolean) {
  const left = curve.keyframes[index];
  const right = curve.keyframes[index + 1];
  if (left === undefined || right === undefined || right.timeUs <= left.timeUs) return undefined;
  const startValue = wrapped ? ((left.value % 360) + 360) % 360 : left.value;
  const endValue = wrapped ? ((right.value % 360) + 360) % 360 : right.value;
  const delta = endValue - startValue;
  if (delta === 0 || (wrapped && Math.abs(delta) >= 180)) return undefined;
  const handles = left.bezier;
  if (
    wrapped &&
    handles &&
    [handles.y1, handles.y2].some((v) => {
      const value = startValue + delta * v;
      return value < 0 || value >= 360;
    })
  )
    return undefined;
  return { left, right, startValue, delta };
}

/** Compare key semantics, not resolver object identity, across a pointer gesture. */
function sameGraphCurve(left: AnimationCurveV1 | undefined, right: AnimationCurveV1): boolean {
  return (
    left !== undefined &&
    left.keyframes.length === right.keyframes.length &&
    left.keyframes.every((key, index) => {
      const other = right.keyframes[index]!;
      return (
        key.timeUs === other.timeUs &&
        key.value === other.value &&
        key.interpolation === other.interpolation &&
        key.bezier?.x1 === other.bezier?.x1 &&
        key.bezier?.y1 === other.bezier?.y1 &&
        key.bezier?.x2 === other.bezier?.x2 &&
        key.bezier?.y2 === other.bezier?.y2
      );
    })
  );
}

function graphError(error: unknown): string {
  return error instanceof Error ? error.message : 'This animation could not be edited.';
}

interface GraphGestureTarget {
  readonly objectId: string;
  readonly channel: AnimatablePropertyV1;
  readonly authority: VisualTransformAnimationAuthority | undefined;
  readonly v2BindingKey?: string | undefined;
}

interface ResolvedScalarV2Animation {
  readonly binding?: PropertyBindingV2 | undefined;
  readonly bindingKey?: string | undefined;
  readonly curve?: AnimationCurveV1 | undefined;
  readonly error?: string | undefined;
}

/**
 * Resolve non-vector scalar transform channels (e.g. `opacity`) through canonical V2
 * `propertyAnimations` bindings first, blocking expression-owned channels without
 * writing shadow legacy curves (5E.1-01).
 */
function resolveScalarV2Animation(
  project: JoyProjectV1 | undefined,
  object: VisualObjectV1,
  channel: AnimatablePropertyV1,
): ResolvedScalarV2Animation {
  if (project === undefined) return {};
  const liveObject = project.visualObjects[object.id] ?? object;
  const expr = liveObject.expressions?.[channel];
  if (expr !== undefined && expr.trim() !== '') {
    return { error: `${channel} is driven by an expression.` };
  }
  const namespaced: PropertyBindingV2 = {
    ownerKind: 'visual-object',
    ownerId: object.id,
    propertyId: `visual.transform.${channel}`,
    timeDomain: 'composition',
  };
  const short: PropertyBindingV2 = {
    ownerKind: 'visual-object',
    ownerId: object.id,
    propertyId: channel,
    timeDomain: 'composition',
  };
  const namespacedKey = canonicalBindingKey(namespaced);
  const shortKey = canonicalBindingKey(short);
  const entry =
    project.propertyAnimations?.[namespacedKey] ?? project.propertyAnimations?.[shortKey];
  if (entry !== undefined && entry.value.kind === 'scalar') {
    return {
      binding: entry.binding,
      bindingKey: canonicalBindingKey(entry.binding),
      curve: entry.value.curve,
    };
  }
  return {};
}

export { SpatialCanvasEditor, type SpatialCanvasEditorProps } from './SpatialCanvasEditor.js';
export {
  buildDuplicateSpatialCanvasBoard,
  computeSpatialCanvasStaleness,
} from '@joy-media/property-system';

export function GraphEditor({
  object,
  project,
  frameRate,
  channel,
  duration,
  playheadUs,
  sharedViewport,
  pasteCollisionPolicy = 'overwrite',
  onSeek,
  onDispatch,
}: GraphEditorProps) {
  const editorContext = useContext(EditorPanelContext);
  const effectiveFrameRate = useMemo(
    () => projectCompositionFrameRate(project, frameRate),
    [project, frameRate],
  );
  const ownerLockReason = visualObjectEditBlockReason(editorContext, project, object.id);
  const resolution = useMemo(() => {
    if (project === undefined) {
      return {
        resolved: undefined,
        v2Binding: undefined,
        v2BindingKey: undefined,
        v2Curve: undefined,
        error: undefined,
      };
    }
    if (!isVisualTransformAnimationProperty(channel)) {
      const scalar = resolveScalarV2Animation(project, object, channel);
      return {
        resolved: undefined,
        v2Binding: scalar.binding,
        v2BindingKey: scalar.bindingKey,
        v2Curve: scalar.curve,
        error: scalar.error,
      };
    }
    try {
      return {
        resolved: resolveVisualTransformAnimation(project, object.id, channel),
        v2Binding: undefined,
        v2BindingKey: undefined,
        v2Curve: undefined,
        error: undefined,
      };
    } catch (error) {
      return {
        resolved: undefined,
        v2Binding: undefined,
        v2BindingKey: undefined,
        v2Curve: undefined,
        error: graphError(error),
      };
    }
  }, [project, object, channel]);
  const curve =
    project !== undefined && isVisualTransformAnimationProperty(channel)
      ? resolution.resolved?.curve
      : (resolution.v2Curve ?? object.animations?.[channel]);
  const wrappedAngle = resolution.resolved?.valueKind === 'angle';
  const [editError, setEditError] = useState<string | undefined>(undefined);
  const [selected, setSelected] = useState<readonly number[]>([]);
  const [, setClipboardRevision] = useState(0);
  const [previewCurve, setPreviewCurve] = useState<typeof curve | undefined>(undefined);
  const curveRef = useRef(curve);
  const previewCurveRef = useRef<typeof curve | undefined>(undefined);
  const replaceCurveRef = useRef<(next: AnimationCurveV1, label: string) => void>(undefined);
  const objectRef = useRef(object);
  const channelRef = useRef(channel);
  const contextRef = useRef(editorContext);
  const projectRef = useRef(project);
  const resolutionRef = useRef(resolution);
  curveRef.current = curve;
  resolutionRef.current = resolution;
  objectRef.current = object;
  channelRef.current = channel;
  contextRef.current = editorContext;
  projectRef.current = project;
  const dragRef = useRef<
    | (GraphGestureTarget & {
        kind: 'key';
        index: number;
        start: KeyframeV1;
        startCurve: AnimationCurveV1;
      })
    | (GraphGestureTarget & {
        kind: 'handle';
        index: number;
        which: 'in' | 'out';
        startCurve: AnimationCurveV1;
        graphMin: number;
        graphSpan: number;
      })
    | null
  >(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const interactionRef = useRef<
    TransientPropertyInteraction<NonNullable<typeof curve>> | undefined
  >(undefined);
  if (interactionRef.current === undefined) {
    interactionRef.current = new TransientPropertyInteraction({
      read: () => previewCurveRef.current ?? curveRef.current!,
      preview: (next) => {
        previewCurveRef.current = next;
        setPreviewCurve(next);
      },
      restore: () => {
        previewCurveRef.current = undefined;
        setPreviewCurve(undefined);
      },
      commit: ({ label, next }) => {
        previewCurveRef.current = undefined;
        setPreviewCurve(undefined);
        replaceCurveRef.current?.(next, label);
      },
    });
  }
  const interaction = interactionRef.current;
  if (interaction === undefined) throw new Error('graph interaction is unavailable');

  useEffect(() => {
    if (resolution.error === undefined && curve !== undefined) return;
    dragRef.current = null;
    if (interaction.active) interaction.cancel();
  }, [resolution.error, curve, interaction]);

  const displayCurve = previewCurve ?? curve;
  const metrics = useMemo(() => {
    if (displayCurve === undefined) return undefined;
    const samples = 80;
    const points: { readonly t: number; readonly v: number }[] = [];
    for (let i = 0; i <= samples; i += 1) {
      // Wrapped-angle sampling requires document times in whole microseconds.
      const t = Math.round((duration * i) / samples);
      points.push({
        t,
        v: wrappedAngle ? sampleWrappedCurve(displayCurve, t) : sampleCurve(displayCurve, t),
      });
    }
    const keyValues = displayCurve.keyframes.map((k) =>
      wrappedAngle ? ((k.value % 360) + 360) % 360 : k.value,
    );
    const values = [...points.map((p) => p.v), ...keyValues];
    displayCurve.keyframes.forEach((key, index) => {
      const segment = graphSegment(displayCurve, index, wrappedAngle);
      if (key.interpolation === 'bezier' && key.bezier && segment) {
        values.push(
          segment.startValue + segment.delta * key.bezier.y1,
          segment.startValue + segment.delta * key.bezier.y2,
        );
      }
    });
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    return { points, min, max, span };
  }, [displayCurve, duration, wrappedAngle]);

  // The transient controller is constructed once; commits must see the latest
  // project so a sibling component changed during the drag is retained.
  const replaceCurve = (next: AnimationCurveV1, label: string) => {
    try {
      const latestProject = currentVisualObjectEditProject(editorContext, project, object.id);
      if (
        project !== undefined &&
        latestProject !== undefined &&
        isVisualTransformAnimationProperty(channel)
      ) {
        const commands = compileVisualTransformAnimationEdit(latestProject, object.id, channel, {
          kind: 'replace',
          curve: next,
        }).commands;
        if (commands.length > 0) onDispatch({ label, commands });
        setEditError(undefined);
        return;
      }
      if (
        project !== undefined &&
        latestProject !== undefined &&
        !isVisualTransformAnimationProperty(channel)
      ) {
        const latestScalar = resolveScalarV2Animation(latestProject, object, channel);
        if (latestScalar.error !== undefined) {
          setEditError(latestScalar.error);
          return;
        }
        if (latestScalar.binding !== undefined) {
          onDispatch({
            label,
            commands: [
              {
                type: 'propertyAnimation.replace' as const,
                payload: {
                  binding: latestScalar.binding,
                  value: { kind: 'scalar' as const, curve: next },
                },
              },
            ],
          });
          setEditError(undefined);
          return;
        }
      }
      onDispatch({
        label,
        commands: [
          {
            type: 'object.replaceAnimation' as const,
            payload: { objectId: object.id, property: channel, curve: next },
          },
        ],
      });
      setEditError(undefined);
    } catch (error) {
      setEditError(graphError(error));
    }
  };
  replaceCurveRef.current = replaceCurve;

  if (resolution.error !== undefined)
    return (
      <p className="motion-empty" role="status">
        {resolution.error}
      </p>
    );

  if (curve === undefined || displayCurve === undefined || metrics === undefined) return null;

  const activeHandle = dragRef.current?.kind === 'handle' ? dragRef.current : undefined;
  const graphMin = activeHandle?.graphMin ?? metrics.min;
  const graphSpan = activeHandle?.graphSpan ?? metrics.span;
  const laneWidth = sharedViewport !== undefined ? sharedViewport.viewportWidthPx : LANE_WIDTH;
  const x = (t: number) =>
    sharedViewport !== undefined
      ? boundedTimeToViewportX(t, sharedViewport)
      : (Math.max(0, Math.min(duration, t)) / duration) * LANE_WIDTH;
  const y = (v: number) => GRAPH_HEIGHT - 8 - ((v - graphMin) / graphSpan) * (GRAPH_HEIGHT - 16);
  const fromX = (px: number) =>
    sharedViewport !== undefined
      ? boundedViewportXToTime(px, sharedViewport)
      : (px / LANE_WIDTH) * duration;
  const fromY = (py: number) =>
    graphMin + ((GRAPH_HEIGHT - 8 - py) / (GRAPH_HEIGHT - 16)) * graphSpan;
  // Wrapped angles jump numerically at 360/0. Separate those samples rather
  // than drawing a false sweep through every intervening angle.
  const segments: (typeof metrics.points)[] = [[]];
  for (const point of metrics.points) {
    const segment = segments[segments.length - 1]!;
    const previous = segment[segment.length - 1];
    if (wrappedAngle && previous !== undefined && Math.abs(point.v - previous.v) > 180)
      segments.push([point]);
    else segment.push(point);
  }
  const paths = segments.map((segment) =>
    segment.map((point) => `${x(point.t).toFixed(1)},${y(point.v).toFixed(1)}`).join(' '),
  );

  const setInterp = (interpolation: KeyframeInterpolationV1) => {
    if (selected.length === 0) return;
    const nextKeys = curve.keyframes.map((key, index) => {
      if (!selected.includes(index)) return key;
      if (interpolation === 'bezier')
        return { ...key, interpolation, bezier: key.bezier ?? defaultBezier() };
      const next = { ...key };
      delete next.bezier;
      return { ...next, interpolation };
    });
    replaceCurve({ keyframes: nextKeys }, `Set ${channel} interpolation → ${interpolation}`);
  };

  const copySelected = () => {
    if (selected.length === 0) return;
    const copied = copySelectedKeyframes(curve, selected);
    if (copied === undefined) return;
    graphClipboard = copied;
    setClipboardRevision((revision) => revision + 1);
  };

  const pasteAtPlayhead = () => {
    if (graphClipboard === undefined) return;
    replaceCurve(
      pasteSelectedKeyframes(
        curve,
        graphClipboard,
        playheadUs,
        effectiveFrameRate,
        duration,
        pasteCollisionPolicy,
      ),
      `Paste ${channel} keys`,
    );
  };

  const onSvgPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (drag === null || !interaction.active) return;
    const rect = svgRef.current?.getBoundingClientRect();
    if (rect === undefined) return;
    const localX = ((event.clientX - rect.left) / rect.width) * laneWidth;
    const localY = ((event.clientY - rect.top) / rect.height) * GRAPH_HEIGHT;
    if (drag.kind === 'key') {
      const timeUs = snapUsToCanonicalFrame(fromX(localX), effectiveFrameRate, duration);
      const value = fromY(localY);
      const next = graphKeyDragCurve(drag.startCurve, drag.index, {
        ...drag.start,
        timeUs,
        value,
      });
      interaction.update(next);
    } else {
      const segment = graphSegment(drag.startCurve, drag.index, wrappedAngle);
      if (segment === undefined) return;
      const nx = Math.max(
        0,
        Math.min(
          1,
          (fromX(localX) - segment.left.timeUs) / (segment.right.timeUs - segment.left.timeUs),
        ),
      );
      const rawValue = fromY(localY);
      const value = wrappedAngle ? Math.max(0, Math.min(360 - 1e-9, rawValue)) : rawValue;
      const ny = (value - segment.startValue) / segment.delta;
      const next = graphHandleDragCurve(drag.startCurve, drag.index, drag.which, nx, ny);
      if (next !== undefined) interaction.update(next);
    }
  };

  const finishDrag = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag === null || !interaction.active) return;
    let currentCurve = curveRef.current;
    let currentAuthority = resolutionRef.current.resolved?.authority;
    let currentV2BindingKey = resolutionRef.current.v2BindingKey;
    try {
      const latestProject = currentVisualObjectEditProject(
        contextRef.current,
        projectRef.current,
        objectRef.current.id,
      );
      if (latestProject !== undefined) {
        if (
          projectRef.current !== undefined &&
          isVisualTransformAnimationProperty(channelRef.current)
        ) {
          const latest = resolveVisualTransformAnimation(
            latestProject,
            objectRef.current.id,
            channelRef.current,
          );
          currentCurve = latest.curve;
          currentAuthority = latest.authority;
          currentV2BindingKey = undefined;
        } else if (projectRef.current !== undefined) {
          const latestScalar = resolveScalarV2Animation(
            latestProject,
            objectRef.current,
            channelRef.current,
          );
          if (latestScalar.error !== undefined) {
            interaction.cancel();
            setEditError(latestScalar.error);
            return;
          }
          currentV2BindingKey = latestScalar.bindingKey;
          currentCurve =
            latestScalar.curve ??
            latestProject.visualObjects[objectRef.current.id]?.animations?.[channelRef.current];
          currentAuthority = undefined;
        } else {
          currentCurve =
            latestProject.visualObjects[objectRef.current.id]?.animations?.[channelRef.current];
          currentAuthority = undefined;
          currentV2BindingKey = undefined;
        }
      }
    } catch (error) {
      interaction.cancel();
      setEditError(graphError(error));
      return;
    }
    const sameAuthority =
      drag.v2BindingKey === currentV2BindingKey &&
      (drag.authority === undefined
        ? currentAuthority === undefined
        : currentAuthority !== undefined &&
          visualTransformAnimationAuthoritiesEqual(drag.authority, currentAuthority));
    if (
      objectRef.current.id !== drag.objectId ||
      channelRef.current !== drag.channel ||
      resolutionRef.current.error !== undefined ||
      !sameAuthority ||
      !sameGraphCurve(currentCurve, drag.startCurve)
    ) {
      interaction.cancel();
      setEditError('The animation changed during this drag. Start a new drag to edit it.');
      return;
    }
    if (
      previewCurveRef.current === undefined ||
      sameGraphCurve(previewCurveRef.current, drag.startCurve)
    ) {
      interaction.cancel();
      return;
    }
    interaction.commit(drag.kind === 'key' ? `Move ${channel} key` : `Edit ${channel} bezier`);
  };

  const cancelDrag = () => {
    dragRef.current = null;
    if (interaction.active) interaction.cancel();
  };

  return (
    <div className="motion-graph graph-editor">
      {(ownerLockReason ?? editError) !== undefined && (
        <p className="motion-empty" role="status">
          {ownerLockReason ?? editError}
        </p>
      )}
      <div className="graph-editor-toolbar">
        <button
          type="button"
          className="icon-button"
          data-guide="Hold"
          aria-label="Hold interpolation"
          disabled={selected.length === 0 || ownerLockReason !== undefined}
          onClick={() => setInterp('hold')}
        >
          <InterpHoldIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          data-guide="Linear"
          aria-label="Linear interpolation"
          disabled={selected.length === 0 || ownerLockReason !== undefined}
          onClick={() => setInterp('linear')}
        >
          <InterpLinearIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          data-guide="Eased"
          aria-label="Eased interpolation"
          disabled={selected.length === 0 || ownerLockReason !== undefined}
          onClick={() => setInterp('eased')}
        >
          <InterpEasedIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          data-guide="Bezier"
          aria-label="Bezier interpolation"
          disabled={selected.length === 0 || ownerLockReason !== undefined}
          onClick={() => setInterp('bezier')}
        >
          <InterpBezierIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          data-guide="Copy keys"
          aria-label="Copy selected keys"
          onClick={copySelected}
        >
          <CopyIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          data-guide="Paste keys"
          aria-label="Paste keys at playhead"
          onClick={pasteAtPlayhead}
          disabled={graphClipboard === undefined || ownerLockReason !== undefined}
        >
          <PasteIcon />
        </button>
        <div className="graph-editor-navigation" role="group" aria-label="Keyframe navigation">
          <button
            type="button"
            className="icon-button"
            data-guide="Previous key"
            aria-label="Jump to previous key"
            onClick={() => {
              const prev = findPreviousKeyframeUs(
                curve.keyframes.map((k) => k.timeUs),
                playheadUs,
              );
              if (prev !== undefined) onSeek(prev);
            }}
          >
            <KeyPrevIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            data-guide="Next key"
            aria-label="Jump to next key"
            onClick={() => {
              const next = findNextKeyframeUs(
                curve.keyframes.map((k) => k.timeUs),
                playheadUs,
              );
              if (next !== undefined) onSeek(next);
            }}
          >
            <KeyNextIcon />
          </button>
        </div>
      </div>
      <div className="motion-graph-scale">
        <span>{(activeHandle ? graphMin + graphSpan : metrics.max).toFixed(2)}</span>
        <span>{graphMin.toFixed(2)}</span>
      </div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${laneWidth} ${GRAPH_HEIGHT}`}
        width={laneWidth}
        height={GRAPH_HEIGHT}
        data-shared-viewport={sharedViewport !== undefined ? 'true' : undefined}
        role="img"
        aria-label={`${channel} editable value graph`}
        tabIndex={0}
        onPointerMove={onSvgPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={cancelDrag}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          cancelDrag();
        }}
      >
        {paths.map((path, index) => (
          <polyline
            key={index}
            points={path}
            fill="none"
            stroke={JOY_COLORS.textSecondary}
            strokeWidth={1.5}
          />
        ))}
        <line
          x1={x(playheadUs)}
          y1={0}
          x2={x(playheadUs)}
          y2={GRAPH_HEIGHT}
          stroke={JOY_COLORS.accent}
          strokeWidth={1}
        />
        {displayCurve.keyframes.map((keyframe, index) => {
          const cx = x(keyframe.timeUs);
          const cy = y(wrappedAngle ? ((keyframe.value % 360) + 360) % 360 : keyframe.value);
          const active = selected.includes(index);
          const bezier = keyframe.bezier;
          const segment = graphSegment(displayCurve, index, wrappedAngle);
          return (
            <g key={`${keyframe.timeUs}-${index}`}>
              {keyframe.interpolation === 'bezier' &&
                bezier !== undefined &&
                segment !== undefined && (
                  <>
                    {(['out', 'in'] as const).map((which) => {
                      const fractionX = which === 'out' ? bezier.x1 : bezier.x2;
                      const fractionY = which === 'out' ? bezier.y1 : bezier.y2;
                      const handleX = x(
                        segment.left.timeUs +
                          fractionX * (segment.right.timeUs - segment.left.timeUs),
                      );
                      const handleY = y(segment.startValue + fractionY * segment.delta);
                      const anchorX = which === 'out' ? cx : x(segment.right.timeUs);
                      const anchorY = which === 'out' ? cy : y(segment.startValue + segment.delta);
                      return (
                        <g key={which}>
                          <line
                            x1={anchorX}
                            y1={anchorY}
                            x2={handleX}
                            y2={handleY}
                            stroke={JOY_COLORS.borderHover}
                            strokeWidth={1}
                          />
                          <circle
                            cx={handleX}
                            cy={handleY}
                            r={4}
                            fill={JOY_COLORS.borderHover}
                            aria-label={`${channel} ${which} handle at ${keyframe.timeUs} microseconds`}
                            onPointerDown={(event) => {
                              if (ownerLockReason !== undefined) return;
                              event.stopPropagation();
                              (
                                event.currentTarget.ownerSVGElement as SVGSVGElement
                              ).setPointerCapture(event.pointerId);
                              dragRef.current = {
                                kind: 'handle',
                                objectId: object.id,
                                channel,
                                authority: resolution.resolved?.authority,
                                v2BindingKey: resolution.v2BindingKey,
                                index,
                                which,
                                startCurve: curve,
                                graphMin,
                                graphSpan,
                              };
                              interaction.begin();
                            }}
                          />
                        </g>
                      );
                    })}
                  </>
                )}
              <rect
                x={cx - 4}
                y={cy - 4}
                width={8}
                height={8}
                transform={`rotate(45 ${cx} ${cy})`}
                fill={active ? JOY_COLORS.accent : JOY_COLORS.textSecondary}
                stroke={JOY_COLORS.bgPanel}
                strokeWidth={1}
                onPointerDown={(event) => {
                  if (ownerLockReason !== undefined) return;
                  event.stopPropagation();
                  (event.currentTarget.ownerSVGElement as SVGSVGElement).setPointerCapture(
                    event.pointerId,
                  );
                  setSelected((prev) =>
                    event.shiftKey
                      ? prev.includes(index)
                        ? prev.filter((i) => i !== index)
                        : [...prev, index]
                      : [index],
                  );
                  onSeek(keyframe.timeUs);
                  dragRef.current = {
                    kind: 'key',
                    objectId: object.id,
                    channel,
                    authority: resolution.resolved?.authority,
                    v2BindingKey: resolution.v2BindingKey,
                    index,
                    start: keyframe,
                    startCurve: curve,
                  };
                  interaction.begin();
                }}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
