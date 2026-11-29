import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import { evaluateAudioBusAtTime, evaluateAudioClipAtTime } from '@joy-media/evaluator';
import { normalizePlaybackRate } from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  ALL_FORMATS,
  AudioSampleSink,
  BlobSource,
  Input,
  UrlSource,
  VideoSampleSink,
} from 'mediabunny';
import type { InputAudioTrack, InputVideoTrack } from 'mediabunny';
import { audioStateFromProject } from './timeline-presentation.js';
import { prepareExportAudioChannels, selectExportAudioClips } from './export-audio.js';
import { decodeExportAudioWindow } from './export-audio-window.js';
import {
  isExportDurationTimelineClip,
  missingColorLutExportDependencies,
} from './export-media-readiness.js';
import { isExportPresetId, resolveExportSettings } from './export-presets.js';
import { createIsolatedCompositionCapture } from './media-observation/isolated-composition-capture.js';
import { createOfflineAacTrack } from './offline-aac-track.js';
import { shouldUseNativeAacFallback } from './headless-render-chunks.js';
import { detectOfflineMp4Capability, exportOfflineMp4 } from './offline-mp4-export.js';
import { readTimelineElementKindMap, timelineElementKindForClip } from './timeline-element-kind.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import type { ResolvedExportSettings } from './export-presets.js';

interface HeadlessRenderInput {
  readonly bundle: ProjectDocumentBundle;
  readonly preset: string;
  readonly loadAsset: (id: string, signal: AbortSignal) => Promise<Blob | undefined>;
  readonly signal: AbortSignal;
  readonly prepareNativeAac?: (
    audio: { sampleRate: number; bitrate: number },
    durationUs: number,
  ) => Promise<void>;
  readonly nativeAacMux?: (
    video: Blob,
    channels: readonly Float32Array[],
    audio: { sampleRate: number; bitrate: number },
    durationUs: number,
  ) => Promise<Blob>;
}

const SECOND_US = 1_000_000;
const MAX_SECONDS = 600;
const MAX_PIXELS = 1920 * 1080;
const DEFAULT_AUDIO_CONFIG = { gain: 1, pan: 0, mute: false, solo: false } as const;

