import type { AudioState } from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject, VideoClip } from '@joy-media/project-schema';
import {
  flattenRootTimelineVideoClips,
  type RootTimelineVideoClip,
} from './timeline-nested-playback.js';
import {
  hasEligibleAudioClipSolo,
  isSupportedAudioClip as isSupportedClip,
} from './audio-solo-eligibility.js';

export interface AudioLaneDecodedClip {
  readonly channels: readonly Float32Array[];
  readonly sampleRate: number;
}

export interface AudioLaneMonitorInput {
  readonly projectId: string;
  readonly timeline: SpikeProject;
  readonly visual?: JoyProjectV1;
  readonly audio: AudioState;
  readonly playheadUs: number;
  readonly playing: boolean;
  readonly seekRevision?: number;
  readonly context: AudioContext;
  readonly analyser?: AnalyserNode;
  readonly decode: (
    clip: VideoClip,
    assetId: string,
    sampleRate: number,
    signal: AbortSignal,
  ) => Promise<AudioLaneDecodedClip | undefined>;
}

export const AUDIO_LANE_MAX_VOICE_BYTES = 48 * 1024 * 1024;

interface ActiveVoice {
  readonly key: string;
  readonly endUs: number;
  readonly source: AudioBufferSourceNode;
  readonly gain: GainNode;
  readonly pan: StereoPannerNode;
}

interface PendingDecode {
  readonly key: string;
  readonly epoch: number;
  readonly controller: AbortController;
}

interface CachedVoice {
  readonly buffer: AudioBuffer;
  readonly bytes: number;
}

const MAX_BUFFER_CACHE_BYTES = AUDIO_LANE_MAX_VOICE_BYTES;
const MAX_ACTIVE_VOICES = 4;
const MAX_CONCURRENT_DECODES = 2;
const MAX_FAILED_KEYS = 128;
const SEEK_DISCONTINUITY_TOLERANCE_US = 250_000;

function voiceKey(projectId: string, clip: VideoClip, assetId: string): string {
  return [
    projectId,
    clip.id,
    assetId,
    clip.startUs,
    clip.sourceInUs,
    clip.durationUs,
    clip.playbackRate ?? 1,
    clip.reversed === true,
  ].join('\0');
}

/** A playback-clocked WebAudio lane for independently placed audio clips. */
export class AudioLaneMonitor {
  readonly #active = new Map<string, ActiveVoice>();
  readonly #pending = new Map<string, PendingDecode>();
  readonly #cache = new Map<string, CachedVoice>();
  readonly #failed = new Set<string>();
  #cacheBytes = 0;
  #timeline: SpikeProject | undefined;
  #visual: JoyProjectV1 | undefined;
  #leaves = new Map<string, RootTimelineVideoClip>();
  #soloLeaves: readonly RootTimelineVideoClip[] = [];
  #input: AudioLaneMonitorInput | undefined;
  #lastTick:
    | {
        readonly playheadUs: number;
        readonly contextTime: number;
        readonly playing: boolean;
        readonly seekRevision: number;
      }
    | undefined;
  #epoch = 0;

