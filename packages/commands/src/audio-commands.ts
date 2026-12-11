import type {
  AudioBus,
  AudioClipConfig,
  AudioEffect,
  AudioEffectInstance,
} from '@joy-media/audio-core';

export interface AudioState {
  readonly clips: Readonly<Record<string, AudioClipConfig>>;
  readonly buses: readonly AudioBus[];
  readonly effects: readonly AudioEffectInstance[];
}

export type AudioCommand =
  | {
      readonly type: 'audioClip.setGain';
      readonly payload: { readonly clipId: string; readonly gain: number };
    }
  | {
      readonly type: 'audioClip.setPan';
      readonly payload: { readonly clipId: string; readonly pan: number };
    }
  | {
      readonly type: 'audioClip.setMute';
      readonly payload: { readonly clipId: string; readonly mute: boolean };
    }
  | {
      readonly type: 'audioClip.setSolo';
      readonly payload: { readonly clipId: string; readonly solo: boolean };
    }
  | {
      readonly type: 'audioClip.setFade';
      readonly payload: {
        readonly clipId: string;
        readonly fadeInUs?: number;
        readonly fadeOutUs?: number;
        readonly fadeInUsWasSet?: boolean;
        readonly fadeOutUsWasSet?: boolean;
      };
    }
  | {
      readonly type: 'audioBus.create';
      readonly payload: {
        readonly id: string;
        readonly name: string;
        readonly gain?: number;
        readonly pan?: number;
        readonly mute?: boolean;
        readonly solo?: boolean;
        readonly inputs?: readonly string[];
        readonly track?: AudioBus['track'];
        readonly masterLimiter?: AudioBus['masterLimiter'];
      };
    }
  | {
      readonly type: 'audioBus.remove';
      readonly payload: { readonly busId: string };
    }
  | {
      readonly type: 'audioBus.setGain';
      readonly payload: { readonly busId: string; readonly gain: number };
    }
  | {
      readonly type: 'audioBus.setPan';
      readonly payload: { readonly busId: string; readonly pan: number };
    }
  | {
      readonly type: 'audioBus.setMute';
      readonly payload: { readonly busId: string; readonly mute: boolean };
    }
  | {
      readonly type: 'audioBus.setMasterLimiter';
      readonly payload: {
        readonly busId: string;
        readonly masterLimiter: AudioBus['masterLimiter'];
      };
    }
  | {
      readonly type: 'audioEffect.add';
      readonly payload: {
        readonly id: string;
        readonly targetId: string;
        readonly effect: AudioEffect;
      };
    }
  | {
      readonly type: 'audioEffect.remove';
      readonly payload: { readonly effectId: string };
    }
  | {
      readonly type: 'audioEffect.setParams';
      readonly payload: { readonly effectId: string; readonly params: AudioEffect };
    };

export class AudioCommandError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AudioCommandError';
    this.code = code;
  }
}

export interface AudioApplyResult {
  readonly state: AudioState;
  readonly inverse: AudioCommand;
}

export function applyAudioCommand(state: AudioState, command: AudioCommand): AudioApplyResult {
  switch (command.type) {
    case 'audioClip.setGain':
      return applyClipSetGain(state, command.payload);
    case 'audioClip.setPan':
      return applyClipSetPan(state, command.payload);
    case 'audioClip.setMute':
      return applyClipSetMute(state, command.payload);
    case 'audioClip.setSolo':
      return applyClipSetSolo(state, command.payload);
    case 'audioClip.setFade':
      return applyClipSetFade(state, command.payload);
    case 'audioBus.create':
      return applyBusCreate(state, command.payload);
    case 'audioBus.remove':
      return applyBusRemove(state, command.payload);
    case 'audioBus.setGain':
      return applyBusSetGain(state, command.payload);
    case 'audioBus.setPan':
      return applyBusSetPan(state, command.payload);
    case 'audioBus.setMute':
      return applyBusSetMute(state, command.payload);
    case 'audioBus.setMasterLimiter':
      return applyBusSetMasterLimiter(state, command.payload);
    case 'audioEffect.add':
      return applyEffectAdd(state, command.payload);
    case 'audioEffect.remove':
      return applyEffectRemove(state, command.payload);
    case 'audioEffect.setParams':
      return applyEffectSetParams(state, command.payload);
    default: {
      const exhaustive: never = command;
      throw new AudioCommandError(
        'AUDIO_COMMAND_UNKNOWN_TYPE',
        `unknown audio command ${String(exhaustive)}`,
      );
    }
  }
}

