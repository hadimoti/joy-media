import type { AudioState } from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject, VideoClip } from '@joy-media/project-schema';
import {
  flattenRootTimelineVideoClips,
  UnsupportedClippedTimeRemapError,
  type RootTimelineVideoClip,
} from './timeline-nested-playback.js';
import {
  hasEligibleAudioClipSolo,
  isSupportedAudioClip as isSupportedClip,
} from './audio-solo-eligibility.js';
import { connectPreviewMixSource } from './preview-mix-bus.js';

export interface AudioLaneDecodedClip {
  readonly channels: readonly Float32Array[];
  readonly sampleRate: number;
}

export interface AudioLaneMonitorInput {
  readonly canPlayAuthoredRemap?: (clip: RootTimelineVideoClip) => boolean;
  readonly projectId: string;
  readonly timeline: SpikeProject;
  readonly visual?: JoyProjectV1;
  readonly audio: AudioState;
  readonly playheadUs: number;
  readonly playing: boolean;
  readonly seekRevision?: number;
  readonly context: AudioContext;
  readonly output?: AudioNode;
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
  destination?: AudioNode;
  trackGroup?: TrackGroup | undefined;
  readonly meter?: {
    readonly splitter: ChannelSplitterNode;
    readonly left: AnalyserNode;
    readonly right: AnalyserNode;
  };
}

interface TrackGroup {
  readonly key: string;
  references: number;
  readonly gain: GainNode;
  readonly pan: StereoPannerNode;
  readonly masterGain: GainNode;
  readonly masterPan: StereoPannerNode;
  readonly splitter: ChannelSplitterNode;
  readonly left: AnalyserNode;
  readonly right: AnalyserNode;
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
  readonly #trackGroups = new Map<string, TrackGroup>();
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
  #programActive = false;
  #preparedProgram:
    | {
        readonly input: AudioLaneMonitorInput;
        readonly voices: readonly {
          readonly clip: RootTimelineVideoClip;
          readonly assetId: string;
          readonly cached: CachedVoice;
        }[];
      }
    | undefined;

