export interface AudioClipConfig {
  /** Optional processed/generated source replacing the clip's authored audio. */
  readonly sourceAssetId?: string;
  readonly gain: number;
  readonly pan: number;
  readonly mute: boolean;
  readonly solo: boolean;
  readonly fadeInUs?: number;
  readonly fadeOutUs?: number;
}

export interface AudioBus {
  readonly id: string;
  readonly name: string;
  readonly gain: number;
  readonly pan: number;
  readonly mute: boolean;
  readonly solo: boolean;
  readonly inputs: readonly string[];
  /** Stable track association; inputs are derived from the current timeline. */
  readonly track?: { readonly compositionId: string; readonly trackId: string };
  /** Optional offline post-sum limiter when this bus is selected as master. */
  readonly masterLimiter?: {
    readonly enabled: boolean;
    /** Sample-peak ceiling in dBFS, from -120 through 0. */
    readonly ceiling: number;
    /** Non-negative whole microseconds. */
    readonly releaseUs: number;
  };
}

export interface EqBand {
  readonly frequency: number;
  readonly gain: number;
  readonly q: number;
  readonly type: 'lowpass' | 'highpass' | 'bandpass' | 'peaking' | 'lowshelf' | 'highshelf';
}

export type AudioEffect =
  | { readonly kind: 'eq'; readonly bands: readonly EqBand[] }
  | {
      readonly kind: 'compressor';
      readonly threshold: number;
      readonly ratio: number;
      readonly attackUs: number;
      readonly releaseUs: number;
      readonly knee: number;
    }
  | { readonly kind: 'limiter'; readonly ceiling: number; readonly releaseUs: number }
  | {
      readonly kind: 'gate';
      readonly threshold: number;
      readonly attackUs: number;
      readonly releaseUs: number;
      readonly holdUs: number;
    };

export interface AudioEffectInstance {
  readonly id: string;
  readonly targetId: string;
  readonly effect: AudioEffect;
}

export interface AudioGraphState {
  readonly clips: Readonly<Record<string, AudioClipConfig>>;
  readonly buses: readonly AudioBus[];
  readonly effects: readonly AudioEffectInstance[];
}

export const DEFAULT_CLIP_CONFIG: AudioClipConfig = {
  gain: 1.0,
  pan: 0,
  mute: false,
  solo: false,
};

/** Resolve track membership without mutating persisted or legacy bus routing. */
export function projectTrackBusInputs(
  buses: readonly AudioBus[],
  compositions: Readonly<
    Record<
      string,
      {
        readonly tracks: readonly {
          readonly id: string;
          readonly clips: readonly { readonly id: string }[];
        }[];
      }
    >
  >,
): readonly {
  readonly busId: string;
  readonly clipIds: readonly string[];
  readonly status: 'active' | 'orphan' | 'ambiguous';
}[] {
  return buses
    .filter((bus) => bus.track !== undefined)
    .map((bus) => {
      const binding = bus.track!;
      const matches =
        compositions[binding.compositionId]?.tracks.filter(
          (track) => track.id === binding.trackId,
        ) ?? [];
      const duplicate = buses.some(
        (other) =>
          other !== bus &&
          other.track?.compositionId === binding.compositionId &&
          other.track.trackId === binding.trackId,
      );
      const clipIds = matches.length === 1 ? matches[0]!.clips.map((clip) => clip.id) : [];
      const collision = buses.some(
        (other) => other.track === undefined && other.inputs.some((id) => clipIds.includes(id)),
      );
      return {
        busId: bus.id,
        clipIds: duplicate || collision ? [] : clipIds,
        status:
          duplicate || collision || matches.length > 1
            ? 'ambiguous'
            : matches.length === 0
              ? 'orphan'
              : 'active',
      };
    });
}
