import type { CommandTransaction } from '@joy-media/commands';
import type {
  EffectParamValue,
  JoyProjectV1,
  SpikeProject,
  VisualObjectV1,
} from '@joy-media/project-schema';
import { bindClipToObject } from './sticker-bindings.js';
import {
  isAdjustmentTargetKind,
  readTimelineElementKindMap,
  timelineElementKindForClip,
  withEffectLayerTarget,
  withTimelineElementKinds,
} from './timeline-element-kind.js';

export interface AdjustmentLayerInsertion {
  readonly label: string;
  readonly clipId: string;
  readonly objectId: string;
  readonly timeline: CommandTransaction;
  readonly project: JoyProjectV1;
}

export type TreatmentLayerKind = 'effect' | 'filter' | 'adjust';

export interface TreatmentLayerEffectSeed {
  readonly effectId: string;
  readonly params: Readonly<Record<string, EffectParamValue>>;
}

const TREATMENT_LAYER_SPEC: Readonly<
  Record<
    TreatmentLayerKind,
    {
      readonly name: string;
      readonly assetId: string;
      readonly effects: readonly {
        readonly suffix: string;
        readonly effectId: string;
        readonly params: Readonly<Record<string, EffectParamValue>>;
      }[];
    }
  >
> = {
  effect: {
    name: 'Effects',
    assetId: 'joy-effect-layer',
    effects: [{ suffix: 'glow', effectId: 'glow', params: { strength: 0.25, radius: 8 } }],
  },
  filter: {
    name: 'Filters',
    assetId: 'joy-filter-layer',
    effects: [],
  },
  adjust: {
    name: 'Adjust',
    assetId: 'joy-adjustment-layer',
    effects: [
      {
        suffix: 'brightness-contrast',
        effectId: 'brightness-contrast',
        params: { brightness: 0, contrast: 0 },
      },
      {
        suffix: 'hue-saturation',
        effectId: 'hue-saturation',
        params: { hue: 0, saturation: 0 },
      },
      { suffix: 'vibrance', effectId: 'vibrance', params: { amount: 0 } },
    ],
  },
};

/** Build one undoable AE-style controller layer without mutating either input. */
export function buildAdjustmentLayerInsertion({
  timeline,
  project,
  targetClipId,
  token,
}: {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly targetClipId: string;
  readonly token: string;
}): AdjustmentLayerInsertion {
  return buildTreatmentLayerInsertion({ timeline, project, targetClipId, token, kind: 'adjust' });
}

/** Default adjustment-layer duration when inserted at the playhead without an explicit range (2B-06). */
export const DEFAULT_ADJUSTMENT_LAYER_DURATION_US = 5_000_000;

/** Build one undoable, parented Effects / Filters / Adjust controller layer. */
export function buildTreatmentLayerInsertion({
  timeline,
  project,
  targetClipId,
  token,
  kind,
  effect,
  playheadUs,
  rangeDurationUs,
  expectedRevisionId,
  liveRevisionId,
}: {
  readonly timeline: SpikeProject;
  readonly project: JoyProjectV1;
  readonly targetClipId: string;
  readonly token: string;
  readonly kind: TreatmentLayerKind;
  /** Optional catalog choice used to seed a new Effects / Filters layer. */
  readonly effect?: TreatmentLayerEffectSeed;
  /** Optional playhead start when inserting via the shared Effects/Timeline adjustment command (2B-06). */
  readonly playheadUs?: number;
  /** Optional range/default duration override (clamped >= 100ms). */
  readonly rangeDurationUs?: number;
  readonly expectedRevisionId?: string;
  readonly liveRevisionId?: string;
}): AdjustmentLayerInsertion {
  if (
    expectedRevisionId !== undefined &&
    liveRevisionId !== undefined &&
    expectedRevisionId !== liveRevisionId
  ) {
    throw new Error('The project changed before the adjustment layer could be inserted.');
  }
  const composition = timeline.compositions[timeline.rootCompositionId];
  if (composition === undefined) throw new Error('The main timeline is unavailable.');
  const targetTrack = composition.tracks.find((track) =>
    track.clips.some((clip) => clip.id === targetClipId),
  );
  const target = targetTrack?.clips.find((clip) => clip.id === targetClipId);
  if (target === undefined || targetTrack === undefined) {
    throw new Error('Adjust layers can currently target media in the main timeline.');
  }
  if ((targetTrack as { readonly locked?: boolean }).locked === true) {
    throw new Error('Target track is locked; unlock it before adding an adjustment layer.');
  }
  const targetKind = timelineElementKindForClip(target, readTimelineElementKindMap(project));
  if (!isAdjustmentTargetKind(targetKind)) {
    throw new Error(
      `Select a video or picture element before adding ${TREATMENT_LAYER_SPEC[kind].name}.`,
    );
  }
  const clipStartUs =
    playheadUs !== undefined && Number.isFinite(playheadUs) && playheadUs >= 0
      ? Math.round(playheadUs)
      : target.startUs;
  const clipDurationUs =
    rangeDurationUs !== undefined && Number.isFinite(rangeDurationUs) && rangeDurationUs > 0
      ? Math.max(100_000, Math.round(rangeDurationUs))
      : playheadUs !== undefined
        ? DEFAULT_ADJUSTMENT_LAYER_DURATION_US
        : target.durationUs;

  const spec = TREATMENT_LAYER_SPEC[kind];
  const clipId = `${kind}-${token}`;
  const objectId = `${kind}-controller-${token}`;
  const trackId = `${spec.name}-${token}`;
  const assetId = spec.assetId;
  const effects =
    effect === undefined
      ? spec.effects
      : [
          {
            suffix: effect.effectId.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, ''),
            effectId: effect.effectId,
            params: effect.params,
          },
        ];
  const order = composition.tracks.reduce((max, track) => Math.max(max, track.order), -1) + 1;
  const label = `Add ${spec.name} layer`;
  const nextObject: VisualObjectV1 = {
    id: objectId,
    kind: 'null',
    assetId,
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
    effects: effects.map((entry) => ({
      id: `${objectId}-${entry.suffix}`,
      effectId: entry.effectId,
      enabled: true,
      params: entry.params,
    })),
  };
  const withObject: JoyProjectV1 = {
    ...project,
    updatedAt: new Date().toISOString(),
    assets: {
      ...project.assets,
      [assetId]: project.assets[assetId] ?? {
        id: assetId,
        kind: 'other',
        displayName: spec.name,
      },
    },
    visualObjects: { ...project.visualObjects, [objectId]: nextObject },
  };
  const nextProject = withEffectLayerTarget(
    withTimelineElementKinds(bindClipToObject(withObject, clipId, objectId), {
      [clipId]: kind,
    }),
    objectId,
    targetClipId,
  );
  return {
    label,
    clipId,
    objectId,
    timeline: {
      label,
      commands: [
        {
          type: 'timeline.addTrack',
          payload: {
            compositionId: composition.id,
            track: {
              id: trackId,
              kind: 'video',
              family: 'visual',
              order,
              enabled: true,
              clips: [],
            },
          },
        },
        {
          type: 'timeline.insertClip',
          payload: {
            compositionId: composition.id,
            trackId,
            clip: {
              id: clipId,
              kind: 'video',
              assetId,
              startUs: clipStartUs,
              durationUs: clipDurationUs,
              sourceInUs: 0,
            },
          },
        },
      ],
    },
    project: nextProject,
  };
}