export async function renderHeadlessMp4({
  bundle,
  preset,
  loadAsset,
  signal,
  nativeAacMux,
  prepareNativeAac,
}: HeadlessRenderInput) {
  const { timeline, visual } = bundle;
  const root = visual.compositions[visual.rootCompositionId];
  if (root === undefined) throw new Error('The saved composition is missing.');
  if (!isExportPresetId(preset)) throw new Error('Unknown MP4 preset.');
  if (root.width * root.height > MAX_PIXELS || root.width % 2 !== 0 || root.height % 2 !== 0)
    throw new Error(
      'The offscreen renderer requires even canvas dimensions up to 2,073,600 pixels.',
    );
  if (missingColorLutExportDependencies(visual).length > 0)
    throw new Error('The project has a missing color LUT dependency.');
  const settings = resolveExportSettings(preset, root);
  const clips = flattenRootTimelineVideoClips(timeline, undefined, visual);
  const elementKinds = readTimelineElementKindMap(visual);
  if (clips.some((clip) => timelineElementKindForClip(clip, elementKinds) === 'scene3d'))
    throw new Error('This offscreen renderer cannot yet encode 3D scene objects.');
  const contentEndUs = clips.reduce(
    (end, clip) =>
      isExportDurationTimelineClip(
        timelineElementKindForClip(clip, elementKinds),
        visual.assets[clip.assetId]?.kind,
      )
        ? Math.max(end, clip.startUs + clip.durationUs)
        : end,
    0,
  );
  const hasDocumentVisual =
    Object.values(visual.visualObjects).some(
      (object) =>
        object.kind === 'text' ||
        object.kind === 'shape' ||
        object.kind === 'html-scene' ||
        object.kind === 'image',
    ) || Object.values(visual.captionDocuments).some((document) => document.segments.length > 0);
  if (contentEndUs === 0 && !hasDocumentVisual)
    throw new Error('The project has no playable media or visible objects.');
  const durationUs = contentEndUs || root.durationUs;
  if (durationUs <= 0 || durationUs > MAX_SECONDS * SECOND_US)
    throw new Error(`The offscreen renderer supports programs up to ${MAX_SECONDS} seconds.`);
  const frameCount = Math.max(1, Math.round((durationUs / SECOND_US) * settings.frameRate));
  const manifest = { ...settings, durationUs };
  const capabilityInput = {
    width: settings.width,
    height: settings.height,
    frameRate: settings.frameRate,
    bitrate: settings.videoBitrate,
    needsAudio: true,
    audioSampleRate: settings.audio.sampleRate,
    audioChannels: settings.audio.channels,
    audioBitrate: settings.audio.bitrate,
    allowSoftwareFallback: true,
  };
  let capability = await detectOfflineMp4Capability(capabilityInput);
  let useNativeAac = false;
  if (shouldUseNativeAacFallback(capability, nativeAacMux !== undefined)) {
    capability = await detectOfflineMp4Capability({ ...capabilityInput, needsAudio: false });
    useNativeAac = capability.ok;
  }
  signal.throwIfAborted();
  if (!capability.ok) throw new Error('The local H.264/AAC encoder is unavailable.');
  if (useNativeAac) {
    if (!prepareNativeAac) throw new Error('The native AAC route is unavailable.');
    await prepareNativeAac(settings.audio, durationUs);
    signal.throwIfAborted();
  }

  const assetLoader = (id: string) => loadAsset(id, signal);
  const capture = createIsolatedCompositionCapture({
    timelineProject: timeline,
    visualProject: visual,
    loadProjectAssetBlob: assetLoader,
    cspSafe: true,
    requireCustomLuts: true,
  });
  try {
    const { snapshot, readiness } = capture.composition;
    const ready = await readiness.check(snapshot, signal);
    if (ready.font !== 'ready') throw new Error('A project font could not be loaded.');
    if (ready.asset !== 'ready')
      throw new Error('A custom color LUT could not be loaded or verified.');
    const channelData = await mixAudio(bundle, clips, assetLoader, settings, durationUs, signal);
    const canvas = await capture.paintFrame(0, signal);
    const result = await exportOfflineMp4({
      manifest,
      frameCount,
      canvas,
      capability,
      signal,
      ...(useNativeAac
        ? {}
        : {
            audio: createOfflineAacTrack({
              channelData,
              sampleRate: settings.audio.sampleRate,
              durationUs,
              bitrate: settings.audio.bitrate,
            }),
          }),
      paintFrame: async (index) => {
        if (index > 0)
          await capture.paintFrame(
            Math.min(durationUs - 1, Math.floor((index * SECOND_US) / settings.frameRate)),
            signal,
          );
      },
    });
    if (result.blob === undefined || result.blob.size === 0)
      throw new Error('The encoder produced an empty artifact.');
    const blob = useNativeAac
      ? await nativeAacMux!(result.blob, channelData, settings.audio, durationUs)
      : result.blob;
    const verification = await decodeCompleteMp4(blob, manifest, frameCount, signal);
    return { blob, verification };
  } finally {
    capture.release();
  }
}

async function mixAudio(
  { visual }: ProjectDocumentBundle,
  clips: ReturnType<typeof flattenRootTimelineVideoClips>,
  loadAsset: (id: string) => Promise<Blob | undefined>,
  settings: ResolvedExportSettings,
  durationUs: number,
  signal: AbortSignal,
): Promise<readonly Float32Array[]> {
  const state = audioStateFromProject(visual);
  const sampleRate = settings.audio.sampleRate;
  const inputs: Parameters<typeof renderOfflineAudio>[0][number][] = [];
  for (const clip of selectExportAudioClips(clips, visual.assets, state.clips)) {
    signal.throwIfAborted();
    if (clip.isTrackMuted === true) continue;
    const config = state.clips[clip.id] ?? DEFAULT_AUDIO_CONFIG;
    const id = state.clips[clip.id]?.sourceAssetId ?? clip.assetId;
    const blob = await loadAsset(id);
    if (blob === undefined) throw new Error('An authored audio source is missing.');
    const timing = { ...clip, playbackRate: normalizePlaybackRate(clip.playbackRate) };
    const decoded = await decodeExportAudioWindow({
      blob,
      clip: timing,
      outputSampleRate: sampleRate,
      label: visual.assets[id]?.displayName ?? id,
      signal,
    });
    if (decoded === undefined) {
      if (visual.assets[id]?.kind === 'video') continue;
      throw new Error('An authored audio source could not be decoded.');
    }
    const channelData = prepareExportAudioChannels(
      decoded.channels,
      decoded.sampleRate,
      sampleRate,
      timing,
      decoded.firstSample,
    );
    const samples = channelData[0];
    if (samples === undefined) throw new Error('An authored audio source has no channels.');
    inputs.push({
      clipId: clip.id,
      samples,
      channelData,
      startUs: clip.startUs,
      config,
      effects: state.effects
        .filter((effect) => effect.targetId === clip.id)
        .map((effect) => effect.effect),
    });
  }
  return renderOfflineAudio(inputs, state.buses, {
    sampleRate,
    channels: 2,
    startUs: 0,
    endUs: durationUs,
    automation: {
      clipAt: (clipId, timeUs, fallback) => {
        const config = visual.audio?.clips[clipId];
        return config === undefined
          ? fallback
          : evaluateAudioClipAtTime(config, clipId, visual.propertyAnimations, {
              compositionTimeUs: timeUs,
              audioTimelineTimeUs: timeUs,
            });
      },
      busAt: (busId, timeUs, fallback) => {
        const bus = visual.audio?.buses.find((candidate) => candidate.id === busId);
        return bus === undefined
          ? fallback
          : evaluateAudioBusAtTime(bus, visual.propertyAnimations, {
              compositionTimeUs: timeUs,
              audioTimelineTimeUs: timeUs,
            });
      },
    },
  }).channelData;
}