  sync(input: AudioLaneMonitorInput): void {
    if (
      this.#input !== undefined &&
      (this.#input.projectId !== input.projectId || this.#input.context !== input.context)
    ) {
      this.#stopAll();
      this.#cache.clear();
      this.#failed.clear();
      this.#cacheBytes = 0;
      this.#epoch += 1;
      this.#lastTick = undefined;
    }
    this.#input = input;
    const now = input.context.currentTime;
    const discontinuity =
      input.playing &&
      this.#lastTick?.playing === true &&
      (this.#lastTick.seekRevision !== (input.seekRevision ?? 0) ||
        Math.abs(
          input.playheadUs -
            (this.#lastTick.playheadUs + (now - this.#lastTick.contextTime) * 1_000_000),
        ) > SEEK_DISCONTINUITY_TOLERANCE_US);
    if (!input.playing || discontinuity) {
      this.#stopAll();
      this.#epoch += 1;
    }
    this.#lastTick = {
      playheadUs: input.playheadUs,
      contextTime: now,
      playing: input.playing,
      seekRevision: input.seekRevision ?? 0,
    };
    if (!input.playing) return;

    if (this.#timeline !== input.timeline || this.#visual !== input.visual) {
      this.#timeline = input.timeline;
      this.#visual = input.visual;
      this.#leaves = new Map(
        flattenRootTimelineVideoClips(input.timeline, 'audio', input.visual).map((clip) => [
          JSON.stringify(clip.compositionPath),
          clip,
        ]),
      );
      this.#soloLeaves = flattenRootTimelineVideoClips(input.timeline, undefined, input.visual);
    }
    const activeIds = new Set<string>();
    const hasSolo = this.#hasEligibleSolo(input);
    const master = input.audio.buses.find((bus) => bus.id === 'master') ?? input.audio.buses[0];

    for (const [placementId, clip] of this.#leaves) {
      if (
        !isSupportedClip(clip) ||
        input.playheadUs < clip.startUs ||
        input.playheadUs >= clip.startUs + clip.durationUs
      )
        continue;
      activeIds.add(placementId);
      const config = input.audio.clips[clip.id] ?? {
        gain: 1,
        pan: 0,
        mute: false,
        solo: false,
      };
      const assetId = config.sourceAssetId ?? clip.assetId;
      const key = voiceKey(input.projectId, clip, assetId);
      let active = this.#active.get(placementId);
      if (active !== undefined && active.key !== key) {
        this.#stop(placementId, active);
        active = undefined;
      }
      if (active !== undefined) {
        this.#setMix(active, config, clip.isTrackMuted === true, hasSolo, master);
        continue;
      }
      if (
        clip.isTrackMuted === true ||
        config.mute ||
        (hasSolo && !config.solo) ||
        master?.mute === true ||
        this.#active.size >= MAX_ACTIVE_VOICES ||
        this.#pending.size >= MAX_CONCURRENT_DECODES ||
        this.#failed.has(key)
      )
        continue;
      const previous = this.#pending.get(placementId);
      if (previous !== undefined) {
        if (previous.key !== key) previous.controller.abort();
        continue;
      }
      const pending = { key, epoch: this.#epoch, controller: new AbortController() };
      this.#pending.set(placementId, pending);
      void this.#prepareAndStart(placementId, clip, assetId, pending);
    }
    for (const [clipId, pending] of this.#pending) {
      if (!activeIds.has(clipId)) pending.controller.abort();
    }
    for (const [clipId, active] of this.#active) {
      if (!activeIds.has(clipId) || input.playheadUs >= active.endUs) this.#stop(clipId, active);
    }
  }

  dispose(): void {
    this.#stopAll();
    this.#cache.clear();
    this.#failed.clear();
    this.#cacheBytes = 0;
    this.#timeline = undefined;
    this.#visual = undefined;
    this.#leaves.clear();
    this.#soloLeaves = [];
    this.#input = undefined;
    this.#lastTick = undefined;
    this.#epoch += 1;
  }

  async #prepareAndStart(
    placementId: string,
    clip: RootTimelineVideoClip,
    assetId: string,
    pending: PendingDecode,
  ): Promise<void> {
    const initial = this.#input;
    if (initial === undefined) return;
    const { key, epoch, controller } = pending;
    const { signal } = controller;
    let unownedVoice: ActiveVoice | undefined;
    try {
      let cached = this.#cache.get(key);
      if (cached === undefined) {
        const decoded = await initial.decode(clip, assetId, initial.context.sampleRate, signal);
        if (signal.aborted) return;
        if (decoded === undefined) {
          this.#markFailed(key);
          return;
        }
        const bytes = decoded.channels.reduce((sum, channel) => sum + channel.byteLength, 0);
        if (bytes > MAX_BUFFER_CACHE_BYTES) {
          this.#markFailed(key);
          return;
        }
        const decodeContext = this.#input;
        if (
          decodeContext === undefined ||
          decodeContext.projectId !== initial.projectId ||
          decodeContext.context !== initial.context ||
          epoch !== this.#epoch
        )
          return;
        const buffer = decodeContext.context.createBuffer(
          decoded.channels.length,
          decoded.channels[0]?.length ?? 0,
          decoded.sampleRate,
        );
        decoded.channels.forEach((channel, index) =>
          buffer.copyToChannel(new Float32Array(channel), index),
        );
        cached = { buffer, bytes };
        this.#cacheVoice(key, cached);
      }
      const current = this.#input;
      if (
        current === undefined ||
        current.projectId !== initial.projectId ||
        current.context !== initial.context ||
        epoch !== this.#epoch ||
        !current.playing
      )
        return;
      const currentClip = this.#leaves.get(placementId);
      if (
        currentClip === undefined ||
        !isSupportedClip(currentClip) ||
        voiceKey(
          current.projectId,
          currentClip,
          current.audio.clips[clip.id]?.sourceAssetId ?? currentClip.assetId,
        ) !== key ||
        current.playheadUs < currentClip.startUs ||
        current.playheadUs >= currentClip.startUs + currentClip.durationUs
      )
        return;
      const audioConfig = current.audio.clips[clip.id] ?? {
        gain: 1,
        pan: 0,
        mute: false,
        solo: false,
      };
      const currentHasSolo = this.#hasEligibleSolo(current);
      const currentMaster =
        current.audio.buses.find((bus) => bus.id === 'master') ?? current.audio.buses[0];
      if (this.#active.size >= MAX_ACTIVE_VOICES) return;
      const source = current.context.createBufferSource();
      source.buffer = cached.buffer;
      const gain = current.context.createGain();
      const pan = current.context.createStereoPanner();
      source.connect(gain).connect(pan).connect(current.context.destination);
      if (current.analyser !== undefined) pan.connect(current.analyser);
      this.#setMix(
        (unownedVoice = {
          key,
          endUs: currentClip.startUs + currentClip.durationUs,
          source,
          gain,
          pan,
        }),
        audioConfig,
        currentClip.isTrackMuted === true,
        currentHasSolo,
        currentMaster,
      );
      const offsetUs = current.playheadUs - currentClip.startUs;
      source.start(current.context.currentTime + 0.01, offsetUs / 1_000_000);
      const active = unownedVoice;
      if (active === undefined) return;
      this.#active.set(placementId, active);
      unownedVoice = undefined;
      source.onended = () => {
        if (this.#active.get(placementId) === active) this.#stop(placementId, active);
      };
    } catch {
      // A non-decodable or unsupported source stays silent; monitor failures must not stop video.
      if (!signal.aborted) this.#markFailed(key);
      if (unownedVoice !== undefined) this.#disconnect(unownedVoice);
    } finally {
      // An aborted decoder can still be unwinding. It owns its slot until settlement.
      this.#pending.delete(placementId);
      queueMicrotask(() => {
        const latest = this.#input;
        if (latest?.playing === true) this.sync(latest);
      });
    }
  }

  #markFailed(key: string): void {
    this.#failed.delete(key);
    this.#failed.add(key);
    while (this.#failed.size > MAX_FAILED_KEYS) {
      const oldest = this.#failed.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#failed.delete(oldest);
    }
  }