function applyClipSetGain(
  state: AudioState,
  payload: { readonly clipId: string; readonly gain: number },
): AudioApplyResult {
  const clip = state.clips[payload.clipId];
  if (!clip) {
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown clip "${payload.clipId}"`);
  }

  const newClips = { ...state.clips, [payload.clipId]: { ...clip, gain: payload.gain } };
  const newState: AudioState = { ...state, clips: newClips };

  return {
    state: newState,
    inverse: {
      type: 'audioClip.setGain',
      payload: { clipId: payload.clipId, gain: clip.gain },
    },
  };
}

function applyClipSetPan(
  state: AudioState,
  payload: { readonly clipId: string; readonly pan: number },
): AudioApplyResult {
  const clip = state.clips[payload.clipId];
  if (!clip) {
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown clip "${payload.clipId}"`);
  }

  const newClips = { ...state.clips, [payload.clipId]: { ...clip, pan: payload.pan } };
  const newState: AudioState = { ...state, clips: newClips };

  return {
    state: newState,
    inverse: {
      type: 'audioClip.setPan',
      payload: { clipId: payload.clipId, pan: clip.pan },
    },
  };
}

function applyClipSetMute(
  state: AudioState,
  payload: { readonly clipId: string; readonly mute: boolean },
): AudioApplyResult {
  const clip = state.clips[payload.clipId];
  if (!clip) {
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown clip "${payload.clipId}"`);
  }

  const newClips = { ...state.clips, [payload.clipId]: { ...clip, mute: payload.mute } };
  const newState: AudioState = { ...state, clips: newClips };

  return {
    state: newState,
    inverse: {
      type: 'audioClip.setMute',
      payload: { clipId: payload.clipId, mute: clip.mute },
    },
  };
}

function applyClipSetSolo(
  state: AudioState,
  payload: { readonly clipId: string; readonly solo: boolean },
): AudioApplyResult {
  const clip = state.clips[payload.clipId];
  if (!clip) {
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown clip "${payload.clipId}"`);
  }

  const newClips = { ...state.clips, [payload.clipId]: { ...clip, solo: payload.solo } };
  const newState: AudioState = { ...state, clips: newClips };

  return {
    state: newState,
    inverse: {
      type: 'audioClip.setSolo',
      payload: { clipId: payload.clipId, solo: clip.solo },
    },
  };
}