  /** Decode the bounded program before starting a shared context clock. */
  async prepare(
    input: AudioLaneMonitorInput,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<void> {
    this.sync({ ...input, playing: false });
    this.#preparedProgram = undefined;
    const leaves = flattenRootTimelineVideoClips(input.timeline, 'audio', input.visual);
    const active = leaves.filter((clip) => input.playheadUs < clip.startUs + clip.durationUs);
    if (active.some((clip) => !isSupportedClip(clip)))
      throw new Error('An audio clip uses unsupported playback timing.');
    if (active.length > 256)
      throw new Error('Audio-only playback supports at most 256 scheduled clips.');
    const boundaries = active
      .flatMap((clip) => [
        { time: Math.max(input.playheadUs, clip.startUs), delta: 1 },
        { time: clip.startUs + clip.durationUs, delta: -1 },
      ])
      .sort((a, b) => a.time - b.time || a.delta - b.delta);
    let simultaneous = 0;
    for (const boundary of boundaries) {
      simultaneous += boundary.delta;
      if (simultaneous > MAX_ACTIVE_VOICES)
        throw new Error('Too many audio clips overlap for playback.');
    }
    let totalBytes = 0;
    const decodedBySource = new Map<string, CachedVoice>();
    const voices: { clip: RootTimelineVideoClip; assetId: string; cached: CachedVoice }[] = [];
    for (const clip of active) {
      signal.throwIfAborted();
      const assetId = input.audio.clips[clip.id]?.sourceAssetId ?? clip.assetId;
      const key = voiceKey(input.projectId, clip, assetId);
      const decodeKey = JSON.stringify([
        assetId,
        clip.sourceInUs,
        clip.durationUs,
        clip.playbackRate ?? 1,
        clip.reversed === true,
      ]);
      let cached = decodedBySource.get(decodeKey);
      if (cached === undefined) {
        const decoded = await input.decode(clip, assetId, input.context.sampleRate, signal);
        signal.throwIfAborted();
        if (!current()) return;
        if (decoded === undefined)
          throw new Error(`Audio source ${assetId} is unavailable or too large to preview.`);
        const bytes = decoded.channels.reduce((sum, channel) => sum + channel.byteLength, 0);
        if (bytes > MAX_BUFFER_CACHE_BYTES)
          throw new Error(`Audio source ${assetId} is too large to preview.`);
        if (totalBytes + bytes > MAX_BUFFER_CACHE_BYTES)
          throw new Error('Audio-only program exceeds the 48 MiB preview limit.');
        const buffer = input.context.createBuffer(
          decoded.channels.length,
          decoded.channels[0]?.length ?? 0,
          decoded.sampleRate,
        );
        decoded.channels.forEach((channel, index) =>
          buffer.copyToChannel(new Float32Array(channel), index),
        );
        cached = { buffer, bytes };
        totalBytes += bytes;
        decodedBySource.set(decodeKey, cached);
      }
      voices.push({ clip, assetId, cached });
      this.#failed.delete(key);
    }
    signal.throwIfAborted();
    if (current()) this.#preparedProgram = { input, voices };
  }

  /** Schedule every prepared voice on the same AudioContext timeline. */
  startPreparedProgram(
    input: AudioLaneMonitorInput,
    signal: AbortSignal,
    current: () => boolean,
  ): number {
    const prepared = this.#preparedProgram;
    if (
      prepared === undefined ||
      prepared.input.timeline !== input.timeline ||
      prepared.input.visual !== input.visual ||
      prepared.input.projectId !== input.projectId ||
      prepared.input.playheadUs !== input.playheadUs ||
      prepared.input.context !== input.context
    )
      throw new Error('Audio playback preparation is stale.');
    this.#preparedProgram = undefined;
    this.#input = { ...input, playing: true };
    this.#timeline = input.timeline;
    this.#visual = input.visual;
    this.#soloLeaves = flattenRootTimelineVideoClips(input.timeline, undefined, input.visual);
    this.#leaves = new Map(
      flattenRootTimelineVideoClips(input.timeline, 'audio', input.visual).map((clip) => [
        JSON.stringify(clip.compositionPath),
        clip,
      ]),
    );
    this.#programActive = true;
    const ownerEpoch = this.#epoch;
    const voices: {
      readonly id: string;
      readonly clip: RootTimelineVideoClip;
      readonly voice: ActiveVoice;
    }[] = [];
    try {
      for (const { clip, assetId, cached } of prepared.voices) {
        signal.throwIfAborted();
        if (!current() || this.#epoch !== ownerEpoch)
          throw new Error('Audio playback preparation is stale.');
        const id = JSON.stringify(clip.compositionPath);
        voices.push({
          id,
          clip,
          voice: this.#createVoice(input, clip, cached, voiceKey(input.projectId, clip, assetId)),
        });
      }
      signal.throwIfAborted();
      if (!current() || this.#epoch !== ownerEpoch)
        throw new Error('Audio playback preparation is stale.');
      const anchor = input.context.currentTime + 0.1;
      this.#lastTick = {
        playheadUs: input.playheadUs,
        contextTime: anchor,
        playing: true,
        seekRevision: input.seekRevision ?? 0,
      };
      for (const { id, clip, voice } of voices) {
        signal.throwIfAborted();
        if (!current() || this.#epoch !== ownerEpoch)
          throw new Error('Audio playback preparation is stale.');
        const when = anchor + Math.max(0, clip.startUs - input.playheadUs) / 1_000_000;
        if (when <= input.context.currentTime)
          throw new Error('Audio playback could not be scheduled in time.');
        const offsetUs = Math.max(0, input.playheadUs - clip.startUs);
        voice.source.start(when, offsetUs / 1_000_000, (clip.durationUs - offsetUs) / 1_000_000);
        signal.throwIfAborted();
        if (!current() || this.#epoch !== ownerEpoch)
          throw new Error('Audio playback preparation is stale.');
        this.#active.set(id, voice);
        voice.source.onended = () => {
          if (this.#active.get(id) === voice) this.#stop(id, voice);
        };
      }
      return anchor;
    } catch (error) {
      for (const { id, voice } of voices) {
        if (this.#active.get(id) === voice) this.#active.delete(id);
        this.#disconnect(voice);
      }
      if (this.#epoch === ownerEpoch) {
        this.#stopAll();
        this.#lastTick = undefined;
      }
      throw error;
    }
  }

  /** Root-clip preview tap. Null is silent; undefined means active audio is not measurable yet. */
  readClipAnalyser(clipId: string):
    | {
        readonly left: AnalyserNode;
        readonly right: AnalyserNode;
        readonly position: 'pre-track' | 'post-master';
      }
    | null
    | undefined {
    const input = this.#input;
    if (!input?.playing) return null;
    const placementId = JSON.stringify([clipId]);
    const clip = this.#leaves.get(placementId);
    if (
      !clip ||
      input.playheadUs < clip.startUs ||
      input.playheadUs >= clip.startUs + clip.durationUs
    )
      return null;
    const config = input.audio.clips[clip.id] ?? { gain: 1, pan: 0, mute: false, solo: false };
    const master = input.audio.buses.find((bus) => bus.id === 'master') ?? input.audio.buses[0];
    const voice = this.#active.get(placementId);
    const grouped =
      voice === undefined
        ? clip.sourceTrack !== undefined && this.#trackBus(input, clip.sourceTrack) !== undefined
        : voice.trackGroup !== undefined;
    if (
      clip.isTrackMuted === true ||
      config.mute ||
      (this.#hasEligibleSolo(input) && !config.solo) ||
      (!grouped && master?.mute === true)
    )
      return null;
    if (voice?.meter === undefined) return undefined;
    return {
      left: voice.meter.left,
      right: voice.meter.right,
      position: voice.trackGroup === undefined ? 'post-master' : 'pre-track',
    };
  }

  readTrackAnalyser(
    compositionId: string,
    trackId: string,
  ): { readonly left: AnalyserNode; readonly right: AnalyserNode } | null | undefined {
    const input = this.#input;
    if (!input?.playing) return null;
    const bus = this.#trackBus(input, { compositionId, trackId });
    if (bus === undefined) return undefined;
    const hasBoundTrack = input.audio.buses.some(
      (item) =>
        item.track !== undefined &&
        input.timeline.compositions[item.track.compositionId]?.tracks.some(
          (track) => track.id === item.track!.trackId,
        ),
    );
    const busSolo =
      hasBoundTrack &&
      input.audio.buses.some(
        (item) =>
          item.solo &&
          (item.track === undefined ||
            input.timeline.compositions[item.track.compositionId]?.tracks.some(
              (track) => track.id === item.track!.trackId,
            )),
      );
    if (bus.mute || (busSolo && !bus.solo)) return null;
    const hasSolo = this.#hasEligibleSolo(input);
    const group = this.#trackGroups.get(bus.id);
    let audible = false;
    for (const [id, clip] of this.#leaves) {
      if (
        clip.sourceTrack?.compositionId !== compositionId ||
        clip.sourceTrack.trackId !== trackId ||
        input.playheadUs < clip.startUs ||
        input.playheadUs >= clip.startUs + clip.durationUs
      )
        continue;
      const config = input.audio.clips[clip.id] ?? { gain: 1, pan: 0, mute: false, solo: false };
      if (clip.isTrackMuted === true || config.mute || (hasSolo && !config.solo)) continue;
      audible = true;
      const voice = this.#active.get(id);
      if (
        !isSupportedClip(clip) ||
        voice === undefined ||
        voice.trackGroup !== group ||
        voice.key !== voiceKey(input.projectId, clip, config.sourceAssetId ?? clip.assetId)
      )
        return undefined;
    }
    return audible ? group : null;
  }

  sync(input: AudioLaneMonitorInput): void {
    if (
      this.#input !== undefined &&
      (this.#input.projectId !== input.projectId ||
        this.#input.context !== input.context ||
        (this.#input.output ?? this.#input.context.destination) !==
          (input.output ?? input.context.destination))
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

    if (this.#programActive) {
      const hasSolo = this.#hasEligibleSolo(input);
      const master = input.audio.buses.find((bus) => bus.id === 'master') ?? input.audio.buses[0];
      for (const [id, voice] of this.#active) {
        const clip = this.#leaves.get(id);
        if (clip === undefined) continue;
        const config = input.audio.clips[clip.id] ?? { gain: 1, pan: 0, mute: false, solo: false };
        this.#routeVoice(voice, input, clip);
        this.#setMix(voice, config, clip.isTrackMuted === true, hasSolo, master, input);
      }
      return;
    }

    if (this.#timeline !== input.timeline || this.#visual !== input.visual) {
      try {
        const leaves = flattenRootTimelineVideoClips(input.timeline, 'audio', input.visual);
        this.#soloLeaves = flattenRootTimelineVideoClips(input.timeline, undefined, input.visual);
        this.#leaves = new Map(leaves.map((clip) => [JSON.stringify(clip.compositionPath), clip]));
      } catch (error) {
        if (!(error instanceof UnsupportedClippedTimeRemapError)) throw error;
        this.dispose();
        return;
      }
      this.#timeline = input.timeline;
      this.#visual = input.visual;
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
        this.#routeVoice(active, input, clip);
        this.#setMix(active, config, clip.isTrackMuted === true, hasSolo, master, input);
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
      if (this.#active.size >= MAX_ACTIVE_VOICES) return;
      unownedVoice = this.#createVoice(current, currentClip, cached, key);
      const offsetUs = Math.max(0, current.playheadUs - currentClip.startUs);
      unownedVoice.source.start(current.context.currentTime + 0.01, offsetUs / 1_000_000);
      const active = unownedVoice;
      this.#active.set(placementId, active);
      unownedVoice = undefined;
      active.source.onended = () => {
        if (this.#active.get(placementId) === active) this.#stop(placementId, active);
      };
    } catch {
      // A non-decodable or unsupported source stays silent; monitor failures must not stop video.
      if (!signal.aborted) this.#markFailed(key);
      if (unownedVoice !== undefined) this.#disconnect(unownedVoice);
    } finally {
      // An aborted decoder can still be unwinding. It owns its slot until settlement.
      if (this.#pending.get(placementId) === pending) this.#pending.delete(placementId);
      queueMicrotask(() => {
        const latest = this.#input;
        if (latest?.playing === true) this.sync(latest);
      });
    }
  }

  #createVoice(
    current: AudioLaneMonitorInput,
    currentClip: RootTimelineVideoClip,
    cached: CachedVoice,
    key: string,
  ): ActiveVoice {
    let source: AudioBufferSourceNode | undefined;
    let gain: GainNode | undefined;
    let pan: StereoPannerNode | undefined;
    let splitter: ChannelSplitterNode | undefined;
    let left: AnalyserNode | undefined;
    let right: AnalyserNode | undefined;
    let voice: ActiveVoice | undefined;
    try {
      const audioConfig = current.audio.clips[currentClip.id] ?? {
        gain: 1,
        pan: 0,
        mute: false,
        solo: false,
      };
      const currentHasSolo = this.#hasEligibleSolo(current);
      const currentMaster =
        current.audio.buses.find((bus) => bus.id === 'master') ?? current.audio.buses[0];
      source = current.context.createBufferSource();
      source.buffer = cached.buffer;
      gain = current.context.createGain();
      pan = current.context.createStereoPanner();
      source.connect(gain).connect(pan);

      // A side tap never connects to the speakers and must not make audio playback fail.
      try {
        splitter = current.context.createChannelSplitter(2);
        left = current.context.createAnalyser();
        right = current.context.createAnalyser();
        left.fftSize = right.fftSize = 2048;
        pan.connect(splitter);
        splitter.connect(left, 0);
        splitter.connect(right, 1);
      } catch {
        if (splitter !== undefined) {
          try {
            pan.disconnect(splitter);
          } catch {
            /* A failed tap may not have been connected. */
          }
          try {
            splitter.disconnect();
          } catch {
            /* Tap cleanup cannot stop audio. */
          }
        }
        try {
          left?.disconnect();
        } catch {
          /* Tap cleanup cannot stop audio. */
        }
        try {
          right?.disconnect();
        } catch {
          /* Tap cleanup cannot stop audio. */
        }
        splitter = undefined;
      }
      const meter =
        splitter !== undefined && left !== undefined && right !== undefined
          ? { splitter, left, right }
          : undefined;
      voice = {
        key,
        endUs: currentClip.startUs + currentClip.durationUs,
        source,
        gain,
        pan,
        ...(meter === undefined ? {} : { meter }),
      };
      this.#routeVoice(voice, current, currentClip);
      this.#setMix(
        voice,
        audioConfig,
        currentClip.isTrackMuted === true,
        currentHasSolo,
        currentMaster,
        current,
      );
      return voice;
    } catch (error) {
      try {
        source?.disconnect();
      } catch {
        /* Clean up partial construction. */
      }
      try {
        gain?.disconnect();
      } catch {
        /* Clean up partial construction. */
      }
      try {
        pan?.disconnect();
      } catch {
        /* Clean up partial construction. */
      }
      try {
        splitter?.disconnect();
      } catch {
        /* Clean up partial construction. */
      }
      try {
        left?.disconnect();
      } catch {
        /* Clean up partial construction. */
      }
      try {
        right?.disconnect();
      } catch {
        /* Clean up partial construction. */
      }
      if (voice !== undefined) this.#releaseVoiceGroup(voice);
      throw error;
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
      input.canPlayAuthoredRemap,
    );
  }

  #setMix(
    active: ActiveVoice,
    config: AudioState['clips'][string],
    trackMuted: boolean,
    hasSolo: boolean,
    master: AudioState['buses'][number] | undefined,
    input: AudioLaneMonitorInput,
  ): void {
    const group = active.trackGroup;
    const bus =
      group === undefined ? undefined : input.audio.buses.find((item) => item.id === group.key);
    const hasBoundTrack = input.audio.buses.some(
      (item) =>
        item.track !== undefined &&
        input.timeline.compositions[item.track.compositionId]?.tracks.some(
          (track) => track.id === item.track!.trackId,
        ),
    );
    const busSolo =
      hasBoundTrack &&
      input.audio.buses.some(
        (item) =>
          item.solo &&
          (item.track === undefined ||
            input.timeline.compositions[item.track.compositionId]?.tracks.some(
              (track) => track.id === item.track!.trackId,
            )),
      );
    const audible =
      !trackMuted &&
      !config.mute &&
      (!hasSolo || config.solo) &&
      (!busSolo || (bus ?? master)?.solo === true) &&
      (group !== undefined || !master?.mute);
    active.gain.gain.value = audible
      ? config.gain * (group === undefined ? (master?.gain ?? 1) : 1)
      : 0;
    active.pan.pan.value = Math.max(
      -1,
      Math.min(1, config.pan + (group === undefined ? (master?.pan ?? 0) : 0)),
    );
    if (group !== undefined && bus !== undefined) {
      group.gain.gain.value = bus.mute ? 0 : bus.gain;
      group.pan.pan.value = bus.pan;
      group.masterGain.gain.value = master?.mute ? 0 : (master?.gain ?? 1);
      group.masterPan.pan.value = master?.pan ?? 0;
    }
  }

  #trackBus(
    input: AudioLaneMonitorInput,
    track: { readonly compositionId: string; readonly trackId: string },
  ) {
    if (track.compositionId !== input.timeline.rootCompositionId) return undefined;
    const buses = input.audio.buses.filter(
      (bus) =>
        bus.track?.compositionId === track.compositionId && bus.track.trackId === track.trackId,
    );
    if (
      buses.length !== 1 ||
      buses[0]!.id === 'master' ||
      input.audio.buses.filter((bus) => bus.id === buses[0]!.id).length !== 1
    )
      return undefined;
    const target = input.timeline.compositions[track.compositionId]?.tracks.find(
      (item) => item.id === track.trackId,
    );
    if (target === undefined) return undefined;
    const ids = new Set(
      Object.values(input.timeline.compositions).flatMap((composition) =>
        composition.tracks.flatMap((item) => item.clips.map((clip) => clip.id)),
      ),
    );
    if (
      input.audio.buses.some(
        (bus) =>
          bus.track === undefined &&
          (bus.id === 'master' ? bus.inputs.some((id) => !ids.has(id)) : bus.inputs.length > 0),
      )
    )
      return undefined;
    return buses[0];
  }

  #routeVoice(voice: ActiveVoice, input: AudioLaneMonitorInput, clip: RootTimelineVideoClip): void {
    const bus =
      clip.sourceTrack === undefined ? undefined : this.#trackBus(input, clip.sourceTrack);
    let group = bus === undefined ? undefined : this.#trackGroups.get(bus.id);
    if (bus !== undefined && group === undefined) {
      const created: AudioNode[] = [];
      try {
        const own = <T extends AudioNode>(node: T): T => {
          created.push(node);
          return node;
        };
        const gain = own(input.context.createGain());
        const pan = own(input.context.createStereoPanner());
        const masterGain = own(input.context.createGain());
        const masterPan = own(input.context.createStereoPanner());
        const splitter = own(input.context.createChannelSplitter(2));
        const left = own(input.context.createAnalyser());
        const right = own(input.context.createAnalyser());
        left.fftSize = right.fftSize = 2048;
        gain.connect(pan).connect(masterGain).connect(masterPan);
        connectPreviewMixSource(masterPan, input.output ?? input.context.destination);
        pan.connect(splitter);
        splitter.connect(left, 0);
        splitter.connect(right, 1);
        group = {
          key: bus.id,
          references: 0,
          gain,
          pan,
          masterGain,
          masterPan,
          splitter,
          left,
          right,
        };
        this.#trackGroups.set(bus.id, group);
      } catch (error) {
        for (const node of created)
          try {
            node.disconnect();
          } catch {
            /* Best-effort cleanup. */
          }
        throw error;
      }
    }
    const destination = group?.gain ?? input.output ?? input.context.destination;
    try {
      if (voice.destination !== destination) {
        if (voice.destination !== undefined) voice.pan.disconnect(voice.destination);
        voice.pan.connect(destination);
        voice.destination = destination;
      }
    } catch (error) {
      if (group !== undefined && group.references === 0) this.#retireGroup(group);
      throw error;
    }
    if (voice.trackGroup !== group) {
      this.#releaseVoiceGroup(voice);
      if (group !== undefined) group.references += 1;
      voice.trackGroup = group;
    }
  }

  #releaseVoiceGroup(voice: ActiveVoice): void {
    const group = voice.trackGroup;
    if (group === undefined) return;
    voice.trackGroup = undefined;
    group.references -= 1;
    if (group.references === 0) this.#retireGroup(group);
  }

  #retireGroup(group: TrackGroup): void {
    if (this.#trackGroups.get(group.key) !== group) return;
    this.#trackGroups.delete(group.key);
    group.gain.disconnect();
    group.pan.disconnect();
    group.masterGain.disconnect();
    group.masterPan.disconnect();
    group.splitter.disconnect();
    group.left.disconnect();
    group.right.disconnect();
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
    active.meter?.splitter.disconnect();
    active.meter?.left.disconnect();
    active.meter?.right.disconnect();
    this.#releaseVoiceGroup(active);
  }

  #stopAll(): void {
    this.#programActive = false;
    for (const [clipId, active] of this.#active) this.#stop(clipId, active);
    for (const pending of this.#pending.values()) pending.controller.abort();
    for (const group of this.#trackGroups.values()) {
      group.gain.disconnect();
      group.pan.disconnect();
      group.masterGain.disconnect();
      group.masterPan.disconnect();
      group.splitter.disconnect();
      group.left.disconnect();
      group.right.disconnect();
    }
    this.#trackGroups.clear();
  }
}
