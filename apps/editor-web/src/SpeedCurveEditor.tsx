import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  editSpeedCurvePoints,
  SPEED_CURVE_PRESETS,
  applySpeedCurvePreset,
  makeSpeedCurveCustom,
  MAX_PLAYBACK_RATE,
  MAX_SPEED_CURVE_POINTS,
  MIN_PLAYBACK_RATE,
  MIN_SPEED_CURVE_POINT_SPACING,
  prepareSpeedCurvePlacement,
  stretchSpeedCurve,
  type SpeedCurvePlacement,
  type SpeedCurvePointV1,
} from '@joy-media/project-schema';
import { CompactField, CompactFieldGroup } from './components/CompactField.js';
import './speed-curve-editor.css';

export interface SpeedCurveEditorProps {
  readonly placement: SpeedCurvePlacement;
  readonly onCommit: (placement: SpeedCurvePlacement) => void;
  readonly disabled?: boolean;
  /** Current playhead on the retained clip, in clip-local microseconds. */
  readonly playheadUs?: number;
}

const GRAPH_WIDTH = 300;
const GRAPH_HEIGHT = 144;
const INSET = 12;
const INNER_WIDTH = GRAPH_WIDTH - INSET * 2;
const INNER_HEIGHT = GRAPH_HEIGHT - INSET * 2;
const LOW_LOG = Math.log(MIN_PLAYBACK_RATE);
const HIGH_LOG = Math.log(MAX_PLAYBACK_RATE);
const US_PER_SECOND = 1_000_000;

const graphX = (at: number) => INSET + at * INNER_WIDTH;
const graphY = (speed: number) =>
  INSET + ((HIGH_LOG - Math.log(speed)) / (HIGH_LOG - LOW_LOG)) * INNER_HEIGHT;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const formatValue = (value: number) => Number(value.toFixed(6)).toString();

function graphPath(placement: SpeedCurvePlacement): string {
  const full = prepareSpeedCurvePlacement({ ...placement, domain: { start: 0, end: 1 } });
  const points = placement.curve.points;
  let path = `M ${graphX(0)} ${graphY(points[0]!.speed)}`;
  for (let index = 1; index < points.length; index += 1) {
    const left = points[index - 1]!;
    const right = points[index]!;
    if (left.easing === 'hold') {
      path += ` L ${graphX(right.at)} ${graphY(left.speed)}`;
    } else {
      for (let step = 1; step < 12; step += 1) {
        const at = left.at + ((right.at - left.at) * step) / 12;
        const bounds = full.velocityBetween(
          (left.at + (right.at - left.at) * 1e-8) * placement.durationUs,
          at * placement.durationUs,
        );
        const speed = left.speed <= right.speed ? bounds.max : bounds.min;
        path += ` L ${graphX(at)} ${graphY(speed)}`;
      }
    }
    path += ` L ${graphX(right.at)} ${graphY(right.speed)}`;
  }
  return path;
}

interface Drag {
  readonly base: SpeedCurvePlacement;
  readonly index: number;
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  candidate?: SpeedCurvePlacement;
}

function editedPlacement(
  placement: SpeedCurvePlacement,
  points: readonly SpeedCurvePointV1[],
): SpeedCurvePlacement {
  return stretchSpeedCurve(
    { ...placement, curve: editSpeedCurvePoints(placement.curve, points) },
    placement.durationUs,
  );
}

function isRetained(placement: SpeedCurvePlacement, at: number): boolean {
  return at >= placement.domain.start && at <= placement.domain.end;
}

