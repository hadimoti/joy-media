export type SpeedEditKind = 'timeline.setSpeedCurve' | 'timeline.rateStretchClip';

export const SPEED_EDIT_OPTIONS = [
  'points',
  'target-duration',
  'keep-pitch',
  'edge',
  'target-time',
];

export function isSpeedEditKind(value: unknown): value is SpeedEditKind {
  return value === 'timeline.setSpeedCurve' || value === 'timeline.rateStretchClip';
}

export const TRANSITION_OPERATION_KINDS = [
  'transition.addAtJunction',
  'transition.remove',
  'transition.setPreset',
  'transition.setParam',
  'transition.setKeyframe',
  'transition.removeKeyframe',
] as const;

export type TransitionOperationKind = (typeof TRANSITION_OPERATION_KINDS)[number];

export function isTransitionOperationKind(value: unknown): value is TransitionOperationKind {
  return (
    typeof value === 'string' && (TRANSITION_OPERATION_KINDS as readonly string[]).includes(value)
  );
}