async function decodeCompleteMp4(
  blob: Blob,
  manifest: ResolvedExportSettings & { readonly durationUs: number },
  frameCount: number,
  signal: AbortSignal,
) {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  try {
    const [format, videos, audios, duration] = await Promise.all([
      input.getFormat(),
      input.getVideoTracks(),
      input.getAudioTracks(),
      input.computeDuration(),
    ]);
    const video = videos[0];
    const audio = audios[0];
    const durationUs = Math.round(duration * SECOND_US);
    const toleranceUs = Math.ceil(SECOND_US / manifest.frameRate) + 25_000;
    if (
      format.name.toLowerCase() !== 'mp4' ||
      videos.length !== 1 ||
      audios.length !== 1 ||
      video === undefined ||
      audio === undefined ||
      (await video.getCodec()) !== 'avc' ||
      (await audio.getCodec()) !== 'aac' ||
      (await video.getDisplayWidth()) !== manifest.width ||
      (await video.getDisplayHeight()) !== manifest.height ||
      (await audio.getSampleRate()) !== manifest.audio.sampleRate ||
      (await audio.getNumberOfChannels()) !== manifest.audio.channels ||
      Math.abs(durationUs - manifest.durationUs) > toleranceUs
    )
      throw new Error('Encoded MP4 streams did not match the planned output.');

    const decodedFrames = await decodeVideoTrack(video, signal, manifest.frameRate);
    const decodedAudioFrames = await decodeAudioTrack(audio, signal);
    if (
      decodedFrames !== frameCount ||
      Math.abs((decodedAudioFrames / manifest.audio.sampleRate) * SECOND_US - manifest.durationUs) >
        toleranceUs
    )
      throw new Error('The complete decode did not match the planned stream lengths.');
    return {
      container: 'mp4' as const,
      videoCodec: 'h264' as const,
      audioCodec: 'aac' as const,
      width: manifest.width,
      height: manifest.height,
      frameRate: manifest.frameRate,
      durationUs,
      decodedFrames,
      decodedAudioFrames,
      sampleRate: manifest.audio.sampleRate,
      channels: manifest.audio.channels,
    };
  } finally {
    input.dispose();
  }
}

export interface ExistingMp4Verification {
  readonly container: 'mp4';
  readonly durationUs: number;
  readonly videoTrackCount: number;
  readonly decodedVideoFrames: number;
  readonly videoTracks: readonly {
    readonly codec: string;
    readonly width: number;
    readonly height: number;
    readonly decodedFrames: number;
    readonly frameRate: number;
  }[];
  readonly audioTrackCount: number;
  readonly decodedAudioFrames: number;
  readonly audioTracks: readonly {
    readonly codec: string;
    readonly sampleRate: number;
    readonly channels: number;
    readonly decodedFrames: number;
  }[];
}

export interface ExistingMp4VerificationLimits {
  readonly maxDurationUs?: number;
  readonly maxVideoTracks?: number;
  readonly maxAudioTracks?: number;
  readonly maxPixels?: number;
  readonly requireH264?: boolean;
}