function applyClipSetFade(
  state: AudioState,
  payload: {
    readonly clipId: string;
    readonly fadeInUs?: number;
    readonly fadeOutUs?: number;
    readonly fadeInUsWasSet?: boolean;
    readonly fadeOutUsWasSet?: boolean;
  },
): AudioApplyResult {
  const clip = state.clips[payload.clipId];
  if (!clip) {
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown clip "${payload.clipId}"`);
  }

  // Determine whether each fade property should be updated:
  // - If the property is explicitly provided in payload (fadeInUs !== undefined), set it to that value
  // - If *WasSet is true but the property is undefined, that means "explicitly remove this fade" (set to undefined)
  // - Otherwise, leave the existing value untouched
  const hasFadeInInPayload = payload.fadeInUs !== undefined;
  const hasFadeOutInPayload = payload.fadeOutUs !== undefined;
  const shouldSetFadeIn = hasFadeInInPayload || payload.fadeInUsWasSet === true;
  const shouldSetFadeOut = hasFadeOutInPayload || payload.fadeOutUsWasSet === true;
  const shouldRemoveFadeIn = !hasFadeInInPayload && payload.fadeInUsWasSet === true;
  const shouldRemoveFadeOut = !hasFadeOutInPayload && payload.fadeOutUsWasSet === true;

  const nextFadeInUs = shouldRemoveFadeIn
    ? undefined
    : shouldSetFadeIn
      ? payload.fadeInUs
      : clip.fadeInUs;
  const nextFadeOutUs = shouldRemoveFadeOut
    ? undefined
    : shouldSetFadeOut
      ? payload.fadeOutUs
      : clip.fadeOutUs;

  // A fade edit must not replace the clip's selected audio source or discard
  // other properties carried by the project document.
  const { fadeInUs: _fadeInUs, fadeOutUs: _fadeOutUs, ...clipWithoutFades } = clip;
  const newConfig: AudioClipConfig = {
    ...clipWithoutFades,
    ...(nextFadeInUs !== undefined ? { fadeInUs: nextFadeInUs } : {}),
    ...(nextFadeOutUs !== undefined ? { fadeOutUs: nextFadeOutUs } : {}),
  };

  const newClips = { ...state.clips, [payload.clipId]: newConfig };
  const newState: AudioState = { ...state, clips: newClips };

  // Inverse payload: include original fade values AND flags indicating which were originally set.
  // For inverse, we ALWAYS set WasSet=true for both fades so the inverse command explicitly
  // restores/removes them. If the original clip didn't have a fade, fadeInUs will be undefined
  // and WasSet=true means "explicitly remove this fade".
  const inversePayload = {
    clipId: payload.clipId,
    fadeInUs: clip.fadeInUs,
    fadeOutUs: clip.fadeOutUs,
    fadeInUsWasSet: true,
    fadeOutUsWasSet: true,
  };

  return {
    state: newState,
    inverse: {
      type: 'audioClip.setFade',
      payload: inversePayload as {
        readonly clipId: string;
        readonly fadeInUs?: number;
        readonly fadeOutUs?: number;
        readonly fadeInUsWasSet?: boolean;
        readonly fadeOutUsWasSet?: boolean;
      },
    },
  };
}

function applyBusCreate(
  state: AudioState,
  payload: {
    readonly id: string;
    readonly name: string;
    readonly gain?: number;
    readonly pan?: number;
    readonly mute?: boolean;
    readonly solo?: boolean;
    readonly inputs?: readonly string[];
    readonly track?: AudioBus['track'];
    readonly masterLimiter?: AudioBus['masterLimiter'];
  },
): AudioApplyResult {
  if (state.buses.some((b) => b.id === payload.id)) {
    throw new AudioCommandError(
      'AUDIO_COMMAND_DUPLICATE_ID',
      `bus id "${payload.id}" already exists`,
    );
  }

  const newBus: AudioBus = {
    id: payload.id,
    name: payload.name,
    gain: payload.gain ?? 1.0,
    pan: payload.pan ?? 0,
    mute: payload.mute ?? false,
    solo: payload.solo ?? false,
    inputs: payload.inputs ?? [],
    ...(payload.track === undefined ? {} : { track: payload.track }),
    ...(payload.masterLimiter === undefined ? {} : { masterLimiter: payload.masterLimiter }),
  };

  const newBuses = [...state.buses, newBus];
  const newState: AudioState = { ...state, buses: newBuses };

  return {
    state: newState,
    inverse: {
      type: 'audioBus.remove',
      payload: { busId: payload.id },
    },
  };
}

function applyBusRemove(state: AudioState, payload: { readonly busId: string }): AudioApplyResult {
  const busIndex = state.buses.findIndex((b) => b.id === payload.busId);
  if (busIndex === -1) {
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown bus "${payload.busId}"`);
  }

  const bus = state.buses[busIndex]!;
  const newBuses = [...state.buses.slice(0, busIndex), ...state.buses.slice(busIndex + 1)];
  const newState: AudioState = { ...state, buses: newBuses };

  return {
    state: newState,
    inverse: {
      type: 'audioBus.create',
      payload: {
        id: bus.id,
        name: bus.name,
        gain: bus.gain,
        pan: bus.pan,
        mute: bus.mute,
        solo: bus.solo,
        inputs: bus.inputs,
        ...(bus.track === undefined ? {} : { track: bus.track }),
        ...(bus.masterLimiter === undefined ? {} : { masterLimiter: bus.masterLimiter }),
      },
    },
  };
}

function applyBusSetGain(
  state: AudioState,
  payload: { readonly busId: string; readonly gain: number },
): AudioApplyResult {
  const busIndex = state.buses.findIndex((b) => b.id === payload.busId);
  if (busIndex === -1) {
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown bus "${payload.busId}"`);
  }

  const bus = state.buses[busIndex]!;
  const newBuses = [
    ...state.buses.slice(0, busIndex),
    { ...bus, gain: payload.gain },
    ...state.buses.slice(busIndex + 1),
  ];
  const newState: AudioState = { ...state, buses: newBuses };

  return {
    state: newState,
    inverse: {
      type: 'audioBus.setGain',
      payload: { busId: payload.busId, gain: bus.gain },
    },
  };
}

function applyBusSetPan(
  state: AudioState,
  payload: { readonly busId: string; readonly pan: number },
): AudioApplyResult {
  const busIndex = state.buses.findIndex((b) => b.id === payload.busId);
  if (busIndex === -1)
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown bus "${payload.busId}"`);
  const bus = state.buses[busIndex]!;
  const next = { ...bus, pan: Math.max(-1, Math.min(1, payload.pan)) };
  return {
    state: {
      ...state,
      buses: state.buses.map((candidate) => (candidate.id === bus.id ? next : candidate)),
    },
    inverse: { type: 'audioBus.setPan', payload: { busId: bus.id, pan: bus.pan } },
  };
}

