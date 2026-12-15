import {
  editSpeedCurvePoints,
  stretchSpeedCurve,
  type SpeedCurvePlacement,
  type SpeedCurvePointV1,
} from './speed-curve.js';

const point = (
  at: number,
  speed: number,
  easing: SpeedCurvePointV1['easing'] = 'smooth',
): SpeedCurvePointV1 => ({ at, speed, easing });

/** Full-domain speed shapes; each edit remains one placement and preserves its source window. */
export const SPEED_CURVE_PRESETS = [
  { id: 'montage', label: 'Montage', points: [point(0, 2), point(0.5, 0.5), point(1, 2)] },
  {
    id: 'hero',
    label: 'Hero',
    points: [point(0, 1), point(0.25, 2), point(0.5, 0.25), point(1, 2)],
  },
  {
    id: 'bullet',
    label: 'Bullet',
    points: [point(0, 2), point(0.3, 0.2, 'hold'), point(0.7, 0.2), point(1, 2)],
  },
  { id: 'flash-in', label: 'Flash In', points: [point(0, 6), point(1, 1)] },
  { id: 'flash-out', label: 'Flash Out', points: [point(0, 1), point(1, 6)] },
  {
    id: 'jump-cut',
    label: 'Jump Cut',
    points: [point(0, 2, 'hold'), point(0.5, 0.5, 'hold'), point(1, 2)],
  },
  { id: 'ease-in', label: 'Ease In', points: [point(0, 0.5), point(1, 1.5)] },
  { id: 'ease-out', label: 'Ease Out', points: [point(0, 1.5), point(1, 0.5)] },
  {
    id: 'ease-in-out',
    label: 'Ease In/Out',
    points: [point(0, 0.5), point(0.5, 1.5), point(1, 0.5)],
  },
] as const;
export type SpeedCurvePresetId = (typeof SPEED_CURVE_PRESETS)[number]['id'];

export function applySpeedCurvePreset(
  placement: SpeedCurvePlacement,
  id: SpeedCurvePresetId,
): SpeedCurvePlacement {
  if (placement.domain.start !== 0 || placement.domain.end !== 1)
    throw new RangeError('Presets require the full speed curve domain');
  const preset = SPEED_CURVE_PRESETS.find((item) => item.id === id);
  if (!preset) throw new RangeError('Unknown speed curve preset');
  return stretchSpeedCurve(
    { ...placement, curve: { ...placement.curve, presetId: preset.id, points: preset.points } },
    placement.durationUs,
  );
}

export function makeSpeedCurveCustom(placement: SpeedCurvePlacement): SpeedCurvePlacement {
  if (placement.domain.start !== 0 || placement.domain.end !== 1)
    throw new RangeError('Presets require the full speed curve domain');
  return stretchSpeedCurve(
    { ...placement, curve: editSpeedCurvePoints(placement.curve, placement.curve.points) },
    placement.durationUs,
  );
}