/** Independently demux and fully decode an existing MP4 through Mediabunny/WebCodecs. */
export async function verifyExistingMp4(
  url: string | URL,
  signal: AbortSignal,
  limits: ExistingMp4VerificationLimits = {},
): Promise<ExistingMp4Verification> {
  const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(url) });
  try {
    const [format, videos, audios, duration] = await Promise.all([
      input.getFormat(),
      input.getVideoTracks(),
      input.getAudioTracks(),
      input.computeDuration(),
    ]);
    const durationUs = Math.round(duration * SECOND_US);
    if (
      format.name.toLowerCase() !== 'mp4' ||
      videos.length === 0 ||
      durationUs <= 0 ||
      (limits.maxDurationUs !== undefined && durationUs > limits.maxDurationUs) ||
      (limits.maxVideoTracks !== undefined && videos.length > limits.maxVideoTracks) ||
      (limits.maxAudioTracks !== undefined && audios.length > limits.maxAudioTracks)
    )
      throw new Error('The file is not a playable MP4 export.');

    const videoTracks = [];
    let decodedVideoFrames = 0;
    for (const track of videos) {
      signal.throwIfAborted();
      const [codec, width, height, firstTimestamp, endTimestamp] = await Promise.all([
        track.getCodec(),
        track.getDisplayWidth(),
        track.getDisplayHeight(),
        track.getFirstTimestamp(),
        track.computeDuration(),
      ]);
      const trackDuration = endTimestamp - firstTimestamp;
      if (
        codec === null ||
        (limits.requireH264 === true && codec !== 'avc') ||
        width <= 0 ||
        height <= 0 ||
        (limits.maxPixels !== undefined && width * height > limits.maxPixels) ||
        !Number.isFinite(trackDuration) ||
        trackDuration <= 0
      )
        throw new Error('An MP4 video track has invalid codec, dimensions, or timing.');
      await verifyReadablePackets(track, signal);
      const decodedFrames = await decodeVideoTrack(track, signal);
      if (decodedFrames === 0) throw new Error('An MP4 video track decoded no frames.');
      decodedVideoFrames += decodedFrames;
      videoTracks.push({
        codec: codec === 'avc' ? 'h264' : codec,
        width,
        height,
        decodedFrames,
        frameRate: Math.round((decodedFrames / trackDuration) * 1000) / 1000,
      });
    }

    const audioTracks = [];
    let decodedAudioFrames = 0;
    for (const track of audios) {
      signal.throwIfAborted();
      const [codec, sampleRate, channels] = await Promise.all([
        track.getCodec(),
        track.getSampleRate(),
        track.getNumberOfChannels(),
      ]);
      if (codec === null || sampleRate <= 0 || channels <= 0)
        throw new Error('An MP4 audio track has invalid codec or format.');
      await verifyReadablePackets(track, signal);
      const decodedFrames = await decodeAudioTrack(track, signal);
      if (decodedFrames === 0) throw new Error('An MP4 audio track decoded no samples.');
      decodedAudioFrames += decodedFrames;
      audioTracks.push({
        codec,
        sampleRate,
        channels,
        decodedFrames,
      });
    }
    return {
      container: 'mp4',
      durationUs,
      videoTrackCount: videoTracks.length,
      decodedVideoFrames,
      videoTracks,
      audioTrackCount: audioTracks.length,
      decodedAudioFrames,
      audioTracks,
    };
  } finally {
    input.dispose();
  }
}

async function verifyReadablePackets(
  track: InputVideoTrack | InputAudioTrack,
  signal: AbortSignal,
) {
  // Media boxes may validly extend to EOF. The demuxer's metadata path can count
  // declared samples whose bytes are absent, so check a real packet pass too.
  const declared = await track.computePacketStats();
  signal.throwIfAborted();
  const actual = await track.computePacketStats(Infinity, { metadataOnly: false });
  signal.throwIfAborted();
  if (declared.packetCount === 0 || declared.packetCount !== actual.packetCount) {
    throw new Error('An MP4 track is missing declared packet data.');
  }
}

async function decodeVideoTrack(
  track: InputVideoTrack,
  signal: AbortSignal,
  expectedFrameRate?: number,
): Promise<number> {
  let decodedFrames = 0;
  for await (const frame of new VideoSampleSink(track).samples()) {
    try {
      signal.throwIfAborted();
      if (
        expectedFrameRate !== undefined &&
        Math.abs(frame.timestamp - decodedFrames / expectedFrameRate) > 0.002
      )
        throw new Error('Decoded video cadence did not match the planned output.');
      decodedFrames += 1;
    } finally {
      frame.close();
    }
  }
  return decodedFrames;
}

async function decodeAudioTrack(track: InputAudioTrack, signal: AbortSignal): Promise<number> {
  let decodedAudioFrames = 0;
  for await (const sample of new AudioSampleSink(track).samples()) {
    try {
      signal.throwIfAborted();
      decodedAudioFrames += sample.numberOfFrames;
    } finally {
      sample.close();
    }
  }
  return decodedAudioFrames;
}
