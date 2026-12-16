import {
  previewSavedSpeedCurve,
  type SavedSpeedCurveMode,
  type SavedSpeedCurvePreview,
  type SavedSpeedCurveRefusalCode,
} from '@joy-media/commands';
import {
  SPEED_CURVE_PRESETS,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';

export type SpeedCurveAdapterKind = 'editor' | 'agent-tool' | 'cli';

export interface SpeedCurveOperationContract {
  readonly id: SavedSpeedCurveMode;
  readonly description: string;
  readonly targetConstraints: {
    readonly compositionScope: 'root-only';
    readonly requiresUnlockedTrack: true;
    readonly requiresUnlinkedClip: true;
    readonly requiresAuthoredSpeedCurve: true;
    readonly requiresMatchingBaseRevision: true;
  };
  readonly inputSchema: {
    readonly type: 'object';
    readonly additionalProperties: false;
    readonly required: readonly [
      'compositionId',
      'trackId',
      'clipId',
      'baseRevision',
      'preservePitch',
      'shape',
      'target',
    ];
    readonly properties: Record<string, unknown>;
  };
}

const PRESET_IDS = SPEED_CURVE_PRESETS.map((preset) => preset.id);

const SHARED_PROPERTIES: Record<string, unknown> = {
  compositionId: { type: 'string', minLength: 1, maxLength: 256 },
  trackId: { type: 'string', minLength: 1, maxLength: 256 },
  clipId: { type: 'string', minLength: 1, maxLength: 256 },
  baseRevision: { type: 'string', minLength: 1, maxLength: 256 },
  preservePitch: { type: 'boolean' },
  shape: {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['preset'],
        properties: { preset: { type: 'string', enum: PRESET_IDS } },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['points'],
        properties: {
          points: {
            type: 'array',
            minLength: 2,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['at', 'speed', 'easing'],
              properties: {
                at: { type: 'number', minimum: 0, maximum: 1 },
                speed: { type: 'number', minimum: 0 },
                easing: { type: 'string', enum: ['hold', 'linear', 'smooth'] },
              },
            },
          },
        },
      },
    ],
  },
  target: {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['durationUs'],
        properties: { durationUs: { type: 'integer', minimum: 1 } },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['edge', 'timeUs'],
        properties: {
          edge: { type: 'string', enum: ['start', 'end'] },
          timeUs: { type: 'integer', minimum: 0 },
        },
      },
    ],
  },
};

/**
 * Complete machine-readable request contracts for both speed-curve operations (4C.2-07),
 * shared across editor, agent-tools, and local CLI adapters.
 */
export const SPEED_CURVE_TOOL_CONTRACTS: Readonly<
  Record<SavedSpeedCurveMode, SpeedCurveOperationContract>
> = Object.freeze({
  'timeline.setSpeedCurve': {
    id: 'timeline.setSpeedCurve',
    description:
      'Prepare a speed-curve shape edit on one unlocked, unlinked root video clip using exactly one preset or point list and one duration or edge target.',
    targetConstraints: {
      compositionScope: 'root-only',
      requiresUnlockedTrack: true,
      requiresUnlinkedClip: true,
      requiresAuthoredSpeedCurve: true,
      requiresMatchingBaseRevision: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'compositionId',
        'trackId',
        'clipId',
        'baseRevision',
        'preservePitch',
        'shape',
        'target',
      ],
      properties: SHARED_PROPERTIES,
    },
  },
  'timeline.rateStretchClip': {
    id: 'timeline.rateStretchClip',
    description:
      'Prepare a duration change that retains the saved speed-curve shape using exactly one duration or edge target.',
    targetConstraints: {
      compositionScope: 'root-only',
      requiresUnlockedTrack: true,
      requiresUnlinkedClip: true,
      requiresAuthoredSpeedCurve: true,
      requiresMatchingBaseRevision: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'compositionId',
        'trackId',
        'clipId',
        'baseRevision',
        'preservePitch',
        'shape',
        'target',
      ],
      properties: SHARED_PROPERTIES,
    },
  },
});

export type SpeedCurveAdapterPreviewResult =
  | {
      readonly ok: true;
      readonly adapter: SpeedCurveAdapterKind;
      readonly preview: SavedSpeedCurvePreview;
      readonly transactionLabel: string;
    }
  | {
      readonly ok: false;
      readonly adapter: SpeedCurveAdapterKind;
      readonly code: SavedSpeedCurveRefusalCode;
      readonly reason: string;
    };

/**
 * Evaluate a speed-curve or rate-stretch request through the single prepared command authority
 * so editor, agent-tool, and local CLI adapters return identical previews and refusals (4C.2-07).
 */
export function previewSpeedCurveOperation(
  head: {
    readonly revision: string;
    readonly bundle: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 };
  },
  input: unknown,
  mode: SavedSpeedCurveMode,
  adapter: SpeedCurveAdapterKind,
): SpeedCurveAdapterPreviewResult {
  const result = previewSavedSpeedCurve(head, input, mode);
  if (!result.ok) {
    return {
      ok: false,
      adapter,
      code: result.code,
      reason: result.reason,
    };
  }
  return {
    ok: true,
    adapter,
    preview: result.preview,
    transactionLabel: result.prepared.transaction.label,
  };
}