export function SpeedCurveEditor({
  placement,
  onCommit,
  disabled = false,
  playheadUs,
}: SpeedCurveEditorProps) {
  const graphRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | undefined>(undefined);
  const [preview, setPreview] = useState<{
    base: SpeedCurvePlacement;
    next: SpeedCurvePlacement;
  }>();
  const [selected, setSelected] = useState<number>();
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    if (drag.current && (disabled || drag.current.base !== placement)) {
      drag.current = undefined;
      setPreview(undefined);
      setError(undefined);
    }
  }, [disabled, placement]);
  const fieldId = useId();
  const hintId = fieldId + '-hint';
  const shown = !disabled && preview?.base === placement ? preview.next : placement;
  const points = shown.curve.points;
  const domainWidth = shown.domain.end - shown.domain.start;
  const index =
    selected !== undefined && points[selected] && isRetained(shown, points[selected].at)
      ? selected
      : points.findIndex((point) => isRetained(shown, point.at));
  const point = points[index];
  const endpoint = index === 0 || index === points.length - 1;
  const activeDrag = !disabled && preview?.base === placement;
  const graph = useMemo(() => graphPath(shown), [shown]);
  const prepared = useMemo(() => prepareSpeedCurvePlacement(shown), [shown]);
  const playhead =
    playheadUs !== undefined &&
    Number.isFinite(playheadUs) &&
    playheadUs >= 0 &&
    playheadUs <= shown.durationUs
      ? shown.domain.start + (playheadUs / shown.durationUs) * domainWidth
      : undefined;

  function applyPoints(nextPoints: readonly SpeedCurvePointV1[], nextSelection: number) {
    if (disabled) return;
    const current = placement.curve.points;
    if (
      nextPoints.length === current.length &&
      nextPoints.every(
        (item, i) =>
          item.at === current[i]!.at &&
          item.speed === current[i]!.speed &&
          item.easing === current[i]!.easing,
      )
    )
      return;
    let next: SpeedCurvePlacement;
    try {
      next = editedPlacement(placement, nextPoints);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    setSelected(nextSelection);
    setError(undefined);
    onCommit(next);
  }

  function changePoint(target: number, changes: Partial<SpeedCurvePointV1>) {
    const previous = placement.curve.points[target];
    if (!previous || !isRetained(placement, previous.at)) return;
    const updated = { ...previous, ...changes };
    if (
      updated.at === previous.at &&
      updated.speed === previous.speed &&
      updated.easing === previous.easing
    )
      return;
    if (!isRetained(placement, updated.at)) {
      setError('Point time must be inside the retained clip.');
      return;
    }
    applyPoints(
      placement.curve.points.map((item, i) => (i === target ? updated : item)),
      target,
    );
  }

  function removePoint(target: number) {
    const current = placement.curve.points;
    if (target <= 0 || target >= current.length - 1 || !isRetained(placement, current[target]!.at))
      return;
    applyPoints(
      current.filter((_, i) => i !== target),
      target - 1,
    );
  }

  function graphPoint(clientX: number, clientY: number) {
    const bounds = graphRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    const at = (((clientX - bounds.left) * GRAPH_WIDTH) / bounds.width - INSET) / INNER_WIDTH;
    const y = clamp(
      (((clientY - bounds.top) * GRAPH_HEIGHT) / bounds.height - INSET) / INNER_HEIGHT,
      0,
      1,
    );
    const speed = Number(Math.exp(HIGH_LOG - y * (HIGH_LOG - LOW_LOG)).toFixed(4));
    return { at, speed: Math.abs(graphY(speed) - graphY(1)) <= 4 ? 1 : speed };
  }

  function addPoint(at: number, speed: number) {
    if (!isRetained(placement, at)) {
      setError('Add a point inside the retained clip.');
      return;
    }
    const original = placement.curve.points;
    const insertion = original.findIndex((item) => item.at > at);
    if (insertion <= 0) {
      setError('A point already marks this clip boundary.');
      return;
    }
    applyPoints(
      [
        ...original.slice(0, insertion),
        { at, speed, easing: original[insertion - 1]!.easing },
        ...original.slice(insertion),
      ],
      insertion,
    );
  }

  function addAtGap() {
    const current = placement.curve.points;
    let best = { start: 0, end: 0 };
    for (let i = 1; i < current.length; i += 1) {
      const start = Math.max(shown.domain.start, current[i - 1]!.at);
      const end = Math.min(shown.domain.end, current[i]!.at);
      if (end - start > best.end - best.start) best = { start, end };
    }
    if (best.end - best.start < 2 * MIN_SPEED_CURVE_POINT_SPACING) {
      setError('There is no room for another point inside the retained clip.');
      return;
    }
    const at = (best.start + best.end) / 2;
    const local = ((at - shown.domain.start) / domainWidth) * shown.durationUs;
    const speed = prepared.velocityBetween(local, Math.min(shown.durationUs, local + 1e-4)).min;
    addPoint(at, clamp(speed, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE));
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>, target: number) {
    if (disabled || event.button !== 0 || drag.current?.base === placement) return;
    setSelected(target);
    setError(undefined);
    drag.current = {
      base: placement,
      index: target,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current;
    if (disabled || gesture?.pointerId !== event.pointerId || gesture.base !== placement) return;
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 2) {
      if (gesture.candidate || preview?.base === placement) {
        delete gesture.candidate;
        setPreview(undefined);
        setError(undefined);
      }
      return;
    }
    const bounds = graphRef.current?.getBoundingClientRect();
    if (!bounds) return;
    const current = placement.curve.points;
    const original = current[gesture.index]!;
    const raw = graphPoint(
      bounds.left + (graphX(original.at) * bounds.width) / GRAPH_WIDTH + event.clientX - gesture.x,
      bounds.top +
        (graphY(original.speed) * bounds.height) / GRAPH_HEIGHT +
        event.clientY -
        gesture.y,
    );
    if (!raw) return;
    const left = current[gesture.index - 1];
    const right = current[gesture.index + 1];
    const at =
      left && right
        ? clamp(
            raw.at,
            Math.max(placement.domain.start, left.at + MIN_SPEED_CURVE_POINT_SPACING),
            Math.min(placement.domain.end, right.at - MIN_SPEED_CURVE_POINT_SPACING),
          )
        : original.at;
    if (at === original.at && raw.speed === original.speed) {
      delete gesture.candidate;
      setPreview(undefined);
      setError(undefined);
      return;
    }
    try {
      const next = editedPlacement(
        placement,
        current.map((item, i) => (i === gesture.index ? { ...item, at, speed: raw.speed } : item)),
      );
      gesture.candidate = next;
      setPreview({ base: placement, next });
      setError(undefined);
    } catch (reason) {
      delete gesture.candidate;
      setPreview(undefined);
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>, commit: boolean) {
    const gesture = drag.current;
    if (gesture?.pointerId !== event.pointerId) return;
    drag.current = undefined;
    setPreview(undefined);
    if (commit && !disabled && gesture.base === placement && gesture.candidate)
      onCommit(gesture.candidate);
    if (!commit) setError(undefined);
  }

  function keyPoint(event: KeyboardEvent<HTMLButtonElement>, target: number) {
    if (event.key === 'Escape' && drag.current) {
      drag.current = undefined;
      setPreview(undefined);
      setError(undefined);
      event.stopPropagation();
      return;
    }
    if (drag.current?.base === placement) return;
    const item = placement.curve.points[target]!;
    const step = event.shiftKey ? 0.1 : 0.01;
    switch (event.key) {
      case 'Delete':
      case 'Backspace':
        removePoint(target);
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        if (target > 0 && target < placement.curve.points.length - 1)
          changePoint(target, {
            at: item.at + step * domainWidth * (event.key === 'ArrowLeft' ? -1 : 1),
          });
        break;
      case 'ArrowUp':
      case 'ArrowDown':
        changePoint(target, {
          speed: Number((item.speed + step * (event.key === 'ArrowUp' ? 1 : -1)).toFixed(6)),
        });
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const timeSeconds = point
    ? ((point.at - shown.domain.start) / domainWidth) * (shown.durationUs / US_PER_SECOND)
    : 0;
  const fullDomain = shown.domain.start === 0 && shown.domain.end === 1;
  const canAdd = !disabled && points.length < MAX_SPEED_CURVE_POINTS;

  return (
    <section
      className="speed-curve-editor"
      aria-label="Speed curve"
      data-speed-curve-preset={shown.curve.presetId ?? 'custom'}
      data-speed-curve-points={shown.curve.points.length}
    >
      <CompactField label="Preset" controlId={fieldId + '-preset'}>
        <select
          id={fieldId + '-preset'}
          value={shown.curve.presetId ?? 'custom'}
          disabled={disabled || activeDrag || !fullDomain}
          onChange={(event) => {
            try {
              const id = event.currentTarget.value;
              const preset = SPEED_CURVE_PRESETS.find((candidate) => candidate.id === id);
              if (id !== 'custom' && preset === undefined)
                throw new RangeError('Unknown speed curve preset');
              const next =
                preset === undefined
                  ? makeSpeedCurveCustom(placement)
                  : applySpeedCurvePreset(placement, preset.id);
              setError(undefined);
              setSelected(0);
              onCommit(next);
            } catch (reason) {
              setError(reason instanceof Error ? reason.message : String(reason));
            }
          }}
        >
          <option value="custom">Custom</option>
          {SPEED_CURVE_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </select>
      </CompactField>
      <div className="speed-curve-header">
        <span>Speed curve</span>
        <label>
          Direction
          <select
            value={placement.source.direction}
            disabled={disabled || activeDrag}
            onChange={(event) => {
              const direction = event.currentTarget.value === 'reverse' ? 'reverse' : 'forward';
              if (direction === placement.source.direction) return;
              setError(undefined);
              onCommit({ ...placement, source: { ...placement.source, direction } });
            }}
          >
            <option value="forward">Forward</option>
            <option value="reverse">Reverse</option>
          </select>
        </label>
      </div>
      <div
        ref={graphRef}
        className="speed-curve-graph"
        role="group"
        aria-label="Curve points"
        aria-describedby={hintId}
        onDoubleClick={(event) => {
          if (!canAdd || (event.target instanceof Element && event.target.closest('button')))
            return;
          const raw = graphPoint(event.clientX, event.clientY);
          if (raw) addPoint(raw.at, raw.speed);
        }}
      >
        <svg
          viewBox={`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {[8, 1, 0.1].map((speed) => (
            <line
              key={speed}
              x1={INSET}
              x2={GRAPH_WIDTH - INSET}
              y1={graphY(speed)}
              y2={graphY(speed)}
              className={speed === 1 ? 'speed-curve-unity' : 'speed-curve-guide'}
            />
          ))}
          {!fullDomain && (
            <>
              <rect
                className="speed-curve-excluded"
                x={0}
                y={0}
                width={graphX(shown.domain.start)}
                height={GRAPH_HEIGHT}
              />
              <rect
                className="speed-curve-excluded"
                x={graphX(shown.domain.end)}
                y={0}
                width={GRAPH_WIDTH - graphX(shown.domain.end)}
                height={GRAPH_HEIGHT}
              />
            </>
          )}
          <path className="speed-curve-line" d={graph} />
          {playhead !== undefined && (
            <line
              data-speed-curve-playhead=""
              className="speed-curve-playhead"
              x1={graphX(playhead)}
              x2={graphX(playhead)}
              y1={0}
              y2={GRAPH_HEIGHT}
            />
          )}
        </svg>
        <span
          className="speed-curve-unity-label"
          aria-hidden="true"
          style={{ top: `${(graphY(1) / GRAPH_HEIGHT) * 100}%` }}
        >
          1×
        </span>
        {points.map((item, target) => (
          <button
            key={target}
            type="button"
            className="speed-curve-point"
            aria-label={`Point ${target + 1}: ${formatValue(item.speed)}×`}
            aria-pressed={target === index}
            disabled={disabled || !isRetained(shown, item.at)}
            style={{
              left: `${(graphX(item.at) / GRAPH_WIDTH) * 100}%`,
              top: `${(graphY(item.speed) / GRAPH_HEIGHT) * 100}%`,
            }}
            onClick={() => setSelected(target)}
            onFocus={() => setSelected(target)}
            onPointerDown={(event) => startDrag(event, target)}
            onPointerMove={moveDrag}
            onPointerUp={(event) => finishDrag(event, true)}
            onPointerCancel={(event) => finishDrag(event, false)}
            onLostPointerCapture={(event) => finishDrag(event, false)}
            onKeyDown={(event) => keyPoint(event, target)}
          />
        ))}
      </div>
      <span className="speed-curve-sr-only" id={hintId}>
        Double-click to add a point. Use arrow keys to adjust a focused point, or Delete to remove
        it.
      </span>
      <CompactFieldGroup label="Point controls">
        <SpeedCurveNumberField
          controlId={fieldId + '-time'}
          label="At"
          unit="s"
          key={`at-${index}`}
          revision={placement}
          value={point === undefined ? undefined : timeSeconds}
          disabled={disabled || activeDrag || !point || endpoint}
          onInvalid={() => setError('Enter a finite point time.')}
          onChange={(time) =>
            changePoint(index, {
              at: shown.domain.start + ((time * US_PER_SECOND) / shown.durationUs) * domainWidth,
            })
          }
        />
        <SpeedCurveNumberField
          controlId={fieldId + '-speed'}
          label="Speed"
          unit="×"
          key={`speed-${index}`}
          revision={placement}
          value={point?.speed}
          disabled={disabled || activeDrag || !point}
          onInvalid={() => setError('Enter a finite speed.')}
          onChange={(speed) => changePoint(index, { speed })}
        />
        <CompactField label="Easing" controlId={fieldId + '-easing'}>
          <select
            id={fieldId + '-easing'}
            value={point?.easing ?? ''}
            disabled={disabled || activeDrag || !point || index === points.length - 1}
            onChange={(event) => {
              const easing = event.currentTarget.value;
              if (easing === 'hold' || easing === 'linear' || easing === 'smooth')
                changePoint(index, { easing });
            }}
          >
            {!point && <option value="">—</option>}
            <option value="smooth">Smooth</option>
            <option value="linear">Linear</option>
            <option value="hold">Hold</option>
          </select>
        </CompactField>
      </CompactFieldGroup>
      <div className="speed-curve-row">
        <button type="button" disabled={!canAdd || activeDrag} onClick={addAtGap}>
          Add point
        </button>
        <button
          type="button"
          disabled={disabled || activeDrag || !fullDomain}
          onClick={() =>
            applyPoints(
              points.map((item, i) =>
                i === points.length - 1 || item.easing === 'smooth'
                  ? item
                  : { ...item, easing: 'smooth' },
              ),
              index,
            )
          }
        >
          Smooth all
        </button>
        <button
          type="button"
          disabled={disabled || activeDrag || !fullDomain}
          onClick={() =>
            applyPoints(
              [
                { at: 0, speed: 1, easing: 'linear' },
                { at: 1, speed: 1, easing: 'linear' },
              ],
              0,
            )
          }
        >
          Reset 1×
        </button>
      </div>
      {point && !endpoint && (
        <button
          type="button"
          className="speed-curve-remove"
          disabled={disabled || activeDrag}
          onClick={() => removePoint(index)}
        >
          Remove point
        </button>
      )}
      <output className="speed-curve-preview">
        Effective speed {formatValue(prepared.velocity.min * prepared.velocityScale)}–
        {formatValue(prepared.velocity.max * prepared.velocityScale)}×{' · '}
        {formatValue(shown.durationUs / US_PER_SECOND)}s
      </output>
      <p className="speed-curve-preview">
        {shown.curve.preservePitch
          ? 'Preserve pitch policy · silent preview'
          : 'Pitch follows rate'}
      </p>
      {error && (
        <p className="speed-curve-error" role="status">
          {error}
        </p>
      )}
    </section>
  );
}

function SpeedCurveNumberField({
  label,
  controlId,
  unit,
  value,
  revision,
  disabled,
  onChange,
  onInvalid,
}: {
  readonly label: string;
  readonly controlId: string;
  readonly unit: string;
  readonly value: number | undefined;
  readonly revision: SpeedCurvePlacement;
  readonly disabled: boolean;
  readonly onChange: (value: number) => void;
  readonly onInvalid: () => void;
}) {
  const text = value === undefined ? '' : formatValue(value);
  const [draft, setDraft] = useState<{ revision: SpeedCurvePlacement; text: string }>();
  if (draft && draft.revision !== revision) setDraft(undefined);
  return (
    <CompactField label={label} controlId={controlId} unit={unit}>
      <input
        id={controlId}
        type="number"
        step="any"
        value={draft?.revision === revision ? draft.text : text}
        disabled={disabled}
        onChange={(event) => setDraft({ revision, text: event.currentTarget.value })}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== 'Escape') return;
          event.stopPropagation();
          if (event.key === 'Escape') event.currentTarget.value = text;
          event.currentTarget.blur();
        }}
        onBlur={(event) => {
          setDraft(undefined);
          if (event.currentTarget.value === text) return;
          const next = event.currentTarget.valueAsNumber;
          event.currentTarget.value = text;
          if (Number.isFinite(next)) onChange(next);
          else onInvalid();
        }}
      />
    </CompactField>
  );
}