function applyBusSetMute(
  state: AudioState,
  payload: { readonly busId: string; readonly mute: boolean },
): AudioApplyResult {
  const busIndex = state.buses.findIndex((b) => b.id === payload.busId);
  if (busIndex === -1)
    throw new AudioCommandError('AUDIO_COMMAND_UNKNOWN_TARGET', `unknown bus "${payload.busId}"`);
  const bus = state.buses[busIndex]!;
  return {
    state: {
      ...state,
      buses: state.buses.map((candidate) =>
        candidate.id === bus.id ? { ...bus, mute: payload.mute } : candidate,
      ),
    },
    inverse: { type: 'audioBus.setMute', payload: { busId: bus.id, mute: bus.mute } },
  };
}

function applyBusSetMasterLimiter(
  state: AudioState,
  payload: { readonly busId: string; readonly masterLimiter: AudioBus['masterLimiter'] },
): AudioApplyResult {
  const bus = state.buses.find((candidate) => candidate.id === 'master') ?? state.buses[0];
  if (bus === undefined || bus.id !== payload.busId) {
    throw new AudioCommandError(
      'AUDIO_COMMAND_UNKNOWN_TARGET',
      `unknown master bus "${payload.busId}"`,
    );
  }
  const setting = payload.masterLimiter;
  if (
    setting !== undefined &&
    (setting === null ||
      typeof setting !== 'object' ||
      Array.isArray(setting) ||
      typeof setting.enabled !== 'boolean' ||
      typeof setting.ceiling !== 'number' ||
      !Number.isFinite(setting.ceiling) ||
      setting.ceiling < -120 ||
      setting.ceiling > 0 ||
      !Number.isSafeInteger(setting.releaseUs) ||
      setting.releaseUs < 0)
  ) {
    throw new AudioCommandError('AUDIO_COMMAND_INVALID_VALUE', 'invalid master limiter setting');
  }
  const { masterLimiter: _previous, ...withoutLimiter } = bus;
  const next =
    setting === undefined ? withoutLimiter : { ...withoutLimiter, masterLimiter: setting };
  return {
    state: {
      ...state,
      buses: state.buses.map((candidate) => (candidate === bus ? next : candidate)),
    },
    inverse: {
      type: 'audioBus.setMasterLimiter',
      payload: { busId: bus.id, masterLimiter: bus.masterLimiter },
    },
  };
}

function applyEffectAdd(
  state: AudioState,
  payload: {
    readonly id: string;
    readonly targetId: string;
    readonly effect: AudioEffect;
  },
): AudioApplyResult {
  if (state.effects.some((e) => e.id === payload.id)) {
    throw new AudioCommandError(
      'AUDIO_COMMAND_DUPLICATE_ID',
      `effect id "${payload.id}" already exists`,
    );
  }

  const newEffect: AudioEffectInstance = {
    id: payload.id,
    targetId: payload.targetId,
    effect: payload.effect,
  };

  const newEffects = [...state.effects, newEffect];
  const newState: AudioState = { ...state, effects: newEffects };

  return {
    state: newState,
    inverse: {
      type: 'audioEffect.remove',
      payload: { effectId: payload.id },
    },
  };
}

function applyEffectRemove(
  state: AudioState,
  payload: { readonly effectId: string },
): AudioApplyResult {
  const effectIndex = state.effects.findIndex((e) => e.id === payload.effectId);
  if (effectIndex === -1) {
    throw new AudioCommandError(
      'AUDIO_COMMAND_UNKNOWN_TARGET',
      `unknown effect "${payload.effectId}"`,
    );
  }

  const effect = state.effects[effectIndex]!;
  const newEffects = [
    ...state.effects.slice(0, effectIndex),
    ...state.effects.slice(effectIndex + 1),
  ];
  const newState: AudioState = { ...state, effects: newEffects };

  return {
    state: newState,
    inverse: {
      type: 'audioEffect.add',
      payload: {
        id: effect.id,
        targetId: effect.targetId,
        effect: effect.effect,
      },
    },
  };
}

function applyEffectSetParams(
  state: AudioState,
  payload: { readonly effectId: string; readonly params: AudioEffect },
): AudioApplyResult {
  const effectIndex = state.effects.findIndex((e) => e.id === payload.effectId);
  if (effectIndex === -1) {
    throw new AudioCommandError(
      'AUDIO_COMMAND_UNKNOWN_TARGET',
      `unknown effect "${payload.effectId}"`,
    );
  }

  const effect = state.effects[effectIndex]!;
  const newEffect: AudioEffectInstance = {
    id: effect.id,
    targetId: effect.targetId,
    effect: payload.params,
  };

  const newEffects = [
    ...state.effects.slice(0, effectIndex),
    newEffect,
    ...state.effects.slice(effectIndex + 1),
  ];
  const newState: AudioState = { ...state, effects: newEffects };

  return {
    state: newState,
    inverse: {
      type: 'audioEffect.setParams',
      payload: { effectId: payload.effectId, params: effect.effect },
    },
  };
}