  #hasEligibleSolo(input: AudioLaneMonitorInput): boolean {
    return hasEligibleAudioClipSolo(
      this.#soloLeaves,
      input.visual?.assets ?? {},
      input.audio.clips,
    );
  }

  #setMix(
    active: ActiveVoice,
    config: AudioState['clips'][string],
    trackMuted: boolean,
    hasSolo: boolean,
    master: AudioState['buses'][number] | undefined,
  ): void {
    const audible = !trackMuted && !config.mute && (!hasSolo || config.solo) && !master?.mute;
    active.gain.gain.value = audible ? config.gain * (master?.gain ?? 1) : 0;
    active.pan.pan.value = Math.max(-1, Math.min(1, config.pan + (master?.pan ?? 0)));
  }

  #cacheVoice(key: string, voice: CachedVoice): void {
    if (voice.bytes > MAX_BUFFER_CACHE_BYTES || this.#cache.has(key)) return;
    while (this.#cacheBytes + voice.bytes > MAX_BUFFER_CACHE_BYTES) {
      const oldestKey = this.#cache.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.#cache.get(oldestKey);
      this.#cache.delete(oldestKey);
      this.#cacheBytes -= oldest?.bytes ?? 0;
    }
    this.#cache.set(key, voice);
    this.#cacheBytes += voice.bytes;
  }

  #stop(clipId: string, active: ActiveVoice): void {
    this.#active.delete(clipId);
    this.#disconnect(active);
  }

  #disconnect(active: ActiveVoice): void {
    try {
      active.source.stop();
    } catch {
      // The source may have naturally ended between the clock update and stop.
    }
    active.source.disconnect();
    active.gain.disconnect();
    active.pan.disconnect();
  }

  #stopAll(): void {
    for (const [clipId, active] of this.#active) this.#stop(clipId, active);
    for (const pending of this.#pending.values()) pending.controller.abort();
  }
}
